/**
 * Tests for metering-proxy.js.
 * Run with: node tests/metering-proxy.test.js
 *
 * A local HTTP server plays the upstream; process.stdout.write is captured
 * to read the usage record.
 */
'use strict';

const http = require('http');

const seen = [];
let mode = 'json';
const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
        seen.push({ method: req.method, url: req.url, headers: req.headers, body });
        if (mode === 'slow') return setTimeout(() => { try { res.end('late'); } catch { /* closed */ } }, 1500);
        if (mode === 'anthropic') {
            res.writeHead(200, { 'content-type': 'application/json', 'x-aforo-session-id': 'sess-up' });
            return res.end(JSON.stringify({ id: 'msg_1', model: 'claude-sonnet-4-6', usage: { input_tokens: 250, output_tokens: 60 }, content: [{ type: 'text', text: 'SECRET-RESPONSE' }] }));
        }
        if (mode === 'openai') {
            res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
            return res.end(JSON.stringify({ id: 'cmpl', model: 'gpt-4o', usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 } }));
        }
        if (mode === 'headers') {
            res.writeHead(201, { 'content-type': 'text/plain', 'x-aforo-input-tokens': '100', 'x-aforo-output-tokens': '20',
                'x-aforo-model': 'claude-haiku-4-5', 'x-aforo-model-provider': 'anthropic', 'x-aforo-session-end': 'true', 'x-custom': 'yes' });
            return res.end('plain text');
        }
        if (mode === 'kong-headers') {
            res.writeHead(200, { 'content-type': 'application/json', 'x-aforo-session-id': 'conv-7', 'x-aforo-trace-id': 'campaign-9',
                'x-aforo-agent-id': 'writer-bot', 'x-aforo-quantity': '427', 'x-custom-session': 'cs-1' });
            return res.end(JSON.stringify({ ok: true }));
        }
        if (mode === 'sse-anthropic') {
            res.writeHead(200, { 'content-type': 'text/event-stream', 'x-aforo-session-id': 'conv-s' });
            return res.end([
                'event: message_start', 'data: {"type":"message_start","message":{"id":"m1","model":"us.amazon.nova-micro-v1:0","usage":{"input_tokens":31,"output_tokens":1}}}', '',
                'event: content_block_delta', 'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"SECRET-RESPONSE"}}', '',
                'event: message_delta', 'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":42}}', '',
                'event: message_stop', 'data: {"type":"message_stop"}', '', ''].join('\n'));
        }
        if (mode === 'sse-openai') {
            res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
            return res.end([
                'data: {"id":"c1","model":"gpt-4o-mini","choices":[{"delta":{"content":"hi"}}],"usage":null}', '',
                'data: {"id":"c1","model":"gpt-4o-mini","choices":[],"usage":{"prompt_tokens":12,"completion_tokens":5,"total_tokens":17}}', '',
                'data: [DONE]', '', ''].join('\n'));
        }
        if (mode === 'sse-none') {
            res.writeHead(200, { 'content-type': 'text/event-stream' });
            return res.end('data: {"jsonrpc":"2.0","id":1,"result":{"content":[]}}\n\n');
        }
        if (mode === 'nova-json') {
            res.writeHead(200, { 'content-type': 'application/json' });
            return res.end(JSON.stringify({ id: 'm2', model: 'us.amazon.nova-micro-v1:0', usage: { input_tokens: 47, output_tokens: 9 } }));
        }
        if (mode === 'binary') {
            res.writeHead(200, { 'content-type': 'image/png' });
            return res.end(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff]));
        }
        res.writeHead(200, { 'content-type': 'application/json', 'x-upstream': 'ok' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { content: [] } }));
    });
});

let passed = 0;
let failed = 0;
function assert(c, msg) { if (c) { passed++; console.log('  PASS: ' + msg); } else { failed++; console.error('  FAIL: ' + msg); } }
function assertEquals(a, e, msg) {
    assert(a === e, a === e ? msg : `${msg} — expected ${JSON.stringify(e)}, got ${JSON.stringify(a)}`);
}

