"""Token dimensions: top-level ``model`` / ``provider`` / ``tokenType`` and the
opt-in ``record_tokens`` (one event per token type).

The default is locked: ``record_capability`` / ``record_step`` called as before
send exactly the keys they sent before these fields existed.
"""

from __future__ import annotations

import json
import logging
from pathlib import Path
from typing import Any, Dict, List, Tuple

import pytest

from aforo_agent_metering import (
    DEFAULT_TOKEN_METRIC_NAMES,
    TOKEN_TYPES,
    AforoAgentClient,
    normalize_token_type,
)

FIXTURE = json.loads(
    (Path(__file__).resolve().parents[2] / "contract" / "ingest-contract.json").read_text()
)


def _harness(**overrides: Any) -> Tuple[AforoAgentClient, List[Dict[str, Any]]]:
    sent: List[Dict[str, Any]] = []

    async def post_fn(url: str, headers: Dict[str, str], body: str) -> Tuple[int, str]:
        events = json.loads(body)["events"]
        sent.extend(events)
        return 202, json.dumps({"success": True, "data": {
            "accepted": len(events), "duplicates": 0, "failed": 0, "errors": []}})

    client = AforoAgentClient(
        tenant_id="tenant_test",
        product_id="prod_ai_001",
        api_key="sk_agent_abc",
        ingestor_url="https://ingest.example.test",
        flush_interval_sec=3600.0,
        default_customer_id="cust_default",
        post_fn=post_fn,
        **overrides,
    )
    return client, sent


# ── default behaviour is unchanged ──────────────────────────────────────────

@pytest.mark.asyncio
async def test_record_capability_as_before_has_no_new_fields() -> None:
    client, sent = _harness()
    client.record_capability(capability_name="summarize", agent_id="agent_1", session_id="sess_1",
                             input_tokens=100, output_tokens=40, execution_duration_ms=42)
    await client.flush()

    assert len(sent) == 1
    event = sent[0]
    assert sorted(event.keys()) == [
        "agentId", "customerId", "executionDurationMs", "executionStatus", "idempotencyKey",
        "metadata", "metricName", "occurredAt", "productType", "quantity", "sessionId", "traceId",
    ]
    assert event["metricName"] == "ai_agent.capability_invocations"
    assert event["quantity"] == 1
    assert event["metadata"]["input_tokens"] == 100 and event["metadata"]["output_tokens"] == 40
    await client.shutdown()


@pytest.mark.asyncio
async def test_record_step_as_before_has_no_new_fields() -> None:
    client, sent = _harness()
    client.record_step("agent_1", "sess_1", "THOUGHT", input_tokens=5, output_tokens=2)
    await client.flush()
    assert len(sent) == 1
    assert sent[0]["metricName"] == "ai_agent.steps"
    for field in ("model", "provider", "tokenType"):
        assert field not in sent[0]
    await client.shutdown()


# ── opt-in: model / provider on the existing calls ──────────────────────────

@pytest.mark.asyncio
async def test_model_and_provider_are_sent_top_level_when_given() -> None:
    client, sent = _harness()
    client.record_capability(capability_name="summarize", agent_id="agent_1", session_id="sess_1",
                             model="  gpt-4o ", provider="openai")
    client.record_step("agent_1", "sess_1", "TOOL_CALL", model="claude-sonnet-4", provider="anthropic")
    await client.flush()
    assert sent[0]["model"] == "gpt-4o" and sent[0]["provider"] == "openai"
    assert sent[1]["model"] == "claude-sonnet-4" and sent[1]["provider"] == "anthropic"
    assert "tokenType" not in sent[0]
    await client.shutdown()


@pytest.mark.asyncio
async def test_over_length_model_is_left_off_and_the_event_is_sent(caplog: pytest.LogCaptureFixture) -> None:
    client, sent = _harness()
    with caplog.at_level(logging.WARNING, logger="aforo_agent_metering"):
        client.record_capability(capability_name="c", agent_id="agent_1", session_id="sess_1", model="m" * 129)
        await client.flush()
    assert len(sent) == 1 and "model" not in sent[0]
    assert any("model is longer than 128" in r.getMessage() for r in caplog.records)
    await client.shutdown()


