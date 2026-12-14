"""Transport core, compound result format (TRANSPORT-SPEC.md "Compound batches").

results[i] answers event i: a retryable result is resent with the same
correlation id, success false and not retryable is dropped as rejected.
"""

from __future__ import annotations

import json

import httpx
import pytest

from aforo._transport import TransportCore

from .fakes import FakeClock, request_bytes

SECRET = "sk_test_compound_core_secret"


def cevent(i: int) -> dict:
    return {"correlationId": f"cid-{i}", "customerId": "c1", "occurredAt": "2026-12-11T10:00:00Z",
            "measurements": [{"metricName": "Agent Input Tokens", "quantity": 10, "tokenType": "INPUT"}]}


class CompoundServer:
    """Answers each batch through ``answer(call, events) -> list of result dicts``."""

    def __init__(self, answer):
        self.answer = answer
        self.bodies = []
        self.urls = []

    def handle(self, request: httpx.Request) -> httpx.Response:
        body = json.loads(request_bytes(request).decode("utf-8"))
        self.bodies.append(body)
        self.urls.append(str(request.url))
        results = self.answer(len(self.bodies), body["events"])
        payload = results if isinstance(results, dict) else {"results": results}
        return httpx.Response(202, json={"success": True, "data": payload})

    def ids(self, n: int):
        return [e["correlationId"] for e in self.bodies[n]["events"]]


def ok(e):
    return {"correlationId": e["correlationId"], "success": True, "retryable": False, "accepted": 1}


def make(server: CompoundServer, drops, **kw) -> TransportCore:
    clock = FakeClock()
    params = dict(
        api_key=SECRET, base_url="https://ingest.example.test", user_agent="aforo-test/0", name="test",
        path="/api/v1/ingest/compound/batch", result_format="compound", flush_interval=3600,
        clock=clock, sleep=clock.sleep, rand=lambda: 0.0, wall_clock=lambda: 1_800_000_000.0,
        http_transport=httpx.MockTransport(server.handle), compression="none",
        on_drop=lambda items, reason: drops.append((reason, [i["correlationId"] for i in items])),
        register_atexit=False,
    )
    params.update(kw)
    return TransportCore(**params)


def test_posts_compound_batch_and_counts_successes():
    drops = []
    server = CompoundServer(lambda _c, events: [ok(e) for e in events])
    core = make(server, drops)
    core.enqueue(cevent(1))
    core.enqueue(cevent(2))
    core.flush()
    core.close()
    assert server.urls[0] == "https://ingest.example.test/api/v1/ingest/compound/batch"
    assert server.ids(0) == ["cid-1", "cid-2"]
    assert core.sent_count == 2
    assert drops == []


def test_retryable_result_is_resent_with_the_same_correlation_id():
    drops = []

    def answer(call, events):
        return [
            {"correlationId": e["correlationId"], "success": True, "retryable": True, "errors": ["busy"]}
            if call == 1 and e["correlationId"] == "cid-2" else ok(e)
            for e in events
        ]

    server = CompoundServer(answer)
    core = make(server, drops)
    for i in (1, 2, 3):
        core.enqueue(cevent(i))
    core.flush()
    core.close()
    assert len(server.bodies) == 2
    assert server.ids(1) == ["cid-2"]
    assert drops == []
    assert core.sent_count == 3


def test_not_retryable_failure_is_rejected_and_top_level_failed_is_ignored():
    drops = []

    def answer(_call, events):
        return {"failed": 1, "results": [
            {"correlationId": e["correlationId"], "success": False, "retryable": False, "errors": ["too old"]}
            if e["correlationId"] == "cid-1" else ok(e) for e in events]}

    server = CompoundServer(answer)
    core = make(server, drops)
    core.enqueue(cevent(1))
    core.enqueue(cevent(2))
    core.flush()
    core.close()
    assert drops == [("rejected", ["cid-1"])]
    assert core.sent_count == 1
    assert core.dropped_count == 1


def test_results_that_do_not_name_every_event_fall_back_to_batch_rules():
    drops = []
    server = CompoundServer(lambda _c, _e: {"failed": 1, "results": []})
    core = make(server, drops)
    core.enqueue(cevent(1))
    core.enqueue(cevent(2))
    core.flush()
    core.close()
    # One unnamed failure: counted, nothing to hand to on_drop.
    assert core.dropped_count == 1
    assert core.sent_count == 1


def test_flush_count_is_clamped_to_500():
    drops = []
    server = CompoundServer(lambda _c, events: [ok(e) for e in events])
    core = make(server, drops, flush_count=1000, max_queue_size=2000)
    for i in range(700):
        core.enqueue(cevent(i))
    core.flush()
    core.close()
    sizes = [len(b["events"]) for b in server.bodies]
    # The flusher thread may start a batch while events are still being queued.
    assert max(sizes) == 500 and sum(sizes) == 700


def test_unknown_result_format_is_refused():
    with pytest.raises(ValueError, match="result_format"):
        make(CompoundServer(lambda _c, e: []), [], result_format="other")
