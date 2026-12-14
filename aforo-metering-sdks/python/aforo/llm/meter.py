"""AforoLlmMeter: meters OpenAI, Anthropic and Gemini clients so every call
sends one compound usage event with its token counts by type
(contract/LLM-USAGE-SPEC.md).

``wrap_openai`` / ``wrap_anthropic`` / ``wrap_gemini`` instrument the client
you pass, in place, and return it: the same object, the same type, the same
return values, stream chunks and errors. Only the metered methods are
replaced, on that client instance (and on clients it makes with ``copy()`` /
``with_options()``). Metering failures are caught, counted and logged; they
never reach the caller.
"""

from __future__ import annotations

import atexit
import collections
import functools
import inspect
import logging
import os
import threading
import weakref
from dataclasses import dataclass
from datetime import datetime, timezone
from types import MappingProxyType
from typing import Any, Callable, Dict, List, Mapping as TMapping, Optional, Sequence, Tuple, Union

from .._transport import TransportCore
from .._transport.utf16 import utf16_length
from .._version import __version__
from .call import CallIdentity, CallSink, CallUsage, MeteredCall, aiterate, iterate
from .context import AforoLlmContext, current_aforo_context
from .estimate import TokenEstimator
from .ids import correlation_id_for
from .hosts import trusts_response_ids
from .providers import ANTHROPIC_MESSAGES, GEMINI_GENERATE, OPENAI_CHAT, OPENAI_RESPONSES, Mapping
from .tokens import TOKEN_TYPES, cut, non_zero

LLM_INGEST_PATH = "/api/v1/ingest/compound/batch"

#: Billable unit names per token type. Defaults: the AI Agent token units.
DEFAULT_LLM_METRIC_NAMES: TMapping[str, str] = MappingProxyType({
    "INPUT": "Agent Input Tokens",
    "OUTPUT": "Agent Output Tokens",
    "CACHE_READ": "Agent Cache Read Tokens",
    "CACHE_WRITE": "Agent Cache Write Tokens",
    "REASONING": "Agent Reasoning Tokens",
})

#: Sent when no product type is configured: the one type with no required
#: fields beyond the customer. AI_AGENT needs an agent id and a session id.
DEFAULT_LLM_PRODUCT_TYPE = "API"

_RECENT_IDS = 10_000
_RAW_RESPONSE_HEADER = "x-stainless-raw-response"


@dataclass(frozen=True)
class LlmCallInfo:
    """What resolvers are given. ``params`` holds the prompt; it stays in the process."""

    provider: str
    api: str
    params: Dict[str, Any]
    stream: bool
    context: Optional[AforoLlmContext]


#: A fixed id, or a function of the call returning the id (or None).
Resolver = Union[str, Callable[[LlmCallInfo], Optional[str]]]


def customer_from_context(call: LlmCallInfo) -> Optional[str]:
    """Resolver that reads the customer from :func:`aforo_context`."""
    return call.context.customer_id if call.context is not None else None


@dataclass
class LlmMeterStats:
    queued: int
    sent: int
    dropped: int
    #: Failures inside metering (never seen by the caller).
    metering_errors: int
    #: Streams still open.
    open_calls: int


@dataclass(frozen=True)
class _WrapOptions:
    customer: Resolver
    agent_id: Optional[Resolver]
    session_id: Optional[Resolver]
    trace_id: Optional[Resolver]
    product_type: Optional[str]
    trust_response_id: bool


def _attr(obj: Any, name: str) -> Any:
    """``obj.name``, or None when absent or when reading it raises."""
    if obj is None:
        return None
    try:
        return getattr(obj, name, None)
    except Exception:
        return None


def _absent(value: Any) -> bool:
    """None, or one of the provider SDKs' "not given" sentinels."""
    return value is None or type(value).__name__ in ("NotGiven", "Omit")


def _is_raw_call(kwargs: Dict[str, Any]) -> bool:
    """``with_raw_response`` / ``with_streaming_response``: not metered (the
    caller reads the HTTP response; parsing it here could consume the body)."""
    headers = kwargs.get("extra_headers")
    if isinstance(headers, TMapping):
        return any(str(k).lower() == _RAW_RESPONSE_HEADER for k in headers)
    return False


