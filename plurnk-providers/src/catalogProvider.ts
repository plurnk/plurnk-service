import {
    catalogSnapshot,
    lookupCanonicalModel,
    lookupProvider,
    parseRoutedModelId,
    resolveModel,
    type ModelInfo,
    type ModelEffort,
    type ProviderInfo,
} from "@plurnk/plurnk-models";
import {
    assertProviderEgressUrlSyntax,
    costOverrideFromEnv,
    contextWindowFromEnv,
    declaredInputModalities,
    declaredReasoningEfforts,
    effectiveContextWindow,
    effectiveMaxOutputTokens,
    dataCaptureFromEnv,
    generationEnvelopeFromEnv,
    maxOutputTokensFromEnv,
    normalizeInputModalityToken,
    parseOptionalFloat,
    providerEgressPolicyFromEnv,
    providerFetchFromPolicy,
    samplingFromEnv,
    parseRequiredInt,
    parseTimeoutMs,
    cacheAffinityFromEnv,
    cacheWritePolicyFromEnv,
    effortFromEnv,
    reasoningResponseStyleFromEnv,
    inferenceAdmissionFromEnv,
    lanePolicyFromEnv,
} from "./env.ts";
import ModelProvider, {
    type ModelProviderConfig,
    type NativeEffort,
    type CacheAffinity,
    type PromptCacheStyle,
    type NativeRequestControls,
} from "./ModelProvider.ts";
import { configuredProviderInfo, createProviderModel } from "./modelAdapters.ts";
import { providerSource } from "./notices.ts";
import { providerSetting } from "./provider-env.ts";
import type { InputModality, Provider, ProviderCostNormalizer, ProviderModel } from "./types.ts";
import { EFFORTS, type Effort } from "@plurnk/plurnk-contracts";
import { estimateProviderCost } from "./cost.ts";
import { emitWarningOnce } from "./warnings.ts";
import { adaptiveEffortFromEnv } from "./reasoning-effort.ts";
import { withProviderDefaults } from "./defaults.ts";
import { attributionHeadersFromEnv } from "./attributionHeaders.ts";
import type { ExtensionAttribution, ExtensionAttributionContext } from "@plurnk/plurnk-meta";

// {§provider-interface} — the catalog's input modalities, kept to the vocabulary the wire
// can carry; an unknown model declares none.
export const inputModalitiesOf = (input: readonly string[] | undefined): ReadonlySet<InputModality> => {
    const out = new Set<InputModality>();
    for (const entry of input ?? []) {
        const normalized = normalizeInputModalityToken(entry);
        if (normalized !== null) out.add(normalized);
    }
    return out;
};

const activationPolicies = Object.freeze(["off", "adaptive"] as const);

const nativeEfforts: ReadonlySet<string> = new Set<NativeEffort>([
    "minimal", "low", "medium", "high", "xhigh", "max",
]);

const adapterSupportsNativeMax = (
    adapter: string | undefined,
    api: ProviderModel["api"] | undefined,
): boolean =>
    adapter !== "google"
    && adapter !== "google-vertex"
    && api !== "google-generative-ai"
    && api !== "google-vertex";

const catalogWireEfforts = (
    info: ModelInfo,
    declared: readonly Exclude<ModelEffort, null>[] = [],
): readonly Exclude<ModelEffort, null>[] => [
    ...new Set([
        ...(info.reasoningOptions
            ?.filter((option) => option.type === "effort")
            .flatMap((option) => option.values.flatMap((value) => value === null ? [] : [value])) ?? []),
        ...declared,
    ]),
];

const catalogSupportsToggle = (info: ModelInfo): boolean =>
    info.reasoningOptions?.some((option) => option.type === "toggle") === true;

const assertCatalogReasoningBudget = (
    name: string,
    info: ModelInfo | undefined,
    budget: number,
): void => {
    for (const option of info?.reasoningOptions ?? []) {
        if (option.type !== "budget_tokens") continue;
        if (option.min !== undefined && budget < option.min) {
            throw new TypeError(`${name} provider: reasoning budget ${budget} is below catalog minimum ${option.min}`);
        }
        if (option.max !== undefined && budget > option.max) {
            throw new TypeError(`${name} provider: reasoning budget ${budget} exceeds catalog maximum ${option.max}`);
        }
    }
};

const CUSTOM_REASONING_PROVIDERS: ReadonlySet<string> = new Set([
    "openrouter",
    "deepinfra",
    "togetherai",
    "deepseek",
    "alibaba",
    "fireworks-ai",
    "cloudflare-workers-ai",
]);

