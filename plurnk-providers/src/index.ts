export type {
    AssistantMessageReplay,
    AssistantThinkingBlock,
    ChatMessage,
    WireToolCall,
    ProviderToolCall,
    FinishReason,
    InferenceLaneAcquireOptions,
    InferenceLaneHandoff,
    InferenceLaneLease,
    InferenceLaneQueueState,
    Provider,
    ProviderAssistant,
    ProviderAttempt,
    ProviderAttemptFinishReason,
    ProviderExtension,
    ProviderModel,
    ProviderModelApi,
    ProviderOptions,
    ProviderReplayIdentity,
    ProviderResponse,

    ProviderAccounting,
    AttributionHeaderField,
    ProviderCallAttribution,
    ProviderCost,
    ProviderCostNormalizer,
    ProviderCallKind,
    UserCachePrefix,
    ProviderGenerateArgs,
    ProviderRequestAccounting,
    ProviderRequestCapture,
    ProviderReasoningObserver,
    ProviderRequestCapacity,
    ProviderRequestCapacityDecision,
    ProviderRequestIdentity,
    ProviderRequestObserver,
    ProviderRequestSettlement,
    ProviderUsage,
    PromptTokenMeasurement,
    TokenLogprob,
    TokenAlternative,
} from "./types.ts";
export { assertPromptTokenMeasurement } from "./promptTokens.ts";
export { assessRequestCapacity, effectiveInputCapacity, effectiveInputWall, effectiveOutputBudget, effectiveOutputFloor, requestCapacityDecision } from "./capacity.ts";

// Selector and alias parsing stay runtime-free in @plurnk/plurnk-aliases;
// ModelRoute is the contracts-owned client wire shape; ProviderSpec is the
// daemon-private construction identity that may retain an endpoint override.
export type { ModelRoute, ProviderAlias, ProviderSpec } from "@plurnk/plurnk-aliases";
export {
    candidatesOfSpec,
    parseAliasesFromEnv,
    resolveActiveRoute,
    resolveActiveRouteChain,
    resolveChildRoute,
    resolveChildRouteChain,
    resolveModelSelector,
    resolveModelSelectorChain,
    selectorNeedsAliases,
} from "@plurnk/plurnk-aliases";

export {
    instantiateProvider,
    loadActiveProvider,
    resetDiscoveryCache,
} from "./ProviderRegistry.ts";
export {
    API_KEY_FILE_MAX_BYTES,
    configuredProviderInfo,
    formatModelReadinessCauses,
    providerCredentialSpecs,
    providerReadiness,
    routeReadiness,
    validateProviderDeclarationsFromEnv,
} from "./modelAdapters.ts";
export { catalogEfforts } from "./catalogProvider.ts";

// Scope-agnostic extension discovery ({§extension-discovery}).
export { discover } from "./discover.ts";
export type { DiscoverOptions, Discovery } from "./discover.ts";

// Stable PLURNK adapter over model transports and compatible local URLs.
export { default as ModelProvider } from "./ModelProvider.ts";
export type { ModelProviderConfig, ReasoningStyle } from "./ModelProvider.ts";
export { default as InferenceAdmission } from "./InferenceAdmission.ts";
export type { InferenceAdmissionAcquireOptions, InferenceAdmissionOptions } from "./InferenceAdmission.ts";
// {§provider-interface} Front N interchangeable backends as one Provider -
// session-sticky for KV-cache reuse, overflow to a healthy sibling; the blend
// DECISION stays the consumer's, by choosing which pool to call.
export { default as Pool } from "./Pool.ts";
export type { ProviderFetch } from "./ModelProvider.ts";
export { parseRequiredInt, parseOptionalInt, parseRequiredFloat, parseOptionalFloat, requireEnv, effortFromEnv, reasoningResponseStyleFromEnv, parseEffort, scopeEnvToAlias, dataCaptureFromEnv, providerEgressPolicyFromEnv, assertProviderEgressUrlSyntax, assertProviderEgressTarget, providerFetchFromPolicy, contextWindowFromEnv, effectiveContextWindow, maxOutputTokensFromEnv, effectiveMaxOutputTokens, effectiveMaxConcurrency, parseMaxConcurrency, parseLaneBurstMs, parseLaneHandoffMs, lanePolicyFromEnv, generationEnvelopeFromEnv, resolveGenerationEnvelopeFromEnv, resolveTokenBudget, PROVIDERS_KNOBS } from "./env.ts";
export type { GenerationEnvelope, EffortSetting, ProviderEgressPolicy, ReasoningResponseStyle, TokenBudgetSpec } from "./env.ts";
export { EFFORTS } from "@plurnk/plurnk-contracts";
export type { Effort } from "@plurnk/plurnk-contracts";
export { UnsupportedEffortError } from "./types.ts";
export { normalizeUsage, calculateCostUsdDecimal, validateProviderUsage } from "./usage.ts";
export {
    addDecimals,
    estimateProviderCost,
    providerCostUsd,
    resolveProviderCost,
    sumProviderCostsUsd,
    validateChargedCost,
    validateDecimal,
    validateProviderCost,
} from "./cost.ts";
export {
    aggregateProviderAccounting,
    providerCostNormalizer,
    validateProviderRequestAccounting,
    type ProviderRequestStorageColumns,
} from "./accounting.ts";
export type { RawUsage, TokenRateTier, TokenRates } from "./usage.ts";
export { ProviderError, RETRYABLE_PROVIDER_KINDS, classifyProviderError, toProviderError } from "./errors.ts";
export { providerSource } from "./notices.ts";
export type { ProviderErrorKind } from "./errors.ts";
export type { ProviderNotice, ProviderNoticeKind } from "./notices.ts";
export type {
    ExtensionAttributionContext,
    ExtensionAttributionDeclaration,
    ExtensionAttributionSource,
} from "@plurnk/plurnk-meta";

export { default as Mock } from "./Mock.ts";
export type { MockAssistant, MockResponse, MockReturnedAssistant } from "./Mock.ts";
export { mockDefaultUsage } from "./Mock.ts";
export type { ChatContentPart, InputModality } from "./types.ts";
export { INPUT_MODALITIES, PROVIDER_MODEL_APIS, ATTRIBUTION_HEADER_FIELDS } from "./types.ts";
export {
    ATTRIBUTION_VALUE_MAX_LENGTH,
    MODULE_METADATA_MAX_KEYS,
    attributionHeadersFromEnv,
    isValidModuleMetadataKey,
    parseAttributionHeaderFields,
    projectAttributionHeaders,
    sanitizeAttributionHeaderValue,
    validateAttributionHeadersFromEnv,
} from "./attributionHeaders.ts";
export { chatMessageText } from "./types.ts";
