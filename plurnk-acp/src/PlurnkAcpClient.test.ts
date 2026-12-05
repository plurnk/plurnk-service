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
    classifyPreFlightDisconnect,
    normalizeAcpUrl,
    toAcpWebSocketUrl,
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
});
