/**
 * Per-request Aforo context: who the LLM call is for, and the caller's session
 * and trace ids. Set it once around the work for one customer; every wrapped
 * provider call inside reads it.
 *
 * ```ts
 * await withAforoContext({ customerId: req.user.accountId, sessionId: req.sessionId }, () => handle(req));
 * ```
 */
import { AsyncLocalStorage } from 'async_hooks';

export interface AforoLlmContext {
  /** The Aforo customer the usage is billed to. */
  customerId?: string;
  /** The agent making the call (sent as metadata.agent_id; required with productType AI_AGENT). */
  agentId?: string;
  /** The caller's session id (sent as metadata.session_id). */
  sessionId?: string;
  /** The caller's trace id (sent as metadata.trace_id). */
  traceId?: string;
}

const store = new AsyncLocalStorage<AforoLlmContext>();

/** Run `fn` with this context. Fields not given are inherited from an outer context. */
export function withAforoContext<T>(context: AforoLlmContext, fn: () => T): T {
  return store.run({ ...(store.getStore() ?? {}), ...context }, fn);
}

/** The context of the current async call chain, if any. */
export function currentAforoContext(): AforoLlmContext | undefined {
  return store.getStore();
}
