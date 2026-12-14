"""Per-request Aforo context: who the LLM call is for, and the caller's agent,
session and trace ids. Set it once around the work for one customer; every
wrapped provider call inside reads it (threads and asyncio tasks each see
their own, via ``contextvars``)::

    with aforo_context(customer_id=account.id, session_id=conversation.id):
        client.chat.completions.create(...)
"""

from __future__ import annotations

import contextlib
import contextvars
from dataclasses import dataclass, replace
from typing import Iterator, Optional


@dataclass(frozen=True)
class AforoLlmContext:
    #: The Aforo customer the usage is billed to.
    customer_id: Optional[str] = None
    #: The agent making the call (metadata.agent_id; required with productType AI_AGENT).
    agent_id: Optional[str] = None
    #: The caller's session id (metadata.session_id).
    session_id: Optional[str] = None
    #: The caller's trace id (metadata.trace_id).
    trace_id: Optional[str] = None


_current: "contextvars.ContextVar[Optional[AforoLlmContext]]" = contextvars.ContextVar(
    "aforo_llm_context", default=None)


@contextlib.contextmanager
def aforo_context(*, customer_id: Optional[str] = None, agent_id: Optional[str] = None,
                  session_id: Optional[str] = None, trace_id: Optional[str] = None) -> Iterator[AforoLlmContext]:
    """Run the block with this context. Fields not given are kept from an outer context."""
    outer = _current.get() or AforoLlmContext()
    given = {k: v for k, v in (("customer_id", customer_id), ("agent_id", agent_id),
                               ("session_id", session_id), ("trace_id", trace_id)) if v is not None}
    merged = replace(outer, **given)
    token = _current.set(merged)
    try:
        yield merged
    finally:
        _current.reset(token)


def current_aforo_context() -> Optional[AforoLlmContext]:
    """The context of the current thread or task, if any."""
    return _current.get()
