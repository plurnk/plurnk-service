import assert from "node:assert/strict";
import { describe, test } from "node:test";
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
import { createHttpStream } from "@agentclientprotocol/sdk/experimental/http-client";
import { createWebSocketStream } from "@agentclientprotocol/sdk/experimental/ws-client";
import type { ClientInteractionProjection, ProposalProjection } from "@plurnk/plurnk-contracts";
import { PlurnkParser, parsePath } from "@plurnk/plurnk-parser";
import type { SchemeCtx } from "@plurnk/plurnk-schemes";
import AcpActorScheme from "./AcpActorScheme.ts";
import { ActorDirectory } from "./actors.ts";
import { PlurnkAcpClient, PlurnkClientHttpError } from "./client.ts";
import { isResponseMessage } from "./log-entry-projection.ts";
import SessionTranslator from "./SessionTranslator.ts";
import { WsConstructor, createAcpClient, createHarness, makeLogEntry, waitFor } from "../test/harness.ts";

const makeSchemeCtx = (
    workspaceId: number,
    writer: "model" | "client" | "_plurnk",
    authority = "",
): {
    readonly ctx: SchemeCtx;
    readonly entriesStore: Map<string, { content: string; mimetype: string }>;
} => {
    const entriesStore = new Map<string, { content: string; mimetype: string }>();
    const ctx: SchemeCtx = {
        workspaceId,
        sessionId: 1,
        loopId: 1,
        turnId: 1,
        writer,
        signal: undefined,
        entries: {
            operations: {
                editBatch: async () => ({ status: 501, entryId: null, channel: null, receipt: null }),
                find: async () => ({
                    status: 200,
                    content: "[]",
                    mimetype: "application/json",
                    results: [],
                    itemsWeightTotal: 0,
                    returnedItemsWeightTotal: 0,
                    matchingPathCount: 0,
                    matchLocationCount: 0,
                }),
                send: async () => ({ status: 501 }),
            },
            address: async (pathname) => `acp://${authority}${pathname}`,
            read: async (pathname) => {
                const stored = entriesStore.get(`${authority}:${pathname}`);
                if (stored === undefined) return { status: 404, entry: null };
                return {
                    status: 200,
                    entry: {
                        channels: {
                            body: {
                                content: stored.content,
                                mimetype: stored.mimetype,
                                state: "static",
                            },
                        },
                    },
                };
            },
            write: async (pathname, entry) => {
                const body = entry.channels.body;
                if (body !== undefined) {
                    entriesStore.set(`${authority}:${pathname}`, {
                        content: body.content,
                        mimetype: body.mimetype,
                    });
                }
                return { status: 200, created: true, entryId: 1 };
            },
            delete: async (pathname) => {
                entriesStore.delete(`${authority}:${pathname}`);
                return { status: 200 };
            },
        },
        channels: {
            append: async () => ({ status: 200 }),
            replace: async () => ({ status: 200 }),
            setState: async () => ({ status: 200 }),
        },
        notify: {
            streamEvent: () => {},
        },
        projection: {
            readable: async () => null,
            binary: async () => ({ bytes: new Uint8Array(), readable: null, projectionIdentity: "raw" }),
            identity: async (m) => m,
            isBinary: async () => false,
            parseIssues: async () => undefined,
        },
        interactions: {
            request: async () => ({ action: "cancel" }),
        },
        subscriptions: {
            open: async () => {
                throw new Error("unused");
            },
        },
        resources: {
            capture: async (targets) => ({
                attachments: targets.map((t, idx) => ({
                    name: `att-${idx}.txt`,
                    mediaType: "text/plain",
                    bytes: new TextEncoder().encode(`content:${t}`),
                    contentHash: `hash-${idx}`,
                    target: t,
                })),
            }),
        },
        messages: {
            prepare: async () => ({ status: 200 }),
            reply: async () => ({ status: 200, repliedTo: ["message://session1/alice_00"] }),
        },
    };
    return { ctx, entriesStore };
};

