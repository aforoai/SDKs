/**
 * Tests for the Aforo limit in metering-proxy.js (2.9.0): the pre-flight quota
 * check before the upstream is called.
 * Run with: node tests/proxy-preflight.test.js
 *
 * A local HTTP server plays the upstream; https.request is stubbed for the
 * quota check (preflight-quota.js), so nothing leaves the process. Every
 * key, id and metric here is a made-up test value.
 */
'use strict';

const http = require('http');
const https = require('https');
const { EventEmitter } = require('events');
const path = require('path');

// ── upstream ──
const seen = [];
const upstream = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
        seen.push({ method: req.method, url: req.url, body });
        res.writeHead(200, { 'content-type': 'application/json', 'x-upstream': 'ok' });
        res.end(JSON.stringify({ ok: true }));
    });
});

// ── quota check stub (https.request) ──
const q = { calls: [], answers: [], delayMs: 0, error: null };
function answer(status, body) { return { status, body: typeof body === 'string' ? body : JSON.stringify(body) }; }
https.request = (options, onResponse) => {
    const req = new EventEmitter();
    const call = { options, written: '' };
    q.calls.push(call);
    let destroyed = false;
    req.write = (d) => { call.written += d; };
    req.destroy = () => { destroyed = true; };
    req.end = () => {
        const a = q.answers.length > 1 ? q.answers.shift() : q.answers[0];
        setTimeout(() => {
            if (destroyed) return;
            if (q.error) { req.emit('error', new Error(q.error)); return; }
            const res = new EventEmitter();
            res.statusCode = a ? a.status : 200;
            res.setEncoding = () => {};
            onResponse(res);
            res.emit('data', a ? a.body : '{}');
            res.emit('end');
        }, q.delayMs);
    };
    return req;
};
function quota(...answers) { q.calls = []; q.answers = answers; q.delayMs = 0; q.error = null; }
function sentBody(i) { return JSON.parse(q.calls[i].written); }

