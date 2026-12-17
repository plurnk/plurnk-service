import assert from "node:assert/strict";
import { createSign, createVerify, generateKeyPairSync, randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import {
    McpServer,
    WebStandardStreamableHTTPServerTransport,
    createMcpHandler,
    isLegacyRequest,
} from "@modelcontextprotocol/server";
import type { McpServerDefinition } from "@plurnk/plurnk-contracts";
import { z } from "zod/v4";
import { preparationError } from "./attachment-runtime.ts";
import ServerConnection from "./client.ts";
import { EmaExchangeError } from "./ema.ts";
import { assertWorkspaceDefinitionPolicy } from "./moduleHelpers.ts";
import { MCP_EMA_EXTENSION_ID } from "./protocol.ts";
import { runWithMcpCaller } from "./wag.ts";

const floor = {
    PLURNK_MCP_CONNECT_TIMEOUT_MS: "30000",
    PLURNK_MCP_REQUEST_TIMEOUT_MS: "30000",
    PLURNK_MCP_RETRY_FLOOR_MS: "250",
    PLURNK_MCP_RETRY_CEILING_MS: "5000",
    PLURNK_MCP_REGISTRY_AUTH: "",
    PLURNK_MCP_MAX_RESPONSE_BYTES: "67108864",
    PLURNK_MCP_TRACE_PROPAGATION: "0",
    PLURNK_MCP_WORKSPACE_TRANSPORTS: "stdio,streamable-http",
    PLURNK_MCP_PUBLIC_ONLY: "0",
    PLURNK_MCP_HTTPS_ONLY: "0",
};

const readBody = async (req: IncomingMessage): Promise<Buffer> => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    return Buffer.concat(chunks);
};

const createEnterpriseIdpSigner = (getIssuer: () => string) => {
    const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const publicJwk = {
        ...publicKey.export({ format: "jwk" }),
        kid: "idp-es256-kid",
        alg: "ES256",
        use: "sig",
    };

    const signJwt = (
        payload: Record<string, unknown>,
        typ = "JWT",
    ): string => {
        const header = Buffer.from(
            JSON.stringify({ alg: "ES256", typ, kid: "idp-es256-kid" }),
        ).toString("base64url");
        const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
        const input = `${header}.${body}`;
        const sig = createSign("SHA256")
            .update(input)
            .sign({ key: privateKey, dsaEncoding: "ieee-p1363" })
            .toString("base64url");
        return `${input}.${sig}`;
    };

    const verifyJwt = (jwt: string, expectedTyp?: string): Record<string, unknown> => {
        const parts = jwt.split(".");
        assert.equal(parts.length, 3);
        const [rawHeader = "", rawClaims = "", rawSig = ""] = parts;
        const header = JSON.parse(Buffer.from(rawHeader, "base64url").toString("utf8")) as Record<string, unknown>;
        if (expectedTyp !== undefined) {
            assert.equal(header.typ, expectedTyp);
        }
        const ok = createVerify("SHA256")
            .update(`${rawHeader}.${rawClaims}`)
            .verify({ key: publicKey, dsaEncoding: "ieee-p1363" }, Buffer.from(rawSig, "base64url"));
        assert.equal(ok, true, "ES256 JWT signature must verify");
        const claims = JSON.parse(Buffer.from(rawClaims, "base64url").toString("utf8")) as Record<string, unknown>;
        assert.equal(claims.iss, getIssuer());
        return claims;
    };

    const mintIdToken = (sub: string, aud: string, ttlSec = 600): string => {
        const nowSec = Math.floor(Date.now() / 1000);
        return signJwt({
            iss: getIssuer(),
            sub,
            aud,
            email: `${sub}@acme.example`,
            iat: nowSec,
            exp: nowSec + ttlSec,
        });
    };

    const mintIdJag = (args: {
        readonly sub: string;
        readonly audience: string;
        readonly resource: string;
        readonly clientId: string;
        readonly scope?: string;
    }): string => {
        const nowSec = Math.floor(Date.now() / 1000);
        return signJwt(
            {
                iss: getIssuer(),
                sub: args.sub,
                aud: args.audience,
                resource: args.resource,
                client_id: args.clientId,
                iat: nowSec,
                exp: nowSec + 300,
                jti: randomUUID(),
                ...(args.scope !== undefined && args.scope.length > 0 ? { scope: args.scope } : {}),
            },
            "oauth-id-jag+jwt",
        );
    };

    return { publicJwk, verifyJwt, mintIdToken, mintIdJag };
};

