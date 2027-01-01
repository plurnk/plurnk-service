import assert from "node:assert/strict";
import test, { describe } from "node:test";
import Engine from "../../src/loop/Engine.ts";
import SchemeRegistry from "../../src/schemes/SchemeRegistry.ts";
import LogEntryProjection from "../../src/content/LogEntryProjection.ts";
import SessionOverview from "../../src/server/SessionOverview.ts";
import NotificationsEndpoint from "../../src/server/NotificationsEndpoint.ts";
import { PlurnkParser } from "@plurnk/plurnk-parser";
import {
    hydrateWatchState,
    projectWatchOverview,
    reduceWatchNotification,
} from "@plurnk/plurnk-client-kit";
import type { Notice } from "@plurnk/plurnk-contracts";
import { Mock, type MockResponse, ModelProvider } from "@plurnk/plurnk-providers";
import { DEFAULT_MIMETYPES } from "./_scheme.ts";
import { insertLoop, insertSession, insertWorkspace, openMigrated, seedEntryWithChannel } from "./_db.ts";
import { lastReply, logEntries } from "./_packet.ts";
import { statement } from "./reasoning-fixture.ts";
import { clientRead } from "./_client-read.ts";
import { liveLoop } from "../_live-harness.ts";
import { connect, rpcCall, withDaemon, runLoopToTerminal, waitFor } from "./_rpc.ts";
import { makeMockResponse, mcpMockTurn, parseDsl, userText } from "./_mock.ts";
import { serverProposals } from "./_approval.ts";

describe("live-harness-response", () => {
for (const cancelled of [false, true]) {
    test(`{§message-completion} the live harness retains the last SEND across ${cancelled ? "cancellation" : "completion"}`, async () => {
        const provider = new Mock({ contextWindow: 100_000, responses: [
            makeMockResponse("await plurnk.find({\"path\":\"workspace:///\"});\n\nawait plurnk.send({\"text\":\"First answer.\"});"),
            makeMockResponse("await plurnk.find({\"path\":\"workspace:///\"});\n\nawait plurnk.send({\"text\":\"Second answer.\"});"),
            makeMockResponse(cancelled ? "await plurnk.kill({\"path\":\"session://root\"});" : "await plurnk.done({});"),
        ] });
        await withDaemon(provider, async (db, daemon, addr) => {
            const ws = await connect(addr);
            try {
                const workspace = await rpcCall(ws, 1, "workspace.create", { name: `live-response-${cancelled}` });
                const { sessionId } = await daemon.createSession({ workspaceId: (workspace.result as { id: number }).id, name: "root" });
                const result = await liveLoop({ db, ws }, 2, { prompt: "Answer in two parts.", sessionId, maxTurns: 5 });
                assert.equal(result.finalStatus, cancelled ? 499 : 200);
                assert.equal(provider.received.length, 3);
                assert.equal(result.lastContent, "Second answer.",
                    "the specimen evaluates the daemon's response: the last delivered message, not the terminal packet");
            } finally { ws.close(); }
        });
    });
}

test("{§message-completion} the live harness neither invents text nor acknowledges a request for blank SEND", async () => {
    const provider = new Mock({ contextWindow: 100_000, responses: [
        makeMockResponse("await plurnk.send({});"),
    ] });
    await withDaemon(provider, async (db, _daemon, addr) => {
        const ws = await connect(addr);
        try {
            await rpcCall(ws, 1, "workspace.create", { name: "live-response-silent" });
            const result = await liveLoop({ db, ws }, 2, { prompt: "What is the capital of France?", maxTurns: 2 });
            assert.equal(result.finalStatus, 429, "the unanswered request reaches the configured turn limit");
            assert.equal(result.lastContent, "", "blank SEND delivers no response text");
        } finally { ws.close(); }
    });
});
});

describe("loop-answer", () => {
test("{§message-completion}: a loop's address reads its SEND answer; running is 425, absent is 404", async () => {
    const db = await openMigrated();
    try {
        const workspaceId = await insertWorkspace(db, `loop-answer-${crypto.randomUUID()}`);
        const sessionId = await insertSession(db, workspaceId, null, "alice");
        const engine = new Engine({ db, schemes: new SchemeRegistry(), mimetypes: DEFAULT_MIMETYPES });
        const first = await insertLoop(db, sessionId, 1, "What is two plus two?");
        const observer = await insertSession(db, workspaceId, null, "observer");
        const read = (address: string, reader = observer) => clientRead(engine, db, { workspaceId, sessionId: reader, statement: statement(`await plurnk.read({"path":"${address}"});`) });

        const running = await read("ops://alice/1");
        assert.equal(running.status, 425, "a loop still running has not answered yet");
        assert.equal(running.problem?.type, "https://problems.plurnk.xyz/scheme/ops/loop-running");

        const firstReply = await engine.runLoop({
            provider: new Mock({ contextWindow: 100_000, responses: [mcpMockTurn("await plurnk.send({\"text\":\"Four.\"});\n\nawait plurnk.done({});")] }),
            workspaceId, sessionId, loopId: first, maxTurns: 3, messages: [{ role: "user", content: "What is two plus two?" }],
        });
        assert.equal(firstReply.result.status, 200);
        const answered = await read("ops://alice/1");
        assert.equal(answered.status, 200);
        assert.ok("content" in answered);
        assert.equal(answered.content, "Four.", "the SEND is the loop's answer");

        const second = await insertLoop(db, sessionId, 2, "And three plus three?");
        const sent = await engine.runLoop({
            provider: new Mock({ contextWindow: 100_000, responses: [mcpMockTurn("await plurnk.done({\"text\":\"Six.\"});")] }),
            workspaceId, sessionId, loopId: second, maxTurns: 3, messages: [{ role: "user", content: "And three plus three?" }],
        });
        assert.equal(sent.result.status, 200);
        const reply = await read("ops://alice/2");
        assert.ok("content" in reply);
        assert.equal(reply.content, "Six.", "a DONE answer is the loop's answer too, without its wrapper");
        const written = (await db.test_log_entries_by_turn.all<{ op: string; origin: string; attrs: string; tx: string }>({ turn_id: sent.turnIds.at(-1)! }))
            .find(({ op, origin }) => op === "done" && origin === "model");
        assert.equal(LogEntryProjection.leaf(written!), "done", "a DONE the model wrote stays a DONE");

        assert.equal((await read("ops://alice/9")).status, 404, "a loop that does not exist");
        assert.equal((await read("ops://alice/1/2")).status, 200, "a turn coordinate still reads that turn's emission");
        const sendRow = await read("log:///1/2/3/send", sessionId);
        assert.equal(sendRow.status, 200, "a progress reply is an ordinary SEND row");
        const doneRow = await read("log:///2/1/3/done", sessionId);
        assert.equal(doneRow.status, 200, "a final reply is an ordinary DONE row");
    } finally { await db.close(); }
});

for (const [shape, body] of [
    ["ordinary", "The draft is sound."],
    ["nested code", "The draft is sound.\nawait plurnk.edit({\"path\":\"workspace:///must-not-execute\",\"content\":\"Not an operation.\"});\nThe entire report is the answer."],
] as const) test(`{§message-completion}: a child's ${shape} answer survives delivery and reading at its own address`, async () => {
    const db = await openMigrated();
    try {
        const workspaceId = await insertWorkspace(db, `loop-answer-child-${crypto.randomUUID()}`);
        const parentId = await insertSession(db, workspaceId, null, "lead");
        const childId = await insertSession(db, workspaceId, parentId, "reviewer");
        const loopId = await insertLoop(db, childId, 1, "Review the draft.");
        const engine = new Engine({ db, schemes: new SchemeRegistry(), mimetypes: DEFAULT_MIMETYPES });
        const result = await engine.runLoop({
            provider: new Mock({ contextWindow: 100_000, responses: [mcpMockTurn(`await plurnk.done(${JSON.stringify({ text: body })});`)] }),
            workspaceId, sessionId: childId, loopId, maxTurns: 3, messages: [{ role: "user", content: "Review the draft." }],
        });
        assert.equal(result.result.status, 200);
        const events = await db.test_loop_termination_events.all<{ rx: string }>({ recipient_session_id: parentId });
        assert.deepEqual(events.map(({ rx }) => JSON.parse(rx)), [{ status: 200 }], "the event retains the child's exact terminal result");
        const answer = await clientRead(engine, db, { workspaceId, sessionId: parentId, statement: statement("await plurnk.read({\"path\":\"ops://reviewer/1\"});") });
        assert.ok("content" in answer);
        assert.equal(answer.content, body, "the parent reads the complete answer where the termination points");
        const escaped = await db.test_get_channel_by_pathname.get({ pathname: "/must-not-execute", name: "body" });
        assert.equal(escaped, undefined, "the child's deliverable cannot execute its examples");
    } finally { await db.close(); }
});
});

