// {§provider-failure-normalization} {§provider-sdk-boundary} Assistant message extraction, stop-reason normalization,
// chunk forensics, usage reconciliation, and failure evidence attachment (#1305, #1313).

import type { AssistantMessage } from "@earendil-works/pi-ai";
import { isRecord, isSafeInteger } from "@plurnk/plurnk-contracts";
import { ProviderHttpError, ProviderRetryError } from "./errors.ts";
import type {
    AssistantThinkingBlock,
    ProviderAttemptFinishReason,
    ProviderChargeEvidence,
    ProviderToolCall,
    ProviderUsage,
    TokenLogprob,
} from "./types.ts";
import { UsageDetailError, normalizeUsage } from "./usage.ts";

const ProviderFailureTransportSymbol = Symbol("plurnk.provider.failureTransport");

export interface FailureEvidence {
    readonly status?: number;
    readonly usage?: ProviderUsage;
    readonly chargeEvidence: ProviderChargeEvidence;
    readonly content: string;
    readonly reasoning: string;
    readonly error: { readonly name: string; readonly message: string };
    readonly rawBody?: unknown;
    readonly outputObserved?: boolean;
}

export const serializeError = (error: unknown): { readonly name: string; readonly message: string } =>
    error instanceof Error
        ? { name: error.name, message: error.message }
        : { name: "Error", message: String(error) };

// {§provider-failure-normalization} (#971) — evidence is keyed by the failure object, so the object
// must be this request's own. A caller's abort reason is shared by every request on that signal (or
// may not be an object), so it is wrapped per request before anything is keyed on it.
export const abortFailure = (signal: AbortSignal): Error => {
    const reason: unknown = signal.reason;
    if (reason instanceof Error) {
        const copy = new Error(reason.message, { cause: reason });
        copy.name = reason.name;
        return copy;
    }
    return new DOMException(
        typeof reason === "string" && reason.length > 0 ? reason : "The operation was aborted.",
        "AbortError",
    );
};

export const attachFailureEvidence = (error: unknown, evidence: FailureEvidence): void => {
    if ((typeof error === "object" && error !== null) || typeof error === "function") {
        Object.defineProperty(error, ProviderFailureTransportSymbol, {
            value: evidence,
            enumerable: false,
            configurable: true,
        });
    }
};

export const readFailureEvidence = (error: unknown): FailureEvidence => {
    if ((typeof error === "object" && error !== null) || typeof error === "function") {
        const attached = (error as { [ProviderFailureTransportSymbol]?: FailureEvidence })[ProviderFailureTransportSymbol];
        if (attached !== undefined) return attached;
    }
    if (error instanceof ProviderHttpError) {
        return {
            status: error.statusCode,
            chargeEvidence: { response: { headers: error.responseHeaders } },
            content: "",
            reasoning: "",
            error: serializeError(error),
            ...(error.responseBody !== undefined ? { rawBody: error.responseBody } : {}),
        };
    }
    if (error instanceof ProviderRetryError && error.errors.length > 0) {
        return readFailureEvidence(error.errors.at(-1));
    }
    return {
        chargeEvidence: { response: {} },
        content: "",
        reasoning: "",
        error: serializeError(error),
    };
};

const RESOURCE_INTERRUPTED_FINISH_REASONS: ReadonlySet<string> = new Set([
    "preempted",
    "insufficient_system_resource",
    "model_overloaded",
    "server_overloaded",
]);

const RETRYABLE_MALFORMED_FINISH_REASONS: ReadonlySet<string> = new Set([
    "MALFORMED_RESPONSE",
    "MALFORMED_FUNCTION_CALL",
    "UNEXPECTED_TOOL_CALL",
    "schema_enforcement_failed",
]);

