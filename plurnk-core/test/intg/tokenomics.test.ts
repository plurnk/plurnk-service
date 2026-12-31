import test, { describe, type TestContext } from "node:test";
import assert from "node:assert/strict";
import Engine from "../../src/loop/Engine.ts";
import ExecutorRegistry from "../../src/schemes/ExecutorRegistry.ts";
import SchemeRegistry from "../../src/schemes/SchemeRegistry.ts";
import PacketBuilder from "../../src/packet/PacketBuilder.ts";
import PacketWire from "../../src/packet/packet-wire.ts";
import TokenCalibration from "../../src/packet/TokenCalibration.ts";
import Turn from "../../src/session/Turn.ts";
import StoredPacket, { type RequestPacket } from "../../src/packet/StoredPacket.ts";
import { type EditStatement, type UrlPath, type PlurnkStatement } from "@plurnk/plurnk-contracts";
import { openMigrated, insertWorkspace, insertSession, insertLoop, insertTurn, seedEntryWithChannel } from "./_db.ts";
import { DEFAULT_MIMETYPES } from "./_scheme.ts";
import { packetSection, logEntries } from "./_packet.ts";
import { Mock, chatMessageText, ProviderError, validateProviderRequestAccounting, type ChatMessage, type MockResponse } from "@plurnk/plurnk-providers";
import { completeStmt, noteStmt, urlPath, editStmt, readStmt, findStmt, killStmt } from "./_dsl.ts";
import { contentWeight } from "../../src/sql/content-weight.ts";
import { type Db } from "../../src/sql/Db.ts";
import { withDaemon, connect, rpcCall } from "./_rpc.ts";
import { makeMockResponse, mcpMockTurn } from "./_mock.ts";