def _iso(seconds: float) -> str:
    return datetime.fromtimestamp(seconds, timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


class AforoLlmMeter(CallSink):
    """Sends LLM token usage to Aforo.

    :param api_key: tenant API key with ``usage:ingest`` (sent as ``X-API-Key``).
    :param base_url: ingestor URL, e.g. ``https://api.aforo.ai``.
    :param product_type: the events' ``productType``; default ``"API"``. The
        ingestor needs one on every event and checks its required fields:
        ``"AI_AGENT"`` needs an agent id and a session id per call.
    :param metric_names: billable unit name per token type (defaults:
        :data:`DEFAULT_LLM_METRIC_NAMES`).
    :param estimate_tokens: replaces the default estimate rule
        (``ceil(characters / 4)``): called as
        ``estimate_tokens(text, kind=..., provider=..., model=...)``.
    :param on_drop: ``on_drop(events, reason)`` for events lost for good.
    """

    def __init__(
        self,
        *,
        api_key: str,
        base_url: str,
        product_type: Optional[str] = None,
        metric_names: Optional[TMapping[str, str]] = None,
        trusted_response_id_hosts: Optional[Sequence[str]] = None,
        estimate_tokens: Optional[TokenEstimator] = None,
        on_drop: Optional[Callable[[List[Any], str], None]] = None,
        on_error: Optional[Callable[[Exception], None]] = None,
        logger: Optional[logging.Logger] = None,
        flush_interval: Optional[float] = None,
        flush_count: Optional[int] = None,
        max_queue_size: Optional[int] = None,
        max_retries: Optional[int] = None,
        timeout: Optional[float] = None,
        shutdown_timeout: Optional[float] = None,
        compression: str = "gzip",
        allow_insecure_http: bool = False,
        extra_headers: Optional[Dict[str, str]] = None,
        register_atexit: bool = True,
        http_transport: Any = None,
        sleep: Optional[Callable[[float], None]] = None,
        rand: Optional[Callable[[], float]] = None,
    ) -> None:
        self._log = logger or logging.getLogger("aforo.llm")
        names = dict(DEFAULT_LLM_METRIC_NAMES)
        for token_type, name in (metric_names or {}).items():
            if token_type not in TOKEN_TYPES:
                raise ValueError(f"metric_names: unknown token type {token_type!r} (one of {', '.join(TOKEN_TYPES)})")
            if not isinstance(name, str) or not name.strip() or utf16_length(name) > 255:
                raise ValueError(f"metric_names[{token_type!r}] must be a non-empty string of at most 255 characters")
            names[token_type] = name
        self._names = names
        self._product_type = cut(product_type, 20) or DEFAULT_LLM_PRODUCT_TYPE
        extra = trusted_response_id_hosts if trusted_response_id_hosts is not None else ()
        if isinstance(extra, str) or any(not isinstance(h, str) or not h.strip() for h in extra):
            raise ValueError("trusted_response_id_hosts must be a list of host names")
        self._trusted_hosts = tuple(h.strip() for h in extra)
        self.estimator = estimate_tokens
        optional = {"flush_interval": flush_interval, "flush_count": flush_count, "max_queue_size": max_queue_size,
                    "max_retries": max_retries, "timeout": timeout, "shutdown_timeout": shutdown_timeout,
                    "http_transport": http_transport, "sleep": sleep, "rand": rand}
        self._core = TransportCore(
            api_key=api_key, base_url=base_url, user_agent=f"aforo-python-llm/{__version__}", name="aforo-llm",
            logger=self._log, path=LLM_INGEST_PATH, result_format="compound", compression=compression,
            allow_insecure_http=allow_insecure_http, on_drop=on_drop, on_error=on_error,
            extra_headers=extra_headers, register_atexit=register_atexit,
            **{k: v for k, v in optional.items() if v is not None})
        self._lock = threading.Lock()
        self._open: "set[MeteredCall]" = set()
        self._recent: "collections.OrderedDict[str, bool]" = collections.OrderedDict()
        self._warned: "set[str]" = set()
        self._errors = 0
        self._closed = False
        # Filled from finalizers and generator closes (possibly inside the
        # garbage collector): append only, drained on ordinary threads.
        self._deferred: "collections.deque[MeteredCall]" = collections.deque()
        self._poll_interval = max(0.05, float(flush_interval) if flush_interval is not None else 5.0)
        self._poller: Optional[threading.Thread] = None
        self._poller_pid = 0
        self._stop = threading.Event()
        if register_atexit:
            # Registered after the transport's own exit hook, so it runs first
            # (atexit is last-in, first-out): open streams are queued, then sent.
            atexit.register(self._atexit)

    # ── public ──────────────────────────────────────────────────────

    def wrap_openai(self, client: Any, *, customer: Resolver, agent_id: Optional[Resolver] = None,
                    session_id: Optional[Resolver] = None, trace_id: Optional[Resolver] = None,
                    product_type: Optional[str] = None, inject_stream_usage: bool = True) -> Any:
        """Meter ``chat.completions.create`` and ``responses.create`` on an
        ``OpenAI`` or ``AsyncOpenAI`` client. Returns the same client.

        ``inject_stream_usage`` (default True) adds ``stream_options.include_usage``
        to a streamed chat request that does not set it, and hides the extra
        usage chunk from your loop. Off: such streams carry no usage and are estimated.
        """
        opts = self._options(customer, agent_id, session_id, trace_id, product_type,
                             _attr(client, "base_url"))
        patched = self._patch(client, ("chat", "completions"), "create", OPENAI_CHAT, opts, inject_stream_usage)
        self._patch(client, ("responses",), "create", OPENAI_RESPONSES, opts, False)
        if not patched:
            raise TypeError("wrap_openai needs an OpenAI or AsyncOpenAI client (no chat.completions.create found)")
        self._patch_copies(client, lambda c: self.wrap_openai(
            c, customer=customer, agent_id=agent_id, session_id=session_id, trace_id=trace_id,
            product_type=product_type, inject_stream_usage=inject_stream_usage))
        return client

    def wrap_anthropic(self, client: Any, *, customer: Resolver, agent_id: Optional[Resolver] = None,
                       session_id: Optional[Resolver] = None, trace_id: Optional[Resolver] = None,
                       product_type: Optional[str] = None) -> Any:
        """Meter ``messages.create`` and ``beta.messages.create`` on an
        ``Anthropic`` or ``AsyncAnthropic`` client. Returns the same client."""
        opts = self._options(customer, agent_id, session_id, trace_id, product_type,
                             _attr(client, "base_url"))
        patched = self._patch(client, ("messages",), "create", ANTHROPIC_MESSAGES, opts, False)
        self._patch(client, ("beta", "messages"), "create", ANTHROPIC_MESSAGES, opts, False)
        if not patched:
            raise TypeError("wrap_anthropic needs an Anthropic or AsyncAnthropic client (no messages.create found)")
        self._patch_copies(client, lambda c: self.wrap_anthropic(
            c, customer=customer, agent_id=agent_id, session_id=session_id, trace_id=trace_id,
            product_type=product_type))
        return client

    def wrap_gemini(self, client: Any, *, customer: Resolver, agent_id: Optional[Resolver] = None,
                    session_id: Optional[Resolver] = None, trace_id: Optional[Resolver] = None,
                    product_type: Optional[str] = None) -> Any:
        """Meter ``models.generate_content`` / ``generate_content_stream`` on a
        ``google.genai.Client``, and the same on ``client.aio.models``. Returns the same client."""
        opts = self._options(customer, agent_id, session_id, trace_id, product_type,
                             _attr(_attr(_attr(client, "_api_client"), "_http_options"), "base_url"))
        patched = self._patch(client, ("models",), "generate_content", GEMINI_GENERATE, opts, False, False)
        self._patch(client, ("models",), "generate_content_stream", GEMINI_GENERATE, opts, False, True)
        self._patch(client, ("aio", "models"), "generate_content", GEMINI_GENERATE, opts, False, False)
        self._patch(client, ("aio", "models"), "generate_content_stream", GEMINI_GENERATE, opts, False, True)
        if not patched:
            raise TypeError("wrap_gemini needs a google.genai Client (no models.generate_content found)")
        return client

    def flush(self, timeout: Optional[float] = None) -> Any:
        """Send what is queued now (and the usage of streams dropped unfinished)."""
        self._drain_deferred()
        return self._core.flush(timeout)

    def shutdown(self, timeout: Optional[float] = None) -> None:
        """Send open streams' usage as estimated (``abandoned``), drain the queue, stop."""
        self._stop.set()
        self._drain_deferred()
        with self._lock:
            calls = list(self._open)
            self._closed = True
        for call in calls:
            call.end_stream("abandoned")
        self._core.close(timeout)

    close = shutdown

    def __enter__(self) -> "AforoLlmMeter":
        return self

    def __exit__(self, *exc: Any) -> None:
        self.shutdown()

    @property
    def stats(self) -> LlmMeterStats:
        self._drain_deferred()
        with self._lock:
            open_calls, errors = len(self._open), self._errors
        return LlmMeterStats(queued=self._core.queue_size, sent=self._core.sent_count,
                             dropped=self._core.dropped_count, metering_errors=errors, open_calls=open_calls)

    # ── CallSink ────────────────────────────────────────────────────

    def emit(self, usage: CallUsage) -> None:
        measurements = [{"metricName": self._names[t], "quantity": n, "unit": "tokens", "tokenType": t}
                        for t, n in non_zero(usage.counts)]
        if not measurements:
            return  # nothing billable
        provider = usage.mapping.provider
        response_id = cut(usage.response_id, 128)
        # A provider's own response id keys the event (one event per response);
        # any other upstream's ids may repeat, so those calls are keyed per call.
        keyed = bool(usage.response_id) and usage.identity.trust_response_id
        correlation = (correlation_id_for(provider, usage.response_id) if keyed
                       else usage.fallback_correlation_id)
        if keyed:
            with self._lock:
                if correlation in self._recent:
                    return  # one event per provider response
                self._recent[correlation] = True
                if len(self._recent) > _RECENT_IDS:
                    self._recent.popitem(last=False)
        ident = usage.identity
        metadata: Dict[str, Any] = {"llm_api": usage.mapping.api, "stream": usage.stream}
        for key, value, limit in (("response_id", response_id, 128), ("service_tier", usage.service_tier, 64),
                                  ("agent_id", ident.agent_id, 64), ("session_id", ident.session_id, 64),
                                  ("trace_id", ident.trace_id, 128)):
            short = cut(value, limit)
            if short:
                metadata[key] = short
        if usage.estimated is not None:
            reason, types = usage.estimated
            metadata["tokens_estimated"] = True
            metadata["tokens_estimated_reason"] = reason
            if types:
                metadata["tokens_estimated_types"] = ",".join(types)
        event: Dict[str, Any] = {
            "idempotencyKey": correlation,
            "correlationId": correlation,
            "customerId": ident.customer_id or "",
            "occurredAt": _iso(usage.finished_at),
            "provider": provider,
            "productType": ident.product_type or self._product_type,
            "metadata": metadata,
            "measurements": measurements,
        }
        model = cut(usage.model, 128)
        if model:
            event["model"] = model
        customer = ident.customer_id
        if not customer or utf16_length(customer) > 64:
            detail = ("the customer id is longer than 64 characters" if customer
                      else "no customer: the customer resolver returned nothing for this call")
            self._warn_once(f"invalid:{detail}", f"LLM usage not sent: {detail}")
            self._core.report_drop([event], "invalid", detail=detail)
            return
        self._core.enqueue(event)

    def forget(self, call: MeteredCall) -> None:
        with self._lock:
            self._open.discard(call)

    def defer(self, call: MeteredCall) -> None:
        self._deferred.append(call)  # GC-safe: no lock, no I/O

    def note_error(self, kind: str, exc: BaseException) -> None:
        with self._lock:
            self._errors += 1
        message = str(exc)[:200]
        self._warn_once(f"err:{kind}", f"LLM usage metering failed ({kind}): {message}. "
                                       "The provider call was not affected.")

    def warn(self, message: str) -> None:
        self._warn_once(message, message)

    # ── internals ───────────────────────────────────────────────────

    def _options(self, customer: Any, agent_id: Any, session_id: Any, trace_id: Any,
                 product_type: Optional[str], base_url: Any = None) -> _WrapOptions:
        if not (callable(customer) or (isinstance(customer, str) and customer.strip())):
            raise ValueError("Aforo LLM metering needs a customer: pass customer= as a fixed id, a function of "
                             "the call, or customer_from_context. There is no fallback to \"unknown\".")
        for name, value in (("agent_id", agent_id), ("session_id", session_id), ("trace_id", trace_id)):
            if value is not None and not (callable(value) or isinstance(value, str)):
                raise ValueError(f"{name} must be a string or a function of the call")
        # Read once, at wrap time, from the client's base URL (copies are wrapped again).
        trusted = trusts_response_ids(base_url, self._trusted_hosts)
        return _WrapOptions(customer, agent_id, session_id, trace_id, cut(product_type, 20), trusted)

    def _patch(self, root: Any, path: Tuple[str, ...], name: str, mapping: Mapping, opts: _WrapOptions,
               inject: bool, stream_override: Optional[bool] = None) -> bool:
        target = root
        for attr in path:
            try:
                target = getattr(target, attr, None)
            except Exception:
                return False
            if target is None:
                return False
        original = getattr(target, name, None)
        if not callable(original):
            return False
        if getattr(original, "_aforo_llm_meter", None) is not None:
            raise ValueError(f"{'.'.join(path + (name,))} is already metered; wrap each client once")
        meter = self

        def metered(*args: Any, **kwargs: Any) -> Any:
            return meter._intercept(mapping, original, args, kwargs, opts, inject, stream_override)

        try:
            functools.update_wrapper(metered, original)
        except Exception:
            pass
        metered._aforo_llm_meter = self  # type: ignore[attr-defined]
        setattr(target, name, metered)
        return True

    def _patch_copies(self, client: Any, rewrap: Callable[[Any], Any]) -> None:
        """``client.copy()`` / ``client.with_options()`` return metered clients too."""
        for name in ("copy", "with_options"):
            original = getattr(client, name, None)
            if not callable(original) or getattr(original, "_aforo_llm_meter", None) is not None:
                continue

            def copy(*args: Any, _original: Callable[..., Any] = original, **kwargs: Any) -> Any:
                return rewrap(_original(*args, **kwargs))

            try:
                functools.update_wrapper(copy, original)
            except Exception:
                pass
            copy._aforo_llm_meter = self  # type: ignore[attr-defined]
            setattr(client, name, copy)

    def _intercept(self, mapping: Mapping, original: Callable[..., Any], args: Tuple[Any, ...],
                   kwargs: Dict[str, Any], opts: _WrapOptions, inject: bool,
                   stream_override: Optional[bool]) -> Any:
        self._drain_deferred()
        if _is_raw_call(kwargs):
            return original(*args, **kwargs)
        call: Optional[MeteredCall] = None
        call_kwargs = kwargs
        try:
            stream = stream_override if stream_override is not None else kwargs.get("stream") is True
            hide = False
            if stream and inject and mapping is OPENAI_CHAT:
                options = kwargs.get("stream_options")
                if _absent(options) or (isinstance(options, dict) and "include_usage" not in options):
                    # A copy: the caller's dict is never changed.
                    call_kwargs = dict(kwargs)
                    call_kwargs["stream_options"] = {**(options if isinstance(options, dict) else {}),
                                                     "include_usage": True}
                    hide = True
            info = LlmCallInfo(mapping.provider, mapping.api, kwargs, stream, current_aforo_context())
            call = MeteredCall(self, mapping, kwargs, stream, self._identity(info, opts), hide)
            with self._lock:
                self._open.add(call)
            if stream:
                self._ensure_poller()
        except Exception as exc:
            self.note_error("call-start", exc)
            if call is not None:
                call.cancel()
            call, call_kwargs = None, kwargs
        try:
            result = original(*args, **call_kwargs)
        except BaseException:
            if call is not None:
                call.cancel()  # the provider never answered: nothing to bill
            raise
        if call is None:
            return result
        if inspect.isawaitable(result) and not hasattr(result, "__anext__"):
            return self._await_then_observe(result, call)
        return self._observe(result, call)

    async def _await_then_observe(self, awaitable: Any, call: MeteredCall) -> Any:
        try:
            result = await awaitable
        except BaseException:
            call.cancel()
            raise
        return self._observe(result, call)

    def _observe(self, result: Any, call: MeteredCall) -> Any:
        try:
            if hasattr(result, "http_response") and callable(getattr(result, "parse", None)):
                call.cancel()  # a raw response object: not metered
                return result
            if not call.stream:
                call.finish_response(result)
                return result
            decorated = self._decorate(result, call)
            if decorated is None:
                self._warn_once("stream-shape", "LLM usage: a streamed response has an unknown shape and is not metered")
                call.cancel()
                return result
            return decorated
        except Exception as exc:
            self.note_error("observe", exc)
            call.cancel()
            return result

    def _decorate(self, result: Any, call: MeteredCall) -> Any:
        """Meter a stream in place. A Stainless ``Stream`` / ``AsyncStream``
        (OpenAI, Anthropic) keeps its identity: its iterator and ``close`` are
        replaced on the instance. A plain (async) generator (Gemini) is wrapped."""
        if hasattr(result, "response") and callable(getattr(result, "close", None)):
            try:
                inner = result._iterator
            except Exception:
                inner = None
            if inner is not None and hasattr(inner, "__anext__"):
                wrapped: Any = aiterate(call, inner)
                original_close = result.close
                meter = self

                async def aclose_stream() -> Any:
                    meter._closed_by_caller(call)
                    return await original_close()

                close: Any = aclose_stream
            elif inner is not None and hasattr(inner, "__next__"):
                wrapped = iterate(call, inner)
                original_close = result.close
                meter = self

                def close_stream() -> Any:
                    meter._closed_by_caller(call)
                    return original_close()

                close = close_stream
            else:
                return None
            try:
                functools.update_wrapper(close, original_close)
            except Exception:
                pass
            call.accepted = True  # the stream exists only after a 2xx
            result._iterator = wrapped
            result.close = close
            self._finalize_on(result, call)
            return result
        if hasattr(result, "__anext__"):
            gen = aiterate(call, result)
            self._finalize_on(gen, call)
            return gen
        if hasattr(result, "__next__") and hasattr(result, "__iter__"):
            gen = iterate(call, result)
            self._finalize_on(gen, call)
            return gen
        return None

    def _closed_by_caller(self, call: MeteredCall) -> None:
        try:
            call.end_stream("aborted")
        except Exception as exc:
            self.note_error("close", exc)

    @staticmethod
    def _finalize_on(obj: Any, call: MeteredCall) -> None:
        """When ``obj`` is collected unfinished, queue its usage (``aborted`` if
        chunks were read, else ``abandoned``). Runs inside the GC: queue only."""
        try:
            finalizer = weakref.finalize(obj, call.defer_end)
            finalizer.atexit = False  # at exit, shutdown() ends open calls instead
        except TypeError:
            pass  # not weak-referenceable: the call ends at shutdown

    def _drain_deferred(self) -> None:
        while True:
            try:
                call = self._deferred.popleft()
            except IndexError:
                return
            try:
                call.end_stream(call.deferred_end or "abandoned")
            except Exception as exc:
                self.note_error("deferred-end", exc)

    def _ensure_poller(self) -> None:
        """A daemon thread that sends deferred usage while the process is idle."""
        if self._closed:
            return
        pid = os.getpid()
        thread = self._poller
        if thread is not None and thread.is_alive() and self._poller_pid == pid:
            return
        with self._lock:
            if self._poller is not None and self._poller.is_alive() and self._poller_pid == pid:
                return
            if self._poller_pid != pid:
                self._stop = threading.Event()
            self._poller_pid = pid
            self._poller = threading.Thread(target=self._poll, name="aforo-llm-deferred", daemon=True)
            self._poller.start()

    def _poll(self) -> None:
        stop = self._stop
        while not stop.wait(self._poll_interval):
            try:
                self._drain_deferred()
            except Exception:  # pragma: no cover - _drain_deferred catches per call
                pass

    def _atexit(self) -> None:
        if not self._closed:
            try:
                self.shutdown()
            except Exception:
                pass

    def _identity(self, info: LlmCallInfo, opts: _WrapOptions) -> CallIdentity:
        def pick(resolver: Optional[Resolver], from_context: Optional[str], kind: str) -> Optional[str]:
            if resolver is None:
                return from_context
            if isinstance(resolver, str):
                return resolver if resolver.strip() else None
            try:
                value = resolver(info)
            except Exception as exc:
                self.note_error(kind, exc)
                return None
            return value if isinstance(value, str) and value.strip() else None

        context = info.context
        return CallIdentity(
            customer_id=pick(opts.customer, None, "customer-resolver"),
            agent_id=pick(opts.agent_id, context.agent_id if context else None, "agent-resolver"),
            session_id=pick(opts.session_id, context.session_id if context else None, "session-resolver"),
            trace_id=pick(opts.trace_id, context.trace_id if context else None, "trace-resolver"),
            product_type=opts.product_type or self._product_type,
            trust_response_id=opts.trust_response_id,
        )

    def _warn_once(self, key: str, message: str) -> None:
        with self._lock:
            if key in self._warned:
                return
            self._warned.add(key)
        try:
            self._log.warning(message)
        except Exception:
            pass
