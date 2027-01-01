import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { describe } from "node:test";
import { createHttpStream } from "@agentclientprotocol/sdk/experimental/http-client";
import { PROTOCOL_VERSION, client as createAcpClient, methods as acpMethods } from "@agentclientprotocol/sdk/experimental/v2/unstable";
import { createWebSocketStream } from "@agentclientprotocol/sdk/experimental/ws-client";
import { Problems, Validator, type OperationResult, type PassiveStreamResult, type ProblemDetails } from "@plurnk/plurnk-contracts";
import { Mock } from "@plurnk/plurnk-providers";
import HostPaths from "../../src/config/HostPaths.ts";
import Daemon from "../../src/server/Daemon.ts";
import HttpListener from "../../src/server/HttpListener.ts";
import { serverProposals } from "./_approval.ts";
import { insertSession, insertWorkspace, openMigrated } from "./_db.ts";
import { makeMockResponse, userText } from "./_mock.ts";
import { viableWindow } from "./_provider.ts";
import { waitFor, waitForDb } from "./_rpc.ts";

const expectProblem = async (attempt: Promise<unknown>): Promise<ProblemDetails> => {
    try {
        await attempt;
    } catch (cause) {
        const problem = Problems.fromError(cause);
        if (problem !== null) return problem;
        throw cause;
    }
    assert.fail("expected operation to throw a Problem");
};

const waitLoopTerminated = async (
    daemon: Daemon,
    run: () => Promise<{ readonly loopId: number }>,
): Promise<{ readonly loopId: number; readonly result: OperationResult }> => {
    const ended: Array<{ loopId: number; result: OperationResult }> = [];
    const off = daemon.subscribeToEvents((_ws, method, params) => {
        if (method === "xyz.plurnk.loop.terminated") {
            ended.push(params as { loopId: number; result: OperationResult });
        }
    });
    try {
        const started = await run();
        await waitFor(() => ended, (items) => items.some((item) => item.loopId === started.loopId), { timeoutMs: 20_000 });
        const matched = ended.find((item) => item.loopId === started.loopId);
        assert.ok(matched, "expected terminated event for loop");
        return matched;
    } finally {
        off();
    }
};

