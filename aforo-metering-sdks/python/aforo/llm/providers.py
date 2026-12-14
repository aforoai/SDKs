"""How each provider API reports usage (contract/LLM-USAGE-SPEC.md section 2).

One ``Mapping`` per API: read a non-streamed response, read a stream chunk by
chunk, and find the request's and response's text (for estimation only).
Responses are pydantic models from the provider SDKs or dicts (REST, fakes);
every read goes through ``get`` so both work.
"""

from __future__ import annotations

import json
from typing import Any, Dict, Optional

from .estimate import TextTally, add_content_text
from .tokens import UsageReport, Warn, count, field, get, is_obj, minus, text


# ── OpenAI ─────────────────────────────────────────────────────────────


def chat_counts(usage: Any, warn: Warn = None) -> Dict[str, int]:
    """Chat Completions ``usage`` → disjoint counts. Cached and cache-write
    tokens are inside ``prompt_tokens``; reasoning is inside ``completion_tokens``."""
    prompt = count(get(usage, "prompt_tokens"))
    details = get(usage, "prompt_tokens_details")
    cached = count(get(details, "cached_tokens"))
    cache_write = count(get(details, "cache_write_tokens"))
    completion = count(get(usage, "completion_tokens"))
    reasoning = count(get(get(usage, "completion_tokens_details"), "reasoning_tokens"))
    return {
        "INPUT": minus(prompt, [cached, cache_write], "openai prompt_tokens_details", warn),
        "OUTPUT": minus(completion, [reasoning], "openai completion_tokens_details.reasoning_tokens", warn),
        "CACHE_READ": cached,
        "CACHE_WRITE": cache_write,
        "REASONING": reasoning,
    }


def responses_counts(usage: Any, warn: Warn = None) -> Dict[str, int]:
    """Responses API ``usage`` → disjoint counts."""
    total_in = count(get(usage, "input_tokens"))
    details = get(usage, "input_tokens_details")
    cached = count(get(details, "cached_tokens"))
    cache_write = count(get(details, "cache_write_tokens"))
    total_out = count(get(usage, "output_tokens"))
    reasoning = count(get(get(usage, "output_tokens_details"), "reasoning_tokens"))
    return {
        "INPUT": minus(total_in, [cached, cache_write], "openai input_tokens_details", warn),
        "OUTPUT": minus(total_out, [reasoning], "openai output_tokens_details.reasoning_tokens", warn),
        "CACHE_READ": cached,
        "CACHE_WRITE": cache_write,
        "REASONING": reasoning,
    }


def _items(value: Any) -> list:
    return list(value) if isinstance(value, (list, tuple)) else []


def _chat_message_text(choice: Any, tally: TextTally) -> None:
    message = get(choice, "message")
    if message is None:
        message = get(choice, "delta")
    if not is_obj(message):
        return
    tally.add(get(message, "content"))
    tally.add(get(message, "refusal"))
    for tool_call in _items(get(message, "tool_calls")):
        tally.add(get(get(tool_call, "function"), "arguments"))


def _forget_null_usage(chunk: Any) -> None:
    """Make a chunk look as if ``usage`` had never been in the JSON: what the
    caller would have got without ``include_usage``."""
    if isinstance(chunk, dict):
        if "usage" in chunk and chunk["usage"] is None:
            del chunk["usage"]
        return
    for name in ("__pydantic_fields_set__", "__fields_set__"):
        try:
            fields_set = object.__getattribute__(chunk, name)
        except AttributeError:
            continue
        if isinstance(fields_set, set):
            fields_set.discard("usage")
        return


class Mapping:
    """One provider API. Subclasses fill in the hooks."""

    provider = ""
    api = ""

    def from_response(self, response: Any, warn: Warn = None) -> UsageReport:
        raise NotImplementedError

    def response_text(self, response: Any, tally: TextTally) -> None:
        raise NotImplementedError

    def request_text(self, params: Dict[str, Any], tally: TextTally) -> None:
        raise NotImplementedError

    def request_model(self, params: Dict[str, Any]) -> Optional[str]:
        return text(params.get("model")) if isinstance(params, dict) else None

    def stream_reader(self, output: TextTally, hide_injected_usage: bool = False, warn: Warn = None) -> "StreamReader":
        raise NotImplementedError


