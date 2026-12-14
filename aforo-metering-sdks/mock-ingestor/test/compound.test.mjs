// Compound ingest (LLM usage capture): /api/v1/ingest/compound/batch and the
// single /api/v1/ingest/compound, validated against schemas.compoundEvent.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { compoundProductTypeProblem, startMockIngestor, measurementKey } from '../src/server.mjs';

let mock;
before(async () => {
  mock = await startMockIngestor({});
});
after(async () => {
  await mock.close();
});
beforeEach(async () => {
  await fetch(`${mock.url}/__control/reset`, { method: 'POST' });
});

const NOW = new Date().toISOString().replace(/\.\d+Z$/, 'Z');
const cid = (n) => `00000000-0000-5000-8000-${String(n).padStart(12, '0')}`;
const cevent = (n, over = {}) => ({
  correlationId: cid(n),
  customerId: 'cust_1',
  occurredAt: NOW,
  model: 'gpt-4.1',
  provider: 'openai',
  productType: 'API',
  metadata: { llm_api: 'openai.chat.completions' },
  measurements: [
    { metricName: 'Agent Input Tokens', quantity: 100, unit: 'tokens', tokenType: 'INPUT' },
    { metricName: 'Agent Output Tokens', quantity: 20, unit: 'tokens', tokenType: 'OUTPUT' },
  ],
  ...over,
});
const post = (events, path = '/api/v1/ingest/compound/batch') =>
  fetch(`${mock.url}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-API-Key': 'ak' }, body: JSON.stringify(path.endsWith('/batch') ? { events } : events[0]) });
const faults = (list) =>
  fetch(`${mock.url}/__control/faults`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ faults: list }) });
const state = async () => (await fetch(`${mock.url}/__control/state`)).json();

test('a compound batch is stored per measurement with the ingestor keys', async () => {
  const res = await post([cevent(1), cevent(2)]);
  assert.equal(res.status, 202);
  const body = await res.json();
  assert.equal(body.data.totalProcessed, 2);
  assert.equal(body.data.results.length, 2);
  assert.ok(body.data.results.every((r) => r.success === true && r.retryable === false && r.accepted === 2));
  const st = await state();
  assert.equal(st.compoundEvents.length, 2);
  assert.deepEqual(st.measurements.map((m) => m.key).slice(0, 2), [`${cid(1)}:Agent Input Tokens:0`, `${cid(1)}:Agent Output Tokens:1`]);
  assert.equal(st.measurements[0].tokenType, 'INPUT');
});

test('a resent event is a duplicate, not a second charge', async () => {
  await post([cevent(1)]);
  const res = await post([cevent(1)]);
  const r = (await res.json()).data.results[0];
  assert.deepEqual([r.success, r.accepted, r.duplicates], [true, 0, 2]);
  const st = await state();
  assert.equal(st.measurements.length, 2);
  assert.equal(st.duplicates, 2);
});

test('one invalid event fails the whole batch with 400, like bean validation', async () => {
  for (const bad of [{ correlationId: 'not-a-uuid' }, { customerId: '' }, { measurements: [] }, { measurements: [{ metricName: 'x', quantity: 0 }] }]) {
    const res = await post([cevent(1), cevent(2, bad)]);
    assert.equal(res.status, 400, JSON.stringify(bad));
  }
  assert.equal((await state()).measurements.length, 0);
});

test('perEvent faults answer retryable and rejected results; a resend fills the gap once', async () => {
  await faults([{ match: 'compound', perEvent: [{ index: 0, retryable: true, partial: true, message: 'busy' }, { index: 1, retryable: false, message: 'refused' }] }]);
  const first = (await (await post([cevent(1), cevent(2), cevent(3)])).json()).data.results;
  assert.deepEqual(first.map((r) => [r.success, r.retryable]), [[true, true], [false, false], [true, false]]);
  const again = (await (await post([cevent(1)])).json()).data.results[0];
  assert.deepEqual([again.accepted, again.duplicates], [1, 1]);
  const keys = (await state()).measurements.map((m) => m.key).filter((k) => k.startsWith(cid(1)));
  assert.deepEqual(keys.sort(), [`${cid(1)}:Agent Input Tokens:0`, `${cid(1)}:Agent Output Tokens:1`]);
});

test('status and timing faults apply to compound requests only when matched', async () => {
  await faults([{ match: 'compound', status: 503, retryAfter: 1 }]);
  const res = await post([cevent(1)]);
  assert.equal(res.status, 503);
  assert.equal(res.headers.get('retry-after'), '1');
  assert.equal((await post([cevent(1)])).status, 202);
});

test('an event outside the time window is rejected per event, not retryable', async () => {
  const r = (await (await post([cevent(1, { occurredAt: '2020-01-01T00:00:00Z' })])).json()).data.results[0];
  assert.deepEqual([r.success, r.retryable], [false, false]);
});

test('the single compound endpoint answers one event', async () => {
  const res = await post([cevent(7)], '/api/v1/ingest/compound');
  assert.equal(res.status, 202);
  assert.equal((await res.json()).data.accepted, 2);
});

test('measurementKey follows the decomposer formula', () => {
  assert.equal(measurementKey('c', { metricName: 'm' }, 2), 'c:m:2');
  assert.equal(measurementKey('c', { metricName: 'm', dimensionKey: 'd' }, 0), 'c:m:d:0');
});

test('like the production profile: no productType, or a required field missing, refuses that event', async () => {
  const { productType: _drop, ...untyped } = cevent(1);
  const answers = (await (await post([
    untyped,
    cevent(2, { productType: 'AI_AGENT', metadata: { session_id: 's1' } }),
    cevent(3, { productType: 'AI_AGENT', metadata: { agent_id: 'a1', session_id: 's1' } }),
  ])).json()).data.results;
  assert.deepEqual(answers.map((r) => [r.success, r.retryable]), [[false, false], [false, false], [true, false]]);
  assert.match(answers[0].errors[0], /productType is required/);
  assert.match(answers[1].errors[0], /agent_id is required for AI_AGENT events/);
  assert.equal(compoundProductTypeProblem(cevent(4, { productType: 'AGENTIC_API' })), 'AGENTIC_API validation failed: endpoint is required for AGENTIC_API events; method is required for AGENTIC_API events; status_code is required for AGENTIC_API events');
});
