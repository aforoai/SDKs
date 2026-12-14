"""Token estimation for counts the provider did not report
(contract/LLM-USAGE-SPEC.md section 4). The text is counted in memory and
dropped; it is never logged or sent."""

from __future__ import annotations

import math
from typing import Any, Callable, List, Optional

from .tokens import get, is_obj

#: ``estimate_tokens(text, kind=..., provider=..., model=...)`` replaces the
#: default rule; ``kind`` is "input" or "output". A raise falls back to the rule.
TokenEstimator = Callable[..., Any]


def default_estimate(chars: int) -> int:
    """The default rule: ceil(code points / 4)."""
    return int(math.ceil(chars / 4)) if chars > 0 else 0


class TextTally:
    """The text a call sent or received, as a running code-point count and,
    only when a custom estimator is configured, the text itself."""

    __slots__ = ("chars", "_parts")

    def __init__(self, keep_text: bool) -> None:
        self.chars = 0
        self._parts: Optional[List[str]] = [] if keep_text else None

    def add(self, value: Any) -> None:
        if not isinstance(value, str) or value == "":
            return
        self.chars += len(value)  # a Python str is code points
        if self._parts is not None:
            self._parts.append(value)

    def estimate(self, estimator: Optional[TokenEstimator], kind: str, provider: str,
                 model: Optional[str], on_hook_error: Callable[[BaseException], None]) -> int:
        """The hook's answer when one is set (the rule when it raises), else the rule."""
        if estimator is not None and self._parts is not None:
            try:
                value = float(estimator("".join(self._parts), kind=kind, provider=provider, model=model))
                if math.isfinite(value) and value >= 0:
                    return int(math.floor(value))
            except Exception as exc:
                on_hook_error(exc)
        return default_estimate(self.chars)


def add_content_text(tally: TextTally, content: Any, depth: int = 0) -> None:
    """Every text in a content value: a string, a list of parts, or a part
    (``{"type": "text" | "input_text", "text": ...}``, a Gemini part or Content)."""
    if depth > 6 or content is None:
        return
    if isinstance(content, str):
        tally.add(content)
        return
    if isinstance(content, (list, tuple)):
        for part in content:
            add_content_text(tally, part, depth + 1)
        return
    if is_obj(content):
        tally.add(get(content, "text"))
        inner = get(content, "content")
        if inner is not None:
            add_content_text(tally, inner, depth + 1)
        parts = get(content, "parts")
        if parts is not None:
            add_content_text(tally, parts, depth + 1)