describe("tokenomics", () => {
const wsUrlPath = (pathname: string): UrlPath => ({
    kind: "url", raw: `workspace:///${pathname}`, scheme: "workspace",
    username: null, password: null, hostname: null, port: null,
    pathname: `/${pathname}`, query: null, fragment: null,
});

const wsEditStmt = (pathname: string, body: string): EditStatement => ({
    headers: null,
    op: "edit", aside: null,
    target: wsUrlPath(pathname), lineMarker: null, body,
    matcher: null, position: { line: 1, column: 1 },
});

const setup = async () => {
    const db = await openMigrated();
    const workspaceId = await insertWorkspace(db, `tok-${crypto.randomUUID()}`);
    const sessionId = await insertSession(db, workspaceId);
    const loopId = await insertLoop(db, sessionId, 1, "p");
    const turnId = await insertTurn(db, loopId, 1, 200);
    const engine = new Engine({ db, schemes: new SchemeRegistry(), mimetypes: DEFAULT_MIMETYPES });
    return { db, engine, workspaceId, sessionId, loopId, turnId };
};

test("{§tokenomics} EDIT stores entry_channels.weight from the model-agnostic ruler", async () => {
    const { db, engine, workspaceId, sessionId, loopId, turnId } = await setup();
    try {
        const content = "alpha beta gamma delta";
        const result = await engine.dispatch({
            statement: wsEditStmt("/notes", content),
            workspaceId, sessionId, loopId, turnId, sequence: 1, origin: "model",
        }) as { status: number; entryId: number | null };
        assert.equal(result.status, 201);
        assert.ok(result.entryId !== null);
        const ch = await db.tok_channel_weight.get<{ weight: number }>({ entry_id: result.entryId, name: "body" });
        // The write-time stamp is the model-agnostic ruler ({§tokenomics}): ceil(len/2).
        assert.equal(ch?.weight, Math.ceil(content.length / 2));
        assert.ok((ch?.weight ?? 0) > 0, "weight is populated at write");
    } finally { await db.close(); }
});

test("{§tokenomics} dispatched op stores log_entries.weight from its complete canonical log body", async () => {
    const { db, engine, workspaceId, sessionId, loopId, turnId } = await setup();
    try {
        let logEntryId = 0;
        await engine.dispatch({
            statement: wsEditStmt("/x", "hello world"),
            workspaceId, sessionId, loopId, turnId, sequence: 1, origin: "model",
            onDispatch: (id: number) => { logEntryId = id; },
        });
        assert.ok(logEntryId > 0, "a log entry was written");
        const row = await db.tok_log_weight.get<{ rx: string; weight: number }>({ id: logEntryId });
        const result = JSON.parse(row?.rx ?? "null") as { receipt?: { effect?: { context?: unknown } } };
        const context = result.receipt?.effect?.context;
        assert.equal(typeof context, "string", "the successful EDIT retains its canonical receipt context");
        assert.equal(row?.weight, contentWeight(context as string));
    } finally { await db.close(); }
});

test("{§tokenomics} entry_channels.weight honors an injected ruler override (test seam)", async () => {
    const db = await openMigrated();
    try {
        const workspaceId = await insertWorkspace(db, `tok-prov-${crypto.randomUUID()}`);
        const sessionId = await insertSession(db, workspaceId);
        const loopId = await insertLoop(db, sessionId, 1, "p");
        const turnId = await insertTurn(db, loopId, 1, 200);
        // Inject a distinctive weight (constant 100) — unmistakably not ceil(len/4).
        const engine = new Engine({ db, schemes: new SchemeRegistry(), mimetypes: DEFAULT_MIMETYPES, weigh: () => 100 });
        let logEntryId = 0;
        const result = await engine.dispatch({
            statement: wsEditStmt("/notes", "alpha beta gamma"),
            workspaceId, sessionId, loopId, turnId, sequence: 1, origin: "model",
            onDispatch: (id: number) => { logEntryId = id; },
        }) as { status: number; entryId: number | null };
        const ch = await db.tok_channel_weight.get<{ weight: number }>({ entry_id: result.entryId, name: "body" });
        assert.equal(ch?.weight, 100, "the write stamp honors the injected weight (test seam); production injects the chars/2 ruler");
        const log = await db.tok_log_weight.get<{ weight: number }>({ id: logEntryId });
        assert.equal(log?.weight, 100, "the same injected ruler weighs canonical log content once");
    } finally { await db.close(); }
});

test("{§tokenomics} below pressure the gauge carries populated tokens and budget fields", async () => {
    const db = await openMigrated();
    try {
        const workspaceId = await insertWorkspace(db, `tok-bud-${crypto.randomUUID()}`);
        const sessionId = await insertSession(db, workspaceId);
        const loopId = await insertLoop(db, sessionId, 1, "p");
        const engine = new Engine({ db, schemes: new SchemeRegistry(), mimetypes: DEFAULT_MIMETYPES });
        const provider = new Mock({ contextWindow: 100000, responses: [{ assistant: { content: "", reasoning: null, ops: [completeStmt()] } }] });
        const result = await engine.runTurn({ provider, workspaceId, sessionId, loopId, messages: [{ role: "system", content: "SD" }, { role: "user", content: "go" }] });
        const row = await db.test_get_packet.get<{ packet: string }>({ id: result.turnId });
        const packet = JSON.parse(row!.packet) as { weight: number; curationWeight: number };
        const budget = packetSection(packet, "budget");
        const state = JSON.parse(budget) as { tokens: number; budget: number; percent: number };
        assert.deepEqual(Object.keys(state), ["tokens", "budget", "percent"], `below pressure the gauge omits the inventory; got: ${budget}`);
        assert.equal(budget.split("\n").length, 1, "the model-facing gauge is one JSON line");
        const usage = state.tokens; const ceiling = state.budget;
        assert.ok(usage > 0, "inbound prompt row gives positive curatable usage, not a leftover placeholder");
        assert.equal(usage, packet.curationWeight, "displayed usage is the exact persisted curatable log weight");
        assert.ok(packet.curationWeight < packet.weight, "curatable log weight excludes the non-curatable packet floor");
        assert.equal(state.percent, Math.floor(usage * 100 / ceiling), "the share is the gauge's own figures");
        assert.ok(usage < ceiling * 0.8, "the admitted packet stays below pressure");
        assert.doesNotMatch(budget, /%|\{\{/u, "the readout carries no percent sign or placeholder");
    } finally { await db.close(); }
});

test("{§tokenomics} a packet past the window preserves exact evidence in its terminal Problem", async () => {
    const db = await openMigrated();
    const partitionKeys = ["PLURNK_PROVIDERS_OUTPUT_BUDGET", "PLURNK_PROVIDERS_REASONING_BUDGET"] as const;
    const previousPartition = partitionKeys.map((key) => process.env[key]);
    try {
        const workspaceId = await insertWorkspace(db, `tok-over-${crypto.randomUUID()}`);
        const sessionId = await insertSession(db, workspaceId);
        const loopId = await insertLoop(db, sessionId, 1, "p");
        // {§tokenomics} — the envelope rides the provider: an
        // 11-token context and a two-token total output budget leave nine input tokens.
        process.env.PLURNK_PROVIDERS_OUTPUT_BUDGET = "2";
        delete process.env.PLURNK_PROVIDERS_REASONING_BUDGET;
        const engine = new Engine({ db, schemes: new SchemeRegistry(), mimetypes: DEFAULT_MIMETYPES });
        // An 11-token provider context − 2 output tokens → input capacity 9; the packet's own
        // scaffolding alone blows past it.
        const provider = new Mock({ contextWindow: 11, responses: [{ assistant: { content: "", reasoning: null, ops: [completeStmt()] } }] });
        const result = await engine.runTurn({ provider, workspaceId, sessionId, loopId, messages: [{ role: "system", content: "SD" }, { role: "user", content: "go" }] });
        assert.equal(result.status, 413, "past the wall, the loop ends rather than ask the window for what it has not got");
        assert.equal(provider.remaining, 1, "curation overflow prevents provider I/O");
        const turn = await db.test_get_turn.get<{ packet: string | null; producer: string; kind: string }>({ id: result.turnId });
        assert.equal(turn?.packet, null, "an over-ceiling candidate is never stored as a model request");
        assert.deepEqual(
            { producer: turn?.producer, kind: turn?.kind },
            { producer: "model", kind: "inference" },
            "the rejected candidate retains its original identity",
        );
        const rows = await db.test_log_entries_by_turn.all<{ op: string | null; origin: string; tx: string }>({ turn_id: result.turnId });
        const plan = rows.find((row) => row.op === "note" && row.origin === "_plurnk");
        assert.equal(plan, undefined, "admission never manufactures a cleanup note");
        const problem = result.curationFailure?.problem as { detail?: string; tokens?: number; wall?: number; excess?: number } | undefined;
        assert.ok(problem !== undefined, "the terminal owns exact evidence ({§tokenomics})");
        assert.equal(problem.detail, "Context window overflow: the packet exceeds the model's window."); // {§operation-results}
        const { tokens, wall, excess } = problem;
        assert.ok(typeof tokens === "number" && typeof wall === "number" && typeof excess === "number");
        assert.ok(tokens > wall, `tokens ${tokens} exceed the wall of ${wall}`);
        assert.equal(excess, tokens - wall, "the excess reconciles exactly");
    } finally {
        partitionKeys.forEach((key, index) => {
            const previous = previousPartition[index];
            if (previous === undefined) delete process.env[key];
            else process.env[key] = previous;
        });
        await db.close();
    }
});

test("{§tokenomics} the loop's latest reported prompt count updates its ceiling without changing cost units", async () => {
    const db = await openMigrated();
    try {
        const workspaceId = await insertWorkspace(db, `tok-cal-${crypto.randomUUID()}`);
        const sessionId = await insertSession(db, workspaceId);
        const loopId = await insertLoop(db, sessionId, 1, "p");
        const engine = new Engine({ db, schemes: new SchemeRegistry(), mimetypes: DEFAULT_MIMETYPES });
        const reported = 100;
        const charged = { inputTokens: reported, totalTokens: reported };
        const provider = new Mock({ contextWindow: 100000, responses: [
            { assistant: { content: "", reasoning: null, ops: [noteStmt("Continue.")] }, usage: charged },
            { assistant: { content: "", reasoning: null, ops: [noteStmt("Continue.")] }, usage: charged },
            { assistant: { content: "", reasoning: null, ops: [noteStmt("Continue.")] }, usage: charged },
            { assistant: { content: "", reasoning: null, ops: [completeStmt()] }, usage: charged },
        ] });
        const messages = [{ role: "system" as const, content: "SD" }, { role: "user" as const, content: "U" }];
        const shown: number[] = [];
        const ceilings: number[] = [];
        const weights: number[] = [];
        const curationWeights: number[] = [];
        const floors: number[] = [];
        for (let turn = 1; turn <= 4; turn += 1) {
            const result = await engine.runTurn({ provider, workspaceId, sessionId, loopId, messages });
            const packet = JSON.parse((await db.test_get_packet.get<{ packet: string }>({ id: result.turnId }))!.packet) as { weight: number; curationWeight: number };
            const m = packetSection(packet, "budget").match(/"tokens":\s*(\d+)/);
            assert.ok(m, `turn ${turn} carries a readout`);
            shown.push(Number(m[1]));
            ceilings.push(Number(packetSection(packet, "budget").match(/"budget":\s*(\d+)/)?.[1]));
            weights.push(packet.weight);
            curationWeights.push(packet.curationWeight);
            floors.push(packet.weight - packet.curationWeight);
        }
        assert.deepEqual(shown, curationWeights, "curation costs retain the measured curatable weight before and after calibration");
        assert.equal(ceilings[0] + floors[0], provider.inputCapacity, "before any response the curatable room plus floor equals inputCapacity");
        assert.deepEqual(
            ceilings.slice(1).map((c, index) => c + floors[index + 1]),
            weights.slice(0, -1).map((w) => TokenCalibration.capacity(provider.inputCapacity, { weight: w, reported })!),
            "each settled response updates the calibrated ratio for the next packet of the loop",
        );
        assert.notEqual(new Set(weights.slice(1)).size, 1, "later packets weigh differently");
    } finally { await db.close(); }
});
});

describe("Engine.budget-enforce", () => {
const response = (ops: PlurnkStatement[]): MockResponse => ({
    assistant: { content: "", ops, reasoning: null },
});
const okSends = (n: number): MockResponse[] => Array.from({ length: n }, () => response([completeStmt("ok")]));

const MESSAGES = [{ role: "system" as const, content: "You are an agent." }, { role: "user" as const, content: "go" }];

const plainEngine = (db: Db): Engine => new Engine({ db, schemes: new SchemeRegistry() });
class DeferredCapacityMock extends Mock {
    override async countPromptTokens() {
        return {
            kind: "estimate" as const,
            tokens: 1,
            source: "test:deferred-capacity",
            detail: "fixture deliberately leaves physical admission to the upstream mock",
        };
    }
}

class ExactCharCapacityMock extends Mock {
    override async countPromptTokens(messages: readonly ChatMessage[]) {
        return {
            kind: "exact" as const,
            tokens: messages.reduce((sum, { content }) => sum + content.length, 0),
            source: "test:exact-chars",
        };
    }
}

const PROMPT_CAPACITY_SENTINEL = "prompt-capacity-recovery-witness";
const requestChars = (messages: readonly ChatMessage[]): number => messages.reduce((total, message) => total + chatMessageText(message).length, 0);
class UpstreamPromptCapacityMock extends Mock {
    static readonly maxRequestChars = 30_000;
    readonly requests: ChatMessage[][] = [];

    override async countPromptTokens(messages: readonly ChatMessage[]) {
        return {
            kind: "estimate" as const,
            tokens: messages.reduce((sum, message) => sum + Math.ceil(chatMessageText(message).length / 2), 0),
            source: "test:upstream-capacity-oracle",
            detail: "fixture leaves final capacity judgment to the upstream provider",
        };
    }

    override async generate(args: Parameters<Mock["generate"]>[0]): ReturnType<Mock["generate"]> {
        this.requests.push(args.messages.map((message) => ({ ...message })));
        if (requestChars(args.messages) > UpstreamPromptCapacityMock.maxRequestChars) {
            const capacity = await this.assessRequestCapacity(args.messages, args.maxOutputTokens);
            const accounting = validateProviderRequestAccounting({
                provider: "provider:mock",
                model: this.model,
                outcome: "error",
                status: 413,
                cost: { kind: "unknown", reason: "upstream rejected the request before generation" },
            });
            const settle = await args.observeRequest?.({ provider: "provider:mock", model: this.model });
            await settle?.(accounting);
            throw new ProviderError(
                "mock",
                "capacity_exceeded",
                "Upstream rejected the projected prompt body as too large.",
                {
                    accounting: [accounting],
                    capacity,
                    extensions: { capacityStage: "upstream" },
                },
            );
        }
        return super.generate(args);
    }
}

const mockAt = (
    capacity: number,
    responses: MockResponse[],
    window = 4096,
    deferPhysicalAdmission = false,
): Mock => {
    const keys = ["PLURNK_PROVIDERS_OUTPUT_BUDGET", "PLURNK_PROVIDERS_REASONING_BUDGET"] as const;
    const previous = keys.map((key) => process.env[key]);
    process.env.PLURNK_PROVIDERS_OUTPUT_BUDGET = String(Math.max(1, window - Math.min(capacity, window - 1)));
    delete process.env.PLURNK_PROVIDERS_REASONING_BUDGET;
    const ProviderClass = deferPhysicalAdmission ? DeferredCapacityMock : Mock;
    const provider = new ProviderClass({ contextWindow: window, responses });
    keys.forEach((key, index) => {
        if (previous[index] === undefined) delete process.env[key];
        else process.env[key] = previous[index];
    });
    return provider;
};
const exactCharAt = (capacity: number, responses: MockResponse[], window = 1_000_000): ExactCharCapacityMock => {
    const keys = ["PLURNK_PROVIDERS_OUTPUT_BUDGET", "PLURNK_PROVIDERS_REASONING_BUDGET"] as const;
    const previous = keys.map((key) => process.env[key]);
    process.env.PLURNK_PROVIDERS_OUTPUT_BUDGET = String(window - capacity);
    delete process.env.PLURNK_PROVIDERS_REASONING_BUDGET;
    const provider = new ExactCharCapacityMock({ contextWindow: window, responses });
    keys.forEach((key, index) => {
        if (previous[index] === undefined) delete process.env[key];
        else process.env[key] = previous[index];
    });
    return provider;
};
const envelope = async (db: Db): Promise<{ workspaceId: number; sessionId: number; loopId: number }> => {
    const workspaceId = await insertWorkspace(db, `ge-${crypto.randomUUID()}`);
    const sessionId = await insertSession(db, workspaceId);
    const loopId = await insertLoop(db, sessionId, 1, "go");
    return { workspaceId, sessionId, loopId };
};

test("{§tokenomics} the cold-start ceiling subtracts only the non-curatable packet floor", async () => {
    const db = await openMigrated();
    try {
        const b = new PacketBuilder({ db, schemes: new SchemeRegistry(), executors: () => undefined });
        const { workspaceId, sessionId, loopId } = await envelope(db);
        const provider = mockAt(9998, [], 10_000);
        const packet = await b.buildRequestPacket({
            workspaceId, sessionId, loopId, provider, currentTurnSeq: 1,
            initialMessages: MESSAGES, gitStatus: null,
        });
        assert.equal(packet.curationWeight, 0, "an empty curatable log starts at zero curatable weight");
        assert.equal(b.curationBudgetFor(packet), 9998 - packet.weight, "cold-start curatable room is inputCapacity minus the non-curatable floor");
    } finally { await db.close(); }
});

test("{§tokenomics} {§provider-surface} an exact prompt over the reservation but under the wall is admitted with its grant flexed", async () => {
    const db = await openMigrated();
    try {
        const { workspaceId, sessionId, loopId } = await envelope(db);
        const engine = plainEngine(db);
        await engine.runTurn({
            provider: mockAt(999_000, [response([noteStmt("continue")])], 1_000_000),
            workspaceId,
            sessionId,
            loopId,
            messages: MESSAGES,
            turnNumber: 1,
        });
        const next = await db.engine_next_turn_sequence.get<{ next: number }>({ loop_id: loopId });
        if (next === undefined) throw new Error("next turn sequence unavailable");
        const probeProvider = mockAt(999_000, [], 1_000_000);
        const probeBuilder = new PacketBuilder({ db, schemes: new SchemeRegistry(), executors: () => undefined });
        const probe = await probeBuilder.buildRequestPacket({
            initialMessages: MESSAGES,
            workspaceId,
            sessionId,
            loopId,
            currentTurnSeq: next.next,
            provider: probeProvider,
            gitStatus: null,
        });
        const exactChars = PacketWire.packetToWireMessages(probe)
            .reduce((sum, { content }) => sum + content.length, 0);
        const capacity = Math.floor((probe.weight + exactChars) / 2);
        assert.ok(probe.weight < capacity && capacity < exactChars, "fixture separates the curation ruler from provider tokens");

        // {§provider-capacity-admission}: over the reservation, under the wall — the request goes, and the
        // grant is the window's remainder ({§provider-capacity-admission}), never below the floor.
        const roomy = exactCharAt(capacity, [response([noteStmt("admitted")])]);
        assert.equal(roomy.inputCapacity, capacity);
        assert.ok(roomy.inputWall !== null && roomy.inputWall > exactChars, "a million-token window's wall is far above the exact count");
        const admitted = await engine.runTurn({ provider: roomy, workspaceId, sessionId, loopId, messages: MESSAGES, turnNumber: 2 });
        assert.equal(admitted.status, 102, "between the reservation and the wall the request is admitted");
        assert.equal(roomy.remaining, 0, "the response was generated");
        const admittedCalls = (await db.test_model_calls.all<{ capacity: string | null }>({ turn_id: admitted.turnId }))
            .map(({ capacity: evidence }) => JSON.parse(evidence ?? "null") as { decision?: string; responseMax?: number; outputFloor?: number; outputBudget?: number } | null);
        assert.ok(admittedCalls.some((evidence) => evidence?.decision === "admit"
            && typeof evidence.responseMax === "number" && typeof evidence.outputBudget === "number" && typeof evidence.outputFloor === "number"
            && evidence.responseMax < evidence.outputBudget && evidence.responseMax >= evidence.outputFloor),
        "the grant is flexed down from the budget and never below the floor");
    } finally { await db.close(); }
});

test("{§tokenomics}: an upstream capacity refusal is the provider's own 413 — one request, no resend, durable evidence", async () => {
    const db = await openMigrated();
    try {
        const workspaceId = await insertWorkspace(db, `prompt-capacity-${crypto.randomUUID()}`);
        const sessionId = await insertSession(db, workspaceId);
        const loopId = await insertLoop(
            db,
            sessionId,
            1,
            `${PROMPT_CAPACITY_SENTINEL}\n${"large prompt body\n".repeat(3_000)}`,
        );
        const provider = new UpstreamPromptCapacityMock({
            contextWindow: 100_000,
            responses: [response([completeStmt("recovered")])],
        });
        const result = await plainEngine(db).runTurn({
            provider,
            workspaceId,
            sessionId,
            loopId,
            messages: MESSAGES,
            turnNumber: 1,
        });

        assert.equal(result.status, 413, "the provider's own rejection is the turn's outcome");
        assert.equal(result.capacityHardStop, true);
        assert.equal(result.capacityFailure?.problem?.capacityStage, "upstream", "the failure names where it was judged");
        assert.equal(provider.requests.length, 1, "the rejected request is the only physical request: nothing is withheld and resent on the model's behalf");
        assert.equal(provider.remaining, 1, "the queued response is never consumed");
        assert.ok(requestChars(provider.requests[0]) > UpstreamPromptCapacityMock.maxRequestChars);
        assert.ok(provider.requests[0].some((message) => chatMessageText(message).includes(PROMPT_CAPACITY_SENTINEL)), "the arrival rode whole: by the packet's own ruler it fit");

        const calls = await db.test_model_calls.all<{ state: string; capacity: string | null }>({ turn_id: result.turnId });
        assert.deepEqual(calls.map(({ state }) => state), ["error"]);
        assert.ok(calls.every(({ capacity }) => capacity !== null), "the logical request retains its request-shaped capacity evidence");
        const attempts = await db.test_turn_attempts.all<{ accepted: number | null }>({ turn_id: result.turnId });
        assert.deepEqual(attempts.map(({ accepted }) => accepted), [null], "the response-less call remains unclassified");
        const requests = await db.test_provider_requests.all<{ outcome: string }>({ turn_id: result.turnId });
        assert.deepEqual(requests.map(({ outcome }) => outcome), ["error"], "the physical request remains a cardinal accounting fact");

        const packet = JSON.parse((await db.test_get_packet.get<{ packet: string }>({ id: result.turnId }))!.packet);
        const arrival = logEntries(packet).find(({ logPath: path }) => path.endsWith("/send"));
        assert.ok(arrival && typeof arrival.body === "string" && arrival.body.includes(PROMPT_CAPACITY_SENTINEL), "the stored request is the request that was sent: the arrival, whole");
        const errors = await db.test_error_rows_for_session.all<{ rx: string }>({ session_id: sessionId });
        assert.equal(errors.length, 1, "the failure is one durable error row");
        assert.equal((JSON.parse(errors[0].rx) as { problem?: { status?: number } }).problem?.status, 413);
    } finally {
        await db.close();
    }
});

test("{§packet-assembly} an estimate defers physical admission to the upstream provider", async () => {
    const db = await openMigrated();
    try {
        const { workspaceId, sessionId, loopId } = await envelope(db);
        const engine = plainEngine(db);
        const messages = [MESSAGES[0], { role: "user" as const, content: "漢".repeat(256) }];
        let measuredMessages: readonly { role: string; content: string }[] | undefined;
        const mock = Object.assign(mockAt(199_998, okSends(3), 200_000), {
            countPromptTokens: async (candidate: readonly { role: string; content: string }[]) => {
                measuredMessages = candidate;
                return {
                    kind: "estimate" as const,
                    tokens: Math.ceil(candidate.reduce((sum, message) => sum + message.content.length, 0) / 2),
                    source: "heuristic:chars2",
                    detail: "request framing and serving vocabulary are unknown",
                };
            },
        });
        const result = await engine.runLoop({ provider: mock, workspaceId, sessionId, loopId, messages, maxTurns: 5 });
        assert.equal(result.result.status, 200);
        assert.equal(mock.remaining, 2, "an empirical estimate neither admits nor rejects; the upstream mock receives the request");
        // {§packet-assembly} — the provider measured the envelope PacketWire dispatched: the system
        // slot first, the clump last, and nothing but the model's own program between the user messages.
        const roles = measuredMessages?.map(({ role }) => role) ?? [];
        assert.equal(roles[0], "system");
        assert.equal(roles.at(-1), "user");
        assert.ok(roles.every((role) => role === "system" || role === "user" || role === "assistant"), `unexpected role in ${roles.join(",")}`);
        const errors = await db.test_error_rows_for_session.all<{ rx: string }>({ session_id: sessionId });
        assert.equal(errors.length, 0, "deferred admission is not an error");
    } finally {
        await db.close();
    }
});

test("{§tokenomics} a proven request-token upper bound can authorize provider admission", async () => {
    const db = await openMigrated();
    try {
        const { workspaceId, sessionId, loopId } = await envelope(db);
        const engine = plainEngine(db);
        const mock = Object.assign(mockAt(199_998, [response([completeStmt("recovered")])], 200_000), {
            countPromptTokens: async () => ({
                kind: "upper_bound" as const,
                tokens: 1,
                source: "test:proven-request-bound",
            }),
        });
        const result = await engine.runLoop({ provider: mock, workspaceId, sessionId, loopId, messages: MESSAGES, maxTurns: 5 });
        assert.equal(result.result.status, 200);
        assert.equal(mock.remaining, 0, "the proven bound admits the request to generation");
    } finally {
        await db.close();
    }
});
});

describe("Engine.budget", () => {
test("{§provider-configuration} input capacity subtracts the total output budget once; reasoning is only its subset", async () => {
    const KEYS = ["PLURNK_PROVIDERS_OUTPUT_BUDGET", "PLURNK_PROVIDERS_REASONING_BUDGET"] as const;
    const prev = KEYS.map((k) => process.env[k]);
    process.env.PLURNK_PROVIDERS_OUTPUT_BUDGET = "3000";
    process.env.PLURNK_PROVIDERS_REASONING_BUDGET = "1000";
    const db = await openMigrated();
    try {
        const run = async (contextWindow: number): Promise<number> => {
            const workspaceId = await insertWorkspace(db, `part-${crypto.randomUUID()}`);
            const sessionId = await insertSession(db, workspaceId);
            const loopId = await insertLoop(db, sessionId, 1, "p");
            const engine = new Engine({ db, schemes: new SchemeRegistry() });
            const provider = new Mock({ contextWindow, responses: [response([completeStmt("done")])] });
            const r = await engine.runTurn({ provider, workspaceId, sessionId, loopId, messages: [{ role: "system", content: "SD" }, { role: "user", content: "go" }] });
            const packet = JSON.parse((await db.test_get_packet.get<{ packet: string }>({ id: r.turnId }))!.packet) as { weight: number; curationWeight: number };
            const state = JSON.parse(packetSection(packet, "budget")) as { budget: number };
            return state.budget + (packet.weight - packet.curationWeight);
        };
        assert.equal(await run(10000), 7000, "the total output budget is subtracted once before the non-curatable floor");
        assert.equal(await run(5000), 2000, "a narrower window retains the same total output budget");
        await assert.rejects(() => run(3000), /must leave positive input capacity/, "an output envelope cannot consume the complete context window");
    } finally {
        KEYS.forEach((k, i) => { if (prev[i] === undefined) delete process.env[k]; else process.env[k] = prev[i]; });
        await db.close();
    }
});

const response = (ops: PlurnkStatement[]): MockResponse => ({
    assistant: { content: "", ops, reasoning: null },
});

test("{§tokenomics} Engine.runTurn: context budget readout carries partition-derived maximum and assembled total", async () => {
    const db = await openMigrated();
    try {
        const workspaceId = await insertWorkspace(db, `ws-${crypto.randomUUID()}`);
        const sessionId = await insertSession(db, workspaceId);
        const loopId = await insertLoop(db, sessionId, 1, "go");
        const engine = new Engine({ db, schemes: new SchemeRegistry() });
        const provider = new Mock({ contextWindow: 4000, responses: [response([completeStmt("done")])] });
        const result = await engine.runTurn({
            provider, workspaceId, sessionId, loopId,
            messages: [{ role: "system", content: "You are an agent." }, { role: "user", content: "go" }],
        });
        const row = await db.test_get_packet.get<{ packet: string }>({ id: result.turnId });
        if (row === undefined) throw new Error("turn not found");
        const packet = JSON.parse(row.packet) as { weight: number; curationWeight: number };
        const budget = packetSection(packet, "budget");
        const floor = packet.weight - packet.curationWeight;
        const expectedBudget = 2720 - floor;
        // provider window 4000 − fixture total output budget 1280 = 2720 whole-packet allowance
        assert.match(budget, new RegExp(`"tokens":\\s*\\d+,"budget":${expectedBudget}\\b`, "u"), "state carries the floor-subtracted curatable room and curatable total");
        const usage = Number(/"tokens":\s*(\d+)/.exec(budget)?.[1]);
        assert.ok(usage > 0 && usage < expectedBudget, `active total ${usage} within (0, ${expectedBudget})`);
        assert.equal(usage, packet.curationWeight, "the model-facing token label projects the exact stored curatable log weight");
    } finally { await db.close(); }
});

test("{§tokenomics} Core starts curation at provider input capacity minus the non-curatable floor", async () => {
    const db = await openMigrated();
    try {
        const schemes = new SchemeRegistry();
        const packets = new PacketBuilder({
            db,
            schemes,
            executors: () => undefined,
        });
        const workspaceId = await insertWorkspace(db, `capacity-${crypto.randomUUID()}`);
        const sessionId = await insertSession(db, workspaceId);
        const loopId = await insertLoop(db, sessionId, 1, "go");
        const build = (provider: Mock) => packets.buildRequestPacket({
            workspaceId, sessionId, loopId, provider, currentTurnSeq: 1, gitStatus: null,
            initialMessages: [{ role: "user", content: "go" }],
        });
        const provider = new Mock({ contextWindow: 1_048_575, responses: [] });
        const built = await build(provider);
        assert.equal(built.curationWeight, 0);
        assert.equal(packets.curationBudgetFor(built), provider.inputCapacity! - built.weight);
        assert.equal(provider.inputCapacity, 1_048_575 - 1280);
        assert.equal(provider.reasoningBudget, 256);
        assert.equal(provider.outputBudget, 1280, "reasoning does not add to the total response envelope");

        const unknown = new Mock({ contextWindow: null, responses: [] });
        assert.equal(packets.curationBudgetFor(await build(unknown)), null, "unknown physical capacity remains unknown to curation");
    } finally {
        await db.close();
    }
});
});

describe("budget-stories", () => {
const MESSAGES = [{ role: "system" as const, content: "You are an agent." }, { role: "user" as const, content: "go" }];
const WINDOW = 100_000; // the provider's effective window — wide enough to hold a fat visible READ
const FAT = 4000;       // chars of read-back body — renders into the log, the only lever
const heavy = (chars: number): string => "x".repeat(chars);
const response = (ops: PlurnkStatement[]): MockResponse => ({
    assistant: { content: "", ops, reasoning: null },
});
const okSends = (n: number): MockResponse[] => Array.from({ length: n }, () => response([completeStmt("ok")]));
// A turn that writes a fat entry then READS it back (the read RESULT renders into
// the log — that is the budget pressure) then closes. The EDIT body is free; the
// READ render is not. Repeated n times for multi-turn accumulation.
// A heavy read turn — EDIT a fat entry then READ it back; the READ appears in the next turn's packet
// (that's what makes the next turn fat). It continues — the result is for the next turn
// and therefore cannot be observed in the emission that requested it.
const fatReads = (chars: number, n = 1): MockResponse[] =>
    Array.from({ length: n }, () => response([editStmt(urlPath("workspace", "big"), heavy(chars)), readStmt(urlPath("workspace", "big")), noteStmt("ok")]));

const engineAt = (db: Db): Engine => new Engine({ db, schemes: new SchemeRegistry() });
const ENVELOPE_KEYS = ["PLURNK_PROVIDERS_OUTPUT_BUDGET", "PLURNK_PROVIDERS_REASONING_BUDGET"] as const;
const mockCeiling = (ceiling: number, responses: MockResponse[]): Mock => {
    const prev = ENVELOPE_KEYS.map((key) => process.env[key]);
    process.env.PLURNK_PROVIDERS_OUTPUT_BUDGET = "2";
    delete process.env.PLURNK_PROVIDERS_REASONING_BUDGET;
    const m = new Mock({ contextWindow: ceiling + 2, responses });
    ENVELOPE_KEYS.forEach((key, index) => {
        if (prev[index] === undefined) delete process.env[key];
        else process.env[key] = prev[index];
    });
    return m;
};
const envelope = async (db: Db): Promise<{ workspaceId: number; sessionId: number; loopId: number }> => {
    const workspaceId = await insertWorkspace(db, `bs-${crypto.randomUUID()}`);
    const sessionId = await insertSession(db, workspaceId);
    const loopId = await insertLoop(db, sessionId, 1, "go");
    return { workspaceId, sessionId, loopId };
};
const packetOf = async (db: Db, turnId: number): Promise<{ weight: number; curationWeight: number; assistant?: { ops: unknown[] }; packet: object }> => {
    const row = await db.test_get_packet.get<{ packet: string }>({ id: turnId });
    const packet = JSON.parse(row!.packet) as { weight: number; curationWeight: number; assistant?: { ops: unknown[] } };
    return { ...packet, packet };
};
const budgetHeadline = (packet: object): { ceiling: number; usage: number; percent: number; free: number } => {
    const budget = packetSection(packet, "budget");
    const state = JSON.parse(budget.split("\n\n")[0]) as { tokens: number; budget: number };
    const usage = state.tokens;
    const ceiling = state.budget;
    return { ceiling, usage, percent: (usage / ceiling) * 100, free: ceiling - usage };
};
// Two reference measurements on throwaway sessions (deterministic FAT body), so the
// recovery ceilings track the real assembly and never magic numbers:
//   floor    = bare scaffolding (turn 1's pre-emission packet, no prior log)
//   expanded = floor + a fat READ log from the prior turn, all expanded
const measure = async (db: Db): Promise<{ floor: number; expanded: number; expandedCuration: number; expandedFloor: number }> => {
    const { workspaceId, sessionId, loopId } = await envelope(db);
    const wide = engineAt(db);
    const provider = new Mock({ contextWindow: WINDOW, responses: [...fatReads(FAT), ...okSends(1)] });
    const t1 = await wide.runTurn({ provider, workspaceId, sessionId, loopId, messages: MESSAGES, turnNumber: 1 });
    const t2 = await wide.runTurn({ provider, workspaceId, sessionId, loopId, messages: MESSAGES, turnNumber: 2 });
    const p1 = await packetOf(db, t1.turnId);
    const p2 = await packetOf(db, t2.turnId);
    return {
        floor: p1.weight,
        expanded: p2.weight,
        expandedCuration: p2.curationWeight,
        expandedFloor: p2.weight - p2.curationWeight,
    };
};

// 0 — the fattener actually fattens. If this fails every recovery story below is
// vacuous, so it is pinned first.
test("{§tokenomics} budget: a READ result renders into the log and weighs on the next turn's packet", async () => {
    const db = await openMigrated();
    try {
        const { floor, expanded } = await measure(db);
        assert.ok(expanded > floor + 200, `a fat READ log must add real weight (floor ${floor}, with-fat ${expanded})`);
    } finally { await db.close(); }
});

// 1 — cascade ok: comfortably under budget the overflow recovery is inert, delivered ≤100%.
test("{§tokenomics} budget: under the ceiling the turn delivers and the budget reads at or below 100%", async () => {
    const db = await openMigrated();
    try {
        const { workspaceId, sessionId, loopId } = await envelope(db);
        const engine = engineAt(db);
        // A large EDIT with in-progress inventory fits under the wide ceiling.
        const fatDeliver = [response([editStmt(urlPath("workspace", "big"), heavy(FAT)), noteStmt("ok")])];
        const t = await engine.runTurn({ provider: new Mock({ contextWindow: WINDOW, responses: fatDeliver }), workspaceId, sessionId, loopId, messages: MESSAGES, turnNumber: 1 });
        assert.equal(t.status, 102, "delivered");
        assert.equal(t.capacityHardStop, false, "no provider-capacity stop under a wide curation budget");
        const { percent } = budgetHeadline((await packetOf(db, t.turnId)).packet);
        assert.ok(percent <= 100, `delivered packet reads ≤100% (got ${percent}%)`);
    } finally { await db.close(); }
});

// 11 — provider-derived input capacity governs curation (a real build).
test("{§tokenomics} budget: the provider-derived input capacity is the curation ceiling", async () => {
    const db = await openMigrated();
    try {
        const { workspaceId, sessionId, loopId } = await envelope(db);
        const engine = new Engine({ db, schemes: new SchemeRegistry() });
        // {§tokenomics}: mockCeiling(10) gives context 12 with
        // a total output budget of 2, deriving input capacity 10. The ordinary
        // curation rail reports that exact derived ceiling before provider I/O.
        const provider = mockCeiling(10, okSends(1));
        const t = await engine.runTurn({ provider, workspaceId, sessionId, loopId, messages: MESSAGES, turnNumber: 2 });
        assert.equal(t.producer, "model");
        const budget = (t.curationFailure?.problem as { budget?: number } | undefined)?.budget;
        assert.equal(budget, 10, "context 12 − total output budget 2 → input capacity 10 ({§tokenomics})");
        assert.equal(provider.remaining, 1, "curation overflow prevents provider I/O");
    } finally { await db.close(); }
});

test("{§tokenomics}: a composed packet's largest inventory points to its dominant visible log body", async () => {
    const db = await openMigrated();
    try {
        const { expandedCuration, expandedFloor } = await measure(db);
        const { workspaceId, sessionId, loopId } = await envelope(db);
        const engine = engineAt(db);
        await engine.runTurn({
            provider: new Mock({ contextWindow: WINDOW, responses: fatReads(FAT) }),
            workspaceId, sessionId, loopId, messages: MESSAGES,
        });
        const pressureCeiling = expandedFloor + Math.ceil(expandedCuration / 0.85);
        const pressured = await engine.runTurn({
            provider: mockCeiling(pressureCeiling, okSends(1)),
            workspaceId, sessionId, loopId, messages: MESSAGES,
        });
        const stored = await packetOf(db, pressured.turnId);
        const budget = packetSection(stored.packet, "budget");
        const object = JSON.parse(budget.split("\n\n")[0]) as { tokens: number; budget: number; percent: number; largest: Array<{ path: string; tokens: number }> };
        assert.deepEqual(Object.keys(object), ["tokens", "budget", "percent", "largest"], "the share sits after the totals; the inventory follows it");
        assert.equal(object.percent, Math.floor(object.tokens * 100 / object.budget), "the pressured packet's share is the gauge's own, inventory included");
        const inventory = object.largest;
        assert.ok(inventory.length > 0, "the pressure inventory rides inside the JSON object");
        const [largest] = inventory;
        assert.match(largest.path, /^log:\/\/\/\d+\/\d+\/\d+\/[a-z]+$/u);
        assert.equal(typeof largest.tokens, "number");
        const advised = logEntries(stored.packet).find((row) => row.logPath === largest.path);
        assert.equal(largest.tokens, advised?.tokens, "inventory and receipt use the same complete-row charge");
        assert.equal(typeof advised?.body, "string", "the advised row is currently open in the same packet");
        assert.equal(object.tokens, stored.curationWeight, "conditional advice participates in exact curatable accounting");
    } finally { await db.close(); }
});
});

describe("context-admission", () => {
const messages = [{ role: "system" as const, content: "An agent." }, { role: "user" as const, content: "Review the evidence." }];
const note = (body: string): MockResponse => ({ assistant: { content: `await plurnk.note({"text":"${body}"});`, reasoning: null } });
const PROSE = "Prose runs four characters to a token. ".repeat(100);
const CODE = "{[(<>)]};=".repeat(600);

// The provider's vocabulary: a bracket, a semicolon or an equals sign is a token of its own, anything else
// runs four characters to a token. `charsPerToken` 1 makes every character a token.
const vocabulary = (charsPerToken: 1 | 4) => (text: string): number => {
    let dense = 0;
    for (const char of text) if ("{}()[];=<>".includes(char)) dense++;
    return dense + Math.ceil((text.length - dense) / charsPerToken);
};

class CountingMock extends Mock {
    readonly #script: MockResponse[];
    readonly #count: (text: string) => number;
    constructor(contextWindow: number, script: MockResponse[], count: (text: string) => number) {
        super({ contextWindow, responses: script });
        this.#script = script;
        this.#count = count;
    }

    override async countPromptTokens(prompt: readonly ChatMessage[]) {
        return { kind: "exact" as const, tokens: prompt.reduce((sum, message) => sum + this.#count(chatMessageText(message)), 0), source: "test:vocabulary" };
    }

    // The usage of the next response is the count of the request it answers.
    override async generate(args: Parameters<Mock["generate"]>[0]): ReturnType<Mock["generate"]> {
        const next = this.#script[this.#script.length - this.remaining];
        if (next !== undefined) {
            const { tokens } = await this.countPromptTokens(args.messages);
            next.usage = { inputTokens: tokens, totalTokens: tokens };
        }
        return await super.generate(args);
    }
}

// The room in provider tokens: `capacity` sizes the budget, `wall` admits ({§tokenomics}).
const providerAt = ({ capacity, wall }: { capacity: number; wall: number }, script: MockResponse[], charsPerToken: 1 | 4 = 4): CountingMock => {
    const keys = ["PLURNK_PROVIDERS_OUTPUT_BUDGET", "PLURNK_PROVIDERS_OUTPUT_FLOOR", "PLURNK_PROVIDERS_REASONING_BUDGET"] as const;
    const previous = keys.map((key) => process.env[key]);
    const floor = 1_000;
    try {
        process.env.PLURNK_PROVIDERS_OUTPUT_BUDGET = String(wall + floor - capacity);
        process.env.PLURNK_PROVIDERS_OUTPUT_FLOOR = String(floor);
        delete process.env.PLURNK_PROVIDERS_REASONING_BUDGET;
        return new CountingMock(wall + floor, script, vocabulary(charsPerToken));
    } finally {
        keys.forEach((key, index) => {
            if (previous[index] === undefined) delete process.env[key];
            else process.env[key] = previous[index];
        });
    }
};
const ROOMY = { capacity: 900_000, wall: 990_000 };

const fixture = async () => {
    const db = await openMigrated();
    const workspaceId = await insertWorkspace(db, `context-admission-${crypto.randomUUID()}`);
    const sessionId = await insertSession(db, workspaceId);
    const loopId = await insertLoop(db, sessionId, 1, "Review the evidence.");
    const engine = new Engine({ db, schemes: new SchemeRegistry() });
    const builder = new PacketBuilder({ db, schemes: new SchemeRegistry(), executors: () => undefined });
    // The next request as it would be built now.
    const probe = async (provider: Mock): Promise<RequestPacket> => {
        const next = await db.engine_next_turn_sequence.get<{ next: number }>({ loop_id: loopId });
        return await builder.buildRequestPacket({
            initialMessages: messages, workspaceId, sessionId, loopId, provider, currentTurnSeq: next!.next, gitStatus: null,
        });
    };
    return { db, workspaceId, sessionId, loopId, engine, probe };
};
const exact = (provider: CountingMock, request: readonly ChatMessage[]) => provider.countPromptTokens(request).then(({ tokens }) => tokens);

test("{§tokenomics}: calibrated on prose, denser code can exceed the calibrated budget while staying under the wall; the complete packet and its emission history go whole with the over-budget notice", async () => {
    const { db, workspaceId, sessionId, loopId, engine, probe } = await fixture();
    try {
        const roomy = providerAt(ROOMY, [note(PROSE), note(PROSE), note(PROSE), note(CODE)]);
        for (let turn = 0; turn < 4; turn++) await engine.runTurn({ workspaceId, sessionId, loopId, messages, provider: roomy });
        const sample = await TokenCalibration.forLoop(db, "mock", loopId);
        assert.ok(sample !== undefined && sample.weight > sample.reported, "prose turns measured below their character weight");

        const full = await probe(roomy);
        const estimate = TokenCalibration.estimatedTokens(full.weight, sample);
        const exactTokens = await exact(roomy, PacketWire.packetToWireMessages(full));
        const wall = Math.max(estimate, exactTokens) + 350;

        const tight = providerAt({ capacity: Math.floor(estimate / 2), wall }, [note("Continuing the review.")]);
        const result = await engine.runTurn({ workspaceId, sessionId, loopId, messages, provider: tight });
        assert.equal(result.status, 102, "the request was sent, not ended");
        assert.equal(tight.received.length, 1, "one inference request");
        assert.ok(await exact(tight, tight.received[0]) <= wall, "what was sent fits the wall by the provider's own count");

        const packet = JSON.parse((await db.test_get_packet.get<{ packet: string }>({ id: result.turnId }))!.packet);
        const replay = packetSection(packet, "emission-history");
        assert.ok(replay.includes(PROSE) && replay.includes(CODE), "the previous programs stay whole in emission-history");
        const rows = logEntries(packet);
        const notes = rows.filter(({ logPath }) => logPath.endsWith("/note"));
        assert.equal(notes.length, 4, "all four NOTE receipts remain in the log");
        assert.ok(notes.every(({ size }) => size === undefined), "no row is reduced to a size receipt by the daemon");
        assert.equal(rows.filter(({ logPath }) => logPath.endsWith("/error")).length, 0, "{§tokenomics}: soft budget overflow never writes a synthetic log row");
        const overBudgetNotices = JSON.parse(packetSection(packet, "notices")) as Array<Record<string, unknown>>;
        assert.deepEqual(
            overBudgetNotices.find((n) => n.kind === "budget_exceeded"),
            {
                level: "warn",
                kind: "budget_exceeded",
                source: "engine:capacity",
                directive: 'mcp({ server: "plurnk", tool: "kill", aside: "...", arguments: { path: "log:///..." } })',
                message: "Context exceeds budget; new `read` and `find` bodies fail `413` until `log:///` items are retired or moved.",
            },
            "{§tokenomics}: the over-budget notice rides ## Notices on the request that fits",
        );
        const calls = await db.test_model_calls.all<{ capacity: string | null }>({ turn_id: result.turnId });
        assert.deepEqual(calls.map(({ capacity }) => JSON.parse(capacity ?? "null")?.decision), ["admit"], "no refused request reached the provider's generate");
    } finally { await db.close(); }
});

test("{§tokenomics}: a request the provider refuses by exact count ends the loop on the window-overflow Problem, and nothing is sent", async () => {
    const { db, workspaceId, sessionId, loopId, engine, probe } = await fixture();
    try {
        // The loop's first response sets its offset on prose; the tight provider counts every character,
        // so the exact count exceeds the wall even when the calibrated estimate sits below it.
        const roomy = providerAt(ROOMY, [note("Reading the evidence.")]);
        await engine.runTurn({ workspaceId, sessionId, loopId, messages, provider: roomy });
        const sample = await TokenCalibration.forLoop(db, "mock", loopId);
        assert.ok(sample !== undefined && sample.weight > sample.reported);
        const wall = (await probe(roomy)).weight;
        const tight = providerAt({ capacity: wall, wall }, [note("Continuing the review.")], 1);
        const result = await engine.runTurn({ workspaceId, sessionId, loopId, messages, provider: tight });
        assert.equal(result.status, 413);
        assert.equal(result.capacityHardStop, false, "the window's own terminal, not a provider failure");
        assert.equal(result.curationFailure?.problem?.detail, "Context window overflow: the packet exceeds the model's window."); // {§operation-results}
        assert.ok(Number(result.curationFailure?.problem?.tokens) > wall, "the terminal names the provider's exact count over the wall");
        assert.equal(tight.received.length, 0, "no inference request");
        const turn = await db.test_get_turn.get<{ packet: string | null }>({ id: result.turnId });
        assert.equal(turn!.packet, null, "a request that was never submitted is not provider evidence");
    } finally { await db.close(); }
});
});

describe("context-gauge", () => {
const recordRequest = async (
    db: Awaited<ReturnType<typeof openMigrated>>,
    turnId: number,
    input: number,
    options: { kind?: "emission" | "bare"; sequence?: number; capacity?: number } = {},
): Promise<void> => {
    const kind = options.kind ?? "emission";
    const capacity = JSON.stringify({
        decision: "admit",
        contextWindow: (options.capacity ?? 1000) + 1,
        maxInputTokens: null,
        maxOutputTokens: null,
        outputBudget: 1,
        reasoningBudget: null,
        inputCapacity: options.capacity ?? 1000,
        prompt: { kind: "exact", tokens: input, source: "context-gauge-fixture" },
    });
    const modelCall = await db.test_context_insert_model_call.get<{ id: number }>({
        turn_id: turnId,
        sequence: options.sequence ?? 1,
        kind,
    });
    if (kind === "emission") {
        await db.test_context_insert_attempt.run({ model_call_id: modelCall!.id });
    }
    await db.test_context_insert_request.run({ model_call_id: modelCall!.id, input });
    await db.test_context_close_model_call.run({
        id: modelCall!.id,
        capacity,
    });
};

test("{§tokenomics} loopUsage.contextTokens is the latest turn's prompt, not the summed total", async () => {
    const db = await openMigrated();
    try {
        const workspaceId = await insertWorkspace(db, `ctx-${crypto.randomUUID()}`);
        const sessionId = await insertSession(db, workspaceId);
        const loopId = await insertLoop(db, sessionId, 1, "go");
        // Two turns, a context that grows: prompts 100 then 250.
        const first = await db.test_context_insert_turn.get<{ id: number }>({
            loop_id: loopId,
            sequence: 1,
            curation_budget: null,
            curation_weight: 10,
        });
        const second = await db.test_context_insert_turn.get<{ id: number }>({
            loop_id: loopId,
            sequence: 2,
            curation_budget: null,
            curation_weight: 20,
        });
        await recordRequest(db, first!.id, 100);
        await recordRequest(db, second!.id, 250);

        const usage = await new Engine({ db, schemes: new SchemeRegistry() }).loopUsage(loopId);
        assert.equal(usage.accounting.usage?.inputTokens, 350, "inputTokens sums across physical requests");
        assert.equal(usage.contextTokens, 250, "contextTokens is the LAST turn's prompt (occupancy)");
    } finally { await db.close(); }
});

test("{§tokenomics} loopUsage.contextTokens ignores later BARE calls while accounting remains cardinal", async () => {
    const db = await openMigrated();
    try {
        const workspaceId = await insertWorkspace(db, `ctx-bare-${crypto.randomUUID()}`);
        const sessionId = await insertSession(db, workspaceId);
        const loopId = await insertLoop(db, sessionId, 1, "go");
        const turn = await db.test_context_insert_turn.get<{ id: number }>({
            loop_id: loopId,
            sequence: 1,
            curation_budget: 8192,
            curation_weight: 20,
        });
        await recordRequest(db, turn!.id, 250);
        await recordRequest(db, turn!.id, 1, { kind: "bare", sequence: 2 });

        const usage = await new Engine({ db, schemes: new SchemeRegistry() }).loopUsage(loopId);
        assert.equal(usage.accounting.requests.length, 2);
        assert.equal(usage.accounting.usage?.inputTokens, 251);
        assert.equal(usage.contextTokens, 250, "the gauge describes the emission packet, not the later isolated prompt");
    } finally { await db.close(); }
});

test("{§tokenomics} loopUsage keeps latest-turn curation and physical pairs together across a model switch", async () => {
    const db = await openMigrated();
    try {
        const workspaceId = await insertWorkspace(db, `ctx-size-${crypto.randomUUID()}`);
        const sessionId = await insertSession(db, workspaceId);
        const loopId = await insertLoop(db, sessionId, 1, "go");
        // Turn 1 ran a 49k-window model; turn 2 switched to a 200k-window model.
        const first = await db.test_context_insert_turn.get<{ id: number }>({
            loop_id: loopId,
            sequence: 1,
            curation_budget: 49152,
            curation_weight: 100,
        });
        const second = await db.test_context_insert_turn.get<{ id: number }>({
            loop_id: loopId,
            sequence: 2,
            curation_budget: 200000,
            curation_weight: 300,
        });
        await recordRequest(db, first!.id, 100, { capacity: 48_000 });
        await recordRequest(db, second!.id, 250, { capacity: 180_000 });

        const usage = await new Engine({ db, schemes: new SchemeRegistry() }).loopUsage(loopId);
        assert.equal(usage.curationWeight, 300);
        assert.equal(usage.curationBudget, 200000);
        assert.equal(usage.contextTokens, 250);
        assert.equal(usage.contextCapacity, 180_000, "physical occupancy and capacity come from the same latest emission call");
    } finally { await db.close(); }
});

test("{§tokenomics} loopUsage.curationBudget is null when provider input capacity is unknown", async () => {
    const db = await openMigrated();
    try {
        const workspaceId = await insertWorkspace(db, `ctx-null-${crypto.randomUUID()}`);
        const sessionId = await insertSession(db, workspaceId);
        const loopId = await insertLoop(db, sessionId, 1, "go");
        // A provider with unknown input capacity leaves the curation denominator NULL.
        const turn = await db.test_context_insert_turn.get<{ id: number }>({
            loop_id: loopId,
            sequence: 1,
            curation_budget: null,
            curation_weight: 10,
        });
        await recordRequest(db, turn!.id, 100);

        const usage = await new Engine({ db, schemes: new SchemeRegistry() }).loopUsage(loopId);
        assert.equal(usage.curationBudget, null);
    } finally { await db.close(); }
});

test("{§tokenomics} loopUsage does not reuse an earlier turn's context when the latest provider call never completed", async () => {
    const db = await openMigrated();
    try {
        const workspaceId = await insertWorkspace(db, `ctx-failed-${crypto.randomUUID()}`);
        const sessionId = await insertSession(db, workspaceId);
        const loopId = await insertLoop(db, sessionId, 1, "go");
        const completed = await db.test_context_insert_turn.get<{ id: number }>({
            loop_id: loopId,
            sequence: 1,
            curation_budget: 49152,
            curation_weight: 100,
        });
        await recordRequest(db, completed!.id, 100);
        await db.test_context_insert_turn.get<{ id: number }>({
            loop_id: loopId,
            sequence: 2,
            curation_budget: 200000,
            curation_weight: 200,
        });

        const usage = await new Engine({ db, schemes: new SchemeRegistry() }).loopUsage(loopId);
        assert.equal(usage.contextTokens, null, "an absent latest exchange remains unknown rather than fabricated zero");
        assert.equal(usage.curationWeight, 200);
        assert.equal(usage.curationBudget, 200000, "curation still describes the latest assembled request");
        assert.equal(usage.contextCapacity, null, "physical capacity does not fall back to an earlier turn");
    } finally { await db.close(); }
});

test("{§tokenomics} loopUsage binds physical usage and capacity to the same latest emission call", async () => {
    const db = await openMigrated();
    try {
        const workspaceId = await insertWorkspace(db, `ctx-preflight-${crypto.randomUUID()}`);
        const sessionId = await insertSession(db, workspaceId);
        const loopId = await insertLoop(db, sessionId, 1, "go");
        const turn = await db.test_context_insert_turn.get<{ id: number }>({
            loop_id: loopId,
            sequence: 1,
            curation_budget: 1000,
            curation_weight: 100,
        });
        await recordRequest(db, turn!.id, 80, { sequence: 1, capacity: 900 });
        const failedCapacity = JSON.stringify({
            decision: "reject",
            contextWindow: 801,
            maxInputTokens: null,
            maxOutputTokens: null,
            outputBudget: 1,
            reasoningBudget: null,
            inputCapacity: 800,
            prompt: { kind: "exact", tokens: 801, source: "context-gauge-fixture" },
        });
        const failed = await db.test_context_insert_failed_model_call.get<{ id: number }>({
            turn_id: turn!.id,
            sequence: 2,
        });
        await db.test_context_fail_model_call.run({ id: failed!.id, capacity: failedCapacity });
        await db.engine_open_turn_attempt.get({ model_call_id: failed!.id });

        const usage = await new Engine({ db, schemes: new SchemeRegistry() }).loopUsage(loopId);
        assert.equal(usage.contextTokens, null, "a preflight rejection issued no physical request and does not borrow the prior call's usage");
        assert.equal(usage.contextCapacity, 800, "capacity comes from that same latest rejected call");
        assert.equal(usage.accounting.usage?.inputTokens, 80, "cardinal accounting still retains the earlier physical request");
    } finally { await db.close(); }
});

test("{§tokenomics} runTurn stores provider-derived curation and request-shaped physical capacity", async () => {
    const db = await openMigrated();
    try {
        const workspaceId = await insertWorkspace(db, `ctx-budget-${crypto.randomUUID()}`);
        const sessionId = await insertSession(db, workspaceId);
        const loopId = await insertLoop(db, sessionId, 1, "go");
        const engine = new Engine({ db, schemes: new SchemeRegistry() });
        const provider = new Mock({ contextWindow: 8192, responses: [{ assistant: { content: "", reasoning: null, ops: [completeStmt("done")] } }] });
        const turn = await engine.runTurn({ provider, workspaceId, sessionId, loopId, messages: [{ role: "system", content: "S" }, { role: "user", content: "go" }] });
        const packet = JSON.parse((await db.test_get_packet.get<{ packet: string }>({ id: turn.turnId }))!.packet) as { weight: number; curationWeight: number };
        const usage = await engine.loopUsage(loopId);
        const expected = 8192 - Number(process.env.PLURNK_PROVIDERS_OUTPUT_BUDGET);
        assert.equal(usage.contextCapacity, expected);
        assert.equal(usage.curationBudget, expected - (packet.weight - packet.curationWeight));
        assert.equal(usage.curationWeight, packet.curationWeight);
        assert.ok((usage.curationWeight ?? 0) > 0);
    } finally { await db.close(); }
});

test("{§tokenomics} providers.list advertises resolved physical input capacity", async () => {
    const mock = new Mock({ contextWindow: 8192, responses: [makeMockResponse("await plurnk.done({\"text\":\"done\"});", 10)] });
    await withDaemon(mock, async (_db, _daemon, addr) => {
        const ws = await connect(addr);
        try {
            await rpcCall(ws, 1, "workspace.create", { name: "gauge-345" });
            const resp = await rpcCall(ws, 2, "providers.list");
            const result = resp.result as { aliases: Array<{ active: boolean; inputCapacity: number | null }> };
            const active = result.aliases.find((a) => a.active);
            const expected = 8192 - Number(process.env.PLURNK_PROVIDERS_OUTPUT_BUDGET);
            assert.equal(active?.inputCapacity, expected);
        } finally { ws.close(); }
    });
});
});

describe("packet-calibration", () => {
const messages = [{ role: "system" as const, content: "S" }, { role: "user" as const, content: "review" }];
const outputBudget = Number(process.env.PLURNK_PROVIDERS_OUTPUT_BUDGET);
const providerAt = (capacity: number | null, responses: MockResponse[] = [], model = "mock"): Mock =>
    new class extends Mock { override get model(): string { return model; } }({
        contextWindow: capacity === null ? null : capacity + outputBudget,
        responses,
    });
const response = (reported = 0): MockResponse => ({
    assistant: { content: "", reasoning: null, ops: [completeStmt("done")] },
    usage: { inputTokens: reported, totalTokens: reported },
});

const fixture = async (t: TestContext, prompt = "review") => {
    const db = await openMigrated();
    t.after(() => db.close());
    const workspaceId = await insertWorkspace(db, `packet-units-${crypto.randomUUID()}`);
    const sessionId = await insertSession(db, workspaceId);
    const loopId = await insertLoop(db, sessionId, 1, prompt);
    const schemes = new SchemeRegistry();
    const engine = new Engine({ db, schemes, mimetypes: DEFAULT_MIMETYPES });
    const packets = new PacketBuilder({ db, schemes, executors: () => undefined });
    const build = (provider = providerAt(100_000)) => packets.buildRequestPacket({
        workspaceId, sessionId, loopId, provider,
        initialMessages: messages, currentTurnSeq: 10, gitStatus: null,
    });
    return { db, workspaceId, sessionId, loopId, engine, packets, build };
};
type Fixture = Awaited<ReturnType<typeof fixture>>;

// The default reported count sits well under the smallest sample packet's weight, so the default
// direction is an enlarging conversion whatever turn zero carries.
const recordSamples = async ({ db, engine }: Fixture, counts = [100, 100, 100], model = "mock") => {
    const workspaceId = await insertWorkspace(db, `sample-source-${crypto.randomUUID()}`);
    const sessionId = await insertSession(db, workspaceId);
    const loopId = await insertLoop(db, sessionId, 1, "sample");
    const provider = providerAt(100_000, counts.map(response), model);
    const recorded: Array<{ turnId: number; packet: string }> = [];
    for (let sample = 0; sample < counts.length; sample++) {
        const result = await engine.runTurn({ workspaceId, sessionId, loopId, provider, messages });
        const row = await db.test_get_packet.get<{ packet: string }>({ id: result.turnId });
        assert.ok(row);
        recorded.push({ turnId: result.turnId, packet: row.packet });
    }
    return { loopId, recorded };
};

const prepareLog = async ({ db, workspaceId, sessionId, loopId, engine }: Fixture) => {
    const turnId = await insertTurn(db, loopId, 1);
    const args = { workspaceId, sessionId, loopId, turnId, origin: "model" as const };
    const target = urlPath("workspace", "/notes.txt");
    const content = "alpha beta gamma ".repeat(2_000);
    const created = await engine.dispatch({ ...args, sequence: 1, statement: editStmt(target, content) });
    assert.equal(created.status, 201);
    let readId = 0;
    const read = await engine.dispatch({
        ...args, sequence: 2, statement: readStmt(target, { marks: [1, -1] }),
        onDispatch: (id) => { readId = id; },
    });
    assert.equal(read.status, 200);
    assert.equal((await engine.dispatch({ ...args, sequence: 3, statement: findStmt(target) })).status, 200);
    assert.equal((await engine.dispatch({
        ...args, sequence: 4, statement: killStmt(urlPath("log", "/1/1/1/edit")),
    })).status, 200);
    return { args, content, readId };
};

const budgetOf = (packet: RequestPacket): {
    tokens: number;
    budget: number;
    largest?: Array<{ path: string; tokens: number }>;
} => JSON.parse(packetSection(packet, "budget").split("\n")[0]);

test("{§log-wire-format} non-unit calibration preserves one ruler for READ, FIND, inventory and total", async (t) => {
    const f = await fixture(t);
    await prepareLog(f);
    const uncalibrated = await f.build();
    await recordSamples(f);
    const sample = await TokenCalibration.forLoop(f.db, "mock", f.loopId);
    assert.ok(sample !== undefined && sample.weight > sample.reported);
    const uncalibratedFloor = uncalibrated.weight - uncalibrated.curationWeight!;
    const targetWholeBudget = uncalibratedFloor + Math.floor(uncalibrated.curationWeight! / 0.85);
    const provider = providerAt(Math.max(1, TokenCalibration.estimatedTokens(targetWholeBudget, sample)));
    const packet = await f.build(provider);
    const state = budgetOf(packet);
    const rows = logEntries(packet);
    const read = rows.find(({ logPath: path }) => path === "log:///1/1/2/read")!;
    assert.ok(read.tokens < state.tokens, "a visible READ cannot outweigh its curatable log");
    assert.equal(state.tokens, packet.curationWeight, "the total retains the measured curatable ruler");
    // {§packet-assembly}: each complete message is measured once.
    assert.equal(packet.weight, PacketWire.packetToWireMessages(packet).reduce((sum, message) => sum + contentWeight(message.content), 0));
    assert.equal(state.budget + (packet.weight - packet.curationWeight!), TokenCalibration.capacity(provider.inputCapacity, sample));
    assert.deepEqual(rows, logEntries(uncalibrated), "neither receipt nor FIND item costs are rewritten by calibration");
    const find = rows.find(({ logPath: path }) => path === "log:///1/1/3/find")!;
    assert.ok(Number(find.itemsTokenTotal) > 0, "the FIND witness has real resource accounting");
    assert.ok(state.largest?.some(({ path }) => path === read.logPath), "pressure identifies the dominant body");
    for (const item of state.largest!) {
        const row = rows.find(({ logPath: path }) => path === item.path)!;
        assert.equal(item.tokens, row.tokens, "the same row has the same cost in the pressure inventory");
    }
    assert.equal(f.packets.curationOverflow(packet), null);
});

test("{§tokenomics} new shared-model samples cannot resize the cached log or the folded prompt", async (t) => {
    const prompt = "A".repeat(40_000);
    const f = await fixture(t, prompt);
    const provider = providerAt(20_000, [response()]);
    const turn = await f.engine.runTurn({
        ...f, provider, messages: [{ role: "system", content: "S" }, { role: "user", content: prompt }],
    });
    const persisted = (await f.db.test_get_packet.get<{ packet: string }>({ id: turn.turnId }))!.packet;
    const before = await f.build(provider);
    const arrival = logEntries(before).find(({ logPath: path }) => path.endsWith("/send"));
    assert.ok(arrival, "the arrival row is in the packet");
    assert.equal(arrival.body, undefined, "the message did not fit the budget: it landed folded, its row its size and address");
    assert.deepEqual(Object.keys(arrival.size as object).toSorted(), ["lines", "tokens"], "the folded arrival states its size, never a preview");
    await recordSamples(f);
    const after = await f.build(provider);
    assert.notEqual(budgetOf(before).budget, budgetOf(after).budget, "the ceiling uses new model evidence");
    assert.equal(packetSection(after, "log"), packetSection(before, "log"), "all historical rows, including the bounded prompt, stay byte-identical");
    const prefix = (packet: RequestPacket) => PacketWire.packetToWireMessages(packet)
        .map(({ content }) => content.split("## Log Curation")[0]).join("\n");
    assert.equal(prefix(after), prefix(before), "the complete prefix before the volatile budget remains reusable");
    await recordSamples(f, [10_000, 10_000, 10_000, 10_000, 10_000]);
    const tighter = await f.build(provider);
    assert.ok(budgetOf(tighter).budget < budgetOf(before).budget, "a tighter conversion shrinks the room: the inverse direction is exercised too");
    assert.equal(packetSection(tighter, "log"), packetSection(before, "log"), "a shrinking allowance does not resize cached historical content either");
    assert.equal((await f.db.test_get_packet.get<{ packet: string }>({ id: turn.turnId }))!.packet, persisted, "calibration never rewrites request history");
});

test("{§tokenomics} a loop's latest sample updates its ratio; zero counts and other models leave it", async (t) => {
    const f = await fixture(t);
    const { loopId, recorded } = await recordSamples(f, [100, 200, 300, 400, 500, 600, 700]);
    const sample = { weight: StoredPacket.parse(recorded.at(-1)!.packet)!.weight, reported: 700 };
    assert.deepEqual(await TokenCalibration.forLoop(f.db, "mock", loopId), sample, "the loop's latest response sets its sample");
    assert.deepEqual(await TokenCalibration.forLoop(f.db, "mock", f.loopId), sample, "a loop without its own sample takes the model's latest sample");
    await recordSamples(f, [0, 0, 0]);
    await recordSamples(f, [10_000, 10_000, 10_000], "other-model");
    assert.deepEqual(await TokenCalibration.forLoop(f.db, "mock", f.loopId), sample, "zero counts and other models fix nothing for this model");
    const seeded = await f.build();
    assert.equal(budgetOf(seeded).budget + (seeded.weight - seeded.curationWeight!), TokenCalibration.capacity(100_000, sample), "a different session consumes the same model evidence");
    const later = await recordSamples(f, [50, 900]);
    const latestLater = { weight: StoredPacket.parse(later.recorded.at(-1)!.packet)!.weight, reported: 900 };
    assert.deepEqual(await TokenCalibration.forLoop(f.db, "mock", f.loopId), latestLater, "the latest model sample seeds a loop that has none");
    assert.deepEqual(await TokenCalibration.forLoop(f.db, "mock", loopId), sample, "a loop with its own sample keeps its own latest sample");
});

test("{§tokenomics} overflow and attribution copies use the allowance captured at packet build", async (t) => {
    const f = await fixture(t);
    await prepareLog(f);
    const uncalibrated = await f.build();
    const capacity = uncalibrated.weight - 100;
    const provider = providerAt(capacity);
    const before = await f.build(provider);
    const beforeBudget = budgetOf(before).budget;
    const expected = { weight: before.curationWeight!, budget: beforeBudget, excess: before.curationWeight! - beforeBudget };
    assert.ok(expected.excess > 0);
    await recordSamples(f);
    const after = await f.build(provider);
    assert.equal(f.packets.curationOverflow(after), null, "new packets may use the larger converted allowance");
    assert.deepEqual(f.packets.curationOverflow(before), expected, "new samples do not reinterpret an older candidate");
    assert.deepEqual(f.packets.curationOverflow({ ...before, attributions: [] }), expected);
    assert.equal(f.packets.curationBudgetFor(before), budgetOf(before).budget);
    assert.throws(() => f.packets.curationOverflow({ ...before, sections: [...before.sections] }), /packet was not built by this PacketBuilder/u);
});

test("{§tokenomics} the response cannot retroactively change its own packet allowance or physical usage", async (t) => {
    const f = await fixture(t);
    const { recorded } = await recordSamples(f);
    const priorSample = await TokenCalibration.forLoop(f.db, "mock", f.loopId);
    const provider = providerAt(50_000, [response(17_000)]);
    const result = await f.engine.runTurn({ ...f, provider, messages });
    const raw = (await f.db.test_get_packet.get<{ packet: string }>({ id: result.turnId }))!.packet;
    const packet = StoredPacket.parse(raw)!;
    const state = budgetOf(packet);
    const usage = await f.engine.loopUsage(f.loopId);
    assert.notDeepEqual(await TokenCalibration.forLoop(f.db, "mock", f.loopId), priorSample, "the loop's response updates the sample for its subsequent packets");
    assert.equal(state.budget + (packet.weight - packet.curationWeight!), TokenCalibration.capacity(provider.inputCapacity, priorSample));
    assert.equal(usage.curationBudget, state.budget);
    assert.equal(usage.curationWeight, state.tokens);
    assert.equal(usage.curationWeight, packet.curationWeight);
    assert.equal(usage.contextCapacity, provider.inputCapacity, "physical capacity is not converted");
    assert.equal(usage.contextTokens, 17_000, "reported usage stays provider-token evidence");
    assert.equal(usage.accounting.usage?.inputTokens, 17_000);
    for (const saved of recorded) {
        assert.equal((await f.db.test_get_packet.get<{ packet: string }>({ id: saved.turnId }))!.packet, saved.packet);
    }
});

test("{§tokenomics} failed and rejected provider attempts retain their captured curation pair", async (t) => {
    for (const scenario of ["provider failure", "invalid emissions", "cancellation"] as const) {
        await t.test(scenario, async (t) => {
            const f = await fixture(t);
            await recordSamples(f);
            const sample = await TokenCalibration.forLoop(f.db, "mock", f.loopId);
            const rejected: MockResponse = {
                assistant: { content: "### log:///1/1/1/read\nfake", reasoning: null },
                usage: { inputTokens: 17_000, totalTokens: 17_000 },
            };
            const responses = scenario === "invalid emissions"
                ? Array.from({ length: Number(process.env.PLURNK_SERVICE_EMISSION_ATTEMPTS) }, () => rejected)
                : [];
            const provider = providerAt(50_000, responses);
            const cancellation = new AbortController();
            const reason = new Error("cancel calibration witness");
            if (scenario === "cancellation") {
                t.mock.method(provider, "generate", async () => {
                    cancellation.abort(reason);
                    throw reason;
                });
            }
            const run = f.engine.runTurn({ ...f, provider, messages, signal: cancellation.signal });
            if (scenario === "cancellation") await assert.rejects(run, (error) => error === reason);
            else assert.equal((await run).status, scenario === "invalid emissions" ? 102 : 502);
            const turns = await f.db.test_list_turns_in_loop.all<{ status: number; packet: string }>({ loop_id: f.loopId });
            const attempted = turns.at(-1)!;
            if (scenario === "cancellation") assert.equal(attempted.status, 499);
            const packet = StoredPacket.parse(attempted.packet)!;
            const usage = await f.engine.loopUsage(f.loopId);
            assert.equal("assistant" in packet, false, "no failed or rejected request invents an accepted assistant response");
            assert.equal(usage.curationWeight, packet.curationWeight);
            assert.equal(budgetOf(packet).tokens, packet.curationWeight);
            assert.equal(usage.curationBudget! + (packet.weight - packet.curationWeight!), TokenCalibration.capacity(provider.inputCapacity, sample));
            assert.equal(usage.curationBudget, budgetOf(packet).budget);
        });
    }
});

test("{§log-wire-format} scoped and whole KILL reclaim stable costs without altering source or forensic bytes", async (t) => {
    const f = await fixture(t);
    const { args, content, readId } = await prepareLog(f);
    await recordSamples(f);
    const raw = await f.db.tok_log_weight.get<{ rx: string; weight: number }>({ id: readId });
    const initial = await f.build();
    await f.packets.acknowledgeNotices(initial);
    const before = await f.build();
    const read = logEntries(before).find(({ logPath: path }) => path === "log:///1/1/2/read")!;
    assert.equal((await f.engine.dispatch({ ...args, sequence: 5, statement: killStmt(urlPath("log", "/1/1/2/read"), { marks: [1, -1] }) })).status, 200);
    const trimmed = await f.build();
    const trimmedRead = logEntries(trimmed).find(({ logPath: path }) => path === read.logPath)!;
    assert.equal(trimmedRead.body, undefined);
    const renderedRead = (packet: RequestPacket) => packetSection(packet, "log")
        .split("\n\n").find((row) => row.startsWith(`### ${read.logPath} `))!;
    assert.equal(read.tokens, contentWeight(renderedRead(before)));
    assert.equal(read.tokens - trimmedRead.tokens,
        contentWeight(renderedRead(before)) - contentWeight(renderedRead(trimmed)),
        "the scoped KILL's saving is the actual row-size change, without a conversion multiplier");
    assert.ok(trimmed.weight < before.weight, "the large body removal more than pays for its receipt");
    assert.equal((await f.engine.dispatch({ ...args, sequence: 6, statement: killStmt(urlPath("log", "/1/1/2/read")) })).status, 200);
    const killed = await f.build();
    assert.equal(logEntries(killed).some(({ logPath: path }) => path === read.logPath), false);
    const killReceipt = logEntries(killed).find(({ logPath: path }) => path === "log:///1/1/6/kill") as (Record<string, unknown> | undefined);
    assert.ok(killReceipt, "whole log:/// kill renders an active receipt");
    assert.equal(killReceipt.retired, 1);
    assert.equal(killReceipt.targets, undefined, "200 log:/// kill receipt carries retired/trimmed counts without resource targets");
    assert.equal(packetSection(killed, "notices"), "", "ordinary read retirement emits no transient log_curated notice");
    await f.packets.acknowledgeNotices(killed);
    const settled = await f.build();
    assert.equal(packetSection(settled, "notices"), "");
    for (const packet of [before, trimmed, killed, settled]) {
        assert.equal(budgetOf(packet).tokens, packet.curationWeight);
        // {§packet-assembly}: each complete message is measured once.
        assert.equal(packet.weight, PacketWire.packetToWireMessages(packet).reduce((sum, message) => sum + contentWeight(message.content), 0));
    }
    assert.equal(budgetOf(killed).budget, budgetOf(before).budget, "without transient notice jitter, curation budget stays exact immediately");
    assert.equal(budgetOf(settled).budget, budgetOf(before).budget);
    assert.deepEqual(await f.db.tok_log_weight.get({ id: readId }), raw, "curation cannot alter the immutable READ result or its write-time weight");
    const source = await f.db.test_get_channel_by_pathname_scheme.get<{ content: string }>({ pathname: "/notes.txt", scheme: "workspace", name: "body" });
    assert.equal(source?.content, content, "log curation does not delete source content");
});

test("{§tokenomics} unknown and unseen-model capacities do not borrow another model's conversion", async (t) => {
    const f = await fixture(t);
    await recordSamples(f);
    const fresh = await f.build(providerAt(25_000, [], "unseen-model"));
    assert.equal(fresh.curationWeight, 0);
    assert.equal(budgetOf(fresh).budget, 25_000 - fresh.weight);
    assert.equal(budgetOf(fresh).tokens, 0);
    const unknown = await f.build(providerAt(null));
    const gauge = JSON.parse(packetSection(unknown, "budget")) as { tokens: number; budget?: number; largest?: unknown[] };
    assert.deepEqual(Object.keys(gauge), ["tokens"], "without a capacity the gauge has no budget or pressure inventory to name");
    assert.equal(gauge.tokens, 0);
    assert.equal(unknown.curationWeight, 0);
    assert.equal(f.packets.curationBudgetFor(unknown), null);
    assert.equal(f.packets.curationOverflow(unknown), null);
});

test("{§tokenomics} a converted zero allowance takes ordinary overflow recovery, not a provider request", async (t) => {
    const f = await fixture(t);
    await recordSamples(f, [10_000, 10_000, 10_000]);
    const provider = providerAt(1);
    const packet = await f.build(provider);
    assert.equal(budgetOf(packet).budget, 0);
    assert.deepEqual(f.packets.curationOverflow(packet), { weight: packet.weight, budget: 0, excess: packet.weight });
    const result = await f.engine.runTurn({ ...f, provider, messages });
    assert.equal(result.status, 413);
    assert.equal(result.curationFailure?.problem?.budget, 0);
    assert.equal(provider.received.length, 0, "no representable curation allowance cannot produce an admitted request");
});

test("{§tokenomics} a loop's budget follows its latest response either way, unaffected by other loops", async (t) => {
    for (const [direction, count] of [["enlarges", 100], ["shrinks", 10_000]] as const) {
        await t.test(direction, async (t) => {
            const f = await fixture(t);
            const provider = providerAt(20_000, [response(count)]);
            const initial = await f.build(provider);
            assert.equal(budgetOf(initial).budget, 20_000 - initial.weight, "with no sample, curatable room is capacity minus floor");
            const turn = await f.engine.runTurn({ ...f, provider, messages });
            const weight = StoredPacket.parse((await f.db.test_get_packet.get<{ packet: string }>({ id: turn.turnId }))!.packet)!.weight;
            const calibrated = TokenCalibration.capacity(20_000, { weight, reported: count })!;
            assert.equal(calibrated > 20_000, direction === "enlarges", `the response ${direction} the room`);
            const after = await f.build(provider);
            assert.equal(budgetOf(after).budget + (after.weight - after.curationWeight!), calibrated);
            await recordSamples(f, direction === "enlarges" ? [10_000] : [100]);
            const rechecked = await f.build(provider);
            assert.equal(budgetOf(rechecked).budget + (rechecked.weight - rechecked.curationWeight!), calibrated, "another loop's newer sample does not move this loop's room");
            assert.equal(f.packets.curationBudgetFor(after), budgetOf(after).budget, "admission measures the room the model is shown");
        });
    }
});
});

describe("window-unpollable", () => {
test("{§tokenomics} null window + no per-alias knob → NO-CAP: the turn builds unbounded and the gauge omits its headline", async () => {
    const db = await openMigrated();
    try {
        const workspaceId = await insertWorkspace(db, `unpollable-${crypto.randomUUID()}`);
        const sessionId = await insertSession(db, workspaceId);
        const loopId = await insertLoop(db, sessionId, 1, "go");
        const engine = new Engine({ db, schemes: new SchemeRegistry(), mimetypes: DEFAULT_MIMETYPES });
        const mock = new Mock({ contextWindow: null, responses: [makeMockResponse("await plurnk.done({\"text\":\"done\"});", 50)] });
        const result = await engine.runTurn({ provider: mock, workspaceId, sessionId, loopId, messages: [{ role: "system", content: "SD" }, { role: "user", content: "go" }] });
        assert.ok(result.turnId > 0, "the turn builds unbounded — a probe blip degrades to no-cap, never crashes the loop");
        assert.equal((await engine.loopUsage(loopId)).curationBudget, null, "the client sees no invented allowance when physical capacity is unknown");
        // The gauge omits its active maximum; denominator-independent log measurements remain.
        const packet = JSON.parse((await db.test_get_packet.get<{ packet: string }>({ id: result.turnId }))!.packet) as { sections: Array<{ name: string; content: string }> };
        const budget = packet.sections.find((s) => s.name === "budget");
        assert.ok(budget, "the budget section still ships");
        assert.doesNotMatch(budget.content, /budget/, "no maximum — the window is unbounded, there is no percent to show");
    } finally { await db.close(); }
});
});

describe("curation-floor", () => {
const messages = [{ role: "system" as const, content: "You are an agent." }, { role: "user" as const, content: "go" }];

test("{§tokenomics} empty log starts at zero tokens and bulk-killing prior kills collapses curatable weight to one single receipt", async () => {
    const db = await openMigrated();
    try {
        const workspaceId = await insertWorkspace(db, `floor-zero-${crypto.randomUUID()}`);
        const sessionId = await insertSession(db, workspaceId);
        const loopId = await insertLoop(db, sessionId, 1, "inspect");
        const schemes = new SchemeRegistry();
        const engine = new Engine({ db, schemes, mimetypes: DEFAULT_MIMETYPES });
        const packets = new PacketBuilder({ db, schemes, executors: () => undefined });
        const provider = new Mock({
            contextWindow: 50_000,
            responses: [
                mcpMockTurn("plurnk.edit({\"path\":\"workspace:///doc.md\",\"text\":\"hello world\"})\n\nplurnk.read({\"path\":\"workspace:///doc.md\"})\n\nplurnk.note({\"text\":\"populated\"})"),
            ],
        });

        const empty = await packets.buildRequestPacket({
            workspaceId, sessionId, loopId, provider, currentTurnSeq: 1, initialMessages: messages, gitStatus: null,
        });
        const emptyGauge = JSON.parse(packetSection(empty, "budget")) as { tokens: number; budget: number; percent: number };
        assert.equal(empty.curationWeight, 0);
        assert.deepEqual(emptyGauge, {
            tokens: 0,
            budget: provider.inputCapacity! - empty.weight,
            percent: 0,
        });

        const r1 = await engine.runTurn({ provider, workspaceId, sessionId, loopId, messages });
        assert.equal(r1.status, 102);

        const populated = await packets.buildRequestPacket({
            workspaceId, sessionId, loopId, provider, currentTurnSeq: 3, initialMessages: messages, gitStatus: null,
        });
        const populatedGauge = JSON.parse(packetSection(populated, "budget")) as { tokens: number; budget: number; percent: number };
        assert.ok(populated.curationWeight! > 0, "active log and emission-history contribute positive curatable weight");
        assert.equal(populatedGauge.tokens, populated.curationWeight);
        assert.ok(packetSection(populated, "emission-history").length > 0, "emission-history replay is active");
        assert.equal(packets.curationRemainingFor(populated, 0), populatedGauge.budget - populatedGauge.tokens);

        const killTurnId = await insertTurn(db, loopId, 3);
        const activeRows = logEntries(populated);
        assert.ok(activeRows.length >= 3);
        for (const [idx, row] of activeRows.entries()) {
            const pathname = row.logPath.replace(/^log:\/\//u, "");
            const killed = await engine.dispatch({
                workspaceId, sessionId, loopId, turnId: killTurnId, sequence: idx + 1, origin: "model",
                statement: killStmt(urlPath("log", pathname)),
            });
            assert.equal(killed.status, 200);
        }

        const cleared = await packets.buildRequestPacket({
            workspaceId, sessionId, loopId, provider, currentTurnSeq: 4, initialMessages: messages, gitStatus: null,
        });
        const clearedGauge = JSON.parse(packetSection(cleared, "budget")) as { tokens: number; budget: number; percent: number };
        assert.equal(logEntries(cleared).length, activeRows.length, "each individual 200 log:/// kill renders an active receipt");
        assert.ok(logEntries(cleared).every((r) => r.logPath.endsWith("/kill")));
        assert.equal(clearedGauge.tokens, cleared.curationWeight);

        const collapseTurnId = await insertTurn(db, loopId, 4);
        const collapsedKill = await engine.dispatch({
            workspaceId, sessionId, loopId, turnId: collapseTurnId, sequence: 1, origin: "model",
            statement: killStmt(urlPath("log", "/1/3/*")),
        });
        assert.equal(collapsedKill.status, 200);

        const collapsed = await packets.buildRequestPacket({
            workspaceId, sessionId, loopId, provider, currentTurnSeq: 5, initialMessages: messages, gitStatus: null,
        });
        const collapsedGauge = JSON.parse(packetSection(collapsed, "budget")) as { tokens: number; budget: number; percent: number };
        assert.equal(logEntries(collapsed).length, 1, "bulk-killing Turn 1/3 collapses all individual kills into one active receipt");
        assert.equal(collapsedGauge.tokens, collapsed.curationWeight);
        assert.ok(collapsed.curationWeight! < cleared.curationWeight!, "collapsing N kills into 1 strictly reduces curatable weight");
    } finally {
        await db.close();
    }
});

test("{§tokenomics} sub-floor inputCapacity under inputWall clamps curationBudget to 0, persists 0, and emits budget_exceeded without 413 window-overflow", async () => {
    const keys = ["PLURNK_PROVIDERS_OUTPUT_BUDGET", "PLURNK_PROVIDERS_OUTPUT_FLOOR", "PLURNK_PROVIDERS_REASONING_BUDGET"] as const;
    const prev = keys.map((k) => process.env[k]);
    const db = await openMigrated();
    try {
        const workspaceId = await insertWorkspace(db, `sub-floor-${crypto.randomUUID()}`);
        const sessionId = await insertSession(db, workspaceId);
        const loopId = await insertLoop(db, sessionId, 1, "go");
        const schemes = new SchemeRegistry();
        const engine = new Engine({ db, schemes, mimetypes: DEFAULT_MIMETYPES });
        const packets = new PacketBuilder({ db, schemes, executors: () => undefined });
        const probeProvider = new Mock({ contextWindow: 10_000, responses: [] });
        const probePacket = await packets.buildRequestPacket({
            workspaceId, sessionId, loopId, provider: probeProvider, currentTurnSeq: 1, initialMessages: messages, gitStatus: null,
        });
        const floorWeight = probePacket.weight;
        assert.ok(floorWeight > 40, `expected floorWeight > 40, got ${floorWeight}`);

        // Set inputCapacity = floorWeight - 20 (sub-floor -> curationBudget = 0), while inputWall = floorWeight + 500 (under wall -> admitted!).
        const contextWindow = floorWeight + 600;
        process.env.PLURNK_PROVIDERS_OUTPUT_BUDGET = "620";
        process.env.PLURNK_PROVIDERS_OUTPUT_FLOOR = "100";
        delete process.env.PLURNK_PROVIDERS_REASONING_BUDGET;
        const subFloorProvider = new Mock({
            contextWindow,
            responses: [{ assistant: { content: "", reasoning: null, ops: [completeStmt("done")] } }],
        });
        assert.equal(subFloorProvider.inputCapacity, floorWeight - 20);
        assert.equal(subFloorProvider.inputWall, floorWeight + 500);

        const result = await engine.runTurn({ provider: subFloorProvider, workspaceId, sessionId, loopId, messages });
        assert.equal(result.status, 200, "sub-floor capacity under inputWall submits to provider rather than failing 413");
        const storedRow = await db.test_get_packet.get<{ packet: string }>({ id: result.turnId });
        const stored = JSON.parse(storedRow!.packet) as { weight: number; curationWeight: number };
        const gauge = JSON.parse(packetSection(stored, "budget")) as { tokens: number; budget: number; percent?: number };
        assert.equal(gauge.budget, 0);
        assert.equal(gauge.percent, undefined, "zero curation budget omits percent");
        assert.match(packetSection(stored, "notices"), /"budget_exceeded"/u, "sub-floor packet emits transient budget_exceeded notice");

        const usage = await engine.loopUsage(loopId);
        assert.equal(usage.curationBudget, 0, "turns.usage_curation_budget persists 0 cleanly");
        assert.equal(usage.curationWeight, stored.curationWeight);
    } finally {
        keys.forEach((k, i) => {
            if (prev[i] === undefined) delete process.env[k];
            else process.env[k] = prev[i];
        });
        await db.close();
    }
});

test("{§tokenomics} ContextFit remaining room matches floor-subtracted gauge headroom for 413 result-exceeds-budget", async () => {
    const db = await openMigrated();
    try {
        const workspaceId = await insertWorkspace(db, `fit-parity-${crypto.randomUUID()}`);
        const sessionId = await insertSession(db, workspaceId);
        const loopId = await insertLoop(db, sessionId, 1, "go");
        const schemes = new SchemeRegistry();
        const engine = new Engine({ db, schemes, mimetypes: DEFAULT_MIMETYPES });
        const seedTurnId = await insertTurn(db, loopId, 1);
        await engine.dispatch({
            workspaceId, sessionId, loopId, turnId: seedTurnId, sequence: 1, origin: "model",
            statement: editStmt(urlPath("workspace", "/large.txt"), "xxxx\n".repeat(800)),
        });
        await engine.dispatch({
            workspaceId, sessionId, loopId, turnId: seedTurnId, sequence: 2, origin: "model",
            statement: editStmt(urlPath("workspace", "/oneline.txt"), "x".repeat(4_000)),
        });

        const packets = new PacketBuilder({ db, schemes, executors: () => undefined });
        const wideProvider = new Mock({ contextWindow: 50_000, responses: [] });
        const baseline = await packets.buildRequestPacket({
            workspaceId, sessionId, loopId, provider: wideProvider, currentTurnSeq: 2, initialMessages: messages, gitStatus: null,
        });

        // Give 1000 curatable tokens above baseline so multi-line READ fits a partial prefix while 2000-token 1-line READ fits 0 lines.
        const keys = ["PLURNK_PROVIDERS_OUTPUT_BUDGET", "PLURNK_PROVIDERS_REASONING_BUDGET"] as const;
        const prev = keys.map((k) => process.env[k]);
        let tightProvider: Mock;
        try {
            process.env.PLURNK_PROVIDERS_OUTPUT_BUDGET = "100";
            delete process.env.PLURNK_PROVIDERS_REASONING_BUDGET;
            tightProvider = new Mock({
                contextWindow: baseline.weight + 1_000 + 100,
                responses: [{
                    assistant: {
                        content: "",
                        reasoning: null,
                        ops: [
                            readStmt(urlPath("workspace", "/large.txt"), { marks: [1, -1] }),
                            readStmt(urlPath("workspace", "/oneline.txt"), { marks: [1, -1] }),
                            noteStmt("checked"),
                        ],
                    },
                }],
            });
        } finally {
            keys.forEach((k, i) => {
                if (prev[i] === undefined) delete process.env[k];
                else process.env[k] = prev[i];
            });
        }

        const turn = await engine.runTurn({ provider: tightProvider, workspaceId, sessionId, loopId, messages });
        assert.equal(turn.status, 102);
        const nextPacket = await packets.buildRequestPacket({
            workspaceId, sessionId, loopId, provider: tightProvider, currentTurnSeq: 3, initialMessages: messages, gitStatus: null,
        });
        const readRows = logEntries(nextPacket).filter((r) => r.logPath.endsWith("/read"));
        assert.equal(readRows.length, 1, "partial-prefix multi-line 413 stays active while zero-line 413 stays stateless");
        assert.equal(readRows[0]?.status, 413, "oversized multi-line READ keeps fitting prefix with 413 result-exceeds-budget");
        const nextNotices = JSON.parse(packetSection(nextPacket, "notices")) as Array<{ kind: string; message?: string }>;
        assert.ok(nextNotices.some((n) => n.kind === "result-exceeds-budget" && /413 read \(workspace:\/\/\/oneline\.txt\)/u.test(n.message ?? "")));
    } finally {
        await db.close();
    }
});

test("{§tokenomics} {§log-history-projection} {§operation-results}: unanswered Open Messages are excluded from largest (outlier and pressure), become eligible once answered, and remain explicitly curatable with message:// notice", async (t) => {
    const priorOutlier = process.env.PLURNK_SERVICE_BUDGET_OUTLIER_TOKENS;
    process.env.PLURNK_SERVICE_BUDGET_OUTLIER_TOKENS = "150";
    t.after(() => {
        if (priorOutlier === undefined) delete process.env.PLURNK_SERVICE_BUDGET_OUTLIER_TOKENS;
        else process.env.PLURNK_SERVICE_BUDGET_OUTLIER_TOKENS = priorOutlier;
    });

    const db = await openMigrated();
    try {
        const workspaceId = await insertWorkspace(db, `open-msg-largest-${crypto.randomUUID()}`);
        await seedEntryWithChannel(db, { workspaceId, scheme: "workspace", pathname: "/small.txt", content: "hi\n", mimetype: "text/plain" });
        const sessionId = await insertSession(db, workspaceId, null, "alice");
        const heavyPrompt = "Review this detailed specification line carefully.\n".repeat(16);
        const loopId = await insertLoop(db, sessionId, 1, heavyPrompt);
        const schemes = new SchemeRegistry();
        const engine = new Engine({ db, schemes, mimetypes: DEFAULT_MIMETYPES });
        const packets = new PacketBuilder({ db, schemes, executors: () => undefined });
        const outputReserve = Number(process.env.PLURNK_PROVIDERS_OUTPUT_BUDGET ?? "0");
        const mockWithCapacity = (capacity: number, responses: MockResponse[] = []) =>
            new Mock({ contextWindow: capacity + outputReserve, responses });
        const parseGauge = (packet: RequestPacket): { tokens: number; budget: number; largest?: Array<{ path: string; tokens: number }> } =>
            JSON.parse(packetSection(packet, "budget").split("\n")[0]);

        const provider = mockWithCapacity(100_000, [
            { assistant: { content: "", reasoning: null, ops: [noteStmt("short")] } },
            {
                assistant: {
                    content: "",
                    reasoning: null,
                    ops: [
                        completeStmt("Initial answer."),
                        readStmt(urlPath("workspace", "/small.txt")),
                    ],
                },
            },
            { assistant: { content: "", reasoning: null, ops: [killStmt(urlPath("log", "/1/*/1/send")), noteStmt("retired prompt")] } },
        ]);

        // First runTurn runs Turn 0 init + Turn 1 model, publishing heavyPrompt as an inbound send row (message://alice/00) while leaving it unanswered.
        const t1 = await engine.runTurn({ provider, workspaceId, sessionId, loopId, messages });
        assert.equal(t1.status, 102);

        const unansweredWide = await packets.buildRequestPacket({
            workspaceId, sessionId, loopId, provider: mockWithCapacity(100_000), currentTurnSeq: 3, initialMessages: messages, gitStatus: null,
        });
        const sendRow = logEntries(unansweredWide).find((r) => r.logPath.endsWith("/send"));
        assert.ok(sendRow && sendRow.tokens >= 150, `expected arrival send row >= 150 tokens, got ${JSON.stringify(sendRow)}`);
        const sendLogPath = sendRow.logPath;
        assert.equal(
            parseGauge(unansweredWide).largest,
            undefined,
            "unanswered Open Message above PLURNK_SERVICE_BUDGET_OUTLIER_TOKENS does not surface in largest",
        );

        const floorEstimate = unansweredWide.weight - (unansweredWide.curationWeight ?? 0);
        const unansweredPressured = await packets.buildRequestPacket({
            workspaceId, sessionId, loopId, provider: mockWithCapacity(floorEstimate + 50), currentTurnSeq: 3, initialMessages: messages, gitStatus: null,
        });
        const pressuredLargest = parseGauge(unansweredPressured).largest;
        assert.ok(Array.isArray(pressuredLargest), "pressure triggers largest inventory");
        assert.equal(
            pressuredLargest.some((item) => item.path === sendLogPath),
            false,
            "unanswered Open Message is excluded from largest even under budget pressure",
        );

        // Turn 2 answers message://alice/00 via done while keeping the loop open with an unread small.txt read receipt.
        const t2 = await engine.runTurn({ provider, workspaceId, sessionId, loopId, messages });
        assert.equal(t2.status, 102);

        const answeredWide = await packets.buildRequestPacket({
            workspaceId, sessionId, loopId, provider: mockWithCapacity(100_000), currentTurnSeq: 4, initialMessages: messages, gitStatus: null,
        });
        assert.equal(
            parseGauge(answeredWide).largest?.[0]?.path,
            sendLogPath,
            "once answered, the message arrival row becomes eligible in largest",
        );

        // Turn 3 explicitly kills the answered arrival send row -> succeeds 200, renders count-only receipt, and emits zero Notices.
        const t3 = await engine.runTurn({ provider, workspaceId, sessionId, loopId, messages });
        assert.equal(t3.status, 200);
        const afterKill = await packets.buildRequestPacket({
            workspaceId, sessionId, loopId, provider: mockWithCapacity(100_000), currentTurnSeq: 5, initialMessages: messages, gitStatus: null,
        });
        assert.equal(packetSection(afterKill, "notices"), "", "retiring an already-answered message emits no transient notice");
        const answeredKillReceipt = logEntries(afterKill).find((r) => r.logPath.endsWith("/kill")) as (Record<string, unknown> | undefined);
        assert.ok(answeredKillReceipt);
        assert.equal(answeredKillReceipt.retired, 1);
        assert.equal(answeredKillReceipt.targets, undefined);

        // Also verify explicit kill succeeds with 200 while the message is still unanswered and emits a one-turn warn recovery notice without follow-up nagging.
        const loop2 = await insertLoop(db, sessionId, 2, "Unanswered prompt to curate explicitly.");
        const loop2Provider = mockWithCapacity(100_000, [
            { assistant: { content: "", reasoning: null, ops: [killStmt(urlPath("log", "/2/*/1/send")), noteStmt("curated while open")] } },
            { assistant: { content: "", reasoning: null, ops: [noteStmt("continuing without re-reading")] } },
        ]);
        const l2t1 = await engine.runTurn({ provider: loop2Provider, workspaceId, sessionId, loopId: loop2, messages });
        assert.equal(l2t1.status, 102);
        const l2t2 = await engine.runTurn({ provider: loop2Provider, workspaceId, sessionId, loopId: loop2, messages });
        assert.equal(l2t2.status, 102);
        const l2PacketWarn = JSON.parse((await db.test_get_packet.get<{ packet: string }>({ id: l2t2.turnId }))!.packet) as RequestPacket;
        assert.deepEqual(
            JSON.parse(packetSection(l2PacketWarn, "notices")),
            [{
                level: "warn",
                kind: "log_curated",
                source: "engine:log",
                directive: 'mcp({ server: "plurnk", tool: "read", aside: "...", arguments: { path: "message://alice/01", range: "1,-1" } })',
                message: "200 kill (log:///2/*/1/send): Retired 1 log entry, including open message message://alice/01.",
            }],
            "explicit kill on an unanswered arrival row warns once with exact recovery call",
        );
        const l2PacketAfter = await packets.buildRequestPacket({
            workspaceId, sessionId, loopId: loop2, provider: mockWithCapacity(100_000), currentTurnSeq: 4, initialMessages: messages, gitStatus: null,
        });
        assert.doesNotMatch(
            packetSection(l2PacketAfter, "notices"),
            /log_curated|message:\/\/alice\/01/u,
            "once acknowledged, no follow-up nagging appears on subsequent turns",
        );
    } finally {
        await db.close();
    }
});

test("{§tokenomics} {§log-history-projection} {§operation-results}: _plurnk-origin mcp:// and skill:// reference seeds are excluded from largest while model reads, _plurnk non-reference rows, and atomic 409 Turn-1 initialization protection remain intact", async (t) => {
    const priorOutlier = process.env.PLURNK_SERVICE_BUDGET_OUTLIER_TOKENS;
    process.env.PLURNK_SERVICE_BUDGET_OUTLIER_TOKENS = "150";
    t.after(() => {
        if (priorOutlier === undefined) delete process.env.PLURNK_SERVICE_BUDGET_OUTLIER_TOKENS;
        else process.env.PLURNK_SERVICE_BUDGET_OUTLIER_TOKENS = priorOutlier;
    });

    const db = await openMigrated();
    try {
        const workspaceId = await insertWorkspace(db, `ref-seeds-largest-${crypto.randomUUID()}`);
        const sessionId = await insertSession(db, workspaceId, null, "bob");
        const loopId = await insertLoop(db, sessionId, 1, "hi");
        const turn1 = await insertTurn(db, loopId, 1, 200);
        const schemes = new SchemeRegistry();
        const engine = new Engine({ db, schemes, mimetypes: DEFAULT_MIMETYPES });
        engine.setExecutors(new ExecutorRegistry(new Map()));
        (await engine.prepareWorkspaceRuntimes(workspaceId, "refs", [], [
            { name: "mcp", facet: { claims: () => false } },
            { name: "skill", facet: { claims: () => false } },
        ]))();
        await seedEntryWithChannel(db, { workspaceId, scheme: "mcp", pathname: "/plurnk.md", content: "tool manual line\n".repeat(40), mimetype: "text/markdown" });
        await seedEntryWithChannel(db, { workspaceId, scheme: "skill", pathname: "/plurnk/pattern.md", content: "pattern guide line\n".repeat(40), mimetype: "text/markdown" });
        await seedEntryWithChannel(db, { workspaceId, scheme: "workspace", pathname: "/survey.txt", content: "workspace line\n".repeat(25), mimetype: "text/plain" });

        // _plurnk Turn-1 reference reads (mcp:// and skill://) exceed outlier threshold (150), yet neither triggers largest.
        const rMcp = await engine.dispatch({
            workspaceId, sessionId, loopId, turnId: turn1, sequence: 1, origin: "_plurnk",
            statement: readStmt({ ...urlPath("mcp", "/plurnk.md"), hostname: null }, { marks: [1, -1] }),
        });
        const rSkill = await engine.dispatch({
            workspaceId, sessionId, loopId, turnId: turn1, sequence: 2, origin: "_plurnk",
            statement: readStmt({ ...urlPath("skill", "/plurnk/pattern.md"), hostname: null }, { marks: [1, -1] }),
        });
        assert.equal(rMcp.status, 200);
        assert.equal(rSkill.status, 200);

        const packets = new PacketBuilder({ db, schemes, executors: () => engine.executors });
        const outputReserve = Number(process.env.PLURNK_PROVIDERS_OUTPUT_BUDGET ?? "0");
        const mockWithCapacity = (capacity: number) => new Mock({ contextWindow: capacity + outputReserve, responses: [] });
        const parseGauge = (packet: RequestPacket): { tokens: number; budget: number; largest?: Array<{ path: string; tokens: number }> } =>
            JSON.parse(packetSection(packet, "budget").split("\n")[0]);

        const unpressured = await packets.buildRequestPacket({
            workspaceId, sessionId, loopId, provider: mockWithCapacity(100_000), currentTurnSeq: 2, initialMessages: messages, gitStatus: null,
        });
        assert.equal(parseGauge(unpressured).largest, undefined, "_plurnk mcp:// and skill:// seeds do not trigger outlier largest");

        const floorEstimate = unpressured.weight - (unpressured.curationWeight ?? 0);
        const pressuredOnlySeeds = await packets.buildRequestPacket({
            workspaceId, sessionId, loopId, provider: mockWithCapacity(floorEstimate + 50), currentTurnSeq: 2, initialMessages: messages, gitStatus: null,
        });
        assert.deepEqual(parseGauge(pressuredOnlySeeds).largest, [], "under pressure, _plurnk mcp:// and skill:// seeds stay excluded from largest");

        // _plurnk non-reference row (workspace://) and model-origin mcp:// read DO surface in largest.
        await engine.dispatch({
            workspaceId, sessionId, loopId, turnId: turn1, sequence: 3, origin: "_plurnk",
            statement: readStmt(urlPath("workspace", "/survey.txt"), { marks: [1, -1] }),
        });
        const turn2 = await insertTurn(db, loopId, 2, 200);
        await engine.dispatch({
            workspaceId, sessionId, loopId, turnId: turn2, sequence: 1, origin: "model",
            statement: readStmt({ ...urlPath("mcp", "/plurnk.md"), hostname: null }, { marks: [1, -1] }),
        });
        const withEligible = await packets.buildRequestPacket({
            workspaceId, sessionId, loopId, provider: mockWithCapacity(100_000), currentTurnSeq: 3, initialMessages: messages, gitStatus: null,
        });
        const eligiblePaths = (parseGauge(withEligible).largest ?? []).map((item) => item.path);
        assert.deepEqual(
            eligiblePaths,
            ["log:///1/2/1/read", "log:///1/1/3/read"],
            "model mcp:// read and _plurnk workspace:// read appear in largest while _plurnk mcp:///skill:// seeds do not",
        );

        // Explicit kill on a Turn-1 initialization _plurnk turn refuses atomically with 409 initialization-not-curatable and surfaces a one-turn error notice.
        const initLoop = await insertLoop(db, sessionId, 2, "init-guard");
        const initTurn = await Turn.open(db, {
            loopId: initLoop,
            producer: "_plurnk",
            kind: "initialization",
        });
        await engine.dispatch({
            workspaceId, sessionId, loopId: initLoop, turnId: initTurn.id, sequence: 1, origin: "_plurnk",
            statement: readStmt({ ...urlPath("mcp", "/plurnk.md"), hostname: null }, { marks: [1, -1] }),
        });
        await engine.dispatch({
            workspaceId, sessionId, loopId: initLoop, turnId: initTurn.id, sequence: 2, origin: "_plurnk",
            statement: findStmt(urlPath("workspace", "/*"), null, null),
        });
        await Turn.complete(db, initTurn.id, 200);
        const beforeInitKill = await packets.buildRequestPacket({
            workspaceId, sessionId, loopId: initLoop, provider: mockWithCapacity(floorEstimate + 50), currentTurnSeq: 2, initialMessages: messages, gitStatus: null,
        });
        assert.equal(
            (parseGauge(beforeInitKill).largest ?? []).some((item) => item.path.startsWith("log:///2/1/")),
            false,
            "Turn-1 _plurnk initialization rows (including workspace find) are excluded from largest",
        );
        const initKillTurn = await insertTurn(db, initLoop, 2, 102);
        const killInit = await engine.dispatch({
            workspaceId, sessionId, loopId: initLoop, turnId: initKillTurn, sequence: 1, origin: "model",
            statement: killStmt(urlPath("log", "/2/1/*")),
        });
        assert.equal(killInit.status, 409);
        assert.equal(killInit.problem?.type, "https://problems.plurnk.xyz/scheme/log/initialization-not-curatable");
        const initErrorPacket = await packets.buildRequestPacket({
            workspaceId, sessionId, loopId: initLoop, provider: mockWithCapacity(100_000), currentTurnSeq: 3, initialMessages: messages, gitStatus: null,
        });
        assert.equal(
            logEntries(initErrorPacket).filter((item) => item.logPath.startsWith("log:///2/1/")).length,
            2,
            "atomic 409 refusal leaves both Turn-1 initialization entries active",
        );
        assert.deepEqual(
            JSON.parse(packetSection(initErrorPacket, "notices")),
            [{
                level: "error",
                kind: "initialization-not-curatable",
                source: "engine:log",
                message: "409 kill (log:///2/1/*): Turn 2/1 session initialization entries (`log:///2/1/1/read`, `log:///2/1/2/find`) cannot be curated; zero log entries were modified.",
            }],
            "attempting to kill Turn-1 initialization entries surfaces a one-turn error notice",
        );
        await packets.acknowledgeNotices(initErrorPacket);
        const initAfterAck = await packets.buildRequestPacket({
            workspaceId, sessionId, loopId: initLoop, provider: mockWithCapacity(100_000), currentTurnSeq: 4, initialMessages: messages, gitStatus: null,
        });
        assert.equal(packetSection(initAfterAck, "notices"), "", "stateless 409 error notice vanishes after acknowledgement");

        // Wildcard matching only Turn 2/1 initialization (`log:///2/**/find`) refuses with 409 and suggests Turn-2+ recovery,
        // while a multi-turn wildcard (`log:///2/**/read`) matching both Turn 2/1 initialization and Turn 2/3 model read
        // skips Turn 2/1 initialization untouched and curates Turn 2/3 with zero error notice (#1860).
        const modelReadTurn = await insertTurn(db, initLoop, 3, 200);
        await engine.dispatch({
            workspaceId, sessionId, loopId: initLoop, turnId: modelReadTurn, sequence: 1, origin: "model",
            statement: readStmt(urlPath("workspace", "/survey.txt"), { marks: [1, -1] }),
        });
        const wildcardKillTurn = await insertTurn(db, initLoop, 4, 102);
        const initOnlyFindKill = await engine.dispatch({
            workspaceId, sessionId, loopId: initLoop, turnId: wildcardKillTurn, sequence: 1, origin: "model",
            statement: killStmt(urlPath("log", "/2/**/find")),
        });
        assert.equal(initOnlyFindKill.status, 409);
        assert.equal(initOnlyFindKill.problem?.type, "https://problems.plurnk.xyz/scheme/log/initialization-not-curatable");
        assert.match(initOnlyFindKill.problem?.recovery ?? "", /path: "log:\/\/\/2\/\[2-3\]\/\*\/find"/u);
        const initOnlyNoticePacket = await packets.buildRequestPacket({
            workspaceId, sessionId, loopId: initLoop, provider: mockWithCapacity(100_000), currentTurnSeq: 5, initialMessages: messages, gitStatus: null,
        });
        await packets.acknowledgeNotices(initOnlyNoticePacket);

        const wildcardKill = await engine.dispatch({
            workspaceId, sessionId, loopId: initLoop, turnId: wildcardKillTurn, sequence: 2, origin: "model",
            statement: killStmt(urlPath("log", "/2/**/read")),
        });
        assert.equal(wildcardKill.status, 200);
        assert.equal((wildcardKill as Record<string, unknown>).matched, 1);
        assert.equal((wildcardKill as Record<string, unknown>).retired, 1);
        const afterMixedSweepPacket = await packets.buildRequestPacket({
            workspaceId, sessionId, loopId: initLoop, provider: mockWithCapacity(100_000), currentTurnSeq: 5, initialMessages: messages, gitStatus: null,
        });
        assert.equal(
            logEntries(afterMixedSweepPacket).filter((item) => item.logPath.startsWith("log:///2/1/")).length,
            2,
            "multi-turn sweep leaves both Turn-1 initialization entries active",
        );
        assert.equal(
            logEntries(afterMixedSweepPacket).some((item) => item.logPath === "log:///2/3/1/read"),
            false,
            "multi-turn sweep retires Turn 2/3 curatable read",
        );
        assert.equal(packetSection(afterMixedSweepPacket, "notices"), "", "multi-turn sweep emits zero error notice");
    } finally {
        await db.close();
    }
});
});
