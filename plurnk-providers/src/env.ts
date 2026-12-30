// Env-parsing helpers shared by provider construction. `label` keeps failures
// local to the selected provider.

import { EFFORTS, MAX_TIMER_MS, Validator, type Effort } from "@plurnk/plurnk-contracts";
import { GuardBlockedError, isPublicUrl, matchesHostPatterns, outboundFetch, parseHostPatterns } from "@plurnk/plurnk-meta";
import type { ModelEffort } from "@plurnk/plurnk-models";
import { providerEnvPrefix, providerSetting } from "./provider-env.ts";
import InferenceAdmission from "./InferenceAdmission.ts";
import { ProviderError } from "./providerError.ts";
import { providerSource } from "./notices.ts";
import { INPUT_MODALITIES, type InputModality } from "./types.ts";

export const parseMaxConcurrency = (env: NodeJS.ProcessEnv): number => {
    const key = "PLURNK_PROVIDERS_MAX_CONCURRENCY";
    const value = env[key];
    if (value === undefined || value.trim() === "") throw new TypeError(`${key} must be set`);
    const limit = Number(value);
    if (!Number.isSafeInteger(limit) || limit !== -1 && limit < 1) {
        throw new TypeError(`${key} must be -1 or a positive safe integer`);
    }
    return limit;
};

export const parseLaneBurstMs = (env: NodeJS.ProcessEnv): number => {
    const key = "PLURNK_PROVIDERS_LANE_BURST_MS";
    const value = env[key];
    if (value === undefined || value.trim() === "") throw new TypeError(`${key} must be set`);
    const burstMs = Number(value);
    if (!Number.isSafeInteger(burstMs) || (burstMs !== -1 && (burstMs < 0 || burstMs > MAX_TIMER_MS))) {
        throw new TypeError(`${key} must be -1 or an integer from 0 through ${MAX_TIMER_MS}`);
    }
    return burstMs;
};

export const parseLaneHandoffMs = (env: NodeJS.ProcessEnv): number => {
    const key = "PLURNK_PROVIDERS_LANE_HANDOFF_MS";
    const value = env[key];
    if (value === undefined || value.trim() === "") throw new TypeError(`${key} must be set`);
    const handoffMs = Number(value);
    if (!Number.isSafeInteger(handoffMs) || handoffMs < 0 || handoffMs > MAX_TIMER_MS) {
        throw new TypeError(`${key} must be an integer from 0 through ${MAX_TIMER_MS}`);
    }
    return handoffMs;
};

export const lanePolicyFromEnv = (env: NodeJS.ProcessEnv): { readonly laneBurstMs: number; readonly laneHandoffMs: number } => ({
    laneBurstMs: parseLaneBurstMs(env),
    laneHandoffMs: parseLaneHandoffMs(env),
});

// {§provider-inference-admission} Probed physical endpoint slots bound unrestricted (-1) routes and
// cap larger operator allowances, matching effectiveContextWindow ({§model-fact-resolution}).
export const effectiveMaxConcurrency = (configuredLimit: number, physicalSlots: number | null): number => {
    if (!Number.isSafeInteger(configuredLimit) || configuredLimit !== -1 && configuredLimit < 1) {
        throw new TypeError("PLURNK_PROVIDERS_MAX_CONCURRENCY must be -1 or a positive safe integer");
    }
    if (physicalSlots === null) return configuredLimit;
    if (!Number.isSafeInteger(physicalSlots) || physicalSlots < 1) {
        throw new TypeError("physicalSlots must be null or a positive safe integer");
    }
    return configuredLimit === -1 ? physicalSlots : Math.min(configuredLimit, physicalSlots);
};

export const inferenceAdmissionFromEnv = (
    env: NodeJS.ProcessEnv,
    endpoint: string,
    physicalSlots: number | null = null,
): InferenceAdmission => {
    const configuredLimit = parseMaxConcurrency(env);
    const limit = effectiveMaxConcurrency(configuredLimit, physicalSlots);
    return InferenceAdmission.forEndpoint(endpoint, limit, { configuredLimit });
};

export const parseRequiredInt = (raw: string | undefined, name: string, label: string): number => {
    if (raw === undefined || raw.length === 0) throw new Error(`${label} provider: ${name} must be set`);
    const n = Number(raw);
    if (!Number.isInteger(n) || n < 0) throw new Error(`${label} provider: ${name} must be a non-negative integer (got "${raw}")`);
    return n;
};

