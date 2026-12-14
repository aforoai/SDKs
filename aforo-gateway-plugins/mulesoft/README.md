# Aforo for MuleSoft (Mule 4 custom policy)

One custom policy, **`aforo-metering`**, that Aforo applies to an API instance in Anypoint API Manager. On every call it checks the end customer's **Aforo API key**, refuses a customer whose hard limit is used up (**429**), lets the call through, and sends the call's usage to Aforo after the response. Your API needs no Aforo code.

**Version:** 3.5.0 · Apache-2.0 · [Changelog](CHANGELOG.md) · [User guide](USER_GUIDE.md)

Target: **Mule 4 runtimes as API gateways** (CloudHub, CloudHub 2.0, Runtime Fabric, hybrid), Mule 4.4 or later, Java 8, 11 or 17. Flex Gateway is not covered (it needs a separate PDK policy).

> **Not verified on a live Anypoint org yet.** The billing logic runs under the open-source DataWeave CLI against its fixture cases, and the template's structure is checked statically (see [Tests](#tests)). See [What only a live runtime can prove](#what-only-a-live-runtime-can-prove).

## What Aforo deploys

Aforo's organization service does this when you connect your Anypoint org and deploy an Aforo product to an API instance. To do it by hand, see the [user guide](USER_GUIDE.md).

