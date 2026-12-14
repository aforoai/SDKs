# Changelog — Aforo Metering MuleSoft Policy

Format follows [Keep a Changelog](https://keepachangelog.com); versioning follows [SemVer](https://semver.org). Version is declared in the `VERSION` file and in `aforo-metering/pom.xml`. This artifact ships on the shared `aforo-gateway-plugins` monorepo tag — see the repo-root `CHANGELOG.md` for the cross-plugin release record.

## [Unreleased]

## [3.5.0] — 2026-12-11

LLM token usage from response headers: the gateway header contract of aforo-metering-sdks `contract/LLM-USAGE-SPEC.md`, section 9. One new optional property, `token-metrics`. Without the headers nothing changes. Not yet verified on a live Anypoint org.

### Added
- **The policy bills the token usage your API reports.** Response headers `x-aforo-input-tokens`, `x-aforo-output-tokens`, `x-aforo-cache-read-tokens`, `x-aforo-cache-write-tokens` and `x-aforo-reasoning-tokens` (disjoint counts), `x-aforo-model` (cut to 128 characters) and `x-aforo-model-provider` (cut to 64). A count that is missing, empty or not a non-negative integer reads as 0; an unusable value is logged with `events skipped`. Each type above 0 adds one usage event to the call's events, in the order INPUT, OUTPUT, CACHE_READ, CACHE_WRITE, REASONING, with `tokenType`, `model`, `provider`, `quantity` = the count, `metadata.unit` = `tokens` and `idempotencyKey` = `{request id}:tokens:{TYPE}` (frozen to the policy's own request id, Rule 21). All counts 0: nothing is added. Request headers are never read.
- The token events bill to the call's customer with the call's identity (product type, agent, session, trace; on MCP_SERVER the first `tools/call`'s tool and outcome), so AI_AGENT and MCP_SERVER token events carry the fields the ingestor requires for those types. A call that bills nothing bills no tokens.
- They are part of the call's pending entry, so batching, retries, put-backs and the pending limits cover them as they cover the call's own events.
- **`token-metrics`**: a JSON object naming each type's metric; a type left out, or given an unusable name, keeps its default (`Agent Input Tokens`, `Agent Output Tokens`, `Agent Cache Read Tokens`, `Agent Cache Write Tokens`, `Agent Reasoning Tokens`). A value that is not a JSON object is ignored with a configuration warning.

### Notes
- The spec's compound event (one event with a `measurements` list, sent to `/api/v1/ingest/compound/batch`) is sent here in decomposed form, one usage event per measurement, because the compound request cannot carry `agentId`, `sessionId` or `toolName` (required for AI_AGENT and MCP_SERVER) and because the pending store and its retries then cover tokens unchanged. There is no provider response id in the header contract, so the events cannot dedupe against an SDK wrapper metering the same response; meter a response in one place.
- Tests: `policy.test.cjs` structure checks (the new property, the new idempotency key path), DataWeave cases for the `config` and `events` scripts; counts are in the pull request. Nothing was run on a Mule runtime.

## [3.4.0] — 2026-12-10

A failed MCP tool call was billed as a success. Configuration properties unchanged (no new property; the policy asset id stays `aforo-metering`). Same behaviour as Kong 2.8.5 (plugins #37) and Azure APIM 2.7.0 (plugins #47). Not yet verified on a live Anypoint org.

### Fixed
- **A failed MCP tool is metered `ERROR`, not `SUCCESS` (MCP_SERVER).** An MCP tool reports its own failure inside an HTTP 200: a JSON-RPC `error` object, or a `result` with `"isError": true`. The policy took `executionStatus` from the HTTP status only, so such a call was `SUCCESS`: the buyer paid for a tool that failed, and `OUTCOME_BASED` weights or a SUCCESS-only metric filter could not leave it out. The policy now reads the API's answer to a POST that carries a `tools/call` with an `id` and gives each such call the outcome Aforo's MCP SDKs report: `error` with code `-32001` → `TIMEOUT`, any other `error` object → `ERROR`, `result.isError: true` → `ERROR`, any other `result` → `SUCCESS`. A JSON answer (one message or a batch) and a `text/event-stream` answer (each event's `data:` lines are one JSON value) are read; in a batch each call is matched to its answer by `id` (the string `"1"` is not the number `1`). `statusCode` stays the HTTP status.
- The answer is read only when it is 2xx, not compressed (no `Content-Encoding`, or `identity`) and declares its length (`Content-Length`, no `Transfer-Encoding`) of at most 1 MiB, the same cap as the request body. It is read, never changed: nothing after `execute-next` sets the payload, and with Mule's repeatable streams the read opens its own cursor. Every other case keeps the HTTP status outcome, as before: a call without an `id` (a notification), a non-2xx answer, a compressed, chunked or larger answer, an answer that is not JSON or SSE, or one without the call's `id`. A failed read logs `could not read the MCP tool answer` at WARN, at most once a minute; a skipped answer logs its reason at DEBUG. When a call's answer is found it decides the outcome, as on Kong; `status-outcomes` applies to the other calls.
- New DataWeave script `mcp-answer` (whether the answer is read); the `events` script maps the answer to each tool call. The answer text is dropped before the async delivery, so waiting deliveries do not hold it.

### Known limits
- A chunked answer is not read, and most MCP servers stream SSE answers chunked: such a tool call keeps the HTTP status outcome (`SUCCESS` on a 200). Reading it in the policy would hold the response until the stream ends, and Mule gives DataWeave no way to read only the first 1 MiB of a stream. Kong 2.8.5 reads chunked and SSE answers as they pass.
- This closes the 3.0.0 known difference "no JSON-RPC error detection in MCP answers" for answers that declare their length.
- Tests: `policy.test.cjs` structure checks, DataWeave scripts and `flow.test.cjs` scenarios; counts are in the pull request. Nothing was run on a Mule runtime: that the response payload is a repeatable stream after `execute-next` and that the response attributes carry the API's `Content-Length` are what a live run must confirm (`tests/policy-contract.md` rows 23c-23h).

## [3.3.0] — 2026-12-03

Closes the two "partly" rows of the 2026-12-02 gateway × product-type check: AI_AGENT counted every agent of a customer under one id, and on MCP_SERVER a request body the policy could not read as JSON-RPC reached the API unbilled. Configuration properties unchanged. Not yet verified on a live Anypoint org.

### Changed
- **Each agent bills as itself (AI_AGENT, MCP_SERVER).** Introspection now returns `agentId` for an agent credential (pricing-service, same release). The policy keeps it with the cached answer and uses it as the event's `agentId`: AI_AGENT = upstream `X-Aforo-Agent-Id`, else the key's agent, else `agent-id`, else the product id; MCP_SERVER = upstream `X-Aforo-Agent-Id`, else the key's agent, else the customer. Before, all of a customer's agents were billed under `agent-id` or the product id (AI_AGENT) or the customer (MCP_SERVER), so per-agent session limits and the ingestor's agent → team lookup for budgets never saw the real agent. `sk_live_` keys, and an Aforo that does not send `agentId`, bill as before. An `agentId` longer than 36 characters or with control characters is ignored.
- **Malformed MCP request bodies are refused (MCP_SERVER).** A POST body the policy read that is not well-formed JSON-RPC 2.0 gets **400** with a JSON-RPC error (`{"jsonrpc":"2.0","id":null,"error":{...}}`) before the API is called, is not billed and not quota-checked: `-32700` Parse error for anything that is not JSON (or an empty body), `-32600` Invalid Request for JSON that is not one message object or a non-empty array of them, a message without `"jsonrpc": "2.0"`, a non-string `method`, a repeated `jsonrpc`, `method` or `params`, or a `tools/call` naming its tool twice. Such bodies used to reach the API unbilled, and a lenient MCP server ran the tool (W6.5 live finding, 2026-11-10). A batch with one bad message is refused whole; it used to bill only its good messages. The key is checked first (401/403 as before); excluded paths and unread (chunked, over 1 MiB) bodies are not affected. WARN `MCP request refused with 400` at most once a minute.
- Identity cache entries are version 2 (they carry `agentId`); entries cached by 3.2.0 are not used, so each key is introspected once more after the upgrade.

### Fixed
- **A repeated `"method"` key ran a tool unbilled.** DataWeave reads the first of a repeated JSON key and most JSON parsers (Node, Python) the last, so `{"jsonrpc":"2.0","method":"tools/list","method":"tools/call",...}` was seen here as `tools/list` (not billed) and run by the server as `tools/call`. It is now refused (above).

### Known limits
- Kong and Apigee still pass a malformed MCP body to the API unbilled.
- Tests: `policy.test.cjs` structure checks, DataWeave scripts and `flow.test.cjs` scenarios; counts are in the pull request. Nothing was run on a Mule runtime.

## [3.2.0] — 2026-11-13

Batching under load and put-back of undelivered usage (architecture re-check gap G362). Two new optional properties. Not yet verified on a live Anypoint org.

Decisions (Jay, 13 Nov 2026): batch only under load, no fixed size or age batching (a Mule policy has no timer); no Anypoint MQ mode, the pending store stays in memory.

### Changed
- **A delivery sends what is waiting, not only its own call's events.** Each call still stores its events under its request id and starts a delivery. The delivery claims that entry and any other unclaimed pending entry, up to 500 events and 1,000,000 characters (the ingest contract's default batch and its 4 MiB body target), and posts them in one request. Under light load nothing else is waiting, so the request is the call's own, byte for byte as before. Under load the calls queued behind the 16 running deliveries go out together and their own deliveries find nothing to do.
- **Claim by remove.** A delivery sends an entry only after its own `os:remove` of that key succeeded. The ObjectStore connector (1.2.2) runs `remove` under a per-key lock and raises `OS:KEY_NOT_FOUND` for a missing key, so two deliveries cannot both own an entry. Keys are write-once: a call's request id, or a new `pb-<uuid>` per put-back entry.
- **Undelivered events are put back.** After the third attempt, events that are still retryable go back to the pending store for a later call's delivery (entries of at most 50 events, each with a put-back count). After 3 put-backs an event is dropped with `USAGE DROPPED after 3 put-backs`. An unexpected delivery error puts back everything the delivery had claimed. Permanent rejects and refused batches are logged and dropped as before. Idempotency keys are minted in the `events` script only and never change on a resend or a put-back.
- **The pending store is configurable**: `pending-max-entries` (default 10000, was a fixed 1000-call backlog) and `pending-ttl-s` (default 900, was 5 minutes). The store stays `persistent="false"`.
- **No key listing on every call.** The call path reuses a count of the pending store taken less than 1 s ago (by a call or a delivery) and lists the keys itself only when that count is older or the store is four fifths full. The delivery lists the keys once, after it claimed its own entry, to find the others, and walks at most 500 of them. The store is no longer written during the attempts.
- New warnings: `USAGE MAY HAVE EXPIRED` (a delivery started later than `pending-ttl-s` after its call), `USAGE LOST` (a put-back failed). `USAGE NOT DELIVERED` now says how many events were put back; `USAGE DROPPED: the pending store is full` names the count and the limit.

### Fixed
- An ingestor error entry with a negative, fractional, repeated or out-of-range `index` could re-send the wrong event or the same event twice within a request. Such entries are ignored.

### Known limits
- A restart loses the pending store (at most `pending-max-entries` calls' usage) and what the running deliveries hold (at most 16 × 500 events). No persistent or Anypoint MQ mode.
- Put-back events wait for the next call's delivery. On an API that goes quiet they wait until traffic returns, or expire after `pending-ttl-s`.
- An expiry or a `maxEntries` trim inside the object store leaves no log line; `USAGE MAY HAVE EXPIRED` is inferred from a delivery's start time.
- One call's events are never split: an MCP batch with more than 500 tool calls is sent whole.
- Tests: `policy.test.cjs` structure checks, DataWeave scripts and the new `flow.test.cjs` scenarios; counts are in the pull request. Nothing was run on a Mule runtime.

## [3.1.3] — 2026-10-30

Fix from the wave 6 live test (F8). Configuration properties unchanged. Not yet verified on a live Anypoint org.

### Fixed
- **An MCP_SERVER POST whose body is not read is billed (F8).** Only a detected `tools/call` billed on MCP_SERVER, so a `tools/call` sent chunked or over 1 MiB billed nothing, although the WARN and the README said "metered as a normal request": a client could avoid billing with `Transfer-Encoding: chunked` (live: 22 such calls, 0 events). Such a POST now bills as one `tools/call` with `toolName: unknown`, under the tool-call metric (`metric-mappings`, then `default-metric`, then `mcp_server.tool_invocations`), and the pre-flight quota check covers it. It is one event, never a second one next to a parsed `tools/call`. A failed body read or a detection error is billed the same way. The log lines and docs say so.

### Known limits
- Fail-safe on purpose: with an unread body the policy cannot tell what the call is, so a chunked `initialize` or `tools/list` also bills one and can get a 429, and a chunked batch bills as one.
- Tests: `policy.test.cjs` 226/226 (two new structure checks), DataWeave 195/195 (four plan cases and one event case).

## [3.1.2] — 2026-10-28

Fixes from the second wave 6 review. Configuration properties unchanged. Not yet verified on a live Anypoint org.

### Fixed
- **MCP detection fails open again.** The 3.1.1 `mcp-body` transform sat only inside the access-check `try`, whose handler answers 503 (this policy is the API's authentication and fails closed there). A DataWeave error in that transform therefore refused the call. The MCP detection (the `mcp-body` script, the body read and the warning below) now has its own `try` with `on-error-continue`: an error is logged at WARN and the call is metered as a normal request.
- **"MCP request body not read" is throttled.** A client that always sends chunked `tools/call` bodies logged that WARN on every call. It now logs at WARN at most once a minute per reason, using the same per-kind throttle as the other warnings (the `aforo-state` object store), and at DEBUG in between.
- Tests: five structure checks (the `try`, its handler, the throttle); `policy.test.cjs` 224/224, DataWeave 190/190.

## [3.1.1] — 2026-10-28

### Fixed
- The MCP request body was read whenever `Content-Length` was absent (the guard defaulted it to 0), so a chunked `tools/call` request was read whole into memory however large. The body is now read only when the request declares its length (`Content-Length`, no `Transfer-Encoding`) and that length is at most 1 MiB; otherwise the call is metered as a normal request and a WARN names the reason. A non-numeric `Content-Length` is treated the same way (it used to fail the read and log a generic error). New DataWeave script `mcp-body` with 10 fixture cases; structure checks that the body is read in one place, behind that decision.

## [3.1.0] — 2026-10-28

Wave 6 (W6.5: G359, G361, G362). Configuration properties unchanged; see "Upgrading from 3.0.0" in the user guide. Includes the 3.0.2 fixes below. Not yet verified on a live Anypoint org.

### Changed
- **Delivery retries follow the transport spec** (`aforo-metering-sdks/contract/TRANSPORT-SPEC.md`): full-jitter backoff between attempts (base 500 ms, cap 30 s: a random 0–1 s before attempt 2, 0–2 s before attempt 3) instead of a fixed 2 s; the ingestor's `Retry-After` (delta-seconds, fractional allowed, or an HTTP date; unreadable values ignored) is used when longer, at most 60 s. The wait is an `until-successful` whose `millisBetweenRetries` the delivery script sets, so it runs on the runtime's scheduler and holds no thread. Attempts run in a `foreach` of 3.
- Per-event `retryable` from the ingestor decides what is re-sent; the "The event could not be stored" message prefix is only the fallback when the flag is absent.
- Whole-batch retry on no answer, 408, 429 and every 5xx, as the transport spec says; any other status is logged and dropped.
- A connection error or timeout on the ingest call is caught on that call (`HTTP:CONNECTIVITY`, `HTTP:TIMEOUT`) and retried like a 5xx, with the cause in the log; any other error ends the delivery at once.
- Log line `USAGE NOT DELIVERED after 3 attempts` is now `USAGE NOT DELIVERED (<reason>)`.

### Documentation
- README "Not part of this policy": JWT validation is not an Aforo MuleSoft feature (use MuleSoft's JWT Validation policy); compound metering and margin guard are not supported on MuleSoft. The installed policy calls no margin-guard or token-revocation endpoint.
- README "Delivery": one delivery per API call (a custom policy has no timer to batch calls); the per-call object store entry is in-memory retry state and the backlog count, not a durable queue; 401/403 from the ingestor lose usage; no 413 split.

## [3.0.2] — 2026-10-27

Released from the SDKs repo (aforoai/SDKs#68, commit `62165dd`) after the first live Anypoint run (CloudHub 2.0, Mule 4.13.1); organization-service bundles it. 3.1.0 includes these fixes.

### Fixed
- **Every call to Aforo failed inside the runtime.** The four `http:request`s (introspection, quota check, the two ingest flushes) stored the answer with `targetValue="#[{...}]"` next to `outputMimeType="text/plain"`; Mule could not pick an output type, the error handler recorded status 0, and the policy answered 503 on identity, failed open on quota and dropped events. Each `targetValue` now starts `output application/java ---`, and `policy.test.cjs` checks it.
- **MCP calls were never metered.** Reading the `tools/call` request body failed the same way and was swallowed. The expression names its output type, and a failed read is logged at WARN.

## [3.0.0] — 2026-10-22

The MuleSoft path rebuilt to match the Kong plugin (proven in prod) and the Apigee 3.0.0 shared flows. **Breaking**: see "Upgrading from 2.x" in the user guide. Not yet verified on a live Anypoint org.

### Source of truth
- The installable Mule 4 policy project (`aforo-metering/`: `pom.xml` with packaging `mule-policy`, `aforo-metering.yaml`, `src/main/mule/template.xml`, `mule-artifact.json`) now lives here. It existed only on the unmerged `sync/gateway-plugins-2026-10-02` branch, which organization-service's bundled 2.2.0 jar was built from.
- The 2.1.0 descriptors (`mule-policy.yaml`, `mcp-mule-policy.yaml`, `compound-metering-policy.yaml`, `margin-guard-policy.yaml`, `preflight-quota-policy.yaml`, `jwt-validation-config.yaml`) and the root `template.xml` are removed: they were never a deployable Anypoint format. They remain in git history.
- `mvn package` builds `aforo-metering-3.0.0-mule-policy.jar` from MuleSoft's public repository only (no Anypoint Exchange or EE credentials), with a fixed jar timestamp.

### Added
- **Identity by introspection** (the key is the Aforo key; Aforo pushes nothing into Anypoint):
  - the key from `key-header` (default `x-api-key`), checked with `POST {introspect-url}` `{"key"}` and the policy's own `X-API-Key`; `{"success","data"}` envelopes tolerated;
  - allowed only when `active` and `productIds` contains `aforo-product-id`; missing or inactive key 401, other product 403, JSON bodies;
  - cache by SHA-256 of the key: active 60 s (never past `expiresAt`), inactive 10 s; on introspection failure an active answer up to 900 s old, else 503 (`identity-fail-open` lets the call through unchecked and unmetered);
  - the key header is removed before the API (`propagateMessageTransformations` plus a rebuilt `HttpRequestAttributes`, as MuleSoft's `http-transform:remove-headers` does).
- **Pre-flight quota check** before `execute-next` (`quota-enabled`): `POST {quota-check-url}` `{customerId, metricName}` with `X-API-Key` and `X-Tenant-Id`, for the metric the call bills only. DENY: 429 with `Retry-After` = max(1, ceil(retryAfterMs/1000)) and `{message, retryAfter}`, upstream not called, not metered, never cached. ALLOW / WARN cached 1 s. No answer within `quota-timeout-ms` (1500): fail open, or 503 with `quota-fail-open=false`.
- **All four product types, as Kong / Apigee**: AGENTIC_API `traceId` from upstream `X-Aforo-Trace-Id`, else the gateway request id; AI_AGENT `agentId` / `sessionId` from upstream `X-Aforo-Agent-Id` / `X-Aforo-Session-Id`, `agent-id`, the product id and the request id; MCP_SERVER one event per `tools/call` (batches too), protocol messages never billed or refused, agent = upstream header else the customer, session = upstream `X-Aforo-Session-Id` else the upstream `Mcp-Session-Id` response header.
- Upstream `X-Aforo-Quantity` (`quantity-header`) and `X-Aforo-Metric`.
- `metric-mappings` as Kong's JSON `[{pathPattern, method, metricName}]` with Lua patterns; `status-outcomes` as JSON (CSV still read).
- **Delivery** reads the 202 body: events reported "The event could not be stored…" are re-sent, any other per-event error is logged and dropped; no answer, 5xx, 408, 429 re-send the batch; 3 attempts. At most 16 deliveries at once and 1000 calls waiting per policy instance.
- An API error (APIkit 404, 5xx) is metered too, and its response reaches the client unchanged.
- Repeating warnings are logged once a minute.
- Tests: `tests/dataweave.test.cjs` runs the template's DataWeave scripts under the open-source DataWeave CLI against `tests/fixtures/` (166 cases); `tests/policy.test.cjs` checks the package, the definition ↔ template contract, the flow order and the outbound calls. `tests/policy-contract.md` is the live checklist.

### Fixed
- **No events with Aforo keys**: 2.2.0 read the customer only from `authentication.properties.claims[customer_id]` / `sub` (a JWT), so with Aforo keys it emitted nothing.
- **AI_AGENT**: events had no `agentId` / `sessionId` and were all rejected.
- **AGENTIC_API**: the trace came from the client's `traceparent`, and a trace header turned API calls into AGENTIC_API.
- **MCP**: the agent came from the client's body and the session from the request; batches were not parsed; `initialize` / `tools/list` were billed; the metric was hard-coded.
- **Pre-flight**: there was none in the template (`preflight-quota-policy.yaml` was an unwired spec).
- **Delivery**: the 202's `data.errors` was ignored and nothing bounded concurrent deliveries.
- Product type, metric and quota are per API instance (the product it sells), from the policy configuration.
- Policy properties reach DataWeave as data, never as source text: a JSON value with quotes broke the 2.x scripts.

### Removed
- `customer-id-claim`, `tenant-id-claim`, `mcp-enabled`, `mcp-product-id`, `quantity-source`, `include-metadata` and the deprecated 2.1.0 aliases.

### Known differences from Kong / Apigee
- No `X-RateLimit-Warning` header on a quota WARN; no JSON-RPC error detection in MCP answers (status only); no `response_size` quantity.

## [2.2.0] - 2026-10-02

Merge of the two lines of work on this policy: the installable Mule 4 package from the working repository and the 2.1.0 ingestor-contract fixes from the public mirror (mirror work by Gowtham and Eswar).

### From the working repository
- The policy is an installable Mule 4 package, `aforo-metering/` (`pom.xml` with packaging `mule-policy`, `aforo-metering.yaml`, `src/main/mule/template.xml`, `mule-artifact.json`). It replaces the root `mule-policy.yaml` and `template.xml`, which 2.1.0 marked as not deployable. Both files are gone.
- Customer id from `authentication.properties.claims` (MuleSoft's JWT Validation policy), with `customer-id-claim` and `tenant-id-claim`.
- `executionStatus` on every event from the shared outcome table, with `status-outcomes` overrides (last entry for a code wins).
- `exclude-status-codes` (default `401,403,429`) and `exclude-paths` (default `/health,/ready,/metrics`); a value replaces the default, `none` meters everything.
- Idempotency key minted once per request, before the flow; up to three delivery attempts send the same bytes. The MCP key has no clock in it.
- AGENTIC_API classification from `traceparent` / `x-trace-id`.
- `tests/policy.test.cjs` (178 structural checks) and the `mulesoft-policy` CI workflow that builds the jar.

### From the mirror (2.1.0), ported into the package
- `product-type`: `productType` on every event, trimmed and upper-cased, default `API`. An MCP `tools/call` is `MCP_SERVER` only when the body names an agent; otherwise it keeps the configured type.
- `occurredAt` is shifted to UTC before it is formatted with a literal `Z`.
- No event for `OPTIONS`, for a customer id over 64 characters, or for quantity 0.
- `metricName` defaults to `api_calls` instead of `{method} {path}` (`default-metric`).
- `X-API-Key` is the only credential header. The package no longer sends `X-Tenant-Id` to the ingestor.

### Added in this release
- `metric-mappings`: `KIND|value|metricName` rules separated by `;` (`EXACT`, `PREFIX`, `CONTAINS`), first match wins, then `default-metric`. Same rule format as the Azure APIM Named Value.
- `default-metric` accepts `{method}` and `{path}`.
- `quantity-source` (`request_count` / `response_size`) and `include-metadata` are policy properties. `response_size` reads the response `Content-Length`; the body is not read.
- A 408 from the ingestor is retried, like a 429 and a 5xx. Any other 4xx is logged at WARN with the response body and not retried.
- A metric name that is empty or longer than 255 characters is not sent (WARN). Other skipped requests log `not metered: <reason>` at DEBUG.
- `vars.aforo.customerId` / `vars.aforo.tenantId` (the 2.1.0 identity source) are read when the verified claims name no customer.

### Deprecated aliases
Read only when the canonical property is empty.

| Canonical | Alias (2.1.0 `template.xml` placeholder) |
|---|---|
| `product-type` | `product_type` |
| `default-metric` | `default_metric` |
| `quantity-source` | `quantity_source` |
| `include-metadata` | `include_metadata` |

`${api_key}` and `${aforo_endpoint}` have no alias: `aforo-api-key` and `aforo-endpoint` are required, so an alias could never be read.

### What a 2.1.0 or package-1.0.0 user will notice
- Package 1.0.0 sent `metricName: "GET /v1/accounts/123"`. 2.2.0 sends `api_calls`. Set `default-metric` to `{method} {path}` to keep the old name.
- Package 1.0.0 sent no `productType` on standard events. 2.2.0 sends `API` (or `product-type`).
- An MCP `tools/call` without `params._meta.agent_id` is no longer sent as `MCP_SERVER`.
- `OPTIONS` requests are no longer metered.
- The Maven version is 2.2.0 (was 1.0.0), so the jar is `aforo-metering-2.2.0-mule-policy.jar`. An Exchange that holds 1.0.0 accepts 2.2.0 as a new version.
- `Retry-After` is not read: the wait between attempts stays at one second.

### Not run
- Nothing here has been applied on a Mule runtime. `mvn clean package` assembles the jar and `tests/policy.test.cjs` checks structure; neither evaluates DataWeave. Run `tests/policy-contract.md` on a test API first.

## [2.1.0] — 2026-10-01

### Added
- `product-type` property (default `API`, trimmed + upper-cased) in `mule-policy.yaml` / `mcp-mule-policy.yaml`, and `${product_type}` in `template.xml`: every event carries the `productType` the ingestor requires in production. A `tools/call` is `MCP_SERVER` only when both `toolName` and `agentId` are present (an MCP_SERVER event without `agentId` is rejected); otherwise the configured type.

### Fixed (occurredAt)
- `occurredAt` is shifted to UTC before formatting with a literal `Z` (`template.xml` and both descriptors; the descriptors mislabelled local time as `Z`).

### Status
- Marked **NOT PRODUCTION-READY** in the README and user guide: the YAML files are not a deployable Anypoint policy format and `template.xml` uses elements that do not exist in Mule 4 policies. A rebuild as a Mule 4 custom policy (mule-policy Maven project) or Flex Gateway PDK policy is required; the README lists what it needs. No full rewrite was attempted.

### Fixed (`template.xml` only, as a correct reference for the event contract)
- Docs: the example ingestor URL is now `https://api.aforo.ai/v1/ingest/batch`. `ingest.aforo.ai` is CloudFront in front of S3: a POST gets a 301 from AmazonS3 and never reaches the ingestor.
- Authenticates with `X-API-Key` (was `Authorization: Bearer`, which the ingestor rejects 401); `X-Tenant-Id` removed — the tenant comes from the key.
- Removed the spoofable `customer_id_source = header` path (`x-customer-id` request header) and the `authentication.clientId` fallback (an Anypoint client-app id, not an Aforo customer id). `customerId` comes only from `vars.aforo.customerId` (JWT-verified).
- No event for `OPTIONS`, an empty / > 64-char customer, or quantity ≤ 0.
- `aforo_endpoint` (a full URL) was used as `host=` with port 443; it is now the request `url`.
- `metricName` is `default_metric` (default `api_calls`) instead of `{method} {path}`; `occurredAt` uses a real offset instead of a literal `'Z'` on local time; only 2xx counts as success (4xx was treated as success and silently swallowed).

### Not fixed
- The YAML descriptors define no transport (no `X-API-Key` header) and still use route-shaped metric names; they are superseded by the required rebuild.

## [2.0.0] — 2026-06-29

Initial public distribution packaging for the MuleSoft policy — README, user guide, and a `VERSION` file pinned to the monorepo's 2.0.0 line.

The policy itself shipped under the monorepo's **v2.0.0 — 2026-04-23 security release** (2 CRITICAL + 2 HIGH tenant-ID IDOR findings — the highest-severity set across the five plugins). For MuleSoft specifically that release:

- `jwt-validation-config.yaml` declares `providedCharacteristics: [aforo-jwt-validated]`; `mule-policy.yaml`, `mcp-mule-policy.yaml`, `margin-guard-policy.yaml`, and `preflight-quota-policy.yaml` declare `requiredCharacteristics: [aforo-jwt-validated]`. Anypoint API Manager now enforces policy ordering — metering cannot be applied without JWT validation first.
- The metering DataWeave transformations source `customerId` from `vars.aforo.customerId` (set by JWT validation), and **emit an empty `events` array** if the authenticated identity is missing (fail-closed on billing; the upstream request still proceeds).
- `margin-guard-policy.yaml`: scope-ID + cache key from `vars.aforo.customerId`; tenant prefers the JWT-validated var, falls back to admin-pinned configuration.
- Added `tests/policy-contract.md`: 6 black-box HTTP contract tests for fork maintainers.

This documentation pass adds the version file and rewrites README + user guide to the standard structure; it did not change any policy logic.
