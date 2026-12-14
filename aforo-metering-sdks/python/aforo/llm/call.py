"""One metered provider call: observes its response or its stream and turns
what the provider reported (plus estimates for a cut stream) into one usage
result, exactly once.

Code that can run inside the garbage collector (a generator closed because it
was dropped, a ``weakref.finalize`` callback) never sends, logs or takes a
lock: it only appends the call to the meter's deferred queue, which the meter
finishes later on an ordinary thread. A collection can start in the middle of
any allocation, including while this thread holds the transport queue's lock;
finishing there would deadlock.
"""

from __future__ import annotations

import threading
import time
from dataclasses import dataclass, field as dc_field
from typing import Any, AsyncIterator, Callable, Dict, Iterator, List, Optional

from .estimate import TextTally, TokenEstimator
from .ids import random_correlation_id
from .providers import Mapping
from .tokens import UsageReport


@dataclass
class CallIdentity:
    """Who the call is for, resolved when the call starts."""

    customer_id: Optional[str] = None
    agent_id: Optional[str] = None
    session_id: Optional[str] = None
    trace_id: Optional[str] = None
    product_type: Optional[str] = None
    #: The upstream's response ids are unique (a provider's own API): key the event by them.
    trust_response_id: bool = False


@dataclass
class CallUsage:
    """What one finished call produced."""

    mapping: Mapping
    stream: bool
    counts: Dict[str, int]
    model: Optional[str]
    response_id: Optional[str]
    service_tier: Optional[str]
    #: (reason, estimated types) when the provider's final usage did not arrive.
    estimated: Optional[tuple]
    fallback_correlation_id: str
    identity: CallIdentity
    finished_at: float = dc_field(default_factory=time.time)


class CallSink:
    """What a call needs from the meter."""

    estimator: Optional[TokenEstimator] = None

    def emit(self, usage: CallUsage) -> None: ...

    def forget(self, call: "MeteredCall") -> None: ...

    def defer(self, call: "MeteredCall") -> None:
        """GC-safe: queue the call to be ended later. Must not lock, log or send."""

    def note_error(self, kind: str, exc: BaseException) -> None: ...

    def warn(self, message: str) -> None: ...