describe("{§acp-actor-directory} {§acp-actor-isolation} plurnk-acp tenancy, SCIM actors, and causal isolation", () => {
    test("{§acp-actor-directory}: ActorDirectory + AcpActorScheme CRUD, PLURNK_ACTORS seeding, closed/deactivated admission, zero-churn OIDC auto-upsert, find/read/send, and proactive _plurnk projection (#694)", async () => {
        const dir = new ActorDirectory({
            PLURNK_ACTORS: JSON.stringify([
                {
                    id: "alice",
                    userName: "alice",
                    displayName: "Alice Seeded",
                    timezone: "America/New_York",
                    "urn:example:team": { role: "staff" },
                },
            ]),
        });

        const initial = await dir.listActors(1);
        assert.equal(initial.policy, "closed");
        assert.equal(initial.actors.length, 1);
        assert.equal(initial.actors[0]?.id, "alice");

        // Closed roster rejects unknown non-steward actor and admits seeded actor
        await assert.rejects(
            () =>
                dir.assertActorRosterAdmitted({
                    workspaceId: 1,
                    actorId: "intruder",
                    isFullWorkspaceAuthority: false,
                }),
            /Actor 'intruder' is not a member of this workspace/u,
        );
        await dir.assertActorRosterAdmitted({
            workspaceId: 1,
            actorId: "alice",
            isFullWorkspaceAuthority: false,
        });

        // Operator curates roles & displayName; OIDC auto-upsert updates picture/locale/zoneinfo without clobbering curated fields
        await dir.setActor(1, {
            id: "alice",
            userName: "alice",
            displayName: "Alice Curated",
            roles: [{ value: "maintainer", primary: true }],
            "urn:example:team": { role: "principal" },
        });
        const firstUpsert = await dir.autoUpsertActorClaims(1, {
            id: "alice",
            handle: "alice_idp",
            name: "Alice From IdP",
            picture: "https://example.com/alice.png",
            locale: "en-US",
            zoneinfo: "Europe/London",
        });
        assert.ok(firstUpsert);
        assert.equal(firstUpsert.displayName, "Alice Curated");
        assert.equal(firstUpsert.userName, "alice");
        assert.equal(firstUpsert.locale, "en-US");
        assert.equal(firstUpsert.timezone, "Europe/London");
        assert.equal(firstUpsert.photos?.[0]?.value, "https://example.com/alice.png");
        assert.equal(firstUpsert.roles?.[0]?.value, "maintainer");
        assert.deepEqual(firstUpsert["urn:example:team"], { role: "principal" });

        const firstModified = firstUpsert.meta?.lastModified;
        const secondUpsert = await dir.autoUpsertActorClaims(1, {
            id: "alice",
            handle: "alice_idp",
            name: "Alice From IdP",
            picture: "https://example.com/alice.png",
            locale: "en-US",
            zoneinfo: "Europe/London",
        });
        assert.equal(secondUpsert?.meta?.lastModified, firstModified);

        // AcpActorScheme: read, immutable write refusal, find (glob + regex + jsonpath), and proactive send
        const scheme = new AcpActorScheme(dir);
        const parsedWriteTarget = parsePath("acp://alice");
        assert.ok(parsedWriteTarget !== null);
        const { ctx: modelCtx, entriesStore } = makeSchemeCtx(1, "model", "alice");
        const writeRefusal = await scheme.resolveEntryAddress(parsedWriteTarget, modelCtx, "write");
        assert.ok(writeRefusal !== null && "status" in writeRefusal);
        assert.equal(writeRefusal.status, 405);

        const prepOk = await scheme.prepareRepresentation(
            {
                target: parsedWriteTarget,
                headers: null,
                authority: "alice",
                pathname: "",
            },
            modelCtx,
        );
        assert.equal(prepOk.status, 200);
        const storedJson = JSON.parse(entriesStore.get("alice:")?.content ?? "{}") as { id?: string; displayName?: string };
        assert.equal(storedJson.id, "alice");
        assert.equal(storedJson.displayName, "Alice Curated");

        const findAllStmt = PlurnkParser.parseStatements('await plurnk.find({ path: "acp://*" });').items[0];
        assert.ok(findAllStmt?.kind === "statement" && findAllStmt.statement.op === "find");
        const findAllRes = await scheme.find(findAllStmt.statement, modelCtx);
        assert.equal(findAllRes.status, 200);
        assert.equal(findAllRes.matchingPathCount, 1);

        const findJsonPathStmt = PlurnkParser.parseStatements(
            'await plurnk.find({ path: "acp://*", pattern: "$.roles[0].value" });',
        ).items[0];
        assert.ok(findJsonPathStmt?.kind === "statement" && findJsonPathStmt.statement.op === "find");
        const findJsonPathRes = await scheme.find(findJsonPathStmt.statement, modelCtx);
        assert.equal(findJsonPathRes.status, 200);
        assert.equal(findJsonPathRes.matchingPathCount, 1);

        // Client writer cannot send directly to acp://<id>
        const sendStmt = PlurnkParser.parseStatements(
            'await plurnk.send({ target: "acp://alice", text: "Reminder: standup in 5m!" });',
        ).items[0];
        assert.ok(sendStmt?.kind === "statement" && sendStmt.statement.op === "send");
        const { ctx: clientCtx } = makeSchemeCtx(1, "client", "alice");
        const clientSendRes = await scheme.send(sendStmt.statement, clientCtx);
        assert.equal(clientSendRes.status, 403);

        // Proactive _plurnk writer send succeeds and projects as agent_message_chunk
        const { ctx: runtimeCtx } = makeSchemeCtx(1, "_plurnk", "alice");
        const runtimeSendRes = await scheme.send(sendStmt.statement, runtimeCtx);
        assert.equal(runtimeSendRes.status, 200);
        assert.deepEqual(runtimeSendRes.repliedTo, ["acp://alice"]);

        const proactiveRow = makeLogEntry({
            id: 42,
            sessionId: 1,
            origin: "_plurnk",
            op: "send",
            scheme: "acp",
            hostname: "alice",
            pathname: "",
            tx: { body: { raw: "Reminder: standup in 5m!", json: null } },
            rx: runtimeSendRes,
            repliedToSources: ["acp://alice"],
            repliedToActors: [{ id: "alice", handle: "alice", name: "Alice Curated" }],
        });
        assert.equal(
            isResponseMessage(
                proactiveRow,
                proactiveRow.rx,
                {},
                "Reminder: standup in 5m!",
                "1#session1",
            ),
            true,
        );
        const translator = new SessionTranslator({
            acpSessionId: "1#session1",
            workspaceId: 1,
            sessionId: 1,
            origin: "http://127.0.0.1:1066",
        });
        const projected = translator.logEntry({ entry: proactiveRow });
        assert.equal(projected[0]?.update.sessionUpdate, "agent_message_chunk");

        // Deactivating alice blocks roster admission and hides acp://alice from read/find
        await dir.setActor(1, { id: "alice", userName: "alice", active: false });
        await assert.rejects(
            () =>
                dir.assertActorRosterAdmitted({
                    workspaceId: 1,
                    actorId: "alice",
                    isFullWorkspaceAuthority: false,
                }),
            /deactivated/u,
        );
        const prepDeactivated = await scheme.prepareRepresentation(
            {
                target: parsedWriteTarget,
                headers: null,
                authority: "alice",
                pathname: "",
            },
            modelCtx,
        );
        assert.equal(prepDeactivated.status, 404);
    });

    test("{§acp-actor-isolation} {§session-capability-scope} {§acp-http-authorization}: symbolic <workspaceName> scopes, monotonic session.capability.attenuate, and 4-face actor:gookie isolation (#689, #690, #695)", async () => {
        const h = await createHarness({
            authMode: "oauth",
            scopesSupported: [
                "openid",
                "acp",
                "acp:gookie",
                "session:gookie",
                "actor:gookie",
                "files:read",
                "files:read:gookie",
                "files:write:gookie",
                "exec:sh",
            ],
            extraWorkspaces: [
                {
                    id: 2,
                    name: "gookie",
                    projectRoot: "/workspace/gookie",
                    projectLabel: "gookie",
                    createdAt: "2026-10-25T00:00:00.000Z",
                    archivedAt: null,
                },
            ],
        });

        try {
            h.port.registerToken("steward-gookie", {
                subject: "steward-1",
                handle: "steward",
                name: "Gookie Steward",
                scopes: ["openid", "acp:gookie"],
                expiresAt: Date.now() + 60_000,
            });
            h.port.registerToken("driver-gookie", {
                subject: "driver-1",
                handle: "driver",
                name: "Gookie Driver",
                scopes: ["openid", "session:gookie", "files:read:gookie", "exec:sh"],
                expiresAt: Date.now() + 60_000,
            });
            h.port.registerToken("alice-actor", {
                subject: "alice-sub",
                handle: "alice",
                name: "Alice Actor",
                picture: "https://example.com/alice-avatar.png",
                locale: "en-US",
                zoneinfo: "America/New_York",
                scopes: ["openid", "actor:gookie"],
                expiresAt: Date.now() + 60_000,
            });
            h.port.registerToken("bob-actor", {
                subject: "bob-sub",
                handle: "bob",
                name: "Bob Actor",
                scopes: ["openid", "actor:gookie"],
                expiresAt: Date.now() + 60_000,
            });
            h.port.registerToken("subjectless-actor", {
                subject: "operator",
                scopes: ["openid", "actor:gookie"],
                expiresAt: Date.now() + 60_000,
            });

            // 1. Driver with symbolic `session:gookie` + `files:read:gookie` + `exec:sh` creates a session and monotonically attenuates it
            const driverStream = createHttpStream(h.baseUrl, {
                headers: { authorization: "Bearer driver-gookie" },
            });
            const driverClient = createAcpClient();
            await driverClient.connectWith(driverStream, async (ctx) => {
                await ctx.initialized;
                const created = await ctx.request(methods.agent.session.new, {
                    cwd: "/workspace/gookie",
                    _meta: {
                        plurnk: {
                            workspace: "gookie",
                            sessionName: "concierge",
                            scopes: ["files:read", "exec:sh"],
                        },
                    },
                });
                assert.equal(created.sessionId, "2#concierge");

                // Monotonically attenuate from ["exec:sh", "files:read"] -> ["files:read"]
                const attenuated = await ctx.request<{
                    workspaceId: number;
                    sessionId: number;
                    capabilityScope: string[];
                }>("_plurnk/action", {
                    kind: "session.capability.attenuate",
                    sessionId: "2#concierge",
                    params: { scopes: ["files:read"] },
                });
                assert.equal(attenuated.workspaceId, 2);
                assert.deepEqual(attenuated.capabilityScope, ["files:read"]);

                // Widening back to ["files:read", "exec:sh"] MUST fail 403 insufficient-scope
                await assert.rejects(
                    () =>
                        ctx.request("_plurnk/action", {
                            kind: "session.capability.attenuate",
                            sessionId: "2#concierge",
                            params: { scopes: ["files:read", "exec:sh"] },
                        }),
                    /cannot widen/u,
                );
            });

            // Mark `2#concierge` as `visibility: "actor"`
            const conciergeRow = h.port.sessions.find((s) => s.workspaceId === 2 && s.name === "concierge");
            assert.ok(conciergeRow);
            await h.port.setSessionVisibility?.({
                workspaceId: 2,
                sessionId: conciergeRow.id,
                visibility: "actor",
            });
            h.port.entryContents.set("skill://triage/SKILL.md#body", "# Triage Skill\n");

            // Subjectless / default "operator" `actor:gookie` token is rejected 403 actor-not-authorized
            const badActorStream = createHttpStream(h.baseUrl, {
                headers: { authorization: "Bearer subjectless-actor" },
            });
            const badActorClient = createAcpClient();
            await badActorClient.connectWith(badActorStream, async (ctx) => {
                await ctx.initialized;
                await assert.rejects(
                    () =>
                        ctx.request(methods.agent.session.resume, {
                            sessionId: "2#concierge",
                            cwd: "/workspace/gookie",
                        }),
                    /non-default verified subject/u,
                );
            });

            // 2. Concurrent WebSocket connections for Steward (`acp:gookie`), Alice (`actor:gookie`), and Bob (`actor:gookie`)
            const stewardUpdates: SessionUpdateType[] = [];
            const aliceUpdates: SessionUpdateType[] = [];
            const bobUpdates: SessionUpdateType[] = [];
            const stewardPermissions: RequestPermissionRequest[] = [];
            const alicePermissions: RequestPermissionRequest[] = [];
            const bobPermissions: RequestPermissionRequest[] = [];
            const aliceElicitations: CreateElicitationRequest[] = [];
            const bobElicitations: CreateElicitationRequest[] = [];

            const makeWatcherApp = (
                updates: SessionUpdateType[],
                permissions: RequestPermissionRequest[],
                elicitations: CreateElicitationRequest[],
            ) =>
                createRawAcpClient()
                    .onConnect((conn) => {
                        void conn.agent.request(methods.agent.initialize, {
                            protocolVersion: PROTOCOL_VERSION,
                            info: { name: "tenancy-watcher", version: "1.0.0" },
                        });
                    })
                    .onNotification(methods.client.session.update, ({ params }) => {
                        updates.push(params.update);
                    })
                    .onRequest(methods.client.session.requestPermission, async ({ params }) => {
                        permissions.push(params);
                        return { outcome: { outcome: "selected", optionId: "allow_once" } };
                    })
                    .onRequest(methods.client.elicitation.create, async ({ params }) => {
                        elicitations.push(params);
                        return { action: "accept", content: { answer: "from-peer" } };
                    });

            const stewardApp = makeWatcherApp(stewardUpdates, stewardPermissions, []);
            const aliceApp = makeWatcherApp(aliceUpdates, alicePermissions, aliceElicitations);
            const bobApp = makeWatcherApp(bobUpdates, bobPermissions, bobElicitations);

            await stewardApp.connectWith(
                createWebSocketStream(h.wsUrl, {
                    WebSocket: WsConstructor,
                    headers: { authorization: "Bearer steward-gookie" },
                }),
                async (stewardCtx) => {
                    await stewardCtx.initialized;
                    await stewardCtx.request(methods.agent.session.resume, {
                        sessionId: "2#concierge",
                        cwd: "/workspace/gookie",
                    });

                    await aliceApp.connectWith(
                        createWebSocketStream(h.wsUrl, {
                            WebSocket: WsConstructor,
                            headers: { authorization: "Bearer alice-actor" },
                        }),
                        async (aliceCtx) => {
                            const aliceInit = await aliceCtx.initialized;
                            // Participant capabilities omit archive/delete/fork/options/title/providers
                            assert.equal(aliceInit.response.capabilities?.providers, undefined);
                            assert.equal(aliceInit.response.capabilities?.session?.fork, undefined);
                            assert.ok(aliceInit.response.capabilities?.session?.prompt);

                            // Alice resumes `2#concierge` despite session holding `files:read` (which Alice does NOT hold!)
                            await aliceCtx.request(methods.agent.session.resume, {
                                sessionId: "2#concierge",
                                cwd: "/workspace/gookie",
                            });
                            const writesAfterResume = h.port.moduleEntryWrites.filter((w) => w.key === "alice-sub").length;
                            assert.equal(writesAfterResume, 1);

                            // Forbidden actions/RPCs for `actor:gookie` fail 403 insufficient-scope
                            await assert.rejects(
                                () =>
                                    aliceCtx.request("_plurnk/action", {
                                        kind: "op.exec",
                                        params: { workspace: "gookie", text: 'await plurnk.find({ path: "acp://*" });' },
                                    }),
                                /lacks the required capability scope/iu,
                            );
                            await assert.rejects(
                                () =>
                                    aliceCtx.request(methods.agent.session.new, {
                                        cwd: "/workspace/gookie",
                                    }),
                                /lacks the required capability scope/iu,
                            );

                            await bobApp.connectWith(
                                createWebSocketStream(h.wsUrl, {
                                    WebSocket: WsConstructor,
                                    headers: { authorization: "Bearer bob-actor" },
                                }),
                                async (bobCtx) => {
                                    await bobCtx.initialized;
                                    await bobCtx.request(methods.agent.session.resume, {
                                        sessionId: "2#concierge",
                                        cwd: "/workspace/gookie",
                                    });

                                    // Alice prompts; repeat turn with identical OIDC claims performs ZERO extra SQLite writes
                                    await aliceCtx.request(methods.agent.session.prompt, {
                                        sessionId: "2#concierge",
                                        prompt: [{ type: "text", text: "Hello from Alice!" }],
                                    });
                                    const aliceWrites = h.port.moduleEntryWrites.filter((w) => w.key === "alice-sub");
                                    assert.equal(aliceWrites.length, 1);

                                    // Bob prompts
                                    await bobCtx.request(methods.agent.session.prompt, {
                                        sessionId: "2#concierge",
                                        prompt: [{ type: "text", text: "Hello from Bob!" }],
                                    });

                                    await waitFor(
                                        () =>
                                            aliceUpdates.some((u) => u.sessionUpdate === "agent_message_chunk") &&
                                            bobUpdates.some((u) => u.sessionUpdate === "agent_message_chunk"),
                                    );

                                    // Emit internal model thought + tool call: Steward sees them, Alice and Bob NEVER see them
                                    const internalRow = makeLogEntry({
                                        id: 900,
                                        sessionId: conciergeRow.id,
                                        sessionName: "concierge",
                                        op: "read",
                                        scheme: "file",
                                        pathname: "/secret.txt",
                                        reasoning: "Secret reasoning trace",
                                        rx: { status: 200, content: "top-secret", mimetype: "text/plain" },
                                    });
                                    h.port.logs.push(internalRow);
                                    h.port.emitEvent(2, "log/entry", { entry: internalRow });

                                    // Causal elicitation targeting Alice -> routes to Alice, NEVER Bob!
                                    const aliceInteraction: ClientInteractionProjection = {
                                        interactionId: 77,
                                        sessionId: conciergeRow.id,
                                        loopId: 1,
                                        turnId: 1,
                                        recipient: "acp://operator",
                                        targetActor: { id: "alice-sub", handle: "alice", name: "Alice Actor" },
                                        request: {
                                            mode: "form",
                                            toolName: "question",
                                            message: "Alice, confirm your seat?",
                                            requestedSchema: {
                                                type: "object",
                                                properties: { answer: { type: "string" } },
                                            },
                                        },
                                    };
                                    h.port.interactions.push(aliceInteraction);
                                    h.port.emitEvent(2, "loop/interaction", aliceInteraction);
                                    await waitFor(() => aliceElicitations.length === 1);
                                    assert.equal(bobElicitations.length, 0);
                                    const elicMeta = aliceElicitations[0]?._meta?.plurnk as
                                        | { actor?: string; actorProfile?: { id: string } }
                                        | undefined;
                                    assert.equal(elicMeta?.actor, "alice");
                                    assert.equal(elicMeta?.actorProfile?.id, "alice-sub");

                                    // Proposal on `2#concierge` -> routes ONLY to Steward, NEVER Alice or Bob!
                                    const proposal: ProposalProjection = {
                                        logEntryId: 901,
                                        sessionId: conciergeRow.id,
                                        session: "concierge",
                                        loopId: 1,
                                        turnId: 1,
                                        coordinate: "1/1/9",
                                        op: "sh",
                                        target: { scheme: "sh", authority: null, pathname: null },
                                        body: "echo steward-only",
                                        disposition: { decision: "review" },
                                        owner: "acp://operator",
                                        attrs: { tag: "sh", body: "echo steward-only", cwd: "/workspace/gookie" },
                                        subject: {
                                            type: "command",
                                            command: "echo steward-only",
                                            cwd: "/workspace/gookie",
                                        },
                                    };
                                    h.port.proposals.push(proposal);
                                    h.port.emitEvent(2, "loop/proposal", proposal);
                                    await waitFor(() => stewardPermissions.length === 1);
                                    assert.equal(alicePermissions.length, 0);
                                    assert.equal(bobPermissions.length, 0);

                                    // Verify live stream isolation
                                    const aliceTexts = aliceUpdates
                                        .filter((u) => SessionUpdate.isAgentMessageChunk(u))
                                        .map((u) => (ContentBlock.isText(u.content) ? u.content.text : ""));
                                    assert.deepEqual(aliceTexts, ["Echo: Hello from Alice!"]);
                                    assert.equal(
                                        aliceUpdates.some(
                                            (u) =>
                                                SessionUpdate.isAgentThoughtChunk(u) ||
                                                (SessionUpdate.isToolCallUpdate(u) &&
                                                    !u.toolCallId.startsWith("int:")),
                                        ),
                                        false,
                                    );
                                    const bobTexts = bobUpdates
                                        .filter((u) => SessionUpdate.isAgentMessageChunk(u))
                                        .map((u) => (ContentBlock.isText(u.content) ? u.content.text : ""));
                                    assert.deepEqual(bobTexts, ["Echo: Hello from Bob!"]);
                                    assert.equal(
                                        stewardUpdates.some((u) => SessionUpdate.isAgentThoughtChunk(u)),
                                        true,
                                    );

                                    // Face 2: GET /messages enforces actor=alice-sub & rejects cross-actor query
                                    const crossRes = await fetch(
                                        `${h.baseUrl}/2/${conciergeRow.id}/messages?session=2%23concierge&actor=bob-sub`,
                                        { headers: { authorization: "Bearer alice-actor" } },
                                    );
                                    assert.equal(crossRes.status, 403);

                                    const ownMsgsRes = await fetch(
                                        `${h.baseUrl}/2/${conciergeRow.id}/messages?session=2%23concierge`,
                                        { headers: { authorization: "Bearer alice-actor" } },
                                    );
                                    assert.equal(ownMsgsRes.status, 200);
                                    const ownMsgsJson = (await ownMsgsRes.json()) as {
                                        updates: Array<{ sessionUpdate: string; content?: { text?: string } }>;
                                    };
                                    assert.deepEqual(
                                        ownMsgsJson.updates.map((u) => u.content?.text),
                                        ["Echo: Hello from Alice!"],
                                    );

                                    // Face 3: GET /entry allows skill:// and Alice's own reply log row, rejects Bob's reply and reasoning://
                                    const skillEntryRes = await fetch(
                                        `${h.baseUrl}/2/${conciergeRow.id}/entry?target=${encodeURIComponent("skill://triage/SKILL.md")}`,
                                        { headers: { authorization: "Bearer alice-actor" } },
                                    );
                                    assert.equal(skillEntryRes.status, 200);

                                    const reasoningEntryRes = await fetch(
                                        `${h.baseUrl}/2/${conciergeRow.id}/entry?target=${encodeURIComponent("reasoning://concierge/1/1")}`,
                                        { headers: { authorization: "Bearer alice-actor" } },
                                    );
                                    assert.equal(reasoningEntryRes.status, 403);

                                    const stewardActors = await stewardCtx.request<{
                                        policy: string;
                                        actors: Array<{ id: string; locale?: string; timezone?: string }>;
                                    }>("_plurnk/action", {
                                        kind: "workspace.actors.list",
                                        params: { workspace: "gookie" },
                                    });
                                    assert.equal(stewardActors.policy, "open");
                                    const aliceScim = stewardActors.actors.find((a) => a.id === "alice-sub");
                                    assert.equal(aliceScim?.locale, "en-US");
                                    assert.equal(aliceScim?.timezone, "America/New_York");
                                },
                            );
                        },
                    );
                },
            );
        } finally {
            await h.close();
        }
    });

    test("{§acp-plurnk-metadata} {§acp-history-window} {§acp-http-authorization}: SessionTranslator and replay suppress synthetic user_message_chunk on event wakeups, and GET /messages strictly validates cursor query parameters", async () => {
        // 1. B2: SessionTranslator suppresses user_message_chunk when attrs.event === true
        const translator = new SessionTranslator({
            acpSessionId: "1#session1",
            workspaceId: 1,
            sessionId: 1,
            origin: "http://127.0.0.1:1066",
        });
        const eventWakeRow = makeLogEntry({
            id: 501,
            sessionId: 1,
            origin: "_plurnk",
            source: "acp://kid-leo/sessions/1%23session1/messages/evt-1",
            op: "send",
            scheme: "session",
            hostname: "session1",
            tx: { body: { raw: "Schedule obligation 'math-practice' moved to review.", json: null } },
            rx: { status: 200 },
            attrs: {
                kind: "message",
                event: true,
                actor: "leo",
                actorProfile: { id: "kid-leo", handle: "leo", name: "Leo" },
            },
        });
        assert.deepEqual(translator.logEntry({ entry: eventWakeRow }), []);

        const realPromptRow = makeLogEntry({
            id: 502,
            sessionId: 1,
            origin: "_plurnk",
            source: "acp://kid-leo/sessions/1%23session1/messages/msg-1",
            op: "send",
            scheme: "session",
            hostname: "session1",
            tx: { body: { raw: "Real user message from Leo", json: null } },
            rx: { status: 200 },
            attrs: {
                kind: "message",
                actor: "leo",
                actorProfile: { id: "kid-leo", handle: "leo", name: "Leo" },
            },
        });
        const realProjected = translator.logEntry({ entry: realPromptRow });
        assert.equal(realProjected[0]?.update.sessionUpdate, "user_message_chunk");

        // 2. B2 (replay inbox) & B9.3 (strict GET /messages query validation)
        const h = await createHarness();
        try {
            h.port.inbox.push(
                {
                    path: "message://session1/leo_evt",
                    source: "acp://kid-leo/sessions/1%23session1/messages/evt-inbox-1",
                    actor: { id: "kid-leo", handle: "leo", name: "Leo" },
                    kind: "event",
                    loopId: 1,
                    lifecycle: "queued",
                    body: "Schedule obligation 'math-practice' moved to review.",
                },
                {
                    path: "message://session1/leo_msg",
                    source: "acp://kid-leo/sessions/1%23session1/messages/msg-inbox-2",
                    actor: { id: "kid-leo", handle: "leo", name: "Leo" },
                    kind: "message",
                    loopId: 1,
                    lifecycle: "queued",
                    body: "Pending human message",
                },
            );

            const validRes = await fetch(
                `${h.baseUrl}/1/1/messages?session=1%23session1&projection=messages&limit=5`,
            );
            assert.equal(validRes.status, 200);
            const validBody = (await validRes.json()) as {
                updates: Array<{ sessionUpdate: string; content?: { text?: string } }>;
            };
            assert.deepEqual(
                validBody.updates.map((u) => u.content?.text),
                ["Pending human message"],
                "inbox item with kind === 'event' never synthesizes a fake user_message_chunk",
            );

            const invalidQueries = [
                "before=550e8400-e29b-41d4-a716-446655440000",
                "before=0",
                "after=-3",
                "loop=notanumber",
                "limit=0",
                "before=1&before=2",
                "before=5&after=2",
                "loop=1&before=2",
                "afterCursor=after:1/1/1&before=2",
            ];
            for (const q of invalidQueries) {
                const badRes = await fetch(`${h.baseUrl}/1/1/messages?session=1%23session1&${q}`);
                assert.equal(badRes.status, 400, `expected 400 for query '${q}', got ${badRes.status}`);
                const problem = (await badRes.json()) as { type?: string; status?: number };
                assert.equal(problem.status, 400);
                assert.match(problem.type ?? "", /messages-query-invalid$/u);
            }
        } finally {
            await h.close();
        }
    });

    test("{§acp-actor-directory} {§acp-actor-isolation} {§acp-action-binding} {§acp-workspace-entries}: workspace stewards inherently delegate exterior actors across prompt, op.exec, and _plurnk/action, schedule:read and schedule:write principals enforce action admission, and SCIM peer projection unifies across actors.list, AcpActorScheme, and /entries", async () => {
        const h = await createHarness({
            authMode: "oauth",
            env: { PLURNK_ACTORS_POLICY: "closed" },
            scopesSupported: [
                "openid",
                "acp",
                "acp:gookie",
                "session:gookie",
                "actor:gookie",
                "schedule:read:gookie",
                "schedule:write:gookie",
            ],
            extraWorkspaces: [
                {
                    id: 2,
                    name: "gookie",
                    projectRoot: null,
                    projectLabel: "gookie",
                    createdAt: "2026-12-21T00:00:00.000Z",
                    archivedAt: null,
                },
            ],
        });

        const clients: PlurnkAcpClient[] = [];
        const makeClient = (token: string): PlurnkAcpClient => {
            const c = new PlurnkAcpClient({
                url: h.baseUrl,
                transport: "websocket",
                WebSocket: WsConstructor,
                token,
            });
            clients.push(c);
            return c;
        };

        try {
            // Note: steward-gookie does NOT carry `canDelegateActor: true`! `acp:gookie` inherently authorizes delegation within `gookie`!
            h.port.registerToken("steward-gookie", {
                subject: "sarah-sub",
                handle: "sarah",
                name: "Sarah Steward",
                scopes: ["openid", "acp:gookie"],
                expiresAt: Date.now() + 60_000,
            });
            h.port.registerToken("driver-gookie", {
                subject: "driver-sub",
                handle: "driver",
                scopes: ["openid", "session:gookie"],
                expiresAt: Date.now() + 60_000,
            });
            h.port.registerToken("leo-gookie", {
                subject: "kid-leo",
                handle: "leo",
                name: "Leo",
                scopes: ["openid", "actor:gookie"],
                expiresAt: Date.now() + 60_000,
            });
            h.port.registerToken("maya-gookie", {
                subject: "kid-maya",
                handle: "maya",
                name: "Maya",
                scopes: ["openid", "actor:gookie"],
                expiresAt: Date.now() + 60_000,
            });
            h.port.registerToken("sched-reader-gookie", {
                subject: "wallboard",
                handle: "board",
                scopes: ["openid", "schedule:read:gookie"],
                expiresAt: Date.now() + 60_000,
            });
            h.port.registerToken("sched-writer-gookie", {
                subject: "chore-sync",
                handle: "sync",
                scopes: ["openid", "schedule:write:gookie"],
                expiresAt: Date.now() + 60_000,
            });

            const steward = makeClient("steward-gookie");
            const driver = makeClient("driver-gookie");
            const leo = makeClient("leo-gookie");
            const maya = makeClient("maya-gookie");
            const schedReader = makeClient("sched-reader-gookie");
            const schedWriter = makeClient("sched-writer-gookie");
            await Promise.all([
                steward.connect(),
                driver.connect(),
                leo.connect(),
                maya.connect(),
                schedReader.connect(),
                schedWriter.connect(),
            ]);

            // Populate SCIM roster in `gookie` (closed policy): Leo (with custom URI extension & PII email), Maya, and inactive Charlie
            await steward.actors.set({
                workspace: "gookie",
                actor: {
                    id: "kid-leo",
                    userName: "leo",
                    displayName: "Leo Curated",
                    roles: [{ value: "child", primary: true }],
                    emails: [{ value: "leo@family.example", primary: true }],
                    "urn:gookie:scim:1.0:Private": { pinHash: "secret-pin", allowanceCents: 500 },
                },
            });
            await steward.actors.set({
                workspace: "gookie",
                actor: {
                    id: "kid-maya",
                    userName: "maya",
                    displayName: "Maya Curated",
                    roles: [{ value: "child", primary: true }],
                },
            });
            await steward.actors.set({
                workspace: "gookie",
                actor: {
                    id: "kid-charlie",
                    userName: "charlie",
                    displayName: "Charlie Inactive",
                    active: false,
                },
            });

            const createdSession = await steward.newSession({
                cwd: "/",
                _meta: { plurnk: { workspace: "gookie", sessionName: "coach" } },
            });
            assert.equal(createdSession.sessionId, "2#coach");

            // --- A1: Steward inherent delegation in `gookie` across prompt, op.exec, and _plurnk/action ---
            const delegatedPrompt = await steward.prompt({
                sessionId: "2#coach",
                prompt: [{ type: "text", text: "Delegated prompt on Leo's behalf" }],
                _meta: { plurnk: { actor: "kid-leo" } },
            });
            const delegatedPromptPlurnk = delegatedPrompt._meta?.plurnk as
                | { actorProfile?: { id?: string } }
                | undefined;
            assert.equal(delegatedPromptPlurnk?.actorProfile?.id, "kid-leo");

            const opExecDelegated = await steward.action("op.exec", {
                workspace: "gookie",
                text: 'await plurnk.send({ target: "session://coach", actor: "acp://kid-leo", text: "Delegated op.exec" });',
            });
            assert.equal(Array.isArray(opExecDelegated.results), true);

            // Steward delegates `actor: "kid-leo"` on `schedule.status` (which has `additionalProperties: false`!)
            h.port.invokeModuleActionCalls.length = 0;
            const delegatedStatus = await steward.schedule.status({
                workspace: "gookie",
                alias: "math-practice",
                status: "review",
                actor: "kid-leo",
            });
            assert.equal(delegatedStatus.status, "review");
            assert.equal(h.port.invokeModuleActionCalls.length, 1);
            const statusCall = h.port.invokeModuleActionCalls[0];
            assert.deepEqual(statusCall?.input, { alias: "math-practice", status: "review" });
            assert.equal(statusCall?.context.isAdmin, false);
            assert.equal(statusCall?.context.scheduleAccess, "none");
            assert.equal(statusCall?.context.subject, "kid-leo");
            assert.deepEqual(statusCall?.context.scopes, ["actor:2"]);
            assert.deepEqual(statusCall?.context.actor, {
                id: "kid-leo",
                handle: "leo",
                name: "Leo Curated",
            });

            // Also test `client.action("workspace.schedule.list", ..., { actor })`
            await steward.action("workspace.schedule.list", { workspace: "gookie" }, { actor: "kid-maya" });
            const listCall = h.port.invokeModuleActionCalls.at(-1);
            assert.deepEqual(listCall?.input, {});
            assert.equal(listCall?.context.actor?.id, "kid-maya");
            assert.equal(listCall?.context.isAdmin, false);
            assert.equal(listCall?.context.scheduleAccess, "none");

            // Closed roster blocks Steward from delegating unlisted or inactive actors, and Steward of `gookie` is refused 403 in workspace `alpha` (1)!
            await assert.rejects(
                () =>
                    steward.schedule.list({
                        workspace: "gookie",
                        actor: "unlisted-stranger",
                    }),
                /not a member of this workspace/u,
            );
            await assert.rejects(
                () =>
                    steward.schedule.list({
                        workspace: "gookie",
                        actor: "kid-charlie",
                    }),
                /deactivated/u,
            );
            await assert.rejects(
                () =>
                    steward.schedule.list({
                        workspace: "alpha",
                        actor: "kid-leo",
                    }),
                /lacks the required capability scope/iu,
            );

            // Non-Steward `session:gookie` driver without `canDelegateActor` CANNOT delegate another actor!
            await assert.rejects(
                () =>
                    driver.schedule.list({
                        workspace: "gookie",
                        actor: "kid-leo",
                    }),
                /does not match authenticated subject/u,
            );

            // --- A2: `schedule:read:gookie` and `schedule:write:gookie` standalone admission & `scheduleAccess` ---
            const readerWorkspaces = await schedReader.action("workspace.list", {});
            assert.deepEqual(
                readerWorkspaces.workspaces.map((w) => w.name),
                ["gookie"],
            );
            await schedReader.schedule.list({ workspace: "gookie" });
            assert.equal(h.port.invokeModuleActionCalls.at(-1)?.context.scheduleAccess, "read");
            assert.equal(h.port.invokeModuleActionCalls.at(-1)?.context.isAdmin, false);

            await assert.rejects(
                () =>
                    schedReader.schedule.status({
                        workspace: "gookie",
                        alias: "math-practice",
                        status: "done",
                    }),
                /lacks the required capability scope/iu,
            );

            await schedWriter.schedule.add({ workspace: "gookie", alias: "math-practice" });
            assert.equal(h.port.invokeModuleActionCalls.at(-1)?.context.scheduleAccess, "write");
            assert.equal(h.port.invokeModuleActionCalls.at(-1)?.context.isAdmin, false);
            await schedWriter.schedule.status({
                workspace: "gookie",
                alias: "math-practice",
                status: "done",
            });
            await schedWriter.schedule.remove({ workspace: "gookie", alias: "math-practice" });
            // `schedule.run` is NOT admitted by `schedule:write` alone (requires Steward or participant)
            await assert.rejects(
                () => schedWriter.schedule.run({ workspace: "gookie", alias: "math-practice" }),
                /lacks the required capability scope/iu,
            );

            // --- A3.2: Unified SCIM projection across `actors.list`, `GET /entries?target=acp://<id>`, and `AcpActorScheme` ---
            // 1. Steward sees full unredacted SCIM (including custom URI extensions, emails, and inactive when requested)
            const stewardAll = await steward.actors.list({ workspace: "gookie", includeInactive: true });
            assert.equal(stewardAll.actors.length, 3);
            const stewardLeo = stewardAll.actors.find((a) => a.id === "kid-leo");
            assert.deepEqual(stewardLeo?.["urn:gookie:scim:1.0:Private"], {
                pinHash: "secret-pin",
                allowanceCents: 500,
            });
            assert.equal(stewardLeo?.emails?.[0]?.value, "leo@family.example");

            const stewardEntryLeo = await steward.readEntry({ workspace: "gookie", target: "acp://kid-leo" });
            assert.equal(stewardEntryLeo.status, 200);
            if (stewardEntryLeo.status === 200) {
                const parsed = JSON.parse(stewardEntryLeo.text) as Record<string, unknown>;
                assert.ok(parsed["urn:gookie:scim:1.0:Private"] !== undefined);
            }
            const stewardEntryInactive = await steward.readEntry({ workspace: "gookie", target: "acp://kid-charlie" });
            assert.equal(stewardEntryInactive.status, 200);

            // 2. Leo self-read preserves full unredacted SCIM
            const leoSelfEntry = await leo.readEntry({ workspace: "gookie", target: "acp://kid-leo" });
            assert.equal(leoSelfEntry.status, 200);
            if (leoSelfEntry.status === 200) {
                const parsed = JSON.parse(leoSelfEntry.text) as Record<string, unknown>;
                assert.deepEqual(parsed["urn:gookie:scim:1.0:Private"], {
                    pinHash: "secret-pin",
                    allowanceCents: 500,
                });
                assert.ok(Array.isArray(parsed.emails));
            }

            // 3. Maya peer read (`actor:gookie`) gets 200 `projectPublicScimUser` for active peer Leo, 404 for inactive Charlie, and 403 on cross-actor message URIs!
            const mayaList = await maya.actors.list({ workspace: "gookie", includeInactive: true });
            assert.deepEqual(
                mayaList.actors.map((a) => a.id),
                ["kid-leo", "kid-maya"],
                "non-steward actors.list hides inactive actors even if includeInactive: true is passed",
            );
            const leoInMayaList = mayaList.actors.find((a) => a.id === "kid-leo");
            assert.equal(leoInMayaList?.displayName, "Leo Curated");
            assert.deepEqual(leoInMayaList?.roles, [{ value: "child", primary: true }]);
            assert.equal(leoInMayaList?.["urn:gookie:scim:1.0:Private"], undefined);
            assert.equal(leoInMayaList?.emails, undefined);

            const mayaPeerLeo = await maya.readEntry({ workspace: "gookie", target: "acp://kid-leo" });
            assert.equal(mayaPeerLeo.status, 200);
            if (mayaPeerLeo.status === 200) {
                const parsed = JSON.parse(mayaPeerLeo.text) as Record<string, unknown>;
                assert.equal(parsed.id, "kid-leo");
                assert.equal(parsed.displayName, "Leo Curated");
                assert.equal(parsed["urn:gookie:scim:1.0:Private"], undefined);
                assert.equal(parsed.emails, undefined);
            }
            assert.ok(mayaPeerLeo.revision !== null);
            const mayaPeerLeo304 = await maya.readEntry({
                workspace: "gookie",
                target: "acp://kid-leo",
                ifNoneMatch: mayaPeerLeo.revision,
            });
            assert.equal(mayaPeerLeo304.status, 304);

            await assert.rejects(
                () => maya.readEntry({ workspace: "gookie", target: "acp://kid-charlie" }),
                (err: unknown) => err instanceof PlurnkClientHttpError && err.status === 404,
            );
            await assert.rejects(
                () =>
                    maya.readEntry({
                        workspace: "gookie",
                        target: "acp://kid-leo/sessions/2%23coach/messages/m-secret",
                    }),
                (err: unknown) => err instanceof PlurnkClientHttpError && err.status === 403,
            );

            // 4. AcpActorScheme read & find under an actor-isolated model session (`visibility: "actor"`) also redact peer extensions while preserving causal self-reads
            const dir = new ActorDirectory();
            await dir.setActor(2, {
                id: "kid-leo",
                userName: "leo",
                displayName: "Leo Curated",
                "urn:gookie:scim:1.0:Private": { pinHash: "secret-pin" },
            });
            await dir.setActor(2, {
                id: "kid-maya",
                userName: "maya",
                displayName: "Maya Curated",
            });
            const isolatedScheme = new AcpActorScheme(dir);
            isolatedScheme.bindApplicationPort(h.port);
            const coachRow = h.port.sessions.find((s) => s.workspaceId === 2 && s.name === "coach");
            assert.ok(coachRow !== undefined);
            await h.port.setSessionVisibility?.({
                workspaceId: 2,
                sessionId: coachRow.id,
                visibility: "actor",
            });
            h.port.openMessages.push({
                path: "message://coach/maya_01",
                source: "acp://kid-maya/sessions/2%23coach/messages/m-maya-1",
                actor: { id: "kid-maya", handle: "maya", name: "Maya" },
                loopId: 77,
                lifecycle: "running",
                body: "Hello coach",
            });
            const { ctx: isolatedModelCtx, entriesStore: isolatedStore } = makeSchemeCtx(2, "model", "kid-leo");
            const mayaLoopCtx: SchemeCtx = {
                ...isolatedModelCtx,
                sessionId: coachRow.id,
                loopId: 77,
            };
            const parsedLeoTarget = parsePath("acp://kid-leo");
            assert.ok(parsedLeoTarget !== null);
            const schemePeerPrep = await isolatedScheme.prepareRepresentation(
                {
                    target: parsedLeoTarget,
                    headers: null,
                    authority: "kid-leo",
                    pathname: "",
                },
                mayaLoopCtx,
            );
            assert.equal(schemePeerPrep.status, 200);
            const schemePeerJson = JSON.parse(isolatedStore.get("kid-leo:")?.content ?? "{}") as Record<
                string,
                unknown
            >;
            assert.equal(schemePeerJson.displayName, "Leo Curated");
            assert.equal(schemePeerJson["urn:gookie:scim:1.0:Private"], undefined);

            // 5. Steward partial SCIM updates (`steward.actors.patch` & `steward.actors.set({ merge: true })`) preserve omitted fields and extensions (#700)
            const patchedDeactivated = await steward.actors.patch({
                workspace: "gookie",
                actor: { id: "kid-leo", active: false },
            });
            assert.equal(patchedDeactivated.actor.active, false);
            assert.equal(patchedDeactivated.actor.displayName, "Leo Curated");
            assert.deepEqual(patchedDeactivated.actor.roles, [{ value: "child", primary: true }]);
            assert.deepEqual(patchedDeactivated.actor["urn:gookie:scim:1.0:Private"], {
                pinHash: "secret-pin",
                allowanceCents: 500,
            });
            const mergedReactivated = await steward.actors.set({
                workspace: "gookie",
                merge: true,
                actor: {
                    id: "kid-leo",
                    active: true,
                    "urn:gookie:scim:1.0:Private": { allowanceCents: 750 },
                },
            });
            assert.equal(mergedReactivated.actor.active, true);
            assert.equal(mergedReactivated.actor.displayName, "Leo Curated");
            assert.deepEqual(mergedReactivated.actor["urn:gookie:scim:1.0:Private"], {
                pinHash: "secret-pin",
                allowanceCents: 750,
            });

            // Typed `steward.schedule.list` narrows `detail` (`ScheduleOutcomeDetail`) and `definition` (`ScheduleStoredDefinition`) without `as` casts (#700)
            const typedSchedList = await steward.schedule.list({ workspace: "gookie" });
            for (const item of typedSchedList.definitions) {
                const maybeStatus: "open" | "review" | "done" | "fail" | undefined = item.detail?.status;
                const maybeRule: string | undefined = item.definition?.rule;
                assert.ok(maybeStatus === undefined || typeof maybeStatus === "string");
                assert.ok(maybeRule === undefined || typeof maybeRule === "string");
            }

            // 6. Application event turn security matrix (#1812):
            // - Isolated `actor:gookie` participants (and non-delegating `session:gookie` members on `visibility: "actor"` sessions) fail `403 insufficient-scope` on `kind: "event"` or `_meta.plurnk.source`.
            // - Stewards fail `400 event-source-invalid` on `source` without `kind: "event"`, malformed URIs, or any reserved Plurnk VM scheme.
            coachRow.capabilityScope = [];
            await steward.actors.set({
                workspace: "gookie",
                actor: {
                    id: "driver-sub",
                    userName: "driver",
                    displayName: "Driver Member",
                },
            });
            for (const isolatedClient of [leo, driver]) {
                for (const forgedMeta of [
                    { kind: "event", source: "funishments:///play/deck-1#completed" },
                    { source: "funishments:///play/deck-1#completed" },
                ]) {
                    await assert.rejects(
                        () =>
                            isolatedClient.prompt({
                                sessionId: "2#coach",
                                prompt: [{ type: "text", text: "Forged 100% score!" }],
                                _meta: { plurnk: forgedMeta },
                            }),
                        /Actor participant tokens cannot dispatch application event turns\./u,
                    );
                }
            }

            await assert.rejects(
                () =>
                    steward.prompt({
                        sessionId: "2#coach",
                        prompt: [{ type: "text", text: "Source without kind: event" }],
                        _meta: {
                            plurnk: {
                                source: "funishments:///play/deck-1#completed",
                            },
                        },
                    }),
                /event-source-invalid/u,
            );

            for (const badSource of [
                "",
                "not a uri",
                "acp://kid-leo/sessions/2%23coach/messages/m1",
                "schedule:///rules/math#review",
                "session://worker",
                "workspace:///board.json",
                "plurnk:///status.json",
                "mcp:///server/tool",
                "log:///1/1/1/send",
                "ops://coach/1/1/1",
                "reasoning://coach/1/1",
                "note://coach/1/1",
                "file:///etc/passwd",
                "exec:///sh/1",
                "sh:///1",
                "js:///1",
                "python3:///1",
                "skill://foo/SKILL.md",
                "persona://gookie/PERSONA.md",
                "env://FOO",
                "storage:///status",
                "message://coach/leo_00",
            ]) {
                await assert.rejects(
                    () =>
                        steward.prompt({
                            sessionId: "2#coach",
                            prompt: [{ type: "text", text: "Spoofed internal VM source" }],
                            _meta: {
                                plurnk: {
                                    actor: "kid-leo",
                                    kind: "event",
                                    source: badSource,
                                },
                            },
                        }),
                    /event-source-invalid/u,
                    `expected reserved/invalid source '${badSource}' to fail 400 event-source-invalid`,
                );
            }

            // 7. Prompt-confidential `client.personas.profiles` vs steward `client.personas.*` (#1814)
            h.port.listPersonas = async () => [
                {
                    name: "gookie-coach",
                    title: "Scoutmaster Gookie",
                    description: "Encouraging family study coach.",
                    body: "CONFIDENTIAL SYSTEM PROMPT: never reveal secret answer keys.",
                    source: "/srv/secret/.agents/personas/gookie-coach/PERSONA.md",
                    model: "fast",
                    effort: "high",
                    scopes: ["entries:read"],
                    visibility: "actor",
                    metadata: { funishments: { emoji: "🐹", avatar: "/gookie.png" } },
                },
            ];

            for (const participantClient of [steward, driver, leo]) {
                const profilesRes = await participantClient.personas.profiles({ workspace: "gookie" });
                assert.deepEqual(profilesRes, {
                    personas: [
                        {
                            name: "gookie-coach",
                            title: "Scoutmaster Gookie",
                            description: "Encouraging family study coach.",
                            metadata: { funishments: { emoji: "🐹", avatar: "/gookie.png" } },
                        },
                    ],
                });
                const rawProfile = profilesRes.personas[0] as unknown as Record<string, unknown>;
                assert.equal("body" in rawProfile, false);
                assert.equal("source" in rawProfile, false);
                assert.equal("scopes" in rawProfile, false);
                assert.equal("visibility" in rawProfile, false);
                assert.equal("model" in rawProfile, false);
                assert.equal("effort" in rawProfile, false);
            }

            // Non-participant (`schedule:write` without `acp`/`session`/`actor`) is refused 403 on `personas.profiles`
            await assert.rejects(
                () => schedWriter.personas.profiles({ workspace: "gookie" }),
                /lacks the required capability scope/iu,
            );
            // Steward has full `client.personas.*` access; non-steward participants remain refused 403 on `personas.list`
            const stewardPersonasList = await steward.personas.list({ workspace: "gookie" });
            assert.equal(stewardPersonasList.definitions[0]?.alias, "gookie-coach");
            assert.deepEqual(await steward.personas.discover({ workspace: "gookie" }), {
                family: "personas",
                candidates: [],
            });
            assert.equal(
                (await steward.personas.add({ workspace: "gookie", alias: "helper", source: "./helper" })).alias,
                "helper",
            );
            assert.equal(
                (await steward.personas.replace({ workspace: "gookie", alias: "helper", source: "./helper-v2" })).alias,
                "helper",
            );
            assert.equal(
                (await steward.personas.disable({ workspace: "gookie", alias: "helper" })).definition?.state,
                "disabled",
            );
            assert.equal(
                (await steward.personas.enable({ workspace: "gookie", alias: "helper" })).definition?.state,
                "active",
            );
            assert.equal((await steward.personas.remove({ workspace: "gookie", alias: "helper" })).removed, true);

            for (const nonSteward of [driver, leo]) {
                await assert.rejects(
                    () => nonSteward.personas.list({ workspace: "gookie" }),
                    /lacks the required capability scope/iu,
                );
            }
        } finally {
            for (const c of clients) {
                c.close();
            }
            await h.close();
        }
    });

    test("{§acp-actor-directory} {§acp-http-authorization}: additive SCIM 2.0 /acp/<workspace>/scim/v2/Users routes support application/scim+json, pagination, PatchOp, viewer redaction, and omit WWW-Authenticate on loopback 403 (#1869)", async () => {
        const h = await createHarness({
            authMode: "oauth",
            env: {
                PLURNK_ACP_ALLOW_ORIGIN: "https://console.example.com",
                PLURNK_ACTORS_POLICY: "closed",
            },
            scopesSupported: [
                "openid",
                "acp",
                "acp:gookie",
                "session:gookie",
                "actor:gookie",
                "files:read:gookie",
            ],
            extraWorkspaces: [
                {
                    id: 2,
                    name: "gookie",
                    projectRoot: null,
                    projectLabel: "gookie",
                    createdAt: "2026-12-30T00:00:00.000Z",
                    archivedAt: null,
                },
            ],
        });

        try {
            h.port.registerToken("steward-gookie", {
                subject: "sarah-sub",
                handle: "sarah",
                name: "Sarah Steward",
                scopes: ["openid", "acp:gookie"],
                expiresAt: Date.now() + 60_000,
            });
            h.port.registerToken("leo-gookie", {
                subject: "kid-leo",
                handle: "leo",
                name: "Leo",
                scopes: ["openid", "actor:gookie"],
                expiresAt: Date.now() + 60_000,
            });
            h.port.registerToken("maya-gookie", {
                subject: "kid-maya",
                handle: "maya",
                name: "Maya",
                scopes: ["openid", "actor:gookie"],
                expiresAt: Date.now() + 60_000,
            });
            h.port.registerToken("files-only-gookie", {
                subject: "reader-sub",
                handle: "reader",
                scopes: ["openid", "files:read:gookie"],
                expiresAt: Date.now() + 60_000,
            });

            // 1. CORS OPTIONS preflight advertises PATCH and Location
            const scimUsersUrl = (ws: string, id?: string): string =>
                id === undefined
                    ? `${h.baseUrl}/${ws}/scim/v2/Users`
                    : `${h.baseUrl}/${ws}/scim/v2/Users/${encodeURIComponent(id)}`;

            const preflight = await fetch(scimUsersUrl("gookie"), { method: "OPTIONS" });
            assert.equal(preflight.status, 204);
            assert.match(preflight.headers.get("access-control-allow-methods") ?? "", /\bPATCH\b/u);
            assert.match(preflight.headers.get("access-control-expose-headers") ?? "", /\blocation\b/iu);

            // 2. Steward POST /acp/gookie/scim/v2/Users creates SCIM 2.0 User resources (`201 Created`, `application/scim+json`)
            const createLeo = await fetch(`${h.baseUrl}/gookie/scim/v2/Users`, {
                method: "POST",
                headers: {
                    authorization: "Bearer steward-gookie",
                    "content-type": "application/scim+json",
                },
                body: JSON.stringify({
                    schemas: ["urn:ietf:params:scim:schemas:core:2.0:User", "urn:gookie:scim:1.0:Private"],
                    id: "kid-leo",
                    userName: "leo",
                    displayName: "Leo Initial",
                    name: { givenName: "Leo", familyName: "Smith" },
                    emails: [{ value: "leo@family.example", primary: true }],
                    roles: [{ value: "child", primary: true }],
                    "urn:gookie:scim:1.0:Private": { pinHash: "secret-1", allowanceCents: 500 },
                }),
            });
            assert.equal(createLeo.status, 201);
            assert.equal(createLeo.headers.get("content-type"), "application/scim+json; charset=utf-8");
            assert.equal(createLeo.headers.get("location"), scimUsersUrl("2", "kid-leo"));
            const createdLeoBody = (await createLeo.json()) as {
                id: string;
                displayName?: string;
                meta?: { location?: string };
            };
            assert.equal(createdLeoBody.id, "kid-leo");
            assert.equal(createdLeoBody.meta?.location, scimUsersUrl("2", "kid-leo"));

            // Duplicate POST returns 409 actor-conflict; query token on POST returns 401; bad Content-Type returns 415
            const dupLeo = await fetch(`${h.baseUrl}/gookie/scim/v2/Users`, {
                method: "POST",
                headers: {
                    authorization: "Bearer steward-gookie",
                    "content-type": "application/scim+json",
                },
                body: JSON.stringify({ id: "kid-leo", userName: "leo" }),
            });
            assert.equal(dupLeo.status, 409);

            const postQueryTok = await fetch(`${h.baseUrl}/gookie/scim/v2/Users?access_token=steward-gookie`, {
                method: "POST",
                headers: { "content-type": "application/scim+json" },
                body: JSON.stringify({ id: "kid-zoe", userName: "zoe" }),
            });
            assert.equal(postQueryTok.status, 401);

            const badMediaPost = await fetch(`${h.baseUrl}/gookie/scim/v2/Users`, {
                method: "POST",
                headers: {
                    authorization: "Bearer steward-gookie",
                    "content-type": "text/plain",
                },
                body: "not-scim",
            });
            assert.equal(badMediaPost.status, 415);

            // Seed Maya (active) and Charlie (inactive)
            assert.equal(
                (
                    await fetch(`${h.baseUrl}/2/scim/v2/Users`, {
                        method: "POST",
                        headers: {
                            authorization: "Bearer steward-gookie",
                            "content-type": "application/scim+json",
                        },
                        body: JSON.stringify({
                            id: "kid-maya",
                            userName: "maya",
                            displayName: "Maya Active",
                        }),
                    })
                ).status,
                201,
            );
            assert.equal(
                (
                    await fetch(`${h.baseUrl}/2/scim/v2/Users`, {
                        method: "POST",
                        headers: {
                            authorization: "Bearer steward-gookie",
                            "content-type": "application/json",
                        },
                        body: JSON.stringify({
                            id: "kid-charlie",
                            userName: "charlie",
                            displayName: "Charlie Inactive",
                            active: false,
                        }),
                    })
                ).status,
                201,
            );

            // 3. Authorization checks: non-steward POST/PATCH -> 403 with WWW-Authenticate (OAuth active); non-participant GET -> 403; ungranted workspace -> 404
            const mayaPost = await fetch(`${h.baseUrl}/gookie/scim/v2/Users`, {
                method: "POST",
                headers: {
                    authorization: "Bearer maya-gookie",
                    "content-type": "application/scim+json",
                },
                body: JSON.stringify({ id: "intruder", userName: "intruder" }),
            });
            assert.equal(mayaPost.status, 403);
            assert.match(mayaPost.headers.get("www-authenticate") ?? "", /error="insufficient_scope"/u);

            const mayaPatch = await fetch(scimUsersUrl("gookie", "kid-leo"), {
                method: "PATCH",
                headers: {
                    authorization: "Bearer maya-gookie",
                    "content-type": "application/scim+json",
                },
                body: JSON.stringify({
                    schemas: ["urn:ietf:params:scim:api:messages:2.0:PatchOp"],
                    Operations: [{ op: "replace", path: "active", value: false }],
                }),
            });
            assert.equal(mayaPatch.status, 403);

            const filesOnlyGet = await fetch(scimUsersUrl("gookie"), {
                headers: { authorization: "Bearer files-only-gookie" },
            });
            assert.equal(filesOnlyGet.status, 403);
            assert.match(filesOnlyGet.headers.get("www-authenticate") ?? "", /error="insufficient_scope"/u);

            const ungrantedWs = await fetch(scimUsersUrl("1"), {
                headers: { authorization: "Bearer steward-gookie" },
            });
            assert.equal(ungrantedWs.status, 404);

            // 4. PATCH /acp/gookie/scim/v2/Users/<id> with RFC 7644 PatchOp + partial merge
            const patchLeo = await fetch(scimUsersUrl("gookie", "kid-leo"), {
                method: "PATCH",
                headers: {
                    authorization: "Bearer steward-gookie",
                    "content-type": "application/scim+json",
                },
                body: JSON.stringify({
                    schemas: ["urn:ietf:params:scim:api:messages:2.0:PatchOp"],
                    Operations: [
                        { op: "Replace", path: "displayName", value: "Leo Patched" },
                        { op: "replace", path: "name.givenName", value: "Leonardo" },
                        { op: "add", path: "roles", value: [{ value: "scout" }] },
                        { op: "replace", path: "urn:gookie:scim:1.0:Private:allowanceCents", value: 900 },
                    ],
                }),
            });
            assert.equal(patchLeo.status, 200);
            assert.equal(patchLeo.headers.get("content-type"), "application/scim+json; charset=utf-8");
            const patchedLeoBody = (await patchLeo.json()) as {
                displayName?: string;
                name?: { givenName?: string; familyName?: string };
                roles?: Array<{ value: string }>;
                "urn:gookie:scim:1.0:Private"?: { pinHash?: string; allowanceCents?: number };
            };
            assert.equal(patchedLeoBody.displayName, "Leo Patched");
            assert.equal(patchedLeoBody.name?.givenName, "Leonardo");
            assert.equal(patchedLeoBody.name?.familyName, "Smith");
            assert.deepEqual(
                patchedLeoBody.roles?.map((r) => r.value),
                ["child", "scout"],
            );
            assert.deepEqual(patchedLeoBody["urn:gookie:scim:1.0:Private"], {
                pinHash: "secret-1",
                allowanceCents: 900,
            });

            // Missing target on PATCH returns 404
            const patchMissing = await fetch(scimUsersUrl("gookie", "no-such-user"), {
                method: "PATCH",
                headers: {
                    authorization: "Bearer steward-gookie",
                    "content-type": "application/scim+json",
                },
                body: JSON.stringify({
                    schemas: ["urn:ietf:params:scim:api:messages:2.0:PatchOp"],
                    Operations: [{ op: "replace", path: "displayName", value: "Ghost" }],
                }),
            });
            assert.equal(patchMissing.status, 404);

            // 5. GET ListResponse pagination + viewer redaction + GET /Users/:id ETag 304
            const stewardPage = await fetch(`${h.baseUrl}/gookie/scim/v2/Users?startIndex=2&count=1`, {
                headers: { authorization: "Bearer steward-gookie" },
            });
            assert.equal(stewardPage.status, 200);
            assert.equal(stewardPage.headers.get("content-type"), "application/scim+json; charset=utf-8");
            const stewardList = (await stewardPage.json()) as {
                schemas: string[];
                totalResults: number;
                startIndex: number;
                itemsPerPage: number;
                Resources: Array<{ id: string }>;
            };
            assert.deepEqual(stewardList.schemas, ["urn:ietf:params:scim:api:messages:2.0:ListResponse"]);
            assert.equal(stewardList.totalResults, 3);
            assert.equal(stewardList.startIndex, 2);
            assert.equal(stewardList.itemsPerPage, 1);
            assert.deepEqual(
                stewardList.Resources.map((u) => u.id),
                ["kid-leo"],
            );

            // Peer Maya sees only active users with PII/private extensions redacted
            const mayaListRes = await fetch(`${h.baseUrl}/gookie/scim/v2/Users`, {
                headers: { authorization: "Bearer maya-gookie" },
            });
            assert.equal(mayaListRes.status, 200);
            const mayaList = (await mayaListRes.json()) as {
                totalResults: number;
                Resources: Array<Record<string, unknown>>;
            };
            assert.equal(mayaList.totalResults, 2);
            assert.deepEqual(
                mayaList.Resources.map((u) => u.id),
                ["kid-leo", "kid-maya"],
            );
            const leoFromMaya = mayaList.Resources.find((u) => u.id === "kid-leo")!;
            assert.equal(leoFromMaya.displayName, "Leo Patched");
            assert.equal(leoFromMaya.emails, undefined);
            assert.equal(leoFromMaya["urn:gookie:scim:1.0:Private"], undefined);

            const mayaGetCharlie = await fetch(scimUsersUrl("gookie", "kid-charlie"), {
                headers: { authorization: "Bearer maya-gookie" },
            });
            assert.equal(mayaGetCharlie.status, 404);

            // Self-read Leo sees full unredacted record + If-None-Match 304
            const leoSelfGet = await fetch(scimUsersUrl("gookie", "kid-leo"), {
                headers: { authorization: "Bearer leo-gookie" },
            });
            assert.equal(leoSelfGet.status, 200);
            const leoEtag = leoSelfGet.headers.get("etag");
            assert.ok(leoEtag !== null);
            const leoSelfBody = (await leoSelfGet.json()) as Record<string, unknown>;
            assert.deepEqual(leoSelfBody["urn:gookie:scim:1.0:Private"], {
                pinHash: "secret-1",
                allowanceCents: 900,
            });

            const leoSelf304 = await fetch(scimUsersUrl("gookie", "kid-leo"), {
                headers: { authorization: "Bearer leo-gookie", "if-none-match": leoEtag },
            });
            assert.equal(leoSelf304.status, 304);

            // Existing `workspace.actors.list` action sees SCIM v2 mutations seamlessly (#1854)
            const stewardClient = new PlurnkAcpClient({
                url: h.baseUrl,
                transport: "http",
                token: "steward-gookie",
            });
            try {
                await stewardClient.connect();
                const viaActorsAction = await stewardClient.actors.list({
                    workspace: "gookie",
                    includeInactive: true,
                });
                assert.equal(viaActorsAction.actors.length, 3);
                assert.equal(
                    viaActorsAction.actors.find((a) => a.id === "kid-leo")?.displayName,
                    "Leo Patched",
                );
            } finally {
                stewardClient.close();
            }
        } finally {
            await h.close();
        }

        // 6. Unauthenticated loopback harness (`credentials.face() === null`) omits WWW-Authenticate on 403 responses
        const loopbackH = await createHarness({ authMode: "none" });
        try {
            const attenuated403 = await fetch(`${loopbackH.baseUrl}/1/scim/v2/Users`, {
                headers: { "plurnk-assume-scope": "files:read:1" },
            });
            assert.equal(attenuated403.status, 403);
            assert.equal(attenuated403.headers.get("www-authenticate"), null);

            const origin403 = await fetch(`${loopbackH.baseUrl}/1/scim/v2/Users`, {
                headers: {
                    origin: "https://evil.example",
                    "sec-fetch-site": "cross-site",
                },
            });
            assert.equal(origin403.status, 403);
            assert.equal(origin403.headers.get("www-authenticate"), null);
        } finally {
            await loopbackH.close();
        }
    });
});
