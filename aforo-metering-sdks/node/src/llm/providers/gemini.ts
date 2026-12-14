/**
 * Google Gemini usage (LLM-USAGE-SPEC.md section 2). `promptTokenCount`
 * includes the cached tokens; tool-use prompt tokens, thoughts and candidates
 * are separate. Field names are camelCase in @google/genai and on the REST
 * wire, snake_case in the Python SDK: both are read.
 */
import { addContentText, TextTally } from '../estimate.js';
import { count, field, minus, TokenCounts, UsageReport } from '../tokens.js';
import type { ProviderMapping, StreamReader, StreamReaderOptions } from './types.js';

export function geminiCounts(meta: any, warn?: (m: string) => void): TokenCounts {
  const prompt = count(field(meta, 'promptTokenCount', 'prompt_token_count'));
  const cached = count(field(meta, 'cachedContentTokenCount', 'cached_content_token_count'));
  const toolUse = count(field(meta, 'toolUsePromptTokenCount', 'tool_use_prompt_token_count'));
  return {
    INPUT: minus(prompt, [cached], 'gemini cachedContentTokenCount', warn) + toolUse,
    OUTPUT: count(field(meta, 'candidatesTokenCount', 'candidates_token_count')),
    CACHE_READ: cached,
    REASONING: count(field(meta, 'thoughtsTokenCount', 'thoughts_token_count')),
  };
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined);
const isObj = (v: unknown): v is Record<string, any> => v !== null && typeof v === 'object';

function candidateText(response: any, tally: TextTally): void {
  const candidates = response?.candidates;
  for (const c of Array.isArray(candidates) ? candidates : []) {
    for (const part of Array.isArray(c?.content?.parts) ? c.content.parts : []) {
      // A thought part's text is reasoning, not output.
      if (isObj(part) && part.thought !== true) tally.add(part.text);
    }
  }
}

function finished(response: any): boolean {
  const candidates = response?.candidates;
  if (!Array.isArray(candidates)) return false;
  return candidates.some((c: any) => {
    const reason = field(c, 'finishReason', 'finish_reason');
    return reason !== undefined && reason !== null && reason !== 'FINISH_REASON_UNSPECIFIED';
  });
}

class GenerateStreamReader implements StreamReader {
  private meta: any;
  private final = false;
  private id?: string;
  private model?: string;

  constructor(private readonly opts: StreamReaderOptions) {}

  push(chunk: any): boolean {
    if (!isObj(chunk)) return false;
    // The first id seen is the call's id, also across automatic-continuation requests.
    this.id ??= str(field(chunk, 'responseId', 'response_id'));
    this.model = str(field(chunk, 'modelVersion', 'model_version')) ?? this.model;
    const meta = field(chunk, 'usageMetadata', 'usage_metadata');
    if (isObj(meta)) this.meta = meta; // a running total: the latest wins
    candidateText(chunk, this.opts.output);
    if (finished(chunk)) this.final = true;
    return false;
  }

  report(): UsageReport {
    const has = isObj(this.meta);
    return {
      counts: has ? geminiCounts(this.meta, this.opts.warn) : {},
      inputReported: has,
      final: has && this.final,
      model: this.model,
      responseId: this.id,
      serviceTier: has ? str(field(this.meta, 'serviceTier', 'service_tier')) : undefined,
    };
  }
}

export const geminiGenerate: ProviderMapping = {
  provider: 'google',
  api: 'gemini.generateContent',
  fromResponse(response: any, warn) {
    const meta = field(response, 'usageMetadata', 'usage_metadata');
    const final = isObj(meta);
    return {
      counts: final ? geminiCounts(meta, warn) : {},
      inputReported: final,
      final,
      model: str(field(response, 'modelVersion', 'model_version')),
      responseId: str(field(response, 'responseId', 'response_id')),
      serviceTier: final ? str(field(meta, 'serviceTier', 'service_tier')) : undefined,
    };
  },
  responseText: candidateText,
  requestText(params: any, tally) {
    addContentText(tally, params?.contents);
    addContentText(tally, field(params?.config, 'systemInstruction', 'system_instruction'));
  },
  requestModel: (params: any) => str(params?.model),
  streamReader: (opts) => new GenerateStreamReader(opts),
};
