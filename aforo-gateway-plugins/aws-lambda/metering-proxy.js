/**
 * Aforo metering proxy — AWS API Gateway (REST API, Lambda proxy integration).
 *
 * API Gateway access logs carry neither request bodies nor response headers,
 * so they cannot see an MCP JSON-RPC tool name or the tokens an AI agent
 * consumed. This Lambda sits between API Gateway and the provider's upstream:
 * it forwards each call, returns the upstream's answer to the client
 * unchanged, and writes ONE usage record per call to its own log stream. A
 * CloudWatch Logs subscription filter delivers those records to the
 * aforo-metering Lambda (index.js), which turns them into usage events.
 *
 *   client ─► API Gateway (Aforo authorizer) ─► aforo-metering-proxy ─► upstream
 *                                                       │
 *                                                       └─ stdout: {"aforoUsage":1,...} ─► aforo-metering
 *
 * Upstream (one of):
 *   UPSTREAM_URL          HTTP(S) base URL. The request path is appended, and
 *                         method, query, headers and body are forwarded.
 *   UPSTREAM_FUNCTION     Lambda name/ARN, invoked synchronously with the API
 *                         Gateway proxy event; must answer an API Gateway
 *                         proxy response ({statusCode, headers, body}).
 *
 * Env:
 *   UPSTREAM_TIMEOUT_MS   default 25000 (API Gateway's own limit is 29s).
 *   UPSTREAM_FORWARD_AUTH "true" forwards the client's Authorization header;
 *                         by default it is stripped (it is an Aforo
 *                         credential, not the upstream's).
 *
 * The upstream receives X-Aforo-Customer-Id / X-Aforo-Agent-Id from the
 * authorizer context (client-sent X-Aforo-* headers are removed first).
 *
 * Identity in the record comes ONLY from event.requestContext.authorizer (set
 * by key-authorizer.js from a verified credential). Request and response
 * bodies and the Authorization header are never logged; bodies are parsed in
 * memory for the tool name / token counts only, and a parse failure never
 * changes the client's response. An upstream error answers 502 (recorded as
 * status 502), a timeout 504. A Lambda upstream that AWS refuses to run
 * because it has no capacity left (TooManyRequestsException: reserved or
 * account concurrency used up) answers 503 with Retry-After: 1, and the call
 * is not billed: the upstream never ran (2.9.0; it was a billed 502).
 *
 * Aforo limit (2.9.0, off unless PREFLIGHT_QUOTA_ENABLED=true): before the
 * upstream is called, the proxy asks the usage-ingestor's
 * POST /api/v1/quota/check (preflight-quota.js) whether the authorizer's
 * customer may make this call, for each metric aforo-metering will bill it
 * to. The metrics are decided by aforo-metering's own code (index.js
 * buildUsageEvent) from the record this call would write, with the same
 * DEFAULT_METRIC / METRIC_MAPPINGS / METRIC_NAME_PATTERN / MCP_METRIC /
 * TOKEN_METRIC / SESSION_METRIC / PRODUCT_TYPE the template gives both functions. DENY answers
 * 429 with Retry-After (at most 60 s) and the upstream is not called; the
 * record is written with status 429 and "refused":"quota" (429 is in
 * aforo-metering's default EXCLUDE_STATUS_CODES, so it is not billed). Never
 * checked: calls with no customerId, calls aforo-metering would not bill
 * (OPTIONS, its excluded paths, AI_AGENT without an agent id, MCP_SERVER
 * without a tools/call), and JSON-RPC requests without a tools/call
 * (initialize, tools/list, notifications) — the Kong plugin's rule.
 * Settings (the template's PreflightQuota* parameters):
 *   PREFLIGHT_QUOTA_ENABLED             "true" turns the check on (default off)
 *   PREFLIGHT_QUOTA_URL                 default AFORO_ENDPOINT's origin +
 *                                       /api/v1/quota/check, else
 *                                       https://api.aforo.ai/api/v1/quota/check
 *   PREFLIGHT_QUOTA_TIMEOUT_MS          default 1000
 *   PREFLIGHT_QUOTA_CACHE_TTL_MS        default 1000: how long an ALLOW / WARN
 *                                       is reused (a DENY until its Retry-After)
 *   PREFLIGHT_QUOTA_BATCH               default 10 (1 = off, at most 100): calls
 *                                       asked for in one check; an ingestor that
 *                                       holds them answers heldCalls, and the
 *                                       answer then serves at most that many
 *                                       calls (2.9.0)
 *   PREFLIGHT_QUOTA_FAIL_OPEN           default true; false answers 503 when the
 *                                       check cannot answer
 *   PREFLIGHT_QUOTA_PREPAID_FAIL_CLOSED default true: when the check cannot
 *                                       answer, 503 for a customer Aforo last
 *                                       reported prepaid, even when failing open
 *   PREFLIGHT_QUOTA_BREAKER_THRESHOLD   default 5 consecutive failures (0 = off)
 *   PREFLIGHT_QUOTA_BREAKER_COOLDOWN_S  default 10
 *   AFORO_API_KEY_SECRET_ARN            the tenant key (usage:ingest) the check
 *                                       sends as X-API-Key; AFORO_API_KEY is the
 *                                       plain fallback. Read only when it is on.
 * A refused call never reaches the upstream. A 503 (check unavailable) writes
 * no usage record, so it can never be billed.
 *
 * Upstream contract for token metering: either response headers
 *   x-aforo-input-tokens, x-aforo-output-tokens, x-aforo-model,
 *   x-aforo-model-provider
 * or a JSON body with usage.input_tokens/output_tokens (Anthropic) or
 * usage.prompt_tokens/completion_tokens (OpenAI) and `model`.
 *
 * The upstream reports with the same RESPONSE headers as for the Kong plugin
 * (each name is configurable; "" turns it off). Read from the response, so a
 * client cannot forge them:
 *   UPSTREAM_SESSION_ID_HEADER  default x-aforo-session-id: the session of an
 *                               AI_AGENT call; without it the call is its own
 *                               session. The client's x-session-id is no
 *                               longer used (2.9.0): it let a caller choose
 *                               how its calls were grouped and billed.
 *   UPSTREAM_TRACE_ID_HEADER    default x-aforo-trace-id: the goal (trace) of an
 *                               AGENTIC_API call; without it the call is its
 *                               own goal. Never the client's traceparent.
 *   UPSTREAM_AGENT_ID_HEADER    default x-aforo-agent-id: the agent when the
 *                               caller's credential names none.
 *   UPSTREAM_QUANTITY_HEADER    default x-aforo-quantity: the units of this
 *                               call (an AI_AGENT call: its tokens, when the
 *                               input/output split is not reported).
 *   x-aforo-session-end: true (response) or x-session-end: true (request) ends
 *   the session.
 *
 * LLM token usage (2.10.0, off unless LLM_USAGE_ENABLED=true): for calls to
 * an OpenAI (Chat Completions, Responses), Anthropic (Messages) or Google
 * Gemini (generateContent) upstream, the record carries "llm": the disjoint
 * token counts by type (INPUT, OUTPUT, CACHE_READ, CACHE_WRITE, REASONING),
 * model, provider, response id and a correlation id, read from the buffered
 * JSON body or event stream (llm-usage.js; rules in aforo-metering-sdks
 * contract/LLM-USAGE-SPEC.md). x-aforo-input-tokens, -output-tokens,
 * -cache-read-tokens, -cache-write-tokens and -reasoning-tokens response
 * headers win when one holds a count. aforo-metering sends it as one compound
 * event (/api/v1/ingest/compound/batch), in place of the TOKEN_METRIC event.
 * A stream without its usage report (OpenAI without include_usage, a provider
 * error mid-stream, or this proxy's UPSTREAM_TIMEOUT_MS cutting it) is
 * estimated: ceil(characters / 4) for what was not reported, marked
 * tokens_estimated with the reason (no_usage, error, timeout). The client
 * still gets 504 on a timeout. Bodies are never logged; only counts and ids
 * are written. A body without its provider's markers (an answer that is not
 * from an LLM API) and a background Responses answer still queued or in
 * progress send nothing. The response id keys the event's correlation id
 * only when UPSTREAM_URL's host is a provider's own (api.openai.com,
 * *.openai.azure.com, *.cognitiveservices.azure.com, api.anthropic.com,
 * generativelanguage.googleapis.com, aiplatform.googleapis.com,
 * *-aiplatform.googleapis.com) or listed in LLM_TRUSTED_RESPONSE_ID_HOSTS;
 * otherwise the API Gateway request id does (some OpenAI-compatible servers
 * reuse response ids, and the ingestor would drop a later call as a
 * duplicate). An UPSTREAM_FUNCTION upstream is never trusted.
 *   LLM_USAGE_ENABLED   "true" turns it on (default off: records unchanged)
 *   LLM_USAGE_PATHS     comma-separated path prefixes it applies to (default:
 *                       every path this proxy serves)
 *   LLM_TRUSTED_RESPONSE_ID_HOSTS  comma-separated extra upstream hosts whose
 *                       response ids are unique per call: a host name, or *
 *                       followed by a suffix (*.example.com); any case
 */
