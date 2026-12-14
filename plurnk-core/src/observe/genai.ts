// GenAI semantic-convention projection ({§observability-boundary}).
// The provider request span uses the OpenTelemetry GenAI conventions so
// standard vendor dashboards compose with Plurnk traces; custom
// attributes ride alongside and never replace the convention attributes.
import { SpanKind, type Span } from "@opentelemetry/api";
import type { PlurnkStatement } from "@plurnk/plurnk-contracts";
import type { ProviderResponse } from "@plurnk/plurnk-providers";
import { aggregateProviderAccounting } from "@plurnk/plurnk-providers/accounting";

export const genAiRequestName = (model: string): string => `chat ${model}`;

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
        "gen_ai.provider.name": PROVIDER_NAMES.get(provider) ?? provider,
        "gen_ai.request.model": model,
    },
});

// Settle the response-side convention attributes from the validated
// accounting: token quantities and the finish reason only — never prompts,
// bodies, or reasoning content ({§observability-boundary}).
export const settleGenAiResponse = (span: Span, response: ProviderResponse): void => {
    const { usage } = aggregateProviderAccounting(response.accounting);
    if (usage?.inputTokens !== undefined) {
        span.setAttribute("gen_ai.usage.input_tokens", usage.inputTokens);
    }
    if (usage?.outputTokens !== undefined) {
        span.setAttribute("gen_ai.usage.output_tokens", usage.outputTokens);
    }
    const finish = response.assistant.finishReason;
    if (finish !== null && finish !== undefined) {
        span.setAttribute("gen_ai.response.finish_reasons", [finish]);
    }
};
