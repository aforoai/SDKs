# Aforo Metering — Azure API Management Policy

Policy fragments that send one usage event to Aforo after each API response, for the four Aforo product types: API, AGENTIC_API, AI_AGENT and MCP_SERVER (`tools/call` invocations). Optional fragments add JWT validation, a pre-flight quota check, margin guard and compound metering.

**Version:** 2.8.0 · Apache-2.0 · [Changelog](CHANGELOG.md) · [User guide](USER_GUIDE.md)

2.2.0 merges two lines of work: the working repository (APIM-valid fragments, `executionStatus`, exclusions, frozen idempotency keys) and public release 2.1.0 (verified customer identity, metric mappings, `productType`). An install made from either one keeps working; see [CHANGELOG.md](CHANGELOG.md) for the two cases that need a line added.

> None of this has run on a live APIM instance in this repository. `node azure-apim/tests/policy.test.cjs` checks format and runs the decision expressions against a mock; only `scripts/verify-on-apim.sh` on a real instance proves APIM accepts the files.

## Files

| File | Fragment id | Include in | Needed |
|---|---|---|---|
| `outbound-policy.xml` | `aforo-metering` | outbound | Yes. The only metering body; org-service's one-click deploy uploads this exact file. |
| `context-policy-fragment.xml` | `aforo-context` | inbound, after `aforo-jwt-validation` | Optional. Fills the settings of `aforo-metering` from Named Values, resolves the customer from a verified JWT or a subscription map, captures the MCP request body. Installs made from 2.1.0 already include it. |
| `jwt-validation-policy.xml` | `aforo-jwt-validation` | inbound, first | Optional. |
| `preflight-quota-policy-fragment.xml` | `aforo-preflight` | inbound | Optional. |
| `margin-guard-policy-fragment.xml` | `aforo-margin-guard` | inbound | Optional. |
| `compound-metering-policy-fragment.xml` | `aforo-compound-metering` | outbound | Optional. |
| `eventhub-delivery-policy-fragment.xml` | `aforo-metering-eventhub` | outbound, after `aforo-metering` (and `aforo-compound-metering`) | Yes in the default install (Event Hub delivery, 2.4.0); not with direct delivery. Needs the APIM logger `aforo-metering-logger`. |
| `eventhub-forwarder/` | — | Azure Function | Yes in the default install. Reads the hub and sends to the ingestor. |

`policy-fragment.xml` (an older body registered under the same id `aforo-metering`; it sends no `executionStatus`) and `mcp-policy-fragment.xml` (a fragment that included another fragment, which APIM does not allow) are removed. If you imported `policy-fragment.xml`, replace it with `outbound-policy.xml`.

## Named Values

`aforo-metering` references four. All four must exist — APIM refuses to save a policy that references a missing Named Value.

| Named Value | Description |
|---|---|
| `aforo-endpoint` | `https://api.aforo.ai/v1/ingest/batch` |
| `aforo-api-key` | Aforo API key, scope `usage:ingest`. Mark it Secret. Sent as `X-API-Key`; the tenant comes from the key. |
| `aforo-mcp-enabled` | `true` to detect MCP `tools/call` requests, otherwise `false` |
| `aforo-mcp-product-id` | Aforo product ID for the MCP server; `none` when MCP detection is off |

`aforo-tenant-id` is no longer referenced by `aforo-metering` and no `X-Tenant-Id` header goes to the ingestor. Since 2.3.0 `aforo-jwt-validation` requires it (see below); the other fragments do not read it.

## Install

There are two delivery modes. **Event Hub delivery is the default install** (since 2.4.0, G348): the policy writes each event to Azure Event Hubs and the forwarder Function in `eventhub-forwarder/` sends it to the ingestor with retries, so an ingest outage, a 5xx or a 429 delays usage instead of losing it. **Direct delivery** is the opt-in: one fragment and no Azure resources besides APIM, but the policy posts each event with `send-one-way-request`, which has no retry and discards the answer, so an event is lost whenever the ingestor is unreachable or answers 5xx or 429. Choose direct only when that loss is acceptable.

The policy files decide the mode from the context variable `aforo-delivery-mode`: `eventhub` for Event Hub delivery, anything else (or not set) for direct. An install made before 2.4.0 sets nothing and keeps sending directly.

> Event Hub delivery has run end to end on the Azure Functions runtime and the Event Hubs emulator, but not on Azure itself yet (see "What this does not cover"). Try it on a non-production instance first.

### Event Hub delivery (default)

1. Create the four Named Values above. `aforo-metering` references `aforo-endpoint` even in this mode, so all four must exist.
2. Deploy the Event Hub namespace, the hub, the APIM logger `aforo-metering-logger` and the forwarder Function, and publish the forwarder code: `eventhub-forwarder/README.md`, "Install", steps 1 to 3.
3. Create two policy fragments, each from the file's `<fragment>` line on (the comment block above that line is documentation and is not uploaded), format `rawxml`:
   - `aforo-metering` from `outbound-policy.xml`;
   - `aforo-metering-eventhub` from `eventhub-delivery-policy-fragment.xml`. APIM refuses to save it until the logger from step 2 exists.

   Portal: **APIs → Policy fragments → Create**, paste, save. REST: `PUT .../policyFragments/<id>?api-version=2022-08-01` with `{"properties": {"format": "rawxml", "value": "<fragment>..."}}`. The format must be `rawxml`: the policy expressions contain raw `"`, `<` and `&&`, which the default `xml` format rejects. This applies to every file here (2.1.0 shipped entity-escaped files for `--format xml`; these are not).
4. Set the mode and include both fragments in your API's (or the global) policy:

```xml
<inbound>
    <base />
    <set-variable name="aforo-delivery-mode" value="eventhub" />
</inbound>
<outbound>
    <base />
    <set-variable name="aforo-default-metric" value="api_calls" />
    <include-fragment fragment-id="aforo-metering" />
    <include-fragment fragment-id="aforo-metering-eventhub" />
</outbound>
```

   The two lines go together. With `aforo-delivery-mode` set to `eventhub` and no `aforo-metering-eventhub` include, `aforo-metering` sends nothing and nothing writes to the hub.
5. Call an API, then look for `aforo-forwarder: accepted=1` in the Function's logs.

### Direct delivery (opt-in)