export const parseTimeoutMs = (raw: string | undefined, name: string, label: string): number => {
    const timeoutMs = parseRequiredInt(raw, name, label);
    if (timeoutMs > MAX_TIMER_MS) {
        throw new Error(`${label} provider: ${name} must be at most ${MAX_TIMER_MS} milliseconds (got "${raw}")`);
    }
    return timeoutMs;
};

export const parseOptionalInt = (raw: string | undefined, name: string, label: string): number | null => {
    if (raw === undefined || raw.length === 0) return null;
    const n = Number(raw);
    if (!Number.isInteger(n) || n < 0) throw new Error(`${label} provider: ${name} must be a non-negative integer (got "${raw}")`);
    return n;
};

export const parseRequiredFloat = (raw: string | undefined, name: string, label: string, min: number, max?: number): number => {
    if (raw === undefined || raw.length === 0) throw new Error(`${label} provider: ${name} must be set`);
    return parseOptionalFloat(raw, name, label, min, max)!;
};

export const parseOptionalFloat = (raw: string | undefined, name: string, label: string, min: number, max?: number): number | null => {
    if (raw === undefined || raw.length === 0) return null;
    const n = Number(raw);
    if (!Number.isFinite(n) || n < min || max !== undefined && n > max) {
        const range = max === undefined ? `>= ${min}` : `in [${min}, ${max}]`;
        throw new Error(`${label} provider: ${name} must be a finite number ${range} (got "${raw}")`);
    }
    return n;
};

const parseOptionalSafeInt = (raw: string | undefined, name: string, label: string, min: number): number | undefined => {
    const n = parseOptionalFloat(raw, name, label, min);
    if (n === null) return undefined;
    if (!Number.isSafeInteger(n)) throw new Error(`${label} provider: ${name} must be a safe integer (got "${raw}")`);
    return n;
};

// {§provider-configuration} Both provider factories read the same tuning surface.
export interface SamplingFromEnv {
    readonly temperature: number | null;
    readonly topP: number | undefined;
    readonly topK: number | undefined;
    readonly presencePenalty: number | undefined;
    readonly frequencyPenalty: number;
    readonly seed: number | undefined;
}

export const samplingFromEnv = (env: NodeJS.ProcessEnv, label: string): SamplingFromEnv => ({
    temperature: parseOptionalFloat(env.PLURNK_PROVIDERS_TEMPERATURE, "PLURNK_PROVIDERS_TEMPERATURE", label, 0),
    topP: parseOptionalFloat(env.PLURNK_PROVIDERS_TOP_P, "PLURNK_PROVIDERS_TOP_P", label, 0, 1) ?? undefined,
    topK: parseOptionalSafeInt(env.PLURNK_PROVIDERS_TOP_K, "PLURNK_PROVIDERS_TOP_K", label, 0),
    presencePenalty: parseOptionalFloat(env.PLURNK_PROVIDERS_PRESENCE_PENALTY, "PLURNK_PROVIDERS_PRESENCE_PENALTY", label, -2, 2) ?? undefined,
    frequencyPenalty: parseRequiredFloat(env.PLURNK_PROVIDERS_FREQUENCY_PENALTY, "PLURNK_PROVIDERS_FREQUENCY_PENALTY", label, -2, 2),
    seed: parseOptionalSafeInt(env.PLURNK_PROVIDERS_SEED, "PLURNK_PROVIDERS_SEED", label, Number.MIN_SAFE_INTEGER),
});

export const requireEnv = (raw: string | undefined, name: string, label: string): string => {
    if (raw === undefined || raw.length === 0) throw new Error(`${label} provider: ${name} must be set`);
    return raw;
};

export type CacheWritePolicy = "off" | "stable-system" | "conversation";

const MODEL_EFFORT_VALUES: readonly Exclude<ModelEffort, null>[] = Object.freeze([
    "none", "minimal", "low", "medium", "high", "xhigh", "max",
]);

export const declaredReasoningEfforts = (provider: string, env: NodeJS.ProcessEnv): readonly Exclude<ModelEffort, null>[] => {
    const [key, raw] = providerSetting(provider, env, "REASONING_EFFORTS");
    if (raw === undefined || raw.trim().length === 0) return [];
    const values = raw.split(",").map((entry) => entry.trim()).filter(Boolean);
    return values.map((value) => {
        const matched = MODEL_EFFORT_VALUES.find((candidate) => candidate === value);
        if (matched === undefined) {
            throw new TypeError(`${key} has invalid value ${JSON.stringify(value)}; declarable efforts: ${MODEL_EFFORT_VALUES.join(", ")}`);
        }
        return matched;
    });
};

