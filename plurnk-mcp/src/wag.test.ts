import assert from "node:assert/strict";
import { generateKeyPairSync, createSign, createVerify, randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import {
    McpServer,
    WebStandardStreamableHTTPServerTransport,
    createMcpHandler,
    isLegacyRequest,
} from "@modelcontextprotocol/server";
import {
    Problems,
    type ApplicationSessionProjection,
    type CredentialAuthority,
    type CredentialFace,
    type McpServerDefinition,
    type SignedWorkloadGrant,
    type WorkloadGrantSignRequest,
    type WorkloadIdentityFace,
} from "@plurnk/plurnk-contracts";
import type { ApplicationPort } from "@plurnk/plurnk-contracts/port";
import { z } from "zod/v4";
import { preparationError } from "./attachment-runtime.ts";
import ServerConnection from "./client.ts";
import McpServerModule from "./McpServerModule.ts";
import { discoverRegistryCandidates } from "./moduleHelpers.ts";
import { registrySettings } from "./config.ts";
import { runWithWagCaller } from "./wag.ts";

const floor = {
    PLURNK_MCP_CONNECT_TIMEOUT_MS: "30000",
    PLURNK_MCP_REQUEST_TIMEOUT_MS: "30000",
    PLURNK_MCP_RETRY_FLOOR_MS: "250",
    PLURNK_MCP_RETRY_CEILING_MS: "5000",
    PLURNK_MCP_REGISTRY_AUTH: "",
    PLURNK_MCP_MAX_RESPONSE_BYTES: "67108864",
    PLURNK_MCP_TRACE_PROPAGATION: "0",
};

const createTestWorkloadSigner = (issuerUrl: string): {
    readonly face: WorkloadIdentityFace;
    verifyAssertion: (jwt: string) => Record<string, unknown>;
} => {
    const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const publicJwk = {
        ...publicKey.export({ format: "jwk" }),
        kid: "wag-test-kid",
        alg: "ES256",
        use: "sig",
    };

    const signGrant = async (req: WorkloadGrantSignRequest): Promise<SignedWorkloadGrant> => {
        const nowSec = Math.floor(Date.now() / 1000);
        const expiresAt = (nowSec + (req.ttlSeconds ?? 300)) * 1000;
        const jti = randomUUID();
        const header = Buffer.from(
            JSON.stringify({ alg: "ES256", typ: "oauth-wag+jwt", kid: "wag-test-kid" }),
        ).toString("base64url");
        const payload = Buffer.from(
            JSON.stringify({
                iss: issuerUrl,
                sub: req.subject,
                aud: req.audience,
                iat: nowSec,
                exp: Math.floor(expiresAt / 1000),
                jti,
                ...(req.scope === undefined ? {} : { scope: req.scope }),
            }),
        ).toString("base64url");
        const input = `${header}.${payload}`;
        const sig = createSign("SHA256")
            .update(input)
            .sign({ key: privateKey, dsaEncoding: "ieee-p1363" })
            .toString("base64url");
        return {
            assertion: `${input}.${sig}`,
            issuer: issuerUrl,
            subject: req.subject,
            audience: req.audience,
            jti,
            expiresAt,
        };
    };

    const verifyAssertion = (jwt: string): Record<string, unknown> => {
        const parts = jwt.split(".");
        assert.equal(parts.length, 3);
        const [rawHeader = "", rawClaims = "", rawSig = ""] = parts;
        const header = JSON.parse(Buffer.from(rawHeader, "base64url").toString("utf8")) as Record<string, unknown>;
        assert.equal(header.typ, "oauth-wag+jwt");
        assert.equal(header.alg, "ES256");
        const ok = createVerify("SHA256")
            .update(`${rawHeader}.${rawClaims}`)
            .verify({ key: publicKey, dsaEncoding: "ieee-p1363" }, Buffer.from(rawSig, "base64url"));
        assert.equal(ok, true, "ES256 WAG signature must verify");
        return JSON.parse(Buffer.from(rawClaims, "base64url").toString("utf8")) as Record<string, unknown>;
    };

    return {
        face: {
            issuer: () => issuerUrl,
            jwks: async () => ({ keys: [publicJwk] }),
            signGrant,
        },
        verifyAssertion,
    };
};

const readBody = async (req: IncomingMessage): Promise<Buffer> => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    return Buffer.concat(chunks);
};

