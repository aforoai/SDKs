/**
 * Tests for the product check (AFORO_PRODUCT_ID) and agent client secrets
 * in key-authorizer.js, against a local stand-in for Aforo's
 * POST /api/v1/customer-keys/introspect and a stubbed JWKS.
 * Run with: node tests/key-authorizer-product.test.js  (npm test runs it).
 */
'use strict';

const http = require('http');
const crypto = require('crypto');

process.env.AFORO_TENANT_KEY = 'sk_live_tenant_test_key';
process.env.AFORO_PRODUCT_ID = 'prod-sms';
process.env.AFORO_TENANT_ID = 'tenant-42';
process.env.AFORO_JWT_AUDIENCE = 'https://api.aforo.ai';
process.env.AFORO_JWKS_URL = 'https://jwks.test/.well-known/jwks.json';
process.env.CACHE_TTL_MS = '60000';
delete process.env.AFORO_ROUTE_SCOPES;

const ARN = 'arn:aws:execute-api:us-east-1:123456789012:abc123/test/POST/sms/send';
const MINE = 'sk_live_' + '1'.repeat(32);
const OTHER = 'sk_live_' + '2'.repeat(32);
const NONE = 'sk_live_' + '3'.repeat(32);
const OLD_ANSWER = 'sk_live_' + '4'.repeat(32);
const SECRET = 'ab'.repeat(24);
const SECRET_OTHER = 'cd'.repeat(24);

const answers = {
    [MINE]: { productIds: ['prod-sms', 'prod-other'], productType: 'API' },
    [OTHER]: { productIds: ['prod-other'], productType: 'API' },
    [NONE]: { productIds: [], productType: 'API' },
    [OLD_ANSWER]: {},
    [SECRET]: { productIds: ['prod-sms'], productType: 'AI_AGENT', agentId: 'agent-7' },
    [SECRET_OTHER]: { productIds: ['prod-mcp'], productType: 'MCP_SERVER', agentId: 'agent-8' },
};
const introspected = [];
const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
        const { key } = JSON.parse(body);
        introspected.push(key);
        const a = answers[key];
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(a ? { active: true, customerId: 'cust-1', keyId: 'key-1',
            subscriptionId: 'sub-1', subscriptionIds: ['sub-1'], scopes: [], ...a } : { active: false }));
    });
});

// JWKS stub for the token cases.
const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'aforo-v1', use: 'sig', alg: 'RS256' };
global.fetch = async () => ({ ok: true, status: 200, json: async () => ({ keys: [jwk] }) });
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
function token(over = {}) {
    const now = Math.floor(Date.now() / 1000);
    const h = b64({ alg: 'RS256', kid: 'aforo-v1', typ: 'JWT' });
    const p = b64({ sub: 'cust-1', iss: 'https://auth.aforo.ai', aud: 'https://api.aforo.ai', iat: now,
        exp: now + 900, jti: crypto.randomUUID(), tenant_id: 'tenant-42', customer_id: 'cust-1',
        subscription_ids: ['sub-1'], agent_id: 'agent-9', ...over });
    const s = crypto.sign('RSA-SHA256', Buffer.from(`${h}.${p}`), privateKey).toString('base64url');
    return `${h}.${p}.${s}`;
}

let passed = 0;
let failed = 0;
function assert(c, msg) { if (c) { passed++; console.log('  PASS: ' + msg); } else { failed++; console.error('  FAIL: ' + msg); } }
function assertEquals(a, e, msg) {
    assert(a === e, a === e ? msg : `${msg} — expected ${JSON.stringify(e)}, got ${JSON.stringify(a)}`);
}
async function rejects(p) { try { await p; return null; } catch (e) { return e.message; } }
const effect = (p) => p.policyDocument.Statement[0].Effect;