'use strict';

const UPSTREAM_URL = (process.env.UPSTREAM_URL || '').trim();
const UPSTREAM_FUNCTION = (process.env.UPSTREAM_FUNCTION || '').trim();
const UPSTREAM_TIMEOUT_MS = positiveInt(process.env.UPSTREAM_TIMEOUT_MS, 25000);
const UPSTREAM_FORWARD_AUTH = String(process.env.UPSTREAM_FORWARD_AUTH || '').trim().toLowerCase() === 'true';
const UPSTREAM_SESSION_ID_HEADER = headerName(process.env.UPSTREAM_SESSION_ID_HEADER, 'x-aforo-session-id');
const UPSTREAM_TRACE_ID_HEADER = headerName(process.env.UPSTREAM_TRACE_ID_HEADER, 'x-aforo-trace-id');
const UPSTREAM_AGENT_ID_HEADER = headerName(process.env.UPSTREAM_AGENT_ID_HEADER, 'x-aforo-agent-id');
const UPSTREAM_QUANTITY_HEADER = headerName(process.env.UPSTREAM_QUANTITY_HEADER, 'x-aforo-quantity');

/** A response header name to read, lower-cased; unset → the default, "" → off. */
function headerName(raw, fallback) {
    if (raw === undefined || raw === null) return fallback;
    return String(raw).trim().toLowerCase();
}

// Bodies larger than this are forwarded but not inspected.
const MAX_INSPECT_BYTES = 1024 * 1024;
const MAX_MCP_ENTRIES = 100;
const MAX_HEADER_VALUE = 256;

const TRACE_HEADERS = ['traceparent', 'tracestate', 'x-trace-id', 'x-request-id', 'x-session-id'];
// Hop-by-hop and transport headers that must not be copied across a proxy.
const HOP_HEADERS = new Set([
    'host', 'connection', 'keep-alive', 'proxy-connection', 'proxy-authorization', 'te', 'trailer',
    'transfer-encoding', 'upgrade', 'content-length', 'expect',
]);
const RESPONSE_DROP_HEADERS = new Set([...HOP_HEADERS, 'content-encoding']);

function positiveInt(raw, fallback) {
    const n = parseInt(raw, 10);
    return Number.isFinite(n) && n > 0 ? n : fallback;
}

function nonNegativeInt(raw, fallback) {
    const n = parseInt(raw, 10);
    return Number.isFinite(n) && n >= 0 ? n : fallback;
}

/** "true" (any case) → true, "false" → false, anything else → fallback. */
function envFlag(raw, fallback) {
    const v = String(raw === undefined || raw === null ? '' : raw).trim().toLowerCase();
    if (v === 'true') return true;
    if (v === 'false') return false;
    return fallback;
}

// ── Aforo limit (pre-flight quota check, 2.9.0) ──
const QUOTA_CHECK_PATH = '/api/v1/quota/check';
const DEFAULT_QUOTA_URL = `https://api.aforo.ai${QUOTA_CHECK_PATH}`;
// preflight-quota.js returns its fallback decision when the check cannot
// answer. This value is not ALLOW / WARN / DENY, so it marks "no answer" and
// the fail mode below decides.
const NO_ANSWER = 'UNAVAILABLE';
// How long the last "prepaid": true is kept without an answer repeating it
// (the Kong plugin keeps it 7 days): long enough to cover any outage.
const PREPAID_TTL_MS = 7 * 24 * 3600 * 1000;
const MAX_PREPAID_ENTRIES = 5000;
const MAX_RETRY_AFTER_MS = 60000;
const PREFLIGHT_ENABLED = envFlag(process.env.PREFLIGHT_QUOTA_ENABLED, false);
// The modules below are loaded only when the check is on, so a proxy zip
// built before 2.9.0 (metering-proxy.js alone) keeps working with it off.
let preflight = null;
if (PREFLIGHT_ENABLED) {
    const { checkPreFlightQuota, build429Response } = require('./preflight-quota');
    const { createSecretSource } = require('./aws-secret');
    preflight = {
        checkPreFlightQuota,
        build429Response,
        // aforo-metering's code, run on this function's environment (the
        // template passes it the same metric settings).
        metering: require('./index'),
        key: createSecretSource({
            label: 'Aforo API key (quota check)',
            secretIdEnv: 'AFORO_API_KEY_SECRET_ARN',
            plainEnv: 'AFORO_API_KEY',
        }),
        url: quotaUrl(process.env.PREFLIGHT_QUOTA_URL, process.env.AFORO_ENDPOINT),
        timeoutMs: positiveInt(process.env.PREFLIGHT_QUOTA_TIMEOUT_MS, 1000),
        cacheTtlMs: Math.min(60000, positiveInt(process.env.PREFLIGHT_QUOTA_CACHE_TTL_MS, 1000)),
        batch: Math.min(100, positiveInt(process.env.PREFLIGHT_QUOTA_BATCH, 10)),
        failOpen: envFlag(process.env.PREFLIGHT_QUOTA_FAIL_OPEN, true),
        prepaidFailClosed: envFlag(process.env.PREFLIGHT_QUOTA_PREPAID_FAIL_CLOSED, true),
        breakerThreshold: nonNegativeInt(process.env.PREFLIGHT_QUOTA_BREAKER_THRESHOLD, 5),
        breakerCooldownMs: positiveInt(process.env.PREFLIGHT_QUOTA_BREAKER_COOLDOWN_S, 10) * 1000,
    };
}

