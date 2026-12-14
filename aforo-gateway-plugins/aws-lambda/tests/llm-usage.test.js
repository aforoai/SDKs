/**
 * LLM token usage (2.10.0): llm-usage.js, the proxy's LLM routes and
 * aforo-metering's compound events.
 * Run with: node tests/llm-usage.test.js
 *
 * Test data: tests/llm-fixtures/ — an identical copy of aforo-metering-sdks
 * contract/llm-fixtures (provider responses constructed from the providers'
 * documented formats; no real provider is called). expected.json holds the
 * counts every implementation must produce.
 *
 * A local HTTP server plays the upstream (serving the fixtures, whole, cut
 * by a stall or by a dropped connection) and another plays the ingestor
 * (/v1/ingest/batch and /api/v1/ingest/compound/batch, with scripted
 * per-event results).
 */
'use strict';

const fs = require('fs');
const path = require('path');
const http = require('http');
const zlib = require('zlib');
const { spawn, spawnSync } = require('child_process');

const FIXTURES = path.join(__dirname, 'llm-fixtures');
const EXPECTED = JSON.parse(fs.readFileSync(path.join(FIXTURES, 'expected.json'), 'utf8'));
const fixture = (name) => fs.readFileSync(path.join(FIXTURES, name), 'utf8');
const contentTypeOf = (name) => (name.endsWith('.sse') ? 'text/event-stream; charset=utf-8' : 'application/json');

let passed = 0;
let failed = 0;
function assert(c, msg) { if (c) { passed++; console.log('  PASS: ' + msg); } else { failed++; console.error('  FAIL: ' + msg); } }
function assertEquals(a, e, msg) {
    const ok = JSON.stringify(a) === JSON.stringify(e);
    assert(ok, ok ? msg : `${msg} — expected ${JSON.stringify(e)}, got ${JSON.stringify(a)}`);
}
const ceil4 = (s) => Math.ceil([...s].length / 4);

// ── Upstream ──
// /v1/fx/<file>, /other/fx/<file>: the fixture, whole.
// /v1/stall/<file>: the stream up to its usage report, then nothing (the proxy times out).
// /v1/cut/<file>: the same, then the connection is dropped.
const CUT_BEFORE = {
    'openai-chat-stream.sse': '"choices":[],"usage"',
    'openai-responses-stream.sse': 'event: response.completed',
    'anthropic-messages-stream.sse': 'event: message_delta',
};
function partOf(name) {
    const text = fixture(name);
    let at;
    if (name === 'gemini-stream-array.json') {
        // Inside the last array element: three whole chunks arrived.
        at = text.lastIndexOf('"candidates"');
    } else {
        at = text.indexOf(CUT_BEFORE[name]);
        if (name === 'openai-chat-stream.sse') at = text.lastIndexOf('data:', at);
    }
    if (!(at > 0)) throw new Error(`no cut point in ${name}`);
    return text.slice(0, at);
}
const cleanEnv = { PATH: process.env.PATH };
const upstreamSeen = [];
const upstream = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
        upstreamSeen.push({ url: req.url, body });
        const m = /^\/base\/(v1|other|v1beta)\/(fx|stall|cut)\/([^?]+)/.exec(req.url);
        if (m) {
            const name = m[3];
            res.writeHead(200, { 'content-type': contentTypeOf(name), 'x-aforo-session-id': 'conv-llm' });
            if (m[2] === 'fx') return res.end(fixture(name));
            res.write(partOf(name));
            if (m[2] === 'cut') setTimeout(() => res.socket.destroy(), 30);
            return undefined; // stall: never ends
        }
        if (req.url.startsWith('/base/v1beta/models/gemini-2.5-flash:streamGenerateContent')) {
            // modelVersion removed: the model comes from the request path.
            const arr = JSON.parse(fixture('gemini-stream-array.json')).map((c) => { const o = { ...c }; delete o.modelVersion; return o; });
            res.writeHead(200, { 'content-type': 'application/json' });
            return res.end(JSON.stringify(arr));
        }
        if (req.url.startsWith('/base/v1/hdr-json')) {
            res.writeHead(200, { 'content-type': 'application/json', 'x-aforo-input-tokens': '7', 'x-aforo-model-provider': 'azure-openai' });
            return res.end(fixture('openai-chat.json'));
        }
        if (req.url.startsWith('/base/v1/hdr')) {
            res.writeHead(200, {
                'content-type': 'text/plain', 'x-aforo-input-tokens': '100', 'x-aforo-output-tokens': ' 20 ',
                'x-aforo-cache-read-tokens': '5', 'x-aforo-reasoning-tokens': 'abc', 'x-aforo-cache-write-tokens': '-3',
                'x-aforo-model': 'm-x', 'x-aforo-model-provider': 'acme',
            });
            return res.end('plain text answer');
        }
        if (req.url.startsWith('/base/v1/error')) {
            res.writeHead(429, { 'content-type': 'application/json' });
            return res.end(JSON.stringify({ error: { message: 'rate limited' }, usage: { prompt_tokens: 5 } }));
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { content: [] } }));
    });
});

// ── Ingestor ──
const ingest = { batch: [], compound: [], compoundScript: [], keys: [] };
const ingestor = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
        ingest.keys.push(req.headers['x-api-key']);
        const parsed = JSON.parse(body);
        if (req.url === '/api/v1/ingest/compound/batch') {
            ingest.compound.push(parsed);
            const step = ingest.compoundScript.length ? ingest.compoundScript.shift() : null;
            const out = step ? step(parsed.events) : {
                status: 202,
                body: { success: true, data: { results: parsed.events.map((e) => ({ correlationId: e.correlationId, success: true, retryable: false })) } },
            };
            res.writeHead(out.status, { 'content-type': 'application/json' });
            return res.end(JSON.stringify(out.body));
        }
        ingest.batch.push(parsed);
        res.writeHead(202, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ success: true, data: { accepted: parsed.events.length } }));
    });
});

function proxyEvent(p, over = {}) {
    return {
        resource: '/{proxy+}',
        path: p,
        httpMethod: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer SECRET-TOKEN' },
        multiValueHeaders: null,
        queryStringParameters: null,
        multiValueQueryStringParameters: null,
        requestContext: {
            requestId: `req-${p}`, stage: 'prod', resourcePath: '/{proxy+}', httpMethod: 'POST', apiId: 'api-llm',
            authorizer: { customerId: 'cust-42', keyId: 'key-1', subscriptionId: 'sub-1', agentId: '' },
        },
        body: JSON.stringify({ model: 'gpt-4.1', stream: true, messages: [{ role: 'user', content: 'Why is the sky blue? SECRET-PROMPT' }] }),
        isBase64Encoded: false,
        ...over,
    };
}