export const isRetryableMalformedFinishReason = (rawFinishReason: string | undefined): boolean => {
    if (rawFinishReason === undefined || rawFinishReason.length === 0) return false;
    if (RETRYABLE_MALFORMED_FINISH_REASONS.has(rawFinishReason)) return true;
    const dot = rawFinishReason.indexOf(".");
    return dot > 0 && dot < rawFinishReason.length - 1
        && RETRYABLE_MALFORMED_FINISH_REASONS.has(rawFinishReason.slice(dot + 1));
};

const classifyRawFinishToken = (token: string): Exclude<ProviderAttemptFinishReason, null> => {
    if (RESOURCE_INTERRUPTED_FINISH_REASONS.has(token)) return "resource_interrupted";
    switch (token) {
        case "stop":
        case "end_turn":
        case "stop_sequence":
        case "STOP":
        case "completed":
        case "complete":
            return "stop";
        case "length":
        case "max_tokens":
        case "MAX_TOKENS":
        case "incomplete":
        case "max_output_tokens":
            return "length";
        case "tool_calls":
        case "tool_use":
        case "function_call":
            return "tool_calls";
        case "content_filter":
        case "refusal":
        case "sensitive":
        case "safety":
        case "recitation":
        case "SAFETY":
        case "RECITATION":
        case "BLOCKLIST":
        case "PROHIBITED_CONTENT":
        case "IMAGE_PROHIBITED_CONTENT":
        case "IMAGE_RECITATION":
        case "MODEL_ARMOR":
        case "SPII":
        case "IMAGE_SAFETY":
        case "content_filtered":
        case "guardrail_intervened":
            return "content_filter";
        default:
            return "error";
    }
};

export const normalizeStopReason = (
    stopReason: AssistantMessage["stopReason"] | undefined,
    rawStopReason: string | undefined,
): { finishReason: ProviderAttemptFinishReason; rawFinishReason?: string } => {
    const raw = typeof rawStopReason === "string" && rawStopReason.length > 0 ? rawStopReason : undefined;
    if (raw !== undefined) {
        const dot = raw.indexOf(".");
        if (dot > 0 && dot < raw.length - 1) {
            const primaryClass = classifyRawFinishToken(raw.slice(0, dot));
            const nativeClass = classifyRawFinishToken(raw.slice(dot + 1));
            if (
                nativeClass === "resource_interrupted"
                || nativeClass === "content_filter"
                || nativeClass === "error"
                || nativeClass === "length"
            ) {
                return { finishReason: nativeClass, rawFinishReason: raw };
            }
            if (nativeClass === "tool_calls" && primaryClass === "stop") {
                return { finishReason: "tool_calls", rawFinishReason: raw };
            }
            return { finishReason: primaryClass, rawFinishReason: raw };
        }
        return { finishReason: classifyRawFinishToken(raw), rawFinishReason: raw };
    }
    switch (stopReason) {
        case "stop":
            return { finishReason: "stop" };
        case "length":
            return { finishReason: "length" };
        case "toolUse":
            return { finishReason: "tool_calls" };
        case "error":
        case "aborted":
            return { finishReason: "error" };
        default:
            return { finishReason: null };
    }
};

const RAW_OPENAI_REASONING_FIELD_SIGNATURES: ReadonlySet<string> = new Set([
    "reasoning_content",
    "reasoning",
    "reasoning_text",
]);

export interface ExtractedAssistantMessage {
    readonly content: string;
    readonly reasoning: string;
    readonly reasoningProjected: boolean;
    readonly thinking: AssistantThinkingBlock[];
    readonly textSignature?: string;
    readonly toolCalls: ProviderToolCall[];
    readonly finishReason: ProviderAttemptFinishReason;
    readonly rawFinishReason: string | undefined;
}

