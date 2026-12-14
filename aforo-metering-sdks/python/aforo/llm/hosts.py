"""Which upstreams' response ids are trusted as unique (LLM-USAGE-SPEC.md
section 5).

An OpenAI-compatible server may reuse response ids (Ollama 0.5.x answered
``chatcmpl-<0..998>``). Keyed by such an id, a later call would reuse an
earlier call's measurement keys and be dropped as a duplicate, so the
correlation id comes from the response id only for the providers' own APIs.
"""

from __future__ import annotations

from typing import Any, Iterable, Optional, Tuple
from urllib.parse import urlsplit

#: The providers' own API hosts. ``*`` + suffix matches any longer host that ends with the suffix.
TRUSTED_RESPONSE_ID_HOSTS: Tuple[str, ...] = (
    "api.openai.com",
    "*.openai.azure.com",
    "*.cognitiveservices.azure.com",
    "api.anthropic.com",
    "generativelanguage.googleapis.com",
    "aiplatform.googleapis.com",
    "*-aiplatform.googleapis.com",
)


def host_of(url: Any) -> Optional[str]:
    """The lower-cased host of a URL (a string or an ``httpx.URL``), or None."""
    if url is None:
        return None
    try:
        host = urlsplit(str(url)).hostname
    except Exception:
        return None
    return host.lower() if host else None


def host_matches(host: str, pattern: str) -> bool:
    """Whether ``host`` matches ``pattern``, case-insensitive: an exact host, or
    ``*`` followed by a suffix, which matches any host that ends with the
    suffix and is longer than it. ``*`` alone matches nothing. The gateways
    use the same rule."""
    h = host.lower()
    p = pattern.strip().lower()
    if not p.startswith("*"):
        return h == p
    suffix = p[1:]
    return bool(suffix) and len(h) > len(suffix) and h.endswith(suffix)


def trusts_response_ids(base_url: Any, extra_hosts: Iterable[str] = ()) -> bool:
    """Whether response ids from the upstream at ``base_url`` are trusted."""
    host = host_of(base_url)
    if not host:
        return False
    return any(host_matches(host, p) for p in (*TRUSTED_RESPONSE_ID_HOSTS, *extra_hosts))
