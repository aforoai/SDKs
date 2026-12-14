// @aforoai/metering/llm: token usage from OpenAI, Anthropic and Gemini calls,
// including streams. Rules: contract/LLM-USAGE-SPEC.md.

export {
  AforoLlmMeter,
  DEFAULT_LLM_METRIC_NAMES,
  DEFAULT_LLM_PRODUCT_TYPE,
  LLM_INGEST_PATH,
  customerFromContext,
} from './meter.js';
export type {
  AforoLlmMeterOptions,
  CustomerResolver,
  LlmCallInfo,
  LlmMeasurement,
  LlmMeterStats,
  LlmUsageEvent,
  OpenAIWrapOptions,
  WrapOptions,
} from './meter.js';
export { withAforoContext, currentAforoContext } from './context.js';
export type { AforoLlmContext } from './context.js';
export { defaultEstimate, codePoints } from './estimate.js';
export type { EstimateContext, TokenEstimator } from './estimate.js';
export { LLM_CORRELATION_NAMESPACE, correlationIdFor, uuidV5 } from './ids.js';
export { TOKEN_TYPES } from './tokens.js';
export { TRUSTED_RESPONSE_ID_HOSTS, trustsResponseIds } from './hosts.js';
export type { EstimateReason, LlmApi, LlmProvider, TokenCounts, TokenType, UsageReport } from './tokens.js';
export { chatCounts, responsesCounts, openaiChat, openaiResponses } from './providers/openai.js';
export { anthropicCounts, anthropicMessages } from './providers/anthropic.js';
export { geminiCounts, geminiGenerate } from './providers/gemini.js';
export type { ProviderMapping, StreamReader } from './providers/types.js';
