/**
 * Token estimation for counts the provider did not report
 * (contract/LLM-USAGE-SPEC.md section 4). The text is counted in memory and
 * dropped; it is never logged or sent.
 */
import type { LlmProvider } from './tokens.js';

export interface EstimateContext {
  kind: 'input' | 'output';
  provider: LlmProvider;
  model?: string;
}

/** Replaces the default rule. Return a token count; a throw falls back to the rule. */
export type TokenEstimator = (text: string, context: EstimateContext) => number;

/** Unicode code points in `text` (a surrogate pair is one). */
export function codePoints(text: string): number {
  let n = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff && i + 1 < text.length) {
      const d = text.charCodeAt(i + 1);
      if (d >= 0xdc00 && d <= 0xdfff) i++;
    }
    n++;
  }
  return n;
}

/** The default rule: ceil(code points / 4). */
export function defaultEstimate(chars: number): number {
  return chars > 0 ? Math.ceil(chars / 4) : 0;
}

/**
 * Collects the text a call sent or received, as a running code-point count
 * and, only when a custom estimator is configured, the text itself.
 */
export class TextTally {
  chars = 0;
  private parts: string[] | null;

  constructor(keepText: boolean) {
    this.parts = keepText ? [] : null;
  }

  add(text: unknown): void {
    if (typeof text !== 'string' || text === '') return;
    this.chars += codePoints(text);
    if (this.parts) this.parts.push(text);
  }

  /** The estimate for this text: the hook when given (falls back to the rule on a throw). */
  estimate(estimator: TokenEstimator | undefined, context: EstimateContext, onHookError: (err: unknown) => void): number {
    if (estimator && this.parts) {
      try {
        const n = Number(estimator(this.parts.join(''), context));
        if (Number.isFinite(n) && n >= 0) return Math.floor(n);
      } catch (err) {
        onHookError(err);
      }
    }
    return defaultEstimate(this.chars);
  }
}

/** Every string in a content value: a string, an array of parts, or a part. */
export function addContentText(tally: TextTally, content: unknown, depth = 0): void {
  if (depth > 6 || content === null || content === undefined) return;
  if (typeof content === 'string') {
    tally.add(content);
    return;
  }
  if (Array.isArray(content)) {
    for (const part of content) addContentText(tally, part, depth + 1);
    return;
  }
  if (typeof content === 'object') {
    const p = content as Record<string, unknown>;
    // Text parts across the three APIs: {type:'text'|'input_text', text}, Gemini {text}.
    if (typeof p.text === 'string') tally.add(p.text);
    if (p.content !== undefined) addContentText(tally, p.content, depth + 1);
    if (p.parts !== undefined) addContentText(tally, p.parts, depth + 1);
  }
}