async function capture(fn) {
    const lines = [];
    const out = process.stdout.write.bind(process.stdout);
    const log = console.log;
    const logs = [];
    process.stdout.write = (chunk) => { lines.push(String(chunk)); return true; };
    console.log = (...a) => { logs.push(a.join(' ')); };
    try {
        const result = await fn();
        return { result, lines, logs };
    } finally {
        process.stdout.write = out;
        console.log = log;
    }
}

async function viaProxy(proxy, p, over) {
    const { result, lines } = await capture(() => proxy.handler(proxyEvent(p, over)));
    const recLine = lines.find((l) => l.includes('"aforoUsage":1'));
    return { response: result, line: recLine, record: recLine ? JSON.parse(recLine) : null };
}

function awslogs(records, idBase = 'ev') {
    const logData = {
        messageType: 'DATA_MESSAGE', logGroup: '/aws/lambda/aforo-metering-proxy',
        logEvents: records.map((r, i) => ({ id: `${idBase}-${i}`, timestamp: 1765440000000 + i, message: JSON.stringify(r) })),
    };
    return { awslogs: { data: zlib.gzipSync(Buffer.from(JSON.stringify(logData))).toString('base64') } };
}

async function runHandler(index, records, remainingMs = 20000) {
    let error = null;
    const { result, logs } = await capture(async () => {
        try { return await index.handler(awslogs(records), { getRemainingTimeInMillis: () => remainingMs }); } catch (err) { error = err; return null; }
    });
    return { result, logs, error };
}

