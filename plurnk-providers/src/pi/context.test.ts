import assert from "node:assert/strict";
import test from "node:test";
import { lookupPiBuiltinCompat, parseRoutedModelId } from "./context.ts";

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

test("{§provider-sdk-boundary} lookupPiBuiltinCompat preserves DeepSeek and Z.ai compat across custom openai-compatible proxies", async () => {
    assert.deepEqual(await lookupPiBuiltinCompat("hlb", "deepseek-ai/DeepSeek-V4.1-Flash:deepinfra"), {
        requiresReasoningContentOnAssistantMessages: true,
    });
    assert.deepEqual(await lookupPiBuiltinCompat("openai", "deepseek-ai/DeepSeek-V4.1-Flash"), {
        requiresReasoningContentOnAssistantMessages: true,
    });
    assert.deepEqual(await lookupPiBuiltinCompat("proxy", "thinkingmachines/deepseek-r1@together"), {
        requiresReasoningContentOnAssistantMessages: true,
    });
    assert.deepEqual(await lookupPiBuiltinCompat("hlb", "zai-org/GLM-5.3-Flash:zai-org"), {
        zaiToolStream: true,
    });
    assert.deepEqual(await lookupPiBuiltinCompat("hlb", "zai-org/GLM-5.3-Flash"), {
        zaiToolStream: true,
    });
    assert.deepEqual(await lookupPiBuiltinCompat("hlb", "zai-org/GLM-5.3-Flash:deepinfra"), {});
    assert.deepEqual(await lookupPiBuiltinCompat("openai", "gpt-5.4"), {});
});