// ── LLM token usage (2.10.0) ──
// Loaded only when on, so a proxy zip built before 2.10.0 (without
// llm-usage.js) keeps working with it off.
const LLM_USAGE_ENABLED = envFlag(process.env.LLM_USAGE_ENABLED, false);
const LLM_USAGE_PATHS = String(process.env.LLM_USAGE_PATHS || '').split(',').map((p) => p.trim()).filter(Boolean);
const llmUsage = LLM_USAGE_ENABLED ? require('./llm-usage') : null;
// Whether the upstream's response ids may key the correlation id (spec
// section 5): decided once, from UPSTREAM_URL's host. A Lambda upstream
// (UPSTREAM_FUNCTION) has no host and is never trusted.
const LLM_RESPONSE_ID_TRUSTED = !!(llmUsage && UPSTREAM_URL
    && llmUsage.responseIdTrusted(upstreamHost(UPSTREAM_URL), process.env.LLM_TRUSTED_RESPONSE_ID_HOSTS));

/** The host of an upstream URL; '' when it is not a URL. */
function upstreamHost(url) {
    try { return new URL(url).hostname; } catch { return ''; }
}

/** Whether this call's answer is read for LLM token usage. */
function llmRoute(event) {
    if (!llmUsage) return false;
    if (LLM_USAGE_PATHS.length === 0) return true;
    const path = String((event && event.path) || '');
    return LLM_USAGE_PATHS.some((prefix) => path.startsWith(prefix));
}

/** PREFLIGHT_QUOTA_URL, else the ingest endpoint's origin + the check path, else Aforo's. */
function quotaUrl(explicit, ingestEndpoint) {
    const set = String(explicit || '').trim();
    if (set) return set;
    try {
        const u = new URL(String(ingestEndpoint || '').trim());
        if (u.protocol === 'https:') return `${u.origin}${QUOTA_CHECK_PATH}`;
    } catch { /* not set or not a URL */ }
    return DEFAULT_QUOTA_URL;
}

function capString(v, max = MAX_HEADER_VALUE) {
    if (v === undefined || v === null) return '';
    return String(v).slice(0, max);
}

/** Lower-cased header map (first value wins) from a v1 proxy event. */
function lowerHeaders(event) {
    const out = {};
    const mv = event.multiValueHeaders || {};
    for (const [k, vs] of Object.entries(mv)) {
        if (Array.isArray(vs) && vs.length) out[k.toLowerCase()] = String(vs[0]);
    }
    for (const [k, v] of Object.entries(event.headers || {})) {
        if (v !== undefined && v !== null && out[k.toLowerCase()] === undefined) out[k.toLowerCase()] = String(v);
    }
    return out;
}

function authorizerContext(event) {
    const a = (event.requestContext && event.requestContext.authorizer) || {};
    const s = (v) => (v === undefined || v === null ? '' : String(v).trim());
    return {
        customerId: s(a.customerId),
        keyId: s(a.keyId),
        subscriptionId: s(a.subscriptionId),
        agentId: s(a.agentId),
    };
}

function requestBodyBuffer(event) {
    if (event.body === undefined || event.body === null) return null;
    return event.isBase64Encoded ? Buffer.from(String(event.body), 'base64') : Buffer.from(String(event.body), 'utf8');
}

/** Headers to send upstream: hop-by-hop, client X-Aforo-* and (by default) Authorization removed. */
function upstreamHeaders(event, auth) {
    const out = {};
    const add = (k, v) => {
        const lk = k.toLowerCase();
        if (HOP_HEADERS.has(lk) || lk.startsWith('x-aforo-')) return;
        if (lk === 'authorization' && !UPSTREAM_FORWARD_AUTH) return;
        out[lk] = out[lk] === undefined ? String(v) : `${out[lk]}, ${v}`;
    };
    const mv = event.multiValueHeaders;
    if (mv && Object.keys(mv).length) {
        for (const [k, vs] of Object.entries(mv)) for (const v of (Array.isArray(vs) ? vs : [vs])) add(k, v);
    } else {
        for (const [k, v] of Object.entries(event.headers || {})) if (v !== undefined && v !== null) add(k, v);
    }
    if (auth.customerId) out['x-aforo-customer-id'] = auth.customerId;
    if (auth.agentId) out['x-aforo-agent-id'] = auth.agentId;
    return out;
}

function upstreamUrl(event) {
    const base = UPSTREAM_URL.replace(/\/+$/, '');
    const url = new URL(base + (event.path || '/'));
    const mvq = event.multiValueQueryStringParameters;
    if (mvq && Object.keys(mvq).length) {
        for (const [k, vs] of Object.entries(mvq)) for (const v of (Array.isArray(vs) ? vs : [vs])) url.searchParams.append(k, v);
    } else {
        for (const [k, v] of Object.entries(event.queryStringParameters || {})) url.searchParams.append(k, v);
    }
    return url.toString();
}

function isTextContentType(ct) {
    const c = String(ct || '').toLowerCase();
    return c.startsWith('text/') || c.includes('json') || c.includes('xml') || c.includes('javascript')
        || c.includes('x-www-form-urlencoded') || c.includes('event-stream');
}

/**
 * The whole response body. With keepPartial (an LLM route), a timeout or
 * network error while reading it rejects with err.partialBody: the bytes
 * that arrived, so the tokens already generated can still be metered.
 */
