/**
 * AforoLlmMeter: wraps OpenAI, Anthropic and Gemini clients so every call
 * sends one compound usage event with its token counts by type
 * (contract/LLM-USAGE-SPEC.md). The wrapped client behaves exactly like the
 * original; metering failures are caught, counted and logged, never thrown.
 */
import { SDK_VERSION } from '../client.js';
import {
  CoreDropReason,
  CoreFetch,
  CoreLogger,
  CoreSleep,
  CoreTransportError,
  TransportCore,
} from '../transport-core/core.js';
import { CallIdentity, CallSink, CallUsage, MeteredCall } from './call.js';
import { AforoLlmContext, currentAforoContext } from './context.js';
import type { TokenEstimator } from './estimate.js';
import { correlationIdFor } from './ids.js';
import { anthropicMessages } from './providers/anthropic.js';
import { geminiGenerate } from './providers/gemini.js';
import { openaiChat, openaiResponses } from './providers/openai.js';
import type { ProviderMapping } from './providers/types.js';
import { cut, LlmApi, LlmProvider, nonZero, TokenType } from './tokens.js';
import { observeResult, decorateStream, proxyClient, InterceptTree } from './wrap.js';
import { trustsResponseIds } from './hosts.js';

/** Billable unit names per token type. Defaults: the AI Agent token units. */
export const DEFAULT_LLM_METRIC_NAMES: Readonly<Record<TokenType, string>> = Object.freeze({
  INPUT: 'Agent Input Tokens',
  OUTPUT: 'Agent Output Tokens',
  CACHE_READ: 'Agent Cache Read Tokens',
  CACHE_WRITE: 'Agent Cache Write Tokens',
  REASONING: 'Agent Reasoning Tokens',
});

export const LLM_INGEST_PATH = '/api/v1/ingest/compound/batch';

/** Sent when no productType is configured: the one type with no required fields beyond the customer. */
export const DEFAULT_LLM_PRODUCT_TYPE = 'API';

/** One measurement of a compound event. */
export interface LlmMeasurement {
  metricName: string;
  quantity: number;
  unit: 'tokens';
  tokenType: TokenType;
}

/** The compound event sent for one provider response. */
export interface LlmUsageEvent {
  /** Same value as correlationId; the transport core keys queued events by it. */
  idempotencyKey: string;
  correlationId: string;
  customerId: string;
  occurredAt: string;
  model?: string;
  provider: LlmProvider;
  productType: string;
  metadata: Record<string, string | boolean>;
  measurements: LlmMeasurement[];
}

/** What the customer resolver is given. Prompt text is in `params`; it stays in the process. */
export interface LlmCallInfo {
  provider: LlmProvider;
  api: LlmApi;
  params: unknown;
  stream: boolean;
  context?: AforoLlmContext;
}

/** A fixed customer id, or a function of the call. Required: there is no "unknown" fallback. */
export type CustomerResolver = string | ((call: LlmCallInfo) => string | undefined | null);

/** Resolver that reads the customer from {@link withAforoContext}. */
export const customerFromContext = (call: LlmCallInfo): string | undefined => call.context?.customerId;

export interface WrapOptions {
  /** Who each call is billed to. Required. */
  customer: CustomerResolver;
  /** The agent making the call (metadata.agent_id). Default: the Aforo context's. AI_AGENT events need it. */
  agentId?: (call: LlmCallInfo) => string | undefined | null;
  /** The caller's session id (metadata.session_id). Default: the Aforo context's. AI_AGENT events need it. */
  sessionId?: (call: LlmCallInfo) => string | undefined | null;
  /** The caller's trace id (metadata.trace_id). Default: the Aforo context's. */
  traceId?: (call: LlmCallInfo) => string | undefined | null;
  /** Overrides the meter's productType for this client. */
  productType?: string;
}

export interface OpenAIWrapOptions extends WrapOptions {
  /**
   * Add `stream_options.include_usage: true` to a streamed Chat Completions
   * request that does not set it, and hide the extra usage chunk from the
   * caller. Default true. Off: such streams carry no usage and are estimated.
   */
  injectStreamUsage?: boolean;
}