1. Create the four Named Values.
2. Create the policy fragment `aforo-metering` from `outbound-policy.xml`, as in step 3 above.
3. Include it in the outbound section, and leave `aforo-delivery-mode` unset (or set it to `direct` to make the choice visible):

```xml
<outbound>
    <base />
    <set-variable name="aforo-delivery-mode" value="direct" />
    <set-variable name="aforo-default-metric" value="api_calls" />
    <include-fragment fragment-id="aforo-metering" />
</outbound>
```

### Aforo's one-click deploy

Integrations → Azure APIM → metering uploads `outbound-policy.xml` as `aforo-metering`, adds a second fragment, `aforo-metering-config`, that carries the settings below, and includes both in the global outbound policy. It never creates the Event Hub, the logger or the forwarder Function. Which delivery it installs depends on the instance:

- **The logger `aforo-metering-logger` exists** (type `azureEventHub`, created by `eventhub-forwarder/deploy/aforo-eventhub-forwarder.json`): **Event Hub delivery.** It also uploads `aforo-metering-eventhub`, sets `aforo-delivery-mode` = `eventhub` in `aforo-metering-config`, and includes the fragments in the order settings, metering, Event Hub. If that fragment or the global policy can't be saved, it stays on direct delivery instead of a mode that sends nothing.
- **No such logger:** direct delivery. A redeploy after the logger is gone takes the Event Hub include out again.

The one-click deploy sets no product type, so every event is `API` until the product type and the per-type settings (`aforo-product-type`, `aforo-default-metric`, `aforo-agent-id`, the header names) are set for each product, for example in the APIM product's policy before the include. The customer needs no setting when the keys were provisioned from Aforo (see "Customer").

So on an instance where lost usage matters, deploy the forwarder template and its code first (steps 1 to 3 of `eventhub-forwarder/README.md`), then run the one-click deploy, or redeploy it. Requires organization-service with the one-click Event Hub switch (G348, 2 December 2026); older builds always install direct delivery.

### APIM rules the files follow

