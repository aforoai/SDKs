/**
 * One metered provider call: observes its response or its stream, and turns
 * what the provider reported (plus estimates for a cut stream) into one usage
 * result, exactly once.
 */
import { TextTally, TokenEstimator } from './estimate.js';
import { randomCorrelationId } from './ids.js';
import type { ProviderMapping, StreamReader } from './providers/types.js';
import type { EstimateReason, TokenCounts, TokenType, UsageReport } from './tokens.js';

/** Who the call is for, resolved when the call starts. */
export interface CallIdentity {
  customerId?: string;
  agentId?: string;
  sessionId?: string;
  traceId?: string;
  productType?: string;
  /** The upstream's response ids are unique (a provider's own API): key the event by them. */
  trustResponseId?: boolean;
}

/** What one finished call produced. */
export interface CallUsage {
  mapping: ProviderMapping;
  stream: boolean;
  counts: TokenCounts;
  model?: string;
  responseId?: string;
  serviceTier?: string;
  /** Set when some counts were estimated. */
  estimated?: { reason: EstimateReason; types: TokenType[] };
  /** Used when the provider gave no response id; fixed for the call. */
  fallbackCorrelationId: string;
  identity: CallIdentity;
  finishedAt: number;
}

/** What a call needs from the meter. */
export interface CallSink {
  emit(usage: CallUsage): void;
  forget(call: MeteredCall): void;
  noteError(kind: string, err: unknown): void;
  readonly estimator?: TokenEstimator;
  warn(message: string): void;
}

type StreamEnd = 'complete' | 'aborted' | 'error' | 'abandoned';

export class MeteredCall {
  private done = false;
  private readonly fallbackId = randomCorrelationId();
  private readonly output: TextTally;
  private readonly input: TextTally | null;
  private readonly requestModel?: string;
  private reader?: StreamReader;
  /** Kept for a non-streamed call only, until its response arrives (estimation of a usage-less answer). */
  private params: unknown;
  /** The stream's abort signal (Stainless clients), to tell an abort from a normal end. */
  signal?: { aborted?: boolean };

  constructor(
    private readonly sink: CallSink,
    readonly mapping: ProviderMapping,
    params: unknown,
    readonly stream: boolean,
    private readonly identity: CallIdentity,
    hideInjectedUsage = false,
  ) {
    const keepText = typeof sink.estimator === 'function';
    this.output = new TextTally(keepText);
    this.requestModel = safe(() => mapping.requestModel(params), undefined);
    // A stream may be cut before the provider reports its input: count the
    // request's text now, so the request itself need not be kept.
    this.input = stream ? new TextTally(keepText) : null;
    if (this.input) {
      try {
        mapping.requestText(params, this.input);
      } catch (err) {
        sink.noteError('request-text', err);
      }
    }
    if (stream) {
      this.reader = mapping.streamReader({ output: this.output, hideInjectedUsage, warn: (m) => sink.warn(m) });
    }
    this.params = stream ? undefined : params;
  }

  get finished(): boolean {
    return this.done;
  }

  /** A non-streamed response arrived. */
  finishResponse(response: unknown): void {
    if (this.done) return;
    let report: UsageReport;
    try {
      report = this.mapping.fromResponse(response, (m) => this.sink.warn(m));
    } catch (err) {
      this.sink.noteError('response-mapping', err);
      this.cancel();
      return;
    }
    if (report.pending) {
      // Background mode: the provider bills it when it completes (spec section 3).
      this.cancel();
      return;
    }
    if (!report.final) {
      // A response with no usage at all: estimate from its text.
      try {
        this.mapping.responseText(response, this.output);
      } catch (err) {
        this.sink.noteError('response-text', err);
      }
    }
    this.finish(report, 'no_usage', this.params);
  }

  /** Observe one stream chunk; true when the caller must not see it. */
  observe(chunk: unknown): boolean {
    if (this.done || !this.reader) return false;
    try {
      return this.reader.push(chunk);
    } catch (err) {
      this.sink.noteError('stream-chunk', err);
      return false;
    }
  }

  /** The stream ended (or was given up on). Sends the event, once. */
  endStream(how: StreamEnd): void {
    if (this.done || !this.reader) return;
    let report: UsageReport;
    try {
      report = this.reader.report();
    } catch (err) {
      this.sink.noteError('stream-report', err);
      this.cancel();
      return;
    }
    const reason: EstimateReason =
      how === 'complete' ? (this.signal?.aborted ? 'aborted' : 'no_usage') : how === 'abandoned' ? 'abandoned' : how;
    this.finish(report, reason, undefined);
  }

  /** The call failed before the provider answered: nothing to bill. */
  cancel(): void {
    if (this.done) return;
    this.done = true;
    this.params = undefined;
    this.sink.forget(this);
  }

  /** Wrap a provider stream iterator: same chunks, same order, same errors. */
  wrapIterator<T>(it: AsyncIterator<T>): AsyncIterableIterator<T> {
    const call = this;
    const wrapped: AsyncIterableIterator<T> = {
      async next(...args: [] | [undefined]): Promise<IteratorResult<T>> {
        for (;;) {
          let r: IteratorResult<T>;
          try {
            r = await it.next(...args);
          } catch (err) {
            call.endStream('error');
            throw err;
          }
          if (r.done) {
            call.endStream('complete');
            return r;
          }
          if (call.observe(r.value)) continue; // a chunk the caller did not ask for
          return r;
        }
      },
      async return(value?: any): Promise<IteratorResult<T>> {
        call.endStream('aborted');
        if (typeof it.return === 'function') return it.return(value);
        return { done: true, value };
      },
      async throw(err?: any): Promise<IteratorResult<T>> {
        call.endStream('error');
        if (typeof it.throw === 'function') return it.throw(err);
        throw err;
      },
      [Symbol.asyncIterator]() {
        return wrapped;
      },
    };
    return wrapped;
  }

  private finish(report: UsageReport, reasonIfPartial: EstimateReason, params: unknown): void {
    if (this.done) return;
    this.done = true;
    this.params = undefined;
    this.sink.forget(this);
    try {
      const counts: TokenCounts = { ...report.counts };
      let estimated: CallUsage['estimated'];
      if (!report.final) {
        const types: TokenType[] = [];
        const ctx = { provider: this.mapping.provider, model: report.model ?? this.requestModel };
        const onHookError = (err: unknown) => this.sink.noteError('estimate-hook', err);
        if (!report.inputReported) {
          let input = this.input;
          if (!input) {
            input = new TextTally(typeof this.sink.estimator === 'function');
            this.mapping.requestText(params, input);
          }
          counts.INPUT = input.estimate(this.sink.estimator, { ...ctx, kind: 'input' }, onHookError);
          if (counts.INPUT > 0) types.push('INPUT');
        }
        const out = this.output.estimate(this.sink.estimator, { ...ctx, kind: 'output' }, onHookError);
        if (out > (counts.OUTPUT ?? 0)) {
          counts.OUTPUT = out;
          types.push('OUTPUT');
        }
        estimated = { reason: reasonIfPartial, types };
      }
      this.sink.emit({
        mapping: this.mapping,
        stream: this.stream,
        counts,
        model: report.model ?? this.requestModel,
        responseId: report.responseId,
        serviceTier: report.serviceTier,
        estimated,
        fallbackCorrelationId: this.fallbackId,
        identity: this.identity,
        finishedAt: Date.now(),
      });
    } catch (err) {
      this.sink.noteError('finish', err);
    }
  }
}

function safe<T>(fn: () => T, fallback: T): T {
  try {
    return fn();
  } catch {
    return fallback;
  }
}
