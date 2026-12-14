/**
 * Aforo Metering Lambda — AWS API Gateway
 *
 * Subscribes to CloudWatch Logs from API Gateway access logs.
 * Parses log entries, builds usage events with W3C trace context,
 * and batch-POSTs them to the Aforo usage ingestor service.
 *
 * Environment variables:
 *   AFORO_ENDPOINT       — Aforo ingestor batch URL (…/v1/ingest/batch)
 *   AFORO_API_KEY_SECRET_ARN — ARN of the AWS Secrets Manager secret holding
 *                          the Aforo API key (scope usage:ingest), as plain
 *                          text or JSON {"apiKey": "..."}. Read once per
 *                          container, refreshed every 5 minutes. Sent as
 *                          X-API-Key. The tenant is derived from the key; no
 *                          tenant header is sent.
 *   AFORO_API_KEY        — The same key as a plain environment variable. Used
 *                          only when AFORO_API_KEY_SECRET_ARN is unset (stacks
 *                          from before 2.4.0, organization-service's one-click
 *                          deploy). Anyone who can read the function's
 *                          configuration can read it; prefer the secret.
 *   METRIC_MAPPINGS      — JSON array of endpoint→metric rules, first match
 *                          wins: [{"matchType":"PREFIX","value":"/v1/sms",
 *                          "metricName":"sms_sent"}]. matchType is EXACT,
 *                          PREFIX or CONTAINS (plain string comparison, the
 *                          same semantics as catalog's gateway-mappings).
 *   METRIC_NAME_PATTERN  — Route-shaped template ({method} {path} {service}
 *                          {route}). Used ONLY when explicitly set, for
 *                          requests no mapping matches; every resulting name
 *                          must be a catalog metric.
 *   DEFAULT_METRIC       — Metric for requests neither of the above names
 *                          (default "api_calls"). The ingestor rejects an
 *                          event whose metric is not in the Aforo catalog;
 *                          the Lambda cannot know the catalog.
 *   QUANTITY_SOURCE      — "1" (count) or "response_size"
 *   FLUSH_COUNT          — Max events per batch (default 500, capped at 1000 —
 *                          the ingestor rejects larger batches with 400)
 *   INCLUDE_METADATA     — "false" to omit request metadata
 *   MCP_ENABLED          — "true" to enable MCP JSON-RPC detection
 *   PRODUCT_TYPE         — productType sent on every event (default "API";
 *                          trimmed + upper-cased, unknown values passed
 *                          through). MCP tools/call with both toolName and
 *                          agentId is sent as MCP_SERVER. The type is the
 *                          operator's: a client's traceparent / x-trace-id
 *                          no longer turns an API call into AGENTIC_API
 *                          (2.9.0); set PRODUCT_TYPE=AGENTIC_API for that.
 *                          An AGENTIC_API call's goal (traceId) is the
 *                          upstream's trace header (proxy record traceId),
 *                          else the request id: one request, one goal.
 *   AGENT_ID             — AI_AGENT / MCP_SERVER: the agent when the caller's
 *                          credential names none (a customer key) and the
 *                          upstream sent no agent header. Without it the API
 *                          (API Gateway apiId) is the agent, as Kong uses its
 *                          service id. Never taken from the client.
 *   EXCLUDE_STATUS_CODES — Status codes that are NOT metered (default
 *                          "401,403,429"). A configured list replaces the
 *                          default; "" or "none" meters every status.
 *   STATUS_OUTCOMES      — Optional executionStatus overrides, e.g.
 *                          "404=VALIDATION_FAILED,429=ERROR". Exact HTTP codes
 *                          200-599 -> canonical outcome; invalid entries are
 *                          skipped with a warning; last duplicate wins. See
 *                          README "Execution status mapping".
 *   CUSTOMER_ID_SOURCE   — "consumer" (default): the authorizer's customerId,
 *                          then the IAM caller ($context.identity.caller).
 *                          "authorizer": the authorizer's customerId only.
 *   AFORO_TENANT_ID      — Optional. Never sent to the ingestor. Part of the
 *                          MCP idempotency key (kept so keys do not change
 *                          shape across an upgrade) and a property on the
 *                          EMF metrics.
 *   MCP_METRIC           — Metric for MCP tools/call events no METRIC_MAPPINGS
 *                          rule names (default DEFAULT_METRIC). Set it to
 *                          "mcp_server.tool_invocations" to keep the 2.3.0
 *                          name.
 *   TOKEN_METRIC         — AI_AGENT only: metric for the per-call token event
 *                          (input + output tokens) when the record carries
 *                          token usage (default "Tokens Consumed"; "" turns
 *                          the token event off).
 *   SESSION_METRIC       — AI_AGENT only (2.9.0): metric billed once per
 *                          conversation (e.g. "Agent Sessions"). Every call
 *                          also sends a session event keyed by customer +
 *                          agent + session, so Aforo keeps the first and drops
 *                          the rest as duplicates. When DEFAULT_METRIC is the
 *                          same name, no separate per-call event is sent.
 *                          Empty (default): no session event.
 *
 * LLM token usage (2.10.0). A metering-proxy record that carries "llm" (the
 * proxy's LLM_USAGE_ENABLED) becomes ONE compound event, POSTed to
 * /api/v1/ingest/compound/batch, with one measurement per token type above
 * zero in the order INPUT, OUTPUT, CACHE_READ, CACHE_WRITE, REASONING (the
 * ingestor keys each measurement by correlationId:metricName:index, so the
 * order is fixed). It replaces the TOKEN_METRIC event for that call; the
 * call event itself is unchanged. Rules: aforo-metering-sdks
 * contract/LLM-USAGE-SPEC.md.
 *   LLM_TOKEN_METRICS    — metric per token type, "TYPE=Metric name" pairs
 *                          separated by ";". Defaults: Agent Input Tokens,
 *                          Agent Output Tokens, Agent Cache Read Tokens,
 *                          Agent Cache Write Tokens, Agent Reasoning Tokens.
 *   LLM_PRODUCT_TYPE     — productType on the compound event; default (and
 *                          empty or "none") API. The ingestor needs one on
 *                          every event: without it, it infers AGENTIC_API from
 *                          the compound event's traceId and refuses the event.
 *   AFORO_COMPOUND_ENDPOINT — compound batch URL; default AFORO_ENDPOINT's
 *                          origin + /api/v1/ingest/compound/batch.
 * A compound answer names each event (results[i]): retryable is resent with
 * the same correlation id, and still failing after the in-handler retries
 * makes the handler throw like any transient failure; success false and not
 * retryable is dropped (EMF EventsRejected).
 *
 * Input lines: API Gateway access-log entries (JSON), and usage records
 * written by metering-proxy.js ({"aforoUsage":1,...}), which add what an
 * access log cannot see: MCP tool calls, token usage, session id / end. A
 * line with a Lambda log prefix is parsed from its first "{".
 *
 * Customer identity: the access-log entry's `customerId` field, which the
 * stage's access-log format populates from `$context.authorizer.customerId`
 * (set by authorizer.js from the verified JWT's customer_id claim), or — for
 * IAM-authorized routes — `caller` from `$context.identity.caller`. Both are
 * set by API Gateway from a verified credential. The API key VALUE
 * ($context.identity.apiKey) is a secret and the client IP is not an
 * identity: neither is ever used. Entries without an identity are skipped —
 * see README "Access-log format".
 *
 * Delivery: a transient failure (network, 5xx, 408, 429) that outlives the
 * in-handler retries makes the handler THROW, so Lambda's async retry
 * redelivers the same log payload; idempotency keys are derived from log
 * data only, so the ingestor deduplicates. A permanent 4xx is dropped (logged
 * + EMF metric) without throwing — a redelivery would be rejected again.
 *
 * Note: Margin guard enforcement is not possible here. This Lambda processes
 * CloudWatch Logs asynchronously and CANNOT block live requests. For
 * real-time L2/L3 enforcement, use margin-guard.js from a Lambda Authorizer.
 */

'use strict';

const https = require('https');
const http = require('http');
const zlib = require('zlib');
const crypto = require('crypto');
const { createSecretSource } = require('./aws-secret');

const AFORO_ENDPOINT = process.env.AFORO_ENDPOINT || '';
const AFORO_API_KEY = createSecretSource({
    label: 'Aforo API key',
    secretIdEnv: 'AFORO_API_KEY_SECRET_ARN',
    plainEnv: 'AFORO_API_KEY',
});
// Never sent to the ingestor (the tenant comes from the API key). Kept only
// because it is part of the frozen MCP idempotency-key shape and an EMF
// property; unset is fine.
const AFORO_TENANT_ID = process.env.AFORO_TENANT_ID || '';
const DEFAULT_METRIC = process.env.DEFAULT_METRIC || 'api_calls';
// Route-shaped names ("GET /v1/users/42") are not catalog metrics, so the old
// '{method} {path}' default produced events the ingestor rejects. Only
// honoured when set.
const METRIC_NAME_PATTERN = process.env.METRIC_NAME_PATTERN || '';
const QUANTITY_SOURCE = process.env.QUANTITY_SOURCE || '1';
// The ingestor rejects a batch of more than 1000 events with 400 (the whole
// batch), so FLUSH_COUNT is clamped to that however it is configured.
const MAX_BATCH_EVENTS = 1000;
const FLUSH_COUNT = Math.min(MAX_BATCH_EVENTS,
    Math.max(1, parseInt(process.env.FLUSH_COUNT || '500', 10) || 500));
