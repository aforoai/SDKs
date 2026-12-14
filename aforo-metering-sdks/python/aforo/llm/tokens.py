"""Token types, counts and the helpers every provider mapping shares
(contract/LLM-USAGE-SPEC.md section 2)."""

from __future__ import annotations

import enum
import math
import threading
from dataclasses import dataclass, field as dc_field
from typing import Any, Callable, Dict, List, Optional, Set, Tuple

from .._transport.utf16 import truncate_utf16

#: Aforo token types. Disjoint: one token is counted under exactly one type.
TOKEN_TYPES: Tuple[str, ...] = ("INPUT", "OUTPUT", "CACHE_READ", "CACHE_WRITE", "REASONING")

#: Why some counts were estimated (spec section 3).
ESTIMATE_REASONS: Tuple[str, ...] = ("aborted", "error", "abandoned", "no_usage", "timeout")

Warn = Optional[Callable[[str], None]]


@dataclass
class UsageReport:
    """What one provider response reported. ``final`` is False while a stream
    is running or was cut before its last usage report: then the output-side
    counts are partial."""

    counts: Dict[str, int] = dc_field(default_factory=dict)
    #: Input-side counts (INPUT, CACHE_READ, CACHE_WRITE) were reported.
    input_reported: bool = False
    #: The provider sent its final usage for the response.
    final: bool = False
    model: Optional[str] = None
    response_id: Optional[str] = None
    service_tier: Optional[str] = None
    #: Not answered yet (an OpenAI Responses object queued or in progress): send nothing.
    pending: bool = False


def get(obj: Any, name: str) -> Any:
    """``obj[name]`` for a mapping, else ``obj.name``; None when absent.

    Provider SDK objects are pydantic models (attributes, extra fields
    allowed); the REST wire and test fakes are dicts."""
    if obj is None:
        return None
    if isinstance(obj, dict):
        return obj.get(name)
    try:
        return getattr(obj, name, None)
    except Exception:  # a property that raises is "absent", never the caller's problem
        return None


def field(obj: Any, camel: str, snake: Optional[str] = None) -> Any:
    """A field by its camelCase or snake_case name (REST and SDK objects differ)."""
    value = get(obj, camel)
    if value is None and snake is not None:
        value = get(obj, snake)
    return value


def text(value: Any) -> Optional[str]:
    """A non-empty string (an enum's value counts), else None."""
    if isinstance(value, enum.Enum):
        value = value.value
    return value if isinstance(value, str) and value != "" else None


def count(value: Any) -> int:
    """A non-negative whole count, or 0 for anything else (missing, NaN, negative, bool)."""
    if isinstance(value, bool):
        return 0
    if isinstance(value, (int, float)):
        number = float(value)
    elif isinstance(value, str) and value.strip():
        try:
            number = float(value.strip())
        except ValueError:
            return 0
    else:
        return 0
    if not math.isfinite(number) or number <= 0:
        return 0
    return int(math.floor(number))


_warned: Set[str] = set()
_warned_lock = threading.Lock()


def minus(total: int, parts: List[int], label: str, warn: Warn = None) -> int:
    """``total`` minus its parts, floored at 0. Below zero means a provider bug
    or a format change: logged once per field pair, never raised."""
    taken = sum(parts)
    if taken > total:
        with _warned_lock:
            first = label not in _warned
            _warned.add(label)
        if first and warn is not None:
            warn(f"LLM usage: {label} is larger than its total; counted 0 for the remainder")
        return 0
    return total - taken


def non_zero(counts: Dict[str, int]) -> List[Tuple[str, int]]:
    """Counts above zero, in TOKEN_TYPES order."""
    return [(t, counts[t]) for t in TOKEN_TYPES if isinstance(counts.get(t), int) and counts[t] > 0]


def cut(value: Any, limit: int) -> Optional[str]:
    """A non-empty string cut to ``limit`` UTF-16 units (the ingestor counts Java
    ``String.length()``), else None."""
    if not isinstance(value, str) or value == "":
        return None
    return truncate_utf16(value, limit) or None


def is_obj(value: Any) -> bool:
    """A JSON object: a dict or a model with attributes (not a scalar or a list)."""
    return value is not None and not isinstance(value, (str, bytes, int, float, bool, list, tuple))
