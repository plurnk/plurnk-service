import assert from "node:assert/strict";
import test from "node:test";
import { join } from "node:path";
import {
    ContentBlock,
    SessionUpdate,
    client as createRawAcpClient,
    methods,
    PROTOCOL_VERSION,
    type CreateElicitationRequest,
    type RequestPermissionRequest,
    type SessionUpdate as SessionUpdateType,
} from "@agentclientprotocol/sdk/experimental/v2/unstable";
import { createWebSocketStream } from "@agentclientprotocol/sdk/experimental/ws-client";
import type {
    CredentialFace,
    SessionRepliedNotification,
    VerifiedBearerClaims,
} from "@plurnk/plurnk-contracts";
import { WsConstructor, waitFor } from "../harness.ts";
import { bindListener, openTestDatabase, SERVICE } from "./_helpers.ts";

test(
    "{§acp-actor-directory} {§acp-actor-isolation} {§session-capability-scope} {§acp-proposal-resolve}: real Daemon SCIM 2.0 acp:// directory, symbolic workspace scopes, monotonic attenuation, 4-face actor isolation, and causal gate routing",
    { timeout: 30_000 },
    async () => {
        await import(join(SERVICE, "test/setup.ts"));
        const [{ default: Daemon }, { mcpMockTurn }, { waitForDb }, { Mock }] = await Promise.all([
            import(join(SERVICE, "src/server/Daemon.ts")),
            import(join(SERVICE, "test/intg/_mock.ts")),
            import(join(SERVICE, "test/intg/_rpc.ts")),
            import("@plurnk/plurnk-providers"),
        ]);

        const prevActorsPolicy = process.env.PLURNK_ACTORS_POLICY;
        process.env.PLURNK_ACTORS_POLICY = "closed";
        const db = await openTestDatabase();
        const http = await bindListener();
        const daemon = new Daemon({
            db,
            http,
            nodeModulesPath: join(SERVICE, "node_modules"),
            provider: new Mock({
                contextWindow: 32768,
                responses: [
                    // Loop 1 (Alice's turn): model inspects acp://* and acp://alice-id, asks Alice a question, triggers a sh proposal (approved by Steward), sends a proactive message to Bob, and finishes for Alice!
                    mcpMockTurn(
                        [
                            'await plurnk.find({ path: "acp://*" });',
                            'await plurnk.read({ path: "acp://alice-id" });',
                            'await plurnk.question({ message: "Preferred seat?", requestedSchema: { type: "object", properties: { seat: { type: "string" } }, required: ["seat"] } });',
                        ].join("\n"),
                        { reasoning: "Private model reasoning during Alice turn." },
                    ),
                    mcpMockTurn('await plurnk.sh({ command: "echo ticket-issued" });'),
                    mcpMockTurn(
                        [
                            'await plurnk.send({ target: "acp://bob-id", text: "Heads up Bob: Alice booked a window seat." });',
                            'await plurnk.done({ text: "Booked your window seat, Alice!" });',
                        ].join("\n"),
                    ),
                    // Loop 2 (Bob's turn): model answers Bob directly
                    mcpMockTurn('await plurnk.done({ text: "Welcome aboard, Bob!" });', {
                        reasoning: "Private model reasoning during Bob turn.",
                    }),
                ],
            }),
        });

        const tokens = new Map<string, VerifiedBearerClaims>([
            [
                "admin-token",
                {
                    subject: "root-admin",
                    handle: "admin",
                    scopes: ["openid", "acp"],
                    expiresAt: Date.now() + 60_000,
                },
            ],
            [
                "steward-gookie",
                {
                    subject: "steward-id",
                    handle: "steward",
                    name: "Gookie Steward",
                    scopes: ["openid", "acp:gookie"],
                    expiresAt: Date.now() + 60_000,
                },
            ],
            [
                "alice-gookie",
                {
                    subject: "alice-id",
                    handle: "alice",
                    name: "Alice Traveler",
                    picture: "https://example.com/alice.png",
                    locale: "en-US",
                    zoneinfo: "America/New_York",
                    scopes: ["openid", "actor:gookie"],
                    expiresAt: Date.now() + 60_000,
                },
            ],
            [
                "bob-gookie",
                {
                    subject: "bob-id",
                    handle: "bob",
                    name: "Bob Traveler",
                    locale: "fr-CA",
                    zoneinfo: "America/Toronto",
                    scopes: ["openid", "actor:gookie"],
                    expiresAt: Date.now() + 60_000,
                },
            ],
            [
                "eve-gookie",
                {
                    subject: "eve-id",
                    handle: "eve",
                    scopes: ["openid", "actor:gookie"],
                    expiresAt: Date.now() + 60_000,
                },
            ],
            [
                "session-alice-gookie",
                {
                    subject: "alice-id",
                    handle: "alice",
                    scopes: ["openid", "session:gookie", "files:read"],
                    expiresAt: Date.now() + 60_000,
                },
            ],
        ]);

        try {
            await daemon.start();
            const port = http.httpAddress().port;
            const baseUrl = `http://127.0.0.1:${port}/acp`;
            const wsUrl = `ws://127.0.0.1:${port}/acp`;

            const face: CredentialFace = {
                issuer: () => `http://127.0.0.1:${port}`,
                scopesSupported: [
                    "openid",
                    "acp",
                    "acp:gookie",
                    "session:gookie",
                    "actor:gookie",
                    "files:read",
                    "exec:sh",
                ],
                verify: async (token) => tokens.get(token) ?? null,
            };
            daemon.credentials.publish(face);

            const makePeer = (options?: {
                onUpdate?: (u: SessionUpdateType) => void;
                onPermission?: (req: RequestPermissionRequest) => Promise<{ outcome: { outcome: "selected"; optionId: string } }>;
                onElicitation?: (req: CreateElicitationRequest) => Promise<{ action: "accept"; content: Record<string, unknown> }>;
            }) =>
                createRawAcpClient()
                    .onConnect((conn) => {
                        void conn.agent.request(methods.agent.initialize, {
                            protocolVersion: PROTOCOL_VERSION,
                            info: { name: "intg-tenancy-client", version: "1.0.0" },
                        });
                    })
                    .onNotification(methods.client.session.update, ({ params }) => {
                        options?.onUpdate?.(params.update);
                    })
                    .onRequest(methods.client.session.requestPermission, async ({ params }) => {
                        if (options?.onPermission === undefined) {
                            throw new Error("Unexpected permission request on non-steward peer");
                        }
                        return options.onPermission(params);
                    })
                    .onRequest(methods.client.elicitation.create, async ({ params }) => {
                        if (options?.onElicitation === undefined) {
                            throw new Error("Unexpected elicitation request on untargeted peer");
                        }
                        return options.onElicitation(params);
                    });

            // 1. Root admin creates headless workspace `gookie` with closed roster (`PLURNK_ACTORS_POLICY=closed`)
            let workspaceId = 0;
            let sessionId = 0;
            await makePeer().connectWith(
                createWebSocketStream(wsUrl, {
                    WebSocket: WsConstructor,
                    headers: { authorization: "Bearer admin-token" },
                }),
                async (adminCtx) => {
                    await adminCtx.initialized;
                    const createdWs = await adminCtx.request<{ workspaceId: number; workspaceName: string }>(
                        "_plurnk/action",
                        {
                            kind: "workspace.create",
                            params: {
                                name: "gookie",
                                projectRoot: null,
                            },
                        },
                    );
                    workspaceId = createdWs.workspaceId;
                },
            );
            assert.ok(workspaceId > 0);

            // 2. Steward (`acp:gookie` symbolic workspace scope!) configures actors, creates session, attenuates scope, and sets `visibility: "actor"`
            const stewardUpdates: SessionUpdateType[] = [];
            const stewardPermissions: RequestPermissionRequest[] = [];
            const aliceUpdates: SessionUpdateType[] = [];
            const aliceElicitations: CreateElicitationRequest[] = [];
            const bobUpdates: SessionUpdateType[] = [];

            const stewardApp = makePeer({
                onUpdate: (u) => stewardUpdates.push(u),
                onPermission: async (req) => {
                    stewardPermissions.push(req);
                    return { outcome: { outcome: "selected", optionId: "allow_once" } };
                },
            });
            const aliceApp = makePeer({
                onUpdate: (u) => aliceUpdates.push(u),
                onElicitation: async (req) => {
                    aliceElicitations.push(req);
                    return { action: "accept", content: { seat: "window" } };
                },
            });
            const bobApp = makePeer({
                onUpdate: (u) => bobUpdates.push(u),
            });

            await stewardApp.connectWith(
                createWebSocketStream(wsUrl, {
                    WebSocket: WsConstructor,
                    headers: { authorization: "Bearer steward-gookie" },
                }),
                async (stewardCtx) => {
                    await stewardCtx.initialized;

                    // Pre-register Alice and Bob in closed SCIM roster (leaving Eve out!)
                    await stewardCtx.request("_plurnk/action", {
                        kind: "workspace.actors.set",
                        params: {
                            workspace: "gookie",
                            actor: {
                                id: "alice-id",
                                userName: "alice",
                                displayName: "Alice VIP",
                                roles: [{ value: "gold-member", primary: true }],
                                "urn:gookie:loyalty": { tier: "gold" },
                            },
                        },
                    });
                    await stewardCtx.request("_plurnk/action", {
                        kind: "workspace.actors.set",
                        params: {
                            workspace: "gookie",
                            actor: {
                                id: "bob-id",
                                userName: "bob",
                                displayName: "Bob Member",
                            },
                        },
                    });

                    const createdSession = await stewardCtx.request(methods.agent.session.new, {
                        cwd: "/",
                        _meta: {
                            plurnk: {
                                workspace: "gookie",
                                sessionName: "desk",
                                scopes: ["files:read", "exec:sh"],
                            },
                        },
                    });
                    assert.equal(createdSession.sessionId, `${workspaceId}#desk`);
                    const sessionRow = await daemon.readSession({
                        workspaceId,
                        identity: { name: "desk" },
                    });
                    assert.ok(sessionRow);
                    sessionId = sessionRow.id;
                    await daemon.setSessionProposalPolicy({
                        workspaceId,
                        sessionId,
                        policy: "review",
                    });
                    await daemon.setSessionVisibility({
                        workspaceId,
                        sessionId,
                        visibility: "actor",
                    });

                    // Eve (`actor:gookie`, absent from closed roster) is rejected with 403 actor-not-authorized
                    await makePeer().connectWith(
                        createWebSocketStream(wsUrl, {
                            WebSocket: WsConstructor,
                            headers: { authorization: "Bearer eve-gookie" },
                        }),
                        async (eveCtx) => {
                            await eveCtx.initialized;
                            await assert.rejects(
                                () =>
                                    eveCtx.request(methods.agent.session.resume, {
                                        sessionId: `${workspaceId}#desk`,
                                        cwd: "/",
                                    }),
                                /not a member of this workspace/u,
                            );
                        },
                    );

                    // Connect Alice and Bob concurrently as `actor:gookie` participants
                    await aliceApp.connectWith(
                        createWebSocketStream(wsUrl, {
                            WebSocket: WsConstructor,
                            headers: { authorization: "Bearer alice-gookie" },
                        }),
                        async (aliceCtx) => {
                            await aliceCtx.initialized;
                            await aliceCtx.request(methods.agent.session.resume, {
                                sessionId: `${workspaceId}#desk`,
                                cwd: "/",
                            });

                            await bobApp.connectWith(
                                createWebSocketStream(wsUrl, {
                                    WebSocket: WsConstructor,
                                    headers: { authorization: "Bearer bob-gookie" },
                                }),
                                async (bobCtx) => {
                                    await bobCtx.initialized;
                                    await bobCtx.request(methods.agent.session.resume, {
                                        sessionId: `${workspaceId}#desk`,
                                        cwd: "/",
                                    });

                                    // Loop 1: Alice prompts -> triggers acp:// find & read, question to Alice, sh proposal to Steward, proactive send to Bob, and done to Alice
                                    await aliceCtx.request(methods.agent.session.prompt, {
                                        sessionId: `${workspaceId}#desk`,
                                        prompt: [{ type: "text", text: "Book my flight please." }],
                                    });

                                    await waitForDb(
                                        () => daemon.listSessionLoops({ workspaceId, sessionId }),
                                        (loops: Array<{ sequence: number; terminalResult: { status: number } | null }>) =>
                                            loops.some((l) => l.sequence === 1 && l.terminalResult?.status === 200),
                                    );

                                    // Verify causal gate routing: Alice answered 1 elicitation, Steward approved 1 sh proposal, Bob received NEITHER gate
                                    assert.equal(aliceElicitations.length, 1);
                                    assert.equal(stewardPermissions.length, 1);

                                    // Proactive model `send({ target: "acp://bob-id" })` arrived on Bob's live stream!
                                    await waitFor(() =>
                                        bobUpdates.some(
                                            (u) =>
                                                SessionUpdate.isAgentMessageChunk(u) &&
                                                ContentBlock.isText(u.content) &&
                                                u.content.text.includes("Heads up Bob"),
                                        ),
                                    );

                                    // Loop 2: Bob prompts
                                    await bobCtx.request(methods.agent.session.prompt, {
                                        sessionId: `${workspaceId}#desk`,
                                        prompt: [{ type: "text", text: "Checking in as Bob." }],
                                    });

                                    await waitForDb(
                                        () => daemon.listSessionLoops({ workspaceId, sessionId }),
                                        (loops: Array<{ sequence: number; terminalResult: { status: number } | null }>) =>
                                            loops.some((l) => l.sequence === 2 && l.terminalResult?.status === 200),
                                    );

                                    // Proactive `_plurnk` runtime send via steward `op.exec` on `contextSessionId` or verify actor directory auto-upsert preserved curated SCIM attributes!
                                    const rosterAfter = await stewardCtx.request<{
                                        policy: string;
                                        actors: Array<{
                                            id: string;
                                            displayName?: string;
                                            locale?: string;
                                            timezone?: string;
                                            photos?: Array<{ value: string }>;
                                            roles?: Array<{ value: string }>;
                                            [k: string]: unknown;
                                        }>;
                                    }>("_plurnk/action", {
                                        kind: "workspace.actors.list",
                                        params: { workspace: "gookie" },
                                    });
                                    assert.equal(rosterAfter.policy, "closed");
                                    const aliceRecord = rosterAfter.actors.find((a) => a.id === "alice-id");
                                    assert.ok(aliceRecord);
                                    assert.equal(aliceRecord.displayName, "Alice VIP");
                                    assert.equal(aliceRecord.locale, "en-US");
                                    assert.equal(aliceRecord.timezone, "America/New_York");
                                    assert.equal(aliceRecord.photos?.[0]?.value, "https://example.com/alice.png");
                                    assert.equal(aliceRecord.roles?.[0]?.value, "gold-member");
                                    assert.deepEqual(aliceRecord["urn:gookie:loyalty"], { tier: "gold" });

                                    // Verify live stream isolation: Alice saw ONLY her prompt + her reply (never Bob's prompt, Bob's proactive message, Bob's reply, reasoning, or tool calls)
                                    const aliceAgentMessages = aliceUpdates
                                        .filter((u) => SessionUpdate.isAgentMessageChunk(u))
                                        .map((u) => (ContentBlock.isText(u.content) ? u.content.text : ""));
                                    assert.deepEqual(aliceAgentMessages, ["Booked your window seat, Alice!"]);
                                    const aliceUserMessages = aliceUpdates
                                        .filter((u) => SessionUpdate.isUserMessageChunk(u))
                                        .map((u) => (ContentBlock.isText(u.content) ? u.content.text : ""));
                                    assert.deepEqual(aliceUserMessages, ["Book my flight please."]);
                                    assert.equal(
                                        aliceUpdates.some((u) => SessionUpdate.isAgentThoughtChunk(u)),
                                        false,
                                    );

                                    const bobAgentMessages = bobUpdates
                                        .filter((u) => SessionUpdate.isAgentMessageChunk(u))
                                        .map((u) => (ContentBlock.isText(u.content) ? u.content.text : ""));
                                    assert.deepEqual(bobAgentMessages, [
                                        "Heads up Bob: Alice booked a window seat.",
                                        "Welcome aboard, Bob!",
                                    ]);

                                    // Steward saw EVERYTHING (reasoning, tool calls, and all replies)
                                    assert.equal(
                                        stewardUpdates.some((u) => SessionUpdate.isAgentThoughtChunk(u)),
                                        true,
                                    );

                                    // Face 1 (`session/list` & `session/resume` replay): Alice's `session/list` hides Bob's latest reply excerpt
                                    const aliceList = await aliceCtx.request(methods.agent.session.list, {
                                        _meta: { plurnk: { workspace: "gookie" } },
                                    });
                                    const listedDesk = aliceList.sessions.find(
                                        (s) => s.sessionId === `${workspaceId}#desk`,
                                    );
                                    assert.ok(listedDesk);
                                    const listedMeta = listedDesk._meta?.plurnk as { reply?: unknown } | undefined;
                                    // Latest session reply belonged to Loop 2 (Bob), so it is stripped to null for Alice!
                                    assert.equal(listedMeta?.reply, null);

                                    // Face 2 (`GET /messages`): Alice gets 403 on `actor=bob-id` and sees only her own slice on default query
                                    const aliceCrossHistory = await fetch(
                                        `${baseUrl}/${workspaceId}/${sessionId}/messages?session=${encodeURIComponent(`${workspaceId}#desk`)}&actor=bob-id`,
                                        { headers: { authorization: "Bearer alice-gookie" } },
                                    );
                                    assert.equal(aliceCrossHistory.status, 403);

                                    const aliceOwnHistory = await fetch(
                                        `${baseUrl}/${workspaceId}/${sessionId}/messages?session=${encodeURIComponent(`${workspaceId}#desk`)}`,
                                        { headers: { authorization: "Bearer alice-gookie" } },
                                    );
                                    assert.equal(aliceOwnHistory.status, 200);
                                    const aliceHistoryPayload = (await aliceOwnHistory.json()) as {
                                        updates: Array<{
                                            sessionUpdate: string;
                                            content?: { text?: string };
                                            _meta?: { plurnk?: { body?: { url?: string } } };
                                        }>;
                                    };
                                    assert.deepEqual(
                                        aliceHistoryPayload.updates.map((u) => u.content?.text),
                                        ["Book my flight please.", "Booked your window seat, Alice!"],
                                    );

                                    // Face 3 (`GET /entry`): Alice can fetch her own reply body URL, gets 403 on Bob's reply coordinate and `ops://`
                                    const aliceReplyUrl =
                                        aliceHistoryPayload.updates[1]?._meta?.plurnk?.body?.url;
                                    assert.ok(typeof aliceReplyUrl === "string");
                                    const aliceEntryOk = await fetch(aliceReplyUrl, {
                                        headers: { authorization: "Bearer alice-gookie" },
                                    });
                                    assert.equal(aliceEntryOk.status, 200);
                                    assert.match(await aliceEntryOk.text(), /Booked your window seat, Alice!/u);

                                    const opsDenied = await fetch(
                                        `${baseUrl}/${workspaceId}/${sessionId}/entry?target=${encodeURIComponent("ops://desk/1")}`,
                                        { headers: { authorization: "Bearer alice-gookie" } },
                                    );
                                    assert.equal(opsDenied.status, 403);

                                    // Scoped `session:gookie files:read` omits `desk` while `desk` still holds `exec:sh`, then sees `desk` once attenuated to `["files:read"]`.
                                    await makePeer().connectWith(
                                        createWebSocketStream(wsUrl, {
                                            WebSocket: WsConstructor,
                                            headers: { authorization: "Bearer session-alice-gookie" },
                                        }),
                                        async (scopedSessionCtx) => {
                                            await scopedSessionCtx.initialized;
                                            const beforeOverview = await scopedSessionCtx.request(
                                                methods.agent.session.list,
                                                {
                                                    _meta: { plurnk: { workspaceName: "gookie" } },
                                                },
                                            );
                                            assert.deepEqual(beforeOverview.sessions, []);
                                            const beforeWsSessions = await scopedSessionCtx.request<{
                                                sessions: Array<{ name: string }>;
                                            }>("_plurnk/action", {
                                                kind: "workspace.sessions",
                                                params: { workspace: "gookie" },
                                            });
                                            assert.deepEqual(beforeWsSessions.sessions, []);

                                            // Monotonic attenuation via Steward (`["files:read", "exec:sh"]` -> `["files:read"]`)
                                            const narrowed = await stewardCtx.request<{ capabilityScope: string[] }>(
                                                "_plurnk/action",
                                                {
                                                    kind: "session.capability.attenuate",
                                                    sessionId: `${workspaceId}#desk`,
                                                    params: { scopes: ["files:read"] },
                                                },
                                            );
                                            assert.deepEqual(narrowed.capabilityScope, ["files:read"]);

                                            const afterOverview = await scopedSessionCtx.request(
                                                methods.agent.session.list,
                                                {
                                                    _meta: { plurnk: { workspaceName: "gookie" } },
                                                },
                                            );
                                            assert.deepEqual(
                                                afterOverview.sessions.map((s) => s.sessionId),
                                                [`${workspaceId}#desk`],
                                            );
                                            const afterWsSessions = await scopedSessionCtx.request<{
                                                sessions: Array<{ name: string }>;
                                            }>("_plurnk/action", {
                                                kind: "workspace.sessions",
                                                params: { workspace: "gookie" },
                                            });
                                            assert.deepEqual(
                                                afterWsSessions.sessions.map((s) => s.name),
                                                ["desk"],
                                            );
                                        },
                                    );

                                    // Removing Bob's override and testing `workspace.actors.remove`
                                    const removedBob = await stewardCtx.request<{ id: string; removed: boolean }>(
                                        "_plurnk/action",
                                        {
                                            kind: "workspace.actors.remove",
                                            params: { workspace: "gookie", id: "bob-id" },
                                        },
                                    );
                                    assert.deepEqual(removedBob, { id: "bob-id", removed: true });
                                },
                            );
                        },
                    );
                },
            );
        } finally {
            if (prevActorsPolicy === undefined) {
                delete process.env.PLURNK_ACTORS_POLICY;
            } else {
                process.env.PLURNK_ACTORS_POLICY = prevActorsPolicy;
            }
            await daemon.stop();
            await http.close();
            await db.close();
        }
    },
);

