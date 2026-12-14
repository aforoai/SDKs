'use strict';
/**
 * End-to-end tests of the two shared flows, run through tests/lib/apigee-sim:
 * aforo-access (PreProxyFlowHook) -> the upstream -> aforo-metering
 * (PostProxyFlowHook), with the real bundle XML and scripts.
 *
 * Run: node apigee/tests/flow-tests.cjs   (from aforo-gateway-plugins/)
 */

const path = require('path');
const assert = require('assert');
const { test, section, report } = require('./lib/harness.cjs');
const sim = require('./lib/apigee-sim.cjs');

const ROOT = path.resolve(__dirname, '..');
const ACCESS = sim.loadBundle(path.join(ROOT, 'aforo-access', 'sharedflowbundle'));
const METERING = sim.loadBundle(path.join(ROOT, 'sharedflowbundle'));

const INGEST_URL = 'https://api.aforo.ai/v1/ingest/batch';
const QUOTA_URL = 'https://api.aforo.ai/api/v1/quota/check';
const TENANT = 'tenant-1';
const ORG_URL = 'https://org.aforo.ai';
const TOKEN_STATUS = ORG_URL + '/api/v1/public/gateway/token-status';

const PRODUCTS = {
    'payments-product': {
        type: 'API', proxies: ['payments-proxy'], defaultMetric: 'payments.calls', enforce: 'true',
        mappings: [{ pathPattern: '^/payments/v1/charge', method: 'POST', metricName: 'charges' }],
        productId: 'prod-api'
    },
    'agentic-product': { type: 'AGENTIC_API', proxies: ['agentic-proxy'], defaultMetric: 'agentic.calls', enforce: 'true' },
    'agent-product': { type: 'AI_AGENT', proxies: ['agent-proxy'], defaultMetric: 'agent.calls', agentId: 'agent-cfg', enforce: 'true' },
    'mcp-product': { type: 'MCP_SERVER', proxies: ['mcp-proxy'], defaultMetric: 'tool_calls', enforce: 'true' }
};

const KEYS = {
    'sk_live_cust1': { app: { aforo_customer_id: 'cust-1' }, developer: { aforo_customer_id: 'dev-cust' },
        products: ['payments-product'], appName: 'my-app', email: 'dev@example.com' },
    'sk_live_devonly': { app: {}, developer: { aforo_customer_id: 'cust-dev' }, products: ['payments-product'] },
    'sk_live_noattr': { app: {}, developer: {}, products: ['payments-product'], appName: 'cust-from-name' },
    'sk_live_agentic': { app: { aforo_customer_id: 'cust-2' }, products: ['agentic-product'] },
    'client-secret-agent': { app: { aforo_customer_id: 'cust-3' }, products: ['agent-product'] },
    'client-secret-mcp': { app: { aforo_customer_id: 'cust-4' }, products: ['mcp-product'] }
};

const PROXY_BASEPATH = {
    'payments-proxy': '/payments', 'agentic-proxy': '/agentic', 'agent-proxy': '/agent',
    'mcp-proxy': '/mcp', 'legacy-proxy': '/legacy'
};

function baseKvm(overrides) {
    const kvm = {
        aforo_endpoint: INGEST_URL,
        api_key: 'ak_tenant_ingest',
        tenant_id: TENANT,
        quota_timeout_ms: '1500',
        quota_fail_open: 'true',
        quota_cache_ttl_ms: '1000'
    };
    for (const proxy of ['payments-proxy', 'agentic-proxy', 'agent-proxy', 'mcp-proxy']) kvm['managed_proxy__' + proxy] = 'true';
    for (const [name, p] of Object.entries(PRODUCTS)) {
        kvm['product_type__' + name] = p.type;
        kvm['default_metric__' + name] = p.defaultMetric;
        kvm['enforce_quota__' + name] = p.enforce;
        if (p.mappings) kvm['metric_mappings__' + name] = JSON.stringify(p.mappings);
        if (p.agentId) kvm['agent_id__' + name] = p.agentId;
        if (p.productId) kvm['aforo_product_id__' + name] = p.productId;
    }
    return Object.assign(kvm, overrides || {});
}

function newEnv(opts) {
    opts = opts || {};
    const productProxies = {};
    for (const [name, p] of Object.entries(PRODUCTS)) productProxies[name] = p.proxies;
    return {
        kvm: baseKvm(opts.kvm),
        keys: KEYS,
        productProxies,
        cache: new Map(),
        clock: { now: 1760000000000 },
        quota: opts.quota || (() => ({ status: 200, body: JSON.stringify({ success: true, data: { decision: 'ALLOW' } }) })),
        ingest: opts.ingest || ((req) => ({ status: 202, body: JSON.stringify({ success: true, data: { accepted: JSON.parse(req.body).events.length, failed: 0, errors: [] } }) })),
        jwt: opts.jwt,
        jwtSkipsUnsetAudience: opts.jwtSkipsUnsetAudience,
        tokenStatus: opts.tokenStatus || (() => ({ status: 200, body: JSON.stringify({ revoked: false, reason: null }) })),
        pubsub: opts.pubsub || (() => ({ ok: true })),
        log: [],
        http(req) {
            this.log.push(req);
            if (req.url === QUOTA_URL) return this.quota(req);
            if (req.url === INGEST_URL) return this.ingest(req);
            if (req.url.indexOf(TOKEN_STATUS + '?') === 0) return this.tokenStatus(req);
            return { error: 'unknown url ' + req.url };
        }
    };
}

let seq = 0;

/**
 * One call through Apigee. req: {proxy, verb, suffix, headers, query, body,
 * upstream: {status, headers, body}, errorFlowMetering}
 */
function call(env, req) {
    seq++;
    const proxy = req.proxy || 'payments-proxy';
    const vars = {
        'apiproxy.name': proxy,
        'proxy.basepath': PROXY_BASEPATH[proxy] || '/',
        'proxy.pathsuffix': req.suffix === undefined ? '/v1/accounts' : req.suffix,
        'request.verb': req.verb || 'GET',
        'messageid': req.messageid || ('msg-' + seq),
        'client.received.start.timestamp': String(env.clock.now),
        'system.timestamp': String(env.clock.now),
        'request.content': req.body === undefined ? null : req.body
    };
    for (const [k, v] of Object.entries(req.headers || {})) vars['request.header.' + k] = v;
    for (const [k, v] of Object.entries(req.query || {})) vars['request.queryparam.' + k] = v;
    const msg = new sim.Message(env, vars);
    const before = env.log.length;

    const accessFault = sim.runFlow(ACCESS, msg);
    const out = { msg, accessFault, upstreamCalled: false };
    if (!accessFault) {
        out.upstreamCalled = true;
        out.upstreamHeaders = Object.keys(msg.vars).filter((k) => k.startsWith('request.header.'))
            .reduce((o, k) => { o[k.slice('request.header.'.length).toLowerCase()] = msg.vars[k]; return o; }, {});
        out.upstreamQuery = Object.keys(msg.vars).filter((k) => k.startsWith('request.queryparam.'));
        const up = req.upstream || { status: 200 };
        msg.set('response.status.code', String(up.status));
        msg.set('response.content', up.body === undefined ? '{"ok":true}' : up.body);
        for (const [k, v] of Object.entries(up.headers || {})) msg.set('response.header.' + k, v);
        env.clock.now += 40;
        msg.set('system.timestamp', String(env.clock.now));
        // Apigee: a target 4xx/5xx goes to the error flow and skips the
        // PostProxyFlowHook; metering then runs only from a DefaultFaultRule
        // FlowCallout (errorFlowMetering).
        const errorFlow = up.status >= 400;
        if (!errorFlow || req.errorFlowMetering) out.meteringFault = sim.runFlow(METERING, msg);
    } else if (req.errorFlowMetering) {
        out.meteringFault = sim.runFlow(METERING, msg);
    }
    const mine = env.log.slice(before);
    out.quotaCalls = mine.filter((r) => r.url === QUOTA_URL);
    out.ingestCalls = mine.filter((r) => r.url === INGEST_URL);
    out.revocationCalls = mine.filter((r) => r.url.indexOf(TOKEN_STATUS) === 0);
    out.publishes = msg.publishes || [];
    out.events = out.ingestCalls.length ? JSON.parse(out.ingestCalls[0].body).events
        : (out.publishes.length ? JSON.parse(out.publishes[0].data).events : []);
    return out;
}

const KEY = { 'x-api-key': 'sk_live_cust1' };

// ─────────────────────────────────────────────────────────────────────────
section('Managed proxies, keys and identity (AC1, AC3, AC4)');

test('unmanaged proxy: no key check, no quota, no event', () => {
    const env = newEnv();
    const r = call(env, { proxy: 'legacy-proxy' });
    assert.strictEqual(r.accessFault, null);
    assert.deepStrictEqual(r.msg.trace, ['AforoAccessReadManaged']);
    assert.strictEqual(r.quotaCalls.length, 0);
    assert.strictEqual(r.ingestCalls.length, 0);
});