export const normalizeInputModalityToken = (raw: string): InputModality | null => {
    const folded = raw.trim().toLowerCase();
    if (folded === "vision" || folded === "image") return "image";
    if (folded === "audio" || folded === "video" || folded === "pdf") return folded;
    return null;
};

export const declaredInputModalities = (provider: string, env: NodeJS.ProcessEnv): ReadonlySet<InputModality> | null => {
    const [key, raw] = providerSetting(provider, env, "INPUT_MODALITIES");
    if (raw === undefined || raw.trim().length === 0) return null;
    const values = raw.split(",").map((entry) => entry.trim()).filter(Boolean);
    const out = new Set<InputModality>();
    let sawNone = false;
    for (const value of values) {
        const folded = value.toLowerCase();
        if (folded === "none") {
            sawNone = true;
            continue;
        }
        if (folded === "text") continue;
        const normalized = normalizeInputModalityToken(folded);
        if (normalized === null) {
            throw new TypeError(`${key} has invalid value ${JSON.stringify(value)}; declarable input modalities: none, ${INPUT_MODALITIES.join(", ")}`);
        }
        out.add(normalized);
    }
    if (sawNone && out.size > 0) {
        throw new TypeError(`${key} cannot combine "none" with input modalities (${JSON.stringify(raw)})`);
    }
    return out;
};

export const cacheAffinityFromEnv = (env: NodeJS.ProcessEnv, label: string): boolean => {
    const name = "PLURNK_PROVIDERS_CACHE_AFFINITY";
    const value = env[name];
    if (value !== "0" && value !== "1") {
        throw new Error(`${label} provider: ${name} must be "0" or "1"`);
    }
    return value === "1";
};

export const cacheWritePolicyFromEnv = (env: NodeJS.ProcessEnv, label: string): CacheWritePolicy => {
    const name = "PLURNK_PROVIDERS_CACHE_WRITE_POLICY";
    const value = env[name];
    if (value !== "off" && value !== "stable-system" && value !== "conversation") {
        throw new Error(`${label} provider: ${name} must be "off", "stable-system", or "conversation"`);
    }
    return value;
};

// {§provider-failure-normalization} Data-capture knobs are read identically by every provider
// (standard AND
// extension) so the opt-in surface is one source of truth. Both OFF by default —
// the flag is the isolation, so serving turns request and carry nothing.
//   PLURNK_PROVIDERS_TOP_LOGPROBS   "off" or a non-negative int = the OpenAI
//     `top_logprobs` count (0 captures the chosen token only). Unset -> off.
//     Per-alias-scopable, so "off" can override process-wide capture.
//   PLURNK_PROVIDERS_RAWBODY   "0" | "1" (unset/empty = "0") → attach the verbatim
//     wire body to response.rawBody. Per-alias-scopable.
export const dataCaptureFromEnv = (env: NodeJS.ProcessEnv, label: string): { topLogprobs: number | null; rawBody: boolean } => {
    const topLogprobs = env.PLURNK_PROVIDERS_TOP_LOGPROBS === "off"
        ? null
        : parseOptionalInt(env.PLURNK_PROVIDERS_TOP_LOGPROBS, "PLURNK_PROVIDERS_TOP_LOGPROBS", label);
    const rawBodyVal = env.PLURNK_PROVIDERS_RAWBODY;
    if (rawBodyVal !== undefined && rawBodyVal !== "" && rawBodyVal !== "0" && rawBodyVal !== "1") {
        throw new Error(`${label} provider: PLURNK_PROVIDERS_RAWBODY must be "0" or "1"`);
    }
    return {
        topLogprobs,
        rawBody: rawBodyVal === "1",
    };
};

export interface ProviderEgressPolicy {
    readonly publicOnly: boolean;
    readonly httpsOnly: boolean;
    readonly hosts?: readonly string[];
}