export interface AforoLlmMeterOptions {
  /** Tenant API key (usage:ingest), sent as X-API-Key. */
  apiKey: string;
  /** Ingestor URL, e.g. https://api.aforo.ai. */
  baseUrl: string;
  allowInsecureHttp?: boolean;
  /** Billable unit name per token type (defaults: {@link DEFAULT_LLM_METRIC_NAMES}). */
  metricNames?: Partial<Record<TokenType, string>>;
  /**
   * The event's productType. Default 'API'. The ingestor needs an explicit
   * product type (its production profile refuses to guess), and checks that
   * type's required fields: AI_AGENT needs an agent id and a session id
   * (agentId / sessionId); API needs nothing more.
   */
  productType?: string;
  /**
   * More hosts whose response ids are unique, besides the providers' own APIs
   * (exact, `*.suffix` or `*-suffix`). Answers from any other host are keyed
   * per call, because a compatible server may reuse ids.
   */
  trustedResponseIdHosts?: string[];
  /** Replaces the default estimate rule (ceil(characters / 4)) for cut streams. */
  estimateTokens?: TokenEstimator;
  /** Events lost for good (invalid, rejected, overflow, shutdown…). */
  onDrop?: (events: LlmUsageEvent[], reason: CoreDropReason, detail?: string) => void;
  /** Transport failures worth surfacing (outage, auth, rejected). */
  onError?: (error: CoreTransportError<LlmUsageEvent>) => void;
  logger?: CoreLogger;
  flushIntervalMs?: number;
  /** Events per request, at most 500. */
  flushCount?: number;
  maxQueueSize?: number;
  maxRetries?: number;
  timeoutMs?: number;
  shutdownTimeoutMs?: number;
  compression?: 'gzip' | 'none';
  flushOnExit?: boolean;
  headers?: Record<string, string>;
  /** @internal tests */
  fetch?: CoreFetch;
  /** @internal tests */
  sleep?: CoreSleep;
  /** @internal tests */
  random?: () => number;
}

export interface LlmMeterStats {
  queued: number;
  sent: number;
  dropped: number;
  /** Failures inside metering (never seen by the caller). */
  meteringErrors: number;
  /** Streams still open. */
  openCalls: number;
}

const RECENT_IDS = 10_000;
const TRUSTED = Symbol('aforo.trustedResponseIds');

function safeCall<T>(fn: () => T): T | undefined {
  try {
    return fn();
  } catch {
    return undefined;
  }
}

const FinalizationRegistryCtor: any = (globalThis as any).FinalizationRegistry;

export class AforoLlmMeter {
  private readonly core: TransportCore<LlmUsageEvent>;
  private readonly names: Record<TokenType, string>;
  private readonly productType: string;
  private readonly logger: CoreLogger;
  private readonly open = new Set<MeteredCall>();
  private readonly recent = new Map<string, true>();
  private readonly warned = new Set<string>();
  private readonly registry: any;
  private errors = 0;
  private readonly sink: CallSink;
  private readonly trustedHosts: string[];

  constructor(options: AforoLlmMeterOptions) {
    const logger = options.logger ?? {
      debug: (m: string) => {
        if (process.env.AFORO_DEBUG) console.debug(`[aforo-llm] ${m}`);
      },
      warn: (m: string) => console.warn(`[aforo-llm] ${m}`),
      error: (m: string) => console.error(`[aforo-llm] ${m}`),
    };
    this.logger = logger;
    this.core = new TransportCore<LlmUsageEvent>({
      baseUrl: options.baseUrl,
      apiKey: options.apiKey,
      allowInsecureHttp: options.allowInsecureHttp,
      path: LLM_INGEST_PATH,
      resultFormat: 'compound',
      userAgent: `aforo-node-llm/${SDK_VERSION}`,
      headers: options.headers,
      flushCount: options.flushCount,
      flushIntervalMs: options.flushIntervalMs,
      maxQueueSize: options.maxQueueSize,
      maxRetries: options.maxRetries,
      timeoutMs: options.timeoutMs,
      shutdownTimeoutMs: options.shutdownTimeoutMs,
      compression: options.compression,
      flushOnExit: options.flushOnExit,
      onDrop: options.onDrop,
      onError: options.onError,
      logger,
      logPrefix: '[aforo-llm]',
      fetch: options.fetch,
      sleep: options.sleep,
      random: options.random,
    });
    this.names = { ...DEFAULT_LLM_METRIC_NAMES };
    for (const [t, name] of Object.entries(options.metricNames ?? {})) {
      if (typeof name !== 'string' || name.trim() === '' || name.length > 255) {
        throw new Error(`Aforo metricNames.${t} must be a non-empty string of at most 255 characters`);
      }
      this.names[t as TokenType] = name;
    }
    this.productType = cut(options.productType, 20) ?? DEFAULT_LLM_PRODUCT_TYPE;
    const extra = options.trustedResponseIdHosts ?? [];
    if (!Array.isArray(extra) || extra.some((h) => typeof h !== 'string' || h.trim() === '')) {
      throw new Error('Aforo trustedResponseIdHosts must be an array of host names');
    }
    this.trustedHosts = extra.map((h) => h.trim());
    const meter = this;
    this.sink = {
      estimator: options.estimateTokens,
      emit: (usage) => meter.emit(usage),
      forget: (call) => meter.open.delete(call),
      noteError: (kind, err) => meter.noteError(kind, err),
      warn: (m) => meter.warnOnce(m, m),
    };
    this.registry = FinalizationRegistryCtor
      ? new FinalizationRegistryCtor((call: MeteredCall) => {
          // The stream was dropped without ending: send what is known.
          call.endStream('abandoned');
        })
      : null;
  }