class StreamReader:
    """Reads one streamed response, chunk by chunk, without keeping the chunks."""

    def push(self, chunk: Any) -> bool:
        """Observe one chunk. True when the chunk must not reach the caller."""
        raise NotImplementedError

    def report(self) -> UsageReport:
        raise NotImplementedError


class _ChatStreamReader(StreamReader):
    def __init__(self, output: TextTally, hide: bool, warn: Warn) -> None:
        self._output, self._hide, self._warn = output, hide, warn
        self._usage: Any = None
        self._id: Optional[str] = None
        self._model: Optional[str] = None
        self._tier: Optional[str] = None

    def push(self, chunk: Any) -> bool:
        if not is_obj(chunk):
            return False
        self._id = self._id or text(get(chunk, "id"))
        self._model = self._model or text(get(chunk, "model"))
        self._tier = text(get(chunk, "service_tier")) or self._tier
        choices = get(chunk, "choices")
        for choice in _items(choices):
            _chat_message_text(choice, self._output)
        usage = get(chunk, "usage")
        if is_obj(usage):
            self._usage = usage
        if self._hide:
            # The caller did not ask for usage: hide the usage-only chunk and
            # the "usage": null the option adds to every other chunk.
            if is_obj(usage) and isinstance(choices, (list, tuple)) and len(choices) == 0:
                return True
            if usage is None:
                _forget_null_usage(chunk)
        return False

    def report(self) -> UsageReport:
        final = is_obj(self._usage)
        return UsageReport(chat_counts(self._usage, self._warn) if final else {}, final, final,
                           self._model, self._id, self._tier)


class OpenAIChat(Mapping):
    provider = "openai"
    api = "openai.chat.completions"

    def from_response(self, response: Any, warn: Warn = None) -> UsageReport:
        usage = get(response, "usage")
        final = is_obj(usage)
        return UsageReport(chat_counts(usage, warn) if final else {}, final, final,
                           text(get(response, "model")), text(get(response, "id")),
                           text(get(response, "service_tier")))

    def response_text(self, response: Any, tally: TextTally) -> None:
        for choice in _items(get(response, "choices")):
            _chat_message_text(choice, tally)

    def request_text(self, params: Dict[str, Any], tally: TextTally) -> None:
        for message in _items(params.get("messages")):
            add_content_text(tally, get(message, "content"))

    def stream_reader(self, output: TextTally, hide_injected_usage: bool = False, warn: Warn = None) -> StreamReader:
        return _ChatStreamReader(output, hide_injected_usage, warn)


_TERMINAL = frozenset({"response.completed", "response.incomplete", "response.failed"})
_DELTAS = frozenset({"response.output_text.delta", "response.refusal.delta",
                     "response.function_call_arguments.delta"})


class _ResponsesStreamReader(StreamReader):
    def __init__(self, output: TextTally, warn: Warn) -> None:
        self._output, self._warn = output, warn
        self._usage: Any = None
        self._id: Optional[str] = None
        self._model: Optional[str] = None
        self._tier: Optional[str] = None

    def push(self, event: Any) -> bool:
        if not is_obj(event):
            return False
        kind = text(get(event, "type"))
        response = get(event, "response")
        if is_obj(response):
            self._id = self._id or text(get(response, "id"))
            self._model = text(get(response, "model")) or self._model
            self._tier = text(get(response, "service_tier")) or self._tier
            usage = get(response, "usage")
            if kind in _TERMINAL and is_obj(usage):
                self._usage = usage
        if kind in _DELTAS:
            self._output.add(get(event, "delta"))
        return False

    def report(self) -> UsageReport:
        final = is_obj(self._usage)
        return UsageReport(responses_counts(self._usage, self._warn) if final else {}, final, final,
                           self._model, self._id, self._tier)


class OpenAIResponses(Mapping):
    provider = "openai"
    api = "openai.responses"

    def from_response(self, response: Any, warn: Warn = None) -> UsageReport:
        usage = get(response, "usage")
        final = is_obj(usage)
        status = text(get(response, "status"))
        return UsageReport(responses_counts(usage, warn) if final else {}, final, final,
                           text(get(response, "model")), text(get(response, "id")),
                           text(get(response, "service_tier")),
                           pending=not final and status in ("queued", "in_progress"))

    def response_text(self, response: Any, tally: TextTally) -> None:
        for item in _items(get(response, "output")):
            add_content_text(tally, get(item, "content"))
            tally.add(get(item, "arguments"))  # function_call

    def request_text(self, params: Dict[str, Any], tally: TextTally) -> None:
        tally.add(params.get("instructions"))
        given = params.get("input")
        if isinstance(given, str):
            tally.add(given)
            return
        for item in _items(given):
            add_content_text(tally, get(item, "content"))
            tally.add(get(item, "output"))  # function_call_output

    def stream_reader(self, output: TextTally, hide_injected_usage: bool = False, warn: Warn = None) -> StreamReader:
        return _ResponsesStreamReader(output, warn)


