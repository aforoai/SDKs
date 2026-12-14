/**
 * OpenAI Chat Completions and Responses API usage (LLM-USAGE-SPEC.md section 2).
 * Cached and cache-write tokens are inside the input count; reasoning tokens
 * are inside the output count. Both are taken out so no token counts twice.
 */
import { addContentText, TextTally } from '../estimate.js';
import { count, minus, TokenCounts, UsageReport } from '../tokens.js';
import type { ProviderMapping, StreamReader, StreamReaderOptions } from './types.js';

/** Chat Completions `usage` → disjoint counts. */
export function chatCounts(usage: any, warn?: (m: string) => void): TokenCounts {
  const prompt = count(usage?.prompt_tokens);
  const cached = count(usage?.prompt_tokens_details?.cached_tokens);
  const cacheWrite = count(usage?.prompt_tokens_details?.cache_write_tokens);
  const completion = count(usage?.completion_tokens);
  const reasoning = count(usage?.completion_tokens_details?.reasoning_tokens);
  return {
    INPUT: minus(prompt, [cached, cacheWrite], 'openai prompt_tokens_details', warn),
    OUTPUT: minus(completion, [reasoning], 'openai completion_tokens_details.reasoning_tokens', warn),
    CACHE_READ: cached,
    CACHE_WRITE: cacheWrite,
    REASONING: reasoning,
  };
}

/** Responses API `usage` → disjoint counts. */
export function responsesCounts(usage: any, warn?: (m: string) => void): TokenCounts {
  const input = count(usage?.input_tokens);
  const cached = count(usage?.input_tokens_details?.cached_tokens);
  const cacheWrite = count(usage?.input_tokens_details?.cache_write_tokens);
  const output = count(usage?.output_tokens);
  const reasoning = count(usage?.output_tokens_details?.reasoning_tokens);
  return {
    INPUT: minus(input, [cached, cacheWrite], 'openai input_tokens_details', warn),
    OUTPUT: minus(output, [reasoning], 'openai output_tokens_details.reasoning_tokens', warn),
    CACHE_READ: cached,
    CACHE_WRITE: cacheWrite,
    REASONING: reasoning,
  };
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined);
const isObj = (v: unknown): v is Record<string, any> => v !== null && typeof v === 'object';

function chatRequestText(params: any, tally: TextTally): void {
  for (const m of Array.isArray(params?.messages) ? params.messages : []) addContentText(tally, m?.content);
}

function chatMessageText(choice: any, tally: TextTally): void {
  const m = choice?.message ?? choice?.delta;
  if (!isObj(m)) return;
  tally.add(m.content);
  tally.add(m.refusal);
  for (const call of Array.isArray(m.tool_calls) ? m.tool_calls : []) tally.add(call?.function?.arguments);
}

class ChatStreamReader implements StreamReader {
  private usage: any;
  private id?: string;
  private model?: string;
  private tier?: string;

  constructor(private readonly opts: StreamReaderOptions) {}

  push(chunk: any): boolean {
    if (!isObj(chunk)) return false;
    this.id ??= str(chunk.id);
    this.model ??= str(chunk.model);
    this.tier = str(chunk.service_tier) ?? this.tier;
    for (const choice of Array.isArray(chunk.choices) ? chunk.choices : []) chatMessageText(choice, this.opts.output);
    if (isObj(chunk.usage)) this.usage = chunk.usage;
    if (this.opts.hideInjectedUsage) {
      // The caller did not ask for usage: hide the usage-only chunk and the
      // `usage: null` key the option adds to every other chunk.
      if (isObj(chunk.usage) && Array.isArray(chunk.choices) && chunk.choices.length === 0) return true;
      if ('usage' in chunk && chunk.usage === null) delete chunk.usage;
    }
    return false;
  }

  report(): UsageReport {
    const final = isObj(this.usage);
    return {
      counts: final ? chatCounts(this.usage, this.opts.warn) : {},
      inputReported: final,
      final,
      model: this.model,
      responseId: this.id,
      serviceTier: this.tier,
    };
  }
}

export const openaiChat: ProviderMapping = {
  provider: 'openai',
  api: 'openai.chat.completions',
  fromResponse(response: any, warn) {
    const final = isObj(response?.usage);
    return {
      counts: final ? chatCounts(response.usage, warn) : {},
      inputReported: final,
      final,
      model: str(response?.model),
      responseId: str(response?.id),
      serviceTier: str(response?.service_tier),
    };
  },
  responseText(response: any, tally) {
    for (const choice of Array.isArray(response?.choices) ? response.choices : []) chatMessageText(choice, tally);
  },
  requestText: chatRequestText,
  requestModel: (params: any) => str(params?.model),
  streamReader: (opts) => new ChatStreamReader(opts),
};

function responsesRequestText(params: any, tally: TextTally): void {
  tally.add(params?.instructions);
  const input = params?.input;
  if (typeof input === 'string') {
    tally.add(input);
    return;
  }
  for (const item of Array.isArray(input) ? input : []) {
    addContentText(tally, item?.content);
    tally.add(item?.output); // function_call_output
  }
}

function responseOutputText(response: any, tally: TextTally): void {
  for (const item of Array.isArray(response?.output) ? response.output : []) {
    addContentText(tally, item?.content);
    tally.add(item?.arguments); // function_call
  }
}

const TERMINAL = new Set(['response.completed', 'response.incomplete', 'response.failed']);
const DELTAS = new Set(['response.output_text.delta', 'response.refusal.delta', 'response.function_call_arguments.delta']);

class ResponsesStreamReader implements StreamReader {
  private usage: any;
  private id?: string;
  private model?: string;
  private tier?: string;

  constructor(private readonly opts: StreamReaderOptions) {}

  push(event: any): boolean {
    if (!isObj(event)) return false;
    const r = event.response;
    if (isObj(r)) {
      this.id ??= str(r.id);
      this.model = str(r.model) ?? this.model;
      this.tier = str(r.service_tier) ?? this.tier;
      if (TERMINAL.has(event.type) && isObj(r.usage)) this.usage = r.usage;
    }
    if (DELTAS.has(event.type)) this.opts.output.add(event.delta);
    return false;
  }

  report(): UsageReport {
    const final = isObj(this.usage);
    return {
      counts: final ? responsesCounts(this.usage, this.opts.warn) : {},
      inputReported: final,
      final,
      model: this.model,
      responseId: this.id,
      serviceTier: this.tier,
    };
  }
}

export const openaiResponses: ProviderMapping = {
  provider: 'openai',
  api: 'openai.responses',
  fromResponse(response: any, warn) {
    const final = isObj(response?.usage);
    const status = str(response?.status);
    return {
      pending: !final && (status === 'queued' || status === 'in_progress'),
      counts: final ? responsesCounts(response.usage, warn) : {},
      inputReported: final,
      final,
      model: str(response?.model),
      responseId: str(response?.id),
      serviceTier: str(response?.service_tier),
    };
  },
  responseText: responseOutputText,
  requestText: responsesRequestText,
  requestModel: (params: any) => str(params?.model),
  streamReader: (opts) => new ResponsesStreamReader(opts),
};
