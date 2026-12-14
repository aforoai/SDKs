# MuleSoft policy 3.5.0 — live contract checklist

`dataweave.test.cjs` runs the policy's DataWeave under the DataWeave CLI, `flow.test.cjs` runs delivery scenarios on those scripts with a stand-in store and ingestor, and `policy.test.cjs` checks the template's structure. None runs a Mule runtime: custom policies need the Enterprise runtime with API Gateway. Run this checklist on a **test API instance** before rolling 3.0.0 out, and after any runtime upgrade.

## Setup

- A test API instance (a basic-endpoint proxy is enough) whose upstream echoes the request headers and can be told which response headers and status to return, e.g. a small mock that answers `X-Aforo-*` headers from query parameters.
- `aforo-metering` 3.5.0 applied with `aforo-endpoint`, `aforo-api-key` (scope `usage:ingest`), `aforo-tenant-id` and `aforo-product-id` for a test product; `quota-enabled: true`.
- Keys from Aforo: `KEY` (subscribed to the product), `KEY_OTHER` (active, another product), `KEY_NONE` (active, `productIds: []`), `KEY_REVOKED`, and for an AI_AGENT / MCP product an agent client secret (48 lowercase hex).
- Access to the tenant's ingested events in Aforo and to the runtime's log.

## Identity (MC1 / MC2)

| # | Request | Expect |
|---|---|---|
| 1 | no `x-api-key` | 401 `{"message":"No API key found in request"}`, upstream not called, no event |
| 2 | `x-api-key: nope` | 401 `{"message":"Invalid authentication credentials"}`; repeat within 10 s: no second introspection call |
| 3 | `KEY_OTHER` | 403; `KEY_NONE`: 403 |
| 4 | `KEY` | the upstream's answer; **the upstream did not receive `x-api-key`**; one event with `customerId` = the key's customer |
| 5 | `KEY` with `X-Customer-Id`, `X-Client-Id`, `X-Agent-Id` request headers | same customer as 4; none of those values on the event |
| 6 | revoke `KEY` in Aforo, call every 10 s | refused (401) within about 60 s |
| 7 | block the runtime's route to Aforo, call with `KEY` (seen in the last 15 min) | allowed (stale answer), one `introspection failed … using the cached answer` warning per minute |
| 8 | as 7 with a key never seen | 503 `{"message":"Access check unavailable"}`, `Retry-After: 5` |
| 9 | `identity-fail-open: true`, as 8 | allowed, no event |
| 10 | encrypted gateway (gateway encryption key set), repeat 4 | same as 4 (the encrypted `aforo-api-key` is resolved) |

## Quota (pre-flight)

| # | Setup | Expect |
|---|---|---|
| 11 | customer within quota | allowed; a second call within 1 s makes no quota call |
| 12 | customer at a hard limit (DENY) | 429, `Retry-After` = ceil(retryAfterMs/1000), body `{"message","retryAfter"}` with the same number; upstream not called; no event |
| 13 | top up, call again at once | allowed (DENY is never cached) |
| 14 | quota endpoint unreachable | allowed, `quota check unavailable … failing OPEN` warning; with `quota-fail-open: false`: 503 `{"message":"Quota check unavailable"}` |
| 15 | excluded path (`/health`) | no quota call, no event, key still required |

## Product types and events

