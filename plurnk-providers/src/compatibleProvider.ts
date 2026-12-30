import { EFFORTS, isRecord, type Effort } from "@plurnk/plurnk-contracts";
import { GuardBlockedError } from "@plurnk/plurnk-meta";
import { lookupCanonicalModel, parseRoutedModelId } from "@plurnk/plurnk-models";
import ModelProvider, { type ProviderFetch, type ReasoningStyle } from "./ModelProvider.ts";
import { providerCostNormalizer } from "./accounting.ts";
import { inputModalitiesOf } from "./catalogProvider.ts";
import { estimateProviderCost } from "./cost.ts";
import {
    assertProviderEgressTarget,
    contextWindowFromEnv,
    costOverrideFromEnv,
    declaredInputModalities,
    declaredReasoningEfforts,
    effectiveContextWindow,
    effectiveMaxOutputTokens,
    dataCaptureFromEnv,
    generationEnvelopeFromEnv,
    maxOutputTokensFromEnv,
    normalizeInputModalityToken,
    parseOptionalFloat,
    parseOptionalInt,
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
    parseMaxConcurrency,
} from "./env.ts";
import { ProviderError } from "./errors.ts";
import { providerSource } from "./notices.ts";
import { UnsupportedEffortError, type InputModality, type Provider } from "./types.ts";
import { emitWarningOnce } from "./warnings.ts";
import { attributionHeadersFromEnv } from "./attributionHeaders.ts";
import { withProviderDefaults } from "./defaults.ts";
import { resolveCompatibleEndpoint } from "./modelAdapters.ts";
import { providerSetting } from "./provider-env.ts";
import { adaptiveEffortFromEnv } from "./reasoning-effort.ts";

type EndpointProbe = {
    nCtx: number | null;
    maxOutputTokens: number | null;
    llamaServer: boolean;
    servedModel: string | null;
    inputModalities: ReadonlySet<InputModality>;
    hasModalities: boolean;
    failed: boolean;
};

const EMPTY_MODALITIES: ReadonlySet<InputModality> = new Set();

const FAILED_PROBE: EndpointProbe = {
    nCtx: null,
    maxOutputTokens: null,
    llamaServer: false,
    servedModel: null,
    inputModalities: EMPTY_MODALITIES,
    hasModalities: false,
    failed: true,
};

const collectProbedModalities = (out: Set<InputModality>, candidate: unknown): void => {
    if (Array.isArray(candidate)) {
        for (const item of candidate) {
            if (typeof item !== "string") continue;
            const normalized = normalizeInputModalityToken(item);
            if (normalized !== null) out.add(normalized);
        }
        return;
    }
    if (isRecord(candidate)) {
        if (candidate.vision === true || candidate.image === true) out.add("image");
        if (candidate.audio === true) out.add("audio");
        if (candidate.video === true) out.add("video");
        if (candidate.pdf === true) out.add("pdf");
        if (candidate.input !== undefined) collectProbedModalities(out, candidate.input);
        if (candidate.input_modalities !== undefined) collectProbedModalities(out, candidate.input_modalities);
    }
};

// {§provider-effort} The server enforces off and adaptive itself; a fixed effort is the
// operator's declaration of a level the served chat template distinguishes.
const templateEfforts = (provider: string, env: NodeJS.ProcessEnv): readonly Effort[] => {
    const declared: ReadonlySet<string> = new Set(declaredReasoningEfforts(provider, env));
    return EFFORTS.filter((policy) => policy === "off" || policy === "adaptive" || declared.has(policy));
};

