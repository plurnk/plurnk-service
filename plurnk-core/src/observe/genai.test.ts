import test from "node:test";
import assert from "node:assert/strict";
import { metrics, trace, type Attributes, type Meter, type MeterProvider, type MetricOptions } from "@opentelemetry/api";
import { PlurnkParser } from "@plurnk/plurnk-parser";
import { Mock, ProviderError, type ProviderRequestAccounting } from "@plurnk/plurnk-providers";
import {
    genAiAgentAttributes,
    genAiAgentSpanName,
    genAiRequestName,
    genAiRequestOptions,
    genAiToolAttributes,
    genAiToolSpanName,
    settleGenAiResponse,
} from "./genai.ts";
import {
    GEN_AI_CLIENT_OPERATION_DURATION,
    GEN_AI_CLIENT_TOKEN_USAGE,
} from "./metrics.ts";
import { observed } from "./spans.ts";

interface RecordedHistogramPoint {
    readonly name: string;
    readonly value: number;
    readonly attributes: Attributes | undefined;
    readonly options: MetricOptions | undefined;
}

const withRecordingMeter = async <T>(fn: (points: RecordedHistogramPoint[]) => Promise<T>): Promise<T> => {
    const points: RecordedHistogramPoint[] = [];
    metrics.disable();
    const noop = () => ({ add(): void {}, record(): void {}, addCallback(): void {}, removeCallback(): void {} });
    const meter: Meter = {
        createGauge: () => noop(),
        createCounter: () => noop(),
        createUpDownCounter: () => noop(),
        createObservableGauge: () => noop(),
        createObservableCounter: () => noop(),
        createObservableUpDownCounter: () => noop(),
        addBatchObservableCallback(): void {},
        removeBatchObservableCallback(): void {},
        createHistogram: (name: string, options?: MetricOptions) => ({
            record(value: number, attributes?: Attributes): void {
                points.push({ name, value, attributes, options });
            },
        }),
    };
    const provider: MeterProvider = { getMeter: () => meter };
    metrics.setGlobalMeterProvider(provider);
    try {
        return await fn(points);
    } finally {
        metrics.disable();
    }
};

test("{§observability-boundary} telemetry publishes complete token totals, cache/reasoning breakdowns, and response model", async (t) => {
    const response = await new Mock({ contextWindow: 16_384, responses: [{
        assistant: { content: "answer", reasoning: null, model: "gpt-5.4-2026-12-01" },
        usage: {
            inputTokens: 5,
            outputTokens: 3,
            totalTokens: 8,
            inputTokenDetails: { noCacheTokens: 1, cacheReadTokens: 3, cacheWriteTokens: 1 },
            outputTokenDetails: { textTokens: 1, reasoningTokens: 2 },
        },
    }] }).generate({ messages: [] });
    const unknown: ProviderRequestAccounting = {
        provider: "mock", model: "mock", outcome: "error",
        cost: { kind: "unknown", reason: "no response" },
    };
    const partial: ProviderRequestAccounting = {
        ...unknown,
        usage: {
            inputTokens: 2,
            outputTokens: 1,
            totalTokens: 3,
            inputTokenDetails: { cacheReadTokens: 2, cacheWriteTokens: 0 },
            outputTokenDetails: { reasoningTokens: 1 },
        },
    };
    const partialWithoutDetails: ProviderRequestAccounting = {
        ...unknown,
        usage: { inputTokens: 2, outputTokens: 1, totalTokens: 3 },
    };
    for (const [accounting, expected] of [
        [[unknown, ...response.accounting], [undefined, undefined, undefined, undefined, undefined]],
        [[partial, ...response.accounting], [7, 4, 5, 1, 3]],
        [[partialWithoutDetails, ...response.accounting], [7, 4, undefined, undefined, undefined]],
        [[unknown], [undefined, undefined, undefined, undefined, undefined]],
    ] as const) {
        const span = trace.getTracer("genai-accounting-fixture").startSpan("request");
        const setAttribute = t.mock.method(span, "setAttribute");
        settleGenAiResponse(span, { ...response, accounting });
        const attributes = new Map(setAttribute.mock.calls.map(({ arguments: [name, value] }) => [name, value]));
        assert.equal(attributes.get("gen_ai.usage.input_tokens"), expected[0]);
        assert.equal(attributes.get("gen_ai.usage.output_tokens"), expected[1]);
        assert.equal(attributes.get("gen_ai.usage.cache_read.input_tokens"), expected[2]);
        assert.equal(attributes.get("gen_ai.usage.cache_creation.input_tokens"), expected[3]);
        assert.equal(attributes.get("gen_ai.usage.reasoning.output_tokens"), expected[4]);
        assert.equal(attributes.get("gen_ai.response.model"), "gpt-5.4-2026-12-01");
        assert.deepEqual(attributes.get("gen_ai.response.finish_reasons"), ["stop"]);
        span.end();
    }
});