# ── Anthropic ──────────────────────────────────────────────────────────


def anthropic_counts(usage: Any, warn: Warn = None) -> Dict[str, int]:
    """Messages ``usage`` → disjoint counts. ``input_tokens`` already excludes
    cache reads and writes; ``output_tokens_details.thinking_tokens`` is taken
    out of ``output_tokens`` and counted as REASONING."""
    output = count(get(usage, "output_tokens"))
    thinking = count(get(get(usage, "output_tokens_details"), "thinking_tokens"))
    return {
        "INPUT": count(get(usage, "input_tokens")),
        "OUTPUT": minus(output, [thinking], "anthropic output_tokens_details.thinking_tokens", warn),
        "CACHE_READ": count(get(usage, "cache_read_input_tokens")),
        "CACHE_WRITE": count(get(usage, "cache_creation_input_tokens")),
        "REASONING": thinking,
    }


def _plain(value: Any) -> Any:
    """A usage object as plain data (a pydantic model's dump, else as is)."""
    if isinstance(value, dict):
        return value
    for name in ("model_dump", "dict"):
        dump = getattr(value, name, None)
        if callable(dump):
            try:
                return dump()
            except Exception:
                continue
    return value


def _merge_usage(into: Dict[str, Any], given: Any) -> None:
    """Overwrite every reported (non-null) field: ``message_delta`` usage is cumulative."""
    given = _plain(given)
    if not isinstance(given, dict):
        return
    for key, value in given.items():
        if value is None:
            continue
        if isinstance(value, dict):
            base = into.get(key) if isinstance(into.get(key), dict) else {}
            into[key] = {**base, **{k: v for k, v in value.items() if v is not None}}
        else:
            into[key] = value


def _block_text(block: Any, tally: TextTally) -> None:
    if not is_obj(block):
        return
    tally.add(get(block, "text"))
    tally.add(get(block, "thinking"))
    if text(get(block, "type")) == "tool_use" and get(block, "input") is not None:
        try:
            tally.add(json.dumps(_plain(get(block, "input")), default=str))
        except Exception:  # not serializable: nothing to count
            pass


class _MessagesStreamReader(StreamReader):
    def __init__(self, output: TextTally, warn: Warn) -> None:
        self._output, self._warn = output, warn
        self._usage: Dict[str, Any] = {}
        self._started = False
        self._final = False
        self._id: Optional[str] = None
        self._model: Optional[str] = None

    def push(self, event: Any) -> bool:
        if not is_obj(event):
            return False
        kind = text(get(event, "type"))
        if kind == "message_start":
            message = get(event, "message")
            self._id = self._id or text(get(message, "id"))
            self._model = text(get(message, "model")) or self._model
            usage = get(message, "usage")
            if is_obj(usage):
                _merge_usage(self._usage, usage)
                self._started = True
        elif kind == "content_block_delta":
            delta = get(event, "delta")
            if is_obj(delta):
                self._output.add(get(delta, "text"))
                self._output.add(get(delta, "thinking"))
                self._output.add(get(delta, "partial_json"))
        elif kind == "message_delta":
            usage = get(event, "usage")
            if is_obj(usage):
                _merge_usage(self._usage, usage)
                self._final = True
        return False

    def report(self) -> UsageReport:
        seen = self._started or self._final
        return UsageReport(anthropic_counts(self._usage, self._warn) if seen else {}, seen, self._final,
                           self._model, self._id, text(self._usage.get("service_tier")))


class AnthropicMessages(Mapping):
    provider = "anthropic"
    api = "anthropic.messages"

    def from_response(self, response: Any, warn: Warn = None) -> UsageReport:
        usage = get(response, "usage")
        final = is_obj(usage)
        return UsageReport(anthropic_counts(usage, warn) if final else {}, final, final,
                           text(get(response, "model")), text(get(response, "id")),
                           text(get(usage, "service_tier")))

    def response_text(self, response: Any, tally: TextTally) -> None:
        for block in _items(get(response, "content")):
            _block_text(block, tally)

    def request_text(self, params: Dict[str, Any], tally: TextTally) -> None:
        add_content_text(tally, params.get("system"))
        for message in _items(params.get("messages")):
            add_content_text(tally, get(message, "content"))

    def stream_reader(self, output: TextTally, hide_injected_usage: bool = False, warn: Warn = None) -> StreamReader:
        return _MessagesStreamReader(output, warn)


