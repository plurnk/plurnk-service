// PLURNK provider over a pi-ai model descriptor or OpenAI-compatible endpoint. Implements
// the universal generate() spine — signal merging, capacity admission, retry/deadline
// orchestration, accounting settlement, and response assembly.
//
// Composition, not inheritance: a ProviderModel descriptor supplies the vendor
// protocol. The compatible URL path serves PLURNK extensions and local endpoint
// probes.

import type {
    AttributionHeaderField,
    ChatMessage,
    Effort,
    InferenceLaneAcquireOptions,
    InferenceLaneLease,
    InputModality,
    PromptTokenMeasurement,
    Provider,
    ProviderAttempt,
    ProviderCostNormalizer,
    ProviderGenerateArgs,
    ProviderModel,
    ProviderReplayIdentity,
    ProviderRequestAccounting,
    ProviderRequestCapacity,
    ProviderRequestSettlement,
    ProviderResponse,
    ProviderUsage,
} from "./types.ts";
import type { ProviderCost } from "@plurnk/plurnk-contracts";
import { EFFORTS, MAX_TIMER_MS, MCP_WIRE_TOOL, Validator, isRecord, isSafeInteger } from "@plurnk/plurnk-contracts";
import type { CacheWritePolicy, EffortSetting, ReasoningResponseStyle } from "./env.ts";
import { UnsupportedEffortError } from "./types.ts";
import {
    ProviderHttpError,
    ProviderRetryError,
    isStructuredOutputRejection,
    toProviderError,
    ProviderError,
    ProviderTimeoutError,
} from "./errors.ts";
import type { ProviderNotice } from "./notices.ts";
import { assertPromptTokenMeasurement, estimatePromptTokens } from "./promptTokens.ts";
import { emitWarningOnce } from "./warnings.ts";
import { outboundFetch, type ExtensionAttribution, type ExtensionAttributionContext } from "@plurnk/plurnk-meta";
import { resolveProviderCost } from "./cost.ts";
import { validateProviderRequestAccounting } from "./accounting.ts";
import { validateProviderUsage } from "./usage.ts";
import { assessRequestCapacity, effectiveInputCapacity, effectiveInputWall, effectiveOutputBudget, effectiveOutputFloor, effectiveReasoningBudget } from "./capacity.ts";
import ModelRequestBody from "./ModelRequestBody.ts";
import LeadingReasoning from "./LeadingReasoning.ts";
import type InferenceAdmission from "./InferenceAdmission.ts";
import RequestCapture from "./RequestCapture.ts";
import type { executePiTransportStream } from "./pi-transport.ts";
import { toOpenAIChatMessages } from "./pi/media.ts";
import { executeWithRetry, raceAgainstDeadline, retryDelayMs, waitForRetry } from "./retry-deadline.ts";
import { isRetryableMalformedFinishReason, readFailureEvidence } from "./stream-forensics.ts";
import { projectAttributionHeaders } from "./attributionHeaders.ts";

let piTransportPromise: Promise<{ readonly executePiTransportStream: typeof executePiTransportStream }> | undefined;
const loadPiTransport = (): Promise<{ readonly executePiTransportStream: typeof executePiTransportStream }> => {
    piTransportPromise ??= import("./pi-transport.ts").catch((cause) => {
        piTransportPromise = undefined;
        throw cause;
    });
    return piTransportPromise;
};

const formatCacheAffinityValue = (affinity: CacheAffinity, sessionId: string): string => {
    if (affinity.name !== "prompt_cache_key") return sessionId;
    const chars = Array.from(sessionId);
    return chars.length <= 64 ? sessionId : chars.slice(0, 64).join("");
};

export type ProviderFetch = typeof globalThis.fetch;

// Local protocol toggles; catalog transports use request-field declarations.
export type ReasoningStyle = "none" | "think" | "template";

export type NativeEffort = "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export type CacheAffinity = { readonly target: "header" | "body"; readonly name: string };
export type CacheBreakpoints = Exclude<CacheWritePolicy, "off">;
export type PromptCacheStyle = "ephemeral" | "openai-explicit";