async function run() {
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    process.env.AFORO_INTROSPECT_URL = `http://127.0.0.1:${server.address().port}/api/v1/customer-keys/introspect`;
    const auth = require('../key-authorizer');
    const warnings = [];
    const origWarn = console.warn;
    console.warn = (...a) => warnings.push(a.join(' '));

    try {
        console.log('\nAWS Lambda Aforo key authorizer — product check and agent client secrets (2.9.0)\n');

        console.log('Test P1: a key for this product → Allow');
        const p1 = await auth.handler({ authorizationToken: `Bearer ${MINE}`, methodArn: ARN });
        assertEquals(effect(p1), 'Allow', 'Allow');
        assertEquals(p1.context.customerId, 'cust-1', 'context.customerId');
        assertEquals(p1.context.agentId, '', 'a customer key names no agent');

        console.log('\nTest P2: a live key for another product → Deny (403)');
        const p2 = await auth.handler({ authorizationToken: `Bearer ${OTHER}`, methodArn: ARN });
        assertEquals(effect(p2), 'Deny', 'Deny');
        assertEquals(p2.policyDocument.Statement[0].Resource, ARN, 'only the called method');
        assertEquals(p2.context.error, 'PRODUCT_NOT_SUBSCRIBED', 'context.error says why');
        assert(warnings.some((w) => w.includes('PRODUCT_NOT_SUBSCRIBED')), 'the refusal is logged');

        console.log('\nTest P3: productIds [] or missing → Deny');
        assertEquals(effect(await auth.handler({ authorizationToken: `Bearer ${NONE}`, methodArn: ARN })),
            'Deny', 'a key bound to no product');
        assertEquals(effect(await auth.handler({ authorizationToken: `Bearer ${OLD_ANSWER}`, methodArn: ARN })),
            'Deny', 'an answer without productIds (older Aforo) fails closed');

        console.log('\nTest P4: the product is checked on every call, cached answers included');
        const before = introspected.length;
        assertEquals(effect(await auth.handler({ authorizationToken: `Bearer ${OTHER}`, methodArn: ARN })),
            'Deny', 'still denied from the cache');
        assertEquals(introspected.length, before, 'no second introspection');

        console.log('\nTest S1: an agent client secret is introspected; its agent goes into the context');
        assertEquals(auth.extractKey(`Bearer ${SECRET}`), SECRET, '48 lowercase hex is accepted');
        assertEquals(auth.extractKey(`Bearer ${SECRET.toUpperCase()}`), null, 'upper case is not a client secret');
        assertEquals(auth.extractKey(`Bearer ${SECRET.slice(1)}`), null, '47 characters are not a client secret');
        const s1 = await auth.handler({ authorizationToken: `Bearer ${SECRET}`, methodArn: ARN });
        assertEquals(effect(s1), 'Allow', 'Allow');
        assertEquals(s1.context.agentId, 'agent-7', 'context.agentId from the introspection answer');
        assertEquals(s1.context.productType, 'AI_AGENT', 'context.productType');
        assert(introspected.includes(SECRET), 'the secret was introspected');

        console.log('\nTest S2: a client secret for another product → Deny');
        const s2 = await auth.handler({ authorizationToken: `Bearer ${SECRET_OTHER}`, methodArn: ARN });
        assertEquals(effect(s2), 'Deny', 'Deny');
        assertEquals(s2.context.error, 'PRODUCT_NOT_SUBSCRIBED', 'context.error');

        console.log('\nTest J1: a token with product_ids is checked');
        const j1 = await auth.handler({ authorizationToken: `Bearer ${token({ product_ids: ['prod-sms'] })}`, methodArn: ARN });
        assertEquals(effect(j1), 'Allow', 'product_ids names this product → Allow');
        const j2 = await auth.handler({ authorizationToken: `Bearer ${token({ product_ids: ['prod-mcp'] })}`, methodArn: ARN });
        assertEquals(effect(j2), 'Deny', 'product_ids names another product → Deny');
        assertEquals(j2.context.error, 'PRODUCT_NOT_SUBSCRIBED', 'context.error');

        console.log('\nTest J2: a token without product_ids is still accepted, with one warning per container');
        const warnedBefore = warnings.filter((w) => w.includes('product_ids')).length;
        const j3 = await auth.handler({ authorizationToken: `Bearer ${token()}`, methodArn: ARN });
        await auth.handler({ authorizationToken: `Bearer ${token()}`, methodArn: ARN });
        assertEquals(effect(j3), 'Allow', 'Allow');
        assertEquals(j3.context.agentId, 'agent-9', 'agent from the token');
        assertEquals(warnings.filter((w) => w.includes('product_ids')).length - warnedBefore, 1, 'warned once');

        console.log('\nTest K1: no key material in the logs');
        assert(!warnings.join('\n').includes('sk_live_') && !warnings.join('\n').includes(SECRET),
            'neither a key nor a secret is logged');

        console.log('\nTest U1: an inactive credential is still 401, product check or not');
        assertEquals(await rejects(auth.handler({ authorizationToken: `Bearer ${'ef'.repeat(24)}`, methodArn: ARN })),
            'Unauthorized', 'unknown client secret → Unauthorized');
    } finally {
        console.warn = origWarn;
    }

    console.log('\nTest N1: AFORO_PRODUCT_ID unset → no product check (as before 2.9.0)');
    delete require.cache[require.resolve('../key-authorizer')];
    delete process.env.AFORO_PRODUCT_ID;
    const open = require('../key-authorizer');
    assertEquals(effect(await open.handler({ authorizationToken: `Bearer ${OTHER}`, methodArn: ARN })),
        'Allow', 'a key for another product is allowed when no product is set');
}

run().catch((err) => { failed++; console.error('  FAIL: tests threw', err); })
    .finally(() => {
        server.close();
        console.log('\n── Results: ' + passed + ' passed, ' + failed + ' failed ──\n');
        process.exit(failed > 0 ? 1 : 0);
    });