| Rule | Source |
|---|---|
| A fragment holds policy statements only. It can't contain `<inbound>`, `<outbound>`, `<backend>`, `<on-error>` or `<base />`; the policy that includes it supplies the section. | [Policy fragments](https://learn.microsoft.com/azure/api-management/policy-fragments) |
| A fragment can't include another fragment. | same page |
| A fragment is at most 512 KB. The Consumption tier limits a policy document to 16 KiB, so the uploaded part of every file here stays under 16 KiB (`outbound-policy.xml`: about 15.2 KB; the test fails above 16 KiB). | same page; [gateway runtime limits](https://learn.microsoft.com/azure/api-management/api-management-gateways-overview#gateway-runtime-limits) |
| `include-fragment` works in inbound, outbound, backend and on-error, at every scope, on every gateway type. | [include-fragment](https://learn.microsoft.com/azure/api-management/include-fragment-policy) |
| `send-one-way-request` works in outbound on the classic, v2, Consumption and self-hosted gateways. | [send-one-way-request](https://learn.microsoft.com/azure/api-management/send-one-way-request-policy) |
| A Named Value is at most 4,096 characters and can't be empty; a policy that names a missing one is not saved. | [Named values](https://learn.microsoft.com/azure/api-management/api-management-howto-properties) |

Two gateway types are outside what Microsoft documents for this policy:

- **Self-hosted gateway**: "Using multiple `send-one-way-request` policies in outbound section is not supported in self-hosted gateway." The fragment has two (one for MCP calls, one for everything else; only one runs per request). Check it on your gateway before relying on it.
- **Workspace gateway**: not in the list of gateways that support `send-one-way-request`.

## Settings

`aforo-metering` reads its settings from **context variables**. Set them before the `include-fragment` (in the same section or in inbound); leave them out to keep the defaults. A value can be a literal or a Named Value reference (`value="{{my-named-value}}"`).

| Context variable | Default | What it does |
|---|---|---|
| `aforo-customer-id` | the Aforo APIM user, else the APIM subscription id | The Aforo customer billed. See "Customer". |
| `aforo-metric-mappings` | none | `KIND\|value\|metricName` rules separated by `;`. `KIND` is `EXACT`, `PREFIX` or `CONTAINS`, matched against the client-facing path (`context.Request.OriginalUrl.Path`, which includes the API URL suffix). First match wins. Example: `PREFIX\|/sms/v1/send\|sms_sent;EXACT\|/otp/v1/verify\|otp_verified`. |
| `aforo-default-metric` | `METHOD path` | Metric for requests no rule matches, for example `api_calls`. Blank or `none` keeps `METHOD path` (`GET /v1/accounts`). |
| `aforo-product-type` | `API` | `API`, `AGENTIC_API`, `AI_AGENT` or `MCP_SERVER`, trimmed and upper-cased. `none` = `API`. Set it per product (product policy) or per API. See "Product type". |
| `aforo-agent-id` | the APIM API id | `AI_AGENT`: the agent billed when the upstream sends no agent header. At most 36 characters. |
| `aforo-agent-id-header` | `X-Aforo-Agent-Id` | Upstream **response** header naming the agent of an `AI_AGENT` request or MCP tool call. `none` = don't read it. |
| `aforo-session-id-header` | `X-Aforo-Session-Id` | Upstream **response** header naming the session of an `AI_AGENT` request or MCP tool call. `none` = don't read it. |
| `aforo-trace-id-header` | `X-Aforo-Trace-Id` | Upstream **response** header naming the trace (goal) of an `AGENTIC_API` request. `none` = don't read it. |
| `aforo-mcp-body` | read in outbound | The request body captured in inbound, for MCP detection. See "MCP". |
| `aforo-exclude-status-codes` | `401,403,429` | Comma-separated HTTP status codes that are not metered. |
| `aforo-exclude-paths` | `/health,/ready,/metrics` | Comma-separated path prefixes that are not metered. |
| `aforo-status-outcomes` | — | `executionStatus` overrides, e.g. `404=VALIDATION_FAILED,429=ERROR`. Last entry for a code wins. See the repo README, "Execution status mapping". |

**Settings from Named Values (2.1.0 installs).** Include `aforo-context` in inbound. It copies these Named Values into the context variables of the same name, unless a `set-variable` already set one. All five must exist; use `none` to leave one empty. Values must not contain `"` or `\` (they are substituted into C# string literals).

| Named Value (read by `aforo-context`) | Becomes context variable |
|---|---|
| `aforo-subscription-customer-map` — `subscriptionId=customerId` pairs separated by `;` | `aforo-customer-id` (after the JWT claim, see below) |
| `aforo-product-type` | `aforo-product-type` |
| `aforo-metric-mappings` | `aforo-metric-mappings` |
| `aforo-default-metric` | `aforo-default-metric` |
| `aforo-mcp-enabled` | decides whether `aforo-mcp-body` is captured (always captured on an `MCP_SERVER` product since 2.6.0) |

APIM policy syntax has no way to read a Named Value that may not exist, so `aforo-metering` itself cannot fall back to these: it would stop saving on every instance that lacks them. That is why the bridge lives in the optional `aforo-context` fragment.

### Metric

Order: a matching rule in `aforo-metric-mappings`, then `aforo-default-metric`, then `METHOD path`. An event whose metric name is empty or longer than 255 characters is not sent (trace, severity warning).

The ingestor checks the metric **name** against your catalog and rejects an unknown one for that event. The policy cannot know the catalog, and `send-one-way-request` discards the response, so a wrong name loses the event with nothing in the APIM trace. `METHOD path` is accepted only when a catalog metric has exactly that name; set `aforo-default-metric`.

### Customer

| Install | `customerId` |
|---|---|
| `aforo-metering` alone | 1. the APIM user that owns the subscription, when its id is `aforo-` + the customer id; 2. `context.Subscription.Id`. No subscription on the request: no event. |
| You set `aforo-customer-id` yourself | That value. Empty: no event. |
| `aforo-context` included | 1. `aforo-customer-id` set before the fragment; 2. the `customer_id` claim of the JWT that `aforo-jwt-validation` verified; 3. the APIM user, as above; 4. `aforo-subscription-customer-map` looked up by subscription id. None: no event — the subscription id is **not** used as a fallback. |

**The APIM user (2.6.0).** Aforo's key provisioning (organization-service) creates one APIM user per end customer, with the id `aforo-<customer id>`, and the customer's subscriptions under it. The policy bills such a user's requests to that customer with no map and no per-customer setting. Only an id that starts with `aforo-` (case-sensitive) and has 1 to 64 characters after it counts; any other user (the built-in administrator, a developer-portal sign-up) falls through to the next step. APIM user ids are chosen by whoever creates the user through the management API or portal; self-registered developer-portal users get generated ids. Compound, pre-flight and margin guard use the same order, so they check the customer `aforo-metering` bills.

Never the subscription **key** (a credential), never a request header, never `unknown`. An id longer than 64 characters: no event. Before 2.2.0 the working-repo policy sent the literal `unknown` when a request had no subscription; that event is no longer sent.

The subscription id is only a valid `customerId` when your APIM subscriptions are named after Aforo customer ids. If they are not, use the map or set `aforo-customer-id`.

### Product type

2.6.0 follows the Kong plugin. The agent, the session and the trace are billing identity (the ingestor keys sessions, session limits, budgets and goal billing by them), so they come from the upstream's **response** headers, your settings and APIM itself, never from the client's request.

| `aforo-product-type` | What is sent |
|---|---|
| `API` (default) | `productType: API`. A client's `traceparent` no longer turns the call into `AGENTIC_API` (until 2.5.0 it did). |
| `AGENTIC_API` | `traceId` = `aforo-trace-id-header` from the upstream response (`X-Aforo-Trace-Id`), else APIM's request id: one request, one goal. The client's `traceparent` is never the trace. |
| `AI_AGENT` | `agentId` = `aforo-agent-id-header` from the upstream response (`X-Aforo-Agent-Id`), else `aforo-agent-id`, else the APIM API id (at most 36 characters). `sessionId` = `aforo-session-id-header` from the upstream response (`X-Aforo-Session-Id`), else APIM's request id. `traceId` = `sessionId`. Until 2.5.0 nothing was sent for this type. |
| `MCP_SERVER` | Only `tools/call` requests are metered; `initialize`, `tools/list`, `ping` and other protocol traffic is not. See "MCP". |
| `GRPC_API`, `GRAPHQL_API`, `WEBSOCKET_API`, `MQTT_BROKER` | Not metered: a gateway cannot supply their fields. |
| anything else | Sent as given. |

A header the upstream sends with a value that can't be used (a control character, or over 36 / 64 / 128 characters for agent / session / trace) stops the event with a trace; it never falls back to the next source, which would bill the wrong agent, session or goal. An empty header counts as absent.

### MCP

A `tools/call` is detected on an `MCP_SERVER` product, and on any product when the Named Value `aforo-mcp-enabled` is `true`. It is sent as `MCP_SERVER` (as `AI_AGENT`, with the tool name, on an `AI_AGENT` product), one event per request:

- `toolName`: `params.name`, at most 64 characters (the ingestor's column), `unknown` when absent, so leaving it out does not skip billing.
- `agentId`: `aforo-agent-id-header` from the upstream response, else the customer: at a gateway the credential is all that identifies the caller. `params._meta.agent_id` is not read (until 2.5.0 it was, and a tool call without it was not sent as `MCP_SERVER`). A customer id over 36 characters can't be the agent: no event.
- `sessionId`: `aforo-session-id-header` from the upstream response, else the `Mcp-Session-Id` the upstream answered with (hashed to `mcp-` + 22 characters when it is over 64 characters or holds a control character), else none. The request's `Mcp-Session-Id` is the client's and is not read.
- `metricName`: a matching mapping; else, on an `MCP_SERVER` product, `aforo-default-metric`; else `mcp_server.tool_invocations`.

A JSON-RPC batch (an array) is metered as one standard call, not per tool call (Kong meters each call of a batch).

Detection needs the request body. APIM may not expose it in outbound unless it was read with `preserveContent` in inbound. Either include `aforo-context` (it captures the body when `aforo-mcp-enabled` is `true` or the product type is `MCP_SERVER`), or add this to inbound:

```xml
<set-variable name="aforo-mcp-body" value="@(context.Request.Body != null ? context.Request.Body.As<string>(preserveContent: true) : "")" />
```

Without the variable, `aforo-metering` tries to read the body in outbound and meters the call as a standard API call when it cannot.

## Requests that are not metered

Checked in this order; each sends nothing and, except for exclusions, writes a trace message with source `aforo-metering`:

1. An excluded status code or path (`aforo-skip`).
2. `OPTIONS` (CORS preflight).
3. No customer.
4. A request on an `MCP_SERVER` product that is not a `tools/call`, or a configured `GRPC_API`, `GRAPHQL_API`, `WEBSOCKET_API` or `MQTT_BROKER`.
5. An agent, session or trace header the upstream sent with an unusable value; an `AI_AGENT` request with no agent (no header, no `aforo-agent-id`, and an API id over 36 characters); an MCP tool call whose agent (the customer) is over 36 characters.
6. A metric name that is empty or longer than 255 characters.

**Status codes.** With no `aforo-exclude-status-codes` variable, 401, 403 and 429 are not metered — the same default as Kong, AWS Lambda and Apigee. A value replaces the default; it does not add to it:

| `aforo-exclude-status-codes` | Not metered |
|---|---|
| not set, or blank | 401, 403, 429 |
| `404,500` | 404 and 500 only — 401, 403 and 429 are now metered |
| `none` | nothing — every status is metered |

A 401, 403 or 429 that you choose to meter carries `executionStatus: BLOCKED` unless `aforo-status-outcomes` says otherwise.

**Paths.** A request is excluded when its path equals an entry or starts with it, so `/health` also excludes `/health/live` (and `/healthz`). The check runs against the current request path, the original client-facing path and the operation's URL template, so an entry may be written with or without the API URL suffix (`/health` or `/orders-api/health`). A value replaces the default; `none` excludes nothing.

**Malformed values.** Spaces and empty entries are ignored. A status entry that isn't a whole number from 100 to 599 is ignored. A list with no valid code in it (`abc`) excludes nothing. A variable of the wrong type is read as text; the expression does not throw.

## Event

`POST` to `aforo-endpoint` with `X-API-Key` only — no `Authorization`, no `X-Tenant-Id`.

```json
{
  "events": [
    {
      "customerId": "cust_123",
      "metricName": "api_calls",
      "quantity": 1,
      "idempotencyKey": "<context.RequestId>",
      "occurredAt": "2026-10-02T10:15:42.3180000Z",
      "productType": "API",
      "endpointPath": "/v1/accounts/123",
      "httpMethod": "GET",
      "statusCode": 200,
      "responseTimeMs": 42,
      "executionStatus": "SUCCESS",
      "trace": { "traceparent": null, "tracestate": null, "xTraceId": null, "xRequestId": null },
      "metadata": { "gateway": "azure-apim", "method": "GET", "path": "/v1/accounts/123", "status": 200, "latency": 42, "subscription": "acme-prod", "operation": "get-account" }
    }
  ]
}
```

`idempotencyKey` is the APIM request id (`mcp:<request id>:<toolName>` for a tool call), computed once per request. It never contains a clock value, so a re-sent event deduplicates. An `AGENTIC_API` event adds `traceId`; an `AI_AGENT` event adds `agentId`, `sessionId` and `traceId`; a tool call adds `toolName`, `agentId`, `sessionId` when there is one, `executionDurationMs`, and `metadata: { gateway, productId }` instead of the HTTP metadata. Since 2.6.0 one body builds every type; a field with no value is left out rather than sent empty.

## Optional fragments

The three below read **context variables**, like `aforo-metering`. Release 2.1.0 read the same names as Named Values; if you installed from 2.1.0, add the `set-variable` lines from [CHANGELOG.md](CHANGELOG.md) or these fragments stay switched off. They ignore the exclusion variables.

| Fragment | Context variables |
|---|---|
| `aforo-compound-metering` | `aforo-compound-enabled` (`true`), `aforo-compound-extraction-paths`, `aforo-compound-dimension-paths`, `aforo-ingestor-url` (`https://api.aforo.ai`; direct mode only, not needed with `aforo-delivery-mode` `eventhub`). Paths are a JSON object (`{"$.usage.prompt_tokens":"input-tokens"}`) or `jsonPath=metricName` pairs separated by `;`. `correlationId` is the APIM request id. LLM token usage (2.8.0, off by default): `aforo-compound-llm` (`true`), `aforo-compound-llm-metrics`, `aforo-compound-llm-product-type`, `aforo-compound-llm-trusted-hosts`; see below. |
| `aforo-preflight` | `aforo-preflight-enabled` (`true`), `aforo-preflight-url` (`https://api.aforo.ai/api/v1/quota/check`), `aforo-preflight-fallback` (`ALLOW` or `DENY`, used when the check times out, errors or answers anything but 200). Timeout is 1 second. |
| `aforo-margin-guard` | `aforo-margin-guard-enabled` (`true`), `aforo-margin-guard-url` (pricing-service base URL). No tenant is read: pricing answers for the API key's tenant. |

All three use the same customer rule as `aforo-metering` (`aforo-customer-id`, else the subscription id, trimmed, at most 64 characters). To use the verified JWT's `customer_id`, include `aforo-context`, which sets `aforo-customer-id` from it; the JWT's `sub` is never used. Until 2.3.1 margin guard also read the JWT's `customer_id` / `sub` itself and had no length cap, so it could check a customer other than the one billed. None is sent or checked for `OPTIONS` or without a customer. Compound and preflight send `X-API-Key` from the context variable `aforo-api-key` when it exists, else from the Named Value `aforo-api-key`.

`aforo-jwt-validation` references these Named Values, which must exist:

| Named Value | Value for Aforo tokens |
|---|---|
| `aforo-openid-config-url` (2.4.0; was `aforo-jwks-uri`) | `https://org.aforo.ai/.well-known/openid-configuration` — organization-service's OpenID discovery document. `validate-jwt` reads `jwks_uri` from it, caches the keys for an hour and refetches when a token names an unknown `kid`, so a signing-key rotation needs no change in APIM. It must be a discovery document: `openid-config` does not accept a bare JWKS URL (with one it has no keys and answers 401 to every request). |
| `aforo-jwt-issuer` | `https://auth.aforo.ai`, the `iss` of Aforo tokens. It is an identifier, not the host that serves the keys; the discovery document names the same issuer. |
| `aforo-jwt-audience` (2.5.0) | `https://api.aforo.ai`, the `aud` organization-service writes into every OAuth access token (its setting `AFORO_OAUTH_TOKEN_AUDIENCE`). Exact match. A token with another `aud`, or none, gets 401 (G326). For more than one audience add `<audience>` elements to the fragment. |
| `aforo-org-service-url` | organization-service base URL reachable from APIM, for the jti revocation check (it was a hardcoded docker-compose hostname before 2.1.0). |
| `aforo-api-key`, `aforo-tenant-id` (2.3.0) | each unless the context variable of the same name is set. |

The revocation check fails open after 2 seconds unless `aforo-jti-check-fallback` is `DENY` (then 503).

Upgrading from 2.4.0: create `aforo-jwt-audience` first, then re-import `jwt-validation-policy.xml`. APIM refuses to save the new fragment while the Named Value does not exist, so the old one keeps running until you do. With a value that is not the tokens' `aud` every request gets 401, so check one token's `aud` first.

Upgrading from 2.3.x: create `aforo-openid-config-url`, re-import `jwt-validation-policy.xml`, then delete `aforo-jwks-uri`. APIM refuses to save the new fragment while `aforo-openid-config-url` does not exist, so the old one keeps running until you do. A self-hosted issuer works the same way if it serves a discovery document whose `issuer` is the tokens' `iss` and whose `jwks_uri` names its keys.

Tenant binding (2.3.0): every tenant's Aforo JWTs are signed with the same key, so the fragment also requires the token's `tenant_id` claim to equal `aforo-tenant-id`. A token without the claim, or for another tenant, gets 401 `{"error":"invalid_token","error_description":"TENANT_MISMATCH"}` (Kong's answer), and so does every token when the configured tenant is empty. The `X-Tenant-Id` sent upstream is always the configured tenant. Before 2.3.0 tenant A's token was accepted on tenant B's APIM, forwarded with `X-Tenant-Id: A`, and metered with B's key for A's customer.

### Caching and breakers (2.3.0)

The three checks that run before the backend — revocation (`aforo-jwt-validation`), pre-flight quota (`aforo-preflight`) and margin guard (`aforo-margin-guard`) — keep their answer in the APIM cache, so most requests make no outbound call, and stop calling for a while when the service does not answer. One cache entry per tenant and token (revocation; since 2.3.1 the key carries the checked tenant) or per API key and customer (pre-flight, margin guard) holds both the answer and the breaker state. The API key part is the first 22 characters of the base64 SHA-256 of the key (never the key itself): the ingestor and pricing answer for the key's tenant, so instances with different keys that share an external cache never read each other's answers.

| Fragment | Kept | Breaker | Settings (context variables) |
|---|---|---|---|
| `aforo-jwt-validation` | not revoked: 30 s; revoked: until `exp` (max 24 h) | 3 failures, then 30 s without a call | `aforo-jti-cache-seconds`, `aforo-jti-breaker-failures`, `aforo-jti-breaker-seconds`, `aforo-jti-check-fallback` (`ALLOW` default / `DENY`), `aforo-jti-check-enabled` |
| `aforo-preflight` | ALLOW / WARN: 5 s; DENY: until the ingestor's `retryAfterMs` (5 s if none, max 60 s, so a wallet top-up unblocks within a minute; as Kong 2.8.0), sent as `Retry-After` | 3 failures, then 30 s without a call | `aforo-preflight-cache-seconds`, `aforo-preflight-breaker-failures`, `aforo-preflight-breaker-seconds` |
| `aforo-margin-guard` | answer: 30 s | 3 failures, then 30 s without a call | `aforo-margin-guard-cache-seconds`, `aforo-margin-guard-breaker-failures`, `aforo-margin-guard-breaker-seconds` |

Margin guard counts only no answer, a timeout, 408, 429 and 5xx as a breaker failure. Another 4xx is pricing refusing that one request: it is allowed, traced (`aforo-margin-guard`, severity error since 2.5.0) and the failure count is reset (since 2.3.1; before, one customer id pricing refused could open the breaker for every customer of the key). While a breaker is open each fragment applies its existing no-answer rule: revocation and margin guard let the request through (revocation answers 503 with `aforo-jti-check-fallback=DENY`), pre-flight applies `aforo-preflight-fallback`. A cache time of `0` asks every time; DENY and revoked answers are always kept. A revocation therefore takes effect within `aforo-jti-cache-seconds`.

`aforo-context` caches the subscription-map lookup the same way (`aforo-customer-map-cache-seconds`, default 300; `aforo-customer-map-version` to force a refresh). Since 2.3.1 the key is `aforo:cust:<tenant>:<version>:<map hash>:<subscription id>`: the tenant is the context variable `aforo-tenant-id`, else the tenant `aforo-jwt-validation` checked, else `-` (the Named Value is not referenced, so installs without it keep saving); the map hash is the first 22 base64 characters of the SHA-256 of the map, so every edit of the map takes effect at once. The map itself is one Named Value of at most 4096 characters, about 100 subscriptions. For more, set `aforo-customer-id` with `set-variable` in each product's policy (one product policy covers every subscription to it), or issue Aforo JWTs carrying `customer_id`.

The Consumption tier has no built-in cache: configure an external Redis cache for the instance, otherwise every lookup misses and each request calls, as in 2.2.0.

### Event Hub delivery (2.3.0; the default install since 2.4.0)

`send-one-way-request` has no retry: an ingest 5xx or 429 loses that request's event. For delivery that survives an ingest outage, set `aforo-delivery-mode` to `eventhub` and include `aforo-metering-eventhub` (`eventhub-delivery-policy-fragment.xml`) after `aforo-metering` (and after `aforo-compound-metering` when you use it). The policy then writes each event to Event Hub with `log-to-eventhub`, and the forwarder Function in `eventhub-forwarder/` batches the events (up to 500 per request), retries with back-off and `Retry-After`, and moves its Event Hub checkpoint only after the ingestor accepts. Events wait in the hub (up to 7 days on the Standard tier) while the ingestor is down. Setup: `eventhub-forwarder/README.md`.

```xml
<inbound>
    <base />
    <set-variable name="aforo-delivery-mode" value="eventhub" />
</inbound>
<outbound>
    <base />
    <include-fragment fragment-id="aforo-metering" />
    <include-fragment fragment-id="aforo-metering-eventhub" />
</outbound>
```

Without `aforo-delivery-mode` (or with any value but `eventhub`), `aforo-metering` sends directly, as in 2.2.0, and needs no logger. That is direct delivery, the opt-in mode, and what Aforo's one-click deploy installs when the instance has no `aforo-metering-logger`.

### Streaming responses (2.3.0)

`aforo-compound-metering` reads the response body. It no longer does so for `text/event-stream`, `*ndjson*` / `*stream*` content types, chunked responses without a `Content-Length` that are not JSON, or bodies over `aforo-compound-max-body-bytes` (default 1 MiB); it sends nothing for them and writes a trace. Token counts of streamed LLM responses have to come from the backend or an SDK. `aforo-metering` never reads the response body.

### LLM token usage (2.8.0, off by default)

For an API in front of OpenAI, Anthropic or Google Gemini, `aforo-compound-metering` can bill tokens without extraction paths. Set the context variable `aforo-compound-llm` to `true` (with `aforo-compound-enabled` `true`) on the APIs that serve LLM answers; nothing changes where it is unset. A 2xx JSON answer is read with a built-in mapping and sent as one compound event, one measurement per token type above zero:

| API | INPUT | CACHE_READ | CACHE_WRITE | OUTPUT | REASONING |
|---|---|---|---|---|---|
| OpenAI Chat Completions | `prompt_tokens` − cached − cache write | `prompt_tokens_details.cached_tokens` | `prompt_tokens_details.cache_write_tokens` | `completion_tokens` − reasoning | `completion_tokens_details.reasoning_tokens` |
| OpenAI Responses | `input_tokens` − cached − cache write | `input_tokens_details.cached_tokens` | `input_tokens_details.cache_write_tokens` | `output_tokens` − reasoning | `output_tokens_details.reasoning_tokens` |
| Anthropic Messages | `input_tokens` | `cache_read_input_tokens` | `cache_creation_input_tokens` | `output_tokens` − thinking | `output_tokens_details.thinking_tokens` |
| Gemini `generateContent` (also its JSON-array stream) | `promptTokenCount` − `cachedContentTokenCount` + `toolUsePromptTokenCount` | `cachedContentTokenCount` | | `candidatesTokenCount` | `thoughtsTokenCount` |

The types do not overlap, so adding them never counts a token twice; the rules are the SDKs' (aforo-metering-sdks `contract/LLM-USAGE-SPEC.md`). Metric names default to Agent Input Tokens, Agent Output Tokens, Agent Cache Read Tokens, Agent Cache Write Tokens and Agent Reasoning Tokens; `aforo-compound-llm-metrics` renames them (`INPUT=LLM In;OUTPUT=LLM Out`). Create those billable units in Aforo first. `aforo-compound-llm-product-type` sets the event's `productType` (default `API`: the ingestor refuses an event without one; don't use `AI_AGENT` or `MCP_SERVER`, the token events carry no agent or session).

Only a real LLM answer is read with this mapping: one with its provider's own markers, `object` `chat.completion`, `object` `response`, `type` `message` with `role` `assistant`, or Gemini's `usageMetadata`. An answer without them (a ticketing API's `{"type":"message"}`, a Chat-shaped answer that leaves out `object`) is not billed as tokens; it still goes through `aforo-compound-extraction-paths` like any other answer. A Responses answer whose `status` is `queued` or `in_progress` (background mode; OpenAI bills it when it completes) sends no token event.

The event carries `model`, `provider` (the upstream's `x-aforo-model-provider` header, else `openai`, `anthropic` or `google`) and metadata `llm_api`, `response_id`, `stream`, `service_tier`; never prompt or answer text. `correlationId` is the version 5 UUID the SDK wrappers use for the same answer (`<provider>:<response id>`), so a response metered both here and by an SDK is billed once, when the backend host (`context.Request.Url.Host`) is a provider's own (`api.openai.com`, `*.openai.azure.com`, `*.cognitiveservices.azure.com`, `api.anthropic.com`, `generativelanguage.googleapis.com`, `aiplatform.googleapis.com`, `*-aiplatform.googleapis.com`) or is listed in `aforo-compound-llm-trusted-hosts`. For any other backend, and without a response id, it is the APIM request id; `response_id` is still sent. The reason: some OpenAI-compatible servers reuse response ids (old Ollama answered `chatcmpl-0` to `chatcmpl-998`), and keyed by such an id a later call would be dropped by the ingestor as a duplicate and not billed. `aforo-compound-llm-trusted-hosts` takes comma-separated host names, or `*` followed by a suffix (`*.example.com` matches one or more labels before `.example.com`), in any case; set it with `set-variable` like the other settings, only for a backend that gives every answer its own id. Answers with other shapes still use `aforo-compound-extraction-paths`.

Not covered: streamed answers (`text/event-stream`) are still not read, so nothing is estimated here; use the AWS metering proxy, the Kong plugin or an SDK wrapper for them. Bodies over `aforo-compound-max-body-bytes` are skipped as before. An OpenAI-compatible server that leaves out `object` is not read as an LLM answer. `aforo-compound-metering` is 16,373 of 16,384 bytes (the Consumption tier's limit), so there is no room left for more LLM logic in this fragment.

## What this does not cover

- The response body is never read by `aforo-metering`, so an MCP call that returns a JSON-RPC `error` inside a 2xx is classified from the HTTP status alone.
- In direct mode (the opt-in, and what Aforo's one-click deploy installs on an instance without `aforo-metering-logger`) there is no retry: `send-one-way-request` reports no failure. A request whose ingest call fails, or whose event the ingestor rejects (unknown metric, unknown customer), is not metered and APIM logs nothing. Retrying would mean `send-request`, which waits for the ingestor before the client gets its response. Use Event Hub delivery (above) when that matters.
- The revocation check calls org-service `GET /api/v1/public/gateway/token-status` and the margin guard calls pricing `GET /api/v1/margin-guard/quick-check`. Both are public endpoints authenticated by the Aforo API key (`X-API-Key`); each takes the tenant from the key. They need org-service and pricing builds that serve them (see the CHANGELOG 2.3.0); against older builds the checks get no answer and fail open, and the breakers keep that cheap.
- `aforo-jwt-validation` needs an organization-service build that serves `/.well-known/openid-configuration` (G349). Against an older build that URL answers 403, `validate-jwt` has no keys and every request gets 401. Check it with `curl -s https://org.aforo.ai/.well-known/openid-configuration`: the answer must be JSON with `"issuer": "https://auth.aforo.ai"` and a `jwks_uri`.
- Event Hub delivery has not run on Azure itself. The forwarder ran in the Azure Functions runtime image (Node 22) against the Event Hubs emulator and the mock ingestor, including an ingest outage with the Function killed in the middle (CHANGELOG 2.5.0). Not covered: the ARM template (checked by reading), managed identity and role assignments, and APIM's `log-to-eventhub`. The template runs the Function on Linux Consumption with Node 22, the last Node version that plan gets (supported until 30 April 2027; the plan itself retires on 30 September 2028): [supported languages](https://learn.microsoft.com/azure/azure-functions/supported-languages), [Consumption plan](https://learn.microsoft.com/azure/azure-functions/consumption-plan). Moving the template to Flex Consumption is open.
- 2.7.0's expressions ran against the mock only (`tests/policy.test.cjs`); 2.6.0 ran on a live APIM on 8 December 2026 (`scripts/verify-on-apim.sh`, 15 of 15).
- The quantity comes from the upstream's `X-Aforo-Quantity` response header (2.7.0; `aforo-quantity-header` names another, `none` turns it off), else 1. An MCP tool call is always 1.
- An MCP tool answer is read only when it is JSON (not `text/event-stream`) and under 1,000,000 bytes; otherwise the HTTP status decides its outcome.
- A JSON-RPC batch is one standard call, not one event per tool call.
- Metric mappings are not fetched from the catalog. Keep `aforo-metric-mappings` in step with it by hand or by automation.
- Self-hosted and workspace gateways (see the rules table above).

## Tests

```bash
node azure-apim/tests/policy.test.cjs
node azure-arm-templates/tests/deny-policy.test.cjs
cd azure-apim/eventhub-forwarder && npm test   # needs aforo-metering-sdks/mock-ingestor (AFORO_MOCK_INGESTOR)
```

There is no local APIM runtime. The test checks every `.xml` file is well formed and follows the fragment rules (no section element, no nested fragment, no XML entity inside an expression, no `//` comment inside an attribute expression, uploaded part under 16 KiB), runs the decision expressions from the shipped files against a mock `context` (exclusions, outcome table, customer, metric mappings, MCP detection, product type, the agent, session and trace of each type, and the `aforo-context` resolution), and locks the send gates, the Named Values each file references and the idempotency keys.

It does not prove APIM accepts the files. Only an APIM instance can; the script below does that for `aforo-metering`.

## Check on a real APIM instance

`scripts/verify-on-apim.sh` uploads the policy to an instance, sends test calls and tells you what the ingest endpoint should have received. It needs the Azure CLI (`az login` done), `jq` and `curl`.

| | |
|---|---|
| `RESOURCE_GROUP`, `APIM_NAME` | A **throwaway** APIM instance. The script stops if the instance already has `aforo-*` Named Values or fragments. |
| `INGEST_URL` | A throwaway HTTPS endpoint that records request bodies (a request-bin URL). It stands in for the Aforo ingestor. |

```bash
RESOURCE_GROUP=my-rg APIM_NAME=my-apim INGEST_URL=https://webhook.site/<id> \
  azure-apim/scripts/verify-on-apim.sh run
```

What it does:

1. Creates the four Named Values (`aforo-endpoint` = `INGEST_URL`, MCP detection on).
2. Uploads `outbound-policy.xml` as fragment `aforo-metering` and a small `aforo-metering-config` fragment that sets `aforo-customer-id`, `aforo-default-metric`, one metric mapping and a 404 override — the same two fragments, format and API version as Aforo's one-click deploy.
3. Creates an API `aforo-verify-…` in front of `https://httpbin.org` (no subscription key) and includes both fragments in its outbound section. If APIM rejects the policy, the script stops here with APIM's error.
4. Sends fifteen calls and prints the table below. The test-only header `x-verify-type` sets `aforo-product-type` for one call, and httpbin's `/response-headers?H=v` stands in for an upstream that names the trace, agent or session.
5. Deletes the API, the fragments and the Named Values, also when a step fails.

| Call | Event at `INGEST_URL` | `executionStatus` | `productType` | `metricName` |
|---|---|---|---|---|
| `GET /status/200` | yes | `SUCCESS` | `API` | `verify_calls` |
| `GET /status/401` | no (excluded status) | | | |
| `GET /status/404` | yes | `VALIDATION_FAILED` (override) | `API` | `verify_calls` |
| `GET /status/429` | no (excluded status) | | | |
| `GET /status/500` | yes | `ERROR` | `API` | `verify_errors` (mapping) |
| `GET /health` | no (excluded path) | | | |
| `OPTIONS /status/200` | no | | | |
| `POST /anything` with a `tools/call` body (naming `_meta.agent_id: verify-agent`) | yes | `SUCCESS` | `MCP_SERVER`, `toolName: search_docs`, `agentId: verify-customer` (the customer, not the body's agent) | `mcp_server.tool_invocations` |
| `GET /status/200` with `traceparent` | yes | `SUCCESS` | `API`, no `traceId` | `verify_calls` |
| `GET /status/200`, `AGENTIC_API` | yes | `SUCCESS` | `AGENTIC_API`, `traceId` = the request id | `verify_calls` |
| `GET /response-headers?X-Aforo-Trace-Id=verify-goal`, `AGENTIC_API` | yes | `SUCCESS` | `AGENTIC_API`, `traceId: verify-goal` | `verify_calls` |
| `GET /response-headers?X-Aforo-Agent-Id=verify-agent&X-Aforo-Session-Id=verify-session`, `AI_AGENT` | yes | `SUCCESS` | `AI_AGENT`, `agentId: verify-agent`, `sessionId` = `traceId` = `verify-session` | `verify_calls` |
| `GET /status/200`, `AI_AGENT` | yes | `SUCCESS` | `AI_AGENT`, `agentId` = the API id, `sessionId` = `traceId` = the request id | `verify_calls` |
| `POST /anything` with a `tools/call` body, `MCP_SERVER` | yes | `SUCCESS` | `MCP_SERVER`, `agentId: verify-customer` | `verify_calls` (the product's default metric) |
| `POST /anything` with a `tools/list` body, `MCP_SERVER` | no (protocol traffic) | | | |

Every event carries `customerId: verify-customer`. The MCP call is the one that shows whether your gateway lets the outbound section read the request body: the script does not include `aforo-context`.

Each call carries `x-request-id: <run id>-<call>`, which arrives as `trace.xRequestId`. To compare automatically, save the captured bodies (a JSON array, or one document per line) and run:

```bash
azure-apim/scripts/verify-on-apim.sh check captured.json <run id>
```

Other inputs: `API_ID` (use an existing API; its policy is saved and restored; its backend must answer `/status/{code}`, `GET /response-headers?H=v` and `POST /anything`, as httpbin does), `SUBSCRIPTION_KEY`, `BACKEND_URL`, `KEEP=1` (no cleanup), `DRY_RUN=1` (print the management calls, make none).

**Which tier.** Policy fragments, `include-fragment` and `send-one-way-request` are available in every tier ([policy fragments](https://learn.microsoft.com/azure/api-management/policy-fragments), "All API Management tiers"). Use **Consumption**: it has no hourly charge, is billed per call (the run makes fewer than 20), is ready minutes after creation, and has the strictest policy size limit (16 KiB), so a pass there covers the other tiers for size. A Developer instance also works but is billed by the hour from creation and takes 30 minutes or more to activate. Current prices: [API Management pricing](https://azure.microsoft.com/pricing/details/api-management/).

```bash
az apim create --name <globally-unique-name> --resource-group <rg> \
  --publisher-name Aforo --publisher-email you@example.com \
  --sku-name Consumption --location eastus
# ... run the script ...
az apim delete --name <name> --resource-group <rg> --yes
```

The script run itself takes about three minutes. Not covered: the self-hosted and workspace gateways, and MCP servers that APIM exposes through its own MCP feature (the test sends a plain HTTP `POST`).

## W3C Trace Context

The policy captures these headers from inbound requests, for correlation only (`event.trace`). Since 2.6.0 none of them decides the product type or the trace an `AGENTIC_API` call is billed to:
- `traceparent` — W3C trace parent header
- `tracestate` — W3C trace state header
- `x-trace-id` — Legacy trace ID header
- `x-request-id` — Legacy request ID header

Absent headers are emitted as `null` (no synthetic values).

## Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| No events at all | No customer: the request has no APIM subscription, `aforo-customer-id` is empty, or (with `aforo-context`) the subscription's user is not an Aforo user, the subscription is not in the map and there is no JWT claim. | Check the APIM trace for `Not metered: no Aforo customer`. Provision the key from Aforo (it creates the `aforo-<customer id>` user), add the subscription to the map, or set `aforo-customer-id`. |
| `AI_AGENT`, `AGENTIC_API` or MCP calls missing | The trace says why: `Not metered: the upstream sent X-Aforo-... with an unusable value`, `no agent id`, or `the agent id (the customer) is over 36 characters`. | Fix the upstream header, set `aforo-agent-id`, or shorten the API id. |
| An `MCP_SERVER` product meters nothing | Only `tools/call` is metered, and the body must be readable. | Check the trace for `an MCP_SERVER product meters tools/call only`; capture the body in inbound (see "MCP"). |
| The trace shows the send, Aforo shows nothing | The ingestor rejected the event: unknown metric name, unknown customer, or a key without `usage:ingest`. | Set `aforo-default-metric` to a catalog metric; check the customer id exists in Aforo. |
| MCP calls are metered as standard API calls | `aforo-mcp-enabled` is not `true`, or the outbound section cannot read the request body. | Capture the body in inbound (see "MCP"). |
| API calls arrive as `API`, not `AGENTIC_API` (after upgrading to 2.6.0) | A client's `traceparent` no longer makes a call `AGENTIC_API`. | Set `aforo-product-type` to `AGENTIC_API` on the agentic product. |
| 401/403/429 calls do not appear in usage | They are excluded by default. | Set `aforo-exclude-status-codes` to `none`, or to a list without those codes. |
| Health checks are still metered | No entry is a prefix of the path, or a custom `aforo-exclude-paths` replaced the default. | Add the path; include `/health` again if you set your own list. |
| A setting has no effect | The `set-variable` is after the `include-fragment`, or in a policy scope that runs later. | Move it above the include. |
| Compound, preflight or margin guard stopped after upgrading from 2.1.0 | They read context variables now. | Add the `set-variable` lines from the CHANGELOG. |
| APIM rejects the policy with "named value not found" | A referenced Named Value is missing. | `aforo-metering`: the four above. `aforo-context`: its five. `aforo-jwt-validation`: its six (`aforo-jwt-audience` since 2.5.0; `aforo-openid-config-url` since 2.4.0, no longer `aforo-jwks-uri`). |
| APIM rejects `aforo-metering-eventhub`: logger not found | `aforo-metering-logger` does not exist yet. | Deploy the forwarder template first (`eventhub-forwarder/README.md`). |
| Event Hub delivery: no messages in the hub | `aforo-delivery-mode` is not `eventhub`, or `aforo-metering-eventhub` is not included after `aforo-metering`. | Add both lines (Install, step 4). |
| 401 on every request with `aforo-jwt-validation` | `aforo-openid-config-url` is a bare JWKS URL, organization-service does not serve the discovery document yet, `aforo-jwt-issuer` is not the tokens' `iss`, or `aforo-jwt-audience` is not their `aud`. | Use `https://org.aforo.ai/.well-known/openid-configuration`, `https://auth.aforo.ai` and `https://api.aforo.ai`; see "What this does not cover". |
| APIM rejects a fragment with an XML parse error | It was uploaded with format `xml`. | Use format `rawxml`, or paste it in the portal's fragment editor. |
| APIM rejects the fragment with an error about `outbound` or a section element | A copy from before 2026-10-01 wrapped the statements in `<outbound>`. | Upload the current file, from the `<fragment>` line on. |
| Every call bills at full weight on an OUTCOME_BASED plan | The removed `policy-fragment.xml` is still installed. | Re-import `outbound-policy.xml` under fragment id `aforo-metering`. |