  /** A client that behaves like `client` and meters chat.completions.create and responses.create. */
  wrapOpenAI<T extends object>(client: T, options: OpenAIWrapOptions): T {
    this.checkWrapOptions(options);
    options = this.resolve(options, (client as any).baseURL);
    const inject = options.injectStreamUsage !== false;
    const tree: InterceptTree = {
      chat: { completions: { create: (target, original, args) => this.intercept(openaiChat, target, original, args, options, inject) } },
      responses: { create: (target, original, args) => this.intercept(openaiResponses, target, original, args, options, false) },
    };
    return proxyClient(client, tree);
  }

  /** A client that behaves like `client` and meters messages.create (and beta.messages.create). */
  wrapAnthropic<T extends object>(client: T, options: WrapOptions): T {
    this.checkWrapOptions(options);
    options = this.resolve(options, (client as any).baseURL);
    const create = { create: (target: any, original: Function, args: any[]) => this.intercept(anthropicMessages, target, original, args, options, false) };
    return proxyClient(client, { messages: create, beta: { messages: create } });
  }

  /** A client that behaves like `client` (a GoogleGenAI) and meters models.generateContent / generateContentStream. */
  wrapGemini<T extends object>(client: T, options: WrapOptions): T {
    this.checkWrapOptions(options);
    options = this.resolve(options, safeCall(() => (client as any).apiClient?.getBaseUrl?.()));
    return proxyClient(client, {
      models: {
        generateContent: (target, original, args) => this.intercept(geminiGenerate, target, original, args, options, false, false),
        generateContentStream: (target, original, args) => this.intercept(geminiGenerate, target, original, args, options, false, true),
      },
    });
  }

  /** Send what is queued now. */
  flush() {
    return this.core.flush();
  }

  /** Send open streams' usage as estimated ('abandoned'), drain the queue, and stop. */
  async shutdown() {
    for (const call of [...this.open]) call.endStream('abandoned');
    return this.core.shutdown();
  }

  get stats(): LlmMeterStats {
    return {
      queued: this.core.queued,
      sent: this.core.sentCount,
      dropped: this.core.droppedCount,
      meteringErrors: this.errors,
      openCalls: this.open.size,
    };
  }

  // ── internals ────────────────────────────────────────────────────

  /** The options plus whether this client's response ids are trusted (read once, at wrap time). */
  private resolve<O extends WrapOptions>(options: O, baseUrl: unknown): O {
    return { ...options, [TRUSTED]: trustsResponseIds(baseUrl, this.trustedHosts) };
  }

  private checkWrapOptions(options: WrapOptions | undefined): void {
    const c = options?.customer;
    if (!(typeof c === 'function' || (typeof c === 'string' && c.trim() !== ''))) {
      throw new Error(
        'Aforo LLM metering needs a customer: pass customer as a fixed id, a function of the call, or customerFromContext. ' +
          'There is no fallback to "unknown".',
      );
    }
  }

  private intercept(
    mapping: ProviderMapping,
    target: any,
    original: Function,
    args: any[],
    options: WrapOptions,
    injectUsage: boolean,
    streamOverride?: boolean,
  ): unknown {
    let call: MeteredCall | null = null;
    let callArgs = args;
    try {
      const params = args[0];
      const stream = streamOverride ?? (params !== null && typeof params === 'object' && (params as any).stream === true);
      let hide = false;
      if (stream && injectUsage && mapping === openaiChat) {
        const so = (params as any).stream_options;
        if (so === undefined || so === null || (typeof so === 'object' && so.include_usage === undefined)) {
          // A copy: the caller's object is never changed.
          callArgs = [{ ...(params as object), stream_options: { ...(so ?? {}), include_usage: true } }, ...args.slice(1)];
          hide = true;
        }
      }
      const info: LlmCallInfo = { provider: mapping.provider, api: mapping.api, params, stream, context: currentAforoContext() };
      call = new MeteredCall(this.sink, mapping, params, stream, this.identity(info, options), hide);
      this.open.add(call);
    } catch (err) {
      this.noteError('call-start', err);
      if (call) call.cancel();
      call = null;
      callArgs = args;
    }
    let result: unknown;
    try {
      result = original.apply(target, callArgs);
    } catch (err) {
      call?.cancel(); // the provider never answered: nothing to bill
      throw err;
    }
    if (!call) return result;
    const c = call;
    try {
      observeResult(
        result,
        (value) => {
          if (!c.stream) {
            c.finishResponse(value);
            return;
          }
          if (!decorateStream(value, c, this.registry)) {
            this.warnOnce('stream-shape', 'LLM usage: a streamed response has an unknown shape and is not metered');
            c.cancel();
          }
        },
        () => c.cancel(),
      );
    } catch (err) {
      this.noteError('observe', err);
      c.cancel();
    }
    return result;
  }

