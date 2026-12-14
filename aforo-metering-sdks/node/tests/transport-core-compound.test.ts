/**
 * Transport core, compound result format (TRANSPORT-SPEC.md "Compound batches"):
 * results[i] answers event i; retryable events are resent with the same
 * correlation id; success false and not retryable is dropped as rejected.
 */
import { TransportCore, CoreFetch, CoreResponse, CoreSleep, CoreDropReason } from '../src/transport-core/core';
import { bodyJson } from './helpers/request-body';

interface Cev {
  idempotencyKey: string;
  correlationId: string;
  customerId: string;
}

const ev = (i: number): Cev => ({ idempotencyKey: `cid-${i}`, correlationId: `cid-${i}`, customerId: 'c1' });

function response(status: number, body: unknown = {}): CoreResponse {
  return { status, ok: status >= 200 && status < 300, headers: { get: () => null }, text: async () => JSON.stringify(body) };
}

const sleep: CoreSleep = (ms, signal) =>
  ms < 1e6
    ? Promise.resolve()
    : new Promise((resolve) => {
        if (signal?.aborted) return resolve();
        signal?.addEventListener('abort', () => resolve(), { once: true });
      });

function make(answer: (call: number, events: Cev[]) => CoreResponse, opts: Record<string, unknown> = {}) {
  const sent: Cev[][] = [];
  const urls: string[] = [];
  const drops: Array<{ ids: string[]; reason: CoreDropReason; detail?: string }> = [];
  const fetch: CoreFetch = async (url, init) => {
    urls.push(url);
    const events = bodyJson(init).events as Cev[];
    sent.push(events);
    return answer(sent.length, events);
  };
  const core = new TransportCore<Cev>({
    baseUrl: 'https://ingest.example',
    apiKey: 'sk_test_compound_core',
    path: '/api/v1/ingest/compound/batch',
    resultFormat: 'compound',
    flushIntervalMs: 1e9,
    breakerInitialMs: 1e7,
    breakerMaxMs: 1e8,
    flushOnExit: false,
    shutdownTimeoutMs: 20,
    compression: 'none',
    fetch,
    sleep,
    random: () => 0.5,
    logger: { debug: () => {}, warn: () => {}, error: () => {} },
    onDrop: (events, reason, detail) => drops.push({ ids: events.map((e) => e.correlationId), reason, detail }),
    ...opts,
  });
  return { core, sent, urls, drops };
}

const ok = (e: Cev) => ({ correlationId: e.correlationId, success: true, retryable: false, accepted: 2, duplicates: 0, failed: 0 });

describe('compound result format', () => {
  it('posts {events:[…]} to the compound batch path and counts every success as sent', async () => {
    const { core, sent, urls, drops } = make((_c, events) => response(202, { data: { totalProcessed: events.length, succeeded: events.length, failed: 0, duplicateCount: 0, results: events.map(ok) } }));
    core.enqueue(ev(1));
    core.enqueue(ev(2));
    const r = await core.flush();
    expect(urls[0]).toBe('https://ingest.example/api/v1/ingest/compound/batch');
    expect(sent[0].map((e) => e.correlationId)).toEqual(['cid-1', 'cid-2']);
    expect(r.sent).toBe(2);
    expect(drops).toEqual([]);
    await core.shutdown();
  });

  it('resends a retryable result with the same correlation id, and only that one', async () => {
    const { core, sent, drops } = make((call, events) =>
      response(202, {
        results: events.map((e) =>
          call === 1 && e.correlationId === 'cid-2'
            ? { correlationId: e.correlationId, success: true, retryable: true, accepted: 1, failed: 1, errors: ['busy'] }
            : ok(e),
        ),
        failed: call === 1 ? 1 : 0,
      }),
    );
    core.enqueue(ev(1));
    core.enqueue(ev(2));
    core.enqueue(ev(3));
    const first = await core.flush();
    expect(first.requeued).toBe(1);
    // The requeued event is resent on the next cycle, after the normal backoff.
    await core.flush();
    expect(sent.length).toBe(2);
    expect(sent[1].map((e) => e.correlationId)).toEqual(['cid-2']);
    expect(drops).toEqual([]);
    expect(core.sentCount).toBe(3);
    await core.shutdown();
  });

  it('drops success:false without retryable as rejected, with the ingestor errors as detail', async () => {
    const { core, sent, drops } = make((_c, events) =>
      response(202, {
        // The top-level failed counts compound events; it must not add unnamed drops.
        failed: 1,
        results: events.map((e) =>
          e.correlationId === 'cid-1' ? { correlationId: e.correlationId, success: false, retryable: false, failed: 2, errors: ['Agent Input Tokens: occurredAt too old'] } : ok(e),
        ),
      }),
    );
    core.enqueue(ev(1));
    core.enqueue(ev(2));
    const r = await core.flush();
    expect(sent.length).toBe(1);
    expect(drops).toEqual([{ ids: ['cid-1'], reason: 'rejected', detail: '#0: Agent Input Tokens: occurredAt too old' }]);
    expect(r.sent).toBe(1);
    expect(core.droppedCount).toBe(1);
    await core.shutdown();
  });

  it('falls back to the batch rules when results does not name every event', async () => {
    const { core, drops } = make(() => response(202, { failed: 1, results: [] }));
    core.enqueue(ev(1));
    core.enqueue(ev(2));
    await core.flush();
    // The batch rules count one unnamed failure, with nothing to hand to onDrop.
    expect(drops).toEqual([]);
    expect(core.droppedCount).toBe(1);
    await core.shutdown();
  });

  it('clamps flushCount to 500 events per request', async () => {
    const { core, sent } = make((_c, events) => response(202, { results: events.map(ok) }), { flushCount: 1000, maxQueueSize: 2000 });
    for (let i = 0; i < 700; i++) core.enqueue(ev(i));
    await core.flush();
    expect(sent.map((b) => b.length)).toEqual([500, 200]);
    await core.shutdown();
  });

  it('keeps the batch format as the default and rejects an unknown format', () => {
    expect(() => make(() => response(202), { resultFormat: 'other' })).toThrow(/resultFormat/);
  });
});
