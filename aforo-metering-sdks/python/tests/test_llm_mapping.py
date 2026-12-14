"""Provider mappings against the shared fixtures (contract/llm-fixtures,
expected.json): every fixture's disjoint counts, model, id and tier, from
dicts and, where the SDK is installed, from the SDK's own models."""

from __future__ import annotations

import importlib

import pytest

from aforo.llm.estimate import TextTally, add_content_text, default_estimate
from aforo.llm.ids import correlation_id_for
from aforo.llm.providers import (ANTHROPIC_MESSAGES, GEMINI_GENERATE, OPENAI_CHAT, OPENAI_RESPONSES,
                                 anthropic_counts, chat_counts, gemini_counts)
from aforo.llm.tokens import count, cut, minus, non_zero, text

from .llm_support import EXPECTED, chunks, load

MAPPINGS = {
    "openai.chat.completions": OPENAI_CHAT,
    "openai.responses": OPENAI_RESPONSES,
    "anthropic.messages": ANTHROPIC_MESSAGES,
    "gemini.generateContent": GEMINI_GENERATE,
}


def report_for(name: str, output: TextTally):
    expected = EXPECTED[name]
    mapping = MAPPINGS[expected["api"]]
    body_chunks = chunks(name)
    if name.endswith(".json") and not isinstance(load(name), list):
        return mapping.from_response(body_chunks[0])
    reader = mapping.stream_reader(output)
    for chunk in body_chunks:
        reader.push(chunk)
    return reader.report()


@pytest.mark.parametrize("name", sorted(EXPECTED))
def test_every_fixture_maps_to_its_expected_counts(name):
    expected = EXPECTED[name]
    output = TextTally(False)
    report = report_for(name, output)
    reported = dict(non_zero(report.counts))
    assert report.model == expected["model"]
    assert report.response_id == expected["responseId"]
    if "serviceTier" in expected:
        assert report.service_tier == expected["serviceTier"]
    if "estimatedReason" in expected:
        # Only the counts the provider reported are listed; a partial OUTPUT
        # (Anthropic message_start) is raised to the estimate when sent.
        partial_output = reported.pop("OUTPUT", 0)
        assert reported == expected["tokens"]
        assert report.final is False
        assert output.chars == len(expected["outputText"])
        assert default_estimate(output.chars) == expected["estimatedOutput"] >= partial_output
    else:
        assert reported == expected["tokens"]
        assert report.final is True


def test_correlation_ids_match_the_spec_vectors():
    assert correlation_id_for("openai", "chatcmpl-AFX1fixture0001") == "55a1e42a-3d95-5321-bd4c-9f9fcb9c6208"
    assert correlation_id_for("anthropic", "msg_fixture0004") == "f3a8fb4e-c7c7-57a5-92df-909874309484"
    assert correlation_id_for("google", "gemfixture0006") == "2bc8dc11-8970-5d68-9d0b-f09bf4d6600d"


@pytest.mark.parametrize("module,factory,name,mapping", [
    ("openai", "openai.types.chat:ChatCompletion", "openai-chat-cache-write.json", OPENAI_CHAT),
    ("openai", "openai.types.responses:Response", "openai-responses-cache-write.json", OPENAI_RESPONSES),
    ("anthropic", "anthropic.types:Message", "anthropic-messages-thinking.json", ANTHROPIC_MESSAGES),
    ("google.genai", "google.genai.types:GenerateContentResponse", "gemini-generate.json", GEMINI_GENERATE),
])
def test_sdk_models_read_like_dicts(module, factory, name, mapping):
    pytest.importorskip(module)
    mod_name, cls_name = factory.split(":")
    cls = getattr(importlib.import_module(mod_name), cls_name)
    body = load(name)
    # Stainless SDKs (openai, anthropic) build response models with construct(),
    # without validation; google-genai validates.
    model = cls.construct(**body) if module in ("openai", "anthropic") else cls.model_validate(body)
    from_model = mapping.from_response(model)
    from_dict = mapping.from_response(body)
    assert from_model.counts == from_dict.counts
    assert dict(non_zero(from_model.counts)) == EXPECTED[name]["tokens"]
    assert from_model.response_id == EXPECTED[name]["responseId"]