const INCLUDE_METADATA = process.env.INCLUDE_METADATA !== 'false';
const MCP_ENABLED = process.env.MCP_ENABLED === 'true';
const PRODUCT_TYPE = normalizeProductType(process.env.PRODUCT_TYPE);
const CUSTOMER_ID_SOURCE = normalizeCustomerIdSource(process.env.CUSTOMER_ID_SOURCE);
const MCP_METRIC = (process.env.MCP_METRIC || '').trim();
const TOKEN_METRIC = process.env.TOKEN_METRIC === undefined ? 'Tokens Consumed' : process.env.TOKEN_METRIC.trim();
// AI_AGENT: the metric billed once per conversation (2.9.0). A gateway sees
// calls, not conversations, so a session unit on DEFAULT_METRIC billed every
// call as a session; this event is deduplicated per session instead.
const SESSION_METRIC = (process.env.SESSION_METRIC || '').trim();
// Operator config (trusted): the agent of AI_AGENT / MCP_SERVER events when
// neither the credential nor the upstream names one. See trustedAgentId.
const AGENT_ID = (process.env.AGENT_ID || '').trim();

// ── LLM token usage (2.10.0): compound events from proxy records with "llm" ──
const LLM_TOKEN_TYPES = Object.freeze(['INPUT', 'OUTPUT', 'CACHE_READ', 'CACHE_WRITE', 'REASONING']);
const LLM_DEFAULT_METRICS = Object.freeze({
    INPUT: 'Agent Input Tokens',
    OUTPUT: 'Agent Output Tokens',
    CACHE_READ: 'Agent Cache Read Tokens',
    CACHE_WRITE: 'Agent Cache Write Tokens',
    REASONING: 'Agent Reasoning Tokens',
});
// LLM_METRICS is set below MAX_METRIC_NAME_LENGTH, which it reads.
// Empty or 'none' means the default, API (the one type with no required fields).
const LLM_PRODUCT_TYPE = (process.env.LLM_PRODUCT_TYPE || '').trim().toUpperCase().replace(/^NONE$/, '') || 'API';
const COMPOUND_ENDPOINT = compoundEndpoint(process.env.AFORO_COMPOUND_ENDPOINT, AFORO_ENDPOINT);
// The ingestor takes at most 500 compound events per request.
const MAX_COMPOUND_BATCH = 500;
const LLM_CORRELATION_NAMESPACE = 'c8a3a2f4-4b8e-5d39-9a6b-0f6a3c1e7d52';
// The provider a response id belongs to, by API: the same key an SDK
// wrapper uses for the same response.
const LLM_API_PROVIDERS = Object.freeze({
    'openai.chat.completions': 'openai',
    'openai.responses': 'openai',
    'anthropic.messages': 'anthropic',
    'gemini.generateContent': 'google',
});
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Fields each productType must carry. An event missing them is rejected by
// the ingestor, so it is skipped here instead. An AI_AGENT agentId comes only
// from the authorizer context (X-Agent-Id is client-settable, never trusted);
// gRPC / GraphQL / WebSocket / MQTT fields are not in an API Gateway log, so
// those types are listed only so the check refuses them. Unknown types pass
// unchecked.
const PRODUCT_TYPE_REQUIRED_FIELDS = {
    API: [],
    AGENTIC_API: [],
    AI_AGENT: ['agentId', 'sessionId'],
    MCP_SERVER: ['toolName', 'agentId'],
    GRPC_API: ['grpcService', 'grpcMethod'],
    GRAPHQL_API: ['gqlOperationType'],
    WEBSOCKET_API: ['wsConnectionId'],
    MQTT_BROKER: ['mqttTopic'],
};
// Longest Retry-After (ms) honoured on a 429 before the next attempt.
const MAX_RETRY_AFTER_MS = 30000;

const METRIC_MAPPINGS = parseMetricMappings(process.env.METRIC_MAPPINGS);
const MAX_METRIC_NAME_LENGTH = 255;
const LLM_METRICS = parseLlmTokenMetrics(process.env.LLM_TOKEN_METRICS);

const EXCLUDE_PATHS = ['/health', '/ready', '/metrics', '/favicon.ico'];

/**
 * Parse a comma-separated list of HTTP status codes ("401,403,429").
 * Unset -> the default. A configured list REPLACES the default; an empty
 * value ("") or "none" meters everything. Non-numeric entries are skipped.
 */
function parseStatusCodeList(raw, fallback) {
    if (raw === undefined || raw === null) return fallback;
    return String(raw).split(',')
        .map((v) => Number(v.trim()))
        .filter((n) => Number.isInteger(n) && n >= 100 && n <= 599);
}

// Not metered by default (same default as Kong's exclude_status_codes).
// Remove a code here (EXCLUDE_STATUS_CODES env) to meter it; its
// executionStatus then follows the outcome table below (401/403/429 ->
// BLOCKED unless STATUS_OUTCOMES says otherwise).
const EXCLUDE_STATUS_CODES = parseStatusCodeList(process.env.EXCLUDE_STATUS_CODES, [401, 403, 429]);
const MAX_CUSTOMER_ID_LENGTH = 64;
// IngestUsageEventRequest.subscriptionId is @Size(max = 64).
const MAX_SUBSCRIPTION_ID_LENGTH = 64;
// IngestUsageEventRequest @Size limits.
const MAX_AGENT_ID_LENGTH = 36;
const MAX_SESSION_ID_LENGTH = 64;
const MAX_TRACE_ID_LENGTH = 128;
const MAX_TOOL_NAME_LENGTH = 64;

// Per-attempt HTTP timeout, and how much of the Lambda's remaining time is
// held back so the handler can return (and report failure) before the
// platform kills it.
const REQUEST_TIMEOUT_MS = 10000;
const DEADLINE_SAFETY_MS = 1500;
// A refused key rereads the secret at most once per container per this many
// milliseconds. A key that stays refused (revoked, wrong secret) would
// otherwise call GetSecretValue on every invocation, bypassing the cache.
const FORCED_KEY_REFRESH_MIN_MS = 60000;
let lastForcedKeyRefreshAt = -Infinity;
const MAX_ATTEMPTS = 3;

/** Trim + upper-case a configured productType; "API" when unset or blank. */
function normalizeProductType(raw) {
    const v = typeof raw === 'string' ? raw.trim().toUpperCase() : '';
    return v || 'API';
}

/**
 * "consumer" (default) or "authorizer". Anything else — including the
 * long-removed "header" — is treated as "authorizer", the narrower source,
 * with a warning: a client-settable header is never an identity.
 */
function normalizeCustomerIdSource(raw) {
    const v = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
    if (v === '' || v === 'consumer') return 'consumer';
    if (v !== 'authorizer') {
        console.warn(`[aforo-metering] CUSTOMER_ID_SOURCE="${raw}" is not supported — using "authorizer"`);
    }
    return 'authorizer';
}

/**
 * Resolve the customer from VERIFIED identity only: the Aforo authorizer's
 * customerId, then (source "consumer") the IAM caller. Never the API key
 * value, a request header, or the client IP. Returns '' when there is none.
 */
function resolveCustomerId(parsed, source = CUSTOMER_ID_SOURCE) {
    const fromAuthorizer = (parsed.customerId || '').trim();
    if (fromAuthorizer) return fromAuthorizer;
    if (source === 'consumer') return (parsed.caller || '').trim();
    return '';
}

/**
 * Parse METRIC_MAPPINGS. Invalid config is logged loudly and ignored rather
 * than crashing every invocation: events then fall through to
 * METRIC_NAME_PATTERN / DEFAULT_METRIC.
 */
function parseMetricMappings(raw) {
    if (!raw || !raw.trim()) return [];
    try {
        const rules = JSON.parse(raw);
        if (!Array.isArray(rules)) throw new Error('not a JSON array');
        return rules.filter((r) => {
            const ok = r && typeof r.value === 'string' && r.value !== ''
                && typeof r.metricName === 'string' && r.metricName.trim() !== ''
                && ['EXACT', 'PREFIX', 'CONTAINS'].includes(r.matchType || 'EXACT');
            if (!ok) console.error(`METRIC_MAPPINGS: ignoring invalid rule ${JSON.stringify(r)}`);
            return ok;
        });
    } catch (err) {
        console.error(`METRIC_MAPPINGS is not valid JSON (${err.message}) — no mapping applies`);
        return [];
    }
}

function mappingMatches(path, rule) {
    if (!path) return false;
    const kind = rule.matchType || 'EXACT';
    if (kind === 'EXACT') return path === rule.value;
    if (kind === 'PREFIX') return path.startsWith(rule.value);
    if (kind === 'CONTAINS') return path.includes(rule.value);
    return false;
}

/**
 * Resolve the metric: METRIC_MAPPINGS (first match) → METRIC_NAME_PATTERN
 * (only if explicitly configured) → DEFAULT_METRIC.
 */
function resolveMetricName(parsed, mappings = METRIC_MAPPINGS,
                           pattern = METRIC_NAME_PATTERN, defaultMetric = DEFAULT_METRIC) {
    for (const rule of mappings) {
        if (mappingMatches(parsed.path, rule)) return rule.metricName;
    }
    if (pattern) {
        return pattern
            .replace('{method}', parsed.method || 'UNKNOWN')
            .replace('{path}', parsed.path || '/')
            .replace('{service}', parsed.stage || '')
            .replace('{route}', parsed.resource || '');
    }
    return defaultMetric;
}

const OUTCOME_STATUSES = new Set([
    'SUCCESS', 'PARTIAL', 'TIMEOUT', 'ERROR', 'VALIDATION_FAILED', 'FAILED',
    'FAILURE', 'CANCELLED', 'PENDING', 'BLOCKED', 'HITL_REQUIRED',
]);

/**
 * Parse a status→outcome override list: "404=VALIDATION_FAILED,429=ERROR".
 * Keys are exact HTTP codes 200-599; values are canonical statuses
 * (case-insensitive). Invalid entries are skipped with a warning so one
 * typo never disables metering.
 */