export const extractFromAssistantMessage = (message: AssistantMessage | undefined): ExtractedAssistantMessage => {
    if (message === undefined) {
        return {
            content: "",
            reasoning: "",
            reasoningProjected: false,
            thinking: [] as AssistantThinkingBlock[],
            toolCalls: [] as ProviderToolCall[],
            finishReason: null as ProviderAttemptFinishReason,
            rawFinishReason: undefined as string | undefined,
        };
    }
    let content = "";
    let reasoning = "";
    let textSignature: string | undefined;
    const thinking: AssistantThinkingBlock[] = [];
    const toolCalls: ProviderToolCall[] = [];
    for (const block of message.content) {
        if (block.type === "text") {
            content += block.text;
            if (typeof block.textSignature === "string" && block.textSignature.length > 0) {
                textSignature = block.textSignature;
            }
        } else if (block.type === "thinking") {
            if (block.thinking.length > 0) {
                reasoning += block.thinking;
            } else if (typeof block.thinkingSignature === "string" && block.thinkingSignature.startsWith("[")) {
                try {
                    const details: unknown = JSON.parse(block.thinkingSignature);
                    if (Array.isArray(details)) {
                        for (const detail of details) {
                            if (!isRecord(detail)) continue;
                            if (typeof detail.text === "string") reasoning += detail.text;
                            else if (typeof detail.summary === "string") reasoning += detail.summary;
                        }
                    }
                } catch {
                    // signature is opaque
                }
            }
            const hasReplaySignature = typeof block.thinkingSignature === "string"
                && block.thinkingSignature.trim().length > 0
                && !RAW_OPENAI_REASONING_FIELD_SIGNATURES.has(block.thinkingSignature);
            if (block.redacted === true
                || hasReplaySignature
                || ((message.api === "google-generative-ai" || message.api === "google-vertex") && block.thinking.trim().length > 0)) {
                thinking.push({
                    thinking: block.thinking,
                    ...(hasReplaySignature ? { thinkingSignature: block.thinkingSignature } : {}),
                    ...(block.redacted === true ? { redacted: true } : {}),
                });
            }
        } else if (block.type === "toolCall") {
            toolCalls.push({
                index: toolCalls.length,
                id: block.id,
                type: "function",
                name: block.name,
                arguments: JSON.stringify(block.arguments),
                ...(typeof block.thoughtSignature === "string" && block.thoughtSignature.length > 0
                    ? { thoughtSignature: block.thoughtSignature }
                    : {}),
            });
        }
    }
    const normalized = normalizeStopReason(message.stopReason, message.rawStopReason);
    const replayTextSignature = textSignature !== undefined && (content.length === 0 || toolCalls.length === 0)
        ? textSignature
        : undefined;
    return {
        content,
        reasoning,
        reasoningProjected: reasoning.length > 0,
        thinking,
        ...(replayTextSignature === undefined ? {} : { textSignature: replayTextSignature }),
        toolCalls,
        finishReason: normalized.finishReason,
        rawFinishReason: normalized.rawFinishReason,
    };
};

const STANDARD_CHUNK_KEYS: ReadonlySet<string> = new Set([
    "id",
    "object",
    "created",
    "model",
    "choices",
    "usage",
    "charge",
    "system_fingerprint",
    "service_tier",
    "type",
    "index",
    "output_index",
    "content_index",
    "item_id",
    "item",
    "part",
    "sequence_number",
    "response",
    "delta",
    "message",
    "content_block",
    "candidates",
    "usageMetadata",
    "modelVersion",
    "responseId",
    "contentBlockStart",
    "contentBlockDelta",
    "contentBlockStop",
    "messageStart",
    "messageStop",
    "metadata",
    "amazon-bedrock-invocationMetrics",
]);

const STANDARD_DELTA_KEYS: ReadonlySet<string> = new Set([
    "role",
    "content",
    "reasoning_content",
    "reasoning",
    "reasoning_text",
    "reasoning_details",
    "tool_calls",
    "function_call",
    "audio",
]);

