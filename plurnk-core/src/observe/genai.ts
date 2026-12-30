// GenAI semantic-convention projection ({§observability-boundary}).
// The provider request span uses the OpenTelemetry GenAI conventions so
// standard vendor dashboards compose with Plurnk traces; custom
// attributes ride alongside and never replace the convention attributes.
import { AsyncLocalStorage } from "node:async_hooks";
import { SpanKind, type Span, type SpanOptions } from "@opentelemetry/api";
import { isRecord, type PlurnkStatement } from "@plurnk/plurnk-contracts";
import type { ProviderResponse } from "@plurnk/plurnk-providers";
import { aggregateProviderAccounting } from "@plurnk/plurnk-providers/accounting";
import {
    GEN_AI_CLIENT_OPERATION_DURATION,
    GEN_AI_CLIENT_TOKEN_USAGE,
    GEN_AI_OPERATION_DURATION_OPTIONS,
    GEN_AI_TOKEN_USAGE_OPTIONS,
    recordHistogram,
} from "./metrics.ts";

export const genAiRequestName = (model: string): string => `chat ${model}`;

export const genAiAgentSpanName = (agentName?: string | null): string =>
    typeof agentName === "string" && agentName.length > 0 ? `invoke_agent ${agentName}` : "invoke_agent";

export const genAiToolSpanName = (toolName: string): string => `execute_tool ${toolName}`;

export const genAiAgentAttributes = (args: {
    readonly workspaceId: number;
    readonly sessionName: string;
    readonly persona?: string | null;
}): Record<string, string> => ({
    "gen_ai.operation.name": "invoke_agent",
    "gen_ai.agent.id": `session://${args.sessionName}`,
    "gen_ai.agent.name":
        typeof args.persona === "string" && args.persona.length > 0 ? args.persona : args.sessionName,
    "gen_ai.conversation.id": `${args.workspaceId}#${args.sessionName}`,
});

const SAFE_TOOL_IDENTIFIER = /^[A-Za-z0-9_.-]+$/u;

export const genAiToolAttributes = (
    statement: PlurnkStatement,
    coordinate?: string,
): Record<string, string> => {
    let toolName: string;
    let toolType: "function" | "extension";
    if ("op" in statement && statement.op !== undefined) {
        toolName = statement.op;
        toolType = "function";
    } else if (
        statement.runtime === "sh" ||
        statement.runtime === "js" ||
        statement.runtime === "python3"
    ) {
        toolName = statement.runtime;
        toolType = "extension";
    } else {
        const leaf =
            statement.target?.kind === "local" && SAFE_TOOL_IDENTIFIER.test(statement.target.raw)
                ? statement.target.raw
                : null;
        toolName = leaf !== null ? `${statement.runtime}.${leaf}` : statement.runtime;
        toolType = statement.runtime === "plurnk" ? "function" : "extension";
    }
    return {
        "gen_ai.operation.name": "execute_tool",
        "gen_ai.tool.name": toolName,
        "gen_ai.tool.type": toolType,
        ...(coordinate !== undefined ? { "gen_ai.tool.call.id": coordinate } : {}),
    };
};

// Registry spellings differ from the models.dev route IDs ({§observability-boundary}).
const PROVIDER_NAMES: ReadonlyMap<string, string> = new Map([
    ["google", "gcp.gemini"],
    ["amazon-bedrock", "aws.bedrock"],
    ["moonshotai", "moonshot_ai"],
    ["moonshotai-cn", "moonshot_ai"],
    ["xai", "x_ai"],
    ["mistral", "mistral_ai"],
]);

const genAiProviderName = (provider: string): string => PROVIDER_NAMES.get(provider) ?? provider;

export const genAiRequestOptions = (
    provider: string,
    model: string,
): {
    readonly kind: typeof SpanKind.CLIENT;
    readonly attributes: Record<string, string>;
} => ({
    kind: SpanKind.CLIENT,
    attributes: {
        "gen_ai.operation.name": "chat",
        "gen_ai.provider.name": genAiProviderName(provider),
        "gen_ai.request.model": model,
    },
});

interface GenAiMetricContext {
    readonly operationName?: string;
    readonly providerName: string;
    readonly requestModel: string;
}

interface ActiveGenAiOperation {
    readonly operationName: string;
    readonly providerName: string;
    readonly requestModel: string;
    responseModel?: string;
}

const activeGenAiOperation = new AsyncLocalStorage<ActiveGenAiOperation>();

const errorTypeOf = (error: unknown): string => {
    const name = error instanceof Error ? error.constructor.name : typeof error;
    return name.length <= 300 ? name : name.slice(0, 300);
};