test('missing key: standard 401, upstream not called, not metered', () => {
    const r = call(newEnv(), { errorFlowMetering: true });
    assert.strictEqual(r.accessFault.status, 401);
    assert.strictEqual(r.accessFault.code, 'oauth.v2.FailedToResolveAPIKey');
    assert.strictEqual(r.upstreamCalled, false);
    assert.strictEqual(r.ingestCalls.length, 0);
});

test('unknown key: 401 InvalidApiKey', () => {
    const r = call(newEnv(), { headers: { 'x-api-key': 'nope' } });
    assert.strictEqual(r.accessFault.status, 401);
    assert.strictEqual(r.accessFault.code, 'oauth.v2.InvalidApiKey');
});

test('key whose API products do not cover this proxy: 401 (per-product access, like Kong ACL)', () => {
    const r = call(newEnv(), { proxy: 'agent-proxy', headers: KEY });
    assert.strictEqual(r.accessFault.status, 401);
    assert.strictEqual(r.accessFault.code, 'oauth.v2.InvalidApiKeyForGivenResource');
});

test('key accepted from header apikey and from query parameter apikey', () => {
    const env = newEnv();
    assert.strictEqual(call(env, { headers: { apikey: 'sk_live_cust1' } }).events[0].customerId, 'cust-1');
    assert.strictEqual(call(env, { query: { apikey: 'sk_live_cust1' } }).events[0].customerId, 'cust-1');
});

test('the upstream never receives the end customer key (hide credentials)', () => {
    const env = newEnv();
    let r = call(env, { headers: { 'x-api-key': 'sk_live_cust1', 'X-Other': 'kept' } });
    assert.strictEqual(r.upstreamHeaders['x-api-key'], undefined);
    assert.strictEqual(r.upstreamHeaders['x-other'], 'kept');
    r = call(env, { headers: { apikey: 'sk_live_cust1' } });
    assert.strictEqual(r.upstreamHeaders.apikey, undefined);
    r = call(env, { query: { apikey: 'sk_live_cust1', page: '2' } });
    assert.deepStrictEqual(r.upstreamQuery, ['request.queryparam.page']);
    assert.ok(r.msg.trace.indexOf('AforoAccessHideCredentials') > r.msg.trace.indexOf('AforoVerifyApiKey'));
});

test('customer = the app attribute aforo_customer_id, never request headers, app name or email', () => {
    const r = call(newEnv(), { headers: Object.assign({ 'X-Customer-Id': 'evil', 'X-Aforo-Customer-Id': 'evil' }, KEY) });
    assert.strictEqual(r.events.length, 1);
    assert.strictEqual(r.events[0].customerId, 'cust-1');
    assert.strictEqual(r.msg.get('aforo.verified.customerSource'), 'app');
});

test('customer falls back to the developer attribute', () => {
    const r = call(newEnv(), { headers: { 'x-api-key': 'sk_live_devonly' } });
    assert.strictEqual(r.events[0].customerId, 'cust-dev');
    assert.strictEqual(r.msg.get('aforo.verified.customerSource'), 'developer');
});

test('verified app without aforo_customer_id: let through, no quota call, no event', () => {
    const r = call(newEnv(), { headers: { 'x-api-key': 'sk_live_noattr' } });
    assert.strictEqual(r.accessFault, null);
    assert.strictEqual(r.upstreamCalled, true);
    assert.strictEqual(r.quotaCalls.length, 0);
    assert.strictEqual(r.ingestCalls.length, 0);
    assert.strictEqual(r.msg.get('aforo.skipReason'), 'no verified customer');
});

test('API product without Aforo settings: let through, unmetered', () => {
    const env = newEnv();
    for (const k of Object.keys(env.kvm)) if (k.endsWith('__payments-product')) delete env.kvm[k];
    const r = call(env, { headers: KEY });
    assert.strictEqual(r.upstreamCalled, true);
    assert.strictEqual(r.ingestCalls.length, 0);
});

// ─────────────────────────────────────────────────────────────────────────
section('Pre-flight quota check');

test('ALLOW: one quota call with customer + billed metric and the tenant headers', () => {
    const r = call(newEnv(), { headers: KEY, verb: 'POST', suffix: '/v1/charge' });
    assert.strictEqual(r.quotaCalls.length, 1);
    const q = r.quotaCalls[0];
    assert.deepStrictEqual(JSON.parse(q.body), { customerId: 'cust-1', metricName: 'charges' });
    assert.strictEqual(q.headers['X-API-Key'], 'ak_tenant_ingest');
    assert.strictEqual(q.headers['X-Tenant-Id'], TENANT);
    assert.strictEqual(r.upstreamCalled, true);
    assert.strictEqual(r.events[0].metricName, 'charges', 'the check asks about the metric the event bills to');
});

test('DENY: 429 with Retry-After = ceil(retryAfterMs/1000) and a JSON body; upstream not called; not metered', () => {
    const env = newEnv({ quota: () => ({ status: 200, body: JSON.stringify({ success: true, data: { decision: 'DENY', reason: 'Quota used up', retryAfterMs: 2500 } }) }) });
    const r = call(env, { headers: KEY, errorFlowMetering: true });
    assert.strictEqual(r.accessFault.status, 429);
    assert.strictEqual(r.accessFault.headers['Retry-After'], '3');
    assert.deepStrictEqual(JSON.parse(r.accessFault.body), { message: 'Quota used up', retryAfter: 3 });
    assert.strictEqual(r.upstreamCalled, false);
    assert.strictEqual(r.ingestCalls.length, 0, 'not metered, even from a DefaultFaultRule FlowCallout');
});

test('DENY Retry-After: at least 1 s; 60 s without retryAfterMs', () => {
    let env = newEnv({ quota: () => ({ status: 200, body: '{"success":true,"data":{"decision":"DENY","retryAfterMs":120}}' }) });
    assert.strictEqual(call(env, { headers: KEY }).accessFault.headers['Retry-After'], '1');
    env = newEnv({ quota: () => ({ status: 200, body: '{"decision":"DENY"}' }) });
    assert.strictEqual(call(env, { headers: KEY }).accessFault.headers['Retry-After'], '60');
});

test('DENY is never cached: the next call asks again', () => {
    const env = newEnv({ quota: () => ({ status: 200, body: '{"success":true,"data":{"decision":"DENY","retryAfterMs":1000}}' }) });
    call(env, { headers: KEY });
    const r = call(env, { headers: KEY });
    assert.strictEqual(r.quotaCalls.length, 1);
    assert.strictEqual(r.accessFault.status, 429);
});

test('ALLOW is cached for quota_cache_ttl_ms (1 s), then asked again', () => {
    const env = newEnv();
    assert.strictEqual(call(env, { headers: KEY }).quotaCalls.length, 1);
    assert.strictEqual(call(env, { headers: KEY }).quotaCalls.length, 0, 'second call within 1 s: cache hit');
    env.clock.now += 1500;
    assert.strictEqual(call(env, { headers: KEY }).quotaCalls.length, 1, 'after the TTL: asked again');
});

test('cache key includes the metric: another metric asks again', () => {
    const env = newEnv();
    call(env, { headers: KEY });
    assert.strictEqual(call(env, { headers: KEY, verb: 'POST', suffix: '/v1/charge' }).quotaCalls.length, 1);
});

test('quota_cache_ttl_ms = 0 turns the cache off', () => {
    const env = newEnv({ kvm: { quota_cache_ttl_ms: '0' } });
    call(env, { headers: KEY });
    assert.strictEqual(call(env, { headers: KEY }).quotaCalls.length, 1);
});

test('WARN: let through, cached, X-RateLimit-Warning on the response (fresh and cached)', () => {
    const env = newEnv({ quota: () => ({ status: 200, body: '{"success":true,"data":{"decision":"WARN"}}' }) });
    let r = call(env, { headers: KEY });
    assert.strictEqual(r.msg.get('response.header.X-RateLimit-Warning'), 'approaching-limit');
    r = call(env, { headers: KEY });
    assert.strictEqual(r.quotaCalls.length, 0);
    assert.strictEqual(r.msg.get('response.header.X-RateLimit-Warning'), 'approaching-limit');
    assert.strictEqual(r.events.length, 1);
});

test('timeout beyond 1500 ms: fail open (served and metered), not cached', () => {
    const env = newEnv({ quota: () => ({ timeoutMs: 2000 }) });
    const r = call(env, { headers: KEY });
    assert.strictEqual(r.accessFault, null);
    assert.strictEqual(r.upstreamCalled, true);
    assert.strictEqual(r.events.length, 1);
    assert.strictEqual(r.msg.get('aforo.access.quotaDecision'), 'UNAVAILABLE');
    assert.strictEqual(call(env, { headers: KEY }).quotaCalls.length, 1, 'nothing cached');
});