const extractLogprobs = (choice: Record<string, unknown>): TokenLogprob[] => {
    if (!isRecord(choice.logprobs) || !Array.isArray(choice.logprobs.content)) return [];
    const out: TokenLogprob[] = [];
    for (const item of choice.logprobs.content) {
        if (!isRecord(item) || typeof item.token !== "string" || typeof item.logprob !== "number") continue;
        const top = Array.isArray(item.top_logprobs)
            ? item.top_logprobs.flatMap((alt) =>
                isRecord(alt) && typeof alt.token === "string" && typeof alt.logprob === "number"
                    ? [{ token: alt.token, logprob: alt.logprob }]
                    : [])
            : undefined;
        out.push({
            token: item.token,
            logprob: item.logprob,
            ...(top !== undefined && top.length > 0 ? { top } : {}),
        });
    }
    return out;
};

export interface ChunkForensics {
    readonly id: string | undefined;
    readonly model: string | undefined;
    readonly rawUsage: Record<string, unknown> | undefined;
    readonly charge: unknown;
    readonly rawFinishReason: string | undefined;
    readonly logprobs: TokenLogprob[];
    readonly metadata: Record<string, unknown>;
    readonly channels: Record<string, string>;
}

export const collectChunkForensics = (rawChunks: readonly unknown[]): ChunkForensics => {
    let id: string | undefined;
    let model: string | undefined;
    let rawUsage: Record<string, unknown> | undefined;
    let charge: unknown;
    let rawFinishReason: string | undefined;
    let reasoningDeltaChunks = 0;
    let sawAnthropicUsage = false;
    const logprobs: TokenLogprob[] = [];
    const metadata: Record<string, unknown> = {};
    const channels: Record<string, string> = {};
    for (const chunk of rawChunks) {
        if (!isRecord(chunk)) continue;
        if (typeof chunk.id === "string" && chunk.id.length > 0) id = chunk.id;
        else if (typeof chunk.responseId === "string" && chunk.responseId.length > 0) id = chunk.responseId;
        else if (isRecord(chunk.message) && typeof chunk.message.id === "string") id = chunk.message.id;
        else if (isRecord(chunk.response) && typeof chunk.response.id === "string" && chunk.response.id.length > 0) id = chunk.response.id;
        if (typeof chunk.model === "string" && chunk.model.length > 0) model = chunk.model;
        else if (typeof chunk.modelVersion === "string" && chunk.modelVersion.length > 0) model = chunk.modelVersion;
        else if (isRecord(chunk.message) && typeof chunk.message.model === "string") model = chunk.message.model;
        else if (isRecord(chunk.response) && typeof chunk.response.model === "string" && chunk.response.model.length > 0) model = chunk.response.model;
        for (const [key, value] of Object.entries(chunk)) {
            if (!STANDARD_CHUNK_KEYS.has(key) && value !== undefined) {
                metadata[key] = value;
            }
        }
        if (chunk.charge !== undefined) {
            charge = chunk.charge;
        }
        if (isRecord(chunk.usage)) {
            if (chunk.type === "message_delta") sawAnthropicUsage = true;
            rawUsage = Object.assign(rawUsage ?? {}, chunk.usage);
        }
        if (isRecord(chunk.message) && isRecord(chunk.message.usage)) {
            if (chunk.type === "message_start") sawAnthropicUsage = true;
            rawUsage = Object.assign(rawUsage ?? {}, chunk.message.usage);
        }
        if (isRecord(chunk.response) && isRecord(chunk.response.usage)) {
            rawUsage = Object.assign(rawUsage ?? {}, chunk.response.usage);
        }
        if (isRecord(chunk.metadata) && isRecord(chunk.metadata.usage)) {
            const bu = chunk.metadata.usage;
            const uncached = isSafeInteger(bu.inputTokens) && bu.inputTokens >= 0 ? bu.inputTokens : undefined;
            const output = isSafeInteger(bu.outputTokens) && bu.outputTokens >= 0 ? bu.outputTokens : undefined;
            const cacheRead = isSafeInteger(bu.cacheReadInputTokens) && bu.cacheReadInputTokens >= 0 ? bu.cacheReadInputTokens : 0;
            const cacheWrite = isSafeInteger(bu.cacheWriteInputTokens) && bu.cacheWriteInputTokens >= 0 ? bu.cacheWriteInputTokens : 0;
            const totalInput = uncached === undefined ? undefined : uncached + cacheRead + cacheWrite;
            rawUsage = Object.assign(rawUsage ?? {}, {
                ...(totalInput === undefined
                    ? {}
                    : {
                        input_tokens: totalInput,
                        prompt_cache_miss_tokens: uncached,
                        cache_read_input_tokens: cacheRead,
                        cache_creation_input_tokens: cacheWrite,
                    }),
                ...(output === undefined ? {} : { output_tokens: output }),
                ...(totalInput !== undefined && output !== undefined ? { total_tokens: totalInput + output } : {}),
            });
        }
        if (isRecord(chunk.usageMetadata)) {
            const um = chunk.usageMetadata;
            const prompt = isSafeInteger(um.promptTokenCount) && um.promptTokenCount >= 0 ? um.promptTokenCount : undefined;
            const rawCandidates = isSafeInteger(um.candidatesTokenCount) && um.candidatesTokenCount >= 0 ? um.candidatesTokenCount : undefined;
            const candidates = rawCandidates ?? 0;
            const total = isSafeInteger(um.totalTokenCount) && um.totalTokenCount >= 0 ? um.totalTokenCount : undefined;
            const existingCached = isRecord(rawUsage?.prompt_tokens_details) ? rawUsage.prompt_tokens_details.cached_tokens : undefined;
            const existingThoughts = isRecord(rawUsage?.completion_tokens_details) ? rawUsage.completion_tokens_details.reasoning_tokens : undefined;
            const thoughts = um.thoughtsTokenCount === undefined
                ? (prompt !== undefined && rawCandidates !== undefined && total === prompt + candidates
                    ? (isSafeInteger(existingThoughts) && existingThoughts >= 0 ? existingThoughts : 0)
                    : undefined)
                : (isSafeInteger(um.thoughtsTokenCount) && um.thoughtsTokenCount >= 0 ? um.thoughtsTokenCount : undefined);
            const cached = um.cachedContentTokenCount === undefined
                ? (prompt !== undefined ? (isSafeInteger(existingCached) && existingCached >= 0 ? existingCached : 0) : undefined)
                : (isSafeInteger(um.cachedContentTokenCount) && um.cachedContentTokenCount >= 0 ? um.cachedContentTokenCount : undefined);
            if (prompt !== undefined || total !== undefined) {
                rawUsage = Object.assign(rawUsage ?? {}, {
                    ...(prompt === undefined ? {} : { prompt_tokens: prompt }),
                    ...(prompt !== undefined || thoughts !== undefined || rawCandidates !== undefined
                        ? { completion_tokens: candidates + (thoughts ?? 0) }
                        : {}),
                    ...(total === undefined ? {} : { total_tokens: total }),
                    ...(cached === undefined ? {} : { prompt_tokens_details: { cached_tokens: cached, cache_write_tokens: 0 } }),
                    ...(thoughts === undefined ? {} : { completion_tokens_details: { reasoning_tokens: thoughts } }),
                });
            }
        }
        if (isRecord(chunk.delta) && typeof chunk.delta.stop_reason === "string" && chunk.delta.stop_reason.length > 0) {
            rawFinishReason = chunk.delta.stop_reason;
        }
        if (typeof chunk.stopReason === "string" && chunk.stopReason.length > 0) {
            rawFinishReason = chunk.stopReason;
        }
        if (Array.isArray(chunk.candidates)) {
            for (const candidate of chunk.candidates) {
                if (isRecord(candidate) && typeof candidate.finishReason === "string" && candidate.finishReason.length > 0) {
                    rawFinishReason = candidate.finishReason;
                }
            }
        }
        if (Array.isArray(chunk.choices)) {
            for (const choice of chunk.choices) {
                if (!isRecord(choice)) continue;
                logprobs.push(...extractLogprobs(choice));
                if (typeof choice.finish_reason === "string" && choice.finish_reason.length > 0) {
                    rawFinishReason = choice.finish_reason;
                }
                if (isRecord(choice.delta)) {
                    if (
                        (typeof choice.delta.reasoning_content === "string" && choice.delta.reasoning_content.length > 0)
                        || (typeof choice.delta.reasoning === "string" && choice.delta.reasoning.length > 0)
                        || (typeof choice.delta.reasoning_text === "string" && choice.delta.reasoning_text.length > 0)
                    ) {
                        reasoningDeltaChunks += 1;
                    }
                    for (const [key, value] of Object.entries(choice.delta)) {
                        if (!STANDARD_DELTA_KEYS.has(key) && typeof value === "string" && value.length > 0) {
                            channels[key] = (channels[key] ?? "") + value;
                        }
                    }
                }
            }
        }
    }
    if (sawAnthropicUsage && rawUsage !== undefined) {
        const uncached = isSafeInteger(rawUsage.input_tokens) && rawUsage.input_tokens >= 0 ? rawUsage.input_tokens : undefined;
        const cacheRead = isSafeInteger(rawUsage.cache_read_input_tokens) && rawUsage.cache_read_input_tokens >= 0 ? rawUsage.cache_read_input_tokens : 0;
        const cacheWrite = isSafeInteger(rawUsage.cache_creation_input_tokens) && rawUsage.cache_creation_input_tokens >= 0 ? rawUsage.cache_creation_input_tokens : 0;
        if (uncached !== undefined) {
            rawUsage.input_tokens = uncached + cacheRead + cacheWrite;
            rawUsage.prompt_cache_miss_tokens = uncached;
            rawUsage.cache_read_input_tokens = cacheRead;
            rawUsage.cache_creation_input_tokens = cacheWrite;
        }
        if (isRecord(rawUsage.output_tokens_details)
            && isSafeInteger(rawUsage.output_tokens_details.thinking_tokens)
            && rawUsage.output_tokens_details.thinking_tokens >= 0) {
            rawUsage.output_tokens_details = {
                ...rawUsage.output_tokens_details,
                reasoning_tokens: rawUsage.output_tokens_details.thinking_tokens,
            };
        }
    }
    if (isRecord(metadata.timings)) {
        const timings = metadata.timings;
        const cacheN = isSafeInteger(timings.cache_n) && timings.cache_n >= 0 ? timings.cache_n : undefined;
        const cached = cacheN ?? 0;
        if (
            rawUsage === undefined
            && isSafeInteger(timings.prompt_n) && timings.prompt_n >= 0
            && isSafeInteger(timings.predicted_n) && timings.predicted_n >= 0
        ) {
            const promptTokens = cached + timings.prompt_n;
            const completionTokens = timings.predicted_n;
            rawUsage = {
                prompt_tokens: promptTokens,
                completion_tokens: completionTokens,
                total_tokens: promptTokens + completionTokens,
                prompt_tokens_details: {
                    cached_tokens: cached,
                    cache_write_tokens: 0,
                },
            };
        }
        if (rawUsage !== undefined) {
            if (isRecord(rawUsage.prompt_tokens_details)) {
                if (rawUsage.prompt_tokens_details.cache_write_tokens === undefined
                    || rawUsage.prompt_tokens_details.cached_tokens === undefined) {
                    rawUsage.prompt_tokens_details = {
                        ...rawUsage.prompt_tokens_details,
                        ...(rawUsage.prompt_tokens_details.cached_tokens === undefined
                            ? { cached_tokens: cached }
                            : {}),
                        ...(rawUsage.prompt_tokens_details.cache_write_tokens === undefined
                            ? { cache_write_tokens: 0 }
                            : {}),
                    };
                }
            } else if (rawUsage.input_tokens_details === undefined && rawUsage.cached_tokens === undefined) {
                rawUsage.prompt_tokens_details = {
                    cached_tokens: cached,
                    cache_write_tokens: 0,
                };
            }
            const completionTokens = isSafeInteger(rawUsage.completion_tokens)
                ? rawUsage.completion_tokens
                : isSafeInteger(rawUsage.output_tokens)
                    ? rawUsage.output_tokens
                    : undefined;
            const existingReasoning = (
                isRecord(rawUsage.completion_tokens_details)
                    ? rawUsage.completion_tokens_details.reasoning_tokens
                    : undefined
            )
                ?? (isRecord(rawUsage.output_tokens_details) ? rawUsage.output_tokens_details.reasoning_tokens : undefined)
                ?? rawUsage.reasoning_tokens;
            if (
                existingReasoning === undefined
                && completionTokens !== undefined
                && reasoningDeltaChunks <= completionTokens
            ) {
                rawUsage.completion_tokens_details = {
                    ...(isRecord(rawUsage.completion_tokens_details) ? rawUsage.completion_tokens_details : {}),
                    reasoning_tokens: reasoningDeltaChunks,
                };
            }
        }
    }
    return { id, model, rawUsage, charge, rawFinishReason, logprobs, metadata, channels };
};