const supportsReasoningOff = (
    name: string,
    info: ModelInfo | undefined,
    wireEfforts: ReadonlySet<string>,
    declaredEfforts: readonly ModelEffort[],
): boolean => {
    if (info?.reasoning === false) return true;
    if (name === "cloudflare-workers-ai") {
        return info === undefined || wireEfforts.has("none");
    }
    if (CUSTOM_REASONING_PROVIDERS.has(name)) {
        return info === undefined || wireEfforts.has("none") || catalogSupportsToggle(info);
    }
    return info === undefined && declaredEfforts.length === 0
        || wireEfforts.has("none")
        || info !== undefined && catalogSupportsToggle(info);
};

const reasoningCapabilities = (
    name: string,
    env: NodeJS.ProcessEnv,
    info: ModelInfo | undefined,
    native: boolean,
    nativeSupportsMax = true,
): {
    readonly declaredEfforts: readonly Exclude<ModelEffort, null>[];
    readonly efforts: readonly [Effort, ...Effort[]];
    readonly outputTokenField?: "max_tokens" | "max_completion_tokens";
    readonly reasoningRequestBody?: (mode: Effort, reasoningBudget: number | null) => Record<string, unknown>;
} => {
    const declaredEfforts = declaredReasoningEfforts(name, env);
    const wireEfforts = info === undefined ? [...declaredEfforts] : catalogWireEfforts(info, declaredEfforts);
    const wireEffortSet = new Set<string>(wireEfforts);
    const customProjection = !native || CUSTOM_REASONING_PROVIDERS.has(name);
    const supportsMax = customProjection || nativeSupportsMax;
    const needsAdaptiveWireEffort = info?.reasoning !== false && (
        (CUSTOM_REASONING_PROVIDERS.has(name) && name !== "fireworks-ai" && (name !== "cloudflare-workers-ai" || info !== undefined || declaredEfforts.length > 0))
        || (!native && declaredEfforts.length > 0)
    );
    const adaptiveWireEffort = needsAdaptiveWireEffort ? adaptiveEffortFromEnv(env, wireEfforts) : undefined;
    const allowFixed = native || CUSTOM_REASONING_PROVIDERS.has(name) || declaredEfforts.length > 0;
    const allowOff = supportsReasoningOff(name, info, wireEffortSet, declaredEfforts);

    const supported = info?.reasoning === false || info === undefined && declaredEfforts.length === 0
        ? activationPolicies
        : EFFORTS.filter((policy) => policy === "adaptive"
            || policy === "off" && allowOff
            || allowFixed
                && (policy === "low" || policy === "medium" || policy === "high" || policy === "xhigh"
                    || policy === "max" && supportsMax)
                && wireEffortSet.has(policy));
    const [first, ...rest] = supported;
    if (first === undefined) throw new TypeError(`${name} provider: no portable effort is representable`);
    const efforts = [first, ...rest] satisfies [Effort, ...Effort[]];

    if (native && (!CUSTOM_REASONING_PROVIDERS.has(name) || info?.reasoning === false)) {
        return { declaredEfforts, efforts };
    }

    const rejectBudget = (budget: number | null): void => {
        if (budget !== null) throw new TypeError(`${name} provider: reasoning budget is unsupported on this route`);
    };

    return {
        declaredEfforts,
        efforts,
        ...(name === "alibaba" ? { outputTokenField: "max_completion_tokens" as const } : {}),
        reasoningRequestBody: (mode, budget) => {
            if (info?.reasoning === false) {
                if (budget !== null) throw new TypeError(`${name} model does not support reasoning`);
                return {};
            }
            switch (name) {
                case "openrouter":
                    if (mode === "off") return { reasoning: { effort: "none" } };
                    if (budget !== null) {
                        if (mode !== "adaptive") {
                            throw new TypeError(`${name} provider: reasoning effort and budget are exclusive; choose one control`);
                        }
                        assertCatalogReasoningBudget(name, info, budget);
                        return { reasoning: { enabled: true, max_tokens: budget } };
                    }
                    if (mode !== "adaptive") return { reasoning: { enabled: true, effort: mode } };
                    return {
                        reasoning: adaptiveWireEffort === undefined
                            ? { enabled: true }
                            : { enabled: true, effort: adaptiveWireEffort },
                    };
                case "deepseek":
                    rejectBudget(budget);
                    if (mode === "off") return { thinking: { type: "disabled" } };
                    if (mode !== "adaptive") return { thinking: { type: "enabled" }, reasoning_effort: mode };
                    return {
                        thinking: { type: "enabled" },
                        ...(adaptiveWireEffort === undefined ? {} : { reasoning_effort: adaptiveWireEffort }),
                    };
                case "alibaba":
                    if (mode === "off") return { enable_thinking: false };
                    if (budget !== null) {
                        if (mode !== "adaptive") {
                            throw new TypeError(`${name} provider: reasoning effort and budget are exclusive; choose one control`);
                        }
                        assertCatalogReasoningBudget(name, info, budget);
                        return { enable_thinking: true, thinking_budget: budget };
                    }
                    if (mode !== "adaptive") return { enable_thinking: true, reasoning_effort: mode };
                    return {
                        enable_thinking: true,
                        ...(adaptiveWireEffort === undefined ? {} : { reasoning_effort: adaptiveWireEffort }),
                    };
                case "deepinfra":
                case "togetherai":
                case "fireworks-ai":
                case "cloudflare-workers-ai":
                    rejectBudget(budget);
                    if (name === "cloudflare-workers-ai" && info === undefined && declaredEfforts.length === 0) return {};
                    if (mode === "off") return { reasoning_effort: "none" };
                    if (mode !== "adaptive") return { reasoning_effort: mode };
                    if (adaptiveWireEffort !== undefined) return { reasoning_effort: adaptiveWireEffort };
                    if (name === "fireworks-ai" && info !== undefined && catalogSupportsToggle(info)) {
                        return { reasoning_effort: true };
                    }
                    return {};
                default:
                    rejectBudget(budget);
                    if (mode === "off") return wireEffortSet.has("none") ? { reasoning_effort: "none" } : {};
                    if (mode !== "adaptive") return { reasoning_effort: mode };
                    return declaredEfforts.length > 0 && adaptiveWireEffort !== undefined
                        ? { reasoning_effort: adaptiveWireEffort }
                        : {};
            }
        },
    };
};