async function readResponseBody(res, keepPartial) {
    if (!keepPartial || !res.body || typeof res.body.getReader !== 'function') {
        return Buffer.from(await res.arrayBuffer());
    }
    const chunks = [];
    let size = 0;
    const reader = res.body.getReader();
    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            chunks.push(Buffer.from(value));
            size += value.length;
        }
    } catch (err) {
        if (err && typeof err === 'object') err.partialBody = Buffer.concat(chunks, size);
        throw err;
    }
    return Buffer.concat(chunks, size);
}

/** Forward over HTTP(S). Resolves to { statusCode, headers, multiValueHeaders, body, isBase64Encoded, bodyBuffer }. */
async function forwardHttp(event, auth, keepPartial = false) {
    const method = (event.httpMethod || 'GET').toUpperCase();
    const body = requestBodyBuffer(event);
    const res = await fetch(upstreamUrl(event), {
        method,
        headers: upstreamHeaders(event, auth),
        body: method === 'GET' || method === 'HEAD' ? undefined : (body || undefined),
        redirect: 'manual',
        signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    });
    const headers = {};
    const multiValueHeaders = {};
    res.headers.forEach((v, k) => {
        if (RESPONSE_DROP_HEADERS.has(k) || k === 'set-cookie') return;
        headers[k] = v;
    });
    let buf;
    try {
        buf = await readResponseBody(res, keepPartial);
    } catch (err) {
        // The upstream answered, then the body was cut: what arrived, for
        // LLM usage only. The client still gets 504 / 502.
        if (err && typeof err === 'object' && err.partialBody) {
            err.partialUpstream = { response: { statusCode: res.status, headers }, bodyBuffer: err.partialBody };
        }
        throw err;
    }
    const cookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
    if (cookies.length) multiValueHeaders['set-cookie'] = cookies;
    const text = isTextContentType(res.headers.get('content-type')) || buf.length === 0;
    const out = {
        statusCode: res.status,
        headers,
        body: text ? buf.toString('utf8') : buf.toString('base64'),
        isBase64Encoded: !text,
    };
    if (cookies.length) out.multiValueHeaders = multiValueHeaders;
    return { response: out, bodyBuffer: buf };
}

let lambdaClient = null;
function getLambdaClient() {
    if (!lambdaClient) {
        // Bundled with the nodejs18.x+ Lambda runtimes; loaded only when used.
        const { LambdaClient } = require('@aws-sdk/client-lambda');
        lambdaClient = new LambdaClient({});
    }
    return lambdaClient;
}

/** Invoke a Lambda upstream with the (sanitised) proxy event. */
async function forwardLambda(event, auth) {
    const { InvokeCommand } = lambdaClient && lambdaClient.__InvokeCommand
        ? { InvokeCommand: lambdaClient.__InvokeCommand }
        : require('@aws-sdk/client-lambda');
    const headers = upstreamHeaders({ ...event, multiValueHeaders: null }, auth);
    const multiValueHeaders = {};
    for (const [k, v] of Object.entries(headers)) multiValueHeaders[k] = [v];
    const payload = { ...event, headers, multiValueHeaders };
    const out = await getLambdaClient().send(
        new InvokeCommand({ FunctionName: UPSTREAM_FUNCTION, Payload: Buffer.from(JSON.stringify(payload)) }),
        { abortSignal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS) },
    );
    if (out.FunctionError) throw new Error(`upstream function error: ${out.FunctionError}`);
    const res = JSON.parse(Buffer.from(out.Payload || []).toString('utf8') || 'null');
    if (!res || typeof res !== 'object' || !Number.isInteger(Number(res.statusCode))) {
        throw new Error('upstream function did not return an API Gateway proxy response');
    }
    const body = res.body === undefined || res.body === null ? '' : String(res.body);
    const response = { statusCode: Number(res.statusCode), headers: res.headers || {}, body, isBase64Encoded: !!res.isBase64Encoded };
    if (res.multiValueHeaders) response.multiValueHeaders = res.multiValueHeaders;
    const bodyBuffer = response.isBase64Encoded ? Buffer.from(body, 'base64') : Buffer.from(body, 'utf8');
    return { response, bodyBuffer };
}

function responseHeader(response, name) {
    for (const [k, v] of Object.entries(response.headers || {})) if (k.toLowerCase() === name) return String(v);
    for (const [k, v] of Object.entries(response.multiValueHeaders || {})) {
        if (k.toLowerCase() === name && Array.isArray(v) && v.length) return String(v[0]);
    }
    return undefined;
}

function parseJson(buf) {
    if (!buf || buf.length === 0 || buf.length > MAX_INSPECT_BYTES) return null;
    try { return JSON.parse(buf.toString('utf8')); } catch { return null; }
}

/**
 * One {toolName, id} per JSON-RPC tools/call (single or batch); [] when none.
 * id is the call's JSON-RPC id (string or number), undefined for a
 * notification. params._meta.agent_id is not read: the client chooses it (2.9.0).
 */
function extractMcpCalls(body) {
    const msgs = Array.isArray(body) ? body : (body && typeof body === 'object' ? [body] : []);
    const out = [];
    for (const m of msgs) {
        if (out.length >= MAX_MCP_ENTRIES) break;
        if (!m || m.jsonrpc !== '2.0' || m.method !== 'tools/call') continue;
        const params = m.params && typeof m.params === 'object' ? m.params : {};
        if (typeof params.name !== 'string' || !params.name) continue;
        const id = typeof m.id === 'string' || typeof m.id === 'number' ? m.id : undefined;
        out.push({ toolName: capString(params.name, 128), id });
    }
    return out;
}

// ── MCP tool-call outcome, from the upstream's JSON-RPC answer (2.9.0) ──
// An MCP tool reports its own failure inside an HTTP 200: a JSON-RPC
// `error`, or a `result` with `isError: true`. The status used to come from
// the HTTP code only, so such a call was metered SUCCESS. Each answered call
// now gets the status the Kong plugin gives it (2.8.5):
//   JSON-RPC error -32001 (request timeout) -> TIMEOUT
//   any other JSON-RPC error                -> ERROR
//   result.isError === true                 -> ERROR
//   any other result                        -> SUCCESS
// Only on a 2xx; a call whose answer is not seen (a compressed or larger
// body, neither JSON nor an event stream) keeps the HTTP outcome.
const MCP_REQUEST_TIMEOUT = -32001;

/** A JSON-RPC id's key: the string "1" and the number 1 are different ids. */
function jsonRpcIdKey(id) {
    return `${typeof id}:${id}`;
}

/** One JSON value or batch as a list of messages. */
function asMessages(parsed, out) {
    if (Array.isArray(parsed)) {
        for (const m of parsed) out.push(m);
    } else if (parsed && typeof parsed === 'object') {
        out.push(parsed);
    }
    return out;
}