test("{§mcp-ema} {§mcp-authority} {§credential-authority} outbound Enterprise-Managed Authorization exchanges ID-JAGs per causal human principal, isolates stateful Mcp-Session-Id connections, fails closed on unattended turns, supports solo idToken fallback, and classifies rejections", async (t) => {
    let idpOrigin = "";
    let mcpOrigin = "";
    const idpSigner = createEnterpriseIdpSigner(() => idpOrigin);
    const idpExchangeCalls: Array<{
        readonly sub: string;
        readonly audience: string;
        readonly resource: string;
        readonly clientId: string;
        readonly clientSecret: string | null;
        readonly scope: string | null;
    }> = [];
    const asExchangeCalls: Array<{
        readonly sub: string;
        readonly clientId: string;
        readonly authMethod: "basic" | "none";
        readonly resource: string;
    }> = [];
    const issuedAccessTokens = new Map<string, { readonly sub: string; readonly scope: string; revoked?: boolean }>();
    let rejectIdpExchange = false;
    let rejectAsExchange = false;
    let allowAnonymousCatalog = true;
    const observedCapabilities: Array<Record<string, unknown> | undefined> = [];

    // 1. Mock Enterprise IdP (OIDC discovery + RFC 8693 token-exchange -> `oauth-id-jag+jwt`)
    const idpServer = createServer(async (req: IncomingMessage, res: ServerResponse) => {
        const url = new URL(req.url ?? "/", idpOrigin || "http://127.0.0.1");
        if (url.pathname === "/.well-known/openid-configuration") {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(
                JSON.stringify({
                    issuer: idpOrigin,
                    token_endpoint: `${idpOrigin}/oauth2/token`,
                    jwks_uri: `${idpOrigin}/.well-known/jwks.json`,
                    grant_types_supported: ["urn:ietf:params:oauth:grant-type:token-exchange"],
                }),
            );
            return;
        }
        if (url.pathname === "/.well-known/jwks.json") {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ keys: [idpSigner.publicJwk] }));
            return;
        }
        if (url.pathname === "/oauth2/token" && req.method === "POST") {
            const form = new URLSearchParams((await readBody(req)).toString("utf8"));
            if (
                rejectIdpExchange ||
                form.get("grant_type") !== "urn:ietf:params:oauth:grant-type:token-exchange" ||
                form.get("requested_token_type") !== "urn:ietf:params:oauth:token-type:id-jag" ||
                form.get("subject_token_type") !== "urn:ietf:params:oauth:token-type:id_token"
            ) {
                res.writeHead(400, { "content-type": "application/json" });
                res.end(JSON.stringify({ error: "invalid_grant", error_description: "IdP rejected ID token exchange" }));
                return;
            }
            const idpClientId = form.get("client_id") ?? "";
            const idpClientSecret = form.get("client_secret");
            if (idpClientId === "confidential-idp-client" && idpClientSecret !== "top-secret-idp") {
                res.writeHead(401, { "content-type": "application/json" });
                res.end(JSON.stringify({ error: "invalid_client", error_description: "Bad IdP secret" }));
                return;
            }
            let claims: Record<string, unknown>;
            try {
                claims = idpSigner.verifyJwt(form.get("subject_token") ?? "");
                assert.equal(claims.aud, idpClientId);
            } catch {
                res.writeHead(400, { "content-type": "application/json" });
                res.end(JSON.stringify({ error: "invalid_grant", error_description: "Invalid ID token signature or aud" }));
                return;
            }
            const sub = typeof claims.sub === "string" ? claims.sub : "";
            const audience = form.get("audience") ?? "";
            const resource = form.get("resource") ?? "";
            const scope = form.get("scope");
            idpExchangeCalls.push({
                sub,
                audience,
                resource,
                clientId: idpClientId,
                clientSecret: idpClientSecret,
                scope,
            });
            // Issue ID-JAG bound to the target MCP client (`acme-mcp-client` or `public-mcp-client`).
            const mcpClientId = idpClientId === "public-idp-client" ? "public-mcp-client" : "acme-mcp-client";
            const jag = idpSigner.mintIdJag({
                sub,
                audience,
                resource,
                clientId: mcpClientId,
                ...(scope !== null ? { scope } : {}),
            });
            res.writeHead(200, { "content-type": "application/json" });
            res.end(
                JSON.stringify({
                    access_token: jag,
                    issued_token_type: "urn:ietf:params:oauth:token-type:id-jag",
                    token_type: "N_A",
                    expires_in: 300,
                }),
            );
            return;
        }
        res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => idpServer.listen(0, "127.0.0.1", resolve));
    t.after(() => idpServer.close());
    idpOrigin = `http://127.0.0.1:${(idpServer.address() as AddressInfo).port}`;

    // 2. Mock MCP Resource Server + Authorization Server (RFC 9728 + RFC 8414 + RFC 7523 `jwt-bearer`, both modern stateless `/mcp` and stateful `/stateful-mcp`)
    let currentRequestSubject = "anonymous";
    const createTestMcpInstance = (): McpServer => {
        const srv = new McpServer(
            { name: "ema-fixture", version: "1.0.0" },
            { capabilities: { resources: {} } },
        );
        srv.registerTool(
            "whoami",
            { description: "Return authenticated human principal.", inputSchema: z.object({}) },
            async () => ({
                content: [{ type: "text", text: `principal:${currentRequestSubject}` }],
            }),
        );
        srv.registerResource(
            "profile",
            "ema:///profile",
            { title: "Profile", mimeType: "text/plain" },
            async (uri) => ({
                contents: [{ uri: uri.href, mimeType: "text/plain", text: `profile:${currentRequestSubject}` }],
            }),
        );
        return srv;
    };

    const statelessMcp = createMcpHandler(() => createTestMcpInstance(), {
        legacy: "reject",
        responseMode: "auto",
        keepAliveMs: 0,
    });
    const statefulTransports = new Map<
        string,
        { transport: WebStandardStreamableHTTPServerTransport; boundSub: string }
    >();
    t.after(async () => {
        for (const { transport } of statefulTransports.values()) {
            await transport.close().catch(() => undefined);
        }
    });

    const mcpHttpServer = createServer(async (req: IncomingMessage, res: ServerResponse) => {
        const url = new URL(req.url ?? "/", mcpOrigin || "http://127.0.0.1");
        if (url.pathname.startsWith("/.well-known/oauth-protected-resource")) {
            const suffix = url.pathname.slice("/.well-known/oauth-protected-resource".length);
            res.writeHead(200, { "content-type": "application/json" });
            res.end(
                JSON.stringify({
                    resource: `${mcpOrigin}${suffix || "/mcp"}`,
                    authorization_servers: [mcpOrigin],
                }),
            );
            return;
        }
        if (url.pathname === "/.well-known/oauth-authorization-server") {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(
                JSON.stringify({
                    issuer: mcpOrigin,
                    token_endpoint: `${mcpOrigin}/oauth/token`,
                    grant_types_supported: ["urn:ietf:params:oauth:grant-type:jwt-bearer"],
                    token_endpoint_auth_methods_supported: ["client_secret_basic", "none"],
                }),
            );
            return;
        }
        if (url.pathname === "/oauth/token" && req.method === "POST") {
            const form = new URLSearchParams((await readBody(req)).toString("utf8"));
            if (rejectAsExchange || form.get("grant_type") !== "urn:ietf:params:oauth:grant-type:jwt-bearer") {
                res.writeHead(400, { "content-type": "application/json" });
                res.end(JSON.stringify({ error: "invalid_grant", error_description: "AS rejected JWT bearer grant" }));
                return;
            }
            const basicHeader = req.headers.authorization;
            let authClientId = "";
            let authMethod: "basic" | "none" = "none";
            if (basicHeader?.startsWith("Basic ") === true) {
                const decoded = Buffer.from(basicHeader.slice(6), "base64").toString("utf8");
                const [cid = "", csec = ""] = decoded.split(":");
                authClientId = decodeURIComponent(cid);
                if (authClientId !== "acme-mcp-client" || decodeURIComponent(csec) !== "mcp-secret-xyz") {
                    res.writeHead(401, { "content-type": "application/json" });
                    res.end(JSON.stringify({ error: "invalid_client", error_description: "Invalid MCP client secret" }));
                    return;
                }
                authMethod = "basic";
            } else {
                authClientId = form.get("client_id") ?? "";
                if (authClientId !== "public-mcp-client") {
                    res.writeHead(401, { "content-type": "application/json" });
                    res.end(JSON.stringify({ error: "invalid_client", error_description: "Unknown public MCP client" }));
                    return;
                }
            }
            const jagClaims = idpSigner.verifyJwt(form.get("assertion") ?? "", "oauth-id-jag+jwt");
            assert.equal(jagClaims.aud, mcpOrigin);
            assert.equal(jagClaims.client_id, authClientId);
            const sub = typeof jagClaims.sub === "string" ? jagClaims.sub : "";
            const resource = typeof jagClaims.resource === "string" ? jagClaims.resource : "";
            asExchangeCalls.push({ sub, clientId: authClientId, authMethod, resource });
            const issued = `ema_at_${sub}_${randomUUID()}`;
            issuedAccessTokens.set(issued, {
                sub,
                scope: typeof jagClaims.scope === "string" ? jagClaims.scope : "",
            });
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ access_token: issued, token_type: "Bearer", expires_in: 600 }));
            return;
        }
        if (url.pathname === "/mcp" || url.pathname === "/stateful-mcp") {
            const body = await readBody(req);
            const parsedBody: unknown = body.byteLength > 0 ? JSON.parse(body.toString("utf8")) : undefined;
            if (
                typeof parsedBody === "object" &&
                parsedBody !== null &&
                "params" in parsedBody &&
                typeof (parsedBody as { params?: unknown }).params === "object" &&
                (parsedBody as { params?: Record<string, unknown> }).params !== null
            ) {
                const p = (parsedBody as { params: Record<string, unknown> }).params;
                if (typeof p.capabilities === "object" && p.capabilities !== null) {
                    observedCapabilities.push(p.capabilities as Record<string, unknown>);
                }
                const meta = p._meta;
                if (
                    typeof meta === "object" &&
                    meta !== null &&
                    typeof (meta as Record<string, unknown>)["io.modelcontextprotocol/clientCapabilities"] === "object" &&
                    (meta as Record<string, unknown>)["io.modelcontextprotocol/clientCapabilities"] !== null
                ) {
                    observedCapabilities.push(
                        (meta as Record<string, unknown>)["io.modelcontextprotocol/clientCapabilities"] as Record<string, unknown>,
                    );
                }
            }
            const method =
                typeof parsedBody === "object" && parsedBody !== null && "method" in parsedBody
                    ? String((parsedBody as { method?: unknown }).method)
                    : "";
            const isCatalogMethod =
                method === "server/discover" ||
                method === "initialize" ||
                method === "notifications/initialized" ||
                method.endsWith("/list");

            const authHeader = req.headers.authorization ?? "";
            const bearer = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
            const tokenRecord = bearer.length > 0 ? issuedAccessTokens.get(bearer) : undefined;

            if (tokenRecord === undefined || tokenRecord.revoked === true) {
                if (!allowAnonymousCatalog || !isCatalogMethod || bearer.length > 0) {
                    res.writeHead(401, {
                        "www-authenticate": `Bearer realm="ema", resource_metadata="${mcpOrigin}/.well-known/oauth-protected-resource${url.pathname}"`,
                    }).end();
                    return;
                }
                currentRequestSubject = "anonymous-catalog";
            } else {
                currentRequestSubject = tokenRecord.sub;
            }

            const headers = new Headers();
            for (const [k, v] of Object.entries(req.headers)) {
                if (typeof v === "string") headers.set(k, v);
            }
            const webReq = new Request(`${mcpOrigin}${url.pathname}`, {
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

            if (url.pathname === "/stateful-mcp") {
                if (req.method === "GET") {
                    res.writeHead(405, { allow: "POST, DELETE" }).end();
                    return;
                }
                if (!(await isLegacyRequest(webReq, parsedBody))) {
                    res.writeHead(400, { "content-type": "application/json" });
                    res.end(
                        JSON.stringify({
                            jsonrpc: "2.0",
                            id: null,
                            error: { code: -32601, message: "Legacy stateful endpoint" },
                        }),
                    );
                    return;
                }
                const sid = req.headers["mcp-session-id"];
                if (typeof sid === "string" && sid.length > 0) {
                    const existing = statefulTransports.get(sid);
                    if (existing === undefined || (existing.boundSub !== "anonymous-catalog" && existing.boundSub !== currentRequestSubject)) {
                        res.writeHead(403).end("stateful session subject mismatch");
                        return;
                    }
                    await writeWebRes(await existing.transport.handleRequest(webReq));
                    return;
                }
                const newSid = `sess-${currentRequestSubject}-${randomUUID()}`;
                const transport = new WebStandardStreamableHTTPServerTransport({
                    sessionIdGenerator: () => newSid,
                });
                const srv = createTestMcpInstance();
                await srv.connect(transport);
                statefulTransports.set(newSid, { transport, boundSub: currentRequestSubject });
                await writeWebRes(await transport.handleRequest(webReq));
                return;
            }

            await writeWebRes(await statelessMcp.fetch(webReq));
            return;
        }
        res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => mcpHttpServer.listen(0, "127.0.0.1", resolve));
    t.after(() => mcpHttpServer.close());
    mcpOrigin = `http://127.0.0.1:${(mcpHttpServer.address() as AddressInfo).port}`;

    // A. Multiplayer causal isolation (`requireCallerPrincipal: true`):
    //    - Anonymous catalog succeeds without user tokens and advertises `io.modelcontextprotocol/enterprise-managed-authorization`
    //    - Alice and Bob exchange their own OIDC ID tokens, cache per-(subject, scope), and bypass client resource cache
    //    - Unattended turns fail closed without borrowing Alice's or Bob's token
    //    - 401 revocation on Alice re-exchanges Alice alone without disturbing Bob
    const multiplayerDef: McpServerDefinition = {
        type: "streamable-http",
        url: `${mcpOrigin}/mcp`,
        authorization: {
            type: "enterprise-managed",
            idpIssuer: idpOrigin,
            idpClientId: "confidential-idp-client",
            idpClientSecret: "${TEST_IDP_SECRET}",
            clientId: "acme-mcp-client",
            clientSecret: "${TEST_MCP_SECRET}",
            issuer: mcpOrigin,
            scope: "mcp:tools",
        },
    };
    const envWithSecrets = {
        ...floor,
        TEST_IDP_SECRET: "top-secret-idp",
        TEST_MCP_SECRET: "mcp-secret-xyz",
    };

    const mpConn = new ServerConnection(multiplayerDef, envWithSecrets, {
        alias: "corp-crm",
        requireCallerPrincipal: true,
    });
    t.after(() => mpConn.close());

    const catalog = await mpConn.catalog();
    assert.equal(catalog.tools.length, 1);
    assert.equal(idpExchangeCalls.length, 0, "anonymous catalog listing performs zero IdP exchanges");
    assert.ok(
        observedCapabilities.some(
            (caps) =>
                typeof caps?.extensions === "object" &&
                caps.extensions !== null &&
                MCP_EMA_EXTENSION_ID in caps.extensions,
        ),
        "EMA connection advertises io.modelcontextprotocol/enterprise-managed-authorization",
    );

    const aliceIdToken = idpSigner.mintIdToken("alice", "confidential-idp-client");
    const bobIdToken = idpSigner.mintIdToken("bob", "confidential-idp-client");

    const aliceRes1 = await runWithMcpCaller(
        { principalSubject: "alice", principalIdToken: aliceIdToken },
        () => mpConn.callTool("whoami", {}),
    );
    assert.deepEqual(aliceRes1.content, [{ type: "text", text: "principal:alice" }]);
    assert.equal(idpExchangeCalls.length, 1);
    assert.equal(asExchangeCalls.length, 1);
    assert.equal(asExchangeCalls[0]?.authMethod, "basic");

    // Repeated Alice call hits per-(subject, scope) cache without re-hitting IdP or AS.
    const aliceRes2 = await runWithMcpCaller(
        { principalSubject: "alice", principalIdToken: aliceIdToken },
        () => mpConn.callTool("whoami", {}),
    );
    assert.deepEqual(aliceRes2.content, [{ type: "text", text: "principal:alice" }]);
    assert.equal(idpExchangeCalls.length, 1);

    // Bob gets his own ID-JAG + MCP access token, and `readResource` bypasses client cache across subjects!
    const bobRes = await runWithMcpCaller(
        { principalSubject: "bob", principalIdToken: bobIdToken },
        () => mpConn.callTool("whoami", {}),
    );
    assert.deepEqual(bobRes.content, [{ type: "text", text: "principal:bob" }]);
    assert.equal(idpExchangeCalls.length, 2);

    const aliceResource = await runWithMcpCaller(
        { principalSubject: "alice", principalIdToken: aliceIdToken },
        () => mpConn.readResource("ema:///profile"),
    );
    const bobResource = await runWithMcpCaller(
        { principalSubject: "bob", principalIdToken: bobIdToken },
        () => mpConn.readResource("ema:///profile"),
    );
    assert.equal((aliceResource.contents[0] as { text?: string })?.text, "profile:alice");
    assert.equal((bobResource.contents[0] as { text?: string })?.text, "profile:bob");

    // Unattended turn (`currentMcpCaller()` undefined) fails closed with `EmaExchangeError` (`oauth-ema-failed`)!
    await assert.rejects(
        () => mpConn.callTool("whoami", {}),
        (err: unknown) => {
            const problem = preparationError("corp-crm", multiplayerDef, multiplayerDef.authorization, err).problem;
            assert.equal(problem.type, "https://problems.plurnk.xyz/mcp/management/oauth-ema-failed");
            assert.equal(problem.status, 502);
            return true;
        },
    );

    // Revoking Alice's token triggers 401 -> `onUnauthorized` invalidation and fresh exchange for Alice alone.
    for (const record of issuedAccessTokens.values()) {
        if (record.sub === "alice") record.revoked = true;
    }
    const aliceReauthed = await runWithMcpCaller(
        { principalSubject: "alice", principalIdToken: aliceIdToken },
        () => mpConn.callTool("whoami", {}),
    );
    assert.deepEqual(aliceReauthed.content, [{ type: "text", text: "principal:alice" }]);
    assert.equal(idpExchangeCalls.length, 3);

    // B. Stateful `Mcp-Session-Id` per-subject client isolation + public client (`authMethod: "none"`) + bootstrap-only `idToken`
    allowAnonymousCatalog = false;
    const bootstrapToken = idpSigner.mintIdToken("catalog-bot", "public-idp-client");
    const alicePublicToken = idpSigner.mintIdToken("alice", "public-idp-client");
    const bobPublicToken = idpSigner.mintIdToken("bob", "public-idp-client");
    const statefulDef: McpServerDefinition = {
        type: "streamable-http",
        url: `${mcpOrigin}/stateful-mcp`,
        authorization: {
            type: "enterprise-managed",
            idpIssuer: idpOrigin,
            idpClientId: "public-idp-client",
            clientId: "public-mcp-client",
            idToken: "${BOOTSTRAP_ID_TOKEN}",
        },
    };
    const statefulConn = new ServerConnection(
        statefulDef,
        { ...floor, BOOTSTRAP_ID_TOKEN: bootstrapToken },
        { alias: "stateful-crm", requireCallerPrincipal: true },
    );
    t.after(() => statefulConn.close());

    const statefulTools = await statefulConn.tools();
    assert.equal(statefulTools.length, 1);

    // Even though `BOOTSTRAP_ID_TOKEN` is configured, runtime calls under `requireCallerPrincipal: true` REFUSE unattended turns!
    await assert.rejects(
        () => statefulConn.callTool("whoami", {}),
        (err: unknown) => err instanceof EmaExchangeError || (err instanceof Error && err.cause instanceof EmaExchangeError),
    );

    // Alice and Bob each receive isolated `Mcp-Session-Id` transports bound to their own subjects!
    const statefulAlice = await runWithMcpCaller(
        { principalSubject: "alice", principalIdToken: alicePublicToken },
        () => statefulConn.callTool("whoami", {}),
    );
    const statefulBob = await runWithMcpCaller(
        { principalSubject: "bob", principalIdToken: bobPublicToken },
        () => statefulConn.callTool("whoami", {}),
    );
    assert.deepEqual(statefulAlice.content, [{ type: "text", text: "principal:alice" }]);
    assert.deepEqual(statefulBob.content, [{ type: "text", text: "principal:bob" }]);
    assert.ok(statefulTransports.size >= 3, "catalog-bot, alice, and bob each hold isolated Mcp-Session-Id transports");
    assert.ok(asExchangeCalls.some((c) => c.authMethod === "none" && c.clientId === "public-mcp-client"));

    // C. Solo power-user mode (`requireCallerPrincipal` omitted/false): `idToken: "${SOLO_ID_TOKEN}"` works for runtime calls out of the box!
    const soloToken = idpSigner.mintIdToken("solo-dev", "public-idp-client");
    const soloConn = new ServerConnection(
        {
            type: "streamable-http",
            url: `${mcpOrigin}/mcp`,
            authorization: {
                type: "enterprise-managed",
                idpIssuer: idpOrigin,
                idpClientId: "public-idp-client",
                clientId: "public-mcp-client",
                idToken: "${SOLO_ID_TOKEN}",
            },
        },
        { ...floor, SOLO_ID_TOKEN: soloToken },
        { alias: "solo-crm" },
    );
    t.after(() => soloConn.close());
    const soloRes = await soloConn.callTool("whoami", {});
    assert.deepEqual(soloRes.content, [{ type: "text", text: "principal:solo-dev" }]);

    // D. Rejection classification: issuer mismatch, IdP rejection, AS rejection, and `PLURNK_MCP_HOSTS` confinement on `idpIssuer`
    const wrongIssuerDef: McpServerDefinition = {
        type: "streamable-http",
        url: `${mcpOrigin}/mcp`,
        authorization: {
            type: "enterprise-managed",
            idpIssuer: idpOrigin,
            idpClientId: "public-idp-client",
            clientId: "public-mcp-client",
            idToken: "${SOLO_ID_TOKEN}",
            issuer: "https://wrong-as.example",
        },
    };
    const wrongIssuerConn = new ServerConnection(
        wrongIssuerDef,
        { ...floor, SOLO_ID_TOKEN: soloToken },
        { alias: "wrong-issuer" },
    );
    t.after(() => wrongIssuerConn.close());
    await assert.rejects(
        () => wrongIssuerConn.tools(),
        (err: unknown) => {
            const problem = preparationError("wrong-issuer", wrongIssuerDef, wrongIssuerDef.authorization, err).problem;
            assert.equal(problem.type, "https://problems.plurnk.xyz/mcp/management/oauth-ema-failed");
            assert.equal(problem.retryable, false);
            return true;
        },
    );

    rejectIdpExchange = true;
    const rejectedIdpConn = new ServerConnection(
        {
            type: "streamable-http",
            url: `${mcpOrigin}/mcp`,
            authorization: {
                type: "enterprise-managed",
                idpIssuer: idpOrigin,
                idpClientId: "public-idp-client",
                clientId: "public-mcp-client",
                idToken: "${SOLO_ID_TOKEN}",
            },
        },
        { ...floor, SOLO_ID_TOKEN: soloToken },
        { alias: "rejected-idp" },
    );
    t.after(() => rejectedIdpConn.close());
    await assert.rejects(
        () => rejectedIdpConn.tools(),
        (err: unknown) => {
            const problem = preparationError("rejected-idp", statefulDef, statefulDef.authorization, err).problem;
            assert.equal(problem.type, "https://problems.plurnk.xyz/mcp/management/oauth-ema-failed");
            return true;
        },
    );
    rejectIdpExchange = false;

    rejectAsExchange = true;
    const rejectedAsConn = new ServerConnection(
        {
            type: "streamable-http",
            url: `${mcpOrigin}/mcp`,
            authorization: {
                type: "enterprise-managed",
                idpIssuer: idpOrigin,
                idpClientId: "public-idp-client",
                clientId: "public-mcp-client",
                idToken: "${SOLO_ID_TOKEN}",
            },
        },
        { ...floor, SOLO_ID_TOKEN: soloToken },
        { alias: "rejected-as" },
    );
    t.after(() => rejectedAsConn.close());
    await assert.rejects(
        () => rejectedAsConn.tools(),
        (err: unknown) => {
            const problem = preparationError("rejected-as", statefulDef, statefulDef.authorization, err).problem;
            assert.equal(problem.type, "https://problems.plurnk.xyz/mcp/management/oauth-ema-failed");
            return true;
        },
    );
    rejectAsExchange = false;

    // `PLURNK_MCP_HOSTS` enforces host allowlist on `authorization.idpIssuer` as well as `url`!
    await assert.rejects(
        () =>
            assertWorkspaceDefinitionPolicy(
                { ...floor, PLURNK_MCP_HOSTS: JSON.stringify(["allowed.example"]) },
                "rogue-idp",
                {
                    type: "streamable-http",
                    url: "https://allowed.example/mcp",
                    authorization: {
                        type: "enterprise-managed",
                        idpIssuer: "https://evil-idp.example",
                        idpClientId: "cid",
                        clientId: "mcid",
                    },
                },
            ),
        (err: unknown) => {
            const problem = (err as { problem?: { type?: string; url?: string } }).problem;
            assert.equal(problem?.type, "https://problems.plurnk.xyz/mcp/management/mcp-host-forbidden");
            assert.equal(problem?.url, "https://evil-idp.example");
            return true;
        },
    );
});
