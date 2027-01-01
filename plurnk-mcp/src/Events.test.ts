import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import test, { type TestContext } from "node:test";
import { Client, ProtocolError, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { EventsClientExtension } from "@modelcontextprotocol/client/ext/events";
import { McpServer, createMcpHandler, fromJsonSchema } from "@modelcontextprotocol/server";
import { EventsExtension } from "@modelcontextprotocol/server/ext/events";
import { serveMcpHttp } from "../test/http-fixture.ts";
import { plurnkJsonSchemaValidator } from "./server/ToolCatalog.ts";
import {
    Problems,
    type CredentialAuthority,
} from "@plurnk/plurnk-contracts";
import type { ApplicationPort, HttpRouteHandler } from "@plurnk/plurnk-contracts/port";
import ServerConnection from "./client.ts";
import {
    canonicalJson,
    decodeWebhookSecret,
    deriveSubscriptionId,
    eventsCapabilityOf,
    generateWebhookSecret,
    signWebhookPayload,
    verifyWebhookSignature,
    type EventOccurrence,
} from "./events.ts";
import McpResources from "./McpResources.ts";
import McpServerModule from "./McpServerModule.ts";
import {
    MCP_ERROR_CALLBACK_ENDPOINT,
    MCP_ERROR_FORBIDDEN,
    MCP_ERROR_HEADER_MISMATCH,
    MCP_ERROR_NOT_FOUND,
    MCP_ERROR_RESOURCE_EXHAUSTED,
    MCP_EVENTS_EXTENSION_ID,
    MCP_PROTOCOL_VERSION,
} from "./protocol.ts";
import { mcpRoutingHeaderValue, validateMcpRoutingHeaders } from "./protocolHeaders.ts";
import type { WebhookFetchFn } from "./server/EventsSurface.ts";

interface EventsHarnessOptions {
    readonly auth?: {
        readonly tokens: Readonly<Record<string, { readonly subject: string; readonly scopes?: readonly string[] }>>;
    };
    readonly webhookFetch?: WebhookFetchFn;
    readonly webhookMinTtlMs?: number;
    readonly webhookRotationGraceMs?: number;
    readonly webhookRetryBaseMs?: number;
    readonly env?: NodeJS.ProcessEnv;
}

const createEventsHarness = async (t: TestContext, options: EventsHarnessOptions = {}) => {
    const routes = new Map<string, HttpRouteHandler>();
    const eventListeners = new Set<(workspaceId: number | null, method: string, params: unknown) => void>();
    const runtimeListeners = new Set<(workspaceId: number, method: string, params: unknown) => void>();

    const workspaces = [
        { id: 1, name: "alpha", projectRoot: "/tmp/alpha", projectLabel: "alpha", archivedAt: null },
        { id: 2, name: "beta", projectRoot: "/tmp/beta", projectLabel: "beta", archivedAt: null },
    ];
    const sessions = [
        {
            id: 10,
            workspaceId: 1,
            name: "main",
            origin: "model" as const,
            parentSessionId: null,
            kind: "root" as const,
            lifecycle: "idle" as const,
            archivedAt: null,
            title: "Alpha Main",
            persona: null,
            capabilityScope: null,
            createdAt: new Date().toISOString(),
            owner: null,
        },
    ];

    const verifyToken = (token: string) => {
        const matched = options.auth?.tokens[token];
        if (matched === undefined) return null;
        return {
            subject: matched.subject,
            ...(matched.scopes !== undefined ? { scopes: matched.scopes } : {}),
        };
    };

    const credentials: CredentialAuthority = {
        publish: () => {},
        face: () =>
            options.auth === undefined
                ? null
                : {
                      issuer: () => "https://auth.example.test",
                      scopesSupported: ["acp", "session", "files:read", "files:read:1"],
                      verify: verifyToken,
                  },
        verify: (token) => (options.auth === undefined ? null : verifyToken(token)),
    };

    let boundPort = 0;
    const seam = {
        credentials,
        httpAddress: () => ({ host: "127.0.0.1", port: boundPort }),
        registerHttpRoute: (mount: string, handler: HttpRouteHandler) => {
            routes.set(mount, handler);
        },
        subscribeToEvents: (listener: (workspaceId: number | null, method: string, params: unknown) => void) => {
            eventListeners.add(listener);
            return () => eventListeners.delete(listener);
        },
        subscribeToRuntimeStream: (listener: (workspaceId: number, method: string, params: unknown) => void) => {
            runtimeListeners.add(listener);
            return () => runtimeListeners.delete(listener);
        },
        listWorkspaces: async () => workspaces,
        activateWorkspace: async () => undefined,
        listModuleActions: () => [],
        invokeModuleAction: async () => ({}),
        attachWorkspace: async (selector: { workspaceId?: number; name?: string }) => {
            const ws = workspaces.find((w) =>
                selector.workspaceId !== undefined ? w.id === selector.workspaceId : w.name === selector.name,
            );
            if (ws === undefined) {
                const problem = Problems.create("daemon:workspace", "workspace-not-found", 404, "Not found");
                throw Object.assign(new Error(problem.detail), { problem });
            }
            return {
                workspaceId: ws.id,
                workspaceName: ws.name,
                projectRoot: ws.projectRoot,
                projectLabel: ws.projectLabel,
            };
        },
        listSessions: async (workspaceId: number) => sessions.filter((s) => s.workspaceId === workspaceId),
        readSession: async (args: { workspaceId: number; identity: { id?: number; name?: string } }) =>
            sessions.find(
                (s) =>
                    s.workspaceId === args.workspaceId &&
                    (args.identity.id !== undefined ? s.id === args.identity.id : s.name === args.identity.name),
            ) ?? null,
        listPersonas: async () => [],
        readWorkspaceConfig: async () => ({}),
        readSessionConfig: async () => ({}),
        listSkills: async () => [],
        readEntry: async () => ({ status: 404 }),
        listEntries: async () => ({ status: 200, entries: [] }),
        listWorkspaceFiles: async () => ({ files: [] }),
    } as unknown as ApplicationPort;

    const env: NodeJS.ProcessEnv = {
        ...process.env,
        PLURNK_MCP_ALLOW_ORIGIN: "*",
        PLURNK_MCP_RETRY_FLOOR_MS: "250",
        PLURNK_MCP_RETRY_CEILING_MS: "1000",
        PLURNK_MCP_EVENTS_POLL_FLOOR_MS: "100",
        PLURNK_MCP_EVENTS_HEARTBEAT_MS: "500",
        PLURNK_MCP_EVENTS_BUFFER_SIZE: "32",
        PLURNK_MCP_EVENTS_MAX_SUBSCRIPTIONS: "2",
        PLURNK_MCP_EVENTS_WEBHOOK_TTL_MS: "60000",
        ...options.env,
    };

    const mod = McpServerModule.create({
        env,
        webhookFetch: options.webhookFetch,
        webhookMinTtlMs: options.webhookMinTtlMs ?? 1_000,
        webhookRotationGraceMs: options.webhookRotationGraceMs ?? 10_000,
        webhookRetryBaseMs: options.webhookRetryBaseMs ?? 10,
    });
    mod.start(seam);

    const server = createServer((req, res) => {
        const handler = routes.get("/mcp");
        if (handler === undefined) {
            res.writeHead(404).end();
            return;
        }
        void handler(req, res);
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    boundPort = (server.address() as AddressInfo).port;

    t.after(async () => {
        await mod.close();
        server.closeIdleConnections();
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
    });

    return {
        url: `http://127.0.0.1:${boundPort}/mcp`,
        env,
        emitDaemonEvent: (workspaceId: number | null, method: string, params: unknown) => {
            for (const listener of eventListeners) listener(workspaceId, method, params);
        },
        emitRuntimeEvent: (workspaceId: number, method: string, params: unknown) => {
            for (const listener of runtimeListeners) listener(workspaceId, method, params);
        },
    };
};

test("{§mcp-events}: Standard Webhooks secret validation, HMAC-SHA256 dual-signing rotation, replay window, and deterministic subscription IDs", () => {
    const secretA = generateWebhookSecret(32);
    const secretB = generateWebhookSecret(48);
    assert.ok(secretA.startsWith("whsec_"));
    const bufA = decodeWebhookSecret(secretA);
    const bufB = decodeWebhookSecret(secretB);
    assert.ok(bufA !== null && bufA.byteLength === 32);
    assert.ok(bufB !== null && bufB.byteLength === 48);

    // Invalid secrets rejected (bad prefix, too short, too long, non-base64)
    assert.equal(decodeWebhookSecret("not_whsec_abcd"), null);
    assert.equal(decodeWebhookSecret(`whsec_${Buffer.alloc(16, 1).toString("base64")}`), null);
    assert.equal(decodeWebhookSecret(`whsec_${Buffer.alloc(72, 1).toString("base64")}`), null);
    assert.equal(decodeWebhookSecret("whsec_!!!not-base64!!!"), null);

    const nowSec = 1_750_000_000;
    const rawBody = JSON.stringify({ eventId: "evt_1", name: "workspace.file.changed", data: { uri: "workspace:///a.ts" } });
    const dualHeader = signWebhookPayload([bufB, bufA], "msg_abc123", nowSec, rawBody);
    assert.equal(dualHeader.split(" ").length, 2);
    assert.equal(verifyWebhookSignature([bufA], "msg_abc123", nowSec, rawBody, dualHeader, { nowSec }), true);
    assert.equal(verifyWebhookSignature([bufB], "msg_abc123", nowSec, rawBody, dualHeader, { nowSec }), true);
    assert.equal(verifyWebhookSignature([bufA], "msg_abc123", nowSec, `${rawBody} `, dualHeader, { nowSec }), false);
    assert.equal(verifyWebhookSignature([bufA], "msg_abc123", nowSec - 301, rawBody, dualHeader, { nowSec }), false);

    // Canonical JSON & deterministic subscription IDs across key ordering
    assert.equal(canonicalJson({ b: 2, a: { y: 1, x: 0 } }), '{"a":{"x":0,"y":1},"b":2}');
    const id1 = deriveSubscriptionId("alice", "https://hooks.example/ev", "session.status.changed", { b: 2, a: 1 });
    const id2 = deriveSubscriptionId("alice", "https://hooks.example/ev", "session.status.changed", { a: 1, b: 2 });
    const idOtherPrincipal = deriveSubscriptionId("bob", "https://hooks.example/ev", "session.status.changed", { a: 1, b: 2 });
    assert.equal(id1, id2);
    assert.notEqual(id1, idOtherPrincipal);
    assert.match(id1, /^sub_[a-f0-9]{16}$/u);
});

test("{§mcp-events} {§mcp-http-server}: capability negotiation, capability-scoped events/list, SEP-2243 Mcp-Name/Mcp-Param-* header validation, and events/poll lifecycle", async (t) => {
    const h = await createEventsHarness(t, {
        auth: {
            tokens: {
                "full-token": { subject: "alice", scopes: ["acp"] },
                "files-token": { subject: "viewer", scopes: ["files:read:1"] },
            },
        },
    });

    const fullConn = new ServerConnection(
        {
            type: "streamable-http",
            url: `${h.url}/alpha`,
            headers: { authorization: "Bearer full-token" },
        },
        h.env,
        { alias: "plurnk-srv" },
    );
    const filesConn = new ServerConnection(
        {
            type: "streamable-http",
            url: `${h.url}/alpha`,
            headers: { authorization: "Bearer files-token" },
        },
        h.env,
        { alias: "plurnk-files" },
    );
    t.after(async () => {
        await Promise.allSettled([fullConn.close(), filesConn.close()]);
    });

    const fullCatalog = await fullConn.catalog();
    assert.deepEqual(eventsCapabilityOf(fullCatalog.capabilities), { listChanged: true });
    assert.deepEqual(
        (fullCatalog.events ?? []).map((e) => e.name).toSorted(),
        ["session.gate.opened", "session.message.created", "session.status.changed", "workspace.file.changed"],
    );

    const filesCatalog = await filesConn.catalog();
    assert.deepEqual(
        (filesCatalog.events ?? []).map((e) => e.name),
        ["workspace.file.changed"],
        "files-only principal sees workspace.file.changed and never session events",
    );

    // 1. Direct POST without Mcp-Name or with mismatched Mcp-Param-Session -> HTTP 400 + -32020 HeaderMismatch
    const badHeaderRes = await fetch(`${h.url}/alpha`, {
        method: "POST",
        headers: {
            authorization: "Bearer full-token",
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            "mcp-protocol-version": MCP_PROTOCOL_VERSION,
            "mcp-method": "events/poll",
        },
        body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "events/poll",
            params: {
                name: "session.status.changed",
                arguments: { session: "main" },
                cursor: null,
                _meta: { "io.modelcontextprotocol/protocolVersion": MCP_PROTOCOL_VERSION },
            },
        }),
    });
    assert.equal(badHeaderRes.status, 400);
    const badHeaderJson = (await badHeaderRes.json()) as { error?: { code?: number } };
    assert.equal(badHeaderJson.error?.code, MCP_ERROR_HEADER_MISMATCH);

    const wrongParamHeaderRes = await fetch(`${h.url}/alpha`, {
        method: "POST",
        headers: {
            authorization: "Bearer full-token",
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            "mcp-protocol-version": MCP_PROTOCOL_VERSION,
            "mcp-method": "events/poll",
            "mcp-name": mcpRoutingHeaderValue("session.status.changed"),
            "mcp-param-session": "other",
        },
        body: JSON.stringify({
            jsonrpc: "2.0",
            id: 2,
            method: "events/poll",
            params: {
                name: "session.status.changed",
                arguments: { session: "main" },
                cursor: null,
                _meta: { "io.modelcontextprotocol/protocolVersion": MCP_PROTOCOL_VERSION },
            },
        }),
    });
    assert.equal(wrongParamHeaderRes.status, 400);
    assert.equal(((await wrongParamHeaderRes.json()) as { error?: { code?: number } }).error?.code, MCP_ERROR_HEADER_MISMATCH);

    // Verify helper validates base64 sentinel names too
    assert.equal(
        validateMcpRoutingHeaders({
            headers: { "mcp-name": mcpRoutingHeaderValue("ev with unicode \u2603") },
            expectedName: "ev with unicode \u2603",
        }),
        null,
    );

    // 2. Poll bootstrap (`cursor: null`), event emission, `maxEvents` + `hasMore`, and `truncated`
    const fileEventDesc = fullCatalog.events!.find((e) => e.name === "workspace.file.changed")!;
    const statusEventDesc = fullCatalog.events!.find((e) => e.name === "session.status.changed")!;
    const bootstrap = await fullConn.pollEvents({ name: "workspace.file.changed", cursor: null }, fileEventDesc);
    assert.deepEqual(bootstrap.events, []);
    assert.equal(bootstrap.truncated, false);
    assert.equal(bootstrap.hasMore, false);
    assert.ok(bootstrap.cursor !== null);
    assert.ok(bootstrap.nextPollMs >= 100);

    h.emitRuntimeEvent(1, "log/entry", {
        entry: {
            sessionId: 10,
            op: "edit",
            scheme: "workspace",
            pathname: "src/a.ts",
            statusRx: 200,
            loopSeq: 1,
            turnSeq: 1,
            sequence: 1,
        },
    });
    h.emitRuntimeEvent(1, "log/entry", {
        entry: {
            sessionId: 10,
            op: "edit",
            scheme: "workspace",
            pathname: "src/b.ts",
            statusRx: 200,
            loopSeq: 1,
            turnSeq: 1,
            sequence: 2,
        },
    });
    h.emitDaemonEvent(1, "xyz.plurnk.loop.started", { sessionId: 10, sessionName: "main", loopId: 7 });

    const page1 = await fullConn.pollEvents(
        { name: "workspace.file.changed", cursor: bootstrap.cursor, maxEvents: 1 },
        fileEventDesc,
    );
    assert.equal(page1.events.length, 1);
    assert.equal(page1.events[0]?.data.uri, "workspace:///src/a.ts");
    assert.equal(page1.hasMore, true);

    const page2 = await fullConn.pollEvents(
        { name: "workspace.file.changed", cursor: page1.cursor, maxEvents: 10 },
        fileEventDesc,
    );
    assert.equal(page2.events.length, 1);
    assert.equal(page2.events[0]?.data.uri, "workspace:///src/b.ts");
    assert.equal(page2.hasMore, false);

    // Unknown event -> -32023 NotFound; forbidden event on files-only token -> -32024 Forbidden; invalid args -> -32602
    await assert.rejects(
        () => fullConn.pollEvents({ name: "does.not.exist", cursor: null }),
        (err: unknown) => err instanceof ProtocolError && err.code === MCP_ERROR_NOT_FOUND,
    );
    await assert.rejects(
        () => filesConn.pollEvents({ name: "session.status.changed", cursor: null }, statusEventDesc),
        (err: unknown) => err instanceof ProtocolError && err.code === MCP_ERROR_FORBIDDEN,
    );
    await assert.rejects(
        () =>
            fullConn.pollEvents(
                { name: "session.status.changed", arguments: { bogus: 123 }, cursor: null },
                statusEventDesc,
            ),
        (err: unknown) => err instanceof ProtocolError && err.code === -32602,
    );
});

test("{§mcp-events} {§mcp-http-server}: events/stream push delivery, heartbeat cursor advancement, clean abort, and xyz.plurnk.workspace.deleted termination", async (t) => {
    const h = await createEventsHarness(t, {
        env: {
            PLURNK_MCP_EVENTS_HEARTBEAT_MS: "150",
        },
    });
    const conn = new ServerConnection({ type: "streamable-http", url: `${h.url}/alpha` }, h.env, { alias: "plurnk-push" });
    t.after(async () => {
        await conn.close();
    });

    const catalog = await conn.catalog();
    const statusDesc = catalog.events!.find((e) => e.name === "session.status.changed")!;

    const received: EventOccurrence[] = [];
    let activeCount = 0;
    let heartbeatCount = 0;
    let terminatedCode: number | null = null;
    const abort = new AbortController();

    const activeReady = Promise.withResolvers<void>();
    const eventAndHbReady = Promise.withResolvers<void>();
    const streamTask = conn.streamEvents(
        { name: "session.status.changed", arguments: { session: "main" }, cursor: null, heartbeatMs: 120 },
        {
            onActive: (active) => {
                activeCount += 1;
                assert.ok(active.heartbeatMs >= 100 && active.heartbeatMs <= 150);
                activeReady.resolve();
            },
            onEvent: (ev) => {
                received.push(ev);
                if (received.length >= 1 && heartbeatCount >= 1) eventAndHbReady.resolve();
            },
            onHeartbeat: (hb) => {
                heartbeatCount += 1;
                assert.ok(typeof hb.cursor === "string");
                if (received.length >= 1 && heartbeatCount >= 1) eventAndHbReady.resolve();
            },
            onTerminated: (err) => {
                terminatedCode = err.code;
            },
        },
        statusDesc,
        abort.signal,
        { reconnect: false },
    );

    await activeReady.promise;
    h.emitDaemonEvent(1, "xyz.plurnk.loop.started", { sessionId: 10, sessionName: "main", loopId: 42 });
    await eventAndHbReady.promise;
    assert.equal(activeCount, 1);
    assert.equal(received[0]?.data.status, "running");
    assert.equal(received[0]?.data.loopId, 42);
    assert.ok(heartbeatCount >= 1);

    // Server-initiated termination on xyz.plurnk.workspace.deleted emits notifications/events/terminated
    h.emitDaemonEvent(1, "xyz.plurnk.workspace.deleted", { id: 1 });
    await streamTask;
    assert.equal(terminatedCode, MCP_ERROR_NOT_FOUND);
});

test("{§mcp-events} {§mcp-http-server}: webhook delivery, mandatory verification (challenge + .well-known), SSRF block, HMAC rotation, 410/413 non-retry, quota, and unsubscribe", async (t) => {
    const deliveredRequests: Array<{
        readonly url: string;
        readonly method: string;
        readonly headers: Record<string, string>;
        readonly body: string;
    }> = [];
    let failChallenge = false;
    let serveWellKnown = false;
    let nextDeliveryStatus = 200;

    const fakeWebhookFetch: WebhookFetchFn = async (url, init) => {
        const method = (init.method ?? "GET").toUpperCase();
        const rawHeaders = new Headers(init.headers);
        const headers: Record<string, string> = {};
        rawHeaders.forEach((v, k) => {
            headers[k.toLowerCase()] = v;
        });
        const body = typeof init.body === "string" ? init.body : "";
        deliveredRequests.push({ url, method, headers, body });

        if (url.endsWith("/.well-known/mcp-webhook-receiver.json")) {
            if (serveWellKnown) {
                return Response.json({ receivers: ["/hooks/"] }, { status: 200 });
            }
            return new Response("not found", { status: 404 });
        }
        const parsed = JSON.parse(body) as { type?: string; challenge?: string };
        if (parsed.type === "verification") {
            if (failChallenge) {
                return Response.json({ challenge: "wrong-nonce" }, { status: 200 });
            }
            return Response.json({ challenge: parsed.challenge }, { status: 200 });
        }
        return new Response("", { status: nextDeliveryStatus });
    };

    // 1. Unauthenticated server rejects events/subscribe with -32024 Forbidden
    const unauthHarness = await createEventsHarness(t, { webhookFetch: fakeWebhookFetch });
    const unauthConn = new ServerConnection(
        { type: "streamable-http", url: `${unauthHarness.url}/alpha` },
        unauthHarness.env,
        { alias: "unauth" },
    );
    t.after(async () => {
        await unauthConn.close();
    });
    const unauthCatalog = await unauthConn.catalog();
    const fileDesc = unauthCatalog.events!.find((e) => e.name === "workspace.file.changed")!;
    await assert.rejects(
        () =>
            unauthConn.subscribeWebhook(
                {
                    name: "workspace.file.changed",
                    delivery: {
                        mode: "webhook",
                        url: "https://receiver.example/hooks/a",
                        secret: generateWebhookSecret(32),
                    },
                },
                fileDesc,
            ),
        (err: unknown) => err instanceof ProtocolError && err.code === MCP_ERROR_FORBIDDEN,
    );

    // 2. Default SSRF-hardened outboundFetch blocks loopback/private callback targets with -32027 CallbackEndpointError
    const ssrfHarness = await createEventsHarness(t, {
        auth: { tokens: { tok: { subject: "alice", scopes: ["acp"] } } },
    });
    const ssrfConn = new ServerConnection(
        { type: "streamable-http", url: `${ssrfHarness.url}/alpha`, headers: { authorization: "Bearer tok" } },
        ssrfHarness.env,
        { alias: "ssrf" },
    );
    t.after(async () => {
        await ssrfConn.close();
    });
    await assert.rejects(
        () =>
            ssrfConn.subscribeWebhook(
                {
                    name: "workspace.file.changed",
                    delivery: {
                        mode: "webhook",
                        url: "https://127.0.0.1/hooks/internal",
                        secret: generateWebhookSecret(32),
                    },
                },
                fileDesc,
            ),
        (err: unknown) =>
            err instanceof ProtocolError &&
            err.code === MCP_ERROR_CALLBACK_ENDPOINT &&
            (err.data as { reason?: string } | undefined)?.reason === "connection_refused",
    );

    // 3. Authenticated webhook lifecycle with injectable receiver
    const h = await createEventsHarness(t, {
        auth: { tokens: { tok: { subject: "alice", scopes: ["acp"] } } },
        webhookFetch: fakeWebhookFetch,
    });
    const conn = new ServerConnection(
        { type: "streamable-http", url: `${h.url}/alpha`, headers: { authorization: "Bearer tok" } },
        h.env,
        { alias: "wh" },
    );
    t.after(async () => {
        await conn.close();
    });

    // Rejects http:// URL and malformed secret with -32602
    await assert.rejects(
        () =>
            conn.subscribeWebhook(
                {
                    name: "workspace.file.changed",
                    delivery: {
                        mode: "webhook",
                        url: "http://receiver.example/hooks/insecure",
                        secret: generateWebhookSecret(32),
                    },
                },
                fileDesc,
            ),
        (err: unknown) => err instanceof ProtocolError && err.code === -32602,
    );
    await assert.rejects(
        () =>
            conn.subscribeWebhook(
                {
                    name: "workspace.file.changed",
                    delivery: {
                        mode: "webhook",
                        url: "https://receiver.example/hooks/bad-secret",
                        secret: "plain-not-whsec",
                    },
                },
                fileDesc,
            ),
        (err: unknown) => err instanceof ProtocolError && err.code === -32602,
    );

    // Challenge verification failure -> -32027 CallbackEndpointError (challenge_failed)
    failChallenge = true;
    await assert.rejects(
        () =>
            conn.subscribeWebhook(
                {
                    name: "workspace.file.changed",
                    delivery: {
                        mode: "webhook",
                        url: "https://receiver.example/hooks/fail-challenge",
                        secret: generateWebhookSecret(32),
                    },
                },
                fileDesc,
            ),
        (err: unknown) =>
            err instanceof ProtocolError &&
            err.code === MCP_ERROR_CALLBACK_ENDPOINT &&
            (err.data as { reason?: string } | undefined)?.reason === "challenge_failed",
    );
    failChallenge = false;

    // Successful subscribe via signed challenge handshake + signed event delivery
    const secret1 = generateWebhookSecret(32);
    const secret1Buf = decodeWebhookSecret(secret1)!;
    deliveredRequests.length = 0;
    const sub1 = await conn.subscribeWebhook(
        {
            name: "workspace.file.changed",
            delivery: {
                mode: "webhook",
                url: "https://receiver.example/hooks/one",
                secret: secret1,
            },
            ttlMs: 30_000,
        },
        fileDesc,
    );
    assert.match(sub1.id, /^sub_[a-f0-9]{16}$/u);
    assert.ok(sub1.refreshBefore !== null);
    const verifyReq = deliveredRequests.find((r) => r.method === "POST" && r.url === "https://receiver.example/hooks/one");
    assert.ok(verifyReq !== undefined);
    assert.equal(verifyReq.headers["x-mcp-subscription-id"], sub1.id);
    assert.equal(
        verifyWebhookSignature(
            [secret1Buf],
            verifyReq.headers["webhook-id"],
            Number(verifyReq.headers["webhook-timestamp"]),
            verifyReq.body,
            verifyReq.headers["webhook-signature"],
        ),
        true,
    );

    // Secret rotation refresh returns deliveryStatus and dual-signs next delivery with new + old secrets
    const secret2 = generateWebhookSecret(32);
    const secret2Buf = decodeWebhookSecret(secret2)!;
    const refreshed = await conn.subscribeWebhook(
        {
            name: "workspace.file.changed",
            delivery: {
                mode: "webhook",
                url: "https://receiver.example/hooks/one",
                secret: secret2,
            },
            cursor: sub1.cursor,
            ttlMs: 30_000,
        },
        fileDesc,
    );
    assert.equal(refreshed.id, sub1.id);
    assert.equal(refreshed.deliveryStatus?.active, true);

    deliveredRequests.length = 0;
    h.emitRuntimeEvent(1, "log/entry", {
        entry: {
            sessionId: 10,
            op: "edit",
            scheme: "workspace",
            pathname: "src/rotated.ts",
            statusRx: 200,
        },
    });
    await new Promise((r) => setTimeout(r, 50));
    const eventDelivery = deliveredRequests.find((r) => r.method === "POST");
    assert.ok(eventDelivery !== undefined);
    assert.equal(eventDelivery.headers["webhook-signature"].split(" ").length, 2, "dual-signed during rotation grace window");
    assert.equal(
        verifyWebhookSignature(
            [secret1Buf],
            eventDelivery.headers["webhook-id"],
            Number(eventDelivery.headers["webhook-timestamp"]),
            eventDelivery.body,
            eventDelivery.headers["webhook-signature"],
        ),
        true,
    );
    assert.equal(
        verifyWebhookSignature(
            [secret2Buf],
            eventDelivery.headers["webhook-id"],
            Number(eventDelivery.headers["webhook-timestamp"]),
            eventDelivery.body,
            eventDelivery.headers["webhook-signature"],
        ),
        true,
    );

    // 410 Gone is non-retryable and does not suspend the subscription
    deliveredRequests.length = 0;
    nextDeliveryStatus = 410;
    h.emitRuntimeEvent(1, "log/entry", {
        entry: { sessionId: 10, op: "edit", scheme: "workspace", pathname: "src/gone.ts", statusRx: 200 },
    });
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(deliveredRequests.length, 1, "410 Gone is never retried");
    nextDeliveryStatus = 200;

    // .well-known/mcp-webhook-receiver.json skips challenge POST
    serveWellKnown = true;
    deliveredRequests.length = 0;
    await conn.subscribeWebhook(
        {
            name: "workspace.file.changed",
            delivery: {
                mode: "webhook",
                url: "https://gateway.example/hooks/wk",
                secret: generateWebhookSecret(32),
            },
        },
        fileDesc,
    );
    assert.equal(deliveredRequests.some((r) => r.method === "POST"), false, ".well-known consent skips challenge POST");

    // Max subscription cap (2) -> -32025 ResourceExhausted
    await assert.rejects(
        () =>
            conn.subscribeWebhook(
                {
                    name: "workspace.file.changed",
                    delivery: {
                        mode: "webhook",
                        url: "https://gateway.example/hooks/third",
                        secret: generateWebhookSecret(32),
                    },
                },
                fileDesc,
            ),
        (err: unknown) => err instanceof ProtocolError && err.code === MCP_ERROR_RESOURCE_EXHAUSTED,
    );

    // Unsubscribe removes subscription; second unsubscribe returns -32023 NotFound
    await conn.unsubscribeWebhook(
        { name: "workspace.file.changed", delivery: { url: "https://receiver.example/hooks/one" } },
        fileDesc,
    );
    await assert.rejects(
        () =>
            conn.unsubscribeWebhook(
                { name: "workspace.file.changed", delivery: { url: "https://receiver.example/hooks/one" } },
                fileDesc,
            ),
        (err: unknown) => err instanceof ProtocolError && err.code === MCP_ERROR_NOT_FOUND,
    );
});

test("{§mcp-events} {§mcp-open-work}: McpResources projects /events catalog and streams /events/<name> occurrences into PassiveStream", async (t) => {
    const h = await createEventsHarness(t);
    const conn = new ServerConnection({ type: "streamable-http", url: `${h.url}/alpha` }, h.env, { alias: "ev-proj" });
    t.after(async () => {
        await conn.close();
    });
    const catalog = await conn.catalog();
    const writtenEntries = new Map<string, { channels: Record<string, { content: string; mimetype: string }> }>();
    const appended: Array<{ target: string; content: string; mode?: string }> = [];

    const resources = new McpResources("ev-proj", conn, catalog, undefined, true, undefined, {
        append: async (args) => {
            appended.push({ target: args.target, content: args.content, mode: args.mode });
        },
        close: async () => undefined,
    });
    t.after(async () => {
        await resources.closePassiveStreams();
    });

    assert.equal(resources.claims("/events"), true);
    assert.equal(resources.claims("/events/session.status.changed"), true);

    const fakeCtx = {
        workspaceId: 1,
        sessionId: 10,
        loopId: 0,
        signal: new AbortController().signal,
        entries: {
            address: async (p: string) => `ev-proj://${p}`,
            read: async (p: string) => {
                const entry = writtenEntries.get(p);
                return entry === undefined ? { status: 404 } : { status: 200, entry };
            },
            write: async (p: string, data: { channels: Record<string, { content: string; mimetype: string }> }) => {
                writtenEntries.set(p, data);
                return { status: 200 };
            },
        },
    } as never;

    const catalogRes = await resources.prepareRepresentation(
        { pathname: "/events", target: { kind: "url", raw: "ev-proj:///events", query: null } } as never,
        fakeCtx,
    );
    assert.equal(catalogRes.status, 200);
    const indexJson = JSON.parse(writtenEntries.get("/events")!.channels.body.content) as {
        events: Array<{ name: string; address: string }>;
    };
    assert.ok(indexJson.events.some((e) => e.name === "session.status.changed"));

    const streamRes = await resources.prepareRepresentation(
        {
            pathname: "/events/session.status.changed",
            target: { kind: "url", raw: "ev-proj:///events/session.status.changed?session=main", query: "session=main" },
        } as never,
        fakeCtx,
    );
    assert.equal(streamRes.status, 200);
    await new Promise((r) => setTimeout(r, 120));
    h.emitDaemonEvent(1, "xyz.plurnk.loop.started", { sessionId: 10, sessionName: "main", loopId: 99 });
    for (let i = 0; i < 30 && appended.length === 0; i += 1) {
        await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(appended.length, 1);
    const line = JSON.parse(appended[0].content.trim()) as EventOccurrence;
    assert.equal(line.name, "session.status.changed");
    assert.equal(line.data.loopId, 99);
    assert.equal(MCP_EVENTS_EXTENSION_ID, "io.modelcontextprotocol/events");
});

test("{§mcp-events} {§mcp-http-server}: bidirectional interop with official @modelcontextprotocol/{client,server}/ext/events 2.6.0", async (t) => {
    // 1. Inbound: official 2.6.0 EventsClientExtension subscribes to Plurnk's /mcp McpServerModule (with Mcp-Name & Mcp-Param-Session).
    const h = await createEventsHarness(t);
    const sdkEventsClient = new EventsClientExtension({ pollIntervalFloorMs: 50 });
    const sdkClient = new Client(
        { name: "sdk-events-peer", version: "2.6.0" },
        { versionNegotiation: { mode: "auto" }, extensions: [sdkEventsClient] },
    );
    await sdkClient.connect(new StreamableHTTPClientTransport(new URL(`${h.url}/alpha`)));
    try {
        assert.equal(sdkEventsClient.supported, true);
        const listed = await sdkEventsClient.list();
        assert.ok(listed.events.some((e) => e.name === "session.status.changed"));

        const sub = await sdkEventsClient.subscribe({
            name: "session.status.changed",
            arguments: { session: "main" },
            delivery: "push",
        });
        const iter = sub[Symbol.asyncIterator]();
        const nextEvent = iter.next();
        h.emitDaemonEvent(1, "xyz.plurnk.loop.started", { sessionId: 10, sessionName: "main", loopId: 77 });
        const received = await nextEvent;
        assert.equal(received.done, false);
        assert.equal(received.value.name, "session.status.changed");
        assert.equal(received.value.data.loopId, 77);
        await sub.cancel();
    } finally {
        await sdkClient.close();
    }

    // 2. Outbound: Plurnk's ServerConnection + McpResources subscribes to an official 2.6.0 EventsExtension server.
    const sdkServerEvents = new EventsExtension();
    const incidentHandle = sdkServerEvents.registerEvent("incident.created", {
        description: "Incident created.",
        emitOnly: true,
        payloadSchema: fromJsonSchema<{ severity: string; summary: string }>(
            {
                type: "object",
                required: ["severity", "summary"],
                properties: {
                    severity: { type: "string" },
                    summary: { type: "string" },
                },
            },
            plurnkJsonSchemaValidator,
        ),
    });
    const upstream = await serveMcpHttp(
        t,
        createMcpHandler(() => new McpServer({ name: "upstream-events", version: "2.6.0" }, { extensions: [sdkServerEvents] })),
    );
    const conn = new ServerConnection({ type: "streamable-http", url: upstream.url }, h.env, { alias: "upstream-ev" });
    const catalog = await conn.catalog();
    const writtenEntries = new Map<string, { channels: Record<string, { content: string; mimetype: string }> }>();
    const appended: Array<{ target: string; content: string }> = [];
    const resources = new McpResources("upstream-ev", conn, catalog, undefined, true, undefined, {
        append: async (args) => {
            appended.push({ target: args.target, content: args.content });
        },
        close: async () => undefined,
    });
    try {
        const fakeCtx = {
            workspaceId: 1,
            sessionId: 10,
            loopId: 0,
            signal: new AbortController().signal,
            entries: {
                address: async (p: string) => `upstream-ev://${p}`,
                read: async (p: string) => {
                    const entry = writtenEntries.get(p);
                    return entry === undefined ? { status: 404 } : { status: 200, entry };
                },
                write: async (p: string, data: { channels: Record<string, { content: string; mimetype: string }> }) => {
                    writtenEntries.set(p, data);
                    return { status: 200 };
                },
            },
        } as never;
        const streamRes = await resources.prepareRepresentation(
            {
                pathname: "/events/incident.created",
                target: { kind: "url", raw: "upstream-ev:///events/incident.created", query: null },
            } as never,
            fakeCtx,
        );
        assert.equal(streamRes.status, 200);
        await new Promise((r) => setTimeout(r, 120));
        incidentHandle.emit({ data: { severity: "P1", summary: "tower-99" } });
        for (let i = 0; i < 30 && appended.length === 0; i += 1) {
            await new Promise((r) => setTimeout(r, 25));
        }
        assert.equal(appended.length, 1);
        const outboundEvent = JSON.parse(appended[0].content.trim()) as EventOccurrence;
        assert.equal(outboundEvent.name, "incident.created");
        assert.equal(outboundEvent.data.severity, "P1");
    } finally {
        await resources.closePassiveStreams();
        await conn.close();
    }
});
