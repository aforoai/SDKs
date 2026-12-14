/**
 * Aforo Pre-Flight Quota Check for AWS Lambda (API Gateway integration)
 *
 * Called in the authorizer or pre-invoke phase. Synchronous check against
 * the usage-ingestor /api/v1/quota/check endpoint.
 *
 * Fail behaviour: a timeout, a network error, a non-2xx status or a body
 * without an ALLOW / WARN / DENY decision returns config.preflightFallback
 * (default ALLOW) and is not cached.
 *
 * Decisions are cached per container, keyed by a SHA-256 fingerprint of the
 * API key, config.tenantId (when set), the customer and the metric, so one
 * workspace's DENY is never served to another workspace's caller. ALLOW and
 * WARN are cached for config.allowCacheTtlMs (default 1000 ms); DENY until
 * the server's retryAfterMs, at most 60 s (a wallet top-up must unblock
 * quickly), or 5 s when the server sent none. A cached DENY reports the
 * remaining wait in retryAfterMs. The cache holds at most
 * config.cacheMaxEntries (default 5000) entries.
 *
 * Held calls (2.9.0): a call with no estimatedQuantity asks for a batch of
 * config.batch calls (default 10, 1 = off). An ingestor that holds them
 * answers heldCalls: how many calls it counted against a HARD_LIMIT for this
 * answer. The answer is then spent at most heldCalls times (this call plus
 * heldCalls - 1 cached uses) within config.heldCacheTtlMs (default 30 s, less
 * than the ingestor's 120 s hold), never by time alone, so many containers
 * can no longer let more calls through than the limit. An answer without
 * heldCalls (an older ingestor, or a rule that is not a count) is reused for
 * allowCacheTtlMs as before.
 *
 * Requests reuse TLS connections (keep-alive agent), so only the first call
 * in a container pays the handshake.
 */
'use strict';

const https = require('https');
const crypto = require('crypto');

const DEFAULT_TIMEOUT_MS = 250;
const DEFAULT_ALLOW_CACHE_MS = 1000;
const DEFAULT_DENY_CACHE_MS = 5000;
const MAX_DENY_CACHE_MS = 60000;
// No retryAfterMs from the ingestor: the DENY is cached this long, and the
// 429 tells the client the same (Kong 2.8.0 does the same).
const DEFAULT_DENY_RETRY_S = 5;
const DEFAULT_CACHE_MAX_ENTRIES = 5000;
const DEFAULT_BATCH = 10;
const MAX_BATCH = 100;
const DEFAULT_HELD_CACHE_MS = 30000;
const MAX_HELD_CACHE_MS = 60000;
const MAX_RESPONSE_BYTES = 65536;
const DECISIONS = new Set(['ALLOW', 'WARN', 'DENY']);

const agent = new https.Agent({ keepAlive: true, maxSockets: 50 });
const cache = new Map();

function positive(value, fallback) {
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? n : fallback;
}

function cacheGet(key, now) {
    const hit = cache.get(key);
    if (!hit) return undefined;
    if (hit.expiresAt <= now) { cache.delete(key); return undefined; }
    cache.delete(key);
    if (hit.usesLeft !== undefined) {
        // Held calls: each use spends one; the last one removes the entry.
        hit.usesLeft -= 1;
        if (hit.usesLeft > 0) cache.set(key, hit);
        return hit.data;
    }
    cache.set(key, hit);
    if (hit.data.decision === 'DENY') {
        // The wait left, not the one the server gave when the entry was stored.
        return { ...hit.data, retryAfterMs: hit.expiresAt - now };
    }
    return hit.data;
}

/** Same approach as margin-guard.js: never keep the raw key in the cache. */
function keyFingerprint(apiKey) {
    return crypto.createHash('sha256').update(String(apiKey)).digest('hex').slice(0, 16);
}

function cacheSet(key, data, ttlMs, maxEntries, now, usesLeft) {
    cache.delete(key);
    const entry = { data, expiresAt: now + ttlMs };
    if (usesLeft !== undefined) entry.usesLeft = usesLeft;
    cache.set(key, entry);
    while (cache.size > maxEntries) cache.delete(cache.keys().next().value);
}

/** The answer's heldCalls as a whole number >= 0, or undefined when it has none. */
function heldCalls(data) {
    if (data.decision === 'DENY' || data.heldCalls === undefined || data.heldCalls === null) return undefined;
    const n = Number(data.heldCalls);
    return Number.isFinite(n) && n >= 0 ? Math.floor(n) : undefined;
}

/**
 * How a decision may be reused: { ttlMs, usesLeft }. ttlMs 0 = not cached;
 * usesLeft (held calls only) = how many more calls it may serve.
 */
function cachePolicy(data, config) {
    if (data.decision === 'DENY') {
        return { ttlMs: Math.min(positive(data.retryAfterMs, DEFAULT_DENY_CACHE_MS), MAX_DENY_CACHE_MS) };
    }
    const held = heldCalls(data);
    if (held === undefined) return { ttlMs: positive(config.allowCacheTtlMs, DEFAULT_ALLOW_CACHE_MS) };
    // This call spends one held call; the rest go to the next calls.
    const usesLeft = held - 1;
    if (usesLeft <= 0) return { ttlMs: 0 };
    return { ttlMs: Math.min(positive(config.heldCacheTtlMs, DEFAULT_HELD_CACHE_MS), MAX_HELD_CACHE_MS), usesLeft };
}

/** The batch to ask for: config.batch as a whole number in 1..100, default 10. */
function batchSize(config) {
    return Math.min(MAX_BATCH, Math.max(1, Math.floor(positive(config.batch, DEFAULT_BATCH))));
}

