import test, { describe } from "node:test";
import assert from "node:assert/strict";
import PacketWire from "../../src/packet/packet-wire.ts";
import Engine from "../../src/loop/Engine.ts";
import SchemeRegistry from "../../src/schemes/SchemeRegistry.ts";
import Turn from "../../src/session/Turn.ts";
import StoredPacket, { type StoredPacketSection, type DurablePacket } from "../../src/packet/StoredPacket.ts";
import PacketBuilder from "../../src/packet/PacketBuilder.ts";
import HostPaths from "../../src/config/HostPaths.ts";
import LoopDocs from "../../src/server/loopDocs.ts";
import Paths from "../../src/Paths.ts";
import LogEntryProjection from "../../src/content/LogEntryProjection.ts";
import { contentWeight } from "../../src/sql/content-weight.ts";
import { mkdtemp, readFile, rm, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Mock, chatMessageText, type ChatMessage, type MockResponse, type ProviderGenerateArgs } from "@plurnk/plurnk-providers";
import { PlurnkParser } from "@plurnk/plurnk-parser";
import { insertLoop, insertSession, insertWorkspace, openMigrated, seedEntryWithChannel, insertTurn, insertPacketTurn, sendingOperation } from "./_db.ts";
import { packetSection, logEntries } from "./_packet.ts";
import { tmpdir } from "node:os";
import { Validator } from "@plurnk/plurnk-contracts";
import { urlPath, readStmt, completeStmt, copyStmt, editStmt, findStmt, regex, noteStmt } from "./_dsl.ts";
import { clientRead } from "./_client-read.ts";
import { parseEnv } from "node:util";
import { DEFAULT_MIMETYPES } from "./_scheme.ts";
import { fixtureExecutors, makeMockResponse, makeRawMockResponse, mcpMockTurn, mcpToolCalls, parseDsl, userText } from "./_mock.ts";
import { type PacketSectionDraft } from "@plurnk/plurnk-schemes";
import { createHash } from "node:crypto";
import { rpcCall, rpcProblem, connect, withDaemon, runLoopToTerminal } from "./_rpc.ts";
import { namedModelSession } from "./_sessions.ts";


describe("Engine.inject", () => {
test("{§message-arrival} concurrent injections keep arrival order across a new Engine", async () => {
    const db = await openMigrated();
    try {
        const workspaceId = await insertWorkspace(db, "ordered-messages");
        const sessionId = await insertSession(db, workspaceId, null, "alice");
        const loopId = await insertLoop(db, sessionId, 1, "initial");
        const engine = new Engine({ db, schemes: new SchemeRegistry() });
        await Promise.all([engine.injectIntoLoop(loopId, "first"), engine.injectIntoLoop(loopId, "second")]);
        await new Engine({ db, schemes: new SchemeRegistry() }).injectIntoLoop(loopId, "third");
        const inbox = await db.test_messages_by_loop.all<{ ordinal: number; body: string; log_entry_id: number | null }>({ loop_id: loopId });
        assert.deepEqual(inbox.map(({ body }) => body), ["initial", "first", "second", "third"], "the loop's assignment first, then arrivals in order");
        assert.deepEqual(inbox.map(({ ordinal }) => ordinal), [1, 2, 3, 4], "ordinals are durable across engines");
        assert.ok(inbox.every(({ log_entry_id }) => log_entry_id === null), "nothing is published before a turn boundary");
    } finally { await db.close(); }
});

test("{§message-arrival} engine.inject: persists a message with its ordinal, open paths, and causal source", async () => {
    const db = await openMigrated();
    try {
        const engine = new Engine({ db, schemes: new SchemeRegistry() });
        const workspaceId = await insertWorkspace(db, "engine-inject");
        const sessionId = await insertSession(db, workspaceId);
        const loopId = await insertLoop(db, sessionId, 1, "initial prompt");
        // Loop starts at status=102 (insertLoop default). Insert a turn
        // 1 placeholder so engine.inject's next-turn query returns 2 —
        // matches the realistic mid-loop state.
        await insertTurn(db, loopId, 1, 102);

        const result = await engine.injectIntoLoop(
            loopId,
            "follow-up",
            ["src/context.ts", "README.md"],
            "session://researcher",
        );
        assert.ok(result, "engine.inject returned a result");
        assert.equal(result.loopId, loopId);
        assert.equal(result.turnSeq, 2, "the LANDING turn is 2 (turn 1 already exists) — delivery timing, not the key");

        const inbox = await db.test_messages_by_loop.all<{ ordinal: number; body: string; source: string | null; open_paths: string; log_entry_id: number | null }>({ loop_id: loopId });
        assert.equal(inbox.length, 2, "the assignment and the arrival");
        const [, message] = inbox;
        assert.deepEqual(
            { ordinal: message.ordinal, body: message.body, source: message.source, openPaths: JSON.parse(message.open_paths), published: message.log_entry_id },
            { ordinal: 2, body: "follow-up", source: "session://researcher", openPaths: ["src/context.ts", "README.md"], published: null },
            "the message durably owns its selected workspace paths and causal source ({§message-arrival})",
        );
    } finally { await db.close(); }
});

test("{§message-arrival} concurrent injects are contained as distinct ordered messages with their own paths", async () => {
    const db = await openMigrated();
    try {
        const engine = new Engine({ db, schemes: new SchemeRegistry() });
        const workspaceId = await insertWorkspace(db, "engine-inject-containment");
        const sessionId = await insertSession(db, workspaceId);
        const loopId = await insertLoop(db, sessionId, 1, "initial");
        await insertTurn(db, loopId, 1, 102);

        const [r1, r2] = await Promise.all([
            engine.injectIntoLoop(loopId, "first follow-up", ["first.ts"]),
            engine.injectIntoLoop(loopId, "second follow-up", ["second.ts"]),
        ]);
        assert.ok(r1 && r2, "both injects landed in the ACTIVE loop — no new loop while one is live");

        const rows = await db.test_messages_by_loop.all<{ id: number; ordinal: number; body: string; open_paths: string }>({ loop_id: loopId });
        assert.deepEqual(rows.map(({ ordinal, body, open_paths }) => ({ ordinal, body, openPaths: JSON.parse(open_paths) })), [
            { ordinal: 1, body: "initial", openPaths: [] },
            { ordinal: 2, body: "first follow-up", openPaths: ["first.ts"] },
            { ordinal: 3, body: "second follow-up", openPaths: ["second.ts"] },
        ], "the earlier message is CONTAINED, never superseded");
        assert.equal(new Set(rows.map(({ id }) => id)).size, 3, "concurrent messages remain independent rows");

        const restarted = new Engine({ db, schemes: new SchemeRegistry() });
        await restarted.injectIntoLoop(loopId, "after restart", ["third.ts"]);
        const after = await db.test_messages_by_loop.all<{ ordinal: number; body: string; open_paths: string }>({ loop_id: loopId });
        assert.deepEqual(after.at(-1), { ...after.at(-1), ordinal: 4, body: "after restart", open_paths: JSON.stringify(["third.ts"]) }, "a new engine continues after the durable historical ordinals");
    } finally { await db.close(); }
});

test("{§message-arrival} engine.inject: returns null when the addressed Loop is missing or finished", async () => {
    const db = await openMigrated();
    try {
        const engine = new Engine({ db, schemes: new SchemeRegistry() });
        const workspaceId = await insertWorkspace(db, "engine-inject-no-active");
        const sessionId = await insertSession(db, workspaceId);
        // No loops at all in this session.
        const result = await engine.injectIntoLoop(999_999, "orphan prompt");
        assert.equal(result, null, "no active loop → null (caller falls back to enqueue path)");

        // Also returns null when a loop exists but it's terminal.
        const closedLoop = await insertLoop(db, sessionId, 1, "done");
        await db.test_set_loop_status.run({
            id: closedLoop,
            status: 200,
            terminal_result: JSON.stringify({ status: 200 }),
        });
        const result2 = await engine.injectIntoLoop(closedLoop, "still orphan");
        assert.equal(result2, null, "loop at status=200 doesn't count as active");
    } finally { await db.close(); }
});

test("{§session-wait-timing}: a queued recipient accepts messages without changing its lifecycle", async () => {
    const db = await openMigrated();
    try {
        const workspaceId = await insertWorkspace(db, "queued-recipient");
        const sessionId = await insertSession(db, workspaceId);
        const loopId = await insertLoop(db, sessionId, 1, "queued");
        await db.test_set_loop_status.run({ id: loopId, status: 100, terminal_result: null });
        const recipient = await db.drain_message_recipient.get<{ id: number }>({ session_id: sessionId, loop_id: loopId });
        assert.equal(recipient?.id, loopId);
        const engine = new Engine({ db, schemes: new SchemeRegistry() });
        assert.equal((await engine.injectIntoLoop(loopId, "before execution"))?.loopId, loopId);
        assert.deepEqual((await db.test_messages_by_loop.all<{ body: string }>({ loop_id: loopId })).map(({ body }) => body), ["queued", "before execution"]);
        assert.equal((await db.drain_message_recipient.get<{ id: number }>({ session_id: sessionId, loop_id: loopId }))?.id, loopId);
    } finally { await db.close(); }
});

test("{§session-wait-timing}: completion between recipient lookup and insertion admits no message", async (t) => {
    const db = await openMigrated();
    try {
        const workspaceId = await insertWorkspace(db, "injection-completion-race");
        const sessionId = await insertSession(db, workspaceId);
        const loopId = await insertLoop(db, sessionId, 1, "original");
        const engine = new Engine({ db, schemes: new SchemeRegistry() });
        const query = db.drain_next_turn_seq_for_loop;
        const get = query.get.bind(query);
        t.mock.method(query, "get", async (...args: Parameters<typeof get>) => {
            const result = await get(...args);
            await db.test_set_loop_status.run({ id: loopId, status: 200, terminal_result: JSON.stringify({ status: 200 }) });
            return result;
        });
        assert.equal(await engine.injectIntoLoop(loopId, "too late"), null);
        const messages = await db.test_messages_by_loop.all<{ body: string }>({ loop_id: loopId });
        assert.deepEqual(messages.map(({ body }) => body), ["original"]);
    } finally { await db.close(); }
});
});


