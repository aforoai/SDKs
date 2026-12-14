/**
 * MCP tool-call outcome (2.9.0): a tool that fails inside an HTTP 200 is
 * metered ERROR / TIMEOUT, not SUCCESS, as in the Kong plugin (2.8.5).
 * metering-proxy.js reads the JSON-RPC answer; index.js sends the status.
 * Run with: node tests/mcp-outcome.test.js  (npm test runs it).
 */
'use strict';

process.env.AFORO_ENDPOINT = 'https://aforo.test/v1/ingest/batch';
process.env.AFORO_API_KEY = 'key_test';
process.env.PRODUCT_TYPE = 'MCP_SERVER';
process.env.DEFAULT_METRIC = 'MCP Tool Calls';
delete process.env.PREFLIGHT_QUOTA_ENABLED;

const proxy = require('../metering-proxy');
const metering = require('../index');

let passed = 0;
let failed = 0;
function assert(c, msg) { if (c) { passed++; console.log('  PASS: ' + msg); } else { failed++; console.error('  FAIL: ' + msg); } }
function assertEquals(a, e, msg) {
    assert(a === e, a === e ? msg : `${msg} — expected ${JSON.stringify(e)}, got ${JSON.stringify(a)}`);
}

const json = (status, body, headers = {}) => ({
    response: { statusCode: status, headers: { 'Content-Type': 'application/json', ...headers } },
    buf: Buffer.from(typeof body === 'string' ? body : JSON.stringify(body)),
});
const call = (id, name, args = {}) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });
const event = { httpMethod: 'POST', path: '/mcp', requestContext: { requestId: 'req-1', stage: 'test', apiId: 'api1' } };
const auth = { customerId: 'cust-1', keyId: 'key-1', subscriptionId: 'sub-1', agentId: 'agent-1' };

/** The usage events the metering function builds from the proxy's record of one call. */
function events(reqBody, res) {
    const rec = proxy.buildRecord(event, auth, {}, res.response, res.buf, 10, reqBody);
    const built = metering.buildUsageEvent(metering.parseAccessLog(JSON.stringify(rec)), { id: 'cw-1', timestamp: 1700000000000 });
    return { rec, list: built.events || [] };
}

console.log('\nAWS Lambda Aforo metering — MCP tool-call outcome (2.9.0)\n');

console.log('Test O1: the outcome table, by JSON-RPC id');
let o = proxy.mcpOutcomes(json(200, [
    { jsonrpc: '2.0', id: 1, result: { content: [], isError: false } },
    { jsonrpc: '2.0', id: 2, result: { content: [], isError: true } },
    { jsonrpc: '2.0', id: 3, error: { code: -32602, message: 'Unknown tool' } },
    { jsonrpc: '2.0', id: 4, error: { code: -32001, message: 'Request timed out' } },
    { jsonrpc: '2.0', id: '1', result: { isError: true } },
]).response, json(200, [
    { jsonrpc: '2.0', id: 1, result: { content: [], isError: false } },
    { jsonrpc: '2.0', id: 2, result: { content: [], isError: true } },
    { jsonrpc: '2.0', id: 3, error: { code: -32602, message: 'Unknown tool' } },
    { jsonrpc: '2.0', id: 4, error: { code: -32001, message: 'Request timed out' } },
    { jsonrpc: '2.0', id: '1', result: { isError: true } },
]).buf);
assertEquals(o.get('number:1'), 'SUCCESS', 'result → SUCCESS');
assertEquals(o.get('number:2'), 'ERROR', 'result.isError true → ERROR');
assertEquals(o.get('number:3'), 'ERROR', 'JSON-RPC error → ERROR');
assertEquals(o.get('number:4'), 'TIMEOUT', 'error -32001 → TIMEOUT');
assertEquals(o.get('string:1'), 'ERROR', 'the string id "1" is not the number 1');

console.log('\nTest O2: a failed tool inside a 200 is metered ERROR (guide step G2)');
let r = events(call(5, 'send_sms'), json(200, { jsonrpc: '2.0', id: 5, result: { content: [{ type: 'text', text: 'missing "to"' }], isError: true } }));
assertEquals(r.rec.mcp[0].status, 'ERROR', 'the proxy record carries the tool outcome');
assertEquals(r.list.length, 1, 'one event');
assertEquals(r.list[0].executionStatus, 'ERROR', 'executionStatus ERROR, not SUCCESS');
assertEquals(r.list[0].toolName, 'send_sms', 'toolName');

console.log('\nTest O3: a tool that worked stays SUCCESS');
r = events(call(6, 'check_balance'), json(200, { jsonrpc: '2.0', id: 6, result: { content: [], isError: false } }));
assertEquals(r.list[0].executionStatus, 'SUCCESS', 'SUCCESS');

console.log('\nTest O4: a batch gets one outcome per call, matched by id');
r = events([call(7, 'send_sms', { to: '+1' }), call(8, 'send_sms')], json(200, [
    { jsonrpc: '2.0', id: 8, result: { isError: true } },
    { jsonrpc: '2.0', id: 7, result: { isError: false } },
]));
assertEquals(r.list.length, 2, 'two events');
assertEquals(r.list[0].executionStatus, 'SUCCESS', 'call 7 SUCCESS (answers may come in any order)');
assertEquals(r.list[1].executionStatus, 'ERROR', 'call 8 ERROR');