test('a 1.2 s answer is still within the 1500 ms timeout', () => {
    const env = newEnv({ quota: () => ({ status: 200, latencyMs: 1200, body: '{"success":true,"data":{"decision":"DENY"}}' }) });
    assert.strictEqual(call(env, { headers: KEY }).accessFault.status, 429);
});

test('500 / unreadable answer: fail open', () => {
    let env = newEnv({ quota: () => ({ status: 500, body: 'oops' }) });
    assert.strictEqual(call(env, { headers: KEY }).upstreamCalled, true);
    env = newEnv({ quota: () => ({ status: 200, body: 'not json' }) });
    assert.strictEqual(call(env, { headers: KEY }).upstreamCalled, true);
});

test('quota_fail_open = false: no answer is a 503 with Retry-After 1, not metered', () => {
    const env = newEnv({ kvm: { quota_fail_open: 'false' }, quota: () => ({ timeoutMs: 5000 }) });
    const r = call(env, { headers: KEY, errorFlowMetering: true });
    assert.strictEqual(r.accessFault.status, 503);
    assert.strictEqual(r.accessFault.headers['Retry-After'], '1');
    assert.strictEqual(r.ingestCalls.length, 0);
});

test('enforce_quota__{p} not "true": no quota call', () => {
    const env = newEnv({ kvm: { 'enforce_quota__payments-product': 'false' } });
    const r = call(env, { headers: KEY });
    assert.strictEqual(r.quotaCalls.length, 0);
    assert.strictEqual(r.events.length, 1);
});

test('excluded path and CORS preflight: no quota call, no event', () => {
    const env = newEnv({ quota: () => ({ status: 200, body: '{"decision":"DENY"}' }) });
    let r = call(env, { headers: KEY, suffix: '/health' });
    assert.strictEqual(r.quotaCalls.length, 0);
    assert.strictEqual(r.upstreamCalled, true);
    assert.strictEqual(r.ingestCalls.length, 0);
    r = call(env, { headers: Object.assign({ 'Access-Control-Request-Method': 'POST' }, KEY), verb: 'OPTIONS' });
    assert.strictEqual(r.quotaCalls.length, 0);
    assert.strictEqual(r.ingestCalls.length, 0);
});

test('quota_check_url from the KVM wins over the derived URL', () => {
    const env = newEnv({ kvm: { quota_check_url: 'https://quota.example/check' } });
    env.http = function (req) { this.log.push(req); return req.url === 'https://quota.example/check' ? { status: 200, body: '{"decision":"DENY"}' } : { status: 202, body: '{}' }; };
    assert.strictEqual(call(env, { headers: KEY }).accessFault.status, 429);
});

// ─────────────────────────────────────────────────────────────────────────
section('API');

test('API: one event, every common field, executionStatus, idempotencyKey = messageid', () => {
    const r = call(newEnv(), { headers: KEY, messageid: 'rrt-123', upstream: { status: 201 } });
    assert.strictEqual(r.ingestCalls.length, 1);
    assert.strictEqual(r.ingestCalls[0].headers['X-API-Key'], 'ak_tenant_ingest');
    assert.strictEqual(r.ingestCalls[0].waits, false, 'async: Apigee does not wait for the ingestor');
    const e = r.events[0];
    assert.strictEqual(e.productType, 'API');
    assert.strictEqual(e.customerId, 'cust-1');
    assert.strictEqual(e.metricName, 'payments.calls');
    assert.strictEqual(e.quantity, 1);
    assert.strictEqual(e.idempotencyKey, 'rrt-123');
    assert.strictEqual(e.executionStatus, 'SUCCESS');
    assert.strictEqual(e.endpointPath, '/payments/v1/accounts');
    assert.strictEqual(e.httpMethod, 'GET');
    assert.strictEqual(e.statusCode, 201);
    // client start -> response: the 5 ms quota call plus the 40 ms upstream
    assert.strictEqual(e.responseTimeMs, 45);
    assert.strictEqual(e.metadata.productId, 'prod-api');
    assert.strictEqual(e.metadata.apiProduct, 'payments-product');
    assert.strictEqual(e.traceId, undefined);
    assert.strictEqual(e.agentId, undefined);
});

test('API: client X-Request-Id never becomes the idempotency key', () => {
    const r = call(newEnv(), { headers: Object.assign({ 'x-request-id': 'same' }, KEY), messageid: 'm-1' });
    assert.strictEqual(r.events[0].idempotencyKey, 'm-1');
    assert.strictEqual(r.events[0].trace.xRequestId, 'same');
});

test('API: a client traceparent stays informational; the type stays API', () => {
    const tp = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
    const e = call(newEnv(), { headers: Object.assign({ traceparent: tp }, KEY) }).events[0];
    assert.strictEqual(e.productType, 'API');
    assert.strictEqual(e.traceId, undefined);
    assert.strictEqual(e.trace.traceparent, tp);
});

test('API: X-Aforo-Quantity from the upstream response; unusable values fall back to 1', () => {
    const env = newEnv();
    assert.strictEqual(call(env, { headers: KEY, upstream: { status: 200, headers: { 'X-Aforo-Quantity': '2.5' } } }).events[0].quantity, 2.5);
    assert.strictEqual(call(env, { headers: KEY, upstream: { status: 200, headers: { 'X-Aforo-Quantity': 'abc' } } }).events[0].quantity, 1);
    assert.strictEqual(call(env, { headers: Object.assign({ 'X-Aforo-Quantity': '999' }, KEY) }).events[0].quantity, 1, 'request header ignored');
});

test('API: quantity_header__{p} overrides the header name', () => {
    const env = newEnv({ kvm: { 'quantity_header__payments-product': 'X-Units' } });
    assert.strictEqual(call(env, { headers: KEY, upstream: { status: 200, headers: { 'X-Units': '7' } } }).events[0].quantity, 7);
});

test('API: quantity_source=response_size bills a chunked body (no Content-Length)', () => {
    const env = newEnv({ kvm: { quantity_source: 'response_size' } });
    assert.strictEqual(call(env, { headers: KEY, upstream: { status: 200, body: 'héllo' } }).events[0].quantity, 6);
    assert.strictEqual(call(env, { headers: KEY, upstream: { status: 200, body: 'x', headers: { 'Content-Length': '1234' } } }).events[0].quantity, 1234);
});

test('API: X-Aforo-Metric from the upstream response names the metric', () => {
    const e = call(newEnv(), { headers: KEY, upstream: { status: 200, headers: { 'X-Aforo-Metric': 'sms_sent' } } }).events[0];
    assert.strictEqual(e.metricName, 'sms_sent');
});

test('API: status_outcomes__{p} overrides the status table', () => {
    const env = newEnv({ kvm: { exclude_status_codes: 'none', 'status_outcomes__payments-product': '{"404":"VALIDATION_FAILED"}' } });
    const e = call(env, { headers: KEY, upstream: { status: 404 }, errorFlowMetering: true }).events[0];
    assert.strictEqual(e.executionStatus, 'VALIDATION_FAILED');
});

test('upstream 5xx: not metered from the hook (error flow); metered as ERROR from a DefaultFaultRule FlowCallout', () => {
    const env = newEnv();
    assert.strictEqual(call(env, { headers: KEY, upstream: { status: 503 } }).ingestCalls.length, 0);
    const e = call(env, { headers: KEY, upstream: { status: 500 }, errorFlowMetering: true }).events[0];
    assert.strictEqual(e.executionStatus, 'ERROR');
    assert.strictEqual(e.statusCode, 500);
});

test('exclude_status_codes default 401,403,429: an upstream 401 is not billed', () => {
    const r = call(newEnv(), { headers: KEY, upstream: { status: 401 }, errorFlowMetering: true });
    assert.strictEqual(r.ingestCalls.length, 0);
});

// ─────────────────────────────────────────────────────────────────────────
section('AGENTIC_API');

const AGENTIC = { proxy: 'agentic-proxy', headers: { 'x-api-key': 'sk_live_agentic' } };

test('AGENTIC_API: traceId from the upstream X-Aforo-Trace-Id', () => {
    const e = call(newEnv(), Object.assign({ upstream: { status: 200, headers: { 'X-Aforo-Trace-Id': 'goal-42' } } }, AGENTIC)).events[0];
    assert.strictEqual(e.productType, 'AGENTIC_API');
    assert.strictEqual(e.traceId, 'goal-42');
    assert.strictEqual(e.executionStatus, 'SUCCESS');
});

test('AGENTIC_API: else the gateway request id (messageid), never the client traceparent', () => {
    const tp = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
    const e = call(newEnv(), { proxy: 'agentic-proxy', messageid: 'rrt-9', headers: { 'x-api-key': 'sk_live_agentic', traceparent: tp, 'X-Aforo-Trace-Id': 'client-picked' } }).events[0];
    assert.strictEqual(e.traceId, 'rrt-9');
});

