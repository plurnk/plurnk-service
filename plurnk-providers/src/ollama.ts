import { isRecord } from "@plurnk/plurnk-contracts";
import type { ModelInfo } from "@plurnk/plurnk-models";
import {
    assertProviderEgressTarget,
    contextWindowFromEnv,
    declaredInputModalities,
    effectiveContextWindow,
    parseTimeoutMs,
    providerEgressPolicyFromEnv,
    providerFetchFromPolicy,
    requireEnv,
} from "./env.ts";
import { providerFromModelAdapter } from "./catalogProvider.ts";
import type { ProviderFetch } from "./ModelProvider.ts";
import type { Effort, Provider, ProviderModel, ProviderOptions } from "./types.ts";

type OllamaModelShow = {
    readonly contextWindow: number;
    readonly capabilities: ReadonlySet<string> | null;
};

const fetchOllamaModelShow = async ({
    baseUrl,
    model,
    timeout,
    fetchFn,
}: {
    baseUrl: string;
    model: string;
    timeout: number;
    fetchFn: ProviderFetch;
}): Promise<OllamaModelShow> => {
    const response = await fetchFn(`${baseUrl}/api/show`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model }),
        ...(timeout > 0 ? { signal: AbortSignal.timeout(timeout) } : {}),
    });
    if (!response.ok) throw new Error(`ollama provider: /api/show returned ${response.status}`);
    const data: unknown = await response.json();
    const info = isRecord(data) && isRecord(data.model_info) ? data.model_info : {};
    let contextWindow: number | null = null;
    for (const [key, value] of Object.entries(info)) {
        if (key.endsWith(".context_length") && typeof value === "number" && value > 0) {
            contextWindow = value;
            break;
        }
    }
    if (contextWindow === null) {
        throw new Error(`ollama provider: /api/show has no *.context_length key for "${model}"`);
    }
    const capabilities = isRecord(data) && Array.isArray(data.capabilities)
        ? new Set(
            data.capabilities
                .filter((entry): entry is string => typeof entry === "string")
                .map((entry) => entry.trim().toLowerCase())
                .filter((entry) => entry.length > 0),
        )
        : null;
    return { contextWindow, capabilities };
};

export const ollamaProviderFromEnv = async (
    env: NodeJS.ProcessEnv,
    model: string,
    options?: ProviderOptions,
): Promise<Provider> => {
    const configured = options?.baseUrl ?? env.OLLAMA_BASE_URL ?? env.OLLAMA_HOST;
    const baseUrl = requireEnv(
        configured,
        "OLLAMA_BASE_URL or OLLAMA_HOST (or a PLURNK_BASEURL_<alias> override)",
        "ollama",
    ).replace(/\/+$/, "").replace(/\/v1$/, "");
    const egressPolicy = providerEgressPolicyFromEnv(env, "ollama");
    await assertProviderEgressTarget(`${baseUrl}/api/show`, egressPolicy, "ollama");
    const fetchFn = providerFetchFromPolicy(egressPolicy, "ollama");
    const timeout = parseTimeoutMs(
        env.PLURNK_PROVIDERS_FETCH_TIMEOUT_MS,
        "PLURNK_PROVIDERS_FETCH_TIMEOUT_MS",
        "ollama",
    );
    // {§model-fact-resolution}
    const show = await fetchOllamaModelShow({ baseUrl, model, timeout, fetchFn });
    const contextWindow = effectiveContextWindow(
        contextWindowFromEnv(env, "ollama"),
        show.contextWindow,
    );
    const hasVision = show.capabilities?.has("vision") === true;
    const hasThinking = show.capabilities?.has("thinking") === true;
    const explicitModalities = declaredInputModalities("ollama", env);
    const allowImageWire = explicitModalities !== null
        ? explicitModalities.has("image")
        : (show.capabilities === null || hasVision);
    const info: ModelInfo | undefined = show.capabilities === null
        ? undefined
        : hasThinking
            ? {
                name: model,
                contextWindow,
                attachment: hasVision,
                toolCall: show.capabilities.has("tools"),
                reasoning: true,
                reasoningOptions: [
                    { type: "toggle" },
                    { type: "effort", values: ["none", "low", "medium", "high", "xhigh", "max"] },
                ],
                modalities: {
                    input: hasVision ? ["text", "image"] : ["text"],
                    output: ["text"],
                },
            }
            : {
                name: model,
                contextWindow,
                attachment: hasVision,
                toolCall: show.capabilities.has("tools"),
                reasoning: false,
                modalities: {
                    input: hasVision ? ["text", "image"] : ["text"],
                    output: ["text"],
                },
            };
    const ollamaReasoningRequestBody = hasThinking
        ? (mode: Effort, budget: number | null): Record<string, unknown> => {
            if (budget !== null) {
                throw new TypeError("ollama provider: reasoning budget is unsupported on this route");
            }
            if (mode === "off") return { think: false, reasoning_effort: "none" };
            if (mode === "adaptive") return { think: true };
            return { think: true, reasoning_effort: mode };
        }
        : undefined;
    const providerModel: ProviderModel = {
        id: model,
        name: model,
        api: "openai-completions",
        provider: "ollama",
        baseUrl: `${baseUrl}/v1`,
        reasoning: hasThinking || show.capabilities === null,
        input: allowImageWire ? ["text", "image"] : ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow,
        maxTokens: 16_384,
        apiKey: "ollama",
        includeTopK: true,
        compat: {
            supportsStore: false,
            supportsDeveloperRole: false,
            maxTokensField: "max_tokens",
            supportsReasoningEffort: false,
            supportsFinishReason: true,
        },
    };
    return providerFromModelAdapter({
        name: "ollama",
        env,
        model,
        providerModel,
        endpoint: `${baseUrl}/v1`,
        contextWindow,
        ...(info === undefined ? {} : { info }),
        ...(ollamaReasoningRequestBody === undefined ? {} : { customReasoningRequestBody: ollamaReasoningRequestBody }),
    });
};
