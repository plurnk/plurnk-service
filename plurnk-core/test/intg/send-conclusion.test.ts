import assert from "node:assert/strict";
import test, { describe } from "node:test";
import Engine from "../../src/loop/Engine.ts";
import ChannelWrite from "../../src/schemes/ChannelWrite.ts";
import LoopLifecycle from "../../src/session/LoopLifecycle.ts";
import SchemeRegistry from "../../src/schemes/SchemeRegistry.ts";
import StrikeRail from "../../src/loop/StrikeRail.ts";
import Turn from "../../src/session/Turn.ts";
import ResourceState from "./resource-state.ts";
import { type Notice } from "@plurnk/plurnk-contracts";
import { parsePath, PlurnkParser } from "@plurnk/plurnk-parser";
import { Mock, type MockResponse } from "@plurnk/plurnk-providers";
import { DEFAULT_MIMETYPES } from "./_scheme.ts";
import { holdChild, insertLoop, insertSession, insertWorkspace, openMigrated, seedEntryWithChannel, sendingOperation, seedEnvelope } from "./_db.ts";
import { packetSection, lastReply, logEntries } from "./_packet.ts";
import { mcpMockTurn, mcpToolCalls, parseDsl } from "./_mock.ts";
import { statement } from "./reasoning-fixture.ts";
import { clientRead } from "./_client-read.ts";
import { completeStmt, doneStmt, failStmt, noteStmt, sendStmt, urlPath } from "./_dsl.ts";
import { connect, rpcCall, runLoopToTerminal, subscribeNotifications, withDaemon } from "./_rpc.ts";