function parseStatusOutcomes(raw) {
    const map = {};
    if (!raw || typeof raw !== 'string') return map;
    for (const part of raw.split(',')) {
        const entry = part.trim();
        if (!entry) continue;
        const eq = entry.indexOf('=');
        const code = eq > 0 ? entry.slice(0, eq).trim() : '';
        const outcome = eq > 0 ? entry.slice(eq + 1).trim().toUpperCase() : '';
        if (!/^[2-5]\d\d$/.test(code) || !OUTCOME_STATUSES.has(outcome)) {
            console.warn(`[aforo-metering] STATUS_OUTCOMES: ignoring invalid entry "${entry}"`);
            continue;
        }
        map[code] = outcome;
    }
    return map;
}

const STATUS_OUTCOMES = parseStatusOutcomes(process.env.STATUS_OUTCOMES);

/**
 * Map the upstream HTTP status to the server's executionStatus value
 * space for OUTCOME_BASED pricing (each event billed at a per-status
 * weight; every other pricing model ignores the field). Shared rule —
 * identical in all five gateway plugins (README "Execution status mapping").
 * Default table (policy locked 2026-09-30):
 *   2xx/3xx -> SUCCESS, 408/504 -> TIMEOUT, 499 -> CANCELLED,
 *   400/422 -> VALIDATION_FAILED, 401/403/429 -> BLOCKED,
 *   every other 4xx and 5xx (404 included) -> ERROR,
 *   unknown / 0 / missing / non-numeric / 1xx / out of range -> undefined.
 * `overrides` (STATUS_OUTCOMES env) wins over the default for exact codes.
 * Callers MUST only set the field when the result is defined — never
 * send null or an empty string.
 */
function outcomeFromStatus(status, overrides = STATUS_OUTCOMES) {
    const s = Number(status);
    if (!Number.isFinite(s) || s < 200 || s > 599) return undefined;
    const code = Math.floor(s);
    if (overrides && typeof overrides === 'object') {
        const o = overrides[String(code)];
        if (typeof o === 'string' && OUTCOME_STATUSES.has(o.toUpperCase())) {
            return o.toUpperCase();
        }
    }
    if (code < 400) return 'SUCCESS';
    if (code === 408 || code === 504) return 'TIMEOUT';
    if (code === 499) return 'CANCELLED';
    if (code === 400 || code === 422) return 'VALIDATION_FAILED';
    if (code === 401 || code === 403 || code === 429) return 'BLOCKED';
    return 'ERROR';
}

/**
 * The trace id in a client's W3C trace context. Kept for callers and tests;
 * since 2.9.0 buildUsageEvent no longer uses it: neither a product type nor
 * a billing trace (AGENTIC_API goal, AI_AGENT session) comes from the client.
 *
 * Per descriptor eventSchema.inferenceRule = HAS_TRACE (agentic_api.json),
 * a request with a resolvable trace id classifies as AGENTIC_API.
 * Preferred source is the W3C traceparent header (parsed for its 32-hex
 * trace_id field); fallback is x-trace-id per descriptor
 * tracing.allowFallback = true (non-OTel callers). MCP JSON-RPC still
 * wins the productType when both signals are present — the handler
 * checks MCP first and only consults this helper afterwards when
 * productType is still unset. Malformed traceparent falls through
 * cleanly; never invent a productType from an unparseable header.
 *
 * @param {Object|null} trace Trace-context object with .traceparent + .xTraceId.
 * @returns {string|null} 32-hex trace_id (lowercased) or trimmed x-trace-id,
 *                        or null when no signal is present or valid.
 */
function extractAgenticTraceId(trace) {
    if (!trace) return null;

    if (trace.traceparent) {
        // W3C format: version-trace_id-parent_id-flags (hex widths 2-32-16-2).
        // Invalid per spec: version=="ff", trace_id all zeros, parent_id all zeros.
        const parts = String(trace.traceparent).split('-');
        if (parts.length === 4 &&
            /^[0-9a-f]{2}$/i.test(parts[0]) && parts[0].toLowerCase() !== 'ff' &&
            /^[0-9a-f]{32}$/i.test(parts[1]) && !/^0+$/.test(parts[1]) &&
            /^[0-9a-f]{16}$/i.test(parts[2]) && !/^0+$/.test(parts[2]) &&
            /^[0-9a-f]{2}$/i.test(parts[3])) {
            return parts[1].toLowerCase();
        }
    }

    if (trace.xTraceId) {
        // Non-OTel fallback. Descriptor types trace_id as String, not UUID —
        // no shape check beyond non-empty after trim. An AWS X-Ray header
        // value ("Root=1-abc-def;Parent=...;Sampled=1") keeps only the root id.
        const trimmed = stripXRayRoot(trace.xTraceId);
        if (trimmed.length > 0) {
            return trimmed;
        }
    }

    return null;
}

/** "Root=1-5759e988-bd862e3f;Parent=53995c3f;Sampled=1" → "1-5759e988-bd862e3f"; other values trimmed. */
function stripXRayRoot(value) {
    let v = String(value).trim();
    const m = /^Root=([^;]*)/i.exec(v);
    if (m) v = m[1].trim();
    return v;
}

/** A client-influenced id longer than the ingestor allows is hashed, never dropped (dropping would skip billing). */
function fitId(value, max) {
    const v = String(value);
    if (v.length <= max) return v;
    return crypto.createHash('sha256').update(v).digest('hex').slice(0, max);
}

/**
 * Metric for an MCP tools/call: METRIC_MAPPINGS (first match) → MCP_METRIC →
 * DEFAULT_METRIC. No name is hard-coded: the ingestor rejects a metric that
 * is not in the tenant's catalog.
 */
function resolveMcpMetricName(parsed, mappings = METRIC_MAPPINGS, mcpMetric = MCP_METRIC, defaultMetric = DEFAULT_METRIC) {
    for (const rule of mappings) {
        if (mappingMatches(parsed.path, rule)) return rule.metricName;
    }
    return mcpMetric || defaultMetric;
}

/**
 * The agent an AI_AGENT or MCP_SERVER event is billed to, from sources the
 * client cannot touch, first found wins: the verified credential's agent_id
 * (authorizer context), the upstream's agent RESPONSE header (proxy record),
 * the operator's AGENT_ID, then the API itself (API Gateway apiId), as Kong
 * falls back to its service id. '' when none. Never a client header or the
 * JSON-RPC params._meta.agent_id: the ingestor keys per-agent rate limits by
 * tenant + agentId, so a client-chosen id could spend another customer's
 * agent limit (2.9.0; the header path was removed in 2.0.0 for the same reason).
 */
function trustedAgentId(parsed, configured = AGENT_ID) {
    for (const v of [parsed.agentId, parsed.upstreamAgentId, configured, parsed.apiId]) {
        if (v !== undefined && v !== null && String(v).trim() !== '') return String(v).trim();
    }
    return '';
}

/**
 * LLM_TOKEN_METRICS: "TYPE=Metric name" pairs separated by ";" (e.g.
 * "INPUT=LLM Input;OUTPUT=LLM Output"). A type not named keeps its default;
 * an unknown type or an empty or over-long name is skipped with a warning.
 */
function parseLlmTokenMetrics(raw) {
    const out = { ...LLM_DEFAULT_METRICS };
    for (const part of String(raw || '').split(';')) {
        const entry = part.trim();
        if (!entry) continue;
        const eq = entry.indexOf('=');
        const type = eq > 0 ? entry.slice(0, eq).trim().toUpperCase() : '';
        const name = eq > 0 ? entry.slice(eq + 1).trim() : '';
        if (!LLM_TOKEN_TYPES.includes(type) || !name || name.length > MAX_METRIC_NAME_LENGTH) {
            console.warn(`[aforo-metering] LLM_TOKEN_METRICS: ignoring invalid entry "${entry}"`);
            continue;
        }
        out[type] = name;
    }
    return Object.freeze(out);
}

/** AFORO_COMPOUND_ENDPOINT, else AFORO_ENDPOINT's origin + the compound batch path; '' when neither is a URL. */
function compoundEndpoint(explicit, ingestEndpoint) {
    const set = String(explicit || '').trim();
    if (set) return set;
    try {
        return `${new URL(String(ingestEndpoint || '').trim()).origin}/api/v1/ingest/compound/batch`;
    } catch {
        return '';
    }
}

/** RFC 4122 version 5 (SHA-1, name-based) UUID; the same as llm-usage.js. */
function uuidV5(name, namespace = LLM_CORRELATION_NAMESPACE) {
    const ns = Buffer.from(namespace.replace(/-/g, ''), 'hex');
    const hash = crypto.createHash('sha1').update(Buffer.concat([ns, Buffer.from(String(name), 'utf8')])).digest();
    hash[6] = (hash[6] & 0x0f) | 0x50;
    hash[8] = (hash[8] & 0x3f) | 0x80;
    const h = hash.subarray(0, 16).toString('hex');
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/** A proxy record's "llm" object, checked: counts as whole numbers, strings capped; null when it has no counts. */
function normalizeLlmRecord(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !raw.tokens || typeof raw.tokens !== 'object') return null;
    const s = (v, max) => (typeof v === 'string' && v.trim() !== '' ? v.trim().slice(0, max) : '');
    const tokens = {};
    for (const t of LLM_TOKEN_TYPES) {
        const n = Number(raw.tokens[t]);
        if (Number.isFinite(n) && n > 0) tokens[t] = Math.floor(n);
    }
    const out = {
        api: s(raw.api, 64),
        provider: s(raw.provider, 64),
        model: s(raw.model, 128),
        responseId: s(raw.responseId, 128),
        correlationId: s(raw.correlationId, 36),
        // The proxy's decision: its upstream is a provider's own host (or one
        // listed in LLM_TRUSTED_RESPONSE_ID_HOSTS), so the response id may
        // key the event (spec section 5).
        responseIdTrusted: raw.responseIdTrusted === true,
        stream: raw.stream === true,
        serviceTier: s(raw.serviceTier, 64),
        tokens,
        estimated: null,
    };
    const est = raw.estimated;
    if (est && typeof est === 'object' && typeof est.reason === 'string' && est.reason.trim()) {
        const types = Array.isArray(est.types) ? est.types.filter((t) => LLM_TOKEN_TYPES.includes(t)) : [];
        out.estimated = { reason: est.reason.trim().slice(0, 32), types };
    }
    return out;
}