export type ModelProviderConfig = {
    inferenceAdmission?: InferenceAdmission;
    laneBurstMs?: number;
    laneHandoffMs?: number;
    model: string;
    url?: string;                             // OpenAI-compatible chat-completions URL
    providerModel?: ProviderModel;            // native pi-ai model descriptor
    attributions?: (context: ExtensionAttributionContext) => ExtensionAttribution;
    fetchTimeoutMs: number;                    // discovery/tokenizer HTTP only; zero disables
    operationTimeoutMs: number;                // complete logical call across retries/backoff; zero disables
    headers?: Record<string, string>;         // fully-resolved request headers (incl. auth); default {}
    // {§provider-request-authority} Opt-in outbound call-attribution fields; empty/absent = zero X-Plurnk-* headers.
    attributionHeaders?: ReadonlySet<AttributionHeaderField>;
    fetch?: ProviderFetch;                    // per-instance request executor; default globalThis.fetch
    contextWindow?: number | null;              // default null; caller resolves-or-fails, narrows to required with the interface
    inputModalities?: ReadonlySet<InputModality>; // {§provider-interface} — native parts the route's model accepts; default none
    maxInputTokens?: number | null;
    maxOutputTokens?: number | null;
    outputBudget?: number | null;
    outputFloor?: number | null;               // {§provider-capacity-admission} — the least response room any request keeps
    reasoningBudget?: number | null;
    supportedEfforts?: readonly Effort[];
    // Native transport projection for adaptive. Models.dev supplies the route's
    // admissible values; provider-default is reserved for a documented native
    // dynamic option/default or a route with no caller-selectable effort.
    adaptiveEffort?: NativeEffort | "provider-default";
    nativeAdaptiveThinking?: boolean;
    // Native Anthropic and Bedrock transports interpret generic maxOutputTokens as
    // visible output and add an explicit provider reasoning budget. This marker lets the
    // adapter subtract that subset so the resulting wire cap remains PLURNK's
    // one total output budget.
    additiveReasoningProvider?: "anthropic" | "bedrock";
    reasoningStyle?: ReasoningStyle;          // default "none"
    outputTokenField?: "max_tokens" | "max_completion_tokens";
    reasoningRequestBody?: (mode: Effort, reasoningBudget: number | null) => Record<string, unknown>;
    reasoningResponseStyle?: ReasoningResponseStyle; // {§provider-interface}; default "verbatim"
    countPromptTokens?: (messages: readonly ChatMessage[], signal?: AbortSignal) => PromptTokenMeasurement | Promise<PromptTokenMeasurement>;
    estimateCost?: (usage: ProviderUsage | undefined) => ProviderCost;
    normalizeCost?: ProviderCostNormalizer;
    source?: string;                           // notice/problem source, e.g. "provider:openai"; default "provider"
    // {§provider-sdk-boundary} Provider routes own the exact documented
    // projection; the common transport only applies it as managed request state.
    cacheAffinity?: CacheAffinity;
    // {§provider-sdk-boundary} Already policy-gated by provider construction.
    cacheBreakpoints?: CacheBreakpoints;
    promptCacheStyle?: PromptCacheStyle;
    // Optional provider-configured service tier. Unlike caller sampling, this is
    // a fixed deployment choice and therefore wins on every request; a native route
    // carries it only as {§provider-request-authority} allows.
    serviceTier?: string;
    // {§provider-request-authority} — which global request controls a native route's adapter documents,
    // and under which namespace. Absent on a native route means none.
    requestControls?: NativeRequestControls;
    apiKeyRejectedMessage?: string;            // friendly hint when a present key is 401/403-rejected (distinct from unset); default undefined
    eosText?: string;                          // server-reported eos_token, stripped from the content tail (--special renders it as text); default undefined
    // Backend-served exact tokenization (llama-server /tokenize). When set, the
    // provider exposes the optional `tokenize()` capability — the model's OWN
    // vocab, no client-side tokenizer data needed; default unset (capability absent).
    tokenizeUrl?: string;
    // Provider-authoritative count of a complete chat-completions request. This
    // is distinct from /tokenize, which sees content but not the chat template.
    promptTokensUrl?: string;
    // The backend's self-reported served model id (from the /v1/models probe),
    // surfaced as Provider.servedModel. For a local llama-server the wire `model` is
    // the alias; this is the real name (the .gguf) the tokenizer seam maps. Absent
    // when no probe ran or it read no row.
    servedModel?: string;
    // Backend decodes unbounded without a caller cap (llama-server n_predict
    // to the wall) — surfaced as Provider.requiresOutputBudget so consumers can
    // boot-refuse an envelope-less local alias. Default unset (no claim).
    requiresOutputBudget?: boolean;
    // Cataloged structured-output support (`false` when explicitly unsupported).
    structuredOutput?: boolean;
    // {§provider-effort} Required intent, projected through the transport.
    // The independent budget is never an activation flag.
    effort: EffortSetting;
    // {§provider-configuration} Configured sampling is below caller sampling.
    // Absent optional values and null temperature retain endpoint defaults.
    temperature: number | null;
    topP?: number;
    topK?: number;
    presencePenalty?: number;
    seed?: number;
    repeatPenalty: number | null;
    // Zero selects no configured frequency override, as documented on the env panel.
    frequencyPenalty?: number;
    // Optional llama.cpp anti-repetition controls. DRY can suppress long
    // repeated sequences, but it can also corrupt exact repetition required by
    // PLURNK operations. The portable default is off; these fields ride only
    // after an explicit operator opt-in. repeatLastN widens the repeat window.
    dryMultiplier?: number;
    dryBase?: number;
    dryAllowedLength?: number;
    repeatLastN?: number;
    // Transient-failure retry budget — REQUIRED, no in-code default
    // (PLURNK_PROVIDERS_RETRY_ATTEMPTS, a non-negative int): 0 = surface the
    // first failure; N = up to N retries on a transient error
    // ({§provider-failure-normalization}).
    retryAttempts: number;
    // Maximum characters retained from an upstream diagnostic in the public
    // ProviderError Problem. Standard factories supply the env-owned value;
    // direct construction may omit it to preserve the complete diagnostic.
    errorDetailLimit?: number;
    // Data-capture knobs ({§provider-failure-normalization}), off by default — the flag is the isolation, so a
    // serving turn requests nothing and carries nothing. `topLogprobs`: when a
    // non-negative int, request `logprobs:true, top_logprobs:<n>` and surface the
    // per-token confidence on assistant.logprobs (PLURNK_PROVIDERS_TOP_LOGPROBS;
    // null = off); a native route carries it only as {§provider-request-authority}
    // allows. `rawBody` retains raw responses and dispatched request bodies
    // ({§provider-interface}). Both knobs are gated per-alias.
    topLogprobs?: number | null;
    rawBody?: boolean;
};

class ProviderRequestObserverError extends Error {
    constructor(cause: unknown) {
        super("provider request accounting could not be durably settled", { cause });
        this.name = "ProviderRequestObserverError";
    }
}

class ProviderRequestAccountingError extends Error {
    constructor(cause: unknown) {
        super("provider request accounting could not be normalized", { cause });
        this.name = "ProviderRequestAccountingError";
    }
}

class ProviderReasoningObserverError extends Error {
    constructor(cause: unknown) {
        super("provider reasoning could not be observed", { cause });
        this.name = "ProviderReasoningObserverError";
    }
}

// Drop trailing occurrences of a server-rendered EOG marker. llama-server
// under --special renders EOS as literal text, so a raw-EOS-ended turn carries a
// trailing <eos>. Trailing-only + exact-match, so it
// can never eat body content.
const stripTrailingSpecial = (content: string, marker: string): string => {
    if (marker.length === 0) return content;
    let out = content;
    while (out.endsWith(marker)) out = out.slice(0, -marker.length);
    return out;
};

// {§provider-request-authority} — the global controls a native adapter documents.
export interface NativeRequestControls {
    readonly namespace: string;
    readonly serviceTier: boolean;
    readonly logprobs: boolean;
}

// {§provider-request-authority} — a native route forwards a configured control only when its
// adapter documents it; a control the adapter does not document is named once and not
// sent, never dropped in silence (#988).
const resolveRequestControls = (
    source: string,
    controls: NativeRequestControls | undefined,
    serviceTier: string | undefined,
    topLogprobs: number | null,
): { readonly serviceTier?: string; readonly topLogprobs?: number } => {
    const unsupported = (knob: string): void => emitWarningOnce(
        `${source}: ${knob} is not a provider option this route's SDK${controls === undefined ? "" : ` (${controls.namespace})`} documents, so it is not sent`,
        "PLURNK_REQUEST_CONTROL_UNSUPPORTED",
    );
    let resolvedServiceTier: string | undefined;
    if (serviceTier !== undefined) {
        if (controls?.serviceTier === true) resolvedServiceTier = serviceTier;
        else unsupported("PLURNK_PROVIDERS_SERVICE_TIER");
    }
    let resolvedTopLogprobs: number | undefined;
    if (topLogprobs !== null) {
        if (controls?.logprobs === true) resolvedTopLogprobs = topLogprobs;
        else unsupported("PLURNK_PROVIDERS_TOP_LOGPROBS");
    }
    return {
        ...(resolvedServiceTier === undefined ? {} : { serviceTier: resolvedServiceTier }),
        ...(resolvedTopLogprobs === undefined ? {} : { topLogprobs: resolvedTopLogprobs }),
    };
};

