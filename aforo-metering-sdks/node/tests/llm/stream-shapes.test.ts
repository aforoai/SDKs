/**
 * OpenAI chat stream objects, shaped by hand, so these checks do not depend on
 * the openai version installed for the rest of the suite (the lockfile pins one).
 *
 * - "openai <= 7.79": a Stainless stream whose chat normalization adds an own
 *   [Symbol.asyncIterator] that calls `iterator`; tee() calls `iterator` directly.
 * - "openai >= 7.80": the own [Symbol.asyncIterator] reads the body itself and
 *   never calls `iterator`; tee() goes through [Symbol.asyncIterator]. The SDK
 *   wrapped only `iterator` before, so it saw no chunk: no event until shutdown,
 *   and the injected usage chunk reached the caller (QA P5-07, 2026-12-22).
 * - "plain Stainless": no own [Symbol.asyncIterator] (Anthropic, openai responses).
 *
 * Each read must be metered exactly once.
 */
import { AforoLlmMeter, LlmUsageEvent } from '../../src/llm';
import type { CoreFetch } from '../../src/transport-core/core';
import { bodyJson } from '../helpers/request-body';
import { sseEvents } from './fixtures';

const silent = { debug: () => {}, warn: () => {}, error: () => {} };
const fixture = () => sseEvents('openai-chat-stream.sse');
const normalize = (c: any) => (Array.isArray(c?.choices) ? { ...c, choices: c.choices.map((x: any) => ({ ...x, finish_reason: x.finish_reason ?? null })) } : c);

/** tee() as openai does it: two branches fed from one source iterator. */
function teeOf(source: AsyncIterator<any>) {
  const queues: any[][] = [[], []];
  const branch = (i: number) => ({
    async next() {
      if (queues[i].length === 0) {
        const r = source.next();
        queues[0].push(r);
        queues[1].push(r);
      }
      return queues[i].shift();
    },
    [Symbol.asyncIterator]() {
      return this;
    },
  });
  return [branch(0), branch(1)];
}

class StainlessStream {
  controller = new AbortController();
  iterator: () => AsyncIterator<any>;
  constructor(chunks: any[]) {
    this.iterator = async function* () {
      for (const c of chunks) yield JSON.parse(JSON.stringify(c));
    };
  }
  [Symbol.asyncIterator]() {
    return this.iterator();
  }
  tee() {
    return teeOf(this.iterator());
  }
}

type Shape = (chunks: any[]) => any;
const shapes: Array<[string, Shape]> = [
  ['openai <= 7.79', (chunks) => {
    const s: any = new StainlessStream(chunks);
    const start = s[Symbol.asyncIterator].bind(s);
    s[Symbol.asyncIterator] = async function* () {
      for await (const c of { [Symbol.asyncIterator]: start }) yield normalize(c);
    };
    return s;
  }],
  ['openai >= 7.80', (chunks) => {
    const s: any = new StainlessStream(chunks);
    s[Symbol.asyncIterator] = () => (async function* () {
      for (const c of chunks) yield normalize(JSON.parse(JSON.stringify(c)));
    })();
    s.tee = function () {
      return teeOf(this[Symbol.asyncIterator]());
    };
    return s;
  }],
  ['plain Stainless', (chunks) => new StainlessStream(chunks)],
];

function setup(shape: Shape) {
  const batches: LlmUsageEvent[][] = [];
  const fetch: CoreFetch = async (_url, init) => {
    const events = bodyJson(init).events as LlmUsageEvent[];
    batches.push(events);
    const text = JSON.stringify({ success: true, data: { results: events.map((e) => ({ correlationId: e.correlationId, success: true, retryable: false })) } });
    return { status: 202, headers: { get: () => null }, text: async () => text };
  };
  const meter = new AforoLlmMeter({
    apiKey: 'sk_test_llm_shapes',
    baseUrl: 'https://ingest.example',
    fetch,
    flushIntervalMs: 1e9,
    flushOnExit: false,
    compression: 'none',
    shutdownTimeoutMs: 200,
    logger: silent,
  });
  const client = {
    baseURL: 'https://api.openai.com/v1',
    chat: { completions: { create: async (_params: unknown) => shape(fixture()) } },
  };
  const wrapped = meter.wrapOpenAI(client, { customer: 'cust_1' });
  const events = async () => {
    await meter.flush();
    return batches.flat();
  };
  return { meter, wrapped, events };
}

const tokens = (e: LlmUsageEvent) => Object.fromEntries(e.measurements.map((m) => [m.tokenType, m.quantity]));
const params = { model: 'gpt-4.1', messages: [{ role: 'user', content: 'Hi' }], stream: true };

describe.each(shapes)('OpenAI chat stream, %s', (_name, shape) => {
  it('read to the end: one exact event before shutdown; the caller sees no injected usage chunk', async () => {
    const { meter, wrapped, events } = setup(shape);
    const seen: any[] = [];
    for await (const c of await wrapped.chat.completions.create(params)) seen.push(c);
    const expected = fixture().filter((c) => c.choices.length > 0).map((c) => {
      const { usage, ...rest } = normalize(c);
      return rest;
    });
    expect(seen).toEqual(expected);
    const all = await events();
    expect(all).toHaveLength(1);
    expect(tokens(all[0])).toEqual({ INPUT: 40, OUTPUT: 11 });
    expect(all[0].metadata.tokens_estimated).toBeUndefined();
    await meter.shutdown();
  });

  it('caller stops after three chunks: one estimated event right away, reason aborted', async () => {
    const { meter, wrapped, events } = setup(shape);
    let n = 0;
    for await (const _c of await wrapped.chat.completions.create(params)) if (++n === 3) break;
    const all = await events();
    expect(all).toHaveLength(1);
    expect(all[0].metadata.tokens_estimated).toBe(true);
    expect(all[0].metadata.tokens_estimated_reason).toBe('aborted');
    expect(tokens(all[0]).OUTPUT).toBeGreaterThan(0);
    await meter.shutdown();
  });

  it('tee(): both branches read, one exact event', async () => {
    const { meter, wrapped, events } = setup(shape);
    const [left, right] = (await wrapped.chat.completions.create(params)).tee();
    const drain = async (it: any) => {
      for (let r = await it.next(); !r.done; r = await it.next());
    };
    await Promise.all([drain(left), drain(right)]);
    const all = await events();
    expect(all).toHaveLength(1);
    expect(tokens(all[0])).toEqual({ INPUT: 40, OUTPUT: 11 });
    await meter.shutdown();
  });
});
