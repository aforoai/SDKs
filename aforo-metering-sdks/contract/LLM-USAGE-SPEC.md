# LLM usage capture: shared rules

Normative rules for every component that turns an LLM provider response into Aforo usage: the Node and Python wrappers (`node/src/llm`, `python/aforo/llm`), the AWS metering proxy, the Kong plugin, the Azure APIM compound fragment, and the Apigee and MuleSoft header readers. A change here goes in before the code change, and the fixtures in `contract/llm-fixtures/` (with their expected counts in `expected.json`) are the shared test data.

Provider formats coded against: see "Provider references" at the end. Formats change; re-check them before changing a mapping.

## 1. One event per provider response

Each provider response that the provider bills produces exactly one compound event:

```json
{
  "correlationId": "55a1e42a-3d95-5321-bd4c-9f9fcb9c6208",
  "customerId": "cust_42",
  "occurredAt": "2026-12-11T10:15:00Z",
  "model": "o4-mini-2025-04-16",
  "provider": "openai",
  "productType": "AI_AGENT",
  "metadata": {
    "agent_id": "agent_7",
    "session_id": "sess_42",
    "llm_api": "openai.chat.completions",
    "response_id": "chatcmpl-AFX1fixture0001",
    "stream": false,
    "service_tier": "default"
  },
  "measurements": [
    { "metricName": "Agent Input Tokens",      "quantity": 176,  "unit": "tokens", "tokenType": "INPUT" },
    { "metricName": "Agent Output Tokens",     "quantity": 172,  "unit": "tokens", "tokenType": "OUTPUT" },
    { "metricName": "Agent Cache Read Tokens", "quantity": 1024, "unit": "tokens", "tokenType": "CACHE_READ" },
    { "metricName": "Agent Reasoning Tokens",  "quantity": 128,  "unit": "tokens", "tokenType": "REASONING" }
  ]
}
```

- **Measurements:** one per token type with a count above zero, always in this order: INPUT, OUTPUT, CACHE_READ, CACHE_WRITE, REASONING. The order matters: the ingestor builds each measurement's idempotency key as `correlationId:metricName:index`, so an event rebuilt from the same response must list the same measurements in the same order. A response whose counts are all zero sends no event.
- **Metric names:** configurable per token type. Defaults are the AI Agent billable units seeded by the token-dimensions release: `Agent Input Tokens`, `Agent Output Tokens`, `Agent Cache Read Tokens`, `Agent Cache Write Tokens`, `Agent Reasoning Tokens`.
- **`model`:** the model the provider reports in the response (`model`, `message.model`, `modelVersion`), else the one in the request. At most 128 characters; longer is cut.
- **`provider`:** `openai`, `anthropic` or `google` for the three SDK wrappers. Gateways take the `x-aforo-model-provider` header when the upstream sends it. At most 64 characters.
- **`productType`:** always sent. Configurable; default `API`. The ingestor needs it: with `aforo.validation.require-explicit-product-type=true` (its production profile) an event without one is refused, and without that setting it infers the type from the fields, and a compound event always has a `traceId` (the decomposer sets it to the correlation id), so it is inferred as `AGENTIC_API` and refused for missing `endpoint`, `method` and `status_code`. Each type's required fields are checked on every decomposed event and, for a compound event, can only come from `metadata`:

  | productType | Required in `metadata` |
  |---|---|
  | `API` (default) | nothing |
  | `AI_AGENT` | `agent_id`, `session_id` |
  | `MCP_SERVER` | `tool_name`, `agent_id` |
  | `AGENTIC_API` | `endpoint`, `method`, `status_code` |

  Source: aforo-common `descriptors/*.json` `eventSchema.requiredFields`, read 2026-12-11. A missing required field makes the ingestor refuse that event (`success: false`, not retryable); components do not repeat the check, they report the ingestor's answer as a drop.
- **Never sent:** prompt text, completion text, tool arguments, system prompts. Only counts, model, provider, ids and the metadata keys below leave the process.

### Metadata keys