test('AGENTIC_API: trace_id_header__{p} renames the header; an unusable value skips the event', () => {
    const env = newEnv({ kvm: { 'trace_id_header__agentic-product': 'X-Goal' } });
    assert.strictEqual(call(env, Object.assign({ upstream: { status: 200, headers: { 'X-Goal': 'g1' } } }, AGENTIC)).events[0].traceId, 'g1');
    const r = call(env, Object.assign({ upstream: { status: 200, headers: { 'X-Goal': 'x'.repeat(200) } } }, AGENTIC));
    assert.strictEqual(r.ingestCalls.length, 0);
});

// ─────────────────────────────────────────────────────────────────────────
section('AI_AGENT');

const AGENT = { proxy: 'agent-proxy', headers: { 'x-api-key': 'client-secret-agent' } };

test('AI_AGENT: agentId + sessionId from the upstream response headers; traceId = sessionId', () => {
    const e = call(newEnv(), Object.assign({ upstream: { status: 200, headers: { 'X-Aforo-Agent-Id': 'agent-up', 'X-Aforo-Session-Id': 'sess-1' } } }, AGENT)).events[0];
    assert.strictEqual(e.productType, 'AI_AGENT');
    assert.strictEqual(e.customerId, 'cust-3');
    assert.strictEqual(e.agentId, 'agent-up');
    assert.strictEqual(e.sessionId, 'sess-1');
    assert.strictEqual(e.traceId, 'sess-1');
});

test('AI_AGENT: else agent_id__{p} and messageid; request headers never used', () => {
    const r = call(newEnv(), { proxy: 'agent-proxy', messageid: 'rrt-7', headers: { 'x-api-key': 'client-secret-agent', 'X-Agent-Id': 'evil', 'X-Aforo-Agent-Id': 'evil', 'X-Aforo-Session-Id': 'evil' } });
    const e = r.events[0];
    assert.strictEqual(e.agentId, 'agent-cfg');
    assert.strictEqual(e.sessionId, 'rrt-7');
});

test('AI_AGENT: without agent_id__{p}, the proxy name is the agent (as Kong uses the service)', () => {
    const env = newEnv();
    delete env.kvm['agent_id__agent-product'];
    assert.strictEqual(call(env, AGENT).events[0].agentId, 'agent-proxy');
});

test('AI_AGENT: an unusable X-Aforo-Agent-Id skips the event rather than billing another agent', () => {
    const r = call(newEnv(), Object.assign({ upstream: { status: 200, headers: { 'X-Aforo-Agent-Id': 'a'.repeat(37) } } }, AGENT));
    assert.strictEqual(r.ingestCalls.length, 0);
});

// ─────────────────────────────────────────────────────────────────────────
section('MCP_SERVER');

const MCP = { proxy: 'mcp-proxy', verb: 'POST', suffix: '', headers: { 'x-api-key': 'client-secret-mcp' } };
const rpc = (method, params, id) => ({ jsonrpc: '2.0', id: id === undefined ? 1 : id, method, params });

test('MCP: tools/call is checked and billed: default_metric, agentId = customer, session from Mcp-Session-Id response header', () => {
    const r = call(newEnv(), Object.assign({
        body: JSON.stringify(rpc('tools/call', { name: 'search', _meta: { agent_id: 'evil' } })),
        upstream: { status: 200, headers: { 'Mcp-Session-Id': 'mcp-sess-1' } }
    }, MCP, { headers: { 'x-api-key': 'client-secret-mcp', 'X-Agent-Id': 'evil', 'Mcp-Session-Id': 'client-sess' } }));
    assert.strictEqual(r.quotaCalls.length, 1);
    assert.deepStrictEqual(JSON.parse(r.quotaCalls[0].body), { customerId: 'cust-4', metricName: 'tool_calls' });
    assert.strictEqual(r.events.length, 1);
    const e = r.events[0];
    assert.strictEqual(e.productType, 'MCP_SERVER');
    assert.strictEqual(e.metricName, 'tool_calls');
    assert.strictEqual(e.toolName, 'search');
    assert.strictEqual(e.agentId, 'cust-4');
    assert.strictEqual(e.sessionId, 'mcp-sess-1');
    assert.strictEqual(e.executionStatus, 'SUCCESS');
});

test('MCP: X-Aforo-Agent-Id from the upstream names the agent', () => {
    const e = call(newEnv(), Object.assign({ body: JSON.stringify(rpc('tools/call', { name: 't' })),
        upstream: { status: 200, headers: { 'X-Aforo-Agent-Id': 'agent-9' } } }, MCP)).events[0];
    assert.strictEqual(e.agentId, 'agent-9');
});

test('MCP: initialize / tools/list / ping are never checked, blocked or billed (even when DENY)', () => {
    const env = newEnv({ quota: () => ({ status: 200, body: '{"decision":"DENY"}' }) });
    for (const m of ['initialize', 'tools/list', 'ping', 'notifications/initialized']) {
        const r = call(env, Object.assign({ body: JSON.stringify(rpc(m, {})) }, MCP));
        assert.strictEqual(r.accessFault, null, m);
        assert.strictEqual(r.quotaCalls.length, 0, m);
        assert.strictEqual(r.ingestCalls.length, 0, m);
    }
});

test('MCP: tools/call is blocked 429 on DENY', () => {
    const env = newEnv({ quota: () => ({ status: 200, body: '{"decision":"DENY","retryAfterMs":4000}' }) });
    const r = call(env, Object.assign({ body: JSON.stringify(rpc('tools/call', { name: 't' })) }, MCP));
    assert.strictEqual(r.accessFault.status, 429);
    assert.strictEqual(r.accessFault.headers['Retry-After'], '4');
});

test('MCP: a JSON-RPC batch bills one event per tools/call, with distinct keys', () => {
    const body = JSON.stringify([rpc('tools/call', { name: 'a' }, 1), rpc('ping', {}, 2), rpc('tools/call', { name: 'b' }, 3)]);
    const r = call(newEnv(), Object.assign({ body, messageid: 'rrt-b', upstream: { status: 200, body: JSON.stringify([{ jsonrpc: '2.0', id: 1, result: {} }, { jsonrpc: '2.0', id: 3, error: { code: -32000, message: 'x' } }]) } }, MCP));
    assert.strictEqual(r.events.length, 2);
    assert.deepStrictEqual(r.events.map((e) => e.toolName), ['a', 'b']);
    assert.deepStrictEqual(r.events.map((e) => e.idempotencyKey), ['mcp:tenant-1:rrt-b:1:a', 'mcp:tenant-1:rrt-b:2:b']);
    assert.deepStrictEqual(r.events.map((e) => e.executionStatus), ['SUCCESS', 'ERROR'], 'JSON-RPC error inside a 200');
});

test('MCP: a tools/call without a name is still billed, as "unknown"', () => {
    const r = call(newEnv(), Object.assign({ body: JSON.stringify(rpc('tools/call', null)) }, MCP));
    assert.strictEqual(r.events[0].toolName, 'unknown');
});

test('MCP: a GET (SSE stream) or a non-JSON body bills nothing', () => {
    const env = newEnv();
    assert.strictEqual(call(env, Object.assign({}, MCP, { verb: 'GET' })).ingestCalls.length, 0);
    assert.strictEqual(call(env, Object.assign({ body: 'not json' }, MCP)).ingestCalls.length, 0);
});

test('MCP: a long Mcp-Session-Id is hashed, not dropped', () => {
    const e = call(newEnv(), Object.assign({ body: JSON.stringify(rpc('tools/call', { name: 't' })),
        upstream: { status: 200, headers: { 'Mcp-Session-Id': 's'.repeat(100) } } }, MCP)).events[0];
    assert.ok(/^mcp-[0-9a-f]{56}$/.test(e.sessionId), e.sessionId);
});

// ─────────────────────────────────────────────────────────────────────────
section('Delivery');

test('sync: waits for the 202; a transient per-event error is re-sent once, alone, with the same key', () => {
    let n = 0;
    const env = newEnv({
        kvm: { delivery_mode: 'sync' },
        ingest: (req) => {
            n++;
            const events = JSON.parse(req.body).events;
            if (n === 1) return { status: 202, body: JSON.stringify({ success: true, data: { accepted: 0, failed: events.length, errors: [{ index: 0, message: 'The event could not be stored; retry' }] } }) };
            return { status: 202, body: JSON.stringify({ success: true, data: { accepted: events.length, failed: 0, errors: [] } }) };
        }
    });
    const r = call(env, { headers: KEY, messageid: 'rrt-s' });
    assert.strictEqual(r.ingestCalls.length, 2);
    assert.strictEqual(r.ingestCalls[0].waits, true);
    assert.strictEqual(JSON.parse(r.ingestCalls[1].body).events[0].idempotencyKey, 'rrt-s');
    assert.strictEqual(r.msg.get('aforo.meteringDroppedEvents'), '0');
});

