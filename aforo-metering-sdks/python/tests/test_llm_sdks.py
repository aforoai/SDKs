"""The wrappers on the real provider SDKs (openai, anthropic, google-genai),
talking to a local server that answers from the shared fixtures. Each test is
skipped when its SDK is not installed. No real provider, no real key.

The core check: a wrapped client gives the caller exactly what the unwrapped
client gives (responses, stream chunks in order, errors)."""

from __future__ import annotations

import gc

import pytest

from .llm_support import EXPECTED, Capture, FakeProviderServer, raw, tokens

CHAT = {"model": "gpt-4.1", "messages": [{"role": "user", "content": "Why is the sky blue? Answer in one line."}]}
KEY = "test-key-not-real"


@pytest.fixture(scope="module")
def server():
    s = FakeProviderServer()
    yield s
    s.close()


@pytest.fixture
def cap(server):
    server.seen.clear()
    server.queue.clear()
    c = Capture()
    yield c
    c.close()


def dumps(items):
    return [item.to_dict() if hasattr(item, "to_dict") else item.model_dump() for item in items]


class TestOpenAI:
    @pytest.fixture(autouse=True)
    def sdk(self):
        self.openai = pytest.importorskip("openai")

    def client(self, server, **kw):
        return self.openai.OpenAI(api_key=KEY, base_url=f"{server.url}/v1", max_retries=kw.pop("max_retries", 0), **kw)

    def test_non_streamed_response_is_unchanged(self, server, cap):
        plain = self.client(server).chat.completions.create(**CHAT)
        wrapped = cap.meter.wrap_openai(self.client(server), customer="c").chat.completions.create(**CHAT)
        assert type(wrapped) is type(plain) and wrapped.to_dict() == plain.to_dict()
        assert tokens(cap.events()[0]) == EXPECTED["openai-chat.json"]["tokens"]

    def test_injected_include_usage_is_invisible_to_the_caller(self, server, cap):
        client = cap.meter.wrap_openai(self.client(server), customer="c")
        stream = client.chat.completions.create(**CHAT, stream=True)
        assert type(stream).__name__ == "Stream"
        wrapped = dumps(stream)
        assert server.seen[0]["body"]["stream_options"] == {"include_usage": True}
        plain = dumps(self.client(server).chat.completions.create(**CHAT, stream=True))
        assert server.seen[1]["body"].get("stream_options") is None
        assert wrapped == plain  # what the caller would have got without the option
        assert tokens(cap.events()[0]) == {"INPUT": 40, "OUTPUT": 11}

    def test_the_callers_own_include_usage(self, server, cap):
        args = dict(CHAT, stream=True, stream_options={"include_usage": True})
        wrapped = dumps(cap.meter.wrap_openai(self.client(server), customer="c").chat.completions.create(**args))
        plain = dumps(self.client(server).chat.completions.create(**args))
        assert wrapped == plain and wrapped[-1]["usage"]["prompt_tokens"] == 40

    def test_break_inside_with_sends_one_aborted_event(self, server, cap):
        client = cap.meter.wrap_openai(self.client(server), customer="c")
        with client.chat.completions.create(**CHAT, stream=True) as stream:
            for i, _ in enumerate(stream):
                if i == 1:
                    break
        [event] = cap.events()
        assert event["metadata"]["tokens_estimated_reason"] == "aborted"

    def test_dropping_a_stream_after_a_break(self, server, cap):
        client = cap.meter.wrap_openai(self.client(server), customer="c")
        stream = client.chat.completions.create(**CHAT, stream=True)
        for _ in stream:
            break
        del stream
        gc.collect()
        assert len(cap.events()) == 1

    def test_network_cut_gives_the_caller_the_same_error(self, server, cap):
        def drain(stream):
            try:
                for _ in stream:
                    pass
            except Exception as exc:  # noqa: BLE001 - comparing what the SDK raises
                return exc
            return None

        server.queue.append(FakeProviderServer.sse("openai-chat-stream.sse", cut_after_events=4))
        wrapped = drain(cap.meter.wrap_openai(self.client(server), customer="c").chat.completions.create(**CHAT, stream=True))
        server.queue.append(FakeProviderServer.sse("openai-chat-stream.sse", cut_after_events=4))
        plain = drain(self.client(server).chat.completions.create(**CHAT, stream=True))
        assert wrapped is not None and type(wrapped) is type(plain) and str(wrapped) == str(plain)
        assert cap.events()[0]["metadata"]["tokens_estimated_reason"] == "error"

    def test_a_refused_request_raises_the_sdk_error_and_bills_nothing(self, server, cap):
        server.queue.append({"status": 400, "body": '{"error": {"message": "bad request", "type": "invalid_request_error"}}'})
        with pytest.raises(self.openai.BadRequestError):
            cap.meter.wrap_openai(self.client(server), customer="c").chat.completions.create(**CHAT)
        assert cap.events() == [] and cap.meter.stats.open_calls == 0

    def test_a_retry_inside_the_client_is_one_event(self, server, cap):
        server.queue.append({"status": 500, "body": '{"error": {"message": "oops"}}'})
        client = cap.meter.wrap_openai(self.client(server, max_retries=1), customer="c")
        client.chat.completions.create(**CHAT)
        assert len(server.seen) == 2 and len(cap.events()) == 1

    def test_raw_responses_are_passed_through_unmetered(self, server, cap):
        client = cap.meter.wrap_openai(self.client(server), customer="c")
        raw_response = client.chat.completions.with_raw_response.create(**CHAT)
        assert raw_response.parse().id == "chatcmpl-AFX1fixture0001"
        assert cap.events() == []

    def test_with_options_returns_a_metered_client(self, server, cap):
        client = cap.meter.wrap_openai(self.client(server), customer="c")
        client.with_options(timeout=5).responses.create(model="o4-mini", input="x")
        assert tokens(cap.events()[0]) == EXPECTED["openai-responses.json"]["tokens"]

    async def test_async_client(self, server, cap):
        client = cap.meter.wrap_openai(self.openai.AsyncOpenAI(api_key=KEY, base_url=f"{server.url}/v1", max_retries=0),
                                       customer="c")
        response = await client.chat.completions.create(**CHAT)
        assert response.id == "chatcmpl-AFX1fixture0001"
        stream = await client.responses.create(model="o4-mini", input="x", stream=True)
        assert type(stream).__name__ == "AsyncStream"
        types = [event.type async for event in stream]
        assert types[-1] == "response.completed"
        assert [tokens(e) for e in cap.events()] == [EXPECTED["openai-chat.json"]["tokens"],
                                                     EXPECTED["openai-responses-stream.sse"]["tokens"]]


