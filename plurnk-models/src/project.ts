// {§model-catalog-build} {§model-catalog-projection}
// Projects a Models.dev provider map (`api.json` or `@opencode-ai/models/snapshot`)
// into the validated PLURNK model and provider catalogs.

import type {
    ModelApiShape,
    ModelCost,
    ModelCostTier,
    ModelEffort,
    ModelInfo,
    ModelInterleaved,
    ModelReasoningOption,
    ProviderInfo,
} from "./index.ts";

export const PROVIDER_ADAPTERS = [
    "amazon-bedrock",
    "anthropic",
    "cerebras",
    "deepinfra",
    "google",
    "google-vertex",
    "groq",
    "mistral",
    "openai",
    "openai-compatible",
    "openrouter",
    "togetherai",
    "xai",
] as const;

export type ProviderAdapter = (typeof PROVIDER_ADAPTERS)[number];

export const isProviderAdapter = (value: string): value is ProviderAdapter =>
    (PROVIDER_ADAPTERS as readonly string[]).includes(value);

const MODELS_DEV_ADAPTER_BY_NPM: Readonly<Record<string, ProviderAdapter>> = {
    "@ai-sdk/amazon-bedrock": "amazon-bedrock",
    "@ai-sdk/anthropic": "anthropic",
    "@ai-sdk/cerebras": "cerebras",
    "@ai-sdk/deepinfra": "deepinfra",
    "@ai-sdk/google": "google",
    "@ai-sdk/google-vertex": "google-vertex",
    "@ai-sdk/groq": "groq",
    "@ai-sdk/mistral": "mistral",
    "@ai-sdk/openai": "openai",
    "@ai-sdk/openai-compatible": "openai-compatible",
    "@ai-sdk/togetherai": "togetherai",
    "@ai-sdk/xai": "xai",
    "@openrouter/ai-sdk-provider": "openrouter",
};

const REASONING_EFFORTS: ReadonlySet<ModelEffort> = new Set<ModelEffort>([
    null, "none", "minimal", "low", "medium", "high", "xhigh", "max", "default",
]);

const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === "object" && value !== null && !Array.isArray(value);

const isModelEffort = (value: unknown): value is ModelEffort =>
    value === null || (typeof value === "string" && (REASONING_EFFORTS as ReadonlySet<unknown>).has(value));

const isStringArray = (value: unknown): value is string[] =>
    Array.isArray(value) && value.every((item): item is string => typeof item === "string");

const NON_CHAT_MODEL_TYPES: ReadonlySet<string> = new Set([
    "decision",
    "embedding",
    "image",
    "moderation",
    "realtime",
    "rerank",
    "reranking",
    "speech",
    "stt",
    "transcription",
    "tts",
    "video",
]);

const pruneShape = (value: unknown): ModelApiShape | undefined =>
    value === "responses" || value === "completions" ? value : undefined;

const pruneCostRate = (c: Record<string, unknown>): ModelCost | undefined => {
    if (typeof c.input !== "number" || typeof c.output !== "number") return undefined;
    return {
        inputPer1M: c.input,
        outputPer1M: c.output,
        ...(typeof c.reasoning === "number" ? { reasoningPer1M: c.reasoning } : {}),
        ...(typeof c.cache_read === "number" ? { cacheReadPer1M: c.cache_read } : {}),
        ...(typeof c.cache_write === "number" ? { cacheWritePer1M: c.cache_write } : {}),
    };
};

const pruneCostTiers = (c: Record<string, unknown>): readonly ModelCostTier[] | undefined => {
    if (Array.isArray(c.tiers)) {
        const byThreshold = new Map<number, ModelCostTier>();
        for (const entry of c.tiers) {
            if (!isRecord(entry) || !isRecord(entry.tier)) continue;
            if (entry.tier.type !== "context") continue;
            const threshold = entry.tier.size;
            if (typeof threshold !== "number" || !Number.isFinite(threshold) || threshold <= 0) continue;
            const rate = pruneCostRate(entry);
            if (rate !== undefined) {
                byThreshold.set(threshold, { ...rate, contextOver: threshold });
            }
        }
        const sorted = [...byThreshold.values()].toSorted((a, b) => a.contextOver - b.contextOver);
        return sorted.length > 0 ? sorted : undefined;
    }
    if (isRecord(c.context_over_200k)) {
        const rate = pruneCostRate(c.context_over_200k);
        if (rate !== undefined) {
            return [{ ...rate, contextOver: 200_000 }];
        }
    }
    return undefined;
};