// {§provider-configuration} Host-level provider egress confinement knobs (#716, #1840).
export const providerEgressPolicyFromEnv = (
    env: NodeJS.ProcessEnv,
    label: string,
): ProviderEgressPolicy => {
    const rawPublic = env.PLURNK_PROVIDERS_PUBLIC_ONLY;
    if (rawPublic !== undefined && rawPublic !== "" && rawPublic !== "0" && rawPublic !== "1") {
        throw new Error(`${label} provider: PLURNK_PROVIDERS_PUBLIC_ONLY must be "0" or "1"`);
    }
    const rawHttps = env.PLURNK_PROVIDERS_HTTPS_ONLY;
    if (rawHttps !== undefined && rawHttps !== "" && rawHttps !== "0" && rawHttps !== "1") {
        throw new Error(`${label} provider: PLURNK_PROVIDERS_HTTPS_ONLY must be "0" or "1"`);
    }
    const hosts = parseHostPatterns(env.PLURNK_PROVIDERS_HOSTS, "PLURNK_PROVIDERS_HOSTS");
    return {
        publicOnly: rawPublic === "1",
        httpsOnly: rawHttps === "1",
        ...(hosts === null ? {} : { hosts }),
    };
};

export const assertProviderEgressUrlSyntax = (
    rawUrl: string,
    policy: ProviderEgressPolicy,
    label: string,
): void => {
    const { hosts } = policy;
    if (!policy.httpsOnly && !policy.publicOnly && hosts === undefined) return;
    const normalized = rawUrl.includes("{location}")
        ? rawUrl.replaceAll("{location}", "us-central1")
        : rawUrl;
    let parsed: URL;
    try {
        parsed = new URL(normalized);
    } catch {
        throw new ProviderError(
            providerSource(label),
            "unauthorized",
            `${label} provider: endpoint URL is not a valid HTTP(S) URL.`,
            { status: 403 },
        );
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        throw new ProviderError(
            providerSource(label),
            "unauthorized",
            `${label} provider: endpoint URL protocol '${parsed.protocol}' is forbidden.`,
            { status: 403 },
        );
    }
    if (policy.httpsOnly && parsed.protocol !== "https:") {
        parsed.username = "";
        parsed.password = "";
        throw new ProviderError(
            providerSource(label),
            "unauthorized",
            `${label} provider: plain HTTP URL ${parsed.href} is forbidden by PLURNK_PROVIDERS_HTTPS_ONLY=1.`,
            { status: 403 },
        );
    }
    if (hosts !== undefined && !matchesHostPatterns(parsed.href, hosts)) {
        throw new ProviderError(
            providerSource(label),
            "unauthorized",
            `${label} provider: endpoint host '${parsed.hostname}' is forbidden by PLURNK_PROVIDERS_HOSTS.`,
            { status: 403 },
        );
    }
};

export const assertProviderEgressTarget = async (
    rawUrl: string,
    policy: ProviderEgressPolicy,
    label: string,
): Promise<void> => {
    assertProviderEgressUrlSyntax(rawUrl, policy, label);
    if (!policy.publicOnly) return;
    const normalized = rawUrl.includes("{location}")
        ? rawUrl.replaceAll("{location}", "us-central1")
        : rawUrl;
    const allowed = await isPublicUrl(normalized, {
        protocols: policy.httpsOnly ? ["https:"] : ["http:", "https:"],
    });
    if (!allowed) {
        throw new GuardBlockedError(normalized);
    }
};

export const providerFetchFromPolicy = (
    policy: ProviderEgressPolicy,
    label: string,
): typeof globalThis.fetch => {
    if (!policy.publicOnly && !policy.httpsOnly && policy.hosts === undefined) return outboundFetch;
    return async (input, init) => {
        const targetHref = typeof input === "string"
            ? input
            : input instanceof URL
                ? input.href
                : input.url;
        await assertProviderEgressTarget(targetHref, policy, label);
        const response = await outboundFetch(input, {
            ...init,
            ...(policy.publicOnly ? { publicOnly: true } : {}),
        });
        if (response.redirected && response.url.length > 0) {
            await assertProviderEgressTarget(response.url, policy, label);
        }
        return response;
    };
};

// {§model-fact-resolution} — one context-window reader for every provider path.
export const contextWindowFromEnv = (env: NodeJS.ProcessEnv, label: string): number | null => {
    return parseOptionalInt(env.PLURNK_PROVIDERS_CONTEXT_WINDOW, "PLURNK_PROVIDERS_CONTEXT_WINDOW", label);
};