test('sync: a permanent per-event error is dropped and logged, not re-sent', () => {
    const env = newEnv({ kvm: { delivery_mode: 'sync' }, ingest: () => ({ status: 202, body: '{"success":true,"data":{"accepted":0,"failed":1,"errors":[{"index":0,"message":"Unknown metric"}]}}' }) });
    const r = call(env, { headers: KEY });
    assert.strictEqual(r.ingestCalls.length, 1);
    assert.ok(r.msg.prints.some((p) => p.includes('USAGE EVENT REFUSED') && p.includes('Unknown metric')));
});

test('sync: 5xx re-sends the whole batch once; still failing is logged as dropped', () => {
    const env = newEnv({ kvm: { delivery_mode: 'sync' }, ingest: () => ({ status: 503, body: 'down' }) });
    const r = call(env, { headers: KEY });
    assert.strictEqual(r.ingestCalls.length, 2);
    assert.strictEqual(r.msg.get('aforo.meteringDroppedEvents'), '1');
    assert.ok(r.msg.prints.some((p) => p.includes('USAGE EVENT DROPPED')));
});

test('sync: max_retries = 0 never re-sends', () => {
    const env = newEnv({ kvm: { delivery_mode: 'sync', max_retries: '0' }, ingest: () => ({ status: 503 }) });
    assert.strictEqual(call(env, { headers: KEY }).ingestCalls.length, 1);
});

test('async (default): one send, nothing waited for, nothing read back', () => {
    const r = call(newEnv({ ingest: () => ({ status: 503 }) }), { headers: KEY });
    assert.strictEqual(r.ingestCalls.length, 1);
    assert.strictEqual(r.ingestCalls[0].waits, false);
    assert.strictEqual(r.msg.get('aforo.calloutResponse.status.code'), null);
});

const TOPIC = 'projects/my-gcp-project/topics/aforo-metering';

test('pubsub: one Pub/Sub message per call with the events, no HTTP send', () => {
    const r = call(newEnv({ kvm: { delivery_mode: 'pubsub', pubsub_topic: TOPIC } }), { headers: KEY, messageid: 'ps-1' });
    assert.strictEqual(r.ingestCalls.length, 0);
    assert.strictEqual(r.publishes.length, 1);
    assert.strictEqual(r.publishes[0].topic, TOPIC);
    const events = JSON.parse(r.publishes[0].data).events;
    assert.strictEqual(events.length, 1);
    assert.strictEqual(events[0].idempotencyKey, 'ps-1', 'key frozen to messageid, so a redelivered message deduplicates');
    assert.strictEqual(events[0].customerId, 'cust-1');
});

test('pubsub: MCP batch is one message carrying every tools/call event', () => {
    const env = newEnv({ kvm: { delivery_mode: 'pubsub', pubsub_topic: TOPIC } });
    const body = JSON.stringify([
        { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'a' } },
        { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'b' } }
    ]);
    const r = call(env, { proxy: 'mcp-proxy', verb: 'POST', suffix: '', body, headers: { 'x-api-key': 'client-secret-mcp' } });
    assert.strictEqual(r.publishes.length, 1);
    assert.strictEqual(JSON.parse(r.publishes[0].data).events.length, 2);
});

test('pubsub: a failed publish never fails the call', () => {
    const r = call(newEnv({ kvm: { delivery_mode: 'pubsub', pubsub_topic: TOPIC }, pubsub: () => ({ error: 'PERMISSION_DENIED' }) }), { headers: KEY });
    assert.strictEqual(r.meteringFault, null);
    assert.strictEqual(r.publishes.length, 1);
    assert.strictEqual(r.ingestCalls.length, 0);
});

test('pubsub: a projects/x/topics/y KVM value is split for the policy and published to the same topic (F11)', () => {
    const r = call(newEnv({ kvm: { delivery_mode: 'pubsub', pubsub_topic: TOPIC } }), { headers: KEY });
    assert.strictEqual(r.msg.get('private.aforo.pubsubProject'), 'my-gcp-project');
    assert.strictEqual(r.msg.get('private.aforo.pubsubTopicId'), 'aforo-metering');
    assert.strictEqual(r.publishes[0].topic, TOPIC);
});

test('pubsub: a pubsub_topic of another form falls back to async HTTP, nothing published (F11)', () => {
    for (const pubsub_topic of ['aforo-metering', 'projects/p/topics/t/extra', 'projects//topics/t']) {
        const r = call(newEnv({ kvm: { delivery_mode: 'pubsub', pubsub_topic } }), { headers: KEY });
        assert.strictEqual(r.publishes.length, 0, pubsub_topic);
        assert.strictEqual(r.ingestCalls.length, 1, pubsub_topic);
    }
});

test('pubsub: delivers with an http:// aforo_endpoint, which only the HTTP modes use', () => {
    const r = call(newEnv({ kvm: { delivery_mode: 'pubsub', pubsub_topic: TOPIC, aforo_endpoint: 'http://ingest.internal/v1/ingest/batch', quota_check_url: QUOTA_URL } }), { headers: KEY });
    assert.strictEqual(r.publishes.length, 1);
});

test('http:// aforo_endpoint: not sent and not upgraded to https, skipReason says why (F13)', () => {
    for (const delivery_mode of ['async', 'sync']) {
        const env = newEnv({ kvm: { delivery_mode, aforo_endpoint: 'http://api.aforo.ai/v1/ingest/batch', quota_check_url: QUOTA_URL } });
        const r = call(env, { headers: KEY });
        assert.strictEqual(r.upstreamCalled, true, 'the API call still goes through');
        assert.strictEqual(r.ingestCalls.length, 0, delivery_mode);
        assert.ok(/not an https URL/.test(r.msg.get('aforo.skipReason')), r.msg.get('aforo.skipReason'));
    }
});

test('aforo_endpoint with a port and path keeps both; the scheme is matched in any case (F13)', () => {
    const env = newEnv({ kvm: { aforo_endpoint: 'HTTPS://ingest.example:8443/v1/ingest/batch', quota_check_url: QUOTA_URL } });
    call(env, { headers: KEY });
    assert.ok(env.log.some((r) => r.url === 'https://ingest.example:8443/v1/ingest/batch'), JSON.stringify(env.log.map((r) => r.url)));
});

test('http:// quota_check_url: no quota call, quota not enforced, the call goes on (F13)', () => {
    const env = newEnv({ kvm: { quota_check_url: 'http://api.aforo.ai/api/v1/quota/check' } });
    env.quota = () => ({ status: 200, body: '{"decision":"DENY"}' });
    const r = call(env, { headers: KEY });
    assert.strictEqual(r.upstreamCalled, true);
    assert.strictEqual(env.log.filter((x) => /quota/.test(x.url)).length, 0);
});

test('derived quota URL: origin of aforo_endpoint, with its port (F13)', () => {
    const env = newEnv({ kvm: { aforo_endpoint: 'https://ingest.example:8443/v1/ingest/batch' } });
    call(env, { headers: KEY });
    assert.ok(env.log.some((r) => r.url === 'https://ingest.example:8443/api/v1/quota/check'), JSON.stringify(env.log.map((r) => r.url)));
});

test('pubsub without pubsub_topic: falls back to async HTTP delivery, nothing published', () => {
    const r = call(newEnv({ kvm: { delivery_mode: 'pubsub' } }), { headers: KEY });
    assert.strictEqual(r.publishes.length, 0);
    assert.strictEqual(r.ingestCalls.length, 1);
    assert.strictEqual(r.ingestCalls[0].waits, false);
});

test('async and sync never publish to Pub/Sub, even with pubsub_topic set', () => {
    for (const mode of [undefined, 'async', 'sync']) {
        const kvm = { pubsub_topic: TOPIC };
        if (mode) kvm.delivery_mode = mode;
        const r = call(newEnv({ kvm }), { headers: KEY });
        assert.strictEqual(r.publishes.length, 0, String(mode));
        assert.strictEqual(r.ingestCalls.length >= 1, true, String(mode));
    }
});

test('refused or unmetered calls publish nothing', () => {
    const env = newEnv({ kvm: { delivery_mode: 'pubsub', pubsub_topic: TOPIC } });
    assert.strictEqual(call(env, {}).publishes.length, 0, 'missing key: 401');
    assert.strictEqual(call(env, { headers: KEY, suffix: '/health' }).publishes.length, 0, 'excluded path');
});

// ─────────────────────────────────────────────────────────────────────────
section('LLM token usage (x-aforo-*-tokens response headers, LLM-USAGE-SPEC section 9)');

// Apigee reads response.header.<name> without regard to case; the simulator
// matches names exactly, so these tests send the spec's lower-case names.
const ALL_TOKENS = {
    'x-aforo-input-tokens': '176', 'x-aforo-output-tokens': '172', 'x-aforo-cache-read-tokens': '1024',
    'x-aforo-cache-write-tokens': '64', 'x-aforo-reasoning-tokens': '128',
    'x-aforo-model': 'o4-mini-2025-04-16', 'x-aforo-model-provider': 'openai'
};
const tokenEventsOf = (r) => r.events.filter((e) => e.tokenType !== undefined);

