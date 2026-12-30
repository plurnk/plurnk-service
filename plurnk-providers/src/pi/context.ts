// {§provider-sdk-boundary} {§provider-request-authority} Transcript context normalization and wire source grouping.

import type {
    Context,
    ImageContent,
    TextContent,
    ThinkingContent,
    ToolCall,
    TranscriptContext,
} from "@earendil-works/pi-ai";
import { normalizeContext } from "@earendil-works/pi-ai/utils/transcript";
import { MCP_WIRE_TOOL, isRecord } from "@plurnk/plurnk-contracts";
import {
    lookupCanonicalModel,
    lookupProvider,
    parseRoutedModelId,
    resolveModel,
} from "@plurnk/plurnk-models";
import type { ChatContentPart, ChatMessage, ProviderModel } from "../types.ts";
import {
    BEDROCK_IMAGE_MEDIA_TYPES,
    BEDROCK_MEDIA_SENTINEL_PREFIX,
    BEDROCK_MEDIA_SENTINEL_SUFFIX,
    type BedrockMediaSlot,
} from "./media.ts";

export { parseRoutedModelId };

const PI_BUILTIN_PROVIDER_ALIASES: Readonly<Record<string, string>> = {
    "alibaba": "qwen-token-plan",
    "alibaba-cn": "qwen-token-plan-cn",
    "deepseek-ai": "deepseek",
    "fireworks-ai": "fireworks",
    "kimi": "kimi-coding",
    "kimi-code-plan-cn": "kimi-coding",
    "kimi-code-plan-global": "kimi-coding",
    "moonshot": "moonshotai",
    "moonshotai-cn": "moonshotai",
    "qwen": "qwen-token-plan",
    "togetherai": "together",
    "z-ai": "zai",
    "zai-coding-cn": "zai",
    "zai-coding-plan": "zai",
    "zai-org": "zai",
};

const ZAI_IDS = new Set(["zai", "z-ai", "zai-org", "zai-coding-plan", "zai-coding-cn"]);
const DEEPSEEK_IDS = new Set(["deepseek", "deepseek-ai"]);
const MOONSHOT_IDS = new Set([
    "moonshotai",
    "moonshotai-cn",
    "moonshot",
    "kimi",
    "kimi-coding",
    "kimi-code-plan-global",
    "kimi-code-plan-cn",
]);

const BUILTIN_PROVIDER_SLUG = /^[a-z0-9-]+$/u;
const builtinModelsCache = new Map<string, Promise<Readonly<Record<string, unknown>> | null>>();

const loadPiBuiltinModels = (providerSlug: string): Promise<Readonly<Record<string, unknown>> | null> => {
    if (!BUILTIN_PROVIDER_SLUG.test(providerSlug)) return Promise.resolve(null);
    let cached = builtinModelsCache.get(providerSlug);
    if (cached === undefined) {
        const specifier = `@earendil-works/pi-ai/providers/${providerSlug}.models`;
        cached = import(specifier).then((mod: unknown) => {
            if (!isRecord(mod)) return null;
            for (const [exportName, value] of Object.entries(mod)) {
                if (
                    exportName.endsWith("_MODELS")
                    && !exportName.endsWith("_IMAGE_MODELS")
                    && !exportName.endsWith("_CLASSIFIER_MODELS")
                    && isRecord(value)
                ) {
                    return value;
                }
            }
            return null;
        }).catch(() => null);
        builtinModelsCache.set(providerSlug, cached);
    }
    return cached;
};

type PiBuiltinCompat = Pick<
    NonNullable<ProviderModel["compat"]>,
    "requiresReasoningContentOnAssistantMessages" | "zaiToolStream"
>;

const findBuiltinEntry = (
    models: Readonly<Record<string, unknown>>,
    keysLower: ReadonlySet<string>,
    exactId: string,
): Readonly<Record<string, unknown>> | undefined => {
    const direct = models[exactId];
    if (isRecord(direct) && typeof direct.id === "string" && direct.id === exactId) {
        return direct;
    }
    for (const candidate of Object.values(models)) {
        if (isRecord(candidate) && typeof candidate.id === "string" && keysLower.has(candidate.id.toLowerCase())) {
            return candidate;
        }
    }
    return undefined;
};