describe("{§stream} Passive streams & segmented forever streams", () => {
    test("{§stream} {§channels}: producer target admission refuses core/static/executor schemes and admits external producer schemes across append, replace, named channels, and close", async (t) => {
        const db = await openMigrated();
        const daemon = new Daemon({ db });
        t.after(async () => {
            await daemon.stop();
            await db.close();
        });
        await daemon.start();
        const workspaceId = await insertWorkspace(db, `passive-admission-${crypto.randomUUID()}`);

        const rejectedTargets = [
            "",
            "relative/feed.jsonl",
            "1bad:///feed.jsonl",
            "telegram:///",
            "telegram://",
            "telegram:///chats/42?foo=1",
            "session://session1/feed.jsonl",
            "workspace:///feed.jsonl",
            "file:///tmp/feed.jsonl",
            "exec:///sh/1",
            "http://example.com/feed.jsonl",
            "https://example.com/feed.jsonl",
            "ws://example.com/feed",
            "wss://example.com/feed",
            "mcp:///plurnk.md",
            "plurnk:///AGENTS.md",
            "skill://plurnk/SKILL.md",
            "persona://reviewer/PERSONA.md",
            "storage:///workspace",
            "schedule:///daily",
            "message://session1/operator_1",
            "sh:///run.sh",
            "js:///run.js",
            "python3:///run.py",
        ];
        for (const badTarget of rejectedTargets) {
            const problem = await expectProblem(
                daemon.appendPassiveStream({
                    workspaceId,
                    target: badTarget,
                    content: "{\"seq\":1}\n",
                }),
            );
            assert.equal(problem.status, 400, `expected 400 for ${JSON.stringify(badTarget)}`);
            assert.ok(
                problem.type === "https://problems.plurnk.xyz/daemon/stream/invalid-stream-target"
                || problem.type === "https://problems.plurnk.xyz/daemon/stream/scheme-not-passive-stream",
                `unexpected problem type ${problem.type} for ${badTarget}`,
            );
        }

        const streamEvents: Array<{ target: string; channel: string; text?: string }> = [];
        t.after(
            daemon.subscribeToRuntimeStream((wsId, method, params) => {
                if (wsId === workspaceId && method === "stream/event") {
                    streamEvents.push(params as { target: string; channel: string; text?: string });
                }
            }),
        );

        const r1 = await daemon.appendPassiveStream({
            workspaceId,
            target: "telegram:///chats/-1001234/messages.jsonl",
            content: "{\"id\":1,\"text\":\"hello\"}\n",
        });
        Validator.assertPassiveStreamResult(r1);
        assert.equal(r1.target, "telegram:///chats/-1001234/messages.jsonl");
        assert.equal(r1.channel, "body");
        assert.equal(r1.mimetype, "application/jsonl");
        assert.equal(r1.state, "passive");
        assert.equal(r1.firstLine, 1);
        assert.equal(r1.lines, 1);
        assert.ok(r1.retainedBytes > 0);
        assert.equal(streamEvents.length, 1);
        assert.equal(streamEvents[0]?.target, "telegram:///chats/-1001234/messages.jsonl");

        const r2 = await daemon.appendPassiveStream({
            workspaceId,
            target: "telegram://bot_alpha/chats/42/events.json#audit",
            content: "{\"status\":\"ready\"}\n",
            mimetype: "application/json",
            mode: "replace",
        });
        Validator.assertPassiveStreamResult(r2);
        assert.equal(r2.target, "telegram:///bot_alpha/chats/42/events.json#audit");
        assert.equal(r2.channel, "audit");
        assert.equal(r2.mimetype, "application/json");
        assert.equal(r2.state, "passive");

        const closedOk = await daemon.closePassiveStream({
            workspaceId,
            target: "telegram:///chats/-1001234/messages.jsonl",
        });
        assert.equal(closedOk.state, "closed");
        assert.equal(closedOk.lines, 1);

        const closedNamed = await daemon.closePassiveStream({
            workspaceId,
            target: "telegram://bot_alpha/chats/42/events.json#audit",
        });
        assert.equal(closedNamed.state, "closed");

        const missingClose = await expectProblem(
            daemon.closePassiveStream({
                workspaceId,
                target: "telegram:///chats/missing/messages.jsonl",
            }),
        );
        assert.equal(missingClose.status, 404);
    });

    test("{§stream} {§content-store} {§matcher-dispatch}: segmented forever-stream FIFO head rotation preserves monotonic 1-based line coordinates across READ and FIND and returns 416 on evicted lines", async (t) => {
        serverProposals(t, "accept");
        const prevSeg = process.env.PLURNK_SERVICE_STREAM_SEGMENT_BYTES;
        const prevRetain = process.env.PLURNK_SERVICE_RETAIN_STREAM_BYTES;
        const prevPreviewLines = process.env.PLURNK_SERVICE_PREVIEW_LINES;
        process.env.PLURNK_SERVICE_STREAM_SEGMENT_BYTES = "64";
        process.env.PLURNK_SERVICE_RETAIN_STREAM_BYTES = "180";
        process.env.PLURNK_SERVICE_PREVIEW_LINES = "3";
        t.after(() => {
            if (prevSeg === undefined) delete process.env.PLURNK_SERVICE_STREAM_SEGMENT_BYTES;
            else process.env.PLURNK_SERVICE_STREAM_SEGMENT_BYTES = prevSeg;
            if (prevRetain === undefined) delete process.env.PLURNK_SERVICE_RETAIN_STREAM_BYTES;
            else process.env.PLURNK_SERVICE_RETAIN_STREAM_BYTES = prevRetain;
            if (prevPreviewLines === undefined) delete process.env.PLURNK_SERVICE_PREVIEW_LINES;
            else process.env.PLURNK_SERVICE_PREVIEW_LINES = prevPreviewLines;
        });

        const db = await openMigrated();
        const workspaceId = await insertWorkspace(db, `forever-stream-${crypto.randomUUID()}`);
        const sessionId = await insertSession(db, workspaceId, null, "reader", "model");

        const target = "telegram:///chats/forever/messages.jsonl";
        const mock = new Mock({
            contextWindow: viableWindow(),
            responses: [
                makeMockResponse(
                    [
                        `await plurnk.read(${JSON.stringify({ path: target })});`,
                        `await plurnk.read(${JSON.stringify({ path: target, range: "-3,-1" })});`,
                        `await plurnk.read(${JSON.stringify({ path: target, range: "1,2" })});`,
                        `await plurnk.read(${JSON.stringify({ path: target, range: "19,1,20,12" })});`,
                        `await plurnk.read(${JSON.stringify({ path: target, range: "1,1,2,5" })});`,
                        `await plurnk.read(${JSON.stringify({ path: target, pattern: "/needle_19/" })});`,
                        `await plurnk.find(${JSON.stringify({ path: "telegram:///**", pattern: "/needle_18/" })});`,
                        `await plurnk.find(${JSON.stringify({ path: "telegram:///**", pattern: "~needle_20" })});`,
                        `await plurnk.done({"text":"Verified forever stream."});`,
                    ].join("\n"),
                ),
                makeMockResponse(`await plurnk.done({"text":"Verified forever stream after strike-free recovery."});`),
            ],
        });
        const daemon = new Daemon({ db, provider: mock });
        t.after(async () => {
            await daemon.stop();
            await db.close();
        });
        await daemon.start();

        let latest!: PassiveStreamResult;
        for (let i = 1; i <= 20; i += 1) {
            const line = `{"line":${i},"tag":"needle_${i}","body":"payload-${String(i).padStart(3, "0")}"}\n`;
            latest = await daemon.appendPassiveStream({
                workspaceId,
                target,
                content: line,
            });
        }

        assert.equal(latest.lines, 20, "total monotonic line count reaches 20");
        assert.ok(latest.firstLine > 1, `expected head segments evicted (firstLine=${latest.firstLine} > 1)`);
        assert.ok(latest.retainedBytes <= 256, `expected bounded retainedBytes, got ${latest.retainedBytes}`);

        const segments = await db.test_passive_channel_segments.all<{
            seq: number;
            first_line: number;
            lines: number;
            byte_length: number;
            content: string;
        }>({
            entry_id: latest.entryId,
            name: "body",
        });
        assert.ok(segments.length >= 2 && segments.length <= 4, `expected bounded segment count, got ${segments.length}`);
        assert.equal(segments[0]?.first_line, latest.firstLine);

        const clientFullRead = await daemon.readEntryChannel({
            workspaceId,
            sessionId,
            target,
        });
        const fullBody = clientFullRead.entry?.channels.body;
        assert.equal(fullBody?.mimetype, "application/jsonl");
        assert.equal(fullBody?.state, "passive");
        assert.ok(fullBody?.content.includes(`"needle_20"`));
        assert.ok(!fullBody?.content.includes(`"needle_1"`), "evicted head line is absent from retained body");

        await waitLoopTerminated(daemon, () =>
            daemon.runLoop({ workspaceId, sessionId, prompt: "Inspect the rotated telegram stream." }),
        );

        const logRows = await daemon.readLog({ workspaceId, sessionId, limit: 200 });
        const modelOps = logRows.filter((r) => r.origin === "model" && (r.op === "read" || r.op === "find"));

        // 1. Markerless READ returns first retained page starting at `firstLine`
        const markerlessRead = modelOps.find((r) => {
            if (r.op !== "read" || r.statusRx !== 200 || typeof r.rx !== "object" || r.rx === null) return false;
            return (r.rx as { startLine?: number }).startLine === latest.firstLine;
        });
        assert.ok(markerlessRead, `expected markerless READ starting at firstLine=${latest.firstLine}`);

        // 2. Negative tail READ (`-3,-1`) returns lines [18, 20]
        const tailRead = modelOps.find((r) => {
            if (r.op !== "read" || r.statusRx !== 200 || typeof r.rx !== "object" || r.rx === null) return false;
            const parsed = r.rx as { startLine?: number; range?: { returned?: number[] }; content?: string };
            return parsed.startLine === 18 && parsed.range?.returned?.[1] === 20 && Boolean(parsed.content?.includes("needle_20"));
        });
        assert.ok(tailRead, "expected negative tail READ (-3,-1) to return lines 18..20");

        // 3. Evicted head READ (`1,2` and 4-mark `1,1,2,5`) fails 416 range-not-satisfiable naming firstLine
        const evictedReads = modelOps.filter((r) => r.op === "read" && r.statusRx === 416);
        assert.equal(evictedReads.length, 2, `expected 2 416s on evicted head lines in ${JSON.stringify(modelOps)}`);
        for (const evictedRead of evictedReads) {
            const evictedParsed = evictedRead.rx as OperationResult;
            assert.equal(evictedParsed.problem?.type, "https://problems.plurnk.xyz/schemes/slicer/range-not-satisfiable");
            assert.match(evictedParsed.problem?.detail ?? "", new RegExp(`\\(${latest.firstLine}\\.\\.`, "u"));
        }

        // 3b. 4-mark column-bounded READ (`19,1,20,12`) shifts region coordinates to 19..20
        const regionRead = modelOps.find((r) => {
            if (r.op !== "read" || r.statusRx !== 200 || typeof r.rx !== "object" || r.rx === null) return false;
            const parsed = r.rx as { startLine?: number; region?: { startLine?: number; endLine?: number }; content?: string };
            return parsed.region?.startLine === 19 && parsed.region?.endLine === 20 && Boolean(parsed.content?.includes(`{"line":20`));
        });
        assert.ok(regionRead, "expected 4-mark column-bounded READ (19,1,20,12) to shift region to 19..20");

        // 4. Pattern READ (`/needle_19/`) shifts line coordinate to 19
        const patternRead = modelOps.find((r) => {
            if (r.op !== "read" || r.statusRx !== 200 || typeof r.rx !== "object" || r.rx === null) return false;
            const parsed = r.rx as { startLine?: number; content?: string };
            return parsed.startLine === 19 && Boolean(parsed.content?.includes("needle_19"));
        });
        assert.ok(patternRead, "expected pattern READ (/needle_19/) to report monotonic startLine=19");

        // 5. Regex FIND (`/needle_18/`) & FTS FIND (`~needle_20`) shift region coordinates to 18 and 20
        const findRows = modelOps.filter((r) => r.op === "find" && r.statusRx === 200);
        const regexFind = findRows.find((r) => JSON.stringify(r.rx).includes("18,") && JSON.stringify(r.rx).includes("telegram:///chats/forever/messages.jsonl"));
        assert.ok(regexFind, `expected regex FIND match at line 18 in ${JSON.stringify(findRows)}`);
        const ftsFind = findRows.find((r) => JSON.stringify(r.rx).includes("20,") && JSON.stringify(r.rx).includes("telegram:///chats/forever/messages.jsonl"));
        assert.ok(ftsFind, `expected FTS FIND match at line 20 in ${JSON.stringify(findRows)}`);
    });

    test("{§stream} {§stream-control} {§session-initialization-entry} {§env-delta} {§machine-processes}: Turn-0 discovery, coalesced env-delta (broadcast & session-scoped), read-only model enforcement, COPY source, and FORK exclusion", async (t) => {
        serverProposals(t, "accept");
        const prevFilesItems = process.env.PLURNK_SERVICE_FILES_ITEMS;
        process.env.PLURNK_SERVICE_FILES_ITEMS = "-1";
        t.after(() => {
            if (prevFilesItems === undefined) delete process.env.PLURNK_SERVICE_FILES_ITEMS;
            else process.env.PLURNK_SERVICE_FILES_ITEMS = prevFilesItems;
        });

        const db = await openMigrated();
        const workspaceId = await insertWorkspace(db, `passive-model-${crypto.randomUUID()}`);
        const sessionA = await insertSession(db, workspaceId, null, "alpha", "model");
        const sessionB = await insertSession(db, workspaceId, null, "beta", "model");

        const feedUri = "telegram:///chats/general/messages.jsonl";
        const privateUri = "telegram:///dms/alpha/messages.jsonl";

        const mock = new Mock({
            contextWindow: viableWindow(),
            responses: [
                // Loop 1 on sessionA: Turn-0 discovers telegram:///*; model verifies COPY works and EDIT/MOVE/KILL fail 403
                makeMockResponse(
                    [
                        `await plurnk.copy(${JSON.stringify({ from: feedUri, to: "workspace:///archive.jsonl" })});`,
                        `await plurnk.edit(${JSON.stringify({ path: feedUri, range: "-1", content: "forged\\n" })});`,
                        `await plurnk.move(${JSON.stringify({ from: feedUri, to: "workspace:///stolen.jsonl" })});`,
                        `await plurnk.kill(${JSON.stringify({ path: feedUri })});`,
                        `await plurnk.done({"text":"Turn 1 complete."});`,
                    ].join("\n"),
                ),
                makeMockResponse(`await plurnk.done({"text":"Turn 1 settled after expected 403 refusals."});`),
                // Loop 2 on sessionA: observes coalesced broadcast + alpha-scoped env-delta
                makeMockResponse(`await plurnk.done({"text":"Observed coalesced delta on alpha."});`),
                // Loop 1 on sessionB: observes staggered coalesced broadcast delta, NOT alpha-scoped delta
                makeMockResponse(`await plurnk.done({"text":"Observed coalesced delta on beta."});`),
            ],
        });

        const daemon = new Daemon({ db, provider: mock });
        t.after(async () => {
            await daemon.stop();
            await db.close();
        });
        await daemon.start();

        // Seed stream before sessionA's very first loop so Turn-0 discovers `telegram:///*`
        await daemon.appendPassiveStream({
            workspaceId,
            target: feedUri,
            content: "{\"m\":1}\n{\"m\":2}\n",
        });

        await waitLoopTerminated(daemon, () =>
            daemon.runLoop({ workspaceId, sessionId: sessionA, prompt: "Check Turn-0 and read-only rules." }),
        );

        const packet0 = userText(mock.received[0] ?? []);
        assert.match(packet0, /telegram:\/\/\/\*/u, "Turn-0 catalog preview discovers external telegram:///* scheme");
        assert.match(packet0, /1:\{"m":1\}/u, "First inference turn packet renders initial passive-stream lines OPEN");
        assert.match(packet0, /2:\{"m":2\}/u, "First inference turn packet renders line 2 OPEN");

        const alphaLog1 = await daemon.readLog({ workspaceId, sessionId: sessionA, limit: 200 });

        const copyRow = alphaLog1.find((r) => r.origin === "model" && r.op === "copy");
        assert.equal(copyRow?.statusRx, 201, "COPY from passive stream into workspace:/// succeeds");

        const editRow = alphaLog1.find((r) => r.origin === "model" && r.op === "edit" && r.scheme === "telegram");
        assert.equal(editRow?.statusRx, 403, "model EDIT on passive stream fails 403");

        const moveRow = alphaLog1.find((r) => r.origin === "model" && r.op === "move");
        assert.equal(moveRow?.statusRx, 403, "model MOVE from passive stream fails 403");

        const killRow = alphaLog1.find((r) => r.origin === "model" && r.op === "kill" && r.scheme === "telegram");
        assert.equal(killRow?.statusRx, 403, "model KILL on passive stream fails 403");
        assert.equal(
            (killRow?.rx as OperationResult | undefined)?.problem?.type,
            "https://problems.plurnk.xyz/engine/dispatcher/passive-stream-read-only",
        );

        // Append 5 times while both sessions are idle -> must coalesce in place in `ambient_events`!
        const eventsBefore = await db.test_passive_ambient_events_by_workspace.all<{ id: number; pathname: string }>({
            workspace_id: workspaceId,
        });
        for (let m = 3; m <= 7; m += 1) {
            await daemon.appendPassiveStream({
                workspaceId,
                target: feedUri,
                content: `{"m":${m}}\n`,
            });
        }
        const eventsAfterBurst = await db.test_passive_ambient_events_by_workspace.all<{
            id: number;
            recipient_session_id: number | null;
            source: string;
            pathname: string | null;
            rx: string;
        }>({
            workspace_id: workspaceId,
        });
        const newFeedEvents = eventsAfterBurst.filter(
            (e) => e.pathname === "/chats/general/messages.jsonl" && !eventsBefore.some((prev) => prev.id === e.id),
        );
        assert.equal(newFeedEvents.length, 1, "5 idle appends coalesce into 1 ambient_events row");
        assert.equal(newFeedEvents[0]?.source, "telegram");
        assert.equal(newFeedEvents[0]?.recipient_session_id, null);
        const coalescedReceipt = (JSON.parse(newFeedEvents[0]?.rx ?? "{}") as { receipt?: { before?: number; after?: number } }).receipt;
        assert.equal(coalescedReceipt?.before, 2);
        assert.equal(coalescedReceipt?.after, 7);

        // Also append a session-scoped passive update for sessionA ONLY
        await daemon.appendPassiveStream({
            workspaceId,
            sessionId: sessionA,
            target: privateUri,
            content: "{\"dm\":\"secret-for-alpha\"}\n",
        });

        // Wake sessionA (advancing sessionA's cursor past line 7), then append 2 MORE lines (8..9) before waking sessionB!
        // sessionB's pull over (cursor, highWater] sees TWO ambient_events rows (2->7 and 7->9) and must coalesce them at pull time into ONE log row (2->9 or 0->9)!
        await waitLoopTerminated(daemon, () =>
            daemon.runLoop({ workspaceId, sessionId: sessionA, prompt: "Observe burst." }),
        );

        const packetAlpha2 = userText(mock.received[2] ?? []);
        assert.match(packetAlpha2, /3:\{"m":3\}/u, "Loop 2 renders newly appended line 3 OPEN");
        assert.match(packetAlpha2, /7:\{"m":7\}/u, "Loop 2 renders newly appended line 7 OPEN");
        assert.match(packetAlpha2, /"dm":"secret-for-alpha"/u, "Loop 2 renders alpha-scoped passive stream OPEN");

        const alphaDeltas = (await daemon.readLog({ workspaceId, sessionId: sessionA, limit: 200 }))
            .filter((r) => r.loopSeq === 2 && r.origin === "_plurnk" && r.source === "telegram" && r.op === "read");
        const alphaFeedDeltas = alphaDeltas.filter((r) => r.pathname === "/chats/general/messages.jsonl");
        assert.equal(
            alphaFeedDeltas.length,
            1,
            "sessionA receives exactly 1 coalesced READ delta row for feedUri",
        );
        const alphaFeedRx = alphaFeedDeltas[0]?.rx as { startLine?: number; content?: string; range?: { total?: number; returned?: [number, number] } } | undefined;
        assert.equal(alphaFeedRx?.startLine, 3, "incremental delta starts after previously observed line 2");
        assert.deepEqual(alphaFeedRx?.range?.returned, [3, 7]);
        assert.equal(alphaFeedRx?.range?.total, 7);
        assert.doesNotMatch(alphaFeedRx?.content ?? "", /"m":1/u, "incremental delta never duplicates already-observed lines");
        assert.equal(
            alphaDeltas.filter((r) => r.pathname === "/dms/alpha/messages.jsonl").length,
            1,
            "sessionA receives its session-scoped delta row",
        );

        await daemon.appendPassiveStream({
            workspaceId,
            target: feedUri,
            content: "{\"m\":8}\n{\"m\":9}\n",
        });

        await waitLoopTerminated(daemon, () =>
            daemon.runLoop({ workspaceId, sessionId: sessionB, prompt: "Observe staggered burst." }),
        );

        const packetBeta1 = userText(mock.received[3] ?? []);
        assert.match(packetBeta1, /1:\{"m":1\}/u);
        assert.match(packetBeta1, /9:\{"m":9\}/u);
        assert.doesNotMatch(packetBeta1, /secret-for-alpha/u);

        const betaDeltas = (await daemon.readLog({ workspaceId, sessionId: sessionB, limit: 200 }))
            .filter((r) => r.origin === "_plurnk" && r.source === "telegram" && r.op === "read");
        const betaFeedDeltas = betaDeltas.filter((r) => r.pathname === "/chats/general/messages.jsonl");
        assert.equal(betaFeedDeltas.length, 1, "sessionB coalesces staggered ambient_events into 1 READ log row");
        const betaRx = betaFeedDeltas[0]?.rx as { startLine?: number; range?: { total?: number; returned?: [number, number] } } | undefined;
        assert.equal(betaRx?.startLine, 1);
        assert.deepEqual(betaRx?.range?.returned, [1, 9]);
        assert.equal(betaRx?.range?.total, 9);
        assert.equal(
            betaDeltas.filter((r) => r.pathname === "/dms/alpha/messages.jsonl").length,
            0,
            "sessionB never receives sessionA's session-scoped passive delta",
        );

        // FORK sessionA -> forked session succeeds without copying or failing on external passive streams
        const forked = await daemon.forkSession({
            workspaceId,
            sessionId: sessionA,
            name: "alpha-fork",
        });
        assert.equal(forked.sessionName, "alpha-fork");
        const forkRead = await daemon.readEntryChannel({
            workspaceId,
            sessionId: forked.sessionId,
            target: feedUri,
        });
        assert.ok(forkRead.entry?.channels.body?.content.includes("\"m\":9"), "workspace passive stream remains readable from forked session");
    });

    test("{§service-quiescence} {§acp-daemon-client} {§acp-action-binding} {§stream}: ?passive=1 ACP WebSocket and HTTP stream.append/stream.close preserve idleSince and survive cold daemon restart", async () => {
        const sandbox = await mkdtemp(join(tmpdir(), "plurnk-passive-restart-"));
        const stateDir = join(sandbox, "state");
        const cacheDir = join(sandbox, "cache");
        const configDir = join(sandbox, "config");
        const dataDir = join(sandbox, "data");
        await Promise.all([
            mkdir(stateDir, { recursive: true }),
            mkdir(cacheDir, { recursive: true }),
            mkdir(configDir, { recursive: true }),
            mkdir(dataDir, { recursive: true }),
        ]);
        const dbPath = join(dataDir, "plurnk.db");
        const hostPaths = new HostPaths({
            env: {
                XDG_STATE_HOME: stateDir,
                XDG_CACHE_HOME: cacheDir,
                XDG_CONFIG_HOME: configDir,
                XDG_DATA_HOME: dataDir,
            },
            home: sandbox,
        });
        const prevSched = process.env.PLURNK_SCHEDULE_ENABLED;
        const prevMcp = process.env.PLURNK_MCP_ENABLED;
        process.env.PLURNK_SCHEDULE_ENABLED = "0";
        process.env.PLURNK_MCP_ENABLED = "0";
        let db = await openMigrated(dbPath);
        let listener: HttpListener | undefined;
        let daemon: Daemon | undefined;
        try {
            const workspaceId = await insertWorkspace(db, "quiescent-bot");
            const workspace = { workspaceId };
            listener = await HttpListener.bind({
                host: "127.0.0.1",
                port: 0,
                onActivity: () => {
                    daemon?.noteActivity();
                },
            });
            daemon = new Daemon({ db, http: listener, hostPaths });
            await daemon.start();

            await new Promise((r) => setTimeout(r, 80));
            await waitForDb(() => daemon!.quiescence(), (q) => q.idle, { timeoutMs: 5_000 });
            const qInitial = await daemon.quiescence();
            assert.equal(qInitial.idle, true);
            assert.notEqual(qInitial.idleSince, null);

            const addr = listener.httpAddress();
            const wsPassiveUrl = `ws://${addr.host}:${addr.port}/acp?passive=1`;
            const httpPassiveUrl = `http://${addr.host}:${addr.port}/acp?passive=1`;

            // 1. Passive WebSocket producer: initialize + stream.append + service.quiescence preserves idleSince!
            const wsStream = createWebSocketStream(wsPassiveUrl);
            const wsApp = createAcpClient().onConnect((conn) => {
                void conn.agent.request(acpMethods.agent.initialize, {
                    protocolVersion: PROTOCOL_VERSION,
                    info: { name: "plurnkbot-ws", version: "1.0.0" },
                    capabilities: {},
                });
            });
            await wsApp.connectWith(wsStream, async (conn) => {
                await conn.initialized;
                const appended = Validator.assertPassiveStreamResult(
                    await conn.request("_plurnk/action", {
                        kind: "stream.append",
                        params: {
                            workspaceId: workspace.workspaceId,
                            target: "telegram:///chats/777/messages.jsonl",
                            content: "{\"from\":\"ws\",\"seq\":1}\n",
                        },
                    }),
                );
                assert.equal(appended.state, "passive");
                assert.equal(appended.lines, 1);

                const qDuringWs = Validator.assertServiceQuiescence(
                    await conn.request("_plurnk/action", { kind: "service.quiescence", params: {} }),
                );
                assert.equal(
                    qDuringWs.idle,
                    true,
                    `expected idle=true, got ${JSON.stringify({ qDuringWs, prep: daemon!.workspacePreparationStatus(workspace.workspaceId) })}`,
                );
                assert.deepEqual(qDuringWs.blockers, []);
                assert.equal(
                    qDuringWs.idleSince,
                    qInitial.idleSince,
                    "passive WebSocket stream.append never resets idleSince",
                );
            });

            // 2. Passive Streamable HTTP producer: initialize + stream.append + stream.close preserves idleSince!
            const httpStream = createHttpStream(httpPassiveUrl);
            const httpApp = createAcpClient().onConnect((conn) => {
                void conn.agent.request(acpMethods.agent.initialize, {
                    protocolVersion: PROTOCOL_VERSION,
                    info: { name: "plurnkbot-http", version: "1.0.0" },
                    capabilities: {},
                });
            });
            await httpApp.connectWith(httpStream, async (conn) => {
                await conn.initialized;
                const appended2 = Validator.assertPassiveStreamResult(
                    await conn.request("_plurnk/action", {
                        kind: "stream.append",
                        params: {
                            workspaceId: workspace.workspaceId,
                            target: "telegram:///chats/777/messages.jsonl",
                            content: "{\"from\":\"http\",\"seq\":2}\n",
                        },
                    }),
                );
                assert.equal(appended2.lines, 2);

                const closedSecondary = Validator.assertPassiveStreamResult(
                    await conn.request("_plurnk/action", {
                        kind: "stream.append",
                        params: {
                            workspaceId: workspace.workspaceId,
                            target: "telegram:///chats/777/status.json",
                            content: "{\"online\":true}\n",
                            mimetype: "application/json",
                            mode: "replace",
                        },
                    }),
                );
                assert.equal(closedSecondary.state, "passive");
                const closedRes = Validator.assertPassiveStreamResult(
                    await conn.request("_plurnk/action", {
                        kind: "stream.close",
                        params: {
                            workspaceId: workspace.workspaceId,
                            target: "telegram:///chats/777/status.json",
                        },
                    }),
                );
                assert.equal(closedRes.state, "closed");
            });

            const qAfterBoth = await daemon.quiescence();
            assert.equal(qAfterBoth.idle, true, `expected qAfterBoth idle=true, got ${JSON.stringify(qAfterBoth)}`);
            assert.equal(
                qAfterBoth.idleSince,
                qInitial.idleSince,
                "passive HTTP stream.append + stream.close never reset idleSince",
            );

            // 3. Cold hibernation & restart: stop daemon + close DB + boot fresh daemon with ZERO plugin registration
            await daemon.stop();
            daemon = undefined;
            await listener.close();
            listener = undefined;
            await db.close();

            db = await openMigrated(dbPath);
            daemon = new Daemon({ db, hostPaths });
            await daemon.start();

            const listedAfterRestart = await daemon.findEntries({
                workspaceId: workspace.workspaceId,
                path: "telegram:///**",
            });
            assert.equal(listedAfterRestart.total, 2, "external passive streams survive cold restart without re-registration");

            const readAfterRestart = await daemon.readEntryChannel({
                workspaceId: workspace.workspaceId,
                target: "telegram:///chats/777/messages.jsonl",
            });
            assert.equal(
                readAfterRestart.entry?.channels.body?.content,
                "{\"from\":\"ws\",\"seq\":1}\n{\"from\":\"http\",\"seq\":2}\n",
            );

            const resumedAppend = await daemon.appendPassiveStream({
                workspaceId: workspace.workspaceId,
                target: "telegram:///chats/777/messages.jsonl",
                content: "{\"from\":\"post-restart\",\"seq\":3}\n",
            });
            assert.equal(resumedAppend.state, "passive", "passive state survives restart without 500 interruption");
            assert.equal(resumedAppend.lines, 3);
        } finally {
            await daemon?.stop();
            await listener?.close();
            await db.close();
            if (prevSched === undefined) delete process.env.PLURNK_SCHEDULE_ENABLED;
            else process.env.PLURNK_SCHEDULE_ENABLED = prevSched;
            if (prevMcp === undefined) delete process.env.PLURNK_MCP_ENABLED;
            else process.env.PLURNK_MCP_ENABLED = prevMcp;
            await rm(sandbox, { recursive: true, force: true });
        }
    });

    test("{§storage-quota} {§content-store} {§stream}: emergency quota reclamation trims sealed stream head segments before refusing 507 and keeps closePassiveStream 507-exempt", async () => {
        const sandbox = await mkdtemp(join(tmpdir(), "plurnk-passive-quota-"));
        const stateDir = join(sandbox, "state");
        const cacheDir = join(sandbox, "cache");
        const configDir = join(sandbox, "config");
        const dataDir = join(sandbox, "data");
        await Promise.all([
            mkdir(stateDir, { recursive: true }),
            mkdir(cacheDir, { recursive: true }),
            mkdir(configDir, { recursive: true }),
            mkdir(dataDir, { recursive: true }),
        ]);
        const dbPath = join(dataDir, "plurnk.db");
        const hostPaths = new HostPaths({
            env: {
                XDG_STATE_HOME: stateDir,
                XDG_CACHE_HOME: cacheDir,
                XDG_CONFIG_HOME: configDir,
                XDG_DATA_HOME: dataDir,
            },
            home: sandbox,
        });

        const saved = new Map<string, string | undefined>();
        const setEnv = (key: string, value: string): void => {
            if (!saved.has(key)) saved.set(key, process.env[key]);
            process.env[key] = value;
        };
        setEnv("PLURNK_SERVICE_STREAM_SEGMENT_BYTES", "1024");
        setEnv("PLURNK_SERVICE_RETAIN_STREAM_BYTES", "65536");
        setEnv("PLURNK_SERVICE_STORAGE_QUOTA_SCOPE", "state");

        const db = await openMigrated(dbPath);
        let daemon: Daemon | undefined;
        try {
            daemon = new Daemon({ db, dbPath, hostPaths });
            await daemon.start();
            const ws = await daemon.createWorkspace({ name: "quota-passive" });
            const neighbor = await daemon.createWorkspace({ name: "neighbor-untouched" });

            // Write 12 segments (~15 KiB) into passive streams in BOTH workspaces
            const chunk = `${"x".repeat(1100)}\n`;
            let seededEntryId = 0;
            let neighborEntryId = 0;
            for (let i = 0; i < 12; i += 1) {
                const seeded = await daemon.appendPassiveStream({
                    workspaceId: ws.workspaceId,
                    target: "telegram:///chats/quota/feed.log",
                    content: chunk,
                });
                seededEntryId = seeded.entryId;
                const other = await daemon.appendPassiveStream({
                    workspaceId: neighbor.workspaceId,
                    target: "telegram:///chats/neighbor/feed.log",
                    content: chunk,
                });
                neighborEntryId = other.entryId;
            }

            // Clamp workspace quota to 1 byte (leaving daemon ceiling uncapped)
            setEnv("PLURNK_SERVICE_WORKSPACE_QUOTA_BYTES", "1");

            // Read-only status probes and non-emergency status checks NEVER trim stream segments (#1667)
            await daemon.storageStatus({ workspaceId: ws.workspaceId, refresh: true, readOnly: true });
            await daemon.storageStatus({ workspaceId: ws.workspaceId, refresh: true });
            const beforeWriteSegments = await db.test_passive_channel_segments.all<{ seq: number }>({
                entry_id: seededEntryId,
                name: "body",
            });
            assert.equal(beforeWriteSegments.length, 12, "status() must never trim stream segments");

            // Subsequent write on `quota-passive` triggers workspace-scoped emergency reclaim and refuses 507
            const problem = await expectProblem(
                daemon.appendPassiveStream({
                    workspaceId: ws.workspaceId,
                    target: "telegram:///chats/quota/feed.log",
                    content: chunk,
                }),
            );
            assert.equal(problem.status, 507);
            assert.equal(problem.type, "https://problems.plurnk.xyz/storage/quota-exceeded");

            const remainingSegments = await db.test_passive_channel_segments.all<{ seq: number; first_line: number }>({
                entry_id: seededEntryId,
                name: "body",
            });
            assert.equal(
                remainingSegments.length,
                1,
                "emergency quota reclamation aggressively evicted sealed head segments in breached workspace",
            );
            assert.ok((remainingSegments[0]?.first_line ?? 1) > 1);

            const neighborSegments = await db.test_passive_channel_segments.all<{ seq: number }>({
                entry_id: neighborEntryId,
                name: "body",
            });
            assert.equal(
                neighborSegments.length,
                12,
                "workspace-scoped emergency reclamation must never evict stream segments in unrelated workspaces (#1667)",
            );

            // `closePassiveStream` remains 507-exempt even when workspace is over quota
            const closed = await daemon.closePassiveStream({
                workspaceId: ws.workspaceId,
                target: "telegram:///chats/quota/feed.log",
            });
            assert.equal(closed.state, "closed");
        } finally {
            await daemon?.stop();
            await db.close();
            for (const [k, v] of saved) {
                if (v === undefined) delete process.env[k];
                else process.env[k] = v;
            }
            await rm(sandbox, { recursive: true, force: true });
        }
    });

    test("{§read} {§stream} {§packet}: markerless READ on passive streams previews the trailing page and negative tail scopes (-K,-1) clamp to first_line across head rotation (#1696)", async () => {
        const saved = new Map<string, string | undefined>();
        const setEnv = (k: string, v: string) => {
            if (!saved.has(k)) saved.set(k, process.env[k]);
            process.env[k] = v;
        };
        setEnv("PLURNK_SERVICE_STREAM_SEGMENT_BYTES", "512");
        setEnv("PLURNK_SERVICE_RETAIN_STREAM_BYTES", "1200");
        setEnv("PLURNK_SERVICE_PREVIEW_LINES", "10");

        const db = await openMigrated();
        const provider = new Mock({
            contextWindow: viableWindow(),
            responses: [
                makeMockResponse([
                    'await plurnk.read({"path":"telegram:///chats/room/messages.jsonl"});',
                    'await plurnk.read({"path":"telegram:///chats/room/messages.jsonl","range":"-50,-1"});',
                    'await plurnk.read({"path":"telegram:///chats/room/messages.jsonl","range":"1,3"});',
                    'await plurnk.note({"text":"checked stream slices"});',
                ].join("\n\n")),
                makeMockResponse('await plurnk.done({"text":"tail slices verified"});'),
            ],
        });
        const daemon = new Daemon({ db, provider });
        try {
            await daemon.start();
            const { workspaceId } = await daemon.createWorkspace({ name: "passive-tail-clamp" });
            const sessionId = await insertSession(db, workspaceId, null, "room-bot", "model");

            // Append 40 JSONL messages (~60 bytes each = ~2,400 bytes across 5 segments; head segments rotate so first_line > 1 and < 40 lines remain)
            let latest!: PassiveStreamResult;
            for (let i = 1; i <= 40; i += 1) {
                latest = await daemon.appendPassiveStream({
                    workspaceId,
                    target: "telegram:///chats/room/messages.jsonl",
                    content: `{"seq":${i},"text":"chat message ordinal ${String(i).padStart(3, "0")}"}\n`,
                });
            }
            assert.ok(latest.firstLine > 1, `expected rotated firstLine > 1, got ${latest.firstLine}`);

            await waitLoopTerminated(daemon, () =>
                daemon.runLoop({ workspaceId, sessionId, prompt: "Inspect passive chat room history." }),
            );

            const logs = (await daemon.readLog({ workspaceId, sessionId, limit: 50 }))
                .filter((r) => r.origin === "model" && r.op === "read" && r.scheme === "telegram")
                .toSorted((a, b) => a.sequence - b.sequence);
            assert.equal(logs.length, 3);
            const [unscopedRow, clampedRow, evictedRow] = logs;
            assert.ok(unscopedRow && clampedRow && evictedRow);

            // 1. Markerless READ on passive stream previews trailing PLURNK_SERVICE_PREVIEW_LINES (10): lines 31..40
            const unscopedRx = unscopedRow.rx as { content?: string; startLine?: number; range?: { returned?: [number, number]; total?: number } };
            assert.equal(unscopedRow.statusRx, 200);
            assert.deepEqual(unscopedRx.range?.returned, [31, 40], "unscoped passive stream READ previews trailing page");
            assert.equal(unscopedRx.startLine, 31);
            assert.match(unscopedRx.content ?? "", /"seq":40/u);
            assert.doesNotMatch(unscopedRx.content ?? "", /"seq":30/u);

            // 2. Negative tail scope `-50,-1` clamps cleanly to `first_line..40` instead of failing 416 on rotated head!
            const clampedRx = clampedRow.rx as { content?: string; startLine?: number; range?: { returned?: [number, number] } };
            assert.equal(clampedRow.statusRx, 200, "negative tail scope -50,-1 clamps cleanly to retained first_line");
            assert.equal(clampedRx.startLine, latest.firstLine);
            assert.deepEqual(clampedRx.range?.returned, [latest.firstLine, 40]);
            assert.match(clampedRx.content ?? "", /"seq":40/u);

            // 3. Explicit positive range `1,3` addressing evicted head lines still fails 416 range-not-satisfiable
            assert.equal(evictedRow.statusRx, 416, "explicit positive range addressing evicted head lines fails 416");
        } finally {
            await daemon.stop();
            await db.close();
            for (const [k, v] of saved) {
                if (v === undefined) delete process.env[k];
                else process.env[k] = v;
            }
        }
    });

    test("{§stream} {§env-delta} {§packet} {§tokenomics} {§child-orientation}: passive-stream observation matrix — pre-seeded sessions, incremental append, preview line/char tail bounds, log curation, replace shrink+append, fork cursor inheritance, and unfit born-folded degradation (#1708)", async (t) => {
        serverProposals(t, "accept");
        const saved = new Map<string, string | undefined>();
        const setEnv = (k: string, v: string) => {
            if (!saved.has(k)) saved.set(k, process.env[k]);
            process.env[k] = v;
        };
        setEnv("PLURNK_SERVICE_FILES_ITEMS", "0");
        setEnv("PLURNK_SERVICE_PREVIEW_LINES", "4");
        setEnv("PLURNK_SERVICE_PREVIEW_CHARS", "400");
        t.after(() => {
            for (const [k, v] of saved) {
                if (v === undefined) delete process.env[k];
                else process.env[k] = v;
            }
        });

        const db = await openMigrated();
        const provider = new Mock({
            contextWindow: viableWindow(),
            responses: [
                // 1. sessionPreNoPost: created AFTER stream lines 1..3, woken with NO post-creation append
                makeMockResponse('await plurnk.done({"text":"saw pre-seeded 1..3"});'),
                // 2. sessionRoomBot (live @plurnk_help repro): lines 1..3 pre-session + line 4 post-session before wake
                makeMockResponse('await plurnk.done({"text":"saw 1..4 on first wake"});'),
                // 3. sessionRoomBot Loop 2: sees lines 5..6 incrementally; curates Loop 1's log:/// handle via kill
                makeMockResponse([
                    'await plurnk.kill({"path":"log:///1/2/2/read"});',
                    'await plurnk.done({"text":"curated initial slice"});',
                ].join("\n")),
                // 4. sessionRoomBot Loop 3: burst of 10 lines (7..16) clamps to trailing 4 lines (13..16), never re-delivering killed 1..4, plus single-line char bomb + replace shrink + append
                makeMockResponse('await plurnk.done({"text":"saw clamped tail and char region"});'),
                // 5. sessionRoomBot Loop 4: replace shrink (5 -> 2 lines)
                makeMockResponse('await plurnk.done({"text":"saw shrunk replace"});'),
                // 6. sessionRoomBot Loop 5: append after shrink (line 3 only)
                makeMockResponse('await plurnk.done({"text":"saw post-shrink append"});'),
                // 7. forkedRoomBot Loop 1 (no new stream writes): zero duplicate passive-stream delta!
                makeMockResponse('await plurnk.done({"text":"fork had no duplicate"});'),
                // 8. forkedRoomBot Loop 2 (line 17 appended): receives only line 17!
                makeMockResponse('await plurnk.done({"text":"fork saw line 17"});'),
            ],
        });
        const daemon = new Daemon({ db, provider });
        t.after(async () => {
            await daemon.stop();
            await db.close();
        });
        await daemon.start();

        const workspaceId = await insertWorkspace(db, `passive-matrix-${crypto.randomUUID()}`);
        const roomUri = "telegram:///chats/help/messages.jsonl";
        const watchUri = "sub:///resources/feed.json";
        const bombUri = "telegram:///chats/help/bomb.txt";

        // Seed 3 ambient room messages BEFORE any session exists in the workspace
        await daemon.appendPassiveStream({
            workspaceId,
            target: roomUri,
            content: [
                '{"id":1391,"text":"ambient one"}',
                '{"id":1392,"text":"ambient two"}',
                '{"id":1393,"text":"Can you change my tag in here to Benevolent Dictator?"}',
            ].join("\n") + "\n",
        });

        // Subcase 1: session created AFTER lines 1..3, woken directly with zero post-creation append (and FILES_ITEMS=0)
        const sessionPreNoPost = await insertSession(db, workspaceId, null, "pre-no-post", "model");
        await waitLoopTerminated(daemon, () =>
            daemon.runLoop({ workspaceId, sessionId: sessionPreNoPost, prompt: "Wake without post-creation append." }),
        );
        const pktPre = userText(provider.received[0] ?? []);
        assert.match(pktPre, /1:\{"id":1391,"text":"ambient one"\}/u, "pre-seeded stream renders OPEN even with PLURNK_SERVICE_FILES_ITEMS=0");
        assert.match(pktPre, /3:\{"id":1393,"text":"Can you change my tag in here to Benevolent Dictator\?"\}/u);
        assert.match(pktPre, /"streams":\[\]/u, "passive streams never appear as obligations in ## Open Work -> streams");

        // Subcase 2 (@plurnk_help exact repro): session created AFTER lines 1..3, then mention line 4 appended before Loop 1
        const sessionRoomBot = await insertSession(db, workspaceId, null, "room-bot", "model");
        await daemon.appendPassiveStream({
            workspaceId,
            target: roomUri,
            content: '{"id":1394,"text":"@plurnkbot please do that"}\n',
        });
        await waitLoopTerminated(daemon, () =>
            daemon.runLoop({ workspaceId, sessionId: sessionRoomBot, prompt: "@plurnkbot please do that" }),
        );
        const pktRoom1 = userText(provider.received[1] ?? []);
        assert.match(pktRoom1, /1:\{"id":1391/u, "first wake includes pre-session line 1");
        assert.match(pktRoom1, /3:\{"id":1393,"text":"Can you change my tag in here to Benevolent Dictator\?"\}/u, "first wake includes unmentioned msg 1393");
        assert.match(pktRoom1, /4:\{"id":1394,"text":"@plurnkbot please do that"\}/u, "first wake includes mention msg 1394 in one trailing window");

        const roomLog1 = (await daemon.readLog({ workspaceId, sessionId: sessionRoomBot, limit: 50 }))
            .filter((r) => r.origin === "_plurnk" && r.op === "read" && r.scheme === "telegram" && r.pathname === "/chats/help/messages.jsonl");
        assert.deepEqual(
            roomLog1.map((r) => `log:///${r.loopSeq}/${r.turnSeq}/${r.sequence}/read`),
            ["log:///1/2/2/read"],
        );

        // Subcase 3: incremental append (lines 5..6) -> only 5..6 delivered on Loop 2; Loop 1 row remains OPEN until model kills `killHandle`
        await daemon.appendPassiveStream({
            workspaceId,
            target: roomUri,
            content: '{"id":1395,"text":"five"}\n{"id":1396,"text":"six"}\n',
        });
        await waitLoopTerminated(daemon, () =>
            daemon.runLoop({ workspaceId, sessionId: sessionRoomBot, prompt: "Second wake." }),
        );
        const pktRoom2 = userText(provider.received[2] ?? []);
        assert.match(pktRoom2, /1:\{"id":1391/u, "prior passive-stream row is NOT auto-folded behind the model's back (KV-cache stable)");
        assert.match(pktRoom2, /"<5,6> of 6 lines"/u, "incremental append reports <5,6> of 6 lines");
        assert.match(pktRoom2, /5:\{"id":1395,"text":"five"\}\n6:\{"id":1396,"text":"six"\}/u);

        // Subcase 4: burst of 10 lines (7..16) with PREVIEW_LINES=4 + single-line char bomb (>400 chars) + replace stream (5 lines)
        let burst = "";
        for (let i = 7; i <= 16; i += 1) burst += `{"id":${1390 + i},"line":${i}}\n`;
        await daemon.appendPassiveStream({ workspaceId, target: roomUri, content: burst });
        await daemon.appendPassiveStream({ workspaceId, target: bombUri, content: `${"A".repeat(600)}TAIL_MARKER_END\n` });
        await daemon.appendPassiveStream({
            workspaceId,
            target: watchUri,
            content: "v1_1\nv1_2\nv1_3\nv1_4\nv1_5\n",
            mode: "replace",
        });

        await waitLoopTerminated(daemon, () =>
            daemon.runLoop({ workspaceId, sessionId: sessionRoomBot, prompt: "Third wake after burst." }),
        );
        const pktRoom3 = userText(provider.received[3] ?? []);
        assert.doesNotMatch(pktRoom3, /1:\{"id":1391/u, "model-curated log:/// slice stays retired and is never re-delivered");
        assert.match(pktRoom3, /"<13,16> of 16 lines"/u, "10-line burst clamps to trailing PLURNK_SERVICE_PREVIEW_LINES=4 (13..16)");
        assert.doesNotMatch(pktRoom3, /"line":12/u);
        assert.match(pktRoom3, /16:\{"id":1406,"line":16\}/u);
        assert.match(pktRoom3, /TAIL_MARKER_END/u, "single-line char bomb preserves trailing characters");
        assert.match(pktRoom3, /"<1,216,1,616>"/u, "single-line char bomb reports exact 4-mark trailing region");
        assert.match(pktRoom3, /"<2,5> of 5 lines"/u, "initial replace previews trailing 4 of 5 lines");

        // Subcase 5: replace shrinking watchUri from 5 lines -> 2 lines, followed by append of line 3
        await daemon.appendPassiveStream({
            workspaceId,
            target: watchUri,
            content: "v2_1\nv2_2\n",
            mode: "replace",
        });
        await waitLoopTerminated(daemon, () =>
            daemon.runLoop({ workspaceId, sessionId: sessionRoomBot, prompt: "Fourth wake after shrinking replace." }),
        );
        const pktRoom4 = userText(provider.received[4] ?? []);
        assert.match(pktRoom4, /1:v2_1\n2:v2_2/u, "shrinking mode=replace delivers updated 2-line body");

        await daemon.appendPassiveStream({
            workspaceId,
            target: watchUri,
            content: "v2_3\n",
            mode: "append",
        });
        await waitLoopTerminated(daemon, () =>
            daemon.runLoop({ workspaceId, sessionId: sessionRoomBot, prompt: "Fifth wake after post-shrink append." }),
        );
        const pktRoom5 = userText(provider.received[5] ?? []);
        assert.match(pktRoom5, /"<3> of 3 lines"/u, "post-shrink append resumes from latest streamLine=2, delivering only line 3");
        assert.match(pktRoom5, /3:v2_3/u);

        // Subcase 6: FORK inherits streamLine cursor -> zero duplicate on immediate wake, incremental slice on subsequent append
        const forked = await daemon.forkSession({ workspaceId, sessionId: sessionRoomBot, name: "room-bot-fork" });
        await waitLoopTerminated(daemon, () =>
            daemon.runLoop({ workspaceId, sessionId: forked.sessionId, prompt: "Wake fork with no new stream lines." }),
        );
        const forkLoop1Reads = (await daemon.readLog({ workspaceId, sessionId: forked.sessionId, limit: 200 }))
            .filter((r) => r.loopSeq === 6 && r.origin === "_plurnk" && r.op === "read" && (r.scheme === "telegram" || r.scheme === "sub"));
        assert.equal(forkLoop1Reads.length, 0, "forked session emits zero duplicate passive-stream observations when unchanged");

        await daemon.appendPassiveStream({ workspaceId, target: roomUri, content: '{"id":1407,"line":17}\n' });
        await waitLoopTerminated(daemon, () =>
            daemon.runLoop({ workspaceId, sessionId: forked.sessionId, prompt: "Wake fork after line 17." }),
        );
        const pktFork2 = userText(provider.received[7] ?? []);
        assert.match(pktFork2, /"<17> of 17 lines"/u, "forked session observes only line 17");
        assert.match(pktFork2, /17:\{"id":1407,"line":17\}/u);

        // Subcase 7 ({§tokenomics}): tight contextWindow degrades oversized passive-stream observation to status=200 born-FOLDED + size (zero 413 error)
        setEnv("PLURNK_SERVICE_PREVIEW_LINES", "200");
        setEnv("PLURNK_SERVICE_PREVIEW_CHARS", "100000");
        const tightMock = new Mock({
            contextWindow: viableWindow() + 300,
            responses: [
                makeMockResponse('await plurnk.done({"text":"handled unfit passive stream cleanly"});'),
            ],
        });
        const tightDb = await openMigrated();
        const tightDaemon = new Daemon({ db: tightDb, provider: tightMock });
        t.after(async () => {
            await tightDaemon.stop();
            await tightDb.close();
        });
        await tightDaemon.start();
        const tightWs = await insertWorkspace(tightDb, `passive-unfit-${crypto.randomUUID()}`);
        const tightSession = await insertSession(tightDb, tightWs, null, "tight-bot", "model");
        const hugeLines = Array.from({ length: 160 }, (_, idx) => `{"seq":${idx + 1},"payload":"${"word ".repeat(60)}"}`).join("\n") + "\n";
        await tightDaemon.appendPassiveStream({
            workspaceId: tightWs,
            target: "telegram:///chats/huge/messages.jsonl",
            content: hugeLines,
        });
        await waitLoopTerminated(tightDaemon, () =>
            tightDaemon.runLoop({ workspaceId: tightWs, sessionId: tightSession, prompt: "Wake under tight budget." }),
        );
        const pktTight = userText(tightMock.received[0] ?? []);
        assert.match(pktTight, /"size":\{"lines":160,"tokens":\d+\}/u, "oversized passive stream degrades to born-folded size facts");
        assert.doesNotMatch(pktTight, /"seq":1,"payload"/u, "oversized passive stream body is omitted when born-folded");
        assert.doesNotMatch(pktTight, /result-exceeds-budget/u, "unasked passive stream never emits a 413 error notice");
        const tightRows = (await tightDaemon.readLog({ workspaceId: tightWs, sessionId: tightSession, limit: 20 }))
            .filter((r) => r.origin === "_plurnk" && r.op === "read" && r.scheme === "telegram");
        assert.equal(tightRows.length, 1);
        assert.equal(tightRows[0]?.statusRx, 200, "born-folded unfit passive observation remains status 200");
    });
});