function event(over = {}) {
    return {
        resource: '/{proxy+}',
        path: '/mcp',
        httpMethod: 'POST',
        headers: {
            Authorization: 'Bearer eyJhbGciOiJSUzI1NiJ9.SECRET-TOKEN.sig',
            'Content-Type': 'application/json',
            traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
            'X-Session-Id': 'sess-1',
            'X-Aforo-Customer-Id': 'forged',
        },
        multiValueHeaders: null,
        queryStringParameters: { a: '1' },
        multiValueQueryStringParameters: null,
        requestContext: {
            requestId: 'req-123', stage: 'prod', resourcePath: '/{proxy+}', httpMethod: 'POST', apiId: 'api-1',
            authorizer: { customerId: 'cust-1', keyId: 'key-1', subscriptionId: 'sub-1', agentId: '', principalId: 'cust-1' },
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'search', arguments: { q: 'SECRET-BODY' }, _meta: { agent_id: 'agent-meta' } } }),
        isBase64Encoded: false,
        ...over,
    };
}

async function capture(fn) {
    const lines = [];
    const orig = process.stdout.write.bind(process.stdout);
    process.stdout.write = (chunk, ...rest) => { lines.push(String(chunk)); return true; };
    try {
        const result = await fn();
        return { result, lines };
    } finally {
        process.stdout.write = orig;
    }
}