export const lookupPiBuiltinCompat = async (
    providerId: string,
    modelId: string,
): Promise<PiBuiltinCompat> => {
    const normalizedProvider = providerId.trim().toLowerCase();
    const { baseId, vendor, leaf, routeHint } = parseRoutedModelId(modelId);
    const allowZaiToolStream =
        ZAI_IDS.has(normalizedProvider)
        || (routeHint === undefined && lookupProvider(normalizedProvider) === null)
        || (routeHint !== undefined && ZAI_IDS.has(routeHint));

    const candidateProviders: string[] = [];
    const pushProvider = (rawSlug: string | undefined): void => {
        if (rawSlug === undefined || rawSlug.length === 0) return;
        const slug = PI_BUILTIN_PROVIDER_ALIASES[rawSlug] ?? rawSlug;
        if (slug === "zai" && !allowZaiToolStream) return;
        if (!candidateProviders.includes(slug)) candidateProviders.push(slug);
    };
    pushProvider(normalizedProvider);
    pushProvider(routeHint);
    pushProvider(vendor);
    for (const fallback of ["deepseek", "moonshotai", "kimi-coding", "zai", "qwen-token-plan", "together", "openrouter"]) {
        pushProvider(fallback);
    }

    const keysLower = new Set<string>([
        modelId.trim().toLowerCase(),
        baseId.toLowerCase(),
        `~${baseId.toLowerCase()}`,
        leaf,
    ]);

    let requiresReasoningContentOnAssistantMessages: boolean | undefined;
    let zaiToolStream: boolean | undefined;

    for (const slug of candidateProviders) {
        const models = await loadPiBuiltinModels(slug);
        if (models === null) continue;
        const entry = findBuiltinEntry(models, keysLower, modelId);
        const compat = isRecord(entry?.compat) ? entry.compat : undefined;
        if (
            requiresReasoningContentOnAssistantMessages === undefined
            && typeof compat?.requiresReasoningContentOnAssistantMessages === "boolean"
        ) {
            requiresReasoningContentOnAssistantMessages = compat.requiresReasoningContentOnAssistantMessages;
        }
        if (allowZaiToolStream && zaiToolStream === undefined && typeof compat?.zaiToolStream === "boolean") {
            zaiToolStream = compat.zaiToolStream;
        }
        if (
            requiresReasoningContentOnAssistantMessages !== undefined
            && (!allowZaiToolStream || zaiToolStream !== undefined)
        ) {
            break;
        }
    }

    if (requiresReasoningContentOnAssistantMessages === undefined) {
        const catalogInfo =
            resolveModel(normalizedProvider, baseId)?.info
            ?? lookupCanonicalModel(baseId);
        const catalogRequiresReasoningContent =
            typeof catalogInfo?.interleaved === "object"
            && catalogInfo.interleaved.field === "reasoning_content";
        const isReasoningContentFamily =
            DEEPSEEK_IDS.has(normalizedProvider)
            || MOONSHOT_IDS.has(normalizedProvider)
            || ZAI_IDS.has(normalizedProvider)
            || (vendor !== undefined && (DEEPSEEK_IDS.has(vendor) || MOONSHOT_IDS.has(vendor) || ZAI_IDS.has(vendor)))
            || (routeHint !== undefined && (DEEPSEEK_IDS.has(routeHint) || MOONSHOT_IDS.has(routeHint) || ZAI_IDS.has(routeHint)))
            || leaf.startsWith("deepseek-")
            || leaf.startsWith("kimi-")
            || leaf.startsWith("glm-");
        if (catalogRequiresReasoningContent || (isReasoningContentFamily && catalogInfo?.reasoning !== false)) {
            requiresReasoningContentOnAssistantMessages = true;
        }
    }

    return {
        ...(requiresReasoningContentOnAssistantMessages === undefined
            ? {}
            : { requiresReasoningContentOnAssistantMessages }),
        ...(zaiToolStream === undefined ? {} : { zaiToolStream }),
    };
};

