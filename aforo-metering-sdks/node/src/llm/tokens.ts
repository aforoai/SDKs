/**
 * Token types, counts and the small helpers every provider mapping shares
 * (contract/LLM-USAGE-SPEC.md section 2).
 */

/** Aforo token types. Disjoint: one token is counted under exactly one type. */
export const TOKEN_TYPES = ['INPUT', 'OUTPUT', 'CACHE_READ', 'CACHE_WRITE', 'REASONING'] as const;
export type TokenType = (typeof TOKEN_TYPES)[number];

/** Counts by token type. A type the provider did not report is absent. */
export type TokenCounts = Partial<Record<TokenType, number>>;

/** Why some counts were estimated (spec section 3). */
export type EstimateReason = 'aborted' | 'error' | 'abandoned' | 'no_usage' | 'timeout';

/** Which LLM API a call went through. Sent as metadata.llm_api. */
export type LlmApi = 'openai.chat.completions' | 'openai.responses' | 'anthropic.messages' | 'gemini.generateContent';

export type LlmProvider = 'openai' | 'anthropic' | 'google';

/**
 * What one provider response reported. `final` is false while a stream is
 * still running or was cut before its last usage report: then the output-side
 * counts are partial.
 */
export interface UsageReport {
  counts: TokenCounts;
  /** Input-side counts (INPUT, CACHE_READ, CACHE_WRITE) were reported. */
  inputReported: boolean;
  /** The provider sent its final usage for the response. */
  final: boolean;
  model?: string;
  responseId?: string;
  serviceTier?: string;
  /** Not answered yet (an OpenAI Responses object queued or in progress): send nothing. */
  pending?: boolean;
}

/** A non-negative whole count, or 0 for anything else (missing, NaN, negative, a string). */
export function count(value: unknown): number {
  const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN;
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

const warnedSubtractions = new Set<string>();

/**
 * `total` minus its parts, floored at 0. A result below zero means a provider
 * bug or a format change: logged once per field pair, never thrown.
 */
export function minus(total: number, parts: number[], label: string, warn?: (m: string) => void): number {
  const sum = parts.reduce((a, b) => a + b, 0);
  if (sum > total) {
    if (warn && !warnedSubtractions.has(label)) {
      warnedSubtractions.add(label);
      warn(`LLM usage: ${label} is larger than its total; counted 0 for the remainder`);
    }
    return 0;
  }
  return total - sum;
}

/** Read a field by its camelCase or snake_case name (REST and SDK objects differ). */
export function field(obj: any, camel: string, snake?: string): unknown {
  if (!obj || typeof obj !== 'object') return undefined;
  if (obj[camel] !== undefined) return obj[camel];
  return snake !== undefined ? obj[snake] : undefined;
}

/** Drop zero counts and order by TOKEN_TYPES. */
export function nonZero(counts: TokenCounts): Array<[TokenType, number]> {
  const out: Array<[TokenType, number]> = [];
  for (const t of TOKEN_TYPES) {
    const n = counts[t];
    if (typeof n === 'number' && n > 0) out.push([t, n]);
  }
  return out;
}

/** A string cut to `max` UTF-16 units (the ingestor counts Java String.length()). */
export function cut(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string' || value === '') return undefined;
  if (value.length <= max) return value;
  let end = max;
  const code = value.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1; // never split a surrogate pair
  return value.slice(0, end);
}