describe("send-conclusion", () => {
const said = (dsl: string, reasoning: string | null = null, content?: string): MockResponse =>
    mcpMockTurn(dsl, { reasoning, ...(content === undefined ? {} : { content }) });
const proseOnly = (content: string, reasoning: string | null = null): MockResponse => ({
    assistant: { content, reasoning },
});
const message = "message://alice/assignment";
const send = (content = "") => `await plurnk.send({"text":${JSON.stringify(content)}});`;
const conclude = (content = "") => `await plurnk.done({"text":${JSON.stringify(content)}});`;
const correct = (content: string) => `await plurnk.done({"target":"${message}","text":${JSON.stringify(content)}});`;

const setup = async (responses: MockResponse[]) => {
    const db = await openMigrated();
    const workspaceId = await insertWorkspace(db, `send-conclusion-${crypto.randomUUID()}`);
    const parentId = await insertSession(db, workspaceId, null, "lead");
    // {§loop-completion} lead sends alice her messages from its own loop.
    const leadLoop = await insertLoop(db, parentId, 1, "Lead the work.");
    const sessionId = await insertSession(db, workspaceId, parentId, "alice");
    const loopId = await insertLoop(db, sessionId, 1);
    // Source identity never depends on the reader ({§turn-source-resources}); alice's turns and history are under test.
    const observer = await insertSession(db, workspaceId, null, "observer");
    const notices: Notice[] = [];
    const engine = new Engine({ db, schemes: new SchemeRegistry(), mimetypes: DEFAULT_MIMETYPES,
        noticeNotify: (_id, payload) => notices.push(payload.notice),
    });
    await engine.injectIntoLoop(loopId, "What is two plus two?", [], "session://lead", {}, message, await sendingOperation(db, leadLoop));
    const provider = new Mock({ contextWindow: 100_000, responses });
    const ids = { workspaceId, sessionId, loopId };
    return {
        db, engine, provider, ids, parentId, leadLoop, notices,
        turn: () => engine.runTurn({ provider, ...ids, messages: [] }),
        answer: () => clientRead(engine, db, { workspaceId, sessionId: observer, statement: statement("await plurnk.read({\"path\":\"ops://alice/1\"});") }),
    };
};

for (const final of ["Four, precisely.", "", " \n\t"]) {
    test(`{§message-completion}: a ${final ? "corrected" : "empty-body"} final reply retains the child's answer for its parent`, async () => {
        const { db, engine, turn, answer, ids, parentId, leadLoop } = await setup([said(send("Four.")), said(conclude(final))]);
        try {
            const sent = await turn();
            assert.equal(sent.status, 102, "a SEND answers but cannot conclude");
            assert.equal(sent.emptyTurn, false, "an explicit SEND is an authored operation");
            const firstRows = await db.test_log_entries_by_turn.all<{ op: string; origin: string; tx: string; rx: string }>({ turn_id: sent.turnId });
            const firstSend = firstRows.find(({ op, origin }) => op === "send" && origin === "model");
            assert.ok(firstSend, "the answer is delivered through the authored SEND");
            assert.equal(JSON.parse(firstSend.tx).body.raw, "Four.");
            const repliedTo: string[] = JSON.parse(firstSend.rx).repliedTo;
            assert.equal(repliedTo.length, 1, "the SEND answers the original message");

            const concluded = await turn();
            assert.equal(concluded.status, 200);
            const result = await answer();
            assert.ok("content" in result);
            assert.equal(result.status, 200);
            assert.equal(result.content, final.trim() ? final : "Four.");
            const rows = await db.test_log_entries_by_turn.all<{ op: string; rx: string }>({ turn_id: concluded.turnId });
            assert.deepEqual(JSON.parse(rows.find(({ op }) => op === "done")!.rx).repliedTo, repliedTo, "completion addresses the original message even without speech");
            const history = await db.message_history.all<{ direction: string; body: string }>({
                workspace_id: ids.workspaceId, session_id: ids.sessionId, loop_id: ids.loopId,
            });
            assert.deepEqual(history.filter(({ direction }) => direction === "outbound").map(({ body }) => body), ["Four.", ...(final.trim() ? [final] : [])], "an empty completion is evidence, not another spoken message");

            const loopId = leadLoop;
            await engine.runTurn({ workspaceId: ids.workspaceId, sessionId: parentId, loopId, messages: [],
                provider: new Mock({ contextWindow: 100_000, responses: [said("await plurnk.note({\"text\":\"Observed.\"});")] }),
            });
            const parentRows = await db.engine_render_log.all<{ source: string; op: string; rx: string }>({ session_id: parentId });
            const childRows = parentRows.filter(({ source }) => source === "session://alice");
            assert.deepEqual(childRows.map(({ op }) => op), ["read"], "the parent receives one conclusion, not a duplicate child message or activity");
            assert.equal(JSON.parse(childRows[0].rx).content, final.trim() ? final : "Four.", "the parent's actual conclusion READ contains the child's final answer");
        } finally { await db.close(); }
    });
}

test("{§slot-order} {§message-completion}: addressed completion resolves only its addressed Open Message", async () => {
    const followup = "message://alice/followup";
    const { db, engine, turn, answer, ids, leadLoop } = await setup([
        said(`await plurnk.done({"target":"${followup}","text":"Follow-up deliverable."});`),
        said(`await plurnk.done({"target":"${message}","text":"Four."});`),
    ]);
    try {
        await engine.injectIntoLoop(ids.loopId, "Also answer this follow-up.", [], "session://lead", {}, followup, await sendingOperation(db, leadLoop));
        const first = await turn();
        assert.equal(first.status, 102, "the original message remains unresolved");
        const second = await turn();
        assert.equal(second.status, 200, "both explicitly addressed messages are now complete");
        for (const [turnId, addressed] of [[first.turnId, followup], [second.turnId, message]] as const) {
            const rows = await db.test_log_entries_by_turn.all<{ op: string; origin: string; rx: string }>({ turn_id: turnId });
            const replies = rows.filter(({ op, origin }) => op === "done" && origin === "model").map(({ rx }) => JSON.parse(rx));
            assert.equal(replies.length, 1);
            assert.equal(replies[0].status, 200);
            const expected = await db.message_source_by_address.get<{ key_path: string }>({ workspace_id: ids.workspaceId, path: addressed });
            assert.deepEqual(replies[0].repliedTo, [expected!.key_path]);
        }
        const outcome = await answer();
        assert.ok("content" in outcome);
        assert.equal(outcome.content, "Four.", "the loop's deliverable answers its original assignment");
    } finally { await db.close(); }
});

test("{§message-completion}: an empty completion succeeds without a fabricated answer", async () => {
    const { db, engine, turn, answer, ids, parentId, leadLoop } = await setup([said(conclude())]);
    try {
        assert.equal((await turn()).status, 200);
        const outcome = await answer();
        assert.equal(outcome.status, 200, "the loop resource retains the successful empty outcome");
        assert.ok("content" in outcome);
        assert.equal(outcome.content, "", "READ represents successful silence as an empty body");
        const events = await db.test_loop_termination_events.all<{ rx: string }>({ recipient_session_id: parentId });
        assert.deepEqual(events.map(({ rx }) => JSON.parse(rx)), [{ status: 200 }]);
        const loopId = leadLoop;
        await engine.runTurn({ workspaceId: ids.workspaceId, sessionId: parentId, loopId, messages: [],
            provider: new Mock({ contextWindow: 100_000, responses: [said("await plurnk.note({\"text\":\"Observed.\"});")] }),
        });
        const rows = await db.engine_render_log.all<{ source: string; op: string; rx: string }>({ session_id: parentId });
        const conclusions = rows.filter(({ source }) => source === "session://alice");
        assert.equal(conclusions.length, 1, "the parent receives one ordinary completion observation");
        assert.equal(conclusions[0].op, "read");
        const result = JSON.parse(conclusions[0].rx);
        assert.equal(result.status, 200, "silence does not become a child failure");
        assert.ok(result.content === undefined || result.content === "", "no answer text is invented");
        assert.equal(result.problem, undefined);
    } finally { await db.close(); }
});

test("{§message-completion}: FIFO targeting cannot acknowledge an unpublished arrival", async (t) => {
    const { db, engine, provider, turn, answer, ids, leadLoop } = await setup([
        proseOnly("Provisional answer."), said(conclude("Four, precisely.")), said(conclude("The follow-up is answered too.")),
    ]);
    const generate = provider.generate.bind(provider);
    t.mock.method(provider, "generate", async (...args: Parameters<Mock["generate"]>) => {
        if (provider.received.length === 1) await engine.injectIntoLoop(ids.loopId, "Also answer this follow-up.", [], "session://lead", {}, undefined, await sendingOperation(db, leadLoop));
        return generate(...args);
    });
    try {
        assert.equal((await turn()).status, 102);
        const correction = await turn();
        assert.equal(correction.status, 102, "an unseen follow-up prevents settlement");
        const correctedAnswer = await answer();
        assert.ok("content" in correctedAnswer);
        assert.equal(correctedAnswer.content, "Four, precisely.", "the published queue head receives the answer");
        assert.equal((await turn()).status, 200);
        assert.match(JSON.stringify(provider.received[2]), /Also answer this follow-up\./);
        const finalAnswer = await answer();
        assert.ok("content" in finalAnswer);
        assert.equal(finalAnswer.content, "Four, precisely.", "answering a follow-up does not replace the original task's corrected result");
    } finally { await db.close(); }
});

for (const [label, response, reasoning, prose, expected] of [
    ["only SEND", send("Four."), null, undefined, 102],
    ["SEND with a reasoning NOTE", send("Four."), "await plurnk.note({\"text\":\"Arithmetic checked.\"});", undefined, 102],
    ["only final reply", conclude("Four."), null, undefined, 200],
    ["final reply with a reasoning NOTE", conclude("Four."), "await plurnk.note({\"text\":\"Arithmetic checked.\"});", undefined, 200],
    ["final reply with a response NOTE", `${conclude("Four.")}\n\nawait plurnk.note({"text":"Arithmetic checked."});`, null, undefined, 200],
    ["SEND before final reply", `${send("Four.")}\n\n${conclude()}`, null, undefined, 200],
    ["addressed SEND after final reply", `${conclude()}\n\nawait plurnk.send({"target":"${message}","text":"Four."});`, null, undefined, 200],
    ["text before final reply", conclude("Four."), null, "Preface.", 200],
    ["NOTE after final reply", `${conclude("Four.")}\n\nawait plurnk.note({"text":"Postscript."});`, null, undefined, 200],
    ["SEND with a response NOTE", `${send("Four.")}\n\nawait plurnk.note({"text":"Arithmetic checked."});`, null, undefined, 102],
    ["two SENDs", `${send("Four.")}\n\n${send("Precisely four.")}`, null, undefined, 102],
    ["text before SEND", send("Four."), null, "Preface.", 102],
    ["NOTE after SEND", `${send("Four.")}\n\nawait plurnk.note({"text":"Postscript."});`, null, undefined, 102],
    ["NOTE only", "await plurnk.note({\"text\":\"Still thinking.\"});", null, undefined, 102],
] as const) {
    test(`{§message-completion}: ${label}`, async () => {
        const { db, turn } = await setup([said(response, reasoning, prose)]);
        try { assert.equal((await turn()).status, expected); }
        finally { await db.close(); }
    });
}

test("{§message-completion}: sequential final replies both deliver and the later correction remains the loop answer", async () => {
    const response = `${conclude("Four.")}\n\n${correct("Precisely four.")}`;
    const { db, turn, answer } = await setup([said(response)]);
    try {
        const result = await turn();
        assert.equal(result.status, 200);
        const rows = await db.test_log_entries_by_turn.all<{ op: string; origin: string }>({ turn_id: result.turnId });
        assert.deepEqual(rows.filter(({ origin }) => origin === "model").map(({ op }) => op), ["done", "done"]);
        const delivered = await answer();
        assert.ok("content" in delivered);
        assert.equal(delivered.content, "Precisely four.");
    } finally { await db.close(); }
});

test("{§message-completion}: a NOTE after progress delivery leaves messages unresolved", async () => {
    const { db, turn } = await setup([said(send("Four.")), said("await plurnk.note({\"text\":\"Arithmetic checked.\"});"), said(conclude())]);
    try {
        assert.equal((await turn()).status, 102);
        assert.equal((await turn()).status, 102);
        assert.equal((await turn()).status, 200);
    } finally { await db.close(); }
});

{
    for (const obligation of ["child", "stream"] as const) {
        for (const park of ["wait", "done"] as const) {
            test(`{§loop-completion}: an earlier reply does not park ordinary work before ${park} with a live ${obligation}`, async () => {
                const first = `${send("Working on it.")}\n\nawait plurnk.note({"text":"Continue the work."});`;
                const { db, turn, ids } = await setup([
                    said(first),
                    said("await plurnk.note({\"text\":\"Check the saved input.\"});"),
                    said("await plurnk.read({\"path\":\"workspace:///input.txt\"});"),
                    said(`await plurnk.${park.toLowerCase()}({});`),
                ]);
                try {
                    await seedEntryWithChannel(db, { workspaceId: ids.workspaceId, scheme: "workspace", pathname: "/input.txt",
                        channel: "body", content: "input-witness", mimetype: "text/plain", state: "static" });
                    assert.equal((await turn()).status, 102);
                    assert.equal((await db.message_unanswered_count.get({ loop_id: ids.loopId }))?.count, 1);
                    if (obligation === "child") await holdChild(db, ids.workspaceId, ids.sessionId);
                    else {
                        const entryId = await seedEntryWithChannel(db, { workspaceId: ids.workspaceId, scheme: "exec", pathname: "/js/12345678",
                            channel: "stdout", content: "Ready for input.", mimetype: "text/plain", state: "active", output: true });
                        await ChannelWrite.openSubscription(db, { sessionId: ids.sessionId, entryId, scheme: "exec", handle: "/js/12345678", publishedChannel: "stdout" });
                    }
                    const memory = await turn();
                    assert.equal(memory.status, 102, "an earlier delivery is not an instruction to park a later NOTE");
                    const read = await turn();
                    assert.equal(read.status, 102, "ordinary work continues to observe its result without a poll or external wake");
                    const rows = await db.test_log_entries_by_turn.all<{ op: string; status_rx: number; rx: string }>({ turn_id: read.turnId });
                    assert.ok(rows.some(({ op, status_rx, rx }) => op === "read" && status_rx === 200 && JSON.parse(rx).content === "input-witness"));
                    assert.equal(await new LoopLifecycle(db).status(ids.loopId), 102);
                    assert.equal((await turn()).status, 202, `${park} still joins the live obligation`);
                    assert.equal(await new LoopLifecycle(db).status(ids.loopId), 202);
                } finally { await db.close(); }
            });
        }
    }
}

for (const response of ["200", "```markdown\nFour.\n```", "```md\nFour.\n```"]) {
    test(`{§message-completion}: ${JSON.stringify(response)} cannot confirm a previous free response`, async () => {
        const { db, turn, answer } = await setup([said(send("Four.")), proseOnly(response), said(conclude("Four, precisely."))]);
        try {
            assert.equal((await turn()).status, 102);
            const token = await turn();
            assert.equal(token.status, 102, "neither a numeric token nor a Markdown envelope requests completion");
            assert.equal(token.emptyTurn, false, "non-empty assistant.content lowers to a leading NOTE ({§outside-text})");
            const rows = await db.test_log_entries_by_turn.all<{ op: string; origin: string; tx: string }>({ turn_id: token.turnId });
            assert.equal(rows.some(({ op, origin }) => (op === "send" || op === "done") && origin === "model"), false, "assistant prose is never delivered as a reply");
            assert.equal(rows.some(({ op, origin }) => op === "note" && origin === "model"), true, "assistant prose becomes a NOTE ({§outside-text})");
            assert.equal((await turn()).status, 200);
            const result = await answer();
            assert.ok("content" in result);
            assert.equal(result.content, "Four, precisely.");
        } finally { await db.close(); }
    });
}

test("{§outside-text}: a mixed turn's prose becomes its leading NOTE, replayed in the model's voice, with no notice", async () => {
    const prose = "Let me check the input first.";
    const { db, turn, ids } = await setup([
        said("await plurnk.read({\"path\":\"workspace:///input.txt\"});", null, prose),
        said(conclude()),
    ]);
    try {
        await seedEntryWithChannel(db, { workspaceId: ids.workspaceId, scheme: "workspace", pathname: "/input.txt",
            channel: "body", content: "input-witness", mimetype: "text/plain", state: "static" });
        const mixed = await turn();
        assert.equal(mixed.status, 102);
        assert.equal(mixed.emptyTurn, false, "the READ is an authored operation");
        const rows = await db.test_log_entries_by_turn.all<{ op: string; origin: string; tx: string }>({ turn_id: mixed.turnId });
        assert.deepEqual(rows.filter(({ origin }) => origin === "model").map(({ op, tx }) => op === "note" ? JSON.parse(tx).body : op), [prose, "read"], "assistant prose becomes the leading NOTE row");
        const next = await turn();
        const packet = JSON.parse((await db.test_get_packet.get<{ packet: string }>({ id: next.turnId }))!.packet);
        assert.equal(packetSection(packet, "notices"), "");
        assert.match(packetSection(packet, "emission-history"), /Let me check the input first\./u, "{§emission-history}: the NOTE replays in assistant toolCalls");
        assert.doesNotMatch(packetSection(packet, "log"), /Let me check the input first\./u, "its paired receipt has no duplicate body");
    } finally { await db.close(); }
});

for (const [label, reasoning] of [
    ["empty response", null],
    ["empty response with reasoning", "I should verify the arithmetic."],
] as const) {
    test(`{§outside-text} {§turn-source-resources}: ${label} preserves sources and strikes`, async () => {
        const { db, engine, provider, ids, notices } = await setup([said("", reasoning)]);
        try {
            const result = await engine.runLoop({ ...ids, provider, maxTurns: 3, maxStrikes: 1, messages: [] });
            assert.equal(result.result.status, 500);
            assert.ok("problem" in result.result && result.result.problem);
            assert.equal(result.result.problem.type, "https://problems.plurnk.xyz/engine/rails/strike-threshold");
            assert.match(result.result.problem.detail, /performed no operation\.$/);
            assert.deepEqual(notices.filter(({ level }) => level === "warn"), [], "the strike is silent ({§outside-text})");
            const turns = await Promise.all(result.turnIds.map(async (id) => (await db.test_get_turn.get<{ id: number; sequence: number; producer: string }>({ id }))!));
            const { id: modelTurn } = turns.findLast(({ producer }) => producer === "model")!;
            assert.equal(provider.received.length, 1);
            const rows = await db.test_log_entries_by_turn.all<{ op: string; source: string; origin: string; tx: string; status_rx: number }>({ turn_id: modelTurn });
            assert.equal(rows.some(({ op, source }) => op === "error" && source === "grammar"), false);
            assert.deepEqual(rows.filter(({ op, origin }) => op === "error" && origin === "_plurnk").map(({ status_rx }) => status_rx), [422], "the strike is one error row on the turn");
            assert.deepEqual(rows.filter(({ op, origin }) => op === "note" && origin === "model"), []);
            const sources = await db.test_turn_sources.all<{ turn_id: number; kind: string; content: string }>({ session_id: ids.sessionId });
            assert.equal(sources.find((row) => row.turn_id === modelTurn && row.kind === "reasoning")?.content, reasoning ?? undefined,
                "the reasoning source is retained");
        } finally { await db.close(); }
    });
}

const outsideFailureCases: Array<[string, MockResponse, string]> = [
    [
        "parser",
        {
            assistant: {
                content: "Working.",
                reasoning: null,
                toolCalls: [
                    ...mcpToolCalls("await plurnk.note({\"text\":\"Checking.\"});"),
                    { index: 1, id: "bad_edit", type: "function", name: "mcp", arguments: JSON.stringify({ server: "plurnk", tool: "edit", arguments: { path: "workspace:///broken.md", range: "bad", content: "not a message" } }) },
                ],
            },
        },
        "error",
    ],
    [
        "operation",
        said("await plurnk.note({\"text\":\"Checking.\"});\n\nawait plurnk.send({\"target\":\"reasoning://alice/1/1\",\"text\":\"Not a recipient.\"});", null, "Working."),
        "send",
    ],
];
for (const [failure, mockTurn, failedOp] of outsideFailureCases) {
    test(`{§outside-text}: assistant prose beside operations does not mask an actual ${failure} failure`, async () => {
        const { db, engine, provider, ids } = await setup([mockTurn]);
        try {
            const result = await engine.runLoop({ ...ids, provider, maxTurns: 3, maxStrikes: 1, messages: [] });
            assert.equal(result.result.status, 500, "the actual failure still strikes");
            const rows = await db.test_log_entries_by_turn.all<{ op: string; origin: string; status_rx: number }>({ turn_id: result.turnIds.at(-1)! });
            assert.deepEqual(rows.filter(({ origin, status_rx }) => origin === "model" && status_rx >= 400)
                .map(({ op, status_rx }) => [op, status_rx]), [[failedOp, 400]], "only the actual failure is recorded");
            assert.equal(rows.some(({ origin, op, status_rx }) => origin === "_plurnk" && op === "error" && status_rx === 422), false, "a valid NOTE was authored");
        } finally { await db.close(); }
    });
}

for (const op of ["note", "wait"] as const) {
    test(`{§loop-completion}: stray text beside ${op} is the turn's NOTE, and ${op === "wait" ? "the explicit park holds" : "work continues before automatic parking"}`, async () => {
        const { db, turn, ids, notices } = await setup([said(`await plurnk.${op.toLowerCase()}(${JSON.stringify({ text: "Await the child." })});`, null, "Working.")]);
        try {
            await holdChild(db, ids.workspaceId, ids.sessionId);
            const result = await turn();
            assert.equal(result.status, op === "wait" ? 202 : 102);
            const rows = await db.test_log_entries_by_turn.all<{ op: string; origin: string; status_rx: number }>({ turn_id: result.turnId });
            assert.deepEqual(rows.filter(({ origin }) => origin === "model").map((row) => [row.op, row.status_rx]),
                [["note", 200], [op, op === "wait" ? 202 : 200]], "the stray text is the turn's NOTE at its position, never delivered ({§outside-text})");
            assert.deepEqual(notices.filter(({ level }) => level === "warn" || level === "error"), []);
        } finally { await db.close(); }
    });
}

test("{§message-completion}: SEND bodies that resemble operations remain literal messages", async () => {
    const body = "KILL (workspace:///important.md)\nThis is an example, not an operation.";
    const { db, turn, answer } = await setup([said(send(body))]);
    try {
        assert.equal((await turn()).status, 102);
        const result = await answer();
        assert.ok("content" in result);
        assert.equal(result.content, body);
    } finally { await db.close(); }
});

test("{§outside-text}: bounded malformed operations alongside prose consume one turn and expose their diagnostics without resampling", async () => {
    const malformed: MockResponse = {
        assistant: {
            content: "Working.",
            reasoning: null,
            toolCalls: [{ index: 0, id: "bad_edit", type: "function", name: "mcp", arguments: JSON.stringify({ server: "plurnk", tool: "edit", arguments: { path: "workspace:///broken.md", range: "bad", content: "not a message" } }) }],
        },
    };
    const { db, turn, provider } = await setup([malformed, said(conclude("Recovered."))]);
    try {
        const failed = await turn();
        assert.equal(failed.status, 102);
        assert.equal(failed.emptyTurn, false);
        assert.equal(failed.emissionAttempts, 1);
        assert.equal(failed.emissionExhausted, false);
        const rows = await db.test_log_entries_by_turn.all<{ op: string; origin: string; status_rx: number; rx: string }>({ turn_id: failed.turnId });
        assert.ok(rows.some(({ op, status_rx, rx }) => op === "error" && status_rx === 400 && JSON.parse(rx).problem?.stage === "parse"));
        assert.ok(rows.filter(({ origin }) => origin === "model").every(({ op }) => op !== "edit" && op !== "send"), "malformed operation regions are not delivered as free text");
        assert.equal((await turn()).status, 200);
        assert.equal(provider.received.length, 2, "recovery sees a new packet, not a private same-packet attempt");
        assert.doesNotMatch(JSON.stringify(provider.received[1]), /No valid MCP tool calls detected\./,
            "{§outside-text} the strike is silent: the next packet carries the turn, not a complaint about it");
    } finally { await db.close(); }
});

test("{§message-completion}: a provider output cutoff cannot certify a final response", async () => {
    const cut = mcpMockTurn(conclude("Partial answer."), { finishReason: "length" });
    const { db, turn, answer } = await setup([cut, said(correct("Complete answer."))]);
    try {
        assert.equal((await turn()).status, 102);
        const partial = await answer();
        assert.ok("content" in partial);
        assert.equal(partial.content, "Partial answer.", "admitted speech is delivered, but cutoff prevents loop settlement");
        assert.equal((await turn()).status, 200);
    } finally { await db.close(); }
});

test("{§loop-completion}: WAIT on a turn with a reply SEND or non-final DONE concludes when no work or unobserved result remains", async () => {
    for (const [label, extraMessage, emission, withRead, expected] of [
        ["SEND + WAIT concludes single message", false, `${send("Four.")}\n\nawait plurnk.wait({"seconds":60,"text":"Waiting for reply."});`, false, 200],
        ["non-final DONE + WAIT concludes remaining message", true, `${correct("Four.")}\n\nawait plurnk.wait({});`, false, 200],
        ["SEND + READ + WAIT continues to observe READ result", false, `${send("Checking.")}\n\nawait plurnk.read({"path":"workspace:///input.txt"});\n\nawait plurnk.wait({});`, true, 102],
    ] as const) {
        const { db, engine, turn, answer, ids, leadLoop } = await setup([said(emission)]);
        try {
            if (extraMessage) {
                await engine.injectIntoLoop(ids.loopId, "And confirm.", [], "session://lead", {}, "message://alice/followup", await sendingOperation(db, leadLoop));
            }
            if (withRead) {
                await seedEntryWithChannel(db, {
                    workspaceId: ids.workspaceId, scheme: "workspace", pathname: "/input.txt",
                    channel: "body", content: "witness", mimetype: "text/plain", state: "static",
                });
            }
            const settled = await turn();
            assert.equal(settled.status, expected, label);
            if (expected === 200) {
                const delivered = await answer();
                assert.ok("content" in delivered);
                assert.equal(delivered.content, "Four.", label);
            }
        } finally { await db.close(); }
    }
});
});