| # | Product / upstream answer | Expect on the event |
|---|---|---|
| 16 | API, upstream sends `X-Aforo-Quantity: 3` | `quantity` 3, `executionStatus` SUCCESS |
| 17 | API, upstream 404 / 500 | one event, `statusCode` 404 / 500, `executionStatus` ERROR |
| 18 | API backed by an APIkit app, unknown resource | the app's 404 reaches the client unchanged; one event with 404 |
| 19 | AGENTIC_API, client sends `traceparent` | `traceId` = the event's `idempotencyKey` (not the traceparent); with upstream `X-Aforo-Trace-Id: g1`: `traceId` g1 |
| 20 | AI_AGENT, upstream `X-Aforo-Agent-Id: a1`, `X-Aforo-Session-Id: s1` | `agentId` a1, `sessionId` s1, `traceId` s1; without them, called with an `sk_live_` key: `agent-id` (else the product id) and the request id |
| 20b | AI_AGENT, no upstream headers; call once with agent A's client secret and once with agent B's (two agents of the same customer) | two events with the same `customerId`, `agentId` = A's agent id and B's agent id (as in the Aforo portal), not the product id |
| 21 | MCP_SERVER, batch with 2 `tools/call` + `tools/list`, agent client secret | 2 events, `toolName` each, `agentId` = the credential's agent id, `sessionId` = the upstream's `Mcp-Session-Id`; with an `sk_live_` key `agentId` = the customer |
| 22 | MCP_SERVER, `initialize` / `tools/list` / `ping` alone | allowed even when the customer is at a hard limit; no event |
| 23 | MCP_SERVER, body with `params._meta.agent_id: spoof` | `agentId` is not `spoof` |
| 23a | MCP_SERVER, bodies `{"method":"tools/call","params":{"name":"t"}}` (no `jsonrpc`), `{"jsonrpc":"2.0","id":1,"method":"tools/list","method":"tools/call","params":{"name":"t"}}`, `{"jsonrpc":` and an empty body, each with `KEY` | 400, `Content-Type: application/json`, body `{"jsonrpc":"2.0","id":null,"error":{"code":-32600,"message":"Invalid Request"}}` (-32700 `Parse error` for the last two); the upstream not called; no event; one WARN `MCP request refused with 400` per minute. Without a key: 401 |
| 23b | MCP_SERVER, `tools/call` sent chunked (`curl -H "Transfer-Encoding: chunked" --data-binary @call.json`) | the API answers normally; exactly one MCP_SERVER event with `toolName: unknown` and the tool-call metric, as for a call over 1 MiB; a customer at a hard limit gets 429; WARN `MCP request body not read (the request has Transfer-Encoding and no declared length)`; a second chunked call within 60 s logs that line at DEBUG only |
| 23c | MCP_SERVER, `tools/call` with `"id":1`; the upstream answers 200, `Content-Type: application/json`, with `Content-Length`, body `{"jsonrpc":"2.0","id":1,"result":{"content":[{"type":"text","text":"invalid number"}],"isError":true}}` | one event, `executionStatus` ERROR, `statusCode` 200. **The client gets the upstream's answer byte for byte**: same body (compare `sha256sum` of the body fetched through the gateway and straight from the upstream), same `Content-Length` and `Content-Type` |
| 23d | as 23c, answers `{"jsonrpc":"2.0","id":1,"error":{"code":-32602,"message":"bad"}}`, then `-32001`, then `{"jsonrpc":"2.0","id":1,"result":{"content":[]}}` | ERROR, then TIMEOUT, then SUCCESS |
| 23e | MCP_SERVER, batch of `tools/call` id 1 and id 2; the upstream answers `[{"jsonrpc":"2.0","id":2,"result":{"isError":true}},{"jsonrpc":"2.0","id":1,"result":{}}]` with `Content-Length` | 2 events: the first (id 1) SUCCESS, the second (id 2) ERROR |
| 23f | MCP_SERVER, the upstream answers `Content-Type: text/event-stream` with `Content-Length`, body `event: message` / `data: {"jsonrpc":"2.0","id":1,"result":{"isError":true}}` / blank line | ERROR; the client gets the same bytes |
| 23g | MCP_SERVER, the upstream streams a chunked SSE answer (a progress notification, 3 s pause, then the result with `"isError": true`) | the client sees the progress notification before the result (**the answer still streams**); the event keeps the HTTP outcome (SUCCESS); at DEBUG `MCP tool answer not read (the answer has Transfer-Encoding and no declared length)` or `(the answer has no usable Content-Length)` |
| 23h | MCP_SERVER, answers with `Content-Encoding: gzip`, then one over 1 MiB, then a 500 whose body has `"isError": false` | gzip and over 1 MiB: SUCCESS (HTTP outcome), and the client gets the gzip bytes and the large body intact; the 500: ERROR. No `could not read the MCP tool answer` WARN in any of 23c-23h |
| 24 | `metric-mappings` `[{"pathPattern":"^/v1/search","metricName":"searches"}]`, call `/v1/search?q=x` | `metricName` searches; quota checked for searches |

## Delivery

| # | Setup | Expect |
|---|---|---|
| 25 | normal | events visible in Aforo within seconds; response latency unchanged by delivery |
| 26 | an event the ingestor refuses (unknown metric) | `USAGE EVENT REFUSED (permanent, not retried): <metric> <key>: <reason>` once, not retried |
| 27 | ingestor refuses connections for about 1 s, then up | events arrive (retried after a random 0–1 s, then 0–2 s wait), no duplicates (same idempotency keys) |
| 27b | ingestor answers 429 with `Retry-After: 5`, then 202 | the next attempt is about 5 s later (not sooner); events arrive once |
| 27c | ingestor answers 202 with an error `"retryable": true` for one event | only that event is re-sent; `"retryable": false` events are logged as refused |
| 28 | ingestor down for minutes under load | `USAGE NOT DELIVERED (<reason>): N event(s) put back …` per failed delivery, later `USAGE DROPPED after 3 put-backs: …`, and with a small `pending-max-entries` (100) `USAGE DROPPED: the pending store is full` at most once a minute; API latency unaffected |