// {§provider-effort} Read-only discovery and construction share admission;
// the compatible adapter is the only catalog transport without a native model.
export const catalogEfforts = (
    provider: ProviderInfo,
    info: ModelInfo,
    env: NodeJS.ProcessEnv,
): readonly [Effort, ...Effort[]] => {
    const usesNativeTransport = provider.adapter !== "openai-compatible"
        || (info.shape ?? provider.shape) === "responses";
    return reasoningCapabilities(
        provider.id,
        withProviderDefaults(env),
        info,
        usesNativeTransport,
        adapterSupportsNativeMax(provider.adapter, undefined),
    ).efforts;
};

const adaptiveEffortProjection = ({
    name,
    env,
    model,
    providerModel,
    reasoningCapable,
    info,
    declared,
    nativeSupportsMax,
}: {
    name: string;
    env: NodeJS.ProcessEnv;
    model: string;
    providerModel?: ProviderModel;
    reasoningCapable: boolean;
    info?: ModelInfo;
    declared: readonly Exclude<ModelEffort, null>[];
    nativeSupportsMax: boolean;
}): Pick<ModelProviderConfig, "adaptiveEffort" | "nativeAdaptiveThinking"> => {
    if (!reasoningCapable) return { adaptiveEffort: "provider-default" };
    if ((name === "anthropic" || providerModel?.api === "anthropic-messages") && model.includes("claude-")) {
        return {
            adaptiveEffort: "provider-default",
            nativeAdaptiveThinking: true,
        };
    }
    if ((name === "amazon-bedrock" || providerModel?.api === "bedrock-converse-stream") && model.includes("claude-")) {
        return {
            adaptiveEffort: "provider-default",
            nativeAdaptiveThinking: true,
        };
    }
    if (info !== undefined) {
        return {
            adaptiveEffort: adaptiveEffortFromEnv(env, catalogWireEfforts(info, declared)
                .filter((effort): effort is NativeEffort =>
                    effort !== null
                    && nativeEfforts.has(effort)
                    && (effort !== "max" || nativeSupportsMax))) ?? "provider-default",
        };
    }
    return { adaptiveEffort: "provider-default" };
};

