# aforo-metering

Track API usage events from any Python service and let Aforo handle buffering, batching, and retry — plus drop-in middleware for FastAPI, Django, and Flask that meters every request without touching your handlers.

**Version:** 2.2.0 · Apache-2.0 · [Changelog](CHANGELOG.md) · [User guide](USER_GUIDE.md)

## Install

```bash
pip install aforo-metering
# framework extras (pick what you use):
pip install "aforo-metering[fastapi]"
pip install "aforo-metering[django]"
pip install "aforo-metering[flask]"
```

**Install `2.0.0` or later.** `1.0.0` on PyPI was built from an older copy of this code and lacks the fixes listed in the changelog.

To work on the SDK itself, clone the repo and install this package in editable mode:

```bash
git clone https://github.com/aforoai/SDKs.git
cd SDKs/aforo-metering-sdks/python          # the folder holding pyproject.toml
pip install -e .
# with a framework extra:
pip install -e ".[fastapi]"
```

The only hard dependency is `httpx>=0.25`. Framework packages (`fastapi`/`starlette`, `django`, `flask`) are pulled in by the matching extra — they're not required for the bare client.

## Quickstart

Best when you control the call site and want to emit one event per billable action. `track()` puts the event on a bounded queue and returns: it never sends and never starts a thread. One background thread per client sends batches of up to 500 events. If the ingestor is down, batches stay queued (same idempotency keys) and are retried after a pause, so an outage costs nothing unless the queue fills up.

```python
import os
from aforo import AforoClient

client = AforoClient(api_key=os.environ["AFORO_API_KEY"], product_type="API")

client.track(
    customer_id="cust_1",      # who is billed
    metric_name="api_calls",   # what you're metering
    quantity=1,
)

# Per-event productType override + optional top-level ingest fields:
client.track(customer_id="cust_1", metric_name="agent_runs", product_type="AI_AGENT",
             extra_fields={"agentId": "agent_7", "sessionId": "sess_42"})

# Ask the sender to send now and wait for it (while the ingestor is down this is one attempt; the events stay queued):
result = client.flush()        # FlushResult(sent=..., failed=...)

# Stop and flush for at most shutdown_timeout seconds. Runs at interpreter exit
# (atexit) too. Safe across fork(): a gunicorn --preload worker gets its own sender.
client.shutdown()
```

Events POST to `https://api.aforo.ai/v1/ingest/batch` with `X-API-Key: <api_key>`. The client appends `/v1/ingest/batch` to `base_url`, so set `base_url` to the host only. `base_url` must be `https://`; plain `http://` is accepted only for `localhost` / `127.0.0.1` / `::1`, or with `allow_insecure_http=True`. The API key never appears in `repr()`, logs or `on_drop` payloads.

> Tenant scope comes from the API key — there is no `tenant_id` argument on this SDK. `customer_id` is the entity you bill within that tenant. Never feed `customer_id` from a client-settable request header you don't trust.

## Configuration

Pass these as keyword args to `AforoClient(...)`, or build an `AforoOptions` and pass `options=`.

