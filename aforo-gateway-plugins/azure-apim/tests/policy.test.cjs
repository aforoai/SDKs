/**
 * Azure APIM policy tests — run with `node azure-apim/tests/policy.test.cjs`.
 *
 * There is no local APIM runtime, so this does three things:
 *   1. Checks outbound-policy.xml is well formed once the APIM policy
 *      expressions (@{...} / @(...), which legally contain raw < and ")
 *      are masked. Uses a built-in tag check, plus xmllint when installed.
 *   2. RUNS the decision expressions from the shipped files — "aforo-skip"
 *      (exclusions), "aforo-execution-status" (outcome table),
 *      "aforo-event-customer", "aforo-configured-type", "aforo-mcp-call",
 *      "aforo-event-product-type", "aforo-event-metric", "aforo-event-ids"
 *      (agent / session / trace, 2.6.0), the customer lookups of the
 *      optional fragments, and the variables of
 *      context-policy-fragment.xml — against a mock APIM `context`. The C# is written in a
 *      subset that becomes JavaScript with two textual substitutions
 *      (foreach -> for..of, drop the <string> type argument); every .NET
 *      member it calls is shimmed below with the same semantics.
 *   3. Source locks: the send is gated on aforo-skip, the one event body
 *      carries executionStatus and an ISO-8601 occurredAt, takes agent,
 *      session and trace only from aforo-event-ids, and the frozen
 *      idempotency key (Rule #21) is untouched.
 *
 * What this cannot prove: that APIM's expression compiler accepts the
 * file, or that IUrl.Path has the shape assumed here. Import the policy
 * into an APIM instance before a release.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const POLICY = path.join(__dirname, '..', 'outbound-policy.xml');
const src = fs.readFileSync(POLICY, 'utf8');

let passed = 0;
let failed = 0;
function check(name, cond, detail) {
    if (cond) { passed++; return; }
    failed++;
    console.error('FAIL: ' + name + (detail !== undefined ? ' — ' + detail : ''));
}
function eq(name, actual, expected) {
    check(name, actual === expected, 'expected ' + JSON.stringify(expected) + ', got ' + JSON.stringify(actual));
}

// ── Expression scanner ────────────────────────────────────────────────
// Returns the index just past the bracket that closes the one at `open`,
// skipping C# strings, char literals and // comments.
function closeOf(text, open) {
    const openCh = text[open];
    const closeCh = openCh === '{' ? '}' : ')';
    let depth = 0;
    for (let i = open; i < text.length; i++) {
        const c = text[i];
        if (c === '/' && text[i + 1] === '/') {
            while (i < text.length && text[i] !== '\n') i++;
            continue;
        }
        if (c === '"') {
            i++;
            while (i < text.length && text[i] !== '"') { if (text[i] === '\\') i++; i++; }
            continue;
        }
        if (c === "'") {
            const m = /^'(\\.|[^'\\])'/.exec(text.slice(i, i + 4));
            if (m) { i += m[0].length - 1; }
            continue;
        }
        if (c === openCh) depth++;
        else if (c === closeCh) { depth--; if (depth === 0) return i + 1; }
    }
    throw new Error('unbalanced expression starting at offset ' + open);
}

// All policy expressions, in file order: { start, end, body, multi }.
function findExpressions(text) {
    const out = [];
    let i = 0;
    while (i < text.length) {
        // Skip XML comments so an example inside a comment isn't parsed.
        if (text.startsWith('<!--', i)) { i = text.indexOf('-->', i) + 3; continue; }
        if (text[i] === '@' && (text[i + 1] === '{' || text[i + 1] === '(')) {
            const end = closeOf(text, i + 1);
            out.push({ start: i, end: end, body: text.slice(i + 2, end - 1), multi: text[i + 1] === '{' });
            i = end;
            continue;
        }
        i++;
    }
    return out;
}

const expressions = findExpressions(src);
check('policy contains expressions', expressions.length >= 6, String(expressions.length));

// ── 1. Well-formedness ───────────────────────────────────────────────
let masked = '';
{
    let last = 0;
    expressions.forEach(function (e, n) {
        masked += src.slice(last, e.start) + 'EXPR' + n;
        last = e.end;
    });
    masked += src.slice(last);
}

function tagCheck(xml) {
    const stack = [];
    const re = /<!--[\s\S]*?-->|<\/([A-Za-z][\w-]*)\s*>|<([A-Za-z][\w-]*)((?:\s+[\w-]+=(?:"[^"<]*"|'[^'<]*'))*)\s*(\/?)>|<|&(?!(?:amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);)/g;
    let m;
    while ((m = re.exec(xml)) !== null) {
        if (m[0].startsWith('<!--')) {
            if (m[0].slice(4, -3).indexOf('--') !== -1) return 'comment contains "--" at ' + m.index;
            continue;
        }
        if (m[0] === '<') return 'stray "<" at offset ' + m.index;
        if (m[0] === '&') return 'bare "&" at offset ' + m.index;
        if (m[1]) {
            const top = stack.pop();
            if (top !== m[1]) return 'closing </' + m[1] + '> does not match <' + top + '>';
        } else if (m[4] !== '/') {
            stack.push(m[2]);
        }
    }
    return stack.length ? 'unclosed <' + stack.join('>, <') + '>' : null;
}
eq('well formed (built-in tag check)', tagCheck(masked), null);
eq('tag check rejects a broken document', tagCheck('<a><b></a>') !== null, true);

const lint = spawnSync('xmllint', ['--noout', '-'], { input: masked, encoding: 'utf8' });
if (lint.error) {
    console.log('note: xmllint not installed — skipped (built-in tag check still ran)');
} else {
    eq('well formed (xmllint)', lint.status, 0);
    if (lint.status !== 0) console.error(lint.stderr);
}

// ── 2. Run the decision expressions ──────────────────────────────────
function variableExpression(name, text) {
    const marker = '<set-variable name="' + name + '" value="';
    const source = text === undefined ? src : text;
    const at = source.indexOf(marker);
    if (at === -1) throw new Error('set-variable ' + name + ' not found');
    const found = (text === undefined ? expressions : findExpressions(source))
        .filter(function (e) { return e.start === at + marker.length; })[0];
    if (!found || !found.multi) throw new Error(name + ' is not a multi-statement expression');
    return found.body;
}

// .NET members used by the two expressions, with .NET semantics.
function define(proto, name, fn) {
    Object.defineProperty(proto, name, { value: fn, configurable: true, writable: true });
}
Object.defineProperty(String.prototype, 'Length', { get: function () { return this.length; }, configurable: true });
Object.defineProperty(Array.prototype, 'Length', { get: function () { return this.length; }, configurable: true });
define(String.prototype, 'Split', function () {
    const seps = Array.prototype.slice.call(arguments);
    if (seps.length === 1) return this.split(seps[0]);
    let parts = [String(this)];
    seps.forEach(function (sep) {
        parts = parts.reduce(function (acc, p) { return acc.concat(p.split(sep)); }, []);
    });
    return parts;
});
define(String.prototype, 'IndexOf', function (s) { return this.indexOf(s); });
define(String.prototype, 'Substring', function (start, len) {
    return len === undefined ? this.substring(start) : this.substring(start, start + len);
});
define(String.prototype, 'Replace', function (a, b) { return this.split(a).join(b); });
define(String.prototype, 'EndsWith', function (s) { return this.endsWith(s); });
define(String.prototype, 'Trim', function () { return this.trim(); });
define(String.prototype, 'ToLowerInvariant', function () { return this.toLowerCase(); });
define(String.prototype, 'ToUpperInvariant', function () { return this.toUpperCase(); });
define(String.prototype, 'Contains', function (s) { return this.indexOf(s) !== -1; });
define(String.prototype, 'StartsWith', function (s) { return this.startsWith(s); });
define(Number.prototype, 'ToString', function () { return String(this); });

function toJs(csharp) {
    return csharp
        .replace(/foreach\s*\(\s*var\s+(\w+)\s+in\s+/g, 'for (var $1 of ')
        .replace(/GetValueOrDefault<\w+>\(/g, 'GetValueOrDefault(')
        // The verified-JWT payload is a JObject in APIM and a plain object here.
        .replace(/ as JObject;/g, ';')
        .replace(/\.As<string>\(preserveContent: true\)/g, '.AsString()');
}

// Named Values are substituted into the policy text before APIM compiles it.
function compile(name, text, namedValues) {
    let body = toJs(variableExpression(name, text));
    Object.keys(namedValues || {}).forEach(function (k) {
        body = body.split('{{' + k + '}}').join(namedValues[k]);
    });
    check(name + ' has no unsubstituted Named Value', !/\{\{[^}]*\}\}/.test(body));
    // Anything outside the supported subset would silently change meaning.
    ['=>', '(string)', '(int)', ' is ', ' as ', 'new ', '?.', '??', '$"'].forEach(function (token) {
        check(name + ' stays inside the runnable C# subset (no "' + token.trim() + '")',
            body.replace(/\/\/.*$/gm, '').replace(/"(\\.|[^"\\])*"/g, '""').indexOf(token) === -1);
    });
    return new Function('context', 'Convert', 'System', 'StringComparison', 'string', 'JObject', 'JToken', body);
}

// Convert.ToString(string null) is null, Convert.ToString(object null) is "".
// The expressions guard for null wherever it matters, so null covers both.
const Convert = {
    ToString: function (v) { return v === null || v === undefined ? null : String(v); },
    ToBase64String: function (b) { return Buffer.from(b).toString('base64'); },
};
const JObjectShim = { Parse: function (s) {
    const v = JSON.parse(s);
    if (v === null || typeof v !== 'object' || Array.isArray(v)) throw new Error('not a JSON object');
    return v;
} };
// JToken.Parse takes any JSON value (2.7.0, the MCP request check).
const JTokenShim = { Parse: function (s) { return JSON.parse(s); } };
const SystemShim = {
    Text: {
        RegularExpressions: { Regex: { IsMatch: function (s, re) { return new RegExp(re).test(s); } } },
        Encoding: { UTF8: { GetBytes: function (s) { return Buffer.from(String(s), 'utf8'); } } },
    },
    Security: { Cryptography: { SHA256: { Create: function () {
        return { ComputeHash: function (b) { return require('crypto').createHash('sha256').update(b).digest(); } };
    } } } },
};
const stringShim = { IsNullOrEmpty: function (s) { return s === null || s === undefined || s === ''; } };

function makeContext(o) {
    const vars = Object.create({
        ContainsKey: function (k) { return Object.prototype.hasOwnProperty.call(this, k); },
        GetValueOrDefault: function (k, d) { return this.ContainsKey(k) ? this[k] : d; },
    });
    Object.assign(vars, o.vars || {});
    // Response headers: APIM's lookup is case-insensitive and returns the
    // default when the header is absent (2.6.0 reads identity from them).
    const respHeaders = o.respHeaders || {};
    const headerLookup = {
        GetValueOrDefault: function (name, d) {
            const hit = Object.keys(respHeaders).filter(function (k) { return k.toLowerCase() === String(name).toLowerCase(); })[0];
            return hit === undefined ? d : respHeaders[hit];
        },
    };
    return {
        Response: o.noResponse ? null : {
            StatusCode: o.status === undefined ? 200 : o.status,
            Headers: headerLookup,
            Body: o.respBody === undefined ? null : { AsString: function () { return o.respBody; } },
        },
        User: o.user === undefined ? null : { Id: o.user },
        Api: o.api === undefined ? null : { Id: o.api },
        Request: {
            Url: o.noUrl ? null : { Path: o.path === undefined ? '/v1/accounts' : o.path },
            OriginalUrl: o.originalPath === undefined ? null : { Path: o.originalPath },
            Method: o.method === undefined ? 'GET' : o.method,
            Body: o.body === undefined ? null : { AsString: function () {
                if (o.bodyThrows) throw new Error('body is not available');
                return o.body;
            } },
        },
        Subscription: o.subscription === undefined ? null : { Id: o.subscription, Key: 'SECRET-SUBSCRIPTION-KEY' },
        Operation: o.template === undefined ? null : { UrlTemplate: o.template },
        Variables: vars,
    };
}

const skipFn = compile('aforo-skip');
function skip(o) {
    return skipFn(makeContext(o), Convert, SystemShim, { Ordinal: 4 }, stringShim);
}
const CODES = 'aforo-exclude-status-codes';
const PATHS = 'aforo-exclude-paths';
function withVar(name, value, extra) {
    const o = Object.assign({}, extra || {});
    o.vars = {};
    o.vars[name] = value;
    return o;
}

// Defaults: 401 / 403 / 429 and /health, /ready, /metrics.
[401, 403, 429].forEach(function (s) { eq('default: ' + s + ' is not metered', skip({ status: s }), 'true'); });
[200, 201, 301, 400, 404, 408, 422, 499, 500, 503, 504].forEach(function (s) {
    eq('default: ' + s + ' is metered', skip({ status: s }), 'false');
});
['/health', '/ready', '/metrics', '/health/live', '/healthz', '/metrics/prometheus'].forEach(function (p) {
    eq('default: path ' + p + ' is not metered', skip({ path: p }), 'true');
});
['/v1/health', '/', '/v1/accounts', '/readiness-not', '/api/metrics'].forEach(function (p) {
    eq('default: path ' + p + ' is metered', skip({ path: p }), 'false');
});

// Blank values mean "use the default".
['', '   ', ',', ' , , '].forEach(function (v) {
    eq('blank codes ' + JSON.stringify(v) + ' -> default (401 skipped)', skip(withVar(CODES, v, { status: 401 })), 'true');
    eq('blank codes ' + JSON.stringify(v) + ' -> default (404 metered)', skip(withVar(CODES, v, { status: 404 })), 'false');
    eq('blank paths ' + JSON.stringify(v) + ' -> default', skip(withVar(PATHS, v, { path: '/health' })), 'true');
});

// A value REPLACES the default.
eq('codes 404,500: 404 skipped', skip(withVar(CODES, '404,500', { status: 404 })), 'true');
eq('codes 404,500: 500 skipped', skip(withVar(CODES, ' 404 , 500 ', { status: 500 })), 'true');
eq('codes 404,500: 401 now metered', skip(withVar(CODES, '404,500', { status: 401 })), 'false');
eq('codes 404,500: 429 now metered', skip(withVar(CODES, '404,500', { status: 429 })), 'false');
eq('paths /internal: /internal/x skipped', skip(withVar(PATHS, '/internal', { path: '/internal/x' })), 'true');
eq('paths /internal: /health now metered', skip(withVar(PATHS, '/internal', { path: '/health' })), 'false');
eq('paths list with spaces', skip(withVar(PATHS, ' /a , /b ', { path: '/b/c' })), 'true');

// "none" excludes nothing.
['none', 'NONE', ' None '].forEach(function (v) {
    [401, 403, 429].forEach(function (s) {
        eq('codes ' + JSON.stringify(v) + ': ' + s + ' metered', skip(withVar(CODES, v, { status: s })), 'false');
    });
    eq('paths ' + JSON.stringify(v) + ': /health metered', skip(withVar(PATHS, v, { path: '/health' })), 'false');
});
eq('codes none does not switch off path exclusion', skip(withVar(CODES, 'none', { status: 401, path: '/health' })), 'true');
eq('paths none does not switch off status exclusion', skip(withVar(PATHS, 'none', { status: 401, path: '/health' })), 'true');

// Junk is ignored and never throws.
eq('junk-only codes exclude nothing (401)', skip(withVar(CODES, 'abc', { status: 401 })), 'false');
eq('junk + valid: valid still applies', skip(withVar(CODES, 'abc,404,,9999,40x', { status: 404 })), 'true');
eq('junk + valid: 401 metered', skip(withVar(CODES, 'abc,404', { status: 401 })), 'false');
eq('out-of-range 600 ignored', skip(withVar(CODES, '600,099,0', { status: 600 })), 'false');
eq('four digits ignored', skip(withVar(CODES, '4010', { status: 401 })), 'false');
eq('none mixed with a code is junk, the code applies', skip(withVar(CODES, 'none,404', { status: 404 })), 'true');
eq('none mixed with a code: 401 metered', skip(withVar(CODES, 'none,404', { status: 401 })), 'false');
eq('integer variable is read, not thrown on', skip(withVar(CODES, 404, { status: 404 })), 'true');
eq('null variable -> default', skip(withVar(CODES, null, { status: 403 })), 'true');
eq('boolean variable is junk', skip(withVar(CODES, true, { status: 401 })), 'false');
eq('object variable is junk', skip(withVar(PATHS, { a: 1 }, { path: '/health' })), 'false');

// Missing pieces of the APIM context.
eq('no response object: status 0 is metered', skip({ noResponse: true }), 'false');
eq('no Url object', skip({ noUrl: true }), 'false');
eq('null path', skip({ path: null }), 'false');
eq('path without leading slash', skip({ path: 'health' }), 'true');

// Path candidates: current path, original (client-facing) path, URL template.
eq('original path matches', skip({ path: '/backend/x', originalPath: '/health' }), 'true');
eq('operation template matches behind an API suffix',
    skip({ path: '/orders-api/health', originalPath: '/orders-api/health', template: '/health' }), 'true');
eq('entry written with the API suffix matches',
    skip(withVar(PATHS, '/orders-api/health', { path: '/orders-api/health', template: '/health' })), 'true');
eq('no candidate matches', skip({ path: '/orders-api/orders', originalPath: '/orders-api/orders', template: '/orders' }), 'false');

// Outcome table (same expression file; overrides and default).
const outcomeFn = compile('aforo-execution-status');
function outcome(status, overrides) {
    const o = { status: status };
    if (overrides !== undefined) o.vars = { 'aforo-status-outcomes': overrides };
    return outcomeFn(makeContext(o), Convert, SystemShim, { Ordinal: 4 }, stringShim);
}
[[200, 'SUCCESS'], [204, 'SUCCESS'], [302, 'SUCCESS'], [400, 'VALIDATION_FAILED'], [422, 'VALIDATION_FAILED'],
 [401, 'BLOCKED'], [403, 'BLOCKED'], [429, 'BLOCKED'], [404, 'ERROR'], [408, 'TIMEOUT'], [504, 'TIMEOUT'],
 [499, 'CANCELLED'], [500, 'ERROR'], [503, 'ERROR'], [0, ''], [101, ''], [600, '']].forEach(function (row) {
    eq('outcome ' + row[0], outcome(row[0]), row[1]);
});
eq('override applies', outcome(404, '404=VALIDATION_FAILED,429=ERROR'), 'VALIDATION_FAILED');
eq('override is case-insensitive and trimmed', outcome(429, ' 429 = error '), 'ERROR');
eq('last valid override wins', outcome(404, '404=FAILED,404=PARTIAL'), 'PARTIAL');
eq('invalid override ignored', outcome(404, '404=NOPE,abc,=,404'), 'ERROR');
eq('override cannot make an undeterminable status billable', outcome(0, '0=SUCCESS'), '');


// ── 2b. Identity, metric, MCP detection, product type ────────────────
function run(fn, o) { return fn(makeContext(o), Convert, SystemShim, { Ordinal: 4, OrdinalIgnoreCase: 5 }, stringShim, JObjectShim, JTokenShim); }

// Customer: aforo-customer-id when the variable exists, else the APIM user
// when its id is "aforo-" + the customer id (2.6.0, Aforo's provisioning),
// else the APIM subscription id. Never the subscription key; nothing -> ""
// -> no event.
const customerFn = compile('aforo-event-customer');
eq('customer: subscription id when no variable', run(customerFn, { subscription: 'acme-prod' }), 'acme-prod');
eq('customer: variable wins over the subscription', run(customerFn, { subscription: 'acme-prod', vars: { 'aforo-customer-id': ' cust_123 ' } }), 'cust_123');
eq('customer: an EMPTY variable means "none resolved", not the subscription',
    run(customerFn, { subscription: 'acme-prod', vars: { 'aforo-customer-id': '' } }), '');
eq('customer: null variable -> none', run(customerFn, { subscription: 'acme-prod', vars: { 'aforo-customer-id': null } }), '');
eq('customer: no subscription and no variable -> none', run(customerFn, {}), '');
eq('customer: 64 characters accepted', run(customerFn, { subscription: 'c'.repeat(64) }), 'c'.repeat(64));
eq('customer: 65 characters -> none', run(customerFn, { subscription: 'c'.repeat(65) }), '');
check('customer: the subscription key is never read', variableExpression('aforo-event-customer').indexOf('.Key') === -1);
// 2.6.0: the APIM user Aforo provisioned ("aforo-" + customer id).
const CUST = '8be4cfbe-fcfd-4070-be3e-4d445e53d44f';
eq('customer: Aforo-provisioned APIM user -> its customer id', run(customerFn, { user: 'aforo-' + CUST, subscription: 'aforo-sub-1a2b3c4d' }), CUST);
eq('customer: Aforo user without a subscription object', run(customerFn, { user: 'aforo-' + CUST }), CUST);
eq('customer: the variable wins over the Aforo user', run(customerFn, { user: 'aforo-' + CUST, subscription: 's', vars: { 'aforo-customer-id': 'cust_explicit' } }), 'cust_explicit');
eq('customer: an EMPTY variable wins over the Aforo user too', run(customerFn, { user: 'aforo-' + CUST, vars: { 'aforo-customer-id': '' } }), '');
eq('customer: another APIM user (the built-in admin "1") -> subscription id', run(customerFn, { user: '1', subscription: 'acme-prod' }), 'acme-prod');
eq('customer: a self-registered user -> subscription id', run(customerFn, { user: '5f3a1b2c9d8e7f60a1b2c3d4', subscription: 'acme-prod' }), 'acme-prod');
eq('customer: the prefix is case-sensitive', run(customerFn, { user: 'Aforo-' + CUST, subscription: 'acme-prod' }), 'acme-prod');
eq('customer: "aforo-" alone is no customer -> subscription id', run(customerFn, { user: 'aforo-', subscription: 'acme-prod' }), 'acme-prod');
eq('customer: 64 characters after the prefix accepted', run(customerFn, { user: 'aforo-' + 'c'.repeat(64), subscription: 's' }), 'c'.repeat(64));
eq('customer: 65 characters after the prefix -> subscription id', run(customerFn, { user: 'aforo-' + 'c'.repeat(65), subscription: 'acme-prod' }), 'acme-prod');
eq('customer: null user id -> subscription id', run(customerFn, { user: null, subscription: 'acme-prod' }), 'acme-prod');
check('no fragment reads Subscription.Key or sends a placeholder customer',
    fs.readdirSync(path.join(__dirname, '..')).filter(function (f) { return f.endsWith('.xml'); }).every(function (f) {
        const t = fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
        const code = t.slice(t.indexOf('\n<fragment>'));
        return !/Subscription\??\.Key/.test(code) && !/"unknown"\s*\)\s*,\s*new JProperty\("metricName"/.test(code)
            && code.indexOf('X-Customer-Id", ""') === -1;
    }));

// The product type as configured: aforo-product-type trimmed and
// upper-cased, blank or "none" = API.
const confTypeFn = compile('aforo-configured-type');
function confType(v) { return run(confTypeFn, v === undefined ? {} : { vars: { 'aforo-product-type': v } }); }
eq('configured type: default API', confType(), 'API');
eq('configured type: blank -> API', confType('  '), 'API');
eq('configured type: null -> API', confType(null), 'API');
eq('configured type: "none" -> API', confType('None'), 'API');
eq('configured type: trimmed and upper-cased', confType(' ai_agent '), 'AI_AGENT');
eq('configured type: unknown values pass through', confType('custom_type'), 'CUSTOM_TYPE');
eq('configured type: non-string variable does not throw', confType(7), '7');

// Metric: mapping match -> default metric -> "METHOD path". A tool call:
// mapping -> (MCP_SERVER product only) default metric -> mcp_server.tool_invocations.
const metricFn = compile('aforo-event-metric');
const MAP = 'aforo-metric-mappings';
const DEF = 'aforo-default-metric';
function metric(o, vars) {
    const v = Object.assign({ 'aforo-mcp-call': '', 'aforo-configured-type': 'API' }, vars || {});
    return run(metricFn, Object.assign({}, o, { vars: v }));
}
const RULES = 'PREFIX|/sms/v1/send|sms_sent; exact | /otp/v1/verify | otp_verified ;CONTAINS|/reports/|report_runs';
eq('metric: no settings -> METHOD path', metric({ path: '/v1/accounts' }), 'GET /v1/accounts');
eq('metric: default metric', metric({ path: '/v1/accounts' }, { [DEF]: ' api_calls ' }), 'api_calls');
eq('metric: default "none" -> METHOD path', metric({ path: '/x', method: 'POST' }, { [DEF]: 'None' }), 'POST /x');
eq('metric: PREFIX', metric({ originalPath: '/sms/v1/send/bulk' }, { [MAP]: RULES, [DEF]: 'api_calls' }), 'sms_sent');
eq('metric: EXACT (kind is case-insensitive, parts trimmed)', metric({ originalPath: '/otp/v1/verify' }, { [MAP]: RULES, [DEF]: 'api_calls' }), 'otp_verified');
eq('metric: EXACT does not match a longer path', metric({ originalPath: '/otp/v1/verify/x' }, { [MAP]: RULES, [DEF]: 'api_calls' }), 'api_calls');
eq('metric: CONTAINS', metric({ originalPath: '/v2/reports/run' }, { [MAP]: RULES, [DEF]: 'api_calls' }), 'report_runs');
eq('metric: first match wins', metric({ originalPath: '/a' }, { [MAP]: 'PREFIX|/a|first;PREFIX|/a|second' }), 'first');
eq('metric: rules split on a newline too', metric({ originalPath: '/b' }, { [MAP]: 'PREFIX|/a|first\nPREFIX|/b|second' }), 'second');
eq('metric: mapping matches the client-facing path, not the rewritten one',
    metric({ path: '/backend/send', originalPath: '/sms/v1/send' }, { [MAP]: RULES, [DEF]: 'api_calls' }), 'sms_sent');
eq('metric: falls back to the current path when there is no original URL', metric({ path: '/sms/v1/send' }, { [MAP]: RULES }), 'sms_sent');
eq('metric: unmapped with mappings but no default -> METHOD path', metric({ path: '/v1/x', originalPath: '/v1/x' }, { [MAP]: RULES }), 'GET /v1/x');
['none', '', 'junk', 'PREFIX|/a', 'PREFIX||m', 'PREFIX|/v1|', 'REGEX|/v1|m', '|||'].forEach(function (bad) {
    eq('metric: malformed mappings ' + JSON.stringify(bad) + ' are ignored', metric({ originalPath: '/v1/x', path: '/v1/x' }, { [MAP]: bad, [DEF]: 'api_calls' }), 'api_calls');
});
eq('metric: non-string variables do not throw', metric({ path: '/v1/x' }, { [MAP]: 42, [DEF]: null }), 'GET /v1/x');
eq('metric: 255 characters accepted', metric({}, { [DEF]: 'm'.repeat(255) }), 'm'.repeat(255));
eq('metric: over 255 characters -> "" (event is not sent)', metric({}, { [DEF]: 'm'.repeat(256) }), '');
eq('metric: a mapped name over 255 characters -> ""', metric({ originalPath: '/a' }, { [MAP]: 'PREFIX|/a|' + 'm'.repeat(256), [DEF]: 'api_calls' }), '');
// Tool calls (2.6.0, Kong's tool_call_metric).
const TOOL = { 'aforo-mcp-call': 'search_docs' };
eq('metric: tool call on an MCP_SERVER product -> its default metric',
    metric({ path: '/mcp', method: 'POST' }, Object.assign({ 'aforo-configured-type': 'MCP_SERVER', [DEF]: 'Tool Calls' }, TOOL)), 'Tool Calls');
eq('metric: tool call on an MCP_SERVER product without a default -> mcp_server.tool_invocations',
    metric({ path: '/mcp', method: 'POST' }, Object.assign({ 'aforo-configured-type': 'MCP_SERVER' }, TOOL)), 'mcp_server.tool_invocations');
eq('metric: tool call on an MCP_SERVER product, default "none" -> mcp_server.tool_invocations',
    metric({ path: '/mcp', method: 'POST' }, Object.assign({ 'aforo-configured-type': 'MCP_SERVER', [DEF]: 'none' }, TOOL)), 'mcp_server.tool_invocations');
eq('metric: tool call on an API product ignores the API default metric',
    metric({ path: '/mcp', method: 'POST' }, Object.assign({ [DEF]: 'api_calls' }, TOOL)), 'mcp_server.tool_invocations');
eq('metric: tool call on an AI_AGENT product ignores its default metric',
    metric({ path: '/mcp', method: 'POST' }, Object.assign({ 'aforo-configured-type': 'AI_AGENT', [DEF]: 'agent_runs' }, TOOL)), 'mcp_server.tool_invocations');
eq('metric: a mapping wins for a tool call',
    metric({ originalPath: '/mcp/search', method: 'POST' }, Object.assign({ 'aforo-configured-type': 'MCP_SERVER', [MAP]: 'PREFIX|/mcp/search|search_calls', [DEF]: 'Tool Calls' }, TOOL)), 'search_calls');

// MCP detection: the tool name of a tools/call, else "".
function mcpFn(enabled) { return compile('aforo-mcp-call', undefined, { 'aforo-mcp-enabled': enabled }); }
const mcpOn = mcpFn('true');
const mcpOff = mcpFn('false');
function mcp(fn, o, type) {
    return run(fn, Object.assign({ method: 'POST' }, o, { vars: Object.assign({ 'aforo-configured-type': type || 'API' }, o.vars || {}) }));
}
const CALL = '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"search_docs","_meta":{"agent_id":"agent-7"}}}';
const CALL_NO_AGENT = '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"search_docs"}}';
eq('mcp: tools/call from the body captured in inbound', mcp(mcpOn, { vars: { 'aforo-mcp-body': CALL } }), 'search_docs');
eq('mcp: tools/call read from the request when nothing was captured', mcp(mcpOn, { body: CALL }), 'search_docs');
eq('mcp: without _meta.agent_id it is still a tool call', mcp(mcpOn, { body: CALL_NO_AGENT }), 'search_docs');
eq('mcp: no params -> tool "unknown"', mcp(mcpOn, { body: '{"method":"tools/call"}' }), 'unknown');
eq('mcp: empty name -> tool "unknown"', mcp(mcpOn, { body: '{"method":"tools/call","params":{"name":""}}' }), 'unknown');
eq('mcp: a tool name is cut to 64 characters (the ingestor column)',
    mcp(mcpOn, { body: '{"method":"tools/call","params":{"name":"' + 't'.repeat(70) + '"}}' }), 't'.repeat(64));
eq('mcp: detection off on an API product', mcp(mcpOff, { body: CALL }), '');
eq('mcp: an MCP_SERVER product detects tool calls with detection off', mcp(mcpOff, { body: CALL }, 'MCP_SERVER'), 'search_docs');
eq('mcp: an AI_AGENT product needs detection on', mcp(mcpOff, { body: CALL }, 'AI_AGENT'), '');
eq('mcp: GET is never an MCP call', mcp(mcpOn, { method: 'GET', body: CALL }), '');
eq('mcp: GET on an MCP_SERVER product', mcp(mcpOff, { method: 'GET', body: CALL }, 'MCP_SERVER'), '');
eq('mcp: another JSON-RPC method', mcp(mcpOn, { body: '{"method":"tools/list","note":"tools/call"}' }), '');
eq('mcp: not JSON -> standard call, no throw', mcp(mcpOn, { body: 'tools/call <<<' }), '');
eq('mcp: JSON array -> standard call', mcp(mcpOn, { body: '["tools/call"]' }), '');
eq('mcp: params is not an object -> standard call or unknown tool, no throw',
    typeof mcp(mcpOn, { body: '{"method":"tools/call","params":null}' }), 'string');
eq('mcp: unreadable body -> standard call, no throw', mcp(mcpOn, { body: CALL, bodyThrows: true }), '');
eq('mcp: no body', mcp(mcpOn, {}), '');
check('mcp: the agent is never read from the request body (params._meta.agent_id is the client\'s)',
    !/_meta|agent_id/.test(variableExpression('aforo-mcp-call')));

// Product type (2.6.0, as Kong): a tool call is MCP_SERVER, or AI_AGENT on
// an AI_AGENT product; an MCP_SERVER product meters tool calls only; types
// whose fields a gateway can't supply are not sent; AGENTIC_API only when
// configured.
const typeFn = compile('aforo-event-product-type');
function ptype(call, configured) {
    return run(typeFn, { vars: { 'aforo-mcp-call': call, 'aforo-configured-type': configured === undefined ? 'API' : configured } });
}
eq('productType: API', ptype(''), 'API');
eq('productType: AGENTIC_API', ptype('', 'AGENTIC_API'), 'AGENTIC_API');
eq('productType: AI_AGENT is sent now (it was dropped until 2.5.0)', ptype('', 'AI_AGENT'), 'AI_AGENT');
eq('productType: unknown values pass through', ptype('', 'CUSTOM_TYPE'), 'CUSTOM_TYPE');
eq('productType: MCP_SERVER product, not a tool call -> "" (not sent)', ptype('', 'MCP_SERVER'), '');
['GRPC_API', 'GRAPHQL_API', 'WEBSOCKET_API', 'MQTT_BROKER'].forEach(function (t) {
    eq('productType: configured ' + t + ' cannot be supplied by a gateway -> "" (not sent)', ptype('', t), '');
});
eq('productType: tool call on an MCP_SERVER product', ptype('search_docs', 'MCP_SERVER'), 'MCP_SERVER');
eq('productType: tool call on an API product -> MCP_SERVER', ptype('search_docs', 'API'), 'MCP_SERVER');
eq('productType: tool call on an AGENTIC_API product -> MCP_SERVER', ptype('search_docs', 'AGENTIC_API'), 'MCP_SERVER');
eq('productType: tool call on an AI_AGENT product stays AI_AGENT', ptype('search_docs', 'AI_AGENT'), 'AI_AGENT');
eq('productType: tool call wins over an unsuppliable configured type', ptype('unknown', 'GRPC_API'), 'MCP_SERVER');
check('productType: never from a request header (no traceparent detection)',
    !/Request\.Headers|traceparent/.test(variableExpression('aforo-event-product-type')));

// Agent, session and trace (2.6.0, Kong's resolve_ai_agent_identity,
// mcp_agent_id, mcp_session_id, agentic_trace_id): "\n" + agentId + "\n" +
// sessionId + "\n" + traceId, or "!" + why the event is not sent.
const idsFn = compile('aforo-event-ids');
function ids(type, o, vars) {
    const v = Object.assign({ 'aforo-event-product-type': type, 'aforo-idempotency-key-base': 'req-1', 'aforo-event-customer': 'cust_1' }, vars || {});
    return run(idsFn, Object.assign({}, o || {}, { vars: v }));
}
function parts(agent, session, trace) { return '\n' + agent + '\n' + session + '\n' + trace; }
function refused(r) { return typeof r === 'string' && r.charAt(0) === '!'; }
eq('ids: API has none', ids('API'), parts('', '', ''));
eq('ids: an unknown type has none', ids('CUSTOM_TYPE'), parts('', '', ''));
eq('ids: API never reads the identity headers', ids('API', { respHeaders: { 'X-Aforo-Agent-Id': 'x'.repeat(99) } }), parts('', '', ''));
// AGENTIC_API
eq('agentic: no trace header -> the request id', ids('AGENTIC_API'), parts('', '', 'req-1'));
eq('agentic: the upstream\'s X-Aforo-Trace-Id', ids('AGENTIC_API', { respHeaders: { 'X-Aforo-Trace-Id': 'goal-9' } }), parts('', '', 'goal-9'));
eq('agentic: header names are matched case-insensitively', ids('AGENTIC_API', { respHeaders: { 'x-aforo-trace-id': 'goal-9' } }), parts('', '', 'goal-9'));
eq('agentic: aforo-trace-id-header names another header', ids('AGENTIC_API', { respHeaders: { 'X-Goal': 'g', 'X-Aforo-Trace-Id': 'no' } }, { 'aforo-trace-id-header': ' X-Goal ' }), parts('', '', 'g'));
eq('agentic: a blank header setting -> the default header', ids('AGENTIC_API', { respHeaders: { 'X-Aforo-Trace-Id': 'goal-9' } }, { 'aforo-trace-id-header': ' ' }), parts('', '', 'goal-9'));
eq('agentic: "none" -> the request id, whatever the upstream sent', ids('AGENTIC_API', { respHeaders: { 'X-Aforo-Trace-Id': 'goal-9' } }, { 'aforo-trace-id-header': 'NONE' }), parts('', '', 'req-1'));
eq('agentic: 128 characters accepted', ids('AGENTIC_API', { respHeaders: { 'X-Aforo-Trace-Id': 't'.repeat(128) } }), parts('', '', 't'.repeat(128)));
{
    const r = ids('AGENTIC_API', { respHeaders: { 'X-Aforo-Trace-Id': 't'.repeat(129) } });
    check('agentic: a trace over 128 characters stops the event (no fallback)', refused(r) && r.indexOf('X-Aforo-Trace-Id') !== -1, r);
    const c = ids('AGENTIC_API', { respHeaders: { 'X-Aforo-Trace-Id': 'goal\u0007' } });
    check('agentic: a control character stops the event', refused(c), c);
}
eq('agentic: an empty header is absent, not unusable', ids('AGENTIC_API', { respHeaders: { 'X-Aforo-Trace-Id': '' } }), parts('', '', 'req-1'));
eq('agentic: a bad agent header is not read on AGENTIC_API', ids('AGENTIC_API', { respHeaders: { 'X-Aforo-Agent-Id': 'a'.repeat(99) } }), parts('', '', 'req-1'));
// AI_AGENT
eq('ai agent: agent and session from the upstream; trace = session',
    ids('AI_AGENT', { respHeaders: { 'X-Aforo-Agent-Id': 'agent-a', 'X-Aforo-Session-Id': 'sess-1' }, api: 'orders-api' }, { 'aforo-agent-id': 'agent-cfg' }),
    parts('agent-a', 'sess-1', 'sess-1'));
eq('ai agent: no headers -> aforo-agent-id, session = request id',
    ids('AI_AGENT', { api: 'orders-api' }, { 'aforo-agent-id': ' agent-cfg ' }), parts('agent-cfg', 'req-1', 'req-1'));
eq('ai agent: nothing configured -> the APIM API id', ids('AI_AGENT', { api: 'orders-api' }), parts('orders-api', 'req-1', 'req-1'));
eq('ai agent: a blank aforo-agent-id -> the APIM API id', ids('AI_AGENT', { api: 'orders-api' }, { 'aforo-agent-id': '  ' }), parts('orders-api', 'req-1', 'req-1'));
eq('ai agent: an API id of 36 characters', ids('AI_AGENT', { api: 'a'.repeat(36) }), parts('a'.repeat(36), 'req-1', 'req-1'));
{
    const r = ids('AI_AGENT', { api: 'a'.repeat(37) });
    check('ai agent: an API id over 36 characters and nothing else -> not sent', refused(r) && r.indexOf('aforo-agent-id') !== -1, r);
    const n = ids('AI_AGENT', {});
    check('ai agent: no API at all -> not sent', refused(n), n);
    const v = ids('AI_AGENT', { api: 'orders-api' }, { 'aforo-agent-id': 'a'.repeat(37) });
    check('ai agent: aforo-agent-id over 36 characters -> not sent (never the API id instead)', refused(v), v);
    const b = ids('AI_AGENT', { api: 'orders-api', respHeaders: { 'X-Aforo-Agent-Id': 'a'.repeat(37) } }, { 'aforo-agent-id': 'agent-cfg' });
    check('ai agent: an unusable agent header -> not sent (never aforo-agent-id instead)', refused(b) && b.indexOf('X-Aforo-Agent-Id') !== -1, b);
    const s = ids('AI_AGENT', { api: 'orders-api', respHeaders: { 'X-Aforo-Session-Id': 's'.repeat(65) } });
    check('ai agent: an unusable session header -> not sent (never the request id instead)', refused(s) && s.indexOf('X-Aforo-Session-Id') !== -1, s);
    const c = ids('AI_AGENT', { api: 'orders-api', respHeaders: { 'X-Aforo-Agent-Id': 'agent\nb' } });
    check('ai agent: a newline in the agent header -> not sent', refused(c), c);
}
eq('ai agent: a session of 64 characters', ids('AI_AGENT', { api: 'x', respHeaders: { 'X-Aforo-Session-Id': 's'.repeat(64) } }), parts('x', 's'.repeat(64), 's'.repeat(64)));
eq('ai agent: custom header names', ids('AI_AGENT', { api: 'x', respHeaders: { 'X-Bot': 'bot-1', 'X-Conv': 'conv-1' } }, { 'aforo-agent-id-header': 'X-Bot', 'aforo-session-id-header': 'X-Conv' }), parts('bot-1', 'conv-1', 'conv-1'));
eq('ai agent: header reading switched off', ids('AI_AGENT', { api: 'x', respHeaders: { 'X-Aforo-Agent-Id': 'from-upstream' } }, { 'aforo-agent-id-header': 'none', 'aforo-agent-id': 'agent-cfg' }), parts('agent-cfg', 'req-1', 'req-1'));
eq('ai agent: the trace header is not read', ids('AI_AGENT', { api: 'x', respHeaders: { 'X-Aforo-Trace-Id': 't'.repeat(200) } }), parts('x', 'req-1', 'req-1'));
{
    const r = ids('AI_AGENT', { api: 'x', noResponse: true });
    check('ai agent: no response object -> not sent, no throw', refused(r), r);
}
// MCP_SERVER
eq('mcp ids: agent = the customer, no session', ids('MCP_SERVER'), parts('cust_1', '', ''));
eq('mcp ids: agent from the upstream header', ids('MCP_SERVER', { respHeaders: { 'X-Aforo-Agent-Id': 'agent-h' } }), parts('agent-h', '', ''));
eq('mcp ids: aforo-agent-id is not used for tool calls', ids('MCP_SERVER', { api: 'x' }, { 'aforo-agent-id': 'agent-cfg' }), parts('cust_1', '', ''));
eq('mcp ids: session from the upstream\'s Mcp-Session-Id', ids('MCP_SERVER', { respHeaders: { 'Mcp-Session-Id': 'abc-123' } }), parts('cust_1', 'abc-123', ''));
eq('mcp ids: X-Aforo-Session-Id wins over Mcp-Session-Id', ids('MCP_SERVER', { respHeaders: { 'Mcp-Session-Id': 'abc', 'X-Aforo-Session-Id': 'sess-9' } }), parts('cust_1', 'sess-9', ''));
{
    const long = 'm'.repeat(80);
    const r = ids('MCP_SERVER', { respHeaders: { 'Mcp-Session-Id': long } });
    const expected = 'mcp-' + require('crypto').createHash('sha256').update(long, 'utf8').digest('base64').slice(0, 22);
    eq('mcp ids: an Mcp-Session-Id over 64 characters is hashed, not dropped', r, parts('cust_1', expected, ''));
    eq('mcp ids: the hash is stable', ids('MCP_SERVER', { respHeaders: { 'Mcp-Session-Id': long } }), r);
    check('mcp ids: the hashed session fits 64 characters', expected.length <= 64);
    const b = ids('MCP_SERVER', { respHeaders: { 'X-Aforo-Session-Id': 's'.repeat(65), 'Mcp-Session-Id': 'abc' } });
    check('mcp ids: an unusable X-Aforo-Session-Id -> not sent (never Mcp-Session-Id instead)', refused(b), b);
    const a = ids('MCP_SERVER', { respHeaders: { 'X-Aforo-Agent-Id': 'a'.repeat(37) } });
    check('mcp ids: an unusable agent header -> not sent (never the customer instead)', refused(a) && a.indexOf('X-Aforo-Agent-Id') !== -1, a);
    const c = ids('MCP_SERVER', {}, { 'aforo-event-customer': 'c'.repeat(37) });
    check('mcp ids: a customer over 36 characters cannot be the agent -> not sent', refused(c), c);
}
eq('mcp ids: a customer of 36 characters', ids('MCP_SERVER', {}, { 'aforo-event-customer': CUST }), parts(CUST, '', ''));
['aforo-event-ids', 'aforo-event-customer', 'aforo-event-product-type', 'aforo-configured-type'].forEach(function (v) {
    check(v + ': never read from the request (headers or body)', !/Request\.(Headers|Body)|_meta/.test(variableExpression(v)));
});

// ── 2c. context-policy-fragment.xml (aforo-context) ──────────────────
const ctxSrc = fs.readFileSync(path.join(__dirname, '..', 'context-policy-fragment.xml'), 'utf8');
const NV = {
    'aforo-subscription-customer-map': 'acme-prod=cust_123; globex = cust_456 ;broken;=x',
    'aforo-product-type': 'none',
    'aforo-metric-mappings': 'PREFIX|/sms|sms_sent',
    'aforo-default-metric': 'api_calls',
    'aforo-mcp-enabled': 'true',
};
const ctxCustomer = compile('aforo-customer-id', ctxSrc, NV);
eq('context: verified JWT customer_id claim', run(ctxCustomer, { subscription: 'acme-prod', vars: { 'aforo-jwt-payload': { customer_id: ' cust_jwt ' } } }), 'cust_jwt');
eq('context: no claim -> subscription map', run(ctxCustomer, { subscription: 'acme-prod', vars: { 'aforo-jwt-payload': { sub: 'someone' } } }), 'cust_123');
eq('context: map entry with spaces', run(ctxCustomer, { subscription: 'globex' }), 'cust_456');
eq('context: subscription not in the map -> "" (not metered)', run(ctxCustomer, { subscription: 'initech' }), '');
eq('context: no JWT and no subscription -> ""', run(ctxCustomer, {}), '');
eq('context: a customer set before the fragment wins', run(ctxCustomer, { subscription: 'acme-prod', vars: { 'aforo-customer-id': 'cust_explicit', 'aforo-jwt-payload': { customer_id: 'cust_jwt' } } }), 'cust_explicit');
eq('context: map from a context variable wins over the Named Value', run(ctxCustomer, { subscription: 'acme-prod', vars: { 'aforo-subscription-customer-map': 'acme-prod=cust_var' } }), 'cust_var');
eq('context: map "none"', run(compile('aforo-customer-id', ctxSrc, Object.assign({}, NV, { 'aforo-subscription-customer-map': 'none' })), { subscription: 'acme-prod' }), '');
check('context: customer is never the subscription key or a request header',
    !/\.Key|Request\.Headers/.test(variableExpression('aforo-customer-id', ctxSrc)));
// 2.6.0: the APIM user Aforo provisioned comes after the JWT and before the
// map. The fragment sets aforo-customer-source first, then reads it.
const ctxSource = compile('aforo-customer-source', ctxSrc, NV);
const ctxMapKey = compile('aforo-customer-map-key', ctxSrc, NV);
function ctxResolve(o) {
    const vars = Object.assign({}, o.vars || {});
    vars['aforo-customer-source'] = run(ctxSource, Object.assign({}, o, { vars: vars }));
    return { source: vars['aforo-customer-source'], key: run(ctxMapKey, Object.assign({}, o, { vars: vars })),
        customer: run(ctxCustomer, Object.assign({}, o, { vars: vars })) };
}
{
    const u = ctxResolve({ user: 'aforo-' + CUST, subscription: 'acme-prod' });
    eq('context: Aforo user -> source "user"', u.source, 'user');
    eq('context: Aforo user wins over the subscription map', u.customer, CUST);
    eq('context: an Aforo-user hit is never cached as a map entry', u.key, '');
    eq('context: the verified JWT wins over the Aforo user',
        ctxResolve({ user: 'aforo-' + CUST, subscription: 'acme-prod', vars: { 'aforo-jwt-payload': { customer_id: 'cust_jwt' } } }).customer, 'cust_jwt');
    eq('context: a customer set before the fragment wins over the Aforo user',
        ctxResolve({ user: 'aforo-' + CUST, vars: { 'aforo-customer-id': 'cust_explicit' } }).customer, 'cust_explicit');
    const other = ctxResolve({ user: '1', subscription: 'acme-prod' });
    eq('context: another APIM user -> the map', other.customer, 'cust_123');
    eq('context: another APIM user -> source "map"', other.source, 'map');
    check('context: a map lookup still gets a cache key', other.key.indexOf('aforo:cust:') === 0, other.key);
    eq('context: an Aforo user id over 64 characters -> the map', ctxResolve({ user: 'aforo-' + 'c'.repeat(65), subscription: 'globex' }).customer, 'cust_456');
    eq('context: an Aforo user without a subscription object', ctxResolve({ user: 'aforo-' + CUST }).customer, CUST);
    eq('context: nothing at all -> ""', ctxResolve({}).customer, '');
}
const ctxType = compile('aforo-product-type', ctxSrc, NV);
eq('context: product type Named Value "none" -> API', run(ctxType, {}), 'API');
eq('context: per-API set-variable wins', run(ctxType, { vars: { 'aforo-product-type': ' agentic_api ' } }), 'AGENTIC_API');
eq('context: product type from the Named Value', run(compile('aforo-product-type', ctxSrc, Object.assign({}, NV, { 'aforo-product-type': 'api' })), {}), 'API');
const ctxMap = compile('aforo-metric-mappings', ctxSrc, NV);
eq('context: mappings from the Named Value', run(ctxMap, {}), 'PREFIX|/sms|sms_sent');
eq('context: mappings variable wins', run(ctxMap, { vars: { 'aforo-metric-mappings': 'EXACT|/a|b' } }), 'EXACT|/a|b');
const ctxDefault = compile('aforo-default-metric', ctxSrc, NV);
eq('context: default metric from the Named Value', run(ctxDefault, {}), 'api_calls');
eq('context: default metric variable wins', run(ctxDefault, { vars: { 'aforo-default-metric': 'calls' } }), 'calls');
// End to end: what aforo-context resolves is what aforo-metering bills.
{
    const vars = {};
    vars['aforo-customer-id'] = run(ctxCustomer, { subscription: 'acme-prod' });
    vars['aforo-metric-mappings'] = run(ctxMap, {});
    vars['aforo-default-metric'] = run(ctxDefault, {});
    eq('2.1.0 install: customer from the map', run(customerFn, { subscription: 'acme-prod', vars: vars }), 'cust_123');
    eq('2.1.0 install: mapped metric', metric({ originalPath: '/sms/send' }, vars), 'sms_sent');
    eq('2.1.0 install: default metric', metric({ originalPath: '/other', path: '/other' }, vars), 'api_calls');
    const unmapped = { 'aforo-customer-id': run(ctxCustomer, { subscription: 'initech' }) };
    eq('2.1.0 install: unmapped subscription is not billed to its subscription id',
        run(customerFn, { subscription: 'initech', vars: unmapped }), '');
}
{
    const ctxRefs = Array.from(new Set(ctxSrc.match(/\{\{[^}]*\}\}/g) || [])).sort();
    eq('context fragment references exactly its five documented Named Values', ctxRefs.join(' '),
        '{{aforo-default-metric}} {{aforo-mcp-enabled}} {{aforo-metric-mappings}} {{aforo-product-type}} {{aforo-subscription-customer-map}}');
    check('context fragment captures the MCP body with preserveContent',
        ctxSrc.indexOf('<set-variable name="aforo-mcp-body" value="@(context.Request.Body.As<string>(preserveContent: true))" />') !== -1);
    check('context fragment captures the MCP body on an MCP_SERVER product too (2.6.0)',
        ctxSrc.indexOf('<when condition="@(("{{aforo-mcp-enabled}}" == "true" || Convert.ToString(context.Variables["aforo-product-type"]) == "MCP_SERVER") && context.Request.Method == "POST"') !== -1);
    check('context fragment sets the product type before it decides to capture',
        ctxSrc.indexOf('<set-variable name="aforo-product-type"') < ctxSrc.indexOf('<set-variable name="aforo-mcp-body"'));
}

// ── 3. Source locks ──────────────────────────────────────────────────
check('send is gated on aforo-skip',
    /<when condition="@\(Convert\.ToString\(context\.Variables\["aforo-skip"\]\) != "true"\)">\s*<choose>/.test(src));
// 2.3.0 (G348): the event body is built into aforo-event-batch inside the
// gate; ONE send after the gate posts it (direct mode) and nothing else
// does. The batch is cleared at the top, so only a body built inside the
// gate can reach the send. 2.6.0: one body for every product type (there
// were two, standard and MCP).
eq('exactly one outbound send', (src.match(/<send-one-way-request /g) || []).length, 1);
const BODY_MARK = '<set-variable name="aforo-event-batch" value="@{';
const body = src.slice(src.indexOf(BODY_MARK), src.indexOf('}" />', src.indexOf(BODY_MARK)));
{
    const gateAt = src.indexOf('context.Variables["aforo-skip"]) != "true"');
    const bodyAt = src.indexOf(BODY_MARK);
    eq('one event body', (src.match(/<set-variable name="aforo-event-batch" value="@\{/g) || []).length, 1);
    check('the event body is built inside the gate', gateAt !== -1 && bodyAt > gateAt && bodyAt < src.indexOf('<send-one-way-request '));
    check('aforo-skip is computed before the gate', src.indexOf('<set-variable name="aforo-skip"') < gateAt);
}
eq('executionStatus added once, in the body', (src.match(/Add\("executionStatus"/g) || []).length, 1);
check('executionStatus comes from the outcome table', body.indexOf('GetValueOrDefault("aforo-execution-status", "")') !== -1);
eq('occurredAt is ISO-8601', (src.match(/new JProperty\("occurredAt", DateTime\.UtcNow\.ToString\("o"\)\)/g) || []).length, 1);
check('idempotency key base is the request id (Rule #21)',
    src.indexOf('<set-variable name="aforo-idempotency-key-base" value="@(context.RequestId.ToString())" />') !== -1);
eq('idempotency key base computed once', (src.match(/name="aforo-idempotency-key-base"/g) || []).length, 1);
{
    // Same keys as before 2.6.0: the base for a plain call, "mcp:" + base + ":" + tool for a tool call.
    check('the key is read from the frozen base',
        body.indexOf('var key = Convert.ToString(context.Variables["aforo-idempotency-key-base"]);') !== -1);
    check('idempotency key: base, or mcp:<base>:<tool> for a tool call',
        body.indexOf('new JProperty("idempotencyKey", tool.Length > 0 ? "mcp:" + key + ":" + tool : key)') !== -1);
    check('no clock or random in the idempotency key', !/UtcNow|NewGuid|Random|Ticks/.test(body.slice(0, body.indexOf('new JProperty("occurredAt"'))));
}
{
    // APIM substitutes {{name}} in the policy text and refuses to save a
    // policy that names a missing Named Value. Whether it skips comments is
    // not something this repo can verify, so the file — comments included —
    // may mention only the five Named Values it documents as prerequisites.
    // The four are the ones a working-repo install (and org-service's
    // one-click deploy) already has. A Named Value that only release 2.1.0
    // created (aforo-metric-mappings, ...) must not appear here: it would
    // stop the policy from saving on every other install. Those are read
    // by context-policy-fragment.xml and arrive as context variables.
    const referenced = Array.from(new Set((src.match(/\{\{[^}]*\}\}/g) || []))).sort();
    eq('only the documented Named Values are referenced (comments included)', referenced.join(' '),
        '{{aforo-api-key}} {{aforo-endpoint}} {{aforo-mcp-enabled}} {{aforo-mcp-product-id}}');
}
{
    // Gate order inside the aforo-skip gate: OPTIONS, no customer, product
    // type that can't be sent, an agent / session / trace that can't be
    // used, unusable metric, the event.
    const order = [
        '<when condition="@(context.Request.Method == "OPTIONS")">',
        '<when condition="@(Convert.ToString(context.Variables["aforo-event-customer"]).Length == 0)">',
        '<when condition="@(Convert.ToString(context.Variables["aforo-event-product-type"]).Length == 0)">',
        '<when condition="@(Convert.ToString(context.Variables["aforo-event-ids"]).StartsWith("!"))">',
        '<when condition="@(Convert.ToString(context.Variables["aforo-event-metric"]).Length == 0)">',
        '<otherwise>',
    ].map(function (m) { return src.indexOf(m); });
    check('every not-metered gate is present', order.every(function (i) { return i !== -1; }), order.join(','));
    check('gates run in order', order.every(function (i, n) { return n === 0 || order[n - 1] < i; }), order.join(','));
    check('the body sits in <otherwise>, after every gate', src.indexOf(BODY_MARK) > order[5]);
    check('the ids gate traces why', src.indexOf('<message>@("Not metered: " + Convert.ToString(context.Variables["aforo-event-ids"]).Substring(1))</message>') !== -1);
    check('body: customerId is the resolved customer',
        body.indexOf('new JProperty("customerId", Convert.ToString(context.Variables["aforo-event-customer"]))') !== -1);
    check('body: metricName is the resolved metric',
        body.indexOf('new JProperty("metricName", Convert.ToString(context.Variables["aforo-event-metric"]))') !== -1);
    check('body: top-level productType is the resolved type',
        body.indexOf('new JProperty("productType", Convert.ToString(context.Variables["aforo-event-product-type"]))') !== -1);
    check('body: no subscription key', !/Subscription\??\.Key/.test(body));
    check('body: agentId, sessionId and traceId only from aforo-event-ids',
        body.indexOf('var ids = Convert.ToString(context.Variables["aforo-event-ids"]).Split(\'\\n\');') !== -1
        && body.indexOf('if (ids[1].Length > 0) { e.Add("agentId", ids[1]); }') !== -1
        && body.indexOf('if (ids[2].Length > 0) { e.Add("sessionId", ids[2]); }') !== -1
        && body.indexOf('if (ids[3].Length > 0) { e.Add("traceId", ids[3]); }') !== -1
        && (body.match(/"(agentId|sessionId|traceId)"/g) || []).length === 3);
    check('body: the client\'s traceparent never sets the product type (2.6.0, as Kong)', body.indexOf('"AGENTIC_API"') === -1);
    check('body: the client\'s trace headers still travel in event.trace, for correlation',
        ['traceparent', 'tracestate', 'x-trace-id', 'x-request-id'].every(function (h) {
            return body.indexOf('context.Request.Headers.GetValueOrDefault("' + h + '", (string)null)') !== -1;
        }));
    check('body: a tool call adds toolName, executionDurationMs and the MCP product id',
        /if \(tool\.Length > 0\) \{[\s\S]*e\.Add\("toolName", tool\);[\s\S]*e\.Add\("executionDurationMs", latencyMs\);[\s\S]*"productId"[\s\S]*\} else \{/.test(body));
    check('body: other calls keep the HTTP metadata',
        /\} else \{[\s\S]*new JProperty\("subscription", context\.Subscription != null \? context\.Subscription\.Id : ""\)[\s\S]*new JProperty\("operation"/.test(body));
    {
        const send = src.slice(src.indexOf('<send-one-way-request '), src.indexOf('</send-one-way-request>'));
        check('send: X-API-Key only', send.indexOf('<set-header name="X-API-Key"') !== -1
            && send.indexOf('X-Tenant-Id') === -1 && send.indexOf('Authorization') === -1);
    }
    check('the decision variables are set in order, before the gate',
        ['aforo-event-customer', 'aforo-configured-type', 'aforo-mcp-call', 'aforo-event-product-type', 'aforo-event-metric', 'aforo-event-ids']
            .map(function (v) { return src.indexOf('<set-variable name="' + v + '"'); })
            .every(function (i, n, all) { return i !== -1 && (n === 0 || all[n - 1] < i) && i < order[0]; }));
}
{
    // The optional fragments: same identity rule, no secret as customer,
    // nothing to the ingestor but X-API-Key, OPTIONS skipped.
    ['compound-metering-policy-fragment.xml', 'preflight-quota-policy-fragment.xml'].forEach(function (f) {
        const t = fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
        const code = t.slice(t.indexOf('\n<fragment>'));
        check(f + ': skips OPTIONS', code.indexOf('context.Request.Method != "OPTIONS"') !== -1);
        check(f + ': sends X-API-Key and no X-Tenant-Id', code.indexOf('<set-header name="X-API-Key"') !== -1 && code.indexOf('X-Tenant-Id') === -1);
        check(f + ': customer never from Subscription.Key', !/Subscription\??\.Key/.test(code));
        // 2.6.0: the APIM user only when Aforo provisioned it ("aforo-" + customer id), never a raw user id.
        eq(f + ': User.Id read once, guarded', (code.match(/User\??\.Id/g) || []).join(' '), 'User.Id');
        check(f + ': User.Id only behind the aforo- prefix',
            code.indexOf('var u = context.User != null ? context.User.Id : "";') !== -1
            && code.indexOf('else if (u.StartsWith("aforo-", StringComparison.Ordinal) && u.Length > 6 && u.Length <= 70) { c = u.Substring(6); }') !== -1);
        const refs = Array.from(new Set(code.match(/\{\{[^}]*\}\}/g) || []));
        eq(f + ': the only Named Value referenced is the API key', refs.join(' '), '{{aforo-api-key}}');
        const marker = code.match(/<set-variable name="(aforo-(?:compound|preflight)-customer)" value="/)[1];
        const fn = compile(marker, t);
        eq(f + ': customer = variable', run(fn, { subscription: 's', vars: { 'aforo-customer-id': 'cust_1' } }), 'cust_1');
        eq(f + ': customer = subscription id', run(fn, { subscription: 'sub-1' }), 'sub-1');
        eq(f + ': empty variable -> none', run(fn, { subscription: 'sub-1', vars: { 'aforo-customer-id': '' } }), '');
        eq(f + ': nothing -> none', run(fn, {}), '');
        eq(f + ': over 64 characters -> none', run(fn, { subscription: 'c'.repeat(65) }), '');
        eq(f + ': Aforo user -> its customer (the one aforo-metering bills)', run(fn, { user: 'aforo-' + CUST, subscription: 'sub-1' }), CUST);
        eq(f + ': variable wins over the Aforo user', run(fn, { user: 'aforo-' + CUST, vars: { 'aforo-customer-id': 'cust_1' } }), 'cust_1');
        eq(f + ': another user -> subscription id', run(fn, { user: '1', subscription: 'sub-1' }), 'sub-1');
        eq(f + ': same customer as aforo-metering', run(fn, { user: 'aforo-' + CUST, subscription: 'sub-1' }), run(customerFn, { user: 'aforo-' + CUST, subscription: 'sub-1' }));
    });
    const compound = fs.readFileSync(path.join(__dirname, '..', 'compound-metering-policy-fragment.xml'), 'utf8');
    check('compound correlationId is the request id (Rule #21)',
        compound.indexOf('evt["correlationId"] = context.RequestId.ToString();') !== -1 && !/NewGuid|Ticks|Random/.test(compound.slice(compound.indexOf('\n<fragment>'))));
    check('compound extraction keeps the parenthesised null check',
        compound.indexOf('if (token != null && (token.Type == JTokenType.Integer || token.Type == JTokenType.Float))') !== -1);
    check('compound carries productType', compound.indexOf('evt["productType"] = productType;') !== -1);
    check('compound occurredAt is ISO-8601', compound.indexOf('evt["occurredAt"] = DateTime.UtcNow.ToString("o");') !== -1);
    const preflight = fs.readFileSync(path.join(__dirname, '..', 'preflight-quota-policy-fragment.xml'), 'utf8');
    check('preflight reads the decision from the data envelope', preflight.indexOf('var data = body["data"] ?? body;') !== -1);
    const mg = fs.readFileSync(path.join(__dirname, '..', 'margin-guard-policy-fragment.xml'), 'utf8');
    const mgCode = mg.slice(mg.indexOf('\n<fragment>'));
    // 2.3.0: the call carries the Aforo API key (G350), so aforo-api-key is the one Named Value.
    check('margin guard references no Named Value but the API key', (mgCode.match(/\{\{[^}]*\}\}/g) || []).every(function (r) { return r === '{{aforo-api-key}}'; }));
    check('margin guard does not index a variable that may be absent', mgCode.indexOf('context.Variables["aforo-margin-guard-url"]') === -1);
    {
        const mgCustomer = compile('mgCustomerId', mg);
        eq('margin guard: Aforo user -> the customer aforo-metering bills', run(mgCustomer, { user: 'aforo-' + CUST, subscription: 'sub-1' }), CUST);
        eq('margin guard: variable wins', run(mgCustomer, { user: 'aforo-' + CUST, vars: { 'aforo-customer-id': 'cust_1' } }), 'cust_1');
        eq('margin guard: another user -> subscription id', run(mgCustomer, { user: '1', subscription: 'sub-1' }), 'sub-1');
        eq('margin guard: nothing -> none', run(mgCustomer, {}), '');
    }
    check('margin guard escapes the customer id in the URL', (mgCode.match(/Uri\.EscapeDataString/g) || []).length === 1);
    check('margin guard calls the public key-authenticated check', mgCode.indexOf('"/api/v1/margin-guard/quick-check?scopeType=CUSTOMER&scopeId="') !== -1);
    check('margin guard never calls the internal path', mgCode.indexOf('/internal/') === -1);
    check('margin guard sends no tenant id (pricing takes it from the key)', !/tenantId=|name="X-Tenant-Id"/.test(mgCode));
    check('margin guard never reads identity from request headers', !/Request\.Headers/.test(mgCode));
    const jwt = fs.readFileSync(path.join(__dirname, '..', 'jwt-validation-policy.xml'), 'utf8');
    const jwtCode = jwt.slice(jwt.indexOf('\n<fragment>'));
    check('jwt: no hardcoded compose hostname', jwtCode.indexOf('org-service:8086') === -1);
    check('jwt: the Jwt output variable is not cast to string', !/\(string\)context\.Variables\.GetValueOrDefault\(\s*"aforo-jwt"/.test(jwtCode));
    check('jwt: expiry and signature are required',
        jwtCode.indexOf('require-expiration-time="true"') !== -1 && jwtCode.indexOf('require-signed-tokens="true"') !== -1);
    check('jwt: payload is decoded after validate-jwt', jwtCode.indexOf('</validate-jwt>') < jwtCode.indexOf('name="aforo-jwt-payload"'));
}
check('stale secondary fragment is gone',
    !fs.existsSync(path.join(__dirname, '..', 'policy-fragment.xml')));


// ── 4. APIM fragment rules ───────────────────────────────────────────
// https://learn.microsoft.com/azure/api-management/policy-fragments :
//   "A policy fragment can't include a policy section identifier
//    (<inbound>, <outbound>, for example) or the <base/> element."
//   "Currently, a policy fragment can't nest another policy fragment."
// Every file here is uploaded with format "rawxml" (the expressions hold
// raw quotes and <), so an XML entity inside an expression would reach the
// C# compiler as literal text.
// 16 KiB is the Consumption tier's policy document limit
// (api-management-gateways-overview, "Gateway runtime limits"); the
// fragment limit itself is 512 KB.
const CONSUMPTION_POLICY_LIMIT = 16 * 1024;
fs.readdirSync(path.join(__dirname, '..')).filter(function (f) { return f.endsWith('.xml'); }).forEach(function (f) {
    const text = fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
    const at = text.indexOf('\n<fragment>');
    check(f + ': has a <fragment> root', at !== -1);
    if (at === -1) return;
    const uploaded = text.slice(at + 1);
    check(f + ': nothing after </fragment>', uploaded.trimEnd().endsWith('</fragment>'));
    eq(f + ': one <fragment> element', (uploaded.match(/<fragment>/g) || []).length, 1);
    const code = uploaded.replace(/<!--[\s\S]*?-->/g, '');
    ['inbound', 'backend', 'outbound', 'on-error', 'policies', 'base'].forEach(function (el) {
        check(f + ': no <' + el + '> inside the fragment', !new RegExp('<' + el + '[\\s/>]').test(code));
    });
    check(f + ': does not include another fragment', code.indexOf('<include-fragment') === -1);
    {
        // Well formed once the expressions are masked (same check as section 1).
        let m = '';
        let last = 0;
        findExpressions(text).forEach(function (e, n) { m += text.slice(last, e.start) + 'EXPR' + n; last = e.end; });
        m += text.slice(last);
        eq(f + ': well formed', tagCheck(m), null);
        const x = spawnSync('xmllint', ['--noout', '-'], { input: m });
        if (!x.error) eq(f + ': well formed (xmllint)', x.status, 0);
    }
    findExpressions(uploaded).forEach(function (e, n) {
        check(f + ': expression ' + n + ' has no XML entity (rawxml upload)',
            !/&(amp|lt|gt|quot|apos);/.test(e.body.replace(/\/\/.*$/gm, '')));
    });
    // An XML parser turns the line breaks inside an attribute value into
    // spaces, so a C# line comment there would swallow the rest of the
    // expression. Block comments only.
    (uploaded.match(/(?:value|condition)="@\{[\s\S]*?\}"/g) || []).forEach(function (attr, n) {
        check(f + ': attribute expression ' + n + ' has no // line comment',
            !attr.split('\n').some(function (line) { return /(^|\s)\/\//.test(line); }));
    });
    check(f + ': uploaded body fits the Consumption tier (16 KiB), is ' + Buffer.byteLength(uploaded),
        Buffer.byteLength(uploaded) <= CONSUMPTION_POLICY_LIMIT);
});
// validate-jwt takes only the attributes Microsoft documents
// (validate-jwt-policy, "Attributes"). An unknown one is not refused: a live
// APIM saved clock-skew-seconds="30" (2 Dec 2026), and the allowance was 0.
{
    const VALIDATE_JWT_ATTRIBUTES = ['header-name', 'query-parameter-name', 'token-value', 'failed-validation-httpcode',
        'failed-validation-error-message', 'require-expiration-time', 'require-scheme', 'require-signed-tokens',
        'clock-skew', 'output-token-variable-name'];
    let elements = 0;
    fs.readdirSync(path.join(__dirname, '..')).filter(function (f) { return f.endsWith('.xml'); }).forEach(function (f) {
        const text = fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
        const code = text.slice(text.indexOf('\n<fragment>')).replace(/<!--[\s\S]*?-->/g, '');
        (code.match(/<validate-jwt\b[^>]*>/g) || []).forEach(function (el) {
            elements++;
            const unknown = (el.match(/[\w-]+(?==")/g) || []).filter(function (a) { return VALIDATE_JWT_ATTRIBUTES.indexOf(a) === -1; });
            eq(f + ': validate-jwt uses only documented attributes', unknown.join(','), '');
        });
    });
    check('validate-jwt found in the fragments', elements > 0, String(elements));
    // APIM also wants validate-jwt's children in the order of Microsoft's policy
    // statement; a live APIM refused <audiences> after <issuers> (2 Dec 2026):
    // "invalid child element 'audiences'. ... expected: 'required-claims'".
    const VALIDATE_JWT_ORDER = ['openid-config', 'issuer-signing-keys', 'decryption-keys', 'audiences', 'issuers', 'required-claims'];
    fs.readdirSync(path.join(__dirname, '..')).filter(function (f) { return f.endsWith('.xml'); }).forEach(function (f) {
        const text = fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
        const code = text.slice(text.indexOf('\n<fragment>')).replace(/<!--[\s\S]*?-->/g, '');
        (code.match(/<validate-jwt\b[^>]*>[\s\S]*?<\/validate-jwt>/g) || []).forEach(function (el) {
            const inner = el.slice(el.indexOf('>') + 1, el.lastIndexOf('</validate-jwt>'));
            const children = [];
            let depth = 0;
            (inner.match(/<\/?[\w-]+[^>]*?\/?>/g) || []).forEach(function (tag) {
                const name = tag.match(/^<\/?([\w-]+)/)[1];
                if (tag.startsWith('</')) { depth--; return; }
                if (depth === 0) { children.push(name); }
                if (!tag.endsWith('/>')) { depth++; }
            });
            const at = children.map(function (c) { return VALIDATE_JWT_ORDER.indexOf(c); });
            check(f + ': validate-jwt children are ones APIM knows', at.every(function (i) { return i !== -1; }), children.join(','));
            check(f + ': validate-jwt children in APIM\'s order (' + VALIDATE_JWT_ORDER.join(' > ') + ')',
                at.every(function (i, n) { return n === 0 || i > at[n - 1]; }), children.join(','));
        });
    });
    const jwtText = fs.readFileSync(path.join(__dirname, '..', 'jwt-validation-policy.xml'), 'utf8');
    const jwt = jwtText.slice(jwtText.indexOf('\n<fragment>')).replace(/<!--[\s\S]*?-->/g, '');
    check('jwt-validation: 30 seconds of clock skew', /<validate-jwt\b[^>]*\sclock-skew="30"/.test(jwt));
}
check('nested legacy fragment is gone', !fs.existsSync(path.join(__dirname, '..', 'mcp-policy-fragment.xml')));
{
    // The explanatory header is not uploaded, so it must end right before <fragment>.
    const at = src.indexOf('<fragment>');
    check('header comment closes directly before <fragment>', /-->\s*$/.test(src.slice(0, at)));
    check('header comment has no "--"', src.slice(4, src.indexOf('-->')).indexOf('--') === -1);
}


// ── 5. Wave 6 W6.3 (G348, G350, G351, G352, G353) ────────────────────
// Each block runs on its own so a missing variable fails that block, not
// the whole file.
function section(name, fn) {
    try { fn(); } catch (e) { check(name + ' (block threw)', false, e && e.message); }
}
const readPolicy = function (f) { return fs.readFileSync(path.join(__dirname, '..', f), 'utf8'); };
const codeOf = function (t) { return t.slice(t.indexOf('\n<fragment>')); };
// Convert.ToInt32 / ToInt64 throw on anything that is not a whole number, as in .NET.
Convert.ToInt32 = Convert.ToInt64 = function (v) {
    const t = String(v).trim();
    if (!/^-?[0-9]+$/.test(t)) throw new Error('FormatException: ' + JSON.stringify(v));
    return Number(t);
};
define(String.prototype, 'LastIndexOf', function (s) { return this.lastIndexOf(s); });

section('G348 delivery mode', function () {
    const deliveryFn = compile('aforo-delivery');
    eq('delivery: default is direct', run(deliveryFn, {}), 'direct');
    eq('delivery: eventhub (trimmed, any case)', run(deliveryFn, { vars: { 'aforo-delivery-mode': ' EventHub ' } }), 'eventhub');
    eq('delivery: unknown value -> direct', run(deliveryFn, { vars: { 'aforo-delivery-mode': 'kafka' } }), 'direct');
    eq('delivery: non-string -> direct', run(deliveryFn, { vars: { 'aforo-delivery-mode': 7 } }), 'direct');
    eq('delivery: null -> direct', run(deliveryFn, { vars: { 'aforo-delivery-mode': null } }), 'direct');

    eq('one outbound send', (src.match(/<send-one-way-request /g) || []).length, 1);
    eq('the event body is built into aforo-event-batch (one body since 2.6.0)', (src.match(/<set-variable name="aforo-event-batch" value="@\{/g) || []).length, 1);
    const sendAt = src.indexOf('<send-one-way-request ');
    const sendBlock = src.slice(src.lastIndexOf('<when', sendAt), src.indexOf('</send-one-way-request>') + 23);
    check('the send is skipped in eventhub mode',
        sendBlock.indexOf('Convert.ToString(context.Variables["aforo-delivery"]) == "direct"') !== -1, sendBlock.slice(0, 200));
    check('the send only fires when a batch was built',
        sendBlock.indexOf('Convert.ToString(context.Variables["aforo-event-batch"]).Length > 0') !== -1);
    check('the send body is the built batch', sendBlock.indexOf('<set-body>@(Convert.ToString(context.Variables["aforo-event-batch"]))</set-body>') !== -1);
    check('the batch is cleared first, so a value from inbound is never sent',
        src.indexOf('<set-variable name="aforo-event-batch" value="@(string.Empty)" />') !== -1
        && src.indexOf('<set-variable name="aforo-event-batch" value="@(string.Empty)" />') < src.indexOf('<set-variable name="aforo-event-batch" value="@{'));
    check('outbound policy does not reference a logger (it must save on installs without Event Hub)', codeOf(src).indexOf('log-to-eventhub') === -1);

    const eh = readPolicy('eventhub-delivery-policy-fragment.xml');
    const ehCode = codeOf(eh);
    eq('eventhub fragment: two log-to-eventhub statements (usage + compound)', (ehCode.match(/<log-to-eventhub /g) || []).length, 2);
    check('eventhub fragment: fixed logger id aforo-metering-logger', (ehCode.match(/logger-id="aforo-metering-logger"/g) || []).length === 2);
    check('eventhub fragment: partition key is the customer', ehCode.indexOf('partition-key="@(') !== -1);
    check('eventhub fragment: references no Named Value', !/\{\{/.test(ehCode));
    check('eventhub fragment: logs only in eventhub mode', (ehCode.match(/== "eventhub"/g) || []).length >= 2);
    check('eventhub fragment: never carries the API key', ehCode.indexOf('aforo-api-key') === -1 && ehCode.indexOf('X-API-Key') === -1);

    const compound = readPolicy('compound-metering-policy-fragment.xml');
    const cCode = codeOf(compound);
    check('compound: event built into aforo-compound-event', cCode.indexOf('<set-variable name="aforo-compound-event" value="@{') !== -1);
    check('compound: direct send skipped in eventhub mode', /<when condition="@\([^"]*aforo-compound-event[\s\S]*?"eventhub"/.test(cCode) || cCode.indexOf('!= "eventhub"') !== -1);
    eq('compound: one send', (cCode.match(/<send-one-way-request /g) || []).length, 1);
    check('compound: no logger here either', cCode.indexOf('log-to-eventhub') === -1);
});

section('G350 auth on outbound calls', function () {
    const jwt = codeOf(readPolicy('jwt-validation-policy.xml'));
    check('jwt: X-Internal-Call is gone', jwt.indexOf('X-Internal-Call') === -1);
    const jtiCall = jwt.slice(jwt.indexOf('<send-request'), jwt.indexOf('</send-request>'));
    check('jwt: revocation call sends X-API-Key', jtiCall.indexOf('<set-header name="X-API-Key"') !== -1);
    check('jwt: revocation call goes to org-service token-status', jtiCall.indexOf('{{aforo-org-service-url}}/api/v1/public/gateway/token-status?jti={0}&keyId={1}&clientId={2}') !== -1);
    check('jwt: revocation call never uses the old internal path', jwt.indexOf('/internal/v1/auth/token-check') === -1);
    check('jwt: key from aforo-api-key (variable, else Named Value)',
        jtiCall.indexOf('context.Variables.ContainsKey("aforo-api-key") ? Convert.ToString(context.Variables["aforo-api-key"]) : "{{aforo-api-key}}"') !== -1);
    const mg = codeOf(readPolicy('margin-guard-policy-fragment.xml'));
    const mgCall = mg.slice(mg.indexOf('<send-request'), mg.indexOf('</send-request>'));
    check('margin guard: call sends X-API-Key', mgCall.indexOf('<set-header name="X-API-Key"') !== -1);
    eq('margin guard: the only Named Value is the API key', Array.from(new Set(mg.match(/\{\{[^}]*\}\}/g) || [])).join(' '), '{{aforo-api-key}}');
});

// The breaker state machine shared by the three synchronous checks.
// cached value -> call? ; answer -> next state "value|ttl"
section('G351 preflight cache + breaker', function () {
    const t = readPolicy('preflight-quota-policy-fragment.xml');
    const limitsFn = compile('aforo-preflight-limits', t);
    eq('preflight limits: defaults', run(limitsFn, {}), '5,3,30');
    eq('preflight limits: overrides', run(limitsFn, { vars: { 'aforo-preflight-cache-seconds': '0', 'aforo-preflight-breaker-failures': ' 5 ', 'aforo-preflight-breaker-seconds': '120' } }), '0,5,120');
    eq('preflight limits: junk -> defaults', run(limitsFn, { vars: { 'aforo-preflight-cache-seconds': '-1', 'aforo-preflight-breaker-failures': '0', 'aforo-preflight-breaker-seconds': 'x' } }), '5,3,30');
    const L = { 'aforo-preflight-limits': '5,3,30' };
    const callFn = compile('aforo-preflight-call', t);
    const call = function (cached) {
        const v = Object.assign({}, L);
        if (cached !== undefined) v['aforo-preflight-cached'] = cached;
        return run(callFn, { vars: v });
    };
    eq('preflight call: nothing cached -> call', call(), 'true');
    eq('preflight call: cached ALLOW -> no call', call('D:ALLOW'), 'false');
    eq('preflight call: cached DENY -> no call', call('D:DENY:1900000000'), 'false');
    eq('preflight call: one failure so far -> call', call('F:1'), 'true');
    eq('preflight call: failures at the limit would have opened -> F:3 does not call', call('F:3'), 'false');
    eq('preflight call: breaker open -> no call', call('OPEN'), 'false');
    eq('preflight call: corrupt cache entry -> call', call('F:x'), 'true');

    const stateFn = compile('aforo-preflight-state', t);
    const state = function (answer, cached, limits) {
        const v = { 'aforo-preflight-limits': limits || '5,3,30', 'aforo-preflight-call': 'true', 'aforo-preflight-answer': answer, 'aforo-preflight-now': '1000' };
        if (cached !== undefined) v['aforo-preflight-cached'] = cached;
        return run(stateFn, { vars: v });
    };
    eq('preflight state: ALLOW cached for the cache window', state('ALLOW'), 'D:ALLOW|5');
    eq('preflight state: WARN cached for the cache window', state('WARN'), 'D:WARN|5');
    eq('preflight state: cache 0 -> ALLOW not cached', state('ALLOW', undefined, '0,3,30'), '');
    eq('preflight state: DENY cached until Retry-After', state('DENY|90'), 'D:DENY:1090|90');
    eq('preflight state: DENY cached even with cache 0', state('DENY|90', undefined, '0,3,30'), 'D:DENY:1090|90');
    eq('preflight state: first failure counts', state('UNAVAILABLE'), 'F:1|30');
    eq('preflight state: second failure counts', state('UNAVAILABLE', 'F:1'), 'F:2|30');
    eq('preflight state: third failure opens the breaker', state('UNAVAILABLE', 'F:2'), 'OPEN|30');
    eq('preflight state: success after failures resets', state('ALLOW', 'F:2'), 'D:ALLOW|5');
    eq('preflight state: no call -> nothing stored', run(stateFn, { vars: Object.assign({ 'aforo-preflight-call': 'false', 'aforo-preflight-answer': '' }, L) }), '');

    const decisionFn = compile('preflightDecision', t);
    const decide = function (o) {
        const v = Object.assign({}, L, o);
        return run(decisionFn, { vars: v });
    };
    eq('preflight decision: answer ALLOW', decide({ 'aforo-preflight-call': 'true', 'aforo-preflight-answer': 'ALLOW' }), 'ALLOW');
    eq('preflight decision: answer DENY', decide({ 'aforo-preflight-call': 'true', 'aforo-preflight-answer': 'DENY|60' }), 'DENY');
    eq('preflight decision: unavailable -> fallback ALLOW', decide({ 'aforo-preflight-call': 'true', 'aforo-preflight-answer': 'UNAVAILABLE' }), 'ALLOW');
    eq('preflight decision: unavailable -> fallback DENY when set', decide({ 'aforo-preflight-call': 'true', 'aforo-preflight-answer': 'UNAVAILABLE', 'aforo-preflight-fallback': ' deny ' }), 'DENY');
    eq('preflight decision: cached DENY', decide({ 'aforo-preflight-call': 'false', 'aforo-preflight-answer': '', 'aforo-preflight-cached': 'D:DENY:1900000000' }), 'DENY');
    eq('preflight decision: cached WARN', decide({ 'aforo-preflight-call': 'false', 'aforo-preflight-answer': '', 'aforo-preflight-cached': 'D:WARN' }), 'WARN');
    eq('preflight decision: breaker open -> fallback', decide({ 'aforo-preflight-call': 'false', 'aforo-preflight-answer': '', 'aforo-preflight-cached': 'OPEN', 'aforo-preflight-fallback': 'DENY' }), 'DENY');

    const retryFn = compile('aforo-preflight-retry-after', t);
    eq('preflight Retry-After: from the answer', run(retryFn, { vars: { 'aforo-preflight-answer': 'DENY|90', 'aforo-preflight-now': '1000' } }), '90');
    eq('preflight Retry-After: time left on a cached DENY', run(retryFn, { vars: { 'aforo-preflight-answer': '', 'aforo-preflight-cached': 'D:DENY:1042', 'aforo-preflight-now': '1000' } }), '42');
    eq('preflight Retry-After: expired cached DENY -> 1', run(retryFn, { vars: { 'aforo-preflight-answer': '', 'aforo-preflight-cached': 'D:DENY:900', 'aforo-preflight-now': '1000' } }), '1');
    eq('preflight Retry-After: otherwise 60', run(retryFn, { vars: { 'aforo-preflight-answer': '' } }), '60');

    const code = codeOf(t);
    eq('preflight: one cache lookup', (code.match(/<cache-lookup-value /g) || []).length, 1);
    eq('preflight: one cache store', (code.match(/<cache-store-value /g) || []).length, 1);
    check('preflight: the call happens only when the breaker allows it',
        code.indexOf('<when condition="@(Convert.ToString(context.Variables["aforo-preflight-call"]) == "true")">') !== -1
        && code.indexOf('aforo-preflight-call') < code.indexOf('<send-request'));
    check('preflight: the 429 carries the computed Retry-After',
        code.indexOf('<value>@(Convert.ToString(context.Variables["aforo-preflight-retry-after"]))</value>') !== -1);
    check('preflight: the cache key names the key scope and the customer', code.indexOf('key="@("aforo:pf:" + Convert.ToString(context.Variables["aforo-preflight-scope"]) + ":" + Convert.ToString(context.Variables["aforo-preflight-customer"]))"') !== -1);
});

section('G351 revocation cache + breaker', function () {
    const t = readPolicy('jwt-validation-policy.xml');
    const keyFn = compile('aforo-jti-key', t);
    eq('jti key: tenant, jti and key id', run(keyFn, { vars: { 'aforo-jwt-tenant': 't42', 'aforo-jwt-payload': { jti: 'j1', key_id: 'k1' } } }), 'aforo:jti:t42:j1:k1');
    check('jti key: two tenants never share an entry',
        run(keyFn, { vars: { 'aforo-jwt-tenant': 'tA', 'aforo-jwt-payload': { jti: 'j1' } } }) !== run(keyFn, { vars: { 'aforo-jwt-tenant': 'tB', 'aforo-jwt-payload': { jti: 'j1' } } }));
    eq('jti key: no jti and no key id -> no check', run(keyFn, { vars: { 'aforo-jwt-payload': { sub: 's' } } }), '');
    eq('jti key: no payload -> no check', run(keyFn, {}), '');
    eq('jti key: switched off', run(keyFn, { vars: { 'aforo-jwt-payload': { jti: 'j1' }, 'aforo-jti-check-enabled': 'false' } }), '');
    const limitsFn = compile('aforo-jti-limits', t);
    eq('jti limits: defaults', run(limitsFn, {}), '30,3,30');
    const callFn = compile('aforo-jti-call', t);
    const call = function (key, cached) {
        const v = { 'aforo-jti-key': key, 'aforo-jti-limits': '30,3,30' };
        if (cached !== undefined) v['aforo-jti-cached'] = cached;
        return run(callFn, { vars: v });
    };
    eq('jti call: nothing cached', call('aforo:jti:j1:'), 'true');
    eq('jti call: no key -> no call', call(''), 'false');
    eq('jti call: cached OK', call('aforo:jti:j1:', 'OK'), 'false');
    eq('jti call: cached REVOKED', call('aforo:jti:j1:', 'REVOKED'), 'false');
    eq('jti call: breaker open', call('aforo:jti:j1:', 'OPEN'), 'false');
    eq('jti call: below the failure limit', call('aforo:jti:j1:', 'F:2'), 'true');
    const stateFn = compile('aforo-jti-state', t);
    const state = function (answer, cached) {
        const v = { 'aforo-jti-limits': '30,3,30', 'aforo-jti-call': 'true', 'aforo-jti-answer': answer };
        if (cached !== undefined) v['aforo-jti-cached'] = cached;
        return run(stateFn, { vars: v });
    };
    eq('jti state: not revoked cached for the cache window', state('OK'), 'OK|30');
    eq('jti state: revoked cached for the token lifetime', state('REVOKED|1200'), 'REVOKED|1200');
    eq('jti state: failures open the breaker', state('UNAVAILABLE', 'F:2'), 'OPEN|30');
    eq('jti state: first failure', state('UNAVAILABLE'), 'F:1|30');
    const verdictFn = compile('aforo-jti-verdict', t);
    const verdict = function (o) { return run(verdictFn, { vars: o }); };
    eq('jti verdict: revoked answer', verdict({ 'aforo-jti-call': 'true', 'aforo-jti-answer': 'REVOKED|5' }), 'revoked');
    eq('jti verdict: cached revoked', verdict({ 'aforo-jti-call': 'false', 'aforo-jti-answer': '', 'aforo-jti-cached': 'REVOKED' }), 'revoked');
    eq('jti verdict: ok', verdict({ 'aforo-jti-call': 'true', 'aforo-jti-answer': 'OK' }), 'ok');
    eq('jti verdict: unavailable fails open by default (2.2.0 behaviour)', verdict({ 'aforo-jti-call': 'true', 'aforo-jti-answer': 'UNAVAILABLE' }), 'ok');
    eq('jti verdict: unavailable with fallback DENY', verdict({ 'aforo-jti-call': 'true', 'aforo-jti-answer': 'UNAVAILABLE', 'aforo-jti-check-fallback': 'DENY' }), 'unavailable');
    eq('jti verdict: breaker open with fallback DENY', verdict({ 'aforo-jti-call': 'false', 'aforo-jti-answer': '', 'aforo-jti-cached': 'OPEN', 'aforo-jti-check-fallback': 'DENY' }), 'unavailable');
    eq('jti verdict: no check at all', verdict({ 'aforo-jti-call': 'false', 'aforo-jti-answer': '' }), 'ok');
    const code = codeOf(t);
    eq('jti: one cache lookup', (code.match(/<cache-lookup-value /g) || []).length, 1);
    eq('jti: one cache store', (code.match(/<cache-store-value /g) || []).length, 1);
    check('jti: unavailable + DENY answers 503', code.indexOf('<set-status code="503"') !== -1);
});

section('G351 margin guard breaker', function () {
    const t = readPolicy('margin-guard-policy-fragment.xml');
    const callFn = compile('mgCall', t);
    const call = function (cached) {
        const v = { 'mgLimits': '30,3,30' };
        if (cached !== undefined) v['mgCached'] = cached;
        return run(callFn, { vars: v });
    };
    eq('mg call: nothing cached', call(), 'true');
    eq('mg call: cached result', call('R:{"verdict":"BLOCK"}'), 'false');
    eq('mg call: breaker open', call('OPEN'), 'false');
    eq('mg call: one failure', call('F:1'), 'true');
    const stateFn = compile('mgState', t);
    const state = function (answer, cached) {
        const v = { 'mgLimits': '30,3,30', 'mgCall': 'true', 'mgAnswer': answer };
        if (cached !== undefined) v['mgCached'] = cached;
        return run(stateFn, { vars: v });
    };
    eq('mg state: BLOCK cached (even with a | inside)', state('{"verdict":"BLOCK","message":"x|y"}'), 'R:{"verdict":"BLOCK","message":"x|y"}|30');
    eq('mg state: plain ALLOW cached', state('{"verdict":"ALLOW","currentLevel":"NONE"}'), 'R:{"verdict":"ALLOW","currentLevel":"NONE"}|30');
    eq('mg state: enveloped BLOCK cached', state('{"success":true,"data":{"verdict":"BLOCK"}}'), 'R:{"success":true,"data":{"verdict":"BLOCK"}}|30');
    eq('mg state: THROTTLE never cached', state('{"verdict":"THROTTLE","currentLevel":"L2_THROTTLE"}'), '');
    eq('mg state: ALLOW while a throttle is active not cached', state('{"verdict":"ALLOW","currentLevel":"L2_THROTTLE"}'), '');
    eq('mg state: WARN not cached', state('{"verdict":"WARN","currentLevel":"L1_WARNING"}'), '');
    eq('mg state: an answer not kept resets the failure count', state('{"verdict":"THROTTLE"}', 'F:2'), 'F:0|30');
    eq('mg state: an answer without verdict is not cached', state('{"allowed":false,"level":"L3_BLOCK"}'), '');
    eq('mg state: failure', state('UNAVAILABLE', 'F:2'), 'OPEN|30');
    eq('mg state: first failure', state('UNAVAILABLE'), 'F:1|30');
    eq('mg state: a 4xx refusal is not a failure', state('REFUSED:400'), '');
    eq('mg state: a 4xx refusal resets the failure count', state('REFUSED:404', 'F:2'), 'F:0|30');
    const resultFn = compile('mgResult', t);
    eq('mg result: fresh answer', run(resultFn, { vars: { mgCall: 'true', mgAnswer: '{"verdict":"BLOCK"}' } }), '{"verdict":"BLOCK"}');
    eq('mg result: cached answer', run(resultFn, { vars: { mgCall: 'false', mgAnswer: '', mgCached: 'R:{"verdict":"BLOCK"}' } }), '{"verdict":"BLOCK"}');
    eq('mg result: breaker open fails open', run(resultFn, { vars: { mgCall: 'false', mgAnswer: '', mgCached: 'OPEN' } }), '{"verdict":"ALLOW","currentLevel":"NONE"}');
    eq('mg result: unavailable fails open', run(resultFn, { vars: { mgCall: 'true', mgAnswer: 'UNAVAILABLE' } }), '{"verdict":"ALLOW","currentLevel":"NONE"}');
    eq('mg result: a 4xx refusal fails open', run(resultFn, { vars: { mgCall: 'true', mgAnswer: 'REFUSED:400' } }), '{"verdict":"ALLOW","currentLevel":"NONE"}');
    const mgc = codeOf(t);
    check('mg answer: 4xx except 408 / 429 is REFUSED, not UNAVAILABLE',
        mgc.indexOf('if (r.StatusCode >= 400 && r.StatusCode < 500 && r.StatusCode != 408 && r.StatusCode != 429) { return "REFUSED:" + r.StatusCode; }') !== -1
        && mgc.indexOf('REFUSED') < mgc.indexOf('if (r.StatusCode != 200) { return "UNAVAILABLE"; }'));
    check('mg answer: a refusal is traced', mgc.indexOf('<trace source="aforo-margin-guard" severity="error">') !== -1);
    const custFn = compile('mgCustomerId', t);
    const meterCust = compile('aforo-event-customer', src);
    [
        { subscription: 'acme-prod' },
        { subscription: 'acme-prod', vars: { 'aforo-customer-id': ' cust_1 ' } },
        { subscription: 'acme-prod', vars: { 'aforo-customer-id': 'c'.repeat(65) } },
        { subscription: 'acme-prod', vars: { 'aforo-jwt-payload': { customer_id: 'cust_jwt', sub: 'user_9' } } },
        { vars: { 'aforo-jwt-payload': { sub: 'user_9' } } },
        {},
    ].forEach(function (o, i) {
        eq('mg customer ' + i + ' is the customer aforo-metering bills', run(custFn, o), run(meterCust, o));
    });
    eq('mg customer: never the JWT sub', run(custFn, { vars: { 'aforo-jwt-payload': { sub: 'user_9' } } }), '');
    eq('mg customer: over 64 characters is no customer', run(custFn, { vars: { 'aforo-customer-id': 'c'.repeat(65) } }), '');
    const verdictFn = compile('mgVerdict', t);
    const verdict = function (result) { return run(verdictFn, { vars: { mgResult: result } }); };
    eq('mg verdict: BLOCK', verdict('{"verdict":"BLOCK","currentLevel":"L3_BLOCK"}'), 'BLOCK');
    eq('mg verdict: THROTTLE', verdict('{"verdict":"THROTTLE"}'), 'THROTTLE');
    eq('mg verdict: WARN', verdict('{"verdict":"WARN"}'), 'WARN');
    eq('mg verdict: lower case', verdict('{"verdict":"block"}'), 'BLOCK');
    eq('mg verdict: enveloped', verdict('{"success":true,"data":{"verdict":"THROTTLE"}}'), 'THROTTLE');
    eq('mg verdict: the old allowed/level shape is not a block', verdict('{"allowed":false,"level":"L3_BLOCK"}'), 'ALLOW');
    eq('mg verdict: unknown value', verdict('{"verdict":"MAYBE"}'), 'ALLOW');
    eq('mg verdict: not JSON', verdict('nope'), 'ALLOW');
    const messageFn = compile('mgMessage', t);
    eq('mg message: from the answer', run(messageFn, { vars: { mgResult: '{"verdict":"BLOCK","message":"low"}' } }), 'low');
    eq('mg message: absent', run(messageFn, { vars: { mgResult: '{"verdict":"BLOCK"}' } }), '');
    const code = codeOf(t);
    eq('mg: one cache lookup', (code.match(/<cache-lookup-value /g) || []).length, 1);
    eq('mg: one cache store', (code.match(/<cache-store-value /g) || []).length, 1);
});

section('compound: aforo-ingestor-url is needed only in direct mode', function () {
    const t = readPolicy('compound-metering-policy-fragment.xml');
    const fn = compile('aforo-compound-deliverable', t);
    eq('direct mode with a URL', run(fn, { vars: { 'aforo-ingestor-url': 'https://api.aforo.ai' } }), 'true');
    eq('direct mode without a URL', run(fn, { vars: {} }), 'false');
    eq('direct mode with a blank URL', run(fn, { vars: { 'aforo-ingestor-url': '  ' } }), 'false');
    eq('eventhub mode without a URL', run(fn, { vars: { 'aforo-delivery-mode': ' EventHub ' } }), 'true');
    eq('unknown mode without a URL', run(fn, { vars: { 'aforo-delivery-mode': 'kafka' } }), 'false');
    const code = codeOf(t);
    check('compound: the send gate reads aforo-compound-deliverable, not aforo-ingestor-url',
        code.indexOf('GetValueOrDefault<string>("aforo-compound-deliverable", "") == "true"') !== -1
        && code.indexOf('GetValueOrDefault<string>("aforo-ingestor-url", "").Trim().Length > 0') === -1);
    check('compound: deliverable is set before the gate',
        code.indexOf('name="aforo-compound-deliverable"') < code.indexOf('"aforo-compound-deliverable", "") == "true"'));
});

section('G352 compound skips streaming responses', function () {
    const t = readPolicy('compound-metering-policy-fragment.xml');
    const fn = compile('aforo-compound-streaming', t);
    const headers = function (h) {
        const ctx = makeContext({});
        ctx.Response.Headers = { GetValueOrDefault: function (k, d) {
            const hit = Object.keys(h).filter(function (x) { return x.toLowerCase() === k.toLowerCase(); })[0];
            return hit === undefined ? d : h[hit];
        } };
        return fn(ctx, Convert, SystemShim, { Ordinal: 4, OrdinalIgnoreCase: 5 }, stringShim, JObjectShim);
    };
    eq('compound: JSON with a length is read', headers({ 'Content-Type': 'application/json', 'Content-Length': '512' }), '');
    eq('compound: SSE is never buffered', headers({ 'Content-Type': 'text/event-stream; charset=utf-8' }), 'text/event-stream');
    eq('compound: NDJSON stream is never buffered', headers({ 'Content-Type': 'application/x-ndjson' }), 'stream');
    eq('compound: chunked non-JSON is never buffered', headers({ 'Content-Type': 'text/plain', 'Transfer-Encoding': 'chunked' }), 'chunked');
    eq('compound: chunked JSON is read', headers({ 'Content-Type': 'application/json', 'Transfer-Encoding': 'chunked' }), '');
    eq('compound: body over the cap is not read', headers({ 'Content-Type': 'application/json', 'Content-Length': '2000000' }), 'too-large');
    eq('compound: no response headers object -> read', headers({}), '');
    const code = codeOf(t);
    check('compound: the body is read only when not streaming',
        code.indexOf('Convert.ToString(context.Variables["aforo-compound-streaming"]).Length == 0') !== -1
        && code.indexOf('aforo-compound-streaming') < code.indexOf('Body.As<JObject>(preserveContent: true)'));
    check('compound: a skipped stream is traced', code.indexOf('<trace source="aforo-compound-metering"') !== -1);
});

section('G353 subscription map lookup is cached', function () {
    const srcFn = compile('aforo-customer-source', ctxSrc, NV);
    eq('source: preset variable', run(srcFn, { subscription: 's', vars: { 'aforo-customer-id': 'c' } }), 'preset');
    eq('source: JWT claim', run(srcFn, { subscription: 's', vars: { 'aforo-jwt-payload': { customer_id: 'c' } } }), 'jwt');
    eq('source: subscription map', run(srcFn, { subscription: 's' }), 'map');
    eq('source: nothing', run(srcFn, {}), 'none');
    const keyFn = compile('aforo-customer-map-key', ctxSrc, NV);
    const mapHash = function (m) { return require('crypto').createHash('sha256').update(m, 'utf8').digest('base64').slice(0, 22); };
    const nvHash = mapHash(NV['aforo-subscription-customer-map']);
    eq('map key: tenant, version, map hash and subscription', run(keyFn, { subscription: 'acme-prod', vars: { 'aforo-customer-source': 'map', 'aforo-tenant-id': 't42' } }), 'aforo:cust:t42:1:' + nvHash + ':acme-prod');
    eq('map key: tenant from the checked JWT', run(keyFn, { subscription: 'acme-prod', vars: { 'aforo-customer-source': 'map', 'aforo-jwt-tenant': 'tj' } }), 'aforo:cust:tj:1:' + nvHash + ':acme-prod');
    eq('map key: no tenant known', run(keyFn, { subscription: 'acme-prod', vars: { 'aforo-customer-source': 'map' } }), 'aforo:cust:-:1:' + nvHash + ':acme-prod');
    eq('map key: version from the variable', run(keyFn, { subscription: 'acme-prod', vars: { 'aforo-customer-source': 'map', 'aforo-customer-map-version': ' 7 ' } }), 'aforo:cust:-:7:' + nvHash + ':acme-prod');
    check('map key: an edit that keeps the length changes the key',
        run(keyFn, { subscription: 's', vars: { 'aforo-customer-source': 'map', 'aforo-subscription-customer-map': 's=cust_a' } }) !==
        run(keyFn, { subscription: 's', vars: { 'aforo-customer-source': 'map', 'aforo-subscription-customer-map': 's=cust_b' } }));
    check('map key: two tenants with the same map never share an entry',
        run(keyFn, { subscription: 's', vars: { 'aforo-customer-source': 'map', 'aforo-tenant-id': 'tA' } }) !==
        run(keyFn, { subscription: 's', vars: { 'aforo-customer-source': 'map', 'aforo-tenant-id': 'tB' } }));
    eq('map key: caching off', run(keyFn, { subscription: 'acme-prod', vars: { 'aforo-customer-source': 'map', 'aforo-customer-map-cache-seconds': '0' } }), '');
    eq('map key: not a map lookup', run(keyFn, { subscription: 'acme-prod', vars: { 'aforo-customer-source': 'jwt' } }), '');
    eq('map key: a map from a variable changes the key', run(keyFn, { subscription: 'acme-prod', vars: { 'aforo-customer-source': 'map', 'aforo-subscription-customer-map': 'a=b' } }), 'aforo:cust:-:1:' + mapHash('a=b') + ':acme-prod');
    eq('customer: a cache hit is used without parsing', run(ctxCustomer, { subscription: 'acme-prod', vars: { 'aforo-customer-map-cached': 'cust_cached' } }), 'cust_cached');
    eq('customer: a cached miss stays a miss', run(ctxCustomer, { subscription: 'acme-prod', vars: { 'aforo-customer-map-cached': '~' } }), '');
    eq('customer: a JWT claim still wins over the cache', run(ctxCustomer, { subscription: 'acme-prod', vars: { 'aforo-customer-map-cached': 'cust_cached', 'aforo-jwt-payload': { customer_id: 'cust_jwt' } } }), 'cust_jwt');
    const code = codeOf(ctxSrc);
    eq('context: one cache lookup', (code.match(/<cache-lookup-value /g) || []).length, 1);
    eq('context: one cache store', (code.match(/<cache-store-value /g) || []).length, 1);
    check('context: a miss is stored as "~"', code.indexOf('"~"') !== -1);
});


section('W6.3 review: JWT tenant binding', function () {
    const t = readPolicy('jwt-validation-policy.xml');
    const NVT = { 'aforo-tenant-id': 'tenant_b' };
    const tenantFn = compile('aforo-jwt-tenant', t, NVT);
    eq('jwt tenant: the Named Value', run(tenantFn, {}), 'tenant_b');
    eq('jwt tenant: the context variable wins, trimmed', run(tenantFn, { vars: { 'aforo-tenant-id': ' tenant_c ' } }), 'tenant_c');
    eq('jwt tenant: an empty variable is no tenant', run(tenantFn, { vars: { 'aforo-tenant-id': null } }), '');
    const matchFn = compile('aforo-jwt-tenant-match', t);
    const match = function (claims, configured) {
        const v = { 'aforo-jwt-tenant': configured === undefined ? 'tenant_b' : configured };
        if (claims !== undefined) v['aforo-jwt-payload'] = claims;
        return run(matchFn, { vars: v });
    };
    eq('tenant match: same tenant', match({ tenant_id: 'tenant_b' }), 'true');
    eq('tenant match: another tenant\'s token is refused', match({ tenant_id: 'tenant_a' }), 'false');
    eq('tenant match: no tenant_id claim is refused', match({ sub: 'x' }), 'false');
    eq('tenant match: no payload is refused', match(undefined), 'false');
    eq('tenant match: no configured tenant is refused (fail closed)', match({ tenant_id: '' }, ''), 'false');
    eq('tenant match: case matters', match({ tenant_id: 'Tenant_B' }), 'false');
    const code = codeOf(t);
    const reject = code.indexOf('<when condition="@(Convert.ToString(context.Variables["aforo-jwt-tenant-match"]) != "true")">');
    check('jwt: a tenant mismatch returns 401 TENANT_MISMATCH',
        reject !== -1 && code.indexOf('"error_description": "TENANT_MISMATCH"', reject) !== -1 && code.indexOf('<set-status code="401"', reject) !== -1);
    check('jwt: the tenant is checked before any header is set or any call is made',
        reject !== -1 && reject < code.indexOf('<set-header name="X-Customer-Id"') && reject < code.indexOf('<send-request'));
    const tenantHeader = code.slice(code.indexOf('<set-header name="X-Tenant-Id"'), code.indexOf('</set-header>', code.indexOf('<set-header name="X-Tenant-Id"')));
    check('jwt: X-Tenant-Id upstream is the configured tenant, never the claim',
        tenantHeader.indexOf('context.Variables["aforo-jwt-tenant"]') !== -1 && tenantHeader.indexOf('tenant_id') === -1);
    check('jwt: references the Named Value aforo-tenant-id', code.indexOf('"{{aforo-tenant-id}}"') !== -1);
});

// G349: openid-config takes an OpenID discovery document, never a bare JWKS
// URL (validate-jwt then has no keys and answers 401 to every request).
section('G349 JWT keys from an OpenID discovery document', function () {
    const t = readPolicy('jwt-validation-policy.xml');
    const code = codeOf(t);
    const configs = code.match(/<openid-config [^>]*\/>/g) || [];
    eq('jwt: one openid-config', configs.length, 1);
    eq('jwt: openid-config reads aforo-openid-config-url', configs[0], '<openid-config url="{{aforo-openid-config-url}}" />');
    check('jwt: aforo-jwks-uri is referenced nowhere (comments included)', t.indexOf('{{aforo-jwks-uri}}') === -1);
    check('jwt: no static issuer-signing-keys (they break on key rotation)', code.indexOf('issuer-signing-keys') === -1);
    check('jwt: the issuer is still checked', code.indexOf('<issuer>{{aforo-jwt-issuer}}</issuer>') !== -1);
    eq('jwt: references exactly its documented Named Values',
        Array.from(new Set(code.match(/\{\{[^}]*\}\}/g) || [])).sort().join(' '),
        '{{aforo-api-key}} {{aforo-jwt-audience}} {{aforo-jwt-issuer}} {{aforo-openid-config-url}} {{aforo-org-service-url}} {{aforo-tenant-id}}');
    const docUrl = 'https://org.aforo.ai/.well-known/openid-configuration';
    check('jwt header: names the discovery document URL', t.slice(0, t.indexOf('\n<fragment>')).indexOf(docUrl) !== -1);
    const readme = fs.readFileSync(path.join(__dirname, '..', 'README.md'), 'utf8');
    const guide = fs.readFileSync(path.join(__dirname, '..', 'USER_GUIDE.md'), 'utf8');
    check('README: aforo-openid-config-url set to the discovery document',
        readme.indexOf('`aforo-openid-config-url`') !== -1 && readme.indexOf(docUrl) !== -1);
    check('user guide: creates aforo-openid-config-url with the discovery document',
        guide.indexOf('nv aforo-openid-config-url "' + docUrl + '"') !== -1);
    check('user guide: never asks for a JWKS URL in a Named Value', !/nv aforo-[a-z-]+ "[^"]*jwks\.json"/.test(guide) && guide.indexOf('nv aforo-jwks-uri') === -1);
});

// Patterns a live APIM refused when outbound-policy.xml was imported (G348,
// 1 Dec 2026): an if without braces in an expression, and a trace severity
// other than verbose / information / error. outbound-policy.xml itself is
// fixed and tested separately (2.4.1).
section('APIM refuses: if without braces, unknown trace severity', function () {
    const dir = path.join(__dirname, '..');
    const files = fs.readdirSync(dir).filter(function (f) { return /\.xml$/.test(f) && f !== 'outbound-policy.xml'; });
    check('the policy files are found', files.length >= 6, files.join(' '));
    files.forEach(function (f) {
        const code = codeOf(readPolicy(f)).replace(/<!--[\s\S]*?-->/g, '');
        const bare = [];
        const re = /\b(?:if|for|foreach|while) ?\(/g;
        for (let m = re.exec(code); m; m = re.exec(code)) {
            const end = closeOf(code, m.index + m[0].length - 1);
            if (!/^\s*\{/.test(code.slice(end))) bare.push(code.slice(m.index, end + 20).replace(/\s+/g, ' '));
        }
        (code.match(/\belse\b(?!\s*(?:\{|if\b))[^\n]{0,30}/g) || []).forEach(function (t) { bare.push(t); });
        eq(f + ': every if / else / loop has braces', bare.join(' | '), '');
        eq(f + ': trace severities are ones APIM knows',
            (code.match(/severity="[^"]*"/g) || []).filter(function (t) { return !/"(?:verbose|information|error)"/.test(t); }).join(' '), '');
    });
});

// G326: a token minted for another service of the same tenant is refused.
section('G326 JWT audience is required', function () {
    const code = codeOf(readPolicy('jwt-validation-policy.xml')).replace(/<!--[\s\S]*?-->/g, '');
    const validate = code.slice(code.indexOf('<validate-jwt'), code.indexOf('</validate-jwt>'));
    eq('jwt: the audience is checked by validate-jwt, from the Named Value',
        (validate.match(/<audiences>\s*<audience>([^<]*)<\/audience>\s*<\/audiences>/) || [])[1], '{{aforo-jwt-audience}}');
    eq('jwt: one audiences element', (code.match(/<audiences>/g) || []).length, 1);
    const readme = fs.readFileSync(path.join(__dirname, '..', 'README.md'), 'utf8');
    const guide = fs.readFileSync(path.join(__dirname, '..', 'USER_GUIDE.md'), 'utf8');
    check('README: aforo-jwt-audience is documented', readme.indexOf('| `aforo-jwt-audience` (2.5.0) | `https://api.aforo.ai`') !== -1);
    check('user guide: creates aforo-jwt-audience', guide.indexOf('nv aforo-jwt-audience "https://api.aforo.ai"') !== -1);
});

// G348: the documented install is Event Hub delivery; direct is the opt-in.
// The policy itself still sends directly unless told otherwise, so an
// existing install keeps working (see 'G348 delivery mode').
section('G348 Event Hub delivery is the documented default', function () {
    const readme = fs.readFileSync(path.join(__dirname, '..', 'README.md'), 'utf8');
    const install = readme.slice(readme.indexOf('## Install\n'), readme.indexOf('### APIM rules the files follow'));
    const eh = install.indexOf('### Event Hub delivery (default)');
    const direct = install.indexOf('### Direct delivery (opt-in)');
    check('README install: Event Hub delivery comes first, as the default', eh !== -1 && direct !== -1 && eh < direct);
    const ehSteps = install.slice(eh, direct);
    check('README install: the default sets aforo-delivery-mode to eventhub', ehSteps.indexOf('<set-variable name="aforo-delivery-mode" value="eventhub" />') !== -1);
    check('README install: the default includes aforo-metering-eventhub after aforo-metering',
        ehSteps.indexOf('<include-fragment fragment-id="aforo-metering" />') !== -1
        && ehSteps.indexOf('<include-fragment fragment-id="aforo-metering" />') < ehSteps.indexOf('<include-fragment fragment-id="aforo-metering-eventhub" />'));
    check('README install: one-click picks Event Hub delivery when aforo-metering-logger exists, direct otherwise',
        install.indexOf('**The logger `aforo-metering-logger` exists**') !== -1
        && install.indexOf('**No such logger:** direct delivery') !== -1
        && install.indexOf('It installs direct delivery') === -1);
    const guide = fs.readFileSync(path.join(__dirname, '..', 'USER_GUIDE.md'), 'utf8');
    eq('user guide: both policy examples set eventhub mode', (guide.match(/<set-variable name="aforo-delivery-mode" value="eventhub" \/>/g) || []).length, 2);
    eq('user guide: both policy examples include aforo-metering-eventhub', (guide.match(/<include-fragment fragment-id="aforo-metering-eventhub" \/>/g) || []).length, 2);
});

section('W6.3 review: cache keys are scoped to the API key', function () {
    const pf = readPolicy('preflight-quota-policy-fragment.xml');
    const mg = readPolicy('margin-guard-policy-fragment.xml');
    const NVK = { 'aforo-api-key': 'sk_live_tenant_b' };
    const pfScope = compile('aforo-preflight-scope', pf, NVK);
    const mgScope = compile('mgScope', mg, NVK);
    const expected = require('crypto').createHash('sha256').update('sk_live_tenant_b').digest('base64').substring(0, 22);
    eq('preflight scope: hash of the Named Value key', run(pfScope, {}), expected);
    eq('margin guard scope: the same hash', run(mgScope, {}), expected);
    check('preflight scope: another key, another scope', run(pfScope, { vars: { 'aforo-api-key': 'sk_live_tenant_a' } }) !== expected);
    check('preflight scope: never the key itself', run(pfScope, {}).indexOf('sk_live') === -1);
    const pfCode = codeOf(pf);
    const pfKey = 'key="@("aforo:pf:" + Convert.ToString(context.Variables["aforo-preflight-scope"]) + ":" + Convert.ToString(context.Variables["aforo-preflight-customer"]))"';
    eq('preflight: lookup and store use the scoped key', pfCode.split(pfKey).length - 1, 2);
    const mgCode = codeOf(mg);
    const mgKey = 'key="@("mg:" + Convert.ToString(context.Variables["mgScope"]) + ":" + Convert.ToString(context.Variables["mgCustomerId"]))"';
    eq('margin guard: lookup and store use the scoped key', mgCode.split(mgKey).length - 1, 2);
    check('margin guard: the JWT tenant claim no longer keys the cache', mgCode.indexOf('tenant_id') === -1 && mgCode.indexOf('mgTenantId') === -1);
});

section('W6.3 review: pre-flight DENY cache window', function () {
    const code = codeOf(readPolicy('preflight-quota-policy-fragment.xml'));
    check('preflight: no retryAfterMs -> 5 s', code.indexOf('long ms = raw != null && raw.Type == JTokenType.Integer ? (long)raw : 5000;') !== -1);
    check('preflight: DENY capped at 60 s', code.indexOf('if (seconds > 60) { seconds = 60; }') !== -1 && code.indexOf('3600') === -1);
});

// What a live APIM instance refused in 2.4.0 (G348 run, 1 Dec 2026). The mock
// context cannot see these: they are APIM's own compiler and schema rules.
section('G348 live run: aforo-metering saves on APIM', function () {
    const code = codeOf(readPolicy('outbound-policy.xml'));
    const unbraced = [];
    const re = /\b(?:if|foreach|for|while)\s*\(/g;
    let m;
    while ((m = re.exec(code)) !== null) {
        let depth = 1;
        let i = re.lastIndex;
        for (; depth > 0 && i < code.length; i++) {
            if (code[i] === '(') { depth++; }
            if (code[i] === ')') { depth--; }
        }
        if (!/^\s*\{/.test(code.slice(i))) { unbraced.push(code.slice(m.index, i + 30)); }
    }
    eq('metering: every control statement has a { } block', unbraced.join(' | '), '');
    check('metering: no else without a { } block', !/\belse\b(?!\s*(?:\{|if\b))/.test(code));
    check('metering: no bare null default on a header lookup (ambiguous overload)',
        !/Headers\.GetValueOrDefault\("[^"]*",\s*null\)/.test(code));
    const severities = (code.match(/severity="[^"]*"/g) || []).map(function (x) { return x.slice(10, -1); });
    check('metering: trace severity is verbose, information or error',
        severities.length > 0 && severities.every(function (x) { return ['verbose', 'information', 'error'].indexOf(x) !== -1; }),
        severities.join(','));
});

// 2.7.0 (live run, 9 Dec 2026): the backend answered X-Aforo-Quantity 526 and
// 390 on an AI_AGENT product, and both events had quantity 1.
section('2.7.0: quantity from the upstream X-Aforo-Quantity header', function () {
    const qFn = compile('aforo-event-quantity');
    function q(header, vars) {
        return run(qFn, {
            respHeaders: header === undefined ? {} : { 'X-Aforo-Quantity': header },
            vars: Object.assign({ 'aforo-mcp-call': '' }, vars || {}),
        });
    }
    eq('quantity: no header is 1', q(), '1');
    eq('quantity: 526 tokens', q('526'), '526');
    eq('quantity: header name is case-insensitive',
        run(qFn, { respHeaders: { 'x-aforo-quantity': '390' }, vars: { 'aforo-mcp-call': '' } }), '390');
    eq('quantity: a decimal is kept', q('2.5'), '2.5');
    eq('quantity: cut to 6 decimals, as the ingestor stores it', q('0.33333333'), '0.333333');
    eq('quantity: spaces around are trimmed', q(' 42 '), '42');
    eq('quantity: 14 digits is the most', q('12345678901234'), '12345678901234');
    ['0', '0.0', '0.0000001', '-5', '+5', 'abc', '1e3', '', '   ', '526.', '.5', '1,000', '123456789012345'].forEach(function (v) {
        eq('quantity: unusable "' + v + '" is 1', q(v), '1');
    });
    eq('quantity: an MCP tool call is always 1', q('526', { 'aforo-mcp-call': 'send_sms' }), '1');
    eq('quantity: aforo-quantity-header names another header',
        run(qFn, { respHeaders: { 'X-Tokens': '77', 'X-Aforo-Quantity': '5' }, vars: { 'aforo-mcp-call': '', 'aforo-quantity-header': 'X-Tokens' } }), '77');
    eq('quantity: aforo-quantity-header none turns it off', q('526', { 'aforo-quantity-header': 'none' }), '1');
    eq('quantity: a blank aforo-quantity-header is the default', q('9', { 'aforo-quantity-header': '  ' }), '9');
});

// 2.7.0 (live run, 9 Dec 2026): a tools/call answered 200 with
// "isError": true was metered SUCCESS. Kong 2.8.5 records ERROR (plugins #37).
section('2.7.0: an MCP tool that fails inside a 200 is ERROR', function () {
    const tFn = compile('aforo-tool-status');
    function t(body, extra) {
        return run(tFn, Object.assign({
            status: 200,
            respHeaders: { 'Content-Type': 'application/json' },
            respBody: body,
            vars: { 'aforo-mcp-call': 'send_sms' },
        }, extra || {}));
    }
    eq('tool: result.isError true is ERROR', t('{"jsonrpc":"2.0","id":5,"result":{"content":[{"type":"text","text":"tool failed"}],"isError":true}}'), 'ERROR');
    eq('tool: result.isError false keeps the HTTP outcome', t('{"jsonrpc":"2.0","id":5,"result":{"isError":false}}'), '');
    eq('tool: no isError keeps the HTTP outcome', t('{"jsonrpc":"2.0","id":5,"result":{"content":[]}}'), '');
    eq('tool: a JSON-RPC error is ERROR', t('{"jsonrpc":"2.0","id":5,"error":{"code":-32602,"message":"Invalid params"}}'), 'ERROR');
    eq('tool: error -32001 is TIMEOUT, as the MCP SDKs send', t('{"jsonrpc":"2.0","id":5,"error":{"code":-32001,"message":"Request timed out"}}'), 'TIMEOUT');
    eq('tool: an error with no code is ERROR', t('{"jsonrpc":"2.0","id":5,"error":"failed"}'), 'ERROR');
    eq('tool: not a tool call is never read', t('{"result":{"isError":true}}', { vars: { 'aforo-mcp-call': '' } }), '');
    eq('tool: a non-2xx answer keeps the HTTP outcome', t('{"result":{"isError":true}}', { status: 500 }), '');
    eq('tool: a 3xx answer keeps the HTTP outcome', t('{"result":{"isError":true}}', { status: 302 }), '');
    eq('tool: server-sent events are not read, so they still stream',
        t('data: {"result":{"isError":true}}', { respHeaders: { 'Content-Type': 'text/event-stream' } }), '');
    eq('tool: no Content-Type is not read', t('{"result":{"isError":true}}', { respHeaders: {} }), '');
    eq('tool: an answer of 1,000,000 bytes or more is not read',
        t('{"result":{"isError":true}}', { respHeaders: { 'Content-Type': 'application/json', 'Content-Length': '1000000' } }), '');
    eq('tool: a 999,999-byte answer is read',
        t('{"result":{"isError":true}}', { respHeaders: { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': '999999' } }), 'ERROR');
    eq('tool: an answer that is not JSON keeps the HTTP outcome', t('upstream said no'), '');
    eq('tool: a JSON array answer keeps the HTTP outcome', t('[{"result":{"isError":true}}]'), '');
    eq('tool: no response object', run(tFn, { noResponse: true, vars: { 'aforo-mcp-call': 'send_sms' } }), '');
});

// 2.7.0 (live run, 9 Dec 2026): a POST of "this is not json-rpc" to an
// MCP_SERVER product got 200 from the backend and no event. Kong 2.8.5 and
// MuleSoft refuse it with 400 and a JSON-RPC error.
section('2.7.0: a request that is not JSON-RPC 2.0 is refused with 400 (aforo-context)', function () {
    const gFn = compile('aforo-mcp-invalid', ctxSrc, NV);
    function g(body) { return run(gFn, { vars: body === undefined ? {} : { 'aforo-mcp-body': body } }); }
    [
        '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"send_sms"}}',
        '{"jsonrpc":"2.0","method":"notifications/initialized"}',
        '[{"jsonrpc":"2.0","id":1,"method":"tools/list"},{"jsonrpc":"2.0","method":"notifications/initialized"}]',
        '{"jsonrpc":"2.0","id":7,"result":{}}',
        '{"jsonrpc":"2.0","id":7,"error":{"code":-32601,"message":"no"}}',
        '  {"jsonrpc":"2.0","method":"ping"}\n',
    ].forEach(function (b) { eq('mcp request ok: ' + b.trim(), g(b), ''); });
    [undefined, '', '   ', 'this is not json-rpc', '{"jsonrpc":', '<xml/>'].forEach(function (b) {
        eq('mcp request -32700: ' + JSON.stringify(b), g(b), '-32700');
    });
    [
        '[]', '{}', '[[]]', '5', '"text"', 'null',
        '{"method":"tools/call"}',
        '{"jsonrpc":"1.0","method":"tools/call"}',
        '{"jsonrpc":2.0,"method":"tools/call"}',
        '{"jsonrpc":"2.0"}',
        '{"jsonrpc":"2.0","id":1}',
        '[{"jsonrpc":"2.0","method":"ping"},5]',
    ].forEach(function (b) { eq('mcp request -32600: ' + b, g(b), '-32600'); });

    const guard = ctxSrc.slice(ctxSrc.indexOf('<set-variable name="aforo-mcp-invalid"'));
    check('mcp request check: only on an MCP_SERVER product, only for POST',
        ctxSrc.indexOf('<when condition="@(Convert.ToString(context.Variables["aforo-product-type"]) == "MCP_SERVER" && context.Request.Method == "POST")">') !== -1
        && ctxSrc.indexOf('<when condition="@(Convert.ToString(context.Variables["aforo-product-type"]) == "MCP_SERVER"') < ctxSrc.indexOf('<set-variable name="aforo-mcp-invalid"'));
    check('mcp request check: comes after the body is captured',
        ctxSrc.indexOf('<set-variable name="aforo-mcp-body"') < ctxSrc.indexOf('<set-variable name="aforo-mcp-invalid"'));
    check('mcp request check: answers 400 with a JSON-RPC error and Parse error / Invalid Request',
        /<return-response>\s*<set-status code="400" reason="Bad Request" \/>/.test(guard)
        && guard.indexOf('<value>application/json</value>') !== -1
        && guard.indexOf('\\"error\\":{\\"code\\":" + c + ",\\"message\\":\\"" + (c == "-32700" ? "Parse error" : "Invalid Request")') !== -1);
});

section('2.7.0: the event takes the quantity and the tool outcome', function () {
    check('body: quantity from aforo-event-quantity',
        src.indexOf('new JProperty("quantity", JToken.Parse(Convert.ToString(context.Variables["aforo-event-quantity"])))') !== -1);
    check('body: no fixed quantity 1 left', src.indexOf('new JProperty("quantity", 1)') === -1);
    check('body: a tool outcome wins over the HTTP status outcome',
        /var outcome = Convert\.ToString\(context\.Variables\["aforo-tool-status"\]\);\s*if \(outcome\.Length == 0\) \{ outcome = \(string\)context\.Variables\.GetValueOrDefault\("aforo-execution-status", ""\); \}/.test(src));
    const gate = src.indexOf('<when condition="@(Convert.ToString(context.Variables["aforo-skip"]) != "true")">');
    check('both are set after aforo-mcp-call and before the gate',
        ['aforo-mcp-call', 'aforo-event-quantity', 'aforo-tool-status']
            .map(function (v) { return src.indexOf('<set-variable name="' + v + '"'); })
            .every(function (i, n, all) { return i !== -1 && (n === 0 || all[n - 1] < i) && i < gate; }));
});

// ── 2.8.0: LLM token usage (aforo-metering-sdks contract/LLM-USAGE-SPEC.md) ──
// RUNS "aforo-compound-llm-event" against tests/llm-fixtures/ (an identical
// copy of the SDK repo's contract/llm-fixtures) with Newtonsoft shims below.
section('2.8.0: LLM token usage in the compound fragment', function () {
    const crypto = require('crypto');
    const text = readPolicy('compound-metering-policy-fragment.xml');
    const FX = path.join(__dirname, 'llm-fixtures');
    const EXPECTED = JSON.parse(fs.readFileSync(path.join(FX, 'expected.json'), 'utf8'));
    const ORDER = ['INPUT', 'OUTPUT', 'CACHE_READ', 'CACHE_WRITE', 'REASONING'];
    const NAMES = { INPUT: 'Agent Input Tokens', OUTPUT: 'Agent Output Tokens', CACHE_READ: 'Agent Cache Read Tokens',
        CACHE_WRITE: 'Agent Cache Write Tokens', REASONING: 'Agent Reasoning Tokens' };
    const REQUEST_ID = '0f8fad5b-d9cb-469f-a165-70867728950e';

    function uuidV5(name) {
        const ns = Buffer.from('c8a3a2f44b8e5d399a6b0f6a3c1e7d52', 'hex');
        const h = crypto.createHash('sha1').update(Buffer.concat([ns, Buffer.from(name, 'utf8')])).digest();
        h[6] = (h[6] & 0x0f) | 0x50; h[8] = (h[8] & 0x3f) | 0x80;
        const x = h.subarray(0, 16).toString('hex');
        return x.slice(0, 8) + '-' + x.slice(8, 12) + '-' + x.slice(12, 16) + '-' + x.slice(16, 20) + '-' + x.slice(20);
    }

    // Newtonsoft JToken: SelectToken gives null when the path is missing and a
    // JValue (Type Null) for a JSON null; ToString(Formatting.None) is the
    // JSON text (a float keeps ".0"); Convert.ToString of a JValue is its value
    // ("" for null).
    function typeOf(v) {
        if (Array.isArray(v)) return 'Array';
        if (v === null) return 'Null';
        if (typeof v === 'object') return 'Object';
        if (typeof v === 'number') return Number.isInteger(v) ? 'Integer' : 'Float';
        return typeof v === 'string' ? 'String' : 'Boolean';
    }
    function tok(v) {
        if (v === undefined) return null;
        return {
            Type: typeOf(v),
            get First() { return Array.isArray(v) && v.length ? tok(v[0]) : null; },
            Children: function () { return Array.isArray(v) ? v.map(tok) : []; },
            SelectToken: function (p) {
                let cur = v;
                for (const k of p.split('.')) {
                    if (cur === null || typeof cur !== 'object' || Array.isArray(cur) || !Object.prototype.hasOwnProperty.call(cur, k)) return null;
                    cur = cur[k];
                }
                return tok(cur);
            },
            ToString: function () { return typeof v === 'number' && !Number.isInteger(v) ? String(v) : JSON.stringify(v); },
            toString: function () { return v === null ? '' : (typeof v === 'string' ? v : JSON.stringify(v)); },
        };
    }
    const JTokenType = { Array: 'Array', Object: 'Object', Integer: 'Integer', Float: 'Float', String: 'String', Null: 'Null' };
    const JTokenL = { Parse: function (s) { return tok(JSON.parse(s)); } };
    const withToString = function (o) { Object.defineProperty(o, 'ToString', { value: function () { return JSON.stringify(this); } }); return o; };
    const JObjectL = { Parse: function (s) { return withToString(JSON.parse(s)); } };
    const JArrayL = { Parse: function (s) {
        const a = withToString(JSON.parse(s));
        Object.defineProperty(a, 'Add', { value: function (x) { this.push(x); } });
        Object.defineProperty(a, 'Count', { get: function () { return this.length; } });
        return a;
    } };
    const ConvertL = Object.assign({}, Convert, {
        ToString: function (v) { return v === null || v === undefined ? '' : String(v); },
        FromBase64String: function (s) {
            const ns = Buffer.from(s, 'base64');
            return { Concat: function (b) { return { ToArray: function () { return Buffer.concat([ns, Buffer.from(b)]); } }; } };
        },
    });
    const SystemL = {
        Text: {
            Encoding: SystemShim.Text.Encoding,
            RegularExpressions: { Regex: { Match: function (s, re) {
                const m = new RegExp(re).exec(s);
                return { Success: !!m, Groups: m ? m.map(function (g) { return { Value: g === undefined ? '' : g }; }) : [] };
            } } },
        },
        Security: { Cryptography: { SHA1: { Create: function () {
            return { ComputeHash: function (b) { return crypto.createHash('sha1').update(b).digest(); } };
        } } } },
    };
    const Newtonsoft = { Json: { Formatting: { None: 0 } } };
    const DateTimeL = { UtcNow: { ToString: function (f) { return f === 'o' ? '2026-12-11T10:15:00.0000000Z' : ''; } } };

    let body = toJs(variableExpression('aforo-compound-llm-event', text));
    ['=>', '(string)', '(int)', ' is ', ' as ', 'new ', '?.', '??', '$"'].forEach(function (token) {
        check('aforo-compound-llm-event stays inside the runnable C# subset (no "' + token.trim() + '")',
            body.replace(/\/\/.*$/gm, '').replace(/"(\\.|[^"\\])*"/g, '""').indexOf(token) === -1);
    });
    const fn = new Function('context', 'Convert', 'System', 'JToken', 'JTokenType', 'JObject', 'JArray', 'Newtonsoft', 'DateTime', body);
    // The backend stands in for a provider: its response ids are trusted
    // through the operator's list (spec section 5).
    const BACKEND = 'llm.upstream.test';
    const VARS = { 'aforo-compound-llm': 'true', 'aforo-compound-enabled': 'true', 'aforo-compound-streaming': '',
        'aforo-compound-customer': 'cust_42', 'aforo-compound-deliverable': 'true', 'aforo-compound-llm-trusted-hosts': BACKEND };
    function run(respBody, o) {
        o = o || {};
        const ctx = makeContext({ vars: Object.assign({}, VARS, o.vars || {}), respBody: respBody, status: o.status, method: o.method || 'POST',
            respHeaders: o.respHeaders || { 'Content-Type': 'application/json' } });
        ctx.RequestId = { ToString: function () { return REQUEST_ID; } };
        // In the outbound section context.Request.Url is the backend URL.
        ctx.Request.Url.Host = o.host === undefined ? BACKEND : o.host;
        const out = fn(ctx, ConvertL, SystemL, JTokenL, JTokenType, JObjectL, JArrayL, Newtonsoft, DateTimeL);
        return out === '' ? '' : JSON.parse(out);
    }
    const fx = function (n) { return fs.readFileSync(path.join(FX, n), 'utf8'); };

    Object.keys(EXPECTED).filter(function (n) { return n.endsWith('.json') && n !== 'expected.json'; }).forEach(function (n) {
        const exp = EXPECTED[n];
        const ev = run(fx(n));
        check(n + ': an event', ev !== '');
        if (ev === '') return;
        const want = ORDER.filter(function (t) { return exp.tokens[t] > 0; })
            .map(function (t) { return { metricName: NAMES[t], quantity: exp.tokens[t], unit: 'tokens', tokenType: t }; });
        eq(n + ': disjoint measurements in spec order', JSON.stringify(ev.measurements), JSON.stringify(want));
        eq(n + ': correlationId = v5(provider:responseId)', ev.correlationId, uuidV5(exp.provider + ':' + exp.responseId));
        eq(n + ': model, provider, customer', [ev.model, ev.provider, ev.customerId].join('|'), [exp.model, exp.provider, 'cust_42'].join('|'));
        const md = { llm_api: exp.api, response_id: exp.responseId, stream: n === 'gemini-stream-array.json' };
        if (exp.serviceTier) md.service_tier = exp.serviceTier;
        eq(n + ': only the spec\'s metadata keys', JSON.stringify(ev.metadata), JSON.stringify(md));
        eq(n + ': productType API by default (the ingestor refuses an event without one)', ev.productType, 'API');
        eq(n + ': occurredAt ISO-8601', ev.occurredAt, '2026-12-11T10:15:00.0000000Z');
    });
    eq('the spec\'s test vector (openai)', run(fx('openai-chat.json')).correlationId, '55a1e42a-3d95-5321-bd4c-9f9fcb9c6208');
    eq('the spec\'s test vector (anthropic)', run(fx('anthropic-messages.json')).correlationId, 'f3a8fb4e-c7c7-57a5-92df-909874309484');
    eq('the spec\'s test vector (google)', run(fx('gemini-generate.json')).correlationId, '2bc8dc11-8970-5d68-9d0b-f09bf4d6600d');

    // Gates: off unless asked for, and only where the compound event would be sent.
    const chat = fx('openai-chat.json');
    eq('aforo-compound-llm unset: nothing', run(chat, { vars: { 'aforo-compound-llm': undefined } }), '');
    eq('aforo-compound-llm "false": nothing', run(chat, { vars: { 'aforo-compound-llm': 'false' } }), '');
    eq('fragment not enabled: nothing', run(chat, { vars: { 'aforo-compound-enabled': 'false' } }), '');
    eq('a stream (body not read): nothing', run(chat, { vars: { 'aforo-compound-streaming': 'text/event-stream' } }), '');
    eq('OPTIONS: nothing', run(chat, { method: 'OPTIONS' }), '');
    eq('no customer: nothing', run(chat, { vars: { 'aforo-compound-customer': '' } }), '');
    eq('nowhere to deliver: nothing', run(chat, { vars: { 'aforo-compound-deliverable': 'false' } }), '');
    [301, 400, 429, 500].forEach(function (s) { eq('status ' + s + ': nothing', run(chat, { status: s }), ''); });
    eq('not JSON: nothing', run('<html>'), '');
    eq('a JSON-RPC answer: nothing', run('{"jsonrpc":"2.0","id":1,"result":{}}'), '');
    eq('an OpenAI error body: nothing', run('{"error":{"message":"bad"}}'), '');
    eq('usage null: nothing', run('{"object":"chat.completion","usage":null}'), '');
    eq('all counts zero: nothing', run('{"object":"chat.completion","usage":{"prompt_tokens":0,"completion_tokens":0}}'), '');
    eq('a JSON array that is not Gemini: nothing', run('[{"a":1},{"b":2}]'), '');
    eq('an empty array: nothing', run('[]'), '');

    // The mapping's edges, as in the SDKs.
    const odd = run(JSON.stringify({ id: 'chatcmpl-x', object: 'chat.completion', model: 'gpt-4.1', usage: {
        prompt_tokens: 10, completion_tokens: 5.9, prompt_tokens_details: { cached_tokens: 12, cache_write_tokens: null },
        completion_tokens_details: { reasoning_tokens: '2' } } }));
    eq('cached above prompt: INPUT 0, CACHE_READ kept; 5.9 rounds down; "2" reads 2',
        JSON.stringify(odd.measurements.map(function (m) { return m.tokenType + '=' + m.quantity; })), '["OUTPUT=3","CACHE_READ=12","REASONING=2"]');
    eq('negative and text counts read 0', run('{"object":"chat.completion","usage":{"prompt_tokens":-4,"completion_tokens":"x"}}'), '');
    // Newtonsoft reads 1e3 as the Float 1000.0 ("1000.0"): 1000, as the SDKs.
    const exp3 = run('{"object":"chat.completion","usage":{"prompt_tokens":-4,"prompt_tokens_details":{"cached_tokens":1e3}}}');
    eq('an exponent count is read; INPUT floors at 0', JSON.stringify(exp3.measurements.map(function (m) { return m.tokenType + '=' + m.quantity; })), '["CACHE_READ=1000"]');
    const noId = run('{"object":"chat.completion","model":null,"usage":{"prompt_tokens":3}}');
    eq('no response id: correlationId = context.RequestId (Rule 21)', noId.correlationId, REQUEST_ID);
    eq('model null: no model, no response_id', [noId.model, noId.metadata.response_id].join('|'), '|');
    const long = run(JSON.stringify({ id: 'r'.repeat(140), object: 'response', model: 'm'.repeat(140), usage: { input_tokens: 1 } }));
    eq('model and response id cut to 128', [long.model.length, long.metadata.response_id.length].join(','), '128,128');
    eq('the id is hashed whole before the cut', long.correlationId, uuidV5('openai:' + 'r'.repeat(140)));

    // Settings.
    const hdr = run(chat, { respHeaders: { 'Content-Type': 'application/json', 'X-Aforo-Model-Provider': ' azure-openai ' } });
    eq('provider from x-aforo-model-provider', hdr.provider, 'azure-openai');
    eq('the correlation id keeps the API provider (dedupes with the SDK wrapper)', hdr.correlationId, '55a1e42a-3d95-5321-bd4c-9f9fcb9c6208');
    const names = run(chat, { vars: { 'aforo-compound-llm-metrics': 'INPUT=LLM In; output = LLM Out ;BOGUS=x;CACHE_READ=;=y' } });
    eq('aforo-compound-llm-metrics overrides named types only',
        JSON.stringify(names.measurements.map(function (m) { return m.metricName; })), '["LLM In","LLM Out","Agent Cache Read Tokens","Agent Reasoning Tokens"]');
    eq('aforo-compound-llm-product-type, trimmed and upper-cased', run(chat, { vars: { 'aforo-compound-llm-product-type': ' api ' } }).productType, 'API');
    eq('aforo-compound-llm-product-type none: the default, API', run(chat, { vars: { 'aforo-compound-llm-product-type': 'none' } }).productType, 'API');

    // Spec section 5: only the providers' own response ids key the event.
    // An OpenAI-compatible server may reuse ids (old Ollama: chatcmpl-0..998)
    // and the ingestor would drop a later call as a duplicate.
    const untrusted = { 'aforo-compound-llm-trusted-hosts': undefined };
    const un = run(chat, { host: 'localhost', vars: untrusted });
    eq('untrusted backend: correlationId = context.RequestId', un.correlationId, REQUEST_ID);
    eq('untrusted backend: the response id is still sent', un.metadata.response_id, 'chatcmpl-AFX1fixture0001');
    eq('the operator\'s list is not the default', run(chat, { vars: untrusted }).correlationId, REQUEST_ID);
    ['api.openai.com', 'API.OpenAI.com', 'myres.openai.azure.com', 'a.b.openai.azure.com', 'x.cognitiveservices.azure.com',
        'api.anthropic.com', 'generativelanguage.googleapis.com', 'aiplatform.googleapis.com', 'us-central1-aiplatform.googleapis.com'].forEach(function (h) {
        eq(h + ': a provider\'s own host is trusted', run(chat, { host: h, vars: untrusted }).correlationId, '55a1e42a-3d95-5321-bd4c-9f9fcb9c6208');
    });
    ['openai.azure.com', 'evilopenai.azure.com', 'api.openai.com.evil.test', '-aiplatform.googleapis.com', '127.0.0.1'].forEach(function (h) {
        eq(h + ': not trusted', run(chat, { host: h, vars: untrusted }).correlationId, REQUEST_ID);
    });
    eq('the operator\'s list: comma-separated, any case',
        run(chat, { host: 'ollama.internal', vars: { 'aforo-compound-llm-trusted-hosts': ' other.test , Ollama.Internal ' } }).correlationId,
        '55a1e42a-3d95-5321-bd4c-9f9fcb9c6208');
    eq('*.suffix: one or more labels before it', [run(chat, { host: 'llm.corp.test', vars: { 'aforo-compound-llm-trusted-hosts': '*.corp.test' } }).correlationId,
        run(chat, { host: 'corp.test', vars: { 'aforo-compound-llm-trusted-hosts': '*.corp.test' } }).correlationId].join(','),
        '55a1e42a-3d95-5321-bd4c-9f9fcb9c6208,' + REQUEST_ID);
    eq('"*" alone matches nothing', run(chat, { host: 'anything.test', vars: { 'aforo-compound-llm-trusted-hosts': '*' } }).correlationId, REQUEST_ID);

    // Spec section 3, "Recognising an LLM answer (gateways)": the provider's
    // own markers, else nothing.
    eq('a ticketing API\'s {"type":"message"} with usage: nothing',
        run('{"type":"message","id":"tkt_1","usage":{"input_tokens":4,"output_tokens":2}}'), '');
    eq('Chat-shaped but without object chat.completion: nothing',
        run('{"id":"x","choices":[],"usage":{"prompt_tokens":5,"completion_tokens":3}}'), '');
    eq('Anthropic with role assistant: read',
        JSON.stringify(run('{"type":"message","role":"assistant","id":"msg_r","usage":{"input_tokens":4,"output_tokens":2}}').measurements.map(function (m) { return m.quantity; })),
        '[4,2]');

    // Spec section 3, "Not yet answered": a background Responses answer
    // still queued or in progress sends nothing, whatever it carries.
    ['queued', 'in_progress'].forEach(function (st) {
        eq('Responses ' + st + ': nothing',
            run(JSON.stringify({ id: 'resp_bg', object: 'response', status: st, model: 'o4-mini', usage: { input_tokens: 12, output_tokens: 3 } })), '');
    });
    eq('Responses completed: read', run(JSON.stringify({ id: 'resp_bg', object: 'response', status: 'completed', model: 'o4-mini',
        usage: { input_tokens: 12, output_tokens: 3 } })).measurements.length, 2);

    // Wiring.
    const code = codeOf(text);
    const at = function (s) { return code.indexOf(s); };
    check('llm event is set after the gates it reads, before the main choose',
        at('<set-variable name="aforo-compound-deliverable"') < at('<set-variable name="aforo-compound-llm-event"')
        && at('<set-variable name="aforo-compound-llm-event"') < at('<choose>'));
    check('measurements: an LLM answer skips the extraction paths',
        code.indexOf('if (context.Variables.GetValueOrDefault<string>("aforo-compound-llm-event", "").Length > 0) { return "llm"; }') !== -1);
    check('event: an LLM answer is the event',
        /var llm = context\.Variables\.GetValueOrDefault<string>\("aforo-compound-llm-event", ""\);\s*if \(llm\.Length > 0\) \{ return llm; \}/.test(code));
    check('no prompt or completion text read: no choices / content / candidates text fields',
        !/SelectToken\("(choices|content|output|candidates|text)/.test(variableExpression('aforo-compound-llm-event', text)));
});

console.log('\nAzure APIM policy tests: ' + passed + ' passed, ' + failed + ' failed');
process.exit(failed === 0 ? 0 : 1);
