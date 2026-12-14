# aforo-metering-lambda — User Guide

**Version:** 2.10.0 · **Updated:** 2026-12-11 · **Audience:** engineers running AWS API Gateway who want API usage metered into Aforo from CloudWatch access logs.

## What you'll build

A Lambda subscribed to your API Gateway access-log group. Each batch of log entries is parsed into Aforo usage events and POSTed to the ingestor. Because it runs off the log stream, the request path is untouched. By the end you'll see events land in Aforo with method, path, status, and latency.

## Prerequisites

- AWS API Gateway with **access logging enabled** on the stage, emitting **JSON** entries to a CloudWatch log group. Access logging needs the account-level CloudWatch Logs role (API Gateway → Settings → *CloudWatch log role ARN*, policy `AmazonAPIGatewayPushToCloudWatchLogs`); set it once per account and region.
- AWS SAM CLI authenticated to the target account/region.
- An Aforo API key with scope `usage:ingest` (the tenant is derived from the key — there is no tenant id setting). Events go to `https://api.aforo.ai/v1/ingest/batch` (override `AforoEndpoint`).
- Node.js 24 runtime is set in the template (`nodejs24.x`, since 2.5.0; `nodejs20.x` is deprecated and AWS blocks creating functions on it from 2027-02-01).
- A verified customer identity on every route you want metered: an **Aforo authorizer** (see [AUTHORIZER.md](AUTHORIZER.md)): `key-authorizer.js`, which checks the customer's Aforo key (`sk_live_…`, issued when they subscribe) with Aforo, or `authorizer.js`, which verifies an Aforo JWT (set `AFORO_TENANT_ID` to your workspace id; tokens of any other workspace are denied). Or IAM authorization, where the IAM caller is the customer. Routes with none are not metered.
- The metric(s) you will bill against already registered in the Aforo catalog (at minimum the `DefaultMetric`, `api_calls` by default). The ingestor rejects an event whose metric is not registered — that event, not the whole batch — and the Lambda logs it and counts it in `EventsRejected`.

## Step 1 — Enable JSON access logging on your API stage

Set your stage's access-log format to JSON with at least these fields:

```json
{"requestId":"$context.requestId","httpMethod":"$context.httpMethod","resourcePath":"$context.resourcePath","status":"$context.status","responseLatency":"$context.responseLatency","responseLength":"$context.responseLength","stage":"$context.stage","customerId":"$context.authorizer.customerId","keyId":"$context.authorizer.keyId","subscriptionId":"$context.authorizer.subscriptionId","caller":"$context.identity.caller"}
```

> ⚠ `customerId` must come from `$context.authorizer.customerId` — the value an Aforo authorizer derives from the customer's key or JWT. Do **not** log `$context.identity.apiKey`: it is the API key itself (a secret), not an Aforo customer id, and this Lambda does not read it. `caller` is used only for IAM-authorized routes, when `customerId` is missing. Entries with neither (value missing or `-`) are skipped and counted in the Lambda log as `no customerId`.

> ⚠ Metric mappings match the logged path. With this format that is `resourcePath`, the resource template (for example `/v1/users/{id}`). To match concrete paths instead, log `"path":"$context.path"` **and remove `resourcePath`**: the function reads `resourcePath` first and uses `path` only when `resourcePath` is absent.

## Step 2 — Deploy the function from source

Store the Aforo API key in AWS Secrets Manager first. The function reads it from there (once per container, refreshed every 5 minutes); it is never put in an environment variable.

```bash
aws secretsmanager create-secret \
  --name aforo/metering/api-key \
  --secret-string "$AFORO_API_KEY"
# Copy the "ARN" from the output.
```

```bash
git clone https://github.com/aforoai/SDKs.git
cd SDKs/aforo-gateway-plugins/aws-lambda

sam build
sam deploy --guided \
  --capabilities CAPABILITY_IAM \
  --parameter-overrides \
    AforoEndpoint=https://api.aforo.ai/v1/ingest/batch \
    AforoApiKeySecretArn="$AFORO_API_KEY_SECRET_ARN" \
    DefaultMetric=api_calls \
    MetricMappings='[{"matchType":"PREFIX","value":"/v1/sms","metricName":"sms_sent"}]' \
    ApiGatewayLogGroupName=/aws/apigateway/aforo-access-logs
```

`--guided` walks you through stack name, region, and saves an `samconfig.toml` so later deploys are just `sam deploy`.

