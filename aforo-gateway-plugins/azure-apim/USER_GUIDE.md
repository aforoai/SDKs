# Aforo Metering — Azure APIM Policy — User Guide

**Version:** 2.7.0 · **Updated:** 2026-12-09 · **Audience:** engineers who own an Azure API Management instance and need gateway-level metering for Aforo billing.

> These fragments have not been executed on a live APIM instance in this repository. Follow this guide on a non-production instance first and use APIM request tracing to confirm each step. `scripts/verify-on-apim.sh` automates that for the metering fragment.

## What you'll build

An APIM API that sends one usage event to Aforo after every response, without delaying the response, attributed to an Aforo customer and billed against a metric that exists in your Aforo catalog.

**Delivery.** This guide installs Event Hub delivery, the default since 2.4.0: the policy writes each event to Azure Event Hubs and a small Azure Function (`eventhub-forwarder/`) sends it to Aforo with retries, so an ingest outage, a 5xx or a 429 delays usage instead of losing it. Direct delivery (the policy posts each event itself with `send-one-way-request`, no retry, the event is lost on any ingest failure) is the opt-in; the steps marked *Event Hub* are then left out and `aforo-delivery-mode` is not set to `eventhub`. Aforo's one-click deploy installs direct delivery today.

There are two ways to configure the settings. Pick one.