test("{§observability-boundary} GenAI spans record gen_ai.client.token.usage ({token}) and gen_ai.client.operation.duration (s) across success and error completions", async () => {
    await withRecordingMeter(async (points) => {
        const okMock = new Mock({
            contextWindow: 16_384,
            responses: [{
                assistant: { content: "answer", reasoning: null, model: "gemini-3-pro-001" },
                usage: { inputTokens: 42, outputTokens: 17, totalTokens: 59 },
            }],
        });
        await observed(
            genAiRequestName("gemini-3-pro"),
            { model: "gemini-3-pro", attempt: 1 },
            async (span) => {
                const generated = await okMock.generate({ messages: [] });
                settleGenAiResponse(span, generated);
                return generated;
            },
            genAiRequestOptions("google", "gemini-3-pro"),
        );

        await assert.rejects(
            observed(
                genAiRequestName("claude-sonnet"),
                { model: "claude-sonnet", attempt: 1 },
                async () => {
                    throw new ProviderError("anthropic", "rate_limit", "upstream 429");
                },
                genAiRequestOptions("anthropic", "claude-sonnet"),
            ),
            /upstream 429/,
        );

        const tokenPoints = points.filter((p) => p.name === GEN_AI_CLIENT_TOKEN_USAGE);
        assert.equal(tokenPoints.length, 2);
        assert.equal(tokenPoints[0]?.options?.unit, "{token}");
        assert.deepEqual(
            tokenPoints.map(({ value, attributes }) => ({ value, attributes })),
            [
                {
                    value: 42,
                    attributes: {
                        "gen_ai.operation.name": "chat",
                        "gen_ai.provider.name": "gcp.gemini",
                        "gen_ai.request.model": "gemini-3-pro",
                        "gen_ai.response.model": "gemini-3-pro-001",
                        "gen_ai.token.type": "input",
                    },
                },
                {
                    value: 17,
                    attributes: {
                        "gen_ai.operation.name": "chat",
                        "gen_ai.provider.name": "gcp.gemini",
                        "gen_ai.request.model": "gemini-3-pro",
                        "gen_ai.response.model": "gemini-3-pro-001",
                        "gen_ai.token.type": "output",
                    },
                },
            ],
        );

        const durationPoints = points.filter((p) => p.name === GEN_AI_CLIENT_OPERATION_DURATION);
        assert.equal(durationPoints.length, 2);
        for (const dp of durationPoints) {
            assert.equal(dp.options?.unit, "s");
            assert.ok(Number.isFinite(dp.value) && dp.value >= 0);
        }
        assert.deepEqual(durationPoints[0]?.attributes, {
            "gen_ai.operation.name": "chat",
            "gen_ai.provider.name": "gcp.gemini",
            "gen_ai.request.model": "gemini-3-pro",
            "gen_ai.response.model": "gemini-3-pro-001",
        });
        assert.deepEqual(durationPoints[1]?.attributes, {
            "gen_ai.operation.name": "chat",
            "gen_ai.provider.name": "anthropic",
            "gen_ai.request.model": "claude-sonnet",
            "error.type": "ProviderError",
        });
    });
});

test("{§observability-boundary} genAiAgentAttributes, genAiToolAttributes, and span-name helpers format invoke_agent and execute_tool without leaking script paths or arguments", () => {
    const defaultAgent = genAiAgentAttributes({ workspaceId: 7, sessionName: "alice" });
    assert.deepEqual(defaultAgent, {
        "gen_ai.operation.name": "invoke_agent",
        "gen_ai.agent.id": "session://alice",
        "gen_ai.agent.name": "alice",
        "gen_ai.conversation.id": "7#alice",
    });
    assert.equal(genAiAgentSpanName(defaultAgent["gen_ai.agent.name"]), "invoke_agent alice");
    assert.equal(genAiAgentSpanName(undefined), "invoke_agent");

    const personaAgent = genAiAgentAttributes({ workspaceId: 7, sessionName: "alice", persona: "reviewer" });
    assert.deepEqual(personaAgent, {
        "gen_ai.operation.name": "invoke_agent",
        "gen_ai.agent.id": "session://alice",
        "gen_ai.agent.name": "reviewer",
        "gen_ai.conversation.id": "7#alice",
    });
    assert.equal(genAiAgentSpanName(personaAgent["gen_ai.agent.name"]), "invoke_agent reviewer");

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

    const readAttrs = genAiToolAttributes(readStmt, "1/2/1");
    assert.deepEqual(readAttrs, {
        "gen_ai.operation.name": "execute_tool",
        "gen_ai.tool.name": "read",
        "gen_ai.tool.type": "function",
        "gen_ai.tool.call.id": "1/2/1",
    });
    assert.equal(genAiToolSpanName(readAttrs["gen_ai.tool.name"]), "execute_tool read");

    const shAttrs = genAiToolAttributes(shStmt, "1/2/2");
    assert.deepEqual(shAttrs, {
        "gen_ai.operation.name": "execute_tool",
        "gen_ai.tool.name": "sh",
        "gen_ai.tool.type": "extension",
        "gen_ai.tool.call.id": "1/2/2",
    });
    assert.equal(genAiToolSpanName(shAttrs["gen_ai.tool.name"]), "execute_tool sh");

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
    const mcpAttrs = genAiToolAttributes(mcpStmt, "1/2/5");
    assert.deepEqual(mcpAttrs, {
        "gen_ai.operation.name": "execute_tool",
        "gen_ai.tool.name": "github.issue_read",
        "gen_ai.tool.type": "extension",
        "gen_ai.tool.call.id": "1/2/5",
    });
    assert.equal(genAiToolSpanName(mcpAttrs["gen_ai.tool.name"]), "execute_tool github.issue_read");
});