| Key | When | Value |
|---|---|---|
| `llm_api` | when the API is known (always from the SDK wrappers) | `openai.chat.completions`, `openai.responses`, `anthropic.messages`, `gemini.generateContent`. A gateway that has only the section 9 headers, or a body and path it does not recognise, leaves it out. |
| `response_id` | when the provider gave one | the provider's id (cut to 128 characters) |
| `stream` | always | true for a streamed call |
| `service_tier` | when the provider reports it | as reported (cost changes with it, counts do not; Aforo does not price it) |
| `agent_id`, `session_id`, `trace_id` | when the caller supplies them | the caller's agent, session and trace ids (64 / 64 / 128 characters). `agent_id` and `session_id` are required with `productType` `AI_AGENT`. The compound endpoint stores the correlation id as each event's `traceId`, so the caller's trace id travels in metadata. |
| `tokens_estimated` | when the provider's final usage did not arrive (some counts are estimated, or are the partial counts the provider sent before the end) | `true` |
| `tokens_estimated_reason` | with `tokens_estimated` | `aborted`, `error`, `abandoned`, `no_usage`, `timeout` |
| `tokens_estimated_types` | with `tokens_estimated`, when at least one count was estimated | the types whose sent count comes from the estimate, in token-type order, comma-separated, e.g. `OUTPUT` or `INPUT,OUTPUT`. A type whose estimate is 0 has no measurement and is not listed. OUTPUT is listed when the estimate is above the partial count the provider sent (`max(partial, estimate)` took the estimate). |

## 2. Token mapping (disjoint)

Aforo token types are disjoint: one token is counted under exactly one type. Providers nest some counts inside others; the mapping removes the overlap.

| Aforo type | OpenAI Chat Completions | OpenAI Responses | Anthropic Messages | Google Gemini |
|---|---|---|---|---|
| INPUT | `prompt_tokens` − `prompt_tokens_details.cached_tokens` − `prompt_tokens_details.cache_write_tokens` | `input_tokens` − `input_tokens_details.cached_tokens` − `input_tokens_details.cache_write_tokens` | `input_tokens` | `promptTokenCount` − `cachedContentTokenCount` + `toolUsePromptTokenCount` |
| CACHE_READ | `prompt_tokens_details.cached_tokens` | `input_tokens_details.cached_tokens` | `cache_read_input_tokens` | `cachedContentTokenCount` |
| CACHE_WRITE | `prompt_tokens_details.cache_write_tokens` | `input_tokens_details.cache_write_tokens` | `cache_creation_input_tokens` | not reported |
| OUTPUT | `completion_tokens` − `completion_tokens_details.reasoning_tokens` | `output_tokens` − `output_tokens_details.reasoning_tokens` | `output_tokens` − `output_tokens_details.thinking_tokens` | `candidatesTokenCount` |
| REASONING | `completion_tokens_details.reasoning_tokens` | `output_tokens_details.reasoning_tokens` | `output_tokens_details.thinking_tokens` (when reported; else thinking stays inside OUTPUT) | `thoughtsTokenCount` |

- OpenAI: cached and cache-write tokens are both inside the input count and do not overlap (the prompt-caching guide computes ordinary input as total − cached − cache write). Reasoning is inside the output count. `accepted_prediction_tokens` and `rejected_prediction_tokens` stay inside OUTPUT (both are billed).
- Anthropic: `input_tokens` already excludes cache reads and writes; `output_tokens` is the inclusive total and `thinking_tokens` is never above it. A streamed response reports `thinking_tokens` only on its final `message_delta`.
- Gemini: `promptTokenCount` includes the cached tokens; `toolUsePromptTokenCount`, `thoughtsTokenCount` and `candidatesTokenCount` are separate (`totalTokenCount` = prompt + candidates + tool-use prompt + thoughts).
- A missing or non-numeric field reads as 0. A negative or fractional value is floored at 0 / rounded down.
- A subtraction that would go below zero (a provider bug or a format change) gives 0 for that type and is logged once; the subtracted part keeps its own count.
- Audio and prediction token fields stay inside the type that contains them (OpenAI audio input tokens are INPUT).
- Gemini field names are camelCase on the REST wire and in `@google/genai`, snake_case in `google-genai` (Python): read both.