let passed = 0;
let failed = 0;
function assert(c, msg) { if (c) { passed++; console.log('  PASS: ' + msg); } else { failed++; console.error('  FAIL: ' + msg); } }
function assertEquals(a, e, msg) {
    assert(a === e, a === e ? msg : `${msg} — expected ${JSON.stringify(e)}, got ${JSON.stringify(a)}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const BASE_ENV = {
    UPSTREAM_TIMEOUT_MS: '2000',
    PREFLIGHT_QUOTA_ENABLED: 'true',
    AFORO_ENDPOINT: 'https://ingest.example.test/v1/ingest/batch',
    AFORO_API_KEY: 'test-key-not-real',
    DEFAULT_METRIC: 'test_call_metric',
    MCP_METRIC: 'test_tool_metric',
    PRODUCT_TYPE: 'API',
};
const MANAGED = [
    'PREFLIGHT_QUOTA_ENABLED', 'PREFLIGHT_QUOTA_URL', 'PREFLIGHT_QUOTA_TIMEOUT_MS', 'PREFLIGHT_QUOTA_CACHE_TTL_MS',
    'PREFLIGHT_QUOTA_BATCH', 'PREFLIGHT_QUOTA_FAIL_OPEN', 'PREFLIGHT_QUOTA_PREPAID_FAIL_CLOSED', 'PREFLIGHT_QUOTA_BREAKER_THRESHOLD',
    'PREFLIGHT_QUOTA_BREAKER_COOLDOWN_S', 'AFORO_ENDPOINT', 'AFORO_API_KEY', 'AFORO_API_KEY_SECRET_ARN',
    'AWS_ENDPOINT_URL_SECRETS_MANAGER', 'DEFAULT_METRIC', 'MCP_METRIC', 'TOKEN_METRIC', 'PRODUCT_TYPE',
    'METRIC_MAPPINGS', 'METRIC_NAME_PATTERN', 'SESSION_METRIC',
];

/** A fresh proxy (and fresh preflight caches) loaded with this environment. */
function load(over = {}) {
    for (const k of MANAGED) delete process.env[k];
    for (const [k, v] of Object.entries({ ...BASE_ENV, ...over })) {
        if (v !== undefined) process.env[k] = v;
    }
    for (const f of ['metering-proxy', 'preflight-quota', 'index', 'aws-secret']) {
        delete require.cache[require.resolve(path.join('..', f))];
    }
    return require('../metering-proxy');
}

function event(over = {}) {
    const { authorizer, ...rest } = over;
    return {
        resource: '/{proxy+}',
        path: '/v1/things',
        httpMethod: 'GET',
        headers: { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' },
        multiValueHeaders: null,
        queryStringParameters: null,
        multiValueQueryStringParameters: null,
        requestContext: {
            requestId: 'req-test-1', stage: 'test', resourcePath: '/{proxy+}', httpMethod: 'GET',
            authorizer: authorizer === undefined ? { customerId: 'cust-test-1', keyId: 'key-test-1' } : authorizer,
        },
        body: null,
        isBase64Encoded: false,
        ...rest,
    };
}
function rpc(...msgs) {
    return { httpMethod: 'POST', path: '/mcp', body: JSON.stringify(msgs.length === 1 ? msgs[0] : msgs) };
}
const TOOLS_CALL = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'test_tool', arguments: {} } };

async function capture(fn) {
    const lines = [];
    const orig = process.stdout.write.bind(process.stdout);
    process.stdout.write = (chunk) => { lines.push(String(chunk)); return true; };
    try {
        const result = await fn();
        return { result, lines };
    } finally {
        process.stdout.write = orig;
    }
}

async function run() {
    await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
    BASE_ENV.UPSTREAM_URL = `http://127.0.0.1:${upstream.address().port}/`;
    console.log('\nAWS Lambda metering proxy — Aforo limit (pre-flight quota check) Tests\n');

    console.log('Test Q1: off by default — the quota check is never called');
    let proxy = load({ PREFLIGHT_QUOTA_ENABLED: undefined });
    quota(answer(200, { decision: 'DENY' }));
    let before = seen.length;
    let { result, lines } = await capture(() => proxy.handler(event()));
    assertEquals(result.statusCode, 200, 'call answered by the upstream');
    assertEquals(q.calls.length, 0, 'no quota call');
    assertEquals(seen.length, before + 1, 'upstream called');
    proxy = load({ PREFLIGHT_QUOTA_ENABLED: 'false' });
    await capture(() => proxy.handler(event()));
    assertEquals(q.calls.length, 0, 'PREFLIGHT_QUOTA_ENABLED=false: no quota call');

    console.log('\nTest Q2: DENY → 429 with Retry-After, the upstream is not called, record says refused');
    proxy = load();
    quota(answer(200, { decision: 'DENY', retryAfterMs: 2500, reason: 'Quota used up' }));
    before = seen.length;
    ({ result, lines } = await capture(() => proxy.handler(event())));
    assertEquals(result.statusCode, 429, '429');
    assertEquals(result.headers['Retry-After'], '3', 'Retry-After = retryAfterMs rounded up to seconds');
    assertEquals(JSON.parse(result.body).message, 'Quota used up', 'reason in the body');
    assertEquals(JSON.parse(result.body).retryAfter, 3, 'retryAfter in the body');
    assertEquals(result.isBase64Encoded, false, 'plain body');
    assertEquals(seen.length, before, 'upstream NOT called');
    assertEquals(q.calls.length, 1, 'one quota call');
    const sent = sentBody(0);
    assertEquals(sent.customerId, 'cust-test-1', 'customerId from the authorizer');
    assertEquals(sent.metricName, 'test_call_metric', 'metric = the one aforo-metering bills (DEFAULT_METRIC)');
    assertEquals(q.calls[0].options.hostname, 'ingest.example.test', 'host from AFORO_ENDPOINT');
    assertEquals(q.calls[0].options.path, '/api/v1/quota/check', 'path /api/v1/quota/check');
    assertEquals(q.calls[0].options.method, 'POST', 'POST');
    assertEquals(q.calls[0].options.headers['X-API-Key'], 'test-key-not-real', 'tenant key as X-API-Key');
    assertEquals(q.calls[0].options.headers.Authorization, undefined, 'no Authorization header to Aforo');
    assertEquals(lines.length, 1, 'one usage record');
    let rec = JSON.parse(lines[0]);
    assertEquals(rec.status, 429, 'record status 429');
    assertEquals(rec.refused, 'quota', 'record marked refused');
    {
        const metering = require('../index');
        const built = metering.buildUsageEvent(metering.parseAccessLog(lines[0].trim()), { id: 'x', timestamp: Date.now() });
        assertEquals(built.skip, 'refused before the upstream', 'aforo-metering never bills the refused call (2.9.0: whatever EXCLUDE_STATUS_CODES says)');
    }

    console.log('\nTest Q3: a DENY is cached until its Retry-After; Retry-After capped at 60 s');
    ({ result } = await capture(() => proxy.handler(event())));
    assert(result.statusCode === 429 && q.calls.length === 1, 'second call refused from the cache, no new quota call');
    proxy = load();
    quota(answer(200, { decision: 'DENY', retryAfterMs: 3600000 }));
    ({ result } = await capture(() => proxy.handler(event())));
    assertEquals(result.headers['Retry-After'], '60', 'Retry-After at most 60');
    assertEquals(JSON.parse(result.body).message, 'Quota exceeded', 'default message without a reason');
    proxy = load();
    quota(answer(200, { data: { decision: 'DENY' } }));
    ({ result } = await capture(() => proxy.handler(event())));
    assertEquals(result.headers['Retry-After'], '5', 'no retryAfterMs → 5 s');

    console.log('\nTest Q4: ALLOW and WARN forward the call; the ingestor\'s headers reach the client');
    proxy = load();
    quota(answer(200, { decision: 'ALLOW', headers: { 'X-RateLimit-Remaining': 7 } }));
    before = seen.length;
    ({ result, lines } = await capture(() => proxy.handler(event())));
    assertEquals(result.statusCode, 200, 'ALLOW → upstream answer');
    assertEquals(seen.length, before + 1, 'upstream called');
    assertEquals(result.headers['x-upstream'], 'ok', 'upstream headers kept');
    assertEquals(result.headers['X-RateLimit-Remaining'], '7', 'ingestor header added');
    assertEquals(JSON.parse(lines[0]).refused, undefined, 'record not marked refused');
    proxy = load();
    quota(answer(200, { decision: 'WARN' }));
    ({ result } = await capture(() => proxy.handler(event())));
    assert(result.statusCode === 200 && result.headers['X-RateLimit-Warning'] === 'approaching-limit',
        'WARN → served with X-RateLimit-Warning: approaching-limit');

    console.log('\nTest Q5: MCP — only tools/call is checked, against the tool-call metric');
    proxy = load();
    quota(answer(200, { decision: 'DENY', retryAfterMs: 1000 }));
    for (const method of ['initialize', 'tools/list', 'notifications/initialized']) {
        ({ result } = await capture(() => proxy.handler(event(rpc({ jsonrpc: '2.0', id: 1, method })))));
        assertEquals(result.statusCode, 200, `${method} is never refused`);
    }
    assertEquals(q.calls.length, 0, 'no quota call for initialize / tools/list / notifications');
    ({ result } = await capture(() => proxy.handler(event(rpc(TOOLS_CALL)))));
    assertEquals(result.statusCode, 429, 'tools/call refused on DENY');
    assertEquals(sentBody(0).metricName, 'test_tool_metric', 'tools/call checked against MCP_METRIC');
    proxy = load();
    quota(answer(200, { decision: 'ALLOW' }));
    await capture(() => proxy.handler(event(rpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, TOOLS_CALL, TOOLS_CALL))));
    assertEquals(q.calls.length, 1, 'a batch with tool calls is checked once per metric');

    console.log('\nTest Q6: nothing to check — no customer, OPTIONS, excluded path, unbilled types');
    proxy = load();
    quota(answer(200, { decision: 'DENY' }));
    ({ result } = await capture(() => proxy.handler(event({ authorizer: { customerId: '' } }))));
    assertEquals(result.statusCode, 200, 'no customerId → served');
    ({ result } = await capture(() => proxy.handler(event({ httpMethod: 'OPTIONS' }))));
    assertEquals(result.statusCode, 200, 'OPTIONS → served');
    ({ result } = await capture(() => proxy.handler(event({ path: '/health' }))));
    assertEquals(result.statusCode, 200, '/health (never metered) → served');
    assertEquals(q.calls.length, 0, 'no quota call for any of them');
    proxy = load({ PRODUCT_TYPE: 'MCP_SERVER' });
    ({ result } = await capture(() => proxy.handler(event())));
    assert(result.statusCode === 200 && q.calls.length === 0, 'MCP_SERVER product, plain call (not billed) → not checked');

    console.log('\nTest Q7: METRIC_MAPPINGS picks the metric, as in aforo-metering');
    proxy = load({ METRIC_MAPPINGS: JSON.stringify([{ matchType: 'PREFIX', value: '/v1/things', metricName: 'test_mapped_metric' }]) });
    quota(answer(200, { decision: 'ALLOW' }));
    await capture(() => proxy.handler(event()));
    assertEquals(sentBody(0).metricName, 'test_mapped_metric', 'mapped metric checked');

    console.log('\nTest Q8: AI_AGENT — the call metric and the token metric are both checked');
    proxy = load({ PRODUCT_TYPE: 'AI_AGENT', TOKEN_METRIC: 'test_token_metric' });
    quota(answer(200, { decision: 'ALLOW' }), answer(200, { decision: 'DENY', retryAfterMs: 1000, reason: 'Token quota used up' }));
    const agentAuth = { customerId: 'cust-test-1', agentId: 'agent-test-1' };
    before = seen.length;
    ({ result } = await capture(() => proxy.handler(event({ httpMethod: 'POST', body: '{"prompt":"x"}', authorizer: agentAuth }))));
    assertEquals(q.calls.length, 2, 'two checks');
    assertEquals(sentBody(0).metricName, 'test_call_metric', 'first: the call metric');
    assertEquals(sentBody(1).metricName, 'test_token_metric', 'second: the token metric');
    assert(result.statusCode === 429 && seen.length === before, 'token quota used up → 429, upstream not called');
    quota(answer(200, { decision: 'DENY' }));
    ({ result } = await capture(() => proxy.handler(event({ httpMethod: 'POST', body: '{}', authorizer: { customerId: 'cust-test-1' } }))));
    assert(result.statusCode === 200 && q.calls.length === 0, 'AI_AGENT without an agent id (not billed) → not checked');

    console.log('\nTest Q8b: AI_AGENT session unit — checked with estimatedQuantity 0 (no hold per call)');
    proxy = load({ PRODUCT_TYPE: 'AI_AGENT', TOKEN_METRIC: 'test_token_metric', DEFAULT_METRIC: 'test_session_metric', SESSION_METRIC: 'test_session_metric' });
    quota(answer(200, { decision: 'ALLOW' }));
    ({ result } = await capture(() => proxy.handler(event({ httpMethod: 'POST', body: '{"prompt":"x"}', authorizer: agentAuth }))));
    assertEquals(q.calls.length, 2, 'session + token metrics checked');
    assertEquals(sentBody(0).metricName, 'test_session_metric', 'the session metric is checked');
    assertEquals(sentBody(0).estimatedQuantity, 0, 'with estimatedQuantity 0: the call may add no session');
    assertEquals(sentBody(1).estimatedQuantity, undefined, 'the token metric is checked as before');
    proxy = load({ PRODUCT_TYPE: 'AI_AGENT', TOKEN_METRIC: 'test_token_metric', SESSION_METRIC: 'test_session_metric' });
    quota(answer(200, { decision: 'ALLOW' }));
    ({ result } = await capture(() => proxy.handler(event({ httpMethod: 'POST', body: '{"prompt":"x"}', authorizer: agentAuth }))));
    assertEquals(q.calls.length, 3, 'a separate call metric: call + token + session checked');
    assertEquals(sentBody(0).estimatedQuantity, undefined, 'the per-call metric is held as before');
    assertEquals(sentBody(2).metricName, 'test_session_metric', 'the session metric last');
    assertEquals(sentBody(2).estimatedQuantity, 0, 'with estimatedQuantity 0');
    quota(answer(200, { decision: 'DENY', retryAfterMs: 1000, reason: 'Monthly quota exceeded (5/5 test_session_metric)' }));
    before = seen.length;
    ({ result } = await capture(() => proxy.handler(event({ httpMethod: 'POST', body: '{"prompt":"y"}', authorizer: { customerId: 'cust-test-9', agentId: 'agent-test-2' } }))));
    assert(result.statusCode === 429 && seen.length === before, 'sessions used up → 429, upstream not called');

    console.log('\nTest Q9: the check cannot answer → fail open, unless the customer is prepaid');
    proxy = load({ PREFLIGHT_QUOTA_TIMEOUT_MS: '30' });
    quota(answer(200, { decision: 'DENY' }));
    q.delayMs = 200;
    before = seen.length;
    ({ result } = await capture(() => proxy.handler(event())));
    assert(result.statusCode === 200 && seen.length === before + 1, 'timeout → served (fail open)');
    quota(); q.error = 'ECONNRESET';
    ({ result } = await capture(() => proxy.handler(event())));
    assertEquals(result.statusCode, 200, 'connection error → served');
    quota(answer(500, { decision: 'DENY' }));
    ({ result } = await capture(() => proxy.handler(event())));
    assertEquals(result.statusCode, 200, 'HTTP 500 → served, its body not used');

    proxy = load({ PREFLIGHT_QUOTA_CACHE_TTL_MS: '1' });
    quota(answer(200, { decision: 'ALLOW', prepaid: true }));
    await capture(() => proxy.handler(event()));
    await sleep(5);
    quota(); q.error = 'ECONNRESET';
    before = seen.length;
    ({ result, lines } = await capture(() => proxy.handler(event())));
    assertEquals(result.statusCode, 503, 'prepaid customer → 503 when the check cannot answer');
    assertEquals(result.headers['retry-after'], '1', 'Retry-After: 1');
    assertEquals(seen.length, before, 'upstream NOT called');
    assertEquals(lines.length, 0, 'no usage record for the 503 (never billed)');
    ({ result } = await capture(() => proxy.handler(event({ authorizer: { customerId: 'cust-test-2' } }))));
    assertEquals(result.statusCode, 200, 'another (not prepaid) customer is still served');

    proxy = load({ PREFLIGHT_QUOTA_CACHE_TTL_MS: '1' });
    quota(answer(200, { decision: 'ALLOW', prepaid: true }));
    await capture(() => proxy.handler(event()));
    await sleep(5);
    quota(answer(200, { decision: 'ALLOW', prepaid: false }));
    await capture(() => proxy.handler(event()));
    await sleep(5);
    quota(); q.error = 'ECONNRESET';
    ({ result } = await capture(() => proxy.handler(event())));
    assertEquals(result.statusCode, 200, '"prepaid": false forgets it → fail open again');

    proxy = load({ PREFLIGHT_QUOTA_CACHE_TTL_MS: '1' });
    quota(answer(200, { decision: 'ALLOW', prepaid: true }));
    await capture(() => proxy.handler(event()));
    await sleep(5);
    quota(answer(200, { decision: 'ALLOW' }));
    await capture(() => proxy.handler(event()));
    await sleep(5);
    quota(); q.error = 'ECONNRESET';
    ({ result } = await capture(() => proxy.handler(event())));
    assertEquals(result.statusCode, 503, 'an answer without "prepaid" changes nothing');

    proxy = load({ PREFLIGHT_QUOTA_CACHE_TTL_MS: '1', PREFLIGHT_QUOTA_PREPAID_FAIL_CLOSED: 'false' });
    quota(answer(200, { decision: 'ALLOW', prepaid: true }));
    await capture(() => proxy.handler(event()));
    await sleep(5);
    quota(); q.error = 'ECONNRESET';
    ({ result } = await capture(() => proxy.handler(event())));
    assertEquals(result.statusCode, 200, 'PREFLIGHT_QUOTA_PREPAID_FAIL_CLOSED=false → prepaid customer served too');

    proxy = load({ PREFLIGHT_QUOTA_FAIL_OPEN: 'false' });
    quota(); q.error = 'ECONNRESET';
    ({ result } = await capture(() => proxy.handler(event())));
    assertEquals(result.statusCode, 503, 'PREFLIGHT_QUOTA_FAIL_OPEN=false → 503 for everyone');

    console.log('\nTest Q10: the key cannot be read → the fail mode applies, nothing is sent');
    proxy = load({
        AFORO_API_KEY: undefined,
        AFORO_API_KEY_SECRET_ARN: 'arn:aws:secretsmanager:us-east-1:000000000000:secret:test-key-AbCdEf',
        AWS_ENDPOINT_URL_SECRETS_MANAGER: 'http://127.0.0.1:9',
    });
    quota(answer(200, { decision: 'DENY' }));
    ({ result } = await capture(() => proxy.handler(event())));
    assert(result.statusCode === 200 && q.calls.length === 0, 'unreadable key → served (fail open), no quota call');
    proxy = load({ AFORO_API_KEY: undefined, PREFLIGHT_QUOTA_FAIL_OPEN: 'false' });
    ({ result } = await capture(() => proxy.handler(event())));
    assert(result.statusCode === 503 && q.calls.length === 0, 'no key and fail closed → 503');

    console.log('\nTest Q11: circuit breaker');
    proxy = load({ PREFLIGHT_QUOTA_BREAKER_THRESHOLD: '2', PREFLIGHT_QUOTA_BREAKER_COOLDOWN_S: '1' });
    quota(); q.error = 'ECONNRESET';
    await capture(() => proxy.handler(event()));
    await capture(() => proxy.handler(event()));
    assertEquals(q.calls.length, 2, 'two failures reach the endpoint');
    ({ result } = await capture(() => proxy.handler(event())));
    assert(result.statusCode === 200 && q.calls.length === 2, 'breaker open: not called, fail mode at once (served)');
    await sleep(1050);
    quota(answer(200, { decision: 'DENY', retryAfterMs: 1000 }));
    ({ result } = await capture(() => proxy.handler(event())));
    assert(q.calls.length === 1 && result.statusCode === 429, 'after the cool-down one call probes; its answer applies');
    proxy = load({ PREFLIGHT_QUOTA_BREAKER_THRESHOLD: '0' });
    quota(); q.error = 'ECONNRESET';
    for (let i = 0; i < 7; i++) await capture(() => proxy.handler(event()));
    assertEquals(q.calls.length, 7, 'threshold 0: no breaker');

    console.log('\nTest Q12: quota URL');
    assertEquals(proxy.quotaUrl('https://quota.example.test/x', 'https://a.example.test/v1/ingest/batch'),
        'https://quota.example.test/x', 'PREFLIGHT_QUOTA_URL wins');
    assertEquals(proxy.quotaUrl('', 'https://a.example.test:8443/v1/ingest/batch'),
        'https://a.example.test:8443/api/v1/quota/check', 'else AFORO_ENDPOINT origin + path');
    assertEquals(proxy.quotaUrl('', ''), 'https://api.aforo.ai/api/v1/quota/check', 'else Aforo\'s public endpoint');
    assertEquals(proxy.quotaUrl('', 'http://a.example.test/v1/ingest/batch'),
        'https://api.aforo.ai/api/v1/quota/check', 'a non-https AFORO_ENDPOINT is not used');

    upstream.close();
    console.log('\n── Results: ' + passed + ' passed, ' + failed + ' failed ──\n');
    if (failed > 0) process.exit(1);
}

run().catch((err) => {
    console.error(err);
    process.exit(1);
});