// {§model-fact-resolution} — an operator value caps known natural model
// capacity and declares the envelope only when no natural value is known.
export function effectiveContextWindow(operatorCap: number | null, naturalWindow: number): number;
export function effectiveContextWindow(operatorCap: number | null, naturalWindow: number | null): number | null;
export function effectiveContextWindow(operatorCap: number | null, naturalWindow: number | null): number | null {
    return operatorCap === null
        ? naturalWindow
        : naturalWindow === null
            ? operatorCap
            : Math.min(operatorCap, naturalWindow);
}

// {§model-fact-resolution} — physical output ceiling per response (positive safe integer).
export const maxOutputTokensFromEnv = (env: NodeJS.ProcessEnv, label: string): number | null => {
    const raw = env.PLURNK_PROVIDERS_MAX_OUTPUT_TOKENS;
    if (raw === undefined || raw === "") return null;
    if (!/^\d+$/u.test(raw)) {
        throw new Error(`${label} provider: PLURNK_PROVIDERS_MAX_OUTPUT_TOKENS must be a positive safe integer (got "${raw}")`);
    }
    const parsed = Number(raw);
    if (!Number.isSafeInteger(parsed) || parsed < 1) {
        throw new Error(`${label} provider: PLURNK_PROVIDERS_MAX_OUTPUT_TOKENS must be a positive safe integer (got "${raw}")`);
    }
    return parsed;
};

// {§model-fact-resolution} — tightens known catalog limits or declares uncataloged physical output caps, bounded by contextWindow.
export const effectiveMaxOutputTokens = (
    operatorCap: number | null,
    naturalMax: number | null,
    contextWindow: number | null = null,
): number | null => {
    const raw =
        operatorCap === null
            ? naturalMax
            : naturalMax === null
                ? operatorCap
                : Math.min(operatorCap, naturalMax);
    return raw === null || contextWindow === null ? raw : Math.min(raw, contextWindow);
};

// {§provider-configuration} Generation has one total output budget. An
// optional reasoning budget is a subset, never an additive second reserve.
// Percentages are of the effective context window; absolutes remain useful for
// measured local deployments. Physical model limits always cap operator policy.
export type TokenBudgetSpec = { percent: number } | { tokens: number };

const parseTokenBudget = (raw: string | undefined, name: string, label: string): TokenBudgetSpec => {
    if (raw === undefined || raw.length === 0) throw new Error(`${label} provider: ${name} must be set (a percentage of the context window like "35%", or an absolute token count)`);
    const pct = /^([0-9]+(?:\.[0-9]+)?)%$/.exec(raw);
    if (pct !== null) {
        const p = Number(pct[1]);
        if (!Number.isFinite(p) || p <= 0 || p >= 100) throw new Error(`${label} provider: ${name} percentage must be in (0, 100) (got "${raw}")`);
        return { percent: p / 100 };
    }
    const n = Number(raw);
    if (!Number.isInteger(n) || n <= 0) throw new Error(`${label} provider: ${name} must be "<pct>%" or a positive integer token count (got "${raw}")`);
    return { tokens: n };
};

// Resolve a token budget against a known window: absolutes stand alone; a
// percentage needs the window (null when unknown — the underivable/no-cap case).
export const resolveTokenBudget = (spec: TokenBudgetSpec, window: number | null): number | null =>
    "tokens" in spec
        ? spec.tokens
        : window === null
            ? null
            : Math.max(1, Math.round(spec.percent * window));

export type GenerationEnvelope = {
    readonly outputBudget: number | null;
    // {§provider-capacity-admission}: the least response room any request keeps; never above the output budget.
    readonly outputFloor: number | null;
    readonly reasoningBudget: number | null;
};

const optionalTokenBudget = (
    raw: string | undefined,
    name: string,
    label: string,
): TokenBudgetSpec | null => raw === undefined || raw.length === 0
    ? null
    : parseTokenBudget(raw, name, label);