/**
 * The compound event for a record's LLM token usage: { event } or
 * { skip: reason }; null when the record has none. Built only from the log
 * entry, so a redelivered payload rebuilds the same event (correlation id,
 * occurredAt, measurement order).
 */
function buildLlmUsageEvent(parsed, logEvent) {
    const llm = parsed && parsed.llm;
    if (!llm) return null;
    // The same call-level rules as the call event.
    if (parsed.refused) return { skip: 'refused before the upstream' };
    if (EXCLUDE_PATHS.some((p) => parsed.path && parsed.path.startsWith(p))) return { skip: 'excluded path' };
    if (EXCLUDE_STATUS_CODES.includes(parsed.status)) return { skip: 'excluded status' };
    if ((parsed.method || '').toUpperCase() === 'OPTIONS') return { skip: 'OPTIONS' };
    const customerId = resolveCustomerId(parsed);
    if (!customerId) return { skip: 'no customerId' };
    if (customerId.length > MAX_CUSTOMER_ID_LENGTH) return { skip: 'customerId longer than 64 chars' };

    const measurements = [];
    for (const type of LLM_TOKEN_TYPES) {
        const quantity = llm.tokens[type];
        if (quantity > 0) measurements.push({ metricName: LLM_METRICS[type], quantity, unit: 'tokens', tokenType: type });
    }
    // A response whose counts are all zero sends no event.
    if (measurements.length === 0) return { skip: 'all token counts zero' };

    let correlationId = UUID_PATTERN.test(llm.correlationId) ? llm.correlationId.toLowerCase() : '';
    if (!correlationId) {
        // No usable id in the record: still stable across redelivery. The
        // response id keys it only when the proxy trusted its upstream's ids;
        // otherwise two calls to a server that reuses its ids would share one
        // and the ingestor would drop the second as a duplicate.
        const idProvider = LLM_API_PROVIDERS[llm.api] || llm.provider;
        correlationId = llm.responseIdTrusted && idProvider && llm.responseId
            ? uuidV5(`${idProvider}:${llm.responseId}`)
            : uuidV5(`aforo-request:${parsed.requestId || logEvent.id}`);
    }
    const event = {
        correlationId,
        customerId,
        occurredAt: new Date(logEvent.timestamp).toISOString(),
    };
    if (llm.model) event.model = llm.model;
    if (llm.provider) event.provider = llm.provider;
    event.productType = LLM_PRODUCT_TYPE;
    // Only the metadata keys the spec names (section 1): no paths, no keys,
    // never prompt or completion text.
    const metadata = {};
    if (llm.api) metadata.llm_api = llm.api;
    if (llm.responseId) metadata.response_id = llm.responseId;
    metadata.stream = llm.stream;
    if (llm.serviceTier) metadata.service_tier = llm.serviceTier;
    if (parsed.isProxyRecord && parsed.sessionId) metadata.session_id = fitId(parsed.sessionId, MAX_SESSION_ID_LENGTH);
    if (parsed.isProxyRecord && parsed.traceId) metadata.trace_id = fitId(parsed.traceId, MAX_TRACE_ID_LENGTH);
    if (llm.estimated) {
        metadata.tokens_estimated = true;
        metadata.tokens_estimated_reason = llm.estimated.reason;
        if (llm.estimated.types.length) metadata.tokens_estimated_types = llm.estimated.types.join(',');
    }
    event.metadata = metadata;
    event.measurements = measurements;
    return { event };
}

/**
 * Build the usage events for a parsed log entry: { event, events } (event is
 * events[0]) or { skip: reason }. Usually one event; an MCP batch gives one
 * per tool call, and an AI_AGENT call with token usage adds a token event.
 * Everything in the event — idempotencyKey included — is derived from the
 * log entry alone, so a redelivered log payload rebuilds identical events.
 */
