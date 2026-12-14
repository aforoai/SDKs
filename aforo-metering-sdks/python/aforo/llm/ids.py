"""Correlation ids (LLM-USAGE-SPEC.md section 5, Engineering Protocol rule 21):
the same provider response always gives the same UUID, so a resent event, a
redelivered gateway log line or two components metering one response all
dedupe in the ingestor."""

from __future__ import annotations

import uuid

#: Namespace for ``<provider>:<responseId>`` names. Fixed: changing it re-keys every event.
LLM_CORRELATION_NAMESPACE = "c8a3a2f4-4b8e-5d39-9a6b-0f6a3c1e7d52"

_NAMESPACE = uuid.UUID(LLM_CORRELATION_NAMESPACE)


def correlation_id_for(provider: str, response_id: str) -> str:
    """The correlation id of one provider response (UUID version 5)."""
    return str(uuid.uuid5(_NAMESPACE, f"{provider}:{response_id}"))


def random_correlation_id() -> str:
    """A random (version 4) UUID, for a call that ended before the provider sent an id."""
    return str(uuid.uuid4())
