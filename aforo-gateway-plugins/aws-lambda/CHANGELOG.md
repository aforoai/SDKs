# Changelog — aforo-metering-lambda

Format: [Keep a Changelog](https://keepachangelog.com). Versioning: [SemVer](https://semver.org).

This function ships on the Aforo gateway-plugins line; the whole repo is versioned and tagged together. The version lives in `package.json`. Entries below are the AWS-Lambda-specific slice of each repo release (see the parent `aforo-gateway-plugins/CHANGELOG.md` for the cross-plugin picture).

## [2.10.0] - not yet released

The metering proxy can bill an LLM answer's tokens by type, streams included: input, output, cache read, cache write and reasoning, read from the OpenAI, Anthropic or Gemini answer the proxy already buffers, and sent as one compound event per answer. A stream that ends without its usage report is billed with an estimate instead of nothing. **Off by default:** with `LLM_USAGE_ENABLED` unset, records, events and every existing test are unchanged. Rules: aforo-metering-sdks `contract/LLM-USAGE-SPEC.md` (read 2026-12-11). Not run on a live stage or against a real provider.

### Added
- **`llm-usage.js`: token usage from a buffered answer.** OpenAI Chat Completions and Responses, Anthropic Messages and Gemini `generateContent` / `streamGenerateContent`, as a JSON body, an event stream (`text/event-stream`, Gemini with `alt=sse`; lines may end in CRLF, CR or LF) or Gemini's JSON-array stream. An answer is read only when it carries its provider's markers (spec section 3): `object` `chat.completion` / `chat.completion.chunk`, `object` `response` or a `response.*` event, Anthropic `type` `message` with `role` `assistant` or its stream events, Gemini `usageMetadata` or a candidate with `content.parts`. Anything else on an LLM route sends no token event and no estimate, so a search API's `{"candidates":[…]}` or a ticketing API's `{"type":"message"}` is never billed as tokens; a Chat-shaped answer without `object` is not read (send the headers instead). A background Responses answer still `queued` or `in_progress` sends nothing: OpenAI bills it when it completes. Disjoint counts: OpenAI `cached_tokens` and `cache_write_tokens` come out of the prompt / input count and `reasoning_tokens` out of the completion / output count; Anthropic `cache_read_input_tokens` and `cache_creation_input_tokens` as their own types, `output_tokens_details.thinking_tokens` out of `output_tokens` (in a stream it arrives on the final `message_delta`); Gemini `cachedContentTokenCount` out of `promptTokenCount`, `toolUsePromptTokenCount` added to INPUT, `thoughtsTokenCount` as REASONING. A count that is missing, negative or not a number reads 0, a fraction is rounded down, a subtraction below zero gives 0 (logged once). The `x-aforo-input-tokens`, `-output-tokens`, `-cache-read-tokens`, `-cache-write-tokens`, `-reasoning-tokens`, `x-aforo-model` and `x-aforo-model-provider` response headers win when one count header holds a whole number; they are read on any answer.
- **Estimates.** OpenAI without `include_usage` (`no_usage`), a provider error event or a broken connection mid-stream (`error`), or the proxy's `UPSTREAM_TIMEOUT_MS` cutting the stream (`timeout`; the client still gets `504`): output is `max(reported so far, ceil(code points / 4))` of the text the stream delivered (text, refusal, tool-argument and thinking deltas; Gemini's thought parts excluded), input `ceil(code points / 4)` of the request's text when not reported; cache and reasoning are never estimated. Marked `tokens_estimated`, `tokens_estimated_reason`, `tokens_estimated_types`.
- **`metering-proxy.js`: `LLM_USAGE_ENABLED`, `LLM_USAGE_PATHS`, `LLM_TRUSTED_RESPONSE_ID_HOSTS`.** On those routes the usage record carries `llm` (counts by type, model, provider, response id, correlation id, stream, service tier, estimate) in place of `tokens`. On a timeout or a broken connection the proxy keeps what the upstream sent so far (`err.partialUpstream`) to estimate from. With `PREFLIGHT_QUOTA_ENABLED`, a call on an LLM route is also checked against the INPUT and OUTPUT token metrics.
- **`index.js`: one compound event per LLM answer** to `/api/v1/ingest/compound/batch` (at most 500 per request; `AFORO_COMPOUND_ENDPOINT`, default `AFORO_ENDPOINT`'s origin), one measurement per type above zero in the order INPUT, OUTPUT, CACHE_READ, CACHE_WRITE, REASONING (`unit` `tokens`, `tokenType`), `model`, `provider`, metadata `llm_api`, `response_id`, `stream`, `service_tier`, `session_id`, `trace_id` and the estimate keys only. It replaces the `TOKEN_METRIC` event for that call; the call event is unchanged. Metric names: `LLM_TOKEN_METRICS` (`TYPE=Metric name;…`, defaults Agent Input / Output / Cache Read / Cache Write / Reasoning Tokens). `productType`: `LLM_PRODUCT_TYPE` (default `API`; the ingestor refuses an event without one).
- **Same id as the SDK wrappers, for the providers' own hosts.** `correlationId` = version 5 UUID of `<provider>:<response id>` (namespace `c8a3a2f4-4b8e-5d39-9a6b-0f6a3c1e7d52`), with the API's provider even when `x-aforo-model-provider` names another, so an answer metered here and by an SDK, or a redelivered log line, is billed once. Only when `UPSTREAM_URL`'s host is a provider's own (`api.openai.com`, `*.openai.azure.com`, `*.cognitiveservices.azure.com`, `api.anthropic.com`, `generativelanguage.googleapis.com`, `aiplatform.googleapis.com`, `*-aiplatform.googleapis.com`) or listed in `LLM_TRUSTED_RESPONSE_ID_HOSTS` (a host name or `*` plus a suffix, any case): some OpenAI-compatible servers reuse response ids (old Ollama answered `chatcmpl-0` to `chatcmpl-998`), and keyed by such an id a later call would be dropped by the ingestor as a duplicate. The proxy decides once, from its upstream, and writes `responseIdTrusted` in the record; an `UPSTREAM_FUNCTION` is never trusted. Any other upstream, and an answer without a response id: a version 5 UUID of `aforo-request:<API Gateway request id>` (stable across Lambda redelivery, rule 21); `metadata.response_id` is still sent. `aforo-metering` keeps to the proxy's decision when it has to rebuild an id.
- **Compound answers** (TRANSPORT-SPEC "Compound batches"): `results[i].retryable` → resent with the same `correlationId`; still failing after the in-handler retries, the handler throws so Lambda redelivers. `success: false` and not retryable → dropped, logged and counted in `EventsRejected`. An answer without one result per event follows the batch rules. The top-level `failed` is not read.
- `template.yaml`: `LlmUsageEnabled` (`false`), `LlmUsagePaths`, `LlmTrustedResponseIdHosts` (empty; proxy), `LlmTokenMetrics` (both functions), `LlmProductType` (metering function).
- Tests: `tests/llm-usage.test.js` (498): every recorded fixture of the SDK repo (`tests/llm-fixtures/`, an identical copy of `contract/llm-fixtures/`) against `expected.json`, the spec's UUID vectors, no type counted twice, estimates, the proxy against a local upstream that streams, stalls and cuts, and the compound delivery against a mock ingestor (redelivery, retryable, rejected, outage); answers without the provider's markers (none sent, headers still read), queued and in-progress Responses, CR and CRLF streams, the trusted host list, and request-id keying for an untrusted `UPSTREAM_URL` and for an `UPSTREAM_FUNCTION` (each in its own process). `tests/template.test.js` 156 → 170.

### Not covered
- A route metered only from its access log (no body there), compressed bodies, bodies over 6 MiB, and an `UPSTREAM_FUNCTION` upstream that times out (no partial answer to estimate from).
- Keep `UPSTREAM_TIMEOUT_MS` (default 25 s) below API Gateway's integration timeout (29 s by default), so the proxy cuts a long stream and its record is written.
- The fixtures are copies: when the SDK repo's `contract/llm-fixtures/` changes, copy it again.

## [2.9.0] - not yet released

The metering proxy answers `429` when the customer's Aforo limit is used up, the AWS counterpart of the Kong plugin's pre-flight quota check (off by default). Billing identity (an agentic goal, an AI agent's session, an MCP call's agent) no longer comes from anything the client sends, as in the Kong plugin since 2026-10-19; the upstream reports with the Kong plugin's response headers; a customer key bound to several subscriptions no longer pins every call to the first; and several stacks (one per product type) can run in one account and region. **Behaviour changes** are listed under Changed. Run live on 8 December 2026: all four product types (API, AGENTIC_API, MCP_SERVER, AI_AGENT) passed on an API Gateway stage against production Aforo, with the fixes below.

### Added
- **`metering-proxy.js`: the Aforo limit (`PREFLIGHT_QUOTA_ENABLED`).** Before the upstream is called, the proxy asks the usage-ingestor's `POST /api/v1/quota/check` (through `preflight-quota.js`, `X-API-Key` = the metering key) whether the authorizer's customer may make the call. `DENY` → `429` with `Retry-After` (the ingestor's `retryAfterMs` rounded up, at most 60 s; 5 s when it sends none) and `{"message","retryAfter"}`; the upstream is not called. `WARN` serves the call with `X-RateLimit-Warning: approaching-limit`; the ingestor's headers are added on `ALLOW` / `WARN`.
- **Which calls are checked.** The metrics come from `index.js` itself (`buildUsageEvent` on the record the call would write), so the check asks about exactly the metrics the call is billed to: the call's metric (`METRIC_MAPPINGS` → `METRIC_NAME_PATTERN` → `DEFAULT_METRIC`), the tool-call metric for an MCP `tools/call`, plus `TOKEN_METRIC` for an `AI_AGENT` call. Not checked: no `customerId`; calls `aforo-metering` would not bill; JSON-RPC requests without a `tools/call` (`initialize`, `tools/list`, notifications), as in the Kong plugin.
- **Fail modes, as in the Kong plugin (2.8.0 / 2.8.3).** No answer (timeout, error, non-2xx, no decision, unreadable key) lets the call through by default (`PREFLIGHT_QUOTA_FAIL_OPEN`), except for a customer the ingestor last reported `"prepaid": true`, who gets `503` with `Retry-After: 1` (`PREFLIGHT_QUOTA_PREPAID_FAIL_CLOSED`, default on; kept 7 days per container, forgotten on `"prepaid": false`). A circuit breaker (`PREFLIGHT_QUOTA_BREAKER_THRESHOLD` 5, `PREFLIGHT_QUOTA_BREAKER_COOLDOWN_S` 10, per container) stops calling a failing check.
- **Refused calls are not billed.** A `429` writes its usage record with `status: 429` and `"refused": "quota"` (429 is in the default `EXCLUDE_STATUS_CODES`); a `503` writes no usage record.
- `template.yaml`: parameters `PreflightQuotaEnabled` (`false`), `PreflightQuotaUrl` (empty: `AforoEndpoint`'s origin + `/api/v1/quota/check`), `PreflightQuotaTimeoutMs` (1000), `PreflightQuotaCacheTtlMs` (1000), `PreflightQuotaFailOpen` (`true`), `PreflightQuotaPrepaidFailClosed` (`true`), `PreflightQuotaBreakerThreshold` (5), `PreflightQuotaBreakerCooldownS` (10). The proxy also gets the metering function's metric settings (`MetricMappings`, `DefaultMetric`, `MetricNamePattern`, `McpMetric`, `TokenMetric`, `ProductType`) and `AforoEndpoint`. Only with the check on (condition `ProxyPreflight`) does it get `AFORO_API_KEY_SECRET_ARN` and `secretsmanager:GetSecretValue` / `DescribeSecret` on exactly that ARN (plus `kms:Decrypt` via Secrets Manager with `SecretsKmsKeyArn`).
- Tests: `tests/proxy-preflight.test.js` (72), `tests/template.test.js` 86 → 118.

### Fixed (load test, 9 December 2026)
- **A hard limit on a call count is no longer passed under load.** An `ALLOW` was reused for `PREFLIGHT_QUOTA_CACHE_TTL_MS` (1 s) while the ingestor had held one call for it, so with many containers more calls got through than the limit (the 2,000-call load test let more than 300 through a 300-call limit; with a 1 ms cache exactly 300). A check now asks for a batch (`batch`, `PREFLIGHT_QUOTA_BATCH` / SAM `PreflightQuotaBatch`, default 10, 1-100), and an `ALLOW` / `WARN` that carries `heldCalls` (usage-ingestor #168) serves at most that many calls (unspent ones dropped after 30 s, inside the ingestor's 120 s hold). An answer without `heldCalls` is reused by time as before; `DENY` caching is unchanged. The `AI_AGENT` session check (estimate 0) asks for no batch.
- Tests: `tests/guards.test.js` 43 -> 55, `tests/template.test.js` +2.
- **A throttled Lambda upstream answers `503`, not a billed `502` (#22).** When AWS refused to run the `UPSTREAM_FUNCTION` because its concurrency was used up (`TooManyRequestsException`; the load test's agent had reserved concurrency 1: 151 calls got `502`), the proxy answered `502` and the call was billed as `ERROR`. It now answers `503` with `Retry-After: 1`, the record is marked `"refused": "upstream-throttled"` so `aforo-metering` never bills it, and the log names the AWS reason. Tests: `tests/metering-proxy.test.js` +7, `tests/agent-mcp.test.js` +1.

### Changed (billing identity from trusted sources only)
- **`AGENTIC_API` is the operator's type, and its goal is not the client's.** A client's `traceparent` / `x-trace-id` no longer turns an `API` call into `AGENTIC_API` (any client could change how its calls were typed). With `PRODUCT_TYPE=AGENTIC_API`, the event's `traceId` (the goal Aforo folds calls into) is the upstream's trace response header (`UPSTREAM_TRACE_ID_HEADER`, default `x-aforo-trace-id`, read by the proxy), else the request id: one request, one goal. Before, it was the client's trace id, so a caller could join another customer's goal. The client's trace headers still travel in `event.trace` for correlation. Kong: `trace_id_header`, else its request id.
- **`AI_AGENT`: the session trace is derived, never the client's `traceparent`.** `traceId` = a hash of customer + agent + session, so a caller can no longer fold its calls into another customer's session. The session is the upstream's (`UPSTREAM_SESSION_ID_HEADER`, default `x-aforo-session-id`), else the request; the client's `x-session-id` is no longer used (it let a caller choose how its calls were grouped and billed). Kong: `session_id_header`, else its request id.
- **The agent of an `AI_AGENT` / `MCP_SERVER` event:** the credential's `agent_id` (authorizer) → the upstream's agent response header (`UPSTREAM_AGENT_ID_HEADER`, default `x-aforo-agent-id`) → `AGENT_ID` (new, operator setting) → the API itself (API Gateway `apiId`), as Kong falls back to its service id. Never the JSON-RPC `params._meta.agent_id`: the ingestor keys per-agent rate limits by tenant + agent id, so a client-chosen id could spend another customer's agent limit. An `AI_AGENT` call with a customer key (no `agent_id`) is now billed under that chain instead of skipped.
- **The upstream's quantity response header** (`UPSTREAM_QUANTITY_HEADER`, default `x-aforo-quantity`, Kong's `quantity_header`) is the event quantity; for `AI_AGENT`, the token count when the upstream reports no input/output split. A backend built for the Kong plugin is now billed the same behind AWS.
- **`key-authorizer.js`, customer keys:** `subscriptionId` is set only when the key has exactly one active subscription (as on the JWT path), and `subscriptionIds` lists them all. Before, the introspection answer's first subscription was stamped on every call, so a key serving two products billed product B's calls to product A's subscription.
- **A refused call is never billed:** `aforo-metering` skips a proxy record with `refused` whatever `EXCLUDE_STATUS_CODES` says.

### Added (one product per API)
- **`key-authorizer.js`: the product (`AFORO_PRODUCT_ID`, SAM `AforoProductId`).** Aforo's introspection answer lists the products a key was bought for (`productIds`); with `AFORO_PRODUCT_ID` set, a key or client secret whose `productIds` do not contain it gets `403` (`PRODUCT_NOT_SUBSCRIBED`), as do `productIds: []` and an answer without `productIds`. Before, any live key of the tenant opened every API the authorizer guarded, so a customer who bought one product could call all of them. Empty (the default) keeps the old behaviour. A JWT is checked against its `product_ids` claim when it has one; Aforo's tokens do not carry it yet, so a JWT without it is accepted, with one warning per container. The MuleSoft policy's `aforo-product-id` does the same.
- **`key-authorizer.js`: agent client secrets.** A bearer value of 48 lowercase hex (an agent credential's client secret) is introspected like a customer key; the answer's `agentId` goes into the context, so the agent billed comes from Aforo, as on the JWT path. The MuleSoft policy accepts the same.
- Tests: `tests/key-authorizer-product.test.js` (29), `tests/template.test.js` +2.

### Fixed (AI agent sessions)
- **A session unit counts conversations, not calls (`SessionMetric`, `SESSION_METRIC`).** A gateway sees calls, so the only way to bill an AI agent's sessions was to put the session unit (e.g. `Agent Sessions`, COUNT) on `DefaultMetric`, which billed every call as a session: on a live stage, two conversations were billed as five sessions and the hard limit blocked the customer. With `SessionMetric` set, every `AI_AGENT` call also sends a session event (quantity 1) whose idempotency key is the session's (`session:<traceId>`, the hash of customer + agent + session), so Aforo keeps the first and refuses the rest as duplicates: billing, quotas and revenue count one per conversation with no change in Aforo. `DefaultMetric` set to the same name sends no separate per-call event. The session event never carries `SESSION_END` (a later call's duplicate is dropped); the token event does. The proxy's quota check asks about the session metric too, with `estimatedQuantity: 0`: before the call the conversation is unknown (the upstream names it in its answer), so the ingestor holds no share per call and its count of conversations decides (holding 1 per call refused the 6th message of 2 conversations on a live stage; needs the usage-ingestor that skips the hold for an estimate of 0). Two limits remain: at a full session quota a customer cannot continue an open conversation, and a new conversation started in the seconds before its event is counted can go one over. Empty by default: existing stacks do not change.
- Tests: `tests/agent-session.test.js` (25), `tests/proxy-preflight.test.js` +9, `tests/template.test.js` +3.

### Fixed (real MCP server and AI agent, 9 December 2026)
Found by running a real MCP server (the official MCP SDK, streamed answers) and a real AI agent (Amazon Bedrock Nova Micro) behind the proxy on production Aforo.
- **An upstream timeout is `504` and metered `TIMEOUT`.** The proxy answered `502` when the upstream did not answer within `UPSTREAM_TIMEOUT_MS`, so `aforo-metering` recorded the call as `ERROR`. A timeout (`fetch`'s `TimeoutError`, or the AWS SDK's `AbortError` / "Request aborted" for `UPSTREAM_FUNCTION`) now answers `504 {"message":"Gateway Timeout"}`; other upstream failures stay `502`.
- **A call the upstream never answered counts no AI-agent session.** With `SessionMetric` set, a timed-out `AI_AGENT` call had no upstream session, so its session was its request id and it was billed as one more `Agent Sessions` (seen live). The proxy now marks its own `502` / `504` with `"upstreamFailed": "timeout" | "error"` in the usage record; `aforo-metering` sends no session event for it (only a proxy record can carry the mark). The call event and its `TIMEOUT` / `ERROR` status are still sent; with `DefaultMetric` = `SessionMetric` nothing is sent for it.
- **Streamed answers are billed.** Token usage of a `text/event-stream` answer was never read, so a streamed AI-agent call billed 0 tokens (seen live). The proxy reads the stream's usage events (at most 1 MiB, not compressed): Anthropic `message_start` (`message.usage`, `message.model`) and the last `message_delta` `usage.output_tokens`; OpenAI's chunk with `usage` (`stream_options.include_usage`). The stream reaches the client unchanged and its text is never logged.
- **The token provider comes from the model.** Any Anthropic-shaped body was labelled `anthropic`, also Bedrock Nova's (seen live). `model_provider` is now the upstream's `x-aforo-model-provider`, else the model's family (`claude` → anthropic, `nova` / `titan` → amazon, `gpt` / `o1`… → openai, `llama` → meta, `mistral`, `gemini` → google, `command` → cohere), else the body shape as before.
- **The token event sends `model` and `provider` as event fields.** The usage-ingestor's Model / Provider fields (summary by model, COGS, the event's Provider box) read the top-level `model` / `provider`, else metadata `model_name` but never `model_provider`, so every AWS token event reached Aforo with no provider (seen live: Provider "—" while `metadata.model_provider` was `amazon`). `metadata.model_name` / `model_provider` are still sent for metric filters that use them.
- Not changed: a timed-out MCP tool call has no session (the upstream never named one, and the client's `Mcp-Session-Id` is never used); failed and timed-out calls are metered as before (`EXCLUDE_STATUS_CODES` decides).
- Tests: `tests/metering-proxy.test.js` 91 → 114, `tests/agent-session.test.js` 25 → 31, `tests/agent-mcp.test.js` +2.

### Fixed (MCP tool outcome)
- **A tool that fails inside an HTTP 200 is metered `ERROR`, not `SUCCESS`.** `metering-proxy.js` reads the upstream's JSON-RPC answer to each `tools/call` (JSON or `text/event-stream`, at most 1 MiB, not compressed), matched by id, and gives the call the Kong plugin's outcome (2.8.5): JSON-RPC error `-32001` → `TIMEOUT`, any other error or `result.isError: true` → `ERROR`, any other result → `SUCCESS`. `index.js` sends it as the event's `executionStatus`. Only on a 2xx; a call whose answer is not read keeps the HTTP outcome. Before, the status came from the HTTP code only, so `OUTCOME_BASED` weights and `SUCCESS`-only metric filters billed a failed tool as a success.
- **An MCP tool call carries its session.** The event's `sessionId` is the upstream's `x-aforo-session-id`, else the `Mcp-Session-Id` the upstream answered with (hashed to 64 characters when longer, not dropped), as in the Kong, Apigee and Azure plugins. Before, an MCP event had no session at all, so MCP session units (session duration, active sessions) were always 0 behind AWS. The client's `Mcp-Session-Id` request header is never used.
- Tests: `tests/mcp-outcome.test.js` (22 → 31).

### Added (several stacks per account)
- `template.yaml` `InstanceName` (empty by default: the fixed names, so existing stacks do not change). A value suffixes every name (`aforo-metering-<name>`, `aforo-metering-proxy-<name>`, `aforo-key-authorizer-<name>`, the failure queue and alarm, the log groups, the subscription filters and the API Gateway authorizer), so one stack per product type can run in one account and region; until now the fixed names allowed one stack, and so one `ProductType`.
- `ApiGatewayLogGroupName` may be empty: no access-log subscription, for a stack that meters only through the proxy (before, such a stack needed an access-log group to exist or the deploy failed).
- Parameters `AgentId`, `UpstreamSessionIdHeader`, `UpstreamTraceIdHeader`, `UpstreamAgentIdHeader`, `UpstreamQuantityHeader` (defaults: the Kong plugin's header names; empty turns one off).

### Notes
- With the check on, the proxy loads `index.js`, `preflight-quota.js` and `aws-secret.js`; a hand-built proxy zip must include them. With it off, `metering-proxy.js` alone still works.
- The quantity asked about is 1 (the tokens of an `AI_AGENT` call are not known before the upstream answers): the check asks whether the quota is already used up, not whether this call would pass it.
- A refused call carries `"refused"` and is skipped by `aforo-metering` (see Changed), so metering `429` does not bill it.

#### Upgrade from 2.8.0
1. `sam deploy` with the same parameters changes nothing.
2. To turn it on: `PreflightQuotaEnabled=true` (and a stack with `UpstreamUrl` or `UpstreamFunction`). Point the metered methods' integration at `aforo-metering-proxy` if they are not already.

## [2.8.0] - not yet released

The token audience is required in both authorizers (G326, 11 Nov 2026 architecture re-check). **Breaking for a deployed authorizer without `AFORO_JWT_AUDIENCE`.** The metering function (`index.js`), `metering-proxy.js` and `margin-guard.js` are unchanged. Not run on a live API Gateway stage.

### Before you upgrade
Set `AFORO_JWT_AUDIENCE` on each authorizer function, then deploy 2.8.0. `https://api.aforo.ai` is what Aforo's issuer writes into every OAuth access token since organization-service #171 (merged 2026-11-13; env `AFORO_OAUTH_TOKEN_AUDIENCE` changes it). `authorizer.js` 2.6.0 and later already check the variable, so set it, call a route with a fresh token, and only then deploy. Stacks from `template.yaml` get the value from the new parameter `AforoJwtAudience` (default `https://api.aforo.ai`).

### Changed (breaking)
- **`authorizer.js`: `AFORO_JWT_AUDIENCE` is required.** Before, an unset value skipped the `aud` check with one warning. Now every request is denied with `error: AUDIENCE_NOT_CONFIGURED` (logged once per container) until it is set.
- **`key-authorizer.js` checks `aud`, and requires `AFORO_JWT_AUDIENCE` for JWTs.** It did not read the claim before. A JWT whose `aud` names none of the audiences, or that has none, gets 401; with the variable unset every JWT gets 401 and the log says what to set. Customer keys (`sk_live_` / `sk_test_`) are not affected.

### Added
- `AFORO_JWT_AUDIENCE_CHECK_DISABLED=true` on both authorizers: skip the `aud` check while `AFORO_JWT_AUDIENCE` is unset (logged once per container). The explicit opt-out; ignored when the audience is set.
- `AFORO_JWT_AUDIENCE_ALLOW_MISSING=true` on `key-authorizer.js` (already on `authorizer.js`): accept a JWT with no `aud` claim. A wrong `aud` is still refused.
- `template.yaml`: parameters `AforoJwtAudience` (default `https://api.aforo.ai`), `AforoJwtAudienceCheckDisabled` and `AforoJwtAudienceAllowMissing` (both `false`), passed to the key authorizer function.
- Tests: `authorizer.test.js` 151 (unset denies with `AUDIENCE_NOT_CONFIGURED`, the opt-out, `aud: null`); `key-authorizer-jwt.test.js` 65 (accepted, wrong, missing, odd-typed `aud`, allow-missing, unset refuses JWTs but not keys, the opt-out); `template.test.js` 86.

#### Upgrade from 2.7.1
1. `authorizer.js`: add `AFORO_JWT_AUDIENCE=https://api.aforo.ai` (or your issuer's audience) to the function's environment. Confirm a fresh token is allowed.
2. `key-authorizer.js` deployed by hand: add the same variable. Before 2.8.0 it is ignored, so this is safe to do first.
3. Deploy 2.8.0 (`sam deploy` for a template stack; no new parameter needed with Aforo's default audience).

## [2.7.1] - not yet released

`template.yaml` and documentation only; the function code is unchanged from 2.7.0. Not deployed to AWS.

### Added
- **Alarm on the failure queue (G336).** The template created the OnFailure queue `aforo-metering-failures` but no alarm, so a batch every retry failed to deliver sat there unnoticed until its 14 days ran out. New `AforoMeteringFailureAlarm` (`AWS::CloudWatch::Alarm`): `ApproximateNumberOfMessagesVisible` (Maximum, 5 minutes) `> 0` on the queue, `TreatMissingData: notBreaching` (an idle queue publishes no data points). Optional parameter `FailureAlarmTopicArn` (an SNS topic, default empty) receives the alarm and its recovery; new output `FailureAlarmName`.
- Tests: `tests/template.test.js` +13 (retry policy and OnFailure destination, queue retention, the alarm's metric, threshold, missing-data handling, topic parameter, output).

### Changed (documentation)
- The one-click install in organization-service now creates the same failure queue (`aforo-metering-<id>-failures`) with its alarm, reserves concurrency (10), runs the function on arm64 and sets a 14-day retention on `/aws/lambda/aforo-metering-<id>` (G336, G338, G339). README and USER_GUIDE no longer say it has no failure queue. It needs the connection's stack at `aws-cloudformation` 3.2.2.

#### Upgrade from 2.7.0
1. `sam deploy` with the same parameters adds the alarm. Pass `FailureAlarmTopicArn=<topic ARN>` to be notified.

## [2.7.0] - not yet released

Authorizers safe by default (G341). Not run on a live API Gateway stage: the suites drive both handlers with TOKEN and REQUEST events, and `cfn-lint` validates the template.

### Changed
- **Breaking for a `TOKEN` authorizer with a result TTL above 0 — an Allow now covers the called method ARN by default**, in `authorizer.js` and `key-authorizer.js`, with or without `AFORO_ROUTE_SCOPES`. Before, without a route map, an Allow covered the whole stage (`arn:…:<apiId>/<stage>/*`), so one cached answer opened every route. A `TOKEN` authorizer caches by token alone, so with a TTL above 0 the second route a client calls now gets 403 until the TTL runs out. New `AFORO_POLICY_RESOURCE`: `method` (default) or `stage` (the pre-2.7.0 stage-wide Allow, one warning per container; ignored while `AFORO_ROUTE_SCOPES` is set).
- **`template.yaml` creates the API Gateway authorizer** for `key-authorizer.js` when `AuthorizerRestApiId` is set (and `DeployKeyAuthorizer=true`): `REQUEST`, identity sources `method.request.header.Authorization,context.httpMethod,context.path`, result TTL `AuthorizerResultTtlSeconds` — default 60, `MaxValue` 60, so the stack cannot set the 840 s that once kept revoked tokens working 14 minutes. Output `KeyAuthorizerId`. New parameters `AuthorizerPolicyResource` (default `method`) and `AuthorizerRouteScopes` (default empty) set `AFORO_POLICY_RESOURCE` and `AFORO_ROUTE_SCOPES` on the function.
- Route-scope parsing and matching moved from `authorizer.js` to the new `route-scopes.js`, shared by both authorizers. Hand-built zips must include it.
- AUTHORIZER.md: the `key-authorizer.js` CLI example created a `TOKEN` authorizer with a 300 s TTL; it now creates a `REQUEST` authorizer with 60 s, as does the `authorizer.js` example. New section "Safe defaults".

### Added
- **Scopes per route in `key-authorizer.js`** (`AFORO_ROUTE_SCOPES`, same syntax and matching as `authorizer.js`). A customer key's scopes come from the introspection answer's `scopes` (pricing-service already returns them); a JWT's from its `scopes` claim. A missing scope → Deny for the called method (403, `error: INSUFFICIENT_SCOPE`); an unreadable method ARN → Deny (`ROUTE_UNKNOWN`); a map that is not valid → every call fails (500) until it is fixed, never Allow. The context gains `scopes`.
- `key-authorizer.js` accepts `REQUEST` authorizer events (token from the `Authorization` header).
- Tests: `tests/key-authorizer-scopes.test.js` (27), `tests/authorizer.test.js` 135 → 143, `tests/template.test.js` +19 (authorizer resource, TTL default and cap, identity sources, parameters). `npm test` all suites pass.

### Not changed
- **The TTL of an authorizer the template does not create.** The Lambda cannot see or shorten it; a revoked key or token keeps working until a cached Allow for that route expires. Authorizers created by hand, by other tooling, or without `AuthorizerRestApiId` keep the TTL they were given.
- The Aforo one-click AWS install (organization-service) deploys the metering function only, no authorizer, so it sets neither the TTL nor `AFORO_ROUTE_SCOPES`.
- `key-authorizer.js` still does not read `aud`.

#### Upgrade from 2.6.0

1. Hand-built zips: add `route-scopes.js`.
2. Find your authorizer's type and TTL: `aws apigateway get-authorizers --rest-api-id <id>`.
   - `REQUEST` with `context.httpMethod` and `context.path` in the identity sources, or any TTL of 0: nothing to do.
   - `TOKEN` with a TTL above 0: before deploying 2.7.0, either switch to the `REQUEST` authorizer (SAM: pass `AuthorizerRestApiId`, attach `KeyAuthorizerId` to your methods, redeploy the stage), set its TTL to 0, or set `AFORO_POLICY_RESOURCE=stage` (SAM: `AuthorizerPolicyResource=stage`) and its TTL to 60 s or less. Otherwise clients that call more than one route get 403 on the second route for up to the TTL.
3. Any TTL above 60: lower it to 60 or less (`aws apigateway update-authorizer --rest-api-id <id> --authorizer-id <id> --patch-operations op=replace,path=/authorizerResultTtlInSeconds,value=60`) and redeploy the stage.
4. Expect more authorizer invocations with the per-method cache: one per token, method and path per TTL.

## [2.6.0] - not yet released

`authorizer.js` only. Both settings are off until you set them; with neither set the authorizer behaves as in 2.5.2. Not run on a live API Gateway stage.

### Added
- **Scopes per route (G341).** `authorizer.js` passed the token's scopes on in the context and checked none of them, so any token of the workspace could call every route on the stage. New optional `AFORO_ROUTE_SCOPES`: a JSON object mapping `"METHOD /path"` to one scope or an array of scopes, all required. Segments may be `{param}` or `*` (one segment) and, last only, `{param+}` or `**` (the rest); the method may be `ANY` / `*`; the key `"*"` is the default for routes no other entry matches. The path compared is the one the client called (from the method ARN), segment by segment; the most specific matching entry wins. A token without a required scope is denied with `error: INSUFFICIENT_SCOPE`. A route no entry matches needs no scope, as before, unless `"*"` is set.
- **A map that is not valid denies every request** (`error: ROUTE_SCOPES_INVALID`) and logs the reason once per container and value. A method ARN without a readable method and path, or a path with a `.` / `..` segment or an encoded slash, is denied (`ROUTE_UNKNOWN`) when a map is set.
- **Per-method Allow when a map is set.** The Allow then names the called method ARN, not the stage, so a cached Allow for one route cannot open another route that needs a different scope. Without a map the Allow stays stage-wide. `authorizer.js` now also accepts a `REQUEST` authorizer event (token from the `Authorization` header), because per-method caching needs identity sources a `TOKEN` authorizer does not have.
- **Audience check (G326).** New optional `AFORO_JWT_AUDIENCE` (comma-separated): when set, the token's `aud` (a string or an array) must name one of them, else `error: INVALID_AUDIENCE`. `AFORO_JWT_AUDIENCE_ALLOW_MISSING=true` accepts a token with no `aud`, never one with a wrong `aud`. Unset: no check, one warning per container. Same names and meaning as the Kong plugin's `jwt_audience` / `jwt_audience_allow_missing`.
- Tests: `tests/authorizer.test.js` 52 → 135 (required scope present / missing, the Allow's resource, path parameters and wildcards, specificity, the `"*"` default, unmapped routes, no map, twelve invalid maps, REQUEST events, revocation with a map, every audience case).

### Not changed
- `key-authorizer.js` has the same gap and is not touched here: no route → scope map, a stage-wide Allow, `scopes` and `aud` not read. Recorded in AUTHORIZER.md and the README.
- `template.yaml` does not create `authorizer.js` or its API Gateway authorizer, so the result TTL and identity sources are documented (AUTHORIZER.md), not enforced.

#### Upgrade from 2.5.2

1. Nothing to do if you set neither variable.
2. Before setting `AFORO_ROUTE_SCOPES`: switch the API Gateway authorizer to `REQUEST` with identity sources `method.request.header.Authorization,context.httpMethod,context.path` and a result TTL of 60 s or less, or set a `TOKEN` authorizer's TTL to 0, then redeploy the stage. With a `TOKEN` authorizer and a TTL above 0, the second route a token calls gets 403 until the TTL runs out. Expect more authorizer invocations: one cached result per token, method and path.
3. Before setting `AFORO_JWT_AUDIENCE`: organization-service must mint `aud`. Set it together with `AFORO_JWT_AUDIENCE_ALLOW_MISSING=true`, wait for tokens without `aud` to expire, then remove `AFORO_JWT_AUDIENCE_ALLOW_MISSING`.

## [2.5.2] - not yet released

Fixes from the second wave 6 review. Not deployed to AWS.

### Fixed
- **A key that stays refused no longer calls Secrets Manager on every invocation.** Since 2.5.1 a 401 / 403 forces a reread of the secret (`refresh()`), which skips the 5-minute cache and the failure backoff. A revoked key or a wrong secret therefore made one `GetSecretValue` call per invocation. The forced reread now happens at most once per container per 60 seconds (`FORCED_KEY_REFRESH_MIN_MS`); in between, a refused batch makes the invocation fail at once (Lambda redelivers, the OnFailure queue keeps the events). A reread that finds a new key still resends the refused batches with it.
- Tests: one secret-wiring test (fails on 2.5.1); `npm test` all suites pass.

## [2.5.1] - not yet released

Fixes from the wave 6 review. Not deployed to AWS.

### Fixed
- **A rotated key no longer loses batches.** `aws-secret.js` caches the key for 5 minutes, and a 401 / 403 from the ingestor counted as a permanent rejection: the batch was dropped and the handler returned 200, so neither Lambda's redelivery nor the OnFailure queue kept the events. Now a 401 / 403 drops the cached key (`refresh()` on the secret source), rereads the secret once and resends the refused batches with the same bodies (same idempotency keys, so anything that did land is deduplicated). Refused again, the secret unreadable, or the secret still holding the same key: the batches count as transient and the handler throws, so Lambda redelivers and the OnFailure queue keeps them. With the plain `AFORO_API_KEY` there is nothing to reread, so a 401 / 403 throws.
- **A response that fails after its headers no longer crashes the runtime.** `aws-secret.js` (GetSecretValue), `authorizer.js` (JWKS) and `key-authorizer.js` (introspection) had no `res.on('error')`, so a timeout or reset after the headers was an unhandled error. They now reject; `index.js` and `compound-metering.js` got the same listener, and the JWKS fetch drains a non-2xx body.
- **Secret ARN parameters require the full ARN.** `AforoApiKeySecretArn` and `AforoTenantKeySecretArn` accepted a partial ARN (no six-character suffix), but the SAM `AWSSecretsManagerGetSecretValuePolicy` grants that exact ARN, so the function was denied every read. The `AllowedPattern` now requires the `-XXXXXX` suffix; the descriptions and README say so.
- **Margin guard** skips a customer id over 128 characters (pricing answers 400 to it) instead of calling pricing on every request; it has no breaker, so a 4xx was already only logged and let through.
- `preflight-quota.js`: the `build429Response` comment said a DENY without a wait gets `Retry-After: 60`; the code sends 5 s (`DEFAULT_DENY_RETRY_S`), as the README says.
- Tests: key rotation through a local Secrets Manager and ingestor (`secret-wiring.test.js`, +8), `refresh()` and a response dying after its headers (`aws-secret.test.js`, +5), the ARN patterns (`template.test.js`, +4), the 128-character margin-guard cap (`margin-guard.test.js`, +1).

## [2.5.0] - not yet released

### Runtime

- **Node.js 24 (`nodejs24.x`) for every function in `template.yaml`** (was `nodejs20.x`, deprecated on 2026-04-30; AWS blocks creating functions on it from 2027-02-01 and updating them from 2027-03-03). The code uses Node.js built-ins only and the suite passes on Node 24. Upgrade note: a stack update replaces the runtime in place; no configuration change. The organization-service one-click deploy uses the same runtime from its matching release.

### Security (G340, G341, G342, G343, G344; W6.2 review fixes)

- **`authorizer.js` revocation fails closed (G340).** The Redis lookup used a plain TCP socket with no AUTH, and read any reply not starting with `$` (for example `-NOAUTH`), a timeout or a connection error as "not revoked". It now connects with TLS (default; `REDIS_TLS=false` only for a local Redis, logged), sends `AUTH` when `REDIS_AUTH_SECRET_ARN` (Secrets Manager, via `aws-secret.js`) or `REDIS_AUTH_TOKEN` is set (`REDIS_USERNAME` for ElastiCache RBAC), sends both `GET`s on one connection, and parses RESP. A timeout (`REDIS_TIMEOUT_MS`, default 1000), TLS failure, error reply or unexpected reply denies the token with `error: REVOCATION_CHECK_FAILED`. With no `REDIS_HOST`, revocation is still not checked (logged once per container).
- **Allow policy covers one stage (G341).** The Allow resource was built by cutting the method ARN on `:`, which left the method path in place with `:*` appended — neither the documented API-wide wildcard nor the method. It is now `arn:…:<apiId>/<stage>/*`; Deny covers the called method only. AUTHORIZER.md recommended an 840 s authorizer cache, so a revoked token stayed allowed ~14 minutes; it now says 60 s or less (0 to check every call). `authorizer.js` has no per-route scope configuration, so scopes are still only passed on in the context.
- **JWKS refetch on an unknown `kid` is rate-limited (G343).** It cleared the cache and refetched on every request with an unknown `kid`. Now at most one refetch per 30 s; if it fails the previous key set stays in use. A failed fetch no longer blocks requests while a fresh key set is cached (the 30 s error backoff was checked before the cache).
- **`margin-guard.js` cache is bounded and per tenant key (G342, on top of G332).** Least-recently-used eviction at `marginGuardCacheMaxEntries` (default 10000; it used to clear the whole cache when full); expired entries are dropped on read; the cache key includes a fingerprint of `apiKey`, so a container used with two tenants' keys never answers one from the other's entry. A bad `marginGuardUrl` fails open without a call; a non-positive `marginGuardTimeoutMs` uses the default.
- **`preflight-quota.js` (G344).** Checks the HTTP status (non-2xx → `preflightFallback`; it used to return a 500's body as the decision), requires a decision of `ALLOW` / `WARN` / `DENY`, caches `ALLOW` / `WARN` for `allowCacheTtlMs` (default 1000) and `DENY` until `retryAfterMs` (default 60 s, max 1 h), bounded at `cacheMaxEntries` (default 5000). Keep-alive HTTPS agent. Default timeout 250 ms over the whole request (was 50 ms on socket idle, which fails open on a cold TLS handshake). Refuses a non-https URL. Response bodies over 64 KiB are refused.
- **`authorizer.js` accepts only your workspace's tokens (W6.2 review, G341).** Organization-service signs every tenant's tokens with one key, so any Aforo workspace's token used to be allowed, with its own `tenant_id` passed downstream. New required `AFORO_TENANT_ID`: a token whose `tenant_id` differs (or is missing) is denied with `error: TENANT_MISMATCH`; unset or blank denies every request (`TENANT_NOT_CONFIGURED`, error log) — never Allow. `tenantId` in the context is always `AFORO_TENANT_ID`. The issuer check is now always on: `iss` must equal `AFORO_JWT_ISSUER` (default `https://auth.aforo.ai`; it was skipped when unset); only `AFORO_JWT_ISSUER_CHECK_DISABLED=true` turns it off (logged). Same rule as `key-authorizer.js` and the Kong plugin (2.8.0).
- **`preflight-quota.js` cache (W6.2 review, G344).** A `DENY` is cached at most 60 s (was up to 1 h — a wallet top-up must unblock quickly), 5 s when the server sent no `retryAfterMs` (was 60 s). The cache key adds a SHA-256 fingerprint of `apiKey` and the optional `config.tenantId` (it was customer + metric only, so one container used with two workspaces' keys could answer one workspace's caller with the other's `DENY`). A cached `DENY` reports the remaining wait as `retryAfterMs`; `build429Response` rounds `Retry-After` up, at least 1 s (a sub-second wait used to send `Retry-After: 0`), and sends `Retry-After: 5` when the server gave no wait (was 60), the time that DENY stays cached.
- **`aws-secret.js` backs off before the first success (W6.2 review, G340).** With no cached value, every invocation called Secrets Manager (3 s timeout), so an outage or an IAM mistake cost each call up to 3 s. After a failed read, calls now fail fast with the same error for 5 s, doubling per failure up to 60 s, jittered to 50–100 %. Once a value is cached nothing changes (a failed refresh keeps it and retries after 30 s). Applies to `index.js`, `key-authorizer.js` and the Redis AUTH token in `authorizer.js`.
- Tests: `tests/authorizer.test.js` (52; local RESP server, and a TLS round trip when `openssl` is available), `tests/guards.test.js` (42), `tests/aws-secret.test.js` (17), `../aws-cloudformation/tests/templates.test.cjs` (33) added to `npm test`. Suite 543 → 674.

#### Upgrade from 2.4.0

1. `authorizer.js` with `REDIS_HOST` set: turn on in-transit encryption on the ElastiCache cluster (or set `REDIS_TLS=false` for a cluster without it, which keeps the old plaintext behaviour and logs a warning). If the cluster has AUTH or RBAC on, store the token: `aws secretsmanager create-secret --name aforo/redis-auth --secret-string '<token>'`, set `REDIS_AUTH_SECRET_ARN`, and allow the authorizer's role `secretsmanager:GetSecretValue` on that secret. The VPC needs a route to Secrets Manager.
2. Expect denials when Redis is unreachable: before 2.5.0 those calls were allowed. Watch the authorizer log for `revocation check failed`.
3. Lower the authorizer result TTL: `aws apigateway update-authorizer --rest-api-id <id> --authorizer-id <id> --patch-operations op=replace,path=/authorizerResultTtlInSeconds,value=60`, then redeploy the stage.
4. Packaging `authorizer.js` by hand: include `aws-secret.js` in the zip.
5. `preflight-quota.js` callers: a 4xx/5xx now returns `preflightFallback` instead of the body; set `timeoutMs` if you relied on 50 ms.
6. **Breaking — `authorizer.js` needs `AFORO_TENANT_ID`.** Set it to your Aforo workspace id before deploying 2.5.0, or every request is denied: `aws lambda update-function-configuration --function-name aforo-jwt-authorizer --environment 'Variables={…,AFORO_TENANT_ID=<workspace id>}'` (the call replaces the whole variable set, so repeat the existing ones). Tokens issued for another workspace are now denied.
7. `authorizer.js` without `AFORO_JWT_ISSUER`: the issuer is now checked against `https://auth.aforo.ai`. Set `AFORO_JWT_ISSUER` if your tokens carry another issuer; `AFORO_JWT_ISSUER_CHECK_DISABLED=true` only if they carry none you can name.
8. `preflight-quota.js` callers that relied on a long `DENY` cache: it now lasts at most 60 s, so a customer over quota is asked about again every minute. Pass `config.tenantId` if one container serves several workspaces with the same key (optional).
9. A cold container whose Secrets Manager read fails now fails fast for up to 60 s after repeated failures; after fixing IAM or the endpoint, expect up to that long (or a new container) before it reads again.

## [2.4.0] - not yet released

### Security and cost (G337, G338, G339)

- **The Aforo key is read from AWS Secrets Manager (G337).** New `aws-secret.js` (Node.js built-ins only; signs `GetSecretValue` with SigV4, checked against AWS's published SigV4 example) is shared by `index.js` (`AFORO_API_KEY_SECRET_ARN`) and `key-authorizer.js` (`AFORO_TENANT_KEY_SECRET_ARN`). The secret is plain text or JSON `{"apiKey":"…"}`, read on first use, cached per container and refetched every 5 minutes so a rotated key reaches warm containers; a failed refresh keeps the last value and retries after 30 s. `AWS_ENDPOINT_URL_SECRETS_MANAGER` overrides the endpoint (VPC endpoint, local testing).
- **Behaviour change:** `index.js` fails the invocation (Lambda retries it; the OnFailure queue keeps it) when no key is configured or the secret cannot be read on a cold start. Before, it posted with an empty `X-API-Key` and the ingestor dropped the batch with 401.
- `key-authorizer.js` reads the tenant key on a cache miss only; if the secret cannot be read the call is denied with 500, as for an introspection outage.
- The plain `AFORO_API_KEY` / `AFORO_TENANT_KEY` variables still work when no secret ARN is set (Aforo's one-click deploy still sets `AFORO_API_KEY`), and log a warning once per container.
- **SAM template:** new required `AforoApiKeySecretArn`; optional `AforoTenantKeySecretArn` and `SecretsKmsKeyArn`. Each function may call `secretsmanager:GetSecretValue` on its one secret only (`kms:Decrypt` on the given key via Secrets Manager only). `AforoApiKey` / `AforoTenantKey` stay as parameters but must be empty: a `Rules` assertion (`NoPlaintextAforoKeys`) fails the deployment with a message naming the replacement. Chosen over keeping the plaintext path behind an opt-in: an opt-in leaves the leaky path one flag away, and a failed change set costs one redeploy.
- **Reserved concurrency and batch size (G338):** `ReservedConcurrency` (default 10; `0` reserves none, for accounts whose quota leaves nothing to reserve) on `aforo-metering` only — the proxy and authorizer are in the request path and stay uncapped. `FlushCount` (default 500, max 1000); the code default is 500 as well (was 50).
- **Filter, arm64, retention (G339):** the access-log subscription filter is `AccessLogFilterPattern`, default `?"customerId" ?"caller" ?"aforoUsage"` — only lines that can bill (it was `''`, every line). Every function runs on `arm64` (`Globals`). `aforo-metering` and `aforo-key-authorizer` log to `/aforo/lambda/aforo-metering` and `/aforo/lambda/aforo-key-authorizer` (`LoggingConfig`) with `LogRetentionDays` (default 14), which the proxy log group uses too.
- Tests: `tests/aws-secret.test.js` (14), `tests/secret-wiring.test.js` (19), `tests/template.test.js` (41); suite 461 → 535. `cfn-lint` 1.58.0 clean apart from W2531 (nodejs20.x deprecation, unchanged). Not deployed to AWS.

#### Upgrade from 2.3.0 (SAM)

1. Store the key: `aws secretsmanager create-secret --name aforo/metering/api-key --secret-string "$AFORO_API_KEY"` and keep the ARN. Same for the authorizer's tenant key if you use `DeployKeyAuthorizer` with customer keys.
2. Redeploy with `AforoApiKeySecretArn=<arn> AforoApiKey=''` (and `AforoTenantKeySecretArn=<arn> AforoTenantKey=''`). `sam deploy` reuses a value saved in `samconfig.toml`: remove `AforoApiKey` from it. Add `SecretsKmsKeyArn` if the secret uses your own KMS key.
3. `ReservedConcurrency` defaults to 10. If the update fails with "decreases account's UnreservedConcurrentExecution below its minimum value", deploy with `ReservedConcurrency=0`.
4. The function's logs move to `/aforo/lambda/aforo-metering`. The old `/aws/lambda/aforo-metering` group is left as it was (no retention): set one or delete it, e.g. `aws logs put-retention-policy --log-group-name /aws/lambda/aforo-metering --retention-in-days 14`. Update any alarm or metric filter that reads the old group; the EMF metrics are unaffected.
5. Access-log lines without `customerId`, `caller` or `aforoUsage` no longer reach the function, so the `no customerId` count in its log stays at 0 for them. Deploy with `AccessLogFilterPattern=''` while you fix an access-log format.
6. Packaging by hand: `key-authorizer.js` and `index.js` now require `aws-secret.js`; include it in the zip.

### Margin guard calls the public, key-authenticated check (G332)

- `margin-guard.js` calls pricing's `GET /api/v1/margin-guard/quick-check?scopeType=CUSTOMER&scopeId=…` with `X-API-Key` (the deployment's `usage:ingest` key; pricing takes the tenant from it). It called `/internal/v1/margin-guard/quick-check`, which public hosts refuse, with no credential, and read `allowed` / `level` / `throttleRate`, which pricing never sent, so it never blocked anything.
- It reads `verdict` (`ALLOW` / `THROTTLE` / `BLOCK`, bare or inside `data`). `THROTTLE` is pricing's decision for this request: always a 429, never cached, no local dice. `BLOCK` and a plain `ALLOW` are cached for `marginGuardCacheTtlMs`.
- **Breaking (library API):** `checkMarginGuard(customerId, config)` — the tenant id argument is gone; `config.apiKey` is required (no key = check skipped with one warning). `marginGuardTimeoutMs` (default 200; was a fixed 50). `buildEnforcementResponse(result, config)`: `Retry-After` is the cache TTL for `BLOCK`, 1 s for `THROTTLE`.
- Needs pricing with `/api/v1/margin-guard/quick-check` (aforoai/aforo-nextgen-pricing-service, branch `jayaforo/w6.7-public-margin-check`). Tests: `tests/margin-guard.test.js` (9). Cached answers are per API key (SHA-256 fingerprint in the cache key), so two workspaces sharing a warm container never see each other's verdict.

### AWS Lambda: AI_AGENT and MCP_SERVER through API Gateway

- **`key-authorizer.js` accepts Aforo client-credential JWTs** (`POST /oauth/token`). RS256 only, verified with Node's `crypto` against the JWKS at `AFORO_JWKS_URL` (cached 1 h, one rate-limited refetch on an unknown `kid`); `exp` / `nbf` / `iat` with 30 s leeway; `iss` == `AFORO_JWT_ISSUER`; `tenant_id` == the new `AFORO_TENANT_ID` (required; unset refuses every JWT). A JWKS failure fails closed (500) and is not cached. The context adds `subscriptionIds`, `agentId` (from the `agent_id` claim) and `authType`. The `sk_live_` / `sk_test_` path is unchanged apart from `authType: "key"`.
- **New `metering-proxy.js`**: a Lambda proxy integration that forwards to `UPSTREAM_URL` or `UPSTREAM_FUNCTION`, returns the upstream response unchanged (502 on error or timeout), and writes one `{"aforoUsage":1,...}` record per call: identity from the authorizer context, trace and session headers, MCP `tools/call` names (single or batch), token usage (`x-aforo-*` headers, else an Anthropic / OpenAI `usage` object in the body). Bodies and `Authorization` are never logged.
- **`index.js`** reads proxy records, also behind a Lambda log prefix or inside Lambda's JSON log format. `AI_AGENT`: `agentId` only from the authorizer, `sessionId` from the record else `requestId`, plus a `TOKEN_METRIC` event (default `Tokens Consumed`) keyed `<requestId>:tokens`. MCP: one event per tool call keyed `<requestId>:mcp:<i>`; access-log MCP keeps its frozen key. An X-Ray `Root=…;Parent=…` `x-trace-id` is reduced to the root id.
- **Behaviour change:** the MCP metric is no longer hard-coded `mcp_server.tool_invocations`. It is `METRIC_MAPPINGS` → `MCP_METRIC` → `DEFAULT_METRIC`; set `MCP_METRIC=mcp_server.tool_invocations` to keep the old name.
- SAM template: optional proxy function, log group and subscription filter (`UpstreamUrl` / `UpstreamFunction`); optional key authorizer (`DeployKeyAuthorizer`, `AuthorizerTenantId`); `McpMetric`, `TokenMetric`.
- Tested locally only (stubbed JWKS, local upstream server); not yet run on AWS.

## [2.3.0] - 2026-10-16

### Added
- `key-authorizer.js`: API Gateway TOKEN authorizer for the customer's Aforo key (`Authorization: Bearer sk_live_…`, issued at subscription). Checks the key with Aforo's `POST /api/v1/customer-keys/introspect` using the tenant key, caches answers per container, fails closed, never logs the key. Sets `customerId`, `keyId`, `subscriptionId`, `productType`. Before this, a customer's subscription key could not be used at AWS: `authorizer.js` accepts only JWTs. See AUTHORIZER.md.
- `subscriptionId` from `$context.authorizer.subscriptionId` is sent as the event's top-level `subscriptionId`. Add it to the access-log format.

### Docs
- The account-level API Gateway CloudWatch Logs role is a prerequisite for access logging.

### Verified
- Live in production on 2026-10-16: API Gateway REST stage → `key-authorizer.js` → access log → `index.js` → ingestor. Calls with the customer's key were stored under that customer; unknown or missing keys got 401 and were not metered.

## [2.2.0] - 2026-10-02

Merges the two lines of this function: the public 2.1.0 release (mirror work by Gowtham and Eswar) and the working repository's delivery, outcome and detection work. Every setting either line read still works.

### From the 2.1.0 line
- Customer identity from `$context.authorizer.customerId`; the API key value and the client IP are never a `customerId`; no identity or an id over 64 characters → no event.
- `METRIC_MAPPINGS` (EXACT / PREFIX / CONTAINS, first match wins), `DEFAULT_METRIC` (`api_calls`), `PRODUCT_TYPE` on every event.
- `OPTIONS` and quantity ≤ 0 not metered; `FLUSH_COUNT` capped at 1000.
- 408 / 429 retried, `Retry-After` honoured (30 s cap), other 4xx dropped with the body logged; batches sent concurrently under a deadline from `getRemainingTimeInMillis()`.
- `X-API-Key` only; default endpoint `https://api.aforo.ai/v1/ingest/batch`; `index.handler` exported.

### From the working repository
- `executionStatus` on every event from the HTTP status (2xx/3xx SUCCESS, 408/504 TIMEOUT, 499 CANCELLED, 400/422 VALIDATION_FAILED, 401/403/429 BLOCKED, other 4xx/5xx ERROR), with `STATUS_OUTCOMES` overrides. This replaces 2.1.0's MCP-only SUCCESS/ERROR.
- `EXCLUDE_STATUS_CODES` (default `401,403,429`; a list replaces the default; `none` or empty meters everything) — 2.1.0 had the list hardcoded.
- AGENTIC_API detection: with `PRODUCT_TYPE=API`, a valid W3C `traceparent` (or `x-trace-id`) sends `productType: AGENTIC_API` and a top-level `traceId`.
- Delivery: EMF metric `EventsFailedToSend` before each throw; SQS OnFailure queue (14 days) and `MaximumEventAgeInSeconds: 21600` in `template.yaml`; replay procedure in the README.
- Compound events: `correlationId` is a UUID derived from the request's stable seed, not random per call.

### Added
- EMF metrics `EventsRejected` (permanent 4xx, and events rejected individually inside an accepted batch — read from `data.errors` of the `{success, data, meta}` response) and `EventsDroppedInvalidMetric`.
- A resolved metric name that is empty or longer than 255 characters is dropped with a WARN instead of sent.
- `CUSTOMER_ID_SOURCE=authorizer` to disable the IAM-caller fallback.
- `buildCompoundEvent(customerId, measurements, metadata, correlationSeed, productType)`; an options object `{ correlationSeed, productType }` is accepted as the 4th argument.
- `npm test` runs two suites: `tests/handler.test.js` and `tests/contract.test.js`.

### Changed — what a 2.1.0 user will notice
- A request carrying `traceparent` is now sent as `AGENTIC_API` when `PRODUCT_TYPE` is `API`. Set `PRODUCT_TYPE` to anything else to keep one type for every event.
- MCP events get `executionStatus` from the shared table (504 is `TIMEOUT`, not `ERROR`), and the MCP idempotency key is back to `mcp:<AFORO_TENANT_ID>:<requestId>:<toolName>:<log timestamp>` (2.1.0 used `mcp:<requestId>:<toolName>`). Both shapes are stable across retries; an MCP event in flight across the upgrade from 2.1.0 can be counted twice.
- SAM parameters `AforoTenantId` and `CustomerIdSource` are accepted again (both optional), so parameter overrides written for either line deploy. The template gains `ExcludeStatusCodes`, `StatusOutcomes` and the failure queue.
- `buildCompoundEvent`'s 4th argument is the correlation seed. A 4th argument that is exactly a known productType, with no 5th argument, is still read as the productType.
- An IAM `caller` in the access log is used as the customer when the authorizer set none.

### Changed — what a user of the working repository's build will notice
- **`$context.identity.apiKey` is no longer the customer.** It is the key value, a secret. Stages metered through an API Gateway API key alone produce no events until the route has the Aforo authorizer (or IAM authorization) and the access-log format logs `customerId`. Remove `apiKey` from the log format. `principalId` and the CLF client IP are no longer used either.
- No `X-Tenant-Id` header is sent (index.js, `compound-metering.js`, `preflight-quota.js`).
- The default metric is `api_calls`, not `{method} {path}`. `METRIC_NAME_PATTERN` still applies when set.
- A permanent 4xx no longer throws: the batch is dropped and counted in `EventsRejected` instead of being redelivered twice and parked in the failure queue.
- Every event carries `productType` (default `API`); an MCP `tools/call` without an `agentId` keeps the configured type instead of `MCP_SERVER`.
- An MCP entry with no `requestId` now keys on the CloudWatch log-event id instead of the literal `undefined`.

### Deprecated aliases
None — the two lines used the same names. `AFORO_TENANT_ID` / `AforoTenantId` and `CUSTOMER_ID_SOURCE` / `CustomerIdSource`, removed in 2.1.0, are read again; `CUSTOMER_ID_SOURCE=header` stays unsupported and behaves as `authorizer`.

## [2.1.0] — 2026-10-01

### Added
- `PRODUCT_TYPE` env var / `ProductType` SAM parameter (default `API`): every event now carries the `productType` the ingestor requires in production. `compound-metering.js` `buildCompoundEvent` takes an optional `productType` (default `PRODUCT_TYPE` / `API`).

### Fixed (product type / retries)
- MCP `tools/call` is sent as `MCP_SERVER` only when both `toolName` and `agentId` are known; otherwise the configured type is kept, rather than an event the ingestor must reject (failing the whole batch). Entries missing the fields their `productType` requires are skipped.
- 429 honours `Retry-After` (up to 30 s; longer ends the attempts so Lambda's async retry re-delivers later).

Brings the function in line with the ingestor contract. **Breaking** for deployments: SAM parameters `AforoTenantId` and `CustomerIdSource` were removed, and the stage's access-log format must now include `customerId` from the authorizer context.

### Fixed
- `index.handler` was `undefined` at runtime: `exports.handler` was set and then `module.exports` was replaced wholesale for tests. The handler is now exported.
- Authenticates with `X-API-Key` alone (was `Authorization: Bearer`, which the ingestor never reads — and rejects 401 if present). Same fix in `preflight-quota.js` and `compound-metering.js`. `X-Tenant-Id` is no longer sent; the tenant comes from the key.
- Customer identity came from `$context.identity.apiKey` — the raw API key, a secret, sent to Aforo as `customerId` — or the CLF client IP. It now comes only from `$context.authorizer.customerId` (set by `authorizer.js` from the verified JWT). Entries without one, or with one longer than 64 chars, are skipped instead of being sent with `customerId: null` (which failed the whole batch).
- `OPTIONS` (CORS preflight) and quantity ≤ 0 (e.g. an empty 204 with `QUANTITY_SOURCE=response_size`) are no longer metered.
- The default metric was `{method} {path}` — never a catalog metric, so every batch failed 400. Added `METRIC_MAPPINGS` (EXACT/PREFIX/CONTAINS, first match wins) and `DEFAULT_METRIC` (`api_calls`); `METRIC_NAME_PATTERN` applies only when explicitly set.
- Retries: 408 and 429 are now retried; other 4xx are dropped with the response body logged. Batches are sent concurrently under one deadline taken from `context.getRemainingTimeInMillis()`, so retries cannot run past the Lambda timeout or starve later batches. A batch that still fails transiently makes the handler throw so Lambda's async retry re-delivers it (idempotency keys dedupe).
- `compound-metering.js` required `uuid`, which is not a dependency — now `crypto.randomUUID()`. Its default compound URL is built from the endpoint's origin instead of appended to the batch URL.
- Default `AforoEndpoint` is now `https://api.aforo.ai/v1/ingest/batch`. `ingest.aforo.ai` is CloudFront in front of S3: a POST gets a 301 from AmazonS3 and never reaches the ingestor.
- `FLUSH_COUNT` is capped at 1000, because the ingestor rejects a larger batch with 400.
- MCP idempotency key no longer embeds the tenant id or timestamp (`mcp:{requestId}:{tool}`).

### Tests
- Handler-level tests against a local capture server: `X-API-Key` only, no `Authorization`/`X-Tenant-Id`, OPTIONS/no-customer/oversize-customer skipped, API key never in payload, 400 dropped without retry, 429 retried, 5xx throws, deadline respected, zero quantity skipped, metric mapping resolution.

## [2.0.0] — 2026-06-29

Initial public distribution packaging for the AWS Lambda metering function: README, user guide, and versioning, documented against the 2.0.0 source.

This packaging documents the AWS slice of the **v2.0.0 security release (2026-04-23)**. The Lambda had no exploitable IDOR finding — it sources customer identity from API Gateway's verified `$context.identity.apiKey` / `.caller`, never a request header. The 2.0.0 work was hardening hygiene to prevent re-introduction of a header-based source:

- `index.js`: documented that `CUSTOMER_ID_SOURCE='header'` is no longer accepted; the legacy branch was dead code and is now explicitly called out. Only `'consumer'` resolves an identity; any other value drops through with `customerId=null` (the ingestor then rejects on schema validation).
- `template.yaml`: the `CustomerIdSource` CloudFormation parameter's allowed values narrowed to `[consumer]` (was `[consumer, header]`).
- `package.json`: bumped to `2.0.0`.
- All 14 existing tests still pass.

## [1.1.0] — 2026-04-16

- Lambda authorizer (separate `authorizer.js`): response-body TCP accumulation + negative JWKS caching (commit `d00dd86`).

## [1.0.0] — 2026-04-01

- Initial release: CloudWatch Logs subscriber that parses API Gateway access-log entries (JSON, with a CLF fallback), batches usage events (default 50), and POSTs them to the Aforo ingestor with 3x exponential-backoff retry.
- JWT/JWKS validation shipped in the companion Lambda authorizer.