test('tokens: one event per type above 0, in the order INPUT, OUTPUT, CACHE_READ, CACHE_WRITE, REASONING, after the call event', () => {
    const r = call(newEnv(), { headers: KEY, messageid: 'rrt-tok', upstream: { status: 200, headers: ALL_TOKENS } });
    assert.strictEqual(r.ingestCalls.length, 1, 'one batch: the call and its tokens');
    assert.strictEqual(r.events.length, 6);
    assert.strictEqual(r.events[0].metricName, 'payments.calls');
    assert.strictEqual(r.events[0].tokenType, undefined);
    const t = tokenEventsOf(r);
    assert.deepStrictEqual(t.map((e) => e.tokenType), ['INPUT', 'OUTPUT', 'CACHE_READ', 'CACHE_WRITE', 'REASONING']);
    assert.deepStrictEqual(t.map((e) => e.quantity), [176, 172, 1024, 64, 128]);
    assert.deepStrictEqual(t.map((e) => e.metricName), ['Agent Input Tokens', 'Agent Output Tokens',
        'Agent Cache Read Tokens', 'Agent Cache Write Tokens', 'Agent Reasoning Tokens']);
    assert.deepStrictEqual(t.map((e) => e.idempotencyKey), ['rrt-tok:tokens:INPUT', 'rrt-tok:tokens:OUTPUT',
        'rrt-tok:tokens:CACHE_READ', 'rrt-tok:tokens:CACHE_WRITE', 'rrt-tok:tokens:REASONING']);
    for (const e of t) {
        assert.strictEqual(e.productType, 'API');
        assert.strictEqual(e.customerId, 'cust-1');
        assert.strictEqual(e.model, 'o4-mini-2025-04-16');
        assert.strictEqual(e.provider, 'openai');
        assert.strictEqual(e.executionStatus, 'SUCCESS');
        assert.strictEqual(e.statusCode, 200);
        assert.strictEqual(e.endpointPath, '/payments/v1/accounts');
        assert.strictEqual(e.metadata.unit, 'tokens');
        assert.strictEqual(e.metadata.productId, 'prod-api');
    }
    assert.strictEqual(r.events[0].metadata.unit, undefined, 'the call event is not a token event');
    assert.strictEqual(r.msg.get('aforo.eventCount'), '6');
});

test('tokens: a type at 0 or missing adds nothing; model and provider are optional', () => {
    const r = call(newEnv(), { headers: KEY, upstream: { status: 200, headers: { 'x-aforo-input-tokens': '0', 'x-aforo-output-tokens': '9' } } });
    const t = tokenEventsOf(r);
    assert.strictEqual(t.length, 1);
    assert.strictEqual(t[0].tokenType, 'OUTPUT');
    assert.strictEqual(t[0].quantity, 9);
    assert.strictEqual(t[0].model, undefined);
    assert.strictEqual(t[0].provider, undefined);
});

test('tokens: all counts 0 or no headers: only the call event', () => {
    const env = newEnv();
    assert.strictEqual(call(env, { headers: KEY }).events.length, 1);
    const zero = { 'x-aforo-input-tokens': '0', 'x-aforo-output-tokens': '0', 'x-aforo-model': 'gpt-4o' };
    assert.strictEqual(call(env, { headers: KEY, upstream: { status: 200, headers: zero } }).events.length, 1);
});

test('tokens: a value that is not a non-negative integer reads as 0 (and is logged)', () => {
    const env = newEnv();
    for (const bad of ['-5', '12.5', '1e3', 'abc', '+7', '0x10', '']) {
        const r = call(env, { headers: KEY, upstream: { status: 200, headers: { 'x-aforo-input-tokens': bad, 'x-aforo-output-tokens': '3' } } });
        const t = tokenEventsOf(r);
        assert.deepStrictEqual(t.map((e) => e.tokenType), ['OUTPUT'], 'value ' + JSON.stringify(bad));
        if (bad !== '') assert.ok(r.msg.prints.some((p) => p.includes('x-aforo-input-tokens')), 'logged ' + bad);
    }
    const spaced = call(env, { headers: KEY, upstream: { status: 200, headers: { 'x-aforo-input-tokens': ' 42 ' } } });
    assert.strictEqual(tokenEventsOf(spaced)[0].quantity, 42, 'surrounding spaces are trimmed');
    const lead = call(env, { headers: KEY, upstream: { status: 200, headers: { 'x-aforo-input-tokens': '007' } } });
    assert.strictEqual(tokenEventsOf(lead)[0].quantity, 7);
});

test('tokens: a count the ingestor would refuse drops that token event only; the call is still billed', () => {
    const r = call(newEnv(), { headers: KEY, upstream: { status: 200, headers: { 'x-aforo-input-tokens': '100000000000000', 'x-aforo-output-tokens': '5' } } });
    assert.deepStrictEqual(r.events.map((e) => e.tokenType || 'call'), ['call', 'OUTPUT']);
    assert.ok(/quantity not > 0 or too large/.test(r.msg.get('aforo.skipReason')));
});

test('tokens: model cut to 128 and provider to 64 characters; control characters percent-encoded', () => {
    const r = call(newEnv(), { headers: KEY, upstream: { status: 200, headers: {
        'x-aforo-input-tokens': '1', 'x-aforo-model': 'm'.repeat(200), 'x-aforo-model-provider': 'p\u0001' + 'q'.repeat(100)
    } } });
    const e = tokenEventsOf(r)[0];
    assert.strictEqual(e.model, 'm'.repeat(128));
    assert.strictEqual(e.provider.length, 64);
    assert.ok(e.provider.startsWith('p%01q'));
});

test('tokens: request headers never count (the client cannot bill itself or anyone else)', () => {
    const r = call(newEnv(), { headers: Object.assign({}, KEY, ALL_TOKENS) });
    assert.strictEqual(r.events.length, 1);
});

test('tokens: token_metrics then token_metrics__{p} rename types; unusable entries keep the earlier name', () => {
    const env = newEnv({ kvm: {
        token_metrics: JSON.stringify({ INPUT: 'llm.input', output: 'llm.output', CACHE_READ: 'llm.cache_read', BOGUS: 'x' }),
        'token_metrics__payments-product': JSON.stringify({ OUTPUT: 'pay.output', CACHE_READ: '', REASONING: 'bad\u0007name' })
    } });
    const t = tokenEventsOf(call(env, { headers: KEY, upstream: { status: 200, headers: ALL_TOKENS } }));
    assert.deepStrictEqual(t.map((e) => e.metricName), ['llm.input', 'pay.output', 'llm.cache_read',
        'Agent Cache Write Tokens', 'Agent Reasoning Tokens']);
});

test('tokens: token_metrics that is not a JSON object is ignored, with a log line', () => {
    const env = newEnv({ kvm: { token_metrics: '["INPUT"]', 'token_metrics__payments-product': 'not json' } });
    const r = call(env, { headers: KEY, upstream: { status: 200, headers: { 'x-aforo-input-tokens': '2' } } });
    assert.strictEqual(tokenEventsOf(r)[0].metricName, 'Agent Input Tokens');
    assert.ok(r.msg.prints.some((p) => p.includes('token_metrics is not a JSON object')));
    assert.ok(r.msg.prints.some((p) => p.includes('token_metrics__{p} is not a JSON object')));
});

test('tokens: an unbilled call bills no tokens (excluded status, refused, no verified customer)', () => {
    const env = newEnv();
    const excluded = call(env, { headers: KEY, upstream: { status: 401, headers: ALL_TOKENS }, errorFlowMetering: true });
    assert.strictEqual(excluded.ingestCalls.length, 0);
    const refused = call(newEnv({ quota: () => ({ status: 200, body: '{"success":true,"data":{"decision":"DENY"}}' }) }),
        { headers: KEY, upstream: { status: 200, headers: ALL_TOKENS } });
    assert.strictEqual(refused.ingestCalls.length, 0);
    const anonymous = call(env, { headers: { 'x-api-key': 'sk_live_noattr' }, upstream: { status: 200, headers: ALL_TOKENS } });
    assert.strictEqual(anonymous.ingestCalls.length, 0);
});

test('tokens: an upstream 5xx metered from a DefaultFaultRule carries its tokens as ERROR', () => {
    const r = call(newEnv(), { headers: KEY, upstream: { status: 500, headers: { 'x-aforo-input-tokens': '30' } }, errorFlowMetering: true });
    const t = tokenEventsOf(r);
    assert.strictEqual(t.length, 1);
    assert.strictEqual(t[0].executionStatus, 'ERROR');
    assert.strictEqual(t[0].statusCode, 500);
});

test('tokens: AGENTIC_API token events share the call trace', () => {
    const r = call(newEnv(), Object.assign({ messageid: 'rrt-ag', upstream: { status: 200, headers: { 'X-Aforo-Trace-Id': 'goal-7', 'x-aforo-output-tokens': '11' } } }, AGENTIC));
    const t = tokenEventsOf(r);
    assert.strictEqual(t.length, 1);
    assert.strictEqual(t[0].productType, 'AGENTIC_API');
    assert.strictEqual(t[0].traceId, 'goal-7');
    assert.strictEqual(t[0].idempotencyKey, 'rrt-ag:tokens:OUTPUT');
});

