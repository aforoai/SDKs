"""LLM token usage from OpenAI, Anthropic and Gemini clients, streams included.

    from openai import OpenAI
    from aforo.llm import AforoLlmMeter, aforo_context, customer_from_context

    meter = AforoLlmMeter(api_key=os.environ["AFORO_API_KEY"], base_url="https://api.aforo.ai")
    client = meter.wrap_openai(OpenAI(), customer=customer_from_context)

    with aforo_context(customer_id=account.id):
        client.chat.completions.create(model="gpt-4.1", messages=messages, stream=True)

Rules: contract/LLM-USAGE-SPEC.md. The provider SDKs are not dependencies of
this package; it works with the client you pass.
"""

from .context import AforoLlmContext, aforo_context, current_aforo_context
from .estimate import default_estimate
from .ids import LLM_CORRELATION_NAMESPACE, correlation_id_for
from .meter import (
    DEFAULT_LLM_METRIC_NAMES,
    DEFAULT_LLM_PRODUCT_TYPE,
    LLM_INGEST_PATH,
    AforoLlmMeter,
    LlmCallInfo,
    LlmMeterStats,
    customer_from_context,
)
from .providers import anthropic_counts, chat_counts, gemini_counts, responses_counts
from .tokens import TOKEN_TYPES
from .hosts import TRUSTED_RESPONSE_ID_HOSTS, trusts_response_ids

__all__ = [
    "AforoLlmMeter",
    "AforoLlmContext",
    "aforo_context",
    "current_aforo_context",
    "customer_from_context",
    "LlmCallInfo",
    "LlmMeterStats",
    "DEFAULT_LLM_METRIC_NAMES",
    "DEFAULT_LLM_PRODUCT_TYPE",
    "LLM_INGEST_PATH",
    "LLM_CORRELATION_NAMESPACE",
    "correlation_id_for",
    "default_estimate",
    "TOKEN_TYPES",
    "TRUSTED_RESPONSE_ID_HOSTS",
    "trusts_response_ids",
    "chat_counts",
    "responses_counts",
    "anthropic_counts",
    "gemini_counts",
]
