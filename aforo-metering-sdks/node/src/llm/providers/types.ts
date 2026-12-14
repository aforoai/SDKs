import type { TextTally } from '../estimate.js';
import type { LlmApi, LlmProvider, UsageReport } from '../tokens.js';

/** Reads one streamed response, chunk by chunk, without keeping the chunks. */
export interface StreamReader {
  /** Observe one chunk. Returns true when the chunk must not reach the caller. */
  push(chunk: unknown): boolean;
  /** What the stream has reported so far. */
  report(): UsageReport;
}

export interface StreamReaderOptions {
  /** Streamed text goes here (for estimating a cut stream). */
  output: TextTally;
  /** OpenAI Chat: the wrapper added include_usage, so its traces are hidden. */
  hideInjectedUsage?: boolean;
  warn?: (message: string) => void;
}

/** One provider API: how to read its responses, streams and request text. */
export interface ProviderMapping {
  provider: LlmProvider;
  api: LlmApi;
  /** A non-streamed response. `report.final` is false when it carries no usage. */
  fromResponse(response: unknown, warn?: (message: string) => void): UsageReport;
  /** Text of a non-streamed response (estimation only). */
  responseText(response: unknown, tally: TextTally): void;
  /** Text of the request (estimation only). */
  requestText(params: unknown, tally: TextTally): void;
  /** The model the request names, used when the response does not say. */
  requestModel(params: unknown): string | undefined;
  streamReader(options: StreamReaderOptions): StreamReader;
}