/** The JSON values of a text/event-stream body: each event's data lines, joined, are one value. */
function sseJsonEvents(text) {
    const out = [];
    let data = null;
    const flush = () => {
        if (data) {
            try { out.push(JSON.parse(data.join('\n'))); } catch { /* not JSON ([DONE], text): skipped */ }
            data = null;
        }
    };
    for (let line of text.split('\n')) {
        if (line.endsWith('\r')) line = line.slice(0, -1);
        if (line === '') {
            flush();
        } else if (line.startsWith('data:')) {
            let v = line.slice(5);
            if (v.startsWith(' ')) v = v.slice(1);
            (data = data || []).push(v);
        }
    }
    flush();
    return out;
}

/** The JSON-RPC messages of a text/event-stream body. */
function sseMessages(text) {
    const out = [];
    for (const v of sseJsonEvents(text)) asMessages(v, out);
    return out;
}

/**
 * The usage of a streamed answer, as the JSON body it would have had
 * ({model, usage}); null when the stream reports none. Anthropic sends the
 * input in message_start and the running output total in message_delta;
 * OpenAI sends one chunk with usage (stream_options.include_usage).
 */
function sseUsage(text) {
    let model = '';
    let anthropic = null;
    let openai = null;
    for (const ev of sseJsonEvents(text)) {
        if (!ev || typeof ev !== 'object') continue;
        if (ev.type === 'message_start' && ev.message && typeof ev.message === 'object') {
            if (typeof ev.message.model === 'string') model = ev.message.model;
            if (ev.message.usage && typeof ev.message.usage === 'object') anthropic = { ...(anthropic || {}), ...ev.message.usage };
        } else if (ev.type === 'message_delta' && ev.usage && typeof ev.usage === 'object') {
            anthropic = { ...(anthropic || {}) };
            for (const k of ['input_tokens', 'output_tokens']) if (ev.usage[k] !== undefined && ev.usage[k] !== null) anthropic[k] = ev.usage[k];
        } else {
            if (typeof ev.model === 'string' && !model) model = ev.model;
            if (ev.usage && typeof ev.usage === 'object'
                && (ev.usage.prompt_tokens !== undefined || ev.usage.completion_tokens !== undefined)) openai = ev.usage;
        }
    }
    const usage = anthropic || openai;
    return usage ? { model, usage } : null;
}

/** The provider a model name belongs to; '' when it is not a known family. */
function providerFromModel(model) {
    const m = String(model || '').toLowerCase();
    if (!m) return '';
    if (/claude|anthropic/.test(m)) return 'anthropic';
    if (/nova|titan|amazon/.test(m)) return 'amazon';
    if (/gpt|openai|(^|[^a-z])o[1-9]([^a-z0-9]|$)/.test(m)) return 'openai';
    if (/llama|meta/.test(m)) return 'meta';
    if (/mistral|mixtral/.test(m)) return 'mistral';
    if (/gemini|gemma|google/.test(m)) return 'google';
    if (/command|cohere/.test(m)) return 'cohere';
    return '';
}

/** id key → outcome for every answer in a 2xx response; null when the answer cannot be read. */
function mcpOutcomes(response, bodyBuffer) {
    const status = Number(response.statusCode);
    if (!(status >= 200 && status < 300)) return null;
    if (!bodyBuffer || bodyBuffer.length === 0 || bodyBuffer.length > MAX_INSPECT_BYTES) return null;
    if (responseHeader(response, 'content-encoding')) return null;
    const ct = String(responseHeader(response, 'content-type') || '').toLowerCase();
    let messages;
    if (ct.includes('text/event-stream')) {
        messages = sseMessages(bodyBuffer.toString('utf8'));
    } else {
        const parsed = parseJson(bodyBuffer);
        if (parsed === null) return null;
        messages = asMessages(parsed, []);
    }
    const out = new Map();
    for (const msg of messages) {
        if (!msg || typeof msg !== 'object' || (typeof msg.id !== 'string' && typeof msg.id !== 'number')) continue;
        const key = jsonRpcIdKey(msg.id);
        if (msg.error && typeof msg.error === 'object') {
            out.set(key, Number(msg.error.code) === MCP_REQUEST_TIMEOUT ? 'TIMEOUT' : 'ERROR');
        } else if (msg.result && typeof msg.result === 'object' && msg.result.isError === true) {
            out.set(key, 'ERROR');
        } else if (msg.result !== undefined) {
            out.set(key, 'SUCCESS');
        }
    }
    return out;
}

function toCount(v) {
    const n = Number(v);
    return Number.isFinite(n) && n >= 0 ? Math.floor(n) : null;
}

/** Token usage from x-aforo-* response headers, else an Anthropic/OpenAI JSON body; null when none. */
function extractTokens(response, bodyJson) {
    const hIn = toCount(responseHeader(response, 'x-aforo-input-tokens'));
    const hOut = toCount(responseHeader(response, 'x-aforo-output-tokens'));
    if (hIn !== null || hOut !== null) {
        const model = capString(responseHeader(response, 'x-aforo-model') || (bodyJson && bodyJson.model) || '', 128);
        return {
            input: hIn || 0,
            output: hOut || 0,
            model,
            provider: capString(responseHeader(response, 'x-aforo-model-provider') || providerFromModel(model), 64),
        };
    }
    const usage = bodyJson && typeof bodyJson === 'object' && bodyJson.usage && typeof bodyJson.usage === 'object'
        ? bodyJson.usage : null;
    if (!usage) return null;
    let input = null;
    let output = null;
    let provider = '';
    if (usage.input_tokens !== undefined || usage.output_tokens !== undefined) {
        input = toCount(usage.input_tokens); output = toCount(usage.output_tokens); provider = 'anthropic';
    } else if (usage.prompt_tokens !== undefined || usage.completion_tokens !== undefined) {
        input = toCount(usage.prompt_tokens); output = toCount(usage.completion_tokens); provider = 'openai';
    }
    if (input === null && output === null) return null;
    const model = capString(typeof bodyJson.model === 'string' ? bodyJson.model : '', 128);
    return {
        input: input || 0,
        output: output || 0,
        model,
        // The upstream's header, else the model's family (an Anthropic-shaped
        // body may come from another model, e.g. Bedrock Nova), else the shape.
        provider: capString(responseHeader(response, 'x-aforo-model-provider') || providerFromModel(model) || provider, 64),
    };
}

function isTrue(v) {
    return typeof v === 'string' && v.trim().toLowerCase() === 'true';
}

function warnLlm(msg) {
    console.warn(`[aforo-metering-proxy] ${msg}`);
}

/**
 * The usage record for one call. Never includes bodies or Authorization.
 * llmSource (LLM routes only): { response, bodyBuffer, endState } — the
 * upstream's own answer, whole ('complete') or cut ('timeout' / 'error').
 */
