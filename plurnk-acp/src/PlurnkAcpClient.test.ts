import assert from "node:assert/strict";
import http from "node:http";
import { describe, test } from "node:test";
import type { UpdateSessionNotification } from "@agentclientprotocol/sdk/experimental/v2/unstable";
import type { WebSocketLike } from "@agentclientprotocol/sdk/experimental/ws-client";
import {
    Problems,
    toDaemonNotification,
    type ClientInteractionProjection,
    type ProposalProjection,
    type ServiceHibernatingNotification,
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
    type McpServerActionInput,
    type PersonaActionInput,
} from "./client.ts";
import { createRuntimeWebSocketConstructor, normalizeWebSocketError } from "./PlurnkAcpClient.ts";
import { createHarness, makeLogEntry, waitFor } from "../test/harness.ts";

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

    test("{§acp-daemon-client} {§acp-action-binding}: PlurnkAcpClient connects over Streamable HTTP and WebSocket (?passive=1), executes typed actions, refreshes 401 tokens via onUnauthorized, and tracks xyz.plurnk.service.hibernating", async () => {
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

            h.port.emitEvent(null, "xyz.plurnk.service.hibernating", {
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
                onPermissionGate: (gate) => {
                    peer1Permissions.push(gate);
                },
                onElicitationGate: (gate) => {
                    peer1Elicitations.push(gate);
                },
            });
            const peer2 = new PlurnkAcpClient({
                url: h.wsUrl,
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
            h.port.emitEvent(1, "xyz.plurnk.loop.proposal", proposal);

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
            h.port.emitEvent(1, "xyz.plurnk.loop.interaction", interaction);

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

    test("{§acp-actor-session} {§acp-actor-isolation}: reduceActorThreadMessages and PlurnkActorSession multiplex per-actor messages, assemble reply attachments, deduplicate concurrent sends, route targetActor elicitations, and pause cleanly on xyz.plurnk.service.hibernating", async () => {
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
            h.port.emitEvent(1, "xyz.plurnk.loop.interaction", leoQuestion);
            await waitFor(() => leoElicitations.length === 1 && leoElicitations[0].settled);
            assert.equal(mayaElicitations.length, 0, "Maya never receives Leo's targeted elicitation");

            // Emit Leo's multi-chunk agent reply + cursor_update + xyz.plurnk.loop.terminated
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
            h.port.emitEvent(1, "xyz.plurnk.loop.terminated", {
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

            // xyz.plurnk.service.hibernating transitions actor state cleanly without reconnect churn
            h.port.emitEvent(null, "xyz.plurnk.service.hibernating", {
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

    test("{§acp-actor-session} {§acp-daemon-client}: PlurnkActorSession prevents UnhandledPromiseRejection on pre-turn rejections, wakes bound sessions with _plurnk_cursor delta replay after disconnect, rejects in-flight sends on mid-turn disconnect, and surfaces error notices", async () => {
        const unhandled: unknown[] = [];
        const onUnhandled = (reason: unknown): void => {
            unhandled.push(reason);
        };
        process.on("unhandledRejection", onUnhandled);

        const h = await createHarness({ authMode: "oauth", scopesSupported: ["openid", "acp"] });
        try {
            h.port.registerToken("steward-token", {
                subject: "operator",
                scopes: ["openid", "acp"],
                expiresAt: Date.now() + 60_000,
            });
            // 1. B1: Pre-turn rejection (401 unauthorized token without refresh) wrapped in try/catch emits ZERO unhandledRejection events
            const badClient = new PlurnkAcpClient({
                url: h.baseUrl,
                transport: "websocket",
                token: "invalid-preturn-token",
            });
            const badActorSession = createActorSession(badClient, {
                sessionId: "1#session1",
            });
            let caughtPreTurn: unknown = null;
            try {
                await badActorSession.send("kid-leo", "Should fail pre-turn cleanly");
            } catch (err) {
                caughtPreTurn = err;
            }
            await new Promise((r) => setTimeout(r, 40));
            assert.ok(caughtPreTurn !== null, "pre-turn send rejected as expected");
            assert.equal(unhandled.length, 0, "zero unhandledRejection events on pre-turn send failure");
            badActorSession.close();
            badClient.close();

            // 2. B8.1 & B8.2: Tracked native WebSocket for cursor delta replay on open() after disconnect + mid-turn disconnect rejection + error notice surfacing
            const liveSockets: WebSocketLike[] = [];
            const TrackedWsCtor = createRuntimeWebSocketConstructor((ws) => {
                liveSockets.push(ws);
            });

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
                    loopId: h.port.runLoopCalls.length,
                    action: "enqueued_new_loop" as const,
                    resource: `message://session1/leo_0${h.port.runLoopCalls.length}`,
                };
            };

            const client = new PlurnkAcpClient({
                url: h.baseUrl,
                transport: "websocket",
                WebSocket: TrackedWsCtor,
                token: "steward-token",
            });
            const actorSession = createActorSession(client, {
                sessionId: "1#session1",
            });
            const leoMessages: ActorThreadMessage[] = [];
            const leoStates: ActorThreadState[] = [];
            actorSession.subscribe(
                { id: "kid-leo", handle: "leo", name: "Leo" },
                {
                    onMessage: (m) => {
                        leoMessages.push(m);
                    },
                    onState: (s) => {
                        leoStates.push(s);
                    },
                },
            );

            await actorSession.open();

            // Seed initial message 1/1/1 so client tracks `_plurnk_cursor` = `after:1/1/1`
            const row1 = makeLogEntry({
                id: 101,
                sessionId: 1,
                loopId: 1,
                loopSeq: 1,
                turnId: 1,
                turnSeq: 1,
                sequence: 1,
                op: "done",
                tx: { op: "done", body: { raw: "Initial reply 1" } },
                rx: { status: 200, repliedTo: ["message://session1/leo_00"] },
                attrs: { kind: "response" },
                repliedToSources: ["acp://kid-leo/sessions/1%23session1/messages/m-init"],
                repliedToActors: [{ id: "kid-leo", handle: "leo", name: "Leo" }],
            });
            h.port.logs.push(row1);
            h.port.emitEvent(1, "log/entry", { entry: row1 });
            await waitFor(() => leoMessages.some((m) => m.text === "Initial reply 1"));

            // Drop the WebSocket while idle, append missed reply 1/1/2 while disconnected, then call open() -> wakes with _plurnk_cursor delta replay!
            liveSockets.at(-1)?.close(1000, "idle drop");
            await waitFor(() => !client.connected);

            const missedRow2 = makeLogEntry({
                id: 102,
                sessionId: 1,
                loopId: 1,
                loopSeq: 1,
                turnId: 1,
                turnSeq: 1,
                sequence: 2,
                op: "done",
                tx: { op: "done", body: { raw: "Missed while disconnected!" } },
                rx: { status: 200, repliedTo: ["message://session1/leo_00"] },
                attrs: { kind: "response" },
                repliedToSources: ["acp://kid-leo/sessions/1%23session1/messages/m-missed"],
                repliedToActors: [{ id: "kid-leo", handle: "leo", name: "Leo" }],
            });
            h.port.logs.push(missedRow2);

            await actorSession.open();
            await waitFor(() => leoMessages.some((m) => m.text === "Missed while disconnected!"));

            // Start an in-flight send, then forcefully drop the WebSocket mid-turn -> rejects cleanly instead of hanging!
            const midTurnPromise = actorSession.send(
                { id: "kid-leo", handle: "leo", name: "Leo" },
                "Mid-turn drop test",
                { messageId: "m-mid-drop" },
            );
            await waitFor(() => h.port.runLoopCalls.length === 1);
            assert.equal(actorSession.hasPendingTurn("kid-leo"), true);

            const midTurnRejection = assert.rejects(
                midTurnPromise,
                /ACP connection disconnected before turn completed/u,
            );
            liveSockets.at(-1)?.close(4000, "mid-turn drop");
            await midTurnRejection;
            assert.equal(actorSession.hasPendingTurn("kid-leo"), false);
            assert.equal(actorSession.getState("kid-leo").thinking, false);
            assert.equal(actorSession.getState("kid-leo").state, "disconnected");

            // Re-open and verify error notice surfacing onto ActorThreadState.lastError / problem and ActorSendResult.problem
            const errorTurnPromise = actorSession.send(
                { id: "kid-leo", handle: "leo", name: "Leo" },
                "Trigger provider error notice",
                { messageId: "m-err-notice" },
            );
            errorTurnPromise.catch(() => {});
            await waitFor(() => h.port.runLoopCalls.length === 2);

            h.port.emitEvent(1, "xyz.plurnk.notice.event", {
                sessionId: 1,
                loopId: 2,
                notice: {
                    level: "error",
                    source: "provider:openai",
                    kind: "provider_overloaded",
                    message: "Upstream model capacity exhausted.",
                },
            });
            await waitFor(() => actorSession.getState("kid-leo").lastError === "Upstream model capacity exhausted.");
            assert.equal(actorSession.getState("kid-leo").problem?.detail, "Upstream model capacity exhausted.");

            h.port.emitEvent(1, "xyz.plurnk.loop.terminated", {
                sessionId: 1,
                loopId: 2,
                loopSeq: 2,
                result: { status: 503 },
                hitMaxTurns: false,
                turnIds: [1],
                attributions: [],
                terminatedAt: Date.now(),
                usage: {
                    requests: 1,
                    usage: { inputTokens: 5, outputTokens: 0, totalTokens: 5 },
                    knownUsage: { inputTokens: 5, outputTokens: 0, totalTokens: 5 },
                    costUsd: "0",
                    knownCostUsd: "0",
                },
            });
            const errorTurnRes = await errorTurnPromise;
            assert.equal(errorTurnRes.problem?.detail, "Upstream model capacity exhausted.");
            assert.equal(unhandled.length, 0, "zero unhandledRejection events across entire lifecycle");

            actorSession.close();
            client.close();
        } finally {
            process.off("unhandledRejection", onUnhandled);
            await h.close();
        }
    });

    test("{§acp-actor-session} {§acp-actor-isolation} {§acp-daemon-client}: PlurnkActorSession enforces structured actor matching, multi-actor actorProfiles[0..N], queued-loop idle guard, per-actor thinking & phase, synchronous subscribe snapshot, parsed history cursors, dedupeWindowMs, and updated client action input types", async () => {
        // Compile-time & runtime verification of B8.5 client types
        const mcpInput: McpServerActionInput = {
            alias: "rewards",
            type: "streamable-http",
            url: "http://127.0.0.1:9999/mcp",
            plurnkSkills: { "grading-rubric": { sha256: "deadbeef" } },
        };
        const personaInput: PersonaActionInput = {
            alias: "coach",
            body: "Coach body",
            scopes: ["files:read", "mcp:rewards"],
            visibility: "actor",
        };
        assert.ok(mcpInput.plurnkSkills !== undefined);
        assert.equal(personaInput.visibility, "actor");

        const h = await createHarness();
        try {
            let nextLoopId = 1;
            h.port.runLoop = async (args) => {
                const loopId = nextLoopId++;
                h.port.runLoopCalls.push({
                    workspaceId: args.workspaceId,
                    sessionId: args.sessionId,
                    prompt: args.prompt,
                    ...(args.messageAddress !== undefined ? { messageAddress: args.messageAddress } : {}),
                    ...(args.actor !== undefined ? { actor: args.actor } : {}),
                });
                return {
                    status: 200,
                    loopId,
                    action: "enqueued_new_loop" as const,
                    resource: `message://session1/turn_${loopId}`,
                };
            };

            const client = new PlurnkAcpClient({
                url: h.baseUrl,
                transport: "websocket",
            });
            const actorSession = createActorSession(client, {
                sessionId: "1#session1",
            });

            const leoStates: ActorThreadState[] = [];
            const mayaStates: ActorThreadState[] = [];
            const leoMessages: ActorThreadMessage[] = [];
            const mayaMessages: ActorThreadMessage[] = [];
            const collideMessages: ActorThreadMessage[] = [];

            // Synchronous initial onState snapshot fires immediately upon subscribe()!
            actorSession.subscribe(
                { id: "kid-leo", handle: "leo", name: "Leo" },
                {
                    onState: (s) => {
                        leoStates.push(s);
                    },
                    onMessage: (m) => {
                        leoMessages.push(m);
                    },
                },
            );
            actorSession.subscribe(
                { id: "kid-maya", handle: "maya", name: "Maya" },
                {
                    onState: (s) => {
                        mayaStates.push(s);
                    },
                    onMessage: (m) => {
                        mayaMessages.push(m);
                    },
                },
            );
            // Subscriber whose ID collides with Leo's handle ("leo") MUST NOT receive Leo's structured actorProfile messages!
            actorSession.subscribe(
                { id: "leo", handle: "impostor", name: "Handle Collider" },
                {
                    onMessage: (m) => {
                        collideMessages.push(m);
                    },
                },
            );
            assert.equal(leoStates.length, 1, "subscribe() synchronously emits initial ActorThreadState");
            assert.equal(leoStates[0]?.thinking, false);
            assert.equal(leoStates[0]?.phase, "disconnected");

            await actorSession.open();
            assert.equal(actorSession.getState("kid-leo").phase, "idle");
            assert.equal(actorSession.getState("kid-maya").phase, "idle");

            // 1. Multi-actor batch reply (`actorProfiles: [leo, maya]`) matches BOTH actorProfiles[0] (Leo) and actorProfiles[1] (Maya),
            //    while `{ id: "leo" }` handle-collider receives ZERO frames!
            const leoBatchSend = actorSession.send(
                { id: "kid-leo", handle: "leo", name: "Leo" },
                "Batch hello from Leo",
                { messageId: "m-batch-leo", dedupeWindowMs: 5_000 },
            );
            await waitFor(() => h.port.runLoopCalls.length === 1);

            // Per-actor thinking & phase isolation: Leo is running/thinking, Maya stays idle & thinking: false!
            assert.equal(actorSession.getState("kid-leo").thinking, true);
            assert.equal(actorSession.getState("kid-leo").phase, "running");
            assert.equal(actorSession.getState("kid-maya").thinking, false);
            assert.equal(actorSession.getState("kid-maya").phase, "idle");
            assert.equal(actorSession.hasPendingTurn("kid-maya"), false);

            const batchReplyRow = makeLogEntry({
                id: 301,
                sessionId: 1,
                loopId: 1,
                loopSeq: 1,
                turnId: 1,
                turnSeq: 1,
                sequence: 1,
                op: "done",
                tx: { op: "done", body: { raw: "Hello to both Leo and Maya!" } },
                rx: { status: 200, repliedTo: ["message://session1/turn_1"] },
                attrs: { kind: "response" },
                repliedToSources: [
                    "acp://kid-leo/sessions/1%23session1/messages/m-batch-leo",
                    "acp://kid-maya/sessions/1%23session1/messages/m-batch-maya",
                ],
                repliedToActors: [
                    { id: "kid-leo", handle: "leo", name: "Leo" },
                    { id: "kid-maya", handle: "maya", name: "Maya" },
                ],
            });
            h.port.logs.push(batchReplyRow);
            h.port.emitEvent(1, "log/entry", { entry: batchReplyRow });
            h.port.emitEvent(1, "xyz.plurnk.loop.terminated", {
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
                    costUsd: "0",
                    knownCostUsd: "0",
                },
            });

            const batchRes = await leoBatchSend;
            assert.equal(batchRes.replies[0]?.text, "Hello to both Leo and Maya!");
            await waitFor(() => mayaMessages.some((m) => m.text === "Hello to both Leo and Maya!"));
            assert.equal(leoMessages.some((m) => m.text === "Hello to both Leo and Maya!"), true);
            assert.equal(collideMessages.length, 0, "structured actorProfile prevents handle/id collision leak");

            // 2. dedupeWindowMs suppresses accidental post-settlement double-tap with identical trimmed prompt!
            const doubleTapRes = await actorSession.send(
                { id: "kid-leo", handle: "leo", name: "Leo" },
                "  Batch hello from Leo  ",
                { dedupeWindowMs: 5_000 },
            );
            assert.deepEqual(doubleTapRes, batchRes);
            assert.equal(h.port.runLoopCalls.length, 1, "dedupeWindowMs reused recent result with 0 extra runLoop calls");

            // 3. Queued-loop idle guard: Maya's prompt is queued for loopId 2 while loopId 1 finishes!
            //    Loop 1's `xyz.plurnk.loop.terminated` MUST NOT prematurely settle Maya's loopId 2 send!
            h.port.openMessages.push({
                path: "message://session1/turn_2",
                source: "acp://kid-maya/sessions/1%23session1/messages/m-maya-queued",
                actor: { id: "kid-maya", handle: "maya", name: "Maya" },
                loopId: 2,
                lifecycle: "queued",
                body: "Queued loop 2 question",
            });
            let mayaSettled = false;
            const mayaQueuedPromise = actorSession
                .send({ id: "kid-maya", handle: "maya", name: "Maya" }, "Queued loop 2 question", {
                    messageId: "m-maya-queued",
                })
                .then((res) => {
                    mayaSettled = true;
                    return res;
                });
            await waitFor(() => h.port.runLoopCalls.length === 2);

            // Emit Loop 1 termination while Maya's message is queued on Loop 2 (`terminal.loopId: 1 < admittedLoopId: 2` and in `openMessages`)
            h.port.emitEvent(1, "xyz.plurnk.loop.terminated", {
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
                    usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
                    knownUsage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
                    costUsd: "0",
                    knownCostUsd: "0",
                },
            });
            await waitFor(() => !actorSession.getState("kid-leo").thinking);
            assert.equal(mayaSettled, false, "Loop 1 idle state_update must not prematurely settle queued Loop 2 send");
            assert.equal(actorSession.getState("kid-maya").thinking, true);
            assert.equal(actorSession.getState("kid-leo").thinking, false);

            // Now discharge `openMessages` and emit Loop 2 reply + Loop 2 termination -> settles Maya's send!
            h.port.openMessages.length = 0;
            const mayaLoop2Row = makeLogEntry({
                id: 302,
                sessionId: 1,
                loopId: 2,
                loopSeq: 2,
                turnId: 2,
                turnSeq: 1,
                sequence: 1,
                op: "done",
                tx: { op: "done", body: { raw: "Answered in Loop 2!" } },
                rx: { status: 200, repliedTo: ["message://session1/turn_2"] },
                attrs: { kind: "response" },
                repliedToSources: ["acp://kid-maya/sessions/1%23session1/messages/m-maya-queued"],
                repliedToActors: [{ id: "kid-maya", handle: "maya", name: "Maya" }],
            });
            h.port.logs.push(mayaLoop2Row);
            h.port.emitEvent(1, "log/entry", { entry: mayaLoop2Row });
            h.port.emitEvent(1, "xyz.plurnk.loop.terminated", {
                sessionId: 1,
                loopId: 2,
                loopSeq: 2,
                result: { status: 200 },
                hitMaxTurns: false,
                turnIds: [2],
                attributions: [],
                terminatedAt: Date.now(),
                usage: {
                    requests: 1,
                    usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 },
                    knownUsage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 },
                    costUsd: "0",
                    knownCostUsd: "0",
                },
            });
            const mayaLoop2Res = await mayaQueuedPromise;
            assert.equal(mayaLoop2Res.replies[0]?.text, "Answered in Loop 2!");
            assert.equal(actorSession.getState("kid-maya").thinking, false);
            assert.equal(actorSession.getState("kid-maya").phase, "idle");

            // 4. Parsed `older` / `newer` ActorHistoryPageOptions cursors on history()
            const pagedHistory = await actorSession.history("kid-maya", { after: 1, limit: 1 });
            assert.equal(pagedHistory.messages.some((m) => m.text === "Answered in Loop 2!"), true);
            if (pagedHistory.olderUrl !== undefined) {
                assert.ok(pagedHistory.older !== undefined);
                assert.equal(typeof pagedHistory.older.before, "number");
            }

            const origReadMessages = client.readMessages.bind(client);
            client.readMessages = async (opts) => {
                const res = await origReadMessages(opts);
                return {
                    ...res,
                    history: {
                        older: `${h.baseUrl}/1/1/messages?session=1%23session1&before=5&limit=10`,
                        newer: `${h.baseUrl}/1/1/messages?session=1%23session1&after=8&limit=10`,
                    },
                };
            };
            const cursorPage = await actorSession.history("kid-maya");
            assert.deepEqual(cursorPage.older, { before: 5, limit: 10 });
            assert.deepEqual(cursorPage.newer, { after: 8, limit: 10 });

            actorSession.close();
            client.close();
        } finally {
            await h.close();
        }
    });

    test("{§acp-actor-session} {§acp-history-window}: GET /acp/:workspace/:session/messages resolves non-session1 session names and preserves client messageIds across send() and history() (#1808)", async () => {
        const h = await createHarness({
            extraWorkspaces: [
                {
                    id: 2,
                    name: "funishments",
                    projectRoot: null,
                    projectLabel: "funishments",
                    createdAt: "2026-12-26T00:00:00.000Z",
                    archivedAt: null,
                },
            ],
        });
        try {
            h.port.sessions.push({
                id: 114,
                workspaceId: 2,
                name: "gookie",
                createdAt: "2026-12-26T00:00:00.000Z",
                origin: "model",
                owner: "acp://operator",
                parentSessionId: null,
                kind: "root",
                lifecycle: "idle",
                archivedAt: null,
                visibility: "actor",
            });
            const clientMsgId = "e462c7a0-8fc6-4cce-9fc8-2ea900a9577d";
            const actor = { id: "4492086694", handle: "kiddo", name: "Kiddo" };

            h.port.runLoop = async (args) => {
                h.port.runLoopCalls.push({
                    workspaceId: args.workspaceId,
                    sessionId: args.sessionId,
                    prompt: args.prompt,
                    ...(args.messageAddress !== undefined ? { messageAddress: args.messageAddress } : {}),
                    ...(args.actor !== undefined ? { actor: args.actor } : {}),
                });
                const userRow = makeLogEntry({
                    id: 27759,
                    sessionId: 114,
                    sessionName: "gookie",
                    loopId: 1,
                    loopSeq: 1,
                    turnId: 2,
                    turnSeq: 2,
                    sequence: 1,
                    origin: "_plurnk",
                    op: "send",
                    source: args.messageAddress ?? null,
                    tx: { op: "send", body: { raw: args.prompt } },
                    mimetypeTx: "application/json",
                    rx: { status: 200 },
                    mimetypeRx: "application/json",
                    attrs: { kind: "message", actor },
                });
                const replyRow = makeLogEntry({
                    id: 27760,
                    sessionId: 114,
                    sessionName: "gookie",
                    loopId: 1,
                    loopSeq: 1,
                    turnId: 4,
                    turnSeq: 4,
                    sequence: 3,
                    origin: "model",
                    op: "done",
                    tx: { op: "done", body: { raw: "Quest logged!" } },
                    mimetypeTx: "application/json",
                    rx: { status: 200, repliedTo: ["message://gookie/kiddo_00"] },
                    mimetypeRx: "application/json",
                    attrs: { kind: "response" },
                    repliedToSources: args.messageAddress !== undefined ? [args.messageAddress] : [],
                    repliedToActors: [actor],
                });
                h.port.logs.push(userRow, replyRow);
                queueMicrotask(() => {
                    h.port.emitEvent(2, "log/entry", { entry: userRow });
                    h.port.emitEvent(2, "log/entry", { entry: replyRow });
                    h.port.emitEvent(2, "xyz.plurnk.loop.terminated", {
                        sessionId: 114,
                        loopId: 1,
                        loopSeq: 1,
                        result: { status: 200 },
                        hitMaxTurns: false,
                        turnIds: [2, 4],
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
                });
                return {
                    status: 200,
                    loopId: 1,
                    action: "enqueued_new_loop" as const,
                    resource: "message://gookie/kiddo_00",
                };
            };

            const client = new PlurnkAcpClient({
                url: h.baseUrl,
                transport: "websocket",
            });
            const actorSession = createActorSession(client, {
                sessionId: "2#gookie",
            });
            const liveMessages: ActorThreadMessage[] = [];
            const unsub = actorSession.subscribe(actor, {
                onMessage: (m) => {
                    liveMessages.push(m);
                },
            });

            const sendRes = await actorSession.send(actor, "Finished reading chapter 3", {
                messageId: clientMsgId,
            });
            assert.equal(sendRes.replies[0]?.text, "Quest logged!");
            await waitFor(() => liveMessages.length === 2);
            assert.deepEqual(
                liveMessages.map((m) => ({ messageId: m.messageId, role: m.role })),
                [
                    { messageId: clientMsgId, role: "user" },
                    { messageId: "1/4/3", role: "agent" },
                ],
            );

            // Both named (/acp/2/gookie/messages) and numeric (/acp/2/114/messages) routes resolve 2#gookie and preserve clientMsgId
            const hydrated = await actorSession.history(actor);
            assert.deepEqual(
                hydrated.messages.map((m) => ({ messageId: m.messageId, role: m.role })),
                [
                    { messageId: clientMsgId, role: "user" },
                    { messageId: "1/4/3", role: "agent" },
                ],
            );

            const byNumericId = await client.readMessages({
                workspace: 2,
                sessionId: "114",
                actor: actor.id,
                projection: "messages",
            });
            assert.equal(byNumericId.session, "2#gookie");
            const numericUserChunk = byNumericId.updates.find((u) => u.sessionUpdate === "user_message_chunk");
            assert.equal(numericUserChunk?.sessionUpdate, "user_message_chunk");
            if (numericUserChunk?.sessionUpdate === "user_message_chunk") {
                assert.equal(numericUserChunk.messageId, clientMsgId);
            }

            // External reference (?session=ext-gookie-ref) preserves extractMessageId, inReplyTo, and deliveredReply classification
            await h.port.bindSessionReference!({
                namespace: "acp",
                reference: "ext-gookie-ref",
                workspaceId: 2,
                sessionId: 114,
            });
            const deliveredReplyRow = makeLogEntry({
                id: 27761,
                sessionId: 114,
                sessionName: "gookie",
                loopId: 1,
                loopSeq: 1,
                turnId: 5,
                turnSeq: 5,
                sequence: 1,
                origin: "_plurnk",
                op: "send",
                tx: { op: "send", body: { raw: "Bonus badge unlocked!" } },
                mimetypeTx: "application/json",
                rx: { status: 200, repliedTo: ["message://gookie/kiddo_00"] },
                mimetypeRx: "application/json",
                attrs: { kind: "reply" },
                repliedToSources: [`acp://${encodeURIComponent(actor.id)}/sessions/oldname%23gookie/messages/${clientMsgId}`],
                repliedToActors: [actor],
            });
            h.port.logs.push(deliveredReplyRow);

            const byExtRef = await fetch(
                `${h.baseUrl}/2/ext-gookie-ref/messages?session=ext-gookie-ref&actor=${encodeURIComponent(actor.id)}&projection=messages`,
            );
            assert.equal(byExtRef.status, 200);
            const extRefPayload = (await byExtRef.json()) as {
                session: string;
                updates: Array<{ sessionUpdate: string; messageId?: string; _meta?: { plurnk?: { inReplyTo?: string } } }>;
            };
            assert.equal(extRefPayload.session, "ext-gookie-ref");
            const extUserChunk = extRefPayload.updates.find((u) => u.sessionUpdate === "user_message_chunk");
            assert.equal(extUserChunk?.messageId, clientMsgId);
            const extDeliveredChunk = extRefPayload.updates.find(
                (u) => u.sessionUpdate === "agent_message_chunk" && u.messageId === "1/5/1",
            );
            assert.ok(extDeliveredChunk, "deliveredReply matches sessionName even under external acpSessionId");
            assert.equal(extDeliveredChunk?._meta?.plurnk?.inReplyTo, clientMsgId);

            // Missing numeric session IDs and non-model (_plurnk) sessions fail 404 session-not-found
            h.port.sessions.push({
                id: 115,
                workspaceId: 2,
                name: "_plurnk",
                createdAt: "2026-12-26T00:00:00.000Z",
                origin: "_plurnk",
                owner: "_plurnk",
                parentSessionId: null,
                kind: "root",
                lifecycle: "idle",
                archivedAt: null,
            });
            for (const badId of ["9999", "115"]) {
                const res404 = await fetch(`${h.baseUrl}/2/${badId}/messages`);
                assert.equal(res404.status, 404);
                const prob = (await res404.json()) as { type?: string };
                assert.match(prob.type ?? "", /session-not-found$/u);
            }

            unsub();
            actorSession.close();
            client.close();
        } finally {
            await h.close();
        }
    });

    test("{§acp-daemon-client} {§acp-actor-session}: sendEvent dispatches actor-attributed application event turns without fabricating user chat bubbles and isolates dedupeWindowMs by (kind, source) (#1812, #1814)", async () => {
        const h = await createHarness({
            extraWorkspaces: [
                {
                    id: 2,
                    name: "gookie",
                    projectRoot: null,
                    projectLabel: "gookie",
                    createdAt: "2026-12-27T00:00:00.000Z",
                    archivedAt: null,
                },
            ],
        });
        try {
            h.port.listPersonas = async () => [
                {
                    name: "gookie",
                    title: "Gookie Hamster",
                    description: "Family study companion",
                    body: "Coach curiously.",
                    source: "persona://gookie/PERSONA.md",
                    metadata: { emoji: "🐹" },
                },
            ];
            h.port.sessions.push({
                id: 214,
                workspaceId: 2,
                name: "coach",
                createdAt: "2026-12-27T00:00:00.000Z",
                origin: "model",
                owner: "acp://operator",
                parentSessionId: null,
                kind: "root",
                lifecycle: "idle",
                archivedAt: null,
                persona: "gookie",
                capabilityScope: ["entries:read"],
                visibility: "actor",
            });

            const alice = { id: "kid-alice", handle: "alice", name: "Alice" };
            const bob = { id: "kid-bob", handle: "bob", name: "Bob" };
            const observedRunLoops: Array<Record<string, unknown>> = [];
            let logIdSeq = 30_000;

            h.port.runLoop = async (args) => {
                observedRunLoops.push({ ...args });
                const isEvent = args.kind === "event";
                const msgIdMatch = /\/messages\/([^/]+)$/u.exec(args.messageAddress ?? "");
                const extractedId = msgIdMatch?.[1] ? decodeURIComponent(msgIdMatch[1]) : undefined;
                const arrivalRow = makeLogEntry({
                    id: ++logIdSeq,
                    sessionId: 214,
                    sessionName: "coach",
                    loopId: observedRunLoops.length,
                    loopSeq: observedRunLoops.length,
                    turnId: observedRunLoops.length * 2 - 1,
                    turnSeq: 1,
                    sequence: 1,
                    origin: "_plurnk",
                    source: args.source ?? args.messageAddress ?? null,
                    op: "send",
                    tx: { op: "send", body: { raw: args.prompt } },
                    mimetypeTx: "application/json",
                    rx: { status: 200 },
                    mimetypeRx: "application/json",
                    attrs: {
                        kind: "message",
                        ...(isEvent ? { event: true } : {}),
                        ...(args.actor !== undefined ? { actor: args.actor } : {}),
                    },
                    ...(extractedId !== undefined ? { originMessageId: extractedId } : {}),
                });
                const replyRow = makeLogEntry({
                    id: ++logIdSeq,
                    sessionId: 214,
                    sessionName: "coach",
                    loopId: observedRunLoops.length,
                    loopSeq: observedRunLoops.length,
                    turnId: observedRunLoops.length * 2,
                    turnSeq: 2,
                    sequence: 1,
                    origin: "model",
                    op: "done",
                    tx: {
                        op: "done",
                        body: { raw: isEvent ? `Celebrated ${args.source}` : `Chat reply: ${args.prompt}` },
                    },
                    mimetypeTx: "application/json",
                    rx: { status: 200, repliedTo: ["message://coach/alice_00"] },
                    mimetypeRx: "application/json",
                    attrs: { kind: "response" },
                    repliedToSources: [args.source ?? args.messageAddress ?? ""],
                    ...(args.actor !== undefined ? { repliedToActors: [args.actor] } : {}),
                    ...(extractedId !== undefined ? { originMessageId: extractedId } : {}),
                });
                h.port.logs.push(arrivalRow, replyRow);
                queueMicrotask(() => {
                    h.port.emitEvent(2, "log/entry", { entry: arrivalRow });
                    h.port.emitEvent(2, "log/entry", { entry: replyRow });
                    h.port.emitEvent(2, "xyz.plurnk.loop.terminated", {
                        sessionId: 214,
                        loopId: observedRunLoops.length,
                        loopSeq: observedRunLoops.length,
                        result: { status: 200 },
                        hitMaxTurns: false,
                        turnIds: [1, 2],
                        attributions: [],
                        terminatedAt: Date.now(),
                        usage: {
                            requests: 1,
                            usage: { inputTokens: 8, outputTokens: 4, totalTokens: 12 },
                            knownUsage: { inputTokens: 8, outputTokens: 4, totalTokens: 12 },
                            costUsd: "0.0001",
                            knownCostUsd: "0.0001",
                        },
                    });
                });
                return {
                    status: 200,
                    loopId: observedRunLoops.length,
                    action: "enqueued_new_loop" as const,
                    resource: "message://coach/alice_00",
                };
            };

            const client = new PlurnkAcpClient({
                url: h.baseUrl,
                transport: "websocket",
            });

            // Verify #1814: session/options displays persona.title ?? persona.name and PersonaActionInput accepts title & metadata
            const personaInputCheck: PersonaActionInput = {
                alias: "gookie",
                title: "Gookie Hamster",
                description: "Family study companion",
                body: "Coach curiously.",
                metadata: { emoji: "🐹" },
            };
            assert.equal(personaInputCheck.title, "Gookie Hamster");
            const optsRes = await client.sessionOptions({ sessionId: "2#coach", cwd: "/" });
            const personaOpt = (optsRes.configOptions ?? []).find((o) => o.configId === "persona");
            assert.equal(personaOpt?.type, "select");
            if (personaOpt?.type === "select" && Array.isArray(personaOpt.options)) {
                const rawChoices = personaOpt.options as ReadonlyArray<{
                    readonly value?: string;
                    readonly name?: string;
                }>;
                const gookieChoice = rawChoices.find((item) => item.value === "gookie");
                assert.equal(gookieChoice?.name, "Gookie Hamster");
            }

            const actorSession = createActorSession(client, {
                sessionId: "2#coach",
                scopes: ["entries:read"],
                visibility: "actor",
                dedupeWindowMs: 5_000,
            });

            const aliceMessages: ActorThreadMessage[] = [];
            const aliceStates: ActorThreadState[] = [];
            const bobMessages: ActorThreadMessage[] = [];
            const offAlice = actorSession.subscribe(alice, {
                onMessage: (m) => {
                    aliceMessages.push(m);
                },
                onState: (s) => {
                    aliceStates.push(s);
                },
            });
            const offBob = actorSession.subscribe(bob, {
                onMessage: (m) => {
                    bobMessages.push(m);
                },
            });

            const eventRes = await actorSession.sendEvent(alice, "Completed multiplication deck (10/10)", {
                messageId: "ev-deck-1",
                source: "funishments:///play/mult-deck#completed",
            });
            assert.equal(observedRunLoops.length, 1);
            assert.equal(observedRunLoops[0]?.kind, "event");
            assert.equal(observedRunLoops[0]?.source, "funishments:///play/mult-deck#completed");
            const firstMsgAddr =
                typeof observedRunLoops[0]?.messageAddress === "string" ? observedRunLoops[0].messageAddress : "";
            assert.match(firstMsgAddr, /^acp:\/\/kid-alice\/sessions\//u);
            assert.equal(eventRes.replies.length, 1);
            assert.equal(eventRes.replies[0]?.text, "Celebrated funishments:///play/mult-deck#completed");
            assert.equal(eventRes.replies[0]?.inReplyTo, "ev-deck-1");

            await waitFor(() => aliceMessages.length === 1);
            assert.deepEqual(
                aliceMessages.map((m) => ({ role: m.role, text: m.text })),
                [{ role: "agent", text: "Celebrated funishments:///play/mult-deck#completed" }],
                "live stream delivers agent reply without fabricating a user chat bubble",
            );
            assert.equal(aliceStates.some((s) => s.thinking), true);
            assert.equal(actorSession.getState(alice).thinking, false);
            assert.equal(bobMessages.length, 0, "sibling actor receives zero cross-actor messages");

            // Same prompt text from a DIFFERENT event source or as an ordinary user message is NOT falsely deduplicated!
            const secondEventRes = await actorSession.sendEvent(alice, "Completed multiplication deck (10/10)", {
                source: "funishments:///play/mult-deck-2#completed",
            });
            assert.equal(observedRunLoops.length, 2);
            assert.equal(secondEventRes.replies[0]?.text, "Celebrated funishments:///play/mult-deck-2#completed");

            const chatRes = await actorSession.send(alice, "Completed multiplication deck (10/10)", {
                messageId: "chat-1",
            });
            assert.equal(observedRunLoops.length, 3);
            assert.equal(chatRes.replies[0]?.text, "Chat reply: Completed multiplication deck (10/10)");

            // History projection=messages omits the two event prompts while keeping both agent event replies and the real user+agent chat pair!
            const historyPage = await actorSession.history(alice);
            assert.deepEqual(
                historyPage.messages.map((m) => ({ role: m.role, text: m.text })),
                [
                    { role: "agent", text: "Celebrated funishments:///play/mult-deck#completed" },
                    { role: "agent", text: "Celebrated funishments:///play/mult-deck-2#completed" },
                    { role: "user", text: "Completed multiplication deck (10/10)" },
                    { role: "agent", text: "Chat reply: Completed multiplication deck (10/10)" },
                ],
            );

            offAlice();
            offBob();
            actorSession.close();
            client.close();
        } finally {
            await h.close();
        }
    });

    test("{§acp-daemon-client}: PlurnkAcpClient.watch and client.schedule.watch stream /notifications with 401 refresh, Last-Event-ID replay, hibernation wake, and lifecycle disposal (#1813)", async () => {
        const encoder = new TextEncoder();
        const requests: Array<{ url: string; headers: Record<string, string> }> = [];
        let token = "expired-jwt";
        let refreshCount = 0;
        let closeActiveStream: (() => void) | undefined;

        const fakeFetch: typeof globalThis.fetch = async (input, init) => {
            const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
            const hdrs = Object.fromEntries(new Headers(init?.headers).entries());
            requests.push({ url, headers: hdrs });

            if (hdrs.authorization !== "Bearer fresh-jwt") {
                return new Response(
                    JSON.stringify({
                        type: "https://problems.plurnk.xyz/daemon/auth/bearer-token-invalid",
                        title: "Bearer token invalid",
                        status: 401,
                        detail: "Expired.",
                    }),
                    { status: 401, headers: { "content-type": "application/problem+json" } },
                );
            }

            const lastId = hdrs["last-event-id"];
            const stream = new ReadableStream<Uint8Array>({
                start(controller) {
                    closeActiveStream = () => {
                        controller.close();
                    };
                    controller.enqueue(encoder.encode(": heartbeat\n\n"));
                    if (lastId === undefined) {
                        const evt1 = toDaemonNotification(10, 2, "xyz.plurnk.schedule.changed", {
                            workspaceId: 2,
                            alias: "piano-practice",
                            event: "status",
                            status: "review",
                            owner: "parent",
                            assignee: "kid-leo",
                        });
                        controller.enqueue(
                            encoder.encode(`id: epoch1:10\nevent: xyz.plurnk.schedule.changed\ndata: ${JSON.stringify(evt1)}\n\n`),
                        );
                        const hib = toDaemonNotification(11, null, "xyz.plurnk.service.hibernating", {
                            idleSince: "2026-12-27T12:01:00.000Z",
                            nextWakeAt: null,
                        });
                        controller.enqueue(
                            encoder.encode(`id: epoch1:11\nevent: xyz.plurnk.service.hibernating\ndata: ${JSON.stringify(hib)}\n\n`),
                        );
                        controller.close();
                    } else {
                        const evt2 = toDaemonNotification(12, 2, "xyz.plurnk.schedule.changed", {
                            workspaceId: 2,
                            alias: "piano-practice",
                            event: "status",
                            status: "done",
                            owner: "parent",
                            assignee: "kid-leo",
                        });
                        controller.enqueue(
                            encoder.encode(`id: epoch1:12\nevent: xyz.plurnk.schedule.changed\ndata: ${JSON.stringify(evt2)}\n\n`),
                        );
                    }
                },
            });
            return new Response(stream, {
                status: 200,
                headers: { "content-type": "text/event-stream" },
            });
        };

        const client = new PlurnkAcpClient({
            url: "https://agent.example.com/acp",
            passive: true,
            getToken: () => token,
            headers: { "X-Custom-Client": "funishments" },
            fetch: fakeFetch,
            onUnauthorized: () => {
                refreshCount += 1;
                token = "fresh-jwt";
                return true;
            },
        });

        const received: Array<{ alias: string; status?: string; id: string }> = [];
        const states: string[] = [];
        const sub = client.schedule.watch(
            (change, envelope) => {
                received.push({ alias: change.alias, status: change.status, id: envelope.id });
            },
            {
                workspace: "gookie",
                onStateChange: (st) => states.push(st),
            },
        );

        assert.equal(
            sub.url,
            "https://agent.example.com/notifications/gookie?event=xyz.plurnk.schedule.changed&since=now&passive=1",
        );

        await waitFor(() => sub.state === "hibernated");
        assert.equal(refreshCount, 1);
        assert.equal(requests.length, 2);
        assert.equal(requests[1]?.headers["x-custom-client"], "funishments");
        assert.deepEqual(received, [{ alias: "piano-practice", status: "review", id: "10" }]);
        assert.equal(sub.lastEventId, "epoch1:11");
        assert.equal(client.connected, false, "schedule.watch requires zero /acp JSON-RPC connection");

        // Waking the watch subscription resumes from Last-Event-ID epoch1:11!
        sub.wake();
        await waitFor(() => received.length === 2);
        assert.equal(requests[2]?.headers["last-event-id"], "epoch1:11");
        assert.deepEqual(received[1], { alias: "piano-practice", status: "done", id: "12" });

        // client.close() automatically closes active watchers
        client.close();
        assert.equal(sub.state, "closed");
        closeActiveStream?.();
        assert.throws(() => client.watch(), /PlurnkAcpClient is closed/u);
    });

    test("{§acp-daemon-client}: PlurnkAcpClient couples watcher hibernation state, wakes hibernated watchers after reachability succeeds, and forwards cwd (#1813)", async () => {
        const encoder = new TextEncoder();
        const requests: string[] = [];
        let failEntry503 = false;
        let daemonHibernating = true;

        const fakeFetch: typeof globalThis.fetch = async (input) => {
            const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
            requests.push(url);
            if (url.includes("/notifications")) {
                const isHib = daemonHibernating;
                const stream = new ReadableStream<Uint8Array>({
                    start(controller) {
                        controller.enqueue(encoder.encode(": heartbeat\n\n"));
                        if (isHib) {
                            const hib = toDaemonNotification(1, null, "xyz.plurnk.service.hibernating", {
                                idleSince: "2026-12-27T13:00:00.000Z",
                                nextWakeAt: null,
                            });
                            controller.enqueue(
                                encoder.encode(`id: ep1:1\nevent: xyz.plurnk.service.hibernating\ndata: ${JSON.stringify(hib)}\n\n`),
                            );
                            controller.close();
                        } else {
                            const evt = toDaemonNotification(2, 2, "xyz.plurnk.schedule.changed", {
                                workspaceId: 2,
                                alias: "clean-kitchen",
                                event: "status",
                                status: "done",
                            });
                            controller.enqueue(
                                encoder.encode(`id: ep2:2\nevent: xyz.plurnk.schedule.changed\ndata: ${JSON.stringify(evt)}\n\n`),
                            );
                        }
                    },
                });
                return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
            }
            if (failEntry503) {
                return new Response(
                    JSON.stringify({
                        type: "https://problems.plurnk.xyz/acp/service-stopping",
                        title: "Service stopping",
                        status: 503,
                        detail: "Stopping.",
                    }),
                    { status: 503, headers: { "content-type": "application/problem+json" } },
                );
            }
            return new Response("hello", {
                status: 200,
                headers: { "content-type": "text/plain", etag: "\"rev1\"" },
            });
        };

        const hibEvents: Array<{ idleSince: string }> = [];
        const client = new PlurnkAcpClient({
            url: "https://agent.example.com/acp",
            passive: true,
            token: "tok",
            fetch: fakeFetch,
            onHibernating: (h) => {
                hibEvents.push({ idleSince: h.idleSince });
            },
        });

        const changes: string[] = [];
        const sub1 = client.schedule.watch(
            (ev) => {
                changes.push(`${ev.alias}:${ev.status}`);
            },
            { cwd: "/srv/gookie" },
        );
        const sub2 = client.watch({ cwd: "/srv/gookie", sinceNow: true });
        assert.equal(
            sub1.url,
            "https://agent.example.com/notifications?cwd=%2Fsrv%2Fgookie&event=xyz.plurnk.schedule.changed&since=now&passive=1",
        );

        await waitFor(() => sub1.state === "hibernated" && sub2.state === "hibernated");
        assert.equal(client.hibernating?.idleSince, "2026-12-27T13:00:00.000Z");
        assert.equal(hibEvents.length, 1, "client.onHibernating deduplicates identical hibernation epoch across watchers");

        // A 503 response does NOT clear hibernating or spuriously wake hibernated watchers
        failEntry503 = true;
        await assert.rejects(() =>
            client.readEntry({ workspace: "gookie", target: "workspace:///notes.txt" }),
        );
        assert.equal(sub1.state, "hibernated");
        assert.equal(client.hibernating?.idleSince, "2026-12-27T13:00:00.000Z");

        // Once reachability succeeds (200 response), client clears hibernating and wakes hibernated watchers!
        failEntry503 = false;
        daemonHibernating = false;
        const entryRes = await client.readEntry({ workspace: "gookie", target: "workspace:///notes.txt" });
        assert.equal(entryRes.status, 200);
        assert.equal(client.hibernating, null);
        await waitFor(() => changes.includes("clean-kitchen:done"));

        client.close();
    });

    test("{§acp-actor-session}: PlurnkActorSession settles silent done() post-prompt catch-up, multi-actor silent done, published_passive, and waitForReply: false thinking state (#1812)", async () => {
        const sentPrompts: Array<Record<string, unknown>> = [];
        let nextLoopId = 1;
        let promptMode:
            | "silent_pre_idle"
            | "multi_actor_hold"
            | "published_passive"
            | "waking_deferred_telemetry"
            | "cast_reply_false" = "silent_pre_idle";

        let emitNotification: ((n: UpdateSessionNotification) => void | Promise<void>) | undefined;
        const clientStub = {
            connected: true,
            hibernating: null,
            activeElicitationGates: [],
            trackedSessionIds: ["2#coach"],
            onSessionUpdate(fn: (n: UpdateSessionNotification) => void | Promise<void>) {
                emitNotification = fn;
                return () => {
                    if (emitNotification === fn) emitNotification = undefined;
                };
            },
            onElicitationGate: () => () => {},
            onHibernating: () => () => {},
            onDisconnect: () => () => {},
            wake: async () => ({ protocolVersion: 2, agentInfo: { name: "test", version: "1" }, capabilities: {} }),
            resumeSession: async () => ({
                sessionId: "2#coach",
                configOptions: [],
                availableCommands: [],
                _meta: {
                    plurnk: {
                        session: { id: 214, name: "coach", capabilityScope: ["entries:read"], visibility: "actor" },
                    },
                },
            }),
            ensureSession: async () => ({
                sessionId: "2#coach",
                configOptions: [],
                availableCommands: [],
                _meta: {
                    plurnk: {
                        session: { id: 214, name: "coach", capabilityScope: ["entries:read"], visibility: "actor" },
                    },
                },
            }),
            prompt: async (req: { sessionId: string; _meta?: { plurnk?: Record<string, unknown> } }) => {
                const pl = req._meta?.plurnk ?? {};
                sentPrompts.push(pl);
                const msgId = typeof pl.messageId === "string" ? pl.messageId : "m";
                const loopId = nextLoopId++;
                if (promptMode === "silent_pre_idle") {
                    // Simulate WebSocket state_update: idle arriving BEFORE prompt() RPC resolves, with ZERO agent_message_chunk frames!
                    await emitNotification?.({
                        sessionId: "2#coach",
                        update: {
                            sessionUpdate: "state_update",
                            state: "idle",
                            stopReason: "end_turn",
                            _meta: {
                                plurnk: {
                                    terminal: { loopId },
                                    status: { inbox: [], openMessages: [] },
                                },
                            },
                        } as unknown as UpdateSessionNotification["update"],
                    });
                    return {
                        messageId: msgId,
                        _meta: { plurnk: { loopId, action: "enqueued_new_loop" } },
                    };
                }
                if (promptMode === "published_passive") {
                    return {
                        messageId: msgId,
                        _meta: { plurnk: { loopId, action: "published_passive" } },
                    };
                }
                if (promptMode === "multi_actor_hold") {
                    // Both actors share loopId 50
                    return {
                        messageId: msgId,
                        _meta: { plurnk: { loopId: 50, action: "injected_next_turn" } },
                    };
                }
                return {
                    messageId: msgId,
                    _meta: { plurnk: { loopId, action: "enqueued_new_loop" } },
                };
            },
            close: () => {},
        } as unknown as PlurnkAcpClient;

        const session = createActorSession(clientStub, {
            sessionId: "2#coach",
            scopes: ["entries:read"],
            visibility: "actor",
        });

        // 1. Silent done() where state_update: idle arrives BEFORE prompt() resolves settles cleanly with replies: []
        promptMode = "silent_pre_idle";
        const silentRes = await session.sendEvent("kid-alice", "Logged reading minutes", {
            messageId: "ev-silent-1",
            source: "funishments:///reading/logged",
        });
        assert.equal(silentRes.stopReason, "end_turn");
        assert.deepEqual(silentRes.replies, []);
        assert.equal(session.getState("kid-alice").thinking, false);

        // 2. Concurrent multi-actor silent done({ target }): Actor A discharges from openMessages while Actor B stays running
        promptMode = "multi_actor_hold";
        const pAlice = session.sendEvent("kid-alice", "Silent event A", {
            messageId: "ev-multi-a",
            source: "funishments:///play/a",
        });
        const pBob = session.send("kid-bob", "Question from Bob", {
            messageId: "msg-multi-b",
        });
        await waitFor(() => sentPrompts.length === 3);
        await emitNotification?.({
            sessionId: "2#coach",
            update: {
                sessionUpdate: "_plurnk_telemetry",
                _meta: {
                    plurnk: {
                        status: {
                            openMessages: [
                                {
                                    id: "ev-multi-a",
                                    actor: "kid-alice",
                                    actorProfile: { id: "kid-alice", handle: "kid-alice" },
                                    loopId: 50,
                                    lifecycle: "running",
                                },
                                {
                                    id: "msg-multi-b",
                                    actor: "kid-bob",
                                    actorProfile: { id: "kid-bob", handle: "kid-bob" },
                                    loopId: 50,
                                    lifecycle: "running",
                                },
                            ],
                        },
                    },
                },
            } as unknown as UpdateSessionNotification["update"],
        });
        // Now Actor A's obligation discharges silently (`ev-multi-a` removed from openMessages) while Actor B continues!
        await emitNotification?.({
            sessionId: "2#coach",
            update: {
                sessionUpdate: "_plurnk_telemetry",
                _meta: {
                    plurnk: {
                        status: {
                            openMessages: [
                                {
                                    id: "msg-multi-b",
                                    actor: "kid-bob",
                                    actorProfile: { id: "kid-bob", handle: "kid-bob" },
                                    loopId: 50,
                                    lifecycle: "running",
                                },
                            ],
                        },
                    },
                },
            } as unknown as UpdateSessionNotification["update"],
        });
        const settledAlice = await pAlice;
        assert.equal(settledAlice.stopReason, "end_turn");
        assert.deepEqual(settledAlice.replies, []);
        assert.equal(session.getState("kid-alice").thinking, false);
        assert.equal(session.getState("kid-bob").thinking, true, "Bob remains thinking while his turn runs");

        // Now finish Bob's turn
        await emitNotification?.({
            sessionId: "2#coach",
            update: {
                sessionUpdate: "state_update",
                state: "idle",
                stopReason: "end_turn",
                _meta: {
                    plurnk: {
                        terminal: { loopId: 50 },
                        status: { inbox: [], openMessages: [] },
                    },
                },
            } as unknown as UpdateSessionNotification["update"],
        });
        const settledBob = await pBob;
        assert.equal(settledBob.stopReason, "end_turn");
        assert.equal(session.getState("kid-bob").thinking, false);

        // 3. Passive delivery (`wake: false`, `published_passive`) neither seeds thinking on waitForReply: false nor hangs on waitForReply: true
        promptMode = "published_passive";
        await session.sendEvent("kid-alice", "Passive breadcrumb", {
            messageId: "ev-passive-1",
            source: "funishments:///nav/viewed",
            reply: false,
            wake: false,
        });
        assert.equal(session.getState("kid-alice").thinking, false);
        const passiveExplicitWait = await session.sendEvent("kid-alice", "Passive explicit wait", {
            messageId: "ev-passive-2",
            source: "funishments:///nav/viewed-2",
            reply: false,
            wake: false,
            waitForReply: true,
        });
        assert.equal(passiveExplicitWait.stopReason, "end_turn");

        // 4. Post-303 SSR `waitForReply: false` sets `thinking: true` synchronously upon admission, then clears on idle (both reply: true and reply: false, wake: true)
        nextLoopId = 60;
        promptMode = "waking_deferred_telemetry";
        const asyncAdmitted = await session.sendEvent("kid-alice", "Deck completed", {
            messageId: "ev-ssr-1",
            source: "funishments:///play/ssr-1#completed",
            waitForReply: false,
        });
        assert.equal(asyncAdmitted.loopId, 60);
        assert.equal(
            session.getState("kid-alice").thinking,
            true,
            "SSR getState reads thinking: true immediately after waitForReply: false admission",
        );
        await emitNotification?.({
            sessionId: "2#coach",
            update: {
                sessionUpdate: "state_update",
                state: "idle",
                stopReason: "end_turn",
                _meta: {
                    plurnk: {
                        terminal: { loopId: 60 },
                        status: { inbox: [], openMessages: [] },
                    },
                },
            } as unknown as UpdateSessionNotification["update"],
        });
        assert.equal(session.getState("kid-alice").thinking, false);

        promptMode = "cast_reply_false";
        const castAdmitted = await session.sendEvent("kid-alice", "Cast wake event", {
            messageId: "ev-cast-1",
            source: "funishments:///play/cast-1#completed",
            reply: false,
            wake: true,
            waitForReply: false,
        });
        assert.equal(castAdmitted.loopId, 61);
        assert.equal(session.getState("kid-alice").thinking, true);
        // Mid-loop telemetry with empty openMessages & empty inbox (after Turn 1 published inbox) must NOT drop thinking before loop 61 finishes!
        await emitNotification?.({
            sessionId: "2#coach",
            update: {
                sessionUpdate: "_plurnk_telemetry",
                _meta: { plurnk: { status: { inbox: [], openMessages: [] } } },
            } as unknown as UpdateSessionNotification["update"],
        });
        assert.equal(session.getState("kid-alice").thinking, true);
        await emitNotification?.({
            sessionId: "2#coach",
            update: {
                sessionUpdate: "state_update",
                state: "idle",
                stopReason: "end_turn",
                _meta: {
                    plurnk: {
                        terminal: { loopId: 61 },
                        status: { inbox: [], openMessages: [] },
                    },
                },
            } as unknown as UpdateSessionNotification["update"],
        });
        assert.equal(session.getState("kid-alice").thinking, false);

        session.close();
    });

    test("{§acp-daemon-client} {§acp-actor-isolation}: native globalThis.WebSocket normalizes ErrorEvent rejections with zero unhandledRejection, refreshes pre-open 401 tokens, backs off on 503 service-starting, and forwards redacted _plurnk_telemetry.hibernating to actor-isolated peers (#1818)", async () => {
        const unhandled: unknown[] = [];
        const onUnhandled = (reason: unknown): void => {
            unhandled.push(reason);
        };
        process.on("unhandledRejection", onUnhandled);

        const h = await createHarness({
            authMode: "oauth",
            scopesSupported: ["openid", "acp", "actor"],
        });
        let gateServer: http.Server | null = null;
        try {
            // 1. Unit check: normalizeWebSocketError converts DOM-shaped ErrorEvents into proper Error instances.
            const domLikeEvent = {
                type: "error",
                message: "",
                error: Object.assign(new TypeError(""), { cause: new Error("connect ECONNREFUSED 127.0.0.1:1") }),
            };
            const norm = normalizeWebSocketError(domLikeEvent, "ws://127.0.0.1:1/acp");
            assert.ok(norm instanceof Error);
            assert.match(norm.message, /ECONNREFUSED/u);

            // 2. Closed TCP port WebSocket connect() rejects with Error (not ErrorEvent) and zero unhandledRejection.
            const deadServer = http.createServer();
            await new Promise<void>((resolve) => deadServer.listen(0, "127.0.0.1", resolve));
            const deadPort = (deadServer.address() as { port: number }).port;
            await new Promise<void>((resolve) => deadServer.close(() => resolve()));

            const deadClient = new PlurnkAcpClient({
                url: `ws://127.0.0.1:${deadPort}/acp`,
                transport: "websocket",
                startupTimeoutMs: 50,
            });
            await assert.rejects(
                () => deadClient.connect(),
                (err: unknown) => err instanceof Error && !(err instanceof Event) && err.message.length > 0,
            );
            deadClient.close();

            // 3. Pre-open 503 service-starting backoff on BOTH HTTP and native globalThis.WebSocket, vs immediate rejection on 503 service-stopping!
            let remainingStartingFailures = 2;
            let stoppingMode = false;
            const startingProblem = Problems.create(
                "http",
                "service-starting",
                503,
                "The PLURNK service owns this listener but has not admitted its client interface yet.",
                { stage: "startup", retryable: true },
            );
            const stoppingProblem = Problems.create(
                "acp",
                "service-stopping",
                503,
                "The PLURNK service is shutting down.",
                { stage: "shutdown", retryable: true },
            );

            gateServer = http.createServer((req, res) => {
                if (stoppingMode) {
                    const body = JSON.stringify(stoppingProblem);
                    res.writeHead(503, { "content-type": "application/problem+json" });
                    res.end(body);
                    return;
                }
                if (remainingStartingFailures > 0) {
                    remainingStartingFailures -= 1;
                    const body = JSON.stringify(startingProblem);
                    res.writeHead(503, { "content-type": "application/problem+json" });
                    res.end(body);
                    return;
                }
                res.writeHead(200, { "content-type": "application/json" });
                res.end(JSON.stringify({ ok: true }));
            });
            gateServer.on("upgrade", (_req, socket) => {
                const prob = stoppingMode ? stoppingProblem : startingProblem;
                const body = JSON.stringify(prob);
                socket.end(
                    `HTTP/1.1 503 Service Unavailable\r\nContent-Type: application/problem+json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
                );
            });
            await new Promise<void>((resolve) => gateServer!.listen(0, "127.0.0.1", resolve));
            const gatePort = (gateServer.address() as { port: number }).port;

            // 503 service-stopping on WebSocket upgrade fails immediately with structured PlurnkClientHttpError (0 unhandledRejection!)
            stoppingMode = true;
            const stoppingWsClient = new PlurnkAcpClient({
                url: `http://127.0.0.1:${gatePort}/acp`,
                transport: "websocket",
                startupRetryBaseMs: 10,
                startupTimeoutMs: 200,
            });
            await assert.rejects(
                () => stoppingWsClient.connect(),
                (err: unknown) =>
                    err instanceof PlurnkClientHttpError
                    && err.status === 503
                    && err.problem.type.endsWith("/service-stopping"),
            );
            stoppingWsClient.close();
            stoppingMode = false;

            // HTTP 503 service-starting backs off across 2 transient startup responses and succeeds on attempt 3!
            remainingStartingFailures = 2;
            const startingHttpClient = new PlurnkAcpClient({
                url: `http://127.0.0.1:${gatePort}/acp`,
                transport: "http",
                startupRetryBaseMs: 10,
                startupTimeoutMs: 500,
            });
            const entryAfterStartup = await startingHttpClient.readEntry({
                workspace: "alpha",
                target: "workspace:///ready.json",
            });
            assert.equal(entryAfterStartup.status, 200);
            assert.equal(remainingStartingFailures, 0, "retried across both 503 service-starting responses");
            startingHttpClient.close();

            // WebSocket 503 service-starting backs off until startupTimeoutMs and then surfaces structured PlurnkClientHttpError(503)
            remainingStartingFailures = 99;
            const timedOutStartingWs = new PlurnkAcpClient({
                url: `http://127.0.0.1:${gatePort}/acp`,
                transport: "websocket",
                startupRetryBaseMs: 10,
                startupTimeoutMs: 45,
            });
            await assert.rejects(
                () => timedOutStartingWs.connect(),
                (err: unknown) =>
                    err instanceof PlurnkClientHttpError
                    && err.status === 503
                    && err.problem.type.endsWith("/service-starting"),
            );
            assert.ok(remainingStartingFailures < 99, "WebSocket startup probe backed off across 503 service-starting");
            timedOutStartingWs.close();

            // 4. Native globalThis.WebSocket pre-open 401 -> onUnauthorized token refresh against real harness!
            h.port.registerToken("valid-steward-jwt", {
                subject: "steward",
                scopes: ["openid", "acp"],
                expiresAt: Date.now() + 60_000,
            });
            h.port.registerToken("leo-actor-jwt", {
                subject: "kid-leo",
                handle: "leo",
                name: "Leo",
                scopes: ["openid", "actor:1"],
                expiresAt: Date.now() + 60_000,
            });

            let wsToken = "expired-ws-jwt";
            let wsRefreshCalls = 0;
            const refreshingWsClient = new PlurnkAcpClient({
                url: h.baseUrl,
                transport: "websocket",
                passive: true,
                getToken: () => wsToken,
                onUnauthorized: (problem) => {
                    wsRefreshCalls += 1;
                    assert.equal(Problems.fromError({ problem })?.status, 401);
                    wsToken = "valid-steward-jwt";
                    return true;
                },
            });
            const wsInit = await refreshingWsClient.connect();
            assert.equal(wsInit.protocolVersion, 2);
            assert.equal(wsRefreshCalls, 1, "native WebSocket 401 handshake triggered onUnauthorized and connected");

            // Ensure session1 is visibility: "actor" so actor:1 participant attaches isolated
            await refreshingWsClient.ensureSession({
                cwd: "/workspace/alpha",
                sessionId: "1#session1",
                visibility: "actor",
                passive: true,
            } as Parameters<PlurnkAcpClient["ensureSession"]>[0]);

            // Unrefreshable WebSocket 401 rejects with structured PlurnkClientHttpError(401)
            const unauthWsClient = new PlurnkAcpClient({
                url: h.baseUrl,
                transport: "websocket",
                token: "still-invalid-jwt",
            });
            await assert.rejects(
                () => unauthWsClient.connect(),
                (err: unknown) => err instanceof PlurnkClientHttpError && err.status === 401,
            );
            unauthWsClient.close();

            // 5. Actor-isolated `actor:1` participant receives `_plurnk_telemetry.hibernating` with `nextWakeAt: null` redacted!
            const actorHibSeen: ServiceHibernatingNotification[] = [];
            const stewardHibSeen: ServiceHibernatingNotification[] = [];
            refreshingWsClient.onHibernating((p) => {
                stewardHibSeen.push(p);
            });
            const actorClient = new PlurnkAcpClient({
                url: h.baseUrl,
                transport: "websocket",
                passive: true,
                token: "leo-actor-jwt",
                onHibernating: (p) => {
                    actorHibSeen.push(p);
                },
            });
            const isolatedActorSession = createActorSession(actorClient, {
                sessionId: "1#session1",
                cwd: "/workspace/alpha",
            });
            const isolatedStates: ActorThreadState[] = [];
            isolatedActorSession.subscribe(
                { id: "kid-leo", handle: "leo", name: "Leo" },
                {
                    onState: (s) => {
                        isolatedStates.push(s);
                    },
                },
            );
            await isolatedActorSession.open();

            h.port.emitEvent(null, "xyz.plurnk.service.hibernating", {
                idleSince: "2026-12-27T21:00:00.000Z",
                nextWakeAt: "2026-12-27T23:00:00.000Z",
            });
            await waitFor(() => actorHibSeen.length === 1 && stewardHibSeen.length === 1);
            assert.deepEqual(
                stewardHibSeen[0],
                {
                    idleSince: "2026-12-27T21:00:00.000Z",
                    nextWakeAt: "2026-12-27T23:00:00.000Z",
                },
                "global acp steward receives full nextWakeAt",
            );
            assert.deepEqual(
                actorHibSeen[0],
                {
                    idleSince: "2026-12-27T21:00:00.000Z",
                    nextWakeAt: null,
                },
                "actor-isolated participant receives hibernating telemetry with nextWakeAt redacted to null",
            );
            await waitFor(() => isolatedStates.some((s) => s.state === "hibernating"));

            isolatedActorSession.close();
            actorClient.close();
            refreshingWsClient.close();

            await new Promise((r) => setTimeout(r, 40));
            assert.equal(unhandled.length, 0, "zero unhandledRejection events across all failed and refreshed handshakes");
        } finally {
            process.off("unhandledRejection", onUnhandled);
            if (gateServer !== null) {
                await new Promise<void>((resolve) => gateServer!.close(() => resolve()));
            }
            await h.close();
        }
    });

    test("{§acp-daemon-client} {§acp-session-owner}: PlurnkAcpClient ensureSession, createActorSession, and prompt forward and preserve tools across WebSocket reconnects while isolating sibling session postures (#1890)", async () => {
        const h = await createHarness();
        try {
            const openedSockets: WebSocketLike[] = [];
            const BaseWs = createRuntimeWebSocketConstructor();
            const TrackingWs = function (
                this: unknown,
                url: string,
                protocols?: string | string[],
            ): WebSocketLike {
                const sock = new BaseWs(url, protocols);
                openedSockets.push(sock);
                return sock;
            } as unknown as NonNullable<ConstructorParameters<typeof PlurnkAcpClient>[0]["WebSocket"]>;

            const interactiveClient = new PlurnkAcpClient({
                url: h.baseUrl,
                transport: "websocket",
                WebSocket: TrackingWs,
            });
            const roomClient = new PlurnkAcpClient({
                url: h.baseUrl,
                transport: "websocket",
                WebSocket: TrackingWs,
            });
            const inlineClient = new PlurnkAcpClient({
                url: h.baseUrl,
                transport: "websocket",
            });

            // 1. Three sibling sessions in workspace 1 coexist with distinct owner postures without clobbering acp://operator
            const dm = await interactiveClient.ensureSession({
                cwd: "/workspace/alpha",
                sessionName: "dm",
                interactive: true,
            });
            const room = await roomClient.ensureSession({
                cwd: "/workspace/alpha",
                sessionName: "room",
                interactive: false,
                tools: ["request_approval"],
            });
            const inline = await inlineClient.ensureSession({
                cwd: "/workspace/alpha",
                sessionName: "inline",
                interactive: false,
            });
            assert.equal(dm.sessionId, "1#dm");
            assert.equal(room.sessionId, "1#room");
            assert.equal(inline.sessionId, "1#inline");

            const dmSession = h.port.sessions.find((s) => s.name === "dm");
            const roomSession = h.port.sessions.find((s) => s.name === "room");
            const inlineSession = h.port.sessions.find((s) => s.name === "inline");
            assert.ok(dmSession);
            assert.ok(roomSession);
            assert.ok(inlineSession);
            assert.equal(dmSession.owner, "acp://operator");
            assert.equal(roomSession.owner, "acp://operator");
            assert.equal(inlineSession.owner, "acp://operator");
            assert.deepEqual(await h.port.readSessionOwner!({ workspaceId: 1, sessionId: dmSession.id }), {
                address: "acp://operator",
                tools: ["request_approval", "question", "mcp_input_required"],
                interactive: true,
            });
            assert.deepEqual(await h.port.readSessionOwner!({ workspaceId: 1, sessionId: roomSession.id }), {
                address: "acp://operator",
                tools: ["request_approval"],
                interactive: false,
            });
            assert.deepEqual(await h.port.readSessionOwner!({ workspaceId: 1, sessionId: inlineSession.id }), {
                address: "acp://operator",
                tools: [],
                interactive: false,
            });

            // 2. Auxiliary `interactive: false` ensureSession on `1#dm` while `interactiveClient` remains bound
            //    does NOT downgrade `1#dm` out from under the live interactive peer!
            await inlineClient.ensureSession({
                cwd: "/workspace/alpha",
                sessionId: "1#dm",
                interactive: false,
            });
            assert.deepEqual(
                await h.port.readSessionOwner!({ workspaceId: 1, sessionId: dmSession.id }),
                {
                    address: "acp://operator",
                    tools: ["request_approval", "question", "mcp_input_required"],
                    interactive: true,
                },
                "active interactive control peer protects 1#dm from auxiliary interactive:false downgrade",
            );

            // 2b. When the interactive peer disconnects while `inlineClient` (`interactive: false`) remains bound,
            interactiveClient.close();
            const deadline = Date.now() + 2_000;
            while (
                (await h.port.readSessionOwner!({ workspaceId: 1, sessionId: dmSession.id })).interactive &&
                Date.now() < deadline
            ) {
                await new Promise((r) => setTimeout(r, 10));
            }
            assert.deepEqual(await h.port.readSessionOwner!({ workspaceId: 1, sessionId: dmSession.id }), {
                address: "acp://operator",
                tools: [],
                interactive: false,
            });

            // 3. Force WebSocket disconnect on `roomClient` and wake: `#reconnectTrackedSessions` preserves
            //    `interactive: false, tools: ["request_approval"]` instead of dropping `tools`!
            const roomSock = openedSockets[1];
            assert.ok(roomSock);
            let roomDisconnected = false;
            roomClient.onDisconnect(() => {
                roomDisconnected = true;
            });
            // Mutate roomSession posture temporarily to prove reconnect `session/resume` re-acquires the exact posture!
            await h.port.claimSessionOwner({
                workspaceId: 1,
                sessionId: roomSession.id,
                owner: "acp://operator",
                posture: { interactive: false, tools: [] },
            });
            roomSock.close();
            await waitFor(() => roomDisconnected);
            await roomClient.wake();
            assert.deepEqual(
                await h.port.readSessionOwner!({ workspaceId: 1, sessionId: roomSession.id }),
                { address: "acp://operator", interactive: false, tools: ["request_approval"] },
                "auto-reconnect session/resume preserves tracked tools: ['request_approval']",
            );

            // 4. Updating `interactive`/`tools` on `prompt()` updates tracked posture across subsequent reconnects too,
            //    and `createActorSession` forwards `interactive` and `tools`.
            await roomClient.prompt({
                sessionId: "1#room",
                prompt: [{ type: "text", text: "Switch room to unattended." }],
                _meta: { plurnk: { interactive: false, tools: [] } },
            });
            assert.deepEqual(await h.port.readSessionOwner!({ workspaceId: 1, sessionId: roomSession.id }), {
                address: "acp://operator",
                interactive: false,
                tools: [],
            });
            await h.port.claimSessionOwner({
                workspaceId: 1,
                sessionId: roomSession.id,
                owner: "acp://operator",
                posture: { interactive: true, tools: ["request_approval", "question", "mcp_input_required"] },
            });
            const reconnectedRoomSock = openedSockets.at(-1);
            assert.ok(reconnectedRoomSock);
            roomDisconnected = false;
            reconnectedRoomSock.close();
            await waitFor(() => roomDisconnected);
            await roomClient.wake();
            assert.deepEqual(
                await h.port.readSessionOwner!({ workspaceId: 1, sessionId: roomSession.id }),
                { address: "acp://operator", interactive: false, tools: [] },
                "prompt()-updated owner posture persists across subsequent reconnect",
            );

            const actorRoomSession = createActorSession(roomClient, {
                cwd: "/workspace/alpha",
                sessionName: "actor-room",
                create: true,
                scopes: ["entries:read"],
                visibility: "actor",
                interactive: false,
                tools: ["request_approval"],
            });
            const actorRoomId = await actorRoomSession.open();
            assert.equal(actorRoomId, "1#actor-room");
            const actorRoom = h.port.sessions.find((s) => s.name === "actor-room");
            assert.ok(actorRoom);
            assert.equal(actorRoom.owner, "acp://operator");
            assert.deepEqual(await h.port.readSessionOwner!({ workspaceId: 1, sessionId: actorRoom.id }), {
                address: "acp://operator",
                interactive: false,
                tools: ["request_approval"],
            });

            actorRoomSession.close();
            inlineClient.close();
            roomClient.close();
            interactiveClient.close();
        } finally {
            await h.close();
        }
    });
});