test('tokens: AI_AGENT token events bill to the call agent and session', () => {
    const r = call(newEnv(), Object.assign({ upstream: { status: 200, headers: {
        'X-Aforo-Agent-Id': 'agent-up', 'X-Aforo-Session-Id': 'sess-9', 'x-aforo-input-tokens': '40', 'x-aforo-output-tokens': '8'
    } } }, AGENT));
    const t = tokenEventsOf(r);
    assert.strictEqual(t.length, 2);
    for (const e of t) {
        assert.strictEqual(e.productType, 'AI_AGENT');
        assert.strictEqual(e.agentId, 'agent-up');
        assert.strictEqual(e.sessionId, 'sess-9');
        assert.strictEqual(e.traceId, 'sess-9');
    }
});

test('tokens: MCP_SERVER token events take the first tools/call (tool, agent, session), never its run time', () => {
    const body = JSON.stringify([rpc('tools/call', { name: 'search' }, 1), rpc('tools/call', { name: 'fetch' }, 2)]);
    const r = call(newEnv(), Object.assign({ body, messageid: 'rrt-mcp', upstream: { status: 200, headers: {
        'Mcp-Session-Id': 'mcp-s', 'x-aforo-input-tokens': '12'
    } } }, MCP));
    assert.deepStrictEqual(r.events.map((e) => e.tokenType || e.toolName), ['search', 'fetch', 'INPUT']);
    const t = tokenEventsOf(r)[0];
    assert.strictEqual(t.productType, 'MCP_SERVER');
    assert.strictEqual(t.toolName, 'search');
    assert.strictEqual(t.agentId, 'cust-4');
    assert.strictEqual(t.sessionId, 'mcp-s');
    assert.strictEqual(t.executionDurationMs, undefined);
    assert.strictEqual(t.idempotencyKey, 'rrt-mcp:tokens:INPUT');
});

test('tokens: an MCP request with no tools/call bills no tokens', () => {
    const r = call(newEnv(), Object.assign({ body: JSON.stringify(rpc('tools/list', {})), upstream: { status: 200, headers: ALL_TOKENS } }, MCP));
    assert.strictEqual(r.ingestCalls.length, 0);
});

test('tokens: pubsub carries the token events in the same message as the call', () => {
    const r = call(newEnv({ kvm: { delivery_mode: 'pubsub', pubsub_topic: TOPIC } }),
        { headers: KEY, upstream: { status: 200, headers: { 'x-aforo-input-tokens': '5', 'x-aforo-reasoning-tokens': '2' } } });
    assert.strictEqual(r.publishes.length, 1);
    assert.deepStrictEqual(r.events.map((e) => e.tokenType || 'call'), ['call', 'INPUT', 'REASONING']);
});

test('tokens: sync re-sends a transient per-event error on a token event with the same key', () => {
    let n = 0;
    const env = newEnv({
        kvm: { delivery_mode: 'sync' },
        ingest: (req) => {
            n++;
            const events = JSON.parse(req.body).events;
            if (n === 1) return { status: 202, body: JSON.stringify({ success: true, data: { accepted: events.length - 1, failed: 1, errors: [{ index: 1, message: 'The event could not be stored; retry' }] } }) };
            return { status: 202, body: JSON.stringify({ success: true, data: { accepted: events.length, failed: 0, errors: [] } }) };
        }
    });
    const r = call(env, { headers: KEY, messageid: 'rrt-ts', upstream: { status: 200, headers: { 'x-aforo-input-tokens': '5' } } });
    assert.strictEqual(r.ingestCalls.length, 2);
    const resent = JSON.parse(r.ingestCalls[1].body).events;
    assert.strictEqual(resent.length, 1);
    assert.strictEqual(resent[0].idempotencyKey, 'rrt-ts:tokens:INPUT');
    assert.strictEqual(r.msg.get('aforo.meteringDroppedEvents'), '0');
});

// ─────────────────────────────────────────────────────────────────────────
section('Optional Aforo JWT');

const AUD = 'https://api.aforo.ai';
function audienceEnv(kvm, extra) {
    return newEnv(Object.assign({
        kvm: Object.assign({ jwt_validation_enabled: 'true', aforo_jwks_uri: 'u', aforo_jwt_issuer: 'i' }, kvm),
        jwt: (token) => ({
            string: { aud: AUD, tenant_id: TENANT },
            array: { aud: ['https://other.example', AUD], tenant_id: TENANT },
            wrong: { aud: 'https://other.example', tenant_id: TENANT },
            prefix: { aud: AUD + '/v1', tenant_id: TENANT },
            none: { tenant_id: TENANT }
        })[token] || null
    }, extra || {}));
}
const withToken = (t) => ({ headers: Object.assign({ authorization: 'Bearer ' + t }, KEY) });

test('jwt_audience (G326): aud as a string or in an array is accepted; wrong, longer or missing is 401 and not metered', () => {
    for (const t of ['string', 'array']) {
        const r = call(audienceEnv({ jwt_audience: AUD }), withToken(t));
        assert.strictEqual(r.accessFault, null, t);
        assert.strictEqual(r.events.length, 1, t);
    }
    for (const t of ['wrong', 'prefix', 'none']) {
        const r = call(audienceEnv({ jwt_audience: AUD }), withToken(t));
        assert.strictEqual(r.accessFault && r.accessFault.status, 401, t);
        assert.strictEqual(r.events.length, 0, t);
    }
});

test('jwt_audience not set or blank: every JWT is refused, also if VerifyJWT skips an unset audience', () => {
    for (const kvm of [{}, { jwt_audience: '' }, { jwt_audience: '  ' }]) {
        assert.strictEqual(call(audienceEnv(kvm), withToken('string')).accessFault.status, 401);
    }
    const r = call(audienceEnv({}, { jwtSkipsUnsetAudience: true }), withToken('string'));
    assert.strictEqual(r.accessFault.status, 401);
    assert.strictEqual(JSON.parse(r.accessFault.body).error_description, 'AUDIENCE_NOT_CONFIGURED');
    assert.strictEqual(r.events.length, 0);
});

test('jwt_audience not set with jwt_validation_enabled off: nothing changes', () => {
    const r = call(newEnv(), { headers: KEY });
    assert.strictEqual(r.accessFault, null);
    assert.strictEqual(r.events.length, 1);
});

test('jwt_validation_enabled: claims copied, keyId in metadata, headers forwarded', () => {
    const env = newEnv({
        kvm: { jwt_validation_enabled: 'true', aforo_jwks_uri: 'https://auth.aforo.ai/jwks', aforo_jwt_issuer: 'https://auth.aforo.ai', jwt_audience: AUD },
        jwt: (token, cfg) => (token === 'good' && cfg.jwksUri && cfg.issuer ? { aud: AUD, tenant_id: TENANT, customer_id: 'cust-1', key_id: 'key-7' } : null)
    });
    const r = call(env, { headers: Object.assign({ authorization: 'Bearer good' }, KEY) });
    assert.strictEqual(r.accessFault, null);
    assert.strictEqual(r.events[0].metadata.keyId, 'key-7');
    assert.strictEqual(r.upstreamHeaders['x-key-id'], 'key-7');
    assert.strictEqual(r.events[0].customerId, 'cust-1', 'still the app attribute');
});

test('jwt_validation_enabled: no token 401; token for another tenant 401', () => {
    const env = newEnv({
        kvm: { jwt_validation_enabled: 'true', aforo_jwks_uri: 'u', aforo_jwt_issuer: 'i', jwt_audience: AUD },
        jwt: (token) => (token === 'other' ? { aud: AUD, tenant_id: 'tenant-2' } : null)
    });
    assert.strictEqual(call(env, { headers: KEY }).accessFault.status, 401);
    const r = call(env, { headers: Object.assign({ authorization: 'Bearer other' }, KEY) });
    assert.strictEqual(r.accessFault.status, 401);
    assert.strictEqual(JSON.parse(r.accessFault.body).error, 'invalid_token');
});

// ─────────────────────────────────────────────────────────────────────────
section('JWT revocation (token-status, same contract as Azure APIM)');

const JWT_KVM = { jwt_validation_enabled: 'true', aforo_jwks_uri: 'u', aforo_jwt_issuer: 'i', jwt_audience: AUD, aforo_org_service_url: ORG_URL + '/' };
const EXP = Math.floor(1760000000000 / 1000) + 600;
function jwtEnv(opts) {
    opts = opts || {};
    return newEnv({
        kvm: Object.assign({}, JWT_KVM, opts.kvm || {}),
        jwt: (token) => ({
            good: { aud: AUD, tenant_id: TENANT, jti: 'jti-1', key_id: 'key-7', client_id: 'cli 1', exp: EXP },
            nojti: { aud: AUD, tenant_id: TENANT },
            other: { aud: AUD, tenant_id: 'tenant-2', jti: 'jti-9' }
        })[token] || null,
        tokenStatus: opts.tokenStatus
    });
}
const BEARER = (t) => Object.assign({ authorization: 'Bearer ' + (t || 'good') }, KEY);

