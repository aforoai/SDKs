# Changelog — aforo-metering (Apigee shared flow)

Format: [Keep a Changelog](https://keepachangelog.com). Versioning: [SemVer](https://semver.org).

This bundle ships on the Aforo gateway-plugins line; the whole repo is versioned and tagged together. The version for this artifact lives in the top-level `VERSION` file (Apigee bundles have no manifest version field). Entries below are the Apigee-specific slice of each repo release (see the parent `aforo-gateway-plugins/CHANGELOG.md` for the cross-plugin picture).

## [Unreleased]

## [3.3.0] — 2026-12-11

LLM token usage from upstream response headers: the gateway header contract of aforo-metering-sdks `contract/LLM-USAGE-SPEC.md`, section 9. Without those headers nothing changes. Not run on a live Apigee org.

### Added
- **`aforo-metering` bills the token usage the upstream reports.** Response headers `x-aforo-input-tokens`, `x-aforo-output-tokens`, `x-aforo-cache-read-tokens`, `x-aforo-cache-write-tokens` and `x-aforo-reasoning-tokens` (disjoint counts), `x-aforo-model` (cut to 128 characters) and `x-aforo-model-provider` (cut to 64). A count that is missing, empty or not a non-negative integer reads as 0 (an unusable value is logged). Each type above 0 adds one usage event to the call's events, in the order INPUT, OUTPUT, CACHE_READ, CACHE_WRITE, REASONING, with `tokenType`, `model`, `provider`, `quantity` = the count, `metadata.unit` = `tokens` and `idempotencyKey` = `{messageid}:tokens:{TYPE}` (frozen to Apigee's request id, Rule 21). All counts 0: nothing is added. Request headers are never read.
- The token events bill to the call's customer with the call's identity (product type, agent, session, trace; on MCP_SERVER the first `tools/call`'s tool), so AI_AGENT and MCP_SERVER token events carry the fields the ingestor requires for those types. A call that is not billed bills no tokens.
- They travel with the call's events, in the same request or Pub/Sub message, so `async`, `sync` (per-event re-send) and `pubsub` (forwarder unchanged) handle them like the call's own events.
- **KVM `token_metrics` and `token_metrics__{p}`** (read by `aforo-access`): a JSON object naming each type's metric; a type left out keeps the default (`Agent Input Tokens`, `Agent Output Tokens`, `Agent Cache Read Tokens`, `Agent Cache Write Tokens`, `Agent Reasoning Tokens`), the product key wins over the global one per type.

### Upgrade
- Import and deploy `aforo-metering`. Also import and deploy `aforo-access` to use `token_metrics` / `token_metrics__{p}`; with the default names it is not needed. The token metrics must exist in the tenant's Aforo catalog; the ingestor refuses an unknown metric for that event only.

### Notes
- The spec's compound event (one event with a `measurements` list, sent to `/api/v1/ingest/compound/batch`) is sent here in decomposed form, one usage event per measurement, because the compound request cannot carry `agentId`, `sessionId` or `toolName` (required for AI_AGENT and MCP_SERVER) and because the existing deliveries then cover tokens unchanged. There is no provider response id in the header contract, so the events cannot dedupe against an SDK wrapper metering the same response; meter a response in one place.
- Tests: flow tests +17 (all five types and their order, zero / missing / non-integer / oversized counts, model and provider limits, request headers ignored, `token_metrics` precedence and bad values, unbilled calls, upstream 5xx from a DefaultFaultRule, AGENTIC_API, AI_AGENT, MCP_SERVER batch, `pubsub` and `sync` re-send).

## [3.2.0] — 2026-12-04

The token audience is required (G326). **Breaking with `jwt_validation_enabled = true`**; without it nothing changes. Not run on a live Apigee org.

### Changed
- **`aforo-access` checks the JWT's `aud`.** `AforoJwtValidation` has `<Audience>` from the new KVM key `jwt_audience`; set it to `https://api.aforo.ai`, which organization-service writes into every OAuth access token. Until 3.1.4 a token minted for another service of the same tenant was accepted. A token with another `aud`, or none, gets 401 and is not metered. With `jwt_audience` unset or blank every JWT is refused: by VerifyJWT, and by `aforo-access.js` (`AUDIENCE_NOT_CONFIGURED`) in case VerifyJWT skips an unset audience. One audience per organization; no opt-out switch (Kong 2.8.4 has one).
- Upgrade: add `jwt_audience` to the KVM first (3.1.4 and older ignore it), then import and deploy `aforo-access`. `aforo-metering` is unchanged from 3.1.4. Coming from 3.1.3 or older, re-import and deploy both shared flows to pick up the 3.1.4 fix.

### Tests
- Three flow tests: `aud` as a string and in an array, wrong, longer, missing; `jwt_audience` unset or blank; JWT validation off. The simulator's VerifyJWT checks the audience.

## [3.1.4] — 2026-12-03

First live calls through both shared flows (Apigee X eval org, organization-service one-click deploy): every call was served, but no usage event and no quota check ever reached Aforo. Re-import and deploy both shared flows; no KVM change.

### Fixed
- **Events, quota checks and JWT revocation checks reach Aforo.** The five ServiceCallouts had `<URL>https://{…HostPath}</URL>`, one variable holding host and path. Apigee X takes the whole value as the host, so the call went to the bare host and failed (404 at Aforo's load balancer; `servicecallout.*.failed = true`). With `continueOnError` the API call still worked, so nothing looked wrong: `async` and `sync` delivery lost every event, and the quota check always failed open (never a 429). The URLs are now `https://{…Host}{…Path}`: the scripts split the value with the new `aforoSplitHostPath` and set `private.aforo.endpointHost` / `endpointPath`, `aforo.access.quotaHost` / `quotaPath` and `aforo.access.revocationHost` / `revocationPath` (the `…HostPath` variables stay, for logs and checks). Verified live on 2026-12-03: host and path in two variables, and a query string in the path variable (`?jti=a%2Fb%3Dc&keyId=k1&clientId=`), arrive unchanged; one variable gives 404. With 3.1.4, API, AI_AGENT, MCP_SERVER and AGENTIC_API calls each sent their event, and a DENY from the quota check gave 429 with `Retry-After`.
- Tests: static checks 32 (the URL check now requires a host variable then a path variable), unit tests 22 (+1, `aforoSplitHostPath`), flow tests 82.


## [3.1.3] — 2026-10-30

Fixes from the wave 6 live test on an Apigee X eval org, where neither shared flow deployed (F11, F12, F13). Import and deploy both bundles, and deploy `aforo-metering` with a service account. No KVM key changes. Each change below matches a form the eval org accepted at import or deploy; the flows have not yet carried a live call.

### Fixed
- **`aforo-metering` is accepted at import (F11).** `AforoMeteringPublish` had `<Topic>{private.aforo.pubsubTopic}</Topic>`, which Apigee refuses: a Topic must read `projects/.../topics/...`. It is now `projects/{private.aforo.pubsubProject}/topics/{private.aforo.pubsubTopicId}`. `aforo-metering.js` splits the KVM value, which stays `projects/{project}/topics/{topic}`. A value in any other form now falls back to `async` with a log line, as a missing one does (it used to reach the policy).
- **Both shared flows deploy (F13).** The five ServiceCallouts had a `<URL>` that was only a variable, which fails at deploy with `MalformedTargetUrl`. They now read `https://{...HostPath}`, and the scripts set `private.aforo.endpointHostPath`, `aforo.access.quotaHostPath` and `aforo.access.revocationHostPath`, which replace `aforo.access.quotaUrl` and `aforo.access.revocationUrl`.

### Changed
- **`http://` URLs are refused, never upgraded** (a result of the F13 fix: the scheme is now literal). `aforo_endpoint`: nothing is sent in `async` and `sync` mode and `aforo.skipReason` says why. `quota_check_url`: the quota is not enforced and the flow logs why. `aforo_org_service_url`: the check counts as no answer. See "https only" in the README.

### Docs
- **`aforo-metering` needs a deployment service account in every delivery mode (F12).** Apigee requires one for any bundle with PublishMessage (`MISSING_SERVICE_ACCOUNT`), so Step 1 of the user guide now deploys with one. The policy stays in the bundle: moving it to a third shared flow would change the install for everyone.
- Tests: static checks 32, unit tests 21, flow tests 82; each change has a test.

## [3.1.2] — 2026-10-28

Fixes from the second wave 6 review. Redeploy `aforo-access`; no KVM change. Not yet verified on a live Apigee org.

### Fixed
- **Revocation breaker with `jti_cache_seconds` = 0.** An answer stored nothing in that case, so an earlier failure count (`F:n`) stayed in the cache and failures with answers in between still added up to `jti_breaker_failures` and opened the breaker. An answer now rewrites a failure count as `F:0` (kept for `jti_breaker_seconds`), as the Azure margin guard does. With caching on, the `OK` entry already replaced it.
- Tests: two flow tests (one fails on 3.1.1); flow tests 74/74.

## [3.1.1] — 2026-10-28

Redeploy `aforo-access`. With `jwt_validation_enabled`, add the KVM key `aforo_org_service_url` (see "Upgrading from 3.1.0" in the user guide). Not yet verified on a live Apigee org.

### Added
- **JWT revocation check** (G356; same contract as the Azure APIM fragment `aforo-jwt-validation`): with `jwt_validation_enabled`, `aforo-access` asks organization-service `GET {aforo_org_service_url}/api/v1/public/gateway/token-status?jti=&keyId=&clientId=` with `X-API-Key`, 2 s timeout, for a token carrying `jti` or `key_id` that passed the tenant check. Revoked: 401 `invalid_token` / `Token has been revoked`, not metered. Cached in the environment cache under `aforo-jti` + `tenant|jti|keyId`: not revoked for `jti_cache_seconds` (30), revoked until `exp` (at most 24 h). Breaker per tenant and token: `jti_breaker_failures` (3) unanswered checks, then no call for `jti_breaker_seconds` (30). No answer lets the call through unless `jti_check_fallback = DENY` (503, `Retry-After: 5`). On by default with JWT validation, as on Azure; `jti_check_enabled = false` turns it off. New policies `AforoJwtRevocation{Prepare,LookupCache,CallDecision,Check,Decide,PopulateCache,Unavailable}` and `AforoJwtRevoked`, script `aforo-jwt-revocation.js`; `AforoJwtAssignClaims` also copies `jti`, `client_id` and `exp` (not forwarded upstream). Nine flow tests; the static check that said revocation is not claimed now checks the wiring instead. Needs an organization-service that serves `/api/v1/public/gateway/token-status`.

### Fixed
- `pubsub-forwarder` runs on Node 22 (`node:22.23.4-slim`, `engines` `>=22`). `@google-cloud/pubsub` 6.2.0 and its dependencies require Node 22; the 3.1.0 image used Node 20.18.1.

## [3.1.0] — 2026-10-28

Wave 6 W6.4 (G355, G356, G357, G358). No breaking change: redeploy both bundles; the flow hooks stay as they are.

### Added
- **`delivery_mode = pubsub`** (Apigee X / hybrid, opt-in; G358): `AforoMeteringPublish` (PublishMessage) writes each call's events to the topic in the new KVM key `pubsub_topic`. Without the key the flow uses `async`. The shared flow must be deployed with a service account that has `roles/pubsub.publisher`.
- **`pubsub-forwarder/`**: a Cloud Run service that reads a pull subscription, sends the events in batches of up to 500 events / 4 MiB, honours `Retry-After`, splits on 413, re-sends per-event `retryable` errors with the same keys, and acks a message only after the ingestor accepted or permanently rejected it. On an outage it nacks (Pub/Sub redelivers) and pauses with a jittered breaker. Same delivery logic as the Azure Event Hub forwarder.
- Tests: three pubsub flow tests and two fallback ones; static checks that request-side checks stay in `aforo-access`, that only `sync` waits for the ingestor, the PublishMessage wiring, and that no file claims a jti check; 31 forwarder tests (mock ingestor and a fake subscription), run by `run-all.cjs`.

### Fixed
- `pubsub-forwarder` reads the ingestor's answer up to 256 KiB and stops there (it used to buffer the whole body). A 2xx answer over the cap is retried with the same keys instead of being counted as accepted.

### Docs
- Token revocation (G356): the docs now say that a revoked Aforo JWT is not checked on Apigee. No Aforo service offers a gateway-callable revocation lookup yet, so nothing is wired.

### Already fixed in 3.0.0 (recorded here for the wave 6 review)
- G355: JWT validation and the quota check run in `aforo-access` (PreProxyFlowHook); `async` is the default, so metering never holds the response unless `sync` is chosen.
- G357: margin guard was removed from the Apigee flows, so its uncached, unauthenticated call is gone.

## [3.0.0] — 2026-10-21

The Apigee path rebuilt to match the Kong plugin. There are now two shared flows: `aforo-access` (new, PreProxyFlowHook) and `aforo-metering` (PostProxyFlowHook). This repo is again the single source of truth; it starts from org-service's newer bundled copy (aforo-gateway-plugins@04f5165) and the unmerged `sync/gateway-plugins-2026-10-02` work. **Breaking**: see "Upgrading from 2.x" in the user guide. Not yet verified on a live Apigee org.

### Added
- **`aforo-access`** (`aforo-access/sharedflowbundle/`), for the PreProxyFlowHook:
  - Runs only on proxies the KVM marks `managed_proxy__{proxy}`.
  - VerifyAPIKey on header `x-api-key`, header `apikey` or query `apikey`, with Apigee's standard 401. The key is stripped before the upstream, as Kong's `hide_credentials` does.
  - The customer comes from the verified app's (else developer's) `aforo_customer_id` attribute.
  - Per-API-product settings come from `{setting}__{apiproduct.name}` KVM keys.
  - Pre-flight quota check on the metric the call bills to:
    - 1500 ms timeout, fail-open (503 with `quota_fail_open=false`)
    - ALLOW/WARN cached 1 s, DENY never cached
    - 429 with `Retry-After` and a JSON body
    - MCP: only `tools/call` is checked
- `aforo-billing.js`: the rules both flows share (metric resolution, MCP parsing, exclusions, the status table). One copy in each bundle; the tests keep the two identical.
- Per product type, as Kong:
  - AGENTIC_API `traceId`: upstream `X-Aforo-Trace-Id`, else `messageid`.
  - AI_AGENT `agentId`: `X-Aforo-Agent-Id`, else `agent_id__{p}`, else the proxy name. `sessionId`: `X-Aforo-Session-Id`, else `messageid`.
  - MCP_SERVER: one event per `tools/call`, batches included. `agentId`: the upstream's, else the customer. Session: the upstream `Mcp-Session-Id`.
- Upstream `X-Aforo-Quantity` (`quantity_header__{p}`) and `X-Aforo-Metric`.
- `delivery_mode`: `async` (default, ServiceCallout without `<Response>`: the client never waits) or `sync` (waits for the 202, re-sends the events it reports as "could not be stored" once, logs the rest).
- Metering upstream 4xx/5xx through a FlowCallout in the proxy's DefaultFaultRule; refused calls are never billed.
- Tests:
  - static bundle checks
  - unit tests
  - end-to-end flow tests in a Node model of the Apigee runtime
  - CI job `apigee`

### Fixed
- **Customer** came from `developer.app.name` / `developer.email` (Apigee names, not Aforo ids). It now comes only from the `aforo_customer_id` attribute.
- **JWT**: `AforoJwtValidation` had an `<OutputClaims>` element (not part of VerifyJWT) and a `<URI>` child under `<JWKS>`, so no claim was ever copied. It now uses `<JWKS uriRef>`, then copies `jwt.AforoJwtValidation.decoded.claim.*`. It also moved to the request path, with a tenant binding.
- **Metric**: no `{method} {path}` names. `metric_mappings__{p}` uses Kong's Lua patterns, then the product's `default_metric__{p}`. MCP tool calls bill to the product's metric, not a hard-coded one.
- **AGENTIC_API**: a client `traceparent` named the trace and turned API calls into AGENTIC_API.
- **AI_AGENT**: every event was skipped (no agent), and the session came from a client header.
- **MCP**:
  - `agentId` came from the client's body
  - batches were not parsed
  - `initialize` / `tools/list` were billed
- **Quantity**: `response_size` billed chunked responses as 0.
- **Delivery**: the send held every response and the 202's per-event errors were ignored. Now `async` by default, or `sync` with per-event handling.
- **Pre-flight**: `aforo-preflight-quota.js` was wired to nothing, and from the PostProxyFlowHook it could not have blocked anyway.

### Removed
- Margin guard, from the Apigee flows: it ran after the upstream had served the call and called an internal pricing endpoint.
- The unwired `aforo-compound-metering.js`, `aforo-jwt-jti-check.js` and `aforo-preflight-quota.js`.
- Global `product_type`, `default_metric`, `metric_mappings`, `metric_name_pattern`, `customer_id_source`, `mcp_enabled`, `mcp_product_id`.

## [2.1.0] — 2026-10-01

### Added
- Fallback idempotency key when Apigee supplies no `messageid`: `messageid` is still the key (unique per request, stable across a retried ingest POST, so retries deduplicate), but the fallback is now unique per event instead of `'apigee-' + Date.now()` / an empty `requestId` segment. Two distinct requests sharing one key would make the ingestor answer DUPLICATE and silently drop the second, under-billing the caller.
- KVM key `product_type` (default `API`, trimmed + upper-cased, unknown values passed through): every event now carries the `productType` the ingestor requires in production. The (unwired) compound builder sets it too.

### Fixed (product type)
- An MCP `tools/call` without `params._meta.agent_id` was sent as `MCP_SERVER` with an empty `agentId`, which the ingestor rejects. It is now `MCP_SERVER` only when both `toolName` and `agentId` are present, otherwise the configured type. Events missing the fields their `productType` requires are not sent (`aforo.skipReason` names the fields).

Brings the shared flow in line with the ingestor contract. **Breaking**: `default_metric` is required, customer identity no longer falls back to the developer app, and JWT validation is now opt-in. Not verified on a live Apigee org.

### Fixed
- Docs: the example ingestor URL is now `https://api.aforo.ai/v1/ingest/batch`. `ingest.aforo.ai` is CloudFront in front of S3: a POST gets a 301 from AmazonS3 and never reaches the ingestor.
- **Auth**: the ServiceCallout sent `Authorization: Bearer {api_key}` + `X-Tenant-Id`; the ingestor reads only `X-API-Key` (and rejects Bearer with 401). Now `X-API-Key` alone, from a `private.` variable so it is masked in Debug.
- **Customer**: `customerId` was `developer.app.name` / `developer.email` / `''` — Apigee names, not Aforo customer ids, and empty ones were sent anyway. Now the verified JWT `customer_id` (`aforo.customer_id`), else the newly implemented `customer_id_source = flow_variable:<name>` (client-controlled variables refused); nothing is sent without one or when it exceeds 64 chars.
- **Metric**: `{method} {path}` default replaced by `metric_mappings` (EXACT/PREFIX/CONTAINS JSON) + `default_metric`; the pattern applies only if set.
- **Skips**: `OPTIONS`, `exclude_paths` and `exclude_status_codes` (read but previously unused), and quantity ≤ 0. The send step is conditioned on `aforo.sendEvent`.
- **quantity_source = response_size** is implemented (was read but ignored).
- **JWT**: `AforoJwtValidation` had no condition, so every request without an Aforo JWT got 401. The three JWT steps now run only when `jwt_validation_enabled = true`.
- **Margin guard**: read `aforo.marginGuardEnabled`, `aforo.marginGuardUrl` and `aforo.customerId`, none of which anything set — it could never run. The KVM now loads `margin_guard_enabled`/`margin_guard_url`, the JS uses the JWT customer/tenant, and the step is conditioned. The RaiseFault used a `? :` ternary in a message template (invalid) and a `<Condition>` element RaiseFault does not have; the header value is now set by the JS and the condition moved to the Step.
- **MCP**: `mcp_enabled` / `mcp_product_id` are now loaded from the KVM; MCP idempotency key no longer includes `Date.now()`.
- Bundle manifest lists all policies and JS resources the flow uses.
- `aforo-compound-metering.js` / `aforo-preflight-quota.js`: removed the `apiproxy.consumerkey` (the caller's API key) customer fallback. Removed the unreferenced duplicate `aforo-mcp-metering.js`.

### Docs
- KVM is organization-scoped (the docs created entries with `--env`, which the policy never reads).

## [2.0.0] — 2026-06-29

Initial public distribution packaging for the Apigee shared flow: README, user guide, and a top-level `VERSION` file, documented against the 2.0.0 security-hardened source.

This packaging documents the Apigee slice of the **v2.0.0 security release (2026-04-23)** — tenant/customer-ID IDOR fix:

- `resources/jsc/aforo-metering.js`: removed the `request.header.X-Agent-Id` fallback. `agentId` is now sourced exclusively from the JSON-RPC payload's `params._meta.agent_id`; the header is client-settable and was a billing-attribution spoof vector.
- `resources/jsc/aforo-mcp-metering.js`: same fix for the MCP-only variant.
- `tests/unit-tests.cjs`: test harness rewritten (was broken under the ESM-module workspace root) and 2 security regression tests added; all 15 tests pass.

Closes the Apigee finding (1 MEDIUM) from the 2026-04-20 gateway-plugins IDOR advisory.

## [1.1.0] — 2026-04-16

- Bundle aligned with the repo-wide v1.1.0 release.

## [1.0.0] — 2026-04-01

- Initial release: `PostClientFlow` metering via a JavaScript policy + `ServiceCallout` send, with config read from the org-scoped `aforo-metering-config` KVM.
- Optional JWT/JWKS validation steps (`AforoJwtReadConfig` → `AforoJwtValidation` → `AforoJwtAssignHeaders`) ahead of metering.