const resolveGeneration = (
    outputSpec: TokenBudgetSpec | null,
    floorSpec: TokenBudgetSpec | null,
    reasoningSpec: TokenBudgetSpec | null,
    contextWindow: number | null,
    maxOutputTokens: number | null,
    label: string,
): GenerationEnvelope => {
    const requestedOutput = outputSpec === null ? null : resolveTokenBudget(outputSpec, contextWindow);
    const physicalCaps = [contextWindow, maxOutputTokens].filter((value): value is number => value !== null);
    const outputBudget = requestedOutput === null
        ? null
        : Math.min(requestedOutput, ...physicalCaps);
    if (contextWindow !== null && outputBudget !== null && outputBudget >= contextWindow) {
        throw new Error(
            `${label} provider: PLURNK_PROVIDERS_OUTPUT_BUDGET (${outputBudget}) must leave positive input capacity inside the context window (${contextWindow})`,
        );
    }
    // {§provider-capacity-admission}: a percentage floor resolves against the effective output ceiling
    // (contextWindow capped by maxOutputTokens) and is never above the output budget — a floor the
    // budget cannot hold clamps to the budget, never refuses.
    const outputCeiling = contextWindow === null ? null : Math.min(...physicalCaps);
    const requestedFloor = floorSpec === null ? null : resolveTokenBudget(floorSpec, outputCeiling);
    const outputFloor = requestedFloor === null
        ? null
        : Math.min(requestedFloor, ...physicalCaps, ...(outputBudget === null ? [] : [outputBudget]));
    if (contextWindow !== null && outputFloor !== null && outputFloor >= contextWindow) {
        throw new Error(
            `${label} provider: PLURNK_PROVIDERS_OUTPUT_FLOOR (${outputFloor}) must leave positive input room inside the context window (${contextWindow})`,
        );
    }
    const reasoningBudget = reasoningSpec === null
        ? null
        : resolveTokenBudget(reasoningSpec, contextWindow);
    if (reasoningBudget !== null && outputBudget === null) {
        throw new Error(
            `${label} provider: PLURNK_PROVIDERS_REASONING_BUDGET requires a resolved PLURNK_PROVIDERS_OUTPUT_BUDGET; reasoning is a subset of total output`,
        );
    }
    if (reasoningBudget !== null && outputBudget !== null && reasoningBudget >= outputBudget) {
        throw new Error(
            `${label} provider: PLURNK_PROVIDERS_REASONING_BUDGET (${reasoningBudget}) exceeds the effective PLURNK_PROVIDERS_OUTPUT_BUDGET (${outputBudget}); reasoning is a subset of total output`,
        );
    }
    return { outputBudget, outputFloor, reasoningBudget };
};

// Standard providers receive the shipped OUTPUT_BUDGET and OUTPUT_FLOOR panel values and fail
// hard if either is absent. Mock uses the tolerant sibling below so ordinary unit fixtures
// make no generation claim unless a test deliberately configures one.
export const generationEnvelopeFromEnv = (
    env: NodeJS.ProcessEnv,
    label: string,
    contextWindow: number | null,
    maxOutputTokens: number | null,
): GenerationEnvelope => {
    return resolveGeneration(
        parseTokenBudget(env.PLURNK_PROVIDERS_OUTPUT_BUDGET, "PLURNK_PROVIDERS_OUTPUT_BUDGET", label),
        parseTokenBudget(env.PLURNK_PROVIDERS_OUTPUT_FLOOR, "PLURNK_PROVIDERS_OUTPUT_FLOOR", label),
        optionalTokenBudget(env.PLURNK_PROVIDERS_REASONING_BUDGET, "PLURNK_PROVIDERS_REASONING_BUDGET", label),
        contextWindow,
        maxOutputTokens,
        label,
    );
};

export const resolveGenerationEnvelopeFromEnv = (
    env: NodeJS.ProcessEnv,
    contextWindow: number | null,
    maxOutputTokens: number | null = null,
): GenerationEnvelope => {
    return resolveGeneration(
        optionalTokenBudget(env.PLURNK_PROVIDERS_OUTPUT_BUDGET, "PLURNK_PROVIDERS_OUTPUT_BUDGET", "mock"),
        optionalTokenBudget(env.PLURNK_PROVIDERS_OUTPUT_FLOOR, "PLURNK_PROVIDERS_OUTPUT_FLOOR", "mock"),
        optionalTokenBudget(env.PLURNK_PROVIDERS_REASONING_BUDGET, "PLURNK_PROVIDERS_REASONING_BUDGET", "mock"),
        contextWindow,
        maxOutputTokens,
        "mock",
    );
};

// {§provider-configuration} The side-channel reasoning knobs — policy and budget
// are separate vars, so a numeric budget can never silently select an effort:
//   PLURNK_PROVIDERS_EFFORT  required portable Effort
//   PLURNK_PROVIDERS_REASONING_BUDGET  optional reasoning subset of the total
//     output budget, used for tier/budget mapping where the backend supports it.
// The provider maps intent to the backend's mechanism; the consumer states
// intent, never mechanism. working memory is separate from provider reasoning.
export type EffortSetting = { mode: Effort; budget: number | null };