async function run() {
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    process.env.UPSTREAM_URL = `http://127.0.0.1:${server.address().port}/base/`;
    process.env.UPSTREAM_TIMEOUT_MS = '500';
    const proxy = require('../metering-proxy');
    console.log('\nAWS Lambda Aforo metering proxy — Tests\n');

    console.log('Test P1: forwards to upstream and returns its response unchanged');
    mode = 'json';
    let { result, lines } = await capture(() => proxy.handler(event()));
    assertEquals(result.statusCode, 200, 'status passed through');
    assertEquals(result.headers['x-upstream'], 'ok', 'upstream header passed through');
    assertEquals(JSON.parse(result.body).result !== undefined, true, 'body passed through');
    assertEquals(result.isBase64Encoded, false, 'JSON body not base64');
    const up = seen[seen.length - 1];
    assertEquals(up.url, '/base/mcp?a=1', 'path appended to base, query forwarded');
    assertEquals(up.method, 'POST', 'method forwarded');
    assert(up.body.includes('tools/call'), 'body forwarded');
    assertEquals(up.headers.authorization, undefined, 'Authorization stripped by default');
    assertEquals(up.headers['x-aforo-customer-id'], 'cust-1', 'X-Aforo-Customer-Id from authorizer (client value replaced)');
    assertEquals(up.headers['x-aforo-agent-id'], undefined, 'no X-Aforo-Agent-Id when authorizer has none');
    assertEquals(up.headers.traceparent, '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01', 'other headers forwarded');

    console.log('\nTest P2: exactly one record; MCP tool call extracted; no secrets');
    assertEquals(lines.length, 1, 'exactly one stdout write');
    const rec = JSON.parse(lines[0]);
    assert(lines[0].endsWith('\n'), 'newline-terminated');
    assertEquals(rec.aforoUsage, 1, 'aforoUsage marker');
    assertEquals(rec.requestId, 'req-123', 'requestId');
    assertEquals(rec.httpMethod, 'POST', 'httpMethod');
    assertEquals(rec.path, '/mcp', 'path');
    assertEquals(rec.resourcePath, '/{proxy+}', 'resourcePath');
    assertEquals(rec.status, 200, 'status');
    assert(Number.isInteger(rec.responseLatency) && rec.responseLatency >= 0, 'responseLatency measured');
    assert(rec.responseLength > 0, 'responseLength');
    assertEquals(rec.stage, 'prod', 'stage');
    assertEquals(rec.customerId, 'cust-1', 'customerId from authorizer');
    assertEquals(rec.keyId, 'key-1', 'keyId');
    assertEquals(rec.subscriptionId, 'sub-1', 'subscriptionId');
    assertEquals(rec.agentId, '', 'agentId empty (authorizer had none)');
    assertEquals(rec.requestHeaders['x-session-id'], 'sess-1', 'x-session-id lower-cased into requestHeaders');
    assertEquals(rec.sessionId, undefined, "the client's x-session-id is not the session (2.9.0)");
    assertEquals(rec.apiId, 'api-1', 'apiId recorded (agent of last resort)');
    assertEquals(rec.mcp.length, 1, 'one MCP entry');
    assertEquals(rec.mcp[0].toolName, 'search', 'toolName');
    assertEquals(rec.mcp[0].agentId, '', 'params._meta.agent_id is never recorded as the agent (2.9.0)');
    assertEquals(rec.tokens, undefined, 'no tokens for a JSON-RPC result');
    assert(!/SECRET|authorization|Bearer/i.test(lines[0]), 'no body, token or Authorization in the record');

    console.log('\nTest P3: batch tools/call; authorizer agentId wins');
    const batch = JSON.stringify([
        { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'a', _meta: { agent_id: 'm' } } },
        { jsonrpc: '2.0', id: 2, method: 'tools/list' },
        { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'b' } },
    ]);
    ({ lines } = await capture(() => proxy.handler(event({
        body: Buffer.from(batch).toString('base64'), isBase64Encoded: true,
        requestContext: { ...event().requestContext, authorizer: { customerId: 'cust-1', agentId: 'agent-jwt' } },
    }))));
    let r = JSON.parse(lines[0]);
    assertEquals(r.mcp.length, 2, 'one entry per tools/call in a batch');
    assertEquals(r.mcp.map(m => m.toolName).join(','), 'a,b', 'tool names in order');
    assert(r.mcp.every(m => m.agentId === 'agent-jwt'), 'authorizer agentId wins over _meta');
    assertEquals(r.agentId, 'agent-jwt', 'record agentId from authorizer');
    assertEquals(seen[seen.length - 1].headers['x-aforo-agent-id'], 'agent-jwt', 'X-Aforo-Agent-Id sent upstream');

    console.log('\nTest P4: tokens from an Anthropic body; session id from upstream header');
    mode = 'anthropic';
    ({ result, lines } = await capture(() => proxy.handler(event({
        path: '/v1/messages', body: JSON.stringify({ prompt: 'SECRET-BODY' }),
        headers: { 'content-type': 'application/json' },
    }))));
    r = JSON.parse(lines[0]);
    assertEquals(r.tokens.input, 250, 'input_tokens');
    assertEquals(r.tokens.output, 60, 'output_tokens');
    assertEquals(r.tokens.model, 'claude-sonnet-4-6', 'model from body');
    assertEquals(r.tokens.provider, 'anthropic', 'provider inferred');
    assertEquals(r.sessionId, 'sess-up', 'sessionId from x-aforo-session-id when client sent none');
    assertEquals(r.mcp, undefined, 'no mcp for a non-JSON-RPC body');
    assert(result.body.includes('SECRET-RESPONSE') && !lines[0].includes('SECRET'), 'client gets the body, record does not');

    console.log('\nTest P5: tokens from an OpenAI body');
    mode = 'openai';
    ({ lines } = await capture(() => proxy.handler(event({ body: '{}' }))));
    r = JSON.parse(lines[0]);
    assertEquals(r.tokens.input, 11, 'prompt_tokens');
    assertEquals(r.tokens.output, 7, 'completion_tokens');
    assertEquals(r.tokens.model, 'gpt-4o', 'model');
    assertEquals(r.tokens.provider, 'openai', 'provider openai');

    console.log('\nTest P6: tokens from x-aforo-* headers; session end; non-JSON body');
    mode = 'headers';
    ({ result, lines } = await capture(() => proxy.handler(event({ body: 'not json {' }))));
    r = JSON.parse(lines[0]);
    assertEquals(result.statusCode, 201, 'status 201 passed through');
    assertEquals(result.body, 'plain text', 'text body passed through');
    assertEquals(result.headers['x-custom'], 'yes', 'custom header passed through');
    assertEquals(r.tokens.input, 100, 'header input');
    assertEquals(r.tokens.output, 20, 'header output');
    assertEquals(r.tokens.model, 'claude-haiku-4-5', 'header model');
    assertEquals(r.tokens.provider, 'anthropic', 'header provider');
    assertEquals(r.sessionBoundary, 'SESSION_END', 'x-aforo-session-end → SESSION_END');
    assertEquals(r.mcp, undefined, 'unparseable body → no mcp, response unaffected');

    console.log('\nTest P7: request x-session-end; binary response base64');
    mode = 'binary';
    ({ result, lines } = await capture(() => proxy.handler(event({ httpMethod: 'GET', body: null, headers: { 'x-session-end': 'true' } }))));
    r = JSON.parse(lines[0]);
    assertEquals(result.isBase64Encoded, true, 'binary body base64-encoded');
    assertEquals(Buffer.from(result.body, 'base64').length, 6, 'binary bytes intact');
    assertEquals(r.sessionBoundary, 'SESSION_END', 'x-session-end request header → SESSION_END');
    assertEquals(r.responseLength, 6, 'responseLength in bytes');

    console.log('\nTest P8: upstream timeout → 504, recorded as 504 with upstreamFailed');
    mode = 'slow';
    const origErr = console.error;
    console.error = () => {};
    ({ result, lines } = await capture(() => proxy.handler(event())));
    console.error = origErr;
    assertEquals(result.statusCode, 504, '504 to client (was 502, which aforo-metering records as ERROR)');
    assertEquals(lines.length, 1, 'still exactly one record');
    assertEquals(JSON.parse(lines[0]).status, 504, 'record status 504 (aforo-metering: TIMEOUT)');
    assertEquals(JSON.parse(lines[0]).upstreamFailed, 'timeout', 'record says the upstream never answered');

    console.log('\nTest P9: UPSTREAM_FORWARD_AUTH=true forwards Authorization');
    mode = 'json';
    delete require.cache[require.resolve('../metering-proxy')];
    process.env.UPSTREAM_FORWARD_AUTH = 'true';
    const fwd = require('../metering-proxy');
    delete process.env.UPSTREAM_FORWARD_AUTH;
    await capture(() => fwd.handler(event()));
    assert(String(seen[seen.length - 1].headers.authorization).startsWith('Bearer '), 'Authorization forwarded when enabled');

    console.log('\nTest P10: UPSTREAM_FUNCTION invokes a Lambda with the proxy event');
    delete require.cache[require.resolve('../metering-proxy')];
    delete process.env.UPSTREAM_URL;
    process.env.UPSTREAM_FUNCTION = 'arn:aws:lambda:us-east-1:123:function:demo';
    const lp = require('../metering-proxy');
    class FakeInvoke { constructor(input) { this.input = input; } }
    const invoked = [];
    lp._setLambdaClient({
        send: async (cmd) => {
            invoked.push(JSON.parse(Buffer.from(cmd.input.Payload).toString('utf8')));
            return { StatusCode: 200, Payload: Buffer.from(JSON.stringify({
                statusCode: 200, headers: { 'content-type': 'application/json', 'x-aforo-input-tokens': '5', 'x-aforo-output-tokens': '3' },
                body: JSON.stringify({ ok: true }),
            })) };
        },
    }, FakeInvoke);
    ({ result, lines } = await capture(() => lp.handler(event())));
    assertEquals(result.statusCode, 200, 'Lambda upstream status');
    assertEquals(result.body, '{"ok":true}', 'Lambda upstream body');
    assertEquals(invoked[0].path, '/mcp', 'original event passed');
    assertEquals(invoked[0].headers.authorization, undefined, 'Authorization stripped from the invoked event');
    assertEquals(invoked[0].headers['x-aforo-customer-id'], 'cust-1', 'x-aforo-customer-id added');
    r = JSON.parse(lines[0]);
    assertEquals(r.tokens.input + r.tokens.output, 8, 'tokens from the Lambda response headers');
    lp._setLambdaClient({ send: async () => ({ FunctionError: 'Unhandled', Payload: Buffer.from('{}') }) }, FakeInvoke);
    console.error = () => {};
    ({ result, lines } = await capture(() => lp.handler(event())));
    console.error = origErr;
    assertEquals(result.statusCode, 502, 'function error → 502');
    assertEquals(JSON.parse(lines[0]).status, 502, 'recorded as 502');
    assertEquals(JSON.parse(lines[0]).upstreamFailed, 'error', 'record says the upstream failed');
    lp._setLambdaClient({ send: async () => { const e = new Error('Request aborted'); e.name = 'AbortError'; throw e; } }, FakeInvoke);
    console.error = () => {};
    ({ result, lines } = await capture(() => lp.handler(event())));
    console.error = origErr;
    assertEquals(result.statusCode, 504, 'Lambda invoke aborted by the timeout → 504 (live: was 502)');
    assertEquals(JSON.parse(lines[0]).upstreamFailed, 'timeout', 'recorded as a timeout');

    console.log('\nTest P11b (#22): AWS throttles the Lambda upstream -> 503 with Retry-After, not billed');
    lp._setLambdaClient({ send: async () => {
        const e = new Error('Rate Exceeded.'); e.name = 'TooManyRequestsException';
        e.Reason = 'ReservedFunctionConcurrentInvocationLimitExceeded'; e.$metadata = { httpStatusCode: 429 }; throw e;
    } }, FakeInvoke);
    const origWarn = console.warn; const warned = []; console.warn = (...a) => warned.push(a.join(' '));
    ({ result, lines } = await capture(() => lp.handler(event())));
    console.warn = origWarn;
    assertEquals(result.statusCode, 503, 'throttled -> 503 (live load test: was 502)');
    assertEquals(result.headers['retry-after'], '1', 'Retry-After: 1');
    r = JSON.parse(lines[0]);
    assertEquals(r.status, 503, 'recorded as 503');
    assertEquals(r.refused, 'upstream-throttled', 'record marked refused, so aforo-metering never bills it');
    assertEquals(r.upstreamFailed, undefined, 'not an upstream failure');
    assert(warned.some((w) => w.includes('ReservedFunctionConcurrentInvocationLimitExceeded')), 'log names the AWS reason');
    lp._setLambdaClient({ send: async () => { const e = new Error('slow down'); e.$metadata = { httpStatusCode: 429 }; throw e; } }, FakeInvoke);
    console.warn = () => {};
    ({ result } = await capture(() => lp.handler(event())));
    console.warn = origWarn;
    assertEquals(result.statusCode, 503, 'any 429 from the Invoke API -> 503');

    console.log('\nTest P12: the upstream reports with the Kong plugin headers (session, goal, agent, quantity)');
    mode = 'kong-headers';
    ({ lines } = await capture(() => proxy.handler(event({ path: '/v1/agent/chat', body: '{}' }))));
    r = JSON.parse(lines[0]);
    assertEquals(r.sessionId, 'conv-7', 'session from x-aforo-session-id');
    assertEquals(r.traceId, 'campaign-9', 'goal from x-aforo-trace-id');
    assertEquals(r.upstreamAgentId, 'writer-bot', 'agent from x-aforo-agent-id');
    assertEquals(r.quantity, 427, 'quantity from x-aforo-quantity');
    assertEquals(r.requestHeaders.traceparent, '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01', 'client trace kept for correlation only');
    const savedUpstream = { url: process.env.UPSTREAM_URL, fn: process.env.UPSTREAM_FUNCTION };
    process.env.UPSTREAM_URL = `http://127.0.0.1:${server.address().port}/base/`;
    delete process.env.UPSTREAM_FUNCTION;
    process.env.UPSTREAM_SESSION_ID_HEADER = 'X-Custom-Session';
    process.env.UPSTREAM_TRACE_ID_HEADER = '';
    process.env.UPSTREAM_QUANTITY_HEADER = '';
    delete require.cache[require.resolve('../metering-proxy')];
    const named = require('../metering-proxy');
    ({ lines } = await capture(() => named.handler(event({ path: '/v1/agent/chat', body: '{}' }))));
    r = JSON.parse(lines[0]);
    assertEquals(r.sessionId, 'cs-1', 'header names are configurable');
    assertEquals(r.traceId, undefined, '"" turns the trace header off');
    assertEquals(r.quantity, undefined, '"" turns the quantity header off');
    delete process.env.UPSTREAM_SESSION_ID_HEADER;
    delete process.env.UPSTREAM_TRACE_ID_HEADER;
    delete process.env.UPSTREAM_QUANTITY_HEADER;
    if (savedUpstream.url === undefined) delete process.env.UPSTREAM_URL; else process.env.UPSTREAM_URL = savedUpstream.url;
    if (savedUpstream.fn !== undefined) process.env.UPSTREAM_FUNCTION = savedUpstream.fn;
    delete require.cache[require.resolve('../metering-proxy')];
    mode = 'json';

    console.log('\nTest P13: streamed answers are billed (live: tokens of a stream were lost)');
    mode = 'sse-anthropic';
    ({ result, lines } = await capture(() => proxy.handler(event({ path: '/v1/messages', body: '{"stream":true}' }))));
    r = JSON.parse(lines[0]);
    assert(result.body.includes('message_stop'), 'the stream reaches the client unchanged');
    assertEquals(r.tokens && r.tokens.input, 31, 'Anthropic stream: input from message_start');
    assertEquals(r.tokens && r.tokens.output, 42, 'Anthropic stream: output from the last message_delta');
    assertEquals(r.tokens && r.tokens.model, 'us.amazon.nova-micro-v1:0', 'model from message_start');
    assertEquals(r.tokens && r.tokens.provider, 'amazon', 'provider from the model, not the body shape');
    assertEquals(r.sessionId, 'conv-s', 'session still read');
    assert(!lines[0].includes('SECRET-RESPONSE'), 'no response text in the record');
    mode = 'sse-openai';
    ({ lines } = await capture(() => proxy.handler(event({ path: '/v1/chat/completions', body: '{"stream":true}' }))));
    r = JSON.parse(lines[0]);
    assertEquals(r.tokens && r.tokens.input, 12, 'OpenAI stream: prompt_tokens from the usage chunk');
    assertEquals(r.tokens && r.tokens.output, 5, 'OpenAI stream: completion_tokens');
    assertEquals(r.tokens && r.tokens.provider, 'openai', 'OpenAI provider');
    mode = 'sse-none';
    ({ lines } = await capture(() => proxy.handler(event())));
    assertEquals(JSON.parse(lines[0]).tokens, undefined, 'a stream without usage (MCP) has no tokens');

    console.log('\nTest P14: the provider comes from the model name');
    mode = 'nova-json';
    ({ lines } = await capture(() => proxy.handler(event({ path: '/v1/messages', body: '{}' }))));
    assertEquals(JSON.parse(lines[0]).tokens.provider, 'amazon', 'Nova with an Anthropic-shaped body → amazon (live: labelled anthropic)');
    mode = 'anthropic';
    ({ lines } = await capture(() => proxy.handler(event({ path: '/v1/messages', body: '{}' }))));
    assertEquals(JSON.parse(lines[0]).tokens.provider, 'anthropic', 'claude-* → anthropic');
    for (const [model, want] of [['gpt-4o', 'openai'], ['o3-mini', 'openai'], ['meta.llama3-70b', 'meta'], ['mistral-large', 'mistral'],
        ['gemini-2.5-pro', 'google'], ['my-own-model', '']]) {
        assertEquals(proxy.providerFromModel(model), want, `${model} → ${want || '(shape guess)'}`);
    }
    mode = 'json';

    console.log('\nTest P11: examples/demo-upstream.js behind the proxy');
    const demo = require('../examples/demo-upstream');
    lp._setLambdaClient({
        send: async (cmd) => ({ StatusCode: 200, Payload: Buffer.from(JSON.stringify(
            await demo.handler(JSON.parse(Buffer.from(cmd.input.Payload).toString('utf8'))))) }),
    }, FakeInvoke);
    ({ result, lines } = await capture(() => lp.handler(event({
        path: '/v1/messages', body: JSON.stringify({ input_tokens: 40, output_tokens: 9 }),
        headers: { 'x-session-id': 'demo-s', 'x-session-end': 'true' },
    }))));
    r = JSON.parse(lines[0]);
    assertEquals(JSON.parse(result.body).model, 'claude-sonnet-4-6', 'demo answers an Anthropic-like body');
    assertEquals(r.tokens.input, 40, 'demo input tokens from the request body');
    assertEquals(r.tokens.output, 9, 'demo output tokens from the request body');
    assertEquals(r.sessionId, 'demo-s', 'session id');
    assertEquals(r.sessionBoundary, 'SESSION_END', 'session end');
    ({ result, lines } = await capture(() => lp.handler(event())));
    r = JSON.parse(lines[0]);
    assertEquals(JSON.parse(result.body).result.isError, false, 'demo answers tools/call with a JSON-RPC result');
    assertEquals(r.mcp[0].toolName, 'search', 'tool call recorded');
    assertEquals(r.tokens, undefined, 'no tokens for a tool call');
    delete process.env.UPSTREAM_FUNCTION;
}

run().catch((err) => { failed++; console.error('  FAIL: tests threw', err); })
    .finally(() => {
        server.closeAllConnections && server.closeAllConnections();
        server.close();
        console.log('\n── Results: ' + passed + ' passed, ' + failed + ' failed ──\n');
        process.exit(failed > 0 ? 1 : 0);
    });
