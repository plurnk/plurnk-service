import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type {
    ClientInteractionProjection,
    ProposalProjection,
    ServiceHibernatingNotification,
} from "@plurnk/plurnk-contracts";
import {
    ElicitationGateController,
    PermissionGateController,
    PlurnkAcpClient,
    PlurnkActorSession,
    PlurnkClientHttpError,
    classifyPreFlightDisconnect,
    createActorSession,
    normalizeAcpUrl,
    reduceActorThreadMessages,
    toAcpWebSocketUrl,
    type ActorThreadMessage,
    type ActorThreadState,
} from "./client.ts";
import { WsConstructor, createHarness, waitFor } from "../test/harness.ts";

describe("{§acp-daemon-client} PlurnkAcpClient & GateController SDK", { concurrency: true }, () => {
    test("{§acp-daemon-client}: normalizeAcpUrl, toAcpWebSocketUrl, and classifyPreFlightDisconnect cover URL normalization, passive query, and pre-flight disconnect classification", () => {
        assert.equal(normalizeAcpUrl("http://127.0.0.1:1066"), "http://127.0.0.1:1066/acp");
        assert.equal(
            normalizeAcpUrl("http://127.0.0.1:1066/", { passive: true }),
            "http://127.0.0.1:1066/acp?passive=1",
        );
        assert.equal(
            toAcpWebSocketUrl("https://agent.example.com", { passive: true }),
            "wss://agent.example.com/acp?passive=1",
        );

        assert.deepEqual(classifyPreFlightDisconnect({ status: 401 }), {
            staleConnection: true,
            credentialInvalid: true,
        });
        assert.deepEqual(
            classifyPreFlightDisconnect({
                status: 404,
                data: { type: "https://problems.plurnk.xyz/acp/http/connection-not-found", status: 404 },
            }),
            { staleConnection: true, credentialInvalid: false },
        );
        assert.deepEqual(
            classifyPreFlightDisconnect({
                code: -32002,
                data: { type: "https://problems.plurnk.xyz/engine/workspace-not-found", status: 404 },
            }),
            { staleConnection: false, credentialInvalid: false },
        );
        assert.deepEqual(classifyPreFlightDisconnect({ status: 409 }), {
            staleConnection: false,
            credentialInvalid: false,
        });
        const aborted = new AbortController();
        aborted.abort();
        assert.deepEqual(classifyPreFlightDisconnect({ code: -32000, message: "closed" }, aborted.signal), {
            staleConnection: true,
            credentialInvalid: false,
        });
    });

    test("{§acp-daemon-client} {§acp-action-binding}: PlurnkAcpClient connects over Streamable HTTP and WebSocket (?passive=1), executes typed actions, refreshes 401 tokens via onUnauthorized, and tracks service/hibernating", async () => {
        const h = await createHarness({ authMode: "oauth" });
        try {
            let currentToken = "expired-token";
            let unauthorizedCalls = 0;

            const httpClient = new PlurnkAcpClient({
                url: h.baseUrl.replace(/\/acp$/u, ""),
                transport: "http",
                passive: true,
                getToken: () => currentToken,
                onUnauthorized: () => {
                    unauthorizedCalls += 1;
                    currentToken = "valid-token";
                    return true;
                },
            });

            const initHttp = await httpClient.connect();
            assert.equal(initHttp.protocolVersion, 2);
            assert.equal(unauthorizedCalls, 1);

            const pingRes = await httpClient.action("ping", {});
            assert.deepEqual(pingRes, {});

            const wsList = await httpClient.action("workspace.list", {});
            assert.equal(wsList.workspaces[0]?.name, "alpha");

            const discoverRes = await httpClient.action("discover", {}, { sessionId: "1#session1" });
            assert.ok("ping" in discoverRes.actions);

            const mcpListEnvelope = await httpClient.action("workspace.mcp.list", {}, { workspaceId: 1 });
            assert.equal(mcpListEnvelope.family, "mcp");

            const mcpListInline = await httpClient.action("workspace.mcp.list", { workspaceId: 1 });
            assert.equal(mcpListInline.family, "mcp");

            httpClient.close();

            let wrappedFrames = 0;
            const hibernatingSeen: ServiceHibernatingNotification[] = [];
            const disconnects: Array<ServiceHibernatingNotification | null> = [];
            const wsClient = new PlurnkAcpClient({
                url: h.wsUrl.replace(/\/acp$/u, ""),
                transport: "websocket",
                passive: true,
                WebSocket: WsConstructor,
                getToken: () => currentToken,
                streamWrapper: (stream) => {
                    wrappedFrames += 1;
                    return stream;
                },
                onHibernating: (payload) => {
                    hibernatingSeen.push(payload);
                },
                onDisconnect: ({ hibernating }) => {
                    disconnects.push(hibernating);
                },
            });

            await wsClient.connect();
            assert.equal(wsClient.connected, true);
            assert.equal(wrappedFrames, 1);
            assert.equal(wsClient.signal?.aborted, false);
            assert.deepEqual(h.acpModule.quiescence().blockers, [], "passive WebSocket leaves acp module quiescent");

            const bound = await wsClient.ensureSession({
                cwd: "/workspace/alpha",
                reference: { namespace: "telegram", reference: "topic:42" },
            });
            assert.ok("sessionId" in bound && bound.sessionId.startsWith("1#"));
            assert.ok(wsClient.trackedSessionIds.includes(bound.sessionId));
            wsClient.untrackSession(bound.sessionId);
            assert.equal(wsClient.trackedSessionIds.includes(bound.sessionId), false);

            const refRead = await wsClient.action("session.reference.read", {
                namespace: "telegram",
                reference: "topic:42",
            });
            assert.equal(refRead?.canonicalSessionId, bound.sessionId);

            h.port.emitEvent(null, "service/hibernating", {
                idleSince: "2026-12-03T17:00:00.000Z",
                nextWakeAt: "2026-12-03T18:00:00.000Z",
            });
            await waitFor(() => hibernatingSeen.length === 1);
            assert.deepEqual(wsClient.hibernating, {
                idleSince: "2026-12-03T17:00:00.000Z",
                nextWakeAt: "2026-12-03T18:00:00.000Z",
            });

            wsClient.close();
            assert.equal(disconnects.length, 0, "explicit close() suppresses unexpected disconnect callback");
        } finally {
            await h.close();
        }
    });

    test("{§acp-daemon-client} {§acp-proposal-resolve}: PermissionGateController and ElicitationGateController handle approval with edited body, causal originMessageId, multi-peer $/cancel_request, and elicitation/complete", async () => {
        const h = await createHarness();
        try {
            const peer1Permissions: PermissionGateController[] = [];
            const peer2Permissions: PermissionGateController[] = [];
            const peer1Elicitations: ElicitationGateController[] = [];
            const peer2Elicitations: ElicitationGateController[] = [];
            const peer2CancelReasons: string[] = [];

            const peer1 = new PlurnkAcpClient({
                url: h.wsUrl,
                WebSocket: WsConstructor,
                onPermissionGate: (gate) => {
                    peer1Permissions.push(gate);
                },
                onElicitationGate: (gate) => {
                    peer1Elicitations.push(gate);
                },
            });
            const peer2 = new PlurnkAcpClient({
                url: h.wsUrl,
                WebSocket: WsConstructor,
                onPermissionGate: (gate) => {
                    gate.onCancelled((reason) => {
                        peer2CancelReasons.push(`perm:${reason}`);
                    });
                    peer2Permissions.push(gate);
                },
                onElicitationGate: (gate) => {
                    gate.onCancelled((reason) => {
                        peer2CancelReasons.push(`elic:${reason}`);
                    });
                    peer2Elicitations.push(gate);
                },
            });

            await peer1.resumeSession({ sessionId: "1#session1", cwd: "/workspace/alpha" });
            await peer2.resumeSession({ sessionId: "1#session1", cwd: "/workspace/alpha" });

            const proposal: ProposalProjection = {
                logEntryId: 901,
                sessionId: 1,
                session: "session1",
                loopId: 1,
                turnId: 1,
                coordinate: "1/1/1",
                op: "sh",
                originMessageId: "tg-msg-901",
                target: { scheme: "sh", authority: null, pathname: null },
                body: "echo unsafe",
                disposition: { decision: "review" },
                owner: "acp://operator",
                attrs: { tag: "sh", body: "echo unsafe", cwd: "/workspace/alpha" },
                subject: { type: "command", command: "echo unsafe", cwd: "/workspace/alpha" },
            };
            h.port.proposals.push(proposal);
            h.port.emitEvent(1, "loop/proposal", proposal);

            await waitFor(() => peer1Permissions.length === 1 && peer2Permissions.length === 1);
            const g1 = peer1Permissions[0];
            const g2 = peer2Permissions[0];
            assert.ok(g1 instanceof PermissionGateController);
            assert.ok(g2 instanceof PermissionGateController);
            assert.equal(g1.originMessageId, "tg-msg-901");
            assert.equal(g1.id, "1#session1:1/1/1");
            assert.equal(peer1.activePermissionGates.length, 1);

            assert.equal(g1.approveOnce({ body: "echo safe" }), true);
            assert.equal(g1.approveOnce(), false, "settle is idempotent");

            await waitFor(() => h.port.resolvedProposals.length === 1 && g2.settled);
            assert.equal(h.port.resolvedProposals[0]?.resolution.body, "echo safe");
            assert.equal(peer1.activePermissionGates.length, 0);
            assert.equal(peer2.activePermissionGates.length, 0);
            assert.equal(g2.settledReason, "remote_cancelled");
            assert.ok(peer2CancelReasons.includes("perm:remote_cancelled"));

            const interaction: ClientInteractionProjection = {
                interactionId: 902,
                sessionId: 1,
                loopId: 1,
                turnId: 1,
                originMessageId: "tg-msg-902",
                recipient: "acp://operator",
                request: {
                    toolName: "question",
                    mode: "form",
                    message: "Deploy environment?",
                    requestedSchema: {
                        type: "object",
                        properties: { env: { type: "string", title: "Environment" } },
                        required: ["env"],
                    },
                },
            };
            h.port.interactions.push(interaction);
            h.port.emitEvent(1, "loop/interaction", interaction);

            await waitFor(() => peer1Elicitations.length === 1 && peer2Elicitations.length === 1);
            const e1 = peer1Elicitations[0];
            const e2 = peer2Elicitations[0];
            assert.ok(e1 instanceof ElicitationGateController);
            assert.ok(e2 instanceof ElicitationGateController);
            assert.equal(e1.id, "902");
            assert.equal(e1.originMessageId, "tg-msg-902");

            assert.equal(e1.accept({ env: "production" }), true);
            await waitFor(() => e2.settled);
            assert.equal(peer1.activeElicitationGates.length, 0);
            assert.equal(peer2.activeElicitationGates.length, 0);
            assert.ok(
                e2.settledReason === "remote_cancelled" || e2.settledReason === "completed",
                `expected remote_cancelled or completed, got ${String(e2.settledReason)}`,
            );

            peer1.close();
            peer2.close();
        } finally {
            await h.close();
        }
    });

    test("{§acp-daemon-client} {§acp-workspace-entries} {§acp-history-window}: PlurnkAcpClient entryUrl, writeEntry, readEntry (200 & 304), deleteEntry, readMessages, actors.*, and schedule.* helpers work end-to-end", async () => {
        const h = await createHarness();
        try {
            const client = new PlurnkAcpClient({
                url: h.baseUrl,
                transport: "websocket",
                WebSocket: WsConstructor,
            });
            await client.connect();

            // 1. entryUrl resolves both workspace name/id and qualified '<workspace>#<session>'
            assert.equal(
                client.entryUrl({ workspace: "alpha", target: "workspace:///proofs/photo.png", download: true }),
                `${h.baseUrl}/alpha/entries?target=workspace%3A%2F%2F%2Fproofs%2Fphoto.png&download=1`,
            );
            assert.equal(
                client.entryUrl({ sessionId: "1#session1", target: "session://session1/note.md", channel: "body" }),
                `${h.baseUrl}/1/entries?target=session%3A%2F%2Fsession1%2Fnote.md&channel=body&session=session1`,
            );

            // 2. writeEntry, readEntry (200 + 304 If-None-Match), CAS 412 PlurnkClientHttpError, and deleteEntry
            const rawBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x01, 0x02]);
            const makeProblemErr = (status: number, slug: string, detail: string): Error =>
                Object.assign(new Error(detail), {
                    problem: {
                        type: `https://problems.plurnk.xyz/daemon/entry/${slug}`,
                        title: slug,
                        status,
                        detail,
                    },
                });
            h.port.openWorkspaceEntryDownload = async ({ target }) => {
                const stored = h.port.entryContents.get(target);
                if (stored === undefined) {
                    throw makeProblemErr(404, "entry-not-found", `Entry '${target}' not found.`);
                }
                const mime = h.port.entryMimetypes.get(target) ?? "text/plain";
                const isBin = mime === "image/png" || mime === "application/octet-stream";
                const buf = isBin ? Buffer.from(stored, "base64") : Buffer.from(stored, "utf8");
                const rev = "a".repeat(64);
                const { Readable } = await import("node:stream");
                return {
                    target,
                    channel: "body",
                    mimetype: mime,
                    binary: isBin,
                    sizeBytes: buf.byteLength,
                    revision: rev,
                    openStream: () => Readable.from([buf]),
                };
            };
            let currentRev: string | null = null;
            h.port.writeEntry = async (args) => {
                if (args.createOnly && currentRev !== null) {
                    throw makeProblemErr(412, "entry-revision-conflict", "Entry already exists.");
                }
                if (args.expectedRevision !== undefined && args.expectedRevision !== currentRev) {
                    throw makeProblemErr(412, "entry-revision-conflict", "Revision mismatch.");
                }
                const stored = args.bytes !== undefined ? Buffer.from(args.bytes).toString("base64") : (args.content ?? "");
                h.port.entryContents.set(args.target, stored);
                h.port.entryMimetypes.set(args.target, args.mimetype ?? "text/plain");
                currentRev = "a".repeat(64);
                return {
                    entryId: 1,
                    target: args.target,
                    channel: "body",
                    mimetype: args.mimetype ?? "text/plain",
                    bytes: args.bytes?.byteLength ?? Buffer.byteLength(stored, "utf8"),
                    created: true,
                    changed: true,
                    revision: currentRev,
                };
            };
            h.port.deleteEntry = async (args) => {
                if (args.expectedRevision !== undefined && args.expectedRevision !== currentRev) {
                    throw makeProblemErr(412, "entry-revision-conflict", "Revision mismatch.");
                }
                h.port.entryContents.delete(args.target);
                const prev = currentRev ?? "0".repeat(64);
                currentRev = null;
                return {
                    target: args.target,
                    deleted: true,
                    previousRevision: prev,
                };
            };

            const writtenBin = await client.writeEntry({
                workspace: "alpha",
                target: "workspace:///proofs/photo.png",
                body: rawBytes,
                contentType: "image/png",
                createOnly: true,
            });
            assert.equal(writtenBin.revision, "a".repeat(64));

            await assert.rejects(
                () =>
                    client.writeEntry({
                        workspace: "alpha",
                        target: "workspace:///proofs/photo.png",
                        body: rawBytes,
                        contentType: "image/png",
                        createOnly: true,
                    }),
                (err: unknown) => err instanceof PlurnkClientHttpError && err.status === 412,
            );

            const readBin = await client.readEntry({
                workspace: "alpha",
                target: "workspace:///proofs/photo.png",
            });
            assert.equal(readBin.status, 200);
            if (readBin.status === 200) {
                assert.deepEqual(readBin.bytes, rawBytes);
                assert.equal(readBin.revision, "a".repeat(64));
            }

            const read304 = await client.readEntry({
                workspace: "alpha",
                target: "workspace:///proofs/photo.png",
                ifNoneMatch: "a".repeat(64),
            });
            assert.equal(read304.status, 304);
            assert.equal(read304.notModified, true);

            const deletedBin = await client.deleteEntry({
                workspace: "alpha",
                target: "workspace:///proofs/photo.png",
                ifMatch: "a".repeat(64),
            });
            assert.equal(deletedBin.deleted, true);

            // 3. client.actors.* and client.schedule.* typed domain namespaces + readMessages
            const upserted = await client.actors.set({
                workspaceId: 1,
                actor: { id: "kid-1", userName: "leo", displayName: "Leo" },
            });
            assert.equal(upserted.actor.id, "kid-1");
            const listedActors = await client.actors.list({ workspaceId: 1 });
            assert.ok(listedActors.actors.some((a) => a.id === "kid-1"));
            const removedActor = await client.actors.remove({ workspaceId: 1, id: "kid-1" });
            assert.equal(removedActor.removed, true);

            const schedList = await client.schedule.list({ workspaceId: 1 });
            assert.equal(schedList.family, "schedule");

            const msgHistory = await client.readMessages({
                sessionId: "1#session1",
                projection: "messages",
                limit: 5,
            });
            assert.equal(msgHistory.session, "1#session1");
            assert.ok(Array.isArray(msgHistory.updates));

            client.close();
        } finally {
            await h.close();
        }
    });

    test("{§acp-actor-session} {§acp-actor-isolation}: reduceActorThreadMessages and PlurnkActorSession multiplex per-actor messages, assemble reply attachments, deduplicate concurrent sends, route targetActor elicitations, and pause cleanly on service/hibernating", async () => {
        // 1. Pure reducer merges multi-chunk text + resource_link attachment blocks sharing a messageId
        const reduced = reduceActorThreadMessages([
            {
                sessionUpdate: "user_message_chunk",
                messageId: "m-kid-1",
                content: { type: "text", text: "Here is my math worksheet!" },
                _meta: {
                    plurnk: {
                        coordinate: "1/1/1",
                        actor: "leo",
                        actorProfile: { id: "kid-1", handle: "leo", name: "Leo" },
                    },
                },
            },
            {
                sessionUpdate: "agent_message_chunk",
                messageId: "1/1/2",
                content: { type: "text", text: "Great job Leo! " },
                _meta: {
                    plurnk: {
                        coordinate: "1/1/2",
                        op: "done",
                        status: 200,
                        inReplyTo: "m-kid-1",
                        repliedToMessageIds: ["m-kid-1"],
                        actor: "leo",
                        actorProfile: { id: "kid-1", handle: "leo", name: "Leo" },
                        data: { score: 10 },
                        attachments: [
                            {
                                uri: "plurnk:///messages/session1/1/2/0/star.png",
                                url: "http://127.0.0.1:1066/acp/1/entries?target=plurnk%3A%2F%2F%2Fmessages%2Fsession1%2F1%2F2%2F0%2Fstar.png",
                                name: "star.png",
                                mimeType: "image/png",
                            },
                        ],
                    },
                },
            },
            {
                sessionUpdate: "agent_message_chunk",
                messageId: "1/1/2",
                content: {
                    type: "resource_link",
                    uri: "http://127.0.0.1:1066/acp/1/entries?target=plurnk%3A%2F%2F%2Fmessages%2Fsession1%2F1%2F2%2F0%2Fstar.png",
                    name: "star.png",
                    mimeType: "image/png",
                },
                _meta: { plurnk: { coordinate: "1/1/2", op: "done" } },
            },
        ]);
        assert.equal(reduced.length, 2);
        assert.equal(reduced[1]?.role, "agent");
        assert.equal(reduced[1]?.text, "Great job Leo! ");
        assert.deepEqual(reduced[1]?.data, { score: 10 });
        assert.equal(reduced[1]?.attachments.length, 1);
        assert.equal(reduced[1]?.attachments[0]?.name, "star.png");

        // 2. Live multiplexed PlurnkActorSession over harness
        const h = await createHarness();
        try {
            h.port.runLoop = async (args) => {
                h.port.runLoopCalls.push({
                    workspaceId: args.workspaceId,
                    sessionId: args.sessionId,
                    prompt: args.prompt,
                    ...(args.messageAddress !== undefined ? { messageAddress: args.messageAddress } : {}),
                    ...(args.actor !== undefined ? { actor: args.actor } : {}),
                });
                return {
                    status: 200,
                    loopId: 1,
                    action: "enqueued_new_loop" as const,
                    resource: "message://session1/leo_00",
                };
            };
            const client = new PlurnkAcpClient({
                url: h.baseUrl,
                transport: "websocket",
                WebSocket: WsConstructor,
            });
            const actorSession = createActorSession(client, {
                sessionId: "1#session1",
            });
            assert.ok(actorSession instanceof PlurnkActorSession);

            const leoMessages: ActorThreadMessage[] = [];
            const mayaMessages: ActorThreadMessage[] = [];
            const leoElicitations: ElicitationGateController[] = [];
            const mayaElicitations: ElicitationGateController[] = [];
            const leoStates: ActorThreadState[] = [];

            const unsubLeo = actorSession.subscribe(
                { id: "kid-leo", handle: "leo", name: "Leo" },
                {
                    onMessage: (m) => {
                        leoMessages.push(m);
                    },
                    onState: (s) => {
                        leoStates.push(s);
                    },
                    onElicitation: (gate) => {
                        leoElicitations.push(gate);
                        gate.accept({ confirmed: true });
                    },
                },
            );
            const unsubMaya = actorSession.subscribe(
                { id: "kid-maya", handle: "maya", name: "Maya" },
                {
                    onMessage: (m) => {
                        mayaMessages.push(m);
                    },
                    onElicitation: (gate) => {
                        mayaElicitations.push(gate);
                    },
                },
            );

            await actorSession.open();

            // Concurrent send with identical (actor, messageId) deduplicates in-flight!
            const p1 = actorSession.send(
                { id: "kid-leo", handle: "leo", name: "Leo" },
                "Check problem #4",
                { messageId: "msg-leo-4" },
            );
            const p2 = actorSession.send(
                { id: "kid-leo", handle: "leo", name: "Leo" },
                "Check problem #4",
                { messageId: "msg-leo-4" },
            );
            await waitFor(() => h.port.runLoopCalls.length === 1);

            // Emit a targetActor-stamped elicitation for Leo -> ONLY Leo receives it, Maya gets 0!
            const leoQuestion: ClientInteractionProjection = {
                interactionId: 950,
                sessionId: 1,
                loopId: 1,
                turnId: 1,
                originMessageId: "msg-leo-4",
                recipient: "acp://operator",
                targetActor: { id: "kid-leo", handle: "leo", name: "Leo" },
                request: {
                    toolName: "question",
                    mode: "form",
                    message: "Did you show your work?",
                    requestedSchema: {
                        type: "object",
                        properties: { confirmed: { type: "boolean" } },
                        required: ["confirmed"],
                    },
                },
            };
            h.port.interactions.push(leoQuestion);
            h.port.emitEvent(1, "loop/interaction", leoQuestion);
            await waitFor(() => leoElicitations.length === 1 && leoElicitations[0].settled);
            assert.equal(mayaElicitations.length, 0, "Maya never receives Leo's targeted elicitation");

            // Emit Leo's multi-chunk agent reply + cursor_update + loop/terminated
            h.port.emitEvent(1, "log/entry", {
                entry: {
                    id: 77,
                    sessionId: 1,
                    sessionName: "session1",
                    loopId: 1,
                    loopSeq: 1,
                    turnId: 1,
                    turnSeq: 1,
                    sequence: 2,
                    at: "2026-12-21T00:00:01.000Z",
                    origin: "model",
                    source: null,
                    op: "done",
                    signal: null,
                    scheme: null,
                    username: null,
                    password: null,
                    hostname: null,
                    port: null,
                    pathname: null,
                    query: null,
                    fragment: null,
                    lineMarker: null,
                    tx: { op: "done", body: { raw: "Problem #4 is 42!" } },
                    mimetypeTx: "application/json",
                    rx: {
                        status: 200,
                        repliedTo: ["message://session1/leo_00"],
                        data: { pointsAwarded: 5 },
                    },
                    mimetypeRx: "application/json",
                    statusRx: 200,
                    weight: 10,
                    attrs: { kind: "response" },
                    state: "resolved",
                    repliedToSources: ["acp://kid-leo/sessions/1%23session1/messages/msg-leo-4"],
                    repliedToActors: [{ id: "kid-leo", handle: "leo", name: "Leo" }],
                },
            });
            h.port.emitEvent(1, "loop/terminated", {
                sessionId: 1,
                loopId: 1,
                loopSeq: 1,
                result: { status: 200 },
                hitMaxTurns: false,
                turnIds: [1],
                attributions: [],
                terminatedAt: Date.now(),
                usage: {
                    requests: 1,
                    usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
                    knownUsage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
                    costUsd: "0.0001",
                    knownCostUsd: "0.0001",
                },
            });

            const [r1, r2] = await Promise.all([p1, p2]);
            assert.deepEqual(r1, r2, "deduplicated concurrent send resolves identical result");
            assert.equal(r1.stopReason, "end_turn");
            assert.equal(r1.replies.length, 1);
            assert.equal(r1.replies[0]?.text, "Problem #4 is 42!");
            assert.deepEqual(r1.data, { pointsAwarded: 5 });
            assert.equal(leoMessages.some((m) => m.role === "agent" && m.text === "Problem #4 is 42!"), true);
            assert.equal(mayaMessages.length, 0, "Maya never receives Leo's agent reply");

            // service/hibernating transitions actor state cleanly without reconnect churn
            h.port.emitEvent(null, "service/hibernating", {
                idleSince: "2026-12-21T00:10:00.000Z",
                nextWakeAt: null,
            });
            await waitFor(() => leoStates.some((s) => s.state === "hibernating"));

            unsubLeo();
            unsubMaya();
            actorSession.close();
            client.close();
        } finally {
            await h.close();
        }
    });
});