const toJsonValue = (value: unknown): ToolCall["arguments"][string] => {
    if (value === null || typeof value === "string" || typeof value === "boolean") return value;
    if (typeof value === "number") return Number.isFinite(value) ? value : null;
    if (Array.isArray(value)) return value.map((item) => toJsonValue(item));
    if (isRecord(value)) return toJsonObject(value);
    return null;
};

const toJsonObject = (record: Readonly<Record<string, unknown>>): ToolCall["arguments"] => {
    const out: ToolCall["arguments"] = {};
    for (const [key, val] of Object.entries(record)) {
        if (val !== undefined) out[key] = toJsonValue(val);
    }
    return out;
};

export const toPiContext = (
    messages: readonly ChatMessage[],
    effectiveModel: Pick<ProviderModel, "api" | "provider" | "id">,
    callKind: "emission" | "bare",
    bedrockMediaSlots?: BedrockMediaSlot[],
): TranscriptContext => {
    const toPiPart = (part: ChatContentPart): TextContent | ImageContent => {
        if (part.type === "text") return { type: "text", text: part.text };
        const mediaType = part.mediaType.split(";")[0]?.trim().toLowerCase() ?? part.mediaType;
        if (effectiveModel.api === "bedrock-converse-stream"
            && bedrockMediaSlots !== undefined
            && !BEDROCK_IMAGE_MEDIA_TYPES.has(mediaType)) {
            const slotIndex = bedrockMediaSlots.length;
            bedrockMediaSlots.push({ mediaType, data: part.data });
            return {
                type: "text",
                text: `${BEDROCK_MEDIA_SENTINEL_PREFIX}${slotIndex}${BEDROCK_MEDIA_SENTINEL_SUFFIX}`,
            };
        }
        return {
            type: "image",
            data: Buffer.from(part.data).toString("base64"),
            mimeType: mediaType,
        };
    };
    const systemParts: string[] = [];
    const contextMessages: Context["messages"] = [];
    let leadingSystem = true;
    const targetCatalogInfo = effectiveModel.api === "openai-completions"
        ? (resolveModel(effectiveModel.provider, effectiveModel.id)?.info ?? lookupCanonicalModel(effectiveModel.id))
        : null;
    const prefersReasoningContentField =
        typeof targetCatalogInfo?.interleaved === "object"
        && targetCatalogInfo.interleaved.field === "reasoning_content";
    const zeroUsage = {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    };
    for (const message of messages) {
        if (leadingSystem && message.role === "system") {
            systemParts.push(typeof message.content === "string"
                ? message.content
                : message.content.map((part) => part.type === "text" ? part.text : "").join(""));
            continue;
        }
        leadingSystem = false;
        if (message.role === "assistant") {
            const replay = message.replay;
            const api = replay?.api ?? effectiveModel.api;
            const provider = replay?.provider ?? effectiveModel.provider;
            const model = replay?.model ?? effectiveModel.id;
            const sameTargetModel =
                api === effectiveModel.api
                && provider === effectiveModel.provider
                && model === effectiveModel.id;
            const thinkingBlocks: ThinkingContent[] = (replay?.thinking ?? []).map((tb) => {
                const sig = sameTargetModel
                    && prefersReasoningContentField
                    && (tb.thinkingSignature === undefined || tb.thinkingSignature === "reasoning" || tb.thinkingSignature === "reasoning_text")
                    ? "reasoning_content"
                    : tb.thinkingSignature;
                return {
                    type: "thinking",
                    thinking: tb.thinking,
                    ...(sig !== undefined ? { thinkingSignature: sig } : {}),
                    ...(tb.redacted === true ? { redacted: true } : {}),
                };
            });
            if (message.toolCalls && message.toolCalls.length > 0) {
                const toolBlocks: ToolCall[] = message.toolCalls.map((tc) => ({
                    type: "toolCall",
                    id: tc.id,
                    name: tc.name,
                    arguments: toJsonObject(tc.arguments),
                    ...(tc.thoughtSignature !== undefined ? { thoughtSignature: tc.thoughtSignature } : {}),
                }));
                const textBlocks: TextContent[] = replay?.textSignature !== undefined
                    ? [{ type: "text", text: "", textSignature: replay.textSignature }]
                    : [];
                contextMessages.push({
                    role: "assistant",
                    content: [...thinkingBlocks, ...textBlocks, ...toolBlocks],
                    api,
                    provider,
                    model,
                    usage: zeroUsage,
                    stopReason: "toolUse",
                    timestamp: 0,
                });
                continue;
            }
            const text = typeof message.content === "string"
                ? message.content
                : message.content.map((part) => part.type === "text" ? part.text : "").join("");
            const textBlocks: TextContent[] = text.length > 0 || replay?.textSignature !== undefined || thinkingBlocks.length === 0
                ? [{
                    type: "text",
                    text,
                    ...(replay?.textSignature !== undefined ? { textSignature: replay.textSignature } : {}),
                }]
                : [];
            contextMessages.push({
                role: "assistant",
                content: [...thinkingBlocks, ...textBlocks],
                api,
                provider,
                model,
                usage: zeroUsage,
                stopReason: "stop",
                timestamp: 0,
            });
            continue;
        }
        if (message.role === "tool") {
            const content: (TextContent | ImageContent)[] = typeof message.content === "string"
                ? [{ type: "text", text: message.content }]
                : message.content.map(toPiPart);
            contextMessages.push({
                role: "toolResult",
                toolCallId: message.toolCallId ?? "",
                toolName: message.toolName ?? "mcp",
                content,
                isError: message.isError ?? false,
                timestamp: 0,
            });
            continue;
        }
        const content: string | (TextContent | ImageContent)[] = typeof message.content === "string"
            ? message.content
            : message.content.map(toPiPart);
        contextMessages.push({
            role: "user",
            content,
            timestamp: 0,
        });
    }
    return normalizeContext({
        ...(systemParts.length > 0 ? { systemPrompt: systemParts.join("\n\n") } : {}),
        ...(callKind === "emission" ? { tools: [MCP_WIRE_TOOL] } : {}),
        messages: contextMessages,
    });
};