const probeModels = async (
    url: string,
    headers: Record<string, string>,
    model: string,
    timeout: number,
    fetchFn: ProviderFetch,
): Promise<EndpointProbe> => {
    const modelsUrl = url.replace(/\/chat\/completions$/, "/models");
    try {
        const response = await fetchFn(modelsUrl, {
            headers,
            ...(timeout > 0 ? { signal: AbortSignal.timeout(timeout) } : {}),
        });
        if (!response.ok) {
            return FAILED_PROBE;
        }
        const data: unknown = await response.json();
        const rows = isRecord(data) && Array.isArray(data.data) ? data.data.filter(isRecord) : [];
        const { baseId } = parseRoutedModelId(model);
        const modelLower = model.toLowerCase();
        const baseLower = baseId.toLowerCase();
        const row =
            rows.find((candidate) => candidate.id === model)
            ?? (baseId !== model ? rows.find((candidate) => candidate.id === baseId) : undefined)
            ?? rows.find((candidate) => typeof candidate.id === "string" && candidate.id.toLowerCase() === modelLower)
            ?? (baseLower !== modelLower
                ? rows.find((candidate) => typeof candidate.id === "string" && candidate.id.toLowerCase() === baseLower)
                : undefined)
            ?? (rows.length === 1 ? rows[0] : undefined);
        const meta = row?.meta;
        const topProvider = isRecord(row?.top_provider) ? row.top_provider : undefined;
        const nCtx =
            (isRecord(meta) ? meta.n_ctx : undefined)
            ?? row?.n_ctx
            ?? row?.max_model_len
            ?? row?.context_length
            ?? topProvider?.context_length;
        const maxOut =
            topProvider?.max_completion_tokens
            ?? row?.max_completion_tokens
            ?? row?.max_output_tokens;
        const modalities = new Set<InputModality>();
        const hasModalities = row !== undefined && (
            row.input_modalities !== undefined
            || row.architecture !== undefined
            || row.modalities !== undefined
            || (isRecord(meta) && meta.modalities !== undefined)
        );
        if (row !== undefined) {
            collectProbedModalities(modalities, row.input_modalities);
            collectProbedModalities(modalities, row.architecture);
            collectProbedModalities(modalities, row.modalities);
            if (isRecord(meta)) collectProbedModalities(modalities, meta.modalities);
        }
        return {
            nCtx: typeof nCtx === "number" && nCtx > 0 ? nCtx : null,
            maxOutputTokens: typeof maxOut === "number" && maxOut > 0 ? maxOut : null,
            llamaServer: row?.meta !== undefined,
            servedModel: typeof row?.id === "string" && row.id.length > 0 ? row.id : null,
            inputModalities: modalities,
            hasModalities,
            failed: false,
        };
    } catch (cause) {
        if (cause instanceof ProviderError || cause instanceof GuardBlockedError) throw cause;
        return FAILED_PROBE;
    }
};

const probeModelsRetrying = async (
    url: string,
    headers: Record<string, string>,
    model: string,
    timeout: number,
    attempts: number,
    delay: number,
    fetchFn: ProviderFetch,
): Promise<EndpointProbe> => {
    let result: EndpointProbe = FAILED_PROBE;
    for (let attempt = 0; attempt < attempts; attempt += 1) {
        if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, delay * 2 ** (attempt - 1)));
        result = await probeModels(url, headers, model, timeout, fetchFn);
        if (!result.failed) return result;
    }
    return result;
};

const probeProps = async (
    url: string,
    headers: Record<string, string>,
    timeout: number,
    fetchFn: ProviderFetch,
): Promise<{ slotCount: number | null; eosText: string | null; inputModalities: ReadonlySet<InputModality> }> => {
    try {
        const response = await fetchFn(url.replace(/(?:\/v1)?\/chat\/completions$/, "/props"), {
            headers,
            ...(timeout > 0 ? { signal: AbortSignal.timeout(timeout) } : {}),
        });
        if (!response.ok) return { slotCount: null, eosText: null, inputModalities: EMPTY_MODALITIES };
        const data: unknown = await response.json();
        const props: Readonly<Record<string, unknown>> = isRecord(data) ? data : {};
        const modalities = new Set<InputModality>();
        collectProbedModalities(modalities, props.modalities);
        return {
            slotCount: typeof props.total_slots === "number" && Number.isSafeInteger(props.total_slots) && props.total_slots > 0
                ? props.total_slots
                : null,
            eosText: typeof props.eos_token === "string" && props.eos_token.length > 0 ? props.eos_token : null,
            inputModalities: modalities,
        };
    } catch (cause) {
        if (cause instanceof ProviderError || cause instanceof GuardBlockedError) throw cause;
        return { slotCount: null, eosText: null, inputModalities: EMPTY_MODALITIES };
    }
};