function buildUsageEvent(parsed, logEvent) {
    // The proxy refused the call before the upstream (Aforo limit used up):
    // never billed, whatever EXCLUDE_STATUS_CODES says.
    if (parsed.refused) return { skip: 'refused before the upstream' };
    if (EXCLUDE_PATHS.some(p => parsed.path && parsed.path.startsWith(p))) return { skip: 'excluded path' };
    if (EXCLUDE_STATUS_CODES.includes(parsed.status)) return { skip: 'excluded status' };

    // CORS preflights are a browser protocol detail, not a billable call, and
    // carry no Authorization header — so they can never have a customer.
    if ((parsed.method || '').toUpperCase() === 'OPTIONS') return { skip: 'OPTIONS' };

    const customerId = resolveCustomerId(parsed);
    if (!customerId) return { skip: 'no customerId' };
    if (customerId.length > MAX_CUSTOMER_ID_LENGTH) return { skip: 'customerId longer than 64 chars' };

    // W3C Trace Context (null when absent — fidelity, not synthetic)
    const headers = parsed.headers || {};
    const trace = {
        traceparent: headers['traceparent'] ?? null,
        tracestate: headers['tracestate'] ?? null,
        xTraceId: headers['x-trace-id'] ?? null,
        xRequestId: headers['x-request-id'] ?? null,
    };

    // The upstream's quantity RESPONSE header (proxy record) wins, as Kong's
    // quantity_header: only the backend knows how many units a call was. Not
    // for AI_AGENT, where it is the token count (the token event, below).
    const upstreamQuantity = Number.isFinite(parsed.quantity) && parsed.quantity > 0
        && PRODUCT_TYPE !== 'AI_AGENT' ? parsed.quantity : null;
    const usageEvent = {
        customerId,
        metricName: resolveMetricName(parsed),
        quantity: upstreamQuantity !== null ? upstreamQuantity
            : (QUANTITY_SOURCE === 'response_size' ? (parsed.responseLength || 0) : 1),
        // requestId and the CloudWatch event id are both stable across Lambda
        // retries of the same log batch, so a re-sent event deduplicates.
        idempotencyKey: parsed.requestId || `${logEvent.id}`,
        occurredAt: new Date(logEvent.timestamp).toISOString(),
        productType: PRODUCT_TYPE,
        endpointPath: parsed.path,
        httpMethod: parsed.method,
        statusCode: parsed.status,
        responseTimeMs: parsed.latency || 0,
        trace,
    };

    if (INCLUDE_METADATA) {
        usageEvent.metadata = {
            gateway: 'aws-api-gateway',
            method: parsed.method,
            path: parsed.path,
            status: parsed.status,
            latency: parsed.latency,
            responseLength: parsed.responseLength,
            stage: parsed.stage,
            resource: parsed.resource,
            requestId: parsed.requestId,
            endpoint_path: parsed.path,
            http_method: parsed.method,
            status_code: parsed.status,
            response_time_ms: parsed.latency,
        };
    }
    if (parsed.keyId) {
        // Billing-hierarchy attribution (same as the Kong plugin's metadata.keyId).
        usageEvent.metadata = usageEvent.metadata || {};
        usageEvent.metadata.keyId = parsed.keyId;
    }
    if (parsed.subscriptionId && parsed.subscriptionId.length <= MAX_SUBSCRIPTION_ID_LENGTH) {
        // Top-level field the ingestor reads; it outranks hierarchy enrichment.
        usageEvent.subscriptionId = parsed.subscriptionId;
    }

    // MCP tools/call: from a proxy record (record.mcp, always honoured) or,
    // legacy, from a requestBody in the access log when MCP_ENABLED.
    let mcpCalls = [];
    let legacyMcp = false;
    if (Array.isArray(parsed.mcp) && parsed.mcp.length > 0) {
        mcpCalls = parsed.mcp;
    } else if (MCP_ENABLED && parsed.method === 'POST' && parsed.requestBody) {
        const mcpInfo = detectMcpToolCall(parsed.requestBody);
        if (mcpInfo) { mcpCalls = [mcpInfo]; legacyMcp = true; }
    }

    let candidates;
    if (mcpCalls.length > 0) {
        const mcpMetricName = resolveMcpMetricName(parsed);
        candidates = mcpCalls.map((call, index) => {
            const ev = { ...usageEvent };
            if (usageEvent.metadata) ev.metadata = { ...usageEvent.metadata };
            ev.metricName = mcpMetricName;
            ev.quantity = 1;
            ev.toolName = typeof call.toolName === 'string' ? call.toolName.slice(0, MAX_TOOL_NAME_LENGTH) : call.toolName;
            // Never params._meta.agent_id (client-chosen): see trustedAgentId.
            const agentId = trustedAgentId(parsed) || null;
            ev.agentId = agentId && String(agentId).length <= MAX_AGENT_ID_LENGTH ? agentId : null;
            // MCP_SERVER requires toolName AND agentId: classify as MCP_SERVER
            // only when both are known, otherwise keep PRODUCT_TYPE rather
            // than send an event the ingestor must reject.
            if (ev.toolName && ev.agentId) ev.productType = 'MCP_SERVER';
            // The MCP session, from the proxy record only (the upstream's
            // session header, else its Mcp-Session-Id answer; 2.9.0). The
            // ingestor tracks sessions and bills their duration by it. Longer
            // than it takes: hashed, not dropped (Kong does the same).
            if (parsed.isProxyRecord && parsed.sessionId) ev.sessionId = fitId(parsed.sessionId, MAX_SESSION_ID_LENGTH);
            ev.executionDurationMs = parsed.latency || 0;
            // The tool's own outcome (proxy, 2.9.0): a tool that failed inside
            // an HTTP 200 is ERROR / TIMEOUT, not SUCCESS. Only on a 2xx, as
            // in the Kong plugin; any other status keeps its HTTP outcome.
            if (call.status && parsed.status >= 200 && parsed.status < 300) ev.executionStatus = call.status;
            ev.idempotencyKey = legacyMcp
                // FROZEN key shape (log data + the static tenant setting
                // only). Changing it would double-bill retries in flight
                // across an upgrade. The CloudWatch event id stands in when
                // the log format has no requestId.
                ? `mcp:${AFORO_TENANT_ID}:${parsed.requestId || logEvent.id}:${call.toolName}:${logEvent.timestamp}`
                : `${parsed.requestId || logEvent.id}:mcp:${index}`;
            return ev;
        });
    } else {
        candidates = [usageEvent];
        // AGENTIC_API: the type is the operator's (PRODUCT_TYPE), never
        // inferred from a client's traceparent / x-trace-id (until 2.8.0 a
        // client could turn any API call into AGENTIC_API this way). Aforo
        // folds every event of a (tenant, traceId) into one goal, so the trace
        // is billing identity and comes only from what the client cannot
        // touch: the upstream's trace RESPONSE header (proxy record), else
        // this request alone (Kong: trace_id_header, else its request id).
        // The client's trace headers still travel in event.trace, for
        // correlation. traceId goes top-level (the ingestor reads descriptor
        // requiredFields from the top level, not from metadata).
        if (usageEvent.productType === 'AGENTIC_API') {
            usageEvent.traceId = fitId(parsed.traceId || parsed.requestId || `${logEvent.id}`, MAX_TRACE_ID_LENGTH);
        }
    }

    // Outcome for OUTCOME_BASED pricing — every event path (standard API,
    // AGENTIC_API, AI_AGENT, MCP). Omitted when the status is not
    // determinable. An MCP tool call whose outcome the proxy read from the
    // JSON-RPC answer already has it (above), and keeps it.
    const executionStatus = outcomeFromStatus(parsed.status);

    const events = [];
    for (const ev of candidates) {
        if (executionStatus && !ev.executionStatus) ev.executionStatus = executionStatus;

        if (ev.productType === 'AI_AGENT') {
            // agentId only from sources the client cannot touch (trustedAgentId).
            const agentId = trustedAgentId(parsed);
            if (!agentId) return { skip: 'productType AI_AGENT missing agentId (authorizer, upstream header, AGENT_ID or apiId)' };
            if (agentId.length > MAX_AGENT_ID_LENGTH) return { skip: 'agentId longer than 36 chars' };
            ev.agentId = agentId;
            // The session is the upstream's (proxy record), else this request.
            const sessionId = parsed.sessionId || parsed.requestId || `${logEvent.id}`;
            ev.sessionId = fitId(sessionId, MAX_SESSION_ID_LENGTH);
            // The ingestor folds usage into a session by tenant + traceId. A
            // client's traceparent here let a caller pick, or join, the session
            // its calls were counted in, another customer's included. The trace
            // is derived from the customer + agent + session instead, so every
            // call of a session aggregates into one row and no one else's.
            ev.traceId = sessionTraceId(customerId, agentId, sessionId);
            if (parsed.sessionBoundary === 'SESSION_END') ev.sessionBoundary = 'SESSION_END';
        }

        // The Lambda cannot know the catalog, but a blank or oversized name can
        // never be a metric: drop it here rather than have the ingestor reject it.
        const metricName = typeof ev.metricName === 'string' ? ev.metricName.trim() : '';
        if (!metricName || metricName.length > MAX_METRIC_NAME_LENGTH) {
            console.warn(`[aforo-metering] dropping event for ${parsed.method} ${parsed.path}: ` +
                `metric name is ${metricName ? 'longer than 255 chars' : 'empty'}`);
            return { skip: 'invalid metricName' };
        }
        ev.metricName = metricName;

        // The ingestor requires quantity > 0 (e.g. a 204 with
        // QUANTITY_SOURCE=response_size has none).
        if (!(Number.isFinite(ev.quantity) && ev.quantity > 0)) return { skip: 'quantity <= 0' };

        const required = PRODUCT_TYPE_REQUIRED_FIELDS[ev.productType] || [];
        const missing = required.filter(f => ev[f] === undefined || ev[f] === null || ev[f] === '');
        if (missing.length > 0) return { skip: `productType ${ev.productType} missing ${missing.join('+')}` };

        events.push(ev);
    }

    // AI_AGENT token event: one per call (input + output tokens) when the
    // record carries token usage and TOKEN_METRIC is configured. Without a
    // split, the upstream's quantity header (Kong's X-Aforo-Quantity) is the
    // token count, so the same backend is billed the same on Kong and AWS.
    const callEvent = events[0];
    // A record with LLM usage (2.10.0) bills its tokens in one compound event
    // (buildLlmUsageEvent) instead: never both.
    const tokens = !parsed.llm && parsed.tokens && typeof parsed.tokens === 'object' ? parsed.tokens : null;
    const headerTokens = !parsed.llm && !tokens && Number.isFinite(parsed.quantity) && parsed.quantity > 0
        ? Math.floor(parsed.quantity) : 0;
    if (callEvent && callEvent.productType === 'AI_AGENT' && TOKEN_METRIC && (tokens || headerTokens > 0)) {
        const input = tokens ? positiveCount(tokens.input) : 0;
        const output = tokens ? positiveCount(tokens.output) : 0;
        const total = tokens ? input + output : headerTokens;
        if (total > 0) {
            const tokenEvent = {
                ...callEvent,
                metricName: TOKEN_METRIC,
                quantity: total,
                idempotencyKey: `${parsed.requestId || logEvent.id}:tokens`,
                metadata: tokens
                    ? { ...(callEvent.metadata || {}), input_tokens: input, output_tokens: output }
                    : { ...(callEvent.metadata || {}) },
            };
            // The usage-ingestor's own fields (model, provider): the Provider
            // column, summary/by-model and COGS read them. Its metadata
            // fallback reads model_name but not model_provider, so the
            // provider reached Aforo only as metadata. The metadata keys stay
            // for metric filters that already use them.
            if (tokens && tokens.model) {
                tokenEvent.model = String(tokens.model);
                tokenEvent.metadata.model_name = tokenEvent.model;
            }
            if (tokens && tokens.provider) {
                tokenEvent.provider = String(tokens.provider);
                tokenEvent.metadata.model_provider = tokenEvent.provider;
            }
            // The token event is sent after the call event, so it carries the
            // session boundary: closing on the call event would leave this
            // call's tokens to a session that has already ended.
            if (callEvent.sessionBoundary) {
                delete callEvent.sessionBoundary;
                tokenEvent.sessionBoundary = 'SESSION_END';
            }
            events.push(tokenEvent);
        }
    }

    // AI_AGENT session event (2.9.0): SESSION_METRIC, quantity 1, once per
    // conversation. Its idempotency key is the session's (customer + agent +
    // session, the derived traceId), so every call of a conversation sends
    // the same key and Aforo keeps only the first: the ingestor's unique
    // index on (tenant, idempotency key) refuses the rest, and counters,
    // quotas and revenue skip a refused duplicate. Without an upstream
    // session each call is its own session, so each call is one session.
    // It never carries SESSION_END: a later call's duplicate is dropped, so
    // the end rides on the token event or the separate call event.
    // A call the upstream never answered (proxy 502/504) has no session of
    // its own: its "session" would be the request id, a session that never
    // happened. It counts none; when the call event IS the session event it
    // is dropped too, and the call alone is not billed as a session.
    if (callEvent && callEvent.productType === 'AI_AGENT' && SESSION_METRIC && parsed.upstreamFailed) {
        if (callEvent.metricName === SESSION_METRIC) {
            events.shift();
            if (events.length === 0) return { skip: 'upstream never answered: no AI-agent session to count' };
        }
        return { event: events[0], events };
    }
    if (callEvent && callEvent.productType === 'AI_AGENT' && SESSION_METRIC
        && SESSION_METRIC.length <= MAX_METRIC_NAME_LENGTH && callEvent.traceId) {
        const sessionEvent = {
            ...callEvent,
            metricName: SESSION_METRIC,
            quantity: 1,
            idempotencyKey: `session:${callEvent.traceId}`,
            metadata: callEvent.metadata ? { ...callEvent.metadata } : callEvent.metadata,
        };
        delete sessionEvent.sessionBoundary;
        if (callEvent.metricName === SESSION_METRIC) {
            // DEFAULT_METRIC is the session unit: the call event IS the
            // session event. A SESSION_END still on it moves to the token
            // event when there is one; otherwise it is lost (documented).
            if (callEvent.sessionBoundary && events.length > 1) events[1].sessionBoundary = 'SESSION_END';
            events[0] = sessionEvent;
        } else {
            events.push(sessionEvent);
        }
    }

    return { event: events[0], events };
}

/** 32 lowercase hex chars, stable per (customer, agent, session). */
function sessionTraceId(customerId, agentId, sessionId) {
    return crypto.createHash('sha256')
        .update(`${customerId || ''}:${agentId}:${sessionId}`)
        .digest('hex')
        .slice(0, 32);
}