test("{§mcp-wag} outbound WAG discovers metadata, exchanges ES256 assertions per session subject, isolates stateful Mcp-Session-Id connections, and classifies rejected grants", async (t) => {
    const signer = createTestWorkloadSigner("https://agent-a.example");
    const issuedTokens = new Map<string, { readonly sub: string; readonly scope: string; revoked?: boolean }>();
    const tokenRequests: Array<{ readonly sub: string; readonly aud: string; readonly resource: string; readonly scope: string; readonly clientId: string | null }> = [];
    let rejectAllGrants = false;
    let hideWellKnownPrm = false;

    const statelessMcp = createMcpHandler(
        () => {
            const server = new McpServer(
                { name: "wag-fixture", version: "1.0.0" },
                { capabilities: { resources: {} } },
            );
            server.registerTool(
                "whoami",
                { description: "Echo authenticated workload subject.", inputSchema: z.object({}) },
                async () => ({
                    content: [{ type: "text", text: currentRequestSubject }],
                }),
            );
            server.registerResource(
                "caller-profile",
                "wag:///caller",
                { title: "Caller", mimeType: "text/plain" },
                async (uri) => ({
                    contents: [{ uri: uri.href, mimeType: "text/plain", text: `resource:${currentRequestSubject}` }],
                }),
            );
            return server;
        },
        { legacy: "reject", responseMode: "auto", keepAliveMs: 0 },
    );

    const statefulTransports = new Map<string, { transport: WebStandardStreamableHTTPServerTransport; boundSub: string }>();
    let currentRequestSubject = "anonymous";
    let origin = "";

    const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
        const url = new URL(req.url ?? "/", origin || "http://127.0.0.1");
        if (url.pathname === "/.well-known/oauth-protected-resource" || url.pathname.startsWith("/.well-known/oauth-protected-resource/")) {
            if (hideWellKnownPrm) {
                res.writeHead(404).end();
                return;
            }
            const resourceSuffix = url.pathname.slice("/.well-known/oauth-protected-resource".length);
            res.writeHead(200, { "content-type": "application/json" });
            res.end(
                JSON.stringify({
                    resource: `${origin}${resourceSuffix || "/mcp"}`,
                    authorization_servers: [origin],
                }),
            );
            return;
        }
        if (url.pathname === "/custom-prm") {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(
                JSON.stringify({
                    resource: `${origin}/challenge-mcp`,
                    authorization_servers: [`${origin}/custom-as`],
                }),
            );
            return;
        }
        if (
            url.pathname === "/.well-known/oauth-authorization-server" ||
            url.pathname === "/.well-known/oauth-authorization-server/custom-as"
        ) {
            if (hideWellKnownPrm && url.pathname === "/.well-known/oauth-authorization-server") {
                res.writeHead(404).end();
                return;
            }
            const asIssuer = url.pathname.endsWith("/custom-as") ? `${origin}/custom-as` : origin;
            res.writeHead(200, { "content-type": "application/json" });
            res.end(
                JSON.stringify({
                    issuer: asIssuer,
                    token_endpoint: `${origin}/auth/token`,
                    grant_types_supported: ["urn:ietf:params:oauth:grant-type:jwt-bearer"],
                }),
            );
            return;
        }
        if (url.pathname === "/auth/token" && req.method === "POST") {
            const raw = (await readBody(req)).toString("utf8");
            const form = new URLSearchParams(raw);
            assert.equal(form.get("grant_type"), "urn:ietf:params:oauth:grant-type:jwt-bearer");
            if (rejectAllGrants) {
                res.writeHead(400, { "content-type": "application/json" });
                res.end(JSON.stringify({ error: "invalid_grant", error_description: "untrusted workload" }));
                return;
            }
            const claims = signer.verifyAssertion(form.get("assertion") ?? "");
            const sub = typeof claims.sub === "string" ? claims.sub : "";
            const scope = form.get("scope") ?? (typeof claims.scope === "string" ? claims.scope : "");
            tokenRequests.push({
                sub,
                aud: typeof claims.aud === "string" ? claims.aud : "",
                resource: form.get("resource") ?? "",
                scope,
                clientId: form.get("client_id"),
            });
            const accessToken = `at_${randomUUID()}`;
            issuedTokens.set(accessToken, { sub, scope });
            res.writeHead(200, { "content-type": "application/json" });
            res.end(
                JSON.stringify({
                    access_token: accessToken,
                    token_type: "Bearer",
                    expires_in: 300,
                    ...(scope.length > 0 ? { scope } : {}),
                }),
            );
            return;
        }

        if (url.pathname === "/mcp" || url.pathname === "/challenge-mcp" || url.pathname === "/legacy-mcp") {
            const authHeader = req.headers.authorization ?? "";
            const bearer = authHeader.startsWith("Bearer ") ? authHeader.slice("Bearer ".length).trim() : "";
            const record = issuedTokens.get(bearer);
            if (record === undefined || record.revoked === true) {
                const challenge =
                    url.pathname === "/challenge-mcp"
                        ? `Bearer realm="wag", resource_metadata="${origin}/custom-prm", scope="mcp:challenge"`
                        : `Bearer realm="wag", resource_metadata="${origin}/.well-known/oauth-protected-resource${url.pathname}"`;
                res.writeHead(401, { "www-authenticate": challenge }).end();
                return;
            }
            currentRequestSubject = record.sub;
            const body = await readBody(req);
            const headers = new Headers();
            for (const [k, v] of Object.entries(req.headers)) {
                if (typeof v === "string") headers.set(k, v);
            }
            const webReq = new Request(`${origin}${url.pathname}`, {
                method: req.method ?? "POST",
                headers,
                ...(body.byteLength > 0 ? { body: new Uint8Array(body) } : {}),
            });

            const writeWebRes = async (webRes: Response): Promise<void> => {
                const resHeaders: Record<string, string> = {};
                webRes.headers.forEach((v, k) => {
                    resHeaders[k] = v;
                });
                res.writeHead(webRes.status, resHeaders);
                if (webRes.body === null) {
                    res.end();
                    return;
                }
                const reader = webRes.body.getReader();
                req.once("close", () => {
                    void reader.cancel().catch(() => undefined);
                });
                try {
                    while (true) {
                        const { value, done } = await reader.read();
                        if (done || res.writableEnded || res.destroyed) break;
                        res.write(Buffer.from(value));
                    }
                } finally {
                    if (!res.writableEnded && !res.destroyed) res.end();
                }
            };

            if (url.pathname === "/legacy-mcp") {
                if (req.method === "GET") {
                    res.writeHead(405, { allow: "POST, DELETE" }).end();
                    return;
                }
                const parsedBody: unknown = body.byteLength > 0 ? JSON.parse(body.toString("utf8")) : undefined;
                if (!(await isLegacyRequest(webReq, parsedBody))) {
                    res.writeHead(400, { "content-type": "application/json" });
                    res.end(
                        JSON.stringify({
                            jsonrpc: "2.0",
                            id: null,
                            error: { code: -32601, message: "Legacy 2025 server does not support 2026 envelope" },
                        }),
                    );
                    return;
                }
                const sid = req.headers["mcp-session-id"];
                if (typeof sid === "string" && sid.length > 0) {
                    const entry = statefulTransports.get(sid);
                    if (entry === undefined || entry.boundSub !== record.sub) {
                        res.writeHead(403).end("session subject mismatch");
                        return;
                    }
                    await writeWebRes(await entry.transport.handleRequest(webReq));
                    return;
                }
                const legacyServer = new McpServer({ name: "legacy-wag", version: "1.0.0" });
                const boundSub = record.sub;
                legacyServer.registerTool(
                    "session_whoami",
                    { description: "Stateful whoami.", inputSchema: z.object({}) },
                    async () => ({
                        content: [{ type: "text", text: `stateful:${boundSub}` }],
                    }),
                );
                const transport = new WebStandardStreamableHTTPServerTransport({
                    enableJsonResponse: true,
                    sessionIdGenerator: () => `sid-${randomUUID()}`,
                    onsessioninitialized: (newSid) => {
                        statefulTransports.set(newSid, { transport, boundSub });
                    },
                });
                await legacyServer.connect(transport);
                await writeWebRes(await transport.handleRequest(webReq));
                return;
            }

            await writeWebRes(await statelessMcp.fetch(webReq));
            return;
        }
        res.writeHead(404).end();
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(async () => {
        for (const { transport } of statefulTransports.values()) {
            await transport.close().catch(() => undefined);
        }
        await statelessMcp.close();
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
    });
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    // 1. Stateless Streamable HTTP: per-session workload subject tokens, no client_id, cache reuse, and resource cache bypass
    const wagDef: McpServerDefinition = {
        type: "streamable-http",
        url: `${origin}/mcp`,
        authorization: {
            type: "wag",
            scope: "session:1 files:read:1",
            issuer: origin,
        },
    };
    const conn = new ServerConnection(wagDef, floor, {
        alias: "peer",
        workloadIdentity: () => signer.face,
        defaultWorkloadSubject: "agent/ws1-runtime",
    });
    t.after(() => conn.close());

    const catalog = await conn.catalog();
    assert.equal(catalog.tools.length, 1);
    assert.equal(tokenRequests.length, 1);
    assert.equal(tokenRequests[0]?.sub, "agent/ws1-runtime");
    assert.equal(tokenRequests[0]?.clientId, null);
    assert.equal(tokenRequests[0]?.resource, `${origin}/mcp`);

    const alpha1 = await runWithWagCaller("agent/session-alpha", () => conn.callTool("whoami", {}));
    const alpha2 = await runWithWagCaller("agent/session-alpha", () => conn.callTool("whoami", {}));
    const beta1 = await runWithWagCaller("agent/session-beta", () => conn.callTool("whoami", {}));
    assert.equal((alpha1.content[0] as { text: string }).text, "agent/session-alpha");
    assert.equal((alpha2.content[0] as { text: string }).text, "agent/session-alpha");
    assert.equal((beta1.content[0] as { text: string }).text, "agent/session-beta");
    assert.equal(
        tokenRequests.filter((r) => r.sub === "agent/session-alpha").length,
        1,
        "cached token for session-alpha must be reused across calls",
    );
    assert.equal(tokenRequests.filter((r) => r.sub === "agent/session-beta").length, 1);

    // Resource reads bypass SEP-2549 client cache so private per-subject contents never bleed across sessions
    const resAlpha = await runWithWagCaller("agent/session-alpha", () => conn.readResource("wag:///caller"));
    const resBeta = await runWithWagCaller("agent/session-beta", () => conn.readResource("wag:///caller"));
    assert.equal((resAlpha.contents[0] as { text: string }).text, "resource:agent/session-alpha");
    assert.equal((resBeta.contents[0] as { text: string }).text, "resource:agent/session-beta");

    // Token revocation triggers onUnauthorized invalidation + fresh WAG exchange
    for (const [, meta] of issuedTokens) {
        if (meta.sub === "agent/session-alpha") meta.revoked = true;
    }
    const alphaAfterRevoke = await runWithWagCaller("agent/session-alpha", () => conn.callTool("whoami", {}));
    assert.equal((alphaAfterRevoke.content[0] as { text: string }).text, "agent/session-alpha");
    assert.equal(tokenRequests.filter((r) => r.sub === "agent/session-alpha").length, 2);

    // 2. 401 WWW-Authenticate resource_metadata challenge discovery when default well-known PRM is absent
    hideWellKnownPrm = true;
    const challengeConn = new ServerConnection(
        {
            type: "streamable-http",
            url: `${origin}/challenge-mcp`,
            authorization: { type: "wag" },
        },
        floor,
        {
            alias: "challenged",
            workloadIdentity: () => signer.face,
            defaultWorkloadSubject: "agent/challenged-default",
        },
    );
    t.after(() => challengeConn.close());
    const challengeRes = await runWithWagCaller("agent/challenged-caller", () =>
        challengeConn.callTool("whoami", {}),
    );
    assert.equal((challengeRes.content[0] as { text: string }).text, "agent/challenged-caller");
    assert.ok(tokenRequests.some((r) => r.sub === "agent/challenged-caller" && r.scope === "mcp:challenge"));
    hideWellKnownPrm = false;

    // 3. Legacy 2025 stateful Mcp-Session-Id servers isolate transports per workload subject
    const legacyConn = new ServerConnection(
        {
            type: "streamable-http",
            url: `${origin}/legacy-mcp`,
            authorization: { type: "wag" },
        },
        floor,
        {
            alias: "legacy",
            workloadIdentity: () => signer.face,
            defaultWorkloadSubject: "agent/legacy-default",
        },
    );
    t.after(() => legacyConn.close());
    const legA = await runWithWagCaller("agent/legacy-a", () => legacyConn.callTool("session_whoami", {}));
    const legB = await runWithWagCaller("agent/legacy-b", () => legacyConn.callTool("session_whoami", {}));
    assert.equal((legA.content[0] as { text: string }).text, "stateful:agent/legacy-a");
    assert.equal((legB.content[0] as { text: string }).text, "stateful:agent/legacy-b");
    assert.ok(statefulTransports.size >= 3, "default + legacy-a + legacy-b each hold an isolated Mcp-Session-Id");

    // 4. Rejected WAG grant classifies as 502 oauth-wag-failed (non-retryable)
    rejectAllGrants = true;
    const rejectedDef: McpServerDefinition = {
        type: "streamable-http",
        url: `${origin}/mcp`,
        authorization: { type: "wag", issuer: origin },
    };
    const rejectedConn = new ServerConnection(rejectedDef, floor, {
        alias: "rejected",
        workloadIdentity: () => signer.face,
        defaultWorkloadSubject: "agent/rejected",
    });
    t.after(() => rejectedConn.close());
    let caught: unknown;
    try {
        await rejectedConn.catalog();
    } catch (err) {
        caught = err;
    }
    assert.ok(caught !== undefined);
    const actionErr = preparationError("rejected", rejectedDef, rejectedDef.authorization, caught);
    assert.equal(actionErr.problem.status, 502);
    assert.match(actionErr.problem.type, /oauth-wag-failed/u);
    assert.equal(actionErr.problem.retryable, false);
});