| What | Where | Notes |
|---|---|---|
| Policy asset `aforo-metering` **3.5.0** | your org's Exchange, groupId = your **Anypoint organization id** | the jar `aforo-metering-3.5.0-mule-policy.jar` plus its definition [`aforo-metering.yaml`](aforo-metering/aforo-metering.yaml) (classifier `policy-definition`) |
| The policy, applied to each API instance | API Manager, per API instance (and environment) | with the [configuration properties](USER_GUIDE.md#configuration-properties) for the Aforo product it sells: `aforo-product-id`, `product-type`, metrics, quota |
| The product ↔ API instance mapping | Aforo, `gateway_product_meterings` | provider `mulesoft`, `gateway_resource_id` = the API instance id |

Aforo pushes **no keys and no client applications** into Anypoint: Anypoint generates its own client ids, so the policy checks the Aforo key itself (below). One Aforo key works on every gateway Aforo supports.

## The single-key model

The end customer calls your API with the key they got from Aforo, in the `x-api-key` header (name: `key-header`):

```bash
curl https://api.example.com/v1/orders -H "x-api-key: sk_live_…"
```

- The key is either an `sk_live_…` / `sk_test_…` key from the storefront, or, for AI_AGENT and MCP_SERVER products, the **client secret** of an agent credential (48 lowercase hex characters). The policy does not judge the shape: Aforo does. Only a missing key, one longer than 1024 characters or one with control characters is refused without asking.
- The policy asks Aforo: `POST {introspect-url}` with `{"key": "<the key>"}` and `X-API-Key: {aforo-api-key}` (the policy's own `usage:ingest` key; the tenant comes from it). Aforo answers `{"active": true, "keyId", "customerId", "agentId", "subscriptionId", "subscriptionIds", "productIds", "productType", "scopes", "expiresAt"}` or exactly `{"active": false}`, bare or inside `{"success", "data"}`. `agentId` is the customer's agent when the key is an agent credential, else null (pricing-service sends it since 2026-12; an Aforo that does not is treated as null).
- **Allowed** only when the key is active and its `productIds` contain this API instance's `aforo-product-id`. The customer billed is the answer's `customerId`, never anything the client sends; for an agent credential the agent billed is the answer's `agentId` (see [Product types](#product-types)).
- The `x-api-key` header is **removed** before the request reaches your API (as Kong's `hide_credentials`).

## Responses

| Status | When | Body | Metered |
|---|---|---|---|
| **401** | no key | `{"message":"No API key found in request"}` | no |
| **401** | unknown, revoked, suspended, expired, another tenant's, or no live subscription (Aforo answers all of these `{"active":false}`) | `{"message":"Invalid authentication credentials"}` | no |
| **403** | active key whose subscriptions do not include this product (`productIds` may be `[]`) | `{"message":"This API key does not grant access to this API"}` | no |
| **400** | MCP_SERVER only: a POST body that is not well-formed JSON-RPC 2.0 (see [Product types](#product-types)), on a path that is not excluded; checked after the key | `{"jsonrpc":"2.0","id":null,"error":{"code":-32700,"message":"Parse error"}}`, or code `-32600` `"Invalid Request"` | no |
| **429** | the pre-flight quota check said DENY | `{"message": "<reason>", "retryAfter": <s>}`, header `Retry-After: <s>` = max(1, ceil(retryAfterMs / 1000)), 60 when Aforo gives none | no |
| **503** | Aforo's introspection did not answer and no cached answer may be used | `{"message":"Access check unavailable"}`, `Retry-After: 5` | no |
| **503** | the quota check did not answer and `quota-fail-open` is `false` | `{"message":"Quota check unavailable"}`, `Retry-After: 1` | no |
| **503** | the policy is missing `aforo-endpoint`, `aforo-api-key` or `aforo-product-id` | `{"message":"Aforo policy is not configured"}` | no |
| anything else | your API's own answer, unchanged | | yes (see exclusions) |

A refused call never reaches your API.

## Caching and revocation latency

| Cache | Where | How long |
|---|---|---|
| Active key | the policy (per worker, in memory, by SHA-256 of the key) | `identity-cache-ttl-s` = **60 s**, never past the key's `expiresAt` |
| Unknown / inactive key | the policy | `identity-negative-ttl-s` = 10 s |
| Active key | Aforo (server side) | 30 s, **evicted at once** on revoke, cancel, pause, suspend, resume, upgrade and downgrade |
| Unknown / inactive key | Aforo | 10 s |
| Quota ALLOW / WARN | the policy | 1 s (DENY is never cached) |

So **a revoked key or a cancelled subscription stops working at the gateway within about 60 s** (the policy's positive cache; Aforo's own cache is cleared at once). A new key, or a new subscription for a key that was refused, works within about 20 s (both negative caches). While Aforo's introspection is down, an active answer up to `identity-stale-ttl-s` (**900 s**) old is still used, so during an outage a revocation can take up to 15 minutes; with no usable answer the call gets 503 (or passes unchecked and unmetered with `identity-fail-open`).

## Product types

Trusted sources only: the introspected key, the policy configuration, the gateway's own request id, and your API's **response** headers, which a client cannot set. A response header that is present but unusable (control characters, or longer than Aforo allows) skips the event; it never falls back to another identity.

| `product-type` | Events per call | Type-specific fields |
|---|---|---|
| `API` (default) | 1 | none |
| `AGENTIC_API` | 1 | `traceId` = upstream `X-Aforo-Trace-Id` (name: `trace-id-header`), else the gateway request id (one call, one goal). The client's `traceparent` only travels in `event.trace`: it never names the trace and never changes the type. |
| `AI_AGENT` | 1 | `agentId` = upstream `X-Aforo-Agent-Id`, else the key's agent (the introspection answer's `agentId`: each of a customer's agent credentials bills as its own agent), else `agent-id`, else the Aforo product id. `sessionId` = upstream `X-Aforo-Session-Id`, else the gateway request id. `traceId` = `sessionId`. Request headers such as `X-Agent-Id` are never read. |
| `MCP_SERVER` | 1 per JSON-RPC `tools/call`, batches included; **0** for `initialize`, `tools/list`, `ping` and notifications, which are also never quota-refused (when the body could be read: see [Known differences](#known-differences-from-kong-and-apigee)) | `toolName` from the body (`unknown` when missing); `agentId` = upstream `X-Aforo-Agent-Id`, else the key's agent (as for AI_AGENT), else the customer (never `params._meta.agent_id`); `sessionId` = upstream `X-Aforo-Session-Id`, else the upstream's `Mcp-Session-Id` **response** header (hashed when longer than 64 characters). |

**MCP request bodies must be well-formed JSON-RPC 2.0.** On an `MCP_SERVER` product a POST body that the policy read (see [Known differences](#known-differences-from-kong-and-apigee) for bodies it does not read) is refused with **400** and a JSON-RPC error, before your API is called and without billing, when it is:
- not JSON, or empty: `-32700` `Parse error` (no comments, trailing commas, byte-order mark, `NaN` or text after the value);
- JSON but neither one message object nor a non-empty array of them, or any message without `"jsonrpc": "2.0"`, with a `method` that is not a string, or with `jsonrpc`, `method` or `params` given twice, or a `tools/call` whose `params` name the tool twice: `-32600` `Invalid Request`.

Without this, a lenient MCP server could run a tool the policy never billed: a body without `jsonrpc`, or one that repeats `"method"` (`tools/list`, then `tools/call`), since DataWeave reads the first of a repeated key and most JSON parsers the last. A batch with one bad message is refused whole. Excluded paths are not checked. The key is checked first, so a caller without a good key still gets 401 or 403. Each refusal is logged at WARN at most once a minute (`MCP request refused with 400`).

Every event carries `customerId`, `metricName`, `quantity`, `idempotencyKey` (a UUID the policy mints per call; for MCP `mcp:{tenant}:{id}:{n}:{tool}`; never a client header), `occurredAt`, `productType`, `executionStatus`, `endpointPath`, `httpMethod`, `statusCode`, `responseTimeMs`, `trace` (the client's trace headers, for correlation only) and `metadata` (`gateway: mulesoft`, `productId`, `keyId`, …).

- **Metric**: upstream `X-Aforo-Metric`, else the first matching `metric-mappings` rule (Kong's Lua patterns), else for a tool call the product's `default-metric` (unless it is `api_calls`) or `mcp_server.tool_invocations`, else `default-metric`, else `api_calls`. The pre-flight quota check asks about the same metric, minus the response header it cannot know yet.
- **Quantity**: upstream `X-Aforo-Quantity` (name: `quantity-header`; a positive number, rounded to 6 decimals), else 1.
- **`executionStatus`**, the table every Aforo gateway uses: 2xx/3xx `SUCCESS`, 408/504 `TIMEOUT`, 499 `CANCELLED`, 400/422 `VALIDATION_FAILED`, 401/403/429 `BLOCKED`, any other 4xx/5xx `ERROR`. `status-outcomes` overrides it per code. An MCP tool call answered 2xx takes the outcome of its JSON-RPC answer when the policy read it (below).
- **Not metered**: `exclude-paths` (default `/health`, `/ready`, `/metrics` and the paths below them), `exclude-status-codes` (default 401, 403, 429), CORS preflights. The key is still checked on excluded paths.

**A failed MCP tool is metered `ERROR`, not `SUCCESS` (3.4.0, as Kong 2.8.5).** An MCP tool reports its own failure inside an HTTP 200: `"result": {"isError": true, ...}`, or a JSON-RPC `error` object. On an `MCP_SERVER` product the policy reads your API's answer to a POST that carries a `tools/call` with an `id`, and gives each such call the outcome of the answer with the same `id`, as Aforo's MCP SDKs report it:

| Answer to the call | `executionStatus` |
|---|---|
| `error` object with `code` `-32001` (request timeout) | `TIMEOUT` |
| any other `error` object | `ERROR` |
| `result` with `"isError": true` | `ERROR` |
| any other `result` | `SUCCESS` |

- The answer is read only when it is 2xx, not compressed (no `Content-Encoding`, or `identity`) and declares its length (`Content-Length`, no `Transfer-Encoding`) of at most 1 MiB. It is read, never changed: your API's response reaches the client byte for byte.
- A JSON answer is one message or a batch; a `text/event-stream` (SSE) answer is read event by event (each event's `data:` lines, joined with newlines, are one JSON value). In a batch each call is matched to its answer by `id`; the string `"1"` and the number `1` are different ids.
- Everything else keeps the HTTP status outcome above: a call without an `id` (a notification), a non-2xx answer, a compressed, chunked or over-1 MiB answer, an answer that is not JSON or SSE, and a call whose `id` is not in the answer. A chunked answer, which is how a streamed SSE answer usually arrives, is not read, so it still streams to the client: see [Known differences](#known-differences-from-kong-and-apigee).
- When a call's answer is found, it decides the call's outcome, as on Kong; `status-outcomes` applies to the other calls. `statusCode` stays the HTTP status. Notifications, other MCP methods and the other product types are unchanged.
- Why it matters: `OUTCOME_BASED` pricing weights and SUCCESS-only metric filters can now leave a failed tool call out. Before, the buyer paid for a tool that failed.

### Optional upstream response headers

| Header | Effect |
|---|---|
| `X-Aforo-Quantity` | quantity of this call (tokens, minutes, …) |
| `X-Aforo-Metric` | metric of this call |
| `X-Aforo-Agent-Id` | agent (AI_AGENT, MCP_SERVER), at most 36 characters |
| `X-Aforo-Session-Id` | session (AI_AGENT, MCP_SERVER), at most 64 characters |
| `X-Aforo-Trace-Id` | goal / trace (AGENTIC_API), at most 128 characters |
| `Mcp-Session-Id` | MCP's own session header; the MCP session when `X-Aforo-Session-Id` is absent |
| `x-aforo-input-tokens`, `x-aforo-output-tokens`, `x-aforo-cache-read-tokens`, `x-aforo-cache-write-tokens`, `x-aforo-reasoning-tokens` (3.5.0) | LLM token usage of this call, see [LLM token usage](#llm-token-usage-350) |
| `x-aforo-model` (3.5.0) | the model those tokens were used on, at most 128 characters (longer is cut) |
| `x-aforo-model-provider` (3.5.0) | its provider (`openai`, `anthropic`, `google`, ...), at most 64 characters (longer is cut) |

### LLM token usage (3.5.0)

An API that knows the token usage of its answer (an LLM proxy, an agent backend) reports it in response headers, the gateway header contract every Aforo gateway reads (aforo-metering-sdks `contract/LLM-USAGE-SPEC.md`, section 9). The counts are already disjoint: a token is counted under one type only (cached input tokens are `cache-read`, not `input`; reasoning tokens are `reasoning`, not `output`).

- A count header that is missing, empty or not a non-negative integer (`-5`, `12.5`, `1e3`) reads as 0, and an unusable value is logged with `events skipped`. A count of 100000000000000 or more is dropped, as any quantity the ingestor would refuse.
- Each type with a count above 0 adds one event to the call's events, in the order `INPUT`, `OUTPUT`, `CACHE_READ`, `CACHE_WRITE`, `REASONING`. All counts 0: no token event.
- A token event has `tokenType`, `quantity` = the count, `model` and `provider` (when the API sends them), `metricName` from `token-metrics` (default `Agent Input Tokens`, `Agent Output Tokens`, `Agent Cache Read Tokens`, `Agent Cache Write Tokens`, `Agent Reasoning Tokens`), `metadata.unit` = `tokens`, and `idempotencyKey` = `{request id}:tokens:{TYPE}`.
- It bills to the same customer as the call and carries the call's identity (product type, `agentId`, `sessionId`, `traceId`; for MCP_SERVER the first `tools/call`'s `toolName` and outcome), so it passes the same checks; `executionStatus`, `statusCode` and the other common fields are the call's. A call that bills nothing (excluded, refused, an MCP request without `tools/call`) bills no tokens.
- The events wait and travel with the call's own events (same pending entry, same batches, same retries and put-backs).
- Each metric must exist in the tenant's Aforo catalog; the ingestor refuses an unknown metric for that event only.
- Request headers are never read: a client cannot report tokens.

## Delivery, latency and loss

- On the request path the policy adds at most one introspection call (1500 ms timeout) when the key is not cached, and one quota call (`quota-timeout-ms`, 1500 ms) when quota is enforced and not cached for that customer and metric.
- Usage is sent **after** the response, in an async scope: `POST {aforo-endpoint}` with `{"events": [...]}` and `X-API-Key: {aforo-api-key}`. The ingestor answers 202 `{"success":true,"data":{"accepted","failed","errors":[{"index","message"}]}}`:
  - an error with `"retryable": true` is transient: only those events are re-sent (from an ingestor that does not send the flag, a message starting "The event could not be stored" counts as retryable);
  - any other per-event error is permanent: logged (`USAGE EVENT REFUSED`) and dropped;
  - no answer (connection error, 10 s timeout), 408, 429 or any 5xx: the whole batch is re-sent;
  - any other status (401, 403, other 4xx, a redirect): logged (`USAGE EVENT REFUSED`, with the status and the number of events) and dropped. A wrong or revoked `aforo-api-key` therefore loses usage until it is fixed; the policy has no durable queue to hold it.
  - up to 3 attempts. The wait before attempt 2 is a random 0–1 s, before attempt 3 a random 0–2 s (full jitter, base 500 ms, cap 30 s), or the ingestor's `Retry-After` (seconds or an HTTP date) when that is longer, at most 60 s. The wait runs on the runtime's scheduler (an `until-successful` timed by the delivery script) and holds no thread. The idempotency keys never change, so a copy that did land is deduplicated, never billed twice.
- **Batching happens only under load.** Each call stores its events in an in-memory object store (the pending store) under its request id, and starts a delivery. A delivery takes its own call's events and whatever else is waiting unclaimed, up to **500 events** and 1,000,000 characters, and sends them in one request.
  - Light traffic: nothing else is waiting, so a call's usage goes out at once in its own request, byte for byte the request 3.1.x sent.
  - Under load: at most 16 deliveries run at once. The calls queued behind them are picked up together by the next delivery that starts, and their own deliveries then find nothing to do. Fewer, larger requests go out and the queue drains faster.
  - There is no "every N calls or T seconds" batch. A Mule 4 custom policy has no timer, so the last events of a quiet API would wait for the next call.
  - 500 is the ingest contract's default batch size (the endpoint accepts 1000); 1,000,000 characters keeps the body under the contract's 4 MiB target even at 4 bytes a character. An MCP call's events stay together, so one call with more than 500 tool calls is still sent whole.
- **No entry is sent by two deliveries.** A delivery owns a pending entry only when its own `os:remove` of that key succeeds: the ObjectStore connector runs `remove` under a per-key lock and raises `OS:KEY_NOT_FOUND` when the key is gone, so of two deliveries racing for one entry exactly one gets it and the other skips it. Keys are written once and never rewritten (a put-back gets a new key), so what the owner read just before the remove is what the entry held.
- **A failed delivery puts its events back.** Events still unsent after the third attempt (or when a delivery fails unexpectedly) go back to the pending store for a later call's delivery, with the same idempotency keys. Each event counts its put-backs; after 3 it is dropped with `USAGE DROPPED after 3 put-backs`, having been through 4 deliveries of up to 3 attempts. Permanently rejected events and refused batches are never put back. Put-back events wait for the next call: on an API that then goes quiet they are sent when traffic returns, or expire.
- **Limits.** At most 16 deliveries run at once per policy instance, and at most `pending-max-entries` calls' usage waits (default 10000); past that new usage is dropped with a `USAGE DROPPED: the pending store is full` warning. Waiting usage older than `pending-ttl-s` (default 900 s) is discarded by the runtime; a put-back starts a new lifetime. The policy does not split a batch on 413.
- **What a restart loses.** The pending store is in memory (`persistent="false"`, per worker): no usage survives a runtime restart, a redeploy of the API, or a policy change that re-applies the policy. Lost at that moment: the events waiting in the pending store (at most `pending-max-entries` calls' usage) and the events the running deliveries have claimed (at most 16 × 500). In normal operation both are a few seconds of traffic; during an ingestor outage they grow towards those limits. A persistent store or Anypoint MQ is not offered: CloudHub bills persistent object stores per operation.
- Warnings that could repeat on every call (introspection or quota unavailable, pending store full, usage that may have expired, an MCP tool answer that could not be read) are logged once a minute.

Sizing the defaults: a delivery ends within about 45 s when the ingestor does not answer (three 10 s timeouts and two jittered waits), or 150 s when it keeps sending the longest `Retry-After`. Usage therefore waits at most a few such rounds before it is sent or put back with a new lifetime, well inside 900 s. One call's entry is about 1 KB, so 10000 entries hold about 10 MB of heap and cover, for example, 100 calls a second through a 100 s ingestor outage. Raise `pending-max-entries` for more traffic or longer outages if the worker has the memory.

The pending store's size is counted from a key listing, since the ObjectStore has no size operation. A call does not list on every request: it reuses a count taken less than 1 s ago by any call or delivery, unless the store is four fifths full. Between two counts a burst can pass `pending-max-entries` by up to a second of traffic; the store's own `maxEntries` then discards the oldest entries without a log line.

## Build

```bash
cd aforo-gateway-plugins/mulesoft/aforo-metering
docker run --rm -v "$PWD":/src -v "$HOME/.m2":/root/.m2 -w /src eclipse-temurin:17 ./mvnw -B -ntp clean package
# -> target/aforo-metering-3.5.0-mule-policy.jar
```

Everything resolves from MuleSoft's public repository (`repository.mulesoft.org/releases`) and Maven Central: no Anypoint or Nexus EE credentials. The policy bundles the HTTP connector 1.10.3, the ObjectStore connector 1.2.2, the Java module 1.2.16 and the secure configuration property module 1.2.7. `./mvnw deploy -Danypoint.org.id=<org id>` publishes the jar and the definition to your Exchange (credentials in `~/.m2/settings.xml`, server id `exchange-server`).

## Tests

From `aforo-gateway-plugins/`:

```bash
# Structure: package, definition <-> template, flow order, outbound calls, docs
docker run --rm -v "$PWD":/src -w /src node:22 node mulesoft/tests/policy.test.cjs
# Billing logic: the template's DataWeave scripts under the DataWeave CLI 2.12.3,
# then the delivery scenarios built on them (needs Docker)
mulesoft/tests/run-dataweave.sh
```

- `dataweave.test.cjs` reads the scripts straight out of `template.xml` (the only copy) and runs them against [`tests/fixtures/`](tests/fixtures): configuration parsing and Lua patterns, the key and its hash, identity and cache decisions (fresh, stale, negative, `expiresAt`, failures, fail-open), quota decisions, the events of all four product types with MCP batches and protocol messages, when an MCP tool's answer is read and the outcome it gives each call (JSON, SSE, batches by `id`), and the ingestor's 202 handling.
- `flow.test.cjs` runs delivery scenarios with the same scripts and an in-memory stand-in for the pending store and the ingestor: one call sends one unchanged request; waiting calls go out in one request with their own keys; two deliveries stepped through 63 interleavings never send the same event; failed events are put back and sent once by a later call; permanent rejects are not put back; the 500-event cap. It also runs MCP tool calls from the request body through the answer read to their events (`request`, `mcp-answer`, `events`). The order of steps is restated in JavaScript, and `policy.test.cjs` pins the XML to that order.
- `policy.test.cjs` checks what the CLI cannot: the MCP tool answer is read only behind the `mcp-answer` decision, in its own `try`, and nothing after `execute-next` sets the payload; a delivery adds an entry to its request only after its own `os:remove` of that entry succeeded, the pending store is written under two kinds of key only, the store is not touched during the attempts, every property is declared and read exactly once, no property ever reaches DataWeave source text, the quota check and the key removal come before `execute-next`, a refusal never reaches `execute-next`, every variable read is written, the outbound calls' URLs and headers, and that the two copies of the metering block are identical.
- [`tests/policy-contract.md`](tests/policy-contract.md) is the checklist for a test API on a live runtime.

## What only a live runtime can prove

There is no Mule 4 runtime that runs a custom policy offline: policies need the Enterprise runtime with API Gateway, which is not on a public registry, so none of this was run on a runtime.

- That the gateway applies the policy: the Handlebars rendering of `={{property}}` attribute values (double braces HTML-escape, the XML parser decodes), the `{{#if encrypted}}` block, and encrypted `aforo-api-key` values.
- **Key removal**: `propagateMessageTransformations="true"` on `http-policy:source` and the Java module rebuilding `HttpRequestAttributes` without the header (what MuleSoft's own `http-transform:remove-headers` does). If the runtime refuses it, the call still goes through, with the header, and the policy logs `could not remove the x-api-key header`.
- **Refusals**: the listener building the 400/401/403/429/503 response from `HttpPolicyResponseAttributes`.
- That an API error (APIkit 404, 5xx) reaches the policy's `on-error-propagate` with the error response's status, and that propagating it leaves the client's response unchanged.
- **Reading the MCP tool answer** (3.4.0): that the payload after `execute-next` is a repeatable stream, so `payload.^raw` opens its own cursor and the client still receives the whole answer; that the response attributes carry the API's `Content-Length` / `Transfer-Encoding` / `Content-Encoding`; and that a `text/event-stream` payload can be read as raw bytes. If the read fails, the policy logs `could not read the MCP tool answer` and keeps the HTTP status outcome; the client's response is not touched.
- That the gateway's Handlebars renders the pending store's `{{#if}}…{{else}}…{{/if}}` attributes (checked here with Handlebars.js only; the gateway uses its own implementation).
- Batching under real load: that calls queue behind `async maxConcurrency="16"`, that a queued call's entry is claimed by an earlier delivery, and the `OS:KEY_NOT_FOUND` claim under real concurrency (read from the ObjectStore connector 1.2.2's code, not run).
- Object store, `async maxConcurrency`, `foreach` and `until-successful` behaviour (the retry wait relies on `millisBetweenRetries` being read as an expression on entry, which Mule 4.4+ does); per-worker caches on multi-worker deployments.
- How a 1.10.3 HTTP connector in the policy coexists with your application's own HTTP connector version.

## Not part of this policy

- **JWT validation.** Aforo ships no JWT policy for MuleSoft. If your API also accepts JWTs, use MuleSoft's own **JWT Validation** policy (as Kong's `jwt` plugin and Apigee's `VerifyJWT` are used on those gateways). This policy does not read JWT claims: the customer always comes from the Aforo key.
- **Compound metering from the response body** is not supported on MuleSoft: the policy does not read your API's answer for token counts. Your API can report LLM token usage in response headers instead ([LLM token usage](#llm-token-usage-350)), or send it with an Aforo SDK.
- **Margin guard** is not supported on MuleSoft.
- The 2.x YAML files for these (`compound-metering-policy.yaml`, `margin-guard-policy.yaml`, `preflight-quota-policy.yaml`, `jwt-validation-config.yaml`) were descriptions, not installable policies, and were removed in 3.0.0. The quota pre-flight is part of this policy (`quota-enabled`).

## Known differences from Kong and Apigee

- A quota WARN is not marked with `X-RateLimit-Warning` on the response (the response attributes are not rebuilt).
- The MCP request body is read for `tools/call` detection only when the request declares its length (`Content-Length`, no `Transfer-Encoding`) and it is at most 1 MiB. A POST that is chunked, or over 1 MiB, may be a `tools/call`, so it is billed as **one** `tools/call` with `toolName: unknown` and the tool-call metric, quota check included, and a WARN `MCP request body not read (...)` is logged, at most once a minute per reason (DEBUG in between). This is fail-safe: without it a client avoids billing by sending `Transfer-Encoding: chunked`. The cost is that a chunked `initialize` or `tools/list` bills as a tool call too and can get a 429, and a chunked batch bills as one. Clients that send `Content-Length` are unaffected. An error in the detection itself is logged at WARN and billed the same way; it never refuses the call. Mule gives DataWeave no way to read only the first 1 MiB of a repeatable stream without buffering all of it, so an undeclared length is not read at all.
- A malformed MCP request body (not JSON-RPC 2.0) is refused here with 400, as in Kong 2.8.5; Apigee passes it to the API unbilled.
- An MCP tool's answer is read for its outcome only when it declares its length (`Content-Length`, no `Transfer-Encoding`), at most 1 MiB, and is not compressed. A chunked answer, a streamed SSE answer among them, keeps the HTTP status outcome (`SUCCESS` on a 200): reading it in the policy would hold the response until the stream ends. Kong 2.8.5 reads chunked and SSE answers too, because it sees each chunk as it passes. Azure APIM 2.7.0 reads JSON answers only.
- Quantity comes from `X-Aforo-Quantity` or is 1; there is no `response_size` option.
- No CORS bypass: apply MuleSoft's CORS policy before this one if browsers call the API.

## Files

| Path | What |
|---|---|
| [`aforo-metering/pom.xml`](aforo-metering/pom.xml) | Maven `mule-policy` project |
| [`aforo-metering/aforo-metering.yaml`](aforo-metering/aforo-metering.yaml) | policy definition: the configuration form, every property |
| [`aforo-metering/src/main/mule/template.xml`](aforo-metering/src/main/mule/template.xml) | the policy, including the DataWeave scripts |
| [`aforo-metering/mule-artifact.json`](aforo-metering/mule-artifact.json) | minimum Mule version, Java versions |
| [`tests/`](tests) | structure tests, DataWeave CLI tests and fixtures, the live checklist |