> ⚠ Set `ApiGatewayLogGroupName` to the **exact** log group your stage writes to. The template creates a `SubscriptionFilter` on that group that forwards only lines containing `customerId`, `caller` or `aforoUsage` (`AccessLogFilterPattern`); if it points at the wrong group, the Lambda never fires.

## Step 3 — Confirm the subscription filter

The template wires the `lambda:InvokeFunction` permission and the subscription filter for you. Verify:

```bash
aws logs describe-subscription-filters \
  --log-group-name /aws/apigateway/aforo-access-logs
```

You should see `aforo-metering-filter` pointing at the `aforo-metering` function ARN.

## Step 4 — Send a request through your API

```bash
curl -H "Authorization: Bearer $AFORO_ISSUED_JWT" \
  "https://$API_ID.execute-api.$REGION.amazonaws.com/$STAGE/anything"
```

API Gateway writes the access-log entry, CloudWatch batches it, and invokes the Lambda. There's a short delay (log flush + subscription delivery) — expect seconds, not instant.

## Step 5 — Verify it landed in Aforo

Tail the Lambda's own CloudWatch logs:

```bash
sam logs --name aforo-metering --tail
```

A successful run logs:

```
Processing 1 log events from /aws/apigateway/aforo-access-logs
Sent 1/1 events to Aforo
```

A skipped/filtered run logs `No usage events after filtering` plus a `Skipped: {...}` breakdown (e.g. `OPTIONS`, `no customerId`, `excluded path`). A permanently rejected batch logs:

```
Aforo rejected the batch with 400 — dropping N event(s). Response: {...}
```

and a batch that still fails transiently after retries fails the invocation (so Lambda redelivers it; idempotency keys are stable, so nothing is billed twice):

```
Batch of N event(s) not delivered (transient failure or Lambda deadline) — the invocation will be redelivered
```

Then confirm the event under the matching customer + metric (`api_calls` unless a mapping matched) in your Aforo usage view.

## Step 6 (optional) — MCP tool-invocation metering

Set `MCP_ENABLED=true` on the function. For POST entries whose logged `requestBody` is JSON-RPC `2.0` with `method: "tools/call"`, the event's metric is the first matching `METRIC_MAPPINGS` rule, else `MCP_METRIC`, else `DEFAULT_METRIC` (up to 2.3.0 it was always `mcp_server.tool_invocations`; set `MCP_METRIC` to that to keep it), carrying `toolName`, `agentId`, and `executionStatus` (from the HTTP status, same table as every other event), with `productType: "MCP_SERVER"` when both `toolName` and `agentId` are known (otherwise it keeps `PRODUCT_TYPE`, default `API`, which every other event carries).

```bash
aws lambda update-function-configuration \
  --function-name aforo-metering \
  --environment "Variables={AFORO_ENDPOINT=https://api.aforo.ai/v1/ingest/batch,AFORO_API_KEY_SECRET_ARN=$AFORO_API_KEY_SECRET_ARN,DEFAULT_METRIC=api_calls,MCP_ENABLED=true}"
```

> ⚠ MCP detection needs the request body in the access log (`requestBody`). API Gateway does not log bodies, so in practice use the metering proxy below, which sees the body itself.
> ⚠ `agentId` is never taken from the request: not from a header (removed in 2.0.0) and, since 2.9.0, not from `params._meta.agent_id` either. Without a verified agent the event keeps `PRODUCT_TYPE`; use the metering proxy, where the agent comes from the credential, the upstream, `AGENT_ID` or the API.

## AI Agent and MCP Server (metering proxy)

An access log cannot see a request body or the upstream's response, so it cannot tell which MCP tool was called or how many tokens an agent used. For `AI_AGENT` and `MCP_SERVER` products, put `metering-proxy.js` between API Gateway and your upstream:

```
agent / MCP client ── Bearer <JWT> ──► API Gateway ── aforo-key-authorizer (JWT verified)
                                            │
                                            ▼ Lambda proxy integration (AWS_PROXY)
                                   aforo-metering-proxy ──► your upstream (UPSTREAM_URL or UPSTREAM_FUNCTION)
                                            │ one {"aforoUsage":1,...} line per call
                                            ▼ subscription filter "aforoUsage"
                                      aforo-metering ──► Aforo ingestor
```

### 1. Client credentials

The customer exchanges its client credentials for a 15-minute RS256 JWT and sends it on every call:

```bash
TOKEN=$(curl -s -X POST https://org.aforo.ai/oauth/token \
  -d grant_type=client_credentials -d client_id=$CLIENT_ID -d client_secret=$CLIENT_SECRET | jq -r .access_token)
curl -H "Authorization: Bearer $TOKEN" https://<api>/prod/v1/messages -d '{...}'
```

Deploy `key-authorizer.js` with `AFORO_TENANT_ID` set to your tenant id (see [AUTHORIZER.md](AUTHORIZER.md#client-credential-jwts-ai-agent-and-mcp-server-customers)). Its context carries `customerId`, `keyId`, `subscriptionId`, `agentId` (the token's `agent_id` claim). That `agentId` is the only agent id `AI_AGENT` billing trusts; client headers such as `X-Agent-Id` are never used. An agent may also send its client secret as the bearer value (2.9.0): it is checked with Aforo like a customer key, and Aforo's answer names the agent.

Set `AforoProductId` (`AFORO_PRODUCT_ID`) to the Aforo product the API sells (2.9.0). Without it, any live key of your customers opens the API, including a key bought for another of your products. See [AUTHORIZER.md](AUTHORIZER.md#one-product-per-api-aforo_product_id-290).

### 2. The proxy integration

With SAM, set `UpstreamUrl` (or `UpstreamFunction`) and `DeployKeyAuthorizer=true`, `AuthorizerTenantId=<tenant id>`, plus `AforoTenantKeySecretArn=<secret ARN>` to accept `sk_live_`/`sk_test_` customer keys (store the tenant key with `aws secretsmanager create-secret` first; without it the authorizer accepts JWTs only). The stack creates `aforo-metering-proxy`, its log group `/aws/lambda/aforo-metering-proxy`, and a subscription filter from that log group to `aforo-metering`. Then on your REST API, set each metered method (or `ANY /{proxy+}`) to:

- Authorization: `CUSTOM`, the `aforo-key-authorizer` authorizer. Pass `AuthorizerRestApiId=<REST API id>` and the stack creates it (2.7.0): `REQUEST`, identity sources `method.request.header.Authorization,context.httpMethod,context.path`, result TTL 60 s (`AuthorizerResultTtlSeconds`, at most 60). Creating it yourself: use those settings, or a `TOKEN` authorizer with TTL 0; a `TOKEN` authorizer with a TTL above 0 answers 403 on the second route a client calls (see [AUTHORIZER.md](AUTHORIZER.md#safe-defaults-270-g341)).
- Integration: Lambda proxy (`AWS_PROXY`) to `aforo-metering-proxy`.

| Variable (proxy) | Default | |
|---|---|---|
| `UPSTREAM_URL` | — | HTTP(S) base URL. The request path (`event.path`) and query are appended; method, headers and body are forwarded. |
| `UPSTREAM_FUNCTION` | — | Lambda name/ARN, used when `UPSTREAM_URL` is empty. Invoked synchronously with the API Gateway proxy event; must return a proxy response (`statusCode`, `headers`, `body`, `isBase64Encoded`). |
| `UPSTREAM_TIMEOUT_MS` | `25000` | No answer in time → `504` to the client, metered `TIMEOUT`; any other upstream failure → `502`, metered `ERROR`. Either way the record has `upstreamFailed` and no `AI_AGENT` session is counted for the call. A Lambda upstream that AWS will not run because its concurrency is used up (`TooManyRequestsException`) → `503` with `Retry-After: 1`, **not billed** (the upstream never ran); the proxy logs the AWS reason. |
| `UPSTREAM_FORWARD_AUTH` | `false` | `true` forwards the client's `Authorization` header. By default it is removed: it is an Aforo credential. |

The upstream receives `X-Aforo-Customer-Id` and `X-Aforo-Agent-Id` from the authorizer context; any `X-Aforo-*` header the client sent is removed first. The response (status, headers, body, `isBase64Encoded`) goes back to the client unchanged. Binary responses are returned base64-encoded, so add their media types to the API's `binaryMediaTypes`.

Do not also subscribe an access log of the same stage to `aforo-metering`: both carry the same `requestId`, so the ingestor would keep whichever arrived first.

### The Aforo limit: 429 when the customer's limit is used up (2.9.0)

The proxy can refuse a call before your upstream sees it, as the Kong plugin's pre-flight check does. Deploy with `PreflightQuotaEnabled=true`:

```bash
sam deploy --parameter-overrides \
  AforoApiKeySecretArn="$AFORO_API_KEY_SECRET_ARN" \
  UpstreamUrl="$UPSTREAM_URL" \
  DeployKeyAuthorizer=true AuthorizerTenantId="$AFORO_TENANT_ID" AforoTenantKeySecretArn="$AFORO_TENANT_KEY_SECRET_ARN" \
  DefaultMetric="$CALL_METRIC" \
  PreflightQuotaEnabled=true
```

For every call with a customer, the proxy asks Aforo (`POST /api/v1/quota/check`, with the metering key from `AforoApiKeySecretArn`) about each metric the call will be billed to: `DefaultMetric` or the matching `MetricMappings` rule, the tool-call metric for an MCP `tools/call`, and also `TokenMetric` for an `AI_AGENT` call. On `DENY` the client gets:

```
HTTP/1.1 429
Retry-After: 30
{"message":"<Aforo's reason>","retryAfter":30}
```

and your upstream is not called. `initialize`, `tools/list` and other JSON-RPC requests without a `tools/call` are never refused. The answer is cached per customer and metric (`ALLOW` for `PreflightQuotaCacheTtlMs`, `DENY` until its `Retry-After`). Under a hard limit on a call count, one check holds a batch of calls (`PreflightQuotaBatch`, default 10) and serves at most the calls Aforo held, so the limit holds exactly even when many containers run at once.

When Aforo cannot answer within `PreflightQuotaTimeoutMs` (default 1000 ms), the call goes through (`PreflightQuotaFailOpen=true`), except for a customer Aforo last reported as prepaid, who gets `503` (`PreflightQuotaPrepaidFailClosed=true`). After `PreflightQuotaBreakerThreshold` failures in a row the proxy stops asking for `PreflightQuotaBreakerCooldownS`. The full table is in the [README](README.md#metering-proxy-the-aforo-limit-429-290).

To see it work: give the customer a plan whose limit is small (a hard limit), call until it is used up, and the next call answers `429`. The proxy's log record for that call has `"status":429,"refused":"quota"`; it is not billed.

### 3. The metering function

| Variable (aforo-metering) | |
|---|---|
| `PRODUCT_TYPE` | `AI_AGENT` for agent products, `AGENTIC_API` for agentic ones, `MCP_SERVER` for MCP servers. MCP tool calls become `MCP_SERVER` automatically when both `toolName` and `agentId` are known. One stack has one type: deploy one stack per type with its own `InstanceName`. |
| `AGENT_ID` | The agent when neither the credential nor the upstream names one (default: the API's `apiId`). |
| `DEFAULT_METRIC` / `METRIC_MAPPINGS` | The per-call metric (quantity 1). |
| `MCP_METRIC` | Metric for MCP tool calls no mapping names (default `DEFAULT_METRIC`). |
| `TOKEN_METRIC` | `AI_AGENT`: metric of the token event (default `Tokens Consumed`; empty turns it off). |

Per record, `aforo-metering` emits:

- **The agent** (`AI_AGENT`, `MCP_SERVER`): the credential's `agent_id` (authorizer) → the upstream's `x-aforo-agent-id` → `AGENT_ID` → the API's `apiId`. Never anything the client sent.
- **AI_AGENT**: one call event (`sessionId` = the upstream's session header else `requestId`, `traceId` = a hash of customer + agent + session, `sessionBoundary: SESSION_END` when signalled, key `<requestId>`), plus, when the record has tokens, a token event: `metricName` = `TOKEN_METRIC`, `quantity` = input + output tokens (or the upstream's `x-aforo-quantity` when no split is reported), `model` and `provider` (the ingestor's own fields), `metadata.input_tokens / output_tokens / model_name / model_provider`, key `<requestId>:tokens`. With `SessionMetric` set (2.9.0), each call also sends a **session event**: `metricName` = `SESSION_METRIC`, `quantity` 1, key `session:<traceId>`. Every call of a conversation sends the same key, so Aforo keeps the first and drops the rest: the unit counts **conversations, not calls**. Set `DefaultMetric` to the same name to send no separate per-call event. Never put a session unit (e.g. `Agent Sessions`) on `DefaultMetric` alone: every call would be billed as a session. A conversation is the upstream's `x-aforo-session-id`; without it, each call is one. `SESSION_END` rides on the token event (or on the separate call event); with `DefaultMetric` = `SessionMetric` and no token event it is not sent. The quota check asks about the session unit with `estimatedQuantity: 0`, so a hard limit on sessions counts conversations; at the limit no new conversation starts, and an open one cannot continue either.
- **AGENTIC_API**: one event per call; `traceId` (the goal Aforo groups calls into) = the upstream's `x-aforo-trace-id`, else the request id. The client's `traceparent` is never the goal.
- **MCP**: one event per `tools/call` (a JSON-RPC batch gives several), key `<requestId>:mcp:<index>`, `toolName`, `agentId` as above, `sessionId` = the upstream's `x-aforo-session-id`, else the `Mcp-Session-Id` it answered with (hashed to 64 characters when longer), else none. The client's own `Mcp-Session-Id` request header is never used: Aforo bills MCP session time per session, and a client could rotate it.
- The upstream's `x-aforo-quantity` is the quantity of an `API` / `AGENTIC_API` call event.
- A call the proxy refused (`429`, Aforo limit) is never billed.

### Usage record format

One line of JSON per call on the proxy's stdout (no Lambda prefix; a prefixed line is also accepted):

```json
{"aforoUsage":1,"requestId":"c0ffee-…","httpMethod":"POST","resourcePath":"/{proxy+}","path":"/v1/messages",
 "status":200,"responseLatency":412,"responseLength":1834,"stage":"prod",
 "customerId":"cust_1","keyId":"key_1","subscriptionId":"sub_1","agentId":"agent_7",
 "apiId":"a1b2c3d4e5","requestHeaders":{"traceparent":"00-…-01"},
 "sessionId":"conv-42","sessionBoundary":"SESSION_END","traceId":"campaign-9","quantity":3,
 "mcp":[{"toolName":"search","agentId":"agent_7"}],
 "tokens":{"input":250,"output":60,"model":"claude-sonnet-4-6","provider":"anthropic"}}
```

`customerId`, `keyId`, `subscriptionId`, `agentId` come only from `event.requestContext.authorizer`; `apiId` from `event.requestContext`. `sessionId`, `traceId`, `upstreamAgentId` and `quantity` come only from the upstream's response headers. `requestHeaders` holds only `traceparent`, `tracestate`, `x-trace-id`, `x-request-id`, `x-session-id` (lower-cased), for correlation; none of them is billing identity. `sessionId`, `sessionBoundary`, `traceId`, `upstreamAgentId`, `quantity`, `mcp`, `tokens` appear only when known. With `LLM_USAGE_ENABLED` (2.10.0) an LLM answer adds `llm` instead of `tokens`: `{"api","provider","model","responseId","correlationId","responseIdTrusted","stream","serviceTier","tokens":{"INPUT":…,"OUTPUT":…,"CACHE_READ":…,"CACHE_WRITE":…,"REASONING":…}}` (types above zero only), plus `"estimated":{"reason","types"}` when a count is an estimate. Counts and ids only. Request and response bodies and the `Authorization` header are never logged; a body that cannot be parsed changes nothing for the client.

### Upstream contract

To bill tokens, the upstream reports usage in either form (headers win):

- Response headers `x-aforo-input-tokens`, `x-aforo-output-tokens`, and optionally `x-aforo-model`, `x-aforo-model-provider`; or
- A JSON response body with `usage.input_tokens` / `usage.output_tokens` (Anthropic shape) or `usage.prompt_tokens` / `usage.completion_tokens` (OpenAI shape), and `model`; or a streamed (`text/event-stream`) answer with Anthropic's `message_start` / `message_delta` usage, or OpenAI's usage chunk (`stream_options: {"include_usage": true}`). Bodies over 1 MB and compressed bodies are not inspected. The provider is `x-aforo-model-provider`, else the model's family (`nova` → amazon, `claude` → anthropic, `gpt` → openai, …), else the body's shape.

The upstream reports everything else with the **same response headers as for the Kong plugin** (names configurable, `Upstream*Header` parameters), so one backend is billed the same behind Kong and AWS:

| Response header | Meaning |
|---|---|
| `x-aforo-session-id` | The `AI_AGENT` session this call belongs to. Without it, each call is its own session. The client's `x-session-id` is not used (2.9.0). For an MCP tool call, the session; without it, the upstream's `Mcp-Session-Id` response header. |
| `x-aforo-trace-id` | The `AGENTIC_API` goal this call belongs to (e.g. a campaign id). Without it, each call is its own goal. |
| `x-aforo-agent-id` | The agent, when the caller's credential names none. |
| `x-aforo-quantity` | The units of this call; for `AI_AGENT`, its tokens when `x-aforo-input-tokens` / `-output-tokens` are not sent. |

`x-aforo-session-end: true` on the response, or `x-session-end: true` on the request, marks the call as `SESSION_END`.

MCP: send JSON-RPC 2.0 `tools/call` requests (single or batch) as the POST body; `params.name` is the tool.

**LLM token usage (2.10.0, off by default).** With `LlmUsageEnabled` `true` (and `LlmUsagePaths` naming the LLM routes, e.g. `/v1/,/v1beta/`), the proxy reads OpenAI Chat Completions and Responses, Anthropic Messages and Gemini answers itself, streamed or not, including cached, cache-write and reasoning tokens, and `aforo-metering` sends them as one compound event per answer in place of the `TOKEN_METRIC` event. The `x-aforo-cache-read-tokens`, `x-aforo-cache-write-tokens` and `x-aforo-reasoning-tokens` headers join the two above. A stream that ends without its usage report (OpenAI without `include_usage`, a provider error, the proxy's timeout) is billed with an estimate marked `tokens_estimated`. Only real LLM answers are read: an answer without its provider's markers (for example `"object": "chat.completion"`) sends no token event. The event is keyed by the provider's response id only when `UpstreamUrl` points at a provider's own host (`api.openai.com`, `*.openai.azure.com`, `api.anthropic.com`, the Gemini and Vertex AI hosts); for a self-hosted or OpenAI-compatible server it is keyed by the API Gateway request id, because some of them reuse ids and Aforo would drop the later call as a duplicate. If your server gives every answer its own id and you want the proxy and an SDK wrapper metering the same answer to count once, add its host to `LlmTrustedResponseIdHosts`. Mapping, settings and limits: README, "Metering proxy: LLM token usage".

## Configuration reference

Full env-var / SAM-parameter table is in [README.md](README.md#configuration). You must set `AforoApiKeySecretArn` (`AforoEndpoint` defaults to `https://api.aforo.ai/v1/ingest/batch`), and make sure `DefaultMetric` (and every `MetricMappings` metric) exists in your catalog.

## Troubleshooting

| Symptom | Cause | Fix |
|---------|-------|-----|
| Lambda never invokes | Subscription filter on the wrong log group, or access logging disabled | Enable JSON access logging on the stage; confirm `ApiGatewayLogGroupName` matches and the filter exists (`aws logs describe-subscription-filters`). |
| `No usage events after filtering` every run | All entries hit the exclude list, or the parser couldn't read them | Check the access-log format is JSON; confirm the calls aren't `/health`-style paths or a status in `EXCLUDE_STATUS_CODES` (default `401,403,429`). |
| `Skipped: {"no customerId":N}` | Access-log format lacks `customerId`, or the route is not behind the Aforo authorizer. After upgrading from a pre-2.1.0 build: the format still relies on `apiKey`, which is no longer read | Add `"customerId":"$context.authorizer.customerId"` to the format (Step 1) and attach the authorizer; for IAM routes log `"caller":"$context.identity.caller"`. |
| `Aforo rejected the batch with 401` | Wrong key in the secret, or something added an `Authorization` header | The key is sent only as `X-API-Key`; check the secret's value and that the key has scope `usage:ingest`. |
| `could not read AFORO_API_KEY_SECRET_ARN from Secrets Manager: … AccessDeniedException` | The function's role cannot read the secret, or a customer-managed KMS key is not passed | Deploy with the template (it grants `secretsmanager:GetSecretValue` on that ARN), and pass `SecretsKmsKeyArn` when the secret uses your own KMS key. |
| `could not read … from Secrets Manager` on every invocation for a few seconds after a first failure | After a failed first read the function fails fast for 5 s (doubling to 60 s) rather than calling Secrets Manager each time | Fix the permission or the endpoint; the next attempt after the backoff picks it up. |
| `authorizer.js` denies every call with `TENANT_NOT_CONFIGURED`, or `TENANT_MISMATCH` in the log | `AFORO_TENANT_ID` is unset, or the token was issued for another Aforo workspace | Set `AFORO_TENANT_ID` to your workspace id; tokens must be issued for that workspace. |
| `Parameter 'AforoApiKeySecretArn' must match pattern` | A partial ARN (without the six-character suffix Secrets Manager adds) | Use the full ARN from `aws secretsmanager describe-secret --secret-id <name> --query ARN`. Since 2.5.1 the template refuses a partial ARN: the IAM grant is for that exact ARN, so the function could never read the secret. |
| Batches rejected with 401 / 403 after a key rotation | The function reread the secret once and the ingestor still refused the key | The invocation fails and Lambda redelivers; fix the secret (an active key with `usage:ingest`). Nothing is dropped (2.5.1). The secret is reread at most once a minute per container, so a fixed secret is picked up within a minute (2.5.2). |
| `Parameters: [AforoApiKeySecretArn] must have values` or the `NoPlaintextAforoKeys` rule fails | Upgrading a stack deployed before 2.4.0 | Create the secret and redeploy with `AforoApiKeySecretArn=<arn> AforoApiKey=''` (CHANGELOG 2.4.0, "Upgrade"). |
| `Aforo rejected the batch with 400` | A malformed batch | The response body in the log names the field. The batch is dropped, not retried. |
| `Aforo accepted the batch but rejected N event(s)` | An unregistered metric name, or a `customerId` that is not an Aforo customer | Register the metric / fix `METRIC_MAPPINGS` / `DEFAULT_METRIC`; check the JWT's `customer_id` claim. The log line lists each rejected event's reason. |
| Events named `GET /v1/...` are rejected | `METRIC_NAME_PATTERN` is set (Aforo's one-click deploy sets it from the connection's metric pattern) | Clear it and use `METRIC_MAPPINGS` + `DEFAULT_METRIC`. |
| A status you expected is missing | It is in `EXCLUDE_STATUS_CODES` | Set the list you want, or `none` to meter every status. |
| `... not delivered (transient failure or Lambda deadline)` | Ingestor unreachable, 5xx/408/429 for the whole retry window | The invocation fails and Lambda retries it twice; after that the record is in the failure queue for 14 days (`aforo-metering-failures` from SAM, `aforo-metering-<id>-failures` from the one-click install; its alarm fires) — replay it as shown in the README. |
| `MCP_ENABLED=true` but no MCP events | Request body not present in the access log | API Gateway doesn't log bodies; use the metering proxy (AI Agent and MCP Server section). |
| `Skipped: {"productType AI_AGENT missing agentId …":N}` | No agent from any trusted source | An access-log line (not a proxy record) without an authorizer `agentId`: route `AI_AGENT` calls through the metering proxy, or set `AGENT_ID`. Client headers are never used as the agent id. |
| Proxy calls answered but no events | Proxy log group not subscribed, or the subscription filter pattern is a JSON pattern | The SAM stack subscribes `/aws/lambda/aforo-metering-proxy` (`…-proxy-<InstanceName>` with an `InstanceName`) with the term pattern `"aforoUsage"`; check `aws logs describe-subscription-filters`. |
| An MCP client logs an error on `GET /mcp` (its stream for server messages) | API Gateway REST APIs buffer responses, so a long-lived SSE stream cannot pass through | Have the MCP server answer `GET` with `405 Method Not Allowed`; the official MCP SDK clients then go on without it, and every `POST` (tools, answers) works. Server-initiated messages need an API that streams (HTTP API to an ALB, or Kong). |
| Margin-guard env vars set but nothing blocks | This Lambda is async and informational for margin guard | Deploy the Lambda Authorizer (`AUTHORIZER.md`) for real-time enforcement; the metering function can't block live calls. |

## What this guide does NOT cover

- **The Lambda Authorizer** (`authorizer.js` + `AUTHORIZER.md` in this folder) — that's the real-time JWT validation + L2/L3 enforcement path, deployed separately as an API Gateway authorizer. This guide covers metering only.
- **Access-log format design** beyond the minimum fields — your full `$context` format is your stage configuration.
- **Delivery past the retry window.** 3 in-invocation attempts, then Lambda's async retry, then the SQS failure queue (14 days) with an alarm, from the SAM template or Aforo's one-click deploy. Alarms and replay are in the README.
- **Live verification of the failure paths.** The 2.3.0 changelog records one live production run on 2026-10-16 of the happy path (REST stage → `key-authorizer.js` → access log → this function → ingestor). Retries, the async-retry window and the failure queue have not been exercised on a real stage; see the README's "What this doesn't cover".