| | A. Context variables | B. Named Values + `aforo-context` |
|---|---|---|
| Settings live in | `set-variable` lines in your policy (or the `aforo-metering-config` fragment Aforo's one-click deploy creates) | APIM Named Values |
| Customer | the APIM user Aforo provisioned (`aforo-<customer id>`), else the APIM subscription id, or `aforo-customer-id` | verified JWT `customer_id` claim, else the APIM user Aforo provisioned, else a subscription-to-customer map |
| Fragments | `aforo-metering` | `aforo-context` + `aforo-metering` |
| Use it when | the keys were provisioned from Aforo (it creates the `aforo-<customer id>` users), your subscriptions are named after Aforo customer ids, or you set the customer yourself | callers present Aforo JWTs, or subscription ids differ from Aforo customer ids; this is what release 2.1.0 installed |

## Prerequisites

- An Azure API Management instance and an API you can edit policies on.
- Permission to create Named Values and policy fragments.
- An Aforo API key with scope `usage:ingest`. The tenant comes from the key.
- *Event Hub*: rights to create an Event Hubs namespace, a storage account, a Function app and two role assignments in the APIM instance's resource group (Owner, or Contributor plus User Access Administrator), and the instance's system-assigned managed identity turned on.
- The metrics you bill against registered in the Aforo catalog (at least your default metric, e.g. `api_calls`).

## Step 1 — Create the Named Values

```bash
RG="<resource-group>"; APIM="<apim-instance>"
nv() { az apim nv create -g "$RG" --service-name "$APIM" --named-value-id "$1" --display-name "$1" --value "$2" ${3:+--secret true}; }

nv aforo-endpoint "https://api.aforo.ai/v1/ingest/batch"
nv aforo-api-key "sk_live_..." secret
nv aforo-mcp-enabled "false"
nv aforo-mcp-product-id "none"
```

Path B only — `aforo-context` references these five (the first four plus `aforo-mcp-enabled` above). All must exist; use `none` to leave one empty. Values must not contain `"` or `\`.

```bash
nv aforo-default-metric "api_calls"
nv aforo-metric-mappings "PREFIX|/sms/v1/send|sms_sent;EXACT|/otp/v1/verify|otp_verified"   # or none
nv aforo-subscription-customer-map "acme-prod=cust_123;globex=cust_456"                       # or none
nv aforo-product-type "API"
```

For JWT identity add these (and `aforo-api-key`, above):

```bash
nv aforo-openid-config-url "https://org.aforo.ai/.well-known/openid-configuration"   # discovery document, not the JWKS
nv aforo-jwt-issuer "https://auth.aforo.ai"
nv aforo-jwt-audience "https://api.aforo.ai"   # the aud of Aforo tokens; any other aud, or none, gets 401
nv aforo-org-service-url "https://org.aforo.ai"
nv aforo-tenant-id "<your Aforo tenant id>"   # a token for any other tenant gets 401 TENANT_MISMATCH
```

`aforo-openid-config-url` replaced `aforo-jwks-uri` in 2.4.0: `validate-jwt` needs the discovery document, which names the keys (`jwks_uri`), and finds no keys in a bare JWKS URL.

## Step 1b — *Event Hub*: deploy the forwarder

Follow `eventhub-forwarder/README.md`, "Install", steps 1 to 3: turn on the instance's managed identity, deploy `eventhub-forwarder/deploy/aforo-eventhub-forwarder.json` into the instance's resource group (Event Hubs namespace and hub, the APIM logger `aforo-metering-logger`, the Function app, both role assignments), and publish the forwarder code. A first deployment can stop on the logger while a new role assignment takes effect; run it again after a few minutes.

## Step 2 — Import the fragments

Upload each file **from its `<fragment>` line on**, with format `rawxml`. The expressions contain raw `"` and `<`, which format `xml` rejects.

```bash
SUB="$(az account show --query id -o tsv)"
frag() { # id file
  awk 'f || /^<fragment>/ { f = 1; print }' "$2" > /tmp/aforo-frag.xml
  jq -n --rawfile v /tmp/aforo-frag.xml '{properties: {format: "rawxml", value: $v}}' > /tmp/aforo-frag.json
  az rest --method PUT --body @/tmp/aforo-frag.json --headers Content-Type=application/json \
    --url "https://management.azure.com/subscriptions/$SUB/resourceGroups/$RG/providers/Microsoft.ApiManagement/service/$APIM/policyFragments/$1?api-version=2022-08-01"
}

frag aforo-metering outbound-policy.xml
frag aforo-metering-eventhub eventhub-delivery-policy-fragment.xml   # Event Hub; needs the logger from step 1b
frag aforo-context context-policy-fragment.xml          # path B
frag aforo-jwt-validation jwt-validation-policy.xml     # optional
```

In the portal: **APIs → Policy fragments → Create**, paste from `<fragment>` on.

## Step 3 — Wire the fragments into the API policy

Path A:

```xml
<policies>
    <inbound>
        <base />
        <set-variable name="aforo-delivery-mode" value="eventhub" />   <!-- Event Hub; "direct" for direct delivery -->
    </inbound>
    <backend><base /></backend>
    <outbound>
        <base />
        <set-variable name="aforo-default-metric" value="api_calls" />
        <set-variable name="aforo-metric-mappings" value="PREFIX|/sms/v1/send|sms_sent" />
        <include-fragment fragment-id="aforo-metering" />
        <include-fragment fragment-id="aforo-metering-eventhub" />    <!-- Event Hub -->
    </outbound>
    <on-error><base /></on-error>
</policies>
```

Path B:

```xml
<policies>
    <inbound>
        <base />
        <set-variable name="aforo-delivery-mode" value="eventhub" />   <!-- Event Hub; "direct" for direct delivery -->
        <include-fragment fragment-id="aforo-jwt-validation" />   <!-- optional; before aforo-context -->
        <include-fragment fragment-id="aforo-context" />
    </inbound>
    <backend><base /></backend>
    <outbound>
        <base />
        <include-fragment fragment-id="aforo-metering" />
        <include-fragment fragment-id="aforo-metering-eventhub" />    <!-- Event Hub -->
    </outbound>
    <on-error><base /></on-error>
</policies>
```

**Product type (2.6.0).** Set `aforo-product-type` before the include for each product that is not a plain API: in the APIM product's policy (it covers every API of the product) or in the API's. `API` is the default.

| Product | Add before the include | The upstream may send (response headers) |
|---|---|---|
| Agentic API | `<set-variable name="aforo-product-type" value="AGENTIC_API" />` | `X-Aforo-Trace-Id`: the goal this call belongs to. Without it each request is its own goal. |
| AI agent | `<set-variable name="aforo-product-type" value="AI_AGENT" />` and, optionally, `<set-variable name="aforo-agent-id" value="support-bot" />` (at most 36 characters; default: the APIM API id) | `X-Aforo-Agent-Id`, `X-Aforo-Session-Id`. Without a session header each request is its own session. |
| MCP server | `<set-variable name="aforo-product-type" value="MCP_SERVER" />` and `aforo-default-metric` = the product's tool-call metric | `X-Aforo-Agent-Id` (default: the customer), `X-Aforo-Session-Id` or MCP's own `Mcp-Session-Id`. Only `tools/call` is metered. Path A: capture the body in inbound (the `aforo-mcp-body` line in the README); path B: `aforo-context` captures it. |

Rename a header with `aforo-agent-id-header`, `aforo-session-id-header` or `aforo-trace-id-header`, or set one to `none` to ignore it. These come from the upstream's response, never from the client: a client cannot choose which agent, session or goal it is billed to.

A fragment holds statements only, so where it runs is decided by where you include it. The `aforo-delivery-mode` line and the `aforo-metering-eventhub` include go together: with the first and not the second, nothing is sent.

## Step 4 — Send a request and check the event

```bash
curl "https://<apim-instance>.azure-api.net/sms/v1/send" -X POST \
  -H "Ocp-Apim-Subscription-Key: <subscription-key>"
```

In Aforo, confirm one event with the expected `customerId`, `metricName = sms_sent`, `productType = API`, `executionStatus = SUCCESS` and `idempotencyKey` = the APIM request id. *Event Hub*: the APIM trace shows `log-to-eventhub` and no `send-one-way-request`, and the Function's logs show `aforo-forwarder: accepted=1`. Direct: the outbound `send-one-way-request` carries `X-API-Key` and no `Authorization` or `X-Tenant-Id` header.

Then the negative cases:

- `curl -X OPTIONS …` → no event (trace: `Not metered: OPTIONS preflight`).
- A call that returns 401, 403 or 429, or a call to `/health` → no event (default exclusions).
- Path B: a subscription that is not in `aforo-subscription-customer-map`, without an Aforo JWT → no event (trace: `Not metered: no Aforo customer`).
- `-H "X-Customer-Id: someone-else"` → ignored; attribution does not change.
- `-H "traceparent: 00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01"` on an `API` product → still `productType = API`, no `traceId`.
- An `AI_AGENT` product whose upstream sends `X-Aforo-Agent-Id` longer than 36 characters → no event (trace: `Not metered: the upstream sent X-Aforo-Agent-Id with an unusable value`).
- `tools/list` on an `MCP_SERVER` product → no event (trace: `an MCP_SERVER product meters tools/call only`).

## Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| Policy save fails: named value not found | A referenced Named Value doesn't exist. | `aforo-metering` needs four, `aforo-context` five, `aforo-jwt-validation` six (2.3.0 adds `aforo-api-key` and `aforo-tenant-id`, 2.5.0 adds `aforo-jwt-audience`), `aforo-margin-guard` one (`aforo-api-key`). Create the missing one (`none` for empty). |
| Fragment upload fails with an XML parse error | Uploaded with format `xml`. | Use `rawxml`. |
| No events at all | No customer resolves. | Path A: the request needs an APIM subscription, or set `aforo-customer-id`. Path B: check the JWT `customer_id` claim or add the subscription id to the map. |
| The trace shows the send, Aforo shows nothing | The ingestor rejected the event: unknown metric, unknown customer, or a key without `usage:ingest`. `send-one-way-request` discards the response. | Set `aforo-default-metric` to a catalog metric; check the customer exists. |
| 401 `TENANT_MISMATCH` | The token's `tenant_id` claim is missing or is not `aforo-tenant-id`. | Set `aforo-tenant-id` to your Aforo tenant id; tokens for another tenant are refused on purpose. |
| 401 on every request after adding JWT validation | `aforo-openid-config-url` is a bare JWKS URL (`openid-config` needs a discovery document), organization-service does not serve `/.well-known/openid-configuration` yet, `aforo-jwt-issuer` is not the tokens' `iss`, or `aforo-jwt-audience` is not their `aud`. | `curl -s https://org.aforo.ai/.well-known/openid-configuration` must return JSON with `"issuer": "https://auth.aforo.ai"`. See the README, "What this does not cover". |
| Fragment `aforo-metering-eventhub` is refused: logger not found | The forwarder template (step 1b) has not created `aforo-metering-logger`. | Deploy it, then import the fragment. |
| *Event Hub*: no events in Aforo, the hub has messages | The Function is not running, cannot read the hub, or its `AFORO_API_KEY` is wrong. | Check the Function's logs; see `eventhub-forwarder/README.md`, "Troubleshooting". |
| MCP requests metered as standard API | `aforo-mcp-enabled` is not `true` and the product type is not `MCP_SERVER`, or the request body was not captured in inbound. | Set `aforo-product-type` to `MCP_SERVER`; include `aforo-context`, or add the `aforo-mcp-body` line from the README. |
| `AI_AGENT`, `AGENTIC_API` or MCP calls missing | The APIM trace (source `aforo-metering`) says why: an unusable upstream header, no agent id, or a customer id over 36 characters as the MCP agent. | Fix the upstream header, set `aforo-agent-id`, or shorten the API id. |
| Calls that used to be `AGENTIC_API` now arrive as `API` (2.6.0) | A client's `traceparent` no longer makes a call `AGENTIC_API`. | Set `aforo-product-type` to `AGENTIC_API` on that product. |

## What this guide does NOT cover

- APIM provisioning and networking (reachability of the ingestor, org-service and pricing-service from APIM).
- A run on Azure. Neither delivery mode has run on a live APIM instance in this repository; the forwarder is tested against a mock ingestor.
- Fetching metric mappings from the catalog automatically.
- The optional preflight, margin-guard and compound fragments: see the README, "Optional fragments", and the CHANGELOG for the lines a 2.1.0 install needs.
- LLM token billing with `aforo-compound-metering` (2.8.0, off by default): see the README, "LLM token usage". Streamed LLM answers are not read by APIM. Only answers with their provider's markers (for example `"object": "chat.completion"`) are billed as tokens. For a self-hosted or OpenAI-compatible backend, the token event is keyed by the APIM request id, not the response id, because some of these servers reuse ids and Aforo would drop the later call as a duplicate; if your backend gives every answer its own id, add its host to the context variable `aforo-compound-llm-trusted-hosts`.
