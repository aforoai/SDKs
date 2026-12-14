/**
 * AI_AGENT session unit (2.9.0): SESSION_METRIC is billed once per
 * conversation. A gateway sees calls, not conversations, so a session unit on
 * DEFAULT_METRIC billed every call as a session (found live on AWS: two
 * conversations, five sessions billed). Every call now also sends a session
 * event keyed by customer + agent + session; Aforo keeps the first and drops
 * the rest as duplicates (unique index on tenant + idempotency key).
 * Run with: node tests/agent-session.test.js  (npm test runs it).
 */
'use strict';

process.env.AFORO_ENDPOINT = 'https://aforo.test/v1/ingest/batch';
process.env.AFORO_API_KEY = 'key_test';

let passed = 0;
let failed = 0;
function assert(c, msg) { if (c) { passed++; console.log('  PASS: ' + msg); } else { failed++; console.error('  FAIL: ' + msg); } }
function assertEquals(a, e, msg) {
    assert(a === e, a === e ? msg : `${msg} — expected ${JSON.stringify(e)}, got ${JSON.stringify(a)}`);
}

const MANAGED = ['PRODUCT_TYPE', 'DEFAULT_METRIC', 'TOKEN_METRIC', 'SESSION_METRIC', 'AGENT_ID', 'METRIC_MAPPINGS', 'PREFLIGHT_QUOTA_ENABLED'];
function load(env) {
    for (const m of ['../index', '../metering-proxy']) delete require.cache[require.resolve(m)];
    for (const k of MANAGED) delete process.env[k];
    Object.assign(process.env, { PRODUCT_TYPE: 'AI_AGENT' }, env);
    return { metering: require('../index'), proxy: require('../metering-proxy') };
}

const auth = { customerId: 'cust-1', keyId: 'key-1', subscriptionId: 'sub-1', agentId: 'agent-1' };
const reply = (headers) => ({
    response: { statusCode: 200, headers: { 'Content-Type': 'application/json', ...headers } },
    buf: Buffer.from('{"reply":"ok"}'),
});

/** The events aforo-metering builds from the proxy's record of one call. */
function call(m, { requestId = 'req-1', session, tokens, end = false, who = auth } = {}) {
    const headers = {};
    if (session) headers['X-Aforo-Session-Id'] = session;
    if (tokens) headers['X-Aforo-Quantity'] = String(tokens);
    if (end) headers['x-aforo-session-end'] = 'true';
    const r = reply(headers);
    const event = { httpMethod: 'POST', path: '/agent/chat', requestContext: { requestId, stage: 'test', apiId: 'api1' } };
    const rec = m.proxy.buildRecord(event, who, {}, r.response, r.buf, 10, { message: 'hi' });
    const built = m.metering.buildUsageEvent(m.metering.parseAccessLog(JSON.stringify(rec)), { id: 'cw-' + requestId, timestamp: 1700000000000 });
    return built.events || [];
}
const byMetric = (list, name) => list.filter((e) => e.metricName === name);

console.log('\nAWS Lambda Aforo metering — AI_AGENT session unit (2.9.0)\n');

console.log('Test S1: one conversation, three calls → one session key');
let m = load({ DEFAULT_METRIC: 'Agent Requests', SESSION_METRIC: 'Agent Sessions', TOKEN_METRIC: 'Tokens Consumed' });
const c1 = call(m, { requestId: 'r1', session: 'conv-test-1', tokens: 292 });
const c2 = call(m, { requestId: 'r2', session: 'conv-test-1', tokens: 705 });
const c3 = call(m, { requestId: 'r3', session: 'conv-test-1', tokens: 280 });
assertEquals(c1.length, 3, 'a call sends call + token + session events');
assertEquals(byMetric(c1, 'Agent Requests').length, 1, 'the per-call event still goes to DEFAULT_METRIC');
assertEquals(byMetric(c1, 'Tokens Consumed')[0].quantity, 292, 'the token event is unchanged');
const s1 = byMetric(c1, 'Agent Sessions')[0];
assertEquals(s1.quantity, 1, 'the session event counts 1');
assertEquals(s1.sessionId, 'conv-test-1', 'it carries the session');
assertEquals(s1.agentId, 'agent-1', 'and the agent');
assertEquals(s1.idempotencyKey, 'session:' + s1.traceId, 'its key is the session\'s (derived trace), not the request\'s');
assertEquals(byMetric(c2, 'Agent Sessions')[0].idempotencyKey, s1.idempotencyKey, 'the 2nd call of the conversation sends the same key');
assertEquals(byMetric(c3, 'Agent Sessions')[0].idempotencyKey, s1.idempotencyKey, 'and the 3rd: Aforo keeps one session');
assert(byMetric(c1, 'Agent Requests')[0].idempotencyKey !== byMetric(c2, 'Agent Requests')[0].idempotencyKey,
    'per-call events keep per-request keys (every call still counts there)');

console.log('\nTest S2: a different conversation, agent or customer is a different session');
const other = byMetric(call(m, { requestId: 'r4', session: 'conv-test-2' }), 'Agent Sessions')[0];
assert(other.idempotencyKey !== s1.idempotencyKey, 'another conversation → another key');
const otherAgent = byMetric(call(m, { requestId: 'r5', session: 'conv-test-1', who: { ...auth, agentId: 'agent-2' } }), 'Agent Sessions')[0];
assert(otherAgent.idempotencyKey !== s1.idempotencyKey, 'the same session id under another agent → another key');
const otherCustomer = byMetric(call(m, { requestId: 'r6', session: 'conv-test-1', who: { ...auth, customerId: 'cust-2' } }), 'Agent Sessions')[0];
assert(otherCustomer.idempotencyKey !== s1.idempotencyKey, 'the same session id of another customer → another key (no one joins another\'s session)');