const isDedicatedNonChatModel = (modelId: string, name: string, family: string | undefined): boolean => {
    const tokens = `${modelId} ${name} ${family ?? ""}`;
    if (/(?:^|[-_/. ])(ocr|embed|embedding|embeddings|rerank|reranker|tts|stt|asr|whisper|transcribe|transcription|bge|nomic-embed|arctic-embed|colbert|siglip)(?:$|[-_/. 0-9])/iu.test(tokens)) {
        return true;
    }
    if (/(?:lightonocr|paddleocr|olmocr|got-ocr)/iu.test(tokens)) {
        return true;
    }
    if (/(?:^|\/)(?:intfloat\/)?(?:multilingual-)?e5-(?:small|base|large|mistral)(?:$|[-_/.])/iu.test(modelId)) {
        return true;
    }
    if (/(?:^|\/)(?:gte-(?:small|base|large)|mini_lm_l\d+|all-minilm-l\d+|voyage-(?:\d|code|large|lite|finance|law)|jina-(?:embeddings|reranker|clip))(?:$|[-_/.])/iu.test(modelId)) {
        return true;
    }
    return false;
};

const pruneReasoningOptions = (
    providerId: string,
    modelId: string,
    model: Record<string, unknown>,
): readonly ModelReasoningOption[] | undefined => {
    const options = model.reasoning_options;
    if (model.reasoning !== true) {
        if (options !== undefined) {
            throw new Error(`Models.dev non-reasoning model ${providerId}/${modelId} declares reasoning_options`);
        }
        return undefined;
    }
    if (!Array.isArray(options)) {
        throw new Error(`Models.dev reasoning model ${providerId}/${modelId} has no reasoning_options capability facts`);
    }
    return options.map((option): ModelReasoningOption => {
        if (!isRecord(option)) {
            throw new Error(`Models.dev model ${providerId}/${modelId} has an unknown reasoning option`);
        }
        if (option.type === "toggle") return { type: "toggle" };
        if (option.type === "effort") {
            const values = option.values;
            if (!Array.isArray(values) || !values.every(isModelEffort)) {
                throw new Error(`Models.dev model ${providerId}/${modelId} has invalid reasoning effort values`);
            }
            return { type: "effort", values };
        }
        if (option.type === "budget_tokens") {
            return {
                type: "budget_tokens",
                ...(typeof option.min === "number" ? { min: option.min } : {}),
                ...(typeof option.max === "number" ? { max: option.max } : {}),
            };
        }
        throw new Error(`Models.dev model ${providerId}/${modelId} has an unknown reasoning option`);
    });
};

const pruneInterleaved = (
    providerId: string,
    modelId: string,
    value: unknown,
): ModelInterleaved | undefined => {
    if (value === undefined || value === false) return undefined;
    if (value === true) return true;
    if (isRecord(value) && (value.field === "reasoning_content" || value.field === "reasoning_details")) {
        return { field: value.field };
    }
    throw new Error(`Models.dev model ${providerId}/${modelId} has invalid interleaved fact`);
};