# ── opt-in: record_tokens (split mode) ──────────────────────────────────────

@pytest.mark.asyncio
async def test_record_tokens_sends_one_event_per_token_type() -> None:
    client, sent = _harness()
    client.record_tokens("agent_1", "sess_1", model="claude-sonnet-4", provider="anthropic",
                         input_tokens=1200, output_tokens=300, cache_read_tokens=8000,
                         cache_write_tokens=500, reasoning_tokens=64)
    await client.flush()

    assert [(e["metricName"], e["quantity"], e["tokenType"]) for e in sent] == [
        ("Agent Input Tokens", 1200, "INPUT"),
        ("Agent Output Tokens", 300, "OUTPUT"),
        ("Agent Cache Read Tokens", 8000, "CACHE_READ"),
        ("Agent Cache Write Tokens", 500, "CACHE_WRITE"),
        ("Agent Reasoning Tokens", 64, "REASONING"),
    ]
    for event in sent:
        assert event["model"] == "claude-sonnet-4"
        assert event["provider"] == "anthropic"
        assert "executionStatus" not in event
    # Each event carries only its own count for cost attribution.
    assert sum(e["metadata"]["input_tokens"] for e in sent) == 1200
    assert sum(e["metadata"]["output_tokens"] for e in sent) == 300
    # Every event has its own idempotency key.
    assert len({e["idempotencyKey"] for e in sent}) == 5
    await client.shutdown()


@pytest.mark.asyncio
async def test_record_tokens_skips_zero_counts_and_honours_metric_overrides() -> None:
    client, sent = _harness(token_metric_names={"input": "Prompt tokens", "NOPE": "ignored"})
    client.record_tokens("agent_1", "sess_1", model="gpt-4o", input_tokens=50, output_tokens=0,
                         cache_read_tokens=None)
    await client.flush()
    assert [(e["metricName"], e["quantity"]) for e in sent] == [("Prompt tokens", 50)]
    assert "provider" not in sent[0]
    await client.shutdown()


@pytest.mark.asyncio
async def test_record_tokens_bad_count_drops_only_that_event() -> None:
    drops: List[Tuple[List[Dict[str, Any]], str]] = []
    client, sent = _harness(on_drop=lambda events, reason: drops.append((events, reason)))
    client.record_tokens("agent_1", "sess_1", model="gpt-4o", input_tokens="abc", output_tokens=7)
    await client.flush()
    assert [(e["metricName"], e["quantity"]) for e in sent] == [("Agent Output Tokens", 7)]
    assert len(drops) == 1 and drops[0][1] == "invalid"
    await client.shutdown()


@pytest.mark.asyncio
async def test_record_tokens_next_to_record_capability_does_not_double_count() -> None:
    client, sent = _harness()
    client.record_capability(capability_name="answer", agent_id="agent_1", session_id="sess_1",
                             input_tokens=100, output_tokens=40)
    client.record_tokens("agent_1", "sess_1", model="gpt-4o", input_tokens=100, output_tokens=40)
    await client.flush()
    token_quantity = sum(e["quantity"] for e in sent if e["metricName"].endswith("Tokens"))
    assert token_quantity == 140
    assert sent[0]["quantity"] == 1  # the capability invocation is still one call


# ── token types ─────────────────────────────────────────────────────────────

def test_token_types_match_contract() -> None:
    contract = FIXTURE["endpoints"]["/v1/ingest/batch"]["eventOptionalFields"]["tokenType"]["values"]
    assert sorted(TOKEN_TYPES) == sorted(contract)
    assert FIXTURE["schemas"]["ingestEvent"]["properties"]["tokenType"]["enum"] == contract
    assert sorted(DEFAULT_TOKEN_METRIC_NAMES) == sorted(TOKEN_TYPES)


def test_unknown_token_type_is_left_off_with_a_warning(caplog: pytest.LogCaptureFixture) -> None:
    assert normalize_token_type(" cache_read ") == "CACHE_READ"
    assert normalize_token_type("") is None
    assert normalize_token_type(None) is None
    with caplog.at_level(logging.WARNING, logger="aforo_agent_metering"):
        assert normalize_token_type("PROMPT") is None
    assert any("not a token type" in r.getMessage() for r in caplog.records)
