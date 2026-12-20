import assert from "node:assert/strict";
import test from "node:test";
import { join } from "node:path";
import { WebSocket } from "ws";
import {
    ContentBlock,
    SessionUpdate,
} from "@agentclientprotocol/sdk/experimental/v2/unstable";
import type { WebSocketConstructor } from "@agentclientprotocol/sdk/experimental/ws-client";
import { NotificationsClient } from "@plurnk/plurnk-client-kit";
import {
    Problems,
    type DaemonNotification,
    type ServiceHibernatingNotification,
} from "@plurnk/plurnk-contracts";
import {
    PlurnkAcpClient,
    type PermissionGateController,
} from "../../src/client.ts";
import { waitFor } from "../harness.ts";
import { bindListener, openTestDatabase, SERVICE } from "./_helpers.ts";

test(
    "{§acp-daemon-client} {§acp-history-window} {§acp-proposal-resolve} {§notifications}: PlurnkAcpClient and NotificationsClient coordinate ensureSession with external reference, reconnect with _plurnk_cursor delta replay and held-proposal re-hydration, and live WatchStore updates",
    { timeout: 30_000 },
    async () => {
        await import(join(SERVICE, "test/setup.ts"));
        const [{ default: Daemon }, { makeMockResponse }, { Mock }] = await Promise.all([
            import(join(SERVICE, "src/server/Daemon.ts")),
            import(join(SERVICE, "test/intg/_mock.ts")),
            import("@plurnk/plurnk-providers"),
        ]);

        const db = await openTestDatabase();
        const http = await bindListener();
        const daemon = new Daemon({
            db,
            http,
            nodeModulesPath: join(SERVICE, "node_modules"),
            provider: new Mock({
                contextWindow: 32768,
                responses: [
                    makeMockResponse('await plurnk.done({ text: "Turn 1 reply." });'),
                    makeMockResponse('await plurnk.sh({ command: "echo sdk-gate-ok" });'),
                    makeMockResponse('await plurnk.done({ text: "Turn 2 approved reply." });'),
                    makeMockResponse(
                        'await plurnk.note({ text: "internal note" }); await plurnk.done({ text: "Turn 3 missed reply." });',
                    ),
                ],
            }),
        });

        const sockets: WebSocket[] = [];
        class TrackingWs extends WebSocket {
            constructor(
                address: string | URL,
                protocols?: string | string[],
                options?: WebSocket.ClientOptions,
            ) {
                super(address, protocols, options);
                sockets.push(this);
            }
        }
        const TrackingWsCtor = TrackingWs as unknown as WebSocketConstructor;

        let watchClient: NotificationsClient | null = null;
        let acpClient: PlurnkAcpClient | null = null;
        let messagesClient: PlurnkAcpClient | null = null;

        try {
            await daemon.start();
            const origin = `http://127.0.0.1:${http.httpAddress().port}`;

            const watchEvents: DaemonNotification[] = [];
            const watchHibernating: ServiceHibernatingNotification[] = [];
            watchClient = new NotificationsClient({
                url: origin,
                passive: true,
                onNotification: (event) => {
                    watchEvents.push(event);
                },
                onHibernating: (payload) => {
                    watchHibernating.push(payload);
                },
            });
            watchClient.start();
            await waitFor(() => watchClient?.state === "connected" && watchClient.watchState.hydrated);

            const agentReplies: string[] = [];
            const agentReplyMeta: Array<{ workspaceId?: number; originMessageId?: string }> = [];
            let replayCompleteCount = 0;
            const permissionGates: PermissionGateController[] = [];
            const disconnects: Array<ServiceHibernatingNotification | null> = [];
            const acpHibernating: ServiceHibernatingNotification[] = [];

            acpClient = new PlurnkAcpClient({
                url: origin,
                transport: "websocket",
                passive: true,
                WebSocket: TrackingWsCtor,
                onSessionUpdate: ({ update }) => {
                    if (SessionUpdate.isAgentMessageChunk(update) && ContentBlock.isText(update.content)) {
                        agentReplies.push(update.content.text);
                        const meta = (update._meta as { plurnk?: { workspaceId?: number; originMessageId?: string } } | undefined)?.plurnk;
                        agentReplyMeta.push({
                            workspaceId: meta?.workspaceId,
                            originMessageId: meta?.originMessageId,
                        });
                    }
                    if (SessionUpdate.isReplayComplete(update)) {
                        replayCompleteCount += 1;
                    }
                },
                onPermissionGate: (gate) => {
                    permissionGates.push(gate);
                },
                onDisconnect: ({ hibernating }) => {
                    disconnects.push(hibernating);
                },
                onHibernating: (payload) => {
                    acpHibernating.push(payload);
                },
            });

            const created = await acpClient.ensureSession({
                cwd: "/tmp/sdk-intg-ws",
                workspaceName: "sdkws",
                sessionName: "main",
                reference: { namespace: "telegram", reference: "chat:777" },
            });
            const sessionId = created.sessionId;
            assert.equal(sessionId, "1#main");

            const reattached = await acpClient.ensureSession({
                cwd: "/tmp/sdk-intg-ws",
                reference: { namespace: "telegram", reference: "chat:777" },
            });
            assert.equal(reattached.sessionId, "1#main");

            const refBinding = await acpClient.action("session.reference.read", {
                namespace: "telegram",
                reference: "chat:777",
            });
            assert.equal(refBinding?.canonicalSessionId, "1#main");

            // Problems.fromError unwraps structured ProblemDetails from ACP JSON-RPC RequestError.data (#1669)
            let missingWsProblem = null;
            try {
                await acpClient.action("workspace.sessions", {}, { workspaceId: 9999 });
            } catch (err) {
                missingWsProblem = Problems.fromError(err);
            }
            assert.equal(missingWsProblem?.status, 404);
            assert.ok(missingWsProblem?.type.endsWith("/workspace-not-found"));

            // Turn 1: prompt with causal messageId -> reply + cursor_update + Watch session/replied
            await acpClient.prompt({
                sessionId,
                prompt: [{ type: "text", text: "Hello Turn 1" }],
                _meta: { plurnk: { messageId: "tg-msg-1" } },
            });
            await waitFor(() => agentReplies.join("").includes("Turn 1 reply."));
            assert.deepEqual(agentReplyMeta[0], { workspaceId: 1, originMessageId: "tg-msg-1" });
            await waitFor(() =>
                watchEvents.some(
                    (e) =>
                        e.event === "session/replied"
                        && e.workspaceId === 1
                        && e.data.workspaceId === 1
                        && e.data.originMessageId === "tg-msg-1",
                ),
            );
            const turn1ReplyChunkCount = agentReplies.length;

            // Turn 2: prompt pauses on 202 `sh` proposal carrying causal originMessageId
            const turn2PromptPromise = acpClient
                .prompt({
                    sessionId,
                    prompt: [{ type: "text", text: "Run gated command" }],
                    _meta: { plurnk: { messageId: "tg-msg-2" } },
                })
                .catch(() => undefined);

            await waitFor(() => permissionGates.length === 1);
            const initialGate = permissionGates[0];
            assert.equal(initialGate.originMessageId, "tg-msg-2");
            assert.equal(initialGate.proposal?.op, "sh");
            await waitFor(() => (watchClient?.watchState.proposals.size ?? 0) === 1);

            // Simulate mid-gate WebSocket drop; proposal remains durably pending in SQLite
            sockets[0]?.close();
            await waitFor(() => acpClient?.connected === false && initialGate.settled);
            assert.equal(initialGate.settledReason, "disconnected");
            assert.equal(disconnects.length, 1);

            // Next call auto-reconnects, resumes bound session from _plurnk_cursor (without re-emitting Turn 1),
            // and re-hydrates the held 202 proposal into a fresh PermissionGateController
            const storage = await acpClient.action("service.storage.status", {});
            assert.ok(storage.usedBytes > 0);
            assert.equal(acpClient.connected, true);

            await waitFor(() => replayCompleteCount === 1 && permissionGates.length === 2);
            assert.equal(
                agentReplies.length,
                turn1ReplyChunkCount,
                "_plurnk_cursor delta replay must not duplicate Turn 1 agent_message_chunk updates",
            );

            const rehydratedGate = permissionGates[1];
            assert.equal(rehydratedGate.originMessageId, "tg-msg-2");
            assert.equal(rehydratedGate.approveOnce(), true);

            await turn2PromptPromise;
            await waitFor(() => agentReplies.join("").includes("Turn 2 approved reply."));
            assert.deepEqual(agentReplyMeta[1], { workspaceId: 1, originMessageId: "tg-msg-2" });
            await waitFor(() =>
                watchEvents.some(
                    (e) =>
                        e.event === "session/replied"
                        && e.workspaceId === 1
                        && e.data.workspaceId === 1
                        && e.data.originMessageId === "tg-msg-2",
                ),
            );
            await waitFor(() => (watchClient?.watchState.proposals.size ?? 0) === 0);

            // Second client attaches with projection: "messages" + replayFrom: { type: "start" } via reference,
            // advances latestCursorId from message coordinates without cursor_update, disconnects, and delta-replays Turn 3
            const msgTexts: string[] = [];
            const msgToolCalls: string[] = [];
            const msgCursorFrames: string[] = [];
            let msgReplays = 0;
            messagesClient = new PlurnkAcpClient({
                url: origin,
                transport: "websocket",
                passive: true,
                WebSocket: TrackingWsCtor,
                onSessionUpdate: ({ update }) => {
                    if (
                        (SessionUpdate.isUserMessageChunk(update) || SessionUpdate.isAgentMessageChunk(update))
                        && ContentBlock.isText(update.content)
                    ) {
                        msgTexts.push(update.content.text);
                    }
                    if (SessionUpdate.isToolCallUpdate(update)) {
                        msgToolCalls.push(update.toolCallId);
                    }
                    if (SessionUpdate.isCursorUpdate(update)) {
                        msgCursorFrames.push(update.cursorId);
                    }
                    if (SessionUpdate.isReplayComplete(update)) {
                        msgReplays += 1;
                    }
                },
            });

            const msgSocketStartIdx = sockets.length;
            const msgEnsured = await messagesClient.ensureSession({
                cwd: "/tmp/sdk-intg-ws",
                reference: { namespace: "telegram", reference: "chat:777" },
                projection: "messages",
                replayFrom: { type: "start" },
                control: false,
            });
            assert.equal(msgEnsured.sessionId, "1#main");
            await waitFor(() => msgReplays === 1);
            assert.ok(msgTexts.join("\n").includes("Turn 1 reply."));
            assert.ok(msgTexts.join("\n").includes("Turn 2 approved reply."));
            assert.deepEqual(msgToolCalls, [], "projection: messages replay omits tool_call_update");
            assert.deepEqual(msgCursorFrames, [], "projection: messages replay omits cursor_update");
            const cursorAfterTurn2 = messagesClient.latestCursorId("1#main");
            assert.match(cursorAfterTurn2 ?? "", /^after:[1-9]\d*\/[1-9]\d*\/[1-9]\d*$/u);
            const countBeforeDrop = msgTexts.length;

            // Drop messagesClient before any live update arrives, run Turn 3 on acpClient, then reconnect messagesClient
            sockets[msgSocketStartIdx]?.close();
            await waitFor(() => messagesClient?.connected === false);

            await acpClient.prompt({
                sessionId,
                prompt: [{ type: "text", text: "Hello Turn 3" }],
            });
            await waitFor(() => agentReplies.join("").includes("Turn 3 missed reply."));

            await messagesClient.action("ping", {});
            await waitFor(() => msgReplays === 2 && msgTexts.join("\n").includes("Turn 3 missed reply."));
            const deltaTexts = msgTexts.slice(countBeforeDrop);
            assert.ok(!deltaTexts.join("\n").includes("Turn 1 reply."), "Turn 1 not duplicated on delta reconnect");
            assert.ok(
                !deltaTexts.join("\n").includes("Turn 2 approved reply."),
                "Turn 2 not duplicated on delta reconnect",
            );
            assert.deepEqual(msgToolCalls, [], "projection: messages preserved across reconnect resume");
            assert.deepEqual(msgCursorFrames, [], "projection: messages omits cursor_update on reconnect resume");
            assert.notEqual(messagesClient.latestCursorId("1#main"), cursorAfterTurn2);

            // Unqualified sessionId resume seeds canonical latestCursorId and preserves _plurnk_cursor delta replay (#1658)
            const unqualifiedTexts: string[] = [];
            let unqualifiedReplays = 0;
            const unqualSocketIdx = sockets.length;
            const unqualifiedClient = new PlurnkAcpClient({
                url: origin,
                transport: "websocket",
                WebSocket: TrackingWsCtor,
                onSessionUpdate: ({ update }) => {
                    if (
                        (SessionUpdate.isAgentMessageChunk(update) || SessionUpdate.isUserMessageChunk(update)) &&
                        ContentBlock.isText(update.content)
                    ) {
                        unqualifiedTexts.push(update.content.text);
                    }
                    if (SessionUpdate.isReplayComplete(update)) {
                        unqualifiedReplays += 1;
                    }
                },
            });
            try {
                const unqualEnsured = await unqualifiedClient.ensureSession({
                    sessionId: "main",
                    cwd: "/tmp/sdk-intg-ws",
                    projection: "messages",
                    replayFrom: { type: "start" },
                    control: false,
                });
                assert.equal(unqualEnsured.sessionId, "1#main");
                await waitFor(() => unqualifiedReplays === 1);
                const canonicalCursor = unqualifiedClient.latestCursorId("1#main");
                assert.match(canonicalCursor ?? "", /^after:[1-9]\d*\/[1-9]\d*\/[1-9]\d*$/u);
                assert.equal(unqualifiedClient.latestCursorId("main"), canonicalCursor);
                const unqualCountBeforeDrop = unqualifiedTexts.length;

                sockets[unqualSocketIdx]?.close();
                await waitFor(() => !unqualifiedClient.connected);
                await unqualifiedClient.action("ping", {});
                await waitFor(() => unqualifiedReplays === 2);
                assert.equal(
                    unqualifiedTexts.length,
                    unqualCountBeforeDrop,
                    "unqualified sessionId reconnect uses _plurnk_cursor delta replay without duplicating prior messages",
                );
            } finally {
                unqualifiedClient.close();
            }

            // Announce hibernation -> both Watch and ACP clients record hibernating payload
            daemon.announceHibernating({
                idleSince: "2026-12-03T17:20:00.000Z",
                nextWakeAt: "2026-12-03T18:20:00.000Z",
            });
            await waitFor(() => watchHibernating.length === 1 && acpHibernating.length === 1);
            assert.deepEqual(watchClient.hibernating, {
                idleSince: "2026-12-03T17:20:00.000Z",
                nextWakeAt: "2026-12-03T18:20:00.000Z",
            });
            assert.deepEqual(acpClient.hibernating, {
                idleSince: "2026-12-03T17:20:00.000Z",
                nextWakeAt: "2026-12-03T18:20:00.000Z",
            });
        } finally {
            watchClient?.close();
            messagesClient?.close();
            acpClient?.close();
            await daemon.stop();
            await http.close();
            await db.close();
        }
    },
);