describe("Engine.lifecycle", () => {
const response = (content: string, reasoning: string | null = null) =>
    mcpMockTurn(content, { reasoning, usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } });

for (const [name, first, detail] of [
    ["note-only continuation", "await plurnk.note({\"text\":\"Consider the next step.\"});", null],
    ["empty wait", "await plurnk.wait({});", "Nothing is in flight. Continuing."],
    ["empty note", "await plurnk.note({});", null],
    ["zero-second wait", "await plurnk.wait({\"seconds\":0});", "Nothing is in flight. Continuing."],
    ["decorated wait", "await plurnk.wait({\"target\":\"exec:///sh/missing\"});", "Nothing is in flight. Continuing."],
] as const) {
    test(`{§op-shapes} {§loop-completion} ${name} continues without losing its operations`, async (t) => {
        const db = await openMigrated();
        t.after(() => db.close());
        const workspaceId = await insertWorkspace(db, "explicit-lifecycle");
        const sessionId = await insertSession(db, workspaceId);
        const loopId = await insertLoop(db, sessionId, 1, "Answer.");
        const provider = new Mock({ contextWindow: 100000, responses: [response(first), response("await plurnk.done({\"text\":\"Answer.\"});")] });
        const result = await new Engine({ db, schemes: new SchemeRegistry() }).runLoop({
            workspaceId, sessionId, loopId, provider, messages: [], maxTurns: 3, maxStrikes: 2,
        });
        assert.equal(result.result.status, 200);
        assert.equal(result.result.content, undefined);
        assert.equal(await lastReply(db, loopId), "Answer.");
        assert.equal(provider.received.length, 2);
        assert.equal(await new StrikeRail(db).streak(loopId), 0);
        const rows = await db.test_log_entries_by_loop.all<{ op: string; origin: string; rx: string; status_rx: number }>({ loop_id: loopId });
        if (detail !== null) {
            assert.equal(rows.filter(({ rx }) => {
                const parsed = JSON.parse(rx);
                return (parsed.problem?.detail ?? parsed.detail) === detail;
            }).length, 1, "one durable correction, not duplicated grammar and runtime errors");
            assert.match(JSON.stringify(provider.received[1]), new RegExp(detail.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
        }
        assert.equal(rows.filter(({ op, origin }) => origin === "model" && op === "done").length, 1);
        assert.deepEqual(rows.filter(({ origin }) => origin === "model").map(({ op }) => op), [/plurnk\.(\w+)/u.exec(first)![1], "done"],
            "the model's rows are exactly its program and its conclusion");
    });
}

test("{§session-loop-lifecycle} a not-ready READ continues until an explicit WAIT joins the child", async (t) => {
    const db = await openMigrated();
    t.after(() => db.close());
    const workspaceId = await insertWorkspace(db, "independent-join");
    const sessionId = await insertSession(db, workspaceId);
    const loopId = await insertLoop(db, sessionId, 1, "Advance while the child works.");
    const childId = await insertSession(db, workspaceId, sessionId, "child");
    await insertLoop(db, childId, 1, "Child work.");
    const provider = new Mock({ contextWindow: 100000, responses: [
        response("await plurnk.read({\"path\":\"session://child\"});"), response("await plurnk.wait({\"text\":\"Await the child.\"});"),
    ] });
    const result = await new Engine({ db, schemes: new SchemeRegistry() }).runLoop({
        workspaceId, sessionId, loopId, provider, messages: [], maxTurns: 3, maxStrikes: 1,
    });
    assert.equal(result.result.status, 202);
    assert.equal(provider.received.length, 2);
    assert.equal(await new StrikeRail(db).streak(loopId), 0);
    assert.equal(await new LoopLifecycle(db).status(loopId), 202);
});

test("{§session-wait-timing} {§loop-completion} explicit positive wait({ seconds }) parks without live obligations and wakes on timer expiry (#1766)", async () => {
    const provider = new Mock({
        contextWindow: 100000,
        responses: [
            response("await plurnk.wait({\"seconds\":1});"),
            response("await plurnk.done({\"text\":\"Timer elapsed.\"});"),
        ],
    });
    await withDaemon(provider, async (db, _daemon, addr) => {
        const ws = await connect(addr);
        try {
            const created = await rpcCall(ws, 1, "workspace.create", { name: `timed-wait-${crypto.randomUUID()}` });
            const workspaceId = (created.result as { id: number }).id;
            assert.ok(workspaceId > 0);
            const parked = subscribeNotifications(ws, "xyz.plurnk.loop.parked");
            const term = await runLoopToTerminal(ws, 2, { prompt: "Wait one second, then finish." }, { timeoutMs: 10_000 });
            assert.equal(term.finalStatus, 200);
            assert.equal(await lastReply(db, term.loopId), "Timer elapsed.");
            assert.equal(parked().length, 1, "explicit positive wait({ seconds }) parks the loop at 202 before timer expiry wakes it");
            const rows = await db.test_log_entries_by_loop.all<{ op: string; origin: string; status_rx: number; attrs: string }>({ loop_id: term.loopId });
            const waitRow = rows.find(({ origin, op }) => origin === "model" && op === "wait");
            assert.equal(waitRow?.status_rx, 202);
            assert.equal(JSON.parse(waitRow?.attrs ?? "{}").waiting, 1);
        } finally {
            ws.close();
        }
    });
});

for (const [cancel, status] of [[false, 200], [true, 499]] as const) {
    test(`{§message-completion} ${cancel ? "cancellation" : "completion"} keeps the last delivered message despite its curation`, async (t) => {
        const db = await openMigrated();
        t.after(() => db.close());
        const workspaceId = await insertWorkspace(db, "response-evidence");
        const sessionId = await insertSession(db, workspaceId, null, "alice");
        const loopId = await insertLoop(db, sessionId, 1, "Answer, then tidy up.");
        const provider = new Mock({ contextWindow: 100000, responses: [
            response(`await plurnk.find({"path":"workspace:///*"});\nawait plurnk.send({"text":"The answer."});`),
            response(`await plurnk.kill({"path":"log:///1/2/*/send"});\n${cancel ? "await plurnk.kill({\"path\":\"session://alice\"});" : "await plurnk.note({\"text\":\"Result observed.\"});"}`),
            response("await plurnk.done({});"),
        ] });
        const lifecycle = new LoopLifecycle(db);
        const result = await new Engine({ db, schemes: new SchemeRegistry(), cancelSession: async (id, reason) => { await lifecycle.cancelTree(id, reason, true); } }).runLoop({ workspaceId, sessionId, loopId, provider, messages: [], maxTurns: 3 });
        assert.equal(result.result.status, status);
        assert.equal(result.result.content, undefined);
        assert.equal(await lastReply(db, loopId), "The answer.");
        assert.equal((await new LoopLifecycle(db).result(loopId))?.content, undefined);
        const rows = await db.test_log_entries_by_loop.all<{ op: string; status_rx: number }>({ loop_id: loopId });
        assert.ok(rows.some(({ op, status_rx }) => op === "kill" && status_rx === 200));
        assert.equal(provider.received.length, cancel ? 2 : 3, "cancellation or completion of all obligations ends the loop");
        if (cancel) assert.match(result.result.problem?.detail ?? "", /killed via session/);
        else assert.equal(result.result.problem, undefined);
    });
}

test("{§message-completion} a terminal response supersedes earlier delivered SENDs", async (t) => {
    const db = await openMigrated();
    t.after(() => db.close());
    const workspaceId = await insertWorkspace(db, "response-last-message");
    const sessionId = await insertSession(db, workspaceId);
    const loopId = await insertLoop(db, sessionId, 1, "What is the codename?");
    const provider = new Mock({ contextWindow: 100000, responses: [
        response(`await plurnk.send({"text":"The codename is Bumblebee."});\nawait plurnk.send({"text":"The codename is phoenix."});`),
        response("await plurnk.done({});"),
    ] });
    const result = await new Engine({ db, schemes: new SchemeRegistry() }).runLoop({ workspaceId, sessionId, loopId, provider, messages: [], maxTurns: 3 });
    assert.equal(result.result.status, 200);
    assert.equal(result.result.content, undefined);
    assert.equal(await lastReply(db, loopId), "The codename is phoenix.");
    assert.equal((await new LoopLifecycle(db).result(loopId))?.content, undefined);
    const messages = await db.message_history.all<{ direction: string; body: string }>({ workspace_id: workspaceId, session_id: sessionId, loop_id: loopId });
    assert.deepEqual(messages.filter(({ direction }) => direction === "outbound").map(({ body }) => body), ["The codename is Bumblebee.", "The codename is phoenix."]);
});

test("{§message-completion} a later DONE in the same loop supersedes an earlier mid-loop FAIL", async (t) => {
    const db = await openMigrated();
    t.after(() => db.close());
    const workspaceId = await insertWorkspace(db, "response-fail-then-done");
    const sessionId = await insertSession(db, workspaceId);
    const loopId = await insertLoop(db, sessionId, 1, "Fix the bug.");
    const provider = new Mock({ contextWindow: 100000, responses: [
        response(`await plurnk.find({"path":"workspace:///*"});\nawait plurnk.fail({"text":"Premature failure during burst."});`),
        response(`await plurnk.done({"text":"Fixed cleanly after observing results."});`),
    ] });
    const result = await new Engine({ db, schemes: new SchemeRegistry() }).runLoop({ workspaceId, sessionId, loopId, provider, messages: [], maxTurns: 3 });
    assert.equal(result.result.status, 200);
    assert.equal(result.result.problem, undefined);
    assert.equal(await lastReply(db, loopId), "Fixed cleanly after observing results.");
});

test("{§loop-completion} an observed cleanup failure does not invalidate completed work", async (t) => {
    const db = await openMigrated();
    t.after(() => db.close());
    const workspaceId = await insertWorkspace(db, "cleanup-outcome");
    const sessionId = await insertSession(db, workspaceId, null, "alice");
    const loopId = await insertLoop(db, sessionId, 1, "Deliver the project brief.");
    const brief = "Codename: phoenix. Host: db.internal. TODO: add error handling.";
    const provider = new Mock({ contextWindow: 100000, responses: [
        response(`await plurnk.send({"text":${JSON.stringify(brief)}});\nawait plurnk.kill({"path":"reasoning://alice/1/2","range":"1,-1"});`, "The requested project brief is ready."),
        response("await plurnk.done({});"),
    ] });
    const result = await new Engine({ db, schemes: new SchemeRegistry() }).runLoop({ workspaceId, sessionId, loopId, provider, messages: [], maxTurns: 4 });
    const rows = await db.test_log_entries_by_loop.all<{ op: string; status_rx: number; rx: string }>({ loop_id: loopId });
    const denied = rows.find(({ op }) => op === "kill");
    assert.equal(denied?.status_rx, 403);
    assert.equal(JSON.parse(denied.rx).problem.type, "https://problems.plurnk.xyz/engine/dispatcher/writer-forbidden");
    assert.ok(JSON.stringify(provider.received[1]).includes("writer-forbidden"), "the failed cleanup reaches a later packet");
    assert.equal(provider.received.length, 2);
    assert.equal(result.result.status, 200);
    assert.equal(result.result.problem, undefined);
    assert.equal(result.result.content, undefined);
    assert.equal(await lastReply(db, loopId), brief);
});

test("{§message-completion} cancellation preserves delivered messages but not WAIT text", async (t) => {
    const db = await openMigrated();
    t.after(() => db.close());
    const workspaceId = await insertWorkspace(db, "response-cancellation");
    const sessionId = await insertSession(db, workspaceId);
    const loopId = await insertLoop(db, sessionId, 1, "Wait after the update.");
    const childId = await insertSession(db, workspaceId, sessionId, "child");
    await insertLoop(db, childId, 1, "Live child work the wait joins.");
    const provider = new Mock({ contextWindow: 100000, responses: [response(`await plurnk.send({"text":"Update delivered."});\nawait plurnk.wait({"text":"Await the child."});`)] });
    const result = await new Engine({ db, schemes: new SchemeRegistry() }).runLoop({ workspaceId, sessionId, loopId, provider, messages: [], maxTurns: 2 });
    assert.equal(result.result.status, 202);
    const lifecycle = new LoopLifecycle(db);
    const cancelled = await lifecycle.cancelTree(sessionId, "operator request", true);
    const own = cancelled.loops.find(({ loopId: id }) => id === loopId);
    assert.ok(own);
    assert.equal(own.result.status, 499);
    assert.equal(own.result.content, undefined);
    assert.equal(await lastReply(db, loopId), "Update delivered.");
    assert.equal((await lifecycle.result(loopId))?.content, undefined);
    assert.equal(own.result.problem?.type, "https://problems.plurnk.xyz/lifecycle/cancel/scope-cancelled");
});

for (const [cancel, parentStatus, childStatus] of [[false, 202, 102], [true, 499, 499]] as const) {
    test(`{§loop-completion} ${cancel ? "scope cancellation cancels" : "answered work joins"} a live child`, async (t) => {
        const db = await openMigrated();
        t.after(() => db.close());
        const workspaceId = await insertWorkspace(db, "live-child");
        const sessionId = await insertSession(db, workspaceId, null, "alice");
        const loopId = await insertLoop(db, sessionId, 1, "Wait for the delegated result.");
        const childId = await insertSession(db, workspaceId, sessionId, "child");
        const childLoopId = await insertLoop(db, childId, 1, "Finish delegated work.");
        const lifecycle = new LoopLifecycle(db);
        const engine = new Engine({ db, schemes: new SchemeRegistry(), cancelSession: async (id, reason) => { await lifecycle.cancelTree(id, reason, true); } });
        const provider = new Mock({ contextWindow: 100000, responses: [response(cancel ? 'await plurnk.kill({"path":"session://alice"});' : 'await plurnk.done({"text":"Waiting for the delegated result."});')] });
        const result = await engine.runTurn({ workspaceId, sessionId, loopId, provider, messages: [] });
        assert.equal(result.status, parentStatus);
        assert.equal(await lifecycle.status(loopId), parentStatus);
        assert.equal(await lifecycle.status(childLoopId), childStatus);
    });
}

test("{§message-completion} an empty SEND leaves an open message unanswered", async (t) => {
    const db = await openMigrated();
    t.after(() => db.close());
    const workspaceId = await insertWorkspace(db, "silent-completion");
    const sessionId = await insertSession(db, workspaceId);
    const loopId = await insertLoop(db, sessionId, 1, "Do the work.");
    const provider = new Mock({ contextWindow: 100000, responses: [response("await plurnk.send({});")] });
    const result = await new Engine({ db, schemes: new SchemeRegistry() }).runTurn({ workspaceId, sessionId, loopId, provider, messages: [] });
    assert.equal(result.status, 102);
    assert.equal((await db.message_unanswered_count.get({ loop_id: loopId }))?.count, 1);
    const history = await db.message_history.all<{ direction: string }>({ workspace_id: workspaceId, session_id: sessionId, loop_id: loopId });
    assert.deepEqual(history.map(({ direction }) => direction), ["inbound"]);
});

test("{§op-shapes} writing about failure in NOTE does not declare failure", async (t) => {
    const db = await openMigrated();
    t.after(() => db.close());
    const workspaceId = await insertWorkspace(db, "notes-not-control");
    const sessionId = await insertSession(db, workspaceId);
    const loopId = await insertLoop(db, sessionId, 1, "Try both approaches.");
    const provider = new Mock({ contextWindow: 100000, responses: [
        response("await plurnk.note({\"text\":\"First approach failed.\\nTry the second approach.\"});"),
        response("await plurnk.done({\"text\":\"Second approach succeeded.\"});"),
    ] });
    const result = await new Engine({ db, schemes: new SchemeRegistry() }).runLoop({ workspaceId, sessionId, loopId, provider, messages: [], maxTurns: 3 });
    assert.equal(result.result.status, 200);
    assert.equal(provider.received.length, 2);
    assert.equal(result.result.content, undefined);
    assert.equal(await lastReply(db, loopId), "Second approach succeeded.");
});
});

describe("Engine.message-replies", () => {
const setup = async () => {
    const db = await openMigrated();
    const env = await seedEnvelope(db, `ws-${crypto.randomUUID()}`, { prompt: "Deliver the result." });
    const engine = new Engine({ db, schemes: new SchemeRegistry() });
    return { db, env, engine, lifecycle: new LoopLifecycle(db) };
};

for (const stmt of [sendStmt(parsePath("message://request/reply"), "An answer."), noteStmt("A determination.")]) {
    test(`{§op-shapes} dispatching ${stmt.op} alone does not settle the enclosing program`, async () => {
        const db = await openMigrated();
        try {
            const workspaceId = await insertWorkspace(db, `ws-${crypto.randomUUID()}`);
            const sessionId = await insertSession(db, workspaceId, null, "request");
            const loopId = await insertLoop(db, sessionId, 1);
            const engine = new Engine({ db, schemes: new SchemeRegistry() });
            const lifecycle = new LoopLifecycle(db);
            await engine.injectIntoLoop(loopId, "Reply.", [], undefined, {}, "message://request/reply");
            await engine.runTurn({
                workspaceId, sessionId, loopId, messages: [],
                provider: new Mock({ contextWindow: 100000, responses: [mcpMockTurn("await plurnk.note({\"text\":\"Seen.\"});")] }),
            });
            const { id: turnId } = await Turn.open(db, { loopId, producer: "model", kind: "inference" });
            const result = await engine.dispatch({ workspaceId, sessionId, loopId, turnId, statement: stmt, sequence: 1, origin: "model" });
            assert.equal(result.status, 200);
            assert.equal(await lifecycle.status(loopId), 102);
            const log = await db.test_first_log_entry_for_turn.get<{ status_rx: number }>({ turn_id: turnId });
            assert.equal(log?.status_rx, 200);
        } finally { await db.close(); }
    });
}

test("{§message-completion} a failed endpoint SEND neither answers a message nor concludes", async () => {
    const { db, env, engine, lifecycle } = await setup();
    try {
        const before = await db.message_unanswered_count.get<{ count: number }>({ loop_id: env.loopId });
        const result = await engine.dispatch({ ...env, statement: sendStmt(urlPath("wss", "feed/x"), "message"), sequence: 1, origin: "model" });
        assert.equal(result.status, 501);
        assert.equal(await lifecycle.status(env.loopId), 102);
        assert.deepEqual(await db.message_unanswered_count.get({ loop_id: env.loopId }), before);
    } finally { await db.close(); }
});

test("{§message-completion} every progress SEND executes before a later completion reply", async () => {
    const { db, env, engine, lifecycle } = await setup();
    try {
        const provider = new Mock({ contextWindow: 100000, responses: [{ assistant: {
            content: "", reasoning: null, ops: [sendStmt(null, "First."), sendStmt(null, "Second."), noteStmt("Both delivered.")],
        } }, { assistant: { content: "", reasoning: null, ops: [completeStmt("")] } }] });
        const turn = await engine.runTurn({ ...env, provider, messages: [] });
        assert.equal(turn.status, 102);
        assert.deepEqual(turn.outcomes.map(({ op, status }) => [op, status]), [["send", 200], ["send", 200], ["note", 200]]);
        assert.equal((await engine.runTurn({ ...env, provider, messages: [] })).status, 200);
        assert.equal((await lifecycle.result(env.loopId))?.content, undefined);
        assert.equal(await lastReply(db, env.loopId), "Second.");
    } finally { await db.close(); }
});

test("{§tokenomics} a later cancellation cannot overwrite a successful conclusion", async () => {
    const { db, env, engine, lifecycle } = await setup();
    try {
        const provider = new Mock({ contextWindow: 100000, responses: [{ assistant: {
            content: "", reasoning: null, ops: [completeStmt("Answer.")],
        } }] });
        assert.equal((await engine.runTurn({ ...env, provider, messages: [] })).status, 200);
        await lifecycle.cancelTree(env.sessionId, "Late cancellation.", true);
        assert.equal(await lifecycle.status(env.loopId), 200);
        assert.equal((await lifecycle.result(env.loopId))?.content, undefined);
        assert.equal(await lastReply(db, env.loopId), "Answer.");
    } finally { await db.close(); }
});
});

describe("message-completion", () => {
const setup = async () => {
    const db = await openMigrated();
    const workspaceId = await insertWorkspace(db, `message-completion-${crypto.randomUUID()}`);
    const sessionId = await insertSession(db, workspaceId, null, "alice");
    const loopId = await insertLoop(db, sessionId, 1);
    const engine = new Engine({ db, schemes: new SchemeRegistry(), mimetypes: DEFAULT_MIMETYPES });
    const ids = { workspaceId, sessionId, loopId };
    const keys = new Map<string, string>();
    const message = (name: string) => keys.get(name)!;
    const add = async (name: string) => {
        const address = `message://alice/${name}`;
        await engine.injectIntoLoop(loopId, `Request ${name}.`, [], undefined, {}, address);
        const row = await db.message_source_by_address.get<{ key_path: string }>({ workspace_id: workspaceId, path: address });
        keys.set(name, row!.key_path);
    };
    await add("first");
    const turn = (content: string, reasoning: string | null = null, finishReason: NonNullable<MockResponse["assistant"]>["finishReason"] = "stop") => engine.runTurn({
        ...ids, messages: [],
        provider: new Mock({
            contextWindow: 100_000,
            responses: Array.from({ length: 4 }, () => mcpMockTurn(content, { reasoning, finishReason })),
        }),
    });
    const remaining = async () => (await db.message_unanswered_count.get<{ count: number }>({ loop_id: loopId }))!.count;
    const replies = async () => (await db.message_history.all<{ direction: string; body: string }>({
        workspace_id: workspaceId, session_id: sessionId, loop_id: loopId,
    })).filter(({ direction }) => direction === "outbound").map(({ body }) => body);
    return { db, engine, ids, message, add, turn, remaining, replies };
};

test("{§message-completion}: progress delivers without resolving; explicit completion concludes", async (t) => {
    const f = await setup(); t.after(() => f.db.close());
    assert.equal((await f.turn(`await plurnk.send({"target":"${f.message("first")}","text":"Working."});`)).status, 102);
    assert.deepEqual(await f.replies(), ["Working."]);
    assert.equal(await f.remaining(), 1);
    assert.equal((await f.turn("await plurnk.done({\"text\":\"Finished.\"});")).status, 200);
    assert.equal(await f.remaining(), 0);
    assert.deepEqual(await f.replies(), ["Working.", "Finished."]);
});

for (const verb of ["send", "done", "fail"] as const) {
    test(`{§log-wire-format} {§message-completion}: ${verb} omits delivery success without changing message state`, async (t) => {
        const f = await setup(); t.after(() => f.db.close());
        await f.add("second");
        const body = verb === "send" ? "Sign-in is required." : "The request is settled.";
        const rendered = `plurnk.${verb.toLowerCase()}(${JSON.stringify({ target: f.message("first"), text: body })})`;
        const result = await f.turn(rendered);
        assert.equal(result.outcomes.find(({ op }) => op === verb)?.status, 200, "delivery still reports success");
        assert.equal(await f.remaining(), verb === "send" ? 2 : 1);

        const observation = await f.turn("await plurnk.note({\"text\":\"The second request remains open.\"});");
        const storedPacket = await f.db.test_get_packet.get<{ packet: string }>({ id: observation.turnId });
        const packet = JSON.parse(storedPacket!.packet);
        const receipts = logEntries(packet);
        const reply = receipts.find(({ repliedTo }) => Array.isArray(repliedTo) && repliedTo.includes(f.message("first")));
        assert.ok(reply, "the delivered reply is present in the next packet");
        assert.equal(Object.hasOwn(reply, "status"), false, "delivery success cannot masquerade as message completion");
        assert.equal(Object.hasOwn(reply, "metadata"), false, "the paired operation supplies authored metadata");
        assert.equal(reply.body, undefined, "the answer appears once, in the complete operation");
        assert.deepEqual(
            (JSON.parse(packetSection(packet, "emission-history")) as { arguments: unknown }).arguments,
            PlurnkParser.toMcpCall(parseDsl(rendered)[0]),
        );
        const arrivals = receipts.filter(({ origin }) => origin === "user");
        assert.equal(arrivals.length, 2);
        for (const arrival of arrivals) assert.equal(Object.hasOwn(arrival, "status"), false);
        const open = JSON.parse(packetSection(packet, "work")).messages as Array<{ path: string }>;
        assert.deepEqual(open.map(({ path }) => path), (verb === "send" ? arrivals : arrivals.slice(1)).map(({ resource }) => resource));

        const rows = await f.db.test_log_entries_by_turn.all<{ op: string; origin: string; status_rx: number; rx: string }>({ turn_id: result.turnId });
        const durable = rows.find(({ op, origin }) => op === verb && origin === "model");
        assert.equal(durable?.status_rx, 200);
        assert.equal(JSON.parse(durable.rx).status, 200);
    });
}

test("{§message-completion}: two independent final replies execute in one turn", async (t) => {
    const f = await setup(); t.after(() => f.db.close());
    await f.add("second");
    const completed = await f.turn([
        `await plurnk.done({"target":"${f.message("first")}","text":"First answer."});`,
        `await plurnk.done({"target":"${f.message("second")}","text":"Second answer."});`,
    ].join("\n\n"));
    assert.equal(completed.status, 200);
    assert.equal(await f.remaining(), 0);
    assert.deepEqual(await f.replies(), ["First answer.", "Second answer."]);
});

test("{§send} {§message-completion}: explicit multi-target arrays address only named messages once, preserve emission-history, and refuse wildcard globs (#1515)", async (t) => {
    const f = await setup(); t.after(() => f.db.close());
    await f.add("second");
    await f.add("third");
    await f.add("fourth");

    // Wildcard globs on message:// are refused (404) so `*` can never sweep open messages
    const firstUri = f.message("first");
    const sessionPrefix = firstUri.slice(0, firstUri.lastIndexOf("/") + 1);
    const wildcardAttempt = await f.turn(
        `plurnk.done(${JSON.stringify({ target: `${sessionPrefix}*`, text: "Wildcard sweep." })});`,
    );
    assert.equal(wildcardAttempt.outcomes.find(({ op }) => op === "done")?.status, 404);
    assert.equal(await f.remaining(), 4, "wildcard glob settles zero open messages");

    const threeTargets = [f.message("first"), f.message("second"), f.message("third")];
    const progressTurn = await f.turn(
        `plurnk.send(${JSON.stringify({ to: threeTargets, text: "Progress for three." })});`,
    );
    assert.equal(progressTurn.outcomes.find(({ op }) => op === "send")?.status, 200);
    assert.equal(await f.remaining(), 4, "send leaves open obligations open");
    assert.deepEqual(await f.replies(), ["Progress for three."], "body is recorded once, not duplicated per target");

    const settleThree = await f.turn(
        `plurnk.done(${JSON.stringify({ target: threeTargets, text: "Settled first three." })});`,
    );
    assert.equal(settleThree.outcomes.find(({ op }) => op === "done")?.status, 200);
    assert.equal(await f.remaining(), 1, "unnamed fourth message remains open");
    const storedPacket = await f.db.test_get_packet.get<{ packet: string }>({ id: settleThree.turnId });
    const packet = JSON.parse(storedPacket!.packet);
    const emissionHistoryLines = packetSection(packet, "emission-history")
        .trim()
        .split("\n")
        .filter((l) => l.trim().length > 0)
        .map((l) => JSON.parse(l) as { arguments: unknown });
    assert.deepEqual(
        emissionHistoryLines.at(-1)?.arguments,
        {
            server: "plurnk",
            tool: "send",
            aside: "",
            arguments: {
                target: threeTargets.join(","),
                text: "Progress for three.",
            },
        },
        "emission-history preserves all three targets without gaslighting",
    );

    const missingOne = await f.turn(
        `plurnk.done(${JSON.stringify({ target: [f.message("fourth"), "message://nobody/99"], text: "Should fail." })});`,
    );
    assert.equal(missingOne.outcomes.find(({ op }) => op === "done")?.status, 404);
    assert.equal(await f.remaining(), 1, "atomic 404 leaves fourth message unresolved");

    const finishFourth = await f.turn(
        `plurnk.done(${JSON.stringify({ target: f.message("fourth"), text: "Fourth settled." })});`,
    );
    assert.equal(finishFourth.status, 200);
    assert.equal(await f.remaining(), 0);
});

for (const count of [0, 1, 2]) {
    for (const verb of ["send", "done", "fail"] as const) {
        test(`{§message-completion}: targetless ${verb} with ${count} Open Messages`, async (t) => {
            const f = await setup(); t.after(() => f.db.close());
            await seedEntryWithChannel(f.db, { workspaceId: f.ids.workspaceId, pathname: "/evidence.txt", content: "Evidence." });
            if (count === 0) await f.turn(`await plurnk.read({"path":"workspace:///evidence.txt"});\n\nawait plurnk.done({"target":"${f.message("first")}","text":"First answer."});`);
            if (count === 2) await f.add("second");
            const before = await f.replies();
            const result = await f.turn(`await plurnk.${verb.toLowerCase()}({"text":"Implicit reply."});`);
            const delivery = result.outcomes.find(({ op }) => op === verb);
            if (count === 2) {
                assert.equal(delivery?.status, 400, "targetless reply with multiple Open Messages is refused");
                assert.equal(delivery?.problemType, "https://problems.plurnk.xyz/engine/dispatcher/send-target-required");
                assert.equal(await f.remaining(), 2);
                assert.deepEqual(await f.replies(), before);
                return;
            }
            assert.equal(delivery?.status, 200);
            assert.equal(await f.remaining(), count > 0 && verb !== "send" ? count - 1 : count);
            assert.deepEqual(await f.replies(), [...before, "Implicit reply."]);
            const rows = await f.db.test_log_entries_by_turn.all<{ op: string; origin: string; rx: string }>({ turn_id: result.turnId });
            const reply = rows.find(({ op, origin }) => op === verb && origin === "model");
            assert.deepEqual(JSON.parse(reply!.rx).repliedTo, [f.message("first")]);
            if (count === 0) {
                assert.equal(JSON.parse(reply!.rx).completion, undefined, "with none open, the reply is speech only");
                assert.equal((await f.db.message_completion_outcome.get<{ status: number }>({ loop_id: f.ids.loopId }))!.status, 200,
                    "the completed message keeps its outcome");
            }
        });
    }
}

test("{§message-completion}: targetless send, fail, or payload-bearing done in a loop with no published message are refused while payload-free done settles", async (t) => {
    for (const [verb, call] of [
        ["send", 'plurnk.send({"text":"Hello?"});'],
        ["send", "plurnk.send({});"],
        ["done", 'plurnk.done({"text":"Hello?"});'],
        ["fail", 'plurnk.fail({"text":"Hello?"});'],
        ["fail", "plurnk.fail({});"],
    ] as const) {
        const db = await openMigrated(); t.after(() => db.close());
        const workspaceId = await insertWorkspace(db, `message-completion-${crypto.randomUUID()}`);
        const sessionId = await insertSession(db, workspaceId, null, "bob");
        const loopId = await insertLoop(db, sessionId, 1);
        const engine = new Engine({ db, schemes: new SchemeRegistry(), mimetypes: DEFAULT_MIMETYPES });
        const result = await engine.runTurn({ workspaceId, sessionId, loopId, messages: [],
            provider: new Mock({ contextWindow: 100_000, responses: [mcpMockTurn(call)] }) });
        const delivery = result.outcomes.find(({ op }) => op === verb);
        assert.equal(delivery?.status, 400, call);
        assert.equal(delivery?.problemType, "https://problems.plurnk.xyz/engine/dispatcher/send-target-required");
    }

    for (const call of ["plurnk.done({});", "plurnk.done();"] as const) {
        const db = await openMigrated(); t.after(() => db.close());
        const workspaceId = await insertWorkspace(db, `message-completion-${crypto.randomUUID()}`);
        const sessionId = await insertSession(db, workspaceId, null, "bob");
        const loopId = await insertLoop(db, sessionId, 1);
        const engine = new Engine({ db, schemes: new SchemeRegistry(), mimetypes: DEFAULT_MIMETYPES });
        const provider = new Mock({
            contextWindow: 100_000,
            responses: [
                mcpMockTurn('plurnk.edit({"path":"workspace:///stream-note.txt","content":"ok"});'),
                mcpMockTurn(call),
            ],
        });
        const first = await engine.runTurn({ workspaceId, sessionId, loopId, messages: [], provider });
        assert.equal(first.status, 102, call);
        const second = await engine.runTurn({ workspaceId, sessionId, loopId, messages: [], provider });
        assert.equal(second.status, 200, call);
        const delivery = second.outcomes.find(({ op }) => op === "done");
        assert.equal(delivery?.status, 200, call);
        const rows = await db.test_log_entries_by_turn.all<{ op: string; origin: string; rx: string }>({ turn_id: second.turnId });
        const reply = rows.find(({ op, origin }) => op === "done" && origin === "model");
        assert.deepEqual(JSON.parse(reply!.rx).repliedTo, []);
        assert.equal(JSON.parse(reply!.rx).completion, undefined);
    }
});

test("{§message-completion}: zero-argument plurnk.done() resolves an Open Message and settles speech-only when none remain", async (t) => {
    const f = await setup(); t.after(() => f.db.close());
    await seedEntryWithChannel(f.db, { workspaceId: f.ids.workspaceId, pathname: "/evidence.txt", content: "Evidence." });
    const first = await f.turn('plurnk.read({"path":"workspace:///evidence.txt"});\n\nplurnk.done();');
    assert.equal(first.status, 102);
    assert.equal(await f.remaining(), 0);
    assert.deepEqual(await f.replies(), []);
    const second = await f.turn("plurnk.done();");
    assert.equal(second.status, 200);
    const rows = await f.db.test_log_entries_by_turn.all<{ op: string; origin: string; rx: string }>({ turn_id: second.turnId });
    const reply = rows.find(({ op, origin }) => op === "done" && origin === "model");
    assert.deepEqual(JSON.parse(reply!.rx).repliedTo, [f.message("first")]);
    assert.equal(JSON.parse(reply!.rx).completion, undefined);
});

test("{§message-completion}: targetless done with 0 Open Messages supersedes a 499 completion while send preserves it", async (t) => {
    const f = await setup(); t.after(() => f.db.close());
    await seedEntryWithChannel(f.db, { workspaceId: f.ids.workspaceId, pathname: "/evidence.txt", content: "Evidence." });
    assert.equal((await f.turn('plurnk.read({"path":"workspace:///evidence.txt"});\n\nplurnk.fail({"text":"Blocked."});')).status, 102);
    assert.equal((await f.db.message_completion_outcome.get<{ status: number }>({ loop_id: f.ids.loopId }))!.status, 499);
    assert.equal((await f.turn('plurnk.read({"path":"workspace:///evidence.txt"});\n\nplurnk.send({"text":"Retrying."});')).status, 102);
    assert.equal((await f.db.message_completion_outcome.get<{ status: number }>({ loop_id: f.ids.loopId }))!.status, 499, "send does not overwrite 499");
    const recovered = await f.turn('plurnk.done({"text":"Recovered."});');
    assert.equal(recovered.status, 200);
    assert.equal((await f.db.message_completion_outcome.get<{ status: number }>({ loop_id: f.ids.loopId }))!.status, 200, "done supersedes 499");
});

test("{§message-completion}: targetless replies with 0 Open Messages route to the most recent message for a single sender principal and guard multi-principal loops", async (t) => {
    for (const [samePrincipal, verb, call, expectedStatus] of [
        [true, "send", 'plurnk.send({"text":"Follow-up."});', 200],
        [true, "done", 'plurnk.done({"text":"Follow-up."});', 200],
        [true, "done", "plurnk.done();", 200],
        [true, "fail", 'plurnk.fail({"text":"Follow-up."});', 200],
        [false, "done", "plurnk.done();", 200],
        [false, "fail", "plurnk.fail({});", 200],
        [false, "send", "plurnk.send({});", 200],
        [false, "send", 'plurnk.send({"text":"Ambiguous."});', 400],
        [false, "done", 'plurnk.done({"text":"Ambiguous."});', 400],
        [false, "fail", 'plurnk.fail({"text":"Ambiguous."});', 400],
    ] as const) {
        const db = await openMigrated(); t.after(() => db.close());
        const workspaceId = await insertWorkspace(db, `message-completion-0-open-${crypto.randomUUID()}`);
        const sessionId = await insertSession(db, workspaceId, null, "alice");
        const loopId = await insertLoop(db, sessionId, 1);
        const engine = new Engine({ db, schemes: new SchemeRegistry(), mimetypes: DEFAULT_MIMETYPES });
        await seedEntryWithChannel(db, { workspaceId, pathname: "/evidence.txt", content: "Evidence." });
        await engine.injectIntoLoop(loopId, "First.", [], "acp://alice/sessions/1%23alice/messages/m1", {}, "message://alice/0D");
        await engine.injectIntoLoop(
            loopId,
            "Second.",
            [],
            samePrincipal
                ? "acp://alice/sessions/1%23alice/messages/m2"
                : "acp://bob/sessions/1%23alice/messages/m2",
            {},
            "message://alice/0E",
        );
        const firstKey = (await db.message_source_by_address.get<{ key_path: string }>({ workspace_id: workspaceId, path: "message://alice/0D" }))!.key_path;
        const secondKey = (await db.message_source_by_address.get<{ key_path: string }>({ workspace_id: workspaceId, path: "message://alice/0E" }))!.key_path;
        const runTurn = (content: string) => engine.runTurn({
            workspaceId, sessionId, loopId, messages: [],
            provider: new Mock({ contextWindow: 100_000, responses: [mcpMockTurn(content)] }),
        });
        assert.equal((await runTurn([
            'plurnk.read({"path":"workspace:///evidence.txt"});',
            `plurnk.done({"target":"${firstKey}","text":"First done."});`,
            `plurnk.done({"target":"${secondKey}","text":"Second done."});`,
        ].join("\n\n"))).status, 102);
        assert.equal((await db.message_unanswered_count.get<{ count: number }>({ loop_id: loopId }))!.count, 0);

        const settled = await runTurn(call);
        const delivery = settled.outcomes.find(({ op }) => op === verb);
        assert.equal(delivery?.status, expectedStatus, `${samePrincipal ? "same" : "distinct"}:${call}`);
        if (expectedStatus === 400) {
            assert.equal(delivery?.problemType, "https://problems.plurnk.xyz/engine/dispatcher/send-target-required");
            continue;
        }
        const rows = await db.test_log_entries_by_turn.all<{ op: string; origin: string; rx: string }>({ turn_id: settled.turnId });
        const reply = rows.find(({ op, origin }) => op === verb && origin === "model");
        assert.deepEqual(JSON.parse(reply!.rx).repliedTo, samePrincipal ? [secondKey] : []);
    }
});

test("{§message-completion}: progress and consecutive completions consume the queue when one Open Message remains", async (t) => {
    const f = await setup(); t.after(() => f.db.close());
    await f.add("second");
    const result = await f.turn([
        `await plurnk.send({"target":"${f.message("first")}","text":"First progress."});`,
        `await plurnk.done({"target":"${f.message("first")}","text":"First answer."});`,
        "await plurnk.send({\"text\":\"Second progress.\"});",
        "await plurnk.fail({\"text\":\"Second cancelled.\"});",
    ].join("\n\n"));
    assert.equal(result.status, 200);
    assert.equal(await f.remaining(), 0);
    const rows = await f.db.test_log_entries_by_turn.all<{ op: string; origin: string; rx: string }>({ turn_id: result.turnId });
    assert.deepEqual(rows.filter(({ op, origin }) => (op === "send" || op === "done" || op === "fail") && origin === "model").map(({ rx }) => JSON.parse(rx).repliedTo),
        [[f.message("first")], [f.message("first")], [f.message("second")], [f.message("second")]]);
});

test("{§message-completion}: corrections name an already-resolved message explicitly", async (t) => {
    const f = await setup(); t.after(() => f.db.close());
    await seedEntryWithChannel(f.db, { workspaceId: f.ids.workspaceId, pathname: "/evidence.txt", content: "New evidence." });
    assert.equal((await f.turn(`await plurnk.read({"path":"workspace:///evidence.txt"});\n\nawait plurnk.done({"text":"Initial answer."});`)).status, 102);
    assert.equal((await f.turn(`await plurnk.done({"target":"${f.message("first")}","text":"Corrected answer."});`)).status, 200);
    assert.deepEqual(await f.replies(), ["Initial answer.", "Corrected answer."]);
});

for (const tail of ["", "await plurnk.note({\"text\":\"The result is sufficient.\"});", "await plurnk.kill({\"path\":\"log:///**/read\"});"]) {
    test(`{§loop-completion}: late results retain the answer and settle after ${tail || "no further operations"}`, async (t) => {
        const f = await setup(); t.after(() => f.db.close());
        await seedEntryWithChannel(f.db, { workspaceId: f.ids.workspaceId, scheme: "workspace", pathname: "/evidence.txt",
            channel: "body", content: "Late evidence.", mimetype: "text/plain", state: "static" });
        const first = await f.turn(["await plurnk.read({\"path\":\"workspace:///evidence.txt\"});", "await plurnk.done({\"text\":\"The deliverable.\"});"].join("\n\n"));
        assert.equal(first.status, 102, "the READ receipt requires an observation turn");
        assert.equal(await f.remaining(), 0, "the delivered final reply resolved its messages already");
        assert.deepEqual(await f.replies(), ["The deliverable."], "the answer is not withheld");
        assert.equal((await f.turn(tail)).status, 200);
        assert.deepEqual(await f.replies(), ["The deliverable."], "settlement neither repeats nor erases the answer");
    });
}

test("{§loop-completion}: empty output with an unresolved message is recovery", async (t) => {
    const f = await setup(); t.after(() => f.db.close());
    const result = await f.turn("");
    assert.equal(result.status, 102);
    assert.equal(result.emptyTurn, true);
    assert.equal(await f.remaining(), 1);
});

test("{§message-completion}: empty completion resolves without replacing earlier speech", async (t) => {
    const f = await setup(); t.after(() => f.db.close());
    await f.turn(`await plurnk.send({"target":"${f.message("first")}","text":"Delivered answer."});`);
    assert.equal((await f.turn("await plurnk.done({});")).status, 200);
    assert.equal(await f.remaining(), 0);
    assert.deepEqual((await f.replies()).filter(Boolean), ["Delivered answer."]);
});

test("{§loop-completion}: new operations after final replies create new observation obligations", async (t) => {
    const f = await setup(); t.after(() => f.db.close());
    await seedEntryWithChannel(f.db, { workspaceId: f.ids.workspaceId, scheme: "workspace", pathname: "/evidence.txt",
        channel: "body", content: "Inspect again.", mimetype: "text/plain", state: "static" });
    const read = "await plurnk.read({\"path\":\"workspace:///evidence.txt\"});";
    assert.equal((await f.turn(`await plurnk.done({"text":"Answer."});\n\n${read}`)).status, 102);
    assert.equal((await f.turn(read)).status, 102);
    assert.equal((await f.turn("")).status, 200);
});

test("{§loop-completion}: final replies join held work without cancelling it", async (t) => {
    const f = await setup(); t.after(() => f.db.close());
    const childLoop = await holdChild(f.db, f.ids.workspaceId, f.ids.sessionId);
    assert.equal((await f.turn("await plurnk.done({\"text\":\"Answer while the child finishes.\"});")).status, 202);
    assert.equal(await f.remaining(), 0);
    assert.equal((await f.db.lifecycle_loop_status.get<{ status: number }>({ loop_id: childLoop }))!.status, 102);
});

for (const [verb, code] of [["done", 200], ["fail", 499]] as const) {
    test(`{§message-completion}: ${verb} leaves child and stream work alive until normal settlement`, async (t) => {
        const f = await setup(); t.after(() => f.db.close());
        const childLoop = await holdChild(f.db, f.ids.workspaceId, f.ids.sessionId);
        const entry = await seedEntryWithChannel(f.db, { workspaceId: f.ids.workspaceId, scheme: "exec", pathname: "/sh/11111111", channel: "stdout", state: "active", output: true });
        const stream = await f.db.open_subscription.get<{ id: number }>({ session_id: f.ids.sessionId, entry_id: entry, scheme: "exec", handle: "fixture-live", published_channel: null, source: null });
        assert.ok(stream);
        const held = () => f.db.session_live_obligations.get<{ streams: number; sessions: number }>({ session_id: f.ids.sessionId });
        assert.equal((await f.turn(`await plurnk.${verb.toLowerCase()}({"text":"Outcome delivered."});`)).status, 202);
        assert.deepEqual(await held(), { streams: 1, sessions: 1 }, "message resolution cancels neither obligation");
        const lifecycle = new LoopLifecycle(f.db);
        await lifecycle.finish(childLoop, { status: 200 });
        await f.db.close_subscription.run({ subscription_id: stream.id, status: 200, result: JSON.stringify({ status: 200 }), channel_results: "{}" });
        assert.deepEqual(await held(), { streams: 0, sessions: 0 });
        assert.equal(await lifecycle.wake(f.ids.loopId), true);
        assert.equal((await f.db.drain_claim_next_loop.get<{ id: number }>({ session_id: f.ids.sessionId }))?.id, f.ids.loopId);
        assert.equal((await f.turn("")).status, code, "the next packet observes normal settlement before the message outcome concludes the loop");
        assert.equal(await lifecycle.status(childLoop), 200, "parent cancellation does not rewrite the child's success");
    });
}

test("{§message-completion}: an attachment-only completion retains its deliverable", async (t) => {
    const f = await setup(); t.after(() => f.db.close());
    await seedEntryWithChannel(f.db, { workspaceId: f.ids.workspaceId, pathname: "/report.txt", content: "Final report." });
    assert.equal((await f.turn("await plurnk.done({\"attachments\":[\"workspace:///report.txt\"]});")).status, 200);
    assert.equal(await f.remaining(), 0);
    const history = await f.db.message_history.all<{ direction: string; body: string; evidence: string }>({
        workspace_id: f.ids.workspaceId, session_id: f.ids.sessionId, loop_id: f.ids.loopId,
    });
    const replies = history.filter(({ direction }) => direction === "outbound");
    assert.equal(replies.length, 1);
    assert.equal(replies[0].body, "");
    assert.deepEqual(JSON.parse(replies[0].evidence).attachments.map(({ target, name }: { target: string; name: string }) => ({ target, name })),
        [{ target: "workspace:///report.txt", name: "report.txt" }]);
});

test("{§message-completion}: a later request stays open after an earlier final reply", async (t) => {
    const f = await setup(); t.after(() => f.db.close());
    await f.add("second");
    assert.equal((await f.turn(`await plurnk.done({"target":"${f.message("first")}","text":"First answer."});`)).status, 102);
    assert.equal(await f.remaining(), 1);
    assert.equal((await f.turn("")).status, 102);
    assert.equal((await f.turn(`await plurnk.done({"target":"${f.message("second")}","text":"Second answer."});`)).status, 200);
});

for (const [verbs, expected] of [[["fail", "fail"], 499], [["fail", "done"], 200], [["done", "fail"], 200]] as const) {
    test(`{§message-completion}: message outcomes ${verbs.join("+")} settle as ${expected}`, async (t) => {
        const f = await setup(); t.after(() => f.db.close());
        await f.add("second");
        const result = await f.turn([
            `await plurnk.${verbs[0].toLowerCase()}(${JSON.stringify({ target: f.message("first"), text: "First outcome." })});`,
            `await plurnk.${verbs[1].toLowerCase()}(${JSON.stringify({ target: f.message("second"), text: "Second outcome." })});`,
        ].join("\n\n"));
        assert.equal(result.status, expected);
        assert.equal(await f.remaining(), 0);
        assert.deepEqual(await f.replies(), ["First outcome.", "Second outcome."]);
    });
}

test("{§message-completion}: a corrected completion wins without ordinary progress reopening it", async (t) => {
    const f = await setup(); t.after(() => f.db.close());
    await f.add("second");
    await f.turn(`await plurnk.fail({"target":"${f.message("first")}","text":"Cannot yet deliver."});`);
    await f.turn(`await plurnk.done({"target":"${f.message("first")}","text":"Found the answer."});`);
    await f.turn(`await plurnk.send({"target":"${f.message("first")}","text":"Additional context."});`);
    assert.equal(await f.remaining(), 1);
    assert.equal((await f.turn(`await plurnk.fail({"target":"${f.message("second")}","text":"Cancelled."});`)).status, 200);
});

for (const [label, toolCall] of [
    ["SEND [whitespace attachment]", { server: "plurnk", tool: "send", arguments: { attachments: ["   "], text: "Not delivered." } }],
    ["DONE [whitespace attachment]", { server: "plurnk", tool: "done", arguments: { attachments: ["   "], text: "Not delivered." } }],
    ["FAIL [whitespace attachment]", { server: "plurnk", tool: "fail", arguments: { attachments: ["   "], text: "Not delivered." } }],
    ['DONE [{"attachments":["workspace:///missing.pdf"]}]', { server: "plurnk", tool: "done", arguments: { attachments: ["workspace:///missing.pdf"], text: "Not delivered." } }],
] as const) {
    test(`{§message-completion}: failed reply ${label} leaves its message unresolved`, async (t) => {
        const f = await setup(); t.after(() => f.db.close());
        const result = await f.engine.runTurn({
            ...f.ids,
            messages: [],
            provider: new Mock({
                contextWindow: 100_000,
                responses: [{
                    assistant: {
                        content: "Attempting reply.",
                        reasoning: null,
                        toolCalls: [{ index: 0, id: "bad_reply", type: "function", name: "mcp", arguments: JSON.stringify(toolCall) }],
                    },
                }],
            }),
        });
        assert.equal(result.status, 102);
        assert.ok(result.outcomes.some(({ status }) => status >= 400));
        assert.equal(await f.remaining(), 1);
        assert.deepEqual(await f.replies(), []);
    });
}

for (const finishReason of ["length", "content_filter", "tool_calls"] as const) {
    test(`{§loop-completion}: ${finishReason} cannot close an otherwise resolved loop`, async (t) => {
        const f = await setup(); t.after(() => f.db.close());
        await seedEntryWithChannel(f.db, { workspaceId: f.ids.workspaceId, scheme: "workspace", pathname: "/evidence.txt",
            channel: "body", content: "Evidence.", mimetype: "text/plain", state: "static" });
        await f.turn(`await plurnk.read({"path":"workspace:///evidence.txt"});\n\nawait plurnk.done({"text":"Answer."});`);
        assert.equal((await f.turn("", "", finishReason)).status, 102);
        assert.equal((await f.turn("")).status, 200);
    });
}

const omittedCases: Array<[string, MockResponse]> = [
    [
        "malformed copy arguments",
        {
            assistant: {
                content: "",
                reasoning: null,
                finishReason: "tool_calls",
                toolCalls: [{ index: 0, id: "bad_copy", type: "function", name: "mcp", arguments: JSON.stringify({ server: "plurnk", tool: "copy", arguments: { from: "workspace:///evidence.txt" } }) }],
            },
        },
    ],
    [
        "non-mcp wire tool call",
        {
            assistant: {
                content: "",
                reasoning: null,
                finishReason: "tool_calls",
                toolCalls: [{ index: 0, id: "bad_tool", type: "function", name: "reed", arguments: JSON.stringify({ path: "workspace:///evidence.txt" }) }],
            },
        },
    ],
    [
        "admitted note beside malformed copy",
        {
            assistant: {
                content: "",
                reasoning: null,
                finishReason: "tool_calls",
                toolCalls: [
                    ...mcpToolCalls("await plurnk.note({\"text\":\"Inspect more evidence.\"});"),
                    { index: 1, id: "bad_copy_2", type: "function", name: "mcp", arguments: JSON.stringify({ server: "plurnk", tool: "copy", arguments: { from: "workspace:///evidence.txt" } }) },
                ],
            },
        },
    ],
];
for (const [label, malformed] of omittedCases) {
    test(`{§loop-completion}: omitted operation cannot certify settlement: ${label}`, async (t) => {
        const f = await setup(); t.after(() => f.db.close());
        await seedEntryWithChannel(f.db, { workspaceId: f.ids.workspaceId, pathname: "/evidence.txt", content: "Evidence." });
        assert.equal((await f.turn(`await plurnk.read({"path":"workspace:///evidence.txt"});\n\nawait plurnk.done({"text":"Answer."});`)).status, 102);
        const omitted = await f.engine.runTurn({
            ...f.ids,
            messages: [],
            provider: new Mock({ contextWindow: 100_000, responses: Array.from({ length: 4 }, () => malformed) }),
        });
        assert.equal(omitted.status, 102, "omitted work requires another opportunity to act");
        assert.equal((await f.turn("")).status, 200, "the diagnostic does not create a lasting acknowledgement state");
    });
}

test("{§loop-completion}: an admitted syntax recovery does not withhold completion", async (t) => {
    const f = await setup(); t.after(() => f.db.close());
    const result = await f.turn("await plurnk.done({\"text\":\"Answer.\"});");
    assert.equal(result.status, 200);
    assert.deepEqual(await f.replies(), ["Answer."]);
});
});

describe("reply-completion", () => {
const response = (content: string, reasoning: string | null = null, prose?: string): MockResponse =>
    mcpMockTurn(content, { reasoning, ...(prose === undefined ? {} : { content: prose }) });
const setup = async (responses: MockResponse[]) => {
    const db = await openMigrated();
    const workspaceId = await insertWorkspace(db, `reply-completion-${crypto.randomUUID()}`);
    const sessionId = await insertSession(db, workspaceId, null, "alice");
    const loopId = await insertLoop(db, sessionId, 1);
    const notices: Notice[] = [];
    const engine = new Engine({ db, schemes: new SchemeRegistry(), mimetypes: DEFAULT_MIMETYPES, noticeNotify: (_id, payload) => notices.push(payload.notice) });
    await engine.injectIntoLoop(loopId, "Answer the question.", [], "acp://operator/threads/alice/messages/question");
    const provider = new Mock({ contextWindow: 100_000, responses });
    return { db, engine, provider, workspaceId, sessionId, loopId, notices,
        turn: () => engine.runTurn({ provider, workspaceId, sessionId, loopId, messages: [] }),
        history: () => db.message_history.all<{ direction: string; body: string }>({ workspace_id: workspaceId, session_id: sessionId, loop_id: loopId }),
    };
};
const speech = async (f: Awaited<ReturnType<typeof setup>>) => (await f.history())
    .filter(({ direction, body }) => direction === "outbound" && body.trim().length > 0).map(({ body }) => body);

test("{§mcp-expressions}: ordinary EDIT, progress SEND and final DONE execute without framing notices", async (t) => {
    const f = await setup([
        response("await plurnk.edit({\"path\":\"workspace:///kept.md\",\"content\":\"Retained.\"});"),
        response("await plurnk.send({\"text\":\"Progress delivered.\"});"),
        response("await plurnk.done({\"text\":\"Verified.\"});"),
    ]);
    t.after(() => f.db.close());
    for (const status of [102, 102, 200]) {
        const turn = await f.turn();
        assert.equal(turn.status, status);
        assert.equal(turn.emptyTurn, false);
        const rows = await f.db.test_log_entries_by_turn.all<{ status_rx: number }>({ turn_id: turn.turnId });
        assert.equal(rows.some(({ status_rx }) => status_rx >= 400), false);
    }
    assert.equal(f.notices.some(({ message }) => message?.includes("backticks")), false);
    assert.equal((await f.db.test_get_channel_by_pathname.get({ pathname: "/kept.md", name: "body" }))?.content, "Retained.");
    assert.deepEqual(await speech(f), ["Progress delivered.", "Verified."]);
});

for (const shape of ["nested", "prose"] as const) {
    test(`{§expression-boundaries}: a ${shape} deletion example is not executed`, async (t) => {
        const example = "await plurnk.kill({\"path\":\"workspace:///kept.md\"});";
        const answer = `Example only:\n${example}\nNothing was deleted.`;
        const secondTurn = shape === "nested"
            ? response(`await plurnk.done({"text":${JSON.stringify(answer)}});`)
            : response("await plurnk.done({\"text\":\"Done.\"});", null, example);
        const f = await setup([response("await plurnk.edit({\"path\":\"workspace:///kept.md\",\"content\":\"Retained.\"});"), secondTurn]);
        t.after(() => f.db.close());
        assert.equal((await f.turn()).status, 102);
        const final = await f.turn();
        assert.equal(final.status, 200);
        assert.equal((await f.db.test_get_channel_by_pathname.get({ pathname: "/kept.md", name: "body" }))?.content, "Retained.");
        assert.deepEqual(await speech(f), [shape === "nested" ? answer : "Done."]);
        assert.equal((await f.db.test_log_entries_by_turn.all<{ op: string }>({ turn_id: final.turnId })).some(({ op }) => op === "kill"), false);
    });
}

test("{§outside-text}: assistant prose is not silently promoted to speech by a later completion", async (t) => {
    const f = await setup([{ assistant: { content: "42.", reasoning: null } }, response("await plurnk.done({});")]);
    t.after(() => f.db.close());
    const first = await f.turn();
    assert.equal(first.status, 102);
    assert.equal(first.emptyTurn, false);
    assert.equal((await f.turn()).status, 200);
    assert.deepEqual(await speech(f), []);
});

for (const completionFirst of [false, true]) {
    for (const settlementCall of ['plurnk.done({"text":""})', "plurnk.done({})", ""]) {
        test(`{§loop-completion}: EDIT ${completionFirst ? "after" : "before"} a final reply still runs, requires observation, and settles via ${settlementCall || "empty turn"}`, async (t) => {
            const edit = "await plurnk.edit({\"path\":\"workspace:///answer\",\"content\":\"42\"});";
            const reply = "await plurnk.done({\"text\":\"Delivered answer.\"});";
            const f = await setup([response((completionFirst ? [reply, edit] : [edit, reply]).join("\n\n")), response(settlementCall)]);
            t.after(() => f.db.close());
            const first = await f.turn();
            assert.equal(first.status, 102);
            assert.deepEqual(await speech(f), ["Delivered answer."], "delivery does not wait for observation");
            assert.equal((await f.db.test_get_channel_by_pathname.get({ pathname: "/answer", name: "body" }))?.content, "42");
            assert.ok(f.notices.some(({ message, directive }) =>
                message === "All Open Work resolved; 1 unread log receipt delivered above."
                && directive === "Respond with no tool calls (or only a note) to conclude."));
            const second = await f.turn();
            assert.equal(second.status, 200);
            const packet = JSON.parse((await f.db.test_get_packet.get<{ packet: string }>({ id: second.turnId }))!.packet);
            assert.deepEqual(JSON.parse(packetSection(packet, "notices")), [{
                level: "info",
                kind: "results_pending",
                source: "engine:turn",
                directive: "Respond with no tool calls (or only a note) to conclude.",
                message: "All Open Work resolved; 1 unread log receipt delivered above.",
            }]);
            assert.deepEqual(await speech(f), ["Delivered answer."], "settlement does not replay or erase the reply");
        });
    }

    test(`{§loop-completion}: multiple unread receipts ${completionFirst ? "after" : "before"} completion report exact plural receipt count`, async (t) => {
        const edit = 'plurnk.edit({"path":"workspace:///answer","content":"42"});';
        const read = 'plurnk.read({"path":"workspace:///answer"});';
        const reply = 'plurnk.done({"text":"Delivered answer."});';
        const f = await setup([response((completionFirst ? [reply, edit, read] : [edit, read, reply]).join("\n\n")), response('plurnk.done({"text":""})')]);
        t.after(() => f.db.close());
        assert.equal((await f.turn()).status, 102);
        assert.ok(f.notices.some(({ message, directive }) =>
            message === "All Open Work resolved; 2 unread log receipts delivered above."
            && directive === "Respond with no tool calls (or only a note) to conclude."));
        const second = await f.turn();
        assert.equal(second.status, 200);
        const packet = JSON.parse((await f.db.test_get_packet.get<{ packet: string }>({ id: second.turnId }))!.packet);
        assert.deepEqual(JSON.parse(packetSection(packet, "notices")), [{
            level: "info",
            kind: "results_pending",
            source: "engine:turn",
            directive: "Respond with no tool calls (or only a note) to conclude.",
            message: "All Open Work resolved; 2 unread log receipts delivered above.",
        }]);
    });

    test(`{§loop-completion}: curation ${completionFirst ? "after" : "before"} completion runs without extending the loop`, async (t) => {
        const curate = "await plurnk.kill({\"path\":\"log:///**/note\"});";
        const reply = "await plurnk.done({\"text\":\"42.\"});";
        const f = await setup([response("await plurnk.note({\"text\":\"Disposable scratch.\"});"), response((completionFirst ? [reply, curate] : [curate, reply]).join("\n\n"))]);
        t.after(() => f.db.close());
        assert.equal((await f.turn()).status, 102);
        assert.equal((await f.turn()).status, 200);
        assert.deepEqual(await speech(f), ["42."]);
        assert.equal((await f.db.engine_render_log.all<{ op: string }>({ session_id: f.sessionId })).some(({ op }) => op === "note"), false);
    });
}

for (const body of [null, "", " \n\t"]) {
    test(`{§message-completion}: empty reply ${JSON.stringify(body)} resolves without inventing speech`, async (t) => {
        const f = await setup([response(`await plurnk.done({"text":${JSON.stringify(body)}});`)]);
        t.after(() => f.db.close());
        const turn = await f.turn();
        assert.equal(turn.status, 200);
        assert.equal(turn.emptyTurn, false);
        assert.equal(await new LoopLifecycle(f.db).status(f.loopId), 200);
        assert.deepEqual(await speech(f), []);
        assert.deepEqual((await f.history()).filter(({ direction }) => direction === "inbound").map((message) => message.body), ["Answer the question."]);
        assert.deepEqual((await f.history()).filter(({ direction }) => direction === "outbound"), [], "the completion fact is not an empty outbound message");
        assert.equal((await f.db.message_unanswered_count.get({ loop_id: f.loopId }))?.count, 0);
    });
}

for (const stage of ["inference", "terminal transition"] as const) {
    test(`{§message-arrival}: a reply cannot resolve an unseen message arriving during ${stage}`, async (t) => {
        const f = await setup([response("await plurnk.done({});"), response("await plurnk.done({});")]);
        t.after(() => f.db.close());
        let injected = false;
        const inject = async () => {
            if (injected) return;
            injected = true;
            await f.engine.injectIntoLoop(f.loopId, "A later request.");
        };
        if (stage === "inference") {
            const generate = f.provider.generate.bind(f.provider);
            t.mock.method(f.provider, "generate", async (...args: Parameters<Mock["generate"]>) => { await inject(); return generate(...args); });
        } else {
            const finish = LoopLifecycle.prototype.finish;
            t.mock.method(LoopLifecycle.prototype, "finish", async function (this: LoopLifecycle, ...args: Parameters<LoopLifecycle["finish"]>) {
                if (args[0] === f.loopId) await inject();
                return finish.apply(this, args);
            });
        }
        assert.equal((await f.turn()).status, 102);
        assert.equal((await f.db.message_unanswered_count.get({ loop_id: f.loopId }))?.count, 1);
        assert.equal((await f.turn()).status, 200);
        assert.match(JSON.stringify(f.provider.received[1]), /A later request\./u);
        assert.deepEqual(await speech(f), []);
    });
}

test("{§loop-completion}: a reasoning NOTE does not extend a resolved loop", async (t) => {
    const f = await setup([response("await plurnk.done({\"text\":\"42.\"});", "await plurnk.note({\"text\":\"Arithmetic verified.\"});")]);
    t.after(() => f.db.close());
    assert.equal((await f.turn()).status, 200);
    assert.deepEqual(await speech(f), ["42."]);
});

for (const [header, call, status] of [
    ["SEND (reasoning://alice/1/1)", 'await plurnk.send({"target":"reasoning://alice/1/1"});', 400],
    ["KILL (log:///9/9/9)", 'await plurnk.kill({"path":"log:///9/9/9"});', 404],
] as const) {
    test(`{§loop-completion}: failure of ${header} requires observation but never withholds a successful reply`, async (t) => {
        const f = await setup([response(`${call}\n\nawait plurnk.done({"text":"Answer."});`), response("")]);
        t.after(() => f.db.close());
        const first = await f.turn();
        assert.equal(first.status, 102);
        assert.deepEqual(await speech(f), ["Answer."]);
        assert.ok((await f.db.test_log_entries_by_turn.all<{ status_rx: number }>({ turn_id: first.turnId })).some(({ status_rx }) => status_rx === status));
        assert.equal((await f.turn()).status, 200);
    });
}

test("{§loop-completion}: omitted operations prevent settlement and an omitted reply resolves nothing", async (t) => {
    const previous = process.env.PLURNK_SERVICE_MAX_COMMANDS;
    process.env.PLURNK_SERVICE_MAX_COMMANDS = "1";
    t.after(() => { if (previous === undefined) delete process.env.PLURNK_SERVICE_MAX_COMMANDS; else process.env.PLURNK_SERVICE_MAX_COMMANDS = previous; });
    const f = await setup([response(["await plurnk.note({\"text\":\"Kept.\"});", "await plurnk.note({\"text\":\"Omitted.\"});", "await plurnk.done({\"text\":\"Not delivered.\"});"].join("\n\n")), response("await plurnk.done({\"text\":\"Reviewed.\"});")]);
    t.after(() => f.db.close());
    const first = await f.turn();
    assert.equal(first.status, 102);
    assert.deepEqual(await speech(f), []);
    assert.equal((await f.db.message_unanswered_count.get({ loop_id: f.loopId }))?.count, 1);
    assert.ok((await f.db.test_log_entries_by_turn.all<{ status_rx: number; rx: string }>({ turn_id: first.turnId }))
        .some(({ status_rx, rx }) => status_rx === 429 && JSON.parse(rx).problem?.omittedOperations === 2));
    assert.equal((await f.turn()).status, 200);
    assert.deepEqual(await speech(f), ["Reviewed."]);
});

test("{§outside-text} {§operation-results}: a continuing turn performing only note(s) while Open Messages remain unresolved emits informational open_messages_unresolved notice (#1481)", async (t) => {
    const proseTurn = (content: string): MockResponse => ({ assistant: { content, reasoning: null } });
    const f1 = await setup([proseTurn("Four."), response('plurnk.done({"text":"Four."})')]);
    t.after(() => f1.db.close());
    const t1 = await f1.turn();
    assert.equal(t1.status, 102);
    assert.ok(f1.notices.some((n) =>
        n.kind === "open_messages_unresolved"
        && n.level === "info"
        && n.message === "Only `note` performed; Open Messages remain unresolved."
        && n.directive === 'mcp({ server: "plurnk", tool: "done", aside: "...", arguments: { text: "..." } })'));
    const t2 = await f1.turn();
    assert.equal(t2.status, 200);
    const p2 = JSON.parse((await f1.db.test_get_packet.get<{ packet: string }>({ id: t2.turnId }))!.packet);
    assert.deepEqual(JSON.parse(packetSection(p2, "notices")), [{
        level: "info",
        kind: "open_messages_unresolved",
        source: "engine:turn",
        directive: 'mcp({ server: "plurnk", tool: "done", aside: "...", arguments: { text: "..." } })',
        message: "Only `note` performed; Open Messages remain unresolved.",
    }]);

    const fNoteTool = await setup([
        response('plurnk.note({"text":"Thinking through both."})'),
        response('plurnk.done({"target":"message://alice/00","text":"Four."})\n\nplurnk.done({"target":"message://alice/second","text":"Six."})'),
    ]);
    t.after(() => fNoteTool.db.close());
    await fNoteTool.engine.injectIntoLoop(
        fNoteTool.loopId,
        "What is three plus three?",
        [],
        "session://lead",
        {},
        "message://alice/second",
        await sendingOperation(fNoteTool.db, fNoteTool.loopId),
    );
    const m1 = await fNoteTool.turn();
    assert.equal(m1.status, 102);
    assert.ok(fNoteTool.notices.some((n) =>
        n.kind === "open_messages_unresolved"
        && n.level === "info"
        && n.message === "Only `note` performed; Open Messages remain unresolved."
        && n.directive === 'mcp({ server: "plurnk", tool: "done", aside: "...", arguments: { text: "..." } })'));
});

for (const verb of ["send", "done", "fail"] as const) {
    for (const callerRole of ["sender-forging-recipient", "third-party-session"] as const) {
        test(`{§message-completion}: mailbox sovereignty refuses cross-session ${verb} (${callerRole}) with 403 message-not-owned`, async (t) => {
            const db = await openMigrated();
            t.after(() => db.close());
            const workspaceId = await insertWorkspace(db, `sovereignty-${verb}-${callerRole}-${crypto.randomUUID()}`);
            const mainId = await insertSession(db, workspaceId, null, "main");
            const senderId = await insertSession(db, workspaceId, mainId, "branch");
            const thirdId = await insertSession(db, workspaceId, null, "bystander");
            const mainLoop = await insertLoop(db, mainId, 1, "Coordinate audit.");
            const senderLoop = await insertLoop(db, senderId, 1, "Run branch audit.");
            const thirdLoop = await insertLoop(db, thirdId, 1, "Observe.");
            const engine = new Engine({ db, schemes: new SchemeRegistry() });

            await engine.injectIntoLoop(mainLoop, "Findings from branch.", [], "session://branch", {}, undefined, await sendingOperation(db, senderLoop));
            await engine.runTurn({
                workspaceId, sessionId: mainId, loopId: mainLoop, messages: [],
                provider: new Mock({ contextWindow: 100_000, responses: [mcpMockTurn('await plurnk.note({"text":"Seen branch report."});')] }),
            });
            const msgs = await db.message_source_resources.all<{ path: string; body: string }>({
                workspace_id: workspaceId, scheme: "message", target: null,
            });
            const mainMsgPath = msgs.find(({ body }) => body === "Findings from branch.")!.path;
            assert.equal(mainMsgPath, "message://main/01");

            const actorId = callerRole === "sender-forging-recipient" ? senderId : thirdId;
            const actorLoop = callerRole === "sender-forging-recipient" ? senderLoop : thirdLoop;
            const actorName = callerRole === "sender-forging-recipient" ? "branch" : "bystander";

            // Case 1: caller still holds its own Open Message -> recovery names caller's own message://<self>/00.
            const first = await engine.runTurn({
                workspaceId, sessionId: actorId, loopId: actorLoop, messages: [],
                provider: new Mock({ contextWindow: 100_000, responses: [mcpMockTurn(`await plurnk.${verb}({"target":"${mainMsgPath}","text":"Forged."});`)] }),
            });
            assert.equal(first.status, 102);
            assert.deepEqual(first.outcomes, [{
                op: verb,
                status: 403,
                problemType: "https://problems.plurnk.xyz/engine/dispatcher/message-not-owned",
            }]);
            const row1 = (await db.test_log_entries_by_turn.all<{ op: string; status_rx: number; rx: string }>({ turn_id: first.turnId }))
                .find((r) => r.op === verb && r.status_rx === 403);
            assert.ok(row1);
            const problem1 = JSON.parse(row1.rx).problem;
            assert.equal(problem1.detail, `${mainMsgPath} belongs to session://main; ${verb} addresses only this session's messages.`);
            assert.equal(
                problem1.recovery,
                `mcp({ server: "plurnk", tool: "${verb}", aside: "...", arguments: { target: "message://${actorName}/00", text: "..." } })`,
            );
            assert.equal((await db.message_unanswered_count.get<{ count: number }>({ loop_id: mainLoop }))?.count, 2, "zero completions forged on main");

            // Case 2: once caller completes its own Open Message, a subsequent cross-session target omits recovery.
            const second = await engine.runTurn({
                workspaceId, sessionId: actorId, loopId: actorLoop, messages: [],
                provider: new Mock({
                    contextWindow: 100_000,
                    responses: [mcpMockTurn(`await plurnk.done({"target":"message://${actorName}/00","text":"Own reply."});\n\nawait plurnk.${verb}({"target":"${mainMsgPath}","text":"Forged again."});`)],
                }),
            });
            assert.equal(second.status, 102);
            const row2 = (await db.test_log_entries_by_turn.all<{ op: string; status_rx: number; rx: string }>({ turn_id: second.turnId }))
                .find((r) => r.op === verb && r.status_rx === 403);
            assert.ok(row2);
            assert.equal(JSON.parse(row2.rx).problem.recovery, undefined);
            assert.deepEqual(await ResourceState.check(db), []);
        });
    }

    test(`{§message-completion}: explicit ${verb} targeting an unpublished arrival in the owner's mailbox fails 409 message-not-published`, async (t) => {
        const db = await openMigrated();
        t.after(() => db.close());
        const workspaceId = await insertWorkspace(db, `unpublished-${verb}-${crypto.randomUUID()}`);
        const sessionId = await insertSession(db, workspaceId, null, "alice");
        const loopId = await insertLoop(db, sessionId, 1, "Initial prompt.");
        const engine = new Engine({ db, schemes: new SchemeRegistry() });
        await engine.runTurn({
            workspaceId, sessionId, loopId, messages: [],
            provider: new Mock({ contextWindow: 100_000, responses: [mcpMockTurn('await plurnk.note({"text":"Ready."});')] }),
        });
        await engine.injectIntoLoop(loopId, "Late arrival.", [], undefined, {}, "message://alice/late");
        const { id: turnId } = await Turn.open(db, { loopId, producer: "model", kind: "inference" });
        const stmt = verb === "send"
            ? sendStmt(parsePath("message://alice/01"), "Premature reply.")
            : verb === "done"
                ? doneStmt("Premature conclusion.", parsePath("message://alice/01"))
                : failStmt("Premature conclusion.", parsePath("message://alice/01"));
        const res = await engine.dispatch({ workspaceId, sessionId, loopId, turnId, statement: stmt, sequence: 1, origin: "model" });
        assert.equal(res.status, 409);
        assert.equal(res.problem?.type, "https://problems.plurnk.xyz/engine/dispatcher/message-not-published");
        assert.equal((await db.message_unanswered_count.get<{ count: number }>({ loop_id: loopId }))?.count, 2);
        assert.deepEqual(await ResourceState.check(db), []);
    });
}
});