export const toUsageFromPiMessage = (
    message: AssistantMessage | undefined,
    rawUsage: Record<string, unknown> | undefined,
): ProviderUsage | undefined => {
    const structuredThinkingApi = message !== undefined && (
        message.api === "anthropic-messages"
        || message.api === "bedrock-converse-stream"
        || message.api === "google-generative-ai"
        || message.api === "google-vertex"
    );
    const sdkUsage = (() => {
        if (message === undefined) return undefined;
        const { input, output, cacheRead, cacheWrite, totalTokens } = message.usage;
        const reasoning = (message.usage as { reasoning?: number }).reasoning;
        if (input === 0 && output === 0 && cacheRead === 0 && cacheWrite === 0 && totalTokens === 0) {
            return undefined;
        }
        const totalInput = input + cacheRead + cacheWrite;
        const knownReasoning = typeof reasoning === "number" && reasoning >= 0
            ? reasoning
            : structuredThinkingApi && message.content.every((block) => block.type !== "thinking")
                ? 0
                : undefined;
        return {
            inputTokens: totalInput,
            outputTokens: output,
            totalTokens: totalInput + output > 0 ? totalInput + output : totalTokens,
            inputTokenDetails: {
                noCacheTokens: input,
                cacheReadTokens: cacheRead,
                cacheWriteTokens: cacheWrite,
            },
            ...(knownReasoning === undefined
                ? {}
                : {
                    outputTokenDetails: {
                        textTokens: Math.max(0, output - knownReasoning),
                        reasoningTokens: knownReasoning,
                    },
                }),
        };
    })();
    if (rawUsage !== undefined) {
        try {
            const normalized = normalizeUsage(rawUsage, sdkUsage);
            if (normalized !== undefined) {
                if (!structuredThinkingApi || sdkUsage === undefined) return normalized;
                return {
                    ...normalized,
                    ...(normalized.inputTokenDetails === undefined && normalized.inputTokens === sdkUsage.inputTokens
                        ? { inputTokenDetails: sdkUsage.inputTokenDetails }
                        : {}),
                    ...(normalized.outputTokenDetails === undefined
                        && sdkUsage.outputTokenDetails !== undefined
                        && normalized.outputTokens === sdkUsage.outputTokens
                        ? { outputTokenDetails: sdkUsage.outputTokenDetails }
                        : {}),
                };
            }
        } catch (error) {
            if (error instanceof UsageDetailError) return error.usage;
            throw error;
        }
    }
    return sdkUsage;
};