console.log('\nTest O5: an event-stream answer is read');
const sse = 'event: message\r\ndata: {"jsonrpc":"2.0","id":9,\r\ndata: "result":{"content":[],"isError":true}}\r\n\r\n';
r = events(call(9, 'send_sms'), json(200, sse, { 'Content-Type': 'text/event-stream' }));
assertEquals(r.list[0].executionStatus, 'ERROR', 'SSE data lines joined → ERROR');

console.log('\nTest O6: when the answer cannot be read, the HTTP outcome stays');
r = events(call(10, 'send_sms'), json(200, 'not json'));
assertEquals(r.rec.mcp[0].status, undefined, 'no tool outcome on an unreadable body');
assertEquals(r.list[0].executionStatus, 'SUCCESS', 'HTTP 200 → SUCCESS');
r = events(call(11, 'send_sms'), json(200, { jsonrpc: '2.0', id: 11, result: { isError: true } }, { 'Content-Encoding': 'gzip' }));
assertEquals(r.rec.mcp[0].status, undefined, 'a compressed answer is not read');
r = events(call(12, 'send_sms'), json(200, { jsonrpc: '2.0', id: 99, result: { isError: true } }));
assertEquals(r.list[0].executionStatus, 'SUCCESS', 'an answer to another id does not count');
r = events({ jsonrpc: '2.0', method: 'tools/call', params: { name: 'send_sms' } }, json(202, ''));
assertEquals(r.rec.mcp[0].status, undefined, 'a notification (no id) has no answer');

console.log('\nTest O7: a non-2xx keeps its HTTP outcome, whatever the body says');
r = events(call(13, 'send_sms'), json(500, { jsonrpc: '2.0', id: 13, result: { isError: false } }));
assertEquals(r.rec.mcp[0].status, undefined, 'not read on a 500');
assertEquals(r.list[0].executionStatus, 'ERROR', 'HTTP 500 → ERROR');

console.log('\nTest O8: a forged status in a record is ignored unless it is a known outcome');
const forged = proxy.buildRecord(event, auth, {}, json(200, '{}').response, json(200, '{}').buf, 10, call(14, 'send_sms'));
forged.mcp[0].status = 'free';
const fe = metering.buildUsageEvent(metering.parseAccessLog(JSON.stringify(forged)), { id: 'cw-2', timestamp: 1700000000000 });
assertEquals(fe.events[0].executionStatus, 'SUCCESS', 'an unknown status falls back to the HTTP outcome');

console.log('\nTest O9: the MCP session is the upstream\'s, never the client\'s');
r = events(call(15, 'send_sms'), json(200, { jsonrpc: '2.0', id: 15, result: {} }, { 'Mcp-Session-Id': 'mcp_a56b3df3da' }));
assertEquals(r.rec.sessionId, 'mcp_a56b3df3da', 'the record keeps the Mcp-Session-Id the upstream answered with');
assertEquals(r.list[0].sessionId, 'mcp_a56b3df3da', 'the event carries it as sessionId');
r = events(call(16, 'send_sms'), json(200, { jsonrpc: '2.0', id: 16, result: {} },
    { 'Mcp-Session-Id': 'mcp_x', 'X-Aforo-Session-Id': 'sess-upstream' }));
assertEquals(r.list[0].sessionId, 'sess-upstream', 'X-Aforo-Session-Id wins over Mcp-Session-Id');
const clientRec = proxy.buildRecord(event, auth, { 'mcp-session-id': 'client-chosen' },
    json(200, '{}').response, json(200, '{}').buf, 10, call(17, 'send_sms'));
assertEquals(clientRec.sessionId, undefined, 'the client\'s Mcp-Session-Id request header is not used');
r = events(call(18, 'send_sms'), json(200, { jsonrpc: '2.0', id: 18, result: {} }));
assertEquals(r.list[0].sessionId, undefined, 'no session header → no sessionId');
const longId = 'm'.repeat(200);
r = events(call(19, 'send_sms'), json(200, { jsonrpc: '2.0', id: 19, result: {} }, { 'Mcp-Session-Id': longId }));
assertEquals(r.list[0].sessionId.length, 64, 'a session longer than 64 characters is hashed to 64, not dropped');
const r2 = events(call(20, 'send_sms'), json(200, { jsonrpc: '2.0', id: 20, result: {} }, { 'Mcp-Session-Id': longId }));
assertEquals(r2.list[0].sessionId, r.list[0].sessionId, 'the same long session hashes to the same id');
const batch = [call(21, 'send_sms'), call(22, 'check_balance')];
r = events(batch, json(200, [{ jsonrpc: '2.0', id: 21, result: {} }, { jsonrpc: '2.0', id: 22, result: {} }], { 'Mcp-Session-Id': 'mcp_batch' }));
assert(r.list.length === 2 && r.list.every((e) => e.sessionId === 'mcp_batch'), 'every call of a batch carries the session');
const initRec = proxy.buildRecord(event, auth, {}, json(200, '{}', { 'Mcp-Session-Id': 'mcp_init' }).response,
    json(200, '{}').buf, 10, { jsonrpc: '2.0', id: 23, method: 'initialize' });
assertEquals(initRec.sessionId, undefined, 'a request without tools/call records no MCP session');

console.log('\n── Results: ' + passed + ' passed, ' + failed + ' failed ──\n');
process.exit(failed > 0 ? 1 : 0);