function positiveCount(v) {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

/**
 * Lambda handler — processes CloudWatch Logs events.
 */
async function handler(event, context) {
    const payload = Buffer.from(event.awslogs.data, 'base64');
    const decompressed = zlib.gunzipSync(payload);
    const logData = JSON.parse(decompressed.toString('utf8'));

    if (logData.messageType === 'CONTROL_MESSAGE') {
        console.log('Control message — skipping');
        return { statusCode: 200, body: 'Control message' };
    }

    const logEvents = logData.logEvents || [];
    if (logEvents.length === 0) {
        return { statusCode: 200, body: 'No events' };
    }

    console.log(`Processing ${logEvents.length} log events from ${logData.logGroup}`);

    const usageEvents = [];
    // LLM token usage (2.10.0): compound events, sent to the compound endpoint.
    const compoundEvents = [];
    const skipped = {};
    for (const logEvent of logEvents) {
        const parsed = parseAccessLog(logEvent.message);
        if (!parsed) { skipped['unparseable'] = (skipped['unparseable'] || 0) + 1; continue; }
        // Independent of the call event: a call-event setting that drops the
        // call (metric name, productType fields) does not lose the tokens.
        const llm = buildLlmUsageEvent(parsed, logEvent);
        if (llm && llm.skip) {
            skipped[`llm ${llm.skip}`] = (skipped[`llm ${llm.skip}`] || 0) + 1;
        } else if (llm) {
            compoundEvents.push(llm.event);
        }
        const result = buildUsageEvent(parsed, logEvent);
        if (result.skip) {
            skipped[result.skip] = (skipped[result.skip] || 0) + 1;
            continue;
        }
        usageEvents.push(...result.events);
    }

    if (skipped['no customerId']) {
        console.warn(`Skipped ${skipped['no customerId']} entries with no customerId. The stage's access-log format ` +
            'must include "customerId":"$context.authorizer.customerId" and the route must use the Aforo authorizer ' +
            '(or, for IAM-authorized routes, "caller":"$context.identity.caller").');
    }
    const noAgent = Object.keys(skipped).find((k) => k.startsWith('productType AI_AGENT missing agentId'));
    if (noAgent) {
        console.warn(`Skipped ${skipped[noAgent]} AI_AGENT entries with no agentId. agentId is taken only from the ` +
            'authorizer context (the JWT agent_id claim via key-authorizer.js), never from a client header.');
    }
    if (skipped['invalid metricName']) {
        emitMetric('EventsDroppedInvalidMetric', skipped['invalid metricName'], logEvents.length);
    }
    if (Object.keys(skipped).length > 0) console.log(`Skipped: ${JSON.stringify(skipped)}`);

    if (usageEvents.length === 0 && compoundEvents.length === 0) {
        console.log('No usage events after filtering');
        return { statusCode: 200, body: 'No events after filtering' };
    }

    // Read the key before sending anything. Not configured, or Secrets Manager
    // unreachable on a cold start: throw, so Lambda's async retry redelivers
    // the log payload (and the OnFailure queue keeps it) instead of posting
    // without a key and having the ingestor drop the batch with 401.
    if (!AFORO_API_KEY.configured) {
        throw new Error('Aforo API key is not configured: set AFORO_API_KEY_SECRET_ARN');
    }
    const apiKey = await AFORO_API_KEY.get();

    // Each batch: { compound, events }. Usage events go to AFORO_ENDPOINT,
    // compound events (LLM token usage) to the compound batch endpoint.
    const batches = [];
    for (let i = 0; i < usageEvents.length; i += FLUSH_COUNT) {
        batches.push({ compound: false, events: usageEvents.slice(i, i + FLUSH_COUNT) });
    }
    for (let i = 0; i < compoundEvents.length; i += MAX_COMPOUND_BATCH) {
        batches.push({ compound: true, events: compoundEvents.slice(i, i + MAX_COMPOUND_BATCH) });
    }
    const send = (b, key) => (b.compound ? sendCompoundToAforo(b.events, deadline, key) : sendToAforo(b.events, deadline, key));

    // All batches share one deadline and are sent concurrently, so a slow or
    // failing batch cannot consume the time the later ones needed.
    const remaining = context && typeof context.getRemainingTimeInMillis === 'function'
        ? context.getRemainingTimeInMillis() : 30000;
    const deadline = Date.now() + remaining - DEADLINE_SAFETY_MS;

    const results = await Promise.all(batches.map((b) => send(b, apiKey)));

    // 401/403: the key was refused. The usual cause is a rotated key still
    // cached in this container (aws-secret.js keeps it 5 min). Reread the
    // secret once and resend those batches with the same bodies (same keys, so
    // a batch that did land is deduplicated), at most once a minute per
    // container (FORCED_KEY_REFRESH_MIN_MS). Refused again, or the secret
    // cannot be read, or it still holds the same key: the batches count as
    // transient and the handler throws below, so Lambda's redelivery and the
    // OnFailure queue keep the events instead of dropping them.
    const refusedIdx = results.map((r, i) => (r.outcome === 'unauthorized' ? i : -1)).filter((i) => i >= 0);
    if (refusedIdx.length > 0) {
        let fresh = null;
        const now = Date.now();
        if (AFORO_API_KEY.fromSecret && now - lastForcedKeyRefreshAt < FORCED_KEY_REFRESH_MIN_MS) {
            // Reread less than a minute ago: fail now, keep the events for
            // Lambda's redelivery, and leave Secrets Manager alone.
            console.error(`Aforo refused the key; the secret was reread ${Math.round((now - lastForcedKeyRefreshAt) / 1000)}s ` +
                `ago, so it is not reread again for up to ${FORCED_KEY_REFRESH_MIN_MS / 1000}s.`);
        } else if (AFORO_API_KEY.fromSecret) {
            lastForcedKeyRefreshAt = now;
            try {
                fresh = await AFORO_API_KEY.refresh();
            } catch (err) {
                console.error(`Aforo refused the key and rereading it failed: ${err.message}`);
            }
        }
        if (fresh && fresh !== apiKey) {
            console.warn(`Aforo refused the cached key; the secret holds a new one. Resending ${refusedIdx.length} batch(es).`);
            const again = await Promise.all(refusedIdx.map((i) => send(batches[i], fresh)));
            again.forEach((r, n) => { results[refusedIdx[n]] = r; });
        } else if (fresh === apiKey) {
            console.error('Aforo refused the key, and the secret still holds the same key. Check the secret ' +
                '(it must be an active Aforo API key with usage:ingest).');
        }
    }

    let totalSent = 0;
    let dropped = 0;
    let transient = 0;
    results.forEach((r, i) => {
        const size = batches[i].events.length;
        if (r.outcome === 'sent') {
            const rejected = Math.min(size, r.rejectedEvents || 0);
            totalSent += size - rejected;
            dropped += rejected;
        } else if (r.outcome === 'rejected') {
            dropped += size;
        } else {
            // 'failed' and 'unauthorized' (still refused after a reread). A
            // compound batch says how many of its events were still pending
            // (the rest were stored or rejected one by one).
            const pending = Number.isInteger(r.failedEvents) ? Math.min(size, r.failedEvents) : size;
            const rejected = Math.min(size - pending, r.rejectedEvents || 0);
            transient += pending;
            dropped += rejected;
            totalSent += size - pending - rejected;
        }
    });

    const totalEvents = usageEvents.length + compoundEvents.length;
    console.log(`Sent ${totalSent}/${totalEvents} events to Aforo` +
        (compoundEvents.length ? ` (${compoundEvents.length} compound LLM usage event(s))` : ''));

    if (dropped > 0) {
        // Permanent rejection: the ingestor judged these bytes and said no, so
        // a redelivery would be rejected again. Counted, never retried.
        emitMetric('EventsRejected', dropped, totalEvents);
    }

    if (transient > 0) {
        // Emit the failure metric BEFORE throwing so every failed invocation
        // is alarmable, not just the terminal one.
        emitMetric('EventsFailedToSend', transient, totalEvents);

        // SAFETY BASIS for throwing: every idempotencyKey is derived purely
        // from CloudWatch log DATA — `parsed.requestId || logEvent.id` for
        // standard events, plus toolName + logEvent.timestamp (and the static
        // tenant setting) for MCP events. NOTHING time-of-execution feeds a
        // key. Lambda's async retry re-invokes this handler with the
        // IDENTICAL awslogs payload, so the rebuilt events carry
        // byte-identical keys and the ingest layer dedups them — a redelivery
        // (including batches that already landed in this invocation) CANNOT
        // double-bill. A compound LLM usage event's correlationId is written
        // into the proxy record (from the provider's response id), and the
        // ingestor keys each measurement by correlationId:metricName:index,
        // so it is just as stable.
        //
        // Returning 200 here would tell Lambda "success" and turn a
        // recoverable ingest blip into permanent silent loss. Throwing hands
        // the events back to the async retry (and, when retries exhaust, to
        // the OnFailure destination configured in template.yaml).
        throw new Error(
            `Aforo ingest failed for ${transient}/${totalEvents} events after in-handler retries ` +
            '(transient failure) — throwing so Lambda redelivers (dedup-safe: idempotency keys are stable across redelivery)'
        );
    }

    return { statusCode: 200, body: `Processed ${totalSent} events, dropped ${dropped} rejected` };
}

/**
 * Emit a CloudWatch custom metric via Embedded Metric Format (EMF).
 *
 * EMF is a structured console.log — CloudWatch extracts the metric from
 * the log stream automatically, so this needs no SDK dependency and no
 * extra IAM permission. Namespace Aforo/Metering, dimension Gateway:
 *   EventsFailedToSend         — transient failure; fires before each throw.
 *                                The TERMINAL signal (async retries also
 *                                exhausted) is the OnFailure SQS queue depth.
 *   EventsRejected             — dropped after a permanent 4xx, or rejected
 *                                per event inside an accepted batch.
 *   EventsDroppedInvalidMetric — metric name empty or longer than 255 chars.
 *
 * Never throws: a metrics failure must not mask or replace the real
 * delivery failure being reported.
 */
function emitMetric(name, count, totalCount) {
    try {
        const record = {
            _aws: {
                Timestamp: Date.now(),
                CloudWatchMetrics: [{
                    Namespace: 'Aforo/Metering',
                    Dimensions: [['Gateway']],
                    Metrics: [{ Name: name, Unit: 'Count' }],
                }],
            },
            Gateway: 'aws-api-gateway',
            TotalEventsInInvocation: totalCount,
        };
        if (AFORO_TENANT_ID) record.TenantId = AFORO_TENANT_ID;
        record[name] = count;
        console.log(JSON.stringify(record));
    } catch (err) {
        console.error(`Failed to emit EMF metric ${name}: ${err.message}`);
    }
}

/**
 * Parse an API Gateway access log entry (JSON format required for billing;
 * the CLF fallback carries no customer identity and so never produces events).
 */
function parseLogJson(message) {
    try {
        return JSON.parse(message);
    } catch {
        // A Lambda log prefix ("<ts>\t<requestId>\tINFO\t{...}"): parse from the first "{".
        const i = message.indexOf('{');
        if (i <= 0) return undefined;
        try { return JSON.parse(message.slice(i)); } catch { return undefined; }
    }
}

/** A metering-proxy record, also when wrapped by Lambda's JSON log format ({"message": ...}). */
function unwrapProxyRecord(json) {
    if (!json || typeof json !== 'object') return null;
    if (json.aforoUsage === 1) return json;
    const m = json.message;
    if (m && typeof m === 'object' && m.aforoUsage === 1) return m;
    if (typeof m === 'string' && m.includes('aforoUsage')) {
        const inner = parseLogJson(m);
        if (inner && typeof inner === 'object' && inner.aforoUsage === 1) return inner;
    }
    return null;
}

function normalizeMcp(mcp) {
    const list = Array.isArray(mcp) ? mcp : (mcp && typeof mcp === 'object' ? [mcp] : []);
    return list
        .filter((m) => m && typeof m.toolName === 'string' && m.toolName.trim())
        .map((m) => {
            const call = { toolName: m.toolName.trim(), agentId: cleanContextValue(m.agentId) || null };
            // The tool's own outcome from the proxy (2.9.0), when it is one of ours.
            const status = typeof m.status === 'string' ? m.status.trim().toUpperCase() : '';
            if (OUTCOME_STATUSES.has(status)) call.status = status;
            return call;
        });
}

function parseAccessLog(message) {
    if (!message) return null;

    const parsedJson = parseLogJson(message);
    if (parsedJson && typeof parsedJson === 'object') {
        const json = unwrapProxyRecord(parsedJson) || parsedJson;
        const isProxyRecord = json.aforoUsage === 1;
        const boundary = typeof json.sessionBoundary === 'string' ? json.sessionBoundary.trim().toUpperCase() : '';
        return {
            requestId: json.requestId || json.extendedRequestId,
            method: json.httpMethod || json.method,
            // Access logs conventionally log the resource template as resourcePath;
            // a proxy record's resourcePath is often /{proxy+}, so its real path
            // is what METRIC_MAPPINGS should match.
            path: isProxyRecord ? (json.path || json.resourcePath) : (json.resourcePath || json.path),
            status: parseInt(json.status || json.statusCode || '0', 10),
            latency: parseInt(json.responseLatency || json.integrationLatency || '0', 10),
            responseLength: parseInt(json.responseLength || '0', 10),
            stage: json.stage || '',
            resource: json.resource || json.resourcePath || '',
            // "-" is what API Gateway logs for an unset $context variable.
            customerId: cleanContextValue(json.customerId ?? json['authorizer.customerId']),
            keyId: cleanContextValue(json.keyId ?? json['authorizer.keyId']),
            // Set by key-authorizer.js from Aforo's key introspection. Lets
            // billing pick the subscription when a customer has several.
            subscriptionId: cleanContextValue(json.subscriptionId ?? json['authorizer.subscriptionId']),
            // $context.identity.caller — the IAM principal API Gateway
            // verified (SigV4). $context.identity.apiKey (the key VALUE, a
            // secret) and $context.authorizer.principalId (a placeholder
            // when the token has no customer) are deliberately not read.
            caller: cleanContextValue(json.caller ?? json['identity.caller']),
            // Set by key-authorizer.js from the JWT's agent_id claim (trusted).
            agentId: cleanContextValue(json.agentId ?? json['authorizer.agentId']),
            headers: json.requestHeaders || {},
            requestBody: json.requestBody || null,
            isProxyRecord,
            sessionId: cleanContextValue(json.sessionId),
            sessionBoundary: boundary === 'SESSION_END' ? 'SESSION_END' : '',
            mcp: normalizeMcp(json.mcp),
            tokens: json.tokens && typeof json.tokens === 'object' ? json.tokens : null,
            // Written by metering-proxy.js from the upstream's RESPONSE headers
            // (never the client's), so only a proxy record carries them.
            traceId: isProxyRecord ? cleanContextValue(json.traceId) : '',
            upstreamAgentId: isProxyRecord ? cleanContextValue(json.upstreamAgentId) : '',
            quantity: isProxyRecord ? positiveNumber(json.quantity) : null,
            // Set by the proxy on a call it refused (pre-flight 429): never billed.
            refused: isProxyRecord && typeof json.refused === 'string' ? json.refused.trim() : '',
            // Set by the proxy when it answered 502/504 itself (the upstream
            // never answered): no session is known, so none is counted.
            upstreamFailed: isProxyRecord && (json.upstreamFailed === 'timeout' || json.upstreamFailed === 'error') ? json.upstreamFailed : '',
            // $context.apiId (or the proxy's requestContext.apiId): the agent of
            // last resort, as Kong uses its service id.
            apiId: cleanContextValue(json.apiId),
            // LLM token usage (2.10.0): written by the proxy only.
            llm: isProxyRecord ? normalizeLlmRecord(json.llm) : null,
        };
    }

    const clfMatch = message.match(
        /(\S+)\s+\S+\s+\S+\s+\[.*?\]\s+"(\w+)\s+(\S+)\s+\S+"\s+(\d+)\s+(\d+)/
    );
    if (clfMatch) {
        return {
            requestId: null,
            method: clfMatch[2],
            path: clfMatch[3],
            status: parseInt(clfMatch[4], 10),
            latency: 0,
            responseLength: parseInt(clfMatch[5], 10),
            stage: '',
            resource: clfMatch[3],
            // CLF's first field is the client IP — never a customer id.
            customerId: '',
            keyId: '',
            subscriptionId: '',
            caller: '',
            agentId: '',
            headers: {},
            requestBody: null,
            isProxyRecord: false,
            sessionId: '',
            sessionBoundary: '',
            mcp: [],
            tokens: null,
            traceId: '',
            upstreamAgentId: '',
            quantity: null,
            refused: '',
            upstreamFailed: '',
            apiId: '',
            llm: null,
        };
    }

    return null;
}

/** A finite number > 0, else null (a quantity the ingestor would accept). */
function positiveNumber(v) {
    if (v === undefined || v === null || v === '') return null;
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? n : null;
}

function cleanContextValue(v) {
    if (v === undefined || v === null) return '';
    const s = String(v).trim();
    return s === '-' ? '' : s;
}

/**
 * Detect MCP JSON-RPC tools/call in request body.
 */
function detectMcpToolCall(requestBody) {
    if (!requestBody) return null;
    try {
        const parsed = typeof requestBody === 'string' ? JSON.parse(requestBody) : requestBody;
        if (parsed.jsonrpc !== '2.0' || parsed.method !== 'tools/call') return null;
        const params = parsed.params || {};
        if (!params.name) return null;
        return {
            toolName: params.name,
            agentId: params._meta?.agent_id || null,
        };
    } catch {
        return null;
    }
}


/**
 * 4xx except 408/429 is a permanent rejection: retrying sends the same bytes
 * to the same judgement. 401 and 403 are not: they judge the key, not the
 * batch (sendToAforo answers them as 'unauthorized').
 */
function isPermanentRejection(status) {
    return status >= 400 && status < 500 && status !== 408 && status !== 429 && status !== 401 && status !== 403;
}

/**
 * Per-event rejections inside an accepted batch. The ingestor wraps every 2xx
 * as { success, data, meta }; data carries { accepted, duplicates, failed,
 * errors: [{ index, message }] }. Returns the failed count (0 when the body
 * is absent or not that shape) and logs the reasons.
 */
function countRejectedEvents(resBody, events) {
    if (!resBody) return 0;
    let data;
    try {
        const json = JSON.parse(resBody);
        data = json && typeof json === 'object' && json.data && typeof json.data === 'object' ? json.data : json;
    } catch {
        return 0;
    }
    if (!data || typeof data !== 'object') return 0;
    const errors = Array.isArray(data.errors) ? data.errors : [];
    const failed = Number.isInteger(data.failed) && data.failed > 0 ? data.failed : errors.length;
    if (failed > 0) {
        const detail = errors.slice(0, 10).map((e) => {
            const ev = events[e && e.index];
            const label = ev ? (ev.metricName || ev.correlationId) : '';
            return `#${e && e.index}${label ? ` (${label})` : ''}: ${e && e.message}`;
        }).join('; ');
        console.error(`Aforo accepted the batch but rejected ${failed} event(s) — dropped. ${detail}`);
    }
    return failed;
}

/**
 * Send one batch. Resolves to { outcome, rejectedEvents }:
 *   'sent'     — 2xx (rejectedEvents = events the ingestor refused individually)
 *   'unauthorized' — 401/403: the key was refused (the handler rereads it once)
 *   'rejected' — permanent 4xx; dropped and logged, never retried
 *   'failed'   — transient failure that outlived the retries or the deadline
 * The body is serialized ONCE, so every attempt carries the same idempotency
 * keys.
 */
async function sendToAforo(events, deadline, apiKey) {
    const body = JSON.stringify({ events });
    let retryAfterMs = null;

    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
        const timeLeft = deadline - Date.now();
        if (timeLeft <= 0) break;
        try {
            const res = await doPost(AFORO_ENDPOINT, body, Math.min(REQUEST_TIMEOUT_MS, timeLeft), apiKey);
            if (res.status >= 200 && res.status < 300) {
                return { outcome: 'sent', rejectedEvents: countRejectedEvents(res.body, events) };
            }
            if (res.status === 401 || res.status === 403) {
                // Not the batch's fault: the key was refused. The handler
                // rereads the key and resends, or throws so nothing is lost.
                console.error(`Aforo refused the API key with ${res.status} for a batch of ${events.length} event(s). ` +
                    `Response: ${String(res.body || '').slice(0, 300)}`);
                return { outcome: 'unauthorized' };
            }
            if (isPermanentRejection(res.status)) {
                console.error(`Aforo rejected the batch with ${res.status} — dropping ${events.length} event(s). ` +
                    `Response: ${String(res.body || '').slice(0, 500)}`);
                return { outcome: 'rejected' };
            }
            console.warn(`Aforo returned ${res.status} — attempt ${attempt}/${MAX_ATTEMPTS}`);
            retryAfterMs = res.status === 429 ? parseRetryAfter(res.headers && res.headers['retry-after']) : null;
        } catch (err) {
            console.warn(`Request failed — attempt ${attempt}/${MAX_ATTEMPTS}: ${err.message}`);
            retryAfterMs = null;
        }

        if (attempt < MAX_ATTEMPTS) {
            // Honour Retry-After on 429; a wait longer than the cap (or the
            // Lambda deadline) ends the attempts and fails the batch
            // transiently, so Lambda's async retry re-delivers it later.
            if (retryAfterMs !== null && retryAfterMs > MAX_RETRY_AFTER_MS) break;
            const backoff = retryAfterMs !== null ? retryAfterMs : Math.pow(2, attempt - 1) * 1000;
            if (Date.now() + backoff >= deadline) break;
            await sleep(backoff);
        }
    }

    // Not "dropped" — the handler throws when any batch fails transiently, so
    // Lambda redelivers the whole invocation (dedup-safe; see the safety-basis
    // comment in the handler).
    console.error(`Batch of ${events.length} event(s) not delivered (transient failure or Lambda deadline) — ` +
        'the invocation will be redelivered');
    return { outcome: 'failed' };
}

