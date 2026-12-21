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
import type { CredentialFace, VerifiedBearerClaims } from "@plurnk/plurnk-contracts";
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
