"""AforoLlmMeter with fake clients in the provider SDKs' shapes (no SDK needed):
one event per call, streams passed through unchanged, early ends estimated,
identity, and metering failures that never reach the caller."""

from __future__ import annotations

import asyncio
import gc
import time

import pytest

from aforo.llm import AforoLlmMeter, aforo_context, current_aforo_context, customer_from_context
from aforo.llm.ids import correlation_id_for

from .llm_support import EXPECTED, Capture, FakeAnthropic, FakeGemini, FakeOpenAI, load, sse_events, tokens

CHAT = {"model": "gpt-4.1", "messages": [{"role": "user", "content": "Why is the sky blue? Answer in one line."}]}


@pytest.fixture
def cap():
    c = Capture()
    yield c
    c.close()


def chat_stream_without_usage():
    return sse_events("openai-chat-stream-no-usage.sse")


class TestConstruction:
    def test_a_customer_is_required(self, cap):
        with pytest.raises(ValueError, match="needs a customer"):
            cap.meter.wrap_openai(FakeOpenAI(), customer="  ")
        with pytest.raises(ValueError, match="needs a customer"):
            cap.meter.wrap_anthropic(FakeAnthropic(), customer=None)

    def test_wrap_returns_the_same_client_and_refuses_twice(self, cap):
        client = FakeOpenAI()
        assert cap.meter.wrap_openai(client, customer="c") is client
        assert client.chat.completions.create.__wrapped__ is not None
        with pytest.raises(ValueError, match="already metered"):
            cap.meter.wrap_openai(client, customer="c")

    def test_the_wrong_client_is_refused(self, cap):
        with pytest.raises(TypeError, match="wrap_openai"):
            cap.meter.wrap_openai(FakeAnthropic(), customer="c")
        with pytest.raises(TypeError, match="wrap_gemini"):
            cap.meter.wrap_gemini(FakeOpenAI(), customer="c")
        with pytest.raises(TypeError, match="wrap_anthropic"):
            cap.meter.wrap_anthropic(FakeGemini(), customer="c")

    def test_metric_names_are_checked(self):
        with pytest.raises(ValueError, match="unknown token type"):
            AforoLlmMeter(api_key="k", base_url="https://x.example", metric_names={"PROMPT": "x"}, register_atexit=False)
        with pytest.raises(ValueError, match="non-empty"):
            AforoLlmMeter(api_key="k", base_url="https://x.example", metric_names={"INPUT": ""}, register_atexit=False)

    def test_resolver_types_are_checked(self, cap):
        with pytest.raises(ValueError, match="agent_id"):
            cap.meter.wrap_openai(FakeOpenAI(), customer="c", agent_id=42)


