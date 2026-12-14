"""Shared helpers for the LLM usage tests: the contract fixtures, a meter that
captures what it would send, fake provider clients in the shapes the real
SDKs use, and a local HTTP server that answers like the providers."""

from __future__ import annotations

import copy as _copy
import json
import os
import re
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any, Dict, List, Optional

import httpx

from aforo.llm import AforoLlmMeter

FIXTURE_DIR = os.path.normpath(os.path.join(os.path.dirname(__file__), "..", "..", "contract", "llm-fixtures"))

with open(os.path.join(FIXTURE_DIR, "expected.json"), encoding="utf-8") as _fh:
    EXPECTED: Dict[str, Dict[str, Any]] = {k: v for k, v in json.load(_fh).items() if not k.startswith("$")}


def raw(name: str) -> str:
    with open(os.path.join(FIXTURE_DIR, name), encoding="utf-8", newline="") as fh:
        return fh.read()


def load(name: str) -> Any:
    return json.loads(raw(name))


def sse_events(name: str) -> List[Any]:
    """The JSON data of each SSE event, in order ([DONE] dropped). LF and CRLF."""
    out = []
    for block in re.split(r"\r?\n\r?\n", raw(name)):
        data = "\n".join(line[5:].lstrip() for line in re.split(r"\r?\n", block) if line.startswith("data:"))
        if data and data != "[DONE]":
            out.append(json.loads(data))
    return out


def chunks(name: str) -> List[Any]:
    if name.endswith(".sse"):
        return sse_events(name)
    body = load(name)
    return body if isinstance(body, list) else [body]


# ── a meter that captures its posts ─────────────────────────────────────


class Capture:
    """A meter whose transport answers every compound batch with all-success results."""

    def __init__(self, **options: Any) -> None:
        self.batches: List[List[Dict[str, Any]]] = []
        self.drops: List[tuple] = []
        self.status = 202

        def handle(request: httpx.Request) -> httpx.Response:
            events = json.loads(request.content.decode("utf-8"))["events"]
            self.batches.append(events)
            if self.status != 202:
                return httpx.Response(self.status, json={"title": "down"})
            results = [{"correlationId": e["correlationId"], "success": True, "retryable": False} for e in events]
            return httpx.Response(202, json={"success": True, "data": {"results": results}})

        settings = dict(api_key="sk_test_llm_py", base_url="https://ingest.example", compression="none",
                        flush_interval=3600, register_atexit=False, shutdown_timeout=1.0,
                        http_transport=httpx.MockTransport(handle), sleep=lambda s: None,
                        on_drop=lambda events, reason: self.drops.append((reason, events)))
        settings.update(options)
        self.meter = AforoLlmMeter(**settings)

    def events(self) -> List[Dict[str, Any]]:
        self.meter.flush(timeout=5)
        return [e for batch in self.batches for e in batch]

    def close(self) -> None:
        self.meter.shutdown(timeout=2)


def tokens(event: Dict[str, Any]) -> Dict[str, int]:
    return {m["tokenType"]: m["quantity"] for m in event["measurements"]}


# ── fake provider clients (no SDK needed) ───────────────────────────────


class FakeStream:
    """The shape of a Stainless ``Stream``: ``response``, ``_iterator``, ``close``."""

    def __init__(self, items: List[Any], error_after: Optional[int] = None) -> None:
        self.response = object()
        self._items = items
        self._error_after = error_after
        self.closed = False
        self._iterator = self.__stream__()

    def __stream__(self):
        for i, item in enumerate(self._items):
            if self._error_after is not None and i == self._error_after:
                raise ConnectionError("connection cut")
            yield item

    def __iter__(self):
        for item in self._iterator:
            yield item

    def __next__(self):
        return self._iterator.__next__()

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        self.close()

    def close(self) -> None:
        self.closed = True