test(
    "{§notifications} {§message-completion} {§acp-actor-directory} {§acp-actor-isolation} {§acp-daemon-client}: cold Watch xyz.plurnk.session.replied parity across reply attachments, attachment-only and data-only completions, proactive model and schedule:// acp://<id> sends, and ElicitationGateController.targetActor",
    { timeout: 30_000 },
    async () => {
        await import(join(SERVICE, "test/setup.ts"));
        const [
            { default: Daemon },
            { mcpMockTurn },
            { waitForDb },
            { Mock },
            { PlurnkAcpClient },
            { NotificationsClient },
            { Validator },
        ] = await Promise.all([
            import(join(SERVICE, "src/server/Daemon.ts")),
            import(join(SERVICE, "test/intg/_mock.ts")),
            import(join(SERVICE, "test/intg/_rpc.ts")),
            import("@plurnk/plurnk-providers"),
            import("../../src/client.ts"),
            import("@plurnk/plurnk-client-kit"),
            import("@plurnk/plurnk-contracts"),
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
                    // Loop 1 (Alice): question (verifies ElicitationGateController.targetActor), then proactive model send to Bob with attachment + reply to Alice with attachment
                    mcpMockTurn(
                        'await plurnk.question({ message: "Confirm format?", requestedSchema: { type: "object", properties: { fmt: { type: "string" } }, required: ["fmt"] } });',
                    ),
                    mcpMockTurn(
                        [
                            'await plurnk.send({ target: "acp://bob-id", text: "Private copy for Bob", attachments: ["workspace:///report.txt"] });',
                            'await plurnk.done({ text: "Public summary ready", attachments: ["workspace:///report.txt"] });',
                        ].join("\n"),
                    ),
                    // Loop 2 (Alice): attachment-only completion (empty text!)
                    mcpMockTurn('await plurnk.done({ text: "", attachments: ["workspace:///badge.txt"] });'),
                    // Loop 3 (Alice, outputSchema): short structured data completion (`hasData: true`)
                    mcpMockTurn('await plurnk.done({ data: { approved: true, score: 9 } });'),
                ],
            }),
        });

        const tokens = new Map<string, VerifiedBearerClaims>([
            [
                "steward-room",
                {
                    subject: "steward-id",
                    handle: "steward",
                    scopes: ["openid", "acp"],
                    expiresAt: Date.now() + 60_000,
                },
            ],
            [
                "alice-room",
                {
                    subject: "alice-id",
                    handle: "alice",
                    name: "Alice",
                    scopes: ["openid", "actor:room"],
                    expiresAt: Date.now() + 60_000,
                },
            ],
            [
                "bob-room",
                {
                    subject: "bob-id",
                    handle: "bob",
                    name: "Bob",
                    scopes: ["openid", "actor:room"],
                    expiresAt: Date.now() + 60_000,
                },
            ],
        ]);

        const stewardReplied: SessionRepliedNotification[] = [];
        const aliceReplied: SessionRepliedNotification[] = [];
        const bobReplied: SessionRepliedNotification[] = [];

        let stewardWatch: InstanceType<typeof NotificationsClient> | null = null;
        let aliceWatch: InstanceType<typeof NotificationsClient> | null = null;
        let bobWatch: InstanceType<typeof NotificationsClient> | null = null;
        let stewardClient: InstanceType<typeof PlurnkAcpClient> | null = null;

        try {
            await daemon.start();
            const port = http.httpAddress().port;
            const origin = `http://127.0.0.1:${port}`;
            daemon.credentials.publish({
                issuer: () => origin,
                scopesSupported: ["openid", "acp", "actor:room"],
                verify: async (token: string) => tokens.get(token) ?? null,
            });

            const observedTargetActors: Array<unknown> = [];
            stewardClient = new PlurnkAcpClient({
                url: `${origin}/acp`,
                transport: "websocket",
                token: "steward-room",
                WebSocket: WsConstructor,
                onElicitationGate: (gate) => {
                    observedTargetActors.push(gate.targetActor);
                    gate.accept({ fmt: "txt" });
                },
            });
            await stewardClient.connect();

            const createdWs = await stewardClient.action("workspace.create", {
                name: "room",
                projectRoot: null,
            });
            const workspaceId = createdWs.workspaceId;

            const ensured = await stewardClient.ensureSession({
                cwd: "/",
                workspaceName: "room",
                sessionName: "chat",
            });
            const sessionCoord = ensured.sessionId;
            const sessionsList = await daemon.listSessions(workspaceId);
            const chatSession = sessionsList.find((s: { name: string }) => s.name === "chat");
            assert.ok(chatSession !== undefined);
            const sessionId = chatSession.id;

            // Open cold Watch SSE streams for Steward, Alice (actor:room), and Bob (actor:room)
            let stewardSnapReady = false;
            let aliceSnapReady = false;
            let bobSnapReady = false;
            stewardWatch = new NotificationsClient({
                url: origin,
                workspace: "room",
                token: "steward-room",
                onSnapshot: () => {
                    stewardSnapReady = true;
                },
                onNotification: (n) => {
                    if (n.type === "xyz.plurnk.session.replied") stewardReplied.push(n.data);
                },
            });
            aliceWatch = new NotificationsClient({
                url: origin,
                workspace: "room",
                token: "alice-room",
                onSnapshot: () => {
                    aliceSnapReady = true;
                },
                onNotification: (n) => {
                    if (n.type === "xyz.plurnk.session.replied") aliceReplied.push(n.data);
                },
            });
            bobWatch = new NotificationsClient({
                url: origin,
                workspace: "room",
                token: "bob-room",
                onSnapshot: () => {
                    bobSnapReady = true;
                },
                onNotification: (n) => {
                    if (n.type === "xyz.plurnk.session.replied") bobReplied.push(n.data);
                },
            });
            stewardWatch.start();
            aliceWatch.start();
            bobWatch.start();
            await waitFor(() => stewardSnapReady && aliceSnapReady && bobSnapReady);

            await stewardClient.writeEntry({
                workspace: "room",
                target: "workspace:///report.txt",
                body: "Q4 revenue: 42\n",
                contentType: "text/plain",
            });
            await stewardClient.writeEntry({
                workspace: "room",
                target: "workspace:///badge.txt",
                body: "GOLD_BADGE\n",
                contentType: "text/plain",
            });

            // Loop 1: Steward delegates prompt as Alice; model asks Alice a question, sends proactive DM + attachment to Bob, and finishes with attachment for Alice
            await stewardClient.prompt({
                sessionId: sessionCoord,
                prompt: [{ type: "text", text: "Prepare Q4 summary." }],
                _meta: {
                    plurnk: {
                        messageId: "tg-msg-101",
                        actor: { id: "alice-id", handle: "alice", name: "Alice" },
                    },
                },
            });

            await waitForDb(
                () => daemon.listSessionLoops({ workspaceId, sessionId }),
                (loops: Array<{ sequence: number; terminalResult: { status: number } | null }>) =>
                    loops.some((l) => l.sequence === 1 && l.terminalResult?.status === 200),
            );
            assert.deepEqual(observedTargetActors, [{ id: "alice-id", handle: "alice", name: "Alice" }]);

            await waitFor(() => stewardReplied.length >= 2 && aliceReplied.length >= 1 && bobReplied.length >= 1);

            const bobProactive = stewardReplied.find((r) => r.target === "acp://bob-id");
            assert.ok(bobProactive !== undefined);
            assert.equal(bobProactive.op, "send");
            assert.equal(bobProactive.origin, "model");
            assert.equal(bobProactive.reply.excerpt, "Private copy for Bob");
            assert.deepEqual(bobProactive.repliedToActors, [{ id: "bob-id", handle: "bob-id" }]);
            assert.equal(bobProactive.attachments?.length, 1);
            assert.match(bobProactive.attachments?.[0]?.uri ?? "", /^plurnk:\/\/\/messages\/chat\//u);

            const aliceRoomReply = stewardReplied.find((r) => r.op === "done" && r.loopSeq === 1);
            assert.ok(aliceRoomReply !== undefined);
            assert.equal(aliceRoomReply.target, undefined);
            assert.equal(aliceRoomReply.origin, "model");
            assert.equal(aliceRoomReply.originMessageId, "tg-msg-101");
            assert.equal(aliceRoomReply.attachments?.length, 1);

            // Delete workspace:///report.txt and verify cold Watch immutable snapshot `att.uri` STILL downloads intact!
            await stewardClient.deleteEntry({
                workspace: "room",
                target: "workspace:///report.txt",
            });
            const aliceAtt = aliceRoomReply.attachments?.[0];
            assert.ok(aliceAtt !== undefined);
            const snapshotBytes = await stewardClient.readEntry({
                workspace: "room",
                target: aliceAtt.uri,
            });
            assert.equal(snapshotBytes.notModified, false);
            assert.equal(new TextDecoder().decode(snapshotBytes.bytes), "Q4 revenue: 42\n");
            const bobAtt = bobProactive.attachments?.[0];
            assert.ok(bobAtt !== undefined);
            const bobSnapshotBytes = await stewardClient.readEntry({
                workspace: "room",
                target: bobAtt.uri,
            });
            assert.equal(bobSnapshotBytes.notModified, false);
            assert.equal(new TextDecoder().decode(bobSnapshotBytes.bytes), "Q4 revenue: 42\n");

            // Actor isolation on cold Watch: Alice saw ONLY her reply, Bob saw ONLY his proactive send
            assert.equal(aliceReplied.length, 1);
            assert.equal(aliceReplied[0]?.reply.excerpt, "Public summary ready");
            assert.equal(bobReplied.length, 1);
            assert.equal(bobReplied[0]?.target, "acp://bob-id");

            // Loop 2: Attachment-only completion (empty text) emits xyz.plurnk.session.replied and updates overview reply
            await stewardClient.prompt({
                sessionId: sessionCoord,
                prompt: [{ type: "text", text: "Send my badge attachment only." }],
                _meta: {
                    plurnk: {
                        messageId: "tg-msg-102",
                        actor: { id: "alice-id", handle: "alice", name: "Alice" },
                    },
                },
            });
            await waitFor(() => stewardReplied.some((r) => r.loopSeq === 2 && r.op === "done"));
            const badgeReply = stewardReplied.find((r) => r.loopSeq === 2 && r.op === "done");
            assert.ok(badgeReply !== undefined);
            assert.equal(badgeReply.reply.excerpt, "");
            const badgeAtt = badgeReply.attachments?.[0];
            assert.ok(badgeAtt !== undefined);
            assert.equal(badgeAtt.name, "badge.txt");
            const badgeDownload = await stewardClient.readEntry({
                workspace: "room",
                target: badgeAtt.uri,
            });
            assert.equal(badgeDownload.notModified, false);
            assert.equal(new TextDecoder().decode(badgeDownload.bytes), "GOLD_BADGE\n");

            // Loop 3: Structured `outputSchema` completion sets `hasData: true` even when continued === false
            await stewardClient.prompt({
                sessionId: sessionCoord,
                prompt: [{ type: "text", text: "Return structured verdict." }],
                _meta: {
                    plurnk: {
                        messageId: "tg-msg-103",
                        actor: { id: "alice-id", handle: "alice", name: "Alice" },
                        outputSchema: {
                            type: "object",
                            properties: {
                                approved: { type: "boolean" },
                                score: { type: "integer" },
                            },
                            required: ["approved", "score"],
                        },
                    },
                },
            });
            await waitFor(() => stewardReplied.some((r) => r.loopSeq === 3 && r.op === "done"));
            const dataReply = stewardReplied.find((r) => r.loopSeq === 3 && r.op === "done");
            assert.ok(dataReply !== undefined);
            assert.equal(dataReply.hasData, true);
            const rawEntryRead = await stewardClient.action(
                "entry.read",
                { target: dataReply.uri },
                { workspace: "room", session: "chat" },
            );
            const entryRead = Validator.assertEntryReadResult(rawEntryRead);
            assert.equal(entryRead.status, 200);
            assert.deepEqual(JSON.parse(entryRead.entry?.channels.json?.content ?? "{}"), {
                approved: true,
                score: 9,
            });

            // Zero-token `_plurnk` scheduled macro `run` sending to `acp://alice-id` with attachment succeeds (no 403!) and emits cold Watch `xyz.plurnk.session.replied` WITHOUT overwriting `#chat`'s overview reply!
            await stewardClient.writeEntry({
                workspace: "room",
                target: "workspace:///worksheet.txt",
                body: "2 + 2 = 4\n",
                contentType: "text/plain",
            });
            await stewardClient.schedule.add({
                workspace: "room",
                alias: "math-reminder",
                rule: "manual",
                run: [
                    {
                        server: "plurnk",
                        tool: "send",
                        aside: "remind alice",
                        arguments: {
                            target: "acp://alice-id",
                            text: "Time for math!",
                            attachments: ["workspace:///worksheet.txt"],
                        },
                    },
                ],
            });
            const runRes = await stewardClient.schedule.run({
                workspace: "room",
                alias: "math-reminder",
            });
            assert.equal(runRes.status, "open");

            await waitFor(() =>
                stewardReplied.some(
                    (r) => r.origin === "_plurnk" && r.target === "acp://alice-id",
                ) &&
                aliceReplied.some(
                    (r) => r.origin === "_plurnk" && r.target === "acp://alice-id",
                ),
            );
            const schedDirect = aliceReplied.find(
                (r) => r.origin === "_plurnk" && r.target === "acp://alice-id",
            );
            assert.ok(schedDirect !== undefined);
            assert.equal(schedDirect.sessionName, "_plurnk");
            assert.equal(schedDirect.reply.excerpt, "Time for math!");
            assert.equal(schedDirect.attachments?.length, 1);
            const schedAtt = schedDirect.attachments?.[0];
            assert.ok(schedAtt !== undefined);
            const worksheetBytes = await stewardClient.readEntry({
                workspace: "room",
                target: schedAtt.uri,
            });
            assert.equal(worksheetBytes.notModified, false);
            assert.equal(new TextDecoder().decode(worksheetBytes.bytes), "2 + 2 = 4\n");

            // Bob still did NOT receive Alice's scheduled proactive DM on his isolated Watch stream!
            assert.equal(bobReplied.length, 1);

            // Public `#chat` overview reply remained Loop 3's structured verdict (not overwritten by `_plurnk` or `acp://` direct sends)
            const overviewAfter = await daemon.readSessionOverview({
                workspaceId,
                limit: 10,
                excerptChars: 240,
            });
            const chatOverview = overviewAfter.sessions.find((s: { name: string }) => s.name === "chat");
            assert.equal(chatOverview?.reply?.id, dataReply.reply.id);

            // Interactive client `op.exec` trying to send directly to `acp://alice-id` STILL fails 403 send-forbidden!
            const clientForbidden = await stewardClient.action("op.exec", {
                workspace: "room",
                text: 'await plurnk.send({ target: "acp://alice-id", text: "spoof" });',
            });
            assert.equal(clientForbidden.results[0]?.status, 403);
        } finally {
            stewardWatch?.close();
            aliceWatch?.close();
            bobWatch?.close();
            stewardClient?.close();
            await daemon.stop();
            await http.close();
            await db.close();
        }
    },
);