class TestOpenAIChat:
    def test_non_streamed_one_event_with_disjoint_counts(self, cap):
        client = cap.meter.wrap_openai(FakeOpenAI(), customer="cust_1")
        response = client.chat.completions.create(**CHAT)
        assert response == load("openai-chat.json")
        [event] = cap.events()
        assert event["correlationId"] == "55a1e42a-3d95-5321-bd4c-9f9fcb9c6208"
        assert event["idempotencyKey"] == event["correlationId"]
        assert (event["customerId"], event["model"], event["provider"], event["productType"]) == \
            ("cust_1", "o4-mini-2025-04-16", "openai", "API")
        assert event["metadata"] == {"llm_api": "openai.chat.completions", "stream": False,
                                     "response_id": "chatcmpl-AFX1fixture0001", "service_tier": "default"}
        assert [(m["tokenType"], m["metricName"], m["quantity"], m["unit"]) for m in event["measurements"]] == [
            ("INPUT", "Agent Input Tokens", 176, "tokens"), ("OUTPUT", "Agent Output Tokens", 172, "tokens"),
            ("CACHE_READ", "Agent Cache Read Tokens", 1024, "tokens"), ("REASONING", "Agent Reasoning Tokens", 128, "tokens")]
        assert event["occurredAt"].endswith("Z")

    def test_stream_gets_include_usage_and_the_caller_sees_what_it_would_have(self, cap):
        fake = FakeOpenAI()
        client = cap.meter.wrap_openai(fake, customer="c")
        params = dict(CHAT, stream=True)
        seen = list(client.chat.completions.create(**params))
        assert fake.calls[0]["stream_options"] == {"include_usage": True}
        assert "stream_options" not in params
        expected = [{k: v for k, v in c.items() if k != "usage"} for c in sse_events("openai-chat-stream.sse") if c["choices"]]
        assert seen == expected
        assert seen == [{k: v for k, v in c.items() if k != "usage"} for c in chat_stream_without_usage()]
        [event] = cap.events()
        assert tokens(event) == {"INPUT": 40, "OUTPUT": 11}
        assert event["metadata"]["stream"] is True and "tokens_estimated" not in event["metadata"]

    def test_the_callers_own_include_usage_is_left_alone(self, cap):
        fake = FakeOpenAI()
        client = cap.meter.wrap_openai(fake, customer="c")
        seen = list(client.chat.completions.create(**CHAT, stream=True, stream_options={"include_usage": True}))
        assert seen == sse_events("openai-chat-stream.sse")
        assert tokens(cap.events()[0]) == {"INPUT": 40, "OUTPUT": 11}

    @pytest.mark.parametrize("extra,inject", [({"stream_options": {"include_usage": False}}, True), ({}, False)])
    def test_no_usage_in_the_stream_is_estimated(self, cap, extra, inject):
        fake = FakeOpenAI()
        client = cap.meter.wrap_openai(fake, customer="c", inject_stream_usage=inject)
        for _ in client.chat.completions.create(**CHAT, stream=True, **extra):
            pass
        assert (fake.calls[0].get("stream_options") or {}).get("include_usage", False) is False
        [event] = cap.events()
        assert tokens(event) == {"INPUT": 10, "OUTPUT": EXPECTED["openai-chat-stream-no-usage.sse"]["estimatedOutput"]}
        assert event["metadata"]["tokens_estimated"] is True
        assert event["metadata"]["tokens_estimated_reason"] == "no_usage"
        assert event["metadata"]["tokens_estimated_types"] == "INPUT,OUTPUT"

    def test_closing_a_stream_early_sends_one_estimated_event(self, cap):
        client = cap.meter.wrap_openai(FakeOpenAI(), customer="c")
        with client.chat.completions.create(**CHAT, stream=True) as stream:
            for i, _ in enumerate(stream):
                if i == 2:
                    break
        events = cap.events()
        assert len(events) == 1
        assert events[0]["metadata"]["tokens_estimated_reason"] == "aborted"
        assert events[0]["correlationId"] == correlation_id_for("openai", "chatcmpl-AFX1fixture0002")
        assert stream.closed is True

    def test_a_stream_dropped_unfinished_is_sent_once_from_the_deferred_queue(self, cap):
        client = cap.meter.wrap_openai(FakeOpenAI(), customer="c")
        stream = client.chat.completions.create(**CHAT, stream=True)
        next(iter(stream))
        del stream
        gc.collect()
        events = cap.events()
        assert len(events) == 1 and events[0]["metadata"]["tokens_estimated_reason"] == "aborted"
        assert cap.meter.stats.open_calls == 0

    def test_an_error_mid_stream_reaches_the_caller_and_is_estimated(self, cap):
        client = cap.meter.wrap_openai(FakeOpenAI(error_after=3), customer="c")
        stream = client.chat.completions.create(**CHAT, stream=True)
        with pytest.raises(ConnectionError, match="connection cut"):
            for _ in stream:
                pass
        [event] = cap.events()
        assert event["metadata"]["tokens_estimated_reason"] == "error"

    def test_a_refused_call_raises_the_provider_error_and_sends_nothing(self, cap):
        client = cap.meter.wrap_openai(FakeOpenAI(fail=PermissionError("401")), customer="c")
        with pytest.raises(PermissionError):
            client.chat.completions.create(**CHAT)
        assert cap.events() == [] and cap.meter.stats.open_calls == 0

    def test_the_same_response_twice_is_metered_once(self, cap):
        client = cap.meter.wrap_openai(FakeOpenAI(), customer="c")
        client.chat.completions.create(**CHAT)
        client.chat.completions.create(**CHAT)
        assert len(cap.events()) == 1

    def test_a_stream_never_read_is_sent_at_shutdown_as_abandoned(self):
        c = Capture()
        stream = c.meter.wrap_openai(FakeOpenAI(), customer="c").chat.completions.create(**CHAT, stream=True)
        assert c.meter.stats.open_calls == 1
        c.meter.shutdown(timeout=2)
        [event] = [e for batch in c.batches for e in batch]
        assert event["metadata"]["tokens_estimated_reason"] == "abandoned"
        assert tokens(event) == {"INPUT": 10}
        assert event["metadata"]["tokens_estimated_types"] == "INPUT"
        del stream

    def test_raw_response_calls_are_not_metered(self, cap):
        fake = FakeOpenAI()
        client = cap.meter.wrap_openai(fake, customer="c")
        client.chat.completions.create(**CHAT, extra_headers={"X-Stainless-Raw-Response": "raw"})
        assert len(fake.calls) == 1 and cap.events() == []

    def test_copies_of_the_client_are_metered(self, cap):
        client = cap.meter.wrap_openai(FakeOpenAI(), customer="c")
        other = client.with_options(timeout=5)
        assert other is not client
        other.responses.create(model="o4-mini", input="x")
        assert tokens(cap.events()[0]) == EXPECTED["openai-responses.json"]["tokens"]