## Batching and put-back (3.2.0)

Set the runtime's log level for the policy to DEBUG for these: each delivery logs `delivering N event(s) from M pending entr(y|ies)`. Count the requests at the ingestor (or a mock in front of it).

| # | Setup | Expect |
|---|---|---|
| 29 | light load: one call a second for a minute | 60 ingest requests, each with one event; every DEBUG line says `1 event(s) from 1 pending entry`; each body is `{"events":[<the call's event>]}` |
| 30 | load: 200 concurrent calls for 30 s against an ingest mock that takes 2 s to answer 202 | far fewer ingest requests than calls; DEBUG lines with `N event(s) from M pending entries`, N up to 500 and never more; every call's `idempotencyKey` (its gateway request id) arrives exactly once across all requests |
| 31 | as 30, then compare with Aforo | events in Aforo = metered calls; no duplicates, none missing |
| 32 | ingest mock answers 503 for 60 s under steady traffic (5 calls a second), then 202 | `USAGE NOT DELIVERED (the ingestor answered HTTP 503): N event(s) put back …`; after recovery the put-back events arrive with their original `idempotencyKey`s, each once; nothing dropped while the outage is shorter than 4 failed deliveries |
| 33 | ingest mock answers 202 with one event `"retryable": false` and one `"retryable": true` on every attempt | the first is logged `USAGE EVENT REFUSED` once and never sent again; the second is re-sent 3 times, put back, and sent again by a later call |
| 34 | ingest mock answers 503 for 10 minutes under steady traffic | `USAGE DROPPED after 3 put-backs: <metric> <key> …` naming events from the start of the outage |
| 35 | `pending-max-entries: 100`, ingest mock that never answers, 50 calls a second | `USAGE DROPPED: the pending store is full (N entries waiting, pending-max-entries 100)` once a minute; API latency unaffected; the worker's heap stays flat |
| 36 | `pending-ttl-s: 60`, ingest mock that never answers, steady traffic for 5 minutes | `USAGE MAY HAVE EXPIRED: a delivery started N s after its call, past pending-ttl-s (60 s)` at most once a minute |
| 37 | apply the policy with `pending-max-entries` and `pending-ttl-s` left empty, then with 2500 and 120 | the policy deploys both times (the object store attributes render as numbers); with 2500 the limit in line 35's message is 2500 |
| 38 | restart the worker while the ingest mock is down and usage is waiting | the waiting usage is gone after the restart (expected: the store is in memory); calls after the restart are metered |
| 39 | two workers behind one load balancer, as 30 | each worker batches its own calls; every `idempotencyKey` still arrives exactly once |

## LLM token usage headers (3.5.0)

The upstream answers with `x-aforo-*-tokens` response headers (see README, "LLM token usage").

| # | Setup | Expect |
|---|---|---|
| 40 | `KEY`, upstream answers `x-aforo-input-tokens: 176`, `x-aforo-output-tokens: 172`, `x-aforo-cache-read-tokens: 1024`, `x-aforo-model: o4-mini-2025-04-16`, `x-aforo-model-provider: openai` | one ingest request with 4 events: the call, then `INPUT` 176, `OUTPUT` 172, `CACHE_READ` 1024 in that order, each with `tokenType`, `model`, `provider`, `metadata.unit: tokens` and `idempotencyKey` `{request id}:tokens:{TYPE}`; the response attributes carry the upstream's headers whatever their case |
| 41 | as 40 with `x-aforo-input-tokens: 12.5` | no `INPUT` event; WARN `events skipped: unusable x-aforo-input-tokens response header (not a non-negative integer)` |
| 42 | `KEY` sends `x-aforo-input-tokens: 999` as a **request** header, upstream sends none | only the call's event |
| 43 | AI_AGENT product, upstream sends `X-Aforo-Agent-Id`, `X-Aforo-Session-Id` and `x-aforo-output-tokens: 8` | the `OUTPUT` event has the call's `agentId`, `sessionId` and `traceId`; Aforo stores it (no "requires agentId" refusal) |
| 44 | `token-metrics: {"INPUT":"Test Input Tokens"}` (a metric the tenant has) | the `INPUT` event bills `Test Input Tokens`; the other types keep their defaults |