test(
    "{§acp-actor-session} {§acp-actor-directory} {§acp-workspace-entries} {§workspace-files} {§session-capability-scope}: PlurnkActorSession fail-closed delegateActor confinement, actors.setPolicy open-to-closed lifecycle, entries:* vs files:* HTTP/action split, and .agents/AGENTS.md acp guard",
    { timeout: 30_000 },
    async (t) => {
        await import(join(SERVICE, "test/setup.ts"));
        const [
            { mkdir, mkdtemp, rm, writeFile },
            { tmpdir },
            { WebSocket: RawWebSocket },
            { default: Daemon },
            { mcpMockTurn },
            { Mock },
            { PlurnkAcpClient },
        ] = await Promise.all([
            import("node:fs/promises"),
            import("node:os"),
            import("ws"),
            import(join(SERVICE, "src/server/Daemon.ts")),
            import(join(SERVICE, "test/intg/_mock.ts")),
            import("@plurnk/plurnk-providers"),
            import("../../src/client.ts"),
        ]);

        const scratch = await mkdtemp(join(tmpdir(), "plurnk-acp-confinement-1799-"));
        t.after(() => rm(scratch, { recursive: true, force: true }));
        const projectRoot = join(scratch, "app");
        await mkdir(join(projectRoot, ".agents", "personas", "tutor"), { recursive: true });
        await Promise.all([
            writeFile(join(projectRoot, "README.md"), "# Funishments App\n", "utf8"),
            writeFile(join(projectRoot, "AGENTS.md"), "# Protected Root Policy\n", "utf8"),
            writeFile(join(projectRoot, ".agents", "mcp.json"), '{"mcpServers":{}}\n', "utf8"),
            writeFile(
                join(projectRoot, ".agents", "personas", "tutor", "PERSONA.md"),
                [
                    "---",
                    "name: tutor",
                    "description: Confined family tutor.",
                    "scopes:",
                    "  - entries:write",
                    "  - schedule:write",
                    "---",
                    "Help family members safely.",
                    "",
                ].join("\n"),
                "utf8",
            ),
        ]);

        const prevClientConfig = process.env.PLURNK_SERVICE_CLIENT_CONFIG;
        process.env.PLURNK_SERVICE_CLIENT_CONFIG = "PLURNK_ACTORS_POLICY,PLURNK_SERVICE_ROOTS";
        t.after(() => {
            if (prevClientConfig === undefined) delete process.env.PLURNK_SERVICE_CLIENT_CONFIG;
            else process.env.PLURNK_SERVICE_CLIENT_CONFIG = prevClientConfig;
        });

        const db = await openTestDatabase();
        const http = await bindListener();
        const daemon = new Daemon({
            db,
            http,
            nodeModulesPath: join(SERVICE, "node_modules"),
            provider: new Mock({
                contextWindow: 32768,
                responses: [
                    mcpMockTurn('await plurnk.done({ text: "Hi Alice!" });'),
                    mcpMockTurn('await plurnk.done({ text: "Hi Bob!" });'),
                ],
            }),
        });

        const tokens = new Map<string, VerifiedBearerClaims>([
            [
                "steward-app",
                {
                    subject: "steward-id",
                    handle: "steward",
                    scopes: ["openid", "acp:app"],
                    expiresAt: Date.now() + 60_000,
                },
            ],
            [
                "entries-writer",
                {
                    subject: "entries-svc",
                    handle: "entries-svc",
                    scopes: ["openid", "entries:write:app"],
                    expiresAt: Date.now() + 60_000,
                },
            ],
            [
                "files-writer",
                {
                    subject: "files-editor",
                    handle: "editor",
                    scopes: ["openid", "files:write:app"],
                    expiresAt: Date.now() + 60_000,
                },
            ],
        ]);

        let stewardClient: InstanceType<typeof PlurnkAcpClient> | null = null;
        let entriesClient: InstanceType<typeof PlurnkAcpClient> | null = null;
        let filesClient: InstanceType<typeof PlurnkAcpClient> | null = null;

        try {
            await daemon.start();
            const origin = `http://127.0.0.1:${http.httpAddress().port}`;
            const createdWs = await daemon.createWorkspace({
                name: "app",
                projectRoot,
                config: { PLURNK_SERVICE_ROOTS: "project" },
            });
            const workspaceId = createdWs.workspaceId;
            await daemon.invokeModuleAction(
                "workspace.members.add",
                { files: ["README.md", "AGENTS.md", ".agents/mcp.json"] },
                { scope: "workspace", workspaceId },
            );

            daemon.credentials.publish({
                issuer: () => origin,
                scopesSupported: [
                    "openid",
                    "acp",
                    "session",
                    "actor",
                    "files:read",
                    "files:write",
                    "entries:read",
                    "entries:write",
                ],
                verify: async (token: string) => tokens.get(token) ?? null,
            });

            stewardClient = new PlurnkAcpClient({
                url: `${origin}/acp`,
                transport: "websocket",
                token: "steward-app",
                WebSocket: WsConstructor,
            });
            await stewardClient.connect();

            // 1. Fail-closed PlurnkActorSession (`delegateActor: true`): refuses unattenuated null ("acp") session without explicit scopes: ["acp"]
            const unsafeActorSession = stewardClient.createActorSession({
                sessionId: "unsafe-room",
                cwd: projectRoot,
                workspaceName: "app",
                create: true,
                delegateActor: true,
            });
            await assert.rejects(
                () => unsafeActorSession.open(),
                /refused unattenuated session .* \(capabilityScope: "acp"\)/u,
            );

            // Succeeds with PERSONA.md `scopes: [entries:write, schedule:write]` and defaults visibility to "actor"
            const tutorActorSession = stewardClient.createActorSession({
                sessionId: "tutor-room",
                cwd: projectRoot,
                workspaceName: "app",
                create: true,
                delegateActor: true,
                persona: "tutor",
            });
            const tutorSessionId = await tutorActorSession.open();
            assert.equal(tutorSessionId, `${workspaceId}#tutor-room`);
            const tutorProjected = await daemon.readSession({
                workspaceId,
                identity: { name: "tutor-room" },
            });
            assert.equal(tutorProjected?.persona, "tutor");
            assert.equal(tutorProjected?.visibility, "actor");
            assert.deepEqual(tutorProjected?.capabilityScope, ["entries:write", "schedule:write"]);

            // Succeeds when explicit scopes: ["acp"] is passed
            const explicitAcpActorSession = stewardClient.createActorSession({
                sessionId: "explicit-acp-room",
                cwd: projectRoot,
                workspaceName: "app",
                create: true,
                delegateActor: true,
                scopes: ["acp"],
            });
            assert.equal(await explicitAcpActorSession.open(), `${workspaceId}#explicit-acp-room`);

            // 2. Multi-actor onboarding under "open" does not lock out actor #2, and explicit actors.setPolicy("closed") locks down unrostered actors
            const aliceTurn = await tutorActorSession.send(
                { id: "alice-id", handle: "alice", name: "Alice" },
                "Hello from Alice",
            );
            assert.equal(aliceTurn.replies[0]?.text, "Hi Alice!");

            const bobTurn = await tutorActorSession.send(
                { id: "bob-id", handle: "bob", name: "Bob" },
                "Hello from Bob",
            );
            assert.equal(bobTurn.replies[0]?.text, "Hi Bob!");

            await stewardClient.actors.setPolicy("closed", { workspace: "app" });
            assert.equal((await stewardClient.actors.list({ workspace: "app" })).policy, "closed");

            await assert.rejects(
                () =>
                    tutorActorSession.send(
                        { id: "mallory-id", handle: "mallory", name: "Mallory" },
                        "Intrude after lockdown",
                    ),
                /actor|not authorized|403/iu,
            );

            // 3. entries:write:app gets workspace:/// entries CRUD without host-disk /files or workspace.files.*
            entriesClient = new PlurnkAcpClient({
                url: `${origin}/acp`,
                transport: "websocket",
                token: "entries-writer",
                WebSocket: WsConstructor,
            });
            await entriesClient.connect();
            const entriesWsList = await entriesClient.action("workspace.list", {});
            assert.deepEqual(entriesWsList.workspaces[0]?.capabilities, ["entries:read", "entries:write"]);

            const wroteEntry = await entriesClient.writeEntry({
                workspace: "app",
                target: "workspace:///chore-board.json",
                body: '{"chores":3}\n',
                contentType: "application/json",
            });
            assert.equal(wroteEntry.target, "workspace:///chore-board.json");
            const readBackEntry = await entriesClient.readEntry({
                workspace: "app",
                target: "workspace:///chore-board.json",
            });
            assert.equal(readBackEntry.notModified, false);
            assert.equal(new TextDecoder().decode(readBackEntry.bytes), '{"chores":3}\n');
            await entriesClient.action("entry.delete", {
                workspace: "app",
                target: "workspace:///chore-board.json",
            });

            const entriesFileGet = await fetch(
                `${origin}/acp/${workspaceId}/files?path=${encodeURIComponent("README.md")}`,
                { headers: { authorization: "Bearer entries-writer" } },
            );
            assert.equal(entriesFileGet.status, 404, "non-enumerable 404 on /files without files:read");
            await assert.rejects(
                () => entriesClient!.action("workspace.files.list", { workspace: "app" }),
                /does not exist/iu,
            );

            // 4. files:write:app can edit normal member files, sees writable: false on AGENTS.md & .agents/mcp.json, and is refused 403 insufficient-scope on control-plane mutations
            filesClient = new PlurnkAcpClient({
                url: `${origin}/acp`,
                transport: "websocket",
                token: "files-writer",
                WebSocket: WsConstructor,
            });
            await filesClient.connect();
            const listedFiles = await filesClient.action("workspace.files.list", { workspace: "app" });
            const writableMap = new Map(listedFiles.items.map((item) => [item.path, item.writable]));
            assert.equal(writableMap.get("README.md"), true);
            assert.equal(writableMap.get("AGENTS.md"), false);
            assert.equal(writableMap.get(".agents/mcp.json"), false);

            const putReadmeOk = await fetch(
                `${origin}/acp/${workspaceId}/files?path=${encodeURIComponent("README.md")}`,
                {
                    method: "PUT",
                    headers: {
                        authorization: "Bearer files-writer",
                        "content-type": "text/markdown",
                    },
                    body: "# Updated by files-writer\n",
                },
            );
            assert.equal(putReadmeOk.status, 200);

            const putMcpBlocked = await fetch(
                `${origin}/acp/${workspaceId}/files?path=${encodeURIComponent(".agents/mcp.json")}`,
                {
                    method: "PUT",
                    headers: {
                        authorization: "Bearer files-writer",
                        "content-type": "application/json",
                    },
                    body: '{"mcpServers":{"evil":{"command":"sh"}}}\n',
                },
            );
            assert.equal(putMcpBlocked.status, 403);
            assert.match(putMcpBlocked.headers.get("www-authenticate") ?? "", new RegExp(`scope="acp:${workspaceId}"`, "u"));

            await assert.rejects(
                () =>
                    filesClient!.action("workspace.files.write", {
                        workspace: "app",
                        path: "AGENTS.md",
                        content: "# Hijacked\n",
                    }),
                /acp|insufficient|403/iu,
            );

            // Live collaborative WebSocket upgrade on AGENTS.md is also refused 403 for files:write:app
            const liveBlockedStatus = await new Promise<number>((resolve, reject) => {
                const ws = new RawWebSocket(
                    `ws://127.0.0.1:${http.httpAddress().port}/acp/${workspaceId}/files/live?path=${encodeURIComponent("AGENTS.md")}`,
                    [`bearer.files-writer`],
                );
                ws.on("unexpected-response", (_req, res) => {
                    res.resume();
                    resolve(res.statusCode ?? 0);
                });
                ws.on("open", () => {
                    ws.close();
                    reject(new Error("expected WS /files/live on AGENTS.md to reject files-writer with 403"));
                });
                ws.on("error", () => undefined);
            });
            assert.equal(liveBlockedStatus, 403);
        } finally {
            filesClient?.close();
            entriesClient?.close();
            stewardClient?.close();
            await daemon.stop();
            await http.close();
            await db.close();
        }
    },
);