class TestOpenAIResponsesAndAsync:
    def test_responses_streamed_and_not_give_the_same_counts(self, cap):
        client = cap.meter.wrap_openai(FakeOpenAI(), customer="c")
        assert client.responses.create(model="o4-mini", input="x")["id"] == "resp_fixture0003"
        types = [e["type"] for e in client.responses.create(model="o4-mini", input="x", stream=True)]
        assert types == [e["type"] for e in sse_events("openai-responses-stream.sse")]
        events = cap.events()
        assert len(events) == 1  # the same response id
        assert tokens(events[0]) == EXPECTED["openai-responses.json"]["tokens"]

    async def test_async_client_non_streamed_and_streamed(self, cap):
        client = cap.meter.wrap_openai(FakeOpenAI(is_async=True), customer="c")
        response = await client.chat.completions.create(**CHAT)
        assert response["id"] == "chatcmpl-AFX1fixture0001"
        stream = await client.chat.completions.create(**CHAT, stream=True)
        seen = [chunk async for chunk in stream]
        assert len(seen) == len([c for c in sse_events("openai-chat-stream.sse") if c["choices"]])
        assert [tokens(e) for e in cap.events()] == [EXPECTED["openai-chat.json"]["tokens"], {"INPUT": 40, "OUTPUT": 11}]

    async def test_async_close_and_cancel_end_the_call(self, cap):
        client = cap.meter.wrap_openai(FakeOpenAI(is_async=True), customer="c")
        async with await client.chat.completions.create(**CHAT, stream=True) as stream:
            async for _ in stream:
                break
        assert stream.closed is True
        assert cap.events()[0]["metadata"]["tokens_estimated_reason"] == "aborted"

    async def test_async_error_mid_stream(self, cap):
        client = cap.meter.wrap_openai(FakeOpenAI(is_async=True, error_after=2), customer="c")
        stream = await client.chat.completions.create(**CHAT, stream=True)
        with pytest.raises(ConnectionError):
            async for _ in stream:
                pass
        assert cap.events()[0]["metadata"]["tokens_estimated_reason"] == "error"

    async def test_async_refused_call(self, cap):
        client = cap.meter.wrap_openai(FakeOpenAI(is_async=True, fail=TimeoutError("t")), customer="c")
        with pytest.raises(TimeoutError):
            await client.chat.completions.create(**CHAT)
        assert cap.events() == [] and cap.meter.stats.open_calls == 0