// An effort the effort schema admits.
const isEffort = (value: unknown): value is Effort => Validator.validateEffort(value).valid;

export const parseEffort = (value: unknown, label: string): Effort => {
    if (!isEffort(value)) {
        throw new Error(`${label} must be one of ${EFFORTS.map((policy) => `"${policy}"`).join(", ")} (got "${String(value)}")`);
    }
    return value;
};

export type ReasoningResponseStyle = "verbatim" | "think-tags";

export const reasoningResponseStyleFromEnv = (
    env: NodeJS.ProcessEnv,
    label: string,
): ReasoningResponseStyle => {
    const name = "PLURNK_PROVIDERS_REASONING_RESPONSE_STYLE";
    const raw = env[name];
    if (raw === undefined || raw.length === 0) return "verbatim";
    if (raw !== "verbatim" && raw !== "think-tags") {
        throw new Error(`${label} provider: ${name} must be "verbatim" or "think-tags" (got "${raw}")`);
    }
    return raw;
};

export const effortFromEnv = (
    env: NodeJS.ProcessEnv,
    label: string,
    resolvedBudget: number | null = null,
): EffortSetting => {
    const name = "PLURNK_PROVIDERS_EFFORT";
    const raw = env[name];
    if (raw === undefined || raw.length === 0) throw new Error(`${label} provider: ${name} must be set (${EFFORTS.join(" | ")})`);
    const mode = parseEffort(raw, `${label} provider: ${name}`);
    return { mode, budget: mode === "off" ? null : resolvedBudget };
};

// ── Per-alias knob scoping ({§provider-configuration}): PLURNK_PROVIDERS_<KNOB>[_<alias>] ──
// Every plurnk-owned knob accepts a per-alias override — the suffixed form wins,
// the bare form is the fallback — so two aliases on one provider name (two boxes,
// two models) stop sharing one global setting. The knob list is CLOSED and parsed
// exact-prefix-first, so aliases containing underscores stay unambiguous. Vendor
// facts (API keys, canonical endpoints) remain vendor-named; the per-alias
// endpoint override stays PLURNK_BASEURL_<alias> (its existing precedent).
export const PROVIDERS_KNOBS = Object.freeze([
    "PLURNK_PROVIDERS_MAX_CONCURRENCY",
    "PLURNK_PROVIDERS_LANE_BURST_MS",
    "PLURNK_PROVIDERS_LANE_HANDOFF_MS",
    "PLURNK_PROVIDERS_COST_INPUT",
    "PLURNK_PROVIDERS_COST_OUTPUT",
    "PLURNK_PROVIDERS_COST_REASONING",
    "PLURNK_PROVIDERS_COST_CACHE_READ",
    "PLURNK_PROVIDERS_COST_CACHE_WRITE",
    "PLURNK_PROVIDERS_OUTPUT_BUDGET",
    "PLURNK_PROVIDERS_OUTPUT_FLOOR",
    "PLURNK_PROVIDERS_REASONING_RESPONSE_STYLE",
    "PLURNK_PROVIDERS_EFFORT_FALLBACK",
    "PLURNK_PROVIDERS_REASONING_EFFORTS",
    "PLURNK_PROVIDERS_INPUT_MODALITIES",
    "PLURNK_PROVIDERS_REASONING_BUDGET",
    "PLURNK_PROVIDERS_EFFORT",
    "PLURNK_PROVIDERS_CONTEXT_WINDOW",
    "PLURNK_PROVIDERS_MAX_OUTPUT_TOKENS",
    "PLURNK_PROVIDERS_RETRY_ATTEMPTS",
    "PLURNK_PROVIDERS_ERROR_DETAIL_LIMIT",
    "PLURNK_PROVIDERS_OPERATION_TIMEOUT_MS",
    "PLURNK_PROVIDERS_FETCH_TIMEOUT_MS",
    "PLURNK_PROVIDERS_LLAMA_SERVER",
    "PLURNK_PROVIDERS_TEMPERATURE",
    "PLURNK_PROVIDERS_TOP_P",
    "PLURNK_PROVIDERS_TOP_K",
    "PLURNK_PROVIDERS_PRESENCE_PENALTY",
    "PLURNK_PROVIDERS_SEED",
    "PLURNK_PROVIDERS_REPEAT_PENALTY",
    "PLURNK_PROVIDERS_FREQUENCY_PENALTY",
    "PLURNK_PROVIDERS_SERVICE_TIER",
    "PLURNK_PROVIDERS_CACHE_WRITE_POLICY",
    "PLURNK_PROVIDERS_APP_URL",
    "PLURNK_PROVIDERS_APP_NAME",
    "PLURNK_PROVIDERS_ATTRIBUTION_HEADERS",
    "PLURNK_PROVIDERS_CACHE_AFFINITY",
    "PLURNK_PROVIDERS_REPEAT_LAST_N",
    "PLURNK_PROVIDERS_DRY_MULTIPLIER",
    "PLURNK_PROVIDERS_DRY_BASE",
    "PLURNK_PROVIDERS_DRY_ALLOWED_LENGTH",
    "PLURNK_PROVIDERS_PROBE_ATTEMPTS",
    "PLURNK_PROVIDERS_PROBE_DELAY_MS",
    "PLURNK_PROVIDERS_TOP_LOGPROBS",
    "PLURNK_PROVIDERS_RAWBODY",
]);