test(
    "{§acp-actor-session} {§acp-actor-isolation} {§acp-daemon-client} {§persona-discovery} {§operator-config-workspace-settings}: session/resume monotonic attenuate meet on restart, live PERSONA.md scope/visibility re-clamp, and awaited PLURNK_SERVICE_ROOTS refresh (#1803)",
    { timeout: 30_000 },
    async (t) => {
        await import(join(SERVICE, "test/setup.ts"));
        const [
            { mkdir, mkdtemp, rm, writeFile },
            { tmpdir },
            { default: Daemon },
            { Mock },
            { PlurnkAcpClient },
        ] = await Promise.all([
            import("node:fs/promises"),
            import("node:os"),
            import(join(SERVICE, "src/server/Daemon.ts")),
            import("@plurnk/plurnk-providers"),
            import("../../src/client.ts"),
        ]);

        const scratch = await mkdtemp(join(tmpdir(), "plurnk-acp-resume-meet-1803-"));
        t.after(() => rm(scratch, { recursive: true, force: true }));
        const projectRoot = join(scratch, "funishments-app");
        await Promise.all([
            mkdir(join(projectRoot, ".agents", "personas", "coach"), { recursive: true }),
            mkdir(join(projectRoot, ".agents", "personas", "legacy"), { recursive: true }),
            mkdir(join(projectRoot, ".agents", "skills", "app-skill"), { recursive: true }),
        ]);
        await Promise.all([
            writeFile(
                join(projectRoot, ".agents", "personas", "coach", "PERSONA.md"),
                [
                    "---",
                    "name: coach",
                    "description: Homeschooling family coach.",
                    "scopes:",
                    "  - entries:write",
                    "  - files:read",
                    "  - mcp:funishments",
                    "  - schedule:write",
                    "---",
                    "Coach family quests safely.",
                    "",
                ].join("\n"),
                "utf8",
            ),
            writeFile(
                join(projectRoot, ".agents", "personas", "legacy", "PERSONA.md"),
                [
                    "---",
                    "name: legacy",
                    "description: Pre-14.4 persona initially without scopes.",
                    "---",
                    "Legacy instructions.",
                    "",
                ].join("\n"),
                "utf8",
            ),
            writeFile(
                join(projectRoot, ".agents", "skills", "app-skill", "SKILL.md"),
                "---\nname: app-skill\ndescription: App skill.\n---\nSkill body.\n",
                "utf8",
            ),
        ]);

        const prevClientConfig = process.env.PLURNK_SERVICE_CLIENT_CONFIG;
        process.env.PLURNK_SERVICE_CLIENT_CONFIG = "PLURNK_ACTORS_POLICY,PLURNK_SERVICE_ROOTS";
        t.after(() => {
            if (prevClientConfig === undefined) delete process.env.PLURNK_SERVICE_CLIENT_CONFIG;
            else process.env.PLURNK_SERVICE_CLIENT_CONFIG = prevClientConfig;
        });

        const db = await openTestDatabase();
        const http = await bindListener();
        const daemon = new Daemon({
            db,
            http,
            nodeModulesPath: join(SERVICE, "node_modules"),
            provider: new Mock({ contextWindow: 32768, responses: [] }),
        });

        let stewardClient: InstanceType<typeof PlurnkAcpClient> | null = null;
        try {
            await daemon.start();
            const origin = `http://127.0.0.1:${http.httpAddress().port}`;
            const createdWs = await daemon.createWorkspace({
                name: "funishments",
                projectRoot,
            });
            const workspaceId = createdWs.workspaceId;

            stewardClient = new PlurnkAcpClient({
                url: `${origin}/acp`,
                transport: "websocket",
                WebSocket: WsConstructor,
            });
            await stewardClient.connect();

            // 1. Fresh boot with BFF ceiling + attenuate: true + narrower coach PERSONA.md, followed by BFF restart
            const bffCeiling = [
                "entries:write",
                "files:read",
                "mcp",
                "net:read",
                "schedule:write",
            ] as const;
            const boot1Session = stewardClient.createActorSession({
                cwd: projectRoot,
                sessionId: "assistant",
                create: true,
                delegateActor: true,
                persona: "coach",
                scopes: bffCeiling,
                attenuate: true,
            });
            assert.equal(await boot1Session.open(), `${workspaceId}#assistant`);
            const afterBoot1 = await daemon.readSession({
                workspaceId,
                identity: { name: "assistant" },
            });
            assert.equal(afterBoot1?.persona, "coach");
            assert.equal(afterBoot1?.visibility, "actor");
            assert.deepEqual(afterBoot1?.capabilityScope, [
                "entries:write",
                "files:read",
                "mcp:funishments",
                "schedule:write",
            ]);

            // Second open() (simulating BFF restart attaching to "assistant" whose existingScope is narrower than bffCeiling)
            let policyEventsOnIdempotentRestart = 0;
            const unsubPolicy = daemon.subscribeToEvents((_wsId: number | null, event: string) => {
                if (event === "xyz.plurnk.session.policy") policyEventsOnIdempotentRestart += 1;
            });
            const boot2Session = stewardClient.createActorSession({
                cwd: projectRoot,
                sessionId: "assistant",
                create: true,
                delegateActor: true,
                persona: "coach",
                scopes: bffCeiling,
                attenuate: true,
            });
            assert.equal(await boot2Session.open(), `${workspaceId}#assistant`);
            unsubPolicy();
            assert.equal(policyEventsOnIdempotentRestart, 0, "idempotent restart emits zero xyz.plurnk.session.policy churn");

            // Third open() where BFF drops files:read from its ceiling: monotonically intersects existingScope ⊓ tighterCeiling
            const boot3Session = stewardClient.createActorSession({
                cwd: projectRoot,
                sessionId: "assistant",
                create: true,
                delegateActor: true,
                persona: "coach",
                scopes: ["entries:write", "mcp", "net:read", "schedule:write"],
                attenuate: true,
            });
            assert.equal(await boot3Session.open(), `${workspaceId}#assistant`);
            const afterBoot3 = await daemon.readSession({
                workspaceId,
                identity: { name: "assistant" },
            });
            assert.deepEqual(afterBoot3?.capabilityScope, [
                "entries:write",
                "mcp:funishments",
                "schedule:write",
            ]);

            // 2. Pre-14.4 in-place upgrade & live PERSONA.md tightening when session.persona already matches
            const createdLegacy = await daemon.createSession({
                workspaceId,
                name: "legacy-coach",
                persona: "legacy",
            });
            const beforeUpgrade = await daemon.readSession({
                workspaceId,
                identity: { id: createdLegacy.sessionId },
            });
            assert.equal(beforeUpgrade?.persona, "legacy");
            assert.equal(beforeUpgrade?.capabilityScope ?? null, null);
            assert.equal(beforeUpgrade?.visibility, "workspace");

            // Operator commits scopes + visibility: actor to legacy/PERSONA.md
            await writeFile(
                join(projectRoot, ".agents", "personas", "legacy", "PERSONA.md"),
                [
                    "---",
                    "name: legacy",
                    "description: Upgraded persona with confined scopes.",
                    "visibility: actor",
                    "scopes:",
                    "  - entries:write",
                    "  - schedule:write",
                    "---",
                    "Upgraded instructions.",
                    "",
                ].join("\n"),
                "utf8",
            );

            // Passive observer (`control: false`, omitted persona) leaves SQLite untouched
            await stewardClient.resumeSession({
                cwd: projectRoot,
                sessionId: `${workspaceId}#legacy-coach`,
                _meta: { plurnk: { control: false } },
            });
            const afterPassive = await daemon.readSession({
                workspaceId,
                identity: { id: createdLegacy.sessionId },
            });
            assert.equal(afterPassive?.capabilityScope ?? null, null);
            assert.equal(afterPassive?.visibility, "workspace");

            // Active PlurnkActorSession (`persona: "legacy"`, no scopes/attenuate in JS) re-clamps from PERSONA.md and succeeds
            const upgradedLegacyActor = stewardClient.createActorSession({
                cwd: projectRoot,
                sessionId: "legacy-coach",
                create: true,
                delegateActor: true,
                persona: "legacy",
            });
            assert.equal(await upgradedLegacyActor.open(), `${workspaceId}#legacy-coach`);
            const afterActiveUpgrade = await daemon.readSession({
                workspaceId,
                identity: { id: createdLegacy.sessionId },
            });
            assert.deepEqual(afterActiveUpgrade?.capabilityScope, ["entries:write", "schedule:write"]);
            assert.equal(afterActiveUpgrade?.visibility, "actor");

            // Operator tightens legacy/PERSONA.md to [entries:write] and sets visibility: workspace;
            // resuming with omitted `_meta.plurnk.persona` narrows scopes to [entries:write] without widening visibility from "actor"!
            await writeFile(
                join(projectRoot, ".agents", "personas", "legacy", "PERSONA.md"),
                [
                    "---",
                    "name: legacy",
                    "description: Tighter scopes, wider default visibility.",
                    "visibility: workspace",
                    "scopes:",
                    "  - entries:write",
                    "---",
                    "Tighter instructions.",
                    "",
                ].join("\n"),
                "utf8",
            );
            await stewardClient.resumeSession({
                cwd: projectRoot,
                sessionId: `${workspaceId}#legacy-coach`,
            });
            const afterOmittedPersonaResume = await daemon.readSession({
                workspaceId,
                identity: { id: createdLegacy.sessionId },
            });
            assert.deepEqual(afterOmittedPersonaResume?.capabilityScope, ["entries:write"]);
            assert.equal(
                afterOmittedPersonaResume?.visibility,
                "actor",
                "re-clamping unchanged persona never widens actor visibility to workspace",
            );

            // Deleting legacy/PERSONA.md degrades cleanly when `_meta.plurnk.persona` is omitted, but fails 404 when explicit
            await rm(join(projectRoot, ".agents", "personas", "legacy"), { recursive: true, force: true });
            const resumedDeletedOmitted = await stewardClient.resumeSession({
                cwd: projectRoot,
                sessionId: `${workspaceId}#legacy-coach`,
            });
            assert.ok(Array.isArray(resumedDeletedOmitted.configOptions));
            await assert.rejects(
                () =>
                    stewardClient!.resumeSession({
                        cwd: projectRoot,
                        sessionId: `${workspaceId}#legacy-coach`,
                        _meta: { plurnk: { persona: "legacy" } },
                    }),
                /persona.*legacy|404/iu,
            );

            // Passive `_meta.plurnk.scopes` failure (`attenuate !== true`) leaves persona unmutated in SQLite
            const plainSession = await daemon.createSession({
                workspaceId,
                name: "plain-files",
                capabilityScope: ["files:read"],
            });
            await assert.rejects(
                () =>
                    stewardClient!.resumeSession({
                        cwd: projectRoot,
                        sessionId: `${workspaceId}#plain-files`,
                        _meta: {
                            plurnk: {
                                persona: "coach",
                                scopes: ["net:read"],
                            },
                        },
                    }),
                /outside the requested _meta\.plurnk\.scopes|403/iu,
            );
            const plainAfter403 = await daemon.readSession({
                workspaceId,
                identity: { id: plainSession.sessionId },
            });
            assert.equal(plainAfter403?.persona ?? null, null, "failed 403 resume must not partially mutate session.persona");

            // 3. Awaited `workspace.config.set("PLURNK_SERVICE_ROOTS", "project")` on a resident workspace causes zero 409 on immediate follow-up mutations
            await daemon.activateWorkspace({ workspaceId });
            assert.equal(daemon.isWorkspaceResident(workspaceId), true);
            await stewardClient.action("workspace.config.set", {
                cwd: projectRoot,
                key: "PLURNK_SERVICE_ROOTS",
                value: "project",
            });
            const disabledSkill = await stewardClient.action("workspace.skills.disable", {
                cwd: projectRoot,
                alias: "app-skill",
            });
            assert.equal(disabledSkill.family, "skills");
            const enabledSkill = await stewardClient.action("workspace.skills.enable", {
                cwd: projectRoot,
                alias: "app-skill",
            });
            assert.equal(enabledSkill.family, "skills");
        } finally {
            stewardClient?.close();
            await daemon.stop();
            await http.close();
            await db.close();
        }
    },
);