class TestAnthropic:
    def test_non_streamed_and_streamed(self, cap):
        client = cap.meter.wrap_anthropic(FakeAnthropic(), customer="c")
        assert client.messages.create(model="claude-sonnet-4-5", max_tokens=10, messages=[{"role": "user", "content": "x"}]) == \
            load("anthropic-messages.json")
        types = [e["type"] for e in client.messages.create(model="claude-sonnet-4-5", max_tokens=10, stream=True,
                                                         messages=[{"role": "user", "content": "x"}])]
        assert types == [e["type"] for e in sse_events("anthropic-messages-stream.sse")]
        events = cap.events()
        assert [tokens(e) for e in events] == [EXPECTED["anthropic-messages.json"]["tokens"],
                                               EXPECTED["anthropic-messages-stream.sse"]["tokens"]]
        assert events[0]["metadata"]["service_tier"] == "standard"

    def test_thinking_is_reasoning(self, cap):
        client = cap.meter.wrap_anthropic(FakeAnthropic("anthropic-messages-stream-thinking.sse"), customer="c")
        list(client.messages.create(model="m", max_tokens=10, stream=True, messages=[]))
        assert tokens(cap.events()[0]) == {"INPUT": 20, "OUTPUT": 150, "REASONING": 350}

    def test_error_mid_stream_keeps_the_reported_input(self, cap):
        # The SDK raises at the stream's error event: cut it there.
        at = [e["type"] for e in sse_events("anthropic-messages-stream-error.sse")].index("error")
        client = cap.meter.wrap_anthropic(FakeAnthropic("anthropic-messages-stream-error.sse", error_after=at), customer="c")
        with pytest.raises(ConnectionError):
            list(client.messages.create(model="m", max_tokens=10, stream=True, messages=[{"role": "user", "content": "Hi"}]))
        [event] = cap.events()
        assert tokens(event) == {"INPUT": 30, "OUTPUT": 5, "CACHE_READ": 4096}
        assert event["metadata"]["tokens_estimated_types"] == "OUTPUT"

    def test_beta_messages(self, cap):
        client = cap.meter.wrap_anthropic(FakeAnthropic(), customer="c")
        client.beta.messages.create(model="m", max_tokens=10, messages=[])
        assert tokens(cap.events()[0]) == EXPECTED["anthropic-messages.json"]["tokens"]


class TestGemini:
    def test_generate_and_stream(self, cap):
        client = cap.meter.wrap_gemini(FakeGemini(), customer="g")
        assert client.models.generate_content(model="gemini-2.5-flash", contents="x")["responseId"] == "gemfixture0006"
        parts = [c["candidates"][0]["content"]["parts"][0]["text"]
                 for c in client.models.generate_content_stream(model="gemini-2.5-flash", contents="x")]
        assert "".join(parts) == "Roses are red, violets are blue."
        events = cap.events()
        assert [tokens(e) for e in events] == [EXPECTED["gemini-generate.json"]["tokens"], EXPECTED["gemini-stream.sse"]["tokens"]]
        assert {e["provider"] for e in events} == {"google"}

    def test_a_stream_whose_request_fails_sends_nothing(self, cap):
        client = cap.meter.wrap_gemini(FakeGemini(fail_stream=PermissionError("403")), customer="g")
        stream = client.models.generate_content_stream(model="m", contents="x")
        with pytest.raises(PermissionError):
            next(stream)
        assert cap.events() == [] and cap.meter.stats.open_calls == 0

    def test_a_stream_left_early_keeps_the_reported_counts(self, cap):
        client = cap.meter.wrap_gemini(FakeGemini(), customer="g")
        stream = client.models.generate_content_stream(model="m", contents="x")
        next(stream)
        stream.close()
        del stream
        gc.collect()
        [event] = cap.events()
        assert event["metadata"]["tokens_estimated_reason"] == "aborted"
        assert "tokens_estimated_types" not in event["metadata"]  # the partial count (3) beat the estimate (2)
        assert tokens(event) == {"INPUT": 12, "OUTPUT": 3}

    async def test_async_models(self, cap):
        client = cap.meter.wrap_gemini(FakeGemini(), customer="g")
        assert (await client.aio.models.generate_content(model="m", contents="x"))["responseId"] == "gemfixture0006"
        stream = await client.aio.models.generate_content_stream(model="m", contents="x")
        assert len([c async for c in stream]) == len(sse_events("gemini-stream.sse"))
        assert len(cap.events()) == 2


