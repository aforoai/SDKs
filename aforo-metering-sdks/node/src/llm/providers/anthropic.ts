/**
 * Anthropic Messages usage (LLM-USAGE-SPEC.md section 2). `input_tokens`
 * already excludes cache reads and writes. `output_tokens` is the inclusive
 * total; `output_tokens_details.thinking_tokens`, when reported, is taken out
 * of it and counted as REASONING.
 */
import { addContentText, TextTally } from '../estimate.js';
import { count, minus, TokenCounts, UsageReport } from '../tokens.js';
import type { ProviderMapping, StreamReader, StreamReaderOptions } from './types.js';

export function anthropicCounts(usage: any, warn?: (m: string) => void): TokenCounts {
  const output = count(usage?.output_tokens);
  const thinking = count(usage?.output_tokens_details?.thinking_tokens);
  return {
    INPUT: count(usage?.input_tokens),
    OUTPUT: minus(output, [thinking], 'anthropic output_tokens_details.thinking_tokens', warn),
    CACHE_READ: count(usage?.cache_read_input_tokens),
    CACHE_WRITE: count(usage?.cache_creation_input_tokens),
    REASONING: thinking,
  };
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined);
const isObj = (v: unknown): v is Record<string, any> => v !== null && typeof v === 'object';

function blockText(block: any, tally: TextTally): void {
  if (!isObj(block)) return;
  tally.add(block.text);
  tally.add(block.thinking);
  if (block.type === 'tool_use' && block.input !== undefined) {
    try {
      tally.add(JSON.stringify(block.input));
    } catch {
      // not serializable: nothing to count
    }
  }
}

/** Overwrite every reported (non-null) field: message_delta usage is cumulative. */
function mergeUsage(into: Record<string, any>, from: any): void {
  for (const [k, v] of Object.entries(from)) {
    if (v === null || v === undefined) continue;
    into[k] = isObj(v) && !Array.isArray(v) ? { ...(isObj(into[k]) ? into[k] : {}), ...v } : v;
  }
}

class MessagesStreamReader implements StreamReader {
  private usage: Record<string, any> = {};
  private started = false;
  private final = false;
  private id?: string;
  private model?: string;

  constructor(private readonly opts: StreamReaderOptions) {}

  push(event: any): boolean {
    if (!isObj(event)) return false;
    switch (event.type) {
      case 'message_start': {
        const m = event.message;
        this.id ??= str(m?.id);
        this.model = str(m?.model) ?? this.model;
        if (isObj(m?.usage)) {
          mergeUsage(this.usage, m.usage);
          this.started = true;
        }
        break;
      }
      case 'content_block_delta': {
        const d = event.delta;
        if (isObj(d)) {
          this.opts.output.add(d.text);
          this.opts.output.add(d.thinking);
          this.opts.output.add(d.partial_json);
        }
        break;
      }
      case 'message_delta':
        if (isObj(event.usage)) {
          mergeUsage(this.usage, event.usage);
          this.final = true;
        }
        break;
      default:
        break;
    }
    return false;
  }

  report(): UsageReport {
    return {
      counts: this.started || this.final ? anthropicCounts(this.usage, this.opts.warn) : {},
      inputReported: this.started || this.final,
      final: this.final,
      model: this.model,
      responseId: this.id,
      serviceTier: str(this.usage.service_tier),
    };
  }
}

export const anthropicMessages: ProviderMapping = {
  provider: 'anthropic',
  api: 'anthropic.messages',
  fromResponse(response: any, warn) {
    const final = isObj(response?.usage);
    return {
      counts: final ? anthropicCounts(response.usage, warn) : {},
      inputReported: final,
      final,
      model: str(response?.model),
      responseId: str(response?.id),
      serviceTier: str(response?.usage?.service_tier),
    };
  },
  responseText(response: any, tally) {
    for (const block of Array.isArray(response?.content) ? response.content : []) blockText(block, tally);
  },
  requestText(params: any, tally) {
    addContentText(tally, params?.system);
    for (const m of Array.isArray(params?.messages) ? params.messages : []) addContentText(tally, m?.content);
  },
  requestModel: (params: any) => str(params?.model),
  streamReader: (opts) => new MessagesStreamReader(opts),
};
