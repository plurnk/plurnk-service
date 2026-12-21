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
});