export default class ModelProvider implements Provider {
    readonly #inferenceAdmission: InferenceAdmission | undefined;
    readonly #laneBurstMs: number;
    readonly #laneHandoffMs: number;
    #model: string;
    #url: string | undefined;
    #providerModel: ProviderModel | undefined;
    #fetchTimeoutMs: number;
    #operationTimeoutMs: number;
    #headers: Record<string, string>;
    readonly #attributionHeaders: ReadonlySet<AttributionHeaderField>;
    #fetch: ProviderFetch;
    #hasApiKey = false;
    #apiKeyRejectedMessage: string | undefined;
    #eosText: string | undefined;
    #contextWindow: number | null;
    #inputModalities: ReadonlySet<InputModality>;
    #maxInputTokens: number | null;
    #maxOutputTokens: number | null;
    #outputBudget: number | null;
    #outputFloor: number | null;
    #reasoningBudget: number | null;
    #additiveReasoningProvider: "anthropic" | "bedrock" | undefined;
    #effort: EffortSetting;
    #supportedEfforts: readonly Effort[];
    #adaptiveEffort: NativeEffort | "provider-default";
    #nativeAdaptiveThinking: boolean;
    readonly #samplingDefaults: Readonly<Record<string, number>>;
    #repeatPenalty: number | null;
    #dryMultiplier: number | undefined;
    #dryBase: number | undefined;
    #dryAllowedLength: number | undefined;
    #repeatLastN: number | undefined;
    #reasoningStyle: ReasoningStyle;
    readonly #outputTokenField: "max_tokens" | "max_completion_tokens";
    readonly #reasoningRequestBody: ((mode: Effort, reasoningBudget: number | null) => Record<string, unknown>) | undefined;
    #reasoningResponseStyle: ReasoningResponseStyle;
    #countPromptTokens: (messages: readonly ChatMessage[], signal?: AbortSignal) => PromptTokenMeasurement | Promise<PromptTokenMeasurement>;
    #promptTokensUrl: string | undefined;
    #estimateCost: (usage: ProviderUsage | undefined) => ProviderCost;
    #normalizeCost?: ProviderCostNormalizer;
    #source: string;
    #cacheAffinity: CacheAffinity | undefined;
    #cacheBreakpoints: CacheBreakpoints | undefined;
    #promptCacheStyle: PromptCacheStyle | undefined;
    #serviceTier: string | undefined;
    #resolvedControls: { readonly serviceTier?: string; readonly topLogprobs?: number };
    #retryAttempts: number;
    #errorDetailLimit: number | undefined;
    #topLogprobs: number | null;
    #rawBody: boolean;
    #servedModel: string | undefined;
    #requiresOutputBudget: boolean | undefined;
    #structuredOutput: boolean | undefined;
    readonly attributions?: (context: ExtensionAttributionContext) => ExtensionAttribution;