class TestIdentityAndIsolation:
    def test_context_gives_customer_agent_session_and_trace(self, cap):
        client = cap.meter.wrap_openai(FakeOpenAI(), customer=customer_from_context)
        with aforo_context(customer_id="ctx_cust", agent_id="agent_7"):
            with aforo_context(session_id="sess_1", trace_id="trace_1"):
                assert current_aforo_context().customer_id == "ctx_cust"
                client.chat.completions.create(**CHAT)
        assert current_aforo_context() is None
        [event] = cap.events()
        assert event["customerId"] == "ctx_cust" and event["productType"] == "API"
        assert {k: event["metadata"][k] for k in ("agent_id", "session_id", "trace_id")} == \
            {"agent_id": "agent_7", "session_id": "sess_1", "trace_id": "trace_1"}

    async def test_each_task_sees_its_own_context(self, cap):
        client = cap.meter.wrap_openai(FakeOpenAI(is_async=True), customer=customer_from_context)

        async def one(customer):
            with aforo_context(customer_id=customer):
                await asyncio.sleep(0)
                return await client.responses.create(model="m", input=customer)

        await asyncio.gather(one("a"), one("b"))
        # Same fixture id: the second is a duplicate; the first carries its own customer.
        assert [e["customerId"] for e in cap.events()] in (["a"], ["b"])

    def test_ai_agent_product_type_with_its_own_resolvers(self, cap):
        client = cap.meter.wrap_anthropic(FakeAnthropic(), customer="c", product_type="AI_AGENT",
                                          agent_id="agent_9", session_id=lambda call: f"sess-{call.api}")
        client.messages.create(model="m", max_tokens=1, messages=[])
        [event] = cap.events()
        assert event["productType"] == "AI_AGENT"
        assert (event["metadata"]["agent_id"], event["metadata"]["session_id"]) == ("agent_9", "sess-anthropic.messages")

    def test_no_customer_runs_the_call_and_drops_the_event(self, cap):
        client = cap.meter.wrap_openai(FakeOpenAI(), customer=customer_from_context)
        assert client.chat.completions.create(**CHAT)["id"] == "chatcmpl-AFX1fixture0001"
        assert cap.events() == []
        assert [reason for reason, _ in cap.drops] == ["invalid"]

    def test_a_customer_id_over_64_characters_is_dropped(self, cap):
        cap.meter.wrap_openai(FakeOpenAI(), customer="x" * 65).chat.completions.create(**CHAT)
        assert cap.events() == [] and cap.drops[0][0] == "invalid"

    def test_failures_inside_metering_never_reach_the_caller(self, cap, monkeypatch):
        def broken_resolver(call):
            raise RuntimeError("resolver broke")

        client = cap.meter.wrap_openai(FakeOpenAI(), customer=broken_resolver)
        assert client.chat.completions.create(**CHAT)["id"] == "chatcmpl-AFX1fixture0001"
        from aforo.llm import providers

        monkeypatch.setattr(providers.OPENAI_RESPONSES, "from_response", lambda *a, **k: 1 / 0)
        assert client.responses.create(model="m", input="x")["id"] == "resp_fixture0003"
        monkeypatch.setattr(cap.meter._core, "enqueue", lambda event: 1 / 0)
        other = cap.meter.wrap_openai(FakeOpenAI(), customer="c")
        assert other.chat.completions.create(**CHAT)["id"] == "chatcmpl-AFX1fixture0001"
        assert cap.meter.stats.metering_errors >= 3

    def test_a_raising_estimator_falls_back_to_the_rule(self):
        def broken(text, **kw):
            raise RuntimeError("estimator broke")

        c = Capture(estimate_tokens=broken)
        client = c.meter.wrap_openai(FakeOpenAI(), customer="c")
        list(client.chat.completions.create(**CHAT, stream=True, stream_options={"include_usage": False}))
        assert tokens(c.events()[0])["OUTPUT"] == EXPECTED["openai-chat-stream-no-usage.sse"]["estimatedOutput"]
        assert c.meter.stats.metering_errors >= 1
        c.close()

    def test_a_custom_estimator_is_used(self):
        c = Capture(estimate_tokens=lambda text, kind, provider, model: 100 if kind == "input" else len(text))
        client = c.meter.wrap_openai(FakeOpenAI(), customer="c")
        body = load("openai-chat.json")
        del body["usage"]
        client.chat.completions._aforo_body = body  # unused; the fake below answers without usage
        fake = FakeOpenAI()
        fake._chat = lambda **kw: body  # noqa: E731
        fake.chat.completions.create = fake._chat
        c.meter.wrap_openai(fake, customer="c").chat.completions.create(**CHAT)
        [event] = c.events()
        assert tokens(event) == {"INPUT": 100, "OUTPUT": len(body["choices"][0]["message"]["content"])}
        assert event["metadata"]["tokens_estimated_reason"] == "no_usage"
        c.close()

    def test_a_call_that_raises_synchronously_is_reraised_unchanged(self, cap):
        fake = FakeOpenAI()

        def bad(**kwargs):
            raise TypeError("bad args")

        fake.chat.completions.create = bad
        with pytest.raises(TypeError, match="bad args"):
            cap.meter.wrap_openai(fake, customer="c").chat.completions.create()
        assert cap.meter.stats.open_calls == 0