export const compatibleProviderFromEnv = async (
    env: NodeJS.ProcessEnv,
    model: string,
    baseUrlOverride?: string,
    provider = "openai",
): Promise<Provider> => {
    // The knobs remain universal and fail hard when malformed, but this local compatible
    // route declares no vendor cache projection: llama-server already owns slot affinity.
    cacheAffinityFromEnv(env, provider);
    cacheWritePolicyFromEnv(env, provider);
    const attributionHeaders = attributionHeadersFromEnv(provider, env);
    parseMaxConcurrency(env);
    const lanePolicy = lanePolicyFromEnv(env);
    const egressPolicy = providerEgressPolicyFromEnv(env, provider);
    const fetchFn = providerFetchFromPolicy(egressPolicy, provider);
    const { url, headers, adapter } = resolveCompatibleEndpoint(provider, env, baseUrlOverride);
    await assertProviderEgressTarget(url, egressPolicy, provider);
    const timeout = parseTimeoutMs(env.PLURNK_PROVIDERS_FETCH_TIMEOUT_MS, "PLURNK_PROVIDERS_FETCH_TIMEOUT_MS", provider);
    const attempts = parseRequiredInt(env.PLURNK_PROVIDERS_PROBE_ATTEMPTS, "PLURNK_PROVIDERS_PROBE_ATTEMPTS", provider);
    const [pinKey, pinRaw] = providerSetting(provider, env, "LLAMA_SERVER");
    if (pinRaw !== undefined && pinRaw !== "" && pinRaw !== "0" && pinRaw !== "1") {
        throw new Error(`${provider} provider: ${pinKey} must be "1", "0", or unset`);
    }
    const probe = await probeModelsRetrying(
        url,
        headers,
        model,
        timeout,
        attempts,
        parseRequiredInt(env.PLURNK_PROVIDERS_PROBE_DELAY_MS, "PLURNK_PROVIDERS_PROBE_DELAY_MS", provider),
        fetchFn,
    );
    const pinned = pinRaw === undefined || pinRaw === "" ? null : pinRaw === "1";
    const llamaServer = pinned ?? (adapter === "llama-server" ? true : probe.llamaServer);
    const canonicalInfo = llamaServer
        ? null
        : (lookupCanonicalModel(model) ?? (probe.servedModel !== null ? lookupCanonicalModel(probe.servedModel) : null));
    const contextWindow = effectiveContextWindow(
        contextWindowFromEnv(env, provider),
        probe.nCtx ?? canonicalInfo?.contextWindow ?? null,
    );
    const maxOutputTokens = effectiveMaxOutputTokens(
        maxOutputTokensFromEnv(env, provider),
        probe.maxOutputTokens ?? canonicalInfo?.maxOutputTokens ?? null,
        contextWindow,
    );
    if (probe.failed && pinned === null && adapter !== "llama-server") {
        emitWarningOnce(
            `${provider} provider: llama-server detection failed after ${attempts} attempts; pin PLURNK_PROVIDERS_LLAMA_SERVER=1 when this is a llama-server`,
            "PLURNK_PROBE_FAILED",
        );
    }
    if (contextWindow === null) {
        emitWarningOnce(
            `${provider} provider: context window underivable for "${model}"; set PLURNK_PROVIDERS_CONTEXT_WINDOW`,
            "PLURNK_CONTEXT_UNKNOWN",
        );
    }

    const explicitModalities = declaredInputModalities(provider, env);
    const probedModalities = new Set<InputModality>(probe.inputModalities);
    const declaredEfforts = declaredReasoningEfforts(provider, env);
    let reasoningStyle: ReasoningStyle = "none";
    let reasoningRequestBody: ((mode: Effort, budget: number | null) => Record<string, unknown>) | undefined;
    let slotCount: number | null = null;
    let eosText: string | undefined;
    let tokenizeUrl: string | undefined;
    let promptTokensUrl: string | undefined;
    if (llamaServer) {
        reasoningStyle = "template";
        const props = await probeProps(url, headers, timeout, fetchFn);
        slotCount = props.slotCount;
        eosText = props.eosText ?? undefined;
        for (const modality of props.inputModalities) probedModalities.add(modality);
        tokenizeUrl = url.replace(/(?:\/v1)?\/chat\/completions$/, "/tokenize");
        promptTokensUrl = url.replace(/(?:\/v1)?\/chat\/completions$/, "/v1/chat/completions/input_tokens");
    } else if (declaredEfforts.length > 0) {
        const wireEffortSet = new Set<string>(declaredEfforts);
        const adaptiveWireEffort = adaptiveEffortFromEnv(withProviderDefaults(env), declaredEfforts);
        reasoningRequestBody = (mode, budget) => {
            if (budget !== null) {
                throw new TypeError(`${provider} provider: reasoning budget is unsupported on this route`);
            }
            if (mode === "off") return wireEffortSet.has("none") ? { reasoning_effort: "none" } : {};
            if (mode !== "adaptive") return { reasoning_effort: mode };
            return adaptiveWireEffort !== undefined ? { reasoning_effort: adaptiveWireEffort } : {};
        };
    }
    const inputModalities: ReadonlySet<InputModality> = explicitModalities
        ?? (llamaServer || probe.hasModalities
            ? probedModalities
            : inputModalitiesOf(canonicalInfo?.modalities.input));

    if (!llamaServer) {
        emitWarningOnce(
            `${provider} provider: request-level prompt counting is a chars/2 estimate; capacity is deferred to the provider`,
            "PLURNK_PROMPT_COUNT_ESTIMATE",
        );
    }
    const envelope = generationEnvelopeFromEnv(env, provider, contextWindow, maxOutputTokens);
    const effort = effortFromEnv(env, provider, envelope.reasoningBudget);
    const acceptsDeclaredEfforts = reasoningStyle === "template" || declaredEfforts.length > 0;
    const supportedEfforts: readonly Effort[] = acceptsDeclaredEfforts
        ? templateEfforts(provider, env)
        : ["off", "adaptive"];
    if (!supportedEfforts.includes(effort.mode)) {
        throw new UnsupportedEffortError(providerSource(provider), effort.mode, supportedEfforts, acceptsDeclaredEfforts
            ? `Declare each effort the served chat template distinguishes: PLURNK_PROVIDERS_REASONING_EFFORTS=${effort.mode} (comma-separated; an alias suffix scopes it to one alias).`
            : "This route sends no fixed-effort control.");
    }
    const costOverride = costOverrideFromEnv(env, provider);
    let estimateCost:
        | ((usage: Parameters<typeof estimateProviderCost>[0]) => ReturnType<typeof estimateProviderCost>)
        | undefined;
    if (costOverride !== null) {
        if (costOverride.input === undefined || costOverride.output === undefined) {
            throw new Error(
                `${provider} provider: PLURNK_PROVIDERS_COST_INPUT and PLURNK_PROVIDERS_COST_OUTPUT must both be set when catalog rates are absent`,
            );
        }
        const rates = { ...costOverride, input: costOverride.input, output: costOverride.output };
        estimateCost = (usage) =>
            estimateProviderCost(usage, rates, "operator PLURNK_PROVIDERS_COST_* override over Models.dev catalog rates");
    }
    return new ModelProvider({
        inferenceAdmission: inferenceAdmissionFromEnv(env, url.replace(/\/chat\/completions$/, ""), slotCount),
        ...lanePolicy,
        model,
        url,
        headers,
        fetch: fetchFn,
        attributionHeaders,
        contextWindow,
        inputModalities,
        maxInputTokens: null,
        maxOutputTokens,
        outputBudget: envelope.outputBudget,
        outputFloor: envelope.outputFloor,
        reasoningBudget: effort.budget,
        supportedEfforts,
        ...(estimateCost === undefined ? {} : { estimateCost }),
        normalizeCost: providerCostNormalizer(adapter ?? "openai-compatible", { hasCostOverride: costOverride !== null }),
        fetchTimeoutMs: timeout,
        operationTimeoutMs: parseTimeoutMs(env.PLURNK_PROVIDERS_OPERATION_TIMEOUT_MS, "PLURNK_PROVIDERS_OPERATION_TIMEOUT_MS", provider),
        effort,
        reasoningResponseStyle: reasoningResponseStyleFromEnv(env, provider),
        reasoningStyle,
        ...(reasoningRequestBody === undefined ? {} : { reasoningRequestBody }),
        ...samplingFromEnv(env, provider),
        repeatPenalty: parseOptionalFloat(env.PLURNK_PROVIDERS_REPEAT_PENALTY, "PLURNK_PROVIDERS_REPEAT_PENALTY", provider, 0),
        dryMultiplier: parseOptionalFloat(env.PLURNK_PROVIDERS_DRY_MULTIPLIER, "PLURNK_PROVIDERS_DRY_MULTIPLIER", provider, 0) ?? undefined,
        dryBase: parseOptionalFloat(env.PLURNK_PROVIDERS_DRY_BASE, "PLURNK_PROVIDERS_DRY_BASE", provider, 0) ?? undefined,
        dryAllowedLength: parseOptionalInt(env.PLURNK_PROVIDERS_DRY_ALLOWED_LENGTH, "PLURNK_PROVIDERS_DRY_ALLOWED_LENGTH", provider) ?? undefined,
        repeatLastN: parseOptionalInt(env.PLURNK_PROVIDERS_REPEAT_LAST_N, "PLURNK_PROVIDERS_REPEAT_LAST_N", provider) ?? undefined,
        retryAttempts: parseRequiredInt(env.PLURNK_PROVIDERS_RETRY_ATTEMPTS, "PLURNK_PROVIDERS_RETRY_ATTEMPTS", provider),
        errorDetailLimit: parseRequiredInt(env.PLURNK_PROVIDERS_ERROR_DETAIL_LIMIT, "PLURNK_PROVIDERS_ERROR_DETAIL_LIMIT", provider),
        source: providerSource(provider),
        ...dataCaptureFromEnv(env, provider),
        eosText,
        tokenizeUrl,
        promptTokensUrl,
        servedModel: probe.servedModel ?? undefined,
        requiresOutputBudget: llamaServer || undefined,
    });
};