    // Optional capability ({§model-fact-resolution}): exact tokenization served by the backend's
    // own vocab. Assigned in the constructor ONLY when the config carries a
    // tokenizeUrl (llama-server), so `provider.tokenize === undefined` remains
    // the honest capability signal for every other backend.
    tokenize?: (text: string) => Promise<number[]>;
    readonly #requestBody: ModelRequestBody;
    constructor(config: ModelProviderConfig) {
        this.#inferenceAdmission = config.inferenceAdmission;
        this.#laneBurstMs = config.laneBurstMs ?? 0;
        this.#laneHandoffMs = config.laneHandoffMs ?? 0;
        this.#model = config.model;
        this.#url = config.url;
        this.#providerModel = config.providerModel;
        this.attributions = config.attributions;
        if ((this.#url === undefined) === (this.#providerModel === undefined)) {
            throw new Error(`${config.source ?? "provider"}: configure exactly one model transport or OpenAI-compatible URL`);
        }
        for (const [name, value] of [
            ["fetchTimeoutMs", config.fetchTimeoutMs],
            ["operationTimeoutMs", config.operationTimeoutMs],
        ] as const) {
            if (value !== undefined && (!Number.isInteger(value) || value < 0 || value > MAX_TIMER_MS)) {
                throw new Error(`${config.source ?? "provider"}: ${name} must be an integer from 0 through ${MAX_TIMER_MS} milliseconds`);
            }
        }
        this.#fetchTimeoutMs = config.fetchTimeoutMs;
        this.#operationTimeoutMs = config.operationTimeoutMs;
        this.#headers = config.headers ?? {};
        this.#attributionHeaders = new Set(config.attributionHeaders ?? []);
        this.#fetch = config.fetch ?? outboundFetch;
        this.#contextWindow = config.contextWindow ?? null;
        this.#inputModalities = config.inputModalities ?? new Set();
        this.#maxInputTokens = config.maxInputTokens ?? null;
        this.#maxOutputTokens = config.maxOutputTokens ?? null;
        this.#outputBudget = config.outputBudget ?? null;
        this.#outputFloor = config.outputFloor ?? null;
        this.#reasoningBudget = config.reasoningBudget ?? null;
        this.#additiveReasoningProvider = config.additiveReasoningProvider;
        this.#effort = config.effort;
        this.#supportedEfforts = Object.freeze([
            ...new Set(config.supportedEfforts ?? EFFORTS),
        ]);
        this.#adaptiveEffort = config.adaptiveEffort ?? "provider-default";
        this.#nativeAdaptiveThinking = config.nativeAdaptiveThinking === true;
        if (!this.#supportedEfforts.includes(this.#effort.mode)) {
            throw new UnsupportedEffortError(
                config.source ?? "provider",
                this.#effort.mode,
                this.#supportedEfforts,
            );
        }
        // Loud guard: an out-of-date consumer (stale extension dist) omitting the
        // required tuning fields must fail at construction, not silently send
        // undefined sampling on every request.
        if (config.temperature === undefined || config.repeatPenalty === undefined) {
            throw new Error(`${config.source ?? "provider"}: ModelProviderConfig requires temperature + repeatPenalty declared (PLURNK_PROVIDERS_TEMPERATURE / _REPEAT_PENALTY; null = provider default)`);
        }
        this.#samplingDefaults = Object.fromEntries(Object.entries({
            temperature: config.temperature ?? undefined,
            top_p: config.topP,
            top_k: config.topK,
            presence_penalty: config.presencePenalty,
            frequency_penalty: config.frequencyPenalty === 0 ? undefined : config.frequencyPenalty,
            seed: config.seed,
        }).filter((entry): entry is [string, number] => entry[1] !== undefined));
        this.#repeatPenalty = config.repeatPenalty;
        this.#dryMultiplier = config.dryMultiplier;
        this.#dryBase = config.dryBase;
        this.#dryAllowedLength = config.dryAllowedLength;
        this.#repeatLastN = config.repeatLastN;
        this.#retryAttempts = config.retryAttempts;
        this.#errorDetailLimit = config.errorDetailLimit;
        this.#reasoningStyle = config.reasoningStyle ?? "none";
        if (this.#providerModel !== undefined && config.outputTokenField !== undefined) {
            throw new TypeError(`${config.source ?? "provider"}: compatible request body projections require an OpenAI-compatible URL`);
        }
        this.#outputTokenField = config.outputTokenField ?? "max_tokens";
        this.#reasoningRequestBody = config.reasoningRequestBody;
        this.#reasoningResponseStyle = config.reasoningResponseStyle ?? "verbatim";
        if (config.countPromptTokens !== undefined && config.promptTokensUrl !== undefined) {
            throw new Error(`${config.source ?? "provider"}: configure countPromptTokens or promptTokensUrl, not both`);
        }
        this.#countPromptTokens = config.countPromptTokens ?? ((messages) => estimatePromptTokens(messages));
        this.#promptTokensUrl = config.promptTokensUrl;
        this.#estimateCost = config.estimateCost
            ?? (() => ({
                kind: "unknown",
                reason: "the request reported no direct cost and no model rate is configured",
            }));
        this.#normalizeCost = config.normalizeCost;
        this.#source = config.source ?? "provider";
        this.#cacheAffinity = config.cacheAffinity;
        this.#cacheBreakpoints = config.cacheBreakpoints;
        this.#promptCacheStyle = config.promptCacheStyle;
        if (this.#providerModel === undefined && (this.#cacheBreakpoints !== undefined || this.#promptCacheStyle !== undefined)) {
            throw new Error(`${this.#source}: prompt cache breakpoints require a model transport`);
        }
        if (this.#providerModel === undefined && this.#additiveReasoningProvider !== undefined) {
            throw new Error(`${this.#source}: additive reasoning projection requires a model transport`);
        }
        this.#serviceTier = config.serviceTier;
        this.#apiKeyRejectedMessage = config.apiKeyRejectedMessage;
        this.#eosText = config.eosText;
        this.#hasApiKey = "Authorization" in this.#headers;
        this.#topLogprobs = config.topLogprobs ?? null;
        if (this.#providerModel === undefined && config.requestControls !== undefined) {
            throw new Error(`${this.#source}: native request controls require a model transport`);
        }
        this.#resolvedControls = this.#providerModel === undefined
            ? {
                ...(this.#serviceTier === undefined ? {} : { serviceTier: this.#serviceTier }),
                ...(this.#topLogprobs === null ? {} : { topLogprobs: this.#topLogprobs }),
            }
            : resolveRequestControls(this.#source, config.requestControls, this.#serviceTier, this.#topLogprobs);
        this.#rawBody = config.rawBody ?? false;
        this.#servedModel = config.servedModel;
        this.#requiresOutputBudget = config.requiresOutputBudget;
        this.#structuredOutput = config.structuredOutput;
        for (const [name, value] of [
            ["contextWindow", this.#contextWindow],
            ["maxInputTokens", this.#maxInputTokens],
            ["maxOutputTokens", this.#maxOutputTokens],
            ["outputBudget", this.#outputBudget],
            ["outputFloor", this.#outputFloor],
            ["reasoningBudget", this.#reasoningBudget],
        ] as const) {
            if (value !== null && (!Number.isSafeInteger(value) || value <= 0)) {
                throw new Error(`${this.#source}: ${name} must be a positive safe integer or null`);
            }
        }
        // {§provider-capacity-admission}: the floor is never above the output budget.
        this.#outputFloor = effectiveOutputFloor({ configured: this.#outputFloor, outputBudget: this.#outputBudget });
        if (this.#reasoningBudget !== null
            && this.#outputBudget !== null
            && this.#reasoningBudget >= this.#outputBudget) {
            throw new Error(`${this.#source}: reasoningBudget must be smaller than the total outputBudget`);
        }
        if (this.#effort.budget !== this.#reasoningBudget) {
            throw new Error(`${this.#source}: effort and generation envelope disagree on reasoningBudget`);
        }
        this.#reasoningRequestBody?.(this.#effort.mode, this.#reasoningBudget);
        if (this.#requiresOutputBudget === true && this.#outputBudget === null) {
            throw new Error(`${this.#source}: this backend requires a resolved PLURNK_PROVIDERS_OUTPUT_BUDGET`);
        }
        const { tokenizeUrl } = config;
        if (tokenizeUrl !== undefined) {
            this.tokenize = async (text: string): Promise<number[]> => {
                const tempLease = this.#inferenceAdmission === undefined
                    ? undefined
                    : await this.#inferenceAdmission.acquire({ model: this.#model, burstMs: 0, handoffMs: 0 });
                try {
                    const res = await this.#fetch(tokenizeUrl, {
                        method: "POST",
                        headers: { "Content-Type": "application/json", ...this.#headers },
                        body: JSON.stringify({ content: text }),
                        ...(this.#fetchTimeoutMs > 0
                            ? { signal: AbortSignal.timeout(this.#fetchTimeoutMs) }
                            : {}),
                    });
                    if (!res.ok) throw new Error(`${this.#source}: tokenize endpoint returned ${res.status}`);
                    const body: unknown = await res.json();
                    const tokens = isRecord(body) ? body.tokens : undefined;
                    if (!Array.isArray(tokens) || !tokens.every((t) => typeof t === "number")) {
                        throw new Error(`${this.#source}: tokenize endpoint returned no token array`);
                    }
                    return tokens;
                } finally {
                    if (tempLease?.active) tempLease.release();
                }
            };
        }
        this.#requestBody = new ModelRequestBody({ reasoningBudget: this.#reasoningBudget, additiveReasoningProvider: this.#additiveReasoningProvider, effort: this.#effort, nativeAdaptiveThinking: this.#nativeAdaptiveThinking, repeatPenalty: this.#repeatPenalty, dryMultiplier: this.#dryMultiplier, dryBase: this.#dryBase, dryAllowedLength: this.#dryAllowedLength, repeatLastN: this.#repeatLastN, reasoningStyle: this.#reasoningStyle, source: this.#source });
    }

    get contextWindow(): number | null { return this.#contextWindow; }
    get inputModalities(): ReadonlySet<InputModality> { return this.#inputModalities; }
    get maxInputTokens(): number | null { return this.#maxInputTokens; }
    get maxOutputTokens(): number | null { return this.#maxOutputTokens; }
    get outputBudget(): number | null { return this.#outputBudget; }
    get outputFloor(): number | null { return this.#outputFloor; }
    get reasoningBudget(): number | null { return this.#reasoningBudget; }
    get supportedEfforts(): readonly Effort[] { return this.#supportedEfforts; }
    get inputCapacity(): number | null {
        return effectiveInputCapacity({
            contextWindow: this.#contextWindow,
            maxInputTokens: this.#maxInputTokens,
            outputBudget: this.#outputBudget,
        });
    }
    // {§provider-capacity-admission}: the physical input wall, the window less the floor.
    get inputWall(): number | null {
        return effectiveInputWall({
            contextWindow: this.#contextWindow,
            maxInputTokens: this.#maxInputTokens,
            outputFloor: this.#outputFloor,
        });
    }
    get model(): string { return this.#model; }
    get replayIdentity(): ProviderReplayIdentity {
        if (this.#providerModel !== undefined) {
            return {
                api: this.#providerModel.api,
                provider: this.#providerModel.provider,
                model: this.#providerModel.id,
            };
        }
        return {
            api: "openai-completions",
            provider: this.#source.replace(/^provider:/, ""),
            model: this.#model,
        };
    }
    get temperature(): number | null { return this.#samplingDefaults.temperature ?? null; }
    get seed(): number | undefined { return this.#samplingDefaults.seed; }
    // Backend's self-reported served id; undefined when unprobed/unknown.
    get servedModel(): string | undefined { return this.#servedModel; }
    // Resolved "decodes unbounded without a cap" fact; undefined = no claim.
    get requiresOutputBudget(): boolean | undefined { return this.#requiresOutputBudget; }
    get structuredOutput(): boolean | undefined { return this.#structuredOutput; }

    #routeSelector(): string {
        const providerId = this.#source.startsWith("provider:") ? this.#source.slice("provider:".length) : "";
        return providerId.length > 0 && providerId !== "provider" ? `${providerId}/${this.#model}` : this.#model;
    }
    get laneGate(): unknown { return this.#inferenceAdmission; }
    get attributionHeaders(): ReadonlySet<AttributionHeaderField> { return this.#attributionHeaders; }

    async acquireLane(options?: InferenceLaneAcquireOptions): Promise<InferenceLaneLease> {
        if (this.#inferenceAdmission === undefined) {
            options?.signal?.throwIfAborted();
            let active = true;
            return {
                gate: undefined,
                get active(): boolean { return active; },
                release(): void { active = false; },
                handoff() {
                    active = false;
                    return { gate: undefined, yield(): void {} };
                },
                async suspend(during, signal): Promise<void> {
                    active = false;
                    await during();
                    signal?.throwIfAborted();
                    active = true;
                },
            };
        }
        return this.#inferenceAdmission.acquire({
            sessionId: options?.sessionId,
            model: options?.model ?? this.#model,
            signal: options?.signal,
            onQueueChange: options?.onQueueChange,
            burstMs: this.#laneBurstMs,
            handoffMs: this.#laneHandoffMs,
        });
    }

    async countPromptTokens(
        messages: readonly ChatMessage[],
        signal?: AbortSignal,
        laneLease?: InferenceLaneLease,
    ): Promise<PromptTokenMeasurement> {
        if (this.#promptTokensUrl === undefined) {
            return assertPromptTokenMeasurement(
                await this.#countPromptTokens(messages, signal),
                this.#source,
            );
        }

        signal?.throwIfAborted();
        const admission = this.#inferenceAdmission;
        const needsTempLease = admission !== undefined
            && !(laneLease?.active && laneLease.gate === admission);
        const tempLease = needsTempLease
            ? await admission.acquire({ model: this.#model, signal, burstMs: 0, handoffMs: 0 })
            : undefined;
        try {
            const timeout = this.#fetchTimeoutMs > 0
                ? AbortSignal.timeout(this.#fetchTimeoutMs)
                : undefined;
            const requestSignal = signal === undefined
                ? timeout
                : timeout === undefined
                    ? signal
                    : AbortSignal.any([signal, timeout]);
            const response = await this.#fetch(this.#promptTokensUrl, {
                method: "POST",
                headers: { "Content-Type": "application/json", ...this.#headers },
                body: JSON.stringify({
                    model: this.#model,
                    messages: toOpenAIChatMessages(messages),
                    tools: [{
                        type: "function",
                        function: {
                            name: MCP_WIRE_TOOL.name,
                            description: MCP_WIRE_TOOL.description,
                            parameters: MCP_WIRE_TOOL.parameters,
                        },
                    }],
                    ...this.#requestBody.reasoningBody(),
                }),
                ...(requestSignal === undefined ? {} : { signal: requestSignal }),
            });
            if (!response.ok) {
                return estimatePromptTokens(
                    messages,
                    `llama-server input-token endpoint returned HTTP ${response.status}`,
                );
            }
            const body: unknown = await response.json();
            const inputTokens = isRecord(body) ? body.input_tokens : undefined;
            if (!isSafeInteger(inputTokens) || inputTokens < 0) {
                return estimatePromptTokens(
                    messages,
                    "llama-server input-token endpoint returned no non-negative integer input_tokens",
                );
            }
            return {
                kind: "exact",
                tokens: inputTokens,
                source: "llama-server:/v1/chat/completions/input_tokens",
            };
        } catch (cause) {
            signal?.throwIfAborted();
            return estimatePromptTokens(
                messages,
                `llama-server input-token measurement failed: ${cause instanceof Error ? cause.message : String(cause)}`,
            );
        } finally {
            if (tempLease?.active) tempLease.release();
        }
    }

    async assessRequestCapacity(
        messages: readonly ChatMessage[],
        maxOutputTokens?: number,
        signal?: AbortSignal,
        laneLease?: InferenceLaneLease,
    ): Promise<ProviderRequestCapacity> {
        const outputBudget = effectiveOutputBudget({
            requested: maxOutputTokens,
            configured: this.#outputBudget,
            maxOutputTokens: this.#maxOutputTokens,
            contextWindow: this.#contextWindow,
        });
        const reasoningBudget = effectiveReasoningBudget({
            configured: this.#reasoningBudget,
            outputBudget,
        });
        return assessRequestCapacity({
            contextWindow: this.#contextWindow,
            maxInputTokens: this.#maxInputTokens,
            maxOutputTokens: this.#maxOutputTokens,
            outputBudget,
            outputFloor: this.#outputFloor,
            reasoningBudget,
            measurement: await this.countPromptTokens(messages, signal, laneLease),
        });
    }

    // Per-turn metadata bag: pass the backend's non-standard top-level fields
    // through verbatim. Providers do not reinterpret vendor currency or account
    // metadata; a monetary value carries its own amount and currency.
    #buildMeta(chunkMetadata: Record<string, unknown>): Record<string, unknown> | undefined {
        const meta: Record<string, unknown> = { ...chunkMetadata };
        return Object.keys(meta).length > 0 ? meta : undefined;
    }

    #accounting(
        outcome: ProviderRequestAccounting["outcome"],
        usage: ProviderUsage | undefined,
        evidence: Parameters<ProviderCostNormalizer>[0],
        status?: number,
    ): ProviderRequestAccounting {
        const knownUsage = usage === undefined ? undefined : validateProviderUsage(usage);
        const direct = this.#normalizeCost?.(evidence);
        return validateProviderRequestAccounting({
            provider: this.#source,
            model: this.#model,
            outcome,
            ...(status === undefined ? {} : { status }),
            ...(knownUsage === undefined ? {} : { usage: knownUsage }),
            cost: resolveProviderCost(direct, this.#estimateCost(knownUsage)),
        });
    }

    async generate({ messages, sessionId, signal, maxOutputTokens, sampling, observeRequest, observeReasoning, callKind, outputSchema, attribution, userCachePrefixes, laneLease, capacity: preflightCapacity }: ProviderGenerateArgs): Promise<ProviderResponse> {
        // {§provider-interface} The session identity is required.
        if (sessionId === undefined || sessionId.length === 0) throw new Error("generate: sessionId is required — the session's stable, opaque identity");
        if (callKind !== undefined && callKind !== "emission" && callKind !== "bare") {
            throw new Error(`generate: unsupported callKind ${JSON.stringify(callKind)}`);
        }
        let validatedOutputSchema: Record<string, unknown> | undefined;
        if (outputSchema !== undefined) {
            if (callKind !== "bare") {
                throw new TypeError("generate: outputSchema is supported only when callKind is 'bare'");
            }
            const checked = Validator.validateOutputSchemaDefinition(outputSchema);
            if (!checked.ok) {
                throw new TypeError(`generate: invalid outputSchema: ${checked.detail}`);
            }
            if (this.#structuredOutput === false) {
                const selector = this.#routeSelector();
                throw new ProviderError(
                    this.#source,
                    "structured_output_unsupported",
                    `Model '${selector}' declares structuredOutput: false in the model catalog and cannot execute bare with schema; work sessions validate outputSchema via done #json on any tool-calling model.`,
                    {
                        status: 422,
                        extensions: { model: selector },
                    },
                );
            }
            validatedOutputSchema = checked.schema;
        }
        // Reject before any wire call when already aborted
        // ({§provider-failure-normalization}).
        signal?.throwIfAborted();

        // {§provider-inference-admission} Acquire a physical endpoint lane before preflight
        // measurement and before arming the active operation deadline so queued waits never
        // burn PLURNK_PROVIDERS_OPERATION_TIMEOUT_MS.
        const admission = this.#inferenceAdmission;
        const hasMatchingLease = laneLease !== undefined && laneLease.active && laneLease.gate === admission;
        const ownsLease = admission !== undefined && !hasMatchingLease;
        const activeLease = ownsLease
            ? await admission.acquire({
                sessionId,
                model: this.#model,
                signal,
                burstMs: 0,
                handoffMs: 0,
            })
            : (hasMatchingLease ? laneLease : undefined);
        try {
        signal?.throwIfAborted();

        const capacity = preflightCapacity ?? await this.assessRequestCapacity(messages, maxOutputTokens, signal, activeLease);
        if (capacity.decision === "reject") {
            if (capacity.prompt.kind !== "exact") {
                throw new TypeError(`${this.#source}: only an exact prompt measurement may reject capacity`);
            }
            throw new ProviderError(
                this.#source,
                "capacity_exceeded",
                `The exact provider request uses ${capacity.prompt.tokens} input tokens, exceeding its ${capacity.inputWall} token input wall.`,
                { capacity, extensions: { capacityStage: "preflight", capacity } },
            );
        }
        // {§provider-capacity-admission}: the wire grants the flexed allowance —
        // the window's remainder, between the floor and the model's limit.
        const effectiveMaxOutputTokens = capacity.responseMax ?? capacity.outputBudget ?? undefined;
        const nativeReasoningBudget = this.#requestBody.nativeReasoningBudget(
            capacity.outputBudget,
            capacity.reasoningBudget,
        );

        // Both transports project the same resolved sampling; managed fields still win.
        const requestSampling = {
            ...this.#samplingDefaults,
            ...this.#requestBody.samplingBody(sampling),
        };
        const body: Record<string, unknown> = {
            ...this.#requestBody.repetitionPenaltyBody(),
            ...requestSampling,
            ...(this.#serviceTier !== undefined ? { service_tier: this.#serviceTier } : {}),
            ...(this.#reasoningRequestBody !== undefined
                ? this.#reasoningRequestBody(this.#effort.mode, capacity.reasoningBudget)
                : this.#requestBody.reasoningBody(capacity.reasoningBudget)),
            ...(effectiveMaxOutputTokens === undefined ? {} : { [this.#outputTokenField]: effectiveMaxOutputTokens }),
            // Request per-token logprobs only when enabled (managed field —
            // reserved from caller sampling; the env flag is the single control).
            ...(this.#topLogprobs !== null ? { logprobs: true, top_logprobs: this.#topLogprobs } : {}),
            ...(this.#cacheAffinity?.target === "body"
                ? { [this.#cacheAffinity.name]: formatCacheAffinityValue(this.#cacheAffinity, sessionId) }
                : {}),
        };
        // {§provider-request-authority} — empty `tools: []` arrays are never sent, and `"bare"` calls strip tool fields.
        if (callKind === "bare") {
            for (const field of ["tools", "tool_choice", "toolConfig", "functions", "function_call", "parallel_tool_calls"]) {
                delete body[field];
            }
        } else if (Array.isArray(body.tools) && body.tools.length === 0) {
            delete body.tools;
        }

        // Per-request headers = static auth/routing, plus strictly opt-in call attribution ({§provider-request-authority}).
        // Static auth/routing headers (including providerModel.headers) always take precedence.
        const headers = new Headers(this.#headers);
        if (this.#cacheAffinity?.target === "header") {
            headers.set(this.#cacheAffinity.name, sessionId);
        }
        if (this.#attributionHeaders.size > 0) {
            const staticModelHeaders = new Set(
                Object.keys(this.#providerModel?.headers ?? {}).map((name) => name.toLowerCase()),
            );
            for (const [name, value] of Object.entries(
                projectAttributionHeaders(this.#attributionHeaders, attribution, callKind),
            )) {
                if (!headers.has(name) && !staticModelHeaders.has(name.toLowerCase())) {
                    headers.set(name, value);
                }
            }
        }
        const requestHeaders = Object.fromEntries(headers.entries());
        const accounting: ProviderRequestAccounting[] = [];
        let remainingOperationMs = this.#operationTimeoutMs;
        let operationTimedOut = false;
        const emitReasoning = observeReasoning === undefined
            ? undefined
            : (delta: string): void => {
                if (delta.length === 0) return;
                try {
                    observeReasoning(delta);
                } catch (cause) {
                    throw new ProviderReasoningObserverError(cause);
                }
            };
        let successfulReasoningStream = "";
        let recoveredAfterOutput = false;
        let retryAttempt = 0;
        let reasoningStepDown = 0;
        const executeAdmittedRequest = async (attemptSignal: AbortSignal | undefined) => {
            const capture = this.#rawBody ? new RequestCapture() : undefined;
            let requestReasoningStream = "";
            let structuredReasoning = false;
            const envelopes = this.#reasoningResponseStyle === "think-tags" ? LeadingReasoning.THINK : [];
            const observing = emitReasoning !== undefined;
            const liveProjection = observing && envelopes.length > 0 ? new LeadingReasoning(envelopes) : undefined;
            const observeRequestReasoning = !observing
                ? undefined
                : (delta: string): void => {
                    requestReasoningStream += delta;
                    emitReasoning?.(delta);
                };
            const observers = {
                ...(observeRequestReasoning === undefined ? {} : { observeReasoning: (delta: string): void => {
                    structuredReasoning = true;
                    observeRequestReasoning(delta);
                } }),
                ...(liveProjection === undefined ? {} : { observeText: (delta: string): void => {
                    if (!structuredReasoning) {
                        observeRequestReasoning!(liveProjection.push(delta));
                    }
                } }),
            };
            let settle: ProviderRequestSettlement | undefined;
            try {
                settle = await observeRequest?.({
                    provider: this.#source,
                    model: this.#model,
                });
            } catch (cause) {
                throw new ProviderRequestObserverError(cause);
            }
            const settleAccounting = async (
                outcome: ProviderRequestAccounting["outcome"],
                usage: ProviderUsage | undefined,
                evidence: Parameters<ProviderCostNormalizer>[0],
                forensicEvidence: unknown,
                status?: number,
            ): Promise<ProviderRequestAccounting> => {
                let requestAccounting: ProviderRequestAccounting;
                let normalizationFailure: { cause: unknown } | undefined;
                try {
                    requestAccounting = this.#accounting(outcome, usage, evidence, status);
                } catch (cause) {
                    normalizationFailure = { cause };
                    let knownUsage: ProviderUsage | undefined;
                    try {
                        knownUsage = usage === undefined ? undefined : validateProviderUsage(usage);
                    } catch {
                        knownUsage = undefined;
                    }
                    requestAccounting = validateProviderRequestAccounting({
                        provider: this.#source,
                        model: this.#model,
                        outcome,
                        ...(status === undefined ? {} : { status }),
                        ...(knownUsage === undefined ? {} : { usage: knownUsage }),
                        cost: {
                            kind: "unknown",
                            reason: "provider request accounting could not be normalized after physical I/O",
                        },
                    });
                }
                accounting.push(requestAccounting);
                try {
                    await settle?.(requestAccounting, forensicEvidence);
                } catch (cause) {
                    throw new ProviderRequestObserverError(cause);
                }
                if (normalizationFailure !== undefined) {
                    throw new ProviderRequestAccountingError(normalizationFailure.cause);
                }
                return requestAccounting;
            };
            let response;
            try {
                const { executePiTransportStream } = await loadPiTransport();
                response = await executePiTransportStream({
                    model: this.#model,
                    source: this.#source,
                    url: this.#url,
                    providerModel: this.#providerModel,
                    fetch: this.#fetch,
                    requestHeaders,
                    messages,
                    sessionId,
                    operationSignal: attemptSignal,
                    requestSampling,
                    body,
                    outputTokenField: this.#outputTokenField,
                    effectiveMaxOutputTokens,
                    nativeReasoningBudget,
                    capacity,
                    requestBody: this.#requestBody,
                    effort: this.#effort,
                    adaptiveEffort: this.#adaptiveEffort,
                    nativeAdaptiveThinking: this.#nativeAdaptiveThinking,
                    reasoningRequestBody: this.#reasoningRequestBody,
                    cacheBreakpoints: callKind === "bare" ? undefined : this.#cacheBreakpoints,
                    promptCacheStyle: this.#promptCacheStyle,
                    userCachePrefixes,
                    cacheAffinity: this.#cacheAffinity,
                    callKind,
                    ...(validatedOutputSchema === undefined ? {} : { outputSchema: validatedOutputSchema }),
                    resolvedControls: this.#resolvedControls,
                    rawBody: this.#rawBody,
                    capture,
                    reasoningStepDown,
                    observers,
                });
            } catch (error) {
                const failure = readFailureEvidence(error);
                if (failure.outputObserved) recoveredAfterOutput = true;
                await settleAccounting(
                    "error",
                    failure.usage,
                    failure.chargeEvidence,
                    { ...failure, ...(capture?.request === undefined ? {} : { request: capture.request }) },
                    failure.status,
                );
                throw error;
            }
            if (!structuredReasoning && liveProjection !== undefined) observeRequestReasoning!(liveProjection.finish());
            successfulReasoningStream = requestReasoningStream;
            await settleAccounting(
                "response",
                response.usage,
                response.chargeEvidence,
                { ...response, ...(capture?.request === undefined ? {} : { request: capture.request }) },
            );
            const grantedOutput = capacity.responseMax ?? capacity.outputBudget;
            const observedOutputTokens = response.usage?.outputTokens ?? response.exceededOutputTokens;
            const exceededGrantedOutput = grantedOutput !== null
                && observedOutputTokens !== undefined
                && observedOutputTokens > grantedOutput;
            const malformedAbort = !exceededGrantedOutput
                && response.finishReason === "error"
                && isRetryableMalformedFinishReason(response.rawFinishReason);
            const reasoningStarvedVisibleOutput = !exceededGrantedOutput
                && response.finishReason === "length"
                && response.content.trim().length === 0
                && response.wire.toolCalls.length === 0
                && response.reasoning.length > 0;
            if ((malformedAbort || reasoningStarvedVisibleOutput)
                && retryAttempt < this.#retryAttempts
                && !attemptSignal?.aborted) {
                retryAttempt += 1;
                if (reasoningStarvedVisibleOutput) {
                    reasoningStepDown += 1;
                }
                if (response.content.length > 0) {
                    recoveredAfterOutput = true;
                }
                throw new ProviderHttpError({
                    message: `Transient upstream finish reason (${response.rawFinishReason ?? response.finishReason})`,
                    url: this.#url ?? this.#providerModel?.baseUrl ?? "",
                    statusCode: 503,
                    responseHeaders: { "retry-after-ms": "50" },
                    isRetryable: true,
                });
            }
            return response;
        };

        // {§provider-failure-normalization} — the active operation deadline and caller cancellation are
        // backstopped by racing per admitted attempt, while lane-queue waits never burn the deadline.
        const executeRequest = async () => {
            signal?.throwIfAborted();
            if (this.#operationTimeoutMs > 0 && remainingOperationMs <= 0) {
                operationTimedOut = true;
                throw new ProviderTimeoutError(this.#operationTimeoutMs);
            }
            const attemptTimeout = this.#operationTimeoutMs > 0
                ? AbortSignal.timeout(Math.max(1, Math.ceil(remainingOperationMs)))
                : undefined;
            const attemptSignal = signal === undefined
                ? attemptTimeout
                : attemptTimeout === undefined
                    ? signal
                    : AbortSignal.any([signal, attemptTimeout]);
            const startedAt = performance.now();
            try {
                return attemptSignal === undefined
                    ? await executeAdmittedRequest(undefined)
                    : await raceAgainstDeadline(executeAdmittedRequest(attemptSignal), attemptSignal);
            } catch (error) {
                if (attemptTimeout?.aborted && !signal?.aborted) {
                    operationTimedOut = true;
                }
                throw error;
            } finally {
                if (this.#operationTimeoutMs > 0) {
                    remainingOperationMs = Math.max(0, remainingOperationMs - (performance.now() - startedAt));
                }
            }
        };

        const handleRetryDelay = async (
            { error, delayMs }: { readonly error: ProviderHttpError; readonly delayMs: number; readonly attempt: number },
        ): Promise<void> => {
            if (error.statusCode === 429 && error.isRetryable) {
                this.#inferenceAdmission?.noteRateLimit(this.#model, delayMs);
            }
            const sleepBudgeted = async (): Promise<void> => {
                if (this.#operationTimeoutMs > 0 && remainingOperationMs <= 0) {
                    operationTimedOut = true;
                    throw new ProviderTimeoutError(this.#operationTimeoutMs);
                }
                const sleepTimeout = this.#operationTimeoutMs > 0
                    ? AbortSignal.timeout(Math.max(1, Math.ceil(remainingOperationMs)))
                    : undefined;
                const sleepSignal = signal === undefined
                    ? sleepTimeout
                    : sleepTimeout === undefined
                        ? signal
                        : AbortSignal.any([signal, sleepTimeout]);
                const startedAt = performance.now();
                try {
                    await waitForRetry(delayMs, sleepSignal);
                } catch (sleepError) {
                    if (sleepTimeout?.aborted && !signal?.aborted) {
                        operationTimedOut = true;
                    }
                    throw sleepError;
                } finally {
                    if (this.#operationTimeoutMs > 0) {
                        remainingOperationMs = Math.max(0, remainingOperationMs - (performance.now() - startedAt));
                    }
                }
            };
            if (activeLease !== undefined && activeLease.active) {
                await activeLease.suspend(sleepBudgeted, signal);
            } else {
                await sleepBudgeted();
            }
        };

        let raw;
        try {
            raw = await executeWithRetry(executeRequest, this.#retryAttempts, signal, handleRetryDelay);
        } catch (err) {
            const retryLeaf = err instanceof ProviderRetryError ? err.lastError : err;
            if (retryLeaf instanceof ProviderHttpError && retryLeaf.statusCode === 429 && retryLeaf.isRetryable) {
                this.#inferenceAdmission?.noteRateLimit(this.#model, retryDelayMs(retryLeaf, 1));
            }
            if (err instanceof ProviderRequestObserverError
                || err instanceof ProviderRequestAccountingError
                || err instanceof ProviderReasoningObserverError) throw err.cause;
            if (signal?.aborted) throw signal.reason;
            if (operationTimedOut) {
                const timeout = err instanceof ProviderTimeoutError ? err : new ProviderTimeoutError(this.#operationTimeoutMs, err);
                throw new ProviderError(this.#source, "deadline_exceeded", timeout.message, {
                    status: 504,
                    cause: timeout,
                    extensions: {
                        timeoutPhase: timeout.phase,
                        timeoutMs: timeout.timeoutMs,
                    },
                    accounting,
                    capacity,
                });
            }
            const pe = toProviderError(err, this.#source, this.#errorDetailLimit, capacity);
            if ((pe.status === 401 || pe.status === 403) && this.#hasApiKey && this.#apiKeyRejectedMessage !== undefined) {
                throw new ProviderError(this.#source, "unauthorized", this.#apiKeyRejectedMessage, {
                    status: pe.status,
                    cause: err,
                    accounting,
                    capacity,
                });
            }
            if (
                validatedOutputSchema !== undefined
                && pe.kind === "request_rejected"
                && isStructuredOutputRejection(err)
            ) {
                const selector = this.#routeSelector();
                const upstreamStatus = retryLeaf instanceof ProviderHttpError ? retryLeaf.statusCode : undefined;
                throw new ProviderError(
                    this.#source,
                    "structured_output_unsupported",
                    `Model '${selector}' rejected bare structured output (${pe.message}); work sessions validate outputSchema via done #json on any tool-calling model.`,
                    {
                        status: 422,
                        cause: err,
                        accounting,
                        capacity,
                        extensions: {
                            model: selector,
                            ...(upstreamStatus !== undefined && upstreamStatus !== 422
                                ? { providerStatus: upstreamStatus }
                                : {}),
                            ...(pe.problem.cause === undefined ? {} : { cause: pe.problem.cause }),
                        },
                    },
                );
            }
            pe.prependAccounting(accounting);
            throw pe;
        }

        // llama-server --special renders EOG tokens as text, so a turn ending
        // via raw EOS carries a trailing <eos> that would leak a control token into the packet.
        // Strip the server-reported eos_token from the tail ONCE, before it reaches assistant/packet.
        // rawBody keeps the verbatim wire text for forensics.
        if (this.#eosText !== undefined) raw.content = stripTrailingSpecial(raw.content, this.#eosText);

        const projectedReasoning = LeadingReasoning.project(raw.content, raw.reasoning,
            this.#reasoningResponseStyle === "think-tags" ? LeadingReasoning.THINK : []);

        if (projectedReasoning.projected) {
            raw.content = projectedReasoning.content;
            raw.reasoning = projectedReasoning.reasoning;
        }
        if (emitReasoning !== undefined
            && raw.reasoning.length > 0
            && successfulReasoningStream !== raw.reasoning) {
            const missing = raw.reasoning.startsWith(successfulReasoningStream)
                ? raw.reasoning.slice(successfulReasoningStream.length)
                : successfulReasoningStream.length === 0
                    ? raw.reasoning
                    : `\n${raw.reasoning}`;
            emitReasoning(missing);
        }

        let notices: ProviderNotice[] | undefined;
        if (recoveredAfterOutput && accounting.at(-1)?.outcome === "response") {
            (notices ??= []).push({
                source: this.#source,
                kind: "provider_retry",
                level: "warn",
                message: "A provider stream failed after model output began; this response is a complete retry, not a continuation.",
                position: null,
            });
        }
        const usage = raw.usage;

        const meta = this.#buildMeta(raw.metadata);
        const logprobs = raw.logprobs.length > 0 ? raw.logprobs : undefined;
        const meanLogprob = logprobs !== undefined
            ? logprobs.reduce((sum, token) => sum + token.logprob, 0) / logprobs.length
            : undefined;

        const assistant = {
            content: raw.content,
            reasoning: raw.reasoning.length > 0 ? raw.reasoning : null,
            model: raw.model,
            ...(raw.wire.toolCalls.length > 0 ? { toolCalls: raw.wire.toolCalls } : {}),
            ...(logprobs !== undefined ? { logprobs, meanLogprob } : {}),
        };
        const evidence = {
            assistantRaw: raw,
            accounting,
            capacity,
            ...(raw.rawBody !== undefined ? { rawBody: raw.rawBody } : {}),
            ...(meta !== undefined ? { meta } : {}),
            ...(notices !== undefined ? { notices } : {}),
        };
        // {§provider-capacity-admission} (#482): conformance judges the GRANT the
        // wire actually sent, not the configured reservation — output between
        // the two is overflow tolerance working, never a provider fault.
        const grantedOutput = capacity.responseMax ?? capacity.outputBudget;
        const reportedOutputTokens = usage?.outputTokens ?? raw.exceededOutputTokens;
        if (grantedOutput !== null
            && reportedOutputTokens !== undefined
            && reportedOutputTokens > grantedOutput) {
            const attempt: ProviderAttempt = {
                assistant: { ...assistant, finishReason: raw.finishReason },
                ...evidence,
            };
            throw new ProviderError(
                this.#source,
                "invalid_response",
                `The provider reported ${reportedOutputTokens} output tokens after receiving a granted output allowance of ${grantedOutput}.`,
                {
                    attempt,
                    accounting,
                    extensions: {
                        stage: "provider-response",
                        outputBudget: capacity.outputBudget,
                        grantedOutput,
                        reportedOutputTokens,
                    },
                },
            );
        }
        // {§provider-failure-normalization} The transport classified the finish as an error: the attempt failed with
        // its evidence, and nothing here is a completed exchange or a transport outage.
        if (raw.finishReason === "error") {
            const attempt: ProviderResponse<"error"> = {
                assistant: { ...assistant, finishReason: raw.finishReason },
                ...evidence,
            };
            throw new ProviderError(
                this.#source,
                "generation_failed",
                `The provider ended generation with an error${raw.rawFinishReason === undefined ? "" : ` (${raw.rawFinishReason})`}.`,
                {
                    attempt,
                    accounting,
                    extensions: {
                        stage: "provider-response",
                        finishReason: "error",
                        ...(raw.rawFinishReason === undefined ? {} : { rawFinishReason: raw.rawFinishReason }),
                    },
                },
            );
        }
        if (raw.finishReason === "content_filter") {
            const attempt: ProviderResponse<"content_filter"> = {
                assistant: { ...assistant, finishReason: raw.finishReason },
                ...evidence,
            };
            throw new ProviderError(
                this.#source,
                "model_refused",
                `The provider refused generation${raw.rawFinishReason === undefined ? "" : ` (${raw.rawFinishReason})`}.`,
                {
                    attempt,
                    accounting,
                    extensions: {
                        stage: "provider-response",
                        finishReason: "content_filter",
                        ...(raw.rawFinishReason === undefined ? {} : { rawFinishReason: raw.rawFinishReason }),
                    },
                },
            );
        }
        if (raw.finishReason === "resource_interrupted") {
            const attempt: ProviderResponse<"resource_interrupted"> = {
                assistant: { ...assistant, finishReason: raw.finishReason },
                ...evidence,
            };
            throw new ProviderError(
                this.#source,
                "resource_interrupted",
                "The provider interrupted generation because inference resources were unavailable.",
                {
                    attempt,
                    accounting,
                    extensions: {
                        stage: "provider-response",
                        finishReason: "resource_interrupted",
                        ...(raw.rawFinishReason === undefined
                            ? {}
                            : { rawFinishReason: raw.rawFinishReason }),
                    },
                },
            );
        }
        return {
            assistant: { ...assistant, finishReason: raw.finishReason },
            ...evidence,
        };
        } finally {
            if (ownsLease && activeLease?.active) activeLease.release();
        }
    }

}