test("{§mcp-http-server} {§session-capability-scope} inbound /mcp enforces attenuated session[:<wsId>] capability ceilings across route resolution, tools/list, tools/call, and resources/read", async (t) => {
    const routes = new Map<string, (req: IncomingMessage, res: ServerResponse) => Promise<void> | void>();
    const sessions: Array<ApplicationSessionProjection & { workspaceId: number }> = [
        {
            id: 1,
            workspaceId: 1,
            name: "user",
            createdAt: "2026-12-13T00:00:00.000Z",
            origin: "model",
            owner: "acp://operator",
            parentSessionId: null,
            kind: "root",
            lifecycle: "idle",
            archivedAt: null,
            capabilityScope: null,
            workloadSubject: "agent/ws1-user",
        },
    ];
    const dispatchedScopes: Array<readonly string[] | null | undefined> = [];

    let portNum = 0;
    const face: CredentialFace = {
        issuer: () => `http://127.0.0.1:${portNum}`,
        scopesSupported: ["openid", "acp", "session", "files:read", "files:write", "exec", "mcp", "net"],
        verify: async (token) => {
            if (token === "wag-ws1-read") {
                return {
                    subject: "agent/peer-alpha",
                    scopes: ["session:1", "files:read:1"],
                    expiresAt: Date.now() + 60_000,
                };
            }
            if (token === "wag-ws1-nofiles") {
                return {
                    subject: "agent/peer-nofiles",
                    scopes: ["session:1"],
                    expiresAt: Date.now() + 60_000,
                };
            }
            if (token === "files-only") {
                return {
                    subject: "viewer",
                    scopes: ["files:read:1"],
                    expiresAt: Date.now() + 60_000,
                };
            }
            return null;
        },
    };
    const credentials: CredentialAuthority = {
        publish: () => {},
        face: () => face,
        verify: (tok) => face.verify(tok),
    };

    const seam = {
        credentials,
        httpAddress: () => ({ host: "127.0.0.1", port: portNum }),
        registerHttpRoute: (prefix: string, handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> | void) => {
            routes.set(prefix, handler);
        },
        subscribeToEvents: () => () => {},
        listModuleActions: () => [],
        attachWorkspace: async (q: { workspaceId?: number; name?: string }) => {
            if (q.workspaceId === 1 || q.name === "default") {
                return { workspaceId: 1, workspaceName: "default", projectRoot: null, projectLabel: "default" };
            }
            if (q.workspaceId === 2 || q.name === "other") {
                return { workspaceId: 2, workspaceName: "other", projectRoot: null, projectLabel: "other" };
            }
            const err = new Error("Not found");
            Object.assign(err, { problem: Problems.create("core", "workspace-not-found", 404, "Not found") });
            throw err;
        },
        listWorkspaces: async () => [
            { id: 1, name: "default", projectRoot: null, projectLabel: "default", createdAt: "", archivedAt: null },
            { id: 2, name: "other", projectRoot: null, projectLabel: "other", createdAt: "", archivedAt: null },
        ],
        createWorkspace: async () => {
            throw new Error("createWorkspace must not be called by attenuated tokens");
        },
        activateWorkspace: async () => {},
        listSessions: async (wsId: number) => sessions.filter((s) => s.workspaceId === wsId),
        readSession: async ({ workspaceId, identity }: { workspaceId: number; identity: { id?: number; name?: string } }) =>
            sessions.find(
                (s) =>
                    s.workspaceId === workspaceId &&
                    (identity.id !== undefined ? s.id === identity.id : s.name === identity.name),
            ) ?? null,
        createSession: async ({ workspaceId, name, capabilityScope }: { workspaceId: number; name?: string; capabilityScope?: readonly string[] | null }) => {
            const created: ApplicationSessionProjection & { workspaceId: number } = {
                id: sessions.length + 1,
                workspaceId,
                name: name ?? `s-${sessions.length + 1}`,
                createdAt: "2026-12-13T00:00:00.000Z",
                origin: "model",
                owner: "acp://operator",
                parentSessionId: null,
                kind: "root",
                lifecycle: "idle",
                archivedAt: null,
                capabilityScope: capabilityScope ?? null,
                workloadSubject: `agent/s-${sessions.length + 1}`,
            };
            sessions.push(created);
            dispatchedScopes.push(created.capabilityScope);
            return { sessionId: created.id, sessionName: created.name };
        },
        messageAdmission: async () => "new" as const,
        runLoop: async () => ({
            status: 200,
            action: "published_passive" as const,
            loopId: 1,
            resource: "message://sandbox/1",
        }),
        readEntry: async ({ target }: { target: string }) => {
            if (target === "workspace:///readme.md") {
                return {
                    status: 200,
                    entry: {
                        channels: {
                            body: { content: "hello wag", contentOffset: 0, contentLength: 9, mimetype: "text/markdown", weight: 1, state: "static" },
                        },
                    },
                };
            }
            return { status: 404, entry: null, problem: Problems.create("scheme", "not-found", 404, "Not found") };
        },
        findEntries: async () => ({ status: 200, entries: [] }),
        readLog: async () => [],
        readStreams: async () => [],
        readMessages: async () => [],
        readOpenMessages: async () => [],
        readInbox: async () => [],
        listSessionLoops: async () => [],
        pendingProposals: async () => [],
        pendingClientInteractions: async () => [],
        cancelSession: async () => {},
    } as unknown as ApplicationPort;

    const mcpServerMod = McpServerModule.create();
    mcpServerMod.start(seam);

    const httpSrv = createServer(async (req, res) => {
        const handler = routes.get("/mcp");
        if (handler !== undefined) {
            await handler(req, res);
            return;
        }
        res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => httpSrv.listen(0, "127.0.0.1", resolve));
    portNum = (httpSrv.address() as AddressInfo).port;
    t.after(async () => {
        await mcpServerMod.close();
        httpSrv.closeAllConnections();
        await new Promise<void>((resolve) => httpSrv.close(() => resolve()));
    });

    // 1. Passive files:read:1 token without session authority is admitted on /mcp/1 with tools: [] and reads workspace:///readme.md, while /mcp/1/sandbox rejects 403
    const filesClient = new Client({ name: "wag-files-only", version: "1.0.0" });
    const filesTransport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${portNum}/mcp/1`), {
        requestInit: { headers: { authorization: "Bearer files-only" } },
    });
    t.after(() => filesClient.close());
    await filesClient.connect(filesTransport);
    assert.deepEqual((await filesClient.listTools()).tools, []);
    const passiveRead = await filesClient.readResource({ uri: "workspace:///readme.md" });
    assert.equal((passiveRead.contents[0] as { text: string }).text, "hello wag");

    const filesPinAttempt = await fetch(`http://127.0.0.1:${portNum}/mcp/1/sandbox`, {
        method: "POST",
        headers: {
            authorization: "Bearer files-only",
            "content-type": "application/json",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    assert.equal(filesPinAttempt.status, 403);

    // 2. Cross-workspace /mcp/2, missing workspace /mcp/missing, and over-privileged /mcp/1/user all fail 403
    for (const forbiddenPath of ["/mcp/2", "/mcp/missing", "/mcp/1/user"]) {
        const res = await fetch(`http://127.0.0.1:${portNum}${forbiddenPath}`, {
            method: "POST",
            headers: {
                authorization: "Bearer wag-ws1-read",
                "content-type": "application/json",
            },
            body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
        });
        assert.equal(res.status, 403, `expected 403 on ${forbiddenPath}`);
    }

    // 3. Attenuated /mcp/1/sandbox exposes singular `[send]` without eager session creation, then lazily creates sandbox with capabilityScope: ["files:read"] on send
    const client = new Client({ name: "wag-peer", version: "1.0.0" });
    const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${portNum}/mcp/1/sandbox`), {
        requestInit: { headers: { authorization: "Bearer wag-ws1-read" } },
    });
    t.after(() => client.close());
    await client.connect(transport);

    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((tool) => tool.name), ["send"]);
    assert.equal(
        sessions.find((s) => s.name === "sandbox"),
        undefined,
        "tools/list must not eagerly create sandbox session",
    );

    const sendRes = await client.callTool({ name: "send", arguments: { text: "hello", reply: false } });
    assert.equal(sendRes.isError, undefined);
    const createdSandbox = sessions.find((s) => s.name === "sandbox");
    assert.deepEqual(createdSandbox?.capabilityScope, ["files:read"]);
    assert.deepEqual(dispatchedScopes.at(-1), ["files:read"]);

    const wsRead = await client.readResource({ uri: "workspace:///readme.md" });
    assert.equal((wsRead.contents[0] as { text: string }).text, "hello wag");

    // 4. Black-box `session:1` token without `files:read` lists `[send]` and is refused `workspace:///` over resources/read
    const noFilesClient = new Client({ name: "wag-nofiles", version: "1.0.0" });
    const noFilesTransport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${portNum}/mcp/1`), {
        requestInit: { headers: { authorization: "Bearer wag-ws1-nofiles" } },
    });
    t.after(() => noFilesClient.close());
    await noFilesClient.connect(noFilesTransport);
    assert.deepEqual((await noFilesClient.listTools()).tools.map((tool) => tool.name), ["send"]);
    await assert.rejects(
        () => noFilesClient.readResource({ uri: "workspace:///readme.md" }),
        /files:read/u,
    );
    await filesClient.close();
    await noFilesClient.close();
    await client.close();
});

test("{§mcp-module} {§mcp-wag} {§mcp-configuration}: authenticated MCP Registry discovery supports bearer and WAG 401 token exchange and preserves oauth and wag remote hints", async (t) => {
    const signer = createTestWorkloadSigner("https://agent-a.example");
    let registryOrigin = "";
    let hideRootWellKnown = false;
    const seenAuthHeaders: string[] = [];
    const registryServer = createServer(async (req, res) => {
        const url = new URL(req.url ?? "/", registryOrigin || "http://127.0.0.1");
        if (url.pathname === "/prm") {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(
                JSON.stringify({
                    resource: `${registryOrigin}/v0.1/servers`,
                    authorization_servers: [`${registryOrigin}/custom-as`],
                }),
            );
            return;
        }
        if (url.pathname === "/.well-known/oauth-authorization-server") {
            if (hideRootWellKnown) {
                res.writeHead(404).end();
                return;
            }
            res.writeHead(200, { "content-type": "application/json" });
            res.end(
                JSON.stringify({
                    issuer: registryOrigin,
                    token_endpoint: `${registryOrigin}/token`,
                    grant_types_supported: ["urn:ietf:params:oauth:grant-type:jwt-bearer"],
                }),
            );
            return;
        }
        if (
            url.pathname === "/.well-known/oauth-authorization-server/custom-as" ||
            url.pathname === "/custom-as/.well-known/oauth-authorization-server"
        ) {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(
                JSON.stringify({
                    issuer: `${registryOrigin}/custom-as`,
                    token_endpoint: `${registryOrigin}/token`,
                    grant_types_supported: ["urn:ietf:params:oauth:grant-type:jwt-bearer"],
                }),
            );
            return;
        }
        if (url.pathname === "/token" && req.method === "POST") {
            const params = new URLSearchParams((await readBody(req)).toString("utf8"));
            assert.equal(params.get("grant_type"), "urn:ietf:params:oauth:grant-type:jwt-bearer");
            const claims = signer.verifyAssertion(params.get("assertion") ?? "");
            assert.equal(claims.sub, "agent/daemon");
            assert.equal(claims.scope, "registry:read");
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ access_token: "wag-registry-at", token_type: "Bearer", expires_in: 300 }));
            return;
        }
        if (url.pathname === "/v0.1/servers") {
            const auth = req.headers.authorization ?? "";
            seenAuthHeaders.push(auth);
            if (auth !== "Bearer static-reg-secret" && auth !== "Bearer wag-registry-at") {
                res.writeHead(401, {
                    "www-authenticate": `Bearer realm="registry", resource_metadata="${registryOrigin}/prm"`,
                    "content-type": "application/json",
                });
                res.end(JSON.stringify({ error: "unauthorized" }));
                return;
            }
            res.writeHead(200, { "content-type": "application/json" });
            res.end(
                JSON.stringify({
                    servers: [
                        {
                            server: {
                                name: "io.plurnk/peer-specialist",
                                version: "1.0.0",
                                description: "Peer specialist over WAG",
                                remotes: [
                                    {
                                        type: "streamable-http",
                                        url: "https://peer.example/mcp/triage",
                                        headers: [{ name: "Authorization", isRequired: true, isSecret: true }],
                                        authorization: {
                                            type: "wag",
                                            issuer: "https://auth.example",
                                            scope: "session:1 files:read:1",
                                        },
                                    },
                                ],
                            },
                        },
                        {
                            server: {
                                name: "io.plurnk/docs-portal",
                                version: "2.1.0",
                                description: "Docs portal over OAuth CIMD",
                                remotes: [
                                    {
                                        type: "streamable-http",
                                        url: "https://docs.example/mcp",
                                        authentication: {
                                            type: "oauth2",
                                            issuer: "https://auth.example",
                                            clientMetadataUrl: "https://plurnk.example/oauth/client.json",
                                            scope: "docs:read",
                                        },
                                    },
                                ],
                            },
                        },
                    ],
                }),
            );
            return;
        }
        res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => registryServer.listen(0, "127.0.0.1", () => resolve()));
    const regPort = (registryServer.address() as AddressInfo).port;
    registryOrigin = `http://127.0.0.1:${regPort}`;
    t.after(() => new Promise<void>((resolve) => registryServer.close(() => resolve())));

    const baseEnv = {
        ...floor,
        PLURNK_MCP_WORKSPACE_TRANSPORTS: "stdio,streamable-http",
        PLURNK_MCP_PUBLIC_ONLY: "0",
        PLURNK_MCP_HTTPS_ONLY: "0",
        PLURNK_MCP_REGISTRY_URL: registryOrigin,
        PLURNK_MCP_REGISTRY_LIMIT: "20",
    };

    // 1. Symbolic bearer reference expands from operatorEnvironment and preserves wag + oauth remote definitions
    const bearerSettings = registrySettings({
        ...baseEnv,
        PLURNK_MCP_REGISTRY_AUTH: "${MCP_REGISTRY_TOKEN}",
    });
    const bearerPage = await discoverRegistryCandidates(
        baseEnv,
        {},
        {
            url: bearerSettings.url!,
            limit: bearerSettings.limit,
            auth: bearerSettings.auth,
            operatorEnvironment: () => ({ MCP_REGISTRY_TOKEN: "static-reg-secret" }),
        },
    );
    assert.equal(bearerPage.candidates.length, 2);
    assert.deepEqual(bearerPage.candidates[0]?.definition, {
        type: "streamable-http",
        url: "https://peer.example/mcp/triage",
        authorization: {
            type: "wag",
            issuer: "https://auth.example",
            scope: "session:1 files:read:1",
        },
    });
    assert.doesNotMatch(bearerPage.candidates[0]?.summary ?? "", /Needs the Authorization header/u);
    assert.deepEqual(bearerPage.candidates[1]?.definition, {
        type: "streamable-http",
        url: "https://docs.example/mcp",
        authorization: {
            type: "oauth",
            issuer: "https://auth.example",
            clientMetadataUrl: "https://plurnk.example/oauth/client.json",
            scope: "docs:read",
        },
    });

    // 2. WAG registry auth handles both pre-emptive AS discovery and 401 WWW-Authenticate RFC 9728 discovery + token caching
    seenAuthHeaders.length = 0;
    const wagSettings = registrySettings({
        ...baseEnv,
        PLURNK_MCP_REGISTRY_AUTH: JSON.stringify({ type: "wag", scope: "registry:read" }),
    });
    const wagPreemptiveRegistry = {
        url: wagSettings.url!,
        limit: wagSettings.limit,
        auth: wagSettings.auth,
        getWorkloadIdentity: () => signer.face,
    };
    const wagPreemptivePage = await discoverRegistryCandidates(baseEnv, {}, wagPreemptiveRegistry);
    assert.equal(wagPreemptivePage.candidates.length, 2);
    assert.deepEqual(seenAuthHeaders, ["Bearer wag-registry-at"]);

    hideRootWellKnown = true;
    seenAuthHeaders.length = 0;
    const wagChallengeRegistry = {
        url: wagSettings.url!,
        limit: wagSettings.limit,
        auth: wagSettings.auth,
        getWorkloadIdentity: () => signer.face,
    };
    const wagPage1 = await discoverRegistryCandidates(baseEnv, {}, wagChallengeRegistry);
    assert.equal(wagPage1.candidates.length, 2);
    assert.deepEqual(seenAuthHeaders, ["", "Bearer wag-registry-at"]);

    const wagPage2 = await discoverRegistryCandidates(baseEnv, {}, wagChallengeRegistry);
    assert.equal(wagPage2.candidates.length, 2);
    assert.deepEqual(seenAuthHeaders, ["", "Bearer wag-registry-at", "Bearer wag-registry-at"]);

    // 3. PLURNK_MCP_HOSTS filters candidates whose authorization.issuer falls outside allowed hosts
    const hostFiltered = await discoverRegistryCandidates(
        { ...baseEnv, PLURNK_MCP_HOSTS: JSON.stringify(["peer.example"]) },
        {},
        wagChallengeRegistry,
    );
    assert.deepEqual(hostFiltered.candidates, []);
});