class FakeAsyncStream:
    """The shape of a Stainless ``AsyncStream``."""

    def __init__(self, items: List[Any], error_after: Optional[int] = None) -> None:
        self.response = object()
        self._items = items
        self._error_after = error_after
        self.closed = False
        self._iterator = self.__stream__()

    async def __stream__(self):
        for i, item in enumerate(self._items):
            if self._error_after is not None and i == self._error_after:
                raise ConnectionError("connection cut")
            yield item

    async def __aiter__(self):
        async for item in self._iterator:
            yield item

    async def __anext__(self):
        return await self._iterator.__anext__()

    async def __aenter__(self):
        return self

    async def __aexit__(self, *exc):
        await self.close()

    async def close(self) -> None:
        self.closed = True


class _Node:
    pass


class FakeOpenAI:
    """``chat.completions.create`` and ``responses.create`` answering from the fixtures."""

    def __init__(self, is_async: bool = False, error_after: Optional[int] = None, fail: Optional[Exception] = None) -> None:
        self.calls: List[Dict[str, Any]] = []
        self._async, self._error_after, self._fail = is_async, error_after, fail
        self.base_url = "https://api.openai.com/v1/"  # like the real client: a trusted host
        self.chat = _Node()
        self.chat.completions = _Node()
        self.chat.completions.create = self._chat
        self.responses = _Node()
        self.responses.create = self._responses

    def copy(self, **options: Any) -> "FakeOpenAI":
        return FakeOpenAI(self._async, self._error_after, self._fail)

    with_options = copy

    def _answer(self, kwargs: Dict[str, Any], body: Any, stream_items: List[Any]) -> Any:
        self.calls.append(kwargs)
        if self._fail is not None:
            raise self._fail
        if kwargs.get("stream"):
            stream_cls = FakeAsyncStream if self._async else FakeStream
            result: Any = stream_cls(_copy.deepcopy(stream_items), self._error_after)
        else:
            result = _copy.deepcopy(body)
        if not self._async:
            return result

        async def later():
            return result

        return later()

    def _chat(self, **kwargs: Any) -> Any:
        usage = (kwargs.get("stream_options") or {}).get("include_usage") is True
        stream = "openai-chat-stream.sse" if usage else "openai-chat-stream-no-usage.sse"
        return self._answer(kwargs, load("openai-chat.json"), sse_events(stream))

    def _responses(self, **kwargs: Any) -> Any:
        return self._answer(kwargs, load("openai-responses.json"), sse_events("openai-responses-stream.sse"))


class FakeAnthropic:
    def __init__(self, stream_fixture: str = "anthropic-messages-stream.sse", body_fixture: str = "anthropic-messages.json",
                 error_after: Optional[int] = None) -> None:
        self.calls: List[Dict[str, Any]] = []
        self._stream_fixture, self._body_fixture, self._error_after = stream_fixture, body_fixture, error_after
        self.base_url = "https://api.anthropic.com"
        self.messages = _Node()
        self.messages.create = self._create
        self.beta = _Node()
        self.beta.messages = _Node()
        self.beta.messages.create = self._create

    def _create(self, **kwargs: Any) -> Any:
        self.calls.append(kwargs)
        if kwargs.get("stream"):
            return FakeStream(sse_events(self._stream_fixture), self._error_after)
        return load(self._body_fixture)


class FakeGemini:
    """``models`` and ``aio.models``. The sync stream is a generator function,
    like google-genai's: its request goes out on the first next()."""

    def __init__(self, fail_stream: Optional[Exception] = None) -> None:
        self.calls: List[Dict[str, Any]] = []
        self._fail_stream = fail_stream
        self._api_client = _Node()
        self._api_client._http_options = _Node()
        self._api_client._http_options.base_url = "https://generativelanguage.googleapis.com/"
        self.models = _Node()
        self.models.generate_content = self._generate
        self.models.generate_content_stream = self._stream
        self.aio = _Node()
        self.aio.models = _Node()
        self.aio.models.generate_content = self._agenerate
        self.aio.models.generate_content_stream = self._astream

    def _generate(self, **kwargs: Any) -> Any:
        self.calls.append(kwargs)
        return load("gemini-generate.json")

    def _stream(self, **kwargs: Any):
        self.calls.append(kwargs)
        if self._fail_stream is not None:
            raise self._fail_stream
        for chunk in sse_events("gemini-stream.sse"):
            yield chunk

    async def _agenerate(self, **kwargs: Any) -> Any:
        return self._generate(**kwargs)

    async def _astream(self, **kwargs: Any):
        self.calls.append(kwargs)

        async def gen():
            for chunk in sse_events("gemini-stream.sse"):
                yield chunk

        return gen()


