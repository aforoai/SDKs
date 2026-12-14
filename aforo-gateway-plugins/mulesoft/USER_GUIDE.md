# Aforo for MuleSoft — User Guide

**Version:** 3.4.0 · **Updated:** 2026-12-10 · **Audience:** engineers who own an API in Anypoint API Manager and sell it through Aforo.

Normally you do none of this by hand: when you connect your Anypoint org in Aforo and deploy an Aforo product to an API instance, Aforo publishes the policy to your Exchange and applies it with the right configuration. This guide explains what that does, how to do it manually, and how to check it.

## 1. What you get

- Every call must carry the end customer's **Aforo API key** in `x-api-key`. The policy checks it with Aforo, so one key works on every gateway Aforo supports; Anypoint client applications and contracts are not involved.
- A customer whose hard limit is used up gets **429** before your API is called (when quota is enforced).
- Every call that reaches your API is metered in Aforo, for API, AGENTIC_API, AI_AGENT and MCP_SERVER products. See the [README](README.md#product-types) for the rules per type.
- On MCP_SERVER products, a tool call your MCP server answers with `"isError": true` or a JSON-RPC `error` is metered `ERROR`, not `SUCCESS`, when the answer declares its length (see the [README](README.md#product-types)).
- Your API never sees the `x-api-key` header.

## 2. Requirements

- An API instance managed by API Manager on a **Mule 4.4+ runtime** (CloudHub, CloudHub 2.0, Runtime Fabric or a hybrid server), Java 8, 11 or 17. A basic-endpoint proxy or an application with API autodiscovery both work.
- Outbound HTTPS from the runtime to Aforo (`api.aforo.ai`).
- Your Aforo tenant id, an Aforo API key with scope `usage:ingest`, and the Aforo product id of what this API instance sells.

## 3. Configuration properties

The policy reads only these. Aforo's deploy sets them per API instance; in API Manager they are the policy's configuration form.

| Property | Default | What it does |
|---|---|---|
| `aforo-endpoint` | **required** | Ingest batch URL, `https://api.aforo.ai/v1/ingest/batch`. Its origin is the default origin of the two URLs below. |
| `aforo-api-key` | **required**, sensitive | The policy's own Aforo key (`usage:ingest`). Sent as `X-API-Key` on introspection, quota checks and ingest. Encrypted when your runtime has a gateway encryption key. |
| `aforo-tenant-id` | **required** | Your Aforo tenant id: `X-Tenant-Id` on the quota check, and part of the MCP idempotency key. |
| `aforo-product-id` | **required** | The Aforo product this API instance sells. A key whose `productIds` do not contain it gets 403. |
| `introspect-url` | origin of `aforo-endpoint` + `/api/v1/customer-keys/introspect` | Where keys are checked. |
| `key-header` | `x-api-key` | Request header carrying the end customer's key. Removed before your API. |
| `identity-cache-ttl-s` | `60` (max 3600) | How long an active key is trusted without asking Aforo; never past the key's `expiresAt`. The longest a revoked key keeps working. `0` asks on every call. |
| `identity-negative-ttl-s` | `10` (max 600) | How long an unknown or inactive key is refused without asking. |
| `identity-stale-ttl-s` | `900` (max 86400) | When introspection fails, an active answer up to this old is still used. |
| `identity-fail-open` | `false` | When introspection fails and no answer may be used: `false` answers 503; `true` lets the call through **unchecked and unmetered**. |
| `product-type` | `API` | `API`, `AGENTIC_API`, `AI_AGENT` or `MCP_SERVER`. |
| `default-metric` | `api_calls` | Metric of calls no mapping matches (an MCP tool call: `mcp_server.tool_invocations` unless this is set). On MCP, set it to the product's metric: Aforo refuses `mcp_server.tool_invocations` unless the tenant registered it. |
| `metric-mappings` | none | JSON array `[{"pathPattern": "^/v1/search", "method": "GET", "metricName": "searches"}]`, first match wins. `pathPattern` is a **Lua pattern**, as on Kong (`%d`, `%w`, `[...]`, `.-`, `^`, `$`; unanchored unless it starts with `^`); `%b`, `%f` and back-references are not supported and skip the rule. `method` is optional. |
| `quantity-header` | `X-Aforo-Quantity` | Upstream response header with the event quantity. |
| `agent-id` | the Aforo product id | AI_AGENT: the agent when the upstream sends no `X-Aforo-Agent-Id` and the key is not an agent credential (an agent credential always bills as its own agent). At most 36 characters. |
| `trace-id-header` | `X-Aforo-Trace-Id` | AGENTIC_API: upstream response header naming the trace. |
| `status-outcomes` | none | `{"404": "VALIDATION_FAILED"}` (or `404=VALIDATION_FAILED,429=ERROR`): `executionStatus` per HTTP status. |
| `token-metrics` | the AI Agent token units | JSON object naming the metric of each LLM token type your API reports in `x-aforo-*-tokens` response headers: `{"INPUT": "Agent Input Tokens", "OUTPUT": "...", "CACHE_READ": "...", "CACHE_WRITE": "...", "REASONING": "..."}`. A type left out, or given an unusable name, keeps its default (`Agent Input Tokens`, `Agent Output Tokens`, `Agent Cache Read Tokens`, `Agent Cache Write Tokens`, `Agent Reasoning Tokens`). See the README, [LLM token usage](README.md#llm-token-usage-350). |
| `exclude-paths` | `/health,/ready,/metrics` | Paths neither metered nor quota-checked (the key is still checked). An entry matches itself and the paths below it, not `/healthcare`. `none` meters every path. |
| `exclude-status-codes` | `401,403,429` | Statuses that produce no event. `none` meters every status. |
| `quota-enabled` | `false` | Ask Aforo before your API whether the customer is within quota for the metric the call bills; DENY answers 429. Aforo sets it for products with hard limits. |
| `quota-check-url` | origin of `aforo-endpoint` + `/api/v1/quota/check` | Where quota is checked. |
| `quota-timeout-ms` | `1500` (100–10000) | Quota check timeout. |
| `quota-fail-open` | `true` | When the quota check fails: `true` lets the call through, `false` answers 503. |
| `pending-max-entries` | `10000` (100–100000) | How many calls' usage may wait for delivery in the worker's memory. Past it new usage is dropped (`USAGE DROPPED: the pending store is full`). Also the most a restart can lose from the waiting usage. About 1 KB of heap per entry. |
| `pending-ttl-s` | `900` (60–86400) | How long usage may wait before the runtime discards it. Usage a failed delivery puts back starts a new lifetime. |

Values are rendered into the policy as text. A value must not contain `${` (Mule would read it as a property placeholder).

## 4. Install by hand

1. **Build** the jar ([README → Build](README.md#build)), or take `aforo-metering-3.4.0-mule-policy.jar` from the release.
2. **Publish** it to your Exchange as a policy: groupId = your Anypoint organization id, assetId `aforo-metering`, version `3.4.0`, with `aforo-metering.yaml` as the `policy-definition`. Either `./mvnw deploy -Danypoint.org.id=<org id>` from `aforo-metering/`, or Exchange → Publish new asset → Policy, uploading both files.
3. **Apply** it in API Manager → your API instance → Policies → Add policy → *Aforo Usage Metering*, filling in the properties above. Put it **first** in the policy order (it is the API's authentication). If browsers call the API, apply MuleSoft's CORS policy before it.
4. **Map** the product in Aforo (Aforo's deploy records the API instance id against the product).

Removing the policy from the API instance stops key checks and metering at once.

## 5. Check it

With a test key for a customer subscribed to the product:

```bash
curl -i https://your-api/v1/orders                                   # 401 No API key found in request
curl -i https://your-api/v1/orders -H "x-api-key: not-a-key"         # 401 Invalid authentication credentials
curl -i https://your-api/v1/orders -H "x-api-key: $KEY_OTHER_PRODUCT"   # 403
curl -i https://your-api/v1/orders -H "x-api-key: $KEY"              # your API's answer; usage appears in Aforo
```

Your API should not receive an `x-api-key` header. The full checklist, including quota, MCP and outage behaviour, is [`tests/policy-contract.md`](tests/policy-contract.md).

## 6. Upgrading from 2.x

3.0.0 is a rewrite and replaces the policy. What changes:

- **Identity**: 2.x took the customer from a JWT claim (`customer-id-claim`, `tenant-id-claim`, MuleSoft's JWT Validation policy) and emitted nothing without one. 3.0.0 takes it from the Aforo key via introspection. Remove the JWT-based setup for Aforo; a missing key is now refused (401).
- **Removed properties**: `customer-id-claim`, `tenant-id-claim`, `mcp-enabled`, `mcp-product-id`, `quantity-source`, `include-metadata` and the deprecated `product_type`, `default_metric`, `quantity_source`, `include_metadata`. MCP is now `product-type: MCP_SERVER`.
- **`metric-mappings`** is now Kong's JSON with Lua patterns (2.2.0 used `KIND|value|metric`).
- **`status-outcomes`** takes JSON (the CSV form still works).
- **AGENTIC_API** no longer reads the client's `traceparent` / `x-trace-id` for the trace, and a trace header no longer changes the product type.
- **MCP**: the agent is no longer `params._meta.agent_id` from the body, the session no longer the request's `Mcp-Session-Id`; batches bill every tool call and protocol messages bill nothing.
- New: 401/403/429/503 answers, the quota pre-flight, key removal, AI_AGENT events, upstream `X-Aforo-*` headers.

Publish 3.0.0 (or later) as a new version of the asset and re-apply it on each API instance; the 2.x configuration is not carried over. JWT validation and compound metering from the response body are not part of the MuleSoft integration; see the [README](README.md#not-part-of-this-policy).

## 7. Upgrading from 3.0.0

Publish 3.1.0 as a new version of the asset and update the policy on each API instance to it. The configuration properties are unchanged. What changes:

- Delivery waits a random 0–1 s, then 0–2 s, between attempts instead of a fixed 2 s, and waits for the ingestor's `Retry-After` when it is longer (at most 60 s).
- Events the ingestor marks `"retryable": true` are re-sent; `"retryable": false` events are dropped even if their message says "could not be stored".
- The log line for lost usage is now `USAGE NOT DELIVERED (<reason>)`.

**From 3.4.0 to 3.5.0:** publish and apply 3.5.0. One optional property is new, `token-metrics`; leaving it empty gives the default metric names. What changes:

- When your API answers with `x-aforo-*-tokens` response headers, each token type above 0 is billed as its own usage event with the call's customer and identity (README, "LLM token usage"). Without those headers nothing changes.
- Create the token metrics in your Aforo catalog first (`Agent Input Tokens`, ... or the names you set in `token-metrics`): the ingestor refuses an event whose metric it does not know.

**From 3.3.0 to 3.4.0:** publish and apply 3.4.0; properties are unchanged and no new property is needed. What changes:

- **A failed MCP tool is metered `ERROR`.** On `MCP_SERVER`, the policy reads your MCP server's answer to a `tools/call` that has an `id`. A JSON-RPC `error` makes the call `ERROR` (`TIMEOUT` for code `-32001`), a `result` with `"isError": true` makes it `ERROR`, any other `result` `SUCCESS`. Before, every tool call answered 200 was `SUCCESS`, so a buyer paid for tools that failed. In a batch each call is matched to its answer by `id`. JSON and `text/event-stream` answers are read.
- The answer is read only when it is 2xx, not compressed and declares its length (`Content-Length`) of at most 1 MiB; it is never changed. A chunked answer (a streamed SSE answer usually is) keeps the HTTP status outcome and still streams. If your MCP server can send `Content-Length` on tool answers, failed tools are detected; otherwise nothing changes for you.
- Non-MCP products, notifications and other MCP methods are unchanged.

**From 3.2.0 to 3.3.0:** publish and apply 3.3.0; properties are unchanged. What changes:

- **Each agent bills as itself.** On `AI_AGENT` and `MCP_SERVER`, a call made with an agent credential is billed to that agent (the `agentId` Aforo's introspection now returns), so a customer's agents are counted separately and their team budgets apply. Before, every call of an `AI_AGENT` product went under `agent-id` or the product id, and every MCP tool call under the customer, unless your API sent `X-Aforo-Agent-Id` (which still wins). Calls made with an `sk_live_` key bill as before.
- **Malformed MCP requests are refused.** On `MCP_SERVER`, a POST body that is not well-formed JSON-RPC 2.0 gets 400 with a JSON-RPC error (`-32700` Parse error or `-32600` Invalid Request) and never reaches your API. It used to reach your API unbilled. Well-formed requests, GETs, chunked or over-1 MiB bodies and excluded paths are unaffected. See the [README](README.md#product-types) for exactly what is refused.
- Keys cached by 3.2.0 are introspected again once after the upgrade.

**From 3.1.3 to 3.2.0:** publish and apply 3.2.0. Two optional properties are new, `pending-max-entries` and `pending-ttl-s`; leaving them empty gives the defaults. What changes:

- Under light traffic nothing: one call, one request, sent at once.
- Under load, usage waiting behind the 16 running deliveries goes out in one request of up to 500 events instead of one request per call.
- Usage a delivery could not send after 3 attempts is no longer lost at once. It goes back to the pending store and a later call's delivery sends it, with the same idempotency keys; after 3 put-backs it is dropped.
- More usage can wait: 10000 calls for up to 15 minutes by default, instead of 1000 calls for 5 minutes. Budget about 10 MB of heap, or lower `pending-max-entries`.
- The `USAGE NOT DELIVERED` and `USAGE DROPPED` log lines changed; see [Troubleshooting](#8-troubleshooting).

**What a restart loses.** Pending usage lives in the worker's memory. A runtime restart, a redeploy of the API or re-applying the policy loses the usage that was waiting (at most `pending-max-entries` calls) and the usage the running deliveries held (at most 16 × 500 events). Normally that is a few seconds of traffic. If you plan a restart during an Aforo outage, expect to lose what is waiting. The policy has no persistent or Anypoint MQ mode.

**From 3.1.2:** publish and apply 3.1.3; properties are unchanged. On `MCP_SERVER`, a POST whose body the policy does not read (chunked, or over 1 MiB) used to bill nothing. It now bills one `tools/call` with `toolName: unknown`, and the quota check covers it.

## 8. Troubleshooting

All log lines start with `[aforo-metering]`.

| Log line | Meaning |
|---|---|
| `policy not configured: …` (and every call gets 503) | a required property is empty |
| `introspection failed (HTTP 401: Aforo refused aforo-api-key …)` | the policy's key is wrong or lacks `usage:ingest` |
| `introspection failed (no response: …): using the cached answer` | Aforo unreachable; cached answers are used up to `identity-stale-ttl-s` |
| `introspection failed (…): answering 503` | Aforo unreachable and no usable cached answer |
| `quota check unavailable (…): failing OPEN` | quota not enforced while the check fails |
| `MCP request refused with 400 (JSON-RPC Parse error \| Invalid Request): …` | an MCP client sent a body that is not well-formed JSON-RPC 2.0; it got 400 and your API was not called. Fix the client |
| `could not read the MCP tool answer, so the HTTP status decides the outcome of its tool calls: …` | the runtime could not read your MCP server's answer for the tool calls' outcome; they are metered by HTTP status, as before 3.4.0, and the client's response is not affected. At DEBUG, `MCP tool answer not read (<reason>)` says why an answer was skipped (compressed, chunked, no `Content-Length`, over 1 MiB) |
| `could not remove the x-api-key header before the upstream` | the runtime refused the request rewrite; the call still went through, with the header |
| `USAGE EVENT REFUSED (permanent, not retried): <metric> <key>: <reason>` | the ingestor rejected an event (unknown metric, unknown customer, missing field) |
| `USAGE NOT DELIVERED (<reason>): N event(s) put back for a later call's delivery` | the ingestor did not take those events in 3 attempts (or the delivery failed). Nothing is lost yet: the next call's delivery sends them again, with the same keys |
| `USAGE DROPPED after 3 put-backs: <metric> <key> \| …` | those events failed in 4 deliveries in a row and are lost. The ingestor has been unreachable or refusing them for minutes |
| `USAGE DROPPED: the pending store is full (N entries waiting, pending-max-entries M)` | new usage is being dropped: the ingestor is down or slower than the traffic. Raise `pending-max-entries` if the worker has the memory |
| `USAGE MAY HAVE EXPIRED: a delivery started N s after its call, past pending-ttl-s` | deliveries are queueing for longer than usage is kept. The runtime gives no notice when an entry expires, so this is the only sign. Check the ingestor; raise `pending-ttl-s` |
| `USAGE LOST (<reason>; then the put-back failed: …)` | a delivery failed and its events could not be written back to the pending store |
| `could not look for other waiting usage (…); delivering this call alone` | the key listing failed; the call's own usage is still sent |
| `events skipped: unusable X-Aforo-… response header` | your API sent a header Aforo cannot use (too long, control characters) |
| `metric-mappings rule … skipped` | the rule has no `metricName` or uses an unsupported Lua pattern |

Repeating warnings (introspection, quota, pending store full, usage that may have expired, an MCP tool answer that could not be read) are logged at most once a minute.