# ── Google Gemini ──────────────────────────────────────────────────────


def gemini_counts(meta: Any, warn: Warn = None) -> Dict[str, int]:
    """``usageMetadata`` → disjoint counts. ``promptTokenCount`` includes the
    cached tokens; tool-use prompt tokens, thoughts and candidates are separate.
    camelCase (REST) and snake_case (the Python SDK) are both read."""
    prompt = count(field(meta, "promptTokenCount", "prompt_token_count"))
    cached = count(field(meta, "cachedContentTokenCount", "cached_content_token_count"))
    tool_use = count(field(meta, "toolUsePromptTokenCount", "tool_use_prompt_token_count"))
    return {
        "INPUT": minus(prompt, [cached], "gemini cachedContentTokenCount", warn) + tool_use,
        "OUTPUT": count(field(meta, "candidatesTokenCount", "candidates_token_count")),
        "CACHE_READ": cached,
        "REASONING": count(field(meta, "thoughtsTokenCount", "thoughts_token_count")),
    }


def _candidate_text(response: Any, tally: TextTally) -> None:
    for candidate in _items(get(response, "candidates")):
        for part in _items(get(get(candidate, "content"), "parts")):
            # A thought part's text is reasoning, not output.
            if is_obj(part) and get(part, "thought") is not True:
                tally.add(get(part, "text"))


def _finished(response: Any) -> bool:
    for candidate in _items(get(response, "candidates")):
        reason = text(field(candidate, "finishReason", "finish_reason"))
        if reason is not None and reason != "FINISH_REASON_UNSPECIFIED":
            return True
    return False


class _GenerateStreamReader(StreamReader):
    def __init__(self, output: TextTally, warn: Warn) -> None:
        self._output, self._warn = output, warn
        self._meta: Any = None
        self._final = False
        self._id: Optional[str] = None
        self._model: Optional[str] = None

    def push(self, chunk: Any) -> bool:
        if not is_obj(chunk):
            return False
        # The first id seen is the call's id, also across automatic-continuation requests.
        self._id = self._id or text(field(chunk, "responseId", "response_id"))
        self._model = text(field(chunk, "modelVersion", "model_version")) or self._model
        meta = field(chunk, "usageMetadata", "usage_metadata")
        if is_obj(meta):
            self._meta = meta  # a running total: the latest wins
        _candidate_text(chunk, self._output)
        if _finished(chunk):
            self._final = True
        return False

    def report(self) -> UsageReport:
        has = is_obj(self._meta)
        return UsageReport(gemini_counts(self._meta, self._warn) if has else {}, has, has and self._final,
                           self._model, self._id,
                           text(field(self._meta, "serviceTier", "service_tier")) if has else None)


class GeminiGenerate(Mapping):
    provider = "google"
    api = "gemini.generateContent"

    def from_response(self, response: Any, warn: Warn = None) -> UsageReport:
        meta = field(response, "usageMetadata", "usage_metadata")
        final = is_obj(meta)
        return UsageReport(gemini_counts(meta, warn) if final else {}, final, final,
                           text(field(response, "modelVersion", "model_version")),
                           text(field(response, "responseId", "response_id")),
                           text(field(meta, "serviceTier", "service_tier")) if final else None)

    def response_text(self, response: Any, tally: TextTally) -> None:
        _candidate_text(response, tally)

    def request_text(self, params: Dict[str, Any], tally: TextTally) -> None:
        add_content_text(tally, params.get("contents"))
        add_content_text(tally, field(params.get("config"), "systemInstruction", "system_instruction"))

    def stream_reader(self, output: TextTally, hide_injected_usage: bool = False, warn: Warn = None) -> StreamReader:
        return _GenerateStreamReader(output, warn)


OPENAI_CHAT = OpenAIChat()
OPENAI_RESPONSES = OpenAIResponses()
ANTHROPIC_MESSAGES = AnthropicMessages()
GEMINI_GENERATE = GeminiGenerate()