| Option | Type | Default | What it does |
|---|---|---|---|
| `api_key` | `str` | — (required) | Aforo API key, sent as `X-API-Key` on every batch. Surrounding whitespace (a trailing newline from a secret file) is stripped; a key that still contains whitespace, control or non-ASCII characters raises `ValueError`. |
| `base_url` | `str` | `https://api.aforo.ai` | Ingestor host. `/v1/ingest/batch` is appended automatically. |
| `product_type` | `str` | `"API"` | Top-level `productType` on every event (`API`, `AGENTIC_API`, `AI_AGENT`, `MCP_SERVER`, `GRPC_API`, `GRAPHQL_API`, `WEBSOCKET_API`, `MQTT_BROKER`); required by the production ingestor. Trimmed + upper-cased; override per event with `track(product_type=...)`. |
| `flush_count` | `int` | `500` | Events per request, and the queue size that wakes the sender early (clamped to 1..1000, the ingestor's limit). A batch whose JSON body would exceed 4 MiB is split. |
| `flush_interval` | `float` | `5.0` | Seconds between background timer flushes. |
| `max_queue_size` | `int` | `10000` | Queue capacity. On overflow the **oldest** event is dropped (reason `overflow`). |
| `max_retries` | `int` | `3` | Retries on network errors, timeouts, 5xx, 408 and 429 before the batch is requeued. |
| `retry_base_s` | `float` | `0.5` | Full-jitter backoff: retry `n` waits `random(0, min(30, retry_base_s * 2**n))` seconds. |
| `timeout` | `float` | `10.0` | Total deadline per HTTP request, in seconds. |
| `shutdown_timeout` | `float` | `5.0` | `shutdown()` flushes for at most this long; what is still queued is dropped with reason `shutdown`. |
| `allow_insecure_http` | `bool` | `False` | Allow a plain `http://` `base_url` on a host other than localhost. |
| `heartbeat_interval` | `float` | `30.0` | Seconds between session heartbeats (see `start_session`). |
| `on_drop` | `callable?` | `None` | Opt-in hook `on_drop(events, reason)` for events the SDK loses. See [Dropped events](#dropped-events-dropped_count-on_drop). |
| `on_error` | `callable?` | `None` | Opt-in hook for delivery problems. Receives an `aforo.TransportError`; branch on `.kind`: `outage` / `auth` (still queued, retried), `rejected`, `shutdown`, `closed`. `.events` and `.status` carry the events and HTTP status. |
| `on_accepted` | `callable?` | `None` | Opt-in hook `on_accepted(body, events)` after every accepted batch, with the ingestor's response `data` (for example `killedSessionIds`). |

Retry rules, fixed in the transport and not configurable beyond the values above: retry on network errors, timeouts, **every 5xx, 408, 429**; honor `Retry-After` in both forms (seconds or an HTTP date), capped at 60 s. After the last retry, or on **401/403** (logged at ERROR: the key is wrong or revoked), the batch goes back to the front of the queue and the sender pauses: a random time up to 5 s (never under 250 ms), the ceiling doubling up to 5 min while the outage lasts. A **3xx redirect** is never followed — the API key must not reach another host — and is handled like 401/403, with an ERROR naming the host it pointed to (fix `base_url`). Events the ingestor marks `retryable` inside a 2xx are re-sent with the same keys after the same backoff, at most `max_retries` times, then treated as an outage. `timeout` covers the whole request, including reading the response body. An event that cannot be turned into JSON (a cycle, `NaN`, an object JSON does not know) is dropped as `invalid` inside `track()` and never reaches a batch. A **413** splits the batch in half. A **429** that carries `X-RateLimit-Limit` (the API key's events per minute) below the batch's size puts the batch back at the head of the queue, in order, and sends it in parts of at most that many events. Other 4xx are never retried: the batch is dropped with reason `rejected`. Batches of 1 KiB or more are sent with `Content-Encoding: gzip` (needs usage-ingestor wave 8 or later); `compression="none"` always sends plain JSON.

### Reporting the request outcome (`execution_status`)

`track(..., execution_status="TIMEOUT")` (keyword-only; also a `TrackEvent` field) sends the optional `executionStatus` used by OUTCOME_BASED pricing: each event bills at the weight configured for its status, and an event without a status bills at full weight. The value is trimmed and upper-cased. Accepted values: `SUCCESS`, `PARTIAL`, `TIMEOUT`, `ERROR`, `VALIDATION_FAILED`, `FAILED`, `FAILURE`, `CANCELLED`, `PENDING`, `BLOCKED`, `HITL_REQUIRED`. Any other value (or one over 20 characters) is WARN-logged and left off; the event is still sent. The full rules are in the [repository README](../README.md#reporting-the-request-outcome-executionstatus).

### Dropped events (`dropped_count`, `on_drop`)

`track()` never raises. Every event the SDK loses for good is counted in `client.dropped_count`, WARN-logged, and passed to the opt-in `on_drop(events, reason)` hook. Dropped events keep their idempotency keys, so replaying them through `track()` is dedup-safe. An ingest outage is not a loss: batches stay queued.

| `reason` | When |
|---|---|
| `overflow` | The queue was full (typically during a long outage); the oldest event was evicted. |
| `shutdown` | Still queued when `shutdown()` reached `shutdown_timeout`. |
| `closed` | `track()` was called after `shutdown()`. |
| `rejected` | The ingestor answered a non-retryable 4xx for the batch, or rejected individual events in a `202` (`failed` / `errors[]`). Only the events the response names by index are passed to the hook; if it names none, they are counted only. |
| `invalid` | `track()` refused the event before queueing it: blank `customer_id` / `metric_name`, `quantity <= 0`, an `occurred_at` without seconds or a zone (`datetime.utcnow().isoformat()` has none; `datetime.now(timezone.utc).isoformat()` works), a `metadata` that is not a dict, or a field over the ingestor's limit (`customerId` 64, `metricName` 255, `idempotencyKey` 255, `productType` 20, `quantity` 14 integer / 6 decimal digits, and the `extra_fields` limits in `aforo/limits.py`). Lengths count UTF-16 units, as the ingestor does (an emoji is 2). Never truncated or rounded. Also: a middleware request whose customer resolver returned nothing (counted, no event). The WARN is logged on the first occurrence and then every 1000th. |
| `retry_exhausted` | Kept for compatibility; no longer reported (an outage requeues). |

A failed session heartbeat is not a usage drop and is not counted.

### Framework middleware

Each adapter constructs its own `AforoClient` and emits one event per request.

- **Metric:** `metric_name` — a fixed name or a callable; default `"api_calls"` (`aforo.DEFAULT_METRIC_NAME`). The metric must exist in your tenant's Aforo catalog: the ingestor rejects every event that names an unknown metric (each event is checked on its own, so the rest of the batch is still stored).
- **Customer (required):** `customer_resolver` — `callable(request)` (FastAPI: the ASGI scope) returning the customer id from identity your service verified: the session, a JWT subject, an API-key lookup. Django ships `aforo.middleware.django.user_id_resolver` (the authenticated user's id). To read the `X-Customer-Id` header instead, pass `trust_customer_header=True` — the caller of your API controls that header, so do it only behind a gateway that sets it. With neither, the middleware raises `ValueError` at start-up. A request whose resolver returns nothing is served normally, not metered, and counted as an `invalid` drop. `customer_id` (a callable or one fixed id) still works as the old name of `customer_resolver`. The caller's `X-Api-Key` is never used.
- **Product type:** `product_type` (Flask kwarg / `AFORO_PRODUCT_TYPE` config, Django `AFORO_PRODUCT_TYPE` setting, FastAPI kwarg) — default `"API"`.
- Every event carries top-level `endpointPath` (path without query string), `httpMethod`, `statusCode` and `responseTimeMs`. A `quantity` resolving to `<= 0` is not metered.
- `endpointPath` and `httpMethod` are read from the incoming request. A value over the ingestor's limit (512 / 16 characters, counted in UTF-16 code units) is truncated to the limit and the event is still sent; a WARNING is logged once per field per process. Fields you set yourself (`customer_id`, `metric_name`, `idempotency_key`, anything in `extra_fields`) are never truncated: an over-long one drops the event with reason `invalid`.
- **CORS preflights** (`OPTIONS`) are never metered.
- **`exclude_paths`** — each entry excludes that path and everything below it, on a path-segment boundary: `/health` covers `/health/db`, not `/healthcare`. Defaults: `/health`, `/ready`, `/metrics`, `/favicon.ico`, plus `/openapi.json` and `/docs` on FastAPI, `/admin` and `/static` on Django, `/static` on Flask. `exclude_paths=[]` meters every path.
- **Errors:** a request whose handler raises is metered with `statusCode` 500 (FastAPI, Flask and Django alike); the exception is not swallowed. A customer resolver that raises is treated as "no customer": not metered, counted as an `invalid` drop.

```python
# FastAPI / Starlette -- callables receive the ASGI scope
from aforo.middleware.fastapi import AforoMeteringMiddleware
app.add_middleware(AforoMeteringMiddleware, api_key=os.environ["AFORO_API_KEY"],
                   customer_resolver=lambda scope: scope["user"].customer_id,  # set by your auth middleware
                   metric_name="api_calls", product_type="API")

# Flask -- metric_name(request, response), customer_resolver(request); quantity / metadata are a
# value or callable(request[, response]); flush_count / flush_interval / max_queue_size go to the client
from flask import g
from aforo.middleware.flask import AforoMetering
AforoMetering(app, api_key=os.environ["AFORO_API_KEY"], metric_name="api_calls",
              customer_resolver=lambda req: g.current_user.customer_id)

# Django settings.py -- AFORO_CUSTOMER_RESOLVER: callable(request) or its dotted path (a dotted path
# that does not import raises ValueError at start-up; any other string is one fixed customer id)
MIDDLEWARE = [..., "aforo.middleware.django.AforoMeteringMiddleware"]
AFORO_API_KEY = os.environ["AFORO_API_KEY"]
AFORO_CUSTOMER_RESOLVER = "aforo.middleware.django.user_id_resolver"
AFORO_METRIC_NAME = "api_calls"
AFORO_PRODUCT_TYPE = "API"
```

`MiddlewareOptions` adds `customer_resolver`, `trust_customer_header`, `product_type`, `metric_name`, `quantity`, `metadata` (callables or constants), plus `exclude_paths`, `exclude_status_codes` and `allow_insecure_http`. Each middleware exposes its client as `.client` (for `flush()`, `shutdown()`, `dropped_count`). See the [user guide](USER_GUIDE.md#configuration-reference) for the full table.

## LLM token usage (OpenAI, Anthropic, Gemini)

`aforo.llm` meters an OpenAI, Anthropic or Gemini client so every call sends one usage event with its tokens counted by type: input, output, cache read, cache write and reasoning. Streams are metered too, including streams the caller stops early. Your code gets exactly what the client returned before: the same objects, the same stream chunks in the same order, and the same errors.

```python
import os
from openai import OpenAI
from aforo.llm import AforoLlmMeter, aforo_context, customer_from_context

meter = AforoLlmMeter(api_key=os.environ["AFORO_API_KEY"], base_url="https://api.aforo.ai")
client = meter.wrap_openai(OpenAI(), customer=customer_from_context)

# Per request: who the usage is billed to (and, optionally, your agent / session / trace ids).
with aforo_context(customer_id=account.id, session_id=conversation.id):
    for chunk in client.chat.completions.create(model="gpt-4.1", messages=messages, stream=True):
        send(chunk)

meter.shutdown()  # also runs at interpreter exit
```

| Method | Metered calls |
|---|---|
| `meter.wrap_openai(client, ...)` (`OpenAI` or `AsyncOpenAI`) | `chat.completions.create`, `responses.create`, streamed or not |
| `meter.wrap_anthropic(client, ...)` (`Anthropic` or `AsyncAnthropic`) | `messages.create`, `beta.messages.create` |
| `meter.wrap_gemini(client, ...)` (`google.genai.Client`) | `models.generate_content`, `models.generate_content_stream`, and the same on `client.aio.models` |

- **The client is instrumented in place** and returned: it is the same object and type. Only the metered methods are replaced, on that instance. Clients it makes with `copy()` / `with_options()` are metered too. Wrapping the same client twice raises `ValueError`.
- **`customer=` is required:** a fixed id, a function of the call, or `customer_from_context`. A call with no customer still runs; its event is dropped as `invalid` (see `on_drop`).
- **`product_type` defaults to `"API"`.** The ingestor needs a product type on every event and checks its required fields. To bill under an AI Agent product, pass `product_type="AI_AGENT"` and give an agent id and a session id (`aforo_context(customer_id=..., agent_id=..., session_id=...)`, or the `agent_id=` / `session_id=` wrap options): the ingestor refuses AI_AGENT events without them.
- **Event:** one compound event per provider response, sent to `/api/v1/ingest/compound/batch`, with one measurement per token type above zero and `model` / `provider` at the top level. Default billable units: `Agent Input Tokens`, `Agent Output Tokens`, `Agent Cache Read Tokens`, `Agent Cache Write Tokens`, `Agent Reasoning Tokens`; change them with `metric_names=`.
- **No double counting:** cached and reasoning tokens are taken out of the input and output counts that contain them. Mapping table: [`contract/LLM-USAGE-SPEC.md`](../contract/LLM-USAGE-SPEC.md).
- **OpenAI streams:** usage arrives only when the request asks for it. The wrapper adds `stream_options={"include_usage": True}` when you did not set it, and hides the extra usage chunk (and the `usage=None` field) from your loop. `inject_stream_usage=False` turns this off.
- **Streams that end early** (`break` and then `close()` or dropping the stream, an exception, a cancelled task, a stream never read): the event has what the provider reported plus an estimate of the rest, `ceil(characters / 4)`, marked `metadata["tokens_estimated"] = True` with the reason (`aborted`, `error`, `abandoned`, `no_usage`). A stream dropped without `close()` is sent when the garbage collector collects it (within `flush_interval`, or at the next call, `flush()` or `shutdown()`). Pass `estimate_tokens=` to use your own tokenizer. Reported counts are never replaced.
- **Same response, one event:** when the client talks to the provider's own API (`api.openai.com`, Azure OpenAI, `api.anthropic.com`, the Gemini and Vertex AI hosts), the correlation id is derived from the provider's response id, so a resend never bills twice. Other OpenAI-compatible servers may reuse response ids (older Ollama versions did), which would make the ingestor drop later calls as duplicates, so their calls get a new id each. To key a host you trust by its response ids, pass `trusted_response_id_hosts=["llm.internal.example"]` to `AforoLlmMeter` (`*` followed by a suffix, such as `*.internal.example`, matches any longer host ending with it). The host comes from the client's base URL when you wrap it.
- **Background responses:** an OpenAI Responses call with `background=True` returns `queued` or `in_progress` and sends nothing; the provider bills it when it completes. Fetching the finished response later is not metered.
- **Privacy:** prompt and completion text never leave the process; only counts, model, provider and ids are sent.
- **Not metered:** `with_raw_response` / `with_streaming_response`, a background Responses call (see above), helpers that do not go through `create` (`messages.stream()`, `chat.completions.parse()`, `beta.chat.completions.stream()`), and Gemini's automatic function calling beyond the last request.

The provider SDKs are not dependencies of this package. Run a fake streamed call end to end against the mock ingestor with `python examples/llm_usage/stream_to_mock_ingestor.py` (needs `openai` and `node`).

## Walk me through it

The end-to-end path — install → configure → first metered event → confirm it landed in Aforo — is in **[USER_GUIDE.md](USER_GUIDE.md)**.

## What this doesn't cover

This SDK only **emits** usage events. It does not read entitlements, enforce quotas, or block requests — middleware always returns the original response, and metering failures are swallowed so they can't break your request path. Rate plans, pricing, and which `metric_name` values map to billable lines are configured in the Aforo console, not here. Broker- and gateway-side metering (Kong, EMQ X, etc.) live in their own plugins, not in this client.