test('not revoked: one GET with X-API-Key and the claims, cached for jti_cache_seconds, then asked again', () => {
    const env = jwtEnv();
    const r1 = call(env, { headers: BEARER() });
    assert.strictEqual(r1.accessFault, null);
    assert.strictEqual(r1.revocationCalls.length, 1);
    const c = r1.revocationCalls[0];
    assert.strictEqual(c.method, 'GET');
    assert.strictEqual(c.url, TOKEN_STATUS + '?jti=jti-1&keyId=key-7&clientId=cli%201');
    assert.deepStrictEqual(c.headers, { 'X-API-Key': 'ak_tenant_ingest' });
    assert.strictEqual(r1.events.length, 1, 'metered');
    assert.strictEqual(call(env, { headers: BEARER() }).revocationCalls.length, 0, 'cache hit');
    env.clock.now += 31000;
    assert.strictEqual(call(env, { headers: BEARER() }).revocationCalls.length, 1, 'asked again after 30 s');
});

test('revoked: 401 invalid_token, not metered, kept until exp', () => {
    let calls = 0;
    const env = jwtEnv({ tokenStatus: () => { calls++; return { status: 200, body: JSON.stringify({ success: true, data: { revoked: true, reason: 'TOKEN_REVOKED' } }) }; } });
    const r = call(env, { headers: BEARER(), errorFlowMetering: false });
    assert.strictEqual(r.accessFault.status, 401);
    assert.deepStrictEqual(JSON.parse(r.accessFault.body), { error: 'invalid_token', error_description: 'Token has been revoked' });
    assert.strictEqual(r.upstreamCalled, false);
    assert.strictEqual(r.ingestCalls.length, 0);
    env.clock.now += 500 * 1000;
    assert.strictEqual(call(env, { headers: BEARER() }).accessFault.status, 401);
    assert.strictEqual(calls, 1, 'answered from the cache until exp');
    env.clock.now += 200 * 1000;
    call(env, { headers: BEARER() });
    assert.strictEqual(calls, 2, 'asked again after exp');
});

test('no answer: fail open; three failures open the breaker for 30 s', () => {
    let calls = 0;
    const env = jwtEnv({ tokenStatus: () => { calls++; return { status: 503, body: '' }; } });
    for (let i = 0; i < 3; i++) {
        const r = call(env, { headers: BEARER() });
        assert.strictEqual(r.accessFault, null, 'let through ' + i);
        assert.strictEqual(r.events.length, 1);
    }
    assert.strictEqual(calls, 3);
    const r4 = call(env, { headers: BEARER() });
    assert.strictEqual(r4.accessFault, null);
    assert.strictEqual(calls, 3, 'breaker open: no call');
    assert.ok(r4.msg.prints.some((p) => /revocation check: no answer \(breaker open/.test(p)), r4.msg.prints.join('\n'));
    env.clock.now += 31000;
    call(env, { headers: BEARER() });
    assert.strictEqual(calls, 4, 'asked again after the breaker window');
});

test('a timeout and an unreadable body count as no answer; an answer resets nothing it should not', () => {
    const answers = [{ error: 'timeout' }, { status: 200, body: 'nope' }, { status: 200, body: '{"revoked":"no"}' }, { status: 200, body: '{"revoked":false}' }];
    let i = 0;
    const env = jwtEnv({ kvm: { jti_breaker_failures: '5' }, tokenStatus: () => answers[i++] });
    for (let n = 0; n < 4; n++) assert.strictEqual(call(env, { headers: BEARER() }).accessFault, null);
    assert.strictEqual(i, 4);
    assert.strictEqual(call(env, { headers: BEARER() }).revocationCalls.length, 0, 'the OK answer is cached');
});

test('jti_check_fallback = DENY: no answer is a 503 with Retry-After 5, not metered', () => {
    const env = jwtEnv({ kvm: { jti_check_fallback: 'deny' }, tokenStatus: () => ({ error: 'connection refused' }) });
    const r = call(env, { headers: BEARER() });
    assert.strictEqual(r.accessFault.status, 503);
    assert.strictEqual(r.accessFault.headers['Retry-After'], '5');
    assert.deepStrictEqual(JSON.parse(r.accessFault.body), { error: 'temporarily_unavailable', error_description: 'REVOCATION_CHECK_UNAVAILABLE' });
    assert.strictEqual(r.ingestCalls.length, 0);
});

test('not checked: jti_check_enabled = false, a token without jti or key_id, a token for another tenant', () => {
    const off = jwtEnv({ kvm: { jti_check_enabled: 'false' } });
    assert.strictEqual(call(off, { headers: BEARER() }).revocationCalls.length, 0);
    const env = jwtEnv();
    const r = call(env, { headers: BEARER('nojti') });
    assert.strictEqual(r.accessFault, null);
    assert.strictEqual(r.revocationCalls.length, 0);
    const other = call(env, { headers: BEARER('other') });
    assert.strictEqual(other.accessFault.status, 401);
    assert.strictEqual(JSON.parse(other.accessFault.body).error_description, 'The token was not issued for this tenant');
    assert.strictEqual(other.revocationCalls.length, 0, 'the tenant check runs first');
    const plain = newEnv();
    assert.strictEqual(call(plain, { headers: KEY }).revocationCalls.length, 0, 'jwt_validation off: never');
});

test('aforo_org_service_url missing: no call; ALLOW lets through and logs, DENY answers 503', () => {
    const allow = jwtEnv({ kvm: { aforo_org_service_url: '' } });
    const r = call(allow, { headers: BEARER() });
    assert.strictEqual(r.accessFault, null);
    assert.strictEqual(r.revocationCalls.length, 0);
    assert.ok(r.msg.prints.some((p) => /aforo_org_service_url is not set/.test(p)));
    const deny = jwtEnv({ kvm: { aforo_org_service_url: '', jti_check_fallback: 'DENY' } });
    assert.strictEqual(call(deny, { headers: BEARER() }).accessFault.status, 503);
});

test('http:// aforo_org_service_url: never called, not upgraded; counts as no answer (F13)', () => {
    const allow = jwtEnv({ kvm: { aforo_org_service_url: 'http://org.aforo.ai' } });
    const r = call(allow, { headers: BEARER() });
    assert.strictEqual(r.accessFault, null);
    assert.strictEqual(allow.log.filter((x) => /token-status/.test(x.url)).length, 0);
    assert.ok(r.msg.prints.some((p) => /not https/.test(p)));
    const deny = jwtEnv({ kvm: { aforo_org_service_url: 'http://org.aforo.ai', jti_check_fallback: 'DENY' } });
    assert.strictEqual(call(deny, { headers: BEARER() }).accessFault.status, 503);
});

test('the cache key is per tenant and token', () => {
    const env = jwtEnv();
    call(env, { headers: BEARER() });
    assert.ok(env.cache.has('aforo-jti__' + TENANT + '|jti-1|key-7'), [...env.cache.keys()].join(', '));
    assert.strictEqual(env.cache.get('aforo-jti__' + TENANT + '|jti-1|key-7').value, 'OK');
});

test('jti_cache_seconds = 0: asks every time', () => {
    const env = jwtEnv({ kvm: { jti_cache_seconds: '0' } });
    call(env, { headers: BEARER() });
    assert.strictEqual(call(env, { headers: BEARER() }).revocationCalls.length, 1);
});

test('jti_cache_seconds = 0: an answer resets the failure count, so alternating failures never open the breaker', () => {
    let i = 0;
    const env = jwtEnv({ kvm: { jti_cache_seconds: '0' }, tokenStatus: () => (i++ % 2 === 0
        ? { status: 503, body: '' }
        : { status: 200, body: '{"revoked":false}' }) });
    for (let n = 0; n < 8; n++) {
        const r = call(env, { headers: BEARER() });
        assert.strictEqual(r.accessFault, null);
        assert.strictEqual(r.revocationCalls.length, 1, 'asked on call ' + n + ' (breaker never opened)');
    }
    const entry = env.cache.get('aforo-jti__' + TENANT + '|jti-1|key-7');
    assert.strictEqual(entry.value, 'F:0', 'the last answer reset the count');
});

test('jti_cache_seconds = 0: failures in a row still open the breaker', () => {
    let calls = 0;
    const env = jwtEnv({ kvm: { jti_cache_seconds: '0' }, tokenStatus: () => { calls++; return { status: 503, body: '' }; } });
    for (let n = 0; n < 4; n++) call(env, { headers: BEARER() });
    assert.strictEqual(calls, 3, 'breaker open after three');
});

report('apigee flow tests');