/**
 * A compound batch answer, per event (aforo-metering-sdks
 * contract/TRANSPORT-SPEC.md "Compound batches"): results[i] answers
 * events[i]. retryable → resend (same correlation id; the ingestor dedupes
 * the measurements it already stored); success false and not retryable →
 * rejected; otherwise done. Returns { retry: [events], rejected } or null
 * when results is missing or has the wrong length (then the batch rules
 * apply). The top-level failed counts compound events, so it is not read.
 */
function compoundResults(resBody, events) {
    let data;
    try {
        const json = JSON.parse(resBody);
        data = json && typeof json === 'object' && json.data && typeof json.data === 'object' ? json.data : json;
    } catch {
        return null;
    }
    const results = data && typeof data === 'object' && Array.isArray(data.results) ? data.results : null;
    if (!results || results.length !== events.length) return null;
    const retry = [];
    let rejected = 0;
    const details = [];
    results.forEach((r, i) => {
        const entry = r && typeof r === 'object' ? r : {};
        if (entry.retryable === true) {
            retry.push(events[i]);
        } else if (entry.success === false) {
            rejected++;
            if (details.length < 10) {
                const errs = Array.isArray(entry.errors) ? entry.errors.map(String).join('; ') : '';
                details.push(`${events[i].correlationId}: ${errs || 'rejected'}`);
            }
        }
    });
    if (rejected > 0) console.error(`Aforo rejected ${rejected} compound event(s) — dropped. ${details.join(' | ')}`);
    return { retry, rejected };
}

