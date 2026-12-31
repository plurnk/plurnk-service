import test, { describe } from "node:test";
import assert from "node:assert/strict";
import Engine from "../../src/loop/Engine.ts";
import SchemeRegistry from "../../src/schemes/SchemeRegistry.ts";
import EvidenceReader from "@plurnk/plurnk-service/evidence";
import LogEntryProjection from "../../src/content/LogEntryProjection.ts";
import { ProviderAccountingIntegrityError } from "../../src/loop/ModelCall.ts";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ModelProvider, Mock, ProviderError, type MockResponse, type ProviderAttempt, type ProviderRequestAccounting, type ProviderUsage } from "@plurnk/plurnk-providers";
import { PlurnkParser } from "@plurnk/plurnk-parser";
import { Digest } from "@plurnk/plurnk-digest";
import { OperationFailureError } from "../../src/sql/results.ts";
import { insertLoop, insertSession, insertWorkspace, openMigrated, seedEntryWithChannel } from "./_db.ts";
import { mcpMockTurn, mcpToolCalls } from "./_mock.ts";
import { logEntries, packetSection, digestStems } from "./_packet.ts";
import { testProviderCapacity } from "./_provider.ts";
import { clientRead } from "./_client-read.ts";

describe("Engine.emission-attempts", () => {
const requestUsage = (
    inputTokens: number,
    textTokens: number,
    reasoningTokens = 0,
    cacheReadTokens = 0,
): ProviderUsage => ({
    inputTokens,
    outputTokens: textTokens + reasoningTokens,
    totalTokens: inputTokens + textTokens + reasoningTokens,
    inputTokenDetails: {
        noCacheTokens: inputTokens - cacheReadTokens,
        cacheReadTokens,
        cacheWriteTokens: 0,
    },
    outputTokenDetails: { textTokens, reasoningTokens },
});

const estimatedCost = (usage: ProviderUsage) => ({
    kind: "estimated" as const,
    amount: { amount: String((usage.totalTokens ?? 0) / 1_000), currency: "USD" },
    source: "attempt witness",
});

const valid = (body = "done", usage?: ProviderUsage): MockResponse => ({
    ...mcpMockTurn(`await plurnk.done({"text":${JSON.stringify(body)}});`),
    ...(usage === undefined ? {} : { usage, cost: estimatedCost(usage) }),
});

const continuing = (body = "continue"): MockResponse =>
    mcpMockTurn(`await plurnk.find({"path":"log:///**","range":"1,1"});\n\nawait plurnk.note({"text":${JSON.stringify(body)}});`);

const invalid = (content: string, usage?: ProviderUsage, reasoning: string | null = null): MockResponse => ({
    assistant: { content, reasoning },
    ...(usage === undefined ? {} : { usage, cost: estimatedCost(usage) }),
});

const rejectedCall = (rawArguments: unknown, usage?: ProviderUsage, reasoning: string | null = null): MockResponse => ({
    assistant: {
        content: "",
        reasoning,
        finishReason: "tool_calls",
        toolCalls: [{ id: "bad_call_0", name: "mcp", arguments: rawArguments as Record<string, unknown> }],
    },
    ...(usage === undefined ? {} : { usage, cost: estimatedCost(usage) }),
});

class AttemptWitness extends Mock {
    readonly packets: string[] = [];

    override async generate(args: Parameters<Mock["generate"]>[0]): ReturnType<Mock["generate"]> {
        this.packets.push(JSON.stringify(args.messages));
        return await super.generate(args);
    }
}

const setup = async (dbPath?: string) => {
    const db = await openMigrated(dbPath);
    const workspaceId = await insertWorkspace(db, `emissions-${crypto.randomUUID()}`);
    const sessionId = await insertSession(db, workspaceId, null, "subject");
    const loopId = await insertLoop(db, sessionId, 1, "do the task");
    const packetNotifications: Array<{ workspaceId: number; sessionId: number; loopId: number; packetCount: number }> = [];
    const engine = new Engine({
        db,
        schemes: new SchemeRegistry(),
        loopPacketNotify: (notifiedWorkspaceId, packet) => packetNotifications.push({ workspaceId: notifiedWorkspaceId, ...packet }),
    });
    return { db, workspaceId, sessionId, loopId, engine, packetNotifications };
};

test("{§emission-admission} provider I/O begins only after its pending attempt row is durable", async () => {
    const { db, workspaceId, sessionId, loopId, engine } = await setup();
    try {
        const provider = new AttemptWitness({
            contextWindow: 100_000,
            responses: [valid("accepted")],
        });
        const generate = provider.generate.bind(provider);
        provider.generate = async (args) => {
            const turn = await db.test_latest_model_turn_in_loop.get<{ id: number }>({ loop_id: loopId });
            assert.ok(turn, "the pending call identifies its owning model turn");
            const attempts = await db.test_turn_attempts.all<{
                state: string;
                completed_at: string | null;
            }>({ turn_id: turn.id });
            assert.deepEqual(attempts.map(({ state, completed_at }) => ({
                state,
                completed_at,
            })), [{
                state: "pending",
                completed_at: null,
            }]);
            return generate(args);
        };

        await engine.runTurn({
            provider,
            workspaceId,
            sessionId,
            loopId,
            messages: [{ role: "user", content: "do the task" }],
        });
    } finally {
        await db.close();
    }
});

test("{§provider-failure-normalization}: one model call durably settles a transient request and its successful retry", async () => {
    const { db, workspaceId, sessionId, loopId, engine } = await setup();
    try {
        let calls = 0;
        const provider = new ModelProvider({
            model: "connectivity-witness",
            url: "https://provider.test/v1/chat/completions",
            contextWindow: 100_000,
            fetch: async () => {
                calls++;
                if (calls === 1) {
                    return new Response(
                        JSON.stringify({ error: { message: "transient upstream failure" } }),
                        {
                            status: 503,
                            headers: {
                                "content-type": "application/json",
                                "retry-after": "0",
                            },
                        },
                    );
                }
                const body = [
                    `data: ${JSON.stringify({
                        id: "connectivity-response",
                        object: "chat.completion.chunk",
                        created: 1,
                        model: "connectivity-witness",
                        choices: [{
                            index: 0,
                            delta: {
                                tool_calls: [{
                                    index: 0,
                                    id: "call_recovered_0",
                                    type: "function",
                                    function: {
                                        name: "mcp",
                                        arguments: JSON.stringify({ server: "plurnk", tool: "done", arguments: { text: "recovered" } }),
                                    },
                                }],
                            },
                            finish_reason: "tool_calls",
                        }],
                    })}`,
                    `data: ${JSON.stringify({
                        id: "connectivity-response",
                        object: "chat.completion.chunk",
                        created: 2,
                        model: "connectivity-witness",
                        choices: [],
                        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
                    })}`,
                    "data: [DONE]",
                ].join("\n\n");
                return new Response(body, {
                    status: 200,
                    headers: { "content-type": "text/event-stream" },
                });
            },
            fetchTimeoutMs: 1_000,
            operationTimeoutMs: 5_000,
            temperature: 0.2,
            repeatPenalty: 1.15,
            effort: { mode: "off", budget: null },
            retryAttempts: 1,
            source: "provider:connectivity-witness",
        });

        const result = await engine.runTurn({
            provider,
            workspaceId,
            sessionId,
            loopId,
            messages: [{ role: "user", content: "do the task" }],
        });

        assert.equal(result.status, 200);
        assert.equal(result.emissionAttempts, 1, "transport retry remains one semantic model call");
        assert.equal(calls, 2);
        const requests = await db.test_provider_requests.all<{
            sequence: number;
            attempt_sequence: number;
            state: string;
            outcome: string;
            status: number | null;
            usage_input: number | null;
        }>({ turn_id: result.turnId });
        assert.deepEqual(requests.map(({ sequence, attempt_sequence, state, outcome, status, usage_input }) => ({
            sequence,
            attemptSequence: attempt_sequence,
            state,
            outcome,
            status,
            inputTokens: usage_input,
        })), [
            { sequence: 1, attemptSequence: 1, state: "settled", outcome: "error", status: 503, inputTokens: null },
            { sequence: 2, attemptSequence: 1, state: "settled", outcome: "response", status: null, inputTokens: 10 },
        ]);
    } finally {
        await db.close();
    }
});

test("{§outside-text} separator-free provider preamble does not reject a complete model turn", async () => {
    const { db, workspaceId, sessionId, loopId, engine } = await setup();
    try {
        const content = "harmless status. await plurnk.send({\"text\":\"done\"});";
        const provider = new AttemptWitness({
            contextWindow: 100_000,
            responses: [invalid(content)],
        });

        const result = await engine.runTurn({
            provider,
            workspaceId,
            sessionId,
            loopId,
            messages: [{ role: "user", content: "do the task" }],
        });

        assert.equal(result.status, 102);
        assert.equal(result.emissionAttempts, 1);
        assert.equal(result.emissionExhausted, false);
        const attempts = await db.test_turn_attempts.all<{ accepted: number; parse_errors: string }>({ turn_id: result.turnId });
        assert.deepEqual(attempts.map(({ accepted }) => accepted), [1], "admitted on its only attempt");
        const turn = await db.test_get_turn.get<{ packet: string }>({ id: result.turnId });
        assert.equal(
            (JSON.parse(turn?.packet ?? "{}") as { assistant?: { content?: string } }).assistant?.content,
            `plurnk.note({"text":${JSON.stringify(content)}})`,
        );
    } finally {
        await db.close();
    }
});

test("{§outside-text}: leading assistant prose lands as a NOTE and survives in turnOps alongside toolCalls", async () => {
    const { db, workspaceId, sessionId, loopId, engine } = await setup();
    try {
        const dsl = [
            "await plurnk.edit({\"path\":\"workspace:///proof.md\",\"content\":\"Actual body.\"});",
            "await plurnk.send({\"text\":\"Only this message is sent.\"});",
        ].join("\n");
        const result = await engine.runTurn({
            provider: new AttemptWitness({
                contextWindow: 100_000,
                responses: [mcpMockTurn(dsl, { content: "Prelude: preparing the edit." })],
            }),
            workspaceId, sessionId, loopId,
            messages: [{ role: "user", content: "Create the proof." }],
        });
        assert.equal(result.emissionAttempts, 1);
        assert.equal(result.emissionExhausted, false);
        assert.equal(result.status, 102, "unseen edit receipt holds the observation barrier");
        const attempts = await db.test_turn_attempts.all<{ accepted: number; parse_errors: string }>({ turn_id: result.turnId });
        assert.deepEqual(attempts.map(({ accepted }) => accepted), [1]);
        assert.deepEqual(JSON.parse(attempts[0].parse_errors), [], "commentary is not a parser error");
        const rows = await db.test_log_entries_by_turn.all<{ sequence: number; op: string | null; origin: string; attrs: string; tx: string; rx: string }>({ turn_id: result.turnId });
        const modelRows = rows.filter(({ origin }) => origin === "model");
        assert.deepEqual(modelRows.map(({ op, tx }) => op === "note" ? JSON.parse(tx).body : op),
            ["Prelude: preparing the edit.", "edit", "send"],
            "leading prose becomes a NOTE before the authored toolCalls ({§outside-text})");
        const sources = await db.test_turn_sources.all<{ turn_id: number; kind: string; content: string }>({ session_id: sessionId });
        assert.match(sources.find((row) => row.turn_id === result.turnId && row.kind === "ops")?.content ?? "", /Prelude: preparing the edit\./u);
        const landed = await db.test_get_channel_by_pathname_scheme.get<{ content: string }>({ pathname: "/proof.md", scheme: "workspace", name: "body" });
        assert.equal(landed?.content, "Actual body.");
        const turn = await db.test_get_turn.get<{ sequence: number }>({ id: result.turnId });
        const readSource = [
            `await plurnk.read({"path":"ops://subject/1/${turn!.sequence}","range":"1,-1"});`,
            "await plurnk.note({\"text\":\"Inspect the original emission.\"});",
        ].join("\n");
        const review = await engine.runTurn({
            provider: new AttemptWitness({ contextWindow: 100_000, responses: [mcpMockTurn(readSource)] }),
            workspaceId, sessionId, loopId,
            messages: [{ role: "user", content: "Inspect the original emission." }],
        });
        const reviewRows = await db.test_log_entries_by_turn.all<{ op: string | null; rx: string; status_rx: number; attrs: string }>({ turn_id: review.turnId });
        const read = reviewRows.find((row) => row.op === "read" && !LogEntryProjection.isEmission(row));
        assert.equal(read?.status_rx, 200);
        assert.match(read.rx, /Prelude: preparing the edit\./);
        assert.match(read.rx, /Actual body\./);
        assert.match(read.rx, /Only this message is sent\./);
    } finally {
        await db.close();
    }
});

test("{§emission-admission} invalid emissions retry beneath one turn against the identical packet, then admit only the valid response", async () => {
    const priorLimit = process.env.PLURNK_SERVICE_EMISSION_ATTEMPTS;
    process.env.PLURNK_SERVICE_EMISSION_ATTEMPTS = "3";
    const { db, workspaceId, sessionId, loopId, engine } = await setup();
    try {
        const provider = new AttemptWitness({
            contextWindow: 100_000,
            responses: [
                rejectedCall('{"server":"plurnk","tool":"read","arguments":{"path":"workspace:///prose-without-a-turn', requestUsage(10, 2, 1, 4)),
                rejectedCall('{"server":"plurnk","tool":"read","arguments":{"path":"workspace:///broken', requestUsage(20, 3, 2, 5)),
                valid("accepted", requestUsage(30, 4, 3, 6)),
            ],
        });

        const result = await engine.runTurn({
            provider,
            workspaceId,
            sessionId,
            loopId,
            messages: [{ role: "user", content: "do the task" }],
        });

        assert.equal(result.status, 200);
        assert.equal(result.emissionAttempts, 3);
        assert.equal(result.emissionExhausted, false);
        assert.equal(new Set(provider.packets).size, 1, "every provider attempt receives the identical packet");
        assert.equal((await db.test_count_turns.get<{ n: number }>())?.n, 2,
            "private attempts share one model turn beside packetless initialization");

        const attempts = await db.test_turn_attempts.all<{
            sequence: number;
            accepted: number;
            parse_errors: string;
        }>({ turn_id: result.turnId });
        assert.deepEqual(attempts.map(({ sequence, accepted }) => ({ sequence, accepted })), [
            { sequence: 1, accepted: 0 },
            { sequence: 2, accepted: 0 },
            { sequence: 3, accepted: 1 },
        ]);
        assert.ok(JSON.parse(attempts[0].parse_errors).length > 0);
        assert.ok(JSON.parse(attempts[1].parse_errors).length > 0);
        assert.deepEqual(JSON.parse(attempts[2].parse_errors), []);

        const requests = await db.test_provider_requests.all<{
            attempt_sequence: number;
            usage_input: number;
        }>({ turn_id: result.turnId });
        assert.deepEqual(
            requests.map(({ attempt_sequence, usage_input }) => ({ attempt_sequence, usage_input })),
            [
                { attempt_sequence: 1, usage_input: 10 },
                { attempt_sequence: 2, usage_input: 20 },
                { attempt_sequence: 3, usage_input: 30 },
            ],
            "each emission attempt owns its physical request evidence",
        );
        const turn = await db.test_get_turn.get<{ packet: string }>({ id: result.turnId });
        const packet = JSON.parse(turn?.packet ?? "{}") as { assistant?: { content?: string } };
        assert.equal(packet.assistant?.content, 'plurnk.done({"text":"accepted"})');
        assert.doesNotMatch(JSON.stringify(packet), /prose-without-a-turn|workspace:\/\/\/broken/, "rejected emissions never enter packet history");

        const rows = await db.test_log_entries_by_turn.all<{ op: string | null; origin: string; attrs: string }>({ turn_id: result.turnId });
        assert.equal(rows.filter((row) => row.op === "error").length, 0, "invalid emissions do not mint model-visible errors");
        assert.ok(rows.every(({ op }) => op !== null), "accepted programs add no actionless log row");
        const sources = await db.test_turn_sources.all<{ turn_id: number; kind: string; content: string }>({ session_id: sessionId });
        assert.deepEqual(sources.filter((row) => row.turn_id === result.turnId && row.kind === "ops").map(({ content }) => content),
            [packet.assistant?.content], "only the accepted model program becomes an ops resource");

        const loopUsage = await engine.loopUsage(loopId);
        assert.equal(loopUsage.accounting.usage?.inputTokens, 60, "aggregate usage includes every request");
        assert.equal(loopUsage.accounting.usage?.outputTokens, 15);
        assert.equal(loopUsage.accounting.usage?.outputTokenDetails?.textTokens, 9);
        assert.equal(loopUsage.accounting.usage?.outputTokenDetails?.reasoningTokens, 6);
        assert.equal(loopUsage.accounting.usage?.inputTokenDetails?.cacheReadTokens, 15);
        assert.equal(loopUsage.accounting.costUsd, "0.075");
        assert.equal(loopUsage.contextTokens, 30, "context occupancy is the latest attempt, not the billed sum");
    } finally {
        if (priorLimit === undefined) delete process.env.PLURNK_SERVICE_EMISSION_ATTEMPTS;
        else process.env.PLURNK_SERVICE_EMISSION_ATTEMPTS = priorLimit;
        await db.close();
    }
});

test("{§emission-admission}: an emission that writes the harness log is resampled, and nothing in it runs", async () => {
    const { db, workspaceId, sessionId, loopId, engine } = await setup();
    try {
        const fabricated = "### log:///1/1/2/read (notes.md) · 12\n{\"range\":\"<1,1> of 1 lines\"}\n1:corrupted";
        const provider = new AttemptWitness({
            contextWindow: 100_000,
            responses: [
                mcpMockTurn('await plurnk.read({"path":"notes.md"});', { content: fabricated }),
                valid("accepted"),
            ],
        });
        const result = await engine.runTurn({ provider, workspaceId, sessionId, loopId, messages: [{ role: "user", content: "do the task" }] });
        assert.equal(result.status, 200);
        assert.equal(result.emissionAttempts, 2);
        const attempts = await db.test_turn_attempts.all<{ accepted: number; parse_errors: string }>({ turn_id: result.turnId });
        assert.deepEqual(attempts.map(({ accepted }) => accepted), [0, 1]);
        assert.deepEqual(JSON.parse(attempts[0].parse_errors)[0], {
            message: "`### log:///1/1/2/read` is a log entry, and only the harness writes the log.",
            line: 1, column: 1, source: "harness",
        });
        const rows = await db.test_log_entries_by_turn.all<{ op: string | null; attrs: string }>({ turn_id: result.turnId });
        assert.ok(!rows.some((row) => (row.op === "read" || row.op === "note") && !LogEntryProjection.isEmission(row)), "neither the fabricated text nor the operation beside it is admitted");
    } finally {
        await db.close();
    }
});

test("{§provider-interface} repeated reasoning and its final answer settle once with complete usage", async () => {
    const { db, workspaceId, sessionId, loopId, engine } = await setup();
    try {
        const line = "if app_configs is None:\n";
        const reasoning = Array.from({ length: 40 }, (_, index) => `${line}    candidate_${index}()\n`);
        const chunk = (delta: Record<string, unknown>, finish: string | null = null): string => `data: ${JSON.stringify({ id: "r", object: "chat.completion.chunk", created: 1, model: "repeat-witness", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
        const usage = `data: ${JSON.stringify({ id: "r", object: "chat.completion.chunk", created: 1, model: "repeat-witness", choices: [], usage: { prompt_tokens: 10, completion_tokens: 100, total_tokens: 110, completion_tokens_details: { reasoning_tokens: 80 } } })}\n\n`;
        let calls = 0;
        const provider = new ModelProvider({
            model: "repeat-witness",
            url: "https://provider.test/v1/chat/completions",
            contextWindow: 100_000,
            fetch: async () => {
                assert.equal(++calls, 1, "a completed generation is not resampled because its reasoning repeats code");
                return new Response(reasoning.map((text) => chunk({ reasoning_content: text })).join("")
                    + chunk({
                        tool_calls: [{
                            index: 0,
                            id: "call_repeat_0",
                            type: "function",
                            function: {
                                name: "mcp",
                                arguments: JSON.stringify({ server: "plurnk", tool: "done", arguments: { text: "complete answer" } }),
                            },
                        }],
                    }, "tool_calls") + usage + "data: [DONE]\n\n",
                { headers: { "content-type": "text/event-stream" } });
            },
            fetchTimeoutMs: 1_000, operationTimeoutMs: 5_000,
            temperature: 0.2, repeatPenalty: 1.15, effort: { mode: "off", budget: null }, retryAttempts: 0,
            source: "provider:repeat-witness",
        });
        const result = await engine.runTurn({ provider, workspaceId, sessionId, loopId, messages: [{ role: "user", content: "do the task" }] });
        assert.equal(result.status, 200);
        assert.equal(calls, 1);
        assert.equal(result.emissionAttempts, 1);
        const attempts = await db.test_turn_attempts.all<{ accepted: number; parse_errors: string; response: string }>({ turn_id: result.turnId });
        assert.equal(attempts.length, 1);
        assert.equal(attempts[0]?.accepted, 1);
        assert.deepEqual(JSON.parse(attempts[0].parse_errors), []);
        const assistant = JSON.parse(attempts[0].response).assistant;
        assert.equal(assistant.content, "");
        assert.equal(assistant.reasoning, reasoning.join(""));
        assert.equal(assistant.finishReason, "tool_calls");
        const requests = await db.test_provider_requests.all<{
            state: string; outcome: string; usage_input: number; usage_output: number; usage_output_reasoning: number;
        }>({ turn_id: result.turnId });
        assert.equal(requests.length, 1);
        assert.equal(requests[0]?.state, "settled");
        assert.equal(requests[0]?.outcome, "response");
        assert.equal(requests[0]?.usage_input, 10);
        assert.equal(requests[0]?.usage_output, 100);
        assert.equal(requests[0]?.usage_output_reasoning, 80);
        assert.equal((await engine.loopUsage(loopId)).accounting.usage?.outputTokens, 100);
    } finally {
        await db.close();
    }
});

test("{§whitespace-contract} a valid operation without a lifecycle verb is admitted once without an omission receipt", async () => {
    const { db, workspaceId, sessionId, loopId, engine } = await setup();
    try {
        const provider = new AttemptWitness({
            contextWindow: 100_000,
            responses: [mcpMockTurn("await plurnk.edit({\"path\":\"workspace:///proof.md\",\"content\":\"landed\"});")],
        });

        const result = await engine.runTurn({
            provider,
            workspaceId,
            sessionId,
            loopId,
            messages: [{ role: "user", content: "do the task" }],
        });

        assert.equal(result.status, 102, "the missing inventory cannot imply completion");
        assert.equal(result.emissionAttempts, 1, "valid framing does not spend another inference");
        assert.deepEqual(result.outcomes, [{ op: "edit", status: 201, problemType: null }]);
        const attempts = await db.test_turn_attempts.all<{ accepted: number; parse_errors: string }>({
            turn_id: result.turnId,
        });
        assert.equal(attempts.length, 1);
        assert.equal(attempts[0]?.accepted, 1);
        assert.deepEqual(JSON.parse(attempts[0].parse_errors), []);

        const rows = await db.test_log_entries_by_turn.all<{
            op: string | null;
            origin: string;
            attrs: string;
            tx: string;
            status_rx: number;
        }>({ turn_id: result.turnId });
        assert.deepEqual(
            rows.filter((row) => row.op !== null && !(row.op === "send" && row.origin === "_plurnk") && !LogEntryProjection.isEmission(row)).map(({ op }) => op),
            ["edit"],
            "only the authored operation is recorded",
        );
        assert.equal(rows.filter(({ status_rx }) => status_rx >= 400).length, 0);
        const landed = await db.test_get_channel_by_pathname_scheme.get<{ content: string }>({
            pathname: "/proof.md",
            scheme: "workspace",
            name: "body",
        });
        assert.equal(landed?.content, "landed");
    } finally {
        await db.close();
    }
});

// {§whitespace-contract} {§parse-recovery}
test("{§expression-boundaries} a literal nested NOTE remains data in the complete operation replay and its landed edit window", async () => {
    const { db, workspaceId, sessionId, loopId, engine } = await setup();
    try {
        const dsl = "await plurnk.edit({\"path\":\"workspace:///example.md\",\"content\":\"Example for later:\\nplurnk.read({\\\"path\\\":\\\"package.json\\\"})\\nplurnk.note({\\\"text\\\":\\\"inspect\\\"})\"});";
        const expectedOps = 'plurnk.edit({"path":"workspace:///example.md","text":"Example for later:\\nplurnk.read({\\"path\\":\\"package.json\\"})\\nplurnk.note({\\"text\\":\\"inspect\\"})"})';
        const provider = new AttemptWitness({
            contextWindow: 100_000,
            responses: [mcpMockTurn(dsl), valid()],
        });
        const first = await engine.runTurn({
            provider, workspaceId, sessionId, loopId,
            messages: [{ role: "user", content: "inspect" }],
        });
        assert.equal(first.status, 102);
        assert.equal(first.emissionAttempts, 1, "literal examples cannot reject the admitted EDIT");
        const attempts = await db.test_turn_attempts.all<{ accepted: number; parse_errors: string }>({ turn_id: first.turnId });
        assert.equal(attempts[0]?.accepted, 1);
        assert.deepEqual(JSON.parse(attempts[0].parse_errors), []);
        const rows = await db.test_log_entries_by_turn.all<{ op: string | null; origin: string; attrs: string; rx: string }>({ turn_id: first.turnId });
        assert.equal(rows.some((row) => row.op === "read" && !LogEntryProjection.isEmission(row)), false, "nested expressions remain literal data");
        assert.equal(rows.some(({ op }) => op === "note"), false, "no nested NOTE was dispatched");
        const sources = await db.test_turn_sources.all<{ turn_id: number; kind: string; content: string }>({ session_id: sessionId });
        assert.equal(sources.find(({ turn_id, kind }) => turn_id === first.turnId && kind === "ops")?.content, expectedOps);
        const second = await engine.runTurn({
            provider, workspaceId, sessionId, loopId,
            messages: [{ role: "user", content: "inspect" }],
        });
        const row = await db.test_get_packet.get<{ packet: string }>({ id: second.turnId });
        const packet = JSON.parse(row!.packet) as { sections: Array<{ name: string; content: string }> };
        const toolResults = packet.sections.filter(({ name }) => name.startsWith("tool-result/")).map(({ content }) => content).join("\n\n");
        assert.match(toolResults, /### log:\/\/\/1\/2\/\d+\/edit/u, "the next model turn receives the EDIT receipt");
        assert.match(packetSection(packet, "emission-history"), /"tool":"edit","aside":"","arguments":\{"path":"workspace:\/\/\/example\.md"/u, "the operation supplies its addressed path");
    } finally {
        await db.close();
    }
});

test("{§tokenomics} a provider-authoritative charge is the settled turn and loop cost", async () => {
    const { db, workspaceId, sessionId, loopId, engine } = await setup();
    try {
        const provider = new Mock({
            contextWindow: 8_192,
            responses: [{
                ...valid("settled", requestUsage(10, 2)),
                cost: {
                    kind: "charged",
                    amount: { amount: "123456", currency: "USDTICK" },
                    usdEquivalent: "0.0000123456",
                    source: "provider response billing fixture",
                },
            }],
        });
        const result = await engine.runTurn({
            workspaceId,
            sessionId,
            loopId,
            messages: [{ role: "user", content: "settle the call" }],
            provider,
        });
        const requests = await db.test_provider_requests.all<{
            cost_kind: string;
            cost_amount: string;
            cost_currency: string;
            cost_usd_equivalent: string;
            cost_source: string;
        }>({ turn_id: result.turnId });
        assert.deepEqual(requests.map(({ cost_kind, cost_amount, cost_currency, cost_usd_equivalent, cost_source }) => ({
            kind: cost_kind,
            amount: { amount: cost_amount, currency: cost_currency },
            usdEquivalent: cost_usd_equivalent,
            source: cost_source,
        })), [{
            kind: "charged",
            amount: { amount: "123456", currency: "USDTICK" },
            usdEquivalent: "0.0000123456",
            source: "provider response billing fixture",
        }]);
        const loopUsage = await engine.loopUsage(loopId);
        assert.equal(loopUsage.accounting.costUsd, "0.0000123456");
    } finally {
        await db.close();
    }
});

test("{§emission-admission} finish=length is forensic evidence: a frame that lost its boundary after a statement is admitted with the loss as its diagnostic", async () => {
    const { db, workspaceId, sessionId, loopId, engine } = await setup();
    try {
        const provider = new AttemptWitness({
            contextWindow: 100_000,
            responses: [{
                assistant: {
                    content: "",
                    reasoning: null,
                    finishReason: "length",
                    toolCalls: [
                        ...mcpToolCalls("await plurnk.read({\"path\":\"workspace:///missing\"});"),
                        { id: "cut_1", name: "mcp", arguments: "{\"server\":\"plurnk\",\"tool\":\"edit\",\"arguments\":{\"path\":\"workspace:///notes.md" },
                    ],
                },
            }],
        });

        const result = await engine.runTurn({
            provider,
            workspaceId,
            sessionId,
            loopId,
            messages: [{ role: "user", content: "do the task" }],
        });

        assert.equal(result.emissionAttempts, 1, "the frame is admitted on its first attempt");
        const attempts = await db.test_turn_attempts.all<{
            accepted: number;
            finish_reason: string | null;
            parse_errors: string;
        }>({ turn_id: result.turnId });
        assert.deepEqual(attempts.map(({ accepted, finish_reason }) => ({ accepted, finish_reason })), [
            { accepted: 1, finish_reason: "length" },
        ]);
        assert.deepEqual(JSON.parse(attempts[0].parse_errors).map(({ line, column, source }: { line: number; column: number; source: string }) => ({ line, column, source })), [{
            line: 2,
            column: 0,
            source: "parser",
        }], "the admitted attempt preserves one tail fact and no recovered-tail diagnostics");
        const rows = await db.test_log_entries_by_turn.all<{ op: string; origin: string }>({ turn_id: result.turnId });
        assert.equal(rows.filter(({ op, origin }) => origin === "model" && op === "read").length, 1, "the statement that closed before the loss dispatched");
        assert.equal(rows.filter(({ op, origin }) => origin === "model" && op === "error").length, 1, "the loss is a row");
        const turn = await db.test_get_turn.get<{ packet: string; finish_reason: string | null }>({ id: result.turnId });
        assert.equal(turn?.finish_reason, "length", "the provider's finish reason is evidence, not a rejection rule");
        assert.equal(
            (JSON.parse(turn?.packet ?? "{}") as { assistant?: { content?: string } }).assistant?.content,
            'plurnk.read({"path":"workspace:///missing"})',
        );
    } finally {
        await db.close();
    }
});

test("{§emission-admission} finish=length before any statement closes short-circuits blind resampling and surfaces output_truncated immediately", async () => {
    const { db, workspaceId, sessionId, loopId, engine } = await setup();
    try {
        const provider = new AttemptWitness({
            contextWindow: 100_000,
            responses: [
                {
                    assistant: {
                        content: "",
                        reasoning: null,
                        finishReason: "length",
                        toolCalls: [{ id: "cut_0", name: "mcp", arguments: "{\"server\":\"plurnk\",\"tool\":\"edit\",\"arguments\":{\"path\":\"workspace:///huge.md\",\"content\":\"" }],
                    },
                },
                valid("recovered on informed turn"),
            ],
        });
        const result = await engine.runLoop({
            provider,
            workspaceId,
            sessionId,
            loopId,
            maxStrikes: 3,
            messages: [{ role: "user", content: "do the task" }],
        });
        assert.equal(result.result.status, 200);
        assert.equal(provider.packets.length, 2, "truncated first statement is not blindly resampled against the identical packet");
        assert.match(provider.packets[1], /Emission truncated at the output allowance/, "next turn receives output_truncated immediately");
    } finally {
        await db.close();
    }
});

test("{§emission-admission} deterministic sampling (temperature=0 or seed) short-circuits blind identical-packet resampling", async () => {
    for (const opts of [{ temperature: 0 }, { seed: 42 }] as const) {
        const { db, workspaceId, sessionId, loopId, engine } = await setup();
        try {
            const provider = new AttemptWitness({
                contextWindow: 100_000,
                ...opts,
                responses: [
                    rejectedCall('{"server":"plurnk","tool":"read","arguments":{"path":"workspace:///unclosed'),
                    valid("fixed after parser diagnostic"),
                ],
            });
            const result = await engine.runLoop({
                provider,
                workspaceId,
                sessionId,
                loopId,
                maxStrikes: 3,
                messages: [{ role: "user", content: "do the task" }],
            });
            assert.equal(result.result.status, 200);
            assert.equal(provider.packets.length, 2, "deterministic provider skips blind identical-prompt retries");
            assert.match(provider.packets[1], /Parser: /, "informed turn immediately delivers the parser diagnostic");
        } finally {
            await db.close();
        }
    }
});

test("{§emission-admission} {§diagnostic-observation} visitor argument refusal on a single mcp call short-circuits blind resampling and delivers parser recovery (#1766)", async () => {
    const { db, workspaceId, sessionId, loopId, engine } = await setup();
    try {
        const provider = new AttemptWitness({
            contextWindow: 100_000,
            responses: [
                {
                    assistant: {
                        content: "",
                        reasoning: null,
                        finishReason: "tool_calls",
                        toolCalls: [{
                            id: "bad_range",
                            name: "mcp",
                            arguments: JSON.stringify({
                                server: "plurnk",
                                tool: "edit",
                                aside: "ambiguous colon slice",
                                arguments: { path: "workspace:///notes.md", range: "1:1-2", text: "inserted" },
                            }),
                        }],
                    },
                },
                valid("fixed with 4-coordinate range"),
            ],
        });
        const result = await engine.runLoop({
            provider,
            workspaceId,
            sessionId,
            loopId,
            maxStrikes: 3,
            messages: [{ role: "user", content: "do the task" }],
        });
        assert.equal(result.result.status, 200);
        assert.equal(provider.packets.length, 2, "visitor argument refusal on valid mcp JSON skips blind resampling");
        const secondPacketText = (JSON.parse(provider.packets[1]) as Array<{ content?: string }>).map((m) => m.content ?? "").join("\n");
        assert.match(secondPacketText, /Invalid range \\"1:1-2\\"\./u);
        assert.match(secondPacketText, /"directive":"range: \\"1,1,1,10\\""/u, "informed turn preserves diagnostic.recovery as directive");
    } finally {
        await db.close();
    }
});

test("{§reno} {§emission-admission} mutating @hash,1 / N,1 inserts and cold introspection reflexes execute immediately and reflect canonically (#683)", async () => {
    const { db, workspaceId, sessionId, loopId, engine } = await setup();
    try {
        const provider = new AttemptWitness({
            contextWindow: 100_000,
            responses: [
                {
                    assistant: {
                        content: "",
                        reasoning: null,
                        finishReason: "tool_calls",
                        toolCalls: [
                            {
                                id: "seed_doc",
                                name: "mcp",
                                arguments: JSON.stringify({
                                    server: "plurnk",
                                    tool: "edit",
                                    aside: "seed 3-line doc",
                                    arguments: { path: "workspace:///reno.txt", text: "alpha\nbeta\ngamma" },
                                }),
                            },
                            {
                                id: "probe_describe",
                                name: "mcp",
                                arguments: JSON.stringify({
                                    server: "plurnk",
                                    tool: "describe",
                                    asid: "discover available tools",
                                    arguments: {},
                                }),
                            },
                            {
                                id: "probe_ls",
                                name: "mcp",
                                arguments: JSON.stringify({
                                    server: "plurnk",
                                    tool: "ls",
                                    asid: "list workspace entries",
                                    arguments: { path: "workspace:///" },
                                }),
                            },
                            {
                                id: "probe_notes",
                                name: "mcp",
                                arguments: JSON.stringify({
                                    server: "notes",
                                    tool: "list",
                                    aside: "find prior notes",
                                    arguments: {},
                                }),
                            },
                        ],
                    },
                },
                {
                    assistant: {
                        content: "",
                        reasoning: null,
                        finishReason: "tool_calls",
                        toolCalls: [
                            {
                                id: "insert_line_3",
                                name: "mcp",
                                arguments: JSON.stringify({
                                    server: "plurnk",
                                    tool: "edit",
                                    aside: "insert before line 3",
                                    arguments: { path: "workspace:///reno.txt", range: "3,1", text: "before-gamma\n" },
                                }),
                            },
                            {
                                id: "read_back",
                                name: "mcp",
                                arguments: JSON.stringify({
                                    server: "plurnk",
                                    tool: "read",
                                    aside: "verify non-destructive insert",
                                    arguments: { path: "workspace:///reno.txt" },
                                }),
                            },
                        ],
                    },
                },
                valid("verified canonical RENO reflection"),
            ],
        });
        const result = await engine.runLoop({
            provider,
            workspaceId,
            sessionId,
            loopId,
            maxStrikes: 3,
            messages: [{ role: "user", content: "verify RENO" }],
        });
        assert.equal(result.result.status, 200);
        assert.equal(provider.packets.length, 3);
        const [readOpsTurn1] = PlurnkParser.parseStatements('plurnk.read({"path":"ops://subject/1/2","range":"1,-1"})').items;
        assert.ok(readOpsTurn1.kind === "statement");
        const opsTurn1 = await clientRead(engine, db, { workspaceId, sessionId, statement: readOpsTurn1.statement });
        assert.equal(opsTurn1.status, 200);
        assert.ok("content" in opsTurn1 && typeof opsTurn1.content === "string");
        assert.match(
            opsTurn1.content,
            /plurnk\.read\(\{"path":"mcp:\/\/\/plurnk\.md"\}\) \/\/ discover available tools/u,
            "ops:// reflects plurnk.describe + asid canonically as plurnk.read mcp:///plurnk.md",
        );
        const thirdPacket = JSON.parse(provider.packets[2]) as Array<{
            role: string;
            content?: string;
            toolCalls?: Array<{ name: string; arguments: string | Record<string, unknown> }>;
        }>;
        const packetText = thirdPacket.map((m) => m.content ?? "").join("\n");
        assert.match(packetText, /alpha[\s\S]*beta[\s\S]*before-gamma[\s\S]*gamma/u, "range '3,1' on edit inserted before line 3 without overwriting gamma");
        const replayedCalls = thirdPacket
            .flatMap((m) => m.toolCalls ?? [])
            .map((tc) => (typeof tc.arguments === "string" ? JSON.parse(tc.arguments) : tc.arguments) as Record<string, unknown>);
        assert.ok(
            replayedCalls.some((c) =>
                c.server === "plurnk"
                && c.tool === "find"
                && c.aside === "list workspace entries"
                && JSON.stringify(c.arguments) === JSON.stringify({ path: "workspace:///*" })
                && JSON.stringify(Object.keys(c)) === JSON.stringify(["server", "tool", "aside", "arguments"])),
            "ls + asid normalized and replayed canonically as plurnk.find workspace:///* with aside ahead of arguments",
        );
        assert.ok(
            replayedCalls.some((c) =>
                c.server === "plurnk"
                && c.tool === "find"
                && c.aside === "find prior notes"
                && JSON.stringify(c.arguments) === JSON.stringify({ path: "log:///*/*/*/note" })),
            "notes.list normalized and replayed canonically as plurnk.find over log:///*/*/*/note",
        );
        assert.ok(
            replayedCalls.some((c) =>
                c.server === "plurnk"
                && c.tool === "edit"
                && (c.arguments as Record<string, unknown>).range === "3,1,3,1"),
            "mutating '3,1' replayed canonically as 4-coordinate '3,1,3,1'",
        );
    } finally {
        await db.close();
    }
});

test("{§slot-order}: a malformed continuation statement preserves siblings without authorizing completion", async () => {
    const { db, workspaceId, sessionId, loopId, engine } = await setup();
    try {
        const provider = new AttemptWitness({
            contextWindow: 100_000,
            responses: [{
                assistant: {
                    content: "",
                    reasoning: null,
                    finishReason: "tool_calls",
                    toolCalls: [
                        ...mcpToolCalls("await plurnk.edit({\"path\":\"workspace:///proof.md\",\"content\":\"the valid sibling is written\"});"),
                        { id: "bad_read", name: "mcp", arguments: { server: "plurnk", tool: "read", arguments: {} } },
                    ],
                },
            }],
        });

        const result = await engine.runTurn({
            provider,
            workspaceId,
            sessionId,
            loopId,
            messages: [{ role: "user", content: "do the task" }],
        });

        assert.equal(result.status, 102, "the visible statement failure prevents same-turn completion");
        assert.equal(result.emissionAttempts, 1);
        const attempts = await db.test_turn_attempts.all<{
            accepted: number;
            parse_errors: string;
        }>({ turn_id: result.turnId });
        assert.deepEqual(attempts.map(({ accepted }) => accepted), [1]);
        const parseErrors = JSON.parse(attempts[0].parse_errors) as Array<{ message: string; line: number; source: string }>;
        assert.equal(parseErrors.length, 1, "one bounded diagnostic for the malformed continuation statement");
        assert.equal(parseErrors[0]?.message, "read requires a target.");
        assert.deepEqual({ line: parseErrors[0]?.line, source: parseErrors[0]?.source }, { line: 2, source: "parser" });

        const rows = await db.test_log_entries_by_turn.all<{ op: string | null; origin: string }>({
            turn_id: result.turnId,
        });
        assert.equal(rows.some(({ origin, op }) => origin === "model" && op === "edit"), true);
        const landed = await db.test_get_channel_by_pathname_scheme.get<{ content: string }>({
            pathname: "/proof.md",
            scheme: "workspace",
            name: "body",
        });
        assert.equal(landed?.content, "the valid sibling is written");
    } finally {
        await db.close();
    }
});

test("{§operation-results} {§matcher-prefix-claims} a syntactically legal $.[unclosed matcher failure is the operation's own refusal, admitted once, and made model-visible (#12/#16)", async () => {
    const { db, workspaceId, sessionId, loopId, engine } = await setup();
    try {
        const malformed = "await plurnk.find({\"path\":\"workspace:///x\",\"pattern\":\"$.[unclosed\"});\n\nawait plurnk.note({\"text\":\"inspect the results next\"});";
        const provider = new AttemptWitness({
            contextWindow: 100_000,
            responses: [
                mcpMockTurn(malformed),
                mcpMockTurn("await plurnk.send({\"text\":\"the matcher was malformed\"});"),
            ],
        });

        const failed = await engine.runTurn({
            provider,
            workspaceId,
            sessionId,
            loopId,
            messages: [{ role: "user", content: "inspect the code" }],
        });

        assert.equal(failed.status, 102);
        assert.equal(failed.emissionAttempts, 1, "a trustworthy frame is not blindly resampled");
        assert.equal(failed.emissionExhausted, false);
        assert.ok(
            failed.outcomes.some(({ op, status }) => op === "find" && status === 400),
            "the malformed matcher is the FIND's own refusal, not a parse error",
        );
        const attempts = await db.test_turn_attempts.all<{
            accepted: number;
            parse_errors: string;
        }>({ turn_id: failed.turnId });
        assert.deepEqual(attempts.map(({ accepted }) => accepted), [1]);
        assert.equal(JSON.parse(attempts[0].parse_errors).length, 0, "a refused matcher is no parse error");

        const rows = await db.test_log_entries_by_turn.all<{
            sequence: number;
            status_rx: number;
            op: string;
            origin: string;
            rx: string;
        }>({ turn_id: failed.turnId });
        const authored = rows.filter(({ origin, op }) =>
            origin === "model" && (op === "note" || op === "find" || op === "error"));
        assert.deepEqual(
            authored.map(({ op, status_rx }) => ({ op, status_rx })),
            [
                { op: "find", status_rx: 400 },
                { op: "note", status_rx: 200 },
            ],
            "the refused FIND and the note retain their authored order; no error row is minted",
        );
        const refusal = JSON.parse(authored.find(({ op }) => op === "find")!.rx) as {
            problem?: { type?: string; detail?: string; stage?: string; recovery?: string };
        };
        assert.equal(refusal.problem?.type, "https://problems.plurnk.xyz/grammar/matcher/unreadable-pattern");
        assert.match(refusal.problem?.detail ?? "", /not a valid jsonpath/i);
        assert.equal(refusal.problem?.stage, "matcher");
        // {§parse-recovery}: the parser's working form rides as the Problem's recovery.
        assert.equal(refusal.problem?.recovery,
            "Write an RFC 9535 JSONPath after `$`, such as `$.items[?(@.price>500)]`.");

        const recovery = await engine.runTurn({
            provider,
            workspaceId,
            sessionId,
            loopId,
            messages: [{ role: "user", content: "inspect the code" }],
        });
        const packetRow = await db.test_get_packet.get<{ packet: string }>({ id: recovery.turnId });
        const packet = JSON.parse(packetRow?.packet ?? "{}");
        assert.equal(logEntries(packet).some((row) => row.status === 400 && row.logPath.endsWith("/find")), false, "stateless 400 matcher refusal stays out of Log and tool-error replay");
        assert.match(
            packetSection(packet, "notices"),
            /not a valid jsonpath/i,
            "the next turn receives the parser's actionable diagnostic once in Notices",
        );
    } finally {
        await db.close();
    }
});

test("{§op-shapes}: a READ carrying pasted lines keeps them as a NOTE without treating them as selection", async () => {
    const { db, workspaceId, sessionId, loopId, engine } = await setup();
    try {
        const renderedRead = [
            "2286<@et6xE>\t// Set debug flag from environment if not already set",
            "2287<@alreh>\tif !requireDebug {",
            "2288<@84fBk>\t\trequireDebug = true;",
        ].join("\n");
        const provider = new AttemptWitness({
            contextWindow: 100_000,
            responses: [
                mcpMockTurn([
                    `await plurnk.note({"text":${JSON.stringify(renderedRead)}});`,
                    "await plurnk.read({\"path\":\"evaluator/functions.go\",\"range\":\"2286,2292\"});",
                    "await plurnk.note({\"text\":\"inspect the result\"});",
                ].join("\n\n")),
                mcpMockTurn("await plurnk.send({\"text\":\"done\"});"),
            ],
        });

        const failed = await engine.runTurn({
            provider,
            workspaceId,
            sessionId,
            loopId,
            messages: [{ role: "user", content: "inspect the code" }],
        });

        assert.equal(failed.status, 102);
        assert.equal(failed.emissionAttempts, 1);
        const rows = await db.test_log_entries_by_turn.all<{
            op: string | null;
            origin: string;
            rx: string;
            attrs: string;
        }>({ turn_id: failed.turnId });
        assert.equal(
            rows.some(({ origin, op }) => origin === "model" && op === "read"),
            true,
            "the retrieval dispatches bodyless after its annotation",
        );
        assert.equal(rows.some(({ origin, op }) => origin === "model" && op === "error"), false);
        assert.equal(rows.filter(({ origin, op }) => origin === "model" && op === "note").length, 2, "the annotation and explicit NOTE are separate memories");
        const sources = await db.test_turn_sources.all<{ turn_id: number; kind: string; content: string }>({ session_id: sessionId });
        const turnOps = sources.find((row) => row.turn_id === failed.turnId && row.kind === "ops");
        assert.ok(turnOps, "the admitted source remains durable independently of result rows");
        assert.match(
            turnOps.content,
            /@et6xE/,
            "the durable turnOps row preserves the submitted program exactly",
        );

        const recovery = await engine.runTurn({
            provider,
            workspaceId,
            sessionId,
            loopId,
            messages: [{ role: "user", content: "inspect the code" }],
        });
        const packetRow = await db.test_get_packet.get<{ packet: string }>({ id: recovery.turnId });
        const packet = JSON.parse(packetRow?.packet ?? "{}");
        const log = packetSection(packet, "log");
        assert.match(packetSection(packet, "emission-history"), /2286<@et6xE>/u, "pasted text is literal memory");
        assert.doesNotMatch(packetSection(packet, "notices"), /takes no body|not used/u, "normalization adds no repair lecture");
        assert.doesNotMatch(
            log,
            /@et6xE/,
            "the annotation body is not duplicated in its paired receipt",
        );
    } finally {
        await db.close();
    }
});

test("{§matcher-prefix-claims} a bounded malformed operation defers same-turn completion until the model observes it", async () => {
    const { db, workspaceId, sessionId, loopId, engine } = await setup();
    try {
        const provider = new AttemptWitness({
            contextWindow: 100_000,
            responses: [
                mcpMockTurn("await plurnk.find({\"path\":\"**\",\"pattern\":\"/unterminated[\"});\n\nawait plurnk.send({\"text\":\"done\"});"),
            ],
        });

        const result = await engine.runTurn({
            provider,
            workspaceId,
            sessionId,
            loopId,
            messages: [{ role: "user", content: "search" }],
        });

        assert.equal(result.emissionAttempts, 1);
        assert.equal(result.status, 102, "the malformed operation's result keeps the turn non-terminal");
        assert.ok(
            result.outcomes.some(({ op, status }) => op === "find" && status === 400),
            "the fumbled matcher is the FIND's own refusal, an unseen failure that defers completion",
        );
        assert.ok(
            result.outcomes.some(({ op, status }) => op === "send" && status === 200),
            "delivery is independent of the unseen failure ({§loop-completion})",
        );
        const rows = await db.test_log_entries_by_turn.all<{
            sequence: number;
            status_rx: number;
            op: string;
            origin: string;
        }>({ turn_id: result.turnId });
        const authored = rows.filter(({ origin }) =>
            origin === "model");
        assert.deepEqual(
            authored.map(({ op, status_rx }) => ({ op, status_rx })),
            [
                { op: "find", status_rx: 400 },
                { op: "send", status_rx: 200 },
            ],
        );
    } finally {
        await db.close();
    }
});

test("{§matcher-prefix-claims}: a malformed COPY statement preserves siblings, source evidence, and the actual parser diagnostic", async () => {
    const { db, workspaceId, sessionId, loopId, engine } = await setup();
    try {
        await seedEntryWithChannel(db, {
            workspaceId, scheme: "workspace", pathname: "/src.md",
            content: "one\ntwo\nthree", mimetype: "text/markdown",
        });
        const expectedRetained = [
            'plurnk.note({"text":"Unexecuted interstitial text."})',
            'plurnk.read({"path":"workspace:///src.md","range":"1"})',
            'plurnk.read({"path":"workspace:///src.md","range":"3"})',
        ].join("\n\n");
        const provider = new AttemptWitness({
            contextWindow: 100_000,
            responses: [
                {
                    assistant: {
                        content: "Unexecuted interstitial text.",
                        reasoning: null,
                        finishReason: "tool_calls",
                        toolCalls: [
                            ...mcpToolCalls('await plurnk.read({"path":"workspace:///src.md","range":"1"});'),
                            { id: "bad_copy", name: "mcp", arguments: { server: "plurnk", tool: "copy", arguments: { from: "workspace:///src.md" } } },
                            ...mcpToolCalls('await plurnk.read({"path":"workspace:///src.md","range":"3"});'),
                        ],
                    },
                },
                valid(),
            ],
        });
        const context = { workspaceId, sessionId, loopId };
        const first = await engine.runTurn({ ...context, provider, messages: [] });
        assert.equal(first.status, 102);
        assert.deepEqual(first.outcomes.map(({ op, status }) => [op, status]), [["note", 200], ["read", 200], ["read", 200], [null, 400]], "the interstitial text is the turn's NOTE beside the operations ({§outside-text})");
        const { sequence } = (await db.test_get_turn.get<{ sequence: number }>({ id: first.turnId }))!;
        const [readSource] = PlurnkParser.parseStatements(`await plurnk.read({"path":"ops://subject/1/${sequence}","range":"1,-1"});`).items;
        assert.ok(readSource.kind === "statement");
        // Source identity never depends on the reader ({§turn-source-resources}); the subject's next packet is under test.
        const observer = await insertSession(db, workspaceId, null, "observer");
        const retained = await clientRead(engine, db, { workspaceId, sessionId: observer, statement: readSource.statement });
        assert.equal(retained.status, 200);
        assert.ok("content" in retained);
        assert.equal(retained.content, expectedRetained, "admitted statements are preserved canonically in ops");
        const entries = await db.test_list_entries_by_workspace_workspace_pathname.all<{ pathname: string }>({ workspace_id: workspaceId });
        assert.equal(entries.some(({ pathname }) => pathname === "/slice.md" || pathname === "/to"), false);

        const next = await engine.runTurn({ ...context, provider, messages: [] });
        const packet = JSON.parse((await db.test_get_packet.get<{ packet: string }>({ id: next.turnId }))!.packet);
        assert.equal(logEntries(packet).filter(({ status }) => status === 400).length, 0, "stateless syntax refusals stay out of the active Log");
        const notices = packetSection(packet, "notices");
        const parsedNotices = JSON.parse(notices) as Array<{ message?: string; position?: unknown }>;
        assert.match(parsedNotices[0]?.message ?? "", /400: copy requires both from and to targets\./u);
        assert.deepEqual(parsedNotices[0]?.position, { type: "content-offset", line: 2, column: 0 });
        assert.equal(notices.includes("attempt"), false, "the attempt never reaches the model's packet");
        // {§parse-recovery} The row records the statement the parser refused, as written; the packet shows the model nothing new.
        const [refused] = await db.test_log_entries_by_session_op_full.all<{ attrs: string; rx: string }>({ session_id: sessionId, op: "error" });
        const problem = (JSON.parse(refused.rx) as { problem: Record<string, unknown> }).problem;
        assert.equal(problem.type, "https://problems.plurnk.xyz/grammar/parser/invalid-expression-syntax");
        assert.equal(problem.detail, "copy requires both from and to targets.");
        assert.equal(problem.siblingsRetained, true);
        assert.equal(problem.line, 2);
        assert.equal(problem.column, 0);
        const attempt = (JSON.parse(refused.attrs) as { attempt?: { verb: string; text: string } }).attempt;
        assert.equal(attempt?.verb, "copy");
        assert.equal(attempt?.text, 'plurnk.copy({"from":"workspace:///src.md"})');
        assert.equal(Object.hasOwn(problem, "attempt"), false);
    } finally { await db.close(); }
});

test("{§op-shapes} a malformed COPY destination cannot dispatch or materialize", async () => {
    const { db, workspaceId, sessionId, loopId, engine } = await setup();
    try {
        await seedEntryWithChannel(db, {
            workspaceId,
            scheme: "workspace",
            pathname: "/src.md",
            content: "one\ntwo\nthree",
            mimetype: "text/markdown",
        });
        const provider = new AttemptWitness({
            contextWindow: 100_000,
            responses: [{
                assistant: {
                    content: "",
                    reasoning: null,
                    finishReason: "tool_calls",
                    toolCalls: [
                        {
                            id: "bad_copy_dest",
                            name: "mcp",
                            arguments: {
                                server: "plurnk",
                                tool: "copy",
                                arguments: {
                                    from: { path: "workspace:///src.md", range: "2,3" },
                                    to: { path: "workspace:///slice.md", range: "invalid" },
                                },
                            },
                        },
                        ...mcpToolCalls("await plurnk.note({\"text\":\"inspect the copy result\"});"),
                    ],
                },
            }],
        });

        const result = await engine.runTurn({
            provider,
            workspaceId,
            sessionId,
            loopId,
            messages: [{ role: "user", content: "copy lines two and three" }],
        });

        assert.equal(result.emissionAttempts, 1, "the bounded interior error retains the surrounding turn");
        assert.equal(result.status, 102);
        const rows = await db.test_log_entries_by_turn.all<{ op: string; origin: string; status_rx: number }>({
            turn_id: result.turnId,
        });
        assert.equal(
            rows.some(({ op, origin }) => op === "copy" && origin === "model"),
            false,
            "the malformed selection never becomes a dispatchable COPY AST",
        );
        assert.ok(
            rows.some(({ op, origin, status_rx }) => op === "error" && origin === "model" && status_rx === 400),
            "the destination admission error remains observable",
        );
        const entries = await db.test_list_entries_by_workspace_workspace_pathname.all<{ scheme: string; pathname: string }>({
            workspace_id: workspaceId,
        });
        assert.equal(entries.some(({ pathname }) => pathname === "/slice.md"), false);
        assert.equal(entries.some(({ pathname }) => pathname === "/slice.md%3C0%3E:"), false);
        const source = await db.test_get_channel_by_pathname_scheme.get<{ content: string }>({
            pathname: "/src.md",
            scheme: "workspace",
            name: "body",
        });
        assert.equal(source?.content, "one\ntwo\nthree", "admission fails before any source or destination mutation");
    } finally {
        await db.close();
    }
});

test("{§op-shapes} two WAITs keep the single-turn boundary: the program is admitted whole", async () => {
    const { db, workspaceId, sessionId, loopId, engine } = await setup();
    try {
        const provider = new AttemptWitness({
            contextWindow: 100_000,
            responses: [
                mcpMockTurn("await plurnk.wait({\"text\":\"Wait.\"});\n\nawait plurnk.wait({\"text\":\"Continue the task.\"});\n\nawait plurnk.edit({\"path\":\"workspace:///two-waits.md\",\"content\":\"value\"});"),
            ],
        });

        const result = await engine.runTurn({
            provider,
            workspaceId,
            sessionId,
            loopId,
            messages: [{ role: "user", content: "do the task" }],
        });

        assert.equal(result.emissionAttempts, 1, "the first emission is admitted");
        const attempts = await db.test_turn_attempts.all<{ accepted: number; parse_errors: string }>({ turn_id: result.turnId });
        assert.deepEqual(attempts.map(({ accepted, parse_errors }) => [accepted, JSON.parse(parse_errors)]), [[1, []]]);
        const rows = await db.test_log_entries_by_turn.all<{
            op: string;
            origin: string;
        }>({ turn_id: result.turnId });
        assert.equal(rows.filter(({ op, origin }) => op === "edit" && origin === "model").length, 1, "the operation beside the two WAITs ran");
        assert.equal(rows.filter(({ op }) => op === "wait").length, 2, "each WAIT is a row of the one admitted turn");
    } finally {
        await db.close();
    }
});

test("{§parse-recovery}: a boundary lost after a statement is a row, not a resample: the prefix runs and the next packet carries the lexer's reason", async () => {
    const { db, workspaceId, sessionId, loopId, engine } = await setup();
    try {
        const body = "The example:\n\nawait plurnk.ts(\"const value = 42;\");\n\nVerified.";
        const corrected = `await plurnk.done({"text":${JSON.stringify(body)}});`;
        const provider = new AttemptWitness({
            contextWindow: 100_000,
            responses: [
                {
                    assistant: {
                        content: "",
                        reasoning: null,
                        finishReason: "tool_calls",
                        toolCalls: [
                            ...mcpToolCalls("await plurnk.edit({\"path\":\"workspace:///before-loss.md\",\"content\":\"kept\"});"),
                            { id: "lost_1", name: "mcp", arguments: "{\"server\":\"plurnk\",\"tool\":\"send\",\"arguments\":{\"target\":\"session://reviewer" },
                        ],
                    },
                },
                mcpMockTurn(corrected),
            ],
        });
        const result = await engine.runLoop({
            provider, workspaceId, sessionId, loopId,
            messages: [{ role: "user", content: "Report the result with its code example." }],
        });
        assert.equal(result.result.status, 200);
        assert.equal(result.turnIds.length, 3, "initialization, the admitted turn with its loss, and the reply");
        const [, lossTurn, replyTurn] = result.turnIds;
        const attempts = await db.test_turn_attempts.all<{ accepted: number; parse_errors: string }>({ turn_id: lossTurn });
        assert.deepEqual(attempts.map(({ accepted, parse_errors }) => [accepted, JSON.parse(parse_errors).map(({ line, column, source }: { line: number; column: number; source: string }) => ({ line, column, source }))]), [[1, [{
            line: 2, column: 0, source: "parser",
        }]]], "one admitted attempt, the tail preserved as its diagnostic");
        const [{ message }] = JSON.parse(attempts[0].parse_errors) as [{ message: string }];
        assert.equal(provider.packets.length, 2, "no private resample: the loss is the model's to see");
        assert.ok(provider.packets[1]?.includes(message), "the next packet carries the parser-owned boundary diagnosis");
        const replyAttempts = await db.test_turn_attempts.all<{ accepted: number }>({ turn_id: replyTurn });
        assert.deepEqual(replyAttempts.map(({ accepted }) => accepted), [1]);
        const rows = await db.engine_render_log.all<{ op: string; origin: string; tx: string; rx: string }>({ session_id: sessionId });
        assert.equal(rows.filter(({ op, origin }) => op === "edit" && origin === "model").length, 1, "the statement that closed before the loss ran");
        assert.equal(rows.filter(({ op, origin }) => op === "done" && origin === "model").length, 1);
        assert.equal(rows.some(({ op }) => op === "error"), false, "stateless parse-recovery error rows stay out of the active Log");
        const lossRows = await db.test_log_entries_by_turn.all<{ op: string; origin: string; rx: string }>({ turn_id: lossTurn });
        const loss = lossRows.find(({ op, origin }) => op === "error" && origin === "model");
        assert.ok(loss, "the loss is a durable failed row");
        assert.equal(JSON.parse(loss.rx).problem?.detail, message);
        const entries = await db.test_list_entries_by_workspace_workspace_pathname.all<{ pathname: string }>({ workspace_id: workspaceId });
        assert.equal(entries.some(({ pathname }) => pathname === "/before-loss.md"), true);
        const send = rows.find(({ op, origin }) => op === "done" && origin === "model");
        assert.equal(JSON.parse(send!.tx).body?.raw, body, "the durable message retains the complete literal body");
    } finally { await db.close(); }
});

test("{§emission-admission} exhausted private attempts expose the latest response and the parser's diagnostic on one recovery turn", async () => {
    const { db, workspaceId, sessionId, loopId, engine } = await setup();
    try {
        const provider = new AttemptWitness({
            contextWindow: 100_000,
            responses: [
                rejectedCall('{"server":"plurnk","tool":"read","arguments":{"path":"workspace:///first-private-invalid'),
                rejectedCall('{"server":"plurnk","tool":"read","arguments":{"path":"file:///main.go'),
                continuing("recovered"),
                valid("finished"),
            ],
        });
        const generate = provider.generate.bind(provider);
        let providerCalls = 0;
        provider.generate = async (args) => {
            providerCalls++;
            if (providerCalls === 3) {
                const rows = await db.engine_render_log.all<{ initial_folded: string; folded: string; attrs: string }>({ session_id: sessionId });
                const rejectedMirror = rows.find((row) => JSON.parse(row.attrs).kind === "emissionAttempt");
                assert.equal(rejectedMirror?.initial_folded, "[[1,-1]]", "the recovery packet does not require durably visible malformed content");
                assert.equal(rejectedMirror?.folded, "[]", "initial suppression does not trim the rejected program");
            }
            return await generate(args);
        };

        const result = await engine.runLoop({
            provider,
            workspaceId,
            sessionId,
            loopId,
            maxStrikes: 3,
            messages: [{ role: "user", content: "do the task" }],
        });

        assert.equal(result.result.status, 200);
        assert.equal(result.reason, "external", "the completed message concludes through the ordinary loop lifecycle");
        assert.equal(result.turnIds.length, 4, "initialization, rejected, informed recovery, and final turns are durable");
        assert.equal(provider.packets.length, 4);
        assert.equal(new Set(provider.packets.slice(0, 2)).size, 1, "private attempts retain one exact packet");
        assert.notEqual(provider.packets[2], provider.packets[1], "the informed recovery has its own packet");
        assert.match(provider.packets[2], /Response rejected before dispatch; no operations were performed\./);
        assert.match(provider.packets[2], /file:\/\/\/main\.go/);
        assert.doesNotMatch(provider.packets[2], /first private invalid|first-private-invalid/);
        // {§emission-admission} — the informed turn carries the parser's diagnostic and position.
        const informedUser = (JSON.parse(provider.packets[2]) as Array<{ role: string; content: string }>).find((m) => m.role === "user")!.content;
        assert.match(informedUser, /Parser: .+"position":\{"type":"content-offset","line":\d+,"column":\d+\}/, "the parser's diagnosis reaches the informed turn");
        assert.doesNotMatch(provider.packets[3], /file:\/\/\/main\.go/, "the rejected emission is projected only into its recovery packet");

        const [, failedTurnId, recoveryTurnId, finalTurnId] = result.turnIds;
        const failedTurn = await db.test_get_turn.get<{ status: number; packet: string }>({ id: failedTurnId });
        assert.equal(failedTurn?.status, 102);
        assert.equal((JSON.parse(failedTurn?.packet ?? "{}") as { assistant?: unknown }).assistant, undefined);
        const recoveryTurn = await db.test_get_turn.get<{ status: number }>({ id: recoveryTurnId });
        assert.equal(recoveryTurn?.status, 102);
        const finalTurn = await db.test_get_turn.get<{ status: number }>({ id: finalTurnId });
        assert.equal(finalTurn?.status, 200);

        const firstAttempts = await db.test_turn_attempts.all<{ accepted: number }>({ turn_id: failedTurnId });
        const recoveryAttempts = await db.test_turn_attempts.all<{ accepted: number }>({ turn_id: recoveryTurnId });
        assert.deepEqual(firstAttempts.map(({ accepted }) => accepted), [0, 0]);
        assert.deepEqual(recoveryAttempts.map(({ accepted }) => accepted), [1]);

        const rows = await db.engine_render_log.all<{
            turn_seq: number;
            origin: string;
            op: string | null;
            rx: string;
            initial_folded: string;
            folded: string;
            attrs: string;
        }>({ session_id: sessionId });
        const rejectedMirror = rows.find((row) => JSON.parse(row.attrs).kind === "emissionAttempt");
        assert.ok(rejectedMirror !== undefined);
        assert.equal(rejectedMirror.turn_seq, 2, "the rejected emission belongs to the first packet-bearing turn");
        assert.equal(rejectedMirror.initial_folded, "[[1,-1]]", "the rejected model item remains durably body-suppressed");
        assert.equal(rejectedMirror.folded, "[]", "the rejected program remains readable");
        assert.match(rejectedMirror.rx, /file:\/\/\/main\.go/);
        assert.equal(rows.filter((row) => row.origin === "model" && row.op === "read").length, 0, "no rejected operation dispatches");
        assert.equal(rows.filter((row) => row.op === "error").length, 0, "the lifeline does not fabricate an operation failure");
    } finally {
        await db.close();
    }
});

class GarbageProvider extends AttemptWitness {
    garbage: number;
    readonly #kind: "invalid_response" | "generation_failed";
    constructor(garbage: number, responses: ConstructorParameters<typeof AttemptWitness>[0]["responses"], kind: "invalid_response" | "generation_failed" = "invalid_response") {
        super({ contextWindow: 100_000, responses });
        this.garbage = garbage;
        this.#kind = kind;
    }
    override async generate(...args: Parameters<AttemptWitness["generate"]>): ReturnType<AttemptWitness["generate"]> {
        if (this.garbage > 0) {
            this.garbage -= 1;
            const accounting = { provider: "provider:mock", model: this.model, outcome: "error" as const, cost: { kind: "unknown" as const, reason: "torn frame" } };
            const settle = await args[0].observeRequest?.({ provider: "provider:mock", model: this.model });
            await settle?.(accounting);
            throw this.#kind === "invalid_response"
                ? new ProviderError("mock", "invalid_response", "Failed to process successful response", { accounting: [accounting] })
                : new ProviderError("mock", "generation_failed", "The provider ended generation with an error (MALFORMED_FUNCTION_CALL).", {
                    accounting: [accounting], extensions: { stage: "provider-response", finishReason: "error", rawFinishReason: "MALFORMED_FUNCTION_CALL" },
                });
        }
        return super.generate(...args);
    }
}

test("{§provider-failure-normalization} {§engine-rails} a provider-declared generation error strikes like an invalid response and is never re-issued; the loop continues", async () => {
    const { db, workspaceId, sessionId, loopId, engine } = await setup();
    // A recovery wait here would last a minute, past the runner's bound: a loop that ends in seconds took none.
    const priorBackoff = process.env.PLURNK_SERVICE_PROVIDER_RECOVERY_BACKOFF_MS;
    process.env.PLURNK_SERVICE_PROVIDER_RECOVERY_BACKOFF_MS = "60000";
    try {
        const provider = new GarbageProvider(1, [
            valid("done"),
        ], "generation_failed");
        const settledIds: number[] = [];
        const started = Date.now();
        const result = await engine.runLoop({
            provider, workspaceId, sessionId, loopId,
            maxStrikes: 3,
            messages: [{ role: "user", content: "do the task" }],
            onSettled: (id) => { settledIds.push(id); },
        });
        assert.equal(result.result.status, 200, "one generation error is one strike, never a loop death");
        assert.equal(result.reason, "external");
        assert.ok(Date.now() - started < 20_000, "no provider recovery wait: the next turn asks again at once");
        const problems = (await db.test_log_entries_by_loop.all<{ id: number; op: string | null; rx: string }>({ loop_id: loopId }))
            .filter(({ op }) => op === "error");
        const generationRow = problems.find(({ rx }) => rx.includes("generation-failed") && rx.includes("MALFORMED_FUNCTION_CALL"));
        assert.ok(generationRow !== undefined, "the failed attempt is durable with its raw finish reason");
        assert.ok(settledIds.includes(generationRow.id), "settled generation_failed row notifies live log/entry observers immediately");
    } finally {
        if (priorBackoff === undefined) delete process.env.PLURNK_SERVICE_PROVIDER_RECOVERY_BACKOFF_MS;
        else process.env.PLURNK_SERVICE_PROVIDER_RECOVERY_BACKOFF_MS = priorBackoff;
        await db.close();
    }
});

test("{§provider-failure-normalization} {§engine-rails} three consecutive generation errors strike out through the rail", async () => {
    const { db, workspaceId, sessionId, loopId, engine } = await setup();
    try {
        const provider = new GarbageProvider(3, [
            valid("never reached"),
        ], "generation_failed");
        const settledIds: number[] = [];
        const result = await engine.runLoop({
            provider, workspaceId, sessionId, loopId,
            maxStrikes: 3,
            messages: [{ role: "user", content: "do the task" }],
            onSettled: (id) => { settledIds.push(id); },
        });
        assert.equal(result.reason, "strike_threshold");
        assert.equal(result.result.status, 500);
        assert.equal(
            result.result.problem?.detail,
            "The loop reached its strike threshold after 3 model turns because consecutive turns failed: The provider ended generation with an error (MALFORMED_FUNCTION_CALL).",
            "the terminal strike-threshold problem names the streak and preserves the crossing provider failure detail",
        );
        const problems = (await db.test_log_entries_by_loop.all<{ id: number; op: string | null; source: string | null }>({ loop_id: loopId }))
            .filter(({ op }) => op === "error");
        const providerProblemIds = problems.filter((row) => row.source === "provider").map((row) => row.id);
        assert.equal(providerProblemIds.length, 3);
        for (const id of providerProblemIds) {
            assert.ok(settledIds.includes(id), `strike turn provider error row ${id} notified live observers`);
        }
        assert.equal(provider.garbage, 0);
    } finally { await db.close(); }
});

test("{§engine-rails} Contract Strikes: one invalid provider response strikes; the loop continues", async () => {
    const { db, workspaceId, sessionId, loopId, engine } = await setup();
    try {
        const provider = new GarbageProvider(1, [
            valid("done"),
        ]);
        const result = await engine.runLoop({
            provider, workspaceId, sessionId, loopId,
            maxStrikes: 3,
            messages: [{ role: "user", content: "do the task" }],
        });
        assert.equal(result.result.status, 200, "one torn frame is one strike, never a loop death");
        assert.equal(result.reason, "external", "the loop concluded through its ordinary lifecycle");
    } finally { await db.close(); }
});

test("{§engine-rails} Contract Strikes: three consecutive invalid provider responses strike out", async () => {
    const { db, workspaceId, sessionId, loopId, engine } = await setup();
    try {
        const provider = new GarbageProvider(3, [
            valid("never reached"),
        ]);
        const result = await engine.runLoop({
            provider, workspaceId, sessionId, loopId,
            maxStrikes: 3,
            messages: [{ role: "user", content: "do the task" }],
        });
        assert.equal(result.reason, "strike_threshold", "sustained provider garbage ends through the rail");
        assert.equal(result.result.status, 500);
        assert.equal(provider.garbage, 0, "all three violations were spent crossing the threshold");
    } finally { await db.close(); }
});

test("{§engine-rails} Contract Strikes: consecutive emission exhaustions strike out at three; a clean turn clears", async () => {
    const { db, workspaceId, sessionId, loopId, engine } = await setup();
    try {
        const cut = rejectedCall('{"server":"plurnk","tool":"read","arguments":{"path":"workspace:///no-ops-here');
        const good = (body: string) => continuing(body);
        const done = valid("finished");
        // Two exhaustions (2 attempts each), a clean turn clearing the streak,
        // then three consecutive exhaustions striking out on the third.
        const provider = new AttemptWitness({
            contextWindow: 100_000,
            responses: [
                cut, cut, // exhaustion 1 -> strike 1
                cut, cut, // exhaustion 2 -> strike 2
                good("recovered"), // clean turn -> streak clears
                cut, cut, // strike 1
                cut, cut, // strike 2
                cut, cut, // strike 3 -> out
                done, // never reached
            ],
        });
        const result = await engine.runLoop({
            provider, workspaceId, sessionId, loopId,
            maxStrikes: 3,
            messages: [{ role: "user", content: "do the task" }],
        });
        assert.equal(result.reason, "strike_threshold", "the rail, not a bespoke terminal, ends the loop");
        assert.equal(result.result.status, 500);
        assert.equal(provider.packets.length, 11, "the third consecutive exhaustion crossed; the queued conclusion was never requested");
    } finally { await db.close(); }
});
test("{§emission-admission} a frame exhaustion shares prior contract strikes and retains evidence without another request", async () => {
    const { db, workspaceId, sessionId, loopId, engine } = await setup();
    try {
        const rejected = rejectedCall('{"server":"plurnk","tool":"read","arguments":{"path":"workspace:///unfinished');
        const struck: MockResponse = {
            assistant: {
                content: "",
                reasoning: null,
                finishReason: "tool_calls",
                toolCalls: [
                    ...mcpToolCalls("await plurnk.read({\"path\":\"workspace:///absent\"});"),
                    { id: "bad_copy", name: "mcp", arguments: { server: "plurnk", tool: "copy", arguments: { from: "workspace:///a" } } },
                ],
            },
        };
        const provider = new AttemptWitness({
            contextWindow: 100_000,
            responses: [
                struck,
                struck,
                rejected, rejected,
                valid("Not requested."),
            ],
        });
        const result = await engine.runLoop({ provider, workspaceId, sessionId, loopId, maxStrikes: 3, messages: [] });
        assert.equal(result.result.status, 500);
        assert.equal(result.reason, "strike_threshold");
        assert.equal(provider.packets.length, 4, "two admitted struck turns plus two private attempts; no fourth engine turn");
        assert.equal(new Set(provider.packets.slice(2)).size, 1, "private resampling remains cache-stable");
        const attempts = await db.test_turn_attempts.all<{ accepted: number; parse_errors: string }>({ turn_id: result.turnIds.at(-1) });
        assert.deepEqual(attempts.map(({ accepted }) => accepted), [0, 0]);
        for (const attempt of attempts) assert.deepEqual(JSON.parse(attempt.parse_errors).map(({ line, column, source }: { line: number; column: number; source: string }) => ({ line, column, source })), [{
            line: 1, column: 0, source: "parser",
        }], "the undelivered diagnostic remains in forensic evidence");
        const [{ message }] = JSON.parse(attempts[0].parse_errors) as [{ message: string }];
        assert.ok(provider.packets.every((packet) => !packet.includes(message)), "the terminating exhaustion cannot deliver a future recovery packet");
    } finally { await db.close(); }
});

test("{§turn-source-resources} digest preserves rejected emissions as forensic artifacts without putting them in the accepted packet", async () => {
    // The surveys are the initialization program; with the preview off there is none and no digest stem for it.
    const priorFiles = process.env.PLURNK_SERVICE_FILES_ITEMS;
    process.env.PLURNK_SERVICE_FILES_ITEMS = "-1";
    try {
        const dir = await mkdtemp(join(tmpdir(), "plurnk-emission-digest-"));
        const dbPath = join(dir, "plurnk.db");
        const digestDir = join(dir, "digest");
        const { db, workspaceId, sessionId, loopId, engine } = await setup(dbPath);
        // A workspace entry, so the workspace survey selects something and the initialization program exists.
        await seedEntryWithChannel(db, { workspaceId, scheme: "workspace", pathname: "/note.md", channel: "body", content: "a note", mimetype: "text/markdown" });
        const rejected = "### log:///1/1/2/read (workspace:///😀rejected) · 10\n1:😀rejected bytes";
        try {
            const provider = new AttemptWitness({
                contextWindow: 100_000,
                responses: [
                    invalid(rejected, requestUsage(10, 2), "rejected reasoning"),
                    valid("accepted bytes", requestUsage(10, 3)),
                ],
            });
            await engine.runTurn({
                provider,
                workspaceId,
                sessionId,
                loopId,
                messages: [{ role: "user", content: "do the task" }],
            });
        } finally {
            await db.close();
        }

        try {
            Digest.run({ openEvidence: EvidenceReader.open, dbPath, digestDir });
            const stems = await digestStems(digestDir);
            assert.equal(
                await readFile(join(digestDir, `${stems[1]}.attempt001.rejected.assistant.md`), "utf8"),
                rejected,
            );
            const rejectedResponse = JSON.parse(
                await readFile(join(digestDir, `${stems[1]}.attempt001.rejected.response.json`), "utf8"),
            ) as { assistant?: { content?: string } };
            assert.equal(rejectedResponse.assistant?.content, rejected);
            const parseErrors = JSON.parse(
                await readFile(join(digestDir, `${stems[1]}.attempt001.rejected.parse-errors.json`), "utf8"),
            ) as Array<{ line?: number; column?: number; source?: string }>;
            assert.deepEqual(
                { line: parseErrors[0]?.line, column: parseErrors[0]?.column, source: parseErrors[0]?.source },
                { line: 1, column: 1, source: "harness" },
                "the persisted digest evidence retains the boundary's coordinates",
            );
            assert.equal(
                await readFile(join(digestDir, `${stems[1]}.assistant.md`), "utf8"),
                'plurnk.done({"text":"accepted bytes"})',
            );
            const markdown = await readFile(join(digestDir, "digest.md"), "utf8");
            assert.match(markdown, /rejected-emissions=1\/2/);
            assert.doesNotMatch(markdown, /rejected bytes/, "rejected content stays out of the accepted-turn waterfall");
            const reasoning = await readFile(join(digestDir, "reasoning.md"), "utf8");
            assert.match(reasoning, /Attempt 1 - rejected/);
            assert.match(reasoning, /rejected reasoning/);
            assert.match(reasoning, /only the harness writes the log/, "the rejected attempt's own diagnostic is in the reasoning chronology");
            assert.match(reasoning, /Attempt 2 - admitted/);
            const json = JSON.parse(await readFile(join(digestDir, "digest.json"), "utf8")) as {
                turn_attempts: Array<{ accepted: boolean }>;
            };
            assert.deepEqual(json.turn_attempts.map(({ accepted }) => accepted), [false, true]);
        } finally {
            await rm(dir, { recursive: true, force: true });
        }
    } finally {
        if (priorFiles === undefined) delete process.env.PLURNK_SERVICE_FILES_ITEMS; else process.env.PLURNK_SERVICE_FILES_ITEMS = priorFiles;
    }
});

test("{§engine-rails} a provider outage after a rejected emission is absorbed inside the turn and every issued call stays durable", async () => {
    const { db, workspaceId, sessionId, loopId, engine } = await setup();
    try {
        const provider = new AttemptWitness({
            contextWindow: 100_000,
            responses: [
                rejectedCall('{"server":"plurnk","tool":"read","arguments":{"path":"workspace:///rejected-before-outage', requestUsage(10, 2)),
                valid("done", requestUsage(10, 2)),
            ],
        });
        const realGenerate = provider.generate.bind(provider);
        let calls = 0;
        provider.generate = async (args) => {
            calls++;
            if (calls === 2) {
                provider.packets.push(JSON.stringify(args.messages));
                const accounting: ProviderRequestAccounting = {
                    provider: "provider:mock",
                    model: provider.model,
                    outcome: "error",
                    cost: { kind: "unknown", reason: "provider went offline before reporting monetary evidence" },
                };
                const settle = await args.observeRequest?.({ provider: accounting.provider, model: accounting.model });
                await settle?.(accounting);
                throw new ProviderError("mock", "network_failure", "provider went offline", { accounting: [accounting] });
            }
            return await realGenerate(args);
        };

        const turn0 = await engine.runTurn({
            provider,
            workspaceId,
            sessionId,
            loopId,
            messages: [{ role: "user", content: "do the task" }],
        });
        assert.equal(turn0.status, 200, "the outage is absorbed: the turn completes on the re-issued call");
        assert.equal(turn0.providerParked, false);

        assert.equal(provider.packets.length, 3, "the rejected attempt, the outage, and the recovered call");
        assert.equal(
            new Set(provider.packets).size,
            1,
            "invalid-emission and outage recovery both preserve the exact same-packet request",
        );
        const turn = await db.test_latest_model_turn_in_loop.get<{ id: number }>({ loop_id: loopId });
        const requests = await db.test_provider_requests.all<{
            outcome: string;
            usage_input: number | null;
            cost_kind: string;
            cost_amount: string | null;
            cost_reason: string | null;
        }>({ turn_id: turn!.id });
        assert.deepEqual(requests.map(({ outcome, usage_input, cost_kind, cost_amount, cost_reason }) => ({
            outcome,
            input: usage_input,
            cost: cost_kind === "unknown" ? cost_reason : cost_amount,
        })), [
            { outcome: "response", input: 10, cost: "0.012" },
            { outcome: "error", input: null, cost: "provider went offline before reporting monetary evidence" },
            { outcome: "response", input: 10, cost: "0.012" },
        ]);
        const accounting = (await engine.loopUsage(loopId)).accounting;
        assert.equal(accounting.costUsd, null, "the response-less failure leaves the total unknown");
        assert.equal(accounting.knownCostUsd, "0.024", "the expressible subtotal survives");
        assert.equal(accounting.usage, null);
        assert.equal(accounting.knownUsage?.inputTokens, 20);
        const attempts = await db.test_turn_attempts.all<{
            state: "response" | "error";
            accepted: number | null;
            failure: string | null;
        }>({ turn_id: turn!.id });
        assert.deepEqual(attempts.map(({ state, accepted }) => ({ state, accepted })), [
            { state: "response", accepted: 0 },
            { state: "error", accepted: null },
            { state: "response", accepted: 1 },
        ]);
        assert.equal(JSON.parse(attempts[1].failure!).status, 503);
    } finally {
        await db.close();
    }
});

test("{§emission-admission} a classified provider error retains billed usage and authoritative charge without a fabricated response", async () => {
    const { db, workspaceId, sessionId, loopId, engine } = await setup();
    try {
        const provider = new AttemptWitness({ contextWindow: 100_000, responses: [] });
        provider.generate = async (args) => {
            const accounting: ProviderRequestAccounting = {
                provider: "provider:plurnk",
                model: provider.model,
                outcome: "error",
                status: 422,
                usage: requestUsage(8, 3, 0, 2),
                cost: {
                    kind: "charged",
                    amount: { amount: "0.00000042", currency: "XMR" },
                    usdEquivalent: "0.000071",
                    source: "plurnk endpoint settlement",
                },
            };
            const settle = await args.observeRequest?.({ provider: accounting.provider, model: accounting.model });
            await settle?.(accounting);
            throw new ProviderError(
                "plurnk",
                "request_rejected",
                "The endpoint rejected the billed emission.",
                {
                    status: 422,
                    accounting: [accounting],
                },
            );
        };

        await assert.rejects(
            () => engine.runTurn({
                provider,
                workspaceId,
                sessionId,
                loopId,
                messages: [{ role: "user", content: "do the task" }],
            }),
            (error: unknown) => {
                assert.ok(error instanceof OperationFailureError);
                assert.equal(error.result.status, 422);
                return true;
            },
        );

        const turn = await db.test_latest_model_turn_in_loop.get<{ id: number }>({ loop_id: loopId });
        const request = (await db.test_provider_requests.all<{
            outcome: string;
            status: number;
            usage_input: number;
            usage_output_text: number;
            usage_input_cache_read: number;
            cost_kind: string;
            cost_amount: string;
            cost_currency: string;
            cost_usd_equivalent: string;
        }>({ turn_id: turn!.id }))[0];
        assert.equal(request.outcome, "error");
        assert.equal(request.status, 422);
        assert.equal(request.usage_input, 8);
        assert.equal(request.usage_output_text, 3);
        assert.equal(request.usage_input_cache_read, 2);
        assert.equal(request.cost_kind, "charged");
        assert.equal(request.cost_amount, "0.00000042");
        assert.equal(request.cost_currency, "XMR");
        assert.equal(request.cost_usd_equivalent, "0.000071");
        assert.equal((await engine.loopUsage(loopId)).accounting.costUsd, "0.000071");

        const attempts = await db.test_turn_attempts.all<{
            state: string;
            response: string | null;
            failure: string;
        }>({ turn_id: turn!.id });
        assert.equal(attempts.length, 1);
        assert.equal(attempts[0].state, "error");
        assert.equal(attempts[0].response, null);
        assert.equal(JSON.parse(attempts[0].failure).status, 422);
    } finally {
        await db.close();
    }
});

test("{§provider-surface} Core rejects a ProviderError whose accounting differs from its observed physical requests", async () => {
    const { db, workspaceId, sessionId, loopId, engine } = await setup();
    try {
        const provider = new AttemptWitness({ contextWindow: 100_000, responses: [] });
        const requestAccounting: ProviderRequestAccounting = {
            provider: "provider:mock",
            model: provider.model,
            outcome: "error",
            status: 503,
            cost: { kind: "unknown", reason: "provider supplied no monetary evidence" },
        };
        provider.generate = async (args) => {
            const settle = await args.observeRequest?.({
                provider: requestAccounting.provider,
                model: requestAccounting.model,
            });
            await settle?.(requestAccounting);
            throw new ProviderError(
                "mock",
                "network_failure",
                "provider omitted its accounting return",
            );
        };
        await assert.rejects(
            () => engine.runTurn({
                provider,
                workspaceId,
                sessionId,
                loopId,
                messages: [{ role: "user", content: "do the task" }],
            }),
            (error: unknown) => {
                assert.ok(error instanceof ProviderAccountingIntegrityError);
                assert.match(error.message, /does not match the cardinal requests observed by Core/);
                return true;
            },
        );

        assert.deepEqual((await engine.loopUsage(loopId)).accounting.requests, [requestAccounting]);
    } finally {
        await db.close();
    }
});

test("{§engine-rails} a complete-looking resource-interrupted attempt is persisted, never admitted or replayed, and the call is re-issued", async () => {
    const { db, workspaceId, sessionId, loopId, engine } = await setup();
    try {
        const content = "await plurnk.send({\"text\":\"must never dispatch\"});";
        const requestAccounting: ProviderRequestAccounting = {
            provider: "provider:mock",
            model: "interrupted-model",
            outcome: "response",
            usage: requestUsage(11, 7, 2, 3),
            cost: {
                kind: "estimated",
                amount: { amount: "0.02", currency: "USD" },
                source: "interrupted response fixture",
            },
        };
        const attempt: ProviderAttempt = {
            assistant: {
                content,
                reasoning: "partial reasoning",
                finishReason: "resource_interrupted",
                model: "interrupted-model",
            },
            assistantRaw: {
                content,
                reasoning: "partial reasoning",
                rawFinishReason: "insufficient_system_resource",
            },
            rawBody: {
                choices: [{ finish_reason: "insufficient_system_resource" }],
            },
            accounting: [requestAccounting],
            capacity: testProviderCapacity([], 100_000),
            meta: { requestId: "interrupted-1" },
        };
        const provider = new AttemptWitness({ contextWindow: 100_000, responses: [valid("done", requestUsage(10, 2))] });
        const realGenerate = provider.generate.bind(provider);
        let calls = 0;
        provider.generate = async (args) => {
            calls++;
            if (calls > 1) return await realGenerate(args);
            provider.packets.push(JSON.stringify(args.messages));
            const settle = await args.observeRequest?.({
                provider: requestAccounting.provider,
                model: requestAccounting.model,
            });
            await settle?.(requestAccounting);
            throw new ProviderError(
                "mock",
                "resource_interrupted",
                "The provider interrupted generation because inference resources were unavailable.",
                {
                    attempt,
                    accounting: [requestAccounting],
                    extensions: {
                        stage: "provider-response",
                        finishReason: "resource_interrupted",
                        rawFinishReason: "insufficient_system_resource",
                    },
                },
            );
        };

        const result = await engine.runTurn({
            provider,
            workspaceId,
            sessionId,
            loopId,
            messages: [{ role: "user", content: "do the task" }],
        });
        assert.equal(result.status, 200, "the interruption is absorbed: the re-issued call completes the turn");
        const durableRows = await db.test_log_entries_by_loop.all<{ op: string; rx: string }>({ loop_id: loopId });
        const interruption = durableRows.find(({ op }) => op === "error");
        assert.equal((JSON.parse(interruption?.rx ?? "{}") as { problem?: { type?: string } }).problem?.type, "https://problems.plurnk.xyz/provider/mock/resource-interrupted", "the interruption is a durable _plurnk row");

        assert.equal(calls, 2, "one interrupted call and one re-issued call — never an emission reroll of the interrupted bytes");
        const turn = await db.test_latest_model_turn_in_loop.get<{
            id: number;
            status: number;
            packet: string;
            finish_reason: string | null;
            model: string;
            meta: string;
        }>({ loop_id: loopId });
        assert.equal(turn?.status, 200);
        const accounting = (await engine.loopUsage(loopId)).accounting;
        assert.equal(accounting.costUsd, "0.032", "the interrupted request keeps its estimated cost beside the completed one");

        const attempts = await db.test_turn_attempts.all<{
            accepted: number;
            response: string;
            parse_errors: string;
            finish_reason: string | null;
            model: string;
        }>({ turn_id: turn.id });
        assert.equal(attempts.length, 2, "the interrupted attempt and the re-issued call");
        assert.equal(attempts[1].accepted, 1);
        assert.equal(attempts[0].accepted, 0);
        assert.deepEqual(JSON.parse(attempts[0].parse_errors), [], "the frame was complete but inadmissible");
        assert.equal(attempts[0].finish_reason, "resource_interrupted");
        assert.equal(attempts[0].model, "interrupted-model");
        const recordedAttempt = JSON.parse(attempts[0].response) as Omit<ProviderAttempt, "accounting">;
        assert.equal("accounting" in recordedAttempt, false, "the normalized ledger is the sole durable accounting representation");
        assert.equal(recordedAttempt.assistant.content, content);
        assert.equal(recordedAttempt.assistant.reasoning, "partial reasoning");
        assert.equal(
            (recordedAttempt.assistantRaw as { rawFinishReason?: string }).rawFinishReason,
            "insufficient_system_resource",
        );
        assert.deepEqual(recordedAttempt.rawBody, {
            choices: [{ finish_reason: "insufficient_system_resource" }],
        });

        const rows = await db.test_log_entries_by_turn.all<{ op: string; origin: string; tx: string | null }>({ turn_id: turn.id });
        assert.equal(
            rows.some(({ origin, tx }) => origin === "model" && (tx ?? "").includes("must never dispatch")),
            false,
            "no operation from the interrupted response dispatches",
        );
        assert.equal(rows.filter(({ origin, op }) => origin === "model" && op === "done").length, 1, "the re-issued call's emission is the one that dispatches");
        assert.equal(rows.filter(({ op }) => op === "error").length, 1, "the ProviderError remains one durable failure");
    } finally {
        await db.close();
    }
});

test("{§turn-record} an internal attempt-processing failure is not mislabeled as a provider failure", async () => {
    const { db, workspaceId, sessionId, loopId, engine } = await setup();
    try {
        const root = new Error("attempt classification failed");
        const classify = db.engine_classify_turn_attempt_response;
        const originalRun = classify.run.bind(classify);
        classify.run = async () => {
            throw root;
        };
        const provider = new AttemptWitness({
            contextWindow: 100_000,
            responses: [valid("accepted")],
        });

        await assert.rejects(
            () => engine.runTurn({
                provider,
                workspaceId,
                sessionId,
                loopId,
                messages: [{ role: "user", content: "do the task" }],
            }),
            (error: unknown) => error === root,
        );
        const rows = await db.test_log_entries_by_loop.all<{ op: string }>({ loop_id: loopId });
        assert.equal(rows.filter(({ op }) => op === "error").length, 0, "core failures do not mint provider Problem rows");
        const turn = await db.test_latest_model_turn_in_loop.get<{ id: number }>({ loop_id: loopId });
        const attempts = await db.test_turn_attempts.all<{
            state: string;
            accepted: number | null;
            response: string | null;
        }>({ turn_id: turn!.id });
        assert.equal(attempts.length, 1);
        assert.equal(attempts[0].state, "response");
        assert.equal(attempts[0].accepted, null, "classification failure never erases the observed response");
        assert.notEqual(attempts[0].response, null);
        assert.equal((await db.test_provider_requests.all({ turn_id: turn!.id })).length, 1);
        classify.run = originalRun;
    } finally {
        await db.close();
    }
});

test("{§emission-admission} a valid turn with a failed operation remains recoverable and model-visible", async () => {
    const { db, workspaceId, sessionId, loopId } = await setup();
    try {
        class Sealed {
            static manifest = {
                name: "sealed",
                channels: {},
                defaultChannel: "",
                category: "data",
                writableBy: ["_plurnk"],
                volatile: false,
                modelVisible: true,
            };
        }
        const schemes = new SchemeRegistry();
        schemes.register("sealed", new Sealed());
        const engine = new Engine({ db, schemes });
        const provider = new Mock({
            contextWindow: 100_000,
            responses: [
                mcpMockTurn("await plurnk.edit({\"path\":\"sealed:///x\",\"content\":\"value\"});\n\nawait plurnk.send({\"text\":\"done\"});"),
                mcpMockTurn("await plurnk.done({\"text\":\"cannot write that resource\"});"),
            ],
        });

        const failed = await engine.runTurn({ provider, workspaceId, sessionId, loopId, messages: [] });
        assert.equal(failed.emissionAttempts, 1);
        assert.equal(failed.emissionExhausted, false);
        assert.ok(
            failed.outcomes.some(({ op, status }) => op === "edit" && status === 403),
            "the valid turn dispatches its failing operation",
        );

        const recovery = await engine.runTurn({ provider, workspaceId, sessionId, loopId, messages: [] });
        const row = await db.test_get_packet.get<{ packet: string }>({ id: recovery.turnId });
        const packet = JSON.parse(row?.packet ?? "{}");
        assert.match(packetSection(packet, "notices"), /403 edit \(sealed:\/\/\/x\):/u, "stateless 403 refusal surfaces once in Notices");
        assert.doesNotMatch(packetSection(packet, "emission-history"), /sealed:\/\/\/x/u, "stateless 403 refusal does not enter emission-history");
        assert.match(packetSection(packet, "emission-history"), /"tool":"send","aside":"","arguments":\{"text":"done"\}/u, "surviving sibling operations remain in emission history");
        assert.equal(logEntries(packet).some((entry) => entry.status === 403), false, "stateless 403 refusal stays out of Log");
    } finally {
        await db.close();
    }
});

test("{§operation-results} a length finish surfaces the output allowance on the next packet, never grammar blame", async () => {
    const { db, workspaceId, sessionId, loopId, engine } = await setup();
    try {
        const provider = new AttemptWitness({
            contextWindow: 100_000,
            responses: [
                mcpMockTurn("await plurnk.send({\"text\":\"big write, cut mid-wo\"});", { finishReason: "length" }),
                mcpMockTurn("await plurnk.done({\"text\":\"done\"});", { finishReason: "stop" }),
            ],
        });
        const t1 = await engine.runTurn({ provider, workspaceId, sessionId, loopId, messages: [{ role: "user", content: "go" }] });
        const t2 = await engine.runTurn({ provider, workspaceId, sessionId, loopId, messages: [] });
        assert.ok(t1.turnId < t2.turnId);
        const row = await db.test_get_packet.get<{ packet: string }>({ id: t2.turnId });
        const packet = JSON.parse(row?.packet ?? "{}");
        const notices = JSON.parse(packetSection(packet, "notices")) as Array<{ kind: string; directive?: string; message?: string }>;
        assert.equal(notices.length, 1);
        assert.equal(notices[0]?.kind, "output_truncated");
        assert.equal(notices[0]?.directive, "Emit fewer or shorter operations per turn to stay within the output allowance.");
        assert.match(
            notices[0]?.message ?? "",
            /^Emission truncated at the output allowance \(\d+ tokens\)\.$/u,
            "the ceiling cut names its cause and the number",
        );
    } finally { await db.close(); }
});

test("{§outside-text} (#478) a cut too deep to parse names the truncation, never the parser", async () => {
    const { db, workspaceId, sessionId, loopId, engine } = await setup();
    try {
        const cut = { assistant: { content: "", reasoning: "I will now write the module cache implementa", finishReason: "length" as const } };
        const provider = new AttemptWitness({
            contextWindow: 100_000,
            responses: [cut, continuing("split the write"), valid("finished")],
        });
        const result = await engine.runLoop({
            provider, workspaceId, sessionId, loopId,
            maxStrikes: 3,
            messages: [{ role: "user", content: "do the task" }],
        });
        assert.equal(result.result.status, 200);
        // {§outside-text} — the cut response is an admitted empty turn, never a private resample;
        // packets[1] is the next request and carries the engine's own reading of the cut.
        assert.equal(provider.packets.length, 3);
        const cutUser = (JSON.parse(provider.packets[1]) as Array<{ role: string; content: string }>).find((m) => m.role === "user")!.content;
        assert.match(
            cutUser,
            /"kind":"output_truncated","source":"engine:turn","directive":"Emit fewer or shorter operations per turn to stay within the output allowance\.","message":"Emission truncated at the output allowance \(\d+ tokens\); no authored operations were performed\."/,
            "the next packet names the engine's cut and the recovery fact",
        );
        assert.doesNotMatch(provider.packets[1], /Parser: /, "the parser's symptom never blames the model for the ceiling's cut");
    } finally { await db.close(); }
});

test("{§emission-admission} {§outside-text} structured wire toolCalls admit cleanly without bogus empty-content parse errors and unparsed toolCalls resample", async () => {
    const { db, workspaceId, sessionId, loopId, engine } = await setup();
    try {
        let call = 0;
        const sse = (chunks: readonly unknown[]) => new Response(
            [...chunks.map((chunk) => `data: ${JSON.stringify(chunk)}`), "data: [DONE]"].join("\n\n"),
            { status: 200, headers: { "content-type": "text/event-stream" } },
        );
        const provider = new ModelProvider({
            model: "wire-toolcalls-witness",
            url: "https://provider.test/v1/chat/completions",
            contextWindow: 100_000,
            fetch: async () => {
                call++;
                if (call === 1) {
                    // Attempt 1 on Turn 1: unrecognized foreign tool call with empty content -> rejected and resampled.
                    return sse([
                        {
                            id: "wire-1a",
                            object: "chat.completion.chunk",
                            created: 1,
                            model: "wire-toolcalls-witness",
                            choices: [{
                                index: 0,
                                delta: {
                                    tool_calls: [{
                                        index: 0,
                                        id: "call_foreign_1",
                                        type: "function",
                                        function: { name: "foreign_unknown_tool", arguments: "{}" },
                                    }],
                                },
                                finish_reason: "tool_calls",
                            }],
                            usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
                        },
                    ]);
                }
                if (call === 2) {
                    // Attempt 2 on Turn 1: wire-only mcp plurnk.edit toolCall with empty content -> admitted with zero parseErrors.
                    return sse([
                        {
                            id: "wire-1b",
                            object: "chat.completion.chunk",
                            created: 2,
                            model: "wire-toolcalls-witness",
                            choices: [{
                                index: 0,
                                delta: {
                                    tool_calls: [{
                                        index: 0,
                                        id: "call_edit_1",
                                        type: "function",
                                        function: {
                                            name: "mcp",
                                            arguments: JSON.stringify({
                                                server: "plurnk",
                                                tool: "edit",
                                                arguments: { path: "workspace:///wire.txt", text: "from-wire" },
                                            }),
                                        },
                                    }],
                                },
                                finish_reason: "tool_calls",
                            }],
                            usage: { prompt_tokens: 10, completion_tokens: 8, total_tokens: 18 },
                        },
                    ]);
                }
                // Turn 2: leading prose + wire mcp plurnk.done toolCall -> prose becomes NOTE and DONE resolves Open Work.
                return sse([
                    {
                        id: "wire-2",
                        object: "chat.completion.chunk",
                        created: 3,
                        model: "wire-toolcalls-witness",
                        choices: [{
                            index: 0,
                            delta: {
                                content: "Wrote workspace:///wire.txt; finishing now.",
                                tool_calls: [{
                                    index: 0,
                                    id: "call_done_1",
                                    type: "function",
                                    function: {
                                        name: "mcp",
                                        arguments: JSON.stringify({
                                            server: "plurnk",
                                            tool: "done",
                                            arguments: { text: "wire complete" },
                                        }),
                                    },
                                }],
                            },
                            finish_reason: "tool_calls",
                        }],
                        usage: { prompt_tokens: 16, completion_tokens: 10, total_tokens: 26 },
                    },
                ]);
            },
            fetchTimeoutMs: 1_000,
            operationTimeoutMs: 5_000,
            temperature: 0.2,
            repeatPenalty: 1.15,
            effort: { mode: "off", budget: null },
            retryAttempts: 0,
            source: "provider:wire-toolcalls-witness",
        });

        const result = await engine.runLoop({
            provider,
            workspaceId,
            sessionId,
            loopId,
            maxStrikes: 3,
            messages: [{ role: "user", content: "exercise wire toolCalls intake" }],
        });

        assert.equal(result.result.status, 200);
        assert.equal(call, 3, "unparsed foreign toolCall resamples once, then Turn 1 and Turn 2 admit cleanly");

        const turn1Id = result.turnIds[1];
        const turn1Attempts = await db.test_turn_attempts.all<{ accepted: number; parse_errors: string }>({ turn_id: turn1Id });
        assert.deepEqual(
            turn1Attempts.map(({ accepted, parse_errors }) => ({ accepted, parseErrors: JSON.parse(parse_errors) })),
            [
                {
                    accepted: 0,
                    parseErrors: [{
                        attempt: { text: "foreign_unknown_tool({})", verb: "plurnk" },
                        message: "Unknown wire tool `foreign_unknown_tool`; expected `mcp`.",
                        line: 1,
                        column: 0,
                        source: "parser",
                        recovery: 'mcp({ server: "plurnk", tool: "read", aside: "read file", arguments: { path: "file.txt" } })',
                    }],
                },
                { accepted: 1, parseErrors: [] },
            ],
        );

        const turn1PacketRow = await db.test_get_turn.get<{ packet: string }>({ id: turn1Id });
        const turn1Packet = JSON.parse(turn1PacketRow?.packet ?? "{}") as { assistant?: { content?: string } };
        assert.match(turn1Packet.assistant?.content ?? "", /plurnk\.edit\(\{"path":"workspace:\/\/\/wire\.txt","text":"from-wire"\}\)/u);

        const entry = await db.test_get_channel_by_pathname_scheme.get<{ content: string }>({
            pathname: "/wire.txt",
            scheme: "workspace",
            name: "body",
        });
        assert.equal(entry?.content, "from-wire");

        const rows = await db.engine_render_log.all<{ op: string; origin: string; tx: string }>({ session_id: sessionId });
        assert.equal(rows.some(({ op, origin }) => op === "note" && origin === "model"), true, "leading prose beside wire toolCall becomes a NOTE");
        const doneRow = rows.find(({ op, origin }) => op === "done" && origin === "model");
        assert.equal(JSON.parse(doneRow!.tx).body?.raw, "wire complete");
    } finally {
        await db.close();
    }
});
});