describe("emission-history", () => {
const note = (body: string) => `plurnk.note({"text":${JSON.stringify(body)}})`;
const say = (content: string, reasoning: string | null = null) =>
    content.includes("### log:///")
        ? { assistant: { content, reasoning } }
        : mcpMockTurn(content, { reasoning });
const wireCall = (loop: number, turn: number, ordinal: number, stmtDsl: string): string => {
    const payload = PlurnkParser.toMcpCall(parseDsl(stmtDsl)[0]);
    return JSON.stringify({
        id: `call_${loop}_${turn}_${ordinal}`,
        name: "mcp",
        arguments: {
            server: payload.server,
            tool: payload.tool,
            aside: payload.aside,
            arguments: payload.arguments,
        },
    });
};
const wireTurn = (loop: number, turn: number, dsl: string): string =>
    parseDsl(dsl).map((stmt, ordinal) => {
        const payload = PlurnkParser.toMcpCall(stmt);
        return JSON.stringify({
            id: `call_${loop}_${turn}_${ordinal}`,
            name: "mcp",
            arguments: {
                server: payload.server,
                tool: payload.tool,
                aside: payload.aside,
                arguments: payload.arguments,
            },
        });
    }).join("\n\n");
const previousProgram = (messages: readonly ChatMessage[]): string => messages.filter(({ role }) => role === "assistant").map(chatMessageText).join("\n\n");
const observations = (messages: readonly ChatMessage[]): string => messages.filter(({ role }) => role === "user").map(chatMessageText).join("\n\n");
const withHistory = async (mode: string, fn: () => Promise<void>): Promise<void> => {
    const name = "PLURNK_SERVICE_EMISSION_HISTORY";
    const previous = process.env[name];
    process.env[name] = mode;
    try { await fn(); } finally { if (previous === undefined) delete process.env[name]; else process.env[name] = previous; }
};

test("{§emission-history} {§packet-assembly}: each turn's operations precede their results and settled history stays a prefix", async (t) => {
    const db = await openMigrated();
    t.after(() => db.close());
    const workspaceId = await insertWorkspace(db, "interpolated-history");
    const sessionId = await insertSession(db, workspaceId, null, "writer");
    const loopId = await insertLoop(db, sessionId, 1, "Write, inspect, and reply.");
    const edit = "plurnk.edit({\"path\":\"workspace:///memo.md\",\"text\":\"Persist this exact body.\"})";
    const read = "plurnk.read({\"path\":\"workspace:///memo.md\"})";
    const turn2Dsl = `${note("Memory before writing.")}\n\n${edit}`;
    const turn3Dsl = `${read}\n\n${note("Checking what landed.")}`;
    const provider = new Mock({ contextWindow: 100000, responses: [
        say(turn2Dsl, note("Reasoning memory.")),
        say(turn3Dsl),
        say("await plurnk.done({\"text\":\"Done.\"});"),
    ] });
    await new Engine({ db, schemes: new SchemeRegistry() }).runLoop({ workspaceId, sessionId, loopId, provider, messages: [], maxTurns: 4 });
    const [opening, afterEdit, afterRead] = provider.received;
    assert.ok(opening && afterEdit && afterRead);
    assert.deepEqual(
        afterRead.map(({ role }) => role),
        ["system", "user", "assistant", "tool", "tool", "assistant", "tool", "tool", "user"],
    );
    assert.deepEqual(
        afterRead.filter(({ role }) => role === "assistant").map(chatMessageText),
        [wireTurn(1, 2, turn2Dsl), wireTurn(1, 3, turn3Dsl)],
    );
    for (const [baseIndex, operations] of [[2, ["note", "edit"]], [5, ["read", "note"]]] as const) {
        for (const [offset, operation] of operations.entries()) {
            assert.match(
                chatMessageText(afterRead[baseIndex + 1 + offset]),
                new RegExp(`^### log:///1/\\d+/\\d+/${operation}${operation === "note" ? "" : " \\(workspace:///memo\\.md\\)"} · \\d+`, "u"),
                "the turn's receipts follow it, in order, each naming its operand",
            );
        }
    }
    const log = userText(afterRead);
    assert.doesNotMatch(log, /Reasoning memory\./u, "reasoning is not scraped for operations");
    assert.doesNotMatch(log, /Memory before writing\.|Checking what landed\./u, "authored memory appears only in assistant operations");
    assert.doesNotMatch(previousProgram(afterRead), /Reasoning memory\./u, "reasoning operations never enter content replay");
    assert.deepEqual(afterRead.slice(0, 5), afterEdit.slice(0, 5), "the earlier roles and bytes stay identical");
    assert.equal(afterRead[5].role, "assistant", "the next turn's assistant toolCalls follow settled tool receipts directly without a synthetic user emission stub");
});

for (const mode of ["none", "latest", "all"]) {
    test(`{§emission-history}: ${mode} replays operations without changing execution or source evidence`, async () => withHistory(mode, async () => {
        const db = await openMigrated();
        try {
            const workspaceId = await insertWorkspace(db, `history-${mode}`);
            const sessionId = await insertSession(db, workspaceId, null, "writer");
            const loopId = await insertLoop(db, sessionId, 1, "Edit, inspect, and reply.");
            const firstNote = note("First memory.");
            const first = `${firstNote}\n\nawait plurnk.edit({"path":"workspace:///memo.md","content":"Actual replacement.\\nLast line."});`;
            const firstCanonical = PlurnkParser.stringify(parseDsl(first));
            const firstReplayed = wireTurn(1, 2, first);
            const secondNote = note("Second memory.");
            const second = `plurnk.read({"path":"workspace:///memo.md"})\n\n${secondNote}`;
            const secondReplayed = wireTurn(1, 3, second);
            const final = "plurnk.done({\"text\":\"Done.\"})";
            const finalReplayed = wireTurn(1, 4, final);
            const provider = new Mock({ contextWindow: 100000, responses: [
                say(first, note("Reasoning memory.")), say(second), say(final),
            ] });
            const schemes = new SchemeRegistry();
            const result = await new Engine({ db, schemes }).runLoop({ workspaceId, sessionId, loopId, provider, messages: [], maxTurns: 4 });
            assert.equal(result.result.status, 200);
            assert.equal(provider.received.length, 3, "replay neither executes programs again nor changes the loop");
            assert.equal(previousProgram(provider.received[0]), "");
            assert.equal(previousProgram(provider.received[1]), mode === "none" ? "" : firstReplayed);
            assert.equal(previousProgram(provider.received[2]), mode === "none" ? "" : mode === "latest" ? secondReplayed : `${firstReplayed}\n\n${secondReplayed}`);
            const source = await db.turn_source_read.get<{ content: string }>({ workspace_id: workspaceId, session_name: "writer", loop_seq: 1, turn_seq: 2, kind: "ops", sequence: 0 });
            assert.equal(source?.content, firstCanonical, "replay never changes addressable evidence");
            const builder = new PacketBuilder({ db, schemes, executors: () => undefined });
            const packet = await builder.buildRequestPacket({ workspaceId, sessionId, loopId, currentTurnSeq: 5, provider, initialMessages: [], gitStatus: null });
            assert.equal(previousProgram(PacketWire.packetToWireMessages(packet)), mode === "all" ? `${firstReplayed}\n\n${secondReplayed}\n\n${finalReplayed}` : mode === "latest" ? finalReplayed : "", "a concluding SEND remains a whole operation");
            assert.equal(packet.weight, PacketWire.packetToWireMessages(packet).reduce((sum, { content }) => sum + contentWeight(content), 0));
            const nextLoop = await insertLoop(db, sessionId, 2, "New request.");
            const next = await builder.buildRequestPacket({ workspaceId, sessionId, loopId: nextLoop, currentTurnSeq: 1, provider, initialMessages: [], gitStatus: null });
            assert.equal(previousProgram(PacketWire.packetToWireMessages(next)), mode === "all" ? `${firstReplayed}\n\n${secondReplayed}\n\n${finalReplayed}` : mode === "latest" ? finalReplayed : "", "replay spans loops of the same session");
            if (mode !== "all") assert.match(observations(PacketWire.packetToWireMessages(next)), /First memory\./u, "a NOTE of a turn that is not replayed renders as an ordinary row");
        } finally { await db.close(); }
    }));
}

test("{§emission-history}: all replays sanitized active emissions across a reasoning-only turn, a partial parse recovery, and a rejected turn", async (t) => withHistory("all", async () => {
    const limit = process.env.PLURNK_SERVICE_EMISSION_ATTEMPTS;
    process.env.PLURNK_SERVICE_EMISSION_ATTEMPTS = "1";
    t.after(() => {
        if (limit === undefined) delete process.env.PLURNK_SERVICE_EMISSION_ATTEMPTS;
        else process.env.PLURNK_SERVICE_EMISSION_ATTEMPTS = limit;
    });
    const db = await openMigrated();
    try {
        const workspaceId = await insertWorkspace(db, "history-eligibility");
        const sessionId = await insertSession(db, workspaceId, null, "writer");
        const loopId = await insertLoop(db, sessionId, 1, "Work.");
        const kept = note("Kept finding.");
        const partial = note("Partial program.");
        const turn2Replay = wireTurn(1, 2, `${kept}\n\nplurnk.send({"text":"Progress update."})`);
        const turn4Replay = wireTurn(1, 4, partial);
        const provider = new Mock({ contextWindow: 100000, responses: [
            say(`${kept}\n\nawait plurnk.send({"text":"Progress update."});`),
            say("", note("Reasoning memory.")),
            {
                assistant: {
                    content: "",
                    reasoning: null,
                    toolCalls: [
                        ...mcpToolCalls(partial, "c_partial"),
                        { index: 1, id: "c_bad", type: "function", name: "mcp", arguments: JSON.stringify({ server: "plurnk", tool: "copy", arguments: { from: "workspace:///a" } }) },
                    ],
                },
            },
            makeRawMockResponse("unclosed"),
            say("await plurnk.done({\"text\":\"Done.\"});"),
        ] });
        await new Engine({ db, schemes: new SchemeRegistry() }).runLoop({ workspaceId, sessionId, loopId, provider, messages: [], maxTurns: 6, maxStrikes: 4 });
        assert.equal(provider.received.length, 5);
        assert.equal(previousProgram(provider.received[1]), turn2Replay);
        assert.equal(previousProgram(provider.received[2]), turn2Replay);
        assert.equal(previousProgram(provider.received[3]), `${turn2Replay}\n\n${turn4Replay}`, "a turn with an admitted statement and a malformed sibling replays its sanitized emission");
        assert.equal(previousProgram(provider.received[4]), `${turn2Replay}\n\n${turn4Replay}`, "a turn with no admitted statement writes no emission and leaves prior emissions intact");
    } finally { await db.close(); }
}));

test("{§emission-history}: retiring an emission removes only that turn's replay, and its NOTEs return to the log as rows", async () => withHistory("all", async () => {
    const db = await openMigrated();
    try {
        const workspaceId = await insertWorkspace(db, "history-curation");
        const sessionId = await insertSession(db, workspaceId, null, "writer");
        const loopId = await insertLoop(db, sessionId, 1, "Work.");
        const firstNote = note("First finding.");
        const secondNote = note("Second finding.");
        const curate = "plurnk.kill({\"path\":\"log:///1/2/*/emission\"})";
        const firstDsl = `${firstNote}\n\nawait plurnk.send({"text":"First progress update."})`;
        const secondDsl = `${secondNote}\n\nawait plurnk.send({"text":"Second progress update."})`;
        const firstCanonical = PlurnkParser.stringify(parseDsl(firstDsl));
        const turn2Replay = wireTurn(1, 2, firstDsl);
        const turn3Replay = wireTurn(1, 3, secondDsl);
        const turn4Replay = wireTurn(1, 4, curate);
        const provider = new Mock({ contextWindow: 100000, responses: [
            say(firstDsl), say(secondDsl), say(curate), say("await plurnk.done({\"text\":\"Done.\"});"),
        ] });
        await new Engine({ db, schemes: new SchemeRegistry() }).runLoop({ workspaceId, sessionId, loopId, provider, messages: [], maxTurns: 5 });
        assert.equal(provider.received.length, 4);
        assert.equal(previousProgram(provider.received[2]), `${turn2Replay}\n\n${turn3Replay}`);
        assert.equal(previousProgram(provider.received[3]), `${turn3Replay}\n\n${turn4Replay}`, "curation removes the retired turn's replay while keeping the active 200 log:/// KILL in Turn 1/4 replay");
        const request = provider.received[3];
        const index = request.findIndex(({ role }) => role === "assistant");
        assert.match(chatMessageText(request[index]), /"id":"call_1_3_0"/u, "the surviving turn replays directly after the un-replayed turn's user rows");
        const log = observations(request);
        assert.doesNotMatch(log, /### log:\/\/\/1\/2\/\d+\/emission/u, "only the retired emission row is gone");
        assert.match(log, /### log:\/\/\/1\/2\/\d+\/note · \d+\n[^\n]*\n1:First finding\./u, "the retired turn's NOTE is an ordinary row again, body and all");
        const source = await db.turn_source_read.get<{ content: string }>({ workspace_id: workspaceId, session_name: "writer", loop_seq: 1, turn_seq: 2, kind: "ops", sequence: 0 });
        assert.equal(source?.content, firstCanonical, "the immutable source is untouched");
    } finally { await db.close(); }
}));

test("{§emission-history}: mixed KILL targets execute normally; a retired NOTE leaves Turn 1/2 replay while active 200 log:/// KILLs, stateful workspace KILL, and authored NOTE replay in order, and sources stay readable", async (t) => {
    const db = await openMigrated();
    t.after(() => db.close());
    const workspaceId = await insertWorkspace(db, "history-mixed-curation");
    const sessionId = await insertSession(db, workspaceId, null, "writer");
    const loopId = await insertLoop(db, sessionId, 1, "Draft and curate.");
    const edit = "plurnk.edit({\"path\":\"workspace:///memo.md\",\"text\":\"Draft.\"})";
    const first = `${edit}\n\n${note("Superseded memory.")}`;
    const mixed = "plurnk.kill({\"path\":\"log:///1/2/*/note\"})\n\nplurnk.kill({\"path\":\"workspace:///memo.md\"})";
    const summary = note("The draft was removed.");
    const curateEdit = "await plurnk.kill({\"path\":\"log:///1/2/*/edit\"})";
    const second = `${mixed}\n\n${summary}\n\n${curateEdit}`;
    const secondCanonical = PlurnkParser.stringify(parseDsl(second));
    const provider = new Mock({ contextWindow: 100000, responses: [say(first), say(second), say("await plurnk.done({\"text\":\"Done.\"});")] });
    const engine = new Engine({ db, schemes: new SchemeRegistry() });
    const ids = { workspaceId, sessionId, loopId };
    const result = await engine.runLoop({ ...ids, provider, messages: [], maxTurns: 4 });
    assert.equal(result.result.status, 200);
    assert.equal(provider.received.length, 3);
    assert.equal(previousProgram(provider.received[1]), wireTurn(1, 2, first), "before curation the turn replays EDIT and NOTE");
    assert.equal(
        previousProgram(provider.received[2]),
        wireTurn(1, 3, second),
        "retired Turn-1/2 operations leave replay while Turn-1/3 active 200 log:/// KILLs, workspace KILL, and authored NOTE replay in order",
    );
    const log = userText(provider.received[2]);
    assert.doesNotMatch(log, /Superseded memory\./u, "the curated NOTE is gone from row and replay alike");
    assert.match(previousProgram(provider.received[2]), /The draft was removed\./u, "the explicit NOTE replays in emission-history");
    const missing = await clientRead(engine, db, { workspaceId, sessionId, statement: readStmt(urlPath("workspace", "/memo.md")) });
    assert.equal(missing.status, 404, "the file KILL in the mixed target executed");
    for (const [turn, original] of [[2, first], [3, secondCanonical]] as const) {
        const parsed = PlurnkParser.parseStatements(`await plurnk.read({"path":"ops://writer/1/${turn}","range":"1,-1"});`).items[0];
        assert.ok(parsed?.kind === "statement");
        const source = await clientRead(engine, db, { workspaceId, sessionId, statement: parsed.statement });
        assert.equal(source.status, 200);
        assert.equal(source.content, original, "an explicit source READ keeps NOTE, curation, grouped targets and every body");
    }
});

test("{§emission-history} {§operator-config-precedence}: complete operations replay without parsing nested examples or replaying reasoning", async (t) => {
    const db = await openMigrated();
    t.after(() => db.close());
    const workspaceId = await insertWorkspace(db, "previous-whole");
    const sessionId = await insertSession(db, workspaceId, null, "writer");
    const loopId = await insertLoop(db, sessionId, 1, "Edit, inspect, and reply.");
    const body = "Actual replacement.\n\nawait plurnk.note({\"text\":\"A literal nested example, not an operation.\"});\n\nLast line.";
    const contentNote = note("Content memory.");
    const first = [`await plurnk.edit({"path":"workspace:///memo.md","content":${JSON.stringify(body)}}); // draft memo`, contentNote, "await plurnk.wait({\"seconds\":0});"].join("\n\n");
    const firstCanonical = PlurnkParser.stringify(parseDsl(first));
    const firstReplayed = wireTurn(1, 2, first);
    const readNote = note("Read it back.");
    const second = `plurnk.read({"path":"workspace:///memo.md"})\n\n${readNote}`;
    const secondReplayed = wireTurn(1, 3, second);
    const finalReplayed = wireTurn(1, 4, "plurnk.done({\"text\":\"Finished.\"})");
    const reasoning = `Unretained deliberation.\n\n${note("Reasoning memory.")}`;
    const provider = new Mock({ contextWindow: 100000, responses: [
        say(first, reasoning),
        say(second), say("await plurnk.done({\"text\":\"Finished.\"});"),
    ] });
    const engine = new Engine({ db, schemes: new SchemeRegistry() });
    const result = await engine.runLoop({ workspaceId, sessionId, loopId, provider, messages: [], maxTurns: 4 });
    assert.equal(result.result.status, 200);
    assert.equal(provider.received.length, 3);
    assert.deepEqual(provider.received[0].map(({ role }) => role), ["system", "user"]);
    assert.deepEqual(provider.received[1].map(({ role }) => role), ["system", "user", "assistant", "tool", "tool", "tool", "user"]);
    assert.deepEqual(provider.received[2].map(({ role }) => role), ["system", "user", "assistant", "tool", "tool", "tool", "assistant", "tool", "tool", "user"]);
    for (const request of provider.received.slice(1)) {
        assert.match(chatMessageText(request[1]), /^## Log\n/u);
        assert.match(chatMessageText(request.at(-1)!), /\n\n## Session\n/u);
    }
    const [opening, afterEdit] = provider.received.map(userText);
    assert.doesNotMatch(opening, /## Previous Emission/u);
    assert.equal(previousProgram(provider.received[1]), firstReplayed, "the EDIT body and its nested example remain whole");
    assert.equal(previousProgram(provider.received[2]), `${firstReplayed}\n\n${secondReplayed}`, "replays accumulate in turn order");
    assert.doesNotMatch(previousProgram(provider.received[1]), /Reasoning memory/u, "reasoning operations stay in their channel");
    assert.doesNotMatch(afterEdit, /Reasoning memory\./u, "reasoning is not scraped for operations");
    assert.doesNotMatch(afterEdit, /Content memory\./u, "a paired receipt does not duplicate its authored body");
    assert.doesNotMatch(afterEdit, /"aside":"draft memo"/u, "the aside stays on the assistant emission line, not duplicated in the paired receipt");
    assert.doesNotMatch(afterEdit, /Unretained deliberation\.|\/reasoning \(reasoning:\/\//u, "automatic reasoning return is off");
    assert.doesNotMatch(afterEdit, /^### log:\/\/\/1\/2\/\d+\/emission/mu, "T>=2 omits synthetic user emission stubs before replayed assistant turns (#1480)");
    const reads = await db.test_log_entries_by_session_op_full.all<{ rx: string }>({ session_id: sessionId, op: "read" });
    assert.ok(reads.some(({ rx }) => (JSON.parse(rx) as { content?: string }).content === body), "the actual EDIT wrote the full replacement");
    const source = await db.turn_source_read.get<{ content: string }>({ workspace_id: workspaceId, session_name: "writer", loop_seq: 1, turn_seq: 2, kind: "ops", sequence: 0 });
    assert.equal(source?.content, firstCanonical, "the immutable source is untouched");
    const reasoningSource = await db.turn_source_read.get<{ content: string }>({ workspace_id: workspaceId, session_name: "writer", loop_seq: 1, turn_seq: 2, kind: "reasoning", sequence: 0 });
    assert.equal(reasoningSource?.content, reasoning, "reasoning remains addressable without automatic return");
    const builder = new PacketBuilder({ db, schemes: new SchemeRegistry(), executors: () => undefined });
    const packet = await builder.buildRequestPacket({ workspaceId, sessionId, loopId, currentTurnSeq: 5, provider, initialMessages: [], gitStatus: null });
    assert.equal(PacketWire.sectionContent(packet, "emission-history"), `${firstReplayed}\n\n${secondReplayed}\n\n${finalReplayed}`, "the concluding reply remains complete");
    assert.equal(packet.weight, PacketWire.packetToWireMessages(packet).reduce((sum, { content }) => sum + contentWeight(content), 0), "each message is charged exactly once");
    const nextLoop = await insertLoop(db, sessionId, 2, "A new request.");
    const next = await builder.buildRequestPacket({ workspaceId, sessionId, loopId: nextLoop, currentTurnSeq: 1, provider, initialMessages: [], gitStatus: null });
    assert.equal(PacketWire.sectionContent(next, "emission-history"), `${firstReplayed}\n\n${secondReplayed}\n\n${finalReplayed}`, "a new loop in the same session retains prior loops' active emissions");
});

test("{§emission-history} {§expression-boundaries}: legacy text aliases and multiline payloads normalize in assistant replay and ops://", async (t) => {
    const db = await openMigrated();
    t.after(() => db.close());
    const workspaceId = await insertWorkspace(db, "alias-replay");
    const sessionId = await insertSession(db, workspaceId, null, "writer");
    const loopId = await insertLoop(db, sessionId, 1, "Write multiline files and report.");
    const canonicalFirst = [
        "plurnk.edit({\"path\":\"workspace:///a.txt\",\"text\":\"line 1\\nline 2\"})",
        "plurnk.note({\"text\":\"alpha\\nbeta\"}) // trailing",
        "plurnk.edit({\"path\":\"workspace:///b.txt\",\"text\":\"first ${var}\\nEOF inside\\nlast\"})",
        "plurnk.send({\"text\":\"progress\\nreport\"})",
    ].join("\n\n");
    const firstReplayed = wireTurn(1, 2, canonicalFirst);
    const second = "await plurnk.read({\"path\":[\"workspace:///a.txt\",\"workspace:///b.txt\"]});";
    const provider = new Mock({ contextWindow: 100000, responses: [
        {
            assistant: {
                content: "",
                reasoning: null,
                toolCalls: [
                    { index: 0, id: "c0", type: "function", name: "mcp", arguments: JSON.stringify({ server: "plurnk", tool: "edit", arguments: { path: "workspace:///a.txt", text: "line 1\nline 2" } }) },
                    { index: 1, id: "c1", type: "function", name: "mcp", arguments: JSON.stringify({ server: "plurnk", tool: "note", arguments: { content: "alpha\nbeta" }, aside: "trailing" }) },
                    { index: 2, id: "c2", type: "function", name: "mcp", arguments: JSON.stringify({ server: "plurnk", tool: "edit", arguments: { path: "workspace:///b.txt", replacement: "first ${var}\nEOF inside\nlast" } }) },
                    { index: 3, id: "c3", type: "function", name: "mcp", arguments: JSON.stringify({ server: "plurnk", tool: "send", arguments: { message: "progress\nreport", target: "user" } }) },
                ],
            },
        },
        say(second),
        say("await plurnk.done({\"text\":\"All verified.\"});"),
    ] });
    const engine = new Engine({ db, schemes: new SchemeRegistry() });
    const result = await engine.runLoop({ workspaceId, sessionId, loopId, provider, messages: [], maxTurns: 4 });
    assert.equal(result.result.status, 200);
    assert.equal(provider.received.length, 3);
    assert.equal(previousProgram(provider.received[1]), firstReplayed, "replayed assistant normalizes legacy text aliases into structured WireToolCalls");
    const source = await db.turn_source_read.get<{ content: string }>({ workspace_id: workspaceId, session_name: "writer", loop_seq: 1, turn_seq: 2, kind: "ops", sequence: 0 });
    assert.equal(source?.content, canonicalFirst, "ops:// turn_sources stores JSON-escaped canonical statements");
    const reads = await db.test_log_entries_by_session_op_full.all<{ pathname: string; rx: string }>({ session_id: sessionId, op: "read" });
    assert.ok(reads.some(({ pathname, rx }) => pathname === "/a.txt" && (JSON.parse(rx) as { content?: string }).content === "line 1\nline 2"));
    assert.ok(reads.some(({ pathname, rx }) => pathname === "/b.txt" && (JSON.parse(rx) as { content?: string }).content === "first ${var}\nEOF inside\nlast"));
});

const latestCases: Array<[string, MockResponse, string]> = [
    ["runtime refusal", say("await plurnk.read({\"path\":\"workspace:///missing.md\"});"), ""],
    [
        "syntax failure after a valid operation",
        {
            assistant: {
                content: "",
                reasoning: null,
                toolCalls: [
                    ...mcpToolCalls(note("admitted")),
                    { index: 1, id: "bad", type: "function", name: "mcp", arguments: JSON.stringify({ server: "plurnk", tool: "copy", arguments: { from: "workspace:///a" } }) },
                ],
            },
        },
        wireCall(1, 3, 0, note("admitted")),
    ],
    ["reasoning-only turn", say("", note("Only reasoning.")), ""],
    ["content NOTE only", say(note("Log memory only.")), wireCall(1, 3, 0, note("Log memory only."))],
    ["unmatched log curation", say("await plurnk.kill({\"path\":\"log:///1/1/*/read\"});"), ""],
    ["empty turn", say(""), ""],
];
for (const [name, middleTurn, expected] of latestCases) {
    test(`{§emission-history}: latest evaluates ${name} on the immediate turn, never an older program`, async (t) => withHistory("latest", async () => {
        const db = await openMigrated();
        t.after(() => db.close());
        const workspaceId = await insertWorkspace(db, name);
        const sessionId = await insertSession(db, workspaceId, null, "writer");
        const loopId = await insertLoop(db, sessionId, 1, "Work.");
        const older = note("OLDER MEMORY");
        const olderDsl = `${older}\n\nawait plurnk.send({"text":"Older progress."});`;
        const provider = new Mock({ contextWindow: 100000, responses: [say(olderDsl), middleTurn, say("await plurnk.done({\"text\":\"Done.\"});")] });
        await new Engine({ db, schemes: new SchemeRegistry() }).runLoop({ workspaceId, sessionId, loopId, provider, messages: [], maxTurns: 4 });
        assert.equal(provider.received.length, 3);
        assert.equal(previousProgram(provider.received[1]), wireTurn(1, 2, olderDsl));
        assert.equal(previousProgram(provider.received[2]), expected);
    }));
}

for (const mode of ["latest", "all"]) test(`{§emission-history}: ${mode} never replays an exhausted rejected turn`, async (t) => withHistory(mode, async () => {
    const limit = process.env.PLURNK_SERVICE_EMISSION_ATTEMPTS;
    process.env.PLURNK_SERVICE_EMISSION_ATTEMPTS = "1";
    t.after(() => {
        if (limit === undefined) delete process.env.PLURNK_SERVICE_EMISSION_ATTEMPTS;
        else process.env.PLURNK_SERVICE_EMISSION_ATTEMPTS = limit;
    });
    const db = await openMigrated();
    t.after(() => db.close());
    const workspaceId = await insertWorkspace(db, "previous-rejected");
    const sessionId = await insertSession(db, workspaceId, null, "writer");
    const loopId = await insertLoop(db, sessionId, 1, "Work.");
    const older = note("Old memory.");
    const olderDsl = `${older}\n\nawait plurnk.send({"text":"Old admitted program."});`;
    const provider = new Mock({ contextWindow: 100000, responses: [
        say(olderDsl),
        say(`### log:///1/2/9/read\nInvented receipt.\n\n${note("Rejected program.")}`),
        say("await plurnk.done({\"text\":\"Done.\"});"),
    ] });
    const engine = new Engine({ db, schemes: new SchemeRegistry() });
    const args = { workspaceId, sessionId, loopId, provider, messages: [] };
    await engine.runTurn(args);
    const rejected = await engine.runTurn(args);
    assert.equal(rejected.emissionExhausted, true);
    await engine.runTurn(args);
    assert.equal(provider.received.length, 3);
    assert.equal(previousProgram(provider.received[2]), mode === "all" ? wireTurn(1, 2, olderDsl) : "");
    assert.doesNotMatch(userText(provider.received[2]) + previousProgram(provider.received[2]), /Rejected program\./u, "a rejected attempt's NOTE is nowhere");
}));
});

describe("packet-assembled", () => {
const getPacket = async (db: Awaited<ReturnType<typeof openMigrated>>, turnId: number): Promise<{ sections: Array<{ name: string; slot: string; header: string | null; content: string; weight: number }> }> =>
    JSON.parse((await db.test_get_packet.get<{ packet: string }>({ id: turnId }))!.packet);

test("{§execution-output-identity}: assembled receipts and child inventory identify anonymous WORK and FORK", async () => {
    const db = await openMigrated();
    try {
        const workspaceId = await insertWorkspace(db, `pkt-anonymous-sessions-${crypto.randomUUID()}`);
        const sessionId = await insertSession(db, workspaceId);
        const loopId = await insertLoop(db, sessionId, 1, "delegate two reviews");
        const children: number[] = [];
        const engine = new Engine({
            db, schemes: new SchemeRegistry(), mimetypes: DEFAULT_MIMETYPES,
            injectSession: async (args) => {
                children.push(args.sessionId);
                const history = await db.test_fork_loops.all({ session_id: args.sessionId });
                const childLoopId = await insertLoop(db, args.sessionId, history.length + 1, args.prompt);
                return { action: "enqueued_new_loop", loopId: childLoopId, message: `message://child/${childLoopId}` };
            },
        });
        const parsed = PlurnkParser.parseStatements([
            "await plurnk.work({\"prompt\":\"Review the files.\"});",
            "await plurnk.fork({\"prompt\":\"Review the reasoning.\"});",
        ].join("\n"), { executors: fixtureExecutors([
            "await plurnk.work({\"prompt\":\"Review the files.\"});",
            "await plurnk.fork({\"prompt\":\"Review the reasoning.\"});",
        ].join("\n")) });
        assert.deepEqual(parsed.items.filter(({ kind }) => kind === "error"), []);
        const branches = parsed.items.flatMap((item) => item.kind === "statement" ? [item.statement] : []);
        const provider = new Mock({
            contextWindow: 100000,
            responses: [
                { assistant: { content: "", reasoning: null, ops: [...branches, noteStmt("Continue.")] } },
                { assistant: { content: "", reasoning: null, ops: [noteStmt("Continue.")] } },
            ],
        });
        await engine.runTurn({ provider, workspaceId, sessionId, loopId, messages: [] });
        const second = await engine.runTurn({ provider, workspaceId, sessionId, loopId, messages: [] });
        const packet = await getPacket(db, second.turnId);
        const receipts = logEntries(packet).filter(({ logPath: path }) => /\/(work|fork)$/.test(path));
        assert.equal(receipts.length, 2);
        const names = await Promise.all(children.map(async (id) => (await db.session_get.get<{ name: string }>({ id }))!.name));
        assert.equal(new Set(names).size, 2);
        const pointers = packetSection(packet, "work");
        for (const [index, name] of names.entries()) {
            assert.match(name, /^[a-f0-9]{8}$/);
            assert.equal(receipts[index]?.session, `session://${name}`, "the outcome address is visible beside the spawning operation");
            assert.equal(receipts[index]?.path, undefined, "no address is invented for the authored operand");
            assert.ok(pointers.includes(`session://${name}`), "the same identity appears in the ordinary live-child inventory");
        }
        assert.match(String(receipts[0]?.body), /Review the files\./);
        assert.match(String(receipts[1]?.body), /Review the reasoning\./);
    } finally { await db.close(); }
});

test("{§zero-width-column-one-insert} assembled packet: editable READ lines carry copyable anchors without changing their visible ordinals", async () => {
    const db = await openMigrated();
    try {
        const workspaceId = await insertWorkspace(db, `pkt-line-anchor-${crypto.randomUUID()}`);
        const sessionId = await insertSession(db, workspaceId);
        const loopId = await insertLoop(db, sessionId, 1, "inspect notes");
        const schemes = new SchemeRegistry();
        const engine = new Engine({ db, schemes, mimetypes: DEFAULT_MIMETYPES });
        const target = urlPath("workspace", "/anchored.md");
        const source = Array.from({ length: 100 }, (_, index) => `line ${index + 1}`).join("\n");
        const provider = new Mock({
            contextWindow: 100000,
            responses: [
                { assistant: { content: "", reasoning: null, ops: [
                    editStmt(target, source),
                    readStmt(target, { marks: [9, 10] }),
                    noteStmt("Continue."),
                ] } },
                { assistant: { content: "", reasoning: null, ops: [completeStmt()] } },
            ],
        });

        await engine.runTurn({ provider, workspaceId, sessionId, loopId, messages: [] });
        const second = await engine.runTurn({ provider, workspaceId, sessionId, loopId, messages: [] });
        const read = logEntries(await getPacket(db, second.turnId)).find((entry) =>
            entry.path === "workspace:///anchored.md"
            && typeof entry.logPath === "string"
            && entry.logPath.endsWith("/read"));
        assert.equal(read?.path, "workspace:///anchored.md");
        assert.match(String(read?.body), /^ *9<@[0-9A-Za-z]{5}>line 9\n *10<@[0-9A-Za-z]{5}>line 10\n$/);
    } finally { await db.close(); }
});

test("{§edit-result-receipt-projection} assembled packet: landed EDIT receipts expose causal parser-recovery evidence only when relevant", async () => {
    const db = await openMigrated();
    try {
        const workspaceId = await insertWorkspace(db, `pkt-edit-parse-issues-${crypto.randomUUID()}`);
        const sessionId = await insertSession(db, workspaceId);
        const loopId = await insertLoop(db, sessionId, 1, "edit Go sources");
        const engine = new Engine({ db, schemes: new SchemeRegistry(), mimetypes: DEFAULT_MIMETYPES });
        const brokenTarget = urlPath("workspace", "/broken.go");
        const cleanTarget = urlPath("workspace", "/clean.go");
        const provider = new Mock({
            contextWindow: 100000,
            responses: [
                { assistant: { content: "", reasoning: null, ops: [
                    editStmt(brokenTarget, "package sample\nfunc broken("),
                    editStmt(cleanTarget, "package sample\nfunc valid() {}"),
                    noteStmt("Continue."),
                ] } },
                { assistant: { content: "", reasoning: null, ops: [completeStmt()] } },
            ],
        });

        await engine.runTurn({ provider, workspaceId, sessionId, loopId, messages: [] });
        const second = await engine.runTurn({ provider, workspaceId, sessionId, loopId, messages: [] });
        const edits = logEntries(await getPacket(db, second.turnId)).filter((entry) =>
            typeof entry.logPath === "string" && entry.logPath.endsWith("/edit"));
        const broken = edits.find((entry) => entry.path === "workspace:///broken.go");
        const clean = edits.find((entry) => entry.path === "workspace:///clean.go");
        assert.match(String(broken?.parseIssues), /^0->[1-9]\d*$/);
        assert.equal(clean !== undefined && "parseIssues" in clean, false);
    } finally { await db.close(); }
});

test("{§session-initialization-entry} assembled packet: the turn-0 catalog foist renders its entries into the log", async () => {
    const prev = process.env.PLURNK_SERVICE_FILES_ITEMS;
    process.env.PLURNK_SERVICE_FILES_ITEMS = "-1"; // foist markerless shallow maps at turn 0
    const db = await openMigrated();
    try {
        const workspaceId = await insertWorkspace(db, `pkt-backbone-${crypto.randomUUID()}`);
        const sessionId = await insertSession(db, workspaceId, null, "subject");
        const loopId = await insertLoop(db, sessionId, 1, "what do I have?"); // {§session-initialization-entry}: first loop foists
        await seedEntryWithChannel(db, { workspaceId, scheme: "workspace", pathname: "/note.md", channel: "body", content: "the answer is 42", mimetype: "text/markdown" });
        await seedEntryWithChannel(db, { workspaceId, scheme: "workspace", pathname: "/nested/deep.md", channel: "body", content: "nested", mimetype: "text/markdown" });
        await seedEntryWithChannel(db, { workspaceId, scheme: "workspace", pathname: "/.env.defaults", channel: "body", content: "KNOB=1", mimetype: "text/plain" });
        await seedEntryWithChannel(db, { workspaceId, scheme: "workspace", pathname: "/.github/settings.yml", channel: "body", content: "setting: true", mimetype: "text/yaml" });

        const engine = new Engine({ db, schemes: new SchemeRegistry(), mimetypes: DEFAULT_MIMETYPES });
        const provider = new Mock({ contextWindow: 100000, responses: [{ assistant: { content: "", reasoning: null, ops: [completeStmt()] } }] });
        const result = await engine.runTurn({ provider, workspaceId, sessionId, loopId, messages: [{ role: "system", content: "SD" }, { role: "user", content: "go" }] });
        const rows = await db.test_log_entries_by_loop.all<{ id: number; op: string | null; origin: string; tx: string; rx: string; attrs: string }>({ loop_id: loopId });
        const foists = rows
            .filter((row) => row.origin === "_plurnk" && (row.op === "find" || row.op === "read") && !LogEntryProjection.isEmission(row));
        assert.ok(foists.length > 0, "the first turn persists its structural observation foists");
        const sources = await db.test_turn_sources.all<{ kind: string; producer: string; content: string }>({ session_id: sessionId });
        const turnSource = sources.find(({ kind, producer }) => kind === "ops" && producer === "_plurnk");
        assert.ok(turnSource, "initialization stores its exact program as its ops source ({§session-initialization-entry})");
        const source = turnSource.content;
        const sourceFoists = PlurnkParser.parseStatements(source).items.flatMap((item) => item.kind === "statement" ? [item.statement] : [])
            .filter(({ op }) => op === "find" || op === "read");
        assert.equal(sourceFoists.length, foists.length, "the exact source accounts for every structural observation");
        for (const [index, { tx }] of foists.entries()) {
            const statement = JSON.parse(tx) as { position?: unknown };
            assert.equal(Validator.validatePlurnkStatement(statement).valid, true);
            assert.deepEqual(
                statement.position,
                sourceFoists[index].position,
                "the dispatched statement preserves its coordinate in the exact initialization source",
            );
        }
        const packet = await getPacket(db, result.turnId);
        const log = `${packetSection(packet, "log")}\n\n${packetSection(packet, "tool-result")}`;

        // The foisted FIND(workspace:///*) renders its RESULT into the paired tool-result
        // ({§zero-width-column-one-insert}) — the model sees the catalog groups, not just its own
        // echoed query.
        assert.match(log, /workspace:\/\/\/note\.md/, "the foisted catalog FIND renders a direct entry into the packet's log");
        assert.match(log, /workspace:\/\/\/\.env\.defaults/, "the one-level page includes direct dot entries");
        assert.match(log, /"path":"workspace:\/\/\/\.github\/\*\*","items":1,"tokens":\d+/, "a dot directory renders as an actionable recursive summary");
        assert.match(log, /"path":"workspace:\/\/\/nested\/\*\*","items":1,"tokens":\d+/, "a directory renders as an actionable recursive summary");
        assert.doesNotMatch(log, /workspace:\/\/\/nested\/deep\.md/, "the opening map does not dump a summarized descendant");
        for (const path of [".env.defaults", ".github/**", "nested/**", "note.md"]) {
            const target = `workspace:///${path}`;
            const escaped = target.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
            assert.match(
                log,
                new RegExp(`\\n\\d+:\\[{1,2}\\{"path":"${escaped}`),
                `${target} begins its own universally numbered FIND row`,
            );
        }
        assert.ok(logEntries(packet).some(({ logPath: path }) => path.endsWith("/find")), "the catalog foist appears as a FIND op in the log address");
        const initialization = logEntries(packet)
            .filter(({ logPath: path }) => path.startsWith("log:///1/1/"));
        assert.deepEqual(
            [...new Set(initialization.map(({ logPath: path }) => path.split("/").at(-1) ?? ""))].toSorted(),
            ["emission", "find", "note"],
            "{§session-initialization-entry}: turn 0 announces its emission and exposes its closing NOTE and its surveys",
        );
        assert.equal(initialization.filter(({ path: target }) => target?.startsWith("ops://") === true).length, 1,
            "turn 0 announces its ops:// emission ({§turn-source-resources})");
        const expectedInitCalls = PlurnkParser.parseStatements(source).items
            .flatMap((item) => item.kind === "statement" ? [item.statement] : [])
            .map((stmt, index) => {
                const payload = PlurnkParser.toMcpCall(stmt);
                return {
                    id: `call_1_1_${index}`,
                    name: "mcp",
                    arguments: {
                        server: payload.server,
                        tool: payload.tool,
                        aside: payload.aside,
                        arguments: payload.arguments,
                    },
                };
            });
        assert.deepEqual(
            provider.received[0].filter(({ role }) => role === "assistant"),
            [{ role: "assistant", content: expectedInitCalls.map((call) => JSON.stringify(call)).join("\n\n"), toolCalls: expectedInitCalls }],
        );
        const initializationOutcomes = initialization.filter(({ path: target }) => target?.startsWith("ops://") !== true);
        assert.deepEqual(
            initializationOutcomes.filter(({ path: target }) => target !== undefined).map(({ path: target }) => target),
            ["workspace:///*"],
            "only surveys with entries run ({§session-initialization-entry})",
        );
        assert.doesNotMatch(log, /workspace:\/\/\/_plurnk\/plurnk\/sh\.md/, "turn-0 never privileges the sh skill with an orientation READ");

    } finally {
        await db.close();
        if (prev === undefined) delete process.env.PLURNK_SERVICE_FILES_ITEMS; else process.env.PLURNK_SERVICE_FILES_ITEMS = prev;
    }
});

test("{§log-wire-format}: exact matcher FIND shows flat surgical coordinates with one compact extent", async () => {
    const db = await openMigrated();
    try {
        const workspaceId = await insertWorkspace(db, `pkt-matches-${crypto.randomUUID()}`);
        const sessionId = await insertSession(db, workspaceId);
        const loopId = await insertLoop(db, sessionId, 1, "find the target");
        await seedEntryWithChannel(db, {
            workspaceId,
            scheme: "workspace",
            pathname: "/notes.md",
            channel: "body",
            content: "heading\ntarget one\ncontext\ntarget two",
            mimetype: "text/markdown",
        });

        const matchedFind = {
            ...findStmt(urlPath("workspace", "/notes.md")),
            matcher: regex("target"),
        };
        const engine = new Engine({ db, schemes: new SchemeRegistry(), mimetypes: DEFAULT_MIMETYPES });
        const provider = new Mock({
            contextWindow: 100000,
            responses: [
                { assistant: { content: "", reasoning: null, ops: [matchedFind, noteStmt("Continue.")] } },
                { assistant: { content: "", reasoning: null, ops: [completeStmt()] } },
            ],
        });
        await engine.runTurn({ provider, workspaceId, sessionId, loopId, messages: [] });
        const second = await engine.runTurn({ provider, workspaceId, sessionId, loopId, messages: [] });
        const log = packetSection(await getPacket(db, second.turnId), "log");

        assert.match(log, /^### log:\/\/\/\S+\/find \(workspace:\/\/\/notes\.md\) \/target\/ · \d+$/m, "the addressed resource and matcher return on the receipt heading");
        assert.match(log, /"range":"2 match locations"/);
        assert.doesNotMatch(log, /"matchLocationCount":2/);
        assert.doesNotMatch(log, /"matchingPathCount":1/);
        // {§find-result-projection}: a location reads in the scope notation with its matched text, its default channel unnamed.
        assert.match(log, /1:\[\{"region":"<2,1,2,7>","matched":"target"\},/);
        assert.match(log, /2:\{"region":"<4,1,4,7>","matched":"target"\}\]/);
        assert.match(log, /workspace:\/\/\/notes\.md/);
    } finally { await db.close(); }
});

test("{§op-shapes} assembled packet: scoped COPY reports both operands and its landed text materialization", async () => {
    const db = await openMigrated();
    try {
        const workspaceId = await insertWorkspace(db, `pkt-copy-${crypto.randomUUID()}`);
        const sessionId = await insertSession(db, workspaceId);
        const loopId = await insertLoop(db, sessionId, 1, "copy the selected lines");
        const source = urlPath("workspace", "/src.md");
        const destination = urlPath("workspace", "/slice.md");
        const scopedCopy = copyStmt(source, destination, { marks: [2, 3] });
        const engine = new Engine({ db, schemes: new SchemeRegistry(), mimetypes: DEFAULT_MIMETYPES });
        const provider = new Mock({
            contextWindow: 100000,
            responses: [
                {
                    assistant: {
                        content: "",
                        reasoning: null,
                        ops: [
                            editStmt(source, "one\ntwo\nthree\nfour"),
                            scopedCopy,
                            scopedCopy,
                            noteStmt("Continue."),
                        ],
                    },
                },
                { assistant: { content: "", reasoning: null, ops: [completeStmt()] } },
            ],
        });

        const first = await engine.runTurn({ provider, workspaceId, sessionId, loopId, messages: [] });
        assert.deepEqual(first.outcomes, [
            { op: "edit", status: 201, problemType: null },
            { op: "copy", status: 201, problemType: null },
            { op: "copy", status: 304, problemType: null },
            { op: "note", status: 200, problemType: null },
        ]);
        const second = await engine.runTurn({ provider, workspaceId, sessionId, loopId, messages: [] });
        const packet = await getPacket(db, second.turnId);
        // Turn 0 archives the prompt by COPY (log:///1/1/…); the stateful 201 COPY stays in Log while the 304 no-op surfaces once in Notices.
        const copies = logEntries(packet).filter(({ logPath: path }) => path.endsWith("/copy") && !path.startsWith("log:///1/1/"));

        assert.equal(copies.length, 1);
        assert.match(packetSection(packet, "notices"), /304 copy/u);
        assert.equal(copies[0]?.from, "workspace:///src.md");
        assert.deepEqual(copies[0]?.scope, { from: "<2,3>" });
        assert.equal(copies[0]?.to, "workspace:///slice.md");
        assert.equal(copies[0]?.status, 201);
        assert.ok(Array.isArray(copies[0]?.effects));
        const [effect] = copies[0].effects as Array<Record<string, unknown>>;
        assert.equal(effect?.path, "workspace:///slice.md");
        assert.equal(effect?.action, "create");
        assert.equal(Object.hasOwn(effect ?? {}, "rev"), false, "no revision token in the packet");
        assert.equal(effect?.extent, "lines 0->2");
        assert.equal(effect?.change, "lines -0 +2");
        assert.equal(effect?.effect, "<1,1,1,1> -> <1,2>");
        assert.ok(copies[0] !== undefined && "body" in copies[0], "the landed materialization is open (body present, #338)");

        assert.match(packetSection(packet, "log"), /1(?:<@[0-9A-Za-z]{5}>|:)two\n2(?:<@[0-9A-Za-z]{5}>|:)three/);
    } finally { await db.close(); }
});

test("{§packet-assembly} the initial wire preserves canonical order without invented history", async () => {
    const db = await openMigrated();
    try {
        const workspaceId = await insertWorkspace(db, `pkt-monotone-${crypto.randomUUID()}`);
        const sessionId = await insertSession(db, workspaceId);
        const loopId = await insertLoop(db, sessionId, 1, "go");

        const engine = new Engine({ db, schemes: new SchemeRegistry(), mimetypes: DEFAULT_MIMETYPES });
        const provider = new Mock({ contextWindow: 100000, responses: [{ assistant: { content: "", reasoning: null, ops: [completeStmt()] } }] });
        const result = await engine.runTurn({
            provider,
            workspaceId,
            sessionId,
            loopId,
            messages: [{ role: "system", content: "SD" }, { role: "user", content: "go" }],
        });
        const packet = await getPacket(db, result.turnId);

        // {§packet-assembly}: trusted control-plane sections precede the user slot;
        // append-mostly history precedes per-turn status and open message pointers.
        const slot = (s: string): string[] => packet.sections.filter((x) => x.slot === s).map((x) => x.name);
        assert.deepEqual(slot("system"), ["definition", "system-policy"], "the stable system prefix has no injected resource catalog");
        assert.deepEqual(slot("user"), ["log", "members", "budget", "session", "work", "notices"]);
        assert.deepEqual(slot("assistant"), []);
        assert.equal(packet.sections.find((section) => section.name === "work")?.header, "Open Work");
        assert.equal(packet.sections.find((section) => section.name === "budget")?.header, "Log Curation");
        assert.equal(packetSection(packet, "emission-history"), "", "the first turn has no previous program");
    } finally { await db.close(); }
});

test("{§tools-resource-materialization} assembled packet: the skills foist surfaces the Session's materialized skills into its log", async () => {
    const prev = process.env.PLURNK_SERVICE_FILES_ITEMS;
    process.env.PLURNK_SERVICE_FILES_ITEMS = "-1";
    const db = await openMigrated();
    try {
        const workspaceId = await insertWorkspace(db, `pkt-docs-${crypto.randomUUID()}`);
        const sessionId = await insertSession(db, workspaceId);
        const loopId = await insertLoop(db, sessionId, 1, "go");
        const engine = new Engine({ db, schemes: new SchemeRegistry(), mimetypes: DEFAULT_MIMETYPES });
        await LoopDocs.materialize(engine, db, workspaceId);
        const provider = new Mock({ contextWindow: 100000, responses: [{ assistant: { content: "", reasoning: null, ops: [completeStmt()] } }] });
        const result = await engine.runTurn({ provider, workspaceId, sessionId, loopId, messages: [{ role: "system", content: "SD" }, { role: "user", content: "go" }] });
        const packet = await getPacket(db, result.turnId);
        const log = `${packetSection(packet, "log")}\n\n${packetSection(packet, "tool-result")}`;
        const emissionHistory = packetSection(packet, "emission-history");

        // The materialized tool index reaches the model through Turn 0 FIND surveys ({§tools-resource-materialization}).
        assert.match(log, /^### log:\/\/\/\S+\/find \(mcp:\/\/\/\*\.md\) · \d+$/m, "Turn 0 surveys the Session's materialized MCP server indexes");
        assert.match(log, /"path":"mcp:\/\/\/plurnk\.md".*\bTools: note, find,/u, "Turn 0's mcp:///*.md survey summarizes plurnk.md with its Tools list");
        assert.match(emissionHistory, /"aside":"find mcp servers"/u, "the mcp:///*.md FIND carries its verb-led survey aside in the replayed Turn 0 assistant message");
    } finally {
        await db.close();
        if (prev === undefined) delete process.env.PLURNK_SERVICE_FILES_ITEMS; else process.env.PLURNK_SERVICE_FILES_ITEMS = prev;
    }
});

test("{§session-initialization-entry} assembled packet: a reference catalog with nothing materialized is left out of turn 0, which still completes", async () => {
    const prev = process.env.PLURNK_SERVICE_FILES_ITEMS;
    process.env.PLURNK_SERVICE_FILES_ITEMS = "2";
    const db = await openMigrated();
    try {
        const workspaceId = await insertWorkspace(db, `pkt-empty-docs-${crypto.randomUUID()}`);
        const sessionId = await insertSession(db, workspaceId);
        const loopId = await insertLoop(db, sessionId, 1, "go");
        const engine = new Engine({ db, schemes: new SchemeRegistry(), mimetypes: DEFAULT_MIMETYPES });
        const provider = new Mock({ contextWindow: 100000, responses: [{ assistant: { content: "", reasoning: null, ops: [completeStmt()] } }] });
        await engine.runTurn({ provider, workspaceId, sessionId, loopId, messages: [{ role: "system", content: "SD" }, { role: "user", content: "go" }] });

        const rows = await db.test_log_entries_by_loop.all<{ op: string; origin: string; scheme: string | null; pathname: string }>({ loop_id: loopId });
        assert.equal(rows.some((row) => row.op === "find" && row.scheme === "plurnk" && row.pathname === "/*.md"), false,
            "the reference survey that would select nothing is left out");
        assert.ok(rows.some((row) => row.origin === "model" && row.op === "done"), "and the model's turn still runs and completes");
    } finally {
        await db.close();
        if (prev === undefined) delete process.env.PLURNK_SERVICE_FILES_ITEMS; else process.env.PLURNK_SERVICE_FILES_ITEMS = prev;
    }
});

test("{§operator-config-precedence}: the provider packet excludes personal XDG policy", async (t) => {
    const priorPolicy = process.env.PLURNK_SERVICE_POLICY;
    const priorConfig = process.env.XDG_CONFIG_HOME;
    const dir = await mkdtemp(join(tmpdir(), "plurnk-gate-policy-"));
    t.after(async () => {
        if (priorPolicy === undefined) delete process.env.PLURNK_SERVICE_POLICY; else process.env.PLURNK_SERVICE_POLICY = priorPolicy;
        if (priorConfig === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = priorConfig;
        await rm(dir, { recursive: true, force: true });
    });
    await mkdir(join(dir, "plurnk"));
    const personal = "# Personal rules\nDOGFOOD_ONLY_SENTINEL";
    const path = join(dir, "plurnk", "AGENTS.md");
    await writeFile(path, personal);
    process.env.XDG_CONFIG_HOME = dir;
    delete process.env.PLURNK_SERVICE_POLICY;
    const profile = parseEnv(await readFile(new URL("../../.env.test", import.meta.url), "utf8"));
    if (profile.PLURNK_SERVICE_POLICY !== undefined) process.env.PLURNK_SERVICE_POLICY = profile.PLURNK_SERVICE_POLICY;
    const db = await openMigrated();
    t.after(() => db.close());
    const workspaceId = await insertWorkspace(db, `pkt-gate-policy-${crypto.randomUUID()}`);
    const sessionId = await insertSession(db, workspaceId);
    const loopId = await insertLoop(db, sessionId, 1, "go");
    const engine = new Engine({ db, schemes: new SchemeRegistry(), mimetypes: DEFAULT_MIMETYPES });
    const provider = new Mock({ contextWindow: 100000, responses: [{ assistant: { content: "", reasoning: null, ops: [completeStmt()] } }] });
    const result = await engine.runTurn({ provider, workspaceId, sessionId, loopId, messages: [{ role: "system", content: "fixture language" }, { role: "user", content: "go" }] });
    const packet = await getPacket(db, result.turnId);
    assert.ok(provider.received.length > 0, "the real packet reaches the provider");
    const system = provider.received.flat().filter(({ role }) => role === "system").map((message) => chatMessageText(message)).join("\n");
    assert.match(system, /fixture language/);
    assert.doesNotMatch(system, /DOGFOOD_ONLY_SENTINEL/);
    assert.equal(packet.sections.find(({ name }) => name === "system-policy")?.content, "", "the policy slot contributes no content");
    assert.equal(await readFile(path, "utf8"), personal, "daily-driving policy remains untouched");
});

test("{§session-initialization-entry} {§packet-assembly} assembled packet: PLURNK_SERVICE_POLICY populates system-policy and materializes plurnk:///AGENTS.md without a Turn 0 READ", async () => {
    const priorPolicy = process.env.PLURNK_SERVICE_POLICY;
    const dir = await mkdtemp(join(tmpdir(), "plurnk-policy-"));
    const db = await openMigrated();
    try {
        const sysPath = join(dir, "system-AGENTS.md");
        await writeFile(sysPath, "# House rules\nNEVER guess a file path.");
        process.env.PLURNK_SERVICE_POLICY = sysPath;

        const workspaceId = await insertWorkspace(db, `pkt-policy-${crypto.randomUUID()}`);
        const sessionId = await insertSession(db, workspaceId);
        const loopId = await insertLoop(db, sessionId, 1, "go");
        const engine = new Engine({ db, schemes: new SchemeRegistry(), mimetypes: DEFAULT_MIMETYPES });
        await LoopDocs.materialize(engine, db, workspaceId);
        const provider = new Mock({ contextWindow: 100000, responses: [{ assistant: { content: "", reasoning: null, ops: [completeStmt()] } }] });
        const result = await engine.runTurn({ provider, workspaceId, sessionId, loopId, messages: [{ role: "system", content: "SD" }, { role: "user", content: "go" }] });
        const packet = await getPacket(db, result.turnId);

        assert.equal(packetSection(packet, "system-policy"), "# House rules\nNEVER guess a file path.", "system-policy carries the authored global policy");
        const log = packetSection(packet, "log");
        assert.doesNotMatch(log, /^### log:\/\/\/\S+\/read \(plurnk:\/\/\/AGENTS\.md\) · \d+$/m, "Turn 0 does not foist a READ of plurnk:///AGENTS.md");
    } finally {
        await db.close();
        if (priorPolicy === undefined) delete process.env.PLURNK_SERVICE_POLICY; else process.env.PLURNK_SERVICE_POLICY = priorPolicy;
        await rm(dir, { recursive: true, force: true });
    }
});

test("{§packet-inject} {§host-path-layout} unset PLURNK_SERVICE_POLICY composes $XDG_CONFIG_HOME/agents/AGENTS(.local)?.md, ~/.agents/AGENTS(.local)?.md, and $XDG_CONFIG_HOME/plurnk/AGENTS(.local)?.md into system-policy and plurnk:///AGENTS(.local).md", async (t) => {
    const priorPolicy = process.env.PLURNK_SERVICE_POLICY;
    const dir = await mkdtemp(join(tmpdir(), "plurnk-policy-cascade-"));
    const db = await openMigrated();
    t.after(async () => {
        await db.close();
        if (priorPolicy === undefined) delete process.env.PLURNK_SERVICE_POLICY; else process.env.PLURNK_SERVICE_POLICY = priorPolicy;
        await rm(dir, { recursive: true, force: true });
    });
    const hostPaths = new HostPaths({
        home: join(dir, "home"),
        env: { XDG_CONFIG_HOME: join(dir, "config") },
    });
    await mkdir(hostPaths.xdgAgentsDir, { recursive: true });
    await mkdir(hostPaths.globalAgentsDir, { recursive: true });
    await mkdir(hostPaths.configDir, { recursive: true });
    await writeFile(hostPaths.xdgPolicyFile, "# XDG global rules");
    await writeFile(hostPaths.xdgLocalPolicyFile, "# XDG local rules");
    await writeFile(hostPaths.globalPolicyFile, "# Home global rules");
    await writeFile(hostPaths.globalLocalPolicyFile, "# Home local rules");
    await writeFile(hostPaths.policyFile, "# Plurnk rules");
    await writeFile(hostPaths.localPolicyFile, "# Plurnk local rules");
    delete process.env.PLURNK_SERVICE_POLICY;

    const workspaceId = await insertWorkspace(db, `pkt-policy-cascade-${crypto.randomUUID()}`);
    const sessionId = await insertSession(db, workspaceId);
    const loopId = await insertLoop(db, sessionId, 1, "go");
    const engine = new Engine({ db, schemes: new SchemeRegistry(), mimetypes: DEFAULT_MIMETYPES, hostPaths });
    await LoopDocs.materialize(engine, db, workspaceId);
    const provider = new Mock({ contextWindow: 100000, responses: [{ assistant: { content: "", reasoning: null, ops: [completeStmt()] } }] });
    const result = await engine.runTurn({ provider, workspaceId, sessionId, loopId, messages: [{ role: "system", content: "SD" }, { role: "user", content: "go" }] });
    const packet = await getPacket(db, result.turnId);
    assert.equal(
        packetSection(packet, "system-policy"),
        "# XDG global rules\n\n# Home global rules\n\n# Plurnk rules\n\n# XDG local rules\n\n# Home local rules\n\n# Plurnk local rules",
    );
    const log = packetSection(packet, "log");
    assert.doesNotMatch(log, /READ \(plurnk:\/\/\/AGENTS/);
});

test("{§child-orientation} the live things a session holds — child sessions — surface as terse pointers in the status clump", async () => {
    const db = await openMigrated();
    try {
        const workspaceId = await insertWorkspace(db, `child-orient-${crypto.randomUUID()}`);
        const sessionId = await insertSession(db, workspaceId);
        const loopId = await insertLoop(db, sessionId, 1, "go");
        // A live child session this session holds (parent_session_id = sessionId; insertLoop's default status 102 = live).
        const child = await insertSession(db, workspaceId, sessionId, "session-x");
        await insertLoop(db, child, 1, "working");

        const engine = new Engine({ db, schemes: new SchemeRegistry(), mimetypes: DEFAULT_MIMETYPES });
        const provider = new Mock({ contextWindow: 100000, responses: [{ assistant: { content: "", reasoning: null, ops: [completeStmt()] } }] });
        const result = await engine.runTurn({ provider, workspaceId, sessionId, loopId, messages: [{ role: "system", content: "SD" }, { role: "user", content: "go" }] });
        const packet = await getPacket(db, result.turnId);

        // The live child surfaces as a terse status+path pointer under `sessions` — orienting state, not advice.
        assert.match(packetSection(packet, "work"), /^\{"sessions":\[\{"status":102,"path":"session:\/\/session-x"\}\],\n"streams":\[\],\n"messages":\[\{"path":"message:\/\/[^/]+\/[0-9a-zA-Z]{2,}","origin":"user"\}\]\}$/, "the live child session is a status+path pointer the model READs/KILLs itself");
        const usr = packet.sections.filter((x) => x.slot === "user").map((x) => x.name);
        assert.ok(usr.includes("work"), "{§child-orientation}: open work rides the status clump");
    } finally { await db.close(); }
});

test("{§child-orientation} no live children, streams, or messages → Open Work states every list as empty", async () => {
    const db = await openMigrated();
    try {
        const workspaceId = await insertWorkspace(db, `child-orient-empty-${crypto.randomUUID()}`);
        const sessionId = await insertSession(db, workspaceId);
        const loopId = await insertLoop(db, sessionId, 1, "");
        const engine = new Engine({ db, schemes: new SchemeRegistry(), mimetypes: DEFAULT_MIMETYPES });
        const provider = new Mock({ contextWindow: 100000, responses: [{ assistant: { content: "", reasoning: null, ops: [noteStmt("ok")] } }] });
        const result = await engine.runTurn({ provider, workspaceId, sessionId, loopId, messages: [{ role: "system", content: "SD" }] });
        // {§child-orientation} — Open Work states emptiness as `[]` for every list: the model
        // decides wait-or-complete on them, so it never infers "none" from a missing heading.
        const packet = await getPacket(db, result.turnId);
        assert.equal(packetSection(packet, "work"), '{"sessions":[],\n"streams":[],\n"messages":[]}', "no live children, no open streams, no open or sent messages → all three lists state []");
    } finally { await db.close(); }
});

test("{§packet} assembled packet: definition preserves Markdown tables and whitespace verbatim", async () => {
    const db = await openMigrated();
    try {
        const workspaceId = await insertWorkspace(db, `pkt-definition-${crypto.randomUUID()}`);
        const sessionId = await insertSession(db, workspaceId);
        const loopId = await insertLoop(db, sessionId, 1, "go");
        const engine = new Engine({ db, schemes: new SchemeRegistry(), mimetypes: DEFAULT_MIMETYPES });
        const provider = new Mock({ contextWindow: 100000, responses: [{ assistant: { content: "", reasoning: null, ops: [completeStmt()] } }] });
        const definition = [
            "# Definition",
            "",
            "| OP     | purpose                 |",
            "|:-------|------------------------:|",
            "| FIND   | list matching paths     |",
            "| `A \\| B` | preserve escaped pipes |",
            "| ------- | data dashes stay intact  |",
            "",
            "```text",
            "| fenced   | content   |",
            "```",
            "",
            "Prose  spacing remains exact.",
        ].join("\n");

        const result = await engine.runTurn({ provider, workspaceId, sessionId, loopId, messages: [{ role: "system", content: definition }, { role: "user", content: "go" }] });
        const packet = await getPacket(db, result.turnId);

        assert.equal(packetSection(packet, "definition"), definition, "the stored model-facing definition is preserved verbatim");
        assert.equal(packet.sections.find((section) => section.name === "definition")?.weight, contentWeight(definition), "definition render-weight measures the verbatim definition");
    } finally { await db.close(); }
});

test("{§packet}: canonical operation examples survive packet projection", async () => {
    const db = await openMigrated();
    try {
        const workspaceId = await insertWorkspace(db, `pkt-definition-grammar-${crypto.randomUUID()}`);
        const sessionId = await insertSession(db, workspaceId);
        const loopId = await insertLoop(db, sessionId, 1, "go");
        const engine = new Engine({ db, schemes: new SchemeRegistry(), mimetypes: DEFAULT_MIMETYPES });
        const provider = new Mock({ contextWindow: 100000, responses: [{ assistant: { content: "", reasoning: null, ops: [completeStmt()] } }] });
        const definition = await readFile(Paths.instructionsSystem, "utf8");

        const result = await engine.runTurn({ provider, workspaceId, sessionId, loopId, messages: [{ role: "system", content: definition }, { role: "user", content: "go" }] });
        const projected = packetSection(await getPacket(db, result.turnId), "definition");
        assert.ok(definition.trim().length > 0, "canonical definition is non-empty");
        assert.equal(projected, definition, "packet projection preserves the canonical definition verbatim");
    } finally { await db.close(); }
});

test("{§tools-resource-materialization}: the assembled packet retains the definition without a second resource catalog", async () => {
    const db = await openMigrated();
    try {
        const workspaceId = await insertWorkspace(db, `pkt-shape-${crypto.randomUUID()}`);
        const sessionId = await insertSession(db, workspaceId);
        const loopId = await insertLoop(db, sessionId, 1, "go");
        const engine = new Engine({ db, schemes: new SchemeRegistry(), mimetypes: DEFAULT_MIMETYPES });
        const provider = new Mock({ contextWindow: 100000, responses: [{ assistant: { content: "", reasoning: null, ops: [completeStmt()] } }] });
        const result = await engine.runTurn({ provider, workspaceId, sessionId, loopId, messages: [{ role: "system", content: "SD" }, { role: "user", content: "go" }] });
        const packet = await getPacket(db, result.turnId);

        // The grammar (plurnk.md) must reach the model — a dropped definition section is a dead packet.
        assert.ok(packetSection(packet, "definition").length > 0, "the definition (grammar) section carries content");
        assert.deepEqual(packet.sections.filter(({ slot }) => slot === "system").map(({ name }) => name), ["definition", "system-policy"]);
    } finally { await db.close(); }
});
});

describe("packet-extension", () => {
test("{§emission-history} extension packet control: a scheme adds, removes, and reorders packet sections", async () => {
    const db = await openMigrated();
    try {
        const workspaceId = await insertWorkspace(db, `pkt-extension-${crypto.randomUUID()}`);
        const sessionId = await insertSession(db, workspaceId);
        const loopId = await insertLoop(db, sessionId, 1, "p");
        const schemes = new SchemeRegistry();
        const inspected: PacketSectionDraft[][] = [];
        // A third-party extension: prepend its own section, drop the kernel's budget.
        schemes.register("demo", {
            manifest: {
                name: "demo",
                channels: {},
                defaultChannel: "",
                category: "control",
                writableBy: [],
                volatile: false,
                modelVisible: false,
            },
            transformSections(sections: PacketSectionDraft[]): PacketSectionDraft[] {
                inspected.push(structuredClone(sections));
                return [
                    { name: "demo", slot: "user", header: "Demo Extension", content: "hello from the extension" },
                    ...sections.filter((s) => s.name !== "budget"),
                ];
            },
        });
        const engine = new Engine({ db, schemes });
        // {§emission-history}: the transform receives each turn's operations before their results.
        const programs = [
            `plurnk.edit({"path":"workspace:///memo.md","text":"Kept whole."})\n\nplurnk.note({"text":"Wrote the memo."})`,
            `plurnk.read({"path":"workspace:///memo.md"})\n\nplurnk.note({"text":"Read it back."})`,
            "plurnk.done({\"text\":\"Done.\"})",
        ];
        const provider = new Mock({ contextWindow: 100000, responses: programs.map((content) => mcpMockTurn(content)) });
        const result = await engine.runTurn({ provider, workspaceId, sessionId, loopId, messages: [{ role: "system", content: "SD" }, { role: "user", content: "go" }] });
        const packet = JSON.parse((await db.test_get_packet.get<{ packet: string }>({ id: result.turnId }))!.packet);

        // ADD: the extension's section is in the packet, carrying its content.
        assert.equal(packetSection(packet, "demo"), "hello from the extension");
        const demo = (packet.sections as StoredPacketSection[]).find((section) => section.name === "demo");
        assert.ok(demo !== undefined);
        assert.equal(demo.weight, contentWeight(PacketWire.renderSection(demo)), "core assigns the durable render-weight");
        // REMOVE: the kernel's budget section is gone.
        assert.equal(packetSection(packet, "budget"), "");
        // REORDER: the extension's section leads the user slot.
        const userOrder = (packet.sections as Array<{ name: string; slot: string }>).filter((s) => s.slot === "user").map((s) => s.name);
        assert.equal(userOrder[0], "demo", "extension section leads the user slot");
        assert.ok(!userOrder.includes("budget"), "budget removed from the user slot");
        for (let turn = 0; turn < 2; turn++) await engine.runTurn({ provider, workspaceId, sessionId, loopId, messages: [] });
        const chronological = inspected.find((sections) => sections.filter(({ slot }) => slot === "assistant").length === 2);
        assert.ok(chronological, "the transform receives the complete interpolated history");
        const serializeTurn = (turnSeq: number, dsl: string) =>
            parseDsl(dsl).map((stmt, ordinal) => {
                const payload = PlurnkParser.toMcpCall(stmt);
                return JSON.stringify({
                    id: `call_1_${turnSeq}_${ordinal}`,
                    name: "mcp",
                    arguments: {
                        server: payload.server,
                        tool: payload.tool,
                        aside: payload.aside,
                        arguments: payload.arguments,
                    },
                });
            }).join("\n\n");
        const expected = [serializeTurn(2, programs[0]), serializeTurn(3, programs[1])];
        assert.deepEqual(chronological.filter(({ slot }) => slot === "assistant").map(({ content }) => content), expected);
        for (const [index, section] of chronological.entries()) {
            if (section.slot !== "assistant") continue;
            const receipt: PacketSectionDraft = chronological[index + 1];
            assert.equal(receipt.slot, "user");
            assert.match(receipt.content, /^### log:\/\/\/\d+\/\d+\/\d+\/(?:edit|read) \(\S+\) · \d+/u, "every turn is followed by its receipts, each naming its operand");
        }
        assert.equal(provider.received.length, 3);
        const last = provider.received[2];
        assert.deepEqual(last.filter(({ role }) => role === "assistant").map(chatMessageText), expected);
        assert.match(chatMessageText(last[3]), /^### log:\/\/\/1\/2\/\d+\/edit/u, "transformed packets retain the chronological result boundary");
        assert.doesNotMatch(last.map(chatMessageText).join("\n"), /## Log Curation\n/u, "the transform still removes the requested section");
    } finally { await db.close(); }
});

test("{§packet-assembly} extension packet control: duplicate section names fail at the owning scheme boundary", async () => {
    const schemes = new SchemeRegistry();
    schemes.register("broken", {
        manifest: {
            name: "broken",
            channels: {},
            defaultChannel: "",
            category: "control",
            writableBy: [],
            volatile: false,
            modelVisible: false,
        },
        transformSections(): PacketSectionDraft[] {
            return [
                { name: "duplicate", slot: "user", header: null, content: "first" },
                { name: "duplicate", slot: "user", header: null, content: "second" },
            ];
        },
    });

    await assert.rejects(
        schemes.transformSections([]),
        /scheme 'broken' transformSections result has duplicate section name 'duplicate'/,
    );
});
});

describe("packet-items", () => {
const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");
const RECORDS = ["### log:///1/1/1/find\n{\"status\":200}\n1:[]", "### log:///1/1/2/read\n{\"status\":200}\n1:alpha\n2:beta"];
const packet = (records: readonly string[], prompt: string): DurablePacket => ({
    weight: 7,
    sections: [
        { name: "definition", slot: "system", header: null, content: "# Plurnk", weight: 2 },
        { name: "log", slot: "user", header: "Log", content: records.join("\n\n"), weight: 4, items: records },
        { name: "work", slot: "user", header: "Open Work", content: prompt, weight: 1 },
    ],
    attributions: ["session://a"],
});

test("{§packet}: a turn stores only the items the previous turn did not, and reads back exactly", async () => {
    const db = await openMigrated();
    try {
        const workspaceId = await insertWorkspace(db, `packet-items-${crypto.randomUUID()}`);
        const sessionId = await insertSession(db, workspaceId);
        const loopId = await insertLoop(db, sessionId, 1, "go");
        const first = packet(RECORDS.slice(0, 1), "[{\"path\":\"log:///1/1/1/send\"}]");
        const second = packet(RECORDS, "[{\"path\":\"log:///1/1/1/send\"}]");
        const firstId = await insertPacketTurn(db, loopId, 1, first, 102);
        const before = (await db.test_packet_item_count.get<{ n: number }>({}))!.n;
        assert.equal(before, 3, "turn 1: definition, one log record, prompt");
        const secondId = await insertPacketTurn(db, loopId, 2, second, 200);
        const after = (await db.test_packet_item_count.get<{ n: number }>({}))!.n;
        assert.equal(after - before, 1, "turn 2 added exactly its new log record; every other block was already stored");

        const items = await db.test_turn_items.all<{ section: number; position: number; item_hash: string; text: string }>({ turn_id: secondId });
        assert.deepEqual(items.map(({ section, position, text }) => ({ section, position, text })), [
            { section: 0, position: 0, text: "# Plurnk" },
            { section: 1, position: 0, text: RECORDS[0] },
            { section: 1, position: 1, text: RECORDS[1] },
            { section: 2, position: 0, text: "[{\"path\":\"log:///1/1/1/send\"}]" },
        ]);
        assert.ok(items.every(({ item_hash, text }) => item_hash === sha256(text)), "an item's address is the SHA-256 of its text");

        for (const [id, expected] of [[firstId, first], [secondId, second]] as const) {
            const row = await db.test_get_packet.get<{ packet: string }>({ id });
            const parsed = StoredPacket.parse(row!.packet, `turn ${id}`);
            assert.deepEqual(parsed, { ...expected, sections: expected.sections.map(({ items: _items, ...section }) => section) }, "the assembled packet is the stored packet, sections included, without the items key");
        }
        const bag = await db.test_bag_of_turn.get<{ packet: string }>({ id: secondId });
        assert.equal(JSON.parse(bag!.packet).sections, undefined, "the bag in turns.packet carries no sections");
    } finally { await db.close(); }
});

test("{§packet}: the write view refuses a turn that is not an open model inference turn", async () => {
    const db = await openMigrated();
    try {
        const workspaceId = await insertWorkspace(db, `packet-items-refuse-${crypto.randomUUID()}`);
        const sessionId = await insertSession(db, workspaceId);
        const loopId = await insertLoop(db, sessionId, 1, "go");
        const done = await insertPacketTurn(db, loopId, 1, packet(RECORDS, "[]"), 200);
        await assert.rejects(
            () => Turn.recordInference(db, done, { packet: StoredPacket.stringify(packet([], "[]")), sections: StoredPacket.sections(packet([], "[]")), usageCurationBudget: null, finishReason: null, model: "m", meta: "{}" }),
            /turn is not an open model inference turn/,
        );
    } finally { await db.close(); }
});

test("{§packet}: items nothing references are collected; shared items survive", async () => {
    const db = await openMigrated();
    try {
        const workspaceId = await insertWorkspace(db, `packet-items-collect-${crypto.randomUUID()}`);
        const keeper = await insertSession(db, workspaceId, null, "keeper");
        const leaver = await insertSession(db, workspaceId, null, "leaver");
        await insertPacketTurn(db, await insertLoop(db, keeper, 1, "k"), 1, packet(RECORDS.slice(0, 1), "[\"k\"]"), 200);
        await insertPacketTurn(db, await insertLoop(db, leaver, 1, "l"), 1, packet(RECORDS, "[\"l\"]"), 200);
        assert.equal((await db.test_packet_item_count.get<{ n: number }>({}))!.n, 5, "definition + two records + two prompts");
        await db.test_delete_session.run({ id: leaver });
        assert.equal((await db.test_packet_item_count.get<{ n: number }>({}))!.n, 5, "deletion cascades the composition, not the items");
        await db.retention_collect_contents.run({});
        assert.equal((await db.test_packet_item_count.get<{ n: number }>({}))!.n, 3, "the leaver's own record and prompt are collected; the shared definition and record stay");
    } finally { await db.close(); }
});
});

describe("workspace-prompts", () => {
const send = () => makeMockResponse("await plurnk.done({\"text\":\"ok\"});", 50);
const addressed = (thread: string, id: string) => {
    const address = `acp://operator/threads/${thread}/messages/${id}`;
    return { source: address, messageAddress: address };
};

test("{§methods-workspace-create}: workspace prompts are newest-first and limit-capped", async () => {
    const mock = new Mock({ contextWindow: 8192, responses: [send(), send()] });
    await withDaemon(mock, async (_db, _daemon, addr) => {
        const ws = await connect(addr);
        try {
            await rpcCall(ws, 1, "workspace.create", { name: "prompts-hist" });
            await runLoopToTerminal(ws, 2, { prompt: "first prompt", ...addressed("prompts-hist", "1") });
            await runLoopToTerminal(ws, 3, { prompt: "second prompt", ...addressed("prompts-hist", "2") });

            // Defaults to the attached workspace; newest-first.
            const all = await rpcCall(ws, 4, "workspace.prompts", {});
            assert.deepEqual(
                (all.result as { prompts: string[] }).prompts,
                ["second prompt", "first prompt"],
                "newest-first over the attached workspace's user prompts (no archaeology)",
            );

            // limit caps to the newest N.
            const capped = await rpcCall(ws, 5, "workspace.prompts", { limit: 1 });
            assert.deepEqual((capped.result as { prompts: string[] }).prompts, ["second prompt"], "limit caps to the newest N");

            // Malformed limit fails hard — no silent default.
            const bad = await rpcCall(ws, 6, "workspace.prompts", { limit: 0 });
            const problem = rpcProblem(bad);
            assert.equal(problem.type, "https://problems.plurnk.xyz/daemon/input/limit-invalid");
            assert.equal(problem.value, 0);
            assert.equal(problem.recovery, undefined); // {§operation-results}

            // A malformed sessionId fails the same way.
            const badSession = rpcProblem(await rpcCall(ws, 7, "workspace.prompts", { sessionId: 0 }));
            assert.equal(badSession.type, "https://problems.plurnk.xyz/daemon/input/identifier-invalid");
            assert.equal(badSession.field, "sessionId");
        } finally { ws.close(); }
    });
});

test("{§methods-workspace-create}: a client prompt at a forked model session is that session's history, not the crack", async () => {
    const mock = new Mock({ contextWindow: 8192, responses: [send(), send(), send()] });
    await withDaemon(mock, async (_db, daemon, addr) => {
        const ws = await connect(addr);
        try {
            const created = await rpcCall(ws, 1, "workspace.create", { name: "prompts-fork" });
            const workspaceId = (created.result as { id: number }).id;
            const mainSession = await namedModelSession(daemon, workspaceId, "main");
            await runLoopToTerminal(ws, 2, { prompt: "typed at main", sessionId: mainSession, ...addressed("main", "1") });

            // Term's /session + /attach flow: a fork of the thread's session, bound by name, seeded by a human.
            const research = await daemon.forkSession({ workspaceId, sessionId: mainSession, name: "research" });
            await runLoopToTerminal(ws, 3, { prompt: "typed at the research fork", sessionId: research.sessionId, ...addressed("research", "1") });
            await runLoopToTerminal(ws, 4, { prompt: "typed at the research fork again", sessionId: research.sessionId, ...addressed("research", "2") });

            const scopedToFork = await rpcCall(ws, 5, "workspace.prompts", { sessionId: research.sessionId });
            assert.deepEqual(
                (scopedToFork.result as { prompts: string[] }).prompts,
                ["typed at the research fork again", "typed at the research fork"],
                "the forked session's own human prompts are its history, newest-first",
            );
            const scopedToMain = await rpcCall(ws, 6, "workspace.prompts", { sessionId: mainSession });
            assert.deepEqual(
                (scopedToMain.result as { prompts: string[] }).prompts,
                ["typed at main"],
                "the forked session's parent keeps its own history, without the fork's prompts",
            );
            const unscoped = await rpcCall(ws, 7, "workspace.prompts", {});
            assert.deepEqual(
                (unscoped.result as { prompts: string[] }).prompts,
                ["typed at the research fork again", "typed at the research fork", "typed at main"],
                "an omitted sessionId lists every model session's client-addressed seeds",
            );
        } finally { ws.close(); }
    });
});

test("{§methods-workspace-create}: a seed nobody addressed — a session-issued task — is never history", async () => {
    const mock = new Mock({ contextWindow: 8192, responses: [send(), send()] });
    await withDaemon(mock, async (db, daemon, addr) => {
        const ws = await connect(addr);
        try {
            const created = await rpcCall(ws, 1, "workspace.create", { name: "prompts-authorship" });
            const workspaceId = (created.result as { id: number }).id;
            const sessionId = await namedModelSession(daemon, workspaceId, "main");
            await runLoopToTerminal(ws, 2, { prompt: "a human asked this", sessionId, ...addressed("main", "1") });
            // A session-issued seed carries the issuing session as its source and no message address
            // ({§message-arrival}); the seam admits the same shape.
            const task = await runLoopToTerminal(ws, 3, { prompt: "a session delegated this", sessionId, source: "session://exampleSessionName" });
            const seed = await db.test_loop_seed_message.get<{ address: string | null; source: string | null }>({ loop_id: task.loopId });
            assert.deepEqual(seed, { address: null, source: "session://exampleSessionName" }, "the fixture wrote an unaddressed, session-sourced seed");

            const history = await rpcCall(ws, 4, "workspace.prompts", { sessionId });
            assert.deepEqual((history.result as { prompts: string[] }).prompts, ["a human asked this"], "the delegated task is not in the session's history");
        } finally { ws.close(); }
    });
});

test("{§packet-assembly} {§emission-history}: multi-turn PacketBuilder flushes emission rows after pre-emission logs so userCachePrefixes preserve cached blocks byte-for-byte across turns", async (t) => {
    class PrefixCaptureMock extends Mock {
        readonly captured: ProviderGenerateArgs[] = [];
        override async generate(args: ProviderGenerateArgs) {
            this.captured.push(args);
            return super.generate(args);
        }
    }
    const db = await openMigrated();
    t.after(() => db.close());
    const workspaceId = await insertWorkspace(db, "cache-prefix-continuity");
    const sessionId = await insertSession(db, workspaceId, null, "writer");
    const loopId = await insertLoop(db, sessionId, 1, "Write, inspect, and finish.");
    const provider = new PrefixCaptureMock({
        contextWindow: 100000,
        responses: [
            mcpMockTurn("plurnk.edit({\"path\":\"workspace:///memo.md\",\"text\":\"Cached durable body.\"})"),
            mcpMockTurn("plurnk.read({\"path\":\"workspace:///memo.md\"})"),
            mcpMockTurn("await plurnk.done({\"text\":\"Done.\"});"),
        ],
    });
    const engine = new Engine({ db, schemes: new SchemeRegistry() });
    await engine.runTurn({ workspaceId, sessionId, loopId, provider, messages: [] });
    await engine.injectIntoLoop(loopId, "Now read it back.");
    await engine.runTurn({ workspaceId, sessionId, loopId, provider, messages: [] });
    await engine.injectIntoLoop(loopId, "Now conclude.");
    await engine.runTurn({ workspaceId, sessionId, loopId, provider, messages: [] });
    assert.equal(provider.captured.length, 3);
    const [t1, t2, t3] = provider.captured;

    // Turn 1: messages = [system, user]; user[1] splits durable log D_1 from status clump.
    const p1 = t1.userCachePrefixes?.[1];
    assert.ok(p1?.kind === "chars" && p1.length > 0);
    const d1FromTurn1 = chatMessageText(t1.messages[1]).slice(0, p1.length);
    assert.match(chatMessageText(t1.messages[1]).slice(p1.length), /^\n\n## Log Curation\n/u);

    // Turn 2: messages = [system, user(D_1), assistant, tool, user(D_2 + Status_2)].
    const p2Hist1 = t2.userCachePrefixes?.[1];
    const p2Final = t2.userCachePrefixes?.[4];
    assert.ok(p2Hist1?.kind === "chars" && p2Final?.kind === "chars" && p2Final.length > 0);
    assert.equal(chatMessageText(t2.messages[1]), d1FromTurn1, "Turn 2 historical user[1] equals Turn 1 cached D_1 byte-for-byte with zero trailing emission stub (#1480)");
    assert.equal(p2Hist1.length, d1FromTurn1.length);
    const d2FromTurn2 = chatMessageText(t2.messages[4]).slice(0, p2Final.length);

    // Turn 3: messages = [system, user(D_1), assistant, tool, user(D_2), assistant, tool, user(D_3 + Status_3)].
    const p3Hist1 = t3.userCachePrefixes?.[1];
    const p3Hist2 = t3.userCachePrefixes?.[4];
    const p3Final = t3.userCachePrefixes?.[7];
    assert.ok(p3Hist1?.kind === "chars" && p3Hist2?.kind === "chars" && p3Final?.kind === "chars" && p3Final.length > 0);
    assert.equal(chatMessageText(t3.messages[1]), d1FromTurn1, "Turn 3 historical user[1] still equals Turn 1 cached D_1 byte-for-byte");
    assert.equal(chatMessageText(t3.messages[4]), d2FromTurn2, "Turn 3 historical user[4] equals Turn 2 cached D_2 byte-for-byte");
});

test("{§emission-history} {§tokenomics}: Engine replays persisted provider thoughtSignature and thinking blocks without charging Log Curation", async (t) => {
    const db = await openMigrated();
    t.after(() => db.close());
    const workspaceId = await insertWorkspace(db, "sig-replay");
    const sessionId = await insertSession(db, workspaceId, null, "writer");
    const loopId = await insertLoop(db, sessionId, 1, "Inspect and finish.");
    const sig = Buffer.from("provider-encrypted-thought-signature-blob".repeat(400)).toString("base64");
    const turn1CallArgs = { server: "plurnk", tool: "note", arguments: { text: "Checked state." } };
    const provider = new Mock({
        contextWindow: 100000,
        responses: [
            {
                assistant: {
                    content: "",
                    reasoning: "Deliberating over numbers.py.",
                    toolCalls: [
                        { index: 0, id: "g_0", type: "function", name: "mcp", arguments: JSON.stringify(turn1CallArgs), thoughtSignature: sig },
                    ],
                },
                assistantRaw: {
                    content: "",
                    wire: {
                        replay: {
                            api: "google-generative-ai",
                            provider: "google",
                            model: "gemini-4-hydrogen",
                            thinking: [{ thinking: "Deliberating over numbers.py." }],
                        },
                        toolCalls: [
                            { index: 0, id: "g_0", type: "function", name: "mcp", arguments: JSON.stringify(turn1CallArgs), thoughtSignature: sig },
                        ],
                    },
                },
            },
            mcpMockTurn("await plurnk.done({\"text\":\"Verified.\"});"),
        ],
    });
    const engine = new Engine({ db, schemes: new SchemeRegistry() });
    const result = await engine.runLoop({ workspaceId, sessionId, loopId, provider, messages: [], maxTurns: 3 });
    assert.equal(result.result.status, 200);
    assert.equal(provider.received.length, 2);
    const replayedAssistant = provider.received[1].find((m) => m.role === "assistant");
    assert.ok(replayedAssistant);
    assert.deepEqual(replayedAssistant.replay, {
        api: "google-generative-ai",
        provider: "google",
        model: "gemini-4-hydrogen",
        thinking: [{ thinking: "Deliberating over numbers.py." }],
    });
    assert.equal(replayedAssistant.toolCalls?.[0]?.thoughtSignature, sig);

    const builder = new PacketBuilder({ db, schemes: new SchemeRegistry(), executors: () => undefined });
    const packet = await builder.buildRequestPacket({ workspaceId, sessionId, loopId, currentTurnSeq: 4, provider, initialMessages: [], gitStatus: null });
    assert.ok(sig.length > 20000);
    assert.ok((packet.curationWeight ?? 0) < 4000, "20KB+ base64 thoughtSignature is excluded from curatable log weight");
    assert.equal(packet.weight, PacketWire.packetToWireMessages(packet).reduce((sum, { content }) => sum + contentWeight(content), 0));
});

test("{§emission-history} {§packet} {§content-store}: assistantReplay deduplicates to O(N) in contents, omits foreign replay on cross-provider switches, recovers signatures on round-trip return, and reclaims on packet retirement (#1806)", async (t) => {
    const db = await openMigrated();
    t.after(() => db.close());
    const workspaceId = await insertWorkspace(db, "sig-dedup-affinity");
    const sessionId = await insertSession(db, workspaceId, null, "writer");
    const loopId = await insertLoop(db, sessionId, 1, "Multi-turn cross-provider round-trip.");
    const sig1 = Buffer.from("gemini-turn1-thought-signature-".repeat(200)).toString("base64");
    const sig2 = Buffer.from("gemini-turn2-thought-signature-".repeat(200)).toString("base64");
    const geminiIdentity = {
        api: "google-generative-ai" as const,
        provider: "google",
        model: "gemini-3-pro",
    };
    const deepseekIdentity = {
        api: "openai-completions" as const,
        provider: "deepseek",
        model: "deepseek-reasoner",
    };
    const makeGeminiTurn = (text: string, sig: string) => {
        const callArgs = { server: "plurnk", tool: "note", aside: "step", arguments: { text } };
        return {
            assistant: {
                content: "",
                reasoning: `Thinking: ${text}`,
                toolCalls: [
                    { index: 0, id: "g_0", type: "function", name: "mcp", arguments: JSON.stringify(callArgs), thoughtSignature: sig },
                ],
            },
            assistantRaw: {
                content: "",
                wire: {
                    replay: {
                        ...geminiIdentity,
                        thinking: [{ thinking: `Thinking: ${text}` }],
                    },
                    toolCalls: [
                        { index: 0, id: "g_0", type: "function", name: "mcp", arguments: JSON.stringify(callArgs), thoughtSignature: sig },
                    ],
                },
            },
        };
    };

    const engine = new Engine({ db, schemes: new SchemeRegistry() });

    // Turn 1 (Gemini): emits sig1
    const geminiTurn1 = new Mock({
        contextWindow: 100_000,
        replayIdentity: geminiIdentity,
        responses: [makeGeminiTurn("step-1", sig1)],
    });
    await engine.runTurn({ workspaceId, sessionId, loopId, provider: geminiTurn1, messages: [] });

    // Turn 2 (Gemini): receives sig1, emits sig2
    await engine.injectIntoLoop(loopId, "Continue on Gemini.");
    const geminiTurn2 = new Mock({
        contextWindow: 100_000,
        replayIdentity: geminiIdentity,
        responses: [makeGeminiTurn("step-2", sig2)],
    });
    await engine.runTurn({ workspaceId, sessionId, loopId, provider: geminiTurn2, messages: [] });
    const t2Assistants = geminiTurn2.received[0].filter((m) => m.role === "assistant");
    assert.equal(t2Assistants.length, 1);
    assert.equal(t2Assistants[0].toolCalls?.[0]?.thoughtSignature, sig1);

    // Turn 3 (DeepSeek): foreign Gemini signatures MUST NOT be attached to DeepSeek's packet or stored in turn_assistant_replays!
    await engine.injectIntoLoop(loopId, "Switch to DeepSeek.");
    const deepseekTurn3 = new Mock({
        contextWindow: 100_000,
        replayIdentity: deepseekIdentity,
        responses: [mcpMockTurn('await plurnk.note({"text":"step-3-deepseek"});')],
    });
    await engine.runTurn({ workspaceId, sessionId, loopId, provider: deepseekTurn3, messages: [] });
    const t3Assistants = deepseekTurn3.received[0].filter((m) => m.role === "assistant");
    assert.equal(t3Assistants.length, 2, "both prior tool-call turns still replay structurally on DeepSeek");
    for (const msg of t3Assistants) {
        assert.equal(msg.replay, undefined, "foreign Gemini replay block omitted on DeepSeek");
        assert.equal(msg.toolCalls?.[0]?.thoughtSignature, undefined, "foreign Gemini thoughtSignature omitted on DeepSeek");
    }

    // Turn 4 (Return to Gemini!): recovers BOTH sig1 and sig2 from durable assistantRaw.wire!
    await engine.injectIntoLoop(loopId, "Switch back to Gemini and finish.");
    const geminiTurn4 = new Mock({
        contextWindow: 100_000,
        replayIdentity: geminiIdentity,
        responses: [mcpMockTurn('await plurnk.done({"text":"Round-trip complete."});')],
    });
    await engine.runTurn({ workspaceId, sessionId, loopId, provider: geminiTurn4, messages: [] });
    const t4Assistants = geminiTurn4.received[0].filter((m) => m.role === "assistant");
    assert.equal(t4Assistants.length, 3);
    assert.equal(t4Assistants[0].toolCalls?.[0]?.thoughtSignature, sig1, "Turn 1 Gemini signature recovered after DeepSeek turn");
    assert.equal(t4Assistants[1].toolCalls?.[0]?.thoughtSignature, sig2, "Turn 2 Gemini signature recovered after DeepSeek turn");
    assert.equal(t4Assistants[2].toolCalls?.[0]?.thoughtSignature, undefined, "Turn 3 DeepSeek turn has no Gemini signature");

    // Verify O(N) SQLite deduplication: zero inline $.assistantReplay in raw turns.packet,
    // 3 rows total in turn_assistant_replays (Turn 2 -> [sig1], Turn 3 -> [], Turn 4 -> [sig1, sig2]) backed by ONLY 2 distinct contents rows!
    const inlineCheck = await db.test_raw_turns_inline_replay_count.get<{ inline_count: number }>({ loop_id: loopId });
    assert.equal(inlineCheck?.inline_count, 0, "turns.packet stores zero inline assistantReplay JSON");
    const replayStats = await db.test_turn_assistant_replays_stats.get<{ row_count: number; distinct_contents: number }>({ loop_id: loopId });
    assert.deepEqual(
        { ...replayStats },
        { row_count: 3, distinct_contents: 2 },
        "Turn 2 and Turn 4 share sig1's content_id (2 distinct contents total, 0 rows on DeepSeek Turn 3)",
    );

    // Verify turn_packets view rehydrates Valid StoredPacket across all 4 model turns
    const viewPackets = await db.test_list_turns_in_loop.all<{ packet: string | null }>({ loop_id: loopId });
    const parsedPackets = viewPackets.filter((r) => r.packet !== null).map((r) => StoredPacket.parse(r.packet));
    assert.equal(parsedPackets.length, 4);
    assert.equal(parsedPackets[0]?.assistantReplay, undefined);
    assert.deepEqual(Object.keys(parsedPackets[1]?.assistantReplay ?? {}), ["emission-history/1/2/2"]);
    assert.equal(parsedPackets[2]?.assistantReplay, undefined, "DeepSeek turn packet carries zero foreign assistantReplay");
    assert.deepEqual(Object.keys(parsedPackets[3]?.assistantReplay ?? {}).toSorted(), [
        "emission-history/1/2/2",
        "emission-history/1/3/2",
    ]);

    // Retiring turn_sections clears turn_assistant_replays so retention_collect_contents reclaims the replay contents
    await db.retention_retire_packets.run({ keep_turns: 0, keep_ms: -1, now_ms: Date.now(), workspace_id: workspaceId });
    const afterRetire = await db.test_turn_assistant_replays_stats.get<{ row_count: number; distinct_contents: number }>({ loop_id: loopId });
    assert.equal(afterRetire?.row_count, 0, "turn_sections_retire_replay deletes turn_assistant_replays when sections retire");
});

test("{§child-orientation}: Open Work projects homogeneous inbound messages and deduplicated child + correspondent sessions", async (t) => {
    const db = await openMigrated();
    t.after(() => db.close());
    const workspaceId = await insertWorkspace(db, `open-work-homogeneity-${crypto.randomUUID()}`);
    const mainId = await insertSession(db, workspaceId, null, "main");
    const mainLoop = await insertLoop(db, mainId, 1, "Coordinate sessions.");
    await db.test_set_loop_status.run({ id: mainLoop, status: 102, terminal_result: null });
    const engine = new Engine({ db, schemes: new SchemeRegistry() });
    const provider = new Mock({ contextWindow: 100_000, responses: [] });
    const builder = new PacketBuilder({ db, schemes: new SchemeRegistry(), executors: () => undefined });
    const readWork = async (turnSeq: number) => {
        const packet = await builder.buildRequestPacket({
            workspaceId, sessionId: mainId, loopId: mainLoop, currentTurnSeq: turnSeq, provider, initialMessages: [], gitStatus: null,
        });
        return JSON.parse(packetSection(packet, "work")) as {
            sessions?: Array<{ path: string; status: number }>;
            streams?: Array<{ path: string }>;
            messages?: Array<{ path: string; source?: string }>;
        };
    };

    // Publish main's initial prompt first so it renders in Open Work.messages.
    await engine.runTurn({
        workspaceId, sessionId: mainId, loopId: mainLoop, messages: [],
        provider: new Mock({ contextWindow: 100_000, responses: [mcpMockTurn('await plurnk.note({"text":"Ready."});')] }),
    });

    // Cell A: live supervised child only (parked 202).
    const childId = await insertSession(db, workspaceId, mainId, "worker");
    const childLoop1 = await insertLoop(db, childId, 1, "Initial child task.");
    await db.test_set_loop_status.run({ id: childLoop1, status: 202, terminal_result: null });
    const cellA = await readWork(2);
    assert.deepEqual(cellA.sessions, [{ path: "session://worker", status: 202 }]);
    assert.deepEqual(cellA.messages, [{ path: "message://main/00", origin: "user" }]);

    // Cell B: live peer correspondent holding an unanswered outbound send from main, plus simultaneous inbound send from peer.
    const peerId = await insertSession(db, workspaceId, null, "peer");
    const peerLoop = await insertLoop(db, peerId, 1);
    await db.test_set_loop_status.run({ id: peerLoop, status: 102, terminal_result: null });
    await engine.injectIntoLoop(peerLoop, "Question for peer.", [], "session://main", {}, undefined, await sendingOperation(db, mainLoop));
    await engine.injectIntoLoop(mainLoop, "Question from peer.", [], "session://peer", {}, undefined, await sendingOperation(db, peerLoop));
    await engine.runTurn({
        workspaceId, sessionId: mainId, loopId: mainLoop, messages: [],
        provider: new Mock({ contextWindow: 100_000, responses: [mcpMockTurn('await plurnk.note({"text":"Observed peer arrival."});')] }),
    });

    // Cell C: unanswered follow-up send to the same supervised child on an active 102 loop deduplicates with status precedence 102 > 202.
    const childLoop2 = await insertLoop(db, childId, 2);
    await db.test_set_loop_status.run({ id: childLoop2, status: 102, terminal_result: null });
    await engine.injectIntoLoop(childLoop2, "Follow-up to worker.", [], "session://main", {}, undefined, await sendingOperation(db, mainLoop));

    const cellBC = await readWork(4);
    assert.deepEqual(cellBC.sessions, [
        { path: "session://peer", status: 102 },
        { path: "session://worker", status: 102 },
    ], "child and peer correspondent both appear in sessions, deduplicated with 102 > 202 precedence");
    assert.deepEqual(cellBC.messages, [
        { path: "message://main/00", origin: "user" },
        { path: "message://main/01", source: "session://peer" },
    ], "Open Work.messages holds strictly inbound obligations owed by main and excludes message://peer/* and message://worker/*");

    // Once peer completes main's outbound request while remaining live (102 via an unread find receipt), session://peer leaves main's Open Work.sessions.
    const peerMessages = await db.message_source_resources.all<{ path: string; body: string }>({
        workspace_id: workspaceId, scheme: "message", target: null,
    });
    const peerMsgPath = peerMessages.find(({ body }) => body === "Question for peer.")!.path;
    const peerTurn = await engine.runTurn({
        workspaceId, sessionId: peerId, loopId: peerLoop, messages: [],
        provider: new Mock({
            contextWindow: 100_000,
            responses: [mcpMockTurn(`await plurnk.done({"target":"${peerMsgPath}","text":"Answered."});\n\nawait plurnk.find({"path":"workspace:///*"});`)],
        }),
    });
    assert.equal(peerTurn.status, 102, "peer remains live at 102 observing its find receipt");
    const afterPeerReply = await readWork(5);
    assert.deepEqual(afterPeerReply.sessions, [{ path: "session://worker", status: 102 }], "completed peer correspondent leaves Open Work.sessions even while still running");
});
});