function buildRecord(event, auth, reqHeaders, response, bodyBuffer, latencyMs, reqBodyJson, llmSource) {
    const rc = event.requestContext || {};
    const rec = {
        aforoUsage: 1,
        requestId: rc.requestId || '',
        httpMethod: event.httpMethod || rc.httpMethod || '',
        resourcePath: rc.resourcePath || event.resource || '',
        path: event.path || rc.path || '',
        status: response.statusCode,
        responseLatency: latencyMs,
        responseLength: bodyBuffer ? bodyBuffer.length : 0,
        stage: rc.stage || '',
        // The agent of last resort for AI_AGENT / MCP_SERVER (as Kong's service id).
        apiId: rc.apiId || '',
        customerId: auth.customerId,
        keyId: auth.keyId,
        subscriptionId: auth.subscriptionId,
        agentId: auth.agentId,
        requestHeaders: {},
    };
    // The client's trace headers travel for correlation only, never as billing identity.
    for (const h of TRACE_HEADERS) if (reqHeaders[h] !== undefined) rec.requestHeaders[h] = capString(reqHeaders[h]);

    try {
        // What the upstream reports (response headers): session, goal, agent, quantity.
        const upstream = (name) => {
            if (!name) return '';
            const v = responseHeader(response, name);
            return v === undefined ? '' : String(v).trim();
        };
        const sessionId = upstream(UPSTREAM_SESSION_ID_HEADER);
        if (sessionId) rec.sessionId = capString(sessionId);
        const traceId = upstream(UPSTREAM_TRACE_ID_HEADER);
        if (traceId) rec.traceId = capString(traceId, 128);
        const upstreamAgentId = upstream(UPSTREAM_AGENT_ID_HEADER);
        if (upstreamAgentId) rec.upstreamAgentId = capString(upstreamAgentId, 128);
        const quantity = Number(upstream(UPSTREAM_QUANTITY_HEADER) || NaN);
        if (Number.isFinite(quantity) && quantity > 0) rec.quantity = quantity;
        if (isTrue(responseHeader(response, 'x-aforo-session-end')) || isTrue(reqHeaders['x-session-end'])) {
            rec.sessionBoundary = 'SESSION_END';
        }
        const calls = extractMcpCalls(reqBodyJson);
        if (calls.length) {
            // Only the verified agent (authorizer) here; aforo-metering falls
            // back to the upstream's agent header, AGENT_ID, then the API.
            rec.mcp = calls.map((c) => ({ toolName: c.toolName, agentId: auth.agentId }));
            // The tool's own outcome when the answer says it (2.9.0).
            const outcomes = calls.some((c) => c.id !== undefined) ? mcpOutcomes(response, bodyBuffer) : null;
            if (outcomes) {
                calls.forEach((c, i) => {
                    const s = c.id !== undefined ? outcomes.get(jsonRpcIdKey(c.id)) : undefined;
                    if (s) rec.mcp[i].status = s;
                });
            }
            // The MCP session (2.9.0, as Kong / Apigee / Azure): the upstream's
            // session header (above), else the Mcp-Session-Id it ANSWERED with,
            // MCP's own header. Never the client's request header: the ingestor
            // bills session time per session, and a client could rotate it.
            // Kept whole up to 1024 characters; aforo-metering hashes a value
            // longer than the ingestor takes, so the session survives.
            if (!rec.sessionId) {
                const mcpSession = upstream('mcp-session-id');
                if (mcpSession) rec.sessionId = capString(mcpSession, 1024);
            }
        }
        if (llmSource && llmUsage) {
            // LLM route (2.10.0): every token type, streams included, in place
            // of the input/output pair below. aforo-metering sends it as one
            // compound event and no TOKEN_METRIC event.
            const src = llmSource.response || {};
            const llm = llmUsage.parseLlmUsage({
                status: src.statusCode,
                headers: (name) => responseHeader(src, name),
                body: llmSource.bodyBuffer,
                endState: llmSource.endState,
                request: reqBodyJson,
                path: event.path || rc.path || '',
                requestId: rc.requestId || '',
                responseIdTrusted: LLM_RESPONSE_ID_TRUSTED,
            }, { warn: warnLlm, providerFromModel });
            if (llm) rec.llm = llm;
        } else {
            const ct = String(responseHeader(response, 'content-type') || '').toLowerCase();
            let bodyJson = null;
            if (ct.includes('text/event-stream')) {
                // A streamed answer: its usage events, read as the JSON body would be.
                if (bodyBuffer && bodyBuffer.length <= MAX_INSPECT_BYTES && !responseHeader(response, 'content-encoding')) {
                    bodyJson = sseUsage(bodyBuffer.toString('utf8'));
                }
            } else if (ct.includes('json') || !ct) {
                bodyJson = parseJson(bodyBuffer);
            }
            const tokens = extractTokens(response, bodyJson);
            if (tokens) rec.tokens = tokens;
        }
    } catch (err) {
        console.warn(`[aforo-metering-proxy] usage enrichment skipped: ${err.message}`);
    }
    return rec;
}

function writeRecord(rec) {
    // Raw stdout (not console.log) so the line has no Lambda prefix and the
    // subscription filter / metering Lambda read it as plain JSON.
    process.stdout.write(JSON.stringify(rec) + '\n');
}

function isJsonRpc(body) {
    const msgs = Array.isArray(body) ? body : (body && typeof body === 'object' ? [body] : []);
    return msgs.some((m) => m && typeof m === 'object' && m.jsonrpc === '2.0' && typeof m.method === 'string');
}

/**
 * The metrics this call will be billed to, decided by aforo-metering's own
 * code from the record the call would write (status 200; token usage stands
 * in as 1 so an AI_AGENT call also names its token metric). [] when it will
 * not be billed, and for a JSON-RPC request without a tools/call.
 */
function preflightMetrics(event, auth, reqHeaders, reqBodyJson) {
    const m = preflight.metering;
    const rec = buildRecord(event, auth, reqHeaders, { statusCode: 200, headers: {} }, null, 0, reqBodyJson);
    if (!rec.mcp && isJsonRpc(reqBodyJson)) return [];
    if (llmRoute(event)) {
        // An LLM route bills its tokens in a compound event: ask about the
        // input and output token metrics every answered call carries.
        rec.llm = { provider: 'aforo-preflight', correlationId: '00000000-0000-4000-8000-000000000000', tokens: { INPUT: 1, OUTPUT: 1 } };
    } else {
        rec.tokens = { input: 1, output: 0 };
    }
    const parsed = m.parseAccessLog(JSON.stringify(rec));
    if (!parsed) return [];
    const logEvent = { id: 'aforo-preflight', timestamp: Date.now() };
    const built = m.buildUsageEvent(parsed, logEvent);
    const names = built && Array.isArray(built.events) ? built.events.map((e) => e.metricName) : [];
    const llm = typeof m.buildLlmUsageEvent === 'function' ? m.buildLlmUsageEvent(parsed, logEvent) : null;
    if (llm && llm.event) for (const ms of llm.event.measurements) names.push(ms.metricName);
    return [...new Set(names.filter((n) => typeof n === 'string' && n))];
}