## 3. Streams

### Reading

| Provider | Where the counts are |
|---|---|
| OpenAI Chat Completions | One extra chunk at the end with `choices: []` and `usage` set, only when the request has `stream_options.include_usage: true`. Every other chunk then carries `usage: null`. |
| OpenAI Responses | `response.completed` (also `response.incomplete`, `response.failed`) carries `response.usage`. `response.created` carries the id. |
| Anthropic Messages | `message_start.message.usage` has the input and cache counts (and a small running output count); `message_delta.usage` has the cumulative `output_tokens` (and, when present, updated input and cache counts — the latest value wins). |
| Gemini | Every chunk may carry `usageMetadata`; it is the running total for the response, so the latest one wins (not summed). REST `streamGenerateContent` sends either SSE (`?alt=sse`) or one JSON array. |

### OpenAI `include_usage`

The SDK wrappers set `stream_options.include_usage: true` on a streamed Chat Completions request when the caller did not set it (a copy of the request; the caller's object is never changed). The caller then must not see the difference: the usage-only chunk is not passed on, and the `usage: null` key is removed from the other chunks. A caller who set `include_usage` themselves (true or false) gets exactly what they asked for. The wrapper option `injectStreamUsage: false` (Python `inject_stream_usage=False`) turns the injection off; such a stream has no usage and its counts are estimated (`no_usage`).

### Pass-through

A wrapped stream yields the provider SDK's own chunk objects, in order, as they arrive. Nothing is buffered. Errors are re-thrown unchanged. Metering code runs after the chunk is handed to the caller's loop only in the sense of observing it: it never delays, reorders, copies or alters a chunk (except the two OpenAI `include_usage` rules above).

### When the event is sent

Once per call, when the first of these happens:

| How the stream ended | Event |
|---|---|
| Iterated to the end | Real counts. If the stream carried no usage: estimated, reason `no_usage`. |
| Caller stopped early (`break`, `return()`, `close()`, abort) | Counts reported so far plus estimates for the rest, reason `aborted`. |
| Provider error or network error mid-stream | Same, reason `error`. |
| Never finished and never closed (garbage collected, or the meter shut down first) | Same, reason `abandoned`. |
| Gateway cut the upstream (timeout) | Same, reason `timeout`. |

A call that fails before the provider answers (the `create` call itself throws: 4xx, 5xx, network) sends nothing: the provider produced nothing to bill. Retries inside the provider client are invisible to Aforo; only the response the caller gets is metered.

**Not yet answered: no event.** An OpenAI Responses object whose `status` is `queued` or `in_progress` (background mode, `background: true`) has no usage yet; the provider bills it when it completes. It sends nothing (no estimate). Fetching the finished response later (`responses.retrieve`, `GET /v1/responses/{id}`) is not metered (known gap, see the end).

### Recognising an LLM answer (gateways)

A gateway sees every answer on the route, so it meters a body only when it carries the provider's own markers; anything else is not an LLM answer and sends nothing (no estimate):

| API | Non-streamed body | Stream |
|---|---|---|
| OpenAI Chat Completions | `object` = `chat.completion` | chunks with `object` = `chat.completion.chunk` |
| OpenAI Responses | `object` = `response` | events whose `type` starts with `response.` |
| Anthropic Messages | `type` = `message` and `role` = `assistant` | events `message_start`, `content_block_*`, `message_delta`, `message_stop` |
| Gemini | `usageMetadata`, or a `candidates` entry with `content.parts` | the same, per chunk |

The SDK wrappers know the API from the method called and need no markers. The section 9 headers are a deliberate statement by the upstream and are always read.

## 4. Estimation

Used only for the types the provider did not report. A count the provider reported is never replaced.

- **Rule:** `ceil(characters / 4)`, where characters are Unicode code points of the text. Empty text estimates 0.
- **INPUT** (when no input count arrived, e.g. an OpenAI stream cut before its usage chunk): the request's text — every string `content` and text part of the messages / input / contents, plus `system` / `instructions` / `systemInstruction`.
- **OUTPUT** (when the final output count did not arrive): the text the stream delivered — text deltas, refusal deltas, tool-call argument deltas, and Anthropic thinking deltas (Anthropic's `output_tokens` includes thinking, so a cut thinking stream would otherwise bill nothing for it). Gemini thought parts are **not** counted: Gemini reports them apart from `candidatesTokenCount`, as `thoughtsTokenCount`. When the provider sent a partial running output count (Anthropic `message_start`, Gemini chunks), the estimate is `max(partial, ceil(chars / 4))`.
- **Not estimated:** CACHE_READ, CACHE_WRITE and REASONING. They cannot be inferred from text; they are sent only as reported.
- **Hook:** `estimateTokens(text, { kind: 'input' | 'output', provider, model })` (Python `estimate_tokens(text, kind, provider, model)`) replaces the rule. Its result is floored at 0 and rounded down; a hook that throws falls back to the rule.
- Estimated events bill like any other. `metadata.tokens_estimated` makes them visible and filterable.

The text is counted in memory and dropped; it is never logged or sent.

## 5. Idempotency (Engineering Protocol rule 21)

- **correlationId** = UUID version 5 of the name `<provider>:<responseId>` in the namespace `c8a3a2f4-4b8e-5d39-9a6b-0f6a3c1e7d52`, **when the answer came from the provider's own API**. The same response always gives the same id, so a resend of the event, a redelivered gateway log line, or two components metering the same response all dedupe in the ingestor.
- **Only the providers' own response ids are trusted.** An OpenAI-compatible server may reuse ids (Ollama 0.5.x answered `chatcmpl-<random 0..998>`; mocks often send a fixed id). Keyed by such an id, a later call would reuse an earlier call's measurement keys and the ingestor would drop it as a duplicate: silent under-billing. So the response id is used only when the upstream host is one of: `api.openai.com`, `*.openai.azure.com`, `*.cognitiveservices.azure.com`, `api.anthropic.com`, `generativelanguage.googleapis.com`, `aiplatform.googleapis.com`, `*-aiplatform.googleapis.com`, plus hosts the operator adds (SDK option `trustedResponseIdHosts` / `trusted_response_id_hosts`; gateway setting, see the plugin). An entry is an exact host or `*` followed by a suffix, which matches any longer host ending with that suffix; `*` alone matches nothing; case is ignored. For any other host the id is per call: the SDKs use the random id below, the gateways the request-id form below. The SDKs read the host from the client's base URL; the gateways from the upstream they proxy to. `metadata.response_id` is sent either way.
- Test vectors: `openai:chatcmpl-AFX1fixture0001` → `55a1e42a-3d95-5321-bd4c-9f9fcb9c6208`; `anthropic:msg_fixture0004` → `f3a8fb4e-c7c7-57a5-92df-909874309484`; `google:gemfixture0006` → `2bc8dc11-8970-5d68-9d0b-f09bf4d6600d`.
- **No response id, or a host whose ids are not trusted:** the SDK wrappers use a random UUID (v4) created once per call and kept on the event, so every resend of that event carries it. Gateways use UUID v5 of `aforo-request:<gateway request id>` (Kong's request id, the API Gateway request id, APIM's `RequestId`), stable across redelivery.
- **Gemini with automatic continuation:** the first `responseId` seen is the id for the whole call (the SDK sums usage across its continuation requests).
- The SDK wrappers also remember the last 10,000 correlation ids they queued and never queue the same one twice (trusted response ids only; a per-call id is new every call).

## 6. Customer identity

Required, as for the existing SDKs: the wrapper is built with a customer — a fixed id, a resolver function, or "from the Aforo context" (`withAforoContext` / `aforo_context`). There is no fallback to "unknown". A call whose resolver returns nothing is still made and returned normally; its event is not sent and is reported to `onDrop` with reason `invalid`.

## 7. Failure isolation

The provider call's return value, chunks and errors are exactly what the provider client produced. Any failure inside metering (a mapping error, a resolver that throws, a full queue, an ingestor outage) is caught, counted (`meteringErrors`), logged once per kind, and never reaches the caller. Ingestor outages are handled by the transport core: the event stays queued and is resent with the same correlation id.

## 8. Transport

Events go through the language's transport core (queue, flusher, retry, breaker, drop reporting; `contract/TRANSPORT-SPEC.md`) to `POST /api/v1/ingest/compound/batch` as `{"events":[…]}`, at most 500 events per request, with the core's `compound` result format: `results[i]` answers event `i`; `retryable: true` is resent with the same correlation id; `success: false` with `retryable: false` is dropped as `rejected`.

## 9. Gateway header contract (Apigee, MuleSoft; also read by AWS and Kong)

An upstream that knows its own token usage reports it in response headers. Counts are already disjoint (the upstream applies section 2).

| Header | Meaning |
|---|---|
| `x-aforo-input-tokens` | INPUT |
| `x-aforo-output-tokens` | OUTPUT |
| `x-aforo-cache-read-tokens` | CACHE_READ |
| `x-aforo-cache-write-tokens` | CACHE_WRITE |
| `x-aforo-reasoning-tokens` | REASONING |
| `x-aforo-model` | model (128 characters) |
| `x-aforo-model-provider` | provider (64 characters) |

A header that is missing, empty or not a non-negative integer reads as 0. A gateway that also parses bodies (AWS, Kong) takes the headers when at least one count header is present, else the body.

**Split form (Apigee, MuleSoft).** A gateway that reads only these headers may send the measurements as separate usage events through its existing per-event delivery, instead of one compound event: one event per type above 0, in the section 1 order, each with `tokenType`, `model`, `provider`, `quantity` and the configured metric name, keyed `<gateway request id>:tokens:<TYPE>` (stable under retry, rule 21). The event copies the call's identity (customer, product type and that type's required fields) from the call's own usage event. Reason: those gateways' delivery guarantees (Apigee's per-event re-send and Pub/Sub forwarder, MuleSoft's pending store) exist for usage events, and the headers carry no provider response id, so a compound event would gain nothing in deduplication.

## Provider references

Read on 2026-12-11. None of the documentation pages shows a version or date, so the SDK release that was read alongside is given.

| Provider | Source | SDK release read |
|---|---|---|
| OpenAI Chat Completions | developers.openai.com/api/reference/resources/chat (+ `/chat/subresources/completions/streaming-events`), reasoning guide | openai-node v7.72.0 (2026-12-09), openai-python v3.66.0 |
| OpenAI Responses | openai-node `src/resources/responses/responses.ts`, developers.openai.com prompt-caching guide | openai-node v7.72.0 |
| Anthropic Messages | platform.claude.com/docs: prompt-caching, streaming, extended-thinking | @anthropic-ai/sdk v1.20.0 (2026-12-10), anthropic-python v2.20.0 |
| Google Gemini | aistudio.google.com/api-reference/generate-content, text-generation guide | @google/genai v3.9.0 (2026-12-09), google-genai (Python) v3.9.0 |

Not confirmed from an official source on that date: whether OpenAI `response.failed` carries usage (read when present); Gemini's JSON-array streaming form (without `?alt=sse`; both SDKs use SSE; handled by the gateways for upstreams that use it).

Not captured (known gaps):

- Anthropic's beta server-side fallback (`usage.iterations[]`): the top-level usage covers only the final attempt; earlier billed attempts are not metered.
- Gemini automatic function calling inside `generateContent`: the SDK makes several requests and returns the last response; only that response's usage is metered. Turn it off (`automaticFunctionCalling: { disable: true }`) or meter each step.
- `asResponse()` on the Node OpenAI and Anthropic clients and SDK helpers that bypass `create` (`.stream()`, `.parse()`, `.runTools()`) are not metered; in Python, `with_raw_response` / `with_streaming_response` and helpers that bypass `create`.
- OpenAI Responses in background mode: the `queued` / `in_progress` answer sends nothing, and the finished response fetched later (`responses.retrieve`) is not metered.
- Gateways: an answer without the section 3 markers (some OpenAI-compatible servers omit `object`), a compressed body (send the section 9 headers instead), and (Azure) streams.