console.log('\nTest S3: no upstream session → each call is its own session');
const n1 = byMetric(call(m, { requestId: 'r7' }), 'Agent Sessions')[0];
const n2 = byMetric(call(m, { requestId: 'r8' }), 'Agent Sessions')[0];
assert(n1 && n2 && n1.idempotencyKey !== n2.idempotencyKey, 'two calls without a session → two sessions');

console.log('\nTest S4: SESSION_END never rides on the session event');
const e1 = call(m, { requestId: 'r9', session: 'conv-end', tokens: 100, end: true });
assertEquals(byMetric(e1, 'Agent Sessions')[0].sessionBoundary, undefined, 'the session event has no boundary (its duplicates are dropped)');
assertEquals(byMetric(e1, 'Tokens Consumed')[0].sessionBoundary, 'SESSION_END', 'the token event carries it');

console.log('\nTest S5: DEFAULT_METRIC = SESSION_METRIC → no separate per-call event');
m = load({ DEFAULT_METRIC: 'Agent Sessions', SESSION_METRIC: 'Agent Sessions', TOKEN_METRIC: 'Tokens Consumed' });
const d1 = call(m, { requestId: 'r10', session: 'conv-x', tokens: 431 });
const d2 = call(m, { requestId: 'r11', session: 'conv-x', tokens: 300, end: true });
assertEquals(byMetric(d1, 'Agent Sessions').length, 1, 'one Agent Sessions event per call, not two');
assertEquals(byMetric(d1, 'Agent Sessions')[0].idempotencyKey, byMetric(d2, 'Agent Sessions')[0].idempotencyKey,
    'keyed per session: the two calls count as one session');
assertEquals(d1.length, 2, 'session + token events');
assertEquals(byMetric(d2, 'Tokens Consumed')[0].sessionBoundary, 'SESSION_END', 'the end still reaches Aforo on the token event');
assertEquals(byMetric(d2, 'Agent Sessions')[0].sessionBoundary, undefined, 'and not on the session event');

console.log('\nTest S6: without SESSION_METRIC nothing changes');
m = load({ DEFAULT_METRIC: 'Agent Sessions', TOKEN_METRIC: 'Tokens Consumed' });
const u1 = call(m, { requestId: 'r12', session: 'conv-y', tokens: 10 });
assertEquals(u1.length, 2, 'call + token events only');
assertEquals(u1[0].idempotencyKey, 'r12', 'the call event keeps the request key (the old behaviour)');

console.log('\nTest S7: only AI_AGENT gets a session event');
m = load({ PRODUCT_TYPE: 'API', DEFAULT_METRIC: 'API Calls', SESSION_METRIC: 'Agent Sessions' });
const a1 = call(m, { requestId: 'r13', session: 'conv-z' });
assertEquals(byMetric(a1, 'Agent Sessions').length, 0, 'an API call sends no session event');

console.log('\nTest S8: the pre-flight check asks about the session metric too');
m = load({ DEFAULT_METRIC: 'Agent Requests', SESSION_METRIC: 'Agent Sessions', TOKEN_METRIC: 'Tokens Consumed' });
const metrics = call(m, { requestId: 'r14', session: 'conv-q' }).map((e) => e.metricName);
assert(metrics.includes('Agent Sessions'), 'buildUsageEvent (which the proxy\'s quota check uses) names the session metric');

console.log('\nTest S9: the upstream never answered (proxy 502/504) → no session is counted');
function failedCall(m, requestId, how) {
    const event = { httpMethod: 'POST', path: '/agent/chat', requestContext: { requestId, stage: 'test', apiId: 'api1' } };
    const status = how === 'timeout' ? 504 : 502;
    const rec = m.proxy.buildRecord(event, auth, {}, { statusCode: status, headers: { 'content-type': 'application/json' } }, Buffer.from('{"message":"x"}'), 25000, { message: 'hi' });
    rec.upstreamFailed = how;
    const built = m.metering.buildUsageEvent(m.metering.parseAccessLog(JSON.stringify(rec)), { id: 'cw-' + requestId, timestamp: 1700000000000 });
    return built;
}
m = load({ DEFAULT_METRIC: 'Agent Requests', SESSION_METRIC: 'Agent Sessions', TOKEN_METRIC: 'Tokens Consumed' });
let f = failedCall(m, 'r15', 'timeout');
assertEquals(byMetric(f.events, 'Agent Sessions').length, 0, 'a timed-out call sends no session event (live: billed as a session under its request id)');
assertEquals(byMetric(f.events, 'Agent Requests').length, 1, 'the call itself is still recorded');
assertEquals(byMetric(f.events, 'Agent Requests')[0].executionStatus, 'TIMEOUT', 'as TIMEOUT');
f = failedCall(m, 'r16', 'error');
assertEquals(byMetric(f.events, 'Agent Sessions').length, 0, 'a failed upstream sends no session event either');
m = load({ DEFAULT_METRIC: 'Agent Sessions', SESSION_METRIC: 'Agent Sessions' });
f = failedCall(m, 'r17', 'timeout');
assert(f.skip && !f.events, 'DEFAULT_METRIC = SESSION_METRIC: nothing is sent for it');
const forged = m.metering.parseAccessLog(JSON.stringify({ requestId: 'x', status: 504, upstreamFailed: 'timeout' }));
assertEquals(forged.upstreamFailed, '', 'only a proxy record can carry upstreamFailed');

console.log('\n── Results: ' + passed + ' passed, ' + failed + ' failed ──\n');
process.exit(failed > 0 ? 1 : 0);