let lastPreflightWarnAt = -Infinity;
function warnPreflight(msg) {
    // A check that fails on every call would otherwise log on every call.
    const now = Date.now();
    if (now - lastPreflightWarnAt < 60000) return;
    lastPreflightWarnAt = now;
    console.warn(`[aforo-metering-proxy] ${msg} Repeats suppressed for 60s.`);
}

// Customers the ingestor last reported prepaid: customerId -> expiresAt.
// One proxy sends one tenant key, so the customer id is the whole key.
const prepaidCustomers = new Map();
function rememberPrepaid(customerId, value, now) {
    if (value === true) {
        prepaidCustomers.delete(customerId);
        prepaidCustomers.set(customerId, now + PREPAID_TTL_MS);
        while (prepaidCustomers.size > MAX_PREPAID_ENTRIES) prepaidCustomers.delete(prepaidCustomers.keys().next().value);
    } else if (value === false) {
        prepaidCustomers.delete(customerId);
    }
}
function knownPrepaid(customerId, now) {
    const until = prepaidCustomers.get(customerId);
    if (until === undefined) return false;
    if (until <= now) { prepaidCustomers.delete(customerId); return false; }
    return true;
}

// Circuit breaker for this container (the Kong plugin's, per container).
const breaker = { fails: 0, openUntil: 0, probeUntil: 0 };
function breakerAllows(now) {
    if (!preflight.breakerThreshold || breaker.openUntil === 0) return true;
    if (now < breaker.openUntil) return false;
    // Half-open: one call probes; a probe that never settled is replaced.
    if (now < breaker.probeUntil) return false;
    breaker.probeUntil = now + preflight.timeoutMs + 1000;
    return true;
}
function breakerResult(ok, now) {
    if (!preflight.breakerThreshold) return;
    if (ok) {
        breaker.fails = 0; breaker.openUntil = 0; breaker.probeUntil = 0;
        return;
    }
    const wasProbe = breaker.openUntil !== 0;
    breaker.fails += 1;
    breaker.probeUntil = 0;
    if (wasProbe || breaker.fails >= preflight.breakerThreshold) {
        breaker.openUntil = now + preflight.breakerCooldownMs;
        console.warn(`[aforo-metering-proxy] Quota check failed ${wasProbe ? 'its probe' : `${breaker.fails} times in a row`}; ` +
            `not calling it for ${Math.round(preflight.breakerCooldownMs / 1000)}s.`);
    }
}

const QUOTA_UNAVAILABLE = {
    statusCode: 503,
    headers: { 'content-type': 'application/json', 'retry-after': '1' },
    body: JSON.stringify({ message: 'Quota check unavailable' }),
    isBase64Encoded: false,
};

// AI_AGENT session unit (2.9.0): counted once per conversation, and the
// conversation is the upstream's answer, unknown before the call. The check
// sends estimatedQuantity 0 for it, so the ingestor holds nothing per call
// (holding 1 per call refused the 6th message of 2 conversations on a live
// stage) and its counter of conversations alone decides.
const SESSION_METRIC = (process.env.SESSION_METRIC || '').trim();
const SESSION_PREFLIGHT = String(process.env.PRODUCT_TYPE || '').trim().toUpperCase() === 'AI_AGENT' && SESSION_METRIC !== '';

/** One metric's decision: the library's answer, or { decision: NO_ANSWER, error }. */
async function checkMetric(config, customerId, metric) {
    if (!breakerAllows(Date.now())) return { decision: NO_ANSWER, error: 'circuit breaker open after repeated failures' };
    const estimate = SESSION_PREFLIGHT && metric === SESSION_METRIC ? 0 : undefined;
    const r = await preflight.checkPreFlightQuota(config, customerId, metric, estimate);
    const ok = r.decision !== NO_ANSWER;
    breakerResult(ok, Date.now());
    if (ok) rememberPrepaid(customerId, r.prepaid, Date.now());
    return ok ? r : { decision: NO_ANSWER, error: 'no answer (see the [aforo-preflight] log line)' };
}

/**
 * Runs the check. Resolves to { refuse: <proxy response>, refused: <reason> }
 * when the call must not reach the upstream, else { headers } to add to the
 * upstream's response (WARN and the ingestor's rate-limit headers).
 */
async function runPreflight(event, auth, reqHeaders, reqBodyJson) {
    if (!preflight || !auth.customerId) return { headers: {} };
    const metrics = preflightMetrics(event, auth, reqHeaders, reqBodyJson);
    if (metrics.length === 0) return { headers: {} };

    let apiKey = '';
    let keyError = null;
    try { apiKey = await preflight.key.get(); } catch (err) { keyError = err.message; }

    const config = {
        preflightEnabled: true,
        preflightUrl: preflight.url,
        apiKey,
        timeoutMs: preflight.timeoutMs,
        allowCacheTtlMs: preflight.cacheTtlMs,
        batch: preflight.batch,
        preflightFallback: NO_ANSWER,
    };
    const headers = {};
    for (const metric of metrics) {
        const r = keyError
            ? { decision: NO_ANSWER, error: keyError }
            : await checkMetric(config, auth.customerId, metric);
        if (r.decision === NO_ANSWER) {
            if (!preflight.failOpen) {
                warnPreflight(`Quota check unavailable (${r.error}). PREFLIGHT_QUOTA_FAIL_OPEN=false, so calls are refused with 503.`);
                return { refuse: QUOTA_UNAVAILABLE, refused: 'quota-unavailable' };
            }
            if (preflight.prepaidFailClosed && knownPrepaid(auth.customerId, Date.now())) {
                warnPreflight(`Quota check unavailable (${r.error}). Prepaid customers are refused with 503; others are let through.`);
                return { refuse: QUOTA_UNAVAILABLE, refused: 'quota-unavailable' };
            }
            warnPreflight(`Quota check unavailable (${r.error}). Failing OPEN: the Aforo limit is NOT enforced` +
                `${preflight.prepaidFailClosed ? ' (except for customers known to be prepaid, refused with 503)' : ''}.`);
            continue;
        }
        if (r.decision === 'DENY') {
            const wait = Number(r.retryAfterMs);
            const res = preflight.build429Response({
                ...r,
                retryAfterMs: Number.isFinite(wait) && wait > 0 ? Math.min(wait, MAX_RETRY_AFTER_MS) : undefined,
                reason: typeof r.reason === 'string' && r.reason ? r.reason : 'Quota exceeded',
            });
            return { refuse: { ...res, isBase64Encoded: false }, refused: 'quota' };
        }
        if (r.decision === 'WARN') headers['X-RateLimit-Warning'] = 'approaching-limit';
        if (r.headers && typeof r.headers === 'object') {
            for (const [k, v] of Object.entries(r.headers)) if (v !== undefined && v !== null) headers[k] = String(v);
        }
    }
    return { headers };
}

