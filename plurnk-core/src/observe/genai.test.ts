import test from "node:test";
import assert from "node:assert/strict";
import { trace } from "@opentelemetry/api";
import { PlurnkParser } from "@plurnk/plurnk-parser";
import { Mock, type ProviderRequestAccounting } from "@plurnk/plurnk-providers";
import { genAiAgentAttributes, genAiToolAttributes, settleGenAiResponse } from "./genai.ts";

test("{§observability-boundary} telemetry publishes only complete request totals", async (t) => {
    const response = await new Mock({ contextWindow: 16_384, responses: [{
        assistant: { content: "answer", reasoning: null },
        usage: { inputTokens: 5, outputTokens: 3, totalTokens: 8 },
    }] }).generate({ messages: [] });
    const unknown: ProviderRequestAccounting = {
        provider: "mock", model: "mock", outcome: "error",
        cost: { kind: "unknown", reason: "no response" },
    };
    const partial: ProviderRequestAccounting = {
        ...unknown, usage: { inputTokens: 2, outputTokens: 1, totalTokens: 3 },
    };
    for (const [accounting, expected] of [
        [[unknown, ...response.accounting], [undefined, undefined]],
        [[partial, ...response.accounting], [7, 4]],
        [[unknown], [undefined, undefined]],
    ] as const) {
        const span = trace.getTracer("genai-accounting-fixture").startSpan("request");
        const setAttribute = t.mock.method(span, "setAttribute");
        settleGenAiResponse(span, { ...response, accounting });
        const attributes = new Map(setAttribute.mock.calls.map(({ arguments: [name, value] }) => [name, value]));
        assert.equal(attributes.get("gen_ai.usage.input_tokens"), expected[0]);
        assert.equal(attributes.get("gen_ai.usage.output_tokens"), expected[1]);
        assert.deepEqual(attributes.get("gen_ai.response.finish_reasons"), ["stop"]);
        span.end();
    }
});

test("{§observability-boundary} genAiAgentAttributes and genAiToolAttributes classify invoke_agent and execute_tool without leaking script paths or arguments", () => {
    assert.deepEqual(genAiAgentAttributes({ workspaceId: 7, sessionName: "alice" }), {
        "gen_ai.operation.name": "invoke_agent",
        "gen_ai.agent.id": "session://alice",
        "gen_ai.agent.name": "alice",
        "gen_ai.conversation.id": "7#alice",
    });
    assert.deepEqual(genAiAgentAttributes({ workspaceId: 7, sessionName: "alice", persona: "reviewer" }), {
        "gen_ai.operation.name": "invoke_agent",
        "gen_ai.agent.id": "session://alice",
        "gen_ai.agent.name": "reviewer",
        "gen_ai.conversation.id": "7#alice",
    });

    const parsed = PlurnkParser.parseStatements([
        'await plurnk.read({"path":"workspace:///secret/path.txt"});',
        'await sh.exec({"script":"cat /etc/passwd"});',
        'await js.exec({"script":"process.env.SECRET"});',
        'await python3.exec({"script":"print(1)"});',
        'await github.issue_read({"number":42});',
    ].join("\n\n"));
    const statements = parsed.items.flatMap((item) => (item.kind === "statement" ? [item.statement] : []));
    assert.equal(statements.length, 5);
    const [readStmt, shStmt, jsStmt, pyStmt, mcpStmt] = statements;
    assert.ok(readStmt && shStmt && jsStmt && pyStmt && mcpStmt);

    assert.deepEqual(genAiToolAttributes(readStmt, "1/2/1"), {
        "gen_ai.operation.name": "execute_tool",
        "gen_ai.tool.name": "read",
        "gen_ai.tool.type": "function",
        "gen_ai.tool.call.id": "1/2/1",
    });
    assert.deepEqual(genAiToolAttributes(shStmt, "1/2/2"), {
        "gen_ai.operation.name": "execute_tool",
        "gen_ai.tool.name": "sh",
        "gen_ai.tool.type": "extension",
        "gen_ai.tool.call.id": "1/2/2",
    });
    assert.deepEqual(genAiToolAttributes(jsStmt), {
        "gen_ai.operation.name": "execute_tool",
        "gen_ai.tool.name": "js",
        "gen_ai.tool.type": "extension",
    });
    assert.deepEqual(genAiToolAttributes(pyStmt), {
        "gen_ai.operation.name": "execute_tool",
        "gen_ai.tool.name": "python3",
        "gen_ai.tool.type": "extension",
    });
    assert.deepEqual(genAiToolAttributes(mcpStmt, "1/2/5"), {
        "gen_ai.operation.name": "execute_tool",
        "gen_ai.tool.name": "github.issue_read",
        "gen_ai.tool.type": "extension",
        "gen_ai.tool.call.id": "1/2/5",
    });
});