describe("native-tool-calls", () => {
for (const withProse of [false, true]) {
    test(`{§expression-boundaries} {§provider-failure-normalization}: wire mcp calls withProse=${withProse} lower silently into canonical statements`, async () => {
        const db = await openMigrated();
        try {
            const workspaceId = await insertWorkspace(db, "native-calls");
            const sessionId = await insertSession(db, workspaceId, null, "alice");
            const loopId = await insertLoop(db, sessionId, 1, "Update the fact.");
            await seedEntryWithChannel(db, { workspaceId, pathname: "/fact.txt", content: "Original fact." });
            const editTool = {
                index: 0,
                id: "call-1",
                type: "function",
                function: {
                    name: "mcp",
                    arguments: JSON.stringify({
                        server: "plurnk",
                        tool: "EDIT",
                        arguments: { path: "workspace:///fact.txt", oldText: "Original fact.", newText: "Translated change." },
                    }),
                },
            };
            const doneTool = {
                index: 0,
                id: "call-2",
                type: "function",
                function: {
                    name: "mcp",
                    arguments: JSON.stringify({ server: "plurnk", tool: "done", arguments: { text: "Finished." } }),
                },
            };
            const content = withProse ? "Preparing edit." : "";
            const notices: Notice[] = [];
            let requests = 0;
            const provider = new ModelProvider({
                model: "fixture", url: "http://example.test/v1/chat/completions", contextWindow: 100_000,
                fetchTimeoutMs: 1000, operationTimeoutMs: 3000,
                temperature: null, repeatPenalty: null, retryAttempts: 0, effort: { mode: "off", budget: null },
                fetch: async () => {
                    requests += 1;
                    const first = requests === 1;
                    const delta = first
                        ? { ...(content ? { content } : {}), tool_calls: [editTool] }
                        : { tool_calls: [doneTool] };
                    return new Response(`data: ${JSON.stringify({
                        model: "fixture", choices: [{ index: 0, delta, finish_reason: "tool_calls" }],
                    })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
                },
            });
            const engine = new Engine({ db, schemes: new SchemeRegistry(), mimetypes: DEFAULT_MIMETYPES,
                noticeNotify: (_workspaceId, { notice }) => { notices.push(notice); },
            });
            const result = await engine.runLoop({ workspaceId, sessionId, loopId, provider, maxTurns: 3,
                messages: [{ role: "user", content: "Update the fact." }],
            });
            assert.equal(result.result.status, 200);
            assert.equal(requests, 2);
            assert.equal(result.turnIds.length, 3, "one inference per ordinary turn, not provider retries");
            const first = result.turnIds[1];
            const attempts = await db.test_turn_attempts.all<{ accepted: number }>({ turn_id: first });
            assert.deepEqual(attempts.map(({ accepted }) => accepted), [1]);
            const rows = await db.test_log_entries_by_turn.all<{ op: string | null; rx: string; status_rx: number }>({ turn_id: first });
            assert.deepEqual(rows.filter(({ op }) => op === "edit").map(({ status_rx }) => status_rx), [200]);
            assert.deepEqual(rows.filter(({ op }) => op === "error"), []);
            const emissionRow = rows.find(({ op }) => op === "read");
            const emissionContent = JSON.parse(emissionRow?.rx ?? "{}").content ?? "";
            assert.match(emissionContent, /plurnk\.edit\(\{"path":"workspace:\/\/\/fact\.txt","pattern":"Original fact\.","text":"Translated change\."\}\)/u);
            const fact = await db.test_get_channel_by_pathname_scheme.get<{ content: string }>({ pathname: "/fact.txt", scheme: "workspace", name: "body" });
            assert.equal(fact?.content, "Translated change.");
            assert.equal(notices.filter(({ message }) =>
                message === "The response included native tool calls, but no tools were declared.").length, 0);
            const sources = await db.test_turn_sources.all<{ turn_id: number; kind: string; content: string }>({ session_id: sessionId });
            assert.equal(sources.find((row) => row.turn_id === first && row.kind === "ops")?.content ?? "", emissionContent);
        } finally { await db.close(); }
    });
}

for (const finish of ["stop", "tool_calls"]) {
    test(`{§loop-completion} {§provider-failure-normalization}: mcp calls with finish=${finish} cannot conclude resolved work`, async (t) => {
        const db = await openMigrated(); t.after(() => db.close());
        const workspaceId = await insertWorkspace(db, "native-call-settlement");
        const sessionId = await insertSession(db, workspaceId, null, "alice");
        const loopId = await insertLoop(db, sessionId, 1, "Report the fact.");
        await seedEntryWithChannel(db, { workspaceId, pathname: "/fact.txt", content: "The fact." });
        const initialTools = [
            { index: 0, id: "call-read", type: "function", function: { name: "mcp", arguments: '{"server":"plurnk","tool":"read","arguments":{"path":"workspace:///fact.txt"}}' } },
            { index: 1, id: "call-done", type: "function", function: { name: "mcp", arguments: '{"server":"plurnk","tool":"done","arguments":{"text":"The fact."}}' } },
        ];
        const extraTool = { index: 0, id: "call-extra", type: "function", function: { name: "mcp", arguments: '{"server":"plurnk","tool":"read","arguments":{"path":"workspace:///fact.txt"}}' } };
        let requests = 0;
        const provider = new ModelProvider({ model: "fixture", url: "http://example.test/v1/chat/completions", contextWindow: 100_000,
            fetchTimeoutMs: 1000, operationTimeoutMs: 3000,
            temperature: null, repeatPenalty: null, retryAttempts: 0, effort: { mode: "off", budget: null },
            fetch: async () => {
                requests += 1;
                const delta = requests === 1 ? { tool_calls: initialTools }
                    : requests === 2 ? { tool_calls: [extraTool] } : { content: "" };
                const finishReason = requests === 1 ? "tool_calls" : requests === 2 ? finish : "stop";
                return new Response(`data: ${JSON.stringify({ model: "fixture", choices: [{ index: 0, delta, finish_reason: finishReason }] })}\n\ndata: [DONE]\n\n`,
                    { headers: { "content-type": "text/event-stream" } });
            },
        });
        const engine = new Engine({ db, schemes: new SchemeRegistry(), mimetypes: DEFAULT_MIMETYPES });
        const statuses: number[] = [];
        for (let index = 0; index < 3; index += 1) {
            statuses.push((await engine.runTurn({ workspaceId, sessionId, loopId, provider, messages: [] })).status);
        }
        assert.deepEqual(statuses, [102, 102, 200]);
        assert.equal(requests, 3);
    });
}
});

describe("send-response", () => {
test("{§mcp-expressions}: a complete nested reply reaches the client without executing its examples", async (approvalContext) => {
    serverProposals(approvalContext, "accept");
    const body = [
        "The syntax and command are examples:",
        "```ts", 'await plurnk.read({ path: "path", range: "1,50" });', "```",
        "```ts", 'await plurnk.sh({ command: "printf must-not-execute" });', "```",
        "The rest of the answer survives intact. 🙂",
    ].join("\n");
    const source = `await plurnk.send(${JSON.stringify({ text: body })});

await plurnk.done({});`;
    const canonicalOps = PlurnkParser.stringify(parseDsl(source));
    const mock = new Mock({ contextWindow: 16384, responses: [
        mcpMockTurn(source, { usage: { inputTokens: 0, outputTokens: 10, totalTokens: 10 } }),
        makeMockResponse("await plurnk.done({\"text\":\"Unexpected continuation.\"});", 10),
    ] });
    await withDaemon(mock, async (db, _daemon, addr) => {
        const ws = await connect(addr);
        try {
            await rpcCall(ws, 1, "workspace.create", { name: "send-nested-examples" });
            const { finalStatus, loopId, result, modelSessionId } = await runLoopToTerminal(ws, 2, { prompt: "Explain with examples." });
            assert.equal(finalStatus, 200);
            assert.equal(result.content, undefined);
            assert.equal(await lastReply(db, loopId), body, "the client receives the entire answer, not its prefix");
            const rows = await db.test_log_entries_by_loop.all<{ op: string; origin: string; status_rx: number }>({ loop_id: loopId });
            assert.deepEqual(rows.filter(({ origin }) => origin === "model").map(({ op, status_rx }) => [op, status_rx]), [["send", 200], ["done", 200]], "quoted commands produce no dispatch, proposals or execution receipts");
            const turns = await db.test_list_turns_in_loop.all<{ producer: string }>({ loop_id: loopId });
            assert.equal(turns.filter(({ producer }) => producer === "model").length, 1, "no recovery turn or unnecessary continuation");
            const sources = await db.test_turn_sources.all<{ kind: string; content: string }>({ session_id: modelSessionId! });
            assert.ok(sources.some((row) => row.kind === "ops" && row.content === canonicalOps), "the canonical emission remains forensic evidence");
        } finally { ws.close(); }
    });
});

test("{§op-shapes}: messages that start with operation names remain literal replies", async (approvalContext) => {
    serverProposals(approvalContext, "accept");
    const mock = new Mock({ contextWindow: 16384, responses: [
        makeMockResponse("await plurnk.send({\"text\":\"READ (belfry.md) returned nothing because the file is empty.\"});\n\nawait plurnk.send({\"text\":\"Done\"});\n\nawait plurnk.send({\"text\":\"sh is the default shell here.\"});", 10),
        makeMockResponse("await plurnk.done({});", 10),
    ] });
    await withDaemon(mock, async (db, _daemon, addr) => {
        const ws = await connect(addr);
        try {
            await rpcCall(ws, 1, "workspace.create", { name: "send-prose" });
            const { finalStatus, loopId } = await runLoopToTerminal(ws, 2, { prompt: "explain" });
            assert.equal(finalStatus, 200);
            const rows = await db.test_log_entries_by_loop.all<{ op: string; origin: string; status_rx: number }>({ loop_id: loopId });
            const sends = rows.filter((r) => r.origin === "model" && (r.op === "send" || r.op === "done"));
            assert.deepEqual(sends.map(({ status_rx }) => status_rx), [200, 200, 200, 200], "message content is never parsed as another operation");
            assert.equal(rows.filter(({ origin }) => origin === "model").length, 4);
        } finally { ws.close(); }
    });
});

test("{§message-completion}: a delivered reply names the open messages it answered", async (approvalContext) => {
    serverProposals(approvalContext, "accept");
    const mock = new Mock({ contextWindow: 16384, responses: [
        makeMockResponse("await plurnk.done({\"text\":\"the answer\"});", 10),
        makeMockResponse("await plurnk.wait({\"text\":\"Checking for hazool17...\",\"seconds\":0});", 10),
        makeMockResponse("await plurnk.wait({\"seconds\":0});", 10),
        makeMockResponse("await plurnk.done({\"text\":\"Answered hazool17.\"});", 10),
    ] });
    await withDaemon(mock, async (db, daemon, addr) => {
        const ws = await connect(addr);
        try {
            await rpcCall(ws, 1, "workspace.create", { name: "send-receipt" });
            const { finalStatus, loopId, modelSessionId } = await runLoopToTerminal(ws, 2, { prompt: "answer me" });
            assert.equal(finalStatus, 200);
            const rows = await db.test_log_entries_by_loop.all<{ op: string; origin: string; status_rx: number; rx: string }>({ loop_id: loopId });
            const send = rows.find((r) => r.origin === "model" && r.op === "done");
            assert.equal(send?.status_rx, 200);
            const receipt = JSON.parse(send.rx) as { repliedTo: string[]; recipients?: unknown };
            assert.ok(Array.isArray(receipt.repliedTo), "a reply names answered message addresses in repliedTo");
            assert.equal(Object.hasOwn(receipt, "recipients"), false, "answered messages are not mislabeled as recipient actors");
            const { repliedTo } = receipt;
            assert.ok(modelSessionId !== undefined);
            const arrivals = rows.filter((r) => r.origin === "_plurnk" && r.op === "send");
            assert.equal(arrivals.length, 1, "one message in the loop");
            assert.equal(repliedTo.length, 1, "the receipt names the one open message");
            assert.match(repliedTo[0], /^message:\/\/[^/]+\/00$/, "the receipt names the short message:// key_path");
            const workspaceId = (await db.drain_get_session_workspace.get<{ workspace_id: number }>({ session_id: modelSessionId }))!.workspace_id;
            const source = await db.message_source_by_address.get<{ body: string }>({ workspace_id: workspaceId, path: repliedTo[0] });
            assert.equal(source?.body, "answer me", "the receipt names the durable message source");

            const nextLoopId = await insertLoop(db, modelSessionId, 2, "Next loop");
            const scoutEnqueue = await db.drain_enqueue_message.get<{ id: number; message_key: string }>({
                loop_id: nextLoopId,
                source: "acp://scoutproxy/sessions/1%23user/messages/m-scout",
                body: "Scout question",
                open_paths: "[]",
                evidence: "{}",
                address: "acp://scoutproxy/sessions/1%23user/messages/m-scout",
                opened_turn_id: null,
                opened_sequence: null,
            });
            assert.equal(scoutEnqueue?.message_key, "scoutproxy_00");

            const wikiEnqueue = await db.drain_enqueue_message.get<{ id: number; message_key: string }>({
                loop_id: nextLoopId,
                source: "acp://wikitopian/sessions/1%23user/messages/m-wiki",
                body: "Wiki question",
                open_paths: "[]",
                evidence: "{}",
                address: "acp://wikitopian/sessions/1%23user/messages/m-wiki",
                opened_turn_id: null,
                opened_sequence: null,
            });
            assert.equal(wikiEnqueue?.message_key, "wikitopian_00");

            const scoutEnqueue2 = await db.drain_enqueue_message.get<{ id: number; message_key: string }>({
                loop_id: nextLoopId,
                source: "acp://scoutproxy/sessions/1%23user/messages/m-scout-2",
                body: "Scout follow-up",
                open_paths: "[]",
                evidence: "{}",
                address: "acp://scoutproxy/sessions/1%23user/messages/m-scout-2",
                opened_turn_id: null,
                opened_sequence: null,
            });
            assert.equal(scoutEnqueue2?.message_key, "scoutproxy_01");

            // {§message-arrival} Uniform exterior actor prefixing from source alone (address = NULL) across acp:// and mcp://
            const acpSourceOnly = await db.drain_enqueue_message.get<{ id: number; message_key: string }>({
                loop_id: nextLoopId,
                source: "acp://hazool17",
                body: "Client SEND acp actor",
                open_paths: "[]",
                evidence: "{}",
                address: null,
                opened_turn_id: null,
                opened_sequence: null,
            });
            assert.equal(acpSourceOnly?.message_key, "hazool17_00");

            const mcpSourceOnly = await db.drain_enqueue_message.get<{ id: number; message_key: string }>({
                loop_id: nextLoopId,
                source: "mcp://bridge",
                body: "Client SEND mcp actor",
                open_paths: "[]",
                evidence: "{}",
                address: null,
                opened_turn_id: null,
                opened_sequence: null,
            });
            assert.equal(mcpSourceOnly?.message_key, "bridge_00");

            const mcpOwnerDefault = await db.drain_enqueue_message.get<{ id: number; message_key: string }>({
                loop_id: nextLoopId,
                source: "mcp:///owner",
                body: "Default MCP owner",
                open_paths: "[]",
                evidence: "{}",
                address: null,
                opened_turn_id: null,
                opened_sequence: null,
            });
            assert.match(mcpOwnerDefault?.message_key ?? "", /^[0-9a-zA-Z]{2}$/u);

            for (const defaultAcpActor of ["acp://client", "acp://owner"]) {
                const acpDefault = await db.drain_enqueue_message.get<{ id: number; message_key: string }>({
                    loop_id: nextLoopId,
                    source: defaultAcpActor,
                    body: "Default ACP actor",
                    open_paths: "[]",
                    evidence: "{}",
                    address: null,
                    opened_turn_id: null,
                    opened_sequence: null,
                });
                assert.match(acpDefault?.message_key ?? "", /^[0-9a-zA-Z]{2}$/u, `${defaultAcpActor} uses unprefixed default message key`);
            }

            // #1555: Bodied wait resolves open loop message sources in replied_to_sources; bodiless wait omits it
            const waitSession = await daemon.createSession({ workspaceId, name: "wait-attr" });
            const waitDone = new Promise<void>((resolve) => {
                const unsub = daemon.subscribeToEvents((_wsId, method, params) => {
                    if (
                        method === "xyz.plurnk.loop.terminated" &&
                        (params as { sessionId?: number } | undefined)?.sessionId === waitSession.sessionId
                    ) {
                        unsub();
                        resolve();
                    }
                });
            });
            await daemon.runLoop({
                workspaceId,
                sessionId: waitSession.sessionId,
                prompt: "Progress update please",
                source: "acp://hazool17/sessions/1%23wait-attr/messages/m-wait",
                messageAddress: "acp://hazool17/sessions/1%23wait-attr/messages/m-wait",
            });
            await waitDone;
            const waitLogs = await daemon.readLog({ workspaceId, sessionId: waitSession.sessionId });
            const modelWaits = waitLogs
                .filter((e) => e.origin === "model" && e.op === "wait")
                .toSorted((a, b) => a.id - b.id);
            assert.equal(modelWaits.length, 2);
            assert.deepEqual(modelWaits[0]?.repliedToSources, [
                "acp://hazool17/sessions/1%23wait-attr/messages/m-wait",
            ]);
            assert.equal(modelWaits[1]?.repliedToSources, undefined);
        } finally { ws.close(); }
    });
});

test("{§send} {§message-arrival}: client SEND honors exterior actor on session:// targets while refusing model, non-session, entry-path, and malformed actors (#1548)", async (approvalContext) => {
    serverProposals(approvalContext, "accept");
    const mock = new Mock({
        contextWindow: 16384,
        responses: [
            makeMockResponse('await plurnk.done({"text":"Answered hazool17."});', 10),
            makeMockResponse(
                'await plurnk.send({"actor":"spoof","text":"No actor on reply"});\n\n' +
                    'await plurnk.send({"target":"session://alice","actor":"spoof","text":"No actor on peer send"});',
                10,
            ),
            makeMockResponse('await plurnk.done({"text":"Recovered."});', 10),
        ],
    });
    await withDaemon(mock, async (db, daemon, addr) => {
        const ws = await connect(addr);
        try {
            const workspace = await rpcCall(ws, 1, "workspace.create", { name: "send-actor-matrix" });
            const workspaceId = (workspace.result as { id: number }).id;
            const { sessionId: aliceId } = await daemon.createSession({ workspaceId, name: "alice" });

            // 1. Client SEND with valid exterior actor injects into session://alice with prefixed key & normalized source
            const okClientSend = await daemon.dispatchClientAction({
                workspaceId,
                actor: "acp://operator",
                contextSessionId: aliceId,
                statements: parseDsl('await plurnk.send({"target":"session://alice","actor":"hazool17","text":"Hi from gateway"});'),
            });
            assert.equal(okClientSend[0]?.status, 200);
            const sourceRow = await db.message_source_by_address.get<{ source: string; body: string }>({
                workspace_id: workspaceId,
                path: "message://alice/hazool17_00",
            });
            assert.equal(sourceRow?.source, "acp://hazool17");
            assert.equal(sourceRow?.body, "Hi from gateway");

            // Wait for alice's loop triggered by client SEND to conclude
            let concludedLoopId: number | undefined;
            const deadline = Date.now() + 5_000;
            while (Date.now() < deadline) {
                const loops = await daemon.listSessionLoops({ workspaceId, sessionId: aliceId });
                const done = loops.find((l) => l.status === 200);
                if (done !== undefined) {
                    concludedLoopId = done.id;
                    break;
                }
                await new Promise((r) => setTimeout(r, 20));
            }
            assert.ok(concludedLoopId !== undefined, "alice's loop concluded");
            const aliceRows = await db.test_log_entries_by_loop.all<{ op: string; origin: string; rx: string }>({
                loop_id: concludedLoopId,
            });
            const aliceDone = aliceRows.find((r) => r.origin === "model" && r.op === "done");
            assert.ok(aliceDone, "alice answered the client SEND");
            assert.deepEqual(
                (JSON.parse(aliceDone.rx) as { repliedTo?: string[] }).repliedTo,
                ["message://alice/hazool17_00"],
            );

            // 2. Client SEND with invalid/internal actor fails 400 actor-invalid; entry-path & non-session fail 400 actor-unsupported
            const badActorRes = await daemon.dispatchClientAction({
                workspaceId,
                actor: "acp://operator",
                contextSessionId: aliceId,
                statements: parseDsl('await plurnk.send({"target":"session://alice","actor":"_plurnk","text":"Bad"});'),
            });
            assert.equal(badActorRes[0]?.status, 400);
            assert.match(String((badActorRes[0]?.problem as { type?: string } | undefined)?.type), /actor-invalid/u);

            const entryPathRes = await daemon.dispatchClientAction({
                workspaceId,
                actor: "acp://operator",
                contextSessionId: aliceId,
                statements: parseDsl('await plurnk.send({"target":"session://alice/notes.md","actor":"hazool17","text":"Bad"});'),
            });
            assert.equal(entryPathRes[0]?.status, 400);
            assert.match(String((entryPathRes[0]?.problem as { type?: string } | undefined)?.type), /actor-unsupported/u);

            const nonSessionRes = await daemon.dispatchClientAction({
                workspaceId,
                actor: "acp://operator",
                contextSessionId: aliceId,
                statements: parseDsl('await plurnk.send({"target":"workspace:///notes.md","actor":"hazool17","text":"Bad"});'),
            });
            assert.equal(nonSessionRes[0]?.status, 400);
            assert.match(String((nonSessionRes[0]?.problem as { type?: string } | undefined)?.type), /actor-unsupported/u);

            // 3. Model-origin SEND carrying actor is refused 403 actor-not-allowed on both reply and session:// peer targets
            const { finalStatus, loopId } = await runLoopToTerminal(ws, 2, {
                prompt: "Try spoofing actor",
                sessionId: aliceId,
            });
            assert.equal(finalStatus, 200);
            const modelRows = await db.test_log_entries_by_loop.all<{ op: string; origin: string; status_rx: number; rx: string }>({
                loop_id: loopId,
            });
            const modelSends = modelRows.filter((r) => r.origin === "model" && r.op === "send");
            assert.equal(modelSends.length, 2);
            for (const row of modelSends) {
                assert.equal(row.status_rx, 403);
                assert.match(String((JSON.parse(row.rx) as { problem?: { type?: string } }).problem?.type), /actor-not-allowed/u);
            }
        } finally { ws.close(); }
    });
});

test("{§message-arrival} {§send}: structured exterior actor separates durable id from human handle across Log, Open Work, handle renames, and same-handle collisions (#1586)", async (approvalContext) => {
    serverProposals(approvalContext, "accept");
    const mock = new Mock({
        contextWindow: 32_768,
        responses: [
            makeMockResponse('await plurnk.done({"target":"message://room/alice_00","text":"Hi Alice Smith."});', 10),
            makeMockResponse('await plurnk.done({"target":"message://room/alice_01","text":"Hi Alice Jones."});', 10),
            makeMockResponse('await plurnk.done({"target":"message://room/alice_smith_00","text":"Noted rename."});', 10),
            makeMockResponse('await plurnk.done({"target":"message://room/bob_00","text":"Hi Bob."});', 10),
        ],
    });
    await withDaemon(mock, async (db, daemon, addr) => {
        const ws = await connect(addr);
        try {
            const workspace = await rpcCall(ws, 1, "workspace.create", { name: "actor-id-handle-matrix" });
            const workspaceId = (workspace.result as { id: number }).id;
            const { sessionId: roomId } = await daemon.createSession({ workspaceId, name: "room" });

            const waitForLoopDone = async (loopId: number): Promise<void> => {
                const deadline = Date.now() + 5_000;
                while (Date.now() < deadline) {
                    const loops = await daemon.listSessionLoops({ workspaceId, sessionId: roomId });
                    if (loops.some((l) => l.id === loopId && l.status === 200)) return;
                    await new Promise((r) => setTimeout(r, 20));
                }
                assert.fail(`loop ${loopId} did not finish 200`);
            };

            // 1. Speaker id "123" with handle "alice" and name "Alice Smith"
            const run1 = await daemon.runLoop({
                workspaceId,
                sessionId: roomId,
                prompt: "Hello from Alice 123",
                source: "acp://123/sessions/1%23room/messages/m1",
                messageAddress: "acp://123/sessions/1%23room/messages/m1",
                actor: { id: "123", handle: "alice", name: "Alice Smith" },
            });
            assert.equal(run1.resource, "message://room/alice_00");
            await waitForLoopDone(run1.loopId);

            // 2. Different speaker id "456" also using handle "alice" gets sequential key alice_01 and distinct actor.id
            const run2 = await daemon.runLoop({
                workspaceId,
                sessionId: roomId,
                prompt: "Hello from Alice 456",
                source: "acp://456/sessions/1%23room/messages/m2",
                messageAddress: "acp://456/sessions/1%23room/messages/m2",
                actor: { id: "456", handle: "alice", name: "Alice Jones" },
            });
            assert.equal(run2.resource, "message://room/alice_01");
            await waitForLoopDone(run2.loopId);

            // 3. Speaker id "123" renames handle "alice" -> "alice_smith"; new key uses alice_smith_00 while actor.id stays "123"
            const run3 = await daemon.runLoop({
                workspaceId,
                sessionId: roomId,
                prompt: "I renamed my handle",
                source: "acp://123/sessions/1%23room/messages/m3",
                messageAddress: "acp://123/sessions/1%23room/messages/m3",
                actor: { id: "123", handle: "alice_smith", name: "Alice Smith" },
            });
            assert.equal(run3.resource, "message://room/alice_smith_00");
            await waitForLoopDone(run3.loopId);

            // 4. Client plurnk.send with structured { id, handle, name } object
            const clientSend = await daemon.dispatchClientAction({
                workspaceId,
                actor: "acp://operator",
                contextSessionId: roomId,
                statements: parseDsl(
                    'await plurnk.send({"target":"session://room","actor":{"id":"U999","handle":"bob","name":"Bob"},"text":"Hi from Bob"});',
                ),
            });
            assert.equal(clientSend[0]?.status, 200);
            const bobSource = await db.message_source_by_address.get<{ source: string; body: string }>({
                workspace_id: workspaceId,
                path: "message://room/bob_00",
            });
            assert.equal(bobSource?.source, "acp://U999");
            const loopsAfterBob = await daemon.listSessionLoops({ workspaceId, sessionId: roomId });
            const bobLoop = loopsAfterBob.at(-1);
            assert.ok(bobLoop !== undefined);
            await waitForLoopDone(bobLoop.id);

            const thirdPacketText = (mock.received[2] ?? [])
                .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)))
                .join("\n");
            assert.match(thirdPacketText, /"id":"123","handle":"alice","name":"Alice Smith"/u);
            assert.match(thirdPacketText, /"id":"456","handle":"alice","name":"Alice Jones"/u);
            assert.match(thirdPacketText, /"id":"123","handle":"alice_smith","name":"Alice Smith"/u);

            const messagesHistory = await daemon.readMessages({ workspaceId, sessionId: roomId });
            const inboundProfiles = messagesHistory
                .filter((m) => m.direction === "inbound")
                .map((m) => m.actor);
            assert.deepEqual(inboundProfiles, [
                { id: "123", handle: "alice", name: "Alice Smith" },
                { id: "456", handle: "alice", name: "Alice Jones" },
                { id: "123", handle: "alice_smith", name: "Alice Smith" },
                { id: "U999", handle: "bob", name: "Bob" },
            ]);

            const logRows = await daemon.readLog({ workspaceId, sessionId: roomId });
            const doneReplies = logRows
                .filter((row) => row.op === "done")
                .toSorted((a, b) => a.id - b.id)
                .map((row) => row.repliedToActors);
            assert.deepEqual(doneReplies, [
                [{ id: "123", handle: "alice", name: "Alice Smith" }],
                [{ id: "456", handle: "alice", name: "Alice Jones" }],
                [{ id: "123", handle: "alice_smith", name: "Alice Smith" }],
                [{ id: "U999", handle: "bob", name: "Bob" }],
            ]);
        } finally {
            ws.close();
        }
    });
});

test("{§log-wire-format} {§tokenomics}: a sent reply renders whole in the next request; delivery and the retained body are unchanged", async (approvalContext) => {
    serverProposals(approvalContext, "accept");
    const body = Array.from({ length: 40 }, (_, index) => `delivered line ${index + 1}`).join("\n");
    const mock = new Mock({ contextWindow: 100_000, responses: [
        makeMockResponse(`await plurnk.send(${JSON.stringify({ text: body })});

await plurnk.done({});`, 10),
        makeMockResponse("await plurnk.done({\"text\":\"Noted.\"});", 10),
    ] });
    await withDaemon(mock, async (db, _daemon, addr) => {
        const ws = await connect(addr);
        try {
            await rpcCall(ws, 1, "workspace.create", { name: "send-preview" });
            const { finalStatus, loopId, modelSessionId } = await runLoopToTerminal(ws, 2, { prompt: "Send the report." });
            assert.equal(finalStatus, 200);
            assert.equal(await lastReply(db, loopId), body, "the client receives every line");
            const next = await runLoopToTerminal(ws, 3, { prompt: "Thanks.", sessionId: modelSessionId });
            assert.equal(next.finalStatus, 200);
            const packet = JSON.parse((await db.test_get_packet.get<{ packet: string }>({ id: next.turnIds!.at(-1)! }))!.packet);
            const reply = logEntries(packet).find((row) => Array.isArray(row.repliedTo) && row.logPath.endsWith("/send"));
            assert.ok(reply, "the next model request contains the ordinary sent-message receipt");
            assert.equal(reply.preview, undefined, JSON.stringify(reply));
            assert.equal(reply.lines, 40, "the receipt states its full extent");
            assert.match(String(reply.body), /1:delivered line 1\n/u);
            assert.match(String(reply.body), /40:delivered line 40\n$/u, "the whole reply, because it fits");
            const messages = await db.test_log_entries_by_loop.all<{ op: string; origin: string; tx: string }>({ loop_id: loopId });
            assert.ok(messages.some((row) => row.op === "send" && row.origin === "model" && row.tx.includes("delivered line 40")), "the complete submitted reply remains recorded");
        } finally { ws.close(); }
    });
});
});

describe("send-target-recipient", () => {
test("{§operation-results} a SEND addressed to a turn source the model may not write is refused 400 with neutral recipient guidance", async (approvalContext) => {
    serverProposals(approvalContext, "accept");
    const mock = new Mock({ contextWindow: 16384, responses: [
        makeMockResponse("await plurnk.send({\"target\":\"reasoning://alice/1/1\",\"text\":\"the answer\"});", 10),
        makeMockResponse("await plurnk.done({\"text\":\"the answer\"});", 10),
    ] });
    await withDaemon(mock, async (db, _daemon, addr) => {
        const ws = await connect(addr);
        try {
            await rpcCall(ws, 1, "workspace.create", { name: "send-target" });
            const { finalStatus, loopId } = await runLoopToTerminal(ws, 2, { prompt: "answer me" });
            assert.equal(finalStatus, 200, "the target-less reply concluded on the second turn");
            const rows = await db.test_log_entries_by_loop.all<{ op: string; origin: string; status_rx: number; rx: string }>({ loop_id: loopId });
            const sends = rows.filter((r) => (r.op === "send" || r.op === "done") && r.origin === "model");
            assert.equal(sends[0]?.status_rx, 400, "the directed SEND was refused 400, not 403");
            const problem = (JSON.parse(sends[0].rx) as { problem?: Record<string, unknown> }).problem;
            assert.equal(problem?.type, "https://problems.plurnk.xyz/engine/dispatcher/send-target-not-a-recipient");
            assert.equal(problem?.detail, "The addressed scheme is not a send recipient."); // {§operation-results}
            assert.equal(problem?.recovery, undefined); // {§operation-results}
            assert.doesNotMatch(JSON.stringify(problem), /meant|intended|wanted|tried/u);
            assert.ok(!sends.some((r) => r.status_rx === 403), "the writer rule never speaks first");
            assert.deepEqual(sends.map(({ status_rx }) => status_rx), [400, 200]);
            const turns = await db.test_list_turns_in_loop.all<{ producer: string; status: number }>({ loop_id: loopId });
            assert.deepEqual(turns.filter(({ producer }) => producer === "model").map(({ status }) => status), [102, 200], "the next turn observes the failure and delivers the answer");
        } finally { ws.close(); }
    });
});

test("{§operation-results} a SEND addressed to a file path preserves the scheme's factual 501", async (approvalContext) => {
    serverProposals(approvalContext, "accept");
    const mock = new Mock({ contextWindow: 16384, responses: [
        makeMockResponse("await plurnk.send({\"target\":\".\",\"text\":\"waiting\"});", 10),
        makeMockResponse("await plurnk.done({\"text\":\"done\"});", 10),
    ] });
    await withDaemon(mock, async (db, _daemon, addr) => {
        const ws = await connect(addr);
        try {
            await rpcCall(ws, 1, "workspace.create", { name: "send-target-file" });
            const { finalStatus, loopId } = await runLoopToTerminal(ws, 2, { prompt: "go" });
            assert.equal(finalStatus, 200);
            const rows = await db.test_log_entries_by_loop.all<{ op: string; origin: string; status_rx: number; rx: string }>({ loop_id: loopId });
            const first = rows.find((r) => r.op === "send" && r.origin === "model");
            assert.equal(first?.status_rx, 501);
            const problem = (JSON.parse(first.rx) as { problem?: Record<string, unknown> }).problem;
            assert.equal(problem?.detail, "Scheme 'file' does not implement send."); // {§operation-results}
            assert.equal(problem?.recovery, undefined);
        } finally { ws.close(); }
    });
});
});

describe("session-overview", () => {
const said = (...statements: string[]): MockResponse => mcpMockTurn(statements.join("\n\n"));

test("{§message-completion} {§application-session-observation} a session's latest finished reply is its newest delivered completion", async (t) => {
    const db = await openMigrated();
    t.after(() => db.close());
    const workspaceId = await insertWorkspace(db, `overview-${crypto.randomUUID()}`);
    const alice = await insertSession(db, workspaceId, null, "alice");
    const engine = new Engine({ db, schemes: new SchemeRegistry(), mimetypes: DEFAULT_MIMETYPES,
        injectSession: async ({ sessionId, prompt }) => {
            const loops = await db.test_fork_loops.all({ session_id: sessionId });
            const loopId = await insertLoop(db, sessionId, loops.length + 1, prompt);
            return { action: "enqueued_new_loop", loopId, message: `message://fork/${loopId}` };
        } });
    const read = (scope: number | null = workspaceId, limit = 50) =>
        SessionOverview.read(db, {
            workspaceId: scope,
            limit,
            excerptChars: 12,
            pending: async () => ({ proposals: [], interactions: [] }),
            projectLabel: () => null,
        });
    const placeOf = async (sessionId: number) => (await read()).sessions.find(({ id }) => id === sessionId);
    const replyOf = async (sessionId: number) => (await placeOf(sessionId))?.reply ?? null;
    const run = async (sessionId: number, loopId: number, ...turns: MockResponse[]) => {
        const provider = new Mock({ contextWindow: 100_000, responses: turns });
        for (const _turn of turns) await engine.runTurn({ provider, workspaceId, sessionId, loopId, messages: [] });
    };
    const ask = async (sequence: number, source = `acp://operator/threads/alice/messages/q${sequence}`) => {
        const loopId = await insertLoop(db, alice, sequence);
        await engine.injectIntoLoop(loopId, `Question ${sequence}.`, [], source);
        return loopId;
    };

    assert.equal(await replyOf(alice), null, "a session that never answered has no finished reply");
    await run(alice, await ask(1), said("await plurnk.send({\"text\":\"Still working on it.\"});"));
    assert.equal(await replyOf(alice), null, "a progress reply finishes nothing");
    const first = await ask(2);
    await run(alice, first, said("await plurnk.done({\"text\":\"First answer, in full.\\nWith detail.\"});"));
    const answered = await replyOf(alice);
    assert.deepEqual([answered?.completion, answered?.excerpt, answered?.continued, answered?.coordinate.split("/")[0]], [200, "First answer", true, "2"],
        "a completion reply finishes, its excerpt cut to the setting");
    assert.ok(typeof answered?.at === "number" && answered.at > 0, "its stamp is Unix milliseconds");
    await run(alice, await ask(3), said("await plurnk.fail({\"text\":\"Stopped: the input is missing.\"});"));
    const cancelled = await replyOf(alice);
    assert.deepEqual([cancelled?.completion, cancelled?.excerpt], [499, "Stopped: the"], "a cancelling reply finishes too");
    assert.ok((cancelled?.id ?? 0) > (answered?.id ?? 0));
    await run(alice, await ask(4), said("await plurnk.done({});", "await plurnk.done({\"text\":\"Speech after the completion.\"});"));
    assert.equal(
        (await replyOf(alice))?.id,
        cancelled?.id,
        "neither a silent empty completion nor speech after completion replaces an earlier finished reply",
    );
    await run(alice, await ask(5, "session://peer"), said("await plurnk.done({\"text\":\"Lateral peer answer.\"});"));
    assert.equal(
        (await replyOf(alice))?.id,
        cancelled?.id,
        "a lateral peer-only completion never replaces the session's exterior finished reply",
    );
    await run(alice, await ask(6), said("await plurnk.done({\"target\":\"acp://operator/threads/alice/messages/missing\",\"text\":\"Lost.\"});"));
    assert.equal((await replyOf(alice))?.id, cancelled?.id, "a failed delivery finishes nothing");
    // {§loop-completion}: a message another session sent, left open by a loop that ended.
    const abandoned = await ask(7, "session://boss");
    await db.test_set_loop_status.run({
        id: abandoned,
        status: 499,
        terminal_result: JSON.stringify({
            status: 499,
            problem: {
                type: "https://problems.plurnk.xyz/lifecycle:cancel/loop-cancelled",
                title: "Loop cancelled",
                status: 499,
                detail: "Cancelled.",
                instance: "session://alice",
            },
        }),
    });
    const bossCompletions = await db.test_message_completions_from.all<{
        status: number; response_id: number | null; origin: string | null;
    }>({ workspace_id: workspaceId, source: "session://boss" });
    assert.deepEqual(
        bossCompletions.map((row) => [row.status, row.response_id, row.origin]),
        [[499, null, null]],
        "loops_settle_mailbox_on_terminate settles the unanswered message 499 with response_id = NULL",
    );
    const after = await placeOf(alice);
    assert.equal(after?.reply?.id, cancelled?.id, "response-less 'DOWN' 499 settlement is not the model's reply");
    assert.notEqual(after?.lifecycle, "completed", "the lifecycle is the newest loop's, whatever the latest reply");

    const scout = await insertSession(db, workspaceId, alice, "scout");
    const scoutLoop = await insertLoop(db, scout, 1);
    await engine.injectIntoLoop(scoutLoop, "Scout the field.", [], "session://alice");
    await run(scout, scoutLoop, said("await plurnk.done({\"text\":\"Scouted.\"});"));
    assert.deepEqual([(await replyOf(scout))?.excerpt, (await replyOf(alice))?.id], ["Scouted.", cancelled?.id], "a delegated child's answer to its parent is the child's reply");
    await run(alice, await ask(8), said("await plurnk.fork({\"target\":\"session://twin\",\"prompt\":\"Carry on from here.\"});"));
    const twin = (await read()).sessions.find(({ name }) => name === "twin");
    assert.deepEqual([twin?.kind, twin?.reply], ["fork", null], "a fork's copied history holds no reply of its own");
    await insertSession(db, workspaceId, null, `_bookkeeping-${crypto.randomUUID()}`, "_plurnk");
    const other = await insertWorkspace(db, `overview-other-${crypto.randomUUID()}`);
    const namesake = await insertSession(db, other, null, "alice");

    const scoped = await read();
    assert.deepEqual(new Set(scoped.sessions.map(({ name }) => name)), new Set(["alice", "scout", "twin"]), "places only, and only the workspace's");
    assert.deepEqual(scoped.workspaces.map(({ id }) => id), [workspaceId]);
    const daemon = await read(null);
    const ours = daemon.sessions.filter(({ id }) => [alice, scout, twin?.id, namesake].includes(id));
    assert.deepEqual(ours.map(({ id }) => id), [scout, alice, ...[twin?.id ?? 0, namesake].toSorted((a, b) => b - a)],
        "the daemon's places, most recently finished first, then the rest newest first");
    assert.deepEqual(daemon.sessions.filter(({ name }) => name === "alice").map(({ workspaceId: owner }) => owner).toSorted((a, b) => a - b), [workspaceId, other].toSorted((a, b) => a - b),
        "a same-named session in another workspace is a place of its own");
    const dormant = await insertSession(db, workspaceId, null, "dormant");
    const limited = await read(workspaceId, 1);
    const twinId = twin?.id ?? 0;
    assert.deepEqual(
        [limited.sessions.map(({ id }) => id), limited.omitted],
        [[scout, alice, twinId], 1],
        "the bound retains active work (alice, twin) past limit while counting idle places left out (dormant)",
    );
    const gated = await SessionOverview.read(db, {
        workspaceId,
        limit: 1,
        excerptChars: 12,
        projectLabel: () => null,
        pending: async () => ({
            proposals: [{
                logEntryId: 1,
                sessionId: dormant,
                session: "dormant",
                loopId: 1,
                turnId: 1,
                coordinate: "1/1/1",
                op: "sh",
                target: { scheme: "exec", authority: null, pathname: "/sh/1" },
                body: "echo hi",
                attrs: {},
                owner: "acp://operator",
                subject: { type: "command", command: "echo hi", cwd: "/tmp" },
                disposition: { decision: "review" },
            }],
            interactions: [{
                interactionId: 2,
                sessionId: dormant,
                loopId: 1,
                turnId: 1,
                recipient: "acp://operator",
                request: {
                    toolName: "question",
                    mode: "form",
                    message: "Proceed?",
                    requestedSchema: { type: "object", properties: { ok: { type: "boolean" } } },
                },
            }],
        }),
    });
    assert.deepEqual([gated.sessions.map(({ id, gates }) => [id, gates]), gated.omitted], [[[scout, 0], [alice, 0], [dormant, 2], [twinId, 0]], 0],
        "the first in order, and every active or gated place, with its gates");
});
});

describe("self-session-send-reno-and-watch-reply", () => {
    test("{§op-methods-op-dispatch} {§parse-recovery} {§message-completion}: model self-session SEND normalizes to canonical DONE when concluding or targetless SEND alongside sibling work, while ambiguous or empty forms fail cleanly (#1614)", async (approvalContext) => {
        serverProposals(approvalContext, "accept");
        const mock = new Mock({
            contextWindow: 32_768,
            responses: [
                // Loop 1: single Open Message + companion note + self-session send -> canonical DONE in 1 turn
                mcpMockTurn(
                    'await plurnk.note({"text":"Checked context."});\n\n' +
                        'await plurnk.send({"target":"session://chat","text":"Direct self-send answer."});',
                ),
                // Loop 2, Turn 1: sibling read + self-session send -> canonical targetless SEND (leaves Open Message open)
                mcpMockTurn(
                    'await plurnk.read({"path":"skill://plurnk/session.md","range":"1,5"});\n\n' +
                        'await plurnk.send({"target":"session://chat","text":"Checking session reference..."});',
                ),
                // Loop 2, Turn 2: conclude after reading
                mcpMockTurn('await plurnk.done({"text":"Finished after reading."});'),
                // Loop 3, Turn 1: two Open Messages (alice + bob) -> self-session send RENOs to targetless DONE (400 send-target-required)
                mcpMockTurn('await plurnk.send({"target":"session://chat","text":"Ambiguous reply."});'),
                // Loop 3, Turn 2: empty self-send has no payload -> stays SEND and fails 422 message-empty
                mcpMockTurn('await plurnk.send({"target":"session://chat","text":""});'),
                // Loop 3, Turn 3: resolve both explicitly
                mcpMockTurn(
                    'await plurnk.done({"target":"message://chat/alice_00","text":"For Alice."});\n\n' +
                        'await plurnk.done({"target":"message://chat/bob_00","text":"For Bob."});',
                ),
            ],
        });

        await withDaemon(mock, async (db, daemon, addr) => {
            const ws = await connect(addr);
            try {
                const workspace = await rpcCall(ws, 1, "workspace.create", { name: "self-send-reno" });
                const workspaceId = (workspace.result as { id: number }).id;
                const { sessionId } = await daemon.createSession({ workspaceId, name: "chat" });
                const { sessionId: observerId } = await daemon.createSession({ workspaceId, name: "observer" });

                const repliedEvents: Array<{ sessionId: number; loopSeq: number; excerpt: string }> = [];
                const unsub = daemon.subscribeToEvents((_wsId, method, params) => {
                    if (method === "xyz.plurnk.session.replied") {
                        const p = params as { sessionId: number; loopSeq: number; reply: { excerpt: string } };
                        repliedEvents.push({ sessionId: p.sessionId, loopSeq: p.loopSeq, excerpt: p.reply.excerpt });
                    }
                });

                try {
                    const engine = new Engine({
                        db,
                        schemes: new SchemeRegistry(),
                        mimetypes: DEFAULT_MIMETYPES,
                        injectSession: async ({ sessionId: targetId, prompt }) => ({
                            action: "enqueued_new_loop",
                            loopId: targetId,
                            message: `message://chat/${prompt.length}`,
                        }),
                    });
                    // 1. Single Open Message + self-session send -> 1-turn DONE
                    const loop1 = await runLoopToTerminal(ws, 2, {
                        workspaceId,
                        sessionId,
                        prompt: "Hello there!",
                        source: "acp://hazool17/sessions/1%23chat/messages/m1",
                        actor: { id: "tg:101", handle: "hazool17" },
                    });
                    assert.equal(loop1.finalStatus, 200, "self-session send with 1 open message concludes 200 in 1 turn");
                    assert.equal((await daemon.readOpenMessages({ workspaceId, sessionId })).length, 0);

                    const logs1 = await daemon.readLog({ workspaceId, sessionId, loopSeq: 1 });
                    const doneRow1 = logs1.find((row) => row.origin === "model" && row.op === "done");
                    assert.ok(doneRow1 !== undefined, "committed log entry is canonical done");
                    assert.equal(
                        logs1.some((row) => row.origin === "model" && row.op === "send"),
                        false,
                        "no self-injected send row was recorded",
                    );
                    const ops1 = await clientRead(engine, db, {
                        workspaceId,
                        sessionId: observerId,
                        statement: statement(`await plurnk.read({"path":"ops://chat/1/${doneRow1.turnSeq}"});`),
                    });
                    assert.equal(ops1.status, 200);
                    assert.ok("content" in ops1);
                    assert.match(String(ops1.content), /plurnk\.done\(\{"text":"Direct self-send answer\."\}\)/u);
                    assert.doesNotMatch(String(ops1.content), /session:\/\/chat/u);
                    assert.deepEqual(repliedEvents, [
                        { sessionId, loopSeq: 1, excerpt: "Direct self-send answer." },
                    ]);

                    // 2. Sibling read + self-session send -> targetless progress SEND, then DONE on turn 2
                    const loop2 = await runLoopToTerminal(ws, 3, {
                        workspaceId,
                        sessionId,
                        prompt: "Read the reference first.",
                        source: "acp://hazool17/sessions/1%23chat/messages/m2",
                        actor: { id: "tg:101", handle: "hazool17" },
                    });
                    assert.equal(loop2.finalStatus, 200);
                    const logs2 = await daemon.readLog({ workspaceId, sessionId, loopSeq: 2 });
                    const sendRow2 = logs2.find((row) => row.origin === "model" && row.op === "send");
                    assert.ok(sendRow2 !== undefined, "sibling read kept self-send as canonical targetless send");
                    const ops2Turn1 = await clientRead(engine, db, {
                        workspaceId,
                        sessionId: observerId,
                        statement: statement(`await plurnk.read({"path":"ops://chat/2/${sendRow2.turnSeq}"});`),
                    });
                    assert.equal(ops2Turn1.status, 200);
                    assert.ok("content" in ops2Turn1);
                    assert.match(String(ops2Turn1.content), /plurnk\.send\(\{"text":"Checking session reference\.\.\."\}\)/u);
                    assert.doesNotMatch(String(ops2Turn1.content), /session:\/\/chat/u);

                    // 3. Two Open Messages (alice + bob) -> targetless DONE fails 400 send-target-required with done recovery; empty self-send fails 422 message-empty
                    const loop3Id = await insertLoop(db, sessionId, 3);
                    await engine.injectIntoLoop(loop3Id, "Question from Alice.", [], "acp://alice/messages/a1", {
                        actor: { id: "tg:201", handle: "alice" },
                    });
                    await engine.injectIntoLoop(loop3Id, "Question from Bob.", [], "acp://bob/messages/b1", {
                        actor: { id: "tg:202", handle: "bob" },
                    });
                    const loop3Res = await engine.runLoop({
                        provider: mock,
                        workspaceId,
                        sessionId,
                        loopId: loop3Id,
                        maxTurns: 5,
                        messages: [],
                    });
                    assert.equal(loop3Res.result.status, 200);
                    const logs3 = await daemon.readLog({ workspaceId, sessionId, loopSeq: 3 });
                    const ambiguousDone = logs3.find((row) => row.origin === "model" && row.op === "done" && row.statusRx === 400);
                    assert.ok(ambiguousDone !== undefined, "ambiguous self-send normalized to done and failed 400 send-target-required");
                    assert.match(JSON.stringify(ambiguousDone.rx), /send-target-required/u);
                    assert.match(JSON.stringify(ambiguousDone.rx), /message:\/\/chat\/alice_00/u);
                    assert.match(JSON.stringify(ambiguousDone.rx), /message:\/\/chat\/bob_00/u);
                    const emptySend = logs3.find((row) => row.origin === "model" && row.op === "send" && row.statusRx === 422);
                    assert.ok(emptySend !== undefined, "empty self-send stayed send and failed 422 message-empty");
                } finally {
                    unsub();
                }
            } finally {
                ws.close();
            }
        });
    });

    test("{§message-completion} {§application-session-observation} {§notifications}: silent DONE and lateral peer completions suppress Watch xyz.plurnk.session.replied while delegated child conclusions emit and WatchStore stays homomorphic (#1614)", async (approvalContext) => {
        serverProposals(approvalContext, "accept");
        const mock = new Mock({
            contextWindow: 32_768,
            responses: [
                // 1. Exterior prompt on chat -> spoken DONE ("Initial exterior answer.")
                makeMockResponse('await plurnk.done({"text":"Initial exterior answer."});', 10),
                // 2. Follow-up exterior prompt on chat -> silent DONE ({ text: "" })
                makeMockResponse('await plurnk.done({"text":""});', 10),
                // 3. Peer session sends lateral message to chat, then parks waiting for reply
                makeMockResponse(
                    'await plurnk.send({"target":"session://chat","text":"Lateral peer question?"});\n\n' +
                        'await plurnk.wait({});',
                    10,
                ),
                // 4. chat answers lateral peer message via DONE ("Lateral answer to peer.")
                makeMockResponse('await plurnk.done({"text":"Lateral answer to peer."});', 10),
                // 5. Peer receives chat's reply and concludes its own exterior prompt ("Peer report.")
                makeMockResponse('await plurnk.done({"text":"Peer report."});', 10),
                // 6. chat spawns delegated child worker via work and waits
                makeMockResponse(
                    'await plurnk.work({"target":"session://worker","prompt":"Summarize findings."});\n\n' +
                        'await plurnk.wait({});',
                    10,
                ),
                // 7. worker concludes its parent-delegated task ("Worker summary.")
                makeMockResponse('await plurnk.done({"text":"Worker summary."});', 10),
                // 8. chat finishes after worker concludes ("Final exterior synthesis.")
                makeMockResponse('await plurnk.done({"text":"Final exterior synthesis."});', 10),
            ],
        });

        await withDaemon(mock, async (_db, daemon, addr) => {
            const ws = await connect(addr);
            try {
                const workspace = await rpcCall(ws, 1, "workspace.create", { name: "watch-reply-hygiene" });
                const workspaceId = (workspace.result as { id: number }).id;
                const chat = await daemon.createSession({ workspaceId, name: "chat" });
                const peer = await daemon.createSession({ workspaceId, name: "peer" });

                const initialOverview = await daemon.readSessionOverview({
                    workspaceId,
                    limit: NotificationsEndpoint.sessionsLimit(),
                    excerptChars: NotificationsEndpoint.excerptChars(),
                });
                let watch = hydrateWatchState({
                    ...initialOverview,
                    epoch: daemon.notificationEpoch,
                });
                const repliedNotifications: Array<{ sessionId: number; excerpt: string }> = [];
                const unsub = daemon.subscribeToEvents((eventWorkspaceId, method, params, notification) => {
                    if (eventWorkspaceId === workspaceId && notification !== undefined) {
                        const reduced = reduceWatchNotification(watch, notification);
                        assert.equal(reduced.resyncRequired, false);
                        watch = reduced.state;
                    }
                    if (method === "xyz.plurnk.session.replied") {
                        const p = params as { sessionId: number; reply: { excerpt: string } };
                        repliedNotifications.push({ sessionId: p.sessionId, excerpt: p.reply.excerpt });
                    }
                });

                const assertHomomorphic = async (label: string) => {
                    const projected = projectWatchOverview(watch, {
                        limit: NotificationsEndpoint.sessionsLimit(),
                    });
                    const dbOverview = await daemon.readSessionOverview({
                        workspaceId,
                        limit: NotificationsEndpoint.sessionsLimit(),
                        excerptChars: NotificationsEndpoint.excerptChars(),
                    });
                    assert.deepEqual(projected, dbOverview, `WatchStore === readSessionOverview (${label})`);
                    return dbOverview;
                };

                try {
                    // Step 1: Exterior spoken reply on chat
                    assert.equal(
                        (await runLoopToTerminal(ws, 2, {
                            workspaceId,
                            sessionId: chat.sessionId,
                            prompt: "Give an exterior answer.",
                            source: "acp://owner/messages/1",
                        })).finalStatus,
                        200,
                    );
                    await assertHomomorphic("after exterior spoken reply");
                    assert.deepEqual(repliedNotifications, [
                        { sessionId: chat.sessionId, excerpt: "Initial exterior answer." },
                    ]);

                    // Step 2: Silent done({ text: "" }) on chat -> zero new xyz.plurnk.session.replied, preserves "Initial exterior answer."
                    assert.equal(
                        (await runLoopToTerminal(ws, 3, {
                            workspaceId,
                            sessionId: chat.sessionId,
                            prompt: "Just overheard chatter.",
                            source: "acp://chatter/messages/2",
                        })).finalStatus,
                        200,
                    );
                    const afterSilent = await assertHomomorphic("after silent done");
                    assert.equal(
                        afterSilent.sessions.find((s) => s.id === chat.sessionId)?.reply?.excerpt,
                        "Initial exterior answer.",
                        "silent done preserves prior exterior reply in overview",
                    );
                    assert.equal(repliedNotifications.length, 1, "silent done emits zero xyz.plurnk.session.replied");

                    // Step 3-5: Lateral peer -> chat -> peer
                    assert.equal(
                        (await runLoopToTerminal(ws, 4, {
                            workspaceId,
                            sessionId: peer.sessionId,
                            prompt: "Ask chat laterally.",
                            source: "acp://owner/messages/3",
                        })).finalStatus,
                        200,
                    );
                    const afterLateral = await assertHomomorphic("after lateral peer exchange");
                    assert.equal(
                        afterLateral.sessions.find((s) => s.id === chat.sessionId)?.reply?.excerpt,
                        "Initial exterior answer.",
                        "lateral peer completion does not overwrite chat's exterior reply",
                    );
                    assert.equal(
                        afterLateral.sessions.find((s) => s.id === peer.sessionId)?.reply?.excerpt,
                        "Peer report.",
                    );
                    assert.deepEqual(
                        repliedNotifications,
                        [
                            { sessionId: chat.sessionId, excerpt: "Initial exterior answer." },
                            { sessionId: peer.sessionId, excerpt: "Peer report." },
                        ],
                        "lateral reply on chat stayed off Watch xyz.plurnk.session.replied while peer's exterior conclusion emitted",
                    );

                    // Step 6-8: Parent-delegated work child -> worker's conclusion DOES emit xyz.plurnk.session.replied and populate worker.reply
                    assert.equal(
                        (await runLoopToTerminal(ws, 5, {
                            workspaceId,
                            sessionId: chat.sessionId,
                            prompt: "Delegate to worker.",
                            source: "acp://owner/messages/4",
                        })).finalStatus,
                        200,
                    );
                    const afterDelegation = await assertHomomorphic("after delegated child conclusion");
                    const workerOverview = afterDelegation.sessions.find((s) => s.name === "worker");
                    assert.equal(
                        workerOverview?.reply?.excerpt,
                        "Worker summary.",
                        "parent-delegated child conclusion populates worker.reply",
                    );
                    assert.equal(
                        afterDelegation.sessions.find((s) => s.id === chat.sessionId)?.reply?.excerpt,
                        "Final exterior synthesis.",
                    );
                    assert.equal(repliedNotifications.length, 4);
                    assert.equal(repliedNotifications[2]?.excerpt, "Worker summary.");
                    assert.equal(repliedNotifications[3]?.excerpt, "Final exterior synthesis.");
                } finally {
                    unsub();
                }
            } finally {
                ws.close();
            }
        });
    });
});

describe("passive-and-cast-message-delivery", () => {
    test("{§send} {§message-completion} {§message-arrival} {§methods}: passive (reply: false) and cast (reply: false, wake: true) delivery across idle, modelless, parked (202), and running (102) sessions, plus refusal matrix (#1615)", async (approvalContext) => {
        serverProposals(approvalContext, "accept");
        const helperTurnGate = Promise.withResolvers<void>();
        const runningTurnGate = Promise.withResolvers<void>();
        const runningTurnEntered = Promise.withResolvers<void>();
        let callIndex = 0;

        class ScriptedProvider extends Mock {
            override async generate(...args: Parameters<Mock["generate"]>): ReturnType<Mock["generate"]> {
                const idx = callIndex++;
                if (idx === 2) {
                    await helperTurnGate.promise;
                } else if (idx === 4) {
                    runningTurnEntered.resolve();
                    await runningTurnGate.promise;
                }
                return super.generate(...args);
            }
        }

        const provider = new ScriptedProvider({
            contextWindow: 32_768,
            responses: [
                // Call 0: room woken after 2 passive arrivals -> sees both in Log, only owner's message in Open Messages
                mcpMockTurn('await plurnk.done({"text":"Summarized Alice and Bob."});'),
                // Call 1: room spawns helper child and parks 202
                mcpMockTurn(
                    'await plurnk.work({"target":"session://helper","text":"Hold until released."});\n\n' +
                        'await plurnk.wait({});',
                ),
                // Call 2: helper held on helperTurnGate until passive message is sent to parked room, then concludes
                mcpMockTurn('await plurnk.done({"text":"Helper finished."});'),
                // Call 3: room wakes when helper concludes -> sees passive message sent while parked 202
                mcpMockTurn('await plurnk.done({"text":"Finished after parked passive arrival."});'),
                // Call 4: room running 102 (held at gate while passive message folds in) -> fails obligating message 499
                mcpMockTurn('await plurnk.fail({"text":"Cannot fulfill obligating request."});'),
                // Call 5: sender session sends cast (reply: false, wake: true) to room + concludes its own prompt in 1 turn
                mcpMockTurn(
                    'await plurnk.send({"target":"session://room","text":"Deploy started.","reply":false,"wake":true});\n\n' +
                        'await plurnk.done({"text":"Cast dispatched."});',
                ),
                // Call 6: room wakes from cast with zero Open Messages -> notes and concludes 200 without needing done
                mcpMockTurn('await plurnk.note({"text":"Observed deploy cast."});'),
                // Call 7: model send refusal matrix (wake: false without reply: false, and reply: false on targetless/non-session targets)
                mcpMockTurn(
                    'await plurnk.send({"target":"session://room","text":"Bad1","wake":false});\n\n' +
                        'await plurnk.send({"target":"session://room","text":"Bad2","reply":true,"wake":false});\n\n' +
                        'await plurnk.send({"text":"Bad3","reply":false});\n\n' +
                        'await plurnk.send({"target":"workspace:///doc.txt","text":"Bad4","reply":false});\n\n' +
                        'await plurnk.send({"target":"session://room/doc.txt","text":"Bad5","reply":false});',
                ),
                // Call 8: conclude sender's refusal test loop
                mcpMockTurn('await plurnk.done({"text":"Refusal matrix verified."});'),
                // Call 9: room wakes cleanly (no 413 window-overflow!) after oversized passive arrival landed born-folded, and reads a slice
                mcpMockTurn('await plurnk.read({"path":"message://room/eve_00","range":"1,3"});'),
                // Call 10: room observes the slice and concludes 200
                mcpMockTurn('await plurnk.done({"text":"Woke cleanly after born-folded passive arrival."});'),
            ],
        });
        await withDaemon(provider, async (_db, daemon, addr) => {
            const ws = await connect(addr);
            try {
                // 1. Modelless workspace: waking runLoop fails, passive runLoop succeeds 200 without model route!
                const modellessWs = await daemon.createWorkspace({
                    name: "modelless-passive",
                    config: { PLURNK_MODEL: "" },
                });
                const modellessRoom = await daemon.createSession({
                    workspaceId: modellessWs.workspaceId,
                    name: "lobby",
                });
                await assert.rejects(
                    () =>
                        daemon.runLoop({
                            workspaceId: modellessWs.workspaceId,
                            sessionId: modellessRoom.sessionId,
                            prompt: "Needs a model",
                        }),
                    /No provider is configured/u,
                );
                const modellessPassive = await daemon.runLoop({
                    workspaceId: modellessWs.workspaceId,
                    sessionId: modellessRoom.sessionId,
                    prompt: "Passive note in modelless lobby.",
                    source: "acp://alice/messages/m0",
                    actor: { id: "tg:1", handle: "alice" },
                    reply: false,
                });
                assert.equal(modellessPassive.status, 200);
                assert.equal(modellessPassive.action, "published_passive");
                assert.equal(
                    (await daemon.readOpenMessages({
                        workspaceId: modellessWs.workspaceId,
                        sessionId: modellessRoom.sessionId,
                    })).length,
                    0,
                );
                assert.equal(
                    (await daemon.readSession({
                        workspaceId: modellessWs.workspaceId,
                        identity: { id: modellessRoom.sessionId },
                    }))?.lifecycle,
                    "idle",
                    "maintenance-only passive publication leaves modelless session lifecycle idle",
                );

                // 2. Seam input refusal: wake: false without reply: false
                const wsRes = await rpcCall(ws, 1, "workspace.create", { name: "passive-cast-matrix" });
                const workspaceId = (wsRes.result as { id: number }).id;
                const room = await daemon.createSession({ workspaceId, name: "room" });
                const sender = await daemon.createSession({ workspaceId, name: "sender" });

                for (const badFlags of [{ wake: false }, { reply: true, wake: false }] as const) {
                    await assert.rejects(
                        () =>
                            daemon.runLoop({
                                workspaceId,
                                sessionId: room.sessionId,
                                prompt: "Invalid flags",
                                ...badFlags,
                            }),
                        /wake-required-for-reply|requires reply: false/u,
                    );
                }

                // Track runtime log/entry events for room
                const roomArrivalBodies: string[] = [];
                const offRuntime = daemon.subscribeToRuntimeStream((eventWsId, method, params) => {
                    if (eventWsId === workspaceId && method === "log/entry") {
                        const entry = (params as { entry: { sessionId: number; attrs?: { kind?: string }; tx?: unknown } }).entry;
                        if (entry.sessionId === room.sessionId && entry.attrs?.kind === "message") {
                            roomArrivalBodies.push(JSON.stringify(entry.tx));
                        }
                    }
                });

                try {
                    // 3. Idle configured session: two passive multi-actor messages -> zero LLM calls, zero Open Messages, immediate log/entry
                    const p1 = await daemon.runLoop({
                        workspaceId,
                        sessionId: room.sessionId,
                        prompt: "Alice: good morning everyone!",
                        source: "acp://alice/messages/p1",
                        actor: { id: "tg:10", handle: "alice" },
                        reply: false,
                    });
                    const p2 = await daemon.runLoop({
                        workspaceId,
                        sessionId: room.sessionId,
                        prompt: "Bob: morning Alice!",
                        source: "acp://bob/messages/p2",
                        actor: { id: "tg:11", handle: "bob" },
                        reply: false,
                        wake: false,
                    });
                    assert.equal(p1.action, "published_passive");
                    assert.equal(p2.action, "published_passive");
                    assert.equal(provider.received.length, 0, "passive arrivals on idle session invoke zero inference calls");
                    assert.equal((await daemon.readOpenMessages({ workspaceId, sessionId: room.sessionId })).length, 0);
                    assert.equal(roomArrivalBodies.length, 2, "both passive arrivals emitted live log/entry immediately");

                    // Waking call arrives -> Turn 0 init still runs, both passive messages appear in packet Log, only 1 Open Message!
                    const wake1 = await runLoopToTerminal(ws, 2, {
                        workspaceId,
                        sessionId: room.sessionId,
                        prompt: "Summarize the room chatter.",
                        source: "acp://owner/messages/w1",
                    });
                    assert.equal(wake1.finalStatus, 200);
                    assert.equal(provider.received.length, 1);
                    const firstPacketText = userText(provider.received[0]);
                    assert.match(firstPacketText, /Alice: good morning everyone!/u);
                    assert.match(firstPacketText, /Bob: morning Alice!/u);

                    // 4. Parked (202) session: passive message publishes immediately without waking the parked loop
                    const parkedPromise = new Promise<void>((resolve) => {
                        const off = daemon.subscribeToEvents((_w, method, params) => {
                            if (method === "xyz.plurnk.loop.parked" && (params as { sessionId?: number }).sessionId === room.sessionId) {
                                off();
                                resolve();
                            }
                        });
                    });
                    const parkedTerminated = new Promise<{ status: number }>((resolve) => {
                        const off = daemon.subscribeToEvents((_w, method, params) => {
                            if (method === "xyz.plurnk.loop.terminated" && (params as { sessionId?: number }).sessionId === room.sessionId) {
                                off();
                                resolve((params as { result: { status: number } }).result);
                            }
                        });
                    });
                    await daemon.runLoop({
                        workspaceId,
                        sessionId: room.sessionId,
                        prompt: "Run slow stream.",
                        source: "acp://owner/messages/w2",
                    });
                    await parkedPromise;
                    const passiveWhileParked = await daemon.runLoop({
                        workspaceId,
                        sessionId: room.sessionId,
                        prompt: "Carol: passive note while parked.",
                        source: "acp://carol/messages/p3",
                        actor: { id: "tg:12", handle: "carol" },
                        reply: false,
                    });
                    assert.equal(passiveWhileParked.action, "published_passive");
                    assert.equal(
                        (await daemon.readSession({ workspaceId, identity: { id: room.sessionId } }))?.lifecycle,
                        "parked",
                        "passive arrival leaves parked (202) loop parked without waking",
                    );
                    assert.equal(
                        (await daemon.readOpenMessages({ workspaceId, sessionId: room.sessionId })).length,
                        1,
                        "only w2 remains an Open Message; Carol's passive note added none",
                    );
                    helperTurnGate.resolve();
                    assert.equal((await parkedTerminated).status, 200);
                    const postParkPacket = userText(provider.received[3]);
                    assert.match(postParkPacket, /Carol: passive note while parked\./u);

                    // 5. Running (102) session + all-499 FAIL outcome isolation:
                    // Fold a passive message while Call 4 is mid-flight; Call 4 emits FAIL (499).
                    // Passive message flushes in trailing maintenance turn with zero extra LLM call, and loop still settles 499!
                    const runningTerminated = new Promise<{ status: number }>((resolve) => {
                        const off = daemon.subscribeToEvents((_w, method, params) => {
                            if (method === "xyz.plurnk.loop.terminated" && (params as { sessionId?: number }).sessionId === room.sessionId) {
                                off();
                                resolve((params as { result: { status: number } }).result);
                            }
                        });
                    });
                    await daemon.runLoop({
                        workspaceId,
                        sessionId: room.sessionId,
                        prompt: "Do impossible thing.",
                        source: "acp://owner/messages/w3",
                    });
                    await runningTurnEntered.promise;
                    const foldedPassive = await daemon.runLoop({
                        workspaceId,
                        sessionId: room.sessionId,
                        prompt: "Dave: passive note mid-turn.",
                        source: "acp://dave/messages/p4",
                        actor: { id: "tg:13", handle: "dave" },
                        reply: false,
                    });
                    assert.equal(foldedPassive.action, "injected_next_turn");
                    runningTurnGate.resolve();
                    const failedOutcome = await runningTerminated;
                    assert.equal(
                        failedOutcome.status,
                        499,
                        "pre-settled 200 passive arrival does not mask an all-499 obligating FAIL outcome",
                    );
                    assert.equal(provider.received.length, 5, "trailing passive arrival caused zero extra inference call");
                    await waitFor(
                        () => roomArrivalBodies,
                        (bodies) => bodies.some((b) => b.includes("Dave: passive note mid-turn.")),
                        { timeoutMs: 5_000 },
                    );

                    // 6. Active cast (reply: false, wake: true) via peer session send:
                    // sender dispatches cast + done in 1 turn (zero sender hold!) while room wakes with zero Open Messages and concludes 200 after note!
                    const roomCastDone = new Promise<{ status: number }>((resolve) => {
                        const off = daemon.subscribeToEvents((_w, method, params) => {
                            if (method === "xyz.plurnk.loop.terminated" && (params as { sessionId?: number }).sessionId === room.sessionId) {
                                off();
                                resolve((params as { result: { status: number } }).result);
                            }
                        });
                    });
                    const senderCastLoop = await runLoopToTerminal(ws, 3, {
                        workspaceId,
                        sessionId: sender.sessionId,
                        prompt: "Notify room via cast.",
                        source: "acp://owner/messages/s1",
                    });
                    assert.equal(senderCastLoop.finalStatus, 200, "sender concluded in 1 turn with zero message obligation hold");
                    assert.equal((await roomCastDone).status, 200, "room woke on cast and concluded 200 after note without needing done");
                    const castPacketText = userText(provider.received[6]);
                    assert.match(castPacketText, /Deploy started\./u);
                    assert.match(castPacketText, /Dave: passive note mid-turn\./u);

                    // 7. Model send refusal matrix (wake-required-for-reply & reply-options-unsupported)
                    const refusalLoop = await runLoopToTerminal(ws, 4, {
                        workspaceId,
                        sessionId: sender.sessionId,
                        prompt: "Exercise send option refusals.",
                        source: "acp://owner/messages/s2",
                    });
                    assert.equal(refusalLoop.finalStatus, 200);
                    const senderLogs = await daemon.readLog({ workspaceId, sessionId: sender.sessionId });
                    const failedSends = senderLogs
                        .filter((row) => row.origin === "model" && row.op === "send" && row.statusRx === 400)
                        .toSorted((a, b) => a.id - b.id);
                    assert.equal(failedSends.length, 5);
                    assert.match(JSON.stringify(failedSends[0]?.rx), /wake-required-for-reply/u);
                    assert.match(JSON.stringify(failedSends[1]?.rx), /wake-required-for-reply/u);
                    assert.match(JSON.stringify(failedSends[2]?.rx), /reply-options-unsupported/u);
                    assert.match(JSON.stringify(failedSends[3]?.rx), /reply-options-unsupported/u);
                    assert.match(JSON.stringify(failedSends[4]?.rx), /reply-options-unsupported/u);

                    // 8. {§tokenomics} {§message-arrival}: oversized passive arrival lands born-folded via ContextFit
                    const hugePassiveBody = Array.from(
                        { length: 400 },
                        (_, i) => `DUMP_LINE_${i}_${"x".repeat(190)}`,
                    ).join("\n");
                    const hugePassive = await daemon.runLoop({
                        workspaceId,
                        sessionId: room.sessionId,
                        prompt: hugePassiveBody,
                        source: "acp://eve/messages/p5",
                        actor: { id: "tg:14", handle: "eve" },
                        reply: false,
                    });
                    assert.equal(hugePassive.action, "published_passive");
                    const postHugeWake = await runLoopToTerminal(ws, 5, {
                        workspaceId,
                        sessionId: room.sessionId,
                        prompt: "Check status after Eve's huge paste.",
                        source: "acp://owner/messages/w4",
                    });
                    assert.equal(
                        postHugeWake.finalStatus,
                        200,
                        "oversized passive arrival landed born-folded instead of triggering 413 window-overflow",
                    );
                    const postHugePacket = userText(provider.received[9]);
                    assert.doesNotMatch(postHugePacket, /DUMP_LINE_399/u, "oversized passive body is folded out of ## Log");
                    assert.match(postHugePacket, /"lines":400/u, "born-folded passive row reports its line size");
                    const allTurn10Text = provider.received[10].map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content))).join("\n");
                    assert.match(allTurn10Text, /DUMP_LINE_0_/u, "full passive message remains readable on demand via message://room/eve_00");
                } finally {
                    offRuntime();
                }
            } finally {
                ws.close();
            }
        });
    });
});