const BAD_GATEWAY = {
    statusCode: 502,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ message: 'Bad Gateway' }),
    isBase64Encoded: false,
};

// The upstream did not answer within UPSTREAM_TIMEOUT_MS: 504, which
// aforo-metering records as TIMEOUT (a 502 would read as ERROR).
const GATEWAY_TIMEOUT = {
    statusCode: 504,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ message: 'Gateway Timeout' }),
    isBase64Encoded: false,
};

// AWS refused to run the Lambda upstream: no concurrency left. The upstream
// never ran, so the client may retry and the call is not billed.
const UPSTREAM_BUSY = {
    statusCode: 503,
    headers: { 'content-type': 'application/json', 'retry-after': '1' },
    body: JSON.stringify({ message: 'Upstream busy, retry shortly' }),
    isBase64Encoded: false,
};

/** Lambda Invoke throttled (the SDK has already retried it). */
function isThrottleError(err) {
    if (!err) return false;
    const status = err.$metadata && err.$metadata.httpStatusCode;
    return err.name === 'TooManyRequestsException' || err.name === 'ThrottlingException' || status === 429;
}

function isTimeoutError(err) {
    if (!err) return false;
    // fetch: TimeoutError. AWS SDK with an abortSignal: AbortError / "Request aborted".
    return err.name === 'TimeoutError' || err.name === 'AbortError' || /abort/i.test(String(err.message || ''));
}

async function handler(event) {
    event = event || {};
    const started = Date.now();
    const auth = authorizerContext(event);
    const reqHeaders = lowerHeaders(event);

    let reqBodyJson = null;
    if ((event.httpMethod || '').toUpperCase() === 'POST') {
        try { reqBodyJson = parseJson(requestBodyBuffer(event)); } catch { reqBodyJson = null; }
    }

    let response;
    let bodyBuffer = null;
    let refused = '';
    let upstreamFailed = '';
    let extraHeaders = {};
    const isLlmRoute = llmRoute(event);
    // LLM routes: the upstream's own answer, read for token usage.
    let llmSource = null;
    try {
        const pre = await runPreflight(event, auth, reqHeaders, reqBodyJson);
        if (pre.refuse) {
            response = pre.refuse;
            refused = pre.refused;
            bodyBuffer = Buffer.from(response.body || '');
        } else {
            extraHeaders = pre.headers;
        }
    } catch (err) {
        // Never let the check itself break the call.
        console.error(`[aforo-metering-proxy] quota check failed: ${err.message}`);
    }

    if (!response) {
        try {
            if (!UPSTREAM_URL && !UPSTREAM_FUNCTION) throw new Error('neither UPSTREAM_URL nor UPSTREAM_FUNCTION is set');
            const out = UPSTREAM_URL ? await forwardHttp(event, auth, isLlmRoute) : await forwardLambda(event, auth);
            response = out.response;
            bodyBuffer = out.bodyBuffer;
            if (isLlmRoute) llmSource = { response, bodyBuffer, endState: 'complete' };
        } catch (err) {
            if (isThrottleError(err)) {
                console.warn(`[aforo-metering-proxy] upstream throttled by AWS (${err.Reason || err.name}): answered 503, not billed. ` +
                    'Raise the reserved concurrency of the upstream function, or the account limit.');
                response = UPSTREAM_BUSY;
                // Recorded with "refused", which aforo-metering never bills.
                refused = 'upstream-throttled';
            } else {
                const timedOut = isTimeoutError(err);
                console.error(`[aforo-metering-proxy] upstream failed: ${timedOut ? 'timed out' : err.message}`);
                response = timedOut ? GATEWAY_TIMEOUT : BAD_GATEWAY;
                // The proxy answered, not the upstream: no session or tokens are known.
                upstreamFailed = timedOut ? 'timeout' : 'error';
                // ...except on an LLM route whose upstream had started to
                // answer: the tokens it generated are estimated from what arrived.
                if (isLlmRoute && err && err.partialUpstream) {
                    llmSource = { ...err.partialUpstream, endState: timedOut ? 'timeout' : 'error' };
                }
            }
            bodyBuffer = Buffer.from(response.body);
        }
        if (Object.keys(extraHeaders).length) {
            response = { ...response, headers: { ...(response.headers || {}), ...extraHeaders } };
        }
    }
    const latency = Date.now() - started;

    try {
        if (refused === 'quota-unavailable') {
            // No usage record: a 503 is not in aforo-metering's default
            // EXCLUDE_STATUS_CODES, and a call the proxy turned away must
            // never be billed.
            console.warn(`[aforo-metering-proxy] refused with 503 (quota check unavailable), request ${(event.requestContext || {}).requestId || ''}`);
        } else {
            const rec = buildRecord(event, auth, reqHeaders, response, bodyBuffer, latency, reqBodyJson, llmSource);
            // Status 429, excluded from billing by aforo-metering's default
            // EXCLUDE_STATUS_CODES. "refused" says the proxy answered it.
            if (refused) {
                rec.refused = refused;
                delete rec.tokens;
                delete rec.llm;
            }
            // The upstream never answered (timeout or failure): aforo-metering
            // still records the call, but counts no new AI-agent session for it.
            if (upstreamFailed) rec.upstreamFailed = upstreamFailed;
            writeRecord(rec);
        }
    } catch (err) {
        console.error(`[aforo-metering-proxy] could not write the usage record: ${err.message}`);
    }
    return response;
}

module.exports = {
    handler,
    quotaUrl,
    extractMcpCalls,
    mcpOutcomes,
    extractTokens,
    providerFromModel,
    sseUsage,
    buildRecord,
    upstreamHeaders,
    upstreamUrl,
    llmRoute,
    // Tests only: the metrics the quota check asks about (needs PREFLIGHT_QUOTA_ENABLED).
    _preflightMetrics: (event, auth, reqHeaders, reqBodyJson) => (preflight ? preflightMetrics(event, auth, reqHeaders, reqBodyJson) : []),
    _setLambdaClient: (client, InvokeCommand) => {
        lambdaClient = client;
        if (client && InvokeCommand) client.__InvokeCommand = InvokeCommand;
    },
};
