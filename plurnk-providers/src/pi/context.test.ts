import assert from "node:assert/strict";
import test from "node:test";
import { lookupPiBuiltinCompat, parseRoutedModelId, toPiContext } from "./context.ts";

test("{§provider-sdk-boundary} parseRoutedModelId decomposes router suffixes and vendor prefixes deterministically", () => {
    assert.deepEqual(parseRoutedModelId("deepseek-ai/DeepSeek-V4.1-Flash:deepinfra"), {
        baseId: "deepseek-ai/DeepSeek-V4.1-Flash",
        vendor: "deepseek-ai",
        leaf: "deepseek-v4.1-flash",
        routeHint: "deepinfra",
    });
    assert.deepEqual(parseRoutedModelId("thinkingmachines/deepseek-r1@together"), {
        baseId: "thinkingmachines/deepseek-r1",
        vendor: "thinkingmachines",
        leaf: "deepseek-r1",
        routeHint: "together",
    });
    assert.deepEqual(parseRoutedModelId("@cf/zai-org/glm-5.3-flash"), {
        baseId: "@cf/zai-org/glm-5.3-flash",
        vendor: "zai-org",
        leaf: "glm-5.3-flash",
        routeHint: undefined,
    });
    assert.deepEqual(parseRoutedModelId("accounts/fireworks/models/deepseek-v4-pro"), {
        baseId: "accounts/fireworks/models/deepseek-v4-pro",
        vendor: undefined,
        leaf: "deepseek-v4-pro",
        routeHint: undefined,
    });
});

test("{§provider-sdk-boundary} lookupPiBuiltinCompat and toPiContext preserve DeepSeek, Moonshot/Kimi, and Z.ai reasoning_content compat across custom proxies (#1856)", async () => {
    assert.deepEqual(await lookupPiBuiltinCompat("hlb", "deepseek-ai/DeepSeek-V4.1-Flash:deepinfra"), {
        requiresReasoningContentOnAssistantMessages: true,
    });
    assert.deepEqual(await lookupPiBuiltinCompat("openai", "deepseek-ai/DeepSeek-V4.1-Flash"), {
        requiresReasoningContentOnAssistantMessages: true,
    });
    assert.deepEqual(await lookupPiBuiltinCompat("proxy", "thinkingmachines/deepseek-r1@together"), {
        requiresReasoningContentOnAssistantMessages: true,
    });
    assert.deepEqual(await lookupPiBuiltinCompat("hlb", "moonshotai/Kimi-K2.5"), {
        requiresReasoningContentOnAssistantMessages: true,
    });
    assert.deepEqual(await lookupPiBuiltinCompat("moonshotai", "kimi-k2.6"), {
        requiresReasoningContentOnAssistantMessages: true,
    });
    assert.deepEqual(await lookupPiBuiltinCompat("hlb", "zai-org/GLM-5.3-Flash:zai-org"), {
        requiresReasoningContentOnAssistantMessages: true,
        zaiToolStream: true,
    });
    assert.deepEqual(await lookupPiBuiltinCompat("hlb", "zai-org/GLM-5.3-Flash"), {
        requiresReasoningContentOnAssistantMessages: true,
        zaiToolStream: true,
    });
    assert.deepEqual(await lookupPiBuiltinCompat("hlb", "zai-org/GLM-5.3-Flash:deepinfra"), {
        requiresReasoningContentOnAssistantMessages: true,
    });
    assert.deepEqual(await lookupPiBuiltinCompat("deepinfra", "zai-org/GLM-5.3-Flash"), {
        requiresReasoningContentOnAssistantMessages: true,
    });
    assert.deepEqual(await lookupPiBuiltinCompat("openai", "gpt-5.4"), {});

    const ctx = toPiContext(
        [
            { role: "user", content: "Check files" },
            {
                role: "assistant",
                content: "",
                replay: {
                    api: "openai-completions",
                    provider: "moonshotai",
                    model: "kimi-k2.6",
                    thinking: [{ thinking: "Need to inspect package.json.", thinkingSignature: "reasoning" }],
                },
                toolCalls: [{ id: "c1", name: "mcp", arguments: { tool: "read" } }],
            },
            { role: "tool", toolCallId: "c1", toolName: "mcp", content: "{}" },
        ],
        { api: "openai-completions", provider: "moonshotai", id: "kimi-k2.6" },
        "emission",
    );
    const assistantMsg = ctx.messages.find((m) => m.role === "assistant");
    assert.ok(assistantMsg && assistantMsg.role === "assistant");
    const thinkingBlock = assistantMsg.content.find((b) => b.type === "thinking");
    assert.deepEqual(thinkingBlock, {
        type: "thinking",
        thinking: "Need to inspect package.json.",
        thinkingSignature: "reasoning_content",
    });
});