/**
 * Check pre-flight quota for a customer.
 *
 * @param {Object} config - { preflightEnabled, preflightUrl, apiKey, tenantId,
 *   timeoutMs, preflightFallback, allowCacheTtlMs, cacheMaxEntries, batch,
 *   heldCacheTtlMs }
 *   tenantId is optional and only scopes the local cache.
 *   apiKey is sent as X-API-Key (the tenant is derived from the key).
 * @param {string} customerId - Customer identifier
 * @param {string} [metricName] - Optional metric name
 * @param {number} [estimatedQuantity] - Optional: what the call may add to the
 *   metric. 0 = maybe nothing (an AI agent's session unit, counted once per
 *   conversation): the ingestor then holds no share of a HARD_LIMIT quota.
 * @returns {Promise<{decision: string, reason?: string, headers?: Object}>}
 */
async function checkPreFlightQuota(config, customerId, metricName, estimatedQuantity) {
    if (!config.preflightEnabled) return { decision: 'ALLOW' };
    if (!customerId) return { decision: 'ALLOW' };

    const fallback = config.preflightFallback || 'ALLOW';
    const now = Date.now();
    const estimate = Number.isFinite(estimatedQuantity) && estimatedQuantity >= 0 ? estimatedQuantity : undefined;
    const key = [keyFingerprint(config.apiKey || ''), config.tenantId || '', customerId, metricName || '',
        estimate === undefined ? '' : String(estimate)].join('\u0000');
    const cached = cacheGet(key, now);
    if (cached) return cached;

    let url;
    try {
        url = new URL(config.preflightUrl);
    } catch (e) {
        console.warn('[aforo-preflight] preflightUrl is not a URL:', e.message);
        return { decision: fallback };
    }
    if (url.protocol !== 'https:') {
        console.warn('[aforo-preflight] preflightUrl must use https');
        return { decision: fallback };
    }
    if (!config.apiKey) {
        console.warn('[aforo-preflight] No apiKey configured');
        return { decision: fallback };
    }

    // A batch only for a plain call: an estimate (the session unit's 0) is
    // what this call alone may add.
    const batch = estimate === undefined ? batchSize(config) : 1;
    const body = estimate === undefined ? { customerId, metricName } : { customerId, metricName, estimatedQuantity: estimate };
    if (batch > 1) body.batch = batch;
    const payload = JSON.stringify(body);
    const timeoutMs = positive(config.timeoutMs, DEFAULT_TIMEOUT_MS);
    const options = {
        hostname: url.hostname,
        port: url.port || 443,
        path: url.pathname + url.search,
        method: 'POST',
        agent,
        headers: {
            'Content-Type': 'application/json',
            // X-API-Key alone: Bearer is parsed as a JWT and rejected 401.
            // The tenant comes from the key, so no X-Tenant-Id is sent.
            'X-API-Key': config.apiKey,
            'Content-Length': Buffer.byteLength(payload),
        },
    };

    return new Promise((resolve) => {
        let settled = false;
        const finish = (data, policy) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            if (policy.ttlMs > 0) {
                cacheSet(key, data, policy.ttlMs, Math.floor(positive(config.cacheMaxEntries, DEFAULT_CACHE_MAX_ENTRIES)),
                    Date.now(), policy.usesLeft);
            }
            resolve(data);
        };
        const fail = (msg) => {
            console.warn('[aforo-preflight]', msg);
            finish({ decision: fallback }, { ttlMs: 0 });
        };

        const req = https.request(options, (res) => {
            const status = res.statusCode || 0;
            let body = '';
            let size = 0;
            res.setEncoding('utf8');
            res.on('data', (chunk) => {
                size += Buffer.byteLength(chunk);
                if (size > MAX_RESPONSE_BYTES) {
                    req.destroy();
                    fail('Response too large');
                    return;
                }
                body += chunk;
            });
            res.on('end', () => {
                if (status < 200 || status >= 300) {
                    fail(`HTTP ${status}`);
                    return;
                }
                let data;
                try {
                    const parsed = JSON.parse(body);
                    data = parsed && typeof parsed === 'object' && parsed.data && typeof parsed.data === 'object'
                        ? parsed.data : parsed;
                } catch (e) {
                    fail(`Parse error: ${e.message}`);
                    return;
                }
                if (!data || !DECISIONS.has(data.decision)) {
                    fail('Response has no ALLOW / WARN / DENY decision');
                    return;
                }
                finish(data, cachePolicy(data, config));
            });
            res.on('error', (err) => fail(`Response error: ${err.message}`));
        });

        const timer = setTimeout(() => {
            req.destroy();
            fail(`Timeout after ${timeoutMs} ms`);
        }, timeoutMs);

        req.on('error', (err) => fail(`Request error: ${err.message}`));
        req.write(payload);
        req.end();
    });
}

/**
 * Build a 429 response for API Gateway Lambda proxy integration.
 * Retry-After is retryAfterMs rounded up to whole seconds (at least 1), or
 * DEFAULT_DENY_RETRY_S (5 s) when the decision carries no wait.
 */
function build429Response(data) {
    const waitMs = Number(data.retryAfterMs);
    const retryAfter = Number.isFinite(waitMs) && waitMs > 0 ? Math.max(1, Math.ceil(waitMs / 1000)) : DEFAULT_DENY_RETRY_S;
    const headers = {
        'Content-Type': 'application/json',
        'Retry-After': String(retryAfter),
        ...(data.headers || {}),
    };

    return {
        statusCode: 429,
        headers,
        body: JSON.stringify({
            message: data.reason || 'Rate limit exceeded',
            retryAfter,
        }),
    };
}

module.exports = {
    checkPreFlightQuota,
    build429Response,
    _test: { agent, cache, reset() { cache.clear(); } },
};