export const firstNonSystemMessageIndex = (messages: readonly ChatMessage[]): number => {
    for (let i = 0; i < messages.length; i += 1) {
        if (messages[i].role !== "system") return i;
    }
    return messages.length;
};

export const hasWireContent = (message: ChatMessage): boolean =>
    typeof message.content === "string"
        ? message.content.trim().length > 0
        : message.content.some((part) => part.type !== "text" || part.text.trim().length > 0);

export const hasEffectiveWireMessage = (message: ChatMessage, includeEmptyAssistant = false): boolean =>
    message.role === "tool"
    || (message.role === "assistant" && (includeEmptyAssistant || (message.toolCalls?.length ?? 0) > 0))
    || hasWireContent(message);

export interface CoalescedWireGroup {
    readonly role: "assistant" | "user";
    readonly sourceIndices: readonly number[];
}

export const groupCoalescedWireSourceRanges = (
    messages: readonly ChatMessage[],
    includeEmptyAssistant = false,
): CoalescedWireGroup[] => {
    const firstNonSystem = firstNonSystemMessageIndex(messages);
    const groups: Array<{ role: "assistant" | "user"; sourceIndices: number[] }> = [];
    for (let i = firstNonSystem; i < messages.length; i += 1) {
        const msg = messages[i];
        if (!hasEffectiveWireMessage(msg, includeEmptyAssistant)) continue;
        if (msg.role === "assistant") {
            groups.push({ role: "assistant", sourceIndices: [i] });
        } else {
            const prev = groups.at(-1);
            if (prev?.role === "user") {
                prev.sourceIndices.push(i);
            } else {
                groups.push({ role: "user", sourceIndices: [i] });
            }
        }
    }
    return groups;
};

export const countWireParts = (parts: readonly ChatContentPart[], limit: number): number => {
    let count = 0;
    const end = Math.min(limit, parts.length);
    for (let i = 0; i < end; i += 1) {
        const part = parts[i];
        if (part.type !== "text" || part.text.trim().length > 0) count += 1;
    }
    return count;
};

export const sourceWireBlockCount = (message: ChatMessage): number => {
    if (message.role === "tool") return 1;
    if (typeof message.content === "string") return hasWireContent(message) ? 1 : 0;
    return countWireParts(message.content, message.content.length);
};
