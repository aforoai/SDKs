/**
 * End to end against the repo's mock ingestor (a real HTTP server with the
 * ingestor's compound validation and per-measurement dedup): a wrapped call
 * reaches it as one compound event, an outage then recovery stores it once,
 * and a per-event retryable answer is resent and stored once.
 */
import OpenAI from 'openai';
import { AforoLlmMeter } from '../../src/llm';
import { correlationIdFor } from '../../src/llm/ids';
import type { CoreSleep } from '../../src/transport-core/core';
import { startMockIngestor, MockIngestor, waitFor } from '../support/mock-ingestor';
import { FakeProvider } from './fake-provider';

const silent = { debug: () => {}, warn: () => {}, error: () => {} };
/** Retry waits end at once; the idle wait (flush interval) waits for its wake signal. */
const sleep: CoreSleep = (ms, signal) =>
  ms < 1e6
    ? Promise.resolve()
    : new Promise((resolve) => {
        if (signal?.aborted) return resolve();
        signal?.addEventListener('abort', () => resolve(), { once: true });
      });

let mock: MockIngestor;
const fake = new FakeProvider();
beforeAll(async () => {
  mock = await startMockIngestor();
  await fake.start();
});
afterAll(async () => {
  await mock.stop();
  await fake.stop();
});
beforeEach(() => mock.reset());

function setup() {
  const meter = new AforoLlmMeter({
    apiKey: 'sk_test_llm_mock',
    baseUrl: mock.url,
    flushIntervalMs: 1e9,
    flushOnExit: false,
    shutdownTimeoutMs: 500,
    logger: silent,
    sleep,
    random: () => 0,
    trustedResponseIdHosts: ['127.0.0.1'],
  });
  const client = meter.wrapOpenAI(new OpenAI({ apiKey: 'test-key-not-real', baseURL: `${fake.url}/v1`, maxRetries: 0 }), { customer: 'cust_e2e' });
  return { meter, client };
}

const params = { model: 'gpt-4.1', messages: [{ role: 'user' as const, content: 'Why is the sky blue?' }], stream: true as const };
const CID = correlationIdFor('openai', 'chatcmpl-AFX1fixture0002');

async function consume(client: OpenAI) {
  const stream = await client.chat.completions.create(params);
  for await (const _ of stream) void _;
}

it('a streamed call is stored as one compound event, one row per token type', async () => {
  const { meter, client } = setup();
  await consume(client);
  await meter.flush();
  const st: any = await mock.state();
  expect(st.compoundEvents).toHaveLength(1);
  expect(st.compoundEvents[0]).toMatchObject({ correlationId: CID, customerId: 'cust_e2e', model: 'gpt-4.1-2025-04-14', provider: 'openai' });
  expect(st.measurements.map((m: any) => [m.key, m.tokenType, m.quantity])).toEqual([
    [`${CID}:Agent Input Tokens:0`, 'INPUT', 40],
    [`${CID}:Agent Output Tokens:1`, 'OUTPUT', 11],
  ]);
  await meter.shutdown();
});

it('ingestor outage, then recovery: the event is stored once', async () => {
  const { meter, client } = setup();
  await mock.faults([{ match: 'compound', status: 503, times: 2 }]);
  await consume(client);
  await meter.flush();
  await waitFor(async () => ((await mock.state()) as any).measurements.length === 2, 'the event to be stored after the outage');
  const st: any = await mock.state();
  const compound = st.requests.filter((r: any) => r.path === '/api/v1/ingest/compound/batch');
  expect(compound.map((r: any) => r.status)).toEqual([503, 503, 202]);
  expect(compound.every((r: any) => r.correlationIds[0] === CID)).toBe(true);
  expect(st.duplicates).toBe(0);
  await meter.shutdown();
});

it('a retryable answer is resent with the same id and fills the gap once', async () => {
  const { meter, client } = setup();
  await mock.faults([{ match: 'compound', perEvent: [{ index: 0, retryable: true, partial: true, message: 'busy' }] }]);
  await consume(client);
  await meter.flush();
  await waitFor(async () => ((await mock.state()) as any).measurements.length === 2, 'the resend');
  const st: any = await mock.state();
  expect(st.measurements.map((m: any) => m.key)).toEqual([`${CID}:Agent Input Tokens:0`, `${CID}:Agent Output Tokens:1`]);
  expect(st.duplicates).toBe(1);
  expect(meter.stats.dropped).toBe(0);
  await meter.shutdown();
});

it('the ingestor unreachable: the provider call is unaffected', async () => {
  const meter = new AforoLlmMeter({ apiKey: 'sk_test_llm_mock', baseUrl: 'http://127.0.0.1:9', flushIntervalMs: 1e9, flushOnExit: false, shutdownTimeoutMs: 50, logger: silent, sleep, random: () => 0, maxRetries: 0 });
  const client = meter.wrapOpenAI(new OpenAI({ apiKey: 'test-key-not-real', baseURL: `${fake.url}/v1`, maxRetries: 0 }), { customer: 'cust_e2e' });
  const res = await client.chat.completions.create({ ...params, stream: false });
  expect(res.id).toBe('chatcmpl-AFX1fixture0001');
  await meter.flush();
  expect(meter.stats.queued).toBe(1); // kept for the next attempt, not dropped
  await meter.shutdown();
});
