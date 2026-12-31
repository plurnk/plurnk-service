import assert from "node:assert/strict";
import test, { describe } from "node:test";
import {
    Mock,
    chatMessageText,
    validateProviderRequestAccounting,
    type ChatMessage,
    type InputModality,
    type Provider,
    type ProviderRequestAccounting,
    type ProviderResponse,
} from "@plurnk/plurnk-providers";
import { Mimetypes } from "@plurnk/plurnk-mimetypes/runtime";
import { isRecord, type JsonSchema } from "@plurnk/plurnk-contracts";
import Engine from "../../src/loop/Engine.ts";
import LogEntryProjection from "../../src/content/LogEntryProjection.ts";
import ProviderInstantiate from "../../src/loop/ProviderInstantiate.ts";
import SchemeRegistry from "../../src/schemes/SchemeRegistry.ts";
import { insertLoop, insertSession, insertWorkspace, openMigrated } from "./_db.ts";
import { mcpMockTurn, userText } from "./_mock.ts";
import { logEntries, packetSection } from "./_packet.ts";
import { testProviderCapacity } from "./_provider.ts";
import { connect, rpcCall, runLoopToTerminal, withDaemon } from "./_rpc.ts";

describe("OutputSchema (#1754)", () => {
    test("{§message-arrival} {§child-orientation} {§message-completion} Open Message outputSchema progressive disclosure, send+wait guard, 422 self-repair, and #json projection", async () => {
        const compactSchema: JsonSchema = {
            type: "object",
            additionalProperties: false,
            required: ["approved", "tags"],
            properties: {
                approved: { type: "boolean" },
                tags: { type: "array", items: { type: "string" } },
            },
        };
        const largeDescription = "Detailed schema contract ".repeat(30);
        const largeSchema: JsonSchema = {
            type: "object",
            description: largeDescription,
            additionalProperties: false,
            required: ["summary"],
            properties: {
                summary: { type: "string", description: largeDescription },
            },
        };

        const seenPackets: string[] = [];
        const provider = new Mock({
            contextWindow: 100_000,
            responses: [
                // Loop 1 (no outputSchema): ordinary done
                mcpMockTurn('await plurnk.done({"text":"Plain answer."});'),
                // Loop 2 Turn 1 (compact outputSchema): interim send + wait(0) must NOT auto-complete the Open Message
                mcpMockTurn([
                    'await plurnk.send({"text":"Interim progress update."});',
                    'await plurnk.wait({"seconds":0});',
                ].join("\n\n")),
                // Loop 2 Turn 2: invalid done payload -> 422 output-schema-invalid, Open Message stays open
                mcpMockTurn('await plurnk.done({"data":{"approved":"not-a-boolean"}});'),
                // Loop 2 Turn 3: repaired done({ data }) -> 200 settlement
                mcpMockTurn('await plurnk.done({"data":{"approved":true,"tags":["v13","ready"]}});'),
                // Loop 3 Turn 1 (large outputSchema > PLURNK_SERVICE_TOOL_PARAM_CHARS): read #schema pointer, then done
                mcpMockTurn('await plurnk.read({"path":"message://alice/02#schema","range":"1,-1"});'),
                mcpMockTurn('await plurnk.done({"data":{"summary":"pointer-verified"}});'),
            ],
        });

        const origGenerate = provider.generate.bind(provider);
        provider.generate = async (args) => {
            seenPackets.push(userText(args.messages));
            return origGenerate(args);
        };

        await withDaemon(provider, async (db, daemon, addr) => {
            const ws = await connect(addr);
            try {
                const createdWs = await daemon.createWorkspace({ name: "schema-ws" });
                const workspaceId = createdWs.workspaceId;
                await rpcCall(ws, 100, "workspace.attach", { workspaceId });
                const alice = await daemon.createSession({ workspaceId, name: "alice" });

                // 1. Generic path without outputSchema has zero outputSchema noise
                const plainRun = await runLoopToTerminal(ws, 1, {
                    workspaceId,
                    sessionId: alice.sessionId,
                    prompt: "Ordinary prompt without schema.",
                });
                assert.equal(plainRun.finalStatus, 200);
                assert.ok(!seenPackets[0].includes("outputSchema"), "generic path packet must carry zero outputSchema fields");

                // 2. Compact outputSchema: inline on arrival row, pointer in ## Open Work, send+wait guard, 422 self-repair
                const compactRun = await runLoopToTerminal(ws, 2, {
                    workspaceId,
                    sessionId: alice.sessionId,
                    prompt: "Evaluate release readiness.",
                    outputSchema: compactSchema,
                });
                assert.equal(compactRun.finalStatus, 200);

                // Inspect stored packets for Loop 2
                const loop2Turns = await db.test_list_turns_in_loop.all<{
                    id: number;
                    sequence: number;
                    kind: string;
                    packet: string | null;
                }>({
                    loop_id: compactRun.loopId,
                });
                const inferenceTurns = loop2Turns.filter(
                    (t): t is { id: number; sequence: number; kind: string; packet: string } =>
                        t.kind === "inference" && t.packet !== null && t.packet.length > 2,
                );
                assert.equal(inferenceTurns.length, 3, "Loop 2 must take 3 inference turns (send+wait, invalid done, valid done)");

                const turn1Packet = JSON.parse(inferenceTurns[0].packet);
                const openWork1 = JSON.parse(packetSection(turn1Packet, "work")) as {
                    messages: Array<{ path: string; outputSchema?: string }>;
                };
                assert.equal(openWork1.messages.length, 1);
                assert.equal(openWork1.messages[0]?.path, "message://alice/01");
                assert.equal(openWork1.messages[0]?.outputSchema, "message://alice/01#schema");

                const turn1Arrival = logEntries(turn1Packet).find((e) => e.resource === "message://alice/01");
                assert.ok(turn1Arrival, "arrival log entry rendered in packet");
                assert.deepEqual(turn1Arrival.outputSchema, compactSchema, "compact schema renders inline on arrival row");

                // Verify Turn 2 failed with 422 output-schema-invalid and structured issues
                const turn2Rows = await db.test_log_entries_by_turn.all<{ op: string; status_rx: number; rx: string }>({
                    turn_id: inferenceTurns[1].id,
                });
                const failedDone = turn2Rows.find((r) => r.op === "done");
                assert.ok(failedDone);
                assert.equal(failedDone.status_rx, 422);
                const failedProblem = JSON.parse(failedDone.rx).problem as {
                    type: string;
                    target?: string;
                    schemaPath?: string;
                    issues?: Array<{ path: string; keyword: string }>;
                };
                assert.match(failedProblem.type, /\/output-schema-invalid$/);
                assert.equal(failedProblem.target, "message://alice/01");
                assert.equal(failedProblem.schemaPath, "message://alice/01#schema");
                assert.ok(Array.isArray(failedProblem.issues) && failedProblem.issues.length >= 2);

                // Verify settled data on readMessages, session://alice#json, ops://alice/2#json, and log:///.../done#json
                const messages = await daemon.readMessages({ workspaceId, sessionId: alice.sessionId });
                const settledReply = messages.findLast((m) => m.direction === "outbound" && m.loopId === compactRun.loopId);
                assert.ok(settledReply);
                assert.deepEqual(settledReply.data, { approved: true, tags: ["v13", "ready"] });

                const sessionJson = await daemon.readEntry({
                    workspaceId,
                    sessionId: alice.sessionId,
                    target: "session://alice",
                    channel: "json",
                });
                assert.equal(sessionJson.status, 200);
                assert.deepEqual(JSON.parse(sessionJson.entry?.channels.json?.content ?? "null"), {
                    approved: true,
                    tags: ["v13", "ready"],
                });

                const opsJson = await daemon.readEntry({
                    workspaceId,
                    sessionId: alice.sessionId,
                    target: "ops://alice/2",
                    channel: "json",
                });
                assert.equal(opsJson.status, 200);
                assert.deepEqual(JSON.parse(opsJson.entry?.channels.json?.content ?? "null"), {
                    approved: true,
                    tags: ["v13", "ready"],
                });

                // 3. Large outputSchema (> PLURNK_SERVICE_TOOL_PARAM_CHARS): pointer on arrival row + readable #schema channel
                const largeRun = await runLoopToTerminal(ws, 3, {
                    workspaceId,
                    sessionId: alice.sessionId,
                    prompt: "Summarize with large schema.",
                    outputSchema: largeSchema,
                });
                assert.equal(largeRun.finalStatus, 200);

                const loop3Turns = await db.test_list_turns_in_loop.all<{
                    id: number;
                    kind: string;
                    packet: string | null;
                }>({
                    loop_id: largeRun.loopId,
                });
                const loop3Turn1Row = loop3Turns.find((t) => t.kind === "inference" && t.packet !== null && t.packet.length > 2);
                assert.ok(loop3Turn1Row && loop3Turn1Row.packet !== null);
                const loop3Turn1 = JSON.parse(loop3Turn1Row.packet);
                const loop3Arrival = logEntries(loop3Turn1).find((e) => e.resource === "message://alice/02");
                assert.ok(loop3Arrival);
                assert.equal(
                    loop3Arrival.outputSchema,
                    "message://alice/02#schema",
                    "oversized schema projects pointer on arrival row",
                );
            } finally {
                ws.close();
            }
        });
    });

    test("{§session-scheme} {§channel-selection} work delegation with outputSchema, session://<child>#json JSONPath read, and 400 refusals on invalid schema or scratch #json writes", async () => {
        const provider = new Mock({
            contextWindow: 100_000,
            responses: [
                // Parent Turn 1: test invalid outputSchema refusal (400), scratch #json write refusal (400), then valid work + wait
                mcpMockTurn([
                    'await plurnk.work({"target":"session://bad","text":"Run","outputSchema":{"type":"bogus"}});',
                    'await plurnk.edit({"path":"session://worker/scratch.txt#json","text":"{}"});',
                    'await plurnk.work({"target":"session://worker","text":"Compute metrics.","outputSchema":{"type":"object","additionalProperties":false,"required":["metrics"],"properties":{"metrics":{"type":"object","additionalProperties":false,"required":["p99"],"properties":{"p99":{"type":"integer"}}}}}});',
                    'await plurnk.wait({});',
                ].join("\n\n")),
                // Child Turn 1: settles structured done({ data })
                mcpMockTurn('await plurnk.done({"data":{"metrics":{"p99":42}}});'),
                // Parent Turn 2: wakes on child completion, queries session://worker#json via JSONPath, and finishes; Turn 3 observes read receipt
                mcpMockTurn([
                    'await plurnk.read({"path":"session://worker#json","pattern":"$.metrics.p99"});',
                    'await plurnk.done({"text":"Collected p99=42."});',
                ].join("\n\n")),
                mcpMockTurn(""),
            ],
        });

        await withDaemon(provider, async (db, daemon, addr) => {
            const ws = await connect(addr);
            try {
                const { workspaceId } = await daemon.createWorkspace({ name: "delegation-schema-ws" });
                await rpcCall(ws, 100, "workspace.attach", { workspaceId });
                const parent = await daemon.createSession({ workspaceId, name: "parent" });

                const run = await runLoopToTerminal(ws, 1, {
                    workspaceId,
                    sessionId: parent.sessionId,
                    prompt: "Delegate structured metric collection.",
                });
                assert.equal(run.finalStatus, 200);

                const parentTurns = (
                    await db.test_list_turns_in_loop.all<{ id: number; sequence: number; kind: string }>({
                        loop_id: run.loopId,
                    })
                ).filter((t) => t.kind === "inference");
                const turn1Rows = await db.test_log_entries_by_turn.all<{ op: string; status_rx: number; rx: string }>({
                    turn_id: parentTurns[0].id,
                });
                const badWork = turn1Rows.find((r) => r.op === "work" && r.status_rx === 400);
                assert.ok(badWork);
                assert.match(JSON.parse(badWork.rx).problem.type, /\/output-schema-invalid-definition$/);

                const badScratchJson = turn1Rows.find((r) => r.op === "edit" && r.status_rx === 400);
                assert.ok(badScratchJson);
                assert.match(JSON.parse(badScratchJson.rx).problem.type, /\/channel-derived$/);

                const turn2Rows = await db.test_log_entries_by_turn.all<{
                    op: string;
                    origin: string;
                    status_rx: number;
                    rx: string;
                    attrs: string;
                }>({
                    turn_id: parentTurns[1].id,
                });
                const jsonPathRead = turn2Rows.find(
                    (r) => r.op === "read" && r.origin === "model" && r.status_rx === 200 && !LogEntryProjection.isEmission(r),
                );
                assert.ok(jsonPathRead);
                const readRx = JSON.parse(jsonPathRead.rx) as { content?: string; matches?: unknown[] };
                assert.equal(readRx.matches?.length, 1);
                assert.match(readRx.content ?? "", /42/);
            } finally {
                ws.close();
            }
        });
    });

    test("{§op-methods-op-dispatch} bare({ text, schema }) projects outputSchema to provider, validates JSON response, exposes log:///.../bare#json, and refuses malformed schema with zero provider calls", async (t) => {
        type GenerateArgs = Parameters<Provider["generate"]>[0];
        class SchemaBareProvider implements Provider {
            readonly contextWindow = 16_384;
            readonly maxInputTokens = null;
            readonly maxOutputTokens = null;
            readonly outputBudget = 256;
            readonly reasoningBudget = null;
            readonly supportedEfforts = ["off", "low", "medium", "high"] as const;
            readonly inputCapacity = this.contextWindow - this.outputBudget;
            readonly outputFloor = null;
            readonly inputWall = null;
            readonly model = "schema-bare-witness";
            readonly inputModalities: ReadonlySet<InputModality> = new Set();
            readonly calls: GenerateArgs[] = [];

            async countPromptTokens(messages: readonly ChatMessage[]) {
                return {
                    kind: "exact" as const,
                    tokens: messages.reduce((n, m) => n + chatMessageText(m).length, 0),
                    source: "schema-bare-witness",
                };
            }

            async assessRequestCapacity(messages: Parameters<Provider["assessRequestCapacity"]>[0]) {
                return testProviderCapacity(messages, this.contextWindow, this.outputBudget);
            }

            attributions() {
                return ["provider:schema-bare-witness"];
            }

            async generate(args: GenerateArgs): Promise<ProviderResponse> {
                this.calls.push(args);
                const prompt = chatMessageText(args.messages[0] ?? { content: "" });
                const capacity = await this.assessRequestCapacity(args.messages);
                const settle = await args.observeRequest?.({ provider: "provider:schema-bare-witness", model: this.model });
                const accounting: ProviderRequestAccounting = validateProviderRequestAccounting({
                    provider: "provider:schema-bare-witness",
                    model: this.model,
                    outcome: "response",
                    usage: { inputTokens: 4, outputTokens: 4, totalTokens: 8 },
                    cost: { kind: "estimated", amount: { amount: "0", currency: "USD" }, source: "fixture" },
                });
                await settle?.(accounting);
                if (prompt.includes("emit-invalid")) {
                    return {
                        assistant: {
                            content: '{"verdict":"wrong-enum"}',
                            reasoning: null,
                            finishReason: "stop",
                            model: this.model,
                        },
                        assistantRaw: null,
                        accounting: [accounting],
                        capacity,
                    };
                }
                return {
                    assistant: {
                        content: '{"verdict":"pass","confidence":99}',
                        reasoning: null,
                        finishReason: "stop",
                        model: this.model,
                    },
                    assistantRaw: null,
                    accounting: [accounting],
                    capacity,
                };
            }
        }

        const bareProvider = new SchemaBareProvider();
        const db = await openMigrated();
        t.after(() => db.close());
        const workspaceId = await insertWorkspace(db, "bare-schema-ws");
        const sessionId = await insertSession(db, workspaceId, null, "alice");
        const loopId = await insertLoop(db, sessionId, 1, "Test bare structured schema.");

        const mimetypes = new Mimetypes({});
        t.after(() => mimetypes.dispose());

        const mainProvider = new Mock({
            contextWindow: 100_000,
            responses: [
                // Turn 1 (sequence 2 after 1/1 initialization): malformed schema -> 400 with 0 bareProvider calls
                mcpMockTurn('await plurnk.bare({"text":"never-sent","schema":{"type":"not-a-type"}});'),
                // Turn 2 (sequence 3): valid schema, provider emits non-conforming JSON -> invalid_response (502)
                mcpMockTurn('await plurnk.bare({"text":"emit-invalid","schema":{"type":"object","additionalProperties":false,"required":["verdict"],"properties":{"verdict":{"type":"string","enum":["pass","fail"]}}}});'),
                // Turn 3 (sequence 4): valid schema, provider emits conforming JSON -> 200 + log:///1/4/2/bare#json
                mcpMockTurn('await plurnk.bare({"text":"emit-valid","schema":{"type":"object","additionalProperties":false,"required":["verdict","confidence"],"properties":{"verdict":{"type":"string","enum":["pass","fail"]},"confidence":{"type":"integer"}}}});'),
                // Turn 4 (sequence 5): read log:///1/4/2/bare#json with JSONPath and complete; Turn 5 observes the read receipt
                mcpMockTurn([
                    'await plurnk.read({"path":"log:///1/4/2/bare#json","pattern":"$.confidence"});',
                    'await plurnk.done({"text":"bare schema verified"});',
                ].join("\n\n")),
                mcpMockTurn(""),
            ],
        });

        const engine = new Engine({ db, schemes: new SchemeRegistry(), mimetypes });
        const run = () =>
            engine.runTurn({
                messages: [],
                provider: mainProvider,
                childProvider: bareProvider,
                workspaceId,
                sessionId,
                loopId,
            });

        // Turn 1: malformed schema
        const t1 = await run();
        assert.equal(t1.status, 102);
        assert.equal(t1.outcomes[0]?.status, 400);
        assert.equal(bareProvider.calls.length, 0, "malformed bare schema must make zero provider calls");

        // Turn 2: schema violation -> invalid_response
        const t2 = await run();
        assert.equal(t2.status, 102);
        assert.equal(bareProvider.calls.length, 1);
        assert.ok(isRecord(bareProvider.calls[0]?.outputSchema));
        const t2Rows = await db.test_log_entries_by_turn.all<{ op: string; status_rx: number; rx: string }>({
            turn_id: t2.turnId,
        });
        const failedBare = t2Rows.find((r) => r.op === "bare");
        assert.ok(failedBare);
        assert.equal(failedBare.status_rx, 502);
        assert.match(JSON.parse(failedBare.rx).problem.type, /invalid[-_]response/i);

        // Turn 3: conforming JSON -> 200
        const t3 = await run();
        assert.equal(t3.status, 102);
        assert.equal(t3.outcomes[0]?.status, 200);
        const t3Rows = await db.test_log_entries_by_turn.all<{ op: string; sequence: number; status_rx: number }>({
            turn_id: t3.turnId,
        });
        const okBare = t3Rows.find((r) => r.op === "bare");
        assert.ok(okBare);
        assert.equal(okBare.sequence, 2); // sequence 1 is born-folded emission row, sequence 2 is bare

        // Turn 4: JSONPath read over log:///1/3/2/bare#json + done (102 to observe read receipt), Turn 5 concludes 200
        const t4 = await run();
        assert.equal(t4.status, 102);
        const t4Rows = await db.test_log_entries_by_turn.all<{
            op: string;
            status_rx: number;
            rx: string;
            attrs: string;
        }>({
            turn_id: t4.turnId,
        });
        const bareJsonRead = t4Rows.find(
            (r) => r.op === "read" && r.status_rx === 200 && !LogEntryProjection.isEmission(r),
        );
        assert.ok(bareJsonRead);
        assert.match(JSON.parse(bareJsonRead.rx).content ?? "", /99/);

        const t5 = await run();
        assert.equal(t5.status, 200);
    });

    test("{§persona-discovery} {§message-arrival} {§message-completion} active session persona outputSchema defaults onto obligating Open Messages unless overridden or reply: false", async () => {
        const personaSchema: JsonSchema = {
            type: "object",
            additionalProperties: false,
            required: ["verdict"],
            properties: {
                verdict: { type: "string", enum: ["ship", "hold"] },
            },
        };
        const explicitOverrideSchema: JsonSchema = {
            type: "object",
            additionalProperties: false,
            required: ["customScore"],
            properties: {
                customScore: { type: "integer" },
            },
        };

        const provider = new Mock({
            contextWindow: 100_000,
            responses: [
                // Loop 1 Turn 1 (persona default outputSchema): invalid plain text done -> 422 output-schema-invalid
                mcpMockTurn('await plurnk.done({"text":"plain text should be refused by persona schema"});'),
                // Loop 1 Turn 2: valid JSON matching persona outputSchema -> 200
                mcpMockTurn('await plurnk.done({"data":{"verdict":"ship"}});'),
                // Loop 2 Turn 1 (explicit per-message outputSchema overrides persona default):
                mcpMockTurn('await plurnk.done({"data":{"customScore":10}});'),
                // Loop 3 Turn 1 (parent delegates work to persona-bound child without explicit outputSchema):
                mcpMockTurn([
                    'await plurnk.work({"target":"session://reviewer-child","persona":"reviewer","text":"Review child patch."});',
                    'await plurnk.wait({});',
                ].join("\n\n")),
                // Child Turn 1: settles matching persona outputSchema
                mcpMockTurn('await plurnk.done({"data":{"verdict":"hold"}});'),
                // Parent Turn 2: reads session://reviewer-child#json and concludes
                mcpMockTurn([
                    'await plurnk.read({"path":"session://reviewer-child#json","pattern":"$.verdict"});',
                    'await plurnk.done({"text":"Child verdict observed."});',
                ].join("\n\n")),
                mcpMockTurn(""),
            ],
        });

        await withDaemon(provider, async (_db, daemon, addr) => {
            const ws = await connect(addr);
            try {
                const { workspaceId } = await daemon.createWorkspace({ name: "persona-schema-ws" });
                await rpcCall(ws, 100, "workspace.attach", { workspaceId });
                await daemon.invokeModuleAction(
                    "workspace.personas.add",
                    {
                        alias: "reviewer",
                        description: "Structured release reviewer",
                        body: "Always reply with verdict JSON.",
                        outputSchema: personaSchema,
                    },
                    { scope: "workspace", workspaceId },
                );

                const session = await daemon.createSession({
                    workspaceId,
                    name: "reviewer-main",
                    persona: "reviewer",
                });

                // 1. Passive / non-obligating delivery (reply: false) does NOT attach persona outputSchema
                const passive = await daemon.runLoop({
                    workspaceId,
                    sessionId: session.sessionId,
                    prompt: "Passive context note.",
                    reply: false,
                    wake: false,
                });
                assert.equal(passive.status, 200);
                assert.deepEqual(await daemon.readOpenMessages({ workspaceId, sessionId: session.sessionId }), []);

                // 2. Obligating prompt without explicit outputSchema inherits persona.outputSchema
                const run1 = await runLoopToTerminal(ws, 1, {
                    workspaceId,
                    sessionId: session.sessionId,
                    prompt: "Review this change.",
                });
                assert.equal(run1.finalStatus, 200);
                const msgs1 = await daemon.readMessages({ workspaceId, sessionId: session.sessionId, loopId: run1.loopId });
                assert.deepEqual(msgs1.findLast((m) => m.direction === "outbound")?.data, { verdict: "ship" });

                // 3. Explicit per-message outputSchema overrides persona.outputSchema
                const run2 = await runLoopToTerminal(ws, 2, {
                    workspaceId,
                    sessionId: session.sessionId,
                    prompt: "Score this change with custom schema.",
                    outputSchema: explicitOverrideSchema,
                });
                assert.equal(run2.finalStatus, 200);
                const msgs2 = await daemon.readMessages({ workspaceId, sessionId: session.sessionId, loopId: run2.loopId });
                assert.deepEqual(msgs2.findLast((m) => m.direction === "outbound")?.data, { customScore: 10 });

                // 4. Model-delegated work({ persona: "reviewer" }) also defaults child Open Message outputSchema
                const coord = await daemon.createSession({ workspaceId, name: "coord" });
                const run3 = await runLoopToTerminal(ws, 3, {
                    workspaceId,
                    sessionId: coord.sessionId,
                    prompt: "Coordinate child review.",
                });
                assert.equal(run3.finalStatus, 200);
                const childJson = await daemon.readEntry({
                    workspaceId,
                    sessionId: coord.sessionId,
                    target: "session://reviewer-child",
                    channel: "json",
                });
                assert.equal(childJson.status, 200);
                assert.deepEqual(JSON.parse(childJson.entry?.channels.json?.content ?? "null"), { verdict: "hold" });
            } finally {
                ws.close();
            }
        });
    });

    test("{§op-methods-op-dispatch} {§provider-failure-normalization} bare({ text, schema }) fails fast with 422 providers/structured-output-unsupported and zero ModelCalls when catalog structuredOutput is false", async (t) => {
        const db = await openMigrated();
        t.after(() => db.close());
        const workspaceId = await insertWorkspace(db, "bare-unsupported-ws");
        const sessionId = await insertSession(db, workspaceId, null, "alice");
        const loopId = await insertLoop(db, sessionId, 1, "Test bare unsupported structured output.");

        const mimetypes = new Mimetypes({});
        t.after(() => mimetypes.dispose());

        const childCalls: unknown[] = [];
        const unsupportedChild = new Mock({
            contextWindow: 64_000,
            responses: [],
        });
        Object.defineProperty(unsupportedChild, "model", { value: "gpt-5.2-pro" });
        const origGen = unsupportedChild.generate.bind(unsupportedChild);
        unsupportedChild.generate = async (args) => {
            childCalls.push(args);
            return origGen(args);
        };
        ProviderInstantiate.registerInstance(unsupportedChild, {
            provider: "openai",
            model: "gpt-5.2-pro",
        });

        const mainProvider = new Mock({
            contextWindow: 100_000,
            responses: [
                mcpMockTurn(
                    'await plurnk.bare({"text":"Extract JSON.","schema":{"type":"object","additionalProperties":false,"required":["ok"],"properties":{"ok":{"type":"boolean"}}}});',
                ),
                mcpMockTurn('await plurnk.done({"text":"handled 422"});'),
            ],
        });

        const engine = new Engine({ db, schemes: new SchemeRegistry(), mimetypes });
        const t1 = await engine.runTurn({
            messages: [],
            provider: mainProvider,
            childProvider: unsupportedChild,
            workspaceId,
            sessionId,
            loopId,
        });
        assert.equal(t1.status, 102);
        assert.equal(t1.outcomes[0]?.status, 422);
        assert.equal(childCalls.length, 0, "preflight catalog structuredOutput: false must open zero provider calls");

        const rows = await db.test_log_entries_by_turn.all<{
            op: string;
            status_rx: number;
            rx: string;
            model_call_id: number | null;
        }>({
            turn_id: t1.turnId,
        });
        const bareRow = rows.find((r) => r.op === "bare");
        assert.ok(bareRow);
        assert.equal(bareRow.status_rx, 422);
        assert.equal(bareRow.model_call_id, null, "preflight refusal must not open a ModelCall");
        const problem = JSON.parse(bareRow.rx).problem as {
            type: string;
            status: number;
            detail: string;
            model?: string;
            retryable?: boolean;
        };
        assert.equal(problem.type, "https://problems.plurnk.xyz/providers/structured-output-unsupported");
        assert.equal(problem.status, 422);
        assert.equal(problem.retryable, false);
        assert.equal(problem.model, "openai/gpt-5.2-pro");
        assert.match(problem.detail, /openai\/gpt-5.2-pro/u);
        assert.match(problem.detail, /work.*done #json/u);

        const t2 = await engine.runTurn({
            messages: [],
            provider: mainProvider,
            childProvider: unsupportedChild,
            workspaceId,
            sessionId,
            loopId,
        });
        assert.equal(t2.status, 200);
    });

    test("{§message-completion} done({ text }) settles string-admitting outputSchema contracts directly (including numeric-looking strings) and reports schema issues on string-constraint violations (#1882)", async () => {
        const provider = new Mock({
            contextWindow: 100_000,
            responses: [
                // Loop 1 (`{ type: "string" }`): raw unquoted string in `done.text` -> 200 with data === "pong ready"
                mcpMockTurn('await plurnk.done({"text":"pong ready"});'),
                // Loop 2 (`{ type: "string" }`): numeric-looking raw string `"42"` in `done.text` -> 200 as string `"42"`, not JSON number 42
                mcpMockTurn('await plurnk.done({"text":"42"});'),
                // Loop 3 (`{ type: "string", pattern: "^pong [0-9]+$" }`): Turn 1 violates pattern -> 422 with schema issues; Turn 2 repairs -> 200
                mcpMockTurn('await plurnk.done({"text":"wrong reply"});'),
                mcpMockTurn('await plurnk.done({"text":"pong 7"});'),
            ],
        });

        await withDaemon(provider, async (db, daemon, addr) => {
            const ws = await connect(addr);
            try {
                const { workspaceId } = await daemon.createWorkspace({ name: "string-output-schema-ws" });
                await rpcCall(ws, 100, "workspace.attach", { workspaceId });
                const pong = await daemon.createSession({ workspaceId, name: "pong" });

                const r1 = await runLoopToTerminal(ws, 1, {
                    workspaceId,
                    sessionId: pong.sessionId,
                    prompt: "Initialize pong.",
                    outputSchema: { type: "string" },
                });
                assert.equal(r1.finalStatus, 200);
                const m1 = await daemon.readMessages({ workspaceId, sessionId: pong.sessionId, loopId: r1.loopId });
                assert.equal(m1.findLast((m) => m.direction === "outbound")?.data, "pong ready");

                const r2 = await runLoopToTerminal(ws, 2, {
                    workspaceId,
                    sessionId: pong.sessionId,
                    prompt: "Reply with string 42.",
                    outputSchema: { type: "string" },
                });
                assert.equal(r2.finalStatus, 200);
                const m2 = await daemon.readMessages({ workspaceId, sessionId: pong.sessionId, loopId: r2.loopId });
                assert.equal(m2.findLast((m) => m.direction === "outbound")?.data, "42");

                const r3 = await runLoopToTerminal(ws, 3, {
                    workspaceId,
                    sessionId: pong.sessionId,
                    prompt: "Reply matching pong pattern.",
                    outputSchema: { type: "string", pattern: "^pong [0-9]+$" },
                });
                assert.equal(r3.finalStatus, 200);
                const firstInferenceTurn = (
                    await db.test_list_turns_in_loop.all<{ id: number; kind: string }>({ loop_id: r3.loopId })
                ).find((t) => t.kind === "inference");
                assert.ok(firstInferenceTurn);
                const t1Rows = await db.test_log_entries_by_turn.all<{ op: string; status_rx: number; rx: string }>({
                    turn_id: firstInferenceTurn.id,
                });
                const failedDone = t1Rows.find((r) => r.op === "done");
                assert.ok(failedDone);
                assert.equal(failedDone.status_rx, 422);
                const prob = JSON.parse(failedDone.rx).problem as {
                    type: string;
                    detail: string;
                    issues?: Array<{ keyword: string }>;
                };
                assert.match(prob.type, /\/output-schema-invalid$/u);
                assert.ok(Array.isArray(prob.issues) && prob.issues.length >= 1, `expected schema issues, got ${prob.detail}`);

                const opsJson = await daemon.readEntry({
                    workspaceId,
                    sessionId: pong.sessionId,
                    target: `ops://pong/3`,
                    channel: "json",
                });
                assert.equal(opsJson.status, 200);
                assert.equal(JSON.parse(opsJson.entry?.channels.json?.content ?? "null"), "pong 7");
            } finally {
                ws.close();
            }
        });
    });
});