class TestCountsHelpers:
    def test_count_rejects_what_is_not_a_count(self):
        assert [count(v) for v in (5, 5.9, "7", " 3 ", -1, float("nan"), True, None, "x", [1])] == [5, 5, 7, 3, 0, 0, 0, 0, 0, 0]

    def test_minus_floors_at_zero_and_warns_once(self):
        seen = []
        assert minus(10, [3, 2], "t1", seen.append) == 5
        assert minus(1, [3], "t-label", seen.append) == 0
        assert minus(1, [3], "t-label", seen.append) == 0
        assert len(seen) == 1 and "t-label" in seen[0]

    def test_cut_counts_utf16_units(self):
        assert cut("abc", 2) == "ab"
        assert cut("a\U0001F600b", 2) == "a"  # never half an emoji
        assert cut("", 5) is None and cut(None, 5) is None

    def test_text_reads_enums(self):
        import enum

        class Reason(str, enum.Enum):
            STOP = "STOP"

        assert text(Reason.STOP) == "STOP" and text("") is None and text(3) is None

    def test_reasoning_and_cache_are_taken_out_once(self):
        usage = {"prompt_tokens": 100, "prompt_tokens_details": {"cached_tokens": 30, "cache_write_tokens": 20},
                 "completion_tokens": 50, "completion_tokens_details": {"reasoning_tokens": 40}}
        assert chat_counts(usage) == {"INPUT": 50, "OUTPUT": 10, "CACHE_READ": 30, "CACHE_WRITE": 20, "REASONING": 40}
        assert sum(chat_counts(usage).values()) == 150  # the provider's total, counted once
        assert anthropic_counts({"input_tokens": 5, "output_tokens": 9, "output_tokens_details": {"thinking_tokens": 4}}) == \
            {"INPUT": 5, "OUTPUT": 5, "CACHE_READ": 0, "CACHE_WRITE": 0, "REASONING": 4}
        assert gemini_counts({"prompt_token_count": 10, "cached_content_token_count": 4, "tool_use_prompt_token_count": 3,
                              "candidates_token_count": 2}) == {"INPUT": 9, "OUTPUT": 2, "CACHE_READ": 4, "REASONING": 0}


class TestRequestText:
    def chars(self, fn) -> int:
        tally = TextTally(False)
        fn(tally)
        return tally.chars

    def test_openai_chat_parts(self):
        params = {"messages": [{"role": "system", "content": "abc"},
                               {"role": "user", "content": [{"type": "text", "text": "defg"}, {"type": "image_url"}]}]}
        assert self.chars(lambda t: OPENAI_CHAT.request_text(params, t)) == 7

    def test_openai_responses_input_forms(self):
        params = {"instructions": "ab", "input": [{"role": "user", "content": [{"type": "input_text", "text": "cde"}]},
                                                  {"type": "function_call_output", "output": "fg"}]}
        assert self.chars(lambda t: OPENAI_RESPONSES.request_text(params, t)) == 7
        assert self.chars(lambda t: OPENAI_RESPONSES.request_text({"input": "hello"}, t)) == 5
        assert self.chars(lambda t: OPENAI_RESPONSES.response_text(load("openai-responses.json"), t)) == len("Use a hash map.")

    def test_anthropic_system_messages_and_response_blocks(self):
        params = {"system": [{"type": "text", "text": "ab"}],
                  "messages": [{"role": "user", "content": [{"type": "text", "text": "cd"}]}, {"role": "assistant", "content": "e"}]}
        assert self.chars(lambda t: ANTHROPIC_MESSAGES.request_text(params, t)) == 5
        response = {"content": [{"type": "thinking", "thinking": "xy"}, {"type": "text", "text": "z"},
                                {"type": "tool_use", "input": {"a": 1}}]}
        assert self.chars(lambda t: ANTHROPIC_MESSAGES.response_text(response, t)) == 3 + len('{"a": 1}')

    def test_gemini_contents_and_system_instruction(self):
        assert self.chars(lambda t: GEMINI_GENERATE.request_text({"contents": "abc", "config": {"system_instruction": "de"}}, t)) == 5
        assert self.chars(lambda t: GEMINI_GENERATE.request_text(
            {"contents": [{"role": "user", "parts": [{"text": "ab"}, {"inline_data": {}}]}]}, t)) == 2
        response = {"candidates": [{"content": {"parts": [{"text": "thinking...", "thought": True}, {"text": "out"}]}}]}
        assert self.chars(lambda t: GEMINI_GENERATE.response_text(response, t)) == 3

    def test_text_kept_only_with_a_custom_estimator(self):
        tally = TextTally(True)
        add_content_text(tally, [{"text": "ab"}, "cd"])
        assert tally.estimate(lambda text, **kw: len(text) * 10, "input", "openai", None, lambda e: None) == 40

        def broken(text, **kw):
            raise RuntimeError("estimator broke")

        errors = []
        assert tally.estimate(broken, "input", "openai", None, errors.append) == 1
        assert len(errors) == 1

    def test_no_usage_is_not_final(self):
        assert OPENAI_RESPONSES.from_response({"id": "r", "model": "m"}).final is False
        assert GEMINI_GENERATE.from_response({"responseId": "g"}).final is False