# ── a local server answering like the providers (for the real SDKs) ─────


class FakeProviderServer:
    """Serves the fixtures on the providers' paths. ``queue`` holds one-off
    replies: ``{"status", "body", "content_type", "cut_after_events"}``."""

    def __init__(self) -> None:
        self.seen: List[Dict[str, Any]] = []
        self.queue: List[Dict[str, Any]] = []
        owner = self

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, *args: Any) -> None:  # quiet
                pass

            def date_time_string(self, timestamp: Any = None) -> str:
                # The Gemini SDK puts response headers on every chunk: a real Date would
                # make two identical answers differ when the calls fall in different seconds.
                return "Fri, 11 Dec 2026 00:00:00 GMT"

            def do_POST(self) -> None:  # noqa: N802
                length = int(self.headers.get("content-length") or 0)
                body = json.loads(self.rfile.read(length) or b"{}")
                owner.seen.append({"path": self.path, "body": body})
                reply = owner.queue.pop(0) if owner.queue else owner.default_reply(self.path, body)
                status = reply.get("status", 200)
                content_type = reply.get("content_type", "application/json")
                payload = reply["body"]
                if content_type == "text/event-stream":
                    events = re.split(r"(?<=\n\n)", payload)
                    cut = reply.get("cut_after_events")
                    # Chunked, so a cut is an incomplete body (as on the network),
                    # not a clean end of a close-delimited one.
                    self.send_response(status)
                    self.send_header("content-type", content_type)
                    self.send_header("transfer-encoding", "chunked")
                    self.send_header("connection", "close")
                    self.end_headers()
                    for i, event in enumerate(e for e in events if e):
                        if cut is not None and i >= cut:
                            self.wfile.flush()
                            self.connection.shutdown(2)
                            self.close_connection = True
                            return
                        data = event.encode("utf-8")
                        self.wfile.write(b"%x\r\n%s\r\n" % (len(data), data))
                        self.wfile.flush()
                    self.wfile.write(b"0\r\n\r\n")
                    self.close_connection = True
                    return
                data = payload.encode("utf-8")
                self.send_response(status)
                self.send_header("content-type", content_type)
                self.send_header("content-length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

        self._server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self._server.daemon_threads = True
        self._thread = threading.Thread(target=self._server.serve_forever, daemon=True)
        self._thread.start()
        self.url = f"http://127.0.0.1:{self._server.server_address[1]}"

    @staticmethod
    def sse(name: str, **extra: Any) -> Dict[str, Any]:
        return {"body": raw(name), "content_type": "text/event-stream", **extra}

    @staticmethod
    def json_reply(name: str, **extra: Any) -> Dict[str, Any]:
        return {"body": raw(name), **extra}

    def default_reply(self, path: str, body: Dict[str, Any]) -> Dict[str, Any]:
        stream = body.get("stream") is True
        if path.endswith("/chat/completions"):
            if not stream:
                return self.json_reply("openai-chat.json")
            usage = (body.get("stream_options") or {}).get("include_usage") is True
            return self.sse("openai-chat-stream.sse" if usage else "openai-chat-stream-no-usage.sse")
        if path.endswith("/responses"):
            return self.sse("openai-responses-stream.sse") if stream else self.json_reply("openai-responses.json")
        if "/messages" in path:
            return self.sse("anthropic-messages-stream.sse") if stream else self.json_reply("anthropic-messages.json")
        if ":streamGenerateContent" in path:
            return self.sse("gemini-stream.sse")
        if ":generateContent" in path:
            return self.json_reply("gemini-generate.json")
        return {"status": 404, "body": json.dumps({"error": {"message": f"no route {path}"}})}

    def close(self) -> None:
        self._server.shutdown()
        self._server.server_close()