export const providerFromModelAdapter = ({
    name,
    env,
    model,
    providerModel,
    normalizeCost,
    url,
    headers,
    contextWindow,
    info,
    attributions,
    cacheAffinity,
    promptCacheBreakpoints,
    additiveReasoningProvider,
    requestControls,
    endpoint,
    customReasoningRequestBody,
}: {
    name: string;
    env: NodeJS.ProcessEnv;
    model: string;
    providerModel?: ProviderModel;
    normalizeCost?: ProviderCostNormalizer;
    url?: string;
    headers?: Readonly<Record<string, string>>;
    contextWindow: number;
    info?: ModelInfo;
    attributions?: (context: ExtensionAttributionContext) => ExtensionAttribution;
    cacheAffinity?: CacheAffinity;
    promptCacheBreakpoints?: PromptCacheStyle;
    additiveReasoningProvider?: "anthropic" | "bedrock";
    requestControls?: NativeRequestControls;
    endpoint?: string;
    customReasoningRequestBody?: (mode: Effort, reasoningBudget: number | null) => Record<string, unknown>;
}): Provider => {
    emitWarningOnce(
        `${name} provider: request-level prompt counting is a chars/2 estimate; capacity is deferred to the provider`,
        "PLURNK_PROMPT_COUNT_ESTIMATE",
    );

    const fallbackCanonical = info === undefined ? lookupCanonicalModel(model) : null;
    const maxInputTokens = info?.maxInputTokens ?? null;
    const maxOutputTokens = effectiveMaxOutputTokens(
        maxOutputTokensFromEnv(env, name),
        info?.maxOutputTokens ?? fallbackCanonical?.maxOutputTokens ?? null,
        contextWindow,
    );
    const envelope = generationEnvelopeFromEnv(
        env,
        name,
        contextWindow,
        maxOutputTokens,
    );
    const effort = effortFromEnv(env, name, envelope.reasoningBudget);
    const reasoningCapable = info?.reasoning === true;
    const nativeSupportsMax = adapterSupportsNativeMax(undefined, providerModel?.api);
    const {
        declaredEfforts,
        efforts,
        outputTokenField,
        reasoningRequestBody: catalogReasoningRequestBody,
    } = reasoningCapabilities(
        name, env, info, providerModel !== undefined, nativeSupportsMax,
    );
    const reasoningRequestBody = customReasoningRequestBody ?? catalogReasoningRequestBody;
    const adaptiveEffort = adaptiveEffortProjection({
        name,
        env,
        model,
        providerModel,
        reasoningCapable,
        info,
        declared: declaredEfforts,
        nativeSupportsMax,
    });

    const catalogCost = info?.cost;
    const catalogTiers = info?.costTiers?.map((tier) => ({
        contextOver: tier.contextOver,
        input: tier.inputPer1M,
        output: tier.outputPer1M,
        ...(tier.reasoningPer1M === undefined ? {} : { reasoning: tier.reasoningPer1M }),
        ...(tier.cacheReadPer1M === undefined ? {} : { cacheRead: tier.cacheReadPer1M }),
        ...(tier.cacheWritePer1M === undefined ? {} : { cacheWrite: tier.cacheWritePer1M }),
    }));
    const catalogRates = catalogCost === undefined ? null : {
        input: catalogCost.inputPer1M,
        output: catalogCost.outputPer1M,
        ...(catalogCost.reasoningPer1M === undefined
            ? {}
            : { reasoning: catalogCost.reasoningPer1M }),
        ...(catalogCost.cacheReadPer1M === undefined
            ? {}
            : { cacheRead: catalogCost.cacheReadPer1M }),
        ...(catalogCost.cacheWritePer1M === undefined
            ? {}
            : { cacheWrite: catalogCost.cacheWritePer1M }),
        ...(catalogTiers === undefined || catalogTiers.length === 0
            ? {}
            : { tiers: catalogTiers }),
    };
    // {§provider-monetary-evidence} (#1357): the catalog is the starting point; a declared
    // override merges over it, and the estimate's source names the overlay.
    const costOverride = costOverrideFromEnv(env, name);
    let rates = catalogRates;
    if (costOverride !== null) {
        const { tiers: inheritedTiers, ...baseCatalogRates } = catalogRates ?? {};
        const merged = { ...baseCatalogRates, ...costOverride };
        if (merged.input === undefined || merged.output === undefined) {
            throw new Error(
                `${name} provider: PLURNK_PROVIDERS_COST_INPUT and PLURNK_PROVIDERS_COST_OUTPUT must both be set when catalog rates are absent`,
            );
        }
        const retainTiers =
            inheritedTiers !== undefined
            && costOverride.input === undefined
            && costOverride.output === undefined;
        rates = {
            ...merged,
            input: merged.input,
            output: merged.output,
            ...(retainTiers
                ? { tiers: inheritedTiers.map((tier) => ({ ...tier, ...costOverride })) }
                : {}),
        };
    }
    const rateSource = costOverride === null
        ? "Models.dev catalog rates"
        : "operator PLURNK_PROVIDERS_COST_* override over Models.dev catalog rates";
    const estimateCost = (usage: Parameters<typeof estimateProviderCost>[0]) =>
        estimateProviderCost(usage, rates, rateSource);
    const affinityEnabled = cacheAffinityFromEnv(env, name);
    const cacheWritePolicy = cacheWritePolicyFromEnv(env, name);
    const attributionHeaders = attributionHeadersFromEnv(name, env);
    const egressPolicy = providerEgressPolicyFromEnv(env, name);
    for (const candidateUrl of [providerModel?.baseUrl, url, endpoint]) {
        if (candidateUrl !== undefined) {
            assertProviderEgressUrlSyntax(candidateUrl, egressPolicy, name);
        }
    }
    const fetchFn = providerFetchFromPolicy(egressPolicy, name);

    return new ModelProvider({
        inferenceAdmission: inferenceAdmissionFromEnv(env, endpoint ?? url?.replace(/\/chat\/completions$/, "") ?? `sdk:${name}`),
        ...lanePolicyFromEnv(env),
        model,
        fetch: fetchFn,
        ...(attributions === undefined ? {} : { attributions }),
        ...(providerModel === undefined ? {} : { providerModel }),
        ...(normalizeCost === undefined ? {} : { normalizeCost }),
        ...(url === undefined ? {} : { url }),
        ...(headers === undefined ? {} : { headers: { ...headers } }),
        attributionHeaders,
        contextWindow,
        // {§provider-interface} — explicit operator declaration overrides catalog input modalities.
        inputModalities: declaredInputModalities(name, env) ?? inputModalitiesOf((info ?? fallbackCanonical)?.modalities.input),
        maxInputTokens,
        maxOutputTokens,
        outputBudget: envelope.outputBudget,
        outputFloor: envelope.outputFloor,
        reasoningBudget: effort.budget,
        supportedEfforts: efforts,
        ...adaptiveEffort,
        ...(additiveReasoningProvider === undefined || !reasoningCapable
            ? {}
            : { additiveReasoningProvider }),
        fetchTimeoutMs: parseTimeoutMs(env.PLURNK_PROVIDERS_FETCH_TIMEOUT_MS, "PLURNK_PROVIDERS_FETCH_TIMEOUT_MS", name),
        operationTimeoutMs: parseTimeoutMs(env.PLURNK_PROVIDERS_OPERATION_TIMEOUT_MS, "PLURNK_PROVIDERS_OPERATION_TIMEOUT_MS", name),
        effort,
        reasoningResponseStyle: reasoningResponseStyleFromEnv(env, name),
        ...samplingFromEnv(env, name),
        repeatPenalty: parseOptionalFloat(env.PLURNK_PROVIDERS_REPEAT_PENALTY, "PLURNK_PROVIDERS_REPEAT_PENALTY", name, 0),
        retryAttempts: parseRequiredInt(env.PLURNK_PROVIDERS_RETRY_ATTEMPTS, "PLURNK_PROVIDERS_RETRY_ATTEMPTS", name),
        errorDetailLimit: parseRequiredInt(env.PLURNK_PROVIDERS_ERROR_DETAIL_LIMIT, "PLURNK_PROVIDERS_ERROR_DETAIL_LIMIT", name),
        ...(outputTokenField === undefined ? {} : { outputTokenField }),
        ...(reasoningRequestBody === undefined ? {} : { reasoningRequestBody }),
        ...(affinityEnabled && cacheAffinity !== undefined ? { cacheAffinity } : {}),
        ...(cacheWritePolicy !== "off" && promptCacheBreakpoints !== undefined
            ? { cacheBreakpoints: cacheWritePolicy }
            : {}),
        ...(promptCacheBreakpoints === undefined ? {} : { promptCacheStyle: promptCacheBreakpoints }),
        serviceTier: env.PLURNK_PROVIDERS_SERVICE_TIER,
        ...(requestControls === undefined ? {} : { requestControls }),
        ...(info?.structuredOutput === undefined ? {} : { structuredOutput: info.structuredOutput }),
        estimateCost,
        source: providerSource(name),
        ...dataCaptureFromEnv(env, name),
    });
};