class MeteredCall:
    def __init__(self, sink: CallSink, mapping: Mapping, params: Dict[str, Any], stream: bool,
                 identity: CallIdentity, hide_injected_usage: bool = False) -> None:
        self._sink = sink
        self.mapping = mapping
        self.stream = stream
        self._identity = identity
        self._lock = threading.Lock()
        self._done = False
        self._fallback_id = random_correlation_id()
        keep_text = sink.estimator is not None
        self._output = TextTally(keep_text)
        try:
            self._request_model = mapping.request_model(params)
        except Exception:
            self._request_model = None
        # A stream may be cut before the provider reports its input: count the
        # request's text now, so the request itself need not be kept.
        self._input: Optional[TextTally] = TextTally(keep_text) if stream else None
        if self._input is not None:
            try:
                mapping.request_text(params, self._input)
            except Exception as exc:
                sink.note_error("request-text", exc)
        self._reader = mapping.stream_reader(self._output, hide_injected_usage, sink.warn) if stream else None
        # Kept for a non-streamed call only, until its response arrives
        # (estimation of an answer that carries no usage).
        self._params: Optional[Dict[str, Any]] = None if stream else params
        #: Chunks seen. A plain generator sends its request on the first next(),
        #: so an error before any chunk means the provider never answered.
        self.chunks = 0
        #: The stream object exists only after the provider accepted the request.
        self.accepted = not stream
        #: How a deferred end is reported (set before the call is deferred).
        self.deferred_end: Optional[str] = None
        self.ended_at: Optional[float] = None

    @property
    def finished(self) -> bool:
        return self._done

    def _claim(self) -> bool:
        with self._lock:
            if self._done:
                return False
            self._done = True
            return True

    # ── non-streamed ────────────────────────────────────────────────

    def finish_response(self, response: Any) -> None:
        if not self._claim():
            return
        try:
            report = self.mapping.from_response(response, self._sink.warn)
        except Exception as exc:
            self._sink.note_error("response-mapping", exc)
            self._release()
            return
        if report.pending:
            # Background mode: the provider bills it when it completes (spec section 3).
            self._release()
            return
        if not report.final:
            # An answer with no usage at all: estimate from its text.
            try:
                self.mapping.response_text(response, self._output)
            except Exception as exc:
                self._sink.note_error("response-text", exc)
        self._finish(report, "no_usage")

    # ── streamed ────────────────────────────────────────────────────

    def observe(self, chunk: Any) -> bool:
        """One stream chunk; True when the caller must not see it."""
        self.chunks += 1
        self.accepted = True
        if self._reader is None:
            return False
        # Read even after the call ended, so hiding stays consistent to the end.
        try:
            return self._reader.push(chunk)
        except Exception as exc:
            self._sink.note_error("stream-chunk", exc)
            return False

    def end_stream(self, how: str) -> None:
        """The stream ended: ``complete``, ``aborted``, ``error`` or ``abandoned``.
        Sends the event once. Not GC-safe: use ``defer_end`` from finalizers."""
        if self._reader is None:
            return
        if how == "error" and not self.accepted:
            self.cancel()  # the request itself failed: nothing to bill
            return
        if not self._claim():
            return
        try:
            report = self._reader.report()
        except Exception as exc:
            self._sink.note_error("stream-report", exc)
            self._release()
            return
        self._finish(report, "no_usage" if how == "complete" else how, self.ended_at)

    def defer_end(self) -> None:
        """GC-safe end: no lock, no I/O. The meter calls ``end_stream`` later."""
        if self._done or self.deferred_end is not None:
            return
        self.deferred_end = "aborted" if self.chunks > 0 else "abandoned"
        self.ended_at = time.time()
        self._sink.defer(self)

    def cancel(self) -> None:
        """The call failed before the provider answered: nothing to bill."""
        if self._claim():
            self._release()

    def _release(self) -> None:
        self._params = None
        self._sink.forget(self)

    def _finish(self, report: UsageReport, reason_if_partial: str, at: Optional[float] = None) -> None:
        params = self._params
        self._release()
        try:
            counts = dict(report.counts)
            estimated = None
            if not report.final:
                types: List[str] = []
                provider = self.mapping.provider
                model = report.model or self._request_model
                estimator = self._sink.estimator

                def hook_error(exc: BaseException) -> None:
                    self._sink.note_error("estimate-hook", exc)

                if not report.input_reported:
                    tally = self._input
                    if tally is None:
                        tally = TextTally(estimator is not None)
                        self.mapping.request_text(params or {}, tally)
                    counts["INPUT"] = tally.estimate(estimator, "input", provider, model, hook_error)
                    if counts["INPUT"] > 0:
                        types.append("INPUT")
                out = self._output.estimate(estimator, "output", provider, model, hook_error)
                if out > counts.get("OUTPUT", 0):
                    counts["OUTPUT"] = out
                    types.append("OUTPUT")
                estimated = (reason_if_partial, types)
            self._sink.emit(CallUsage(
                mapping=self.mapping, stream=self.stream, counts=counts,
                model=report.model or self._request_model, response_id=report.response_id,
                service_tier=report.service_tier, estimated=estimated,
                fallback_correlation_id=self._fallback_id, identity=self._identity,
                finished_at=at if at is not None else time.time()))
        except Exception as exc:
            self._sink.note_error("finish", exc)


def iterate(call: MeteredCall, inner: Iterator[Any]) -> Iterator[Any]:
    """The provider's chunks, same order and same errors; hidden chunks skipped."""
    try:
        while True:
            try:
                item = next(inner)
            except StopIteration:
                call.end_stream("complete")
                return
            except Exception:
                call.end_stream("error")
                raise
            except GeneratorExit:
                raise
            except BaseException:  # KeyboardInterrupt, SystemExit: the caller stopped it
                call.end_stream("aborted")
                raise
            if call.observe(item):
                continue
            yield item
    except GeneratorExit:
        # Closed, possibly by the garbage collector: only queue the end.
        call.defer_end()
        close = getattr(inner, "close", None)
        if callable(close):
            try:
                close()
            except Exception:
                pass
        raise


async def aiterate(call: MeteredCall, inner: AsyncIterator[Any]) -> AsyncIterator[Any]:
    """Async version of :func:`iterate`. A cancelled task counts as ``aborted``."""
    try:
        while True:
            try:
                item = await inner.__anext__()
            except StopAsyncIteration:
                call.end_stream("complete")
                return
            except Exception:
                call.end_stream("error")
                raise
            except GeneratorExit:
                raise
            except BaseException:  # asyncio.CancelledError, KeyboardInterrupt
                call.end_stream("aborted")
                raise
            if call.observe(item):
                continue
            yield item
    except GeneratorExit:
        call.defer_end()
        aclose = getattr(inner, "aclose", None)
        if callable(aclose):
            try:
                await aclose()
            except Exception:
                pass
        raise


def run_safely(fn: Callable[[], Any], on_error: Callable[[BaseException], None]) -> None:
    try:
        fn()
    except Exception as exc:
        on_error(exc)