async function run() {
    await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
    await new Promise((r) => ingestor.listen(0, '127.0.0.1', r));
    process.env.UPSTREAM_URL = `http://127.0.0.1:${upstream.address().port}/base/`;
    process.env.UPSTREAM_TIMEOUT_MS = '600';
    process.env.LLM_USAGE_ENABLED = 'true';
    process.env.LLM_USAGE_PATHS = '/v1/, /v1beta/';
    // The local upstream stands in for a provider: its response ids are
    // trusted through the operator's list (spec section 5).
    process.env.LLM_TRUSTED_RESPONSE_ID_HOSTS = 'llm.example.test, 127.0.0.1';
    process.env.AFORO_ENDPOINT = `http://127.0.0.1:${ingestor.address().port}/v1/ingest/batch`;
    process.env.AFORO_API_KEY = 'key_test';
    process.env.PRODUCT_TYPE = 'AI_AGENT';
    process.env.DEFAULT_METRIC = 'Agent Calls';
    delete process.env.LLM_PRODUCT_TYPE;
    delete process.env.LLM_TOKEN_METRICS;

    const L = require('../llm-usage');
    const proxy = require('../metering-proxy');
    const index = require('../index');
    console.log('\nAWS Lambda — LLM token usage (2.10.0)\n');

    console.log('Every fixture gives the counts in expected.json');
    for (const [name, exp] of Object.entries(EXPECTED)) {
        if (name.startsWith('$')) continue;
        const r = L.parseLlmUsage({ status: 200, headers: { 'content-type': contentTypeOf(name) }, body: fs.readFileSync(path.join(FIXTURES, name)),
            responseIdTrusted: true });
        assert(r !== null, `${name}: read`);
        if (!r) continue;
        const tokens = { ...exp.tokens };
        if (exp.estimatedOutput !== undefined) tokens.OUTPUT = exp.estimatedOutput;
        assertEquals(r.tokens, Object.fromEntries(L.TOKEN_TYPES.filter((t) => tokens[t] > 0).map((t) => [t, tokens[t]])), `${name}: disjoint counts`);
        assertEquals(Object.keys(r.tokens), L.TOKEN_TYPES.filter((t) => r.tokens[t] !== undefined), `${name}: types in spec order`);
        assertEquals([r.api, r.provider, r.model, r.responseId], [exp.api, exp.provider, exp.model, exp.responseId], `${name}: api, provider, model, response id`);
        if (exp.serviceTier) assertEquals(r.serviceTier, exp.serviceTier, `${name}: service tier`);
        assertEquals(r.stream, name.endsWith('.sse') || name === 'gemini-stream-array.json', `${name}: stream flag`);
        assertEquals(r.estimated ? r.estimated.reason : undefined, exp.estimatedReason, `${name}: estimated reason`);
        assertEquals(r.correlationId, L.uuidV5(`${exp.provider}:${exp.responseId}`), `${name}: correlation id = v5(provider:responseId)`);
    }

    console.log('\nCorrelation ids: the spec\'s test vectors, the same in both modules');
    for (const [name, id] of [
        ['openai:chatcmpl-AFX1fixture0001', '55a1e42a-3d95-5321-bd4c-9f9fcb9c6208'],
        ['anthropic:msg_fixture0004', 'f3a8fb4e-c7c7-57a5-92df-909874309484'],
        ['google:gemfixture0006', '2bc8dc11-8970-5d68-9d0b-f09bf4d6600d'],
    ]) {
        assertEquals(L.uuidV5(name), id, `llm-usage.js: ${name}`);
        assertEquals(index.uuidV5(name), id, `index.js: ${name}`);
    }

    console.log('\nNo token is counted twice');
    {
        const chat = JSON.parse(fixture('openai-chat-cache-write.json')).usage;
        const r = L.parseLlmUsage({ status: 200, headers: { 'content-type': 'application/json' }, body: fixture('openai-chat-cache-write.json') });
        const sum = Object.values(r.tokens).reduce((a, b) => a + b, 0);
        assertEquals(sum, chat.prompt_tokens + chat.completion_tokens, 'OpenAI: the types add up to prompt + completion');
        const g = JSON.parse(fixture('gemini-generate.json')).usageMetadata;
        const rg = L.parseLlmUsage({ status: 200, headers: { 'content-type': 'application/json' }, body: fixture('gemini-generate.json') });
        assertEquals(Object.values(rg.tokens).reduce((a, b) => a + b, 0), g.totalTokenCount, 'Gemini: the types add up to totalTokenCount');
        const a = JSON.parse(fixture('anthropic-messages-thinking.json')).usage;
        const ra = L.parseLlmUsage({ status: 200, headers: { 'content-type': 'application/json' }, body: fixture('anthropic-messages-thinking.json') });
        assertEquals(ra.tokens.OUTPUT + ra.tokens.REASONING, a.output_tokens, 'Anthropic: OUTPUT + REASONING = output_tokens');
    }

    console.log('\nEdge cases of the mapping');
    {
        const warnings = [];
        const body = JSON.stringify({ id: 'chatcmpl-x', object: 'chat.completion', model: 'gpt-4.1', usage: {
            prompt_tokens: 10, completion_tokens: 5.9, prompt_tokens_details: { cached_tokens: 12 },
            completion_tokens_details: { reasoning_tokens: '2' } } });
        const r = L.parseLlmUsage({ status: 200, headers: { 'content-type': 'application/json' }, body }, { warn: (m) => warnings.push(m) });
        assertEquals(r.tokens, { OUTPUT: 3, CACHE_READ: 12, REASONING: 2 }, 'cached above prompt: INPUT 0, CACHE_READ kept; 5.9 floors to 5; "2" reads as 2');
        L.parseLlmUsage({ status: 200, headers: { 'content-type': 'application/json' }, body }, { warn: (m) => warnings.push(m) });
        assertEquals(warnings.length, 1, 'a subtraction below zero is logged once');
        assert(!warnings[0].includes('chatcmpl'), 'the warning names fields, not data');
        const neg = JSON.stringify({ object: 'chat.completion', usage: { prompt_tokens: -4, completion_tokens: 'x' } });
        assertEquals(L.parseLlmUsage({ status: 200, headers: { 'content-type': 'application/json' }, body: neg }), null, 'negative and non-numeric counts read as 0: no event');
        assertEquals(L.parseLlmUsage({ status: 500, headers: { 'content-type': 'application/json' }, body: fixture('openai-chat.json') }), null, 'not a 2xx: nothing');
        assertEquals(L.parseLlmUsage({ status: 200, headers: { 'content-type': 'application/json', 'content-encoding': 'gzip' }, body: fixture('openai-chat.json') }), null, 'compressed body: not read');
        assertEquals(L.parseLlmUsage({ status: 200, headers: { 'content-type': 'application/json' }, body: Buffer.alloc(L.MAX_LLM_BODY_BYTES + 1, 32) }), null, 'over 6 MiB: not read');
        assertEquals(L.parseLlmUsage({ status: 200, headers: { 'content-type': 'application/json' }, body: '{"jsonrpc":"2.0","id":1,"result":{}}' }), null, 'JSON-RPC answer: not an LLM response');
        assertEquals(L.parseLlmUsage({ status: 200, headers: { 'content-type': 'text/html' }, body: fixture('openai-chat.json') }), null, 'non-JSON content type: not read');
        const sseRpc = 'data: {"jsonrpc":"2.0","id":1,"result":{"content":[]}}\n\n';
        assertEquals(L.parseLlmUsage({ status: 200, headers: { 'content-type': 'text/event-stream' }, body: sseRpc }), null, 'MCP event stream: not an LLM response');
        const snake = JSON.stringify({ candidates: [], usage_metadata: { prompt_token_count: 9, candidates_token_count: 4 }, model_version: 'gemini-x', response_id: 'g1' });
        const rs = L.parseLlmUsage({ status: 200, headers: { 'content-type': 'application/json' }, body: snake });
        assertEquals([rs.tokens, rs.model, rs.responseId], [{ INPUT: 9, OUTPUT: 4 }, 'gemini-x', 'g1'], 'Gemini snake_case fields are read too');
        const longModel = 'm'.repeat(140);
        const rl = L.parseLlmUsage({ status: 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ object: 'chat.completion', model: longModel, usage: { prompt_tokens: 1 } }) });
        assertEquals(rl.model.length, 128, 'model cut to 128 characters');
        assert(/^[0-9a-f-]{36}$/.test(rl.correlationId) && rl.correlationId[14] === '4', 'no response id: a random (v4) correlation id');
    }

    console.log('\nEstimation');
    {
        const req = { model: 'gpt-4.1', messages: [{ role: 'system', content: 'Be brief.' }, { role: 'user', content: [{ type: 'text', text: 'Why is the sky blue? 🌍' }] }] };
        const r = L.parseLlmUsage({ status: 200, headers: { 'content-type': 'text/event-stream' }, body: fixture('openai-chat-stream-no-usage.sse'), request: req });
        // 9 + 22 code points (the emoji is one) = 31 → 8.
        assertEquals(r.tokens.INPUT, 8, 'INPUT estimated from the request text (code points; the emoji is one)');
        assertEquals(r.tokens.OUTPUT, EXPECTED['openai-chat-stream-no-usage.sse'].estimatedOutput, 'OUTPUT estimated from the streamed text');
        assertEquals(r.estimated, { reason: 'no_usage', types: ['INPUT', 'OUTPUT'] }, 'marked no_usage, INPUT and OUTPUT');

        const cut = partOf('anthropic-messages-stream.sse');
        const ra = L.parseLlmUsage({ status: 200, headers: { 'content-type': 'text/event-stream' }, body: cut, endState: 'timeout' });
        assertEquals(ra.tokens, { INPUT: 30, OUTPUT: ceil4('Hello! The answer is 42.'), CACHE_READ: 4096 }, 'Anthropic cut before message_delta: input reported, OUTPUT estimated');
        assertEquals(ra.estimated, { reason: 'timeout', types: ['OUTPUT'] }, 'marked timeout, OUTPUT only');

        const partial = 'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_p","model":"claude-x","usage":{"input_tokens":3,"output_tokens":9}}}\n\n'
            + 'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hi"}}\n\n';
        const rp = L.parseLlmUsage({ status: 200, headers: { 'content-type': 'text/event-stream' }, body: partial, endState: 'error' });
        assertEquals([rp.tokens.OUTPUT, rp.estimated.reason], [9, 'error'], 'estimate is max(partial count, text estimate)');

        const rr = L.parseLlmUsage({ status: 200, headers: { 'content-type': 'text/event-stream' }, body: partOf('openai-responses-stream.sse'),
            endState: 'timeout', request: { model: 'o4-mini', instructions: 'Answer.', input: 'Which structure?' }, responseIdTrusted: true });
        assertEquals(rr.tokens, { INPUT: Math.ceil(('Answer.'.length + 'Which structure?'.length) / 4), OUTPUT: ceil4('Use a hash map.') },
            'Responses cut before response.completed: INPUT from instructions + input, OUTPUT from the deltas');
        assertEquals([rr.estimated.reason, rr.estimated.types, rr.responseId], ['timeout', ['INPUT', 'OUTPUT'], 'resp_fixture0003'], 'marked timeout; id from response.created');
        assertEquals(rr.correlationId, L.uuidV5('openai:resp_fixture0003'), 'an estimated event keeps the response\'s correlation id');

        const ga = L.parseLlmUsage({ status: 200, headers: { 'content-type': 'application/json' }, body: partOf('gemini-stream-array.json'), endState: 'timeout' });
        assertEquals([ga.tokens, ga.estimated], [{ INPUT: 12, OUTPUT: 9 }, { reason: 'timeout', types: [] }],
            'Gemini JSON array cut mid-array: the reported partial OUTPUT (9) beats the text estimate, so no type is listed');

        const done = L.parseLlmUsage({ status: 200, headers: { 'content-type': 'text/event-stream' }, body: fixture('anthropic-messages-stream.sse'), endState: 'timeout' });
        assertEquals(done.estimated, undefined, 'final usage arrived before the cut: nothing estimated');
        const nousage = L.parseLlmUsage({ status: 200, headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ id: 'chatcmpl-n', object: 'chat.completion', model: 'gpt-4.1', choices: [{ message: { content: 'Twelve chars' } }] }) });
        assertEquals([nousage.tokens.OUTPUT, nousage.estimated.reason], [3, 'no_usage'], 'a non-streamed answer without usage: estimated no_usage');
    }

    console.log('\nResponse headers (spec section 9)');
    {
        const r = L.parseLlmUsage({ status: 200, headers: { 'X-Aforo-Input-Tokens': '100', 'x-aforo-output-tokens': '20', 'x-aforo-reasoning-tokens': '1.5',
            'x-aforo-model': 'm-x', 'content-type': 'text/plain' }, body: 'hello' });
        assertEquals([r.tokens, r.model, r.api, r.estimated], [{ INPUT: 100, OUTPUT: 20 }, 'm-x', undefined, undefined], 'counts from headers; a non-integer reads 0');
        assertEquals(L.parseLlmUsage({ status: 200, headers: { 'x-aforo-input-tokens': 'abc' }, body: '' }), null, 'no valid count header and no body: nothing');
    }

    console.log('\nModel from a Gemini request path');
    assertEquals(L.requestModel(null, '/v1beta/models/gemini-2.5-flash:streamGenerateContent'), 'gemini-2.5-flash', 'streamGenerateContent path');
    assertEquals(L.requestModel({ model: 'gpt-4.1' }, '/v1beta/models/x:generateContent'), 'gpt-4.1', 'the request body wins');

    // Spec section 5: a reused id from an OpenAI-compatible server must not
    // make the ingestor drop a later call as a duplicate.
    console.log('\nTrusted response ids: only the providers\' own hosts, plus the operator\'s list');
    {
        const trusted = (h, extra) => (typeof L.responseIdTrusted === 'function' ? L.responseIdTrusted(h, extra) : undefined);
        for (const h of ['api.openai.com', 'API.OpenAI.com', 'api.openai.com.', 'myres.openai.azure.com', 'a.b.openai.azure.com',
            'x.cognitiveservices.azure.com', 'api.anthropic.com', 'generativelanguage.googleapis.com', 'aiplatform.googleapis.com',
            'us-central1-aiplatform.googleapis.com']) {
            assertEquals(trusted(h), true, `${h}: trusted`);
        }
        for (const h of ['localhost', '127.0.0.1', 'openai.azure.com', 'evilopenai.azure.com', 'api.openai.com.evil.test',
            '-aiplatform.googleapis.com', '', undefined]) {
            assertEquals(trusted(h), false, `${h}: not trusted`);
        }
        assertEquals(trusted('ollama.internal', ' Ollama.Internal , other.test'), true, 'the operator\'s list (comma-separated, any case)');
        assertEquals([trusted('llm.corp.test', ['*.corp.test']), trusted('corp.test', ['*.corp.test'])], [true, false], '*.suffix: one or more labels before it');
        assertEquals(trusted('anything.test', '*'), false, '"*" alone matches nothing');

        const body = fixture('openai-chat.json');
        const un = L.parseLlmUsage({ status: 200, headers: { 'content-type': 'application/json' }, body, requestId: 'apigw-req-1' });
        assertEquals([un.correlationId, un.responseId, un.responseIdTrusted], [L.uuidV5('aforo-request:apigw-req-1'), 'chatcmpl-AFX1fixture0001', false],
            'untrusted upstream: keyed by the API Gateway request id; the response id is still sent');
        const un2 = L.parseLlmUsage({ status: 200, headers: { 'content-type': 'application/json' }, body, requestId: 'apigw-req-2' });
        assert(un.correlationId !== un2.correlationId, 'two calls with the same (reused) response id get two ids');
        const tr = L.parseLlmUsage({ status: 200, headers: { 'content-type': 'application/json' }, body, requestId: 'apigw-req-1', responseIdTrusted: true });
        assertEquals([tr.correlationId, tr.responseIdTrusted], ['55a1e42a-3d95-5321-bd4c-9f9fcb9c6208', true], 'trusted upstream: v5(provider:responseId)');
    }

    // Spec section 3, "Recognising an LLM answer (gateways)".
    console.log('\nA body without the provider\'s markers sends nothing, not even an estimate');
    {
        const json = { 'content-type': 'application/json' };
        const read = (body, request, headers = json) => L.parseLlmUsage({ status: 200, headers, body, request, responseIdTrusted: true });
        assertEquals(read('{"candidates":[{"name":"Alice","score":0.9}]}', { contents: [{ parts: [{ text: 'find Alice in the directory' }] }] }), null,
            'a search API\'s {"candidates":[…]}: nothing');
        assertEquals(read('{"type":"message","id":"tkt_1","text":"Your password was reset."}', { messages: [{ role: 'user', content: 'Please reset my password' }] }), null,
            'a ticketing API\'s {"type":"message"}: nothing');
        assertEquals(read('data: {"type":"message","text":"hi"}\n\n', { messages: [{ role: 'user', content: 'hello there' }] }, { 'content-type': 'text/event-stream' }), null,
            'a stream of {"type":"message"} events: nothing');
        assertEquals(read('{"choices":[{"message":{"content":"x"}}],"usage":{"prompt_tokens":5,"completion_tokens":3}}'), null,
            'Chat-shaped but without object chat.completion: nothing (a known gap: send the x-aforo-* headers)');
        const hdr = L.parseLlmUsage({ status: 200, headers: { 'content-type': 'application/json', 'x-aforo-input-tokens': '5' }, body: '{"candidates":[{"name":"Alice"}]}' });
        assertEquals([hdr && hdr.tokens, hdr && hdr.api], [{ INPUT: 5 }, undefined], 'the x-aforo-* headers are still read');
        // With the markers they are read.
        const g = read('{"candidates":[{"content":{"role":"model","parts":[{"text":"12345678"}]}}]}');
        assertEquals([g.api, g.tokens, g.estimated.reason], ['gemini.generateContent', { OUTPUT: 2 }, 'no_usage'], 'Gemini by a candidate\'s content.parts');
        const a = read('{"id":"msg_r","type":"message","role":"assistant","model":"claude-x","content":[],"usage":{"input_tokens":3,"output_tokens":4}}');
        assertEquals([a.api, a.tokens], ['anthropic.messages', { INPUT: 3, OUTPUT: 4 }], 'Anthropic by role assistant');
    }

    // Spec section 3, "Not yet answered: no event".
    console.log('\nA background Responses answer still queued or in progress sends nothing');
    {
        const req = { model: 'o4-mini', background: true, input: 'Write a long essay about the sea.' };
        for (const status of ['queued', 'in_progress']) {
            const body = JSON.stringify({ id: 'resp_bg', object: 'response', created_at: 1765440000, status, background: true, model: 'o4-mini', output: [], usage: null });
            assertEquals(L.parseLlmUsage({ status: 200, headers: { 'content-type': 'application/json' }, body, request: req }), null, `${status}: nothing, not even an estimate`);
        }
        const done = JSON.stringify({ id: 'resp_bg', object: 'response', status: 'completed', model: 'o4-mini', output: [], usage: { input_tokens: 12, output_tokens: 30 } });
        assertEquals(L.parseLlmUsage({ status: 200, headers: { 'content-type': 'application/json' }, body: done, request: req }).tokens,
            { INPUT: 12, OUTPUT: 30 }, 'the completed one is metered');
    }

    // WHATWG event-stream rules: a line ends in CRLF, CR or LF.
    console.log('\nEvent streams with CR, CRLF or LF line endings');
    {
        assertEquals(L.sseData('data: a\r\rdata: b\r\r'), ['a', 'b'], 'bare CR');
        assertEquals(L.sseData('data: a\r\n\r\ndata: b\n\ndata: c\r\rdata: d\r\n\n'), ['a', 'b', 'c', 'd'], 'mixed endings');
        const lf = fixture('openai-chat-stream.sse');
        const exp = EXPECTED['openai-chat-stream.sse'];
        for (const [label, nl] of [['CR', '\r'], ['CRLF', '\r\n']]) {
            const r = L.parseLlmUsage({ status: 200, headers: { 'content-type': 'text/event-stream' }, body: lf.replace(/\r?\n/g, nl), responseIdTrusted: true });
            assertEquals(r && r.tokens, exp.tokens, `${label} stream: the counts in expected.json`);
        }
    }

    // ── The proxy ──
    console.log('\nProxy: each fixture through an LLM route');
    for (const name of Object.keys(EXPECTED).filter((n) => !n.startsWith('$'))) {
        const { response, record, line } = await viaProxy(proxy, `/v1/fx/${name}`);
        const exp = EXPECTED[name];
        assertEquals(response.body, fixture(name), `${name}: the client gets the upstream's bytes unchanged`);
        assert(record && record.llm, `${name}: the record carries llm`);
        if (!record || !record.llm) continue;
        const tokens = { ...exp.tokens };
        if (exp.estimatedOutput !== undefined) tokens.OUTPUT = exp.estimatedOutput;
        for (const t of ['OUTPUT', 'CACHE_READ', 'CACHE_WRITE', 'REASONING']) {
            assertEquals(record.llm.tokens[t], tokens[t], `${name}: ${t}`);
        }
        if (exp.estimatedReason) {
            assertEquals(record.llm.estimated.reason, exp.estimatedReason, `${name}: estimated, ${exp.estimatedReason}`);
        } else {
            assertEquals(record.llm.tokens.INPUT, tokens.INPUT, `${name}: INPUT`);
        }
        assert(record.tokens === undefined, `${name}: no legacy tokens field (no TOKEN_METRIC event)`);
        for (const secret of ['Paris', 'Rayleigh', 'hash map', 'SECRET-PROMPT', 'Bonjour', 'apples', 'SECRET-TOKEN']) {
            assert(!line.includes(secret), `${name}: the record has no "${secret}"`);
        }
    }

    console.log('\nProxy: the request text estimates INPUT');
    {
        const { record } = await viaProxy(proxy, '/v1/fx/openai-chat-stream-no-usage.sse');
        assertEquals(record.llm.tokens.INPUT, ceil4('Why is the sky blue? SECRET-PROMPT'), 'INPUT from the messages');
        assertEquals(record.llm.estimated, { reason: 'no_usage', types: ['INPUT', 'OUTPUT'] }, 'no_usage, INPUT and OUTPUT');
    }

    console.log('\nProxy: a stream cut by UPSTREAM_TIMEOUT_MS is estimated, the client gets 504');
    for (const name of ['anthropic-messages-stream.sse', 'openai-responses-stream.sse', 'openai-chat-stream.sse']) {
        const { response, record } = await viaProxy(proxy, `/v1/stall/${name}`);
        assertEquals(response.statusCode, 504, `${name}: 504 to the client`);
        assertEquals(record.status, 504, `${name}: recorded as 504`);
        assertEquals(record.upstreamFailed, 'timeout', `${name}: upstreamFailed timeout`);
        assert(record.llm && record.llm.estimated && record.llm.estimated.reason === 'timeout', `${name}: llm estimated, reason timeout`);
        assert(record.llm && record.llm.tokens.OUTPUT > 0, `${name}: OUTPUT estimated from what arrived`);
    }
    {
        const { record } = await viaProxy(proxy, '/v1/stall/openai-chat-stream.sse');
        assertEquals(record.llm.tokens, { INPUT: ceil4('Why is the sky blue? SECRET-PROMPT'), OUTPUT: ceil4('The sky is blue because of Rayleigh scattering.') },
            'OpenAI cut before its usage chunk: INPUT and OUTPUT estimated');
        assertEquals(record.llm.correlationId, L.uuidV5('openai:chatcmpl-AFX1fixture0002'), 'the response id still keys it');
    }

    console.log('\nProxy: a dropped connection mid-stream is estimated, reason error');
    {
        const { response, record } = await viaProxy(proxy, '/v1/cut/anthropic-messages-stream.sse');
        assertEquals(response.statusCode, 502, '502 to the client');
        assertEquals(record.upstreamFailed, 'error', 'upstreamFailed error');
        assertEquals([record.llm.estimated.reason, record.llm.tokens.INPUT], ['error', 30], 'estimated, reason error, input reported');
    }

    console.log('\nProxy: headers win; the body still names the call');
    {
        const { record } = await viaProxy(proxy, '/v1/hdr');
        assertEquals(record.llm.tokens, { INPUT: 100, OUTPUT: 20, CACHE_READ: 5 }, 'counts from x-aforo-*-tokens (abc and -3 read 0)');
        assertEquals([record.llm.model, record.llm.provider, record.llm.api], ['m-x', 'acme', undefined], 'model and provider from headers');
        const j = (await viaProxy(proxy, '/v1/hdr-json')).record;
        assertEquals(j.llm.tokens, { INPUT: 7 }, 'one count header present: headers win over the body');
        assertEquals([j.llm.api, j.llm.responseId, j.llm.provider], ['openai.chat.completions', 'chatcmpl-AFX1fixture0001', 'azure-openai'], 'api and id from the body, provider from the header');
        assertEquals(j.llm.correlationId, '55a1e42a-3d95-5321-bd4c-9f9fcb9c6208', 'correlation id keyed by the API provider, not the header (dedupes with the SDK)');
    }

    console.log('\nProxy: an upstream not on the trusted list is keyed by the API Gateway request id');
    {
        // A fresh process without LLM_TRUSTED_RESPONSE_ID_HOSTS, against the
        // same local upstream (spawned asynchronously, so this process keeps
        // serving it).
        const run = (env, script) => new Promise((resolve) => {
            const child = spawn(process.execPath, ['-e', script], { env: { ...cleanEnv, ...env } });
            let out = '';
            child.stdout.on('data', (c) => { out += c; });
            child.on('close', () => resolve(out));
        });
        const proxyPath = JSON.stringify(path.join(__dirname, '..', 'metering-proxy'));
        const ev = JSON.stringify(proxyEvent('/v1/fx/openai-chat.json'));
        const out = await run({ UPSTREAM_URL: process.env.UPSTREAM_URL, LLM_USAGE_ENABLED: 'true' },
            `require(${proxyPath}).handler(${ev});`);
        const line = out.split('\n').find((l) => l.includes('"aforoUsage":1'));
        const llm = line ? JSON.parse(line).llm : null;
        assertEquals(llm && [llm.correlationId, llm.responseId, llm.responseIdTrusted],
            [L.uuidV5('aforo-request:req-/v1/fx/openai-chat.json'), 'chatcmpl-AFX1fixture0001', false],
            '127.0.0.1 not listed: v5(aforo-request:<request id>), response id still recorded');

        // A Lambda upstream has no host: never trusted, whatever is listed.
        const fnScript = `
            process.env.UPSTREAM_FUNCTION = 'llm-fn'; process.env.LLM_USAGE_ENABLED = 'true';
            process.env.LLM_TRUSTED_RESPONSE_ID_HOSTS = 'llm-fn, *.test, 127.0.0.1';
            const p = require(${proxyPath});
            const body = ${JSON.stringify(fixture('openai-chat.json'))};
            class Invoke { constructor(i) { this.input = i; } }
            p._setLambdaClient({ send: async () => ({ Payload: Buffer.from(JSON.stringify({ statusCode: 200, headers: { 'content-type': 'application/json' }, body })) }) }, Invoke);
            p.handler(${ev});`;
        const fnOut = await run({}, fnScript);
        const fnLine = fnOut.split('\n').find((l) => l.includes('"aforoUsage":1'));
        const fnLlm = fnLine ? JSON.parse(fnLine).llm : null;
        assertEquals(fnLlm && [fnLlm.correlationId, fnLlm.responseIdTrusted], [L.uuidV5('aforo-request:req-/v1/fx/openai-chat.json'), false],
            'UPSTREAM_FUNCTION: never trusted');
    }

    console.log('\nProxy: Gemini JSON-array stream, model from the path');
    {
        const { record } = await viaProxy(proxy, '/v1beta/models/gemini-2.5-flash:streamGenerateContent', { body: JSON.stringify({ contents: [{ parts: [{ text: 'Write a poem' }] }] }) });
        assertEquals([record.llm.model, record.llm.stream, record.llm.tokens], ['gemini-2.5-flash', true, { INPUT: 12, OUTPUT: 13, REASONING: 20 }], 'model from the request path');
    }

    console.log('\nProxy: an error answer is not metered as LLM usage');
    {
        const { record } = await viaProxy(proxy, '/v1/error');
        assertEquals(record.status, 429, 'recorded as 429');
        assert(record.llm === undefined && record.tokens === undefined, 'no llm, no tokens');
    }

    console.log('\nProxy: LLM_USAGE_PATHS scopes it; other paths keep 2.9.0 behaviour');
    {
        assertEquals([proxy.llmRoute({ path: '/v1/x' }), proxy.llmRoute({ path: '/v1beta/x' }), proxy.llmRoute({ path: '/other/x' })], [true, true, false], 'prefix match');
        const { response, record } = await viaProxy(proxy, '/other/fx/openai-chat.json');
        assertEquals(response.body, fixture('openai-chat.json'), 'client bytes unchanged');
        assert(record.llm === undefined, 'no llm outside LLM_USAGE_PATHS');
        assertEquals([record.tokens.input, record.tokens.output, record.tokens.provider], [1200, 300, 'openai'], 'the 2.9.0 input/output pair, as before');
        const sse = (await viaProxy(proxy, '/other/fx/openai-responses-stream.sse')).record;
        assert(sse.llm === undefined && sse.tokens === undefined, 'a Responses stream outside the paths: unchanged (2.9.0 reads none)');
    }

    console.log('\nProxy: the quota pre-check asks about the token metrics on an LLM route');
    {
        const script = `
            process.env.UPSTREAM_URL='http://127.0.0.1:1/'; process.env.PREFLIGHT_QUOTA_ENABLED='true';
            process.env.LLM_USAGE_ENABLED='true'; process.env.LLM_USAGE_PATHS='/v1/'; process.env.AFORO_API_KEY='k';
            process.env.DEFAULT_METRIC='api_calls'; process.env.LLM_TOKEN_METRICS='OUTPUT=Out Tokens';
            const p = require(${JSON.stringify(path.join(__dirname, '..', 'metering-proxy'))});
            const ev = { path: '/v1/chat', httpMethod: 'POST', requestContext: { requestId: 'r', authorizer: { customerId: 'c' } } };
            console.log(JSON.stringify([p._preflightMetrics(ev, { customerId: 'c' }, {}, null),
                p._preflightMetrics({ ...ev, path: '/x' }, { customerId: 'c' }, {}, null)]));`;
        const r = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8', env: cleanEnv });
        const out = JSON.parse(r.stdout.trim().split('\n').pop() || '[]');
        assertEquals(out[0], ['api_calls', 'Agent Input Tokens', 'Out Tokens'], 'LLM route: the call metric, then the input and output token metrics');
        assertEquals(out[1], ['api_calls'], 'other route: the call metric only (API product type has no token event)');
    }

    // ── aforo-metering: compound events ──
    console.log('\naforo-metering: one compound event per LLM response');
    const chatRec = (await viaProxy(proxy, '/v1/fx/openai-chat.json')).record;
    {
        ingest.batch.length = 0; ingest.compound.length = 0;
        const { result, error } = await runHandler(index, [chatRec]);
        assert(!error && result.statusCode === 200, 'handler succeeds');
        assertEquals(ingest.compound.length, 1, 'one compound request');
        const ev = ingest.compound[0].events[0];
        assertEquals(ev.correlationId, '55a1e42a-3d95-5321-bd4c-9f9fcb9c6208', 'correlationId = v5(openai:chatcmpl-AFX1fixture0001)');
        assertEquals(ev.customerId, 'cust-42', 'the authorizer\'s customer');
        assertEquals(ev.occurredAt, new Date(1765440000000).toISOString(), 'occurredAt from the log event');
        assertEquals([ev.model, ev.provider, ev.productType], ['o4-mini-2025-04-16', 'openai', 'API'], 'model, provider; productType API by default');
        assertEquals(ev.measurements, [
            { metricName: 'Agent Input Tokens', quantity: 176, unit: 'tokens', tokenType: 'INPUT' },
            { metricName: 'Agent Output Tokens', quantity: 172, unit: 'tokens', tokenType: 'OUTPUT' },
            { metricName: 'Agent Cache Read Tokens', quantity: 1024, unit: 'tokens', tokenType: 'CACHE_READ' },
            { metricName: 'Agent Reasoning Tokens', quantity: 128, unit: 'tokens', tokenType: 'REASONING' },
        ], 'measurements in spec order with the default metric names');
        assertEquals(ev.metadata, { llm_api: 'openai.chat.completions', response_id: 'chatcmpl-AFX1fixture0001', stream: false, service_tier: 'default', session_id: 'conv-llm' },
            'only the spec\'s metadata keys');
        const calls = ingest.batch.flatMap((b) => b.events);
        assert(calls.some((e) => e.metricName === 'Agent Calls'), 'the call event is still sent');
        assert(!calls.some((e) => e.metricName === 'Tokens Consumed'), 'no TOKEN_METRIC event: tokens are not billed twice');
        assertEquals(ingest.keys[ingest.keys.length - 1], 'key_test', 'X-API-Key sent');
    }

    console.log('\naforo-metering: a redelivered payload rebuilds the same compound event');
    {
        ingest.compound.length = 0;
        await runHandler(index, [chatRec]);
        await runHandler(index, [chatRec]);
        assertEquals(JSON.stringify(ingest.compound[0]), JSON.stringify(ingest.compound[1]), 'byte-identical body');
    }

    console.log('\naforo-metering: retryable results are resent with the same correlation id');
    {
        const respRec = (await viaProxy(proxy, '/v1/fx/openai-responses.json')).record;
        ingest.compound.length = 0;
        ingest.compoundScript.push((events) => ({ status: 202, body: { success: true, data: { results: [
            { correlationId: events[0].correlationId, success: true, retryable: false },
            { correlationId: events[1].correlationId, success: false, retryable: true, errors: ['busy'] },
        ] } } }));
        const { result, error } = await runHandler(index, [chatRec, respRec]);
        assert(!error && result.statusCode === 200, 'succeeds after the resend');
        assertEquals(ingest.compound.length, 2, 'two compound requests');
        assertEquals(ingest.compound[1].events.map((e) => e.correlationId), [L.uuidV5('openai:resp_fixture0003')], 'only the retryable event, unchanged');
        assertEquals(JSON.stringify(ingest.compound[1].events[0]), JSON.stringify(ingest.compound[0].events[1]), 'the resent event is byte-identical');
    }

    console.log('\naforo-metering: a rejected event is dropped and counted, not retried');
    {
        ingest.compound.length = 0;
        ingest.compoundScript.push((events) => ({ status: 202, body: { success: true, data: { results: events.map((e) => (
            { correlationId: e.correlationId, success: false, retryable: false, errors: ['Unknown metric: Agent Input Tokens'] })) } } }));
        const { result, error, logs } = await runHandler(index, [chatRec]);
        assert(!error && result.statusCode === 200, 'no throw (a redelivery would be rejected again)');
        assertEquals(ingest.compound.length, 1, 'not resent');
        const emf = logs.find((l) => l.includes('"_aws"') && l.includes('EventsRejected'));
        assert(emf && JSON.parse(emf).EventsRejected === 1, 'EMF EventsRejected counts it');
    }

    console.log('\naforo-metering: still retryable at the deadline → throw (Lambda redelivers)');
    {
        ingest.compound.length = 0;
        const always = (events) => ({ status: 202, body: { success: true, data: { results: events.map((e) => ({ correlationId: e.correlationId, retryable: true })) } } });
        ingest.compoundScript.push(always, always, always);
        const { error, logs } = await runHandler(index, [chatRec], 4000);
        assert(error && /Aforo ingest failed for 1\//.test(error.message), 'handler throws for the one pending event');
        assert(logs.some((l) => l.includes('"_aws"') && l.includes('EventsFailedToSend')), 'EMF EventsFailedToSend before the throw');
        ingest.compoundScript.length = 0;
    }

    console.log('\naforo-metering: 5xx is retried; an answer without results uses the batch rules');
    {
        ingest.compound.length = 0;
        ingest.compoundScript.push(() => ({ status: 503, body: { error: 'down' } }));
        ingest.compoundScript.push(() => ({ status: 202, body: { success: true, data: { accepted: 4 } } }));
        const { result, error } = await runHandler(index, [chatRec]);
        assert(!error && result.statusCode === 200, 'sent on the second attempt');
        assertEquals(ingest.compound.length, 2, 'resent once');
        assertEquals(JSON.stringify(ingest.compound[0]), JSON.stringify(ingest.compound[1]), 'same body');
    }

    console.log('\naforo-metering: estimated, excluded, zero and malformed records');
    {
        const stalled = (await viaProxy(proxy, '/v1/stall/openai-chat-stream.sse')).record;
        ingest.compound.length = 0; ingest.batch.length = 0;
        await runHandler(index, [stalled]);
        const meta = ingest.compound[0].events[0].metadata;
        assertEquals([meta.tokens_estimated, meta.tokens_estimated_reason, meta.tokens_estimated_types, meta.stream], [true, 'timeout', 'INPUT,OUTPUT', true],
            'tokens_estimated, reason timeout, types INPUT,OUTPUT');
        assert(ingest.batch.flatMap((b) => b.events).some((e) => e.statusCode === 504), 'the 504 call event is still sent');

        const refused = { ...chatRec, status: 429, refused: 'quota' };
        assertEquals(index.buildLlmUsageEvent(index.parseAccessLog(JSON.stringify(refused)), { id: 'x', timestamp: 0 }).skip, 'refused before the upstream', 'refused call: no compound event');
        const excluded = { ...chatRec, status: 403 };
        assertEquals(index.buildLlmUsageEvent(index.parseAccessLog(JSON.stringify(excluded)), { id: 'x', timestamp: 0 }).skip, 'excluded status', 'excluded status: no compound event');
        const anon = { ...chatRec, customerId: '' };
        assertEquals(index.buildLlmUsageEvent(index.parseAccessLog(JSON.stringify(anon)), { id: 'x', timestamp: 0 }).skip, 'no customerId', 'no verified customer: no compound event');
        const zero = { ...chatRec, llm: { ...chatRec.llm, tokens: { INPUT: 0 } } };
        assertEquals(index.buildLlmUsageEvent(index.parseAccessLog(JSON.stringify(zero)), { id: 'x', timestamp: 0 }).skip, 'all token counts zero', 'all zero: no event');
        const bad = { ...chatRec, llm: { ...chatRec.llm, correlationId: 'not-a-uuid' } };
        assertEquals(index.buildLlmUsageEvent(index.parseAccessLog(JSON.stringify(bad)), { id: 'x', timestamp: 0 }).event.correlationId,
            '55a1e42a-3d95-5321-bd4c-9f9fcb9c6208', 'a malformed correlation id falls back to v5(provider:responseId)');
        const untrusted = { ...chatRec, llm: { ...chatRec.llm, correlationId: 'not-a-uuid', responseIdTrusted: false } };
        const ue = index.buildLlmUsageEvent(index.parseAccessLog(JSON.stringify(untrusted)), { id: 'x', timestamp: 0 }).event;
        assertEquals([ue.correlationId, ue.metadata.response_id], [index.uuidV5(`aforo-request:${chatRec.requestId}`), 'chatcmpl-AFX1fixture0001'],
            'an untrusted response id never keys the fallback: v5(aforo-request:<request id>)');
        const noId = { ...chatRec, llm: { tokens: { INPUT: 3 }, correlationId: 'x' } };
        const e1 = index.buildLlmUsageEvent(index.parseAccessLog(JSON.stringify(noId)), { id: 'y', timestamp: 0 }).event.correlationId;
        const e2 = index.buildLlmUsageEvent(index.parseAccessLog(JSON.stringify(noId)), { id: 'y', timestamp: 0 }).event.correlationId;
        assert(e1 === e2 && /^[0-9a-f-]{36}$/.test(e1), 'no id at all: a stable id from the request');
        const accessLog = { requestId: 'a', httpMethod: 'POST', path: '/v1/x', status: 200, customerId: 'c', llm: chatRec.llm };
        assertEquals(index.parseAccessLog(JSON.stringify(accessLog)).llm, null, 'an access-log entry cannot carry llm (proxy records only)');
        const legacy = index.parseAccessLog(JSON.stringify({ ...chatRec, llm: undefined, tokens: { input: 5, output: 2 } }));
        const built = index.buildUsageEvent(legacy, { id: 'z', timestamp: 0 });
        assert(built.events.some((e) => e.metricName === 'Tokens Consumed' && e.quantity === 7), 'a record without llm still gets the TOKEN_METRIC event');
    }

    console.log('\naforo-metering: settings');
    {
        assertEquals(index.parseLlmTokenMetrics('INPUT=In; output = Out ;BOGUS=x;CACHE_READ=;=y'),
            { INPUT: 'In', OUTPUT: 'Out', CACHE_READ: 'Agent Cache Read Tokens', CACHE_WRITE: 'Agent Cache Write Tokens', REASONING: 'Agent Reasoning Tokens' },
            'LLM_TOKEN_METRICS overrides named types, skips invalid entries');
        assertEquals(index.compoundEndpoint('', 'https://api.aforo.ai/v1/ingest/batch'), 'https://api.aforo.ai/api/v1/ingest/compound/batch', 'endpoint from AFORO_ENDPOINT');
        assertEquals(index.compoundEndpoint(' https://x.test/c ', 'https://api.aforo.ai/v1/ingest/batch'), 'https://x.test/c', 'AFORO_COMPOUND_ENDPOINT wins');
        assertEquals(index.compoundEndpoint('', 'not a url'), '', 'no URL: empty');
        const productTypeOf = (value) => {
            const script = `process.env.LLM_PRODUCT_TYPE=${JSON.stringify(value)}; process.env.AFORO_ENDPOINT='https://a.test/v1/ingest/batch'; process.env.AFORO_API_KEY='k';
                const i = require(${JSON.stringify(path.join(__dirname, '..', 'index'))});
                const rec = ${JSON.stringify(chatRec)};
                console.log(JSON.stringify(i.buildLlmUsageEvent(i.parseAccessLog(JSON.stringify(rec)), { id: 'a', timestamp: 0 }).event.productType));`;
            const r = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8', env: cleanEnv });
            return r.stdout.trim().split('\n').pop();
        };
        assertEquals(productTypeOf(' api '), '"API"', 'LLM_PRODUCT_TYPE is sent, trimmed and upper-cased');
        assertEquals(productTypeOf('none'), '"API"', 'LLM_PRODUCT_TYPE none: the default, API (the ingestor refuses an event without one)');
        assertEquals(productTypeOf(''), '"API"', 'LLM_PRODUCT_TYPE empty: API');
    }

    upstream.closeAllConnections();
    upstream.close();
    ingestor.close();
    console.log(`\n── Results: ${passed} passed, ${failed} failed ──`);
    process.exit(failed > 0 ? 1 : 0);
}

run().catch((err) => {
    console.error(err);
    process.exit(1);
});