const prune = (providerId: string, modelId: string, m: unknown): ModelInfo | null => {
    if (!isRecord(m)) return null;
    if (typeof m.type === "string" && (NON_CHAT_MODEL_TYPES.has(m.type) || m.type !== "chat")) {
        return null;
    }
    const limit = isRecord(m.limit) ? m.limit : undefined;
    const contextWindow = limit?.context;
    if (typeof contextWindow !== "number" || contextWindow <= 0) return null;
    if (typeof m.name !== "string" || m.name.length === 0) {
        throw new Error(`Models.dev model ${providerId}/${modelId} has no display name`);
    }
    if (typeof m.attachment !== "boolean") {
        throw new Error(`Models.dev model ${providerId}/${modelId} has no attachment capability fact`);
    }
    if (typeof m.reasoning !== "boolean") {
        throw new Error(`Models.dev model ${providerId}/${modelId} has no reasoning capability fact`);
    }
    if (typeof m.tool_call !== "boolean") {
        throw new Error(`Models.dev model ${providerId}/${modelId} has no tool_call capability fact`);
    }
    const modalities = isRecord(m.modalities) ? m.modalities : undefined;
    if (!isStringArray(modalities?.input) || !isStringArray(modalities?.output)) {
        throw new Error(`Models.dev model ${providerId}/${modelId} has no modalities fact`);
    }
    if (!modalities.input.includes("text") || !modalities.output.includes("text")) {
        return null;
    }
    if (isDedicatedNonChatModel(modelId, m.name, typeof m.family === "string" ? m.family : undefined)) {
        return null;
    }
    const maxInputTokens = typeof limit?.input === "number" && limit.input > 0 ? limit.input : undefined;
    const maxOutputTokens = typeof limit?.output === "number" && limit.output > 0 ? limit.output : undefined;
    const structuredOutput = typeof m.structured_output === "boolean" ? m.structured_output : undefined;
    const temperature = typeof m.temperature === "boolean" ? m.temperature : undefined;
    const interleaved = pruneInterleaved(providerId, modelId, m.interleaved);
    const canonicalModelId = typeof m.canonical_model_id === "string" && m.canonical_model_id.length > 0
        ? m.canonical_model_id
        : undefined;
    const shape = isRecord(m.provider) ? pruneShape(m.provider.shape) : undefined;

    const c = isRecord(m.cost) ? m.cost : undefined;
    const cost = c === undefined ? undefined : pruneCostRate(c);
    const costTiers = cost !== undefined && c !== undefined ? pruneCostTiers(c) : undefined;

    const base = {
        name: m.name,
        contextWindow,
        attachment: m.attachment,
        toolCall: m.tool_call,
        modalities: {
            input: modalities.input,
            output: modalities.output,
        },
        ...(maxInputTokens === undefined ? {} : { maxInputTokens }),
        ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
        ...(structuredOutput === undefined ? {} : { structuredOutput }),
        ...(temperature === undefined ? {} : { temperature }),
        ...(interleaved === undefined ? {} : { interleaved }),
        ...(canonicalModelId === undefined ? {} : { canonicalModelId }),
        ...(shape === undefined ? {} : { shape }),
        ...(cost === undefined ? {} : { cost }),
        ...(costTiers === undefined ? {} : { costTiers }),
    };

    if (m.reasoning) {
        const reasoningOptions = pruneReasoningOptions(providerId, modelId, m);
        return {
            ...base,
            reasoning: true,
            reasoningOptions: reasoningOptions ?? [],
        };
    }
    pruneReasoningOptions(providerId, modelId, m);
    return {
        ...base,
        reasoning: false,
    };
};

export const projectCatalog = (db: unknown): {
    readonly catalog: Record<string, Record<string, ModelInfo>>;
    readonly providers: Record<string, ProviderInfo>;
} => {
    if (!isRecord(db)) {
        throw new Error("Models.dev catalog source must be a JSON object");
    }
    const catalog: Record<string, Record<string, ModelInfo>> = {};
    const providers: Record<string, ProviderInfo> = {};
    for (const [id, entry] of Object.entries(db)) {
        if (!isRecord(entry) || typeof entry.npm !== "string") continue;
        const adapter = MODELS_DEV_ADAPTER_BY_NPM[entry.npm];
        if (adapter === undefined) continue;
        if (typeof entry.name !== "string" || entry.name.length === 0) {
            throw new Error(`Models.dev provider ${id} has no display name`);
        }
        const env = isStringArray(entry.env) ? entry.env : [];
        const providerShape = pruneShape(entry.shape);
        providers[id] = {
            id: typeof entry.id === "string" ? entry.id : id,
            name: entry.name,
            adapter,
            env,
            ...(typeof entry.api === "string" ? { api: entry.api } : {}),
            ...(providerShape === undefined ? {} : { shape: providerShape }),
        };
        const out: Record<string, ModelInfo> = {};
        const models = isRecord(entry.models) ? entry.models : {};
        for (const [modelId, m] of Object.entries(models)) {
            if (adapter === "google-vertex" && isRecord(m) && isRecord(m.provider) && typeof m.provider.npm === "string" && m.provider.npm !== entry.npm) {
                continue;
            }
            const info = prune(id, modelId, m);
            if (info !== null) out[modelId] = info;
        }
        if (Object.keys(out).length > 0) catalog[id] = out;
    }
    return { catalog, providers };
};
