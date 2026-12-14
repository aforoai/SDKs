"""End to end against the repo's mock ingestor (a real HTTP server with the
ingestor's compound validation, per-measurement dedup and the production
profile's product-type rules): one call is stored once, an outage then
recovery stores it once, a retryable answer is resent once, and an event the
ingestor refuses is reported as a drop."""

from __future__ import annotations

from aforo.llm import AforoLlmMeter
from aforo.llm.ids import correlation_id_for

from .llm_support import FakeAnthropic, FakeOpenAI

CHAT = {"model": "gpt-4.1", "messages": [{"role": "user", "content": "Why is the sky blue?"}], "stream": True}
CID = correlation_id_for("openai", "chatcmpl-AFX1fixture0002")


def meter_for(mock, **options):
    drops = []
    meter = AforoLlmMeter(api_key="sk_test_llm_mock", base_url=mock.url, allow_insecure_http=True,
                          flush_interval=3600, register_atexit=False, shutdown_timeout=1.0,
                          sleep=lambda s: None, rand=lambda: 0.0,
                          trusted_response_id_hosts=["127.0.0.1"],  # the fake provider stands in for the real API
                          on_drop=lambda events, reason: drops.append((reason, events)), **options)
    return meter, drops


def stream_once(meter, **wrap):
    client = meter.wrap_openai(FakeOpenAI(), customer="cust_e2e", **wrap)
    for _ in client.chat.completions.create(**CHAT):
        pass


def test_a_streamed_call_is_one_compound_event_one_row_per_token_type(mock_ingestor):
    meter, _ = meter_for(mock_ingestor)
    stream_once(meter)
    meter.flush(timeout=5)
    state = mock_ingestor.state()
    assert len(state["compoundEvents"]) == 1
    event = state["compoundEvents"][0]
    assert (event["correlationId"], event["customerId"], event["provider"], event["productType"]) == \
        (CID, "cust_e2e", "openai", "API")
    assert [(m["key"], m["tokenType"], m["quantity"]) for m in state["measurements"]] == [
        (f"{CID}:Agent Input Tokens:0", "INPUT", 40), (f"{CID}:Agent Output Tokens:1", "OUTPUT", 11)]
    meter.shutdown(timeout=2)


def test_outage_then_recovery_stores_the_event_once(mock_ingestor):
    meter, drops = meter_for(mock_ingestor)
    mock_ingestor.faults({"match": "compound", "status": 503, "times": 2})
    stream_once(meter)
    meter.flush(timeout=5)
    state = mock_ingestor.wait_for(lambda s: len(s["measurements"]) == 2)
    compound = [r for r in state["requests"] if r["path"] == "/api/v1/ingest/compound/batch"]
    assert [r["status"] for r in compound] == [503, 503, 202]
    assert state["duplicates"] == 0 and drops == []
    meter.shutdown(timeout=2)


def test_a_retryable_answer_is_resent_with_the_same_id(mock_ingestor):
    meter, drops = meter_for(mock_ingestor)
    mock_ingestor.faults({"match": "compound", "perEvent": [{"index": 0, "retryable": True, "partial": True, "message": "busy"}]})
    stream_once(meter)
    meter.flush(timeout=5)
    state = mock_ingestor.wait_for(lambda s: len(s["measurements"]) == 2)
    assert [m["key"] for m in state["measurements"]] == [f"{CID}:Agent Input Tokens:0", f"{CID}:Agent Output Tokens:1"]
    assert state["duplicates"] == 1 and drops == []
    meter.shutdown(timeout=2)


def test_an_ai_agent_event_without_agent_and_session_is_refused_and_reported(mock_ingestor):
    meter, drops = meter_for(mock_ingestor, product_type="AI_AGENT")
    meter.wrap_anthropic(FakeAnthropic(), customer="cust_e2e").messages.create(model="m", max_tokens=1, messages=[])
    agent = meter.wrap_anthropic(FakeAnthropic("anthropic-messages-stream-thinking.sse"), customer="cust_e2e",
                                 agent_id="agent_1", session_id="sess_1")
    list(agent.messages.create(model="m", max_tokens=1, messages=[], stream=True))
    meter.flush(timeout=5)
    state = mock_ingestor.state()
    assert [e["metadata"].get("agent_id") for e in state["compoundEvents"]] == ["agent_1"]
    assert [reason for reason, _ in drops] == ["rejected"]
    meter.shutdown(timeout=2)