class TestDeferredAndShutdown:
    def test_the_deferred_queue_is_drained_by_the_poller(self):
        c = Capture(flush_interval=0.05)
        client = c.meter.wrap_gemini(FakeGemini(), customer="g")
        stream = client.models.generate_content_stream(model="m", contents="x")
        next(stream)
        del stream
        gc.collect()
        deadline = time.monotonic() + 5
        while not c.batches and time.monotonic() < deadline:
            time.sleep(0.02)
        assert len([e for b in c.batches for e in b]) == 1
        c.close()

    def test_a_deferred_end_does_nothing_until_drained(self, cap):
        client = cap.meter.wrap_openai(FakeOpenAI(), customer="c")
        stream = client.chat.completions.create(**CHAT, stream=True)
        call = next(iter(cap.meter._open))
        call.defer_end()  # what a finalizer does: queue only
        assert cap.batches == [] and cap.meter._core.queue_size == 0
        assert len(cap.events()) == 1
        del stream

    def test_shutdown_twice_and_context_manager(self):
        with Capture().meter as meter:
            meter.wrap_openai(FakeOpenAI(), customer="c").chat.completions.create(**CHAT)
        meter.shutdown()
        assert meter.stats.sent == 1


class TestTrustedResponseIds:
    """Spec section 5: only the providers' own hosts key the event by response id."""

    def test_host_rules(self):
        from aforo.llm.hosts import host_matches, trusts_response_ids
        assert trusts_response_ids("https://api.openai.com/v1/")
        assert trusts_response_ids("https://API.Anthropic.com")
        assert trusts_response_ids("https://my-res.openai.azure.com/openai")
        assert trusts_response_ids("https://us-central1-aiplatform.googleapis.com/")
        assert not trusts_response_ids("http://localhost:11434/v1")  # e.g. Ollama
        assert not trusts_response_ids("https://api.openai.com.evil.example/v1")
        assert not trusts_response_ids("https://evilapi.openai.com/v1")
        assert not trusts_response_ids("not a url")
        assert not trusts_response_ids(None)
        assert not host_matches("-aiplatform.googleapis.com", "*-aiplatform.googleapis.com")  # must be longer
        assert not host_matches("anything.example", "*")
        assert trusts_response_ids("https://llm.internal.example", ["*.internal.example"])

    def test_an_untrusted_host_reusing_a_response_id_gives_one_event_per_call(self, cap):
        fake = FakeOpenAI()
        fake.base_url = "http://localhost:11434/v1/"
        client = cap.meter.wrap_openai(fake, customer="c")
        client.chat.completions.create(**CHAT)
        client.chat.completions.create(**CHAT)  # the fake answers with the same id both times
        first, second = cap.events()
        assert first["correlationId"] != second["correlationId"]
        assert first["correlationId"] != correlation_id_for("openai", "chatcmpl-AFX1fixture0001")
        assert first["metadata"]["response_id"] == "chatcmpl-AFX1fixture0001"

    def test_a_host_added_with_trusted_response_id_hosts_keys_by_the_response_id(self):
        c = Capture(trusted_response_id_hosts=["localhost"])
        try:
            fake = FakeOpenAI()
            fake.base_url = "http://localhost:11434/v1/"
            c.meter.wrap_openai(fake, customer="c").chat.completions.create(**CHAT)
            [event] = c.events()
            assert event["correlationId"] == correlation_id_for("openai", "chatcmpl-AFX1fixture0001")
        finally:
            c.close()

    def test_a_client_without_a_base_url_is_not_trusted(self, cap):
        fake = FakeOpenAI()
        del fake.base_url
        client = cap.meter.wrap_openai(fake, customer="c")
        client.chat.completions.create(**CHAT)
        client.chat.completions.create(**CHAT)
        assert len(cap.events()) == 2

    @pytest.mark.parametrize("bad", [[""], "api.example", [3]])
    def test_a_bad_trusted_response_id_hosts_is_refused(self, bad):
        with pytest.raises(ValueError, match="trusted_response_id_hosts"):
            AforoLlmMeter(api_key="k", base_url="https://x.example", trusted_response_id_hosts=bad, register_atexit=False)


class TestBackgroundResponses:
    @pytest.mark.parametrize("status", ["queued", "in_progress"])
    def test_a_response_not_answered_yet_sends_nothing(self, cap, status):
        fake = FakeOpenAI()
        body = {"id": "resp_bg1", "object": "response", "status": status, "model": "gpt-4.1", "output": [], "usage": None}
        fake._responses = lambda **kw: fake._answer(kw, body, [])
        fake.responses.create = fake._responses
        got = cap.meter.wrap_openai(fake, customer="c").responses.create(model="gpt-4.1", input="Summarise.", background=True)
        assert got["status"] == status
        assert cap.events() == []
        assert cap.meter.stats.open_calls == 0

    def test_a_completed_response_without_usage_is_estimated(self, cap):
        fake = FakeOpenAI()
        body = {"id": "resp_done", "object": "response", "status": "completed", "model": "gpt-4.1", "output": [], "usage": None}
        fake._responses = lambda **kw: fake._answer(kw, body, [])
        fake.responses.create = fake._responses
        cap.meter.wrap_openai(fake, customer="c").responses.create(model="gpt-4.1", input="Summarise the report.")
        [event] = cap.events()
        assert event["metadata"]["tokens_estimated_reason"] == "no_usage"