// Materialize an alias-scoped VIEW of env: for each known knob with a
// `_<alias>`-suffixed key (suffix case-folds to the alias, matching the
// PLURNK_MODEL_/PLURNK_BASEURL_ convention), overlay it onto the bare name.
// Provider construction keeps reading plain vars; scoping is the registry's
// single overlay.
//
// `knobs` (optional) lets a CONSUMER scope its OWN closed knob list with this
// same parser without reimplementing the suffix/collision rules. Default stays
// the providers' knob list; provider call sites pass nothing.
// {§provider-monetary-evidence} {§provider-configuration} (#1357) — Models.dev is the rate
// starting point; the operator overlays exact per-1M-token USD rates via five independent
// scalar knobs (input, output, reasoning, cacheRead, cacheWrite). Alias-scoped like every
// provider knob.
const COST_OVERRIDE_KNOBS = Object.freeze([
    ["input", "COST_INPUT"],
    ["output", "COST_OUTPUT"],
    ["reasoning", "COST_REASONING"],
    ["cacheRead", "COST_CACHE_READ"],
    ["cacheWrite", "COST_CACHE_WRITE"],
] as const);
export type CostOverride = Partial<Record<(typeof COST_OVERRIDE_KNOBS)[number][0], number>>;
export const costOverrideFromEnv = (env: NodeJS.ProcessEnv, label: string): CostOverride | null => {
    const out: CostOverride = {};
    const prefix = providerEnvPrefix(label);
    for (const [key, suffix] of COST_OVERRIDE_KNOBS) {
        const routeKnob = `PLURNK_PROVIDERS_${suffix}`;
        const providerKnob = `PLURNK_PROVIDERS_PROVIDER_${prefix}_${suffix}`;
        const routeRaw = env[routeKnob];
        const useRoute = routeRaw !== undefined && routeRaw.trim().length > 0;
        const activeKnob = useRoute ? routeKnob : providerKnob;
        const raw = useRoute ? routeRaw : env[providerKnob];
        if (raw === undefined || raw.trim().length === 0) continue;
        const trimmed = raw.trim();
        const parsed = Number(trimmed);
        if (!Number.isFinite(parsed) || parsed < 0) {
            throw new Error(
                `${label} provider: ${activeKnob} must be a non-negative per-1M-token USD rate; got ${JSON.stringify(raw)}`,
            );
        }
        out[key] = parsed;
    }
    return Object.keys(out).length === 0 ? null : out;
};

export const scopeEnvToAlias = (env: NodeJS.ProcessEnv, alias: string, knobs: readonly string[] = PROVIDERS_KNOBS): NodeJS.ProcessEnv => {
    const folded = alias.toLowerCase();
    const out: NodeJS.ProcessEnv = { ...env };
    const entries = Object.entries(out);
    for (const knob of knobs) {
        for (const [key, value] of entries) {
            if (value === undefined || value.length === 0) continue;
            if (!key.startsWith(knob + "_")) continue;
            // A bare knob can prefix another bare knob (_EFFORT prefixes
            // _EFFORT_FALLBACK): a key that IS a known knob is never a suffixed
            // override, whatever the alias is named.
            if (knobs.includes(key)) continue;
            if (key.slice(knob.length + 1).toLowerCase() !== folded) continue;
            out[knob] = value;
            break;
        }
    }
    return out;
};
