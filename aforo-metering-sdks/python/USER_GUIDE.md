# aforo-metering — User Guide

**Version:** 2.2.0 · **Updated:** 2026-12-11 · **Audience:** Python backend engineers wiring usage metering into an existing service.

## What you'll build

A Python service that reports billable usage to Aforo — either by calling `client.track(...)` at the exact point a billable action happens, or by adding one line of middleware that meters every HTTP request. By the end you'll have confirmed a real event reached the Aforo ingestor.

## Prerequisites

- Python **3.9+**.
- An Aforo **API key** (`AFORO_API_KEY`) from the Aforo console. The key carries your tenant scope.
- The `customer_id` you bill against (any stable string you own — a tenant's customer, an account, an API key id).
- If you're using middleware: FastAPI/Starlette, Django 4+, or Flask 2.3+ already in your project.

## Step 1 — Install the package

```bash
pip install -e .                  # from the cloned SDK source (or: pip install "aforo-metering>=2.0.0")
# or, once published:  pip install aforo-metering
```

For middleware, add the matching extra:

```bash
pip install -e ".[fastapi]"       # or [django] / [flask]
```

## Step 2 — Set your credentials

The API key is the only required value. Keep it out of source:

```bash
export AFORO_API_KEY="sk_live_…"
```

`base_url` defaults to `https://api.aforo.ai`. Only override it to point at a non-production ingestor.

## Step 3 — Create a client and emit one event

```python
import os
from aforo import AforoClient

client = AforoClient(api_key=os.environ["AFORO_API_KEY"], product_type="API")

client.track(
    customer_id="cust_1",
    metric_name="api_calls",
    quantity=1,
    metadata={"endpoint": "/v1/translate", "region": "us-east"},
)
```

`track` returns immediately — the event is enqueued, not sent yet. `quantity` defaults to `1`; `occurred_at` defaults to now (ISO 8601, UTC); `idempotency_key` defaults to a fresh random UUID v4 per event if you don't pass one.

> **Idempotency keys.** Each event gets its own random key, so two genuinely distinct events are never confused — even when they share customer, metric, quantity and timestamp. (It used to be derived by hashing those four fields; `occurred_at` has only millisecond precision, so same-millisecond events collided and the ingestor silently dropped the second one.) The key is minted once, when `track()` enqueues the event, and never changes, so a retried batch is still deduplicated. **If you want dedup — e.g. an at-least-once pipeline replaying the same logical event — pass your own `idempotency_key`;** that value is sent verbatim and is the only thing the ingestor dedupes on.

Every event carries a top-level `productType` — the client's `product_type` (default `"API"`) unless you pass `track(product_type="AI_AGENT")` for that event. The production ingestor requires it.

> ⚠ `customer_id` and `metric_name` are both required and must not be blank, and `quantity` must be `> 0`. An event that breaks these rules, or exceeds one of the ingestor's field limits, is not sent: `track()` does not raise, it counts the event in `client.dropped_count`, logs a WARN naming the field, and passes it to `on_drop` with reason `"invalid"`. Calling `track()` after `shutdown()` does not raise either: the event is dropped with reason `"closed"`.

## Step 4 — Make delivery happen (and confirm it)

One background thread per client sends the queue: when `flush_count` events are queued (500), every `flush_interval` (5 s), and on `shutdown()` / interpreter exit. To send now and read the result:

```python
result = client.flush()
print(result.sent, result.failed)   # e.g. 1 0
```

`flush()` waits for the background thread; it never sends on your thread and is safe to call from any thread. `FlushResult.failed > 0` means the ingestor rejected events (non-retryable 4xx, or per-event errors) — those are gone. If the ingestor is unreachable, the batch goes back to the queue with its idempotency keys after `max_retries` and is retried after a pause (a random time up to 5 s, never under 250 ms, the ceiling growing to 5 min). A `flush()` while that pause is on makes one attempt and returns with the events still queued if it fails. `shutdown()` keeps retrying until `shutdown_timeout`. Nothing is lost unless the queue (`max_queue_size`) fills up.

## Step 5 — Verify it landed in Aforo

Two independent checks:

```python
# 1. Local: the SDK reported a successful send.
result = client.flush()
assert result.failed == 0 and result.sent >= 1
```

2. In the Aforo console, open the usage/events view for your tenant and filter by the `metric_name` you sent (`api_calls`). The event appears with the `customer_id`, `quantity`, and any `metadata` you attached. If `result.sent` is 1 but nothing shows in the console, jump to Troubleshooting — it's almost always a wrong `base_url` or a metric name that isn't mapped to a rate plan.

## Step 6 — Shut down cleanly

```python
client.shutdown()   # drains the buffer; safe to call once
```

`shutdown()` also runs at interpreter exit (`atexit`), so a clean exit flushes for you. It flushes for at most `shutdown_timeout` seconds (default 5); each request in that window uses the time left, and events still queued at the deadline go to `on_drop` with reason `"shutdown"`. Call it explicitly in long-lived processes where you can't rely on interpreter exit. A `SIGKILL` or hard crash skips `atexit` — queued events are lost. A client created before `fork()` (gunicorn `--preload`, multiprocessing) works in each child: the child gets its own queue and sender, and flushes when it exits (a `multiprocessing` child too, although it skips `atexit`).

## Step 7 (alternative) — Meter every request with middleware

Skip per-call `track()` entirely. The middleware builds its own client and emits one event per request, against `metric_name` (default `"api_calls"`).

> ⚠ The metric must exist in your Aforo catalog: the ingestor rejects every event that names an unknown metric (the other events in the batch are still stored). Earlier versions defaulted to `"<METHOD> <normalized_path>"`, which no catalog contains. Configure `metric_name` (FastAPI/Flask keyword, or `AFORO_METRIC_NAME` in Flask config / Django settings) as a fixed name or a callable.

**FastAPI / Starlette:**

```python
import os
from fastapi import FastAPI
from aforo.middleware.fastapi import AforoMeteringMiddleware

app = FastAPI()
app.add_middleware(AforoMeteringMiddleware, api_key=os.environ["AFORO_API_KEY"],
                   customer_resolver=lambda scope: scope["user"].customer_id,  # required
                   product_type="API")  # optional; default "API"
```

**Flask:**

```python
from flask import g
from aforo.middleware.flask import AforoMetering
AforoMetering(app, api_key=os.environ["AFORO_API_KEY"], product_type="API",
              customer_resolver=lambda req: g.current_user.customer_id)  # required
# or set app.config["AFORO_API_KEY"] / ["AFORO_CUSTOMER_RESOLVER"], then AforoMetering(app)
```

**Django** (`settings.py`):

```python
MIDDLEWARE = [..., "aforo.middleware.django.AforoMeteringMiddleware"]
AFORO_API_KEY = os.environ["AFORO_API_KEY"]
AFORO_CUSTOMER_RESOLVER = "aforo.middleware.django.user_id_resolver"  # required
AFORO_PRODUCT_TYPE = "API"  # optional; default "API"
```

Each request event carries top-level `productType`, `endpointPath` (path without query string), `httpMethod`, `statusCode` and `responseTimeMs`. `endpointPath` and `httpMethod` come from the incoming request: a value over the ingestor's limit (512 / 16 characters) is truncated to the limit and the event is still sent, with one WARNING per field per process. Fields you set yourself are never truncated; an over-long one drops the event with reason `invalid`.

> ⚠ Every middleware needs to know which customer to bill, from identity **your service verified**. Pass `customer_resolver` (FastAPI/Flask keyword, or `AFORO_CUSTOMER_RESOLVER` in Flask config / Django settings — a callable or its dotted path; Django has `aforo.middleware.django.user_id_resolver`). Reading the `X-Customer-Id` header instead needs `trust_customer_header=True` (`AFORO_TRUST_CUSTOMER_HEADER = True`): the caller of your API sets that header, so anyone could bill another customer unless your gateway overwrites it. With neither, the middleware raises `ValueError` when your app starts. A request whose resolver returns nothing is served normally, not metered, and counted in `dropped_count` as `invalid`. The caller's `X-Api-Key` is never used. `OPTIONS` (CORS preflight) requests are never metered.

> ⚠ Default `exclude_paths` skip health/metrics/docs routes (`/health`, `/ready`, `/metrics`, `/favicon.ico`, plus `/openapi.json` and `/docs` on FastAPI, `/admin` and `/static` on Django, `/static` on Flask). Each entry covers the path and everything below it on a path-segment boundary (`/health/db`, never `/healthcare`). Override `exclude_paths` to change this; `[]` meters every path. A request whose handler raises is metered with `statusCode` 500.

## Step 8 (optional) — Meter LLM calls

If your service calls OpenAI, Anthropic or Gemini, instrument the client once and every call is billed by token type, streams included.

1. Create one meter for the process:

   ```python
   from aforo.llm import AforoLlmMeter, aforo_context, customer_from_context
   meter = AforoLlmMeter(api_key=os.environ["AFORO_API_KEY"], base_url="https://api.aforo.ai", product_type="AI_AGENT")
   ```

   `product_type` defaults to `"API"`. With `"AI_AGENT"`, every call also needs an agent id and a session id (step 3); the ingestor refuses AI_AGENT events without them.

2. Instrument the client you already have. It stays the same object:

   ```python
   client = meter.wrap_openai(OpenAI(), customer=customer_from_context)
   ```

3. Say who each request is for. Set the context around the work for one customer; every metered call inside it reads it (each thread and asyncio task has its own):

   ```python
   with aforo_context(customer_id=request.user.account_id, agent_id=agent.id, session_id=conversation_id):
       handle_chat(request)
   ```

4. Your shutdown path already calls `client.shutdown()` (Step 6); also call `meter.shutdown()`. It sends the usage of streams still open (marked `abandoned`) and drains the queue. It runs at interpreter exit too.

5. Check it landed: in the Aforo console, **Ingestion → Recent Events**, filter by the customer. One call shows one row per token type, each with the model and provider.

> **Billable units.** The events use `Agent Input Tokens`, `Agent Output Tokens`, `Agent Cache Read Tokens`, `Agent Cache Write Tokens` and `Agent Reasoning Tokens`. If your catalog uses other names, pass `metric_names={"INPUT": "My Input Tokens", ...}`.

> **Estimated counts.** A stream your code stops early, or one cut by an error, still bills: what the provider reported, plus `ceil(characters / 4)` for the rest, with `metadata["tokens_estimated"] = True` and the reason. To estimate with your own tokenizer, pass `estimate_tokens=lambda text, kind, provider, model: count`.

> **Self-hosted or proxy servers.** Calls to a server other than the provider's own API (an OpenAI-compatible server such as Ollama, vLLM or a proxy) each get a new correlation id, because such servers may reuse response ids and the ingestor would drop the repeats as duplicates. Every call is still billed once. If your server's response ids are unique, pass `trusted_response_id_hosts=["llm.internal.example"]` to `AforoLlmMeter`.

## Configuration reference

`AforoClient` / `AforoOptions`:

| Option | Type | Default | What it does |
|---|---|---|---|
| `api_key` | `str` | required | Aforo API key, sent to the ingestor as `X-API-Key`. Surrounding whitespace is stripped; one that still contains whitespace or control characters raises `ValueError`. |
| `base_url` | `str` | `https://api.aforo.ai` | Host only; `/v1/ingest/batch` is appended. |
| `product_type` | `str` | `"API"` | Top-level `productType` on every event; trimmed + upper-cased, unknown values passed through. Override per event with `track(product_type=...)`. |
| `flush_count` | `int` | `500` | Events per request and the queue size that wakes the sender (clamped to 1..1000). |
| `flush_interval` | `float` | `5.0` | Background flush cadence (seconds). |
| `max_queue_size` | `int` | `10000` | Queue cap; oldest dropped on overflow (reason `overflow`). |
| `max_retries` | `int` | `3` | Retries on network errors, timeouts, 5xx, 408, 429; then the batch is requeued. |
| `retry_base_s` | `float` | `0.5` | Full-jitter backoff: `random(0, min(30, retry_base_s * 2**attempt))`; `Retry-After` (both forms) wins when larger, capped at 60 s. |
| `timeout` | `float` | `10.0` | Total deadline per request (seconds). |
| `shutdown_timeout` | `float` | `5.0` | `shutdown()` flushes for at most this long; leftovers are dropped as `shutdown`. |
| `allow_insecure_http` | `bool` | `False` | Allow plain `http://` on a host other than localhost / 127.0.0.1 / ::1. |
| `heartbeat_interval` | `float` | `30.0` | Seconds between session heartbeats. |
| `on_drop` | `callable?` | `None` | `on_drop(events, reason)` for events the SDK loses; `reason` is `overflow`, `rejected`, `invalid`, `shutdown` or `closed`. `client.dropped_count` is the running total. |
| `on_error` | `callable?` | `None` | Opt-in hook for delivery problems. Receives an `aforo.TransportError`; branch on `.kind`: `outage` / `auth` (still queued, retried), `rejected`, `shutdown`, `closed`. `.events` and `.status` carry the events and HTTP status. |
| `on_accepted` | `callable?` | `None` | Opt-in hook `on_accepted(body, events)` after every accepted batch, with the ingestor's response `data` (for example `killedSessionIds`). |

`track(...)` arguments:

| Argument | Type | Default | What it does |
|---|---|---|---|
| `customer_id` | `str` | required | Billed entity. |
| `metric_name` | `str` | required | Metric you're metering. |
| `quantity` | `float` | `1` | Amount of usage. |
| `idempotency_key` | `str?` | random UUID v4 | Dedupe key. Omit it and each event gets its own unique key; pass one to opt into dedup. |
| `occurred_at` | `str?` | now | ISO-8601 instant with seconds and a zone, e.g. `2026-03-01T14:30:00Z` or `datetime.now(timezone.utc).isoformat()`. A value without a zone (`datetime.utcnow().isoformat()`) is dropped as `invalid`: the ingestor could not read it and would reject the whole batch. |
| `metadata` | `dict?` | `None` | Arbitrary key/values stored with the event. |
| `execution_status` | `str?` | `None` | Request outcome for OUTCOME_BASED pricing (`SUCCESS`, `TIMEOUT`, `ERROR`, …). Trimmed + upper-cased; an unknown value is logged and left off. |
| `product_type` | `str?` | client's | Per-event `productType` override. |
| `extra_fields` | `dict?` | `None` | Optional top-level ingest fields by their camelCase wire name (`agentId`, `sessionId`, `endpointPath`, …). |
| `event` | `TrackEvent?` | `None` | Pass a `TrackEvent` instead of keyword args. |

`MiddlewareOptions` (extra knobs for the framework adapters): `customer_resolver` (required unless `trust_customer_header=True`; `customer_id` is its old name), `trust_customer_header`, `product_type` (default `"API"`), `metric_name`, `quantity`, `metadata` (each a constant or a callable over the request/scope; Flask callables may also take the response), `exclude_paths` (`list[str]`; `None` = the defaults, `[]` = none), `exclude_status_codes` (`list[int]`), plus `flush_count` / `flush_interval` / `max_queue_size` / `allow_insecure_http` forwarded to the client (FastAPI and Flask keywords; Django has the settings listed above).

### Session heartbeats

`start_session(session_id, product_type="AI_AGENT", customer_id=None)` sends a `system.session.heartbeat` event immediately and then every `heartbeat_interval` seconds (default 30) from a daemon thread; `end_session()` stops it, flushes buffered usage, and sends a final `SESSION_END` heartbeat. `shutdown()` also stops it.

Each heartbeat has `quantity: 1` (never billed — the ingestor intercepts heartbeats before billing), top-level `sessionId`, `productType` (the session's) and `sessionBoundary` (`HEARTBEAT` / `SESSION_END`), and `customerId` = the session's `customer_id` (default `"system"`). It is POSTed **on its own** as `{"events": [heartbeat]}` — never mixed into a usage batch, so it always takes the ingestor's synchronous path where heartbeats are intercepted. Heartbeats are best-effort: one attempt, no retry, failures are logged at debug level, never affect usage delivery, and are not counted in `dropped_count`.

## Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| `flush()` returns `sent=0, failed=0` | Buffer was empty — `track()` was never called, or another flush already drained it. | Confirm `client.buffered_count` before flushing; check you're calling the same client instance. |
| ERROR "Ingestor answered HTTP 401/403: the API key is wrong or revoked" | Bad or unscoped API key. The events stay queued (bounded by `max_queue_size`) and are retried after a pause. | Fix `AFORO_API_KEY` and restart; verify the key belongs to the tenant you're sending for. |
| `sent` is positive but nothing in the console | Right delivery, wrong target or unmapped metric. | Confirm `base_url` host; confirm `metric_name` is attached to a rate plan / metric definition in Aforo. |
| Middleware never emits events, `dropped_count` rises with `invalid` | Your `customer_resolver` returns `None` for those requests, or the path is excluded. | Check the resolver against an authenticated request; check your route isn't in `exclude_paths`. |
| `ValueError: ... needs to know which customer to bill` at start-up | No `customer_resolver` and no `trust_customer_header`. | Pass a resolver (recommended) or opt in to the header. |
| Events lost on process restart | `SIGKILL`/crash skips `atexit`; buffered events never flushed. | Call `client.shutdown()` in your shutdown hook; lower `flush_interval`/`flush_count` for tighter delivery. |
| `on_drop` gets reason `closed` | `track()` called after `shutdown()`. | Build a fresh client, or don't shut down until you're done emitting. |
| `ValueError: base_url must use https://` | Plain `http://` to a remote host. | Use `https://`, or pass `allow_insecure_http=True` for a trusted internal network. |
| `client.dropped_count` rises, WARN "Invalid event not sent" | `track()` got a blank `customer_id` / `metric_name`, `quantity <= 0`, or a field over the ingestor's limit. | Read the WARN (it names the field and limit) or log the events your `on_drop` hook receives with reason `"invalid"`; fix the call site. |
| `FlushResult.failed > 0` on a `202` | The ingestor rejected individual events (unknown metric, …); each `errors[].message` is logged. | Fix the event source. Those events are passed to `on_drop` with reason `"rejected"`. |
| LLM calls work but no token events, `on_drop` reason `invalid` | The `customer=` resolver returned nothing (no `aforo_context` around the call). | Wrap the request in `aforo_context(customer_id=...)`, or pass a `customer=` function. |
| Token events dropped as `rejected`: `agent_id is required for AI_AGENT events` | `product_type="AI_AGENT"` without an agent or session id. | Pass `agent_id` / `session_id` (context or wrap options), or keep the default `"API"`. |
| WARN `LLM usage metering failed (...)` | A resolver, estimator or mapping raised. | The provider call was not affected; fix what the WARN names. `meter.stats.metering_errors` counts them. |
| `on_drop` gets reason `overflow` | The queue hit `max_queue_size` — usually a long ingest outage. | Raise `max_queue_size`, and persist what `on_drop` receives so you can replay it. |

## What this guide does NOT cover

Defining metrics, rate plans, and pricing — that's done in the Aforo console, and the SDK only references metrics by name. It also doesn't cover entitlement checks or quota enforcement: this client emits events and never blocks a request. For broker/gateway-side metering (Kong, EMQ X) or other protocols (gRPC, GraphQL, WebSocket, MQTT, MCP), see the matching package in this SDK repo.
