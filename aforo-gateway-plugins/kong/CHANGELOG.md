# Changelog — kong-plugin-aforo-metering

Format: [Keep a Changelog](https://keepachangelog.com). Versioning: [SemVer](https://semver.org).

The Kong plugin has one version: the rockspec's. `handler.lua`'s `VERSION` constant carries the same number. Releases are tagged `kong-vX.Y.Z`.

## [Unreleased]

## [2.9.0] - not yet released

Builds on 2.8.6 (below, also not yet released).

### Added
- **LLM token usage (`llm_usage_enabled`, off by default).** On a route to an LLM provider, each provider response becomes one compound event with disjoint token counts, sent to `POST /api/v1/ingest/compound/batch`, following aforo-metering-sdks `contract/LLM-USAGE-SPEC.md` (the rules the Node and Python wrappers and the other gateway plugins share). New module `llm-usage.lua`.
  - Reads OpenAI Chat Completions, OpenAI Responses, Anthropic Messages and Google Gemini `generateContent` / `streamGenerateContent` (SSE and the JSON-array form), streamed or not, recognised by the provider's own markers in the answer rather than the path: `object` `chat.completion` / `chat.completion.chunk`, `object` `response` or a `response.*` event, Anthropic `type` `message` with `role` `assistant` or its `message_start` / `content_block_*` / `message_delta` / `message_stop` events, Gemini `usageMetadata` or a candidate with `content.parts`. Any other answer on the route sends nothing, not even an estimate, so a search API's `{"candidates":[…]}` or a ticketing API's `{"type":"message"}` is never billed as tokens. A background Responses answer still `queued` or `in_progress` sends nothing either: OpenAI bills it when it completes. Counts: `INPUT` (without cache reads and writes), `OUTPUT` (without reasoning), `CACHE_READ`, `CACHE_WRITE`, `REASONING` (OpenAI reasoning, Anthropic `thinking_tokens`, Gemini thoughts), including OpenAI `cache_write_tokens` and Anthropic `output_tokens_details.thinking_tokens` (in a stream, from the final `message_delta`). One measurement per type above zero, in that order; no event when every count is zero.
  - A stream passes through unchanged and unbuffered: `body_filter` reads each chunk as it goes by and keeps only counts and character totals. A non-streamed answer is kept up to `llm_usage_max_body_bytes` (1 MiB); past that, its first and last 64 KiB, which hold the ids and the usage.
  - A stream that did not finish is billed from what it reported plus `ceil(characters / 4)` for a missing input or output count, marked `metadata.tokens_estimated` with the reason `aborted`, `timeout` (nothing from the upstream for the service's `read_timeout`), `error` or `no_usage`. The output estimate counts text, refusals, tool-call arguments and Anthropic thinking text (Anthropic's `output_tokens` includes thinking), not Gemini's thought parts. Cache and reasoning counts are never estimated; a non-2xx answer is never estimated.
  - `x-aforo-*-tokens`, `x-aforo-model` and `x-aforo-model-provider` response headers (section 9) win over the body when at least one count header holds a non-negative integer. A header such as `x-aforo-output-tokens: n/a` reads as 0 and does not hide the body's counts.
  - `correlationId` is the UUID v5 of `<provider>:<response id>` (canonical provider, so the gateway and an SDK wrapper metering the same response dedupe) only when the service's host is a provider's own (`api.openai.com`, `*.openai.azure.com`, `*.cognitiveservices.azure.com`, `api.anthropic.com`, `generativelanguage.googleapis.com`, `aiplatform.googleapis.com`, `*-aiplatform.googleapis.com`) or is listed in `llm_trusted_response_id_hosts`. Otherwise, and when the answer has no id, it is the UUID v5 of `aforo-request:<Kong request id>`. Some OpenAI-compatible servers reuse response ids (old Ollama answered `chatcmpl-0` to `chatcmpl-998`); keyed by such an id, a later call would have been dropped by the ingestor as a duplicate and not billed. `metadata.response_id` is sent either way. Customer identity as for every event (verified JWT or Kong consumer); none, no event. `session_id` / `trace_id` metadata come from the upstream's `X-Aforo-Session-Id` / `X-Aforo-Trace-Id` response headers only.
  - The plugin sends `Accept-Encoding: identity` upstream so the body can be read (`llm_usage_identity_encoding`, default on).
- **Compound delivery in the event buffer.** A destination pushed with `result_format = "compound"` has its own buffer (the format is part of its key; plain buffer keys are unchanged, so buffers kept across an upgrade are still found), batches of at most 500, and reads the ingestor's `results[]` (enveloped or bare): `retryable` events are sent again with the same id, `success: false` ones are dropped and counted as `ingestor_rejected`, and an answer without one result per event falls back to the batch rules (aforo-metering-sdks `contract/TRANSPORT-SPEC.md`, "Compound batches"). Shutdown sends use the same limit.
- Schema: `llm_usage_enabled` (false), `llm_usage_endpoint`, `llm_usage_request_event` (true), `llm_usage_identity_encoding` (true), `llm_usage_max_body_bytes` (1048576, 64 KiB-64 MiB), `llm_product_type` (`API`), `llm_trusted_response_id_hosts` (empty: only the providers' own hosts), `llm_input_metric` / `llm_output_metric` / `llm_cache_read_metric` / `llm_cache_write_metric` / `llm_reasoning_metric` (the `Agent … Tokens` units).

### Compatibility
- **In hybrid mode or on Konnect, update every data plane to 2.9.0 before the control plane gets the 2.9.0 schema.** The new fields have defaults, and a control plane that knows them stores those defaults in every aforo-metering config, also with `llm_usage_enabled` off. A data plane on an older plugin then refuses its whole configuration over the unknown fields and keeps running on the old one (this happened on 9 December 2026 with 2.8.4's fields). A config that sets an `llm_*` field needs the 2.9.0 schema on the control plane.
- With `llm_usage_enabled` off (the default) nothing changes: no request body is read for it, no header is sent upstream, no new buffer.
- With it on, the request's own event is still sent (`llm_usage_request_event: false` turns it off), and clients on that route get uncompressed answers.
- The rockspec is `kong-plugin-aforo-metering-2.9.0-1.rockspec`; the Dockerfile builds it.

### Tests
- 115 new specs (busted, `spec/llm_usage_spec.lua`), and the package-contents spec now reads the rockspec named after `handler.VERSION`. Every contract fixture (pinned copies in `spec/llm-fixtures/`, byte-identical to aforo-metering-sdks `contract/llm-fixtures/`, including the cache-write and thinking fixtures) gives the counts, model, provider, response id, service tier and estimation of `expected.json`, read whole and in 1-, 7- and 64-byte chunks; the spec's three correlation id vectors (real SHA-1 via the openssl CLI); counts and header parsing; a subtraction below zero (0, logged once); Gemini snake_case; Anthropic `message_delta` updating input; CR and CRLF split anywhere; multi-line `data`; request text in code points across every request shape; aborted, timeout, error and no-usage estimation; a usage chunk that arrived before a cut; a non-2xx and a non-LLM answer; non-JSON bodies kept not at all; oversized bodies and stream events in provider order and in another key order; compressed answers with and without headers; the event's exact shape; and through the plugin: the derived endpoint, `Accept-Encoding: identity`, a streamed answer passed through byte for byte, request-event on/off, no customer, a refused request, a failing reader falling back to headers, posts of at most 500 to the compound path, retryable / rejected / bare / short results, and separate buffer keys. Also: answers without the provider's markers (a search API's `candidates`, a ticketing API's `type: message`, an Anthropic `ping` alone, an oversized `type: message` without `role`) send nothing while the `x-aforo-*` headers are still read; queued and in-progress Responses send nothing; Anthropic thinking text is estimated as OUTPUT and Gemini thoughts are not; count headers holding no count fall back to the body; the trusted host list (exact, wildcard, any case, `*` alone matching nothing) and request-id keying for an untrusted service host, through the plugin too. busted 534/534 on LuaJIT 2.1; every file parses on LuaJIT 2.1.
- CI runs the suite on PUC Lua 5.1. Run on a local Kong 3.9 (DB-less, Aforo's image) against a fake OpenAI upstream and the mock ingestor: the plugin loads, a streamed answer reaches the client unchanged, each LLM call gives one event. Not run in front of a real provider or on Konnect.

## [2.8.6] - not yet released

### Fixed
- **A hard limit on a call count is no longer passed under load (#21).** An `ALLOW` was cached for `preflight_quota_cache_ttl_ms` and served by every worker while the ingestor had held one call for it, so under load more calls went through than the limit (found in the 9 December 2026 AWS load test; Kong caches the same way). The check now sends `batch` (`preflight_quota_batch`, default 10), and an `ALLOW` / `WARN` that carries `heldCalls` (usage-ingestor #168) serves at most that many requests: the count is spent with an atomic `incr` in `aforo_cache`, so all workers share it, and unspent calls are dropped after 30 s, inside the ingestor's 120 s hold. An answer without `heldCalls` is cached by time as before; `DENY` caching is unchanged.
- **An API key works only on the products it was bought for.** Aforo makes one Kong consumer per customer, holding all of that customer's key-auth credentials, with one `acl` group per product bought, so the `acl` plugin on a product's service let any key of the customer through on every product the customer had bought: a key bought for product A worked on product B. MuleSoft and Apigee check the key itself. Aforo's Deploy has always tagged the aforo-metering plugin instance `aforo-product-{productId}`; organization-service now also tags each key-auth credential it pushes (subscription keys and agent client secrets) `aforo-product-{productId}` for every product the key grants. When the request's credential (`kong.client.get_credential()`) has at least one `aforo-product-` tag, the plugin instance has at least one, and they share none, the request is refused **403** `{"message":"This API key does not grant access to this API"}` (the MuleSoft policy's words). It runs after JWT validation and before the malformed-MCP-body 400, the rate limit and the pre-flight quota check: the refusal is not billed and the ingestor is not asked. Every other case is unchanged: a credential without product tags, a plugin instance without them, a caller with no Kong credential (JWT), and tags that cannot be read (the key is let through and a warning is logged at most every 300 s; any error in the check does the same, never a 500). The instance's tags are read with `kong.plugin.get_id()` and `kong.db.plugins:select` and cached in `kong.core_cache` under the plugin's entity cache key (`conf.__key__`), which Kong invalidates when the plugin changes and purges on a DB-less or hybrid reconfigure (300 s TTL as a backstop; after a failed read a worker reads again after 10 s). Only a credential with product tags costs a lookup.
- **`Retry-After` on a pre-flight `DENY` is the real time until the limit resets.** It was capped at 60 s along with the `DENY` cache, so a customer out of a monthly hard limit (`retryAfterMs` of about 22 days) was told `Retry-After: 60`, counting down to 0 and starting again. MuleSoft sends the real value. The header and the body's `retryAfter` are now `ceil(retryAfterMs / 1000)`: at least 1, at most a year (366 days; a larger or infinite value is not a wait), 5 when the answer has none. A `DENY` is still cached for at most 60 s, so a top-up or a plan change takes effect within a minute; the cache entry keeps the reset moment apart from its own expiry, so an answer from the cache gives the real time left too. An entry cached by 2.8.5 (a reload keeps the dict) is still read.

### Added
- Schema: `preflight_quota_batch` (integer, default 10, 1-100). A Konnect control plane needs the 2.8.6 schema before a config sets it; with the default it does not have to be set.

### Compatibility
- The per-key check and the `Retry-After` change add no schema field and no setting: nothing to upload to a Konnect control plane for them, and no data plane is sent a field it does not know.
- The per-key check takes effect once organization-service tags the credentials it pushes (changed alongside this release), and only for keys Aforo pushes from then on. A key already on Kong is untagged and keeps the per-customer behaviour (it works on every product its customer bought) until Aforo pushes it again; so does a key added by hand without `aforo-product-` tags. A plugin instance without `aforo-product-` tags checks no key per product.
- A client that slept for `Retry-After` now waits until the limit resets (days for a monthly limit) instead of retrying every minute. A top-up or a higher limit still lets the next call through within a minute.

### Tests
- 11 new specs and 1 rewritten (busted, `spec/access_spec.lua`): a key tagged for this product passes and is checked and billed; a key tagged only for another product gets the 403 body, is not billed, never reaches the quota check, and is refused before the malformed-MCP-body 400; an untagged key (no tags, JSON null, only `aforo-managed`) and a plugin without product tags pass without a 403; a JWT caller with no credential is not checked; a failed read lets the key through, logs once and reads again after 10 s; a read that raises, no plugin id or no cache never fails the request; the plugin id comes from `conf.__plugin_id` without `kong.plugin.get_id`; the tags are cached under `conf.__key__` with a 300 s TTL and re-read after Kong invalidates that key. Pre-flight: a cached `DENY` answers the real time left and still expires at 60 s; a monthly limit answers 1900800 s, 1900770 s from the cache 30 s later, and asks again after 60 s; an absurd `retryAfterMs` is capped at a year; a 2.8.5 cache entry is still read. 10 of the 12 fail on the code before this change; the other 2 check that untagged keys and JWT callers behave as before. busted 418/418 on Lua 5.1 (as CI) and on `kong:3.4` (LuaJIT 2.1); every file parses on LuaJIT 2.1.
- Live, with these files mounted into the image: Kong 3.4.2 DB-less, Kong 3.4.2 with Postgres, and Kong Gateway 3.16.0.1 DB-less. On each, a key tagged for product A gets 403 on product B and 200 on A; keys for B, for A and B, an untagged key, and any key on an untagged plugin get 200; no key gets key-auth's 401; a `DENY` of 1900799750 ms answers `Retry-After: 1900800` and, from the cache 3 s later, 1900797; a refused key on the quota-checked product made no quota call. Tag changes took effect at once through `POST /config` (3.4 DB-less) and through Admin API `PATCH` of the plugin's and the credential's tags (3.4 with Postgres). With Postgres stopped and a plugin's tags not yet cached, the key was let through with one warning. Not run on Konnect.

## [2.8.5] — 2026-12-03

### Fixed
- **An MCP tool that fails inside an HTTP 200 is metered `ERROR`, not `SUCCESS`.** MCP tools report failure in the JSON-RPC answer (`isError: true`, or an `error` object) with status 200, and the plugin took `executionStatus` from the HTTP code only. A failed call was billed as a success, and `OUTCOME_BASED` weights or a SUCCESS-only metric filter could not leave it out. Found in the 2026-12-02 live Kong MCP test (an SMS tool refusing an invalid number). A new `body_filter` phase keeps the answer to a POST that carries a `tools/call` with an id (at most 1 MB; every chunk is passed through unchanged, so SSE still streams). On a 2xx each call gets the status Aforo's MCP SDKs send: error `-32001` → `TIMEOUT`, any other `error` → `ERROR`, `result.isError` → `ERROR`, otherwise `SUCCESS`. JSON and `text/event-stream` answers are read, a batch per call. A call whose answer is not seen keeps the HTTP status (compressed or over 1 MB, not JSON or SSE, a stream closed before the answer). Non-2xx answers are unchanged.
- **A malformed MCP request is refused, not passed to the API unbilled.** On an `MCP_SERVER` product a POST body that is not JSON-RPC 2.0 gets 400 with a JSON-RPC error (`-32700` Parse error: not JSON or empty; `-32600` Invalid Request: not one message or a non-empty array, no `"jsonrpc": "2.0"`, a `method` that is not a string). It runs after key-auth/acl and JWT validation, and not on `exclude_paths`. Responses a client sends to server requests (`id` with `result`/`error`) are accepted. Same rule as MuleSoft 3.3.0.
- **An MCP POST body over 1 MB bills as one `tools/call`** (`toolName: unknown`, quota check included), as MuleSoft does. It was not read, so not billed, and still reached the API: padding a tool call past 1 MB made it free.
- The request's JSON-RPC body is parsed once per request and shared by the pre-flight check, the answer capture and the log phase (it was parsed twice).

### Compatibility
- No schema change and no new setting: a Konnect control plane with the 2.8.3 or 2.8.4 schema takes this handler as is.

## [2.8.4] — 2026-12-01

The token audience is required (G326, 11 Nov 2026 architecture re-check). **Breaking for a config with `jwt_validation_enabled = true` and no `jwt_audience`.** Configs without JWT validation are not affected.

### Before you upgrade
Set `jwt_audience` on every aforo-metering plugin that has `jwt_validation_enabled = true`, while still on 2.8.3 (2.8.0 and later already accept the field and check it):

```yaml
config:
  jwt_validation_enabled: true
  jwt_audience: [https://api.aforo.ai]
```

`https://api.aforo.ai` is what Aforo's issuer writes into every OAuth access token since organization-service #171 (merged 2026-11-13; setting `aforo.oauth.token.audience`, env `AFORO_OAUTH_TOKEN_AUDIENCE`). If your organization-service overrides it, use that value: decode a token from `POST /oauth/token` and read `aud`. Then send a request with a fresh token and check it is not answered 401 `INVALID_AUDIENCE`. Only then install 2.8.4.

Without that step: a config already in the database loads, and every JWT is answered **500 `AUDIENCE_NOT_CONFIGURED`**. In DB-less mode Kong refuses the declarative file and does not start or reload.

### Changed (breaking)
- **`jwt_audience` is required with `jwt_validation_enabled`**, the way `jwt_issuer` has been since 2.8.0. Before, an unset `jwt_audience` skipped the `aud` check, because Aforo's issuer wrote no `aud`; tenant binding stopped a token being used on another tenant's gateway but not on another service of the same tenant. The schema now refuses a new or changed config with JWT validation on and no audience. A stored config still loads, and the handler refuses JWTs with 500 `AUDIENCE_NOT_CONFIGURED` and a throttled warning. There is no default value: the audience says which API the gateway fronts, so an operator has to choose it.

### Added
- `jwt_audience_check_disabled` (boolean, default `false`): skip the `aud` check when `jwt_audience` is not set. The explicit opt-out, like `jwt_issuer_check_disabled`. Ignored when `jwt_audience` is set.
- `jwt_audience_allow_missing` (boolean, default `false`): accept a token that has no `aud` claim, with a warning at most every 300 s. For a rollout where tokens minted before the issuer wrote `aud` are still in use; Aforo's access tokens live 15 minutes, so Aforo-issued tokens do not need it. A token whose `aud` names something else is refused either way, and so is an empty `aud` (`""`, `[]`).
- The schema gains those two fields. In hybrid mode or on Konnect, update the data planes to 2.8.4 before the control plane's copy of the schema, so no data plane is sent a field it does not know.

### Unchanged
- `aud` is a string or an array of strings and must equal one of `jwt_audience` exactly. A wrong or missing `aud` is still 401 `INVALID_AUDIENCE`.

### Tests
- 8 new specs: `aud` missing, JSON null, empty, wrong, string and array; the token organization-service mints against its default audience; `jwt_audience_allow_missing` (missing accepted with a warning, wrong still refused); no audience configured (500, for `null` and `[]`) and the opt-out; the opt-out does not switch off a configured audience; the schema check and the three defaults. The older JWT specs now configure an audience and sign tokens with `aud`. busted 391/391 on Lua 5.1 (as CI); every file parses on LuaJIT 2.1. Not run on a live gateway.

## [2.8.3] — 2026-11-25

Fixes from the 11 Nov 2026 architecture re-check (G324, G334). Redeploy the plugin. One new setting, on by default.

### Changed (customers will notice)
- **Prepaid customers fail closed when the pre-flight quota check cannot answer** (G334). The ingestor's `POST /api/v1/quota/check` answer carries `"prepaid"` (usage-ingestor #142, live since 2026-11-16): `true` when a wallet pays for the customer's usage first (a billable subscription on a PREPAID or HYBRID offering), `false` when every billable subscription is POSTPAID, left out when it does not know. The plugin keeps the last `true` per tenant and customer in `aforo_cache` for 7 days, refreshed by every answer that repeats it; `false` removes it and an answer without the field changes nothing. On a timeout, an error, a non-200, an unreadable answer or an open breaker, such a customer now gets the same **503** `{"message":"Quota check unavailable"}` with `Retry-After: 1` that `preflight_quota_fail_open = false` gives, even when `preflight_quota_fail_open` is `true`. Other customers, including one the plugin has no answer for yet, follow `preflight_quota_fail_open` as before. It is per customer, not per metric, because the ingestor decides it per customer. The new setting `preflight_quota_prepaid_fail_closed` (default `true`) set to `false` restores the 2.8.2 behaviour. Only matters with `preflight_quota_enabled`.
- The schema gains that field. In hybrid mode or on Konnect, update the data planes to 2.8.3 before the control plane's copy of the schema, so no data plane is sent a field it does not know.

### Fixed
- **Metric mappings are decoded once per worker** (G324). With `mappings_url` set, the cached mappings JSON was read from shared memory and decoded on every metered request (and on every pre-flight check). Each worker now keeps the decoded table with the string it came from, per tenant and `mappings_url`, and decodes again only when the string in shared memory differs. A rewritten, evicted or deleted table is seen at once, as before; the cached table is only read, never handed out.

### Docs
- README and user guide: the pre-flight quota check asks about 1 unit when the quantity comes from the response (`response_size`, `X-Aforo-Quantity`), so the last call before a quota runs out can overshoot it by the rest of its quantity. A known limitation, now written down.

### Tests
- 13 new specs: mappings decoded once across requests, again after a change, a missing / deleted / unreadable table, one table per tenant and URL; prepaid refused 503 on timeout, non-200, unreadable answer and open breaker, postpaid and unknown customers still let through, the flag learned from DENY and the `{data}` envelope, cleared by `false`, kept by an answer without it, per tenant and for 7 days; `preflight_quota_prepaid_fail_closed = false`; `preflight_quota_fail_open = false` unchanged; a refused call not metered; the schema default. busted 383/383 on Lua 5.1 (as CI), on `kong:3.4` (LuaJIT 2.1), and on Kong Gateway 3.14.0.15 and 3.16.0.1.

## [2.8.2] — 2026-10-28

Fixes from the second wave 6 review. Redeploy the plugin; no configuration change.

### Fixed
- **Key-auth plus the plugin's own JWT without `key_id` was not rate limited** (regression in 2.8.1). 2.8.1 skipped the key-auth credential whenever a verified JWT was present, including a token this plugin verified (`jwt_validation_enabled`). Now only a token Kong's jwt plugin verified skips the credential (there it is the shared jwt_secrets row). With the plugin's own JWT and no `key_id`, a key-auth credential on the request is used; without one the request is not rate limited and the "without a verified key_id" warning is logged.
- **Docs: Redis Cluster.** The 2.8.1 notes said rate limiting works on Redis Cluster. It works on ElastiCache Serverless, a proxy that routes each command to its shard, or a single-shard Redis. The plugin does not follow `MOVED`, so one node of a multi-shard classic cluster still fails open for keys on other shards. README, user guide (new troubleshooting row) and the 2.8.1 entry are corrected.
- Tests: two rate-limit identity specs (one fails on 2.8.1). busted 370/370 on LuaJIT 2.1.

## [2.8.1] — 2026-10-28

Fixes from the wave 6 review. Redeploy the plugin; no configuration change.

### Fixed
- **Rate limiting on ElastiCache Serverless and cluster proxies.** One EVALSHA touches every tier's counter keys, and those keys had no hash tag, so a cluster refused the script with CROSSSLOT and the check failed open with a throttled warning: HARD limits were never enforced there. Counter keys are now `ratelimit:count:{tenantId:scope}:{window}:{epochWindow}` (one hash tag per check). Nothing else reads them; the old keys expire on their own, so counts restart once at upgrade. A CROSSSLOT refusal now has its own error-level log line that says HARD limits are not enforced; other script refusals log at error level too. This works on ElastiCache Serverless, a proxy that routes each command to its shard, or a single-shard Redis. The plugin does not follow `MOVED`: connected to one node of a multi-shard classic cluster, keys on other shards still fail open (see 2.8.2).
- **Rate-limit identity on Kong-jwt routes.** With no verified `key_id`, the plugin fell back to `kong.client.get_credential()`, which on a route protected by Kong's jwt plugin is the jwt_secrets row; its `.key` is the issuer key shared by every caller of that issuer. The credential branch now runs only for key-auth credentials and never for a verified JWT, so the "JWT request without a verified key_id" warning applies.
- **Margin guard breaker.** Every non-200 answer counted as a breaker failure, including pricing's 400 for a `scopeId` over 128 characters; the breaker is per tenant, so one bad customer id switched the GLOBAL check off for the whole tenant. A 4xx other than 408 / 429 is now logged and fails open without counting, and a customer id over 128 characters is not sent (GLOBAL is still asked).
- Tests: CROSSSLOT-aware Redis mock (all keys of one EVAL must share a hash tag in cluster mode), three rate-limit specs, two identity specs, three margin-guard specs. busted 368/368 on LuaJIT 2.1.
- Demo stack: `demo/docker-compose.yml` declared only `aforo_buffer`, replacing the image's value that also declares `aforo_cache`; it now declares both (checked by `demo/scripts/tests/demo-safety.test.cjs`).

## [2.8.0] — 2026-10-28

Access-phase checks and shared memory (wave 6, G323, G325, G326, G327, G331, G332, G333, G334, G335; review fixes for G325, G327 and G331 before release). G320 was already fixed in 2.6.0 (one buffer per destination, mappings keyed per tenant and URL).

### Changed (customers will notice)
- **The issuer is required for JWT validation** (G326). With `jwt_validation_enabled` and no `jwt_issuer`, the issuer check used to be skipped, so a token from any issuer whose key verified was accepted. Such a config is now refused by the schema, and a config stored before 2.8.0 loads but answers JWTs with **500** `{"error":"server_error","error_description":"ISSUER_NOT_CONFIGURED"}`. Set `jwt_issuer`, or set the new `jwt_issuer_check_disabled = true` to accept any issuer on purpose. `jwt_issuer` still defaults to `https://auth.aforo.ai`, so only configs that cleared it are affected.
- **`jwt_audience`** (new, G326). When set, the token's `aud` (string or array of strings) must name one of the values; a token without `aud` gets 401 `INVALID_AUDIENCE`. Unset, `aud` is not checked: organization-service mints tokens without `aud` and binds them to the tenant (`tenant_id` must equal the plugin's).
- **Revocation lookup: one round trip, 250 ms timeout** (G327). The jti and client keys are read with one `GET` per key, pipelined on one connection, so they cost one round trip; AUTH is sent only on a new connection, and connections are pooled per host, port, TLS settings and password. Before: up to three sequential `GET`s, each with a 500 ms timeout, and AUTH on every request. The timeout is the new `jwt_redis_timeout_ms` (default 250; it applies to the connect, including the TLS handshake, and to the round trip). A failed round trip, an error reply for a key or any reply `GET` does not give is "Redis could not answer" (`jti_redis_fail_mode`), never "not revoked"; a key that holds a value is revoked even when another key could not be read.
- **Revocation works on Redis Cluster proxies and ElastiCache Serverless** (G327 review). Not `MGET`: organization-service writes `jti:blocked:<jti>` and `jti:client:<id>` without a common hash tag, so the keys land in different slots and a multi-key `MGET` is refused with `CROSSSLOT`, which under the default `jti_redis_fail_mode = closed` answered every JWT request 503. Each pipelined `GET` names one key, which a proxy that routes per key (ElastiCache Serverless, Envoy / twemproxy-style cluster proxies) sends to the right shard. A classic Redis Cluster node reached directly answers a key it does not own with `MOVED` (the plugin does not follow redirects); that is "Redis could not answer": 503 by default, or let through and counted with `jti_redis_fail_mode = open`. Point `jwt_redis_host` at a cluster-aware proxy or the serverless endpoint, not at one cluster node.
- **Redis over TLS** (G325). New `jwt_redis_ssl`, `jwt_redis_ssl_verify`, `jwt_redis_server_name` for the blocklist Redis and `rate_limit_redis_ssl`, `rate_limit_redis_ssl_verify`, `rate_limit_redis_server_name` for the rate-limit Redis. The certificate is verified against `lua_ssl_trusted_certificate` by default and the server name (SNI) defaults to the host. The blocklist settings default to the rate-limit ones when the blocklist is on the rate-limit Redis host and port. `ssl_verify = false` is accepted and logged once per worker.
- **Pre-flight quota: DENY is cached** (G333) until the ingestor's `retryAfterMs`, at most 60 s, and 5 s when the answer gives none (the `Retry-After` for an answer without `retryAfterMs` was 60, now 5). A refused customer's requests are answered 429 from the cache with the remaining `Retry-After`. Before, every refused request asked the ingestor again. A top-up now unblocks within that wait rather than at once. `preflight_quota_cache_ttl_ms = 0` turns this cache off too.
- **Pre-flight quota: circuit breaker** (G334). After `preflight_quota_breaker_threshold` (default 5, `0` = off) failures in a row (timeout, error, non-200, unreadable answer) the check is not called for `preflight_quota_breaker_cooldown_s` (default 10) and `preflight_quota_fail_open` applies at once; then one request probes, and a success closes the breaker. Shared by all workers, per quota-check URL and tenant.
- **Pre-flight quota sends `estimatedQuantity`** (G334): a numeric `quantity_source`, else 1. A quantity from the response (`quantity_header`, `response_size`) is not known in the access phase. The option to fail closed asked for in G334 already exists as `preflight_quota_fail_open = false`; no second setting was added.
- **Margin guard: timeout and circuit breaker** (G331 review). The pricing call's timeout is the new `margin_guard_timeout_ms` (default 300, 10–5000); it was a fixed 50 ms, too short for pricing's public host over TLS, so the check mostly timed out and failed open. After `margin_guard_breaker_threshold` (default 5, `0` = off) failures in a row (timeout, error, non-200, no verdict) pricing is not called for `margin_guard_breaker_cooldown_s` (default 10) and requests go through at once; then one request probes and a success closes the breaker. Before, a down pricing cost every request up to two timeouts (GLOBAL and CUSTOMER scope). Shared by all workers (`aforo_cache`), per tenant and pricing URL; the same breaker code as the pre-flight quota check (now in `event-util.lua`). Cached ALLOW / BLOCK answers are still used while the breaker is open. Fail open is unchanged.
- **Margin guard calls pricing's public, key-authenticated check** (G332): `GET {margin_guard_url}/api/v1/margin-guard/quick-check?scopeType=&scopeId=` with the plugin's `api_key` as `X-API-Key`. Pricing takes the tenant from the key, so the `tenantId` parameter and the `X-Tenant-Id` header are no longer sent. Before, the call went to pricing's `/internal/v1/margin-guard/quick-check` (refused by public `*.aforo.ai` hosts) carrying only `X-Tenant-Id`. Parameters are URL-escaped. Upgrade note: deploy the pricing-service release with `/api/v1/margin-guard/quick-check` (aforoai/aforo-nextgen-pricing-service#75) before enabling margin guard on 2.8.0; until then the check gets 404 and fails open.

### Shared memory (G323, G331)
- **New shared dict `aforo_cache`.** Caches, warning throttles and counters move out of `aforo_buffer`: the pre-flight quota cache and breaker, the margin guard cache, the rate-limit policy cache, the metric mappings, warning throttles, and the drop and revocation counters. `aforo_buffer` keeps only events and delivery state, so a cache can no longer fill the dict the events need, and `incr()` on a counter (which evicts least recently used entries like `set()`) no longer runs in it.
- Without `aforo_cache` the plugin works as before 2.8.0 (everything in `aforo_buffer`) and each worker logs one error naming the missing dict. With neither dict, each worker logs once that nothing is cached; the margin guard (G331) and the other checks then call their services on every request, as before, but no longer silently.
- The buffer cap stays a count (10,000 events per destination, 500 for a refused one) plus the dict's free space. Byte counters were not added: per-buffer byte totals drift (see `event-buffer.lua`), and the free-space checks already use the dict's real state.

### Removed
- **`compound-metering.lua`** (G335). It was packaged for "integrations that call it directly", but the plugin never called it and no schema setting enabled it, so nothing in a Kong deployment used it. It is removed from the rockspec, the source tree and the docs, with its two spec files. Compound metering through Kong needs a design first (which response fields, which ingest endpoint); when it is built, its `correlationId` must again come from Kong's request id (Rule #21).

### Added
- `redis-util.lua`: one connect function for both Redis checks (TLS, pooling, AUTH only on a new connection).
- `event-util.lua`: `breaker_settings` / `breaker_allows` / `breaker_success` / `breaker_failure`, the circuit breaker shared by the pre-flight quota check and the margin guard.
- Config: `margin_guard_timeout_ms`, `margin_guard_breaker_threshold`, `margin_guard_breaker_cooldown_s`.

### Docs
- The Admin API examples (`Dockerfile`, USER_GUIDE "Running in Docker" and "Local development") listen on `127.0.0.1:8001` and no longer publish port 8001; the guide shows `docker exec` and a loopback-only publish.

### Tests
- busted 360/360 locally (LuaJIT 2.1, mocked PDK; was 326, minus the 14 compound specs, plus 30 new in `spec/access_spec.lua` "2.8.0 hardening", 26 of which failed on 2.7.0, plus 16 from the review fixes, which failed on the first 2.8.0 code: pipelined per-key `GET`s and no `MGET`, revocation against a Redis that refuses cross-slot `MGET`, `MOVED` / failed-commit / unexpected replies failing closed, the 250 ms and 300 ms defaults, the margin guard breaker). Two existing specs that asserted "DENY is never cached" now assert the cached DENY. Not yet run against a live Kong, Redis with TLS or in cluster mode, ElastiCache Serverless, ingestor or pricing.

### Upgrade notes
- Add the second dict: `nginx_http_lua_shared_dict = aforo_buffer 10m; lua_shared_dict aforo_cache 5m` in `kong.conf`, or `KONG_NGINX_HTTP_LUA_SHARED_DICT="aforo_buffer 10m; lua_shared_dict aforo_cache 5m"` (the image sets it). Counters (`aforo_dropped:*`, `aforo_revocation_unavailable:*`) restart from 0 in the new dict.
- `jwt_validation_enabled` without `jwt_issuer`: set `jwt_issuer`, or `jwt_issuer_check_disabled = true`. In DB-less mode such a declarative config is refused at load.
- Revocation timeout is 250 ms (2.7.0: 500 ms per `GET`, up to three `GET`s). It covers the connect including the TLS handshake, then the one round trip. With `jti_redis_fail_mode = closed` a Redis slower than that answers 503; raise `jwt_redis_timeout_ms`.
- Revocation on Redis Cluster: use ElastiCache Serverless or a proxy that routes per key. A direct connection to one node of a classic cluster answers `MOVED` for keys on other shards, which fails closed (503) by default.
- Margin guard: the timeout is now 300 ms (`margin_guard_timeout_ms`, was a fixed 50 ms), so while pricing is slow a request can wait up to 300 ms per scope until the breaker opens (after 5 failures in a row).
- Redis behind TLS: set `rate_limit_redis_ssl` / `jwt_redis_ssl`, and make sure `lua_ssl_trusted_certificate` trusts the Redis certificate (Kong's default is the system store; a private CA must be added there).
- Margin guard: pricing's quick-check must accept the plugin's `api_key` before it enforces authentication.
- Integrations that required `kong.plugins.aforo-metering.compound-metering` must vendor their own copy; it is no longer installed.

## [2.7.0] — 2026-10-27

Rate limiting (wave 6, G328, G329, G330).

### Changed (customers will notice)
- **JWT requests are rate limited by their API key** (G328). The policy is looked up by the verified token's `key_id` claim under `ratelimit:policy:{tenantId}:keyid:{keyId}`, and the counter belongs to the key, so a token refresh no longer starts a new counter. Only a token whose signature was verified counts (this plugin's check with `jwt_public_key` / `jwt_jwks_uri`, or Kong's `jwt` plugin); a token let through by `jwt_allow_unverified_signature` is not used, and such requests stay unlimited, logged once. 2.6.0 skipped rate limiting for every JWT request; earlier versions looked the policy up by the SHA-256 of the token bytes, which matched nothing. **Needs pricing-service to write the `keyid:` policy key**; until it does, JWT requests still find no policy.
- **Sliding-window counter instead of a fixed window** (G329). A tier now counts `previous window × (share of it still inside the last window) + current window`. A client can no longer send the limit at the end of one minute and the limit again at the start of the next (up to 2× before). The module header used to say "sliding window" while the code was a fixed window.
- **A refused request (HARD) is not counted.** Before, every refused request also incremented the counter. `SOFT` mode counts every request, as before.
- **`Retry-After` and `X-RateLimit-Reset` follow the sliding window**: the seconds until one more request fits (`Retry-After` is at least 1). `X-RateLimit-Reset` is that wait when nothing is left, otherwise the seconds until the current window rolls over.
- **PER_CUSTOMER uses the customer the plugin bills**: the handler's verified customer (verified JWT claim; on a Kong-`jwt` route the `customer_id_jwt_claim`, never the issuer consumer). **PER_APP for a verified-JWT request counts the key** (an Aforo key belongs to one app or agent).
- Counter keys keep their names (`ratelimit:count:{tenantId}:{scope}:{window}:{epochWindow}`); their TTL is now 2 × window + 10 s so the previous window is still there to weigh. A JWT request's PER_KEY scope is `keyid:{keyId}`.

### Performance (G330)
- AUTH is sent only on a new Redis connection (`get_reused_times() == 0`). Connections are pooled per host, port and password, so a pooled connection is never reused under another password. Before, AUTH was sent on every request. An AUTH failure now closes the connection instead of leaving it open.
- All tiers are checked and counted in one `EVALSHA` (falling back to `EVAL` on `NOSCRIPT`), replacing one `INCR`+`EXPIRE` pipeline per tier.
- The policy is cached in the `aforo_buffer` dict for 5 s (`safe_set`, so it never evicts buffered events). "No policy" is cached only for an authenticated key (key-auth credential or verified JWT), so random Bearer values cannot fill the dict.
- Steady state: one Redis round trip per request (was AUTH + GET + one pipeline per tier).

### Unchanged
- Fail-open: a Redis connect, AUTH, error reply or script error lets the request through, with a warning at most once a minute. There is no config key for this; it was and is fail-open.
- Redis Cluster is not supported by the rate-limit check (a tier's two counter keys can land in different slots); it fails open.

### Tests
- busted 326/326 locally (LuaJIT 2.1, mocked PDK; was 315). 11 new specs in `spec/access_spec.lua`: one counter across a token refresh, Kong-`jwt`-verified key id, unverified tokens not used, PER_CUSTOMER across a customer's keys, no 2× burst at a window edge, recovery as the previous window ages out, refused requests not counted, SOFT counts all, AUTH only on a new connection, one round trip per check, fail-open on a script error. The Redis mock runs the real script through a `redis.call` shim. The script was also run against Redis 8 locally (`EVALSHA`, 10/60 s: 10 allowed at :59.5, refused at :60.5 with `Retry-After` 6, 5 allowed at :90, TTL 130). Not run inside a Kong image or end to end.

## [2.6.0] — 2026-10-25

One line again. Merges the internal 2.2.0–2.5.0 releases with the public work after 2.1.0 (Gowtham: "Fix/kong ai agent metering" #57 and "Fix/kong latest konnect" #61, listed below under "Public changes after 2.1.0"). Every config key of either line is accepted. Where the two lines decided differently:

### Decided
- **Revocation when Redis cannot answer: refused with 503 by default** (internal 2.4.0). The public line made every Redis problem fail open. Kept from the public line: one Redis connection per request, AUTH with `jwt_redis_password` (else `rate_limit_redis_password` on the same Redis), the `jti:client:{client_id}` lookup, and an error reply (`NOAUTH`, `LOADING`, `MOVED`) is never read as revoked. Such a reply now means "Redis could not answer": 503 `REVOCATION_CHECK_UNAVAILABLE` with `Retry-After: 1`, or, with `jti_redis_fail_mode = open`, let through, logged and counted. Each check that could not run (`jti`, `client`) is counted once.
- **JWKS: the internal 2.5.0 implementation.** Per-worker cache for `jwt_jwks_cache_ttl` (default 600 s), https only with TLS verified, a 256 KiB body cap read in chunks, an 8 s budget for the whole fetch, at most one refresh per 30 s (5 s before the first success), the last good set used for up to 24 h. The JWKS key is used first and `jwt_public_key` verifies tokens the JWKS has no key for; on the public line `jwt_public_key` took precedence and the JWKS was never fetched when both were set. Added from the public line: a token whose cached key does not verify triggers one refresh, so a key replaced under the same `kid` (organization-service makes a new key pair on every start) is picked up. Not taken: the public line's background refresh. After the TTL one request per worker refreshes while the others keep verifying with the cached keys.
- **AGENTIC_API: the trace is never the client's** (public line). A request carrying a `traceparent` is no longer turned into `AGENTIC_API` on its own (internal 2.2.0 did that). Set `product_type = AGENTIC_API`; the trace comes from the upstream's `trace_id_header`, else Kong's request id.
- **Compound `correlationId` stays derived from `ngx.var.request_id`** (internal; Rule #21). The public line set it to a fresh UUID on every evaluation, so a resent compound event decomposed to new per-metric keys and was billed twice.

### Kept from the internal line
- `customer_id_jwt_claim` + `customer_id_jwt_exclude_claims` (customer from the claim of the JWT Kong's `jwt` plugin verified).
- A token let through by `jwt_allow_unverified_signature` gives access only: its claims are used for neither `customerId` nor `keyId`.
- `alg` must be `RS256`, `nbf` checked, 8 KB token cap, a private key in `jwt_public_key` refused.
- `grpc_enabled`, `graphql_enabled`, `websocket_enabled` detection (off by default), on top of the public line's event checks. Client-chosen names (gRPC service and method, GraphQL operation) are escaped and cut to the ingestor's limits rather than skipped; idempotency keys are `grpc:` / `gql:` / `ws:` + tenant + Kong's request id.
- Drop counters: `aforo_dropped:<reason>` in `aforo_buffer` and `aforo_metering_dropped_events_total{reason}` when Kong's prometheus plugin is loaded, now also for the drops in `event-buffer.lua`. Reasons: `buffer_overflow`, `rejected`, `ingestor_rejected`, `expired`, `too_large`, `missing_fields`, `invalid_field`.

### Changed
- A customer id's length is checked in characters when the event is built (as the ingestor counts it); it used to be capped at 64 bytes when resolved, which refused valid non-ASCII ids. A verified token naming an unusable customer id is not billed to the route's consumer instead.

### Tests
- busted 315/315 on `kong:3.4`, `kong/kong-gateway:3.14.0.15` and `kong/kong-gateway:3.16.0.1`: the public line's specs (JWKS cases rewritten for this implementation, Redis cases for the 503 default) plus `spec/jwt_identity_protocol_spec.lua` (the internal line's JWT, JWKS, revocation, identity, drop-counter and protocol tests) and new log-phase tests for gRPC / GraphQL / WebSocket, verified-only identity and Rule #21. Not yet run end to end against a live Kong and ingestor.

### Upgrade notes
- Internal 2.5.0 users: events buffered under `aforo:events` at upgrade time are not sent (2.6.0 keeps one buffer per destination). A traced request on an `API` route is now billed as `API`; set `product_type = AGENTIC_API` where that is the product.
- Public-line users: with `jwt_validation_enabled` and no reachable Redis, tokens carrying `jti`, `client_id` or `key_id` now get 503; point `jwt_redis_host` at Redis or set `jti_redis_fail_mode = open`. With both `jwt_public_key` and `jwt_jwks_uri` set, the JWKS is fetched and used first.

## Public changes after 2.1.0 (merged in 2.6.0)

Unreleased on the public line; shipped as part of 2.6.0. Where they differ from the 2.6.0 decisions above, the decisions win (JWKS precedence and background refresh, Redis fail mode).

### Compatibility
- **Tested on Kong Gateway 3.14 LTS and 3.16, and as a Kong Konnect data plane.** The busted suite (181 tests) passes on `kong:3.4`, `kong/kong-gateway:3.14.0.15` and `kong/kong-gateway:3.16.0.1`, and end-to-end tests against a stand-in Aforo pass on each (3.16 in DB-less mode, see below): all four product types meter the same events, the pre-flight quota check answers 429 with `Retry-After`, and RS256 verification through `resty.openssl` works. No plugin code changed for it.
- The `Dockerfile` takes the base image as a build argument, `KONG_IMAGE_BASE` (default `kong:3.4`, unchanged), e.g. `--build-arg KONG_IMAGE_BASE=kong/kong-gateway:3.16.0.1`. Kong ships no open-source image after 3.9.
- Documented two Kong Gateway behaviours that look like plugin problems and are not: unlicensed Kong Gateway 3.16 is read-only (Admin API writes get 403 "Enterprise license missing or expired"; DB-less configuration and Konnect data planes are unaffected), and Kong Gateway defaults a route's `protocols` to `https` only, so plain-http calls get 426.

#### Security
- **A client can no longer choose the identity its usage is billed under.** On an `AGENTIC_API` product the event's `traceId` — the goal Aforo bills per trace — was the client's `traceparent` or `x-trace-id`, so a client repeating one `traceparent` folded all its goals into one, and one sending another customer's trace id joined that customer's goal. It is now the upstream's `X-Aforo-Trace-Id` response header (new setting `trace_id_header`), else Kong's ID for the request (one call, one goal). `AI_AGENT` events now carry their session as `traceId`, so Aforo no longer groups an agent's sessions by the client's `traceparent`. The MCP agent is no longer the request body's `params._meta.agent_id` (see Fixed), and the MCP session is no longer the client's `Mcp-Session-Id` request header but the upstream's response. The client's trace headers are still sent in `trace`, for correlation.
- **JWT tokens are now bound to the plugin's tenant.** Aforo signs every tenant's tokens with the same key, so a valid token issued for one tenant used to be accepted by another tenant's gateway, metered under the gateway's tenant, and forwarded upstream with the token's tenant in `X-Tenant-Id`. A token whose `tenant_id` is not this plugin's `tenant_id` is now rejected with 401 `TENANT_MISMATCH`, and `X-Tenant-Id` sent upstream is always this plugin's `tenant_id`.
- **Revoking an OAuth client now blocks its tokens.** Aforo records client revocation under the token's `client_id`, but the plugin looked it up under `key_id` only, so tokens of a revoked client kept working at the gateway. Both are checked now.
- **A Redis error no longer rejects every token.** If the revocation Redis answered with an error (for example `NOAUTH` from a password-protected Redis), every token was rejected as 401 `TOKEN_REVOKED`, with nothing in the log. Revocation lookups now fail open on any Redis problem, as documented, and log a warning. New setting `jwt_redis_password`; it defaults to `rate_limit_redis_password` when the blocklist is on the same Redis.
- A token with a non-numeric or null `exp`, or with null claims, now gets 401 instead of a 500 error.
- **A lower-case `bearer` scheme no longer bypasses a HARD rate limit.** The rate limiter only recognised `Bearer`, so `Authorization: bearer <key>` was never rate limited.

#### Added
- `executionStatus` on every event, from the status the client received, by the table all Aforo gateway plugins share (2xx/3xx `SUCCESS`, 408/504 `TIMEOUT`, 499 `CANCELLED`, 400/422 `VALIDATION_FAILED`, 401/403/429 `BLOCKED`, other 4xx/5xx `ERROR`). Only MCP tool calls carried one, so under an `OUTCOME_BASED` plan an API's 500 billed like a 200, and a metric filtered on Execution Status counted no gateway traffic. New setting `status_outcomes` overrides it per status code; org-service already writes it, and Kong used to refuse the whole plugin configuration when it did.
- `trace_id_header` (default `X-Aforo-Trace-Id`): the upstream response header that names an `AGENTIC_API` request's trace.
- `mcp_meter_non_tool_calls` (default `false`). On an `mcp_enabled` route, MCP protocol messages that are not tool calls (`initialize`, `tools/list`, `ping`, notifications) are no longer billed as API calls; set it to `true` to meter them anyway.
- `jwt_jwks_uri` now works. The plugin fetches the issuer's JWKS, picks the key by the token's `kid`, caches the keys for an hour and refreshes them in the background. A token with an unknown `kid`, or one that does not verify against the cached key (the issuer replaced its key but kept the `kid`), triggers a refetch, at most once every 30 seconds. A token whose `kid` the JWKS does not have is always rejected, even with `jwt_allow_unverified_signature`. If the JWKS cannot be fetched, requests are refused at once instead of each waiting for the fetch timeout. Before, the setting was accepted but ignored, and a configuration that set only `jwt_jwks_uri` rejected every token. `jwt_public_key` still works and takes precedence.
- `AI_AGENT` metering. Three new settings: `agent_id` (the agent ID for the service or route), `agent_id_header` (default `X-Aforo-Agent-Id`) and `session_id_header` (default `X-Aforo-Session-Id`). The two headers are upstream response headers. With `product_type=AI_AGENT`, each event carries `agentId` (the response header, else `agent_id`) and `sessionId` (the response header, else Kong's ID for the request, so each request is its own session). Request headers are never read for either. Tokens are still reported with `X-Aforo-Quantity`. Events of other product types are unchanged.

#### Fixed
- Usage could go unbilled when a client repeated an `X-Request-Id`. The plugin used the client's `X-Request-Id` (or `X-Kong-Request-Id`) request header as each event's idempotency key, and Aforo keeps only the first event for a given key. A client that sent the same value on every call was billed once, and events from different customers that happened to send the same value were dropped as duplicates. The key is now Kong's own ID for the request, which a client cannot set. Retries of an event still carry its original key, so a retried flush is not double-counted. The client's `X-Request-Id` is still recorded in the event's trace context (`trace.xRequestId`) for correlating with your logs.
- Kong 3.4 would not start with version 2.1.0 of this plugin installed. Kong limits each setting's description to 500 characters, and the `product_type` description was 635, so Kong stopped at startup with `schema violation ... length must be at most 500`. The description is shorter now.
- When an `AI_AGENT` event is skipped for a missing agent ID, the warning says how to supply it.
- The `Authorization` scheme is matched case-insensitively, so `bearer <token>` is validated like `Bearer <token>`.
- **Rate limiting no longer turns into a 500 for every request.** Aforo writes rate-limit policies with null fields (rate-plan overrides have no tiers; burst capacity is often null), and the plugin crashed on them. Nulls are handled now, and any failure inside the rate-limit check lets the request through and is logged, instead of failing the request.
- Rate limiting now applies to key-auth traffic: the policy is looked up by the authenticated key-auth credential's key. Before, only an API key sent as `Authorization: Bearer` was looked up. A `PER_CUSTOMER` policy counts per customer (the JWT `customer_id`, else the Kong consumer), so a customer with several keys shares one limit instead of getting the limit once per key. Requests authenticated with a JWT are still not rate limited (a known limitation, logged once).
- A rate-limit tier without a numeric `maxRequests` is ignored. It used to count as a limit of 0, refusing every request under a HARD policy.
- **The margin guard now enforces.** It read fields pricing-service does not send, so a BLOCK or THROTTLE from pricing was never applied. It now answers 429 with `Retry-After` on BLOCK or THROTTLE, checks the tenant-wide (GLOBAL) scope as well as the customer's, and caches BLOCK, and ALLOW while no throttle is active, for `margin_guard_cache_ttl`. THROTTLE and the ALLOW for a request a throttle let through are never cached, because pricing throttles a share of requests and a cached pass would let every request through. Exact throttling needs a pricing-service version that marks such a pass with `currentLevel: L2_THROTTLE`; with older versions the pass is indistinguishable from a plain ALLOW and is cached. The cache now works: it used to need a shared dict that no install declared.
- **Usage from one plugin instance could be billed to another tenant.** All instances shared one buffer, and a flush sent whatever it held with the settings of the instance that flushed — so with two instances (two tenants, or two keys) one tenant's events went out with the other's `api_key` and endpoint. Each destination (`aforo_endpoint` + `tenant_id` + `api_key`) now has its own buffer, delivered only with its own endpoint, tenant and key, so instances never send each other's events with the wrong key. Events never move between buffers: when a plugin's `api_key`, `tenant_id` or `aforo_endpoint` changes, events already buffered keep their original settings (rotate keys by adding the new one in Kong before revoking the old one in Aforo — see the user guide). Central metric mappings are cached per tenant.
- **Events are no longer lost when the ingestor refuses a key or part of a batch.** 401, 403 and 404 used to drop the batch. Now the newest 500 events for that destination are kept and retried with the same key, backing off from twice `flush_interval_ms` to every 5 minutes, and the log says to check the key or endpoint. Any buffered event older than 72 hours is dropped with a log line, since the ingestor no longer accepts it. When the shared dict runs low, a refused (then a failing) destination's oldest events make room for the healthy ones, so a refused destination can never stop the others from being metered. Events a 202 reports as "could not be stored" are re-sent. A batch answered 400 is split so one bad event no longer takes the others with it; if every part of it gets 400, the request itself is being refused (a wrong path, a proxy in front of the ingestor) and the events are kept as for a 404. A batch answered 413 is split until the parts are small enough.
- **A slow or failing ingestor no longer floods it and starves Kong's timers.** Every request past `flush_count` started another flush; there is now at most one flush per buffer at a time, and after a failure the next try waits `flush_interval_ms`. A failing destination counts as failing from its first failed attempt until a 2xx, so a healthy one is never refused while the failing one still has events that could make room. Events also no longer sit unsent after a failed flush or a reload: a timed flush is always pending while events wait, a reload or graceful stop makes one last quick send, and after a reload or a crashed worker the buffered events are flushed again without waiting for new traffic. The plugin's own caches (metric mappings, JWKS, quota and margin-guard answers) no longer push buffered events out of a full dict: a single cache write could evict a whole buffer of events. They now simply miss when the dict is full.
- **One bad header can no longer cost a whole batch.** A malformed UTF-8 byte in any value made the ingestor unable to read the whole batch. Client and upstream values copied into events (trace headers, `Mcp-Session-Id`) are now dropped unless they are well-formed UTF-8 text within the ingestor's limits; the path and the MCP tool name keep valid Unicode unchanged and only have malformed bytes and control characters escaped; repeated headers are handled. Lengths are counted in characters, as the ingestor counts them, not bytes. `quantity` is rounded to 6 decimals and `endpointPath` cut to 512 characters, which the ingestor would otherwise refuse. An event whose customer id is not valid text is skipped with the reason.
- **An unusable upstream header no longer bills the wrong identity.** If the upstream sent `X-Aforo-Agent-Id`, `X-Aforo-Session-Id` or `X-Aforo-Metric` with a value the plugin could not use (malformed text, or too long), the event fell back to `agent_id`, a one-request session or the default metric. It is now skipped, with a warning naming the header. The same holds for `X-Aforo-Trace-Id`.
- With `mcp_meter_non_tool_calls=true`, the non-tool messages of a mixed JSON-RPC batch are metered as one API call, as documented. They were dropped when the batch also held a `tools/call`.
- **Paths that merely start like a health check are billed again.** `exclude_paths` matched any path beginning with an entry, so the defaults skipped `/healthcare/...`, `/metrics-api/...` and `/ready-meals/...`. An entry now matches that path and the paths below it only.
- **Streamed responses are billed with `quantity_source=response_size`.** It read `Content-Length`, which a chunked or SSE response does not have, so those responses billed as nothing. It now uses the bytes actually sent.
- **`responseTimeMs` is the real response time.** It reported Kong's own overhead only (an upstream that took 504 ms showed 2). The MCP `executionDurationMs` is fixed the same way.
- **MCP metering no longer crashes on unusual bodies**, such as a body of `1` or `"params": null`, which lost the event. A JSON-RPC batch now gives one event per `tools/call` in it, and bodies too large for Kong's memory buffer (up to 1 MB) are read too.
- **MCP agent:** `X-Agent-Id` from the client request is no longer read. It was documented as unread since 2.0.0 but was still used for MCP events. The agent is now the upstream's `X-Aforo-Agent-Id` response header, else the customer (the caller of an MCP server is the agent), and every tool call is sent as `MCP_SERVER`. Before, a tool call without an agent was skipped on an `MCP_SERVER` product, so an MCP server with no Aforo code metered nothing. `config.agent_id` is not used for MCP. On an `AI_AGENT` route, MCP events take the agent and session from config and the upstream, like other events there. An MCP tool call's metric now follows `X-Aforo-Metric` and the metric mappings too, then (on an `MCP_SERVER` product) `default_metric` unless it is still `api_calls`, then `mcp_server.tool_invocations`.
- **`product_type: MCP_SERVER` meters without `mcp_enabled`,** and bills only tool calls: a `GET` or `DELETE` on the MCP endpoint is not an event.
- **An `AI_AGENT` product with no `agent_id` is metered.** Without `agent_id` or the `X-Aforo-Agent-Id` response header every event was skipped; the agent now falls back to the Kong service's id.
- **Per-event failures in the ingestor's answer are read.** `/v1/ingest/batch` answers 202 with the per-event errors under `data.errors` (the platform envelope), and the plugin read only a top-level `errors`, so it saw none: an event refused for good (for example over a HARD_LIMIT quota) went unreported, and one the ingestor could not store was never sent again. Both shapes are read now. An event the ingestor could not store is re-sent on its own; one it refused is dropped, and the log gives the count and the reasons.
- **The pre-flight quota check asks about the metric the call is billed to,** and not at all for a call that will not be billed. An MCP tool call was checked against `default_metric` but billed to its tool-call metric, and an MCP `initialize` or `tools/list` could be refused 429. The default `preflight_quota_timeout_ms` is now 300 (was 100, which timed out often over the internet and failed open). `Retry-After` on a `DENY` is now at least 1 second; it could be `0`. A `WARN` is now cached like an `ALLOW` (the ingestor answers it near a limit and for overage plans past it, which cost one quota call per request); `DENY` is still never cached.
- `metadata.endpoint_path` is sent even with `include_metadata=false`; metric mappings and filters read it.
- `AGENTIC_API` events always carry a `traceId`: the upstream's `X-Aforo-Trace-Id`, else Kong's request ID (see Security).
- **Requests the plugin refuses are no longer billed.** A request turned away by the plugin itself — for example the 503 from `preflight_quota_fail_open=false` when the quota check is unavailable — was still metered as usage. Requests refused by JWT validation, rate limiting, the margin guard or the pre-flight quota check, and requests where the plugin's own checks failed, are now never metered. `exclude_status_codes` is unchanged.
- `compound-metering.lua` (shipped for integrations, not called by the plugin itself) built unusable events: it called `kong.tools.uuid()`, which does not exist in Kong 3.x, and sent `occurredAt` as epoch milliseconds, which Aforo reads as seconds. It now uses the same helpers as the plugin (new module `event-util`). Its default CDN metrics are renamed `bandwidth-in-bytes` / `bandwidth-out-bytes`; they carry byte counts and were named `-gb`.
- `margin_guard_enabled` without `margin_guard_url` is now rejected when the plugin is configured. It used to be accepted and then return 500 on every request. **In DB-less mode this rejects the whole declarative configuration**: Kong will not start, and `kong reload` keeps the old configuration, until `margin_guard_url` is set (or `margin_guard_enabled` is false). With a database, the Admin API refuses the change. A configuration stored before this check still loads; it lets requests through and logs an error.
- The docs and setting descriptions said `metric_header` and `quantity_header` are turned off by setting them to an empty string. Kong rejects an empty string for these settings (`length must be at least 1`); set them to `null` instead.

## [2.5.0] — 2026-10-25

### Added
- `jwt_jwks_uri` is implemented. The RS256 key comes from the issuer's JWKS (https only, TLS verified, 3 s timeout, 256 KiB cap) and is chosen by the token's `kid`, so organization-service can rotate its OAuth signing key without a Kong config change. The set is cached per worker for the new `jwt_jwks_cache_ttl` (default 600 s, 30–86400). A token whose `kid` is not cached refreshes the set at most once every 30 s per worker. When a refresh fails the last good set is used for up to 24 h; after that, and before the first successful fetch, tokens are rejected (401) unless `jwt_public_key` verifies them. Keys that are private, not RSA, not for signing or not RS256 are ignored. A token without a `kid` is verified only when the JWKS has exactly one key.
- `jwt_public_key` and `jwt_jwks_uri` can be set together: the static key verifies tokens the JWKS has no key for.
- Cold start: requests that arrive while a worker's first JWKS fetch is in flight wait for it (up to the 8 s fetch budget) instead of being rejected, and a worker whose first fetch failed tries again after 5 s instead of 30 s.
- The JWKS body is read in 8 KiB chunks: a `Content-Length` over 256 KiB is refused before reading, and a body without one is dropped as soon as it passes 256 KiB. The whole fetch (connect, request, body) must finish within 8 s. A fetch left marked in flight for longer (its request was aborted) no longer blocks later refreshes.
- Only RS256 keys and tokens are supported; EC (ES256) keys in the JWKS are ignored.

### Security
- A JWKS that cannot be fetched or parsed never lets a token through, `jwt_allow_unverified_signature` included. Missing-key log lines are throttled when JWKS is in use (the caller controls `kid`).

## [2.4.0] — 2026-10-24

### Security
- Revocation checks fail closed. When Redis cannot answer the jti-blocklist or client-revocation lookup (connect fails, or the GET errors or times out), the request is refused with **503** `{"error":"temporarily_unavailable","error_description":"REVOCATION_CHECK_UNAVAILABLE"}` and `Retry-After: 1`. Before, it was let through, so a revoked token or API key kept working for as long as Redis was down. organization-service already refuses (503) for the same check.

### Added
- Config `jti_redis_fail_mode` (`closed` default, `open`). `open` restores the old behaviour; each fail-open logs a warning (once per 60s) and is counted.
- Counter `aforo_metering_revocation_check_unavailable_total{check,outcome}` (when Kong's prometheus plugin is loaded) and shared-dict keys `aforo_revocation_unavailable:<check>:<outcome>` in `aforo_buffer`.

### Changed
- A GET error after a successful connect is now treated as "Redis could not answer". It used to read as "not revoked".
- **Upgrade note:** with `jwt_validation_enabled = true` and no reachable Redis (the default host is `127.0.0.1:6379`), every token carrying a `jti` or `key_id` claim now gets 503. Point `jwt_redis_host`/`jwt_redis_port` at Redis, or set `jti_redis_fail_mode = open`.

### Fixed
- Billing: idempotency keys (standard, MCP, gRPC, GraphQL, WebSocket) are built from `ngx.var.request_id` instead of the client's `X-Request-Id` / `X-Kong-Request-Id` / `Sec-WebSocket-Key`. A caller repeating one header value was billed once for many calls. The client's `X-Request-Id` is still sent as `trace.xRequestId`. New drop reason `no_request_identity` (not expected to fire). `compound-metering.lua` seeds `correlationId` from `ngx.var.request_id` only.
- Flush comment: Bearer `sk_` keys are accepted by the ingestor (aforo-common 1.3.84+); the plugin still sends `X-API-Key`.

## [2.3.0] — 2026-10-15

### Added
- `AI_AGENT` metering. A route with `product_type = AI_AGENT` now sends events: `agentId` comes from the upstream **response** header `agent_id_header` (default `X-Aforo-Agent-Id`) or, failing that, the new per-route `agent_id`; `sessionId` from the response header `session_id_header` (default `X-Aforo-Session-Id`). Before, every AI_AGENT event was skipped, because nothing could supply those fields.
- Config: `agent_id`, `agent_id_header`, `session_id_header`.
- MCP events take `sessionId` from `session_id_header` when the request has no `Mcp-Session-Id`.

### Changed
- MCP `agentId` precedence: `agent_id_header` response header, then `agent_id`, then the payload's `params._meta.agent_id`.
- An MCP `tools/call` with no agent id is metered as a plain request (configured `product_type` and metric). It was sent as `mcp_server.tool_invocations` under the configured type, a metric/type mismatch.
- A traced request on an `AI_AGENT` route stays `AI_AGENT` (with `traceId`); only other routes become `AGENTIC_API`.

### Security
- MCP `agentId` is no longer read from the `X-Agent-Id` request header. The header is client-settable, so a caller could attribute tool calls (and agent budgets, limits and analytics) to any agent. Apigee closed the same fallback in 2026-04 (IDOR finding #11). Agent and session ids are never read from request headers.

## [2.2.0] — 2026-10-02

Merges two lines that had diverged since 2026-06-29: the public 2.1.0 release (Gowtham and Eswar) and the internal handler line 1.4.0–1.4.4. Every config key of either line is still accepted.

### Version
- One version from here on. The internal `handler.lua` `VERSION` 1.4.4 is retired; the constant is now `2.2.0`, equal to the rockspec.
- One rockspec, `kong-plugin-aforo-metering-2.2.0-1.rockspec`, listing all six modules. `2.0.4-1` and `2.1.0-1` are removed.

### From the internal line (new to 2.1.0 users)
- `customer_id_jwt_claim` + `customer_id_jwt_exclude_claims`: customer from a claim of the JWT Kong's `jwt` plugin verified.
- `executionStatus` on every event from the shared status table, `status_outcomes` overrides, gRPC `grpc-status` mapping.
- `grpc_enabled`, `graphql_enabled`, `websocket_enabled` detection (off by default).
- AGENTIC_API classification when a trace id is present.
- Drop counters (`aforo_dropped:<reason>`, optional Prometheus counter).
- Idempotency keys never contain a clock. The 2.1.0 MCP key ended in `ngx.now()`.

### From 2.1.0 (new to internal-line users)
- In-plugin RS256 verification through `resty.openssl`, fail-closed. The internal line returned "valid" when `lua-resty-jwt` or `jwt_public_key` was missing.
- `metric_mappings`, `mappings_url`, `default_metric`, `metric_header`, `quantity_header`.
- Atomic shared-dict list buffer; batches of at most 1000; transient failures re-buffered; permanent 4xx dropped; `Retry-After` honoured on 429 (30 s cap, in the flush timer).
- CORS preflights not metered; quantity ≤ 0 skipped; per-product-type required fields.
- `preflight_quota_*` wired into the access phase; sibling modules resolve under `kong.plugins.aforo-metering.*`.

### Changed
- **Identity selection.** `customer_id_jwt_claim`, when set, is the only source. Otherwise the claim of the token this plugin verified, then the Kong consumer. 2.1.0 behaviour is unchanged for configs without `customer_id_jwt_claim`.
- **`jwt_allow_unverified_signature` no longer supplies identity.** A token let through without verification grants access only; its claims are not used for `customerId` or `keyId` unless Kong's `jwt` plugin verified the same token. A throttled warning is logged. Move to `customer_id_jwt_claim`.
- **Default metric.** Internal-line configs that left `metric_name_pattern` at `{method} {path}` now send `default_metric` (`api_calls`). Set `metric_name_pattern` to any other value to keep a pattern.
- Buffer key is `aforo:events` (a list). Events buffered under the old key at upgrade time are not sent.
- Flush timers are single-flight per kind, and a flush that leaves events behind schedules the next one.

### Security
- JWT verifier: `alg` must be `RS256` (rejects `none` and HS256 by name); `exp` must be numeric; `nbf` checked; signature checked before any claim; 8 KB token cap; a private key in `jwt_public_key` is refused; an unparseable key never falls back to the opt-out.
- Central mappings: cached per tenant, response capped at 1 MB / 5000 rules, failed fetches not repeated per request.
- Customer id longer than 64 characters is not used, from any source.

### Fixed
- A metric name that is blank or longer than 255 characters is dropped and counted (`invalid_metric`) instead of failing at the ingestor.
- Events the ingestor refuses inside an accepted batch are counted (`ingestor_rejected`) and logged with its message.
- `{path}` in `metric_name_pattern` containing `%` no longer raises.

### Deprecated
- `metric_name_pattern` default `{method} {path}` (ignored). `jwt_jwks_uri` (accepted, unused). `jwt_allow_unverified_signature` for identity.

## [2.1.0] — 2026-10-01

### Added
- `product_type` config (default `API`, trimmed + upper-cased, unknown values passed through): every event now carries the `productType` the ingestor requires in production. `compound-metering.lua` `build_compound_event` takes an optional `product_type` (default `API`).

### Fixed
- MCP `tools/call` is sent as `MCP_SERVER` only when both `toolName` and `agentId` are known; otherwise the configured `product_type` is kept, instead of an event the ingestor must reject (failing its whole batch).
- Events missing the fields their `productType` requires (`MCP_SERVER`: toolName + agentId; `AI_AGENT` agentId + sessionId and gRPC/GraphQL/WebSocket/MQTT fields, which the gateway cannot observe) and events with quantity <= 0 are skipped at the log phase rather than buffered.
- Flush honours `Retry-After` on 429 (up to 30 s; longer waits re-buffer the batch for a later flush instead of sleeping in the timer).
- USER_GUIDE no longer says the key is sent as `Authorization: Bearer`; it is sent as `X-API-Key` only.

## [2.0.0] — 2026-06-29

Initial public distribution packaging for the Kong plugin: README, user guide, and versioning, documented against the 2.0.0 security-hardened source.

This packaging documents the Kong slice of the **v2.0.0 security release (2026-04-23)** — tenant/customer-ID IDOR fixes:

- `schema.lua`: removed `"header"` and `"query_param"` from the `customer_id_source` enum. Only `"consumer"` remains; both removed sources read client-settable values and enabled billing-attribution spoofing.
- `handler.lua` `resolve_customer_id()`: rewritten to prefer the JWT-validated `customer_id` claim, then the Kong consumer identity (bound to the verified credential). Request headers and query params are never read — the `headers` argument is kept for call-site compatibility but ignored.
- `rate-limit-enforce.lua`: `PER_CUSTOMER` scope sources the customer ID from the validated JWT claims, not an `X-Customer-Id` request header; falls back to per-key scope, never to an unauthenticated source.
- `margin-guard.lua` + `preflight-quota.lua`: cache keys hardened because callers now pass JWT-validated customer IDs.
- `spec/handler_spec.lua`: added security regression tests covering the IDOR scenarios (requires busted to run).

Closes the Kong findings (1 HIGH + 3 MEDIUM) from the 2026-04-20 gateway-plugins IDOR advisory.

## [1.1.0] — 2026-04-16

- Plugin runtime line aligned with the repo-wide v1.1.0 release.

## [1.0.0] — 2026-04-01

- Initial release: log-phase metering with shared-memory batching + 3x exponential-backoff retry on flush.
- Access-phase JWT/JWKS validation and Redis-backed rate-limit enforcement (sliding window).