/**
 * Send one batch of compound events to COMPOUND_ENDPOINT. Resolves like
 * sendToAforo, plus rejectedEvents (rejected one by one) and failedEvents
 * (still retryable when the attempts or the deadline ran out). Only the
 * events the ingestor marked retryable are resent; each request body is the
 * events unchanged, so their correlation ids are the same every time.
 */
async function sendCompoundToAforo(events, deadline, apiKey) {
    let pending = events;
    let rejected = 0;
    let retryAfterMs = null;
    if (!COMPOUND_ENDPOINT) {
        console.error('No compound endpoint: AFORO_ENDPOINT is not a URL and AFORO_COMPOUND_ENDPOINT is not set ' +
            `— ${events.length} LLM usage event(s) not delivered`);
        return { outcome: 'failed', rejectedEvents: 0, failedEvents: events.length };
    }
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
        const timeLeft = deadline - Date.now();
        if (timeLeft <= 0) break;
        try {
            const res = await doPost(COMPOUND_ENDPOINT, JSON.stringify({ events: pending }), Math.min(REQUEST_TIMEOUT_MS, timeLeft), apiKey);
            if (res.status >= 200 && res.status < 300) {
                const verdict = compoundResults(res.body, pending);
                if (!verdict) {
                    // No per-event answer: the batch rules (errors[] by index).
                    rejected += countRejectedEvents(res.body, pending);
                    return { outcome: 'sent', rejectedEvents: rejected };
                }
                rejected += verdict.rejected;
                if (verdict.retry.length === 0) return { outcome: 'sent', rejectedEvents: rejected };
                console.warn(`Aforo asked to retry ${verdict.retry.length} compound event(s) — attempt ${attempt}/${MAX_ATTEMPTS}`);
                pending = verdict.retry;
                retryAfterMs = null;
            } else if (res.status === 401 || res.status === 403) {
                console.error(`Aforo refused the API key with ${res.status} for a batch of ${pending.length} compound event(s). ` +
                    `Response: ${String(res.body || '').slice(0, 300)}`);
                return { outcome: 'unauthorized' };
            } else if (isPermanentRejection(res.status)) {
                console.error(`Aforo rejected the compound batch with ${res.status} — dropping ${pending.length} event(s). ` +
                    `Response: ${String(res.body || '').slice(0, 500)}`);
                if (pending === events) return { outcome: 'rejected' };
                return { outcome: 'sent', rejectedEvents: rejected + pending.length };
            } else {
                console.warn(`Aforo returned ${res.status} for a compound batch — attempt ${attempt}/${MAX_ATTEMPTS}`);
                retryAfterMs = res.status === 429 ? parseRetryAfter(res.headers && res.headers['retry-after']) : null;
            }
        } catch (err) {
            console.warn(`Compound request failed — attempt ${attempt}/${MAX_ATTEMPTS}: ${err.message}`);
            retryAfterMs = null;
        }
        if (attempt < MAX_ATTEMPTS) {
            if (retryAfterMs !== null && retryAfterMs > MAX_RETRY_AFTER_MS) break;
            const backoff = retryAfterMs !== null ? retryAfterMs : Math.pow(2, attempt - 1) * 1000;
            if (Date.now() + backoff >= deadline) break;
            await sleep(backoff);
        }
    }
    console.error(`${pending.length} compound event(s) not delivered (transient failure or Lambda deadline) — ` +
        'the invocation will be redelivered');
    return { outcome: 'failed', rejectedEvents: rejected, failedEvents: pending.length };
}

/** Retry-After in delta-seconds or HTTP-date form → ms, or null. */
function parseRetryAfter(value) {
    if (value === undefined || value === null || value === '') return null;
    const secs = Number(value);
    if (Number.isFinite(secs) && secs >= 0) return secs * 1000;
    const at = Date.parse(value);
    return Number.isNaN(at) ? null : Math.max(0, at - Date.now());
}

// Enough of a response to read the per-event errors of a 1000-event batch
// without buffering an unbounded body.
const MAX_RESPONSE_BYTES = 262144;

function doPost(url, body, timeoutMs, apiKey) {
    return new Promise((resolve, reject) => {
        const parsedUrl = new URL(url);
        const options = {
            hostname: parsedUrl.hostname,
            port: parsedUrl.port || (parsedUrl.protocol === 'https:' ? 443 : 80),
            path: parsedUrl.pathname + parsedUrl.search,
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Content-Length': Buffer.byteLength(body),
                // X-API-Key ALONE. The ingestor's ApiKeyAuthFilter reads only
                // this header; an Authorization: Bearer is parsed as a JWT and
                // rejected 401 — alone or alongside. The tenant comes from the
                // key, so no X-Tenant-Id is sent.
                'X-API-Key': apiKey,
            },
            timeout: timeoutMs,
        };

        const transport = parsedUrl.protocol === 'https:' ? https : http;
        const req = transport.request(options, (res) => {
            let resBody = '';
            res.on('error', reject);
            res.on('data', (chunk) => { if (resBody.length < MAX_RESPONSE_BYTES) resBody += chunk; });
            res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: resBody }));
        });

        req.on('error', reject);
        req.on('timeout', () => { req.destroy(); reject(new Error('Timeout')); });
        req.write(body);
        req.end();
    });
}

function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

// `Handler: index.handler` (template.yaml) resolves against module.exports,
// so `handler` MUST be a property of whatever is assigned here. An earlier
// version set exports.handler and then replaced module.exports wholesale,
// which left index.handler undefined at runtime.
module.exports = {
    handler,
    parseAccessLog,
    detectMcpToolCall,
    buildUsageEvent,
    resolveMetricName,
    resolveMcpMetricName,
    stripXRayRoot,
    resolveCustomerId,
    parseMetricMappings,
    isPermanentRejection,
    parseRetryAfter,
    countRejectedEvents,
    normalizeProductType,
    normalizeCustomerIdSource,
    extractAgenticTraceId,
    trustedAgentId,
    outcomeFromStatus,
    parseStatusOutcomes,
    parseStatusCodeList,
    buildLlmUsageEvent,
    normalizeLlmRecord,
    parseLlmTokenMetrics,
    compoundEndpoint,
    compoundResults,
    uuidV5,
    FLUSH_COUNT,
    FORCED_KEY_REFRESH_MIN_MS,
    COMPOUND_ENDPOINT,
    LLM_METRICS,
};
