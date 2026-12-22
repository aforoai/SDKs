# Aforo metering SDKs — Changelog

Each directory is its own package with its own version. Go modules are
released by git tag; their in-code `sdkVersion` constant is bumped here so
events report the right version. Publishing is a DevOps step — merging to
`main` does not release anything.

## 2026-12-22 (Node: OpenAI chat streams with openai 7.80.0)

`@aforoai/metering` 2.2.0 → 2.2.1. With openai 7.80.0, streamed Chat
Completions were not metered until `shutdown()` (INPUT-only estimate, no
OUTPUT) and the injected usage chunk reached the caller. Fixed; details in
[`node/CHANGELOG.md`](node/CHANGELOG.md). Python is not affected (its wrapper
does not use this entry point); nothing else changes.

## 2026-12-11 (LLM usage capture: Node and Python)

`@aforoai/metering` 2.1.1 → 2.2.0, `aforo-metering` 2.1.1 → 2.2.0. New, and
nothing else changes behaviour:

- **`@aforoai/metering/llm` and `aforo.llm`** meter OpenAI (Chat Completions,
  Responses), Anthropic (Messages) and Gemini (generateContent) clients. One
  compound event per provider response to `/api/v1/ingest/compound/batch`,
  with disjoint counts by token type (INPUT, OUTPUT, CACHE_READ, CACHE_WRITE,
  REASONING), `model`, `provider` and `productType` (default `API`). Streams
  included; streams cut early are sent with estimated counts flagged
  `metadata.tokens_estimated`. The caller gets exactly what the provider SDK
  returns. Rules: [`contract/LLM-USAGE-SPEC.md`](contract/LLM-USAGE-SPEC.md),
  test data: `contract/llm-fixtures/`.
- **Transport cores (Node, Python):** opt-in `resultFormat: 'compound'` /
  `result_format="compound"` reads the compound batch answer (`results[i]` per
  event) and caps batches at 500. Synced to every variant with
  `scripts/sync-transport.sh`; the default `batch` format is unchanged.
- **Contract:** compound event, measurement and batch schemas in
  `contract/ingest-contract.json`, checked against usage-ingestor by
  `contract/verify-ingestor.mjs`.
- **Mock ingestor:** `/api/v1/ingest/compound` and `/compound/batch`, with the
  decomposer's measurement keys and, as the ingestor's production profile
  does, a per-event refusal of an event with no `productType` or missing that
  type's required fields.