// A model the snapshot does not resolve is named as such, with the ids it may have meant: those that share its
// final path segment ambiguously, or whose final segment begins with it.
const uncatalogedModel = (name: string, model: string): string => {
    const ids = Object.keys(catalogSnapshot()[name] ?? {});
    const ambiguous = ids.filter((id) => id.endsWith(`/${model}`));
    const near = ambiguous.length > 0 ? ambiguous : ids.filter((id) => (id.split("/").at(-1) ?? id).startsWith(model));
    const reason = ambiguous.length > 1 ? `matches ${ambiguous.length} Models.dev ids by path suffix` : "is not a Models.dev id or a unique path suffix of one";
    const hint = near.length === 0 ? "" : `; candidates: ${near.slice(0, 3).join(", ")}`;
    return `${name} provider: model "${model}" ${reason}${hint} — correct the model id, or set PLURNK_PROVIDERS_CONTEXT_WINDOW to route an uncataloged model`;
};

const resolveCatalogModel = (
    name: string,
    model: string,
): { readonly id: string; readonly info: ModelInfo } | null => {
    const exact = resolveModel(name, model);
    if (exact !== null) return exact;
    if (name === "openai" || name === "ollama") return null;
    const trimmed = model.trim();
    const tildeMatch = /^(~+)/u.exec(trimmed);
    const tildePrefix = tildeMatch?.[1] ?? "";
    const withoutTilde = trimmed.slice(tildePrefix.length);
    const parsed = parseRoutedModelId(trimmed);
    if (parsed.baseId === withoutTilde || parsed.baseId.length === 0) return null;
    const routeTail = withoutTilde.slice(parsed.baseId.length);
    const baseResolved =
        (tildePrefix.length > 0 ? resolveModel(name, `${tildePrefix}${parsed.baseId}`) : null)
        ?? resolveModel(name, parsed.baseId);
    if (baseResolved === null) return null;
    const resolvedWithTilde = baseResolved.id.startsWith("~")
        ? baseResolved.id
        : `${tildePrefix}${baseResolved.id}`;
    return {
        id: `${resolvedWithTilde}${routeTail}`,
        info: baseResolved.info,
    };
};

