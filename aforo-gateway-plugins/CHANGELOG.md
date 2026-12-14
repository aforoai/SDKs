# Aforo Gateway Plugins — Changelog

This monorepo ships five gateway metering plugins (Kong, Apigee, AWS Lambda, Azure APIM, MuleSoft). Each plugin carries its own version (see its directory); as of 2.2.0 all five are aligned.

## Unreleased

### LLM token usage, off by default (Kong 2.9.0, AWS Lambda 2.10.0, Azure APIM 2.8.0, Apigee 3.3.0, MuleSoft 3.5.0)

Token usage of LLM calls proxied through the gateway, by token type (INPUT, OUTPUT, CACHE_READ, CACHE_WRITE, REASONING, disjoint). Rules and shared test fixtures: aforo-metering-sdks `contract/LLM-USAGE-SPEC.md` and `contract/llm-fixtures/` (copied into each plugin's tests). With the option off, every plugin behaves as before.

- **Kong** (`llm_usage_enabled`) and **AWS Lambda** (`LLM_USAGE_ENABLED`, `LLM_USAGE_PATHS`) read OpenAI Chat Completions / Responses, Anthropic Messages and Gemini answers, JSON or streamed (SSE, Gemini's JSON array), without buffering the stream for the client. One compound event per answer to `/api/v1/ingest/compound/batch`. A stream cut early, a provider error mid-stream or a timeout is billed with estimated counts, flagged `metadata.tokens_estimated`. The correlation id is a UUID v5 of the provider's response id (so a gateway and an SDK metering one answer bill it once), else of the gateway's request id.
- **Azure APIM** (`aforo-compound-llm`) reads buffered JSON answers (no streams, no estimates) in the compound fragment.
- **Apigee** (KVM `token_metrics`) and **MuleSoft** (`token-metrics`) read the `x-aforo-*-tokens`, `x-aforo-model` and `x-aforo-model-provider` response headers and send one usage event per token type through their existing delivery, keyed `<request id>:tokens:<TYPE>`.
- Every token event carries a `productType` (default `API`): the ingestor refuses an event without one.
- After merge: re-sync the Kong deploy copy (aforo-nextgen-docker) and organization-service's bundled copies.

### Kong 2.8.6: an API key works only on its products; `Retry-After` is the real wait

- **Per-key check.** A key-auth credential Aforo tagged `aforo-product-{productId}` is refused **403** `{"message":"This API key does not grant access to this API"}` on a product whose aforo-metering plugin is tagged for other products only: not billed, no quota check. Before, any key of a customer worked on every product the customer bought (one Kong consumer per customer, one `acl` group per product). MuleSoft and Apigee already check per key. Untagged keys, untagged plugins and JWT callers behave as before; no schema change. Takes effect for keys organization-service pushes once it tags them (changed alongside).
- **`Retry-After`** on a pre-flight `DENY` is the time until the limit resets (days for a monthly limit), not capped at 60 s; the `DENY` cache is still capped at 60 s. Details: `kong/CHANGELOG.md` 2.8.6.

### Kong 2.8.6 and AWS Lambda 2.9.0: a hard limit holds exactly under load (#21)

- The quota check asks the usage-ingestor to hold a batch of calls (`preflight_quota_batch` / `PREFLIGHT_QUOTA_BATCH`, default 10) and serves each answer at most the `heldCalls` it returns, instead of reusing an `ALLOW` for 1 s while only one call was held. The 9 December 2026 AWS load test let more calls than a 300-call hard limit through; with a 1 ms cache exactly 300. Needs usage-ingestor #168 (deployed) for `heldCalls`; with an older ingestor both plugins cache by time as before. Details: `kong/CHANGELOG.md` 2.8.6, `aws-lambda/CHANGELOG.md` 2.9.0.

### AWS Lambda 2.9.0: a throttled Lambda upstream answers 503, not billed (#22)

- When AWS will not run the proxy's `UPSTREAM_FUNCTION` (concurrency used up), the client gets `503` with `Retry-After: 1` and the call is not billed. It was a `502` billed as `ERROR`. Found in the 9 December 2026 load test. Details: `aws-lambda/CHANGELOG.md` 2.9.0.

### AWS Lambda 2.9.0: the metering proxy answers 429 on the Aforo limit

- `aws-lambda/metering-proxy.js`: with `PREFLIGHT_QUOTA_ENABLED=true` (SAM `PreflightQuotaEnabled`, off by default) the proxy asks the usage-ingestor's `/api/v1/quota/check` before calling the upstream and answers `429` with `Retry-After` on `DENY`, for the metrics the call is billed to; MCP `initialize` / `tools/list` are never refused. Fail open by default, prepaid customers fail closed (`503`), circuit breaker: the Kong plugin's rules. Every setting is a `PreflightQuota*` SAM parameter. Run live on 8 December 2026: all four product types passed on an API Gateway stage against production Aforo. Details: `aws-lambda/CHANGELOG.md` 2.9.0.
- **Billing identity from trusted sources only (behaviour change):** an `AGENTIC_API` goal, an `AI_AGENT` session and an MCP call's agent no longer come from the client's `traceparent`, `x-session-id` or `params._meta.agent_id`; the upstream reports with the Kong plugin's response headers (`x-aforo-trace-id`, `x-aforo-session-id`, `x-aforo-agent-id`, `x-aforo-quantity`); `AGENTIC_API` is no longer inferred from a client trace.
- `key-authorizer.js`: a customer key with several subscriptions no longer pins every call to the first.
- `template.yaml` `InstanceName`: one stack per product type in one account and region.
- Found with a real MCP server and a real AI agent (Bedrock Nova) on 9 December 2026: an upstream timeout is `504` / `TIMEOUT` (was `502` / `ERROR`); a call the upstream never answered counts no AI-agent session; token usage of streamed (SSE) answers is billed; the token provider comes from the model name, and the token event sends `model` / `provider` as event fields (Aforo's Provider was empty). Details: `aws-lambda/CHANGELOG.md` 2.9.0.

### Azure APIM 2.7.0: token quantity, failed MCP tools, malformed MCP requests

Found in the live Azure test on production Aforo, 9 December 2026.
- **Quantity from `X-Aforo-Quantity`** (it was always 1, so an `AI_AGENT` token metric billed 1 per call), as on Kong, MuleSoft, Apigee and AWS. `aforo-quantity-header` names another header.
- **An MCP tool that fails inside a 200 is `ERROR`** (`-32001`: `TIMEOUT`), not `SUCCESS`, as Kong 2.8.5.
- **A POST that is not JSON-RPC 2.0 on an `MCP_SERVER` product gets 400** (`aforo-context`; organization-service writes the same check per product). It used to reach the API unbilled.
- `aforo-metering` 16,134 of 16,384 bytes. Details: `azure-apim/CHANGELOG.md` 2.7.0.

### Azure APIM 2.6.0: all four product types, customer from the Aforo-provisioned APIM user

- **Customer:** a request whose subscription belongs to the APIM user `aforo-<customer id>` (the user organization-service's key provisioning creates) is billed to that customer, after `aforo-customer-id` and the verified JWT and before the subscription map / subscription id. Until 2.5.0 these requests were billed to the subscription id, which Aforo rejects. Same order in compound, pre-flight and margin guard.
- **AI_AGENT is metered** (it was dropped), **MCP_SERVER** works as a product type (tool calls only), and the agent, session and trace come from the upstream's `X-Aforo-*` response headers, settings or APIM, never the client's request: the Kong plugin's rules. **Breaking:** a client's `traceparent` no longer makes a call `AGENTIC_API`; set `aforo-product-type`. MCP's agent is no longer `params._meta.agent_id` from the body but the upstream's header or the customer.
- Tool calls on an `MCP_SERVER` product bill `aforo-default-metric`; `toolName` capped at 64 characters.
- `aforo-metering` stays one fragment (16,102 of 16,384 bytes) with one event body. No new Named Value. Run live on an APIM Developer-tier instance on 8 December 2026: `scripts/verify-on-apim.sh` (now all four types) passed 15 of 15. Details: `azure-apim/CHANGELOG.md` 2.6.0.

### Azure APIM 2.5.0 and Apigee 3.2.0: the token audience is required (G326); Event Hub forwarder installs on Node 22 (G348)

**Breaking for gateways that validate Aforo JWTs. Set the audience before upgrading.** Same rule as Kong 2.8.4 and AWS Lambda 2.8.0 below.

- **Azure APIM 2.5.0:** `aforo-jwt-validation` requires the new Named Value `aforo-jwt-audience` (`https://api.aforo.ai`).
- **Apigee 3.2.0:** `jwt_validation_enabled` requires the new KVM key `jwt_audience` (`https://api.aforo.ai`).
- **Azure APIM 2.5.0, also fixed:** `if` without braces in `jwt-validation-policy.xml` and an unknown trace severity in the margin guard fragment, patterns a live APIM refused in `outbound-policy.xml`. `validate-jwt` had `clock-skew-seconds="30"`, an attribute APIM does not know (it is `clock-skew`), so the 30-second clock skew allowance was 0; now `clock-skew="30"`. `<audiences>` now comes before `<issuers>`, the order APIM requires.
- **Event Hub forwarder 2.4.0:** `package-lock.json` added (the documented `npm ci` failed without it) and the template runs Node 22 instead of 20. Ran in the Azure Functions runtime with the Event Hubs emulator, including an ingest outage with the Function killed in the middle: no event lost, none stored twice.
- A live APIM saved this `jwt-validation-policy.xml` (sha256 b2041c7b1ddf), the margin guard fragment and `outbound-policy.xml` on 2 December; no requests went through them. Not run on an Apigee org, and the forwarder has not run on a live Azure subscription.

### Apigee 3.1.4: usage events and quota checks reach Aforo

- All five ServiceCallouts in `aforo-access` and `aforo-metering` read `https://{host}{path}` instead of `https://{hostAndPath}`. With one variable, Apigee X sent every call to the bare host (404), so no Apigee event was ever ingested and the quota check never denied. Found and verified on a live Apigee X eval org on 2026-12-03. Details: `apigee/CHANGELOG.md` 3.1.4. organization-service's bundled copies need the same files.

### Kong 2.8.5: MCP tool failures are metered ERROR; malformed and oversized MCP requests no longer go unbilled

- A malformed MCP request body (not JSON-RPC 2.0) gets 400 with a JSON-RPC error instead of reaching the API unbilled, and a body over 1 MB bills as one `tools/call`, as MuleSoft 3.3.0 does.
- The plugin reads the upstream's JSON-RPC answer (JSON or SSE, up to 1 MB, passed through unchanged) and meters a `tools/call` answered with `isError: true` or a JSON-RPC `error` as `ERROR` (`TIMEOUT` for `-32001`), as Aforo's MCP SDKs do. It used to be `SUCCESS` because only the HTTP status was read. No schema change. Details: `kong/CHANGELOG.md` 2.8.5.

### MuleSoft 3.3.0: each agent bills as itself; malformed MCP requests are refused

- AI_AGENT and MCP_SERVER events take `agentId` from the agent credential the caller used (introspection's new `agentId`, pricing-service), after the upstream's `X-Aforo-Agent-Id` and before `agent-id` / the product id / the customer. A customer's agents are no longer billed under one id.
- MCP_SERVER: a request body that is not well-formed JSON-RPC 2.0 (not JSON, no `"jsonrpc": "2.0"`, a repeated `method`, …) is refused with 400 and a JSON-RPC error before the API is called. It used to reach the API unbilled. Kong and Apigee are unchanged. Not run on a live Anypoint org. Details: `mulesoft/CHANGELOG.md` 3.3.0.

### Azure APIM 2.4.1: the metering policy saves on APIM (G348)

- `outbound-policy.xml`: a live APIM instance refused 2.4.0 (an `if` without braces, ambiguous `GetValueOrDefault(name, null)`, `severity="warning"`). Details in `azure-apim/CHANGELOG.md`. organization-service's bundled copy needs the same file.

### Kong 2.8.4 and AWS Lambda 2.8.0: the token audience is required (G326)

**Breaking for gateways that validate Aforo JWTs. Set the audience before upgrading.** Aforo's issuer writes `aud` into every OAuth access token (organization-service #171, default `https://api.aforo.ai`, env `AFORO_OAUTH_TOKEN_AUDIENCE`), so the gateways can now refuse a token minted for another service of the same tenant.

- **Kong 2.8.4:** with `jwt_validation_enabled`, `jwt_audience` is required. Unset: JWTs get 500 `AUDIENCE_NOT_CONFIGURED`, and the schema refuses a new config (DB-less Kong will not load the file). New `jwt_audience_check_disabled` (opt-out) and `jwt_audience_allow_missing` (rollout switch), both off by default. Set `jwt_audience: [https://api.aforo.ai]` while still on 2.8.3, then upgrade. Details: `kong/CHANGELOG.md` 2.8.4.
- **AWS Lambda 2.8.0:** `authorizer.js` requires `AFORO_JWT_AUDIENCE` (unset: every request is denied, `AUDIENCE_NOT_CONFIGURED`). `key-authorizer.js` checks `aud` for the first time and requires `AFORO_JWT_AUDIENCE` for JWTs (unset: every JWT gets 401; customer keys are not affected). New `AFORO_JWT_AUDIENCE_CHECK_DISABLED` on both; `AFORO_JWT_AUDIENCE_ALLOW_MISSING` now also on `key-authorizer.js`. `template.yaml` passes `AforoJwtAudience` (default `https://api.aforo.ai`) to the authorizer it creates. The metering function is unchanged. Details: `aws-lambda/CHANGELOG.md` 2.8.0.
- Azure APIM (`jwt-validation-policy.xml`, audiences commented out) and Apigee (`AforoJwtValidation.xml`) do not check `aud`; not changed here.
- Not run on a live gateway.

### AWS one-click metering hardening: AWS Lambda 2.7.1, CloudFormation 3.2.2 (G336, G338, G339)

- `aws-lambda/template.yaml`: CloudWatch alarm `AforoMeteringFailureAlarm` on the OnFailure queue (`ApproximateNumberOfMessagesVisible > 0`), optional SNS topic `FailureAlarmTopicArn`. Function code unchanged.
- `aws-cloudformation/aforo-apigateway-role.yaml` 3.2.2: with `AllowMeteringInstall=true` the role may create the one-click function's failure queue and alarm (`aforo-metering-*`), reserve its concurrency and set the retention of `/aws/lambda/aforo-metering-*`; the execution role may send to `aforo-metering-*` queues. Identical to 3.2.1 with `AllowMeteringInstall=false`. organization-service's one-click install uses these to match the SAM template: failure queue + alarm, reserved concurrency 10, arm64, 14-day log retention. Existing stacks: update with the 3.2.2 template, then deploy metering again. Details: `aws-cloudformation/CHANGELOG.md` 3.2.2, `aws-lambda/CHANGELOG.md` 2.7.1.

### Azure APIM 2.4.0: JWT keys from a discovery document, Event Hub delivery by default (G349, G348)

- `aforo-jwt-validation` takes the new Named Value `aforo-openid-config-url` (organization-service's `https://org.aforo.ai/.well-known/openid-configuration`) instead of `aforo-jwks-uri`. `openid-config` needs a discovery document; with the bare JWKS URL the docs asked for, every request got 401. Needs the organization-service build that serves the document.
- The documented install is Event Hub delivery (forwarder Function, retries, checkpoint after accept); direct `send-one-way-request` delivery is the opt-in. Policy behaviour is unchanged for existing installs. The one-click deploy still installs direct delivery. Not run on Azure.

### Kong 2.8.3: prepaid customers fail closed; mappings decoded once per worker (G334, G324)

- With `preflight_quota_enabled`, a customer the ingestor's quota answer last reported as `"prepaid": true` (usage-ingestor #142) is refused 503 `Quota check unavailable` while the check cannot answer (timeout, error, non-200, open breaker), even with `preflight_quota_fail_open = true`. Postpaid and not-yet-known customers are let through as before. The flag is kept per tenant and customer for 7 days in `aforo_cache`. New setting `preflight_quota_prepaid_fail_closed` (default `true`; `false` = 2.8.2 behaviour).
- With `mappings_url`, each worker decodes the cached mappings once and again only when they change, instead of on every request.
- Documented: a quantity from the response (`response_size`, `X-Aforo-Quantity`) is checked as 1, so one call can overshoot the quota. Not run on a live gateway. Details: `kong/CHANGELOG.md` 2.8.3.

### AWS Lambda 2.7.0: authorizers safe by default (G341)

- Both authorizers return an Allow for the called method ARN by default, not the whole stage; `AFORO_POLICY_RESOURCE=stage` restores the old stage-wide Allow. A `TOKEN` authorizer with a TTL above 0 then answers 403 on a client's second route: switch to `REQUEST` (method + path in the identity sources), TTL 0, or set `stage`.
- `template.yaml` creates the `key-authorizer.js` API Gateway authorizer when given `AuthorizerRestApiId`: `REQUEST`, cached per token, method and path, result TTL default 60 s and capped at 60.
- `key-authorizer.js` enforces `AFORO_ROUTE_SCOPES` (keys: introspection `scopes`; JWTs: `scopes` claim) and accepts `REQUEST` events. Route matching moved to `route-scopes.js` (hand-built zips must include it).
- Not enforced: the TTL of an authorizer the template does not create. Not run on a live stage. Details: `aws-lambda/CHANGELOG.md` 2.7.0.

### MuleSoft 3.2.0: batching under load and put-back of undelivered usage (G362)

- Under load, usage waiting behind the 16 running deliveries goes out in one request of up to 500 events; under light traffic one call still sends one request.
- Usage that fails 3 delivery attempts is put back and sent by a later call (same idempotency keys), dropped after 3 put-backs.
- Two new optional properties: `pending-max-entries` (default 10000) and `pending-ttl-s` (default 900). Pending usage lives in worker memory and is lost on a runtime restart, redeploy or policy re-apply. Not yet verified on a live Anypoint org. Details: `mulesoft/CHANGELOG.md` 3.2.0.

### AWS Lambda 2.6.0: JWT authorizer enforces scopes per route and can check the audience (G341, G326)

- `authorizer.js`: optional `AFORO_ROUTE_SCOPES` (JSON map `"METHOD /path"` → required scopes); a token without the route's scopes is denied, a map that is not valid denies everything, and with a map the Allow names the called method ARN only (use a `REQUEST` authorizer cached per method and path, or TTL 0). Optional `AFORO_JWT_AUDIENCE` / `AFORO_JWT_AUDIENCE_ALLOW_MISSING`, same meaning as Kong's `jwt_audience` / `jwt_audience_allow_missing`; turn it on only after organization-service mints `aud`. Both off by default. `key-authorizer.js` is unchanged and has no route scopes. Not run on a live stage. Details: `aws-lambda/CHANGELOG.md` 2.6.0.

### Wave 6 live test fixes (Apigee 3.1.3, MuleSoft 3.1.3)

- Apigee: both shared flows import and deploy on a real org. `AforoMeteringPublish` reads `projects/{...}/topics/{...}`, from KVM `pubsub_topic` split by the flow, and the five ServiceCallouts read `https://{...HostPath}`. An `http://` URL is refused, never upgraded. `aforo-metering` needs a deployment service account in every delivery mode; the docs say so now.
- MuleSoft: an MCP_SERVER POST whose body is not read (chunked, over 1 MiB) bills as one `tools/call` with `toolName: unknown` instead of nothing.
- Not yet re-run on a live gateway. Details in each plugin's CHANGELOG.

### AWS CloudFormation 3.2.0: opt-in Gateway Orchestration for role-only connections

- `aws-cloudformation/aforo-apigateway-role.yaml` has a new parameter `AllowGatewayOrchestration` (default `false`, which grants exactly what 3.1.0 granted). With `true`, a connection that has only the role (no access keys) can use Gateway Orchestration (usage plans and API keys), pull CloudWatch metrics and push ingestion through a Firehose stream `aforo-gateway-*`; `FirehoseBackupBucketArn` makes the stack create the Firehose and CloudWatch Logs service roles too. Not run in a live AWS account. Details: `aws-cloudformation/CHANGELOG.md` 3.2.0.

### Second wave 6 review fixes (Kong 2.8.2, Apigee 3.1.2, MuleSoft 3.1.2, AWS Lambda 2.5.2, Azure APIM 2.3.2)

- Kong: key-auth plus a token this plugin verified without `key_id` is rate limited by the key-auth key again (2.8.1 skipped it). Docs no longer say rate limiting works on Redis Cluster without qualification: it works on ElastiCache Serverless, a per-command cluster proxy or a single-shard Redis; one node of a multi-shard classic cluster fails open.
- Azure APIM: the Event Hub forwarder counts a compound result as delivered for duplicates only when `failed` is 0; a non-retryable result with `failed` > 0 is a logged rejection. `retryable: true` is resent whatever `success` says.
- MuleSoft: MCP detection has its own `try` again, so a DataWeave error there is logged and the call metered as a normal request instead of answered 503; "MCP request body not read" logs WARN at most once a minute per reason, DEBUG in between.
- Apigee: with `jti_cache_seconds` 0 an answer resets the revocation breaker's failure count, so alternating failures no longer open it.
- AWS Lambda: a refused key rereads the secret at most once per container per 60 s instead of on every invocation.
- None of this has run on a live gateway. Details in each plugin's CHANGELOG.

### Wave 6 review fixes (Kong 2.8.1, Apigee 3.1.1, MuleSoft 3.1.1, AWS Lambda 2.5.1, Azure APIM 2.3.1)

- Kong: rate-limit counter keys carry one Redis hash tag per check, so HARD limits work on ElastiCache Serverless, a cluster proxy that routes per command, or a single-shard Redis (the script was refused with CROSSSLOT and failed open); one node of a multi-shard classic cluster still answers `MOVED` for other shards' keys and the check fails open; the key-auth credential branch never takes a Kong-jwt `jwt_secrets` row; margin guard does not count a 4xx as a breaker failure and does not send customer ids over 128 characters.
- Apigee: Aforo JWT revocation is checked with organization-service `GET /api/v1/public/gateway/token-status`, the same contract as Azure (on with `jwt_validation_enabled`; needs the new KVM key `aforo_org_service_url`). The Pub/Sub forwarder runs on Node 22.
- MuleSoft: an MCP body is read for `tools/call` detection only with a declared `Content-Length` of at most 1 MiB; a chunked body is no longer read whole into memory.
- AWS Lambda: a 401 / 403 rereads the key secret once and resends; still refused, the invocation fails (it used to drop the batch and return 200). Response errors after headers no longer crash the runtime. Secret ARN parameters require the full ARN.
- Azure APIM: the Event Hub forwarder resends compound results the ingestor did not store for a temporary reason (BUSY / TIMEOUT / `retryable: true`) instead of dropping them, and counts an all-duplicate redelivery as delivered; compound metering in Event Hub mode no longer needs `aforo-ingestor-url`; map and revocation cache keys are scoped by tenant and the map by its hash; margin guard checks the billed customer and does not count a 4xx as a breaker failure.
- Demo: the compose file declares `aforo_cache` too.
- None of this has run on a live gateway. Details in each plugin's CHANGELOG.

### Kong 2.8.0 (wave 6)

- New shared dict `aforo_cache` for caches, throttles and counters, so they no longer share `aforo_buffer` with events (falls back with one error per worker when not declared).
- JWT validation requires `jwt_issuer` (or `jwt_issuer_check_disabled`); new `jwt_audience`.
- Revocation lookup is one round trip of pipelined `GET`s (one per key, so it works on Redis Cluster proxies and ElastiCache Serverless) with a 250 ms timeout (`jwt_redis_timeout_ms`), AUTH once per connection; Redis TLS for both Redis checks.
- Pre-flight quota caches DENY until `Retry-After` (max 60 s), has a circuit breaker and sends `estimatedQuantity`.
- Margin guard sends `X-API-Key`, has its own timeout (`margin_guard_timeout_ms`, default 300 ms; was a fixed 50 ms) and a circuit breaker.
- `compound-metering.lua` removed (never called by the plugin).
- Details and upgrade notes: `kong/CHANGELOG.md`.

### Azure APIM 2.3.0 and ARM templates 2.0.0 (wave 6 W6.3: G348, G350, G351, G352, G353, G354)

- Opt-in Event Hub delivery (`aforo-metering-eventhub` fragment + `azure-apim/eventhub-forwarder/` Function and ARM template): batching, retries and checkpoint-after-accept, so an ingest outage delays usage instead of losing it. Direct `send-one-way-request` stays the default; `aforo-metering` now builds its event into `aforo-event-batch` and sends it once.
- Revocation and margin-guard calls send `X-API-Key` (no more `X-Internal-Call`); revocation, pre-flight and margin guard are cached with a per-key breaker; the subscription-map lookup is cached.
- JWT tokens are bound to the configured workspace (Named Value `aforo-tenant-id`, now required by `aforo-jwt-validation`): another workspace's token gets 401 `TENANT_MISMATCH`, and `X-Tenant-Id` upstream is always the configured one. Pre-flight DENY cached at most 60 s; pre-flight and margin-guard caches scoped by a hash of the API key.
- Compound metering never buffers SSE / streaming / oversized responses.
- ARM deny policy: `denyAction` on delete, APIs/products matched by `fullName`, service matched by tag, assignment included.
- Not run on a live APIM instance or Azure subscription. Details: `azure-apim/CHANGELOG.md` 2.3.0, `azure-arm-templates/CHANGELOG.md` 2.0.0.

### Apigee 3.1.0 (W6.4): batched, durable delivery through Pub/Sub

- New opt-in `delivery_mode = pubsub` (Apigee X / hybrid): `AforoMeteringPublish` (PublishMessage) writes each call's events to the topic in KVM `pubsub_topic`; without the key the flow falls back to `async`. New `apigee/pubsub-forwarder/` (Cloud Run): pulls the subscription, sends events in batches of up to 500 / 4 MiB with the transport-spec retries, and acks only after the ingestor accepted them; on an outage it nacks and Pub/Sub redelivers. `async` stays the default. See `apigee/CHANGELOG.md` 3.1.0.
- Docs: Apigee does not check Aforo JWT revocation (no gateway-callable revocation endpoint exists yet). G355 (request-side checks on the PreProxyFlowHook, non-blocking default delivery) and G357 (margin guard) were already closed by 3.0.0.

### MuleSoft 3.1.0 (W6.5)

- **Includes the 3.0.2 live fixes** (aforoai/SDKs#68): every `targetValue` and the MCP body read name `output application/java`, so calls to Aforo no longer read as "no answer" (503 on every keyed call) and MCP `tools/call` is metered.
- **Delivery retries follow the SDK transport spec**: full-jitter backoff (base 500 ms, cap 30 s) instead of a fixed 2 s, `Retry-After` honoured (seconds or HTTP date, at most 60 s), per-event `retryable` decides what is re-sent, whole-batch retry only on no answer / 408 / 429 / 500 / 502 / 503 / 504. The wait is a scheduler-timed `until-successful`, not a sleeping thread. See `mulesoft/CHANGELOG.md`.
- **Docs**: JWT validation is not an Aforo MuleSoft feature (use MuleSoft's JWT Validation policy); compound metering and margin guard are not supported on MuleSoft; one delivery per API call, with in-memory (not durable) retry state.
- **CI**: the `mulesoft-policy` workflow builds with the pinned `./mvnw` (Maven 3.9.16); the runner's Maven failed with `NoSuchMethodError` on `DefaultMirrorSelector.add`.

### AWS Lambda 2.5.0 and AWS CloudFormation 3.0.0: fail-closed revocation, scoped IAM

- `authorizer.js`: Redis revocation over TLS with AUTH, fails closed; Allow scoped to the stage; recommended authorizer cache 60 s (was 840 s); unknown-`kid` JWKS refetch at most every 30 s. `margin-guard.js`: bounded LRU cache keyed by tenant key. `preflight-quota.js`: status checked, decisions cached, keep-alive. Details and upgrade steps: `aws-lambda/CHANGELOG.md` 2.5.0.
- `aws-cloudformation/aforo-apigateway-role.yaml` is now the same file organization-service hosts: API Gateway `GET` only on REST APIs, HTTP APIs and usage plans in one region; API key reads denied; subscription filters only on API Gateway log groups; no API Gateway writes, no log reads. `aforo-monetized-deny-policy.yaml` can attach itself to roles, users and groups. Details: `aws-cloudformation/CHANGELOG.md` 3.0.0.

### AWS Lambda 2.4.0: key in Secrets Manager, capped concurrency, filtered logs

- The Aforo API key and the authorizer's tenant key are read from AWS Secrets Manager (`aws-secret.js`); the SAM template refuses the old plaintext parameters. Reserved concurrency (default 10), batch size 500, access-log filter on billable lines, arm64, log retention. Behaviour changes and upgrade steps: `aws-lambda/CHANGELOG.md` 2.4.0.

### Demo stack

- Kong Admin API listens on the container's loopback and is not published; proxy and frontend ports bind to `127.0.0.1`. The served `tokens.json` no longer carries the ingest key. The generator refuses an `aforo.ai` endpoint unless `DEMO_ALLOW_PRODUCTION=true`.

### AWS Lambda: AI_AGENT and MCP_SERVER through API Gateway

- **`key-authorizer.js` accepts Aforo client-credential JWTs** (`POST /oauth/token`). RS256 only, verified with Node's `crypto` against the JWKS at `AFORO_JWKS_URL` (cached 1 h, one rate-limited refetch on an unknown `kid`); `exp` / `nbf` / `iat` with 30 s leeway; `iss` == `AFORO_JWT_ISSUER`; `tenant_id` == the new `AFORO_TENANT_ID` (required; unset refuses every JWT). A JWKS failure fails closed (500) and is not cached. The context adds `subscriptionIds`, `agentId` (from the `agent_id` claim) and `authType`. The `sk_live_` / `sk_test_` path is unchanged apart from `authType: "key"`.
- **New `metering-proxy.js`**: a Lambda proxy integration that forwards to `UPSTREAM_URL` or `UPSTREAM_FUNCTION`, returns the upstream response unchanged (502 on error or timeout), and writes one `{"aforoUsage":1,...}` record per call: identity from the authorizer context, trace and session headers, MCP `tools/call` names (single or batch), token usage (`x-aforo-*` headers, else an Anthropic / OpenAI `usage` object in the body). Bodies and `Authorization` are never logged.
- **`index.js`** reads proxy records, also behind a Lambda log prefix or inside Lambda's JSON log format. `AI_AGENT`: `agentId` only from the authorizer, `sessionId` from the record else `requestId`, plus a `TOKEN_METRIC` event (default `Tokens Consumed`) keyed `<requestId>:tokens`. MCP: one event per tool call keyed `<requestId>:mcp:<i>`; access-log MCP keeps its frozen key. An X-Ray `Root=…;Parent=…` `x-trace-id` is reduced to the root id.
- **Behaviour change:** the MCP metric is no longer hard-coded `mcp_server.tool_invocations`. It is `METRIC_MAPPINGS` → `MCP_METRIC` → `DEFAULT_METRIC`; set `MCP_METRIC=mcp_server.tool_invocations` to keep the old name.
- SAM template: optional proxy function, log group and subscription filter (`UpstreamUrl` / `UpstreamFunction`); optional key authorizer (`DeployKeyAuthorizer`, `AuthorizerTenantId`); `McpMetric`, `TokenMetric`.
- Tested locally only (stubbed JWKS, local upstream server); not yet run on AWS.

### Billing fix (no version bump yet)

- **Kong: idempotency keys no longer come from a client header.** The key on every event (standard, MCP, gRPC, GraphQL, WebSocket) was the caller's `X-Request-Id` (else `X-Kong-Request-Id`, also a request header), and WebSocket events were keyed on the client-chosen `Sec-WebSocket-Key`. A caller who repeated one value on every request had every repeat deduplicated by the ingestor — billed once for many calls. Keys are now built from nginx's `$request_id` (`ngx.var.request_id`, gateway-generated; Kong 3.5+ derives `X-Kong-Request-Id` from it; available on the Kong 3.4 the image targets). It is read once per request and stored in the buffered event, so the plugin's send retries keep the same key (Rule #21). The client's `X-Request-Id` is still sent as `trace.xRequestId`; `Sec-WebSocket-Key` is still sent as `wsConnectionId`. If nginx has no request id (not expected) the event gets one generated UUID; with no UUID generator either, the event is skipped and counted under the new drop reason `no_request_identity`. `compound-metering.lua` seeds its `correlationId` from `ngx.var.request_id` only (still hashed to a v3-style UUID). Tests: `kong/spec/handler_spec.lua` (repeated `X-Request-Id`, MCP and WebSocket behaviour, source lock that every key is built on the gateway id), `kong/spec/compound_metering_spec.lua`.
- **Apigee: the client `x-request-id` fallback is gone** from both the standard/MCP key (`aforo-metering.js`) and the compound `correlationId` (`aforo-compound-metering.js`). `messageid` is always set, so this fallback was not reachable in practice; when `messageid` is missing the key is now random rather than the client's header.
- **MuleSoft compound spec** (`mulesoft/compound-metering-policy.yaml`, documentation, not an installable policy) told implementers to seed the `correlationId` from Mule's event `correlationId`, which Mule takes from a client `X-Correlation-ID` header. It now seeds from the request id the policy mints (`vars.aforoRequest.requestId`), as the installable policy already does.
- Checked, no change: Azure APIM (`context.RequestId`), MuleSoft installable policy (`uuid()` minted at request arrival), AWS Lambda (`$context.requestId` from the access log, else the CloudWatch log-event id).
- Comments: Kong's flush comment no longer says a Bearer API key is refused (the ingestor accepts `sk_` keys as Bearer since aforo-common 1.3.84); Apigee compound script says it runs on `PostProxyFlowHook`, not PostClientFlow.
- **Deploy copy is behind:** `aforo-nextgen-docker/kong/plugins/aforo-metering/` still has the old `handler.lua` and `compound-metering.lua`. Sync it at release with `aforo-nextgen-docker/kong/scripts/check-plugin-sync.sh --sync` (it rewrites the `UPSTREAM` manifest).

### Documentation

- Root README: Apigee runs on `PostProxyFlowHook` (not PostClientFlow) and sends before the response returns; current versions listed per plugin; AWS identity row names `key-authorizer.js`.
- Kong: the ingestor accepts an `sk_live_`/`sk_test_` key as Bearer (the plugin still sends `X-API-Key`); the `Flushed N events` line is logged at `info`, hidden at Kong's default `notice`; Dockerfile quotes the real log text (`not available`); live-run status updated to what the 2.3.0 commit records.
- Apigee: `apigeecli sharedflows create bundle` takes `--sf-folder` (`-f`), not `--folder`; `developer.app.name` and `target.latency` marked as not yet confirmed on a live org.
- AWS Lambda: `Skipped:` log line shown as the code prints it; to match concrete paths log `$context.path` and remove `resourcePath`; live-run status updated to what the 2.3.0 changelog records.
- MuleSoft: how to publish to the EU control plane (`-Dexchange.url=…eu1…`); GitHub releases carry no built jar.

## Kong 2.6.0, Apigee 3.0.0, MuleSoft 3.0.0 — 2026-10-25

Brings the public work after 2.1.0 (Gowtham, 2026-10-22: #57 Kong AI agent metering, #59 Apigee, #60 MuleSoft, #61 Kong on Kong Gateway 3.14 / 3.16 and Konnect) into this repository, which is again the one source. Tags: `kong-v2.6.0`, `apigee-v3.0.0`, `mulesoft-v3.0.0`. AWS Lambda (2.3.0) and Azure APIM (2.2.0) are unchanged.

- **Apigee 3.0.0 and MuleSoft 3.0.0 are the public versions as they are.** They were rebuilt from organization-service's bundled copies (which already carried this repository's `04f5165` idempotency fix) and tested end to end against real gateways. Their compound-metering files (`apigee/.../aforo-compound-metering.js`, `mulesoft/compound-metering-policy.yaml`) are gone; neither was wired into a flow or the packaged policy here, so no billing path changes.
- **Kong 2.6.0 merges both lines**; where they decided differently: revocation refuses with 503 when Redis cannot answer (internal 2.4.0; `jti_redis_fail_mode = open` lets it through), the JWKS implementation is the internal 2.5.0 one plus the public line's refetch for a key replaced under the same `kid`, a request becomes `AGENTIC_API` only by configuration (public line), and the compound `correlationId` stays derived from the request id (the public line had made it random per evaluation, which double-bills on a resend; Rule #21). Kept from the internal line: `customer_id_jwt_claim`, verified-only identity, gRPC / GraphQL / WebSocket detection, drop counters. Details and upgrade notes: `kong/CHANGELOG.md`.
- Tests: Kong busted 315/315 on `kong:3.4`, `kong/kong-gateway:3.14.0.15` and `kong/kong-gateway:3.16.0.1` (the suite only; no end-to-end run of 2.6.0 yet); Apigee `run-all.cjs` passes (57 flow tests among them); MuleSoft structure checks 206/206 (the DataWeave suite needs the `dw` CLI and was not run here).

### Public line after 2.1.0 (2026-10-22)

- MuleSoft 3.0.0 (breaking): the installable Mule 4 policy project (`mulesoft/aforo-metering/`) now lives here and the 2.1.0 YAML specs are gone. The policy checks the end customer's Aforo key itself through Aforo's introspection endpoint (cached; 401 / 403 / 503), removes the key header before the API, runs the pre-flight quota check (429), and meters API, AGENTIC_API, AI_AGENT and MCP_SERVER as Kong does, reading the 202's per-event errors with bounded delivery. Its DataWeave runs under the DataWeave CLI in tests. See `mulesoft/CHANGELOG.md`.
- Apigee 3.0.0 (breaking): a new `aforo-access` shared flow on the PreProxyFlowHook verifies the key, takes the customer from the app's `aforo_customer_id` attribute, strips the key before the upstream, and runs the pre-flight quota check (429). `aforo-metering` on the PostProxyFlowHook now bills API, AGENTIC_API, AI_AGENT and MCP_SERVER as Kong does, never blocks the response by default (`delivery_mode`), and handles the 202's per-event errors in `sync` mode. Per-product config comes from the KVM. See `apigee/CHANGELOG.md`.
- Kong: `AI_AGENT` metering, with `agent_id` / `agent_id_header` / `session_id_header` (operator config or upstream response headers, never request headers). Also fixes the Kong plugin failing to load at startup because a schema description exceeded Kong's 500-character limit.
- Kong (security): JWTs are bound to the plugin's `tenant_id` (a token for another tenant is rejected), client revocation is looked up by `client_id`, Redis errors no longer reject every token, and `jwt_jwks_uri` is implemented.
- Kong: rate limiting no longer returns 500 on policies with null fields, can't be bypassed with a lower-case `bearer`, and now covers key-auth traffic. JWT-authenticated requests are not rate limited yet.
- Kong: the margin guard now applies pricing's BLOCK/THROTTLE verdicts (it read the wrong fields and never blocked), checks the GLOBAL scope, and requires `margin_guard_url`.
- Kong: requests the plugin itself refuses (401/429/503) are no longer metered.
- Kong: one event buffer per destination (a second plugin instance's usage was sent with the first one's key), no retry storms or stranded events, 401/403/404 and per-event storage failures kept for retry, 400/413 batches split, and unusable client values kept out of batches.
- Kong: `exclude_paths` no longer skips paths that only share a prefix (`/healthcare`), streamed responses bill their bytes, `responseTimeMs` is the real response time, MCP bodies can't crash metering, JSON-RPC batches bill each tool call, MCP protocol messages are not billed (new `mcp_meter_non_tool_calls`), and the MCP agent is never taken from `X-Agent-Id`.
- Kong: one buffer per endpoint, tenant and key, never moved or mixed (rotate by adding the new key in Kong before revoking the old one); a destination the ingestor refuses keeps at most its newest 500 events, backs off to every 5 minutes and gives way to healthy ones when memory runs low; caches can no longer evict buffered events; a 413 is split until it fits; buffered events are flushed again after a reload; valid Unicode passes through unchanged; JWKS handles an issuer that reuses its `kid`; a margin-guard throttle pass is no longer cached (exact with the matching pricing-service update); `PER_CUSTOMER` rate limits count per customer.
- Kong: the event idempotency key is now Kong's own request ID instead of the client's `X-Request-Id` header. A client that repeated one `X-Request-Id` was billed only once.

## AWS Lambda v2.3.0 — 2026-10-16

AWS Lambda only. Tag: `aws-lambda-v2.3.0`.

- New `key-authorizer.js`: customers call AWS API Gateway with the Aforo key they got at subscription (`Bearer sk_live_…`); the authorizer checks it with Aforo and hands `customerId` / `keyId` / `subscriptionId` to the metering function. Verified live in production.
- `subscriptionId` from the authorizer context is sent on each event.
- Docs: the API Gateway account CloudWatch Logs role is a prerequisite for access logging.

Details: `aws-lambda/CHANGELOG.md`.

## Kong v2.3.0 — 2026-10-15

Kong only; the other four plugins stay 2.2.0. Tag: `kong-v2.3.0`.

- `AI_AGENT` is metered through Kong, with `agentId` / `sessionId` from upstream response headers (`X-Aforo-Agent-Id`, `X-Aforo-Session-Id`) or a per-route `agent_id`. Previously every AI_AGENT event was skipped.
- Security: MCP `agentId` is no longer taken from the client-settable `X-Agent-Id` request header.
- An MCP tool call with no agent id is metered as a plain request instead of an MCP metric under a non-MCP type.

Details: `kong/CHANGELOG.md`.

## v2.2.0 — 2026-10-02

All five plugins are 2.2.0. This release merges two lines that had diverged since 2026-06-29: the public release 2.1.0 (`aforoai/SDKs`, work by Gowtham and Eswar: verified identity, metric mappings, product type, Retry-After, the Kong RS256 verifier, per-plugin docs and the Kong demo) and this repository's line (execution-status table and overrides, default exclusions, `X-API-Key`, frozen idempotency keys, Kong gRPC / GraphQL / WebSocket and `customer_id_jwt_claim`, the Apigee X fixes and bounded delay, APIM-valid Azure fragments, the MuleSoft policy package). The entries under "Before the merge" below are this repository's changes since v2.0.4 and are part of 2.2.0.

**Versions.** Each plugin records 2.2.0 in its own place: Kong rockspec + `handler.lua` `VERSION` (the internal handler numbering 1.3.0–1.4.4 used below is retired), `aws-lambda/package.json`, `apigee/VERSION`, `azure-apim/VERSION`, `mulesoft/VERSION` + `mulesoft/aforo-metering/pom.xml` (the package was 1.0.0). `aws-cloudformation` and `azure-arm-templates` stay 1.0.0. Tags on the public repository: `kong-v2.2.0`, `apigee-v2.2.0`, `aws-lambda-v2.2.0`, `azure-apim-v2.2.0`, `mulesoft-v2.2.0`.

**Config compatibility.** Every setting either line read is still read. Renamed-in-one-line settings are aliases: MuleSoft `product_type` / `default_metric` / `quantity_source` / `include_metadata` (canonical: hyphenated); Azure 2.1.0 Named Values are bridged to context variables by `aforo-context`, except the compound / preflight / margin-guard ones, which need the `set-variable` lines in `azure-apim/CHANGELOG.md`. AWS SAM parameters `AforoTenantId` and `CustomerIdSource`, removed in 2.1.0, are accepted again.

**What changes for an existing install** (details in each plugin's `CHANGELOG.md`):
- No verified customer, no event. An API key value, a subscription key or a client IP is never a `customerId`. AWS stages metered through an API Gateway API key alone send nothing until the access log carries `$context.authorizer.customerId` or an IAM caller.
- The default metric is `api_calls`, not `{method} {path}` (Azure without `aforo-context` keeps `METHOD path` until `aforo-default-metric` is set). A configured pattern still applies.
- 2.1.0 installs gain the default exclusions (401/403/429, health paths) and the execution-status table.
- Kong: `jwt_allow_unverified_signature` grants access but no longer supplies identity; the JWT verifier requires `alg: RS256`, a numeric `exp`, and checks `nbf`.
- CORS preflights and quantity ≤ 0 are not metered. `X-Tenant-Id` is no longer sent to the ingestor except by Kong.

**Not run on a real gateway.** Unit and structural suites only: Kong (busted against a PDK mock), AWS (local capture server), Apigee, Azure (mock context), MuleSoft (structure + `mvn package`). `demo/` needs Docker and a running ingestor.

### Before the merge (this repository, 2026-09-30 → 2026-10-01)

- **Apigee: an ingest outage can no longer add about 15 seconds to an API call.** The shared flow runs before the client gets its response (`PostProxyFlowHook`), and it made three attempts with a 5 s connect timeout and a 10 s response timeout each. Now: 1 s to connect, 2 s for the response, and one retry instead of two. The retry runs only when the first attempt failed to connect or got a 5xx, and failed within 1.2 s; a 4xx is never re-sent (a 429 used to be), and a response timeout is not retried. Worst case: about 2 s when ingest is unreachable, about 3 s when it accepts the connection and never answers, about 4 s at the limit. New KVM entry `max_retries` (`0` or `1`, default `1`, clamped). The two timeouts are fixed in the policies: Apigee accepts only literals for ServiceCallout timeouts, so they cannot be read from the KVM. `AforoMeteringReadConfig` and `AforoMeteringBuildEvent` now have `continueOnError="true"` as well, and the send does not run without a built payload and an endpoint, so a missing KVM cannot fail the API call. A dropped event (now including one the ingestor refused with a 4xx) prints `USAGE EVENT DROPPED` and sets `aforo.meteringDeliveryFailed` / `Reason` / `LastStatus` / `Attempts`. New policy `AforoMeteringRetryGate` and script `aforo-metering-retry-gate.js`; `AforoMeteringSendEventRetry2` is deleted. The payload, idempotency key (Rule #21), exclusions and status mapping are unchanged. Not run on an Apigee organization. Tests 296/296 (was 197). The other four plugins send off the request path (Kong: batched in a timer; AWS: Lambda on CloudWatch logs; Azure: `send-one-way-request`; MuleSoft: `<async>` scope) and are unchanged.
- **Kong: `customer_id_jwt_claim`, and no event without an identity (handler 1.4.4).** New optional config `customer_id_jwt_claim`: take `customerId` from a claim of the JWT that Kong's bundled `jwt` plugin verified on the same route or service. The claim is read from `kong.ctx.shared.authenticated_jwt_token`, which that plugin sets only after the signature check; a token that is merely present in the `Authorization` header is never read, and no request header is. In this mode the Kong consumer is not used: on a `jwt` route the consumer is the token issuer, shared by every caller. New `customer_id_jwt_exclude_claims` (array): a verified token carrying any of these claims is not metered, e.g. staff impersonation. The claim must be a string of 1 to 64 characters. **Behaviour change:** a request with no resolvable customer identity now produces no event on every path (standard, MCP, gRPC, GraphQL, WebSocket). It used to send `customerId: null`, which the ingestor rejects, so no accepted event is lost. Existing configs are unaffected otherwise: without the new option the Aforo-JWT claim and the consumer are used as before. Idempotency keys untouched (Rule #21); the 401/403/429 and health-path exclusions run before identity is resolved. Specs 92/92 (was 78).
- **All five plugins send the API key as `X-API-Key` (Kong handler 1.4.3); default endpoint is `https://api.aforo.ai/v1/ingest/batch`.** One standard for sending usage to Aforo, the same as the SDKs. The plugins sent `Authorization: Bearer <key>`. The ingestor accepts both forms for an `sk_live_` / `sk_test_` key, so nothing changes for a deployed plugin and the configured key is read from the same place (Kong `api_key`, AWS `AFORO_API_KEY`, Apigee KVM `api_key`, Azure Named Value `aforo-api-key`, MuleSoft `aforo-api-key`). Changed senders: Kong `handler.lua`; AWS `index.js`, `compound-metering.js`, `preflight-quota.js`; Apigee `AforoMeteringSendEvent*.xml`; Azure `outbound-policy.xml` and the compound and pre-flight fragments; MuleSoft `template.xml`. A configured endpoint is used as-is. The AWS SAM default was `https://ingest.aforo.ai/v1/ingest/batch`, a host that answers a POST with a 301; it is now `https://api.aforo.ai/v1/ingest/batch`. Idempotency keys untouched (Rule #21).
- **MuleSoft: the metering policy is now an installable Mule 4 package (`mulesoft/aforo-metering/`, policy version 1.0.0).** `pom.xml` (packaging `mule-policy`, mule-maven-plugin 4.10.1), `mule-artifact.json`, the policy definition `aforo-metering.yaml` and `src/main/mule/template.xml`. `mvn clean package` builds `aforo-metering-1.0.0-mule-policy.jar` from public MuleSoft repositories; `mvn clean deploy -Danypoint.org.id=<org id>` publishes the jar and the definition to your Exchange. `mule-policy.yaml` and the root `template.xml` are gone: the metering script now lives only in the packaged template. The script itself is unchanged (status mapping, exclusions, MCP and AGENTIC_API detection, idempotency keys, `occurredAt`, 2-retry send). What changed around it, because the old files could not run on Mule 4:
  - The template is a real `http-policy:proxy` / `source` / `execute-next` policy. Policy properties are rendered with Handlebars; the old `${...}` placeholders would have been resolved against the API's own properties. The router is `<choice>`; `<choose>` is not a Mule element.
  - **Identity** comes from `authentication.properties.claims`, set by MuleSoft's JWT Validation policy. The old `vars.aforo.*` contract relied on another policy's variables, which Mule 4 does not share between policies. New optional properties `customer-id-claim` (default `customer_id`, then `sub`) and `tenant-id-claim` (default: stamp the configured `aforo-tenant-id`).
  - **Request id**: a UUID minted once when the request arrives and held for the life of the request, so every delivery attempt carries the same key (Rule #21). It is not read from a header a caller can set.
  - `try(...)` in the script now resolves: the template defines it over `dw::Runtime::try`, returning the value or null. Without that the script did not compile and MCP detection could never match.
  - Request capture and the send swallow their own errors; the API call is never failed by the policy.
  - Not covered, and stated in the README: unhandled flow errors, Flex Gateway, Mule 3, client-ID-only APIs, `occurredAt` on a runtime whose zone is not UTC.
- **MuleSoft tests**: `policy.test.cjs` 99 checks (was 66): package files, template and definition agree on every property, no Mule placeholders for policy configuration, policy structure, plus the existing exclusion, outcome and idempotency locks. Contract TESTs 21-24 added. New workflow `.github/workflows/mulesoft-policy.yml` builds the jar on every change under `mulesoft/`, attaches it to the release on a `v*` tag, and publishes to Exchange only on a manual run with the `ANYPOINT_*` secrets set. **Nothing here has run on a Mule runtime.**
- **Azure: the fragments now follow APIM's fragment rules.** Checked against Microsoft's documentation ([policy fragments](https://learn.microsoft.com/azure/api-management/policy-fragments)); not yet run on an instance. (1) `outbound-policy.xml` and `compound-metering-policy-fragment.xml` wrapped their statements in `<outbound>`, and `jwt-validation-policy.xml` and `preflight-quota-policy-fragment.xml` in `<inbound>`. A fragment can't contain a section element, so the wrappers are gone; the including policy supplies the section, as the usage examples always showed. (2) `mcp-policy-fragment.xml` is deleted: it was a fragment that included another fragment, which APIM does not allow. (3) `&amp;&amp;` inside expressions in the compound and margin-guard fragments is now `&&`. The files are uploaded as `rawxml` (they also hold raw `"` and `<`), where an entity is not decoded. (4) The long comments in `outbound-policy.xml` moved into the header above `<fragment>`, which is not uploaded: the uploaded part went from 22.9 KB to 14.4 KB, under the Consumption tier's 16 KiB policy limit. The policy statements and every expression are unchanged (compared with whitespace and comments removed). All 48 expressions in the five files compile as C# 7.3 against a mock `context` with the real Newtonsoft.Json. Tests 240 (was 134): every `.xml` file is checked for section elements, nested fragments, entities in expressions and the 16 KiB limit.
- **Azure: `azure-apim/scripts/verify-on-apim.sh`.** Uploads the policy to a real APIM instance with the same REST calls as Aforo's one-click deploy, sends 200/401/404/429/500, a health path, an MCP `tools/call` and a traced call, prints what the ingest endpoint should have received, and removes what it created. `check <file> <run id>` compares captured bodies. See `azure-apim/README.md`, "Check on a real APIM instance".
- **Azure: a comment in `outbound-policy.xml` named a Named Value that doesn't exist** (`{{your-named-value}}`, in an example). APIM substitutes `{{...}}` in the policy text and refuses to save a policy that references a missing Named Value; whether it skips comments was not verified against a live instance, so the example is reworded and can no longer matter. The test now fails on any `{{...}}` other than the five documented prerequisites.
- **Azure APIM and MuleSoft: 401/403/429 and health paths are no longer metered by default** — the same exclusions as Kong, AWS Lambda and Apigee. Both gateways metered every request. An excluded request produces no event and no outbound call, on the standard, MCP and AGENTIC_API paths. Defaults: status `401,403,429`; paths `/health,/ready,/metrics` (equal-or-prefix). A configured list replaces the default; `none` excludes nothing; junk entries are ignored and never raise. **Azure**: context variables `aforo-exclude-status-codes` and `aforo-exclude-paths`, set before the `include-fragment` (like `aforo-status-outcomes`); `outbound-policy.xml` computes `aforo-skip` once and both sends sit behind it. Paths are checked against the current path, the original client-facing path and the operation URL template. **MuleSoft**: policy properties `exclude-status-codes` and `exclude-paths` in `mule-policy.yaml` and `mcp-mule-policy.yaml`; the script returns an empty `events` array and `template.xml` sends only a non-empty one. **Behaviour change on redeploy:** 401/403/429 calls stop being metered; set the status list to `none` to keep them. Idempotency keys untouched (Rule #21).
- **Azure: `policy-fragment.xml` deleted.** It was an older body registered under the same fragment id as `outbound-policy.xml` (`aforo-metering`), so the two could not coexist, and it sent no `executionStatus` — an OUTCOME_BASED plan billed every call at full weight. `outbound-policy.xml` is the only metering body; org-service's one-click deploy now uploads that file. If you imported the old fragment, re-import `outbound-policy.xml`.
- **MuleSoft: `template.xml` now sends the same event as `mule-policy.yaml`.** It built its own payload: no `executionStatus`, no `endpointPath` / `statusCode` / trace fields, no MCP or AGENTIC_API classification, and `customerId` from the `x-customer-id` header when `customer_id_source=header` — the client-settable source the 2026-04-23 security release removed everywhere else. It now embeds the `mule-policy.yaml` script unchanged (identity from the verified JWT only), keeps the async scope and the 2-retry redelivery, and makes no call for an empty `events` array. Its properties are the ones `mule-policy.yaml` declares (`aforo-endpoint`, `aforo-api-key`, `aforo-tenant-id`, …); `metric_name_pattern`, `quantity_source`, `customer_id_source` and `include_metadata` are gone. `aforo-endpoint` is the full batch URL, as documented, not a host.
- **Tests.** New `azure-apim/tests/policy.test.cjs` (133 checks): well-formedness with the APIM expressions masked, the exclusion and outcome expressions from the shipped file run against a mock `context`, send gate and idempotency locks. New `mulesoft/tests/policy.test.cjs` (66 checks): `template.xml` embeds the YAML script byte for byte (`--sync-template` refreshes it), send gate, exclusion block identical in both policies, idempotency locks. DataWeave is not executed anywhere in this repo; `mulesoft/tests/policy-contract.md` TESTs 15-20 are the behavioural matrix for a deployed API. The MuleSoft README now states that the directory is not an installable Anypoint package (no `pom.xml` / `mule-artifact.json`).
- **Apigee: `exclude_status_codes` and `exclude_paths` are now applied.** The shared flow read both from the KVM and no step used them, so every call was metered. Now 401, 403 and 429 produce no event by default, the same as Kong and AWS Lambda, and `/health`, `/ready` and `/metrics` are skipped (equal-or-prefix match, as in Kong). A KVM value replaces the default; `none` excludes nothing. `aforo-metering.js` sets `aforo.skip` and builds no payload for an excluded request, and the send, both retries and the failure log in `sharedflows/default.xml` are conditional on it — no outbound call. Standard, MCP and AGENTIC_API paths all follow it. **Behaviour change on redeploy:** 401/403/429 calls stop being metered; set `exclude_status_codes` to `none` to keep them. Idempotency keys untouched (Rule #21). Tests 155/155 (was 100). New `apigee/README.md`.
- **Kong: `occurredAt` is now an ISO-8601 UTC string (handler 1.4.2).** Every Kong event (standard, MCP, gRPC, GraphQL, WebSocket, compound) sent `ngx.now() * 1000`, epoch milliseconds, as a JSON number. The ingestor binds `occurredAt` to `java.time.Instant`, and Jackson reads a number as epoch seconds: 1790784909554 became the year 58717 (checked against the ingestor's own DTO), so every Kong event would have failed the future-timestamp check. Kong now sends `"2026-09-30T16:15:09.554Z"`, like the other four plugins. Not live anywhere yet (the Kong image doesn't enable the plugin), so no event was lost. Specs 78/78, including a source lock that fails on any numeric `occurredAt`.
- **MuleSoft: a code listed twice in `status-outcomes` now takes the last valid entry**, as documented and as on the other four plugins. DataWeave's `++` kept both keys and the lookup returned the first. Both `mule-policy.yaml` and `mcp-mule-policy.yaml`; contract TEST 11c.
- **Kong: gRPC review fixes (handler 1.4.1).** (1) Every gRPC code now has its own HTTP equivalent — 5 NOT_FOUND → 404, 14 UNAVAILABLE → 503, 12 UNIMPLEMENTED → 501, 6 ALREADY_EXISTS and 10 ABORTED → 409. Default outcomes are unchanged (all `ERROR`), but before this a `404` override never reached NOT_FOUND and a `500` override swept all five codes into it. (2) `exclude_status_codes` now also applies to the gRPC code's equivalent, so by default UNAUTHENTICATED, PERMISSION_DENIED and RESOURCE_EXHAUSTED produce no event, the same as a 401/403/429 over HTTP; they were billed as `BLOCKED`. (3) A `grpc-status` above 16 was ignored and the call billed `SUCCESS` from the HTTP 200; it is now `ERROR` with `grpcStatusCode` `UNKNOWN`. Specs 74/74.
- **Azure APIM: a code listed twice in `aforo-status-outcomes` now takes the last valid entry**, like the other four plugins (it took the first). The allow-list check uses `string.Contains` instead of `Array.IndexOf`, so the expression only uses types on every APIM allowed-types list.

- **All five plugins: new `executionStatus` default table, and per-code overrides (Kong handler 1.4.0).** Only 400 and 422 are now `VALIDATION_FAILED`. 401, 403 and 429 are `BLOCKED`, and 404 plus every other 4xx is `ERROR`. Previously every non-408 4xx was `VALIDATION_FAILED`, so under the usual weight of 0 an unauthenticated, forbidden, missing-route or rate-limited call billed as free. 2xx/3xx → `SUCCESS`, 408/504 → `TIMEOUT` and 499 → `CANCELLED` are unchanged. Each plugin accepts exact-code overrides (Kong `status_outcomes` map; AWS `STATUS_OUTCOMES`; Apigee KVM `status_outcomes`; Azure context variable `aforo-status-outcomes`; MuleSoft `status-outcomes`), validated against the 11 canonical statuses, with invalid entries ignored. See README "Execution status mapping", which also records why the table changed.
- **Kong: gRPC failures no longer bill as `SUCCESS`.** gRPC answers most failures with HTTP 200 and puts the result in the `grpc-status` trailer. The handler now reads it (response header, then `$upstream_trailer_grpc_status`, then `$sent_trailer_grpc_status`) and maps it through an equivalent HTTP status, so the same table and overrides apply: 16 UNAUTHENTICATED, 7 PERMISSION_DENIED and 8 RESOURCE_EXHAUSTED are `BLOCKED`, and 4 DEADLINE_EXCEEDED is `TIMEOUT`. Missing `grpc-status` falls back to the HTTP status. `grpcStatusCode` now also reads the trailer, not just the header. The other four gateways don't meter gRPC.
- **AWS Lambda: the statuses it doesn't meter are now configurable.** 401/403/429 were skipped by a list written into the code; `EXCLUDE_STATUS_CODES` (SAM `ExcludeStatusCodes`, same default) now controls it, matching Kong's `exclude_status_codes`.
- Tests: Kong specs 71/71, AWS Lambda 125/125, Apigee 100/100. MuleSoft contract gains TEST 11b (overrides). Azure APIM has no harness; the fragment is well-formed once expression bodies are masked, the same as before. Idempotency keys and compound `correlationId` derivation are untouched (Rule #21).

- **Kong: gRPC, GraphQL and WebSocket detection ported in, with fixed idempotency keys (handler 1.3.0).** Until now these three paths existed only in the `aforo-nextgen-docker` deploy copy, which had drifted from this repo in both directions. There the keys ended in `tostring(ngx.now())` and fell back to `kong.tools.uuid()`. The clock suffix made any re-evaluation mint a new key, so a retry would bill twice (Rule #21). `kong.tools` is nil on Kong 3.x, so a request with no request id crashed the log phase and emitted nothing. Keys are now `grpc:<tenant>:<request-id>:<Service>/<Method>`, `gql:<tenant>:<request-id>:<operation>` and `ws:<tenant>:<Sec-WebSocket-Key>`. With no request id, the fallback is one `resty.jit-uuid` value that is stored with the buffered event and sent unchanged on every flush retry. New config (all off by default): `grpc_enabled`/`grpc_product_id`/`grpc_path_prefix`, `graphql_enabled`/`graphql_product_id`/`graphql_path_pattern`, `websocket_enabled`/`websocket_product_id`, plus `product_type` (default `API`). Plain HTTP events now carry `productType`; the ingestor's prod profile rejects events without one. gRPC and GraphQL events also carry `executionStatus`. This file is now the single source: the docker repo ships byte-identical copies, checked by its `kong/scripts/check-plugin-sync.sh`. Specs: 58/58, including source locks that fail on any clock in a key or any `kong.tools` call.
- **All five plugins: `executionStatus` on every standard API and AGENTIC_API event**, derived from the upstream HTTP status, so `OUTCOME_BASED` pricing works for plain API traffic and not only MCP tool calls. Shared table: 2xx/3xx → `SUCCESS`, 408/504 → `TIMEOUT`, 499 → `CANCELLED`, other 4xx → `VALIDATION_FAILED`, other 5xx → `ERROR`; undeterminable status → field omitted (never `null`/`""`). See README "Execution status mapping". Other pricing models ignore the field, so this is a no-op for non-outcome plans.
- **MCP tool calls now follow the same table.** 2xx stays `SUCCESS`; previously every non-2xx was `ERROR`, now a 504 is `TIMEOUT`, a 4xx is `VALIDATION_FAILED`, and a 3xx is `SUCCESS`. Apigee also maps a JSON-RPC `error` object inside a 2xx MCP response to `ERROR` (it reads the already-buffered `response.content`); Kong, AWS Lambda, Azure APIM, and MuleSoft don't have the response body and classify on status alone.
- Kong change applied to both `kong/handler.lua` and the `aforo-nextgen-docker` deploy copy. Compound-metering paths unchanged (the compound request has no `executionStatus` field); correlationId derivation untouched.

## v2.1.0 — 2026-10-01

- Every event now carries `productType` (required by the ingestor in production): new per-plugin setting, default `API` — Kong `product_type`, Apigee KVM `product_type`, AWS Lambda `PRODUCT_TYPE` / `ProductType`, Azure Named Value `aforo-product-type`, MuleSoft `product-type`. MCP `tools/call` is sent as `MCP_SERVER` only when both `toolName` and `agentId` are present; events missing their type's required fields are skipped rather than failing the batch.
- Kong and AWS Lambda honour `Retry-After` on 429 (up to 30 s). MuleSoft `occurredAt` is UTC.

## v2.0.4 — 2026-07-30

Re-cut of v2.0.3 — v2.0.3 was released with a stale rockspec (filename `2.0.3-1` but internal `version = "2.0.2-1"` and `source.tag = "v2.0.2"`), so `luarocks install` against v2.0.3 pulled the pre-fix v2.0.2 source and customers "upgrading" for the `kong.tools.uuid()` crash fix would have silently received the OLD code. Root cause: the release commit's `git add` didn't re-stage rockspec/CHANGELOG edits made after the initial `git mv`. **Do not use v2.0.3 — use v2.0.4.** No code changes vs. what v2.0.3 was supposed to ship; only the rockspec metadata + CHANGELOG heading are corrected.

## v2.0.3 — 2026-07-29 (BROKEN — DO NOT USE)

The rockspec that shipped on this tag has `version = "2.0.2-1"` and `source.tag = "v2.0.2"` internally, so `luarocks install` against v2.0.3 checks out v2.0.2 (pre-crash-fix) code. Use v2.0.4 instead. Left in place for immutable-tag discipline; the GitHub Release page carries the same warning.

Delivery-guarantee hardening (A+ prompts 3 + 4). Prompt 3 covered the two plugins with already-stable idempotency keys (AWS Lambda, Kong). Prompt 4 covers the three fire-once plugins (Apigee, Azure APIM, MuleSoft) under the iron rule **freeze the key first, add retry second**: each plugin's idempotency key was made stable across delivery attempts (clock components removed) BEFORE any retry landed, so a redelivery dedups at the ingestor instead of double-billing. All changes are additive and backward-compatible; retries never touch the customer's API response path.

**Compound-key freeze follow-up (2026-07-05).** Prompts 3-4 froze the STANDARD and MCP keys, but every gateway also has a separate compound-metering path whose `correlationId` was still minted randomly per evaluation. That was harmless while the gateways were fire-once; the retry/redelivery those prompts added turned it into a live double-bill vector — the server (`CompoundEventDecomposer`) derives EVERY per-metric dedup key from the compound `correlationId` (`correlationId:metricName[:dimensionKey]:index`), so a redelivered compound event with a fresh id decomposes to entirely new keys and bills every metric twice. All five compound paths are now frozen to each gateway's stable per-request identity — the same identity its standard key was frozen to — hashed into a v3-style UUID where the identity isn't UUID-shaped (the server types `correlationId` as `UUID`; a raw non-UUID value 400s and silently drops the event). Freeze-only: no retry, wire-format, or decomposition changes.

- **AWS Lambda (compound, LIVE vector): `buildCompoundEvent` minted `uuidv4()` per invocation** — under prompt 3's throw→CloudWatch-redelivery, a redelivered compound event double-billed every measurement. Now derived from the caller's log-data seed (`parsed.requestId || logEvent.id`, the prompt-3 standard-key identity; `metadata.requestId` fallback; warned random last resort) via md5 → v3-style UUID. Also fixes a broken-as-shipped `require('uuid')` — `uuid` was never in `package.json` dependencies, so the module failed at require time; now `node:crypto` only. +5 assertions in the test suite (43/43) prove the correlationId is byte-identical across two invocations of the same awslogs payload and derived with zero entropy.
- **Kong (compound, latent): `build_compound_event` minted `kong.tools.uuid()` per build.** Per-flush audit verdict: the module is standalone and unwired (rockspec-documented, not packaged; `handler.lua` never requires it), so the prompt-3 3-retry never touches it in-repo — but any customer wiring that rebuilds per attempt would double-bill. Now derived from `X-Request-Id` header (mirroring the handler's frozen standard-key preference) > `ngx.var.request_id`, via `ngx.md5` → v3-style UUID; rebuilds within a request are byte-identical by construction. Verified with a mocked-`kong`/`ngx` harness against node-computed reference UUIDs (6/6). No hand-synced docker copy exists for this module (docker ships only `handler.lua` + `schema.lua`).
- **Apigee (compound): `messageid || java.util.UUID.randomUUID()` had THREE defects** — (1) the random fallback was per-evaluation (the freeze target); (2) raw `messageid` is not UUID-shaped (`rrt-…`), so the ingestor's UUID-typed `correlationId` rejected it with a 400 and silently dropped the event; (3) `java.util.UUID` does not exist in Apigee's sandboxed Rhino — the fallback would have thrown. Now `messageid` > `x-request-id` header (the prompt-4 standard-key preference) hashed via an embedded pure-JS MD5 (public-domain Joseph Myers, verified byte-for-byte against `node:crypto` including block/padding edges) → v3-style UUID; UUID-shaped `Math.random` last resort. +18 unit tests (39/39). The file remains unreferenced by any bundle policy (same posture as `aforo-mcp-metering.js` — frozen anyway).
- **Azure APIM (compound, latent — retry deferred): `Guid.NewGuid()` per evaluation → `context.RequestId`** — the same stable per-request GUID the standard key was frozen to (`aforo-idempotency-key-base`). Already a Guid, so no hashing needed. Future-safe for the planned `log-to-eventhub` durable transport. Comment-plus-one-token diff; the fragment keeps the fleet's APIM-parser-validated (not xmllint-valid) posture.
- **MuleSoft (compound): the correlationId had NO in-repo source at all** — `compound-metering-policy.yaml` is a policy definition whose implementation lives in its comment spec, and that spec never mentioned `correlationId`, leaving implementers to mint their own (typically `uuid()` — per-evaluation). The spec now MANDATES deterministic derivation from Mule's stable per-event `correlationId` attribute (the `template.xml` standard-key identity, stable across `until-successful` retries) via `dw::Crypto` MD5 → v3-style UUID, with a copy-paste DataWeave snippet and an explicit ban on `uuid()`/`now()`/`randomBytes()`. YAML validated.

**Post-ship self-review (same day) — one created bug fixed, two discovered bugs fixed:**

- **Kong (created by the freeze, fixed before any release): empty `X-Request-Id` header derived a SHARED correlationId.** Lua treats `""` as truthy, so a client sending an empty `X-Request-Id` value made `get_header(...) or ngx.var.request_id` pick the empty string — every such request derived the SAME v3 UUID, and the ingestor silently deduped their real compound events as replays (revenue loss, undetectable because the shared id is a valid UUID; the JS gateways are immune since `''` is falsy in JS). Empty headers now normalize to nil and fall through the identity chain. Regression-locked by the NEW committed spec `kong/spec/compound_metering_spec.lua` (7 cases, incl. the empty-header lock, asserting node-verified reference UUIDs).
- **Kong (discovered, same Lua-truthiness family, both hand-synced copies): `handler.lua` read `X-Request-Id` raw at the key-construction site** — an empty header shadowed the `X-Kong-Request-Id` fallback and fed a blank/shared component into idempotency keys (the prefixed MCP — and in the deploy copy grpc/gql — keys could collide ACROSS requests → false dedup; the bare standard key degraded to blank → server-side auto-UUID, a dedup opt-out). Normalized `""`→nil in BOTH copies (this repo, VERSION → 1.2.1, and the leaner `aforo-nextgen-docker` deploy copy).
- **Azure APIM (discovered, pre-existing since the fragment was authored): operator-precedence bug dropped ENTIRE compound events.** `token != null && token.Type == Integer || token.Type == Float` parses as `(A && B) || C` — any configured extraction path missing from a response made `C` dereference the null token → `NullReferenceException` → the outer catch returned `"[]"` → the whole compound event was dropped, including measurements whose paths DID match. Since configs routinely list more paths than any single response contains (the default LLM set lists 3), this silently dropped most Azure compound events. Parenthesized; family-swept — the Kong/Lambda/Apigee extractors guard correctly.

### Fixed

- **Kong (LIVE crash on Kong 3.7): idempotency-key + compound-correlationId fallbacks called `kong.tools.uuid()`, which is nil on the Kong 3.x PDK global.** `handler.lua` (`generate_idempotency_key` + the MCP key) and `compound-metering.lua` (last-resort `correlationId`) fell back to `kong.tools.uuid()` — but the `kong` PDK global has no `tools` field on Kong 3.x, so any request **without an `X-Request-Id`** raised `attempt to index field 'tools' (a nil value)` in the log phase, crashing it and emitting **ZERO events** (silent total loss). Discovered live driving traffic through Kong 3.7. The unit tests were green only because BOTH spec mocks provided a fake `kong.tools.uuid` that real Kong lacks — a test-validates-a-fake trap. Fixed: both fall back to `resty.jit-uuid.generate_v4()` (bundled with OpenResty/Kong; loaded lazily + `pcall`-guarded so the modules still load under the plain-Lua unit tests) — semantically identical (a random UUID) but non-crashing. `handler.lua` VERSION 1.2.1 → 1.2.2. Regression-locked by a source-grep in both specs that fails if `kong.tools` reappears (the check the fake mock had been suppressing) plus a behavioral fallback test. Test harness hardened to run under plain Lua: stubbed the OpenResty-only load-time requires and forward-declared the self-referential `mock_kong` (a pre-existing Lua-scoping bug that made the access-phase tests unrunnable outside real OpenResty). busted 39/39.
- **Apigee: idempotency keys carried a per-execution clock.** The standard key fell back to `'apigee-' + Date.now()` and the MCP key APPENDED `Date.now()` to an already-unique `messageid + toolName` identity — any redelivery minted a fresh key, defeating ingest dedup. Keys are now computed exactly once from stable request identity (`messageid` > `x-request-id` header > one-time random fallback, never the clock) and embedded in the frozen `aforo.eventPayload` flow variable. Same freeze swept into `aforo-mcp-metering.js` (unreferenced by any bundle policy, frozen anyway). +4 unit tests (22/22) prove the exact key value, no clock component, and identical keys across re-evaluation.
- **Azure APIM: idempotency keys appended `DateTime.UtcNow.Ticks`** at both `set-body` sites — same double-billing hazard. The key base is now hoisted to a `set-variable` (`aforo-idempotency-key-base`, from `context.RequestId` — APIM's stable per-request GUID) computed once at the top of the outbound fragment; both send bodies reference the variable. The MCP key appends `toolName` (deterministic from the request body).
- **MuleSoft: the MCP idempotency key appended `now()`** to an already-unique `requestId + toolName` identity — same hazard. Now `mcp:mulesoft:{requestId}:{toolName}`, stable across attempts. Same freeze swept into `mcp-mule-policy.yaml`. The standard key (`attributes.requestId` / `correlationId`) was already stable.
- **MuleSoft: `template.xml` was not parseable XML** — shell-escape residue (`'\''` sequences from heredoc authoring) inside the `set-payload` attribute meant the file as committed could never have deployed. Replaced with `&apos;`; the file now passes xmllint end to end.

- **AWS Lambda: total send failure returned 200, permanently discarding the events.** On ingest failure the handler `console.error`'d and returned 200, which told CloudWatch Logs "success" and defeated its built-in async at-least-once retry — a recoverable ingest blip became permanent silent loss. The handler now **throws** when any batch fails after in-handler retries, so CloudWatch redelivers the identical log payload. This is dedup-safe by construction: every idempotency key derives purely from log data (`requestId || logEvent.id`; MCP: `tenant:requestId:toolName:logEventTimestamp`), so a redelivery rebuilds byte-identical keys and the ingest layer dedups — including batches that already succeeded. In-handler retry count (3) and the success path are unchanged.
- **AWS Lambda: `index.handler` was not exported.** `module.exports = { parseAccessLog, detectMcpToolCall }` (the test-export line) replaced the export object and silently dropped `exports.handler` — a deployment per `template.yaml` (`Handler: index.handler`) would have failed every invocation with "index.handler is undefined or not exported". The test exports are now additive (`exports.parseAccessLog = …`).

### Added

- **Apigee: bounded metering redelivery in PostClientFlow.** Two conditional retry `ServiceCallout` steps (`AforoMeteringSendEventRetry1/2`) + a failure-log step (`AforoMeteringLogDeliveryFailure`), each gated on the previous attempt's failure signals (`servicecallout.<policy>.failed` for transport errors and 5xx; explicit 429 status check — non-429 4xx is a permanent rejection, never retried). All three ServiceCallouts set `success.codes` to `1xx,2xx,3xx,4xx` to make that gating exact: Apigee's default success.codes (`1xx,2xx,3xx`) marks EVERY 4xx as `.failed=true`, which would have made the retry steps re-send permanently rejected events (caught in the post-ship self-review). Every attempt re-sends the SAME frozen `aforo.eventPayload` variable (byte-identical key → dedup-safe). The shared flow runs in PostClientFlow, so the client response is already sent before the primary send, let alone the retries — zero API latency added. Exhaustion sets `aforo.meteringDeliveryFailed=true` and prints to the trace session. Apigee has no wait/sleep policy, so retries are immediate sequential attempts.
- **MuleSoft: bounded redelivery around the async ingest send.** The `http:request` in `template.xml` is now wrapped in `<until-successful maxRetries="2" millisBetweenRetries="1000">` (3 total attempts, 1s backoff), inside the existing `<async>` scope — off the API response path. The payload is built once before the scope, so every attempt re-sends the identical `correlationId` key. 429 removed from the response-validator's treat-as-success range (now retryable, matching the fleet posture); exhaustion is caught by the existing `on-error-continue` and WARN-logged.

- **AWS Lambda: `EventsFailedToSend` CloudWatch custom metric** (namespace `Aforo/Metering`, emitted via Embedded Metric Format — no SDK, no extra IAM). Fires on every invocation that ends in a send failure, before the throw, so failures are alarmable while CloudWatch retries are still pending.
- **AWS Lambda: OnFailure SQS destination** (`aforo-metering-failures`, 14-day retention) + `EventInvokeConfig` (2 async retries, 6h max event age) in `template.yaml`. When CloudWatch's retries also exhaust, the failed invocation record — containing the original compressed log payload — lands in the queue instead of being discarded: the terminal loss is observable (alarm on `ApproximateNumberOfMessagesVisible > 0`) and replayable. See `aws-lambda/README.md` (new) for the replay procedure.
- **Kong: drop metric.** Buffer-overflow and flush-exhaustion drops were WARN/ERR-logged but not alarmable. `record_drop()` now maintains cumulative per-reason counters in the shared dict (`aforo_dropped:buffer_overflow` / `aforo_dropped:flush_exhausted` in `lua_shared_dict aforo_buffer`) and, when Kong's bundled prometheus plugin is loaded, increments `aforo_metering_dropped_events_total{reason}` (every prometheus touch is pcall-guarded — deployments without the plugin fall back to the dict counters + logs). The existing drop log lines are retained and now carry the cumulative total. No new config, no schema change; retry counts and the happy path untouched. Handler `VERSION` → `1.2.0`. Landed in BOTH hand-synced copies (this repo + `aforo-nextgen-docker/kong/plugins/aforo-metering/`). Spec coverage in `kong/spec/handler_spec.lua`.

### Deliberately NOT added

- **Azure APIM retry — deferred (freeze-only), documented at the send site.** `send-one-way-request` is fire-and-forget with NO observable failure signal a `<retry>` condition could gate on; an unconditional retry would duplicate-send every request; and the observable `send-request` variant waits for the ingest response inside the outbound section — which runs BEFORE the client receives the API response (APIM has no post-client-response phase), adding ingest latency (up to full timeout during an outage) to every customer request. Durable delivery for APIM is a transport change (`log-to-eventhub` + forwarder) tracked in `docs/TODO.md`. The frozen key makes that future path dedup-safe when it lands.

## v2.0.2 — 2026-07-03

Rockspec packaging fix. **Use this instead of v2.0.1 for LuaRocks installs** — v2.0.1's rockspec was not installable (details below). No source-code changes since v2.0.1; the Kong plugin code is identical.

### Fixed

- **Kong: rockspec `source.url` pointed at a repo that does not exist.** The rockspec referenced `github.com/aforoai/kong-plugin-aforo-metering`, so `luarocks install` failed at the git-clone step (`Repository not found`) — v2.0.1 never actually installed. `source.url` now points at the real monorepo, `github.com/jayaforo/aforo-gateway-plugins`, at tag `v2.0.2`.
- **Kong: `build.modules` paths were not monorepo-relative.** The Kong plugin lives under the monorepo's `kong/` subdirectory, but the module source paths were bare (`handler.lua`, …). LuaRocks resolves them relative to the clone root, so they'd miss even once the clone succeeded. All four paths are now `kong/`-prefixed. Module keys are unchanged (still bare for the two helpers, to match `handler.lua`'s `require()` strings).

## v2.0.1 — 2026-07-03

Kong plugin bug-fix release (code fixes below). **Superseded by v2.0.2 for LuaRocks installs** — v2.0.1's rockspec referenced a nonexistent source repo and was not installable. The code fixes are unchanged and included in v2.0.2.

### Fixed

- **Kong: MCP request body was unreadable in the log phase.** `kong/handler.lua` called `kong.request.get_raw_body()` in the `log` phase, but Kong/OpenResty only permits it in `rewrite`/`access` — by the log phase nginx has discarded the unbuffered body, so the call raised a phase error / returned nil. The effect: MCP JSON-RPC `tools/call` detection silently never fired, and `request_size` metadata was always 0. The body is now read once in the `access` phase and stashed in `kong.ctx.shared.aforo_raw_body` for the log phase to consume — the same access→log handoff already used for W3C trace context. The read is gated on `mcp_enabled`, so non-MCP routes never force nginx to buffer (or temp-file) a request body just to size it; `request_size` falls back to the `Content-Length` header when the body isn't buffered. Regression tests added in `kong/spec/handler_spec.lua`; handler `VERSION` → `1.1.1`. The Kong copy bundled in `aforo-nextgen-docker` already handled this correctly and is unaffected.
- **Kong: rockspec shipped an unloadable plugin — helper modules were missing from `build.modules`.** `handler.lua` loads `rate-limit-enforce` and `margin-guard` via bare `require()` at file scope, but the rockspec `modules` map listed only `handler` + `schema`. A `luarocks install` therefore installed a handler that failed at plugin init with `module 'rate-limit-enforce' not found`. Added both helpers to `build.modules` under bare keys (matching the `require` strings and the deployment's `lua_package_path=/opt/kong/plugins/?.lua`). `preflight-quota.lua` + `compound-metering.lua` are standalone, unwired feature modules (not required by `handler.lua`, no `schema.lua` config) and remain intentionally unpackaged. Note: the Docker deployment (`aforo-nextgen-docker`) copies plugin files directly and is unaffected — this only impacted LuaRocks-based installs.

## v2.0.0 — 2026-04-23

**Security release** — tenant-ID IDOR fixes across 4 plugins. **BREAKING** for any deployment that was relying on `X-Customer-Id` / `X-Client-Id` / `X-Agent-Id` / `X-Tenant-Id` request headers or `?customer_id=` query params for billing attribution, rate-limit scope, or margin-guard scope.

Closes all 11 findings from the 2026-04-20 security advisory (`docs/security/2026-04-20-gateway-plugins-idor-advisory.md` in the platform monorepo).

### Severity summary

| Plugin | Severity | Findings fixed |
|---|---|---|
| MuleSoft | 2 CRITICAL + 2 HIGH | billing attribution from `X-Client-Id` header (standard + MCP), margin-guard cache-key from `x-customer-id`, preflight-quota scope-ID from `X-Customer-Id` |
| Azure APIM | 2 HIGH | margin-guard `X-Customer-Id` / `X-Tenant-Id` header reads |
| Kong | 1 HIGH + 3 MEDIUM | rate-limit `PER_CUSTOMER` reads `X-Customer-Id`, `customer_id_source: "header"` / `"query_param"` config options, cache-key poisoning in margin-guard + preflight-quota |
| Apigee | 1 MEDIUM | MCP `agentId` fallback to `X-Agent-Id` header |
| AWS Lambda | None (clean) | Documentation cleanup only — removed dead `CUSTOMER_ID_SOURCE='header'` references to prevent future re-introduction |

### What changed

**All five plugins now source tenant/customer identity EXCLUSIVELY from authenticated sources:**

1. A verified JWT claim (cryptographically validated by the plugin's JWT validation policy / filter).
2. A gateway-managed, credential-bound identity (Kong consumer, Apigee `developer.app.name`, Azure APIM `context.Subscription.Id`, API Gateway `$context.identity.apiKey`).
3. An admin-pinned configuration value (Named Value / KVM / Lambda environment variable — set by platform operators, never by end users).

**None of the five plugins will read** `X-Tenant-Id`, `X-Customer-Id`, `X-Client-Id`, `X-Agent-Id`, or `?customer_id=` from a request. Attempted spoofs are silently ignored; authenticated identity wins unconditionally.

### Per-plugin changes

#### Kong (`kong/`) — v2.0.0

- `schema.lua`: removed `"header"` and `"query_param"` from the `customer_id_source` enum. Only `"consumer"` remains.
- `handler.lua` `resolve_customer_id()`: rewritten to prefer JWT-validated claim → Kong consumer identity. Never reads request headers or query params.
- `rate-limit-enforce.lua` line 99: `PER_CUSTOMER` scope now sources customer ID from `kong.ctx.shared.aforo_jwt_claims`, not `X-Customer-Id` request header. Falls back to `key_hash` (per-key scope) when no JWT claim is available — never to an unauthenticated source.
- `margin-guard.lua` + `preflight-quota.lua`: cache keys automatically hardened because the callers now pass JWT-validated customer IDs.
- `spec/handler_spec.lua`: +5 security regression tests covering the IDOR scenarios (requires busted to run).

#### Apigee (`apigee/`) — bundled

- `sharedflowbundle/resources/jsc/aforo-metering.js` line 68: removed the `request.header.X-Agent-Id` fallback. `agentId` is sourced exclusively from the JSON-RPC payload's `params._meta.agent_id`.
- `sharedflowbundle/resources/jsc/aforo-mcp-metering.js` line 57: same fix for the MCP-only variant.
- `tests/unit-tests.cjs`: rewrote the test harness (was broken under ESM-module workspace root) and added 2 security regression tests. All 15 tests pass.

#### AWS Lambda (`aws-lambda/`) — v2.0.0

- `index.js` lines 14, 37, 87: documented that `CUSTOMER_ID_SOURCE='header'` is no longer accepted; the legacy branch was already dead code but is now explicitly called out to prevent future re-introduction.
- `template.yaml`: CloudFormation parameter `CustomerIdSource` allowed values narrowed to `[consumer]` (was `[consumer, header]`).
- `package.json`: bumped to `2.0.0`.
- All 14 existing tests still pass.

#### Azure APIM (`azure-apim/`) — bundled

- `margin-guard-policy-fragment.xml` lines 21-22: rewrote identity sourcing.
  - `mgCustomerId`: primary = JWT `customer_id` claim (from `aforo-jwt-payload` variable set by `jwt-validation-policy.xml`), fallback = `context.Subscription.Id`. Never reads `X-Customer-Id` request header.
  - `mgTenantId`: primary = JWT `tenant_id` claim, fallback = admin-pinned `aforo-tenant-id` Named Value. Never reads `X-Tenant-Id` request header.
- Documentation updated to require `jwt-validation-policy.xml` be applied before any Aforo metering / margin-guard policy.

#### MuleSoft (`mulesoft/`) — bundled

- `jwt-validation-config.yaml`: declares `providedCharacteristics: [aforo-jwt-validated]` — Anypoint API Manager capability token that downstream policies consume.
- `mule-policy.yaml`, `mcp-mule-policy.yaml`, `margin-guard-policy.yaml`, `preflight-quota-policy.yaml`: all declare `requiredCharacteristics: [aforo-jwt-validated]`. Anypoint now enforces policy ordering — metering cannot be applied to an API without JWT validation being applied first.
- `mule-policy.yaml` + `mcp-mule-policy.yaml` DataWeave transformations: `customerId` sourced from `vars.aforo.customerId` (set by JWT validation). If the authenticated identity is missing, the transformation emits an empty `events` array (fail-closed on metering — the upstream request proceeds but no billing event is written).
- `margin-guard-policy.yaml` lines 67-73: `mgCustomerId` from `vars.aforo.customerId`; `mgTenantId` prefers JWT-validated var, falls back to admin-pinned configuration.
- `preflight-quota-policy.yaml`: documentation rewritten to instruct implementers to use `vars.aforo.customerId` as the quota scope-ID.
- New `tests/policy-contract.md`: 6 black-box HTTP contract tests for fork maintainers to run.

### Upgrading from v1.x

**Before upgrading**, audit every deployment for:

1. Kong plugin configs with `customer_id_source: "header"` or `"query_param"` — change to `"consumer"` (or enable `jwt_validation_enabled`).
2. AWS Lambda deployments with `CUSTOMER_ID_SOURCE=header` environment variable — remove it.
3. Client applications that send `X-Client-Id` / `X-Customer-Id` headers for identity attribution — switch to `Authorization: Bearer <jwt>`.
4. MuleSoft API gateway configurations — apply `aforo-jwt-validation` on every API before the metering / margin-guard / quota policies. Anypoint will reject the configuration if the order is wrong.
5. Azure APIM — include `jwt-validation-policy.xml` in `<inbound>` before `margin-guard-policy-fragment.xml`.

After upgrade, verify with a forged-header smoke test:

```bash
# Request with valid JWT for customerA but spoofed X-Client-Id: customerB
curl -X GET "$GATEWAY/api/endpoint" \
  -H "Authorization: Bearer $JWT_FOR_customerA" \
  -H "X-Client-Id: customerB"
```

Expected: ingestor event attributes the usage to `customerA` (JWT-validated), not `customerB` (header spoof).

### Pre-launch note

Aforo has no deployed customers on v1.x at the time of this release (pre-launch status as of 2026-04). There is no deprecation window: v1.x is not receiving security fixes. All deployments should go directly to v2.0.0.

---

## v1.1.0 — 2026-04-16

- Lambda authorizer: RESP TCP accumulation + negative JWKS caching (commit `d00dd86`)

## v1.0.0 — 2026-04-01

- Initial release: JWT/JWKS validation across all 5 gateway plugins
- Kong rate-limit enforcement plugin (sliding-window, Redis)