- Go and Java: not yet (see the spec's "Not captured" section).

## 2026-12-06 (token dimensions: agent SDKs)

`@aforoai/agent-metering` 2.1.1 → 2.2.0, `aforo-agent-metering` 1.1.1 → 1.2.0.
Both can now report tokens per token type with top-level `model`, `provider`
and `tokenType` (opt-in: `splitTokens: true` in Node, `record_tokens()` in
Python). Default behaviour is unchanged. `contract/ingest-contract.json` gains
the three optional event fields; the mock ingestor accepts them and, like the
real ingestor, does not reject an unknown `tokenType`. No other module changes.

## 2.1.1 — 2026-11-09 (full SDK review: no silent usage loss)

All packages 2.1.0 → 2.1.1 (aforo-agent-metering 1.1.0 → 1.1.1). Patch release:
every change fixes behaviour that lost, double-counted or misattributed usage,
blocked the host app, or contradicted the docs. Each module's CHANGELOG lists its
fixes; the cross-cutting ones:

- **One bad event no longer costs the whole batch.** Every transport core now
  drops, at record time, an event the ingestor cannot read: an `occurredAt`
  without seconds or a `Z`/`±HH:MM` zone, `metadata` that is not an object. A
  number too large for the ingestor's short/int field is left off and the event
  kept. Before, the ingestor answered 400 for the request and every event in it
  was lost. (usage-ingestor now also reads each batch event on its own.)
- **429 below the batch size.** When `X-RateLimit-Limit` is smaller than the
  batch, the batch is split to fit instead of being retried unchanged forever
  ([TRANSPORT-SPEC](contract/TRANSPORT-SPEC.md), "Rate-limit split").
- **API key hygiene.** The key is trimmed at construction; one that still holds
  whitespace or control characters is refused without echoing it, and no log or
  error message can contain it.
- **Middleware.** `excludePaths` matches whole path segments (`/health` no
  longer skips `/healthcare/...`); a resolver that throws drops the event as
  `invalid` and counts it; requests that fail with an exception are metered.
- **Protocols.** gRPC handlers no longer lose stream messages (Node) and failed
  or cancelled calls bill their real status (Java); persisted GraphQL queries
  and GET operations are metered; WebSocket connections closed by the idle
  sweep are tracked again on their next frame.
- **Found by the end-to-end run against a real usage-ingestor** (every package,
  33 framework setups; all stored exactly the expected rows):
  - python-mqtt: callbacks the app sets *after* `wrap_paho_client` no longer
    replace the SDK's hooks, which had silently stopped all metering.
  - GraphQL complexity in all four languages counts only the operation that
    runs, with a fragment's fields counted at each spread. The same document now
    scores the same in every SDK (Java and Node used to bill every operation in
    the document).
  - node-grpc: a failing server-stream or bidi handler sends its status at once
    (the client used to hang until its deadline).
  - python-ws stores the real close reason; go-graphql sets `gqlHasErrors` from
    the response body; the Java filter on Spring stops recording `/**`; java-grpc
    can record exact stream message counts; mcp-proxy gives session-less
    upstreams one stable session per client.
- **Shutdown reporting (docs).** A batch still in flight when the shutdown
  deadline passes is reported as `shutdown` although the ingestor may have
  stored it; the README and TRANSPORT-SPEC now say so. Re-sending is safe.
- **MCP and agents.** python-mcp's Quickstart meters as written and reads
  `_meta` from the request, never the tool arguments; python-agent sends a
  per-session `traceId` and snake_case token keys so the ingestor sees sessions
  and tokens; mcp-proxy no longer corrupts multi-byte UTF-8, bills a failed
  forward twice, or loses calls that reuse a JSON-RPC id.

## 2.1.0 — 2026-10-30 (wave 8: request compression, G269)

All packages 2.0.0 → 2.1.0 (aforo-agent-metering 1.0.0 → 1.1.0); Go modules are released by tag (PUBLISHING.md).

**gzip on by default.** Every transport core (Node, Go, Python, Java) sends a
batch body of 1 KiB or more with `Content-Encoding: gzip`; smaller bodies stay
plain JSON. The body is compressed once and retries resend the same bytes; the
4 MiB split is still decided on the uncompressed JSON; a compression failure
sends plain JSON. JSON events compress 5–10×, so egress and request bytes drop
by the same factor.

**Needs usage-ingestor wave 8.** The ingestor decodes gzip from wave 8
(`GzipRequestFilter`); an older ingestor reads a gzip body as JSON and answers
400. Deploy the ingestor first, then publish these SDKs (DevOps runbook
`runbooks/2026-10-29-wave8-devops-release.md`).

**Turning it off.** `compression: 'none'` (Node), `Compression: "none"` (Go),
`compression="none"` (Python; Django `AFORO_COMPRESSION`, Flask
`AFORO_COMPRESSION` / `compression=`), `.compression("none")` (Java;
Spring `aforo.compression`). `Content-Encoding` can no longer be set
through extra headers. python-agent's `post_fn` hook always receives plain JSON
text (compression is off when it is used). Node uses synchronous zlib through
`process.getBuiltinModule` where available (Node 20.16+ / 22.3+) and
`CompressionStream` otherwise.

**Contract.** `transportPolicy.compression` is now `{gzip: true, minBytes: 1024,
decodedMaxBytes: 16777216}`. The mock ingestor decodes gzip with the same cap
and answers other codings with 415, as the ingestor does.

## Unreleased — 2026-10-26 (wave 5: every SDK gets a new major)

Every module changes its public API, so every published module gets a new
**major** version. Per-module details and migration notes are in each
module's `CHANGELOG.md`; the shared rules are in
[contract/TRANSPORT-SPEC.md](./contract/TRANSPORT-SPEC.md).

**Versions.** `node`, `node-ws`, `node-mqtt`, `node-grpc`, `node-graphql`,
`node-mcp`, `node-agent`, `mcp-proxy`, `python`, `python-ws`, `python-mqtt`,
`python-grpc`, `python-graphql`, `python-mcp`, `java`, `java-ws`, `java-mqtt`,
`java-grpc`, `java-graphql`, `go`, `go-ws`, `go-mqtt`, `go-grpc`, `go-graphql`
→ **2.0.0**; `python-agent` → **1.0.0**. Go module paths now end in `/v2`
(`github.com/aforoai/SDKs/aforo-metering-sdks/go/v2`, …); `go-grpc` needs Go
1.26+. `node-agent` 2.0.0 includes the never-published 2.0.0 from mirror PR #58.

**Customer identity — breaking (decision 2026-10-26).** Integrations that meter
an incoming request need a customer resolver. Reading a value your API's
callers control (`X-Customer-Id`, gRPC metadata, MCP `_meta.customer_id`, the
MQTT username) needs the explicit `trustCustomerHeader` opt-in. Neither →
construction fails. No fallback to `unknown`, `anonymous` or the agent id.

**One transport core per language.** `go/internal/ingest`,
`node/src/transport-core`, `python/aforo/_transport`,
`java/.../internal/transport`, copied into each variant by
`scripts/sync-transport.sh` (CI checks the copies). One bounded queue and one
sender per client (no thread/goroutine/task per event), batches of 500,
full-jitter retries, `Retry-After` in both forms capped at 60 s, a deadline on
every request, 413 splits the batch, per-event `retryable` failures re-sent
with the same key, requeue behind a breaker after the last retry and on
401/403, `shutdown`/`close` bounded by `shutdownTimeout` with leftovers
reported, `https://` required, API key kept out of logs and `repr`/`toString`.
New drop reasons `shutdown` and `closed`. No gzip: the ingestor does not
decode compressed request bodies yet.

**Protocol fixes.** Go: caller-owned middleware client, `Close(ctx)`,
`statusWriter` Flush/Hijack/Unwrap, GraphQL body cap and GET/APQ metering,
WebSocket OPEN/CLOSE events, gRPC dependency CVEs. Python: fork safety, all
four gRPC shapes + grpc.aio, GraphQL body cap off the event loop, MQTT billed
after success with reconnect debounce, httpx required. Node: no SIGTERM
handler, normalized paths, WebSocket bills a closing connection once, MQTT
billed after the ack, GraphQL metered after the response. Java: SmartLifecycle,
`@ConditionalOnMissingBean`, `getGraphQLContext()`, gRPC call always closed,
`Locale.ROOT`, Maven `autoPublish=false`. mcp-proxy: bearer auth, Host/Origin
checks, child environment allowlist, JSON-RPC batches metered, 1 s quota
timeout with an opt-in fail-closed mode, one session per SSE connection,
bounded tables, non-root image with a real health check.

**Review fixes (2026-10-27).** An independent review compared the four cores
and found them disagreeing on edge cases; the spec's "Edge cases every core
handles the same way" table now settles each one and every core has a test
per row: the request deadline covers reading the response body, redirects are
never followed (a 3xx is an outage), every 5xx is retried, per-event
`retryable` re-sends back off and are capped, breaker cooldown is
`max(250 ms, random(0, ceiling))`, shutdown keeps retrying until its deadline,
every event of a split batch is accounted for, unserializable events are
dropped at `track()`, callbacks may call `flush()`/`close()`, `onError` is typed
by `kind` and `onAccepted` gets the unwrapped body in every language.
**WebSocket (all four languages):** an opened connection is metric
`websocket_api.connection_opened` (frame type `OPEN`), shutdown sends
CONNECTION_CLOSED for connections still open, and an idle sweep
(`connectionIdleTimeout`, default 1 h; negative refused) bounds the
open-connection table.

**Tooling.** Contract v2 (JSON Schema + `transportPolicy`),
`contract/verify-ingestor.mjs` (drift check against the usage-ingestor
source), `mock-ingestor/` (fault-injecting ingestor every suite runs
against), `scripts/check-mirror-sync.sh`, and publish workflows pinned to
SHAs, bound to the release tag, run in protected environments, with SBOM,
vulnerability scan and build-provenance attestation.

## Unreleased — 2026-10-02

### npm scope is `@aforoai` for every package

The seven packages that were named `@aforo/*` are now `@aforoai/*`, matching what is on npm (`@aforoai/metering`, `graphql-metering`, `grpc-metering`, `ws-metering`, `mqtt-metering`, `mcp-metering`, `mcp-proxy`; `@aforoai/agent-metering` already was). The two internal test servers are renamed the same way. Names only: package manifests and lockfiles, imports in docs and examples, log prefixes. Each `package.json` now carries `repository`, `homepage` and `bugs` pointing at `aforoai/SDKs`, which npm provenance requires. No version changes: every version here is already higher than the `1.0.0` on npm and PyPI and the Go `v1.0.0` tags. READMEs and user guides state the minimum version to install.

## Unreleased — 2026-10-01

### Over-long labels from the incoming request are truncated, not dropped (21 modules, patch bump)

An event whose label exceeded an ingestor limit was dropped as `invalid`. For a label that comes from the API consumer's request, that let the consumer avoid metering: a 300-character GraphQL operation name or a 600-character MQTT topic, and the call was never billed.

- **Truncated and still sent:** `endpointPath` 512 and `httpMethod` 16 (core HTTP middlewares); `gqlOperationName` 255; `grpcMethod` 128; `mqttTopic` 500 and `mqttClientId` 128; MCP `toolName` 64 (`node-mcp`, `python-mcp`, `mcp-proxy`); `wsCloseReason` 32 (`python-ws`); a capability name read from the call by `python-agent`'s decorator, 64. The protocol variants truncate in their `record*` methods as well as in the wrappers.
- **Limits** are the ingestor's `@Size` values, counted in UTF-16 code units as the server counts them. A surrogate pair is never split: the cut lands one unit earlier. Go previously cut `endpointPath` at 512 bytes and Python at 512 code points.
- **One WARN per label name** per client (per process in the core middlewares).
- **Still dropped as `invalid`, never altered:** `customerId`, `metricName`, `idempotencyKey`, `productType`, `agentId`, `sessionId`, configuration values such as the gRPC service name, and anything passed to core `track()` / python-agent `record_*()`. An unknown `executionStatus` is still left off the event.
- **Idempotency keys** are built from the untruncated label. A key is never cut: when it would exceed 255, the label inside it is replaced by the SHA-256 hex of its full text (the old code cut the key, in some modules removing its unique tail). Keys of 255 or fewer are built exactly as before. Each key is minted once per event and re-sent unchanged on retry.
- **Versions:** `node`, `python`, `java`, `go` 1.1.2; `node-graphql`, `node-grpc`, `node-mqtt`, `python-graphql`, `python-grpc`, `python-mqtt`, `python-ws`, `java-graphql`, `java-grpc`, `java-mqtt`, `go-graphql`, `go-grpc`, `go-mqtt`, `mcp-proxy` 1.2.2; `node-mcp`, `python-mcp` 1.3.2; `python-agent` 0.3.2. Unchanged: `node-ws`, `java-ws`, `go-ws` (no label is copied from the request), `node-agent`.
- `python-mqtt`: a test fixture now joins in-flight flush threads; one test failed intermittently before.

### One licence: Apache-2.0

`python-agent`, `mcp-test-server` and `agent-test-server` declared MIT; they now declare Apache-2.0 like every other module (manifest licence fields, the python-agent classifier, the two test-server lockfiles and READMEs). The root `LICENSE` is the only licence file. There is no `NOTICE` file and none is required: Apache-2.0 asks for one only when the work ships one. No source file carries a licence header and no third-party code is vendored in this repository.

### Responses are read from the `{success, data}` envelope (24 modules, patch bump)

The ingestor wraps every 2xx JSON body in `{success, data, meta}`. Every client here read response fields at the top level, where they are never present.

- **`mcp-proxy` 1.2.1** — `--quota-enforcement` never denied: `decision` sits under `data`. Fixed; a denied call gets JSON-RPC `-32000` with the server's `reason` and `retryAfterMs`. The check now asks about the customer the call is billed to.
- **All batch senders** (core ×4, protocol variants ×16, `node-mcp`, `python-mcp`, `python-agent`, `mcp-proxy`) — `failed` / `errors[]` in a 2xx response were never seen, so events the ingestor rejected were counted as sent and `onDrop(…, "rejected")` never fired for them. `killedSessionIds` was never seen either (`node-mcp`, `python-mcp`, `python`, `mcp-proxy`).
- A bare (unwrapped) body is still accepted everywhere.
- `contract/ingest-contract.json` gains a `responses` section (envelope, quota check, batch response) derived from `ApiResponseAdvice` and the controllers. The `mcp-proxy` suite loads its fixtures from it; every other suite's main partial-failure fixture now uses the enveloped shape.
- `node-agent` is unchanged (it reads no 2xx body).

### Merge with the public mirror (`aforoai/SDKs@585a54f`)

Ports Gowtham's work from the public repo so this repo holds everything before the first publish. Every module has a new version and its own `CHANGELOG.md`, `USER_GUIDE.md` and README.

- **Auth.** The API key is sent as `X-API-Key`; `Authorization: Bearer` is no longer sent. `X-API-Key` works for every key and every server version.
- **Default host** is `https://api.aforo.ai` (was `ingest.aforo.ai` / `usage-ingestor.aforo.ai`).
- **`productType` on every event.** The production ingestor requires it. Client option plus per-event override; defaults per module are in the README.
- **Field limits.** Events that break an ingestor limit (`customerId` 64, `metricName` 255, `idempotencyKey` 255, `productType` 20, `quantity` 14 integer / 6 decimal digits, per-protocol fields) are stopped before they are buffered. Nothing is truncated: the public repo's truncation of gRPC, GraphQL and MQTT fields was not ported, because a truncated id bills the wrong thing.
- **New drop reason `invalid`.** The public repo threw from `track()` for invalid events. Here they are counted, logged and passed to `onDrop` instead, and `track()` does not throw for event content. Go's `Track` also returns `ErrInvalidEvent`. python-agent's `record_*` methods no longer raise for blank fields.
- **Retries.** A 4xx other than 408/429 is sent once, not three times. 429 honours `Retry-After`. Events the ingestor refuses individually in an accepted batch are counted as `rejected`.
- **Heartbeats** are posted one per request, outside the usage batch, with quantity 1. They used to be buffered with quantity 0, which the ingestor refuses.
- **HTTP middlewares** (Express, Koa, Fastify, Flask, Django, FastAPI, net/http, chi, servlet filter, Spring starter): default metric `api_calls`, metric and customer resolvers, `OPTIONS` not metered, no fallback to the caller's `X-Api-Key` header as customer id.
- **Batch size** capped at 1000 events per request.
- **Idempotency keys** are unchanged in behaviour: one random key per event, created when the event is recorded and reused on retries. Both repos had made this fix independently. mcp-proxy adds a random component so a reused JSON-RPC id cannot collide.
- **Maven groupId is `ai.aforo`** (was `com.aforo`). Java package names stay `com.aforo.*`.
- **java-graphql / java-grpc:** `productType` is a seventh `record(...)` argument. **node-ws:** `durationMs` is sent as `executionDurationMs`. **MQTT SDKs:** connect and disconnect events use `$SYS/clients/<id>/connected|disconnected`.
- **Licence** metadata is Apache-2.0, matching the public repo's `LICENSE`.
- **New at the root:** `PUBLISHING.md`, `VERSIONING.md`, `LICENSE`, CI and publish workflows. Publish and release workflows only run in `aforoai/SDKs`.

Versions: node, python, java, go 1.1.0; the 16 protocol variants, mcp-proxy and node-agent 1.2.0; node-mcp and python-mcp 1.3.0; python-agent 0.3.0.

## Unreleased — 2026-09-30

### Execution status everywhere (outcome-based pricing)

**Review fixes (same day).**
- **Unknown statuses no longer lose the event — all 25 SDKs.** A caller status outside the 11 canonical values (or longer than 20 characters) used to be sent as-is, and the ingestor rejected that event, so its usage was lost. Now it is logged and left off; gRPC, GraphQL and the MCP SDKs send the status they derive instead. Versions: node 1.0.1, python 1.0.1, java 1.0.1; all 16 protocol variants 1.1.1; node-mcp 1.2.1, python-mcp 1.2.1, mcp-proxy 1.1.1, node-agent 1.1.1, python-agent 0.2.1.
- **MCP status resolvers.** An async resolver was ignored and, in Node, a rejecting one could crash the host with an unhandled rejection; it is now logged, its rejection swallowed, and the default used. python-mcp also accepts sync (`def`) handlers — they used to fail every call — and bills `KeyboardInterrupt`/`SystemExit` as `CANCELLED`.
- **mcp-proxy.** Calls are matched by session and JSON-RPC id, so two Streamable HTTP clients both using id `1` no longer overwrite each other (one call was lost, the other billed with the wrong result). Calls still waiting at shutdown are metered once as `CANCELLED`; they were lost. The 5-minute response timeout is configurable (`AFORO_RESPONSE_TIMEOUT_MS`, `--response-timeout-ms`, `aforo.responseTimeoutMs`), and `defaultToolStatus`, `EXECUTION_STATUSES`, `JsonRpcError` and `ToolStatusResolver` are exported.
- **python-agent decorator.** `wrap_capability_handler` billed a cancelled handler as `SUCCESS` and a timeout as `ERROR`; now `CANCELLED` and `TIMEOUT`. node-agent: a `metadata.executionStatus` can no longer override the step's status.
- **python-grpc.** Servers that fail with `context.abort(...)` or `context.set_code(...)` were billed `ERROR` / `SUCCESS`; the status now comes from `context.code()`, e.g. abort with `PERMISSION_DENIED` → `BLOCKED`.
- **go-grpc.** A handler returning `ctx.Err()` was billed `ERROR`; it is now `CANCELLED` / `TIMEOUT`, matching what grpc-go sends the client.
- **GraphQL.** One rule everywhere: `errors` is present unless missing, `null` or `[]`. node-graphql treated a non-array `errors` as none, so a failed request billed `SUCCESS`; its `gqlHasErrors` flag now agrees with the status. python-graphql: parse/validation failures are `VALIDATION_FAILED` (were `ERROR`), and the Strawberry extension uses the `on_operation` hook — the old hooks don't exist in current Strawberry, so it recorded nothing.
- **node-ws.** The connection-level `executionStatus` applies to the close event only, as in Python. It was stamped on the open event and every frame, so an `ERROR` meant for the close made every frame weight 0.
- **python-graphql default customer lookup.** For Strawberry's object context the extractor never read the `x-customer-id` header (an operator-precedence bug), so, with the extension now recording, every event would have gone out without a customer and been skipped. **python-grpc:** `record(status=grpc.StatusCode.X)` is sent as the code's name; the enum wasn't JSON-serializable and failed the whole batch.
- **Java variants.** A size-triggered flush and `close()` could drain the buffer at the same time and split one batch into two requests (flaky java-mqtt / java-ws tests); draining is now serialized.
- **@aforoai/metering (node) ESM build.** `npm run build` failed at the ESM step, and the ESM output couldn't be imported (extensionless imports, no `type: module` marker), so `import '@aforoai/metering'` failed in ESM projects. Both are fixed; CJS is unchanged.

- **node-agent 1.1.0, python-agent 0.2.0.** `ExecutionStatus` now lists all 11 canonical statuses. In Node, `PARTIAL`, `FAILED`, `VALIDATION_FAILED`, `FAILURE`, `PENDING` and `BLOCKED` used to fail to compile. Both SDKs export `EXECUTION_STATUSES`, and a test checks it against `contract/ingest-contract.json`. python-agent now trims and upper-cases the status. A blank or `None` status is left off the event instead of being sent as-is.
- **node-mcp 1.2.0, python-mcp 1.2.0, mcp-proxy 1.1.0.** A tool result with `isError: true` is now `ERROR`; it used to bill as `SUCCESS`, and that is the normal way an MCP tool reports failure. Timeouts (`TimeoutError`, JSON-RPC `-32001`) are `TIMEOUT`. python-mcp: a cancelled call is `CANCELLED`; before, `asyncio.CancelledError` slipped past `except Exception` and billed as `SUCCESS`. mcp-proxy: a call with no response after 5 minutes is now metered once as `TIMEOUT`; it used to be dropped unmetered. Each SDK takes an optional status resolver: `wrapToolHandler(handler, { statusResolver })`, `@wrap_tool_handler(status_resolver=...)`, and `aforo.statusResolver` for the proxy. node-mcp and python-mcp now report one consistent `sdkVersion` (it read 1.0.0 in some events and 1.1.0 in others).
- **All 16 protocol variants 1.1.0** (node / python / java / go × grpc, graphql, ws, mqtt). Each can send `executionStatus`, normalized like the core SDKs. gRPC derives it from the status code and GraphQL from the response (see README). WebSocket and MQTT send it only when you pass it. Endpoints, idempotency keys and the other event fields are unchanged.