export const observeGenAiOperation = async <T>(
    options: SpanOptions | undefined,
    fn: () => Promise<T>,
): Promise<T> => {
    const attrs = options?.attributes;
    const operationName = isRecord(attrs) ? attrs["gen_ai.operation.name"] : undefined;
    const providerName = isRecord(attrs) ? attrs["gen_ai.provider.name"] : undefined;
    const requestModel = isRecord(attrs) ? attrs["gen_ai.request.model"] : undefined;
    if (
        typeof operationName !== "string" ||
        typeof providerName !== "string" ||
        typeof requestModel !== "string"
    ) {
        return fn();
    }
    const scope: ActiveGenAiOperation = {
        operationName,
        providerName,
        requestModel,
    };
    const startedAt = performance.now();
    try {
        const result = await activeGenAiOperation.run(scope, fn);
        const durationSeconds = Math.max(0, (performance.now() - startedAt) / 1000);
        recordHistogram(
            GEN_AI_CLIENT_OPERATION_DURATION,
            durationSeconds,
            {
                "gen_ai.operation.name": scope.operationName,
                "gen_ai.provider.name": scope.providerName,
                "gen_ai.request.model": scope.requestModel,
                ...(scope.responseModel !== undefined ? { "gen_ai.response.model": scope.responseModel } : {}),
            },
            GEN_AI_OPERATION_DURATION_OPTIONS,
        );
        return result;
    } catch (error) {
        const durationSeconds = Math.max(0, (performance.now() - startedAt) / 1000);
        recordHistogram(
            GEN_AI_CLIENT_OPERATION_DURATION,
            durationSeconds,
            {
                "gen_ai.operation.name": scope.operationName,
                "gen_ai.provider.name": scope.providerName,
                "gen_ai.request.model": scope.requestModel,
                ...(scope.responseModel !== undefined ? { "gen_ai.response.model": scope.responseModel } : {}),
                "error.type": errorTypeOf(error),
            },
            GEN_AI_OPERATION_DURATION_OPTIONS,
        );
        throw error;
    }
};

// Settle the response-side convention attributes and client token-usage histograms
// from the validated accounting: token quantities, response model, and finish reason
// only — never prompts, bodies, or reasoning content ({§observability-boundary}).
export const settleGenAiResponse = (
    span: Span,
    response: ProviderResponse,
    metricContext?: GenAiMetricContext,
): void => {
    const { usage } = aggregateProviderAccounting(response.accounting);
    if (usage?.inputTokens !== undefined) {
        span.setAttribute("gen_ai.usage.input_tokens", usage.inputTokens);
    }
    if (usage?.outputTokens !== undefined) {
        span.setAttribute("gen_ai.usage.output_tokens", usage.outputTokens);
    }
    if (usage?.inputTokenDetails?.cacheReadTokens !== undefined) {
        span.setAttribute("gen_ai.usage.cache_read.input_tokens", usage.inputTokenDetails.cacheReadTokens);
    }
    if (usage?.inputTokenDetails?.cacheWriteTokens !== undefined) {
        span.setAttribute("gen_ai.usage.cache_creation.input_tokens", usage.inputTokenDetails.cacheWriteTokens);
    }
    if (usage?.outputTokenDetails?.reasoningTokens !== undefined) {
        span.setAttribute("gen_ai.usage.reasoning.output_tokens", usage.outputTokenDetails.reasoningTokens);
    }
    const responseModel =
        typeof response.assistant.model === "string" && response.assistant.model.length > 0
            ? response.assistant.model
            : undefined;
    if (responseModel !== undefined) {
        span.setAttribute("gen_ai.response.model", responseModel);
    }
    const finish = response.assistant.finishReason;
    if (finish !== null && finish !== undefined) {
        span.setAttribute("gen_ai.response.finish_reasons", [finish]);
    }
    const activeScope = activeGenAiOperation.getStore();
    if (activeScope !== undefined && responseModel !== undefined) {
        activeScope.responseModel = responseModel;
    }
    const effectiveContext =
        activeScope ??
        (metricContext !== undefined
            ? {
                  operationName: metricContext.operationName ?? "chat",
                  providerName: metricContext.providerName,
                  requestModel: metricContext.requestModel,
              }
            : undefined);
    if (effectiveContext !== undefined) {
        const baseAttrs: Record<string, string> = {
            "gen_ai.operation.name": effectiveContext.operationName,
            "gen_ai.provider.name": effectiveContext.providerName,
            "gen_ai.request.model": effectiveContext.requestModel,
            ...(responseModel !== undefined ? { "gen_ai.response.model": responseModel } : {}),
        };
        if (usage?.inputTokens !== undefined) {
            recordHistogram(
                GEN_AI_CLIENT_TOKEN_USAGE,
                usage.inputTokens,
                { ...baseAttrs, "gen_ai.token.type": "input" },
                GEN_AI_TOKEN_USAGE_OPTIONS,
            );
        }
        if (usage?.outputTokens !== undefined) {
            recordHistogram(
                GEN_AI_CLIENT_TOKEN_USAGE,
                usage.outputTokens,
                { ...baseAttrs, "gen_ai.token.type": "output" },
                GEN_AI_TOKEN_USAGE_OPTIONS,
            );
        }
    }
};