class TestAnthropic:
    @pytest.fixture(autouse=True)
    def sdk(self):
        self.anthropic = pytest.importorskip("anthropic")

    def client(self, server):
        return self.anthropic.Anthropic(api_key=KEY, base_url=server.url, max_retries=0)

    ARGS = {"model": "claude-sonnet-4-5", "max_tokens": 100, "messages": [{"role": "user", "content": "Summarize."}]}

    def test_non_streamed_and_streamed_unchanged(self, server, cap):
        client = cap.meter.wrap_anthropic(self.client(server), customer="c")
        assert client.messages.create(**self.ARGS).to_dict() == self.client(server).messages.create(**self.ARGS).to_dict()
        wrapped = dumps(client.messages.create(**self.ARGS, stream=True))
        assert wrapped == dumps(self.client(server).messages.create(**self.ARGS, stream=True))
        events = cap.events()
        assert [tokens(e) for e in events] == [EXPECTED["anthropic-messages.json"]["tokens"],
                                               EXPECTED["anthropic-messages-stream.sse"]["tokens"]]

    def test_provider_error_mid_stream(self, server, cap):
        server.queue.append(FakeProviderServer.sse("anthropic-messages-stream-error.sse"))
        stream = cap.meter.wrap_anthropic(self.client(server), customer="c").messages.create(**self.ARGS, stream=True)
        with pytest.raises(self.anthropic.APIError):
            for _ in stream:
                pass
        [event] = cap.events()
        assert tokens(event) == {"INPUT": 30, "OUTPUT": 5, "CACHE_READ": 4096}
        assert event["metadata"]["tokens_estimated_reason"] == "error"

    def test_thinking_stream_and_beta(self, server, cap):
        server.queue.append(FakeProviderServer.sse("anthropic-messages-stream-thinking.sse"))
        client = cap.meter.wrap_anthropic(self.client(server), customer="c")
        list(client.messages.create(**self.ARGS, stream=True))
        client.beta.messages.create(**self.ARGS)
        assert [tokens(e) for e in cap.events()] == [{"INPUT": 20, "OUTPUT": 150, "REASONING": 350},
                                                     EXPECTED["anthropic-messages.json"]["tokens"]]


class TestGemini:
    @pytest.fixture(autouse=True)
    def sdk(self):
        self.genai = pytest.importorskip("google.genai")
        self.types = pytest.importorskip("google.genai.types")

    def client(self, server):
        return self.genai.Client(api_key=KEY, http_options=self.types.HttpOptions(base_url=server.url))

    def test_generate_and_stream_unchanged(self, server, cap):
        client = cap.meter.wrap_gemini(self.client(server), customer="g")
        plain = self.client(server)
        assert client.models.generate_content(model="gemini-2.5-flash", contents="x").model_dump() == \
            plain.models.generate_content(model="gemini-2.5-flash", contents="x").model_dump()
        wrapped = [c.model_dump() for c in client.models.generate_content_stream(model="gemini-2.5-flash", contents="x")]
        assert wrapped == [c.model_dump() for c in plain.models.generate_content_stream(model="gemini-2.5-flash", contents="x")]
        assert [tokens(e) for e in cap.events()] == [EXPECTED["gemini-generate.json"]["tokens"],
                                                     EXPECTED["gemini-stream.sse"]["tokens"]]

    async def test_aio_models(self, server, cap):
        client = cap.meter.wrap_gemini(self.client(server), customer="g")
        response = await client.aio.models.generate_content(model="gemini-2.5-flash", contents="x")
        assert response.response_id == "gemfixture0006"
        stream = await client.aio.models.generate_content_stream(model="gemini-2.5-flash", contents="x")
        texts = [chunk.text async for chunk in stream]
        assert "".join(t or "" for t in texts) == "Roses are red, violets are blue."
        assert len(cap.events()) == 2

    def test_a_refused_stream_bills_nothing(self, server, cap):
        server.queue.append({"status": 403, "body": '{"error": {"code": 403, "message": "denied", "status": "PERMISSION_DENIED"}}'})
        stream = cap.meter.wrap_gemini(self.client(server), customer="g").models.generate_content_stream(
            model="gemini-2.5-flash", contents="x")
        with pytest.raises(Exception):
            next(iter(stream))
        assert cap.events() == []


def test_fixtures_are_read_from_the_contract():
    assert raw("openai-chat.json").startswith("{")