export const catalogProviderFromEnv = (
    name: string,
    env: NodeJS.ProcessEnv,
    model: string,
    baseUrlOverride?: string,
): Provider | null => {
    const resolved = resolveCatalogModel(name, model);
    const contextOverride = contextWindowFromEnv(env, name);
    const catalogProvider = lookupProvider(name);
    const configuredProvider = catalogProvider === null ? configuredProviderInfo(name, env) : null;
    if (catalogProvider === null && configuredProvider === null) return null;
    if ((name === "openai" || name === "ollama") && resolved === null) return null;
    if (catalogProvider === null && configuredProvider !== null && resolved === null) {
        if (configuredProvider.adapter === "llama-server") return null;
        if (configuredProvider.adapter === "openai-compatible" && configuredProvider.shape !== "responses") {
            const [, llamaPin] = providerSetting(name, env, "LLAMA_SERVER");
            if (contextOverride === null || (llamaPin !== undefined && llamaPin !== "" && llamaPin !== "0")) {
                return null;
            }
        }
    }
    if (resolved === null && contextOverride === null) throw new Error(uncatalogedModel(name, model));
    const wireModel = resolved?.id ?? model;
    const info = resolved?.info;
    const contextWindow = effectiveContextWindow(contextOverride, info?.contextWindow ?? null);
    if (contextWindow === null) {
        throw new Error(
            `${name} provider: context window unresolved for "${wireModel}" — set PLURNK_PROVIDERS_CONTEXT_WINDOW or update the Models.dev snapshot`,
        );
    }
    const adapted = createProviderModel(name, wireModel, env, baseUrlOverride, info?.shape);
    if (adapted === null) return null;

    return providerFromModelAdapter({
        name,
        env,
        model: wireModel,
        providerModel: adapted.providerModel,
        normalizeCost: adapted.normalizeCost,
        url: adapted.compatible?.url,
        endpoint: adapted.endpoint,
        headers: adapted.compatible?.headers,
        cacheAffinity: adapted.cacheAffinity,
        promptCacheBreakpoints: adapted.promptCacheBreakpoints,
        additiveReasoningProvider: adapted.additiveReasoningProvider,
        ...(adapted.requestControls === undefined ? {} : { requestControls: adapted.requestControls }),
        contextWindow,
        info,
    });
};