  private identity(info: LlmCallInfo, options: WrapOptions): CallIdentity {
    const pick = (fn: ((call: LlmCallInfo) => string | undefined | null) | undefined, fromContext: string | undefined, kind: string) => {
      if (!fn) return fromContext;
      try {
        const v = fn(info);
        return typeof v === 'string' && v.trim() !== '' ? v : undefined;
      } catch (err) {
        this.noteError(kind, err);
        return undefined;
      }
    };
    const c = options.customer;
    const customerId = typeof c === 'string' ? c : pick(c, undefined, 'customer-resolver');
    return {
      customerId,
      agentId: pick(options.agentId, info.context?.agentId, 'agent-resolver'),
      sessionId: pick(options.sessionId, info.context?.sessionId, 'session-resolver'),
      traceId: pick(options.traceId, info.context?.traceId, 'trace-resolver'),
      productType: cut(options.productType, 20) ?? this.productType,
      trustResponseId: (options as any)[TRUSTED] === true,
    };
  }

  private emit(usage: CallUsage): void {
    const measurements = nonZero(usage.counts).map(([t, n]) => ({ metricName: this.names[t], quantity: n, unit: 'tokens' as const, tokenType: t }));
    if (measurements.length === 0) return; // nothing billable
    const provider = usage.mapping.provider;
    const responseId = cut(usage.responseId, 128);
    // A provider's own response id keys the event (one event per response);
    // any other upstream's ids may repeat, so those calls are keyed per call.
    const keyed = Boolean(usage.responseId) && usage.identity.trustResponseId === true;
    const correlationId = keyed ? correlationIdFor(provider, usage.responseId as string) : usage.fallbackCorrelationId;
    if (keyed) {
      if (this.recent.has(correlationId)) return; // one event per provider response
      this.recent.set(correlationId, true);
      if (this.recent.size > RECENT_IDS) this.recent.delete(this.recent.keys().next().value as string);
    }

    const id = usage.identity;
    const metadata: Record<string, string | boolean> = { llm_api: usage.mapping.api, stream: usage.stream };
    if (responseId) metadata.response_id = responseId;
    const tier = cut(usage.serviceTier, 64);
    if (tier) metadata.service_tier = tier;
    const agent = cut(id.agentId, 64);
    if (agent) metadata.agent_id = agent;
    const session = cut(id.sessionId, 64);
    if (session) metadata.session_id = session;
    const trace = cut(id.traceId, 128);
    if (trace) metadata.trace_id = trace;
    if (usage.estimated) {
      metadata.tokens_estimated = true;
      metadata.tokens_estimated_reason = usage.estimated.reason;
      if (usage.estimated.types.length > 0) metadata.tokens_estimated_types = usage.estimated.types.join(',');
    }
    const event: LlmUsageEvent = {
      idempotencyKey: correlationId,
      correlationId,
      customerId: id.customerId ?? '',
      occurredAt: new Date(usage.finishedAt).toISOString(),
      provider,
      productType: id.productType ?? this.productType,
      metadata,
      measurements,
    };
    const model = cut(usage.model, 128);
    if (model) event.model = model;

    if (!id.customerId || id.customerId.length > 64) {
      const detail = id.customerId
        ? 'the customer id is longer than 64 characters'
        : 'no customer: the customer resolver returned nothing for this call';
      this.warnOnce(`invalid:${detail}`, `LLM usage not sent: ${detail}`);
      this.core.reportDrop([event], 'invalid', detail);
      return;
    }
    this.core.enqueue(event);
  }

  private noteError(kind: string, err: unknown): void {
    this.errors += 1;
    const message = err instanceof Error ? err.message : String(err);
    this.warnOnce(`err:${kind}`, `LLM usage metering failed (${kind}): ${message.slice(0, 200)}. The provider call was not affected.`);
  }

  private warnOnce(key: string, message: string): void {
    if (this.warned.has(key)) return;
    this.warned.add(key);
    try {
      this.logger.warn(message);
    } catch {
      // a logger that throws is not the caller's problem
    }
  }
}
