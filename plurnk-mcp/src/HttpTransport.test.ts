import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { once } from "node:events";
import { createServer } from "node:http";
import { createConnection, type AddressInfo } from "node:net";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
    acceptedContent,
    fromJsonSchema,
    inputRequired,
    McpServer,
    createMcpHandler,
    type McpHttpHandler,
} from "@modelcontextprotocol/server";
import type { Tool, Transport } from "@modelcontextprotocol/client";
import { z } from "zod/v4";
import { serveMcpHttp } from "../test/http-fixture.ts";
import { wireRequest } from "../test/task-fixture.ts";
import ServerConnection, { AuthorizationRequiredError, McpRedirectError } from "./client.ts";
import ExtensionChannel from "./extensionChannel.ts";
import {
    HeaderDeclarationError,
    assertHeaderDeclarations,
    mcpParamHeaders,
    mcpRoutingHeaderValue,
} from "./protocolHeaders.ts";
import {
    MCP_OAUTH_CLIENT_CREDENTIALS_EXTENSION_ID,
    MCP_PROTOCOL_VERSION,
    MCP_TASKS_EXTENSION_ID,
} from "./protocol.ts";
import { httpServer } from "../test/definitions.ts";
import type { McpRequestContext } from "./server/EventBus.ts";
import { readRequestBody, serveHttpExchange, type ActiveHttpExchange } from "./server/HttpExchange.ts";

const floor = {
    PLURNK_MCP_CONNECT_TIMEOUT_MS: "30000",
    PLURNK_MCP_REQUEST_TIMEOUT_MS: "30000", PLURNK_MCP_RETRY_FLOOR_MS: "250", PLURNK_MCP_RETRY_CEILING_MS: "5000",
    PLURNK_MCP_MAX_RESPONSE_BYTES: "67108864",
};

test("{§mcp-setup} closing a connection interrupts unfinished negotiation", { timeout: 5_000 }, async (t) => {
    const negotiating = Promise.withResolvers<void>();
    const served = await serveMcpHttp(t, handler(), async (request) => {
        const message = await request.clone().json() as { method?: string };
        if (message.method !== "server/discover") return null;
        negotiating.resolve();
        await new Promise<void>((resolve) => request.signal.addEventListener("abort", () => resolve(), { once: true }));
        return new Response(null, { status: 503 });
    });
    const connection = new ServerConnection(httpServer("opening", served.url), floor);
    t.after(() => connection.close());
    const rejected = assert.rejects(() => connection.catalog(), /connection failed/u);
    await negotiating.promise;
    await connection.close();
    await rejected;
    assert.equal(connection.activeRequests, 0);
});

const handler = (): McpHttpHandler => createMcpHandler(() => {
    const server = new McpServer({ name: "http-fixture", version: "1.0.0" });
    server.registerTool(
        "echo",
        {
            description: "Echo one message.",
            inputSchema: z.object({ message: z.string() }),
        },
        async ({ message }) => ({
            content: [{ type: "text", text: message }],
        }),
    );
    return server;
}, {
    legacy: "reject",
    responseMode: "auto",
    keepAliveMs: 0,
});

const lifecycleHandler = (
    onWaitStarted: () => void,
    onWaitCancelled: () => void,
): McpHttpHandler => createMcpHandler(() => {
    const server = new McpServer({ name: "http-lifecycle-fixture", version: "1.0.0" });
    server.registerTool(
        "progress",
        { description: "Report progress.", inputSchema: z.object({}) },
        async (_args, ctx) => {
            const progressToken = ctx.mcpReq._meta?.progressToken;
            if (progressToken === undefined) throw new Error("Progress token was not requested.");
            await ctx.mcpReq.notify({
                method: "notifications/progress",
                params: { progressToken, progress: 1, total: 2, message: "halfway" },
            });
            return { content: [{ type: "text", text: "done" }] };
        },
    );
    server.registerTool(
        "wait",
        { description: "Wait for cancellation.", inputSchema: z.object({}) },
        async (_args, ctx) => {
            onWaitStarted();
            await new Promise((resolve, reject) => {
                if (ctx.mcpReq.signal.aborted) {
                    onWaitCancelled();
                    reject(ctx.mcpReq.signal.reason);
                    return;
                }
                ctx.mcpReq.signal.addEventListener("abort", () => {
                    onWaitCancelled();
                    reject(ctx.mcpReq.signal.reason);
                }, { once: true });
            });
            return { content: [{ type: "text", text: "unexpected" }] };
        },
    );
    return server;
}, {
    legacy: "reject",
    responseMode: "auto",
    keepAliveMs: 0,
});

const httpRequestState = "http::\u03b4\nopaque";

const interactionHandler = (): McpHttpHandler => createMcpHandler(() => {
    const server = new McpServer({ name: "http-interaction-fixture", version: "1.0.0" });
    server.registerTool(
        "confirm",
        { description: "Confirm over Streamable HTTP.", inputSchema: z.object({}) },
        async (_args, ctx) => {
            if (ctx.mcpReq.requestState() === undefined) {
                return inputRequired({
                    inputRequests: {
                        confirm: inputRequired.elicit({
                            message: "Continue over HTTP?",
                            requestedSchema: {
                                type: "object",
                                properties: { confirm: { type: "boolean" } },
                                required: ["confirm"],
                                additionalProperties: false,
                            },
                        }),
                    },
                    requestState: httpRequestState,
                });
            }
            if (ctx.mcpReq.requestState() !== httpRequestState) {
                throw new Error("HTTP requestState changed in transit.");
            }
            const response = acceptedContent(ctx.mcpReq.inputResponses, "confirm", z.object({
                confirm: z.boolean(),
            }));
            if (response?.confirm !== true) throw new Error("HTTP input response changed in transit.");
            return { content: [{ type: "text", text: "confirmed" }] };
        },
    );
    return server;
}, {
    legacy: "reject",
    responseMode: "auto",
    keepAliveMs: 0,
});

test("{§mcp-transports} Streamable HTTP carries the current envelope and ordinary tool calls", async (t) => {
    const served = await serveMcpHttp(t, handler());
    const connection = new ServerConnection(httpServer("http", served.url), floor);
    t.after(() => connection.close());

    const catalog = await connection.catalog();
    assert.deepEqual(catalog.tools.map(({ name }) => name), ["echo"]);
    const result = await connection.callTool("echo", { message: "hello" });
    assert.deepEqual(result.content, [{ type: "text", text: "hello" }]);

    const messages = served.requests.map(({ body }) => body as {
        method?: string;
        params?: { _meta?: Record<string, unknown> };
    });
    assert.ok(messages.some(({ method }) => method === "server/discover"));
    assert.ok(messages.some(({ method }) => method === "tools/call"));
    for (const [index, request] of served.requests.entries()) {
        assert.equal(
            request.headers.get("mcp-protocol-version"),
            MCP_PROTOCOL_VERSION,
            `request ${index} carries the pinned revision header`,
        );
        const message = messages[index];
        assert.equal(
            message.params?._meta?.["io.modelcontextprotocol/protocolVersion"],
            MCP_PROTOCOL_VERSION,
            `request ${index} carries the matching envelope revision`,
        );
    }
});

test("{§mcp-transports} a redirected endpoint fails naming its target, and no configured header reaches the other origin", async (t) => {
    const elsewhere = await serveMcpHttp(t, handler());
    const moved = await serveMcpHttp(t, handler(), () => new Response(null, { status: 307, headers: { location: elsewhere.url } }));
    const connection = new ServerConnection(httpServer("moved", moved.url, { "x-api-key": "KEY" }), floor);
    t.after(() => connection.close());
    const redirected = (error: unknown): McpRedirectError | undefined => {
        if (error === null || typeof error !== "object") return undefined;
        if (error instanceof McpRedirectError) return error;
        const nested = error instanceof AggregateError ? error.errors : [];
        return [...nested, (error as { cause?: unknown }).cause].map(redirected).find((found) => found !== undefined);
    };
    await assert.rejects(() => connection.catalog(), (error: unknown) => redirected(error)?.location === new URL(elsewhere.url).href);
    assert.ok(moved.requests.length > 0, "the configured endpoint was asked");
    assert.equal(elsewhere.requests.length, 0, "the other origin received nothing, the configured header included");
});

test("{§mcp-configuration} HTTP bearer credentials expand only while preparing a connection", async (t) => {
    const served = await serveMcpHttp(t, handler(), (request) =>
        request.headers.get("authorization") === "Bearer secret"
            ? null
            : new Response("unauthorized", { status: 401 }));
    const connection = new ServerConnection({ ...httpServer("private", served.url), authorization: { type: "bearer", token: "${MCP_TEST_TOKEN}" } }, { ...floor, MCP_TEST_TOKEN: "secret" });
    t.after(() => connection.close());

    assert.deepEqual((await connection.tools()).map(({ name }) => name), ["echo"]);
    assert.ok(served.requests.length > 0);
    assert.ok(served.requests.every(({ headers }) =>
        headers.get("authorization") === "Bearer secret"));
});

test("{§mcp-transports} application headers are retained and protocol headers remain client-owned", async (t) => {
    const served = await serveMcpHttp(t, handler(), (request) =>
        request.headers.get("authorization") === "Bearer secret"
            ? null
            : new Response("unauthorized", { status: 401 }));
    const connection = new ServerConnection(
        httpServer("tenant", served.url, { Authorization: "Bearer ${MCP_TEST_TOKEN}", "MCP-Protocol-Version": "1999-01-01", "X-Tenant": "public" }),
        { ...floor, MCP_TEST_TOKEN: "secret" },
    );
    t.after(() => connection.close());
    assert.deepEqual((await connection.tools()).map(({ name }) => name), ["echo"]);
    for (const { headers } of served.requests) {
        assert.equal(headers.get("authorization"), "Bearer secret", "application authentication reaches the endpoint");
        assert.equal(headers.get("mcp-protocol-version"), MCP_PROTOCOL_VERSION, "the client's protocol header wins");
        assert.equal(headers.get("x-tenant"), "public", "a header the client does not generate is sent as configured");
    }
});

test("{§oauth-client-credentials} the extension capability is advertised only on client-credentials connections", async (t) => {
    let servedUrl = "";
    const served = await serveMcpHttp(t, handler(), (request) => {
        const url = new URL(request.url);
        const authorization = request.headers.get("authorization");
        if (url.pathname.endsWith("/.well-known/oauth-protected-resource")) {
            return Response.json({
                resource: servedUrl,
                authorization_servers: [servedUrl],
            });
        }
        if (url.pathname.endsWith("/.well-known/oauth-authorization-server")) {
            return Response.json({
                issuer: servedUrl,
                authorization_endpoint: `${servedUrl}/authorize`,
                token_endpoint: `${servedUrl}/token`,
                scopes_supported: [],
            });
        }
        if (url.pathname.endsWith("/token")) {
            return Response.json({
                access_token: "granted-access-token",
                token_type: "Bearer",
                expires_in: 3600,
            });
        }
        if (authorization === "Bearer granted-access-token" || authorization === "Bearer secret") {
            return null;
        }
        return new Response("unauthorized", { status: 401 });
    });
    servedUrl = served.url;

    const granted = new ServerConnection({ ...httpServer("grant", served.url), authorization: {
            type: "client-credentials",
            clientId: "app-id",
            clientSecret: "${MCP_TEST_SECRET}",
            issuer: served.url,
        } }, { ...floor, MCP_TEST_SECRET: "client-secret-value" });
    t.after(() => granted.close());
    assert.deepEqual((await granted.tools()).map(({ name }) => name), ["echo"]);
    assert.ok(served.requests.some(({ headers, body }) =>
        headers.get("authorization") === "Bearer granted-access-token" &&
        (body as { method?: string }).method === "server/discover"));

    const bearer = new ServerConnection({ ...httpServer("private", served.url), authorization: { type: "bearer", token: "${MCP_TEST_TOKEN}" } }, { ...floor, MCP_TEST_TOKEN: "secret" });
    t.after(() => bearer.close());
    assert.deepEqual((await bearer.tools()).map(({ name }) => name), ["echo"]);

    const advertisedExtensions = (body: unknown): Record<string, unknown> | undefined => {
        const meta = (body as {
            params?: { _meta?: { "io.modelcontextprotocol/clientCapabilities"?: {
                extensions?: Record<string, unknown>;
            } } };
        }).params?._meta?.["io.modelcontextprotocol/clientCapabilities"];
        return meta?.extensions;
    };
    const discovers = served.requests
        .map(({ headers, body }) => ({ auth: headers.get("authorization"), body: body as { method?: string } }))
        .filter(({ body }) => body !== null && typeof body === "object" && body.method === "server/discover");
    const grantedDiscover = discovers.find(({ auth }) => auth === "Bearer granted-access-token");
    const bearerDiscover = discovers.find(({ auth }) => auth === "Bearer secret");
    assert.ok(grantedDiscover !== undefined, "the authenticated grant connection discovered once");
    assert.ok(bearerDiscover !== undefined, "the bearer connection discovered once");
    const grantedCapabilities = advertisedExtensions(grantedDiscover.body) ?? {};
    const bearerCapabilities = advertisedExtensions(bearerDiscover.body) ?? {};
    assert.ok(MCP_TASKS_EXTENSION_ID in grantedCapabilities);
    assert.ok(MCP_TASKS_EXTENSION_ID in bearerCapabilities);
    assert.ok(MCP_OAUTH_CLIENT_CREDENTIALS_EXTENSION_ID in grantedCapabilities);
    assert.ok(!(MCP_OAUTH_CLIENT_CREDENTIALS_EXTENSION_ID in bearerCapabilities));
});

test("{§oauth-client-credentials} a declared issuer withholds the credential from a different authorization server", async (t) => {
    let servedUrl = "";
    let tokenPosts = 0;
    const served = await serveMcpHttp(t, handler(), (request) => {
        const url = new URL(request.url);
        const authorization = request.headers.get("authorization");
        if (url.pathname.endsWith("/.well-known/oauth-protected-resource")) {
            return Response.json({
                resource: servedUrl,
                authorization_servers: [servedUrl],
            });
        }
        if (url.pathname.endsWith("/.well-known/oauth-authorization-server")) {
            return Response.json({
                issuer: servedUrl,
                authorization_endpoint: `${servedUrl}/authorize`,
                token_endpoint: `${servedUrl}/token`,
                scopes_supported: [],
            });
        }
        if (url.pathname.endsWith("/token")) {
            tokenPosts += 1;
            return Response.json({
                access_token: "granted-access-token",
                token_type: "Bearer",
                expires_in: 3600,
            });
        }
        if (authorization === "Bearer granted-access-token") return null;
        return new Response("unauthorized", { status: 401 });
    });
    servedUrl = served.url;

    const connection = new ServerConnection({ ...httpServer("bound", served.url), authorization: {
            type: "client-credentials",
            clientId: "app-id",
            clientSecret: "${MCP_TEST_SECRET}",
            issuer: "https://different-issuer.invalid/",
        } }, { ...floor, MCP_TEST_SECRET: "client-secret-value" });
    t.after(() => connection.close());

    await assert.rejects(() => connection.tools());
    assert.equal(tokenPosts, 0, "the credential never reached a token endpoint");
});

test("{§mcp-transports} HTTP transport does not permit non-TLS OAuth token exchange", async (t) => {
    let origin = "";
    const served = await serveMcpHttp(t, handler(), (request) => {
        const url = new URL(request.url);
        if (url.pathname.includes("/.well-known/oauth-protected-resource")) {
            return Response.json({ resource: `${origin}/mcp`, authorization_servers: [origin] });
        }
        if (url.pathname === "/.well-known/oauth-authorization-server") {
            return Response.json({
                issuer: origin,
                authorization_endpoint: `${origin}/authorize`,
                token_endpoint: "http://auth.example.invalid/token",
                response_types_supported: ["code"],
            });
        }
        return new Response("unauthorized", { status: 401 });
    });
    origin = new URL(served.url).origin;
    const fetch = globalThis.fetch;
    let externalRequests = 0;
    t.mock.method(globalThis, "fetch", (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(input instanceof Request ? input.url : input);
        if (url.origin !== origin) {
            externalRequests += 1;
            throw new Error("The OAuth client attempted an external request.");
        }
        return fetch(input, init);
    });
    const connection = new ServerConnection({ ...httpServer("tls-required", served.url), authorization: {
        type: "client-credentials", clientId: "app", clientSecret: "${TEST_SECRET}", issuer: origin,
    } }, { ...floor, TEST_SECRET: "fixture-secret" });
    t.after(() => connection.close());
    await assert.rejects(() => connection.connect(), (error: unknown) => {
        assert.ok(error instanceof Error && error.cause instanceof Error);
        assert.match(error.cause.message, /Refusing to send credentials to non-https token endpoint/u);
        return true;
    });
    assert.equal(externalRequests, 0, "TLS validation refuses before any token request");
});

test("{§mcp-setup} closing a connection interrupts an in-flight direct tool call", { timeout: 5_000 }, async (t) => {
    const waitStarted = Promise.withResolvers<void>();
    const waitCancelled = Promise.withResolvers<void>();
    const served = await serveMcpHttp(
        t,
        lifecycleHandler(() => waitStarted.resolve(), () => waitCancelled.resolve()),
    );
    const connection = new ServerConnection(httpServer("closing-direct", served.url), floor);
    t.after(() => connection.close());

    const running = connection.callTool("wait", {});
    const rejected = assert.rejects(running, /closed|abort/iu);
    await waitStarted.promise;
    await connection.close();
    await rejected;
    await waitCancelled.promise;
    assert.equal(connection.activeRequests, 0);
});

test("{§mcp-transports} HTTP progress and stream cancellation settle the same request", async (t) => {
    let startWait = (): void => undefined;
    const waitStarted = new Promise<void>((resolve) => { startWait = resolve; });
    let recordCancellation = (): void => undefined;
    const waitCancelled = new Promise<void>((resolve) => { recordCancellation = resolve; });
    const served = await serveMcpHttp(t, lifecycleHandler(startWait, recordCancellation));
    const connection = new ServerConnection(httpServer("lifecycle", served.url), floor);
    t.after(() => connection.close());

    const progress: unknown[] = [];
    await connection.callTool("progress", {}, undefined, (value) => progress.push(value));
    assert.deepEqual(progress, [{ progress: 1, total: 2, message: "halfway" }]);

    const controller = new AbortController();
    const running = connection.callTool("wait", {}, controller.signal);
    await waitStarted;
    controller.abort(new Error("test cancellation"));
    await assert.rejects(running, /test cancellation|abort/i);
    await waitCancelled;
    assert.equal(
        served.requests.some(({ body }) =>
            (body as { method?: string }).method === "notifications/cancelled"),
        false,
        "Streamable HTTP cancellation closes the request instead of posting a cancellation notification",
    );
    await connection.close();
});

test("{§mcp-transports} {§mcp-http-server} half-closed client TCP FIN aborts in-flight Streamable HTTP exchanges", { timeout: 5_000 }, async (t) => {
    const dispatched = Promise.withResolvers<void>();
    const exchangeAborted = Promise.withResolvers<void>();
    const activeExchanges = new Set<ActiveHttpExchange>();
    const requestContext = new AsyncLocalStorage<McpRequestContext>();

    const server = createServer((req, res) => {
        assert.equal(req.socket.allowHalfOpen, true);
        void (async () => {
            const bodyBuffer = await readRequestBody(req);
            await serveHttpExchange({
                activeExchanges,
                requestContext,
                req,
                res,
                url: new URL(req.url ?? "/mcp", "http://127.0.0.1"),
                method: req.method ?? "POST",
                bodyBuffer,
                target: {
                    workspaceId: 1,
                    workspaceName: "default",
                    sessionId: null,
                    isPinnedSession: false,
                    hasSessionAccess: true,
                    hasFilesReadAccess: true,
                    hasEntriesReadAccess: true,
                    isFullWorkspaceAuthority: true,
                    hasGlobalCreateAuthority: true,
                    capabilityScope: null,
                },
                subject: null,
                dispatch: async (webRequest) => {
                    dispatched.resolve();
                    if (webRequest.signal.aborted) {
                        exchangeAborted.resolve();
                    } else {
                        webRequest.signal.addEventListener("abort", () => exchangeAborted.resolve(), { once: true });
                    }
                    await exchangeAborted.promise;
                    return new Response(null, { status: 499 });
                },
            });
        })().catch(() => res.destroy());
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const { port } = server.address() as AddressInfo;
    t.after(async () => {
        server.closeAllConnections();
        await new Promise<void>((resolve, reject) => server.close((err) => err ? reject(err) : resolve()));
    });

    const payload = JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "wait", arguments: {} },
    });
    const clientSocket = createConnection({ host: "127.0.0.1", port });
    t.after(() => clientSocket.destroy());
    await once(clientSocket, "connect");
    clientSocket.write(
        `POST /mcp HTTP/1.1\r\n` +
        `Host: 127.0.0.1:${port}\r\n` +
        `Content-Type: application/json\r\n` +
        `Accept: application/json, text/event-stream\r\n` +
        `MCP-Protocol-Version: ${MCP_PROTOCOL_VERSION}\r\n` +
        `Content-Length: ${Buffer.byteLength(payload)}\r\n\r\n` +
        payload,
    );

    await dispatched.promise;
    // Send clean half-close TCP FIN while keeping the client read side open (no RST).
    clientSocket.end();
    await exchangeAborted.promise;
});

test("{§mcp-authority} Streamable HTTP retries MRTR with a fresh ID and exact private continuation state", async (t) => {
    const served = await serveMcpHttp(t, interactionHandler());
    const connection = new ServerConnection(httpServer("interaction", served.url), floor);
    t.after(() => connection.close());

    let projectedRequest = "";
    const result = await connection.callTool(
        "confirm",
        {},
        undefined,
        undefined,
        async (request) => {
            projectedRequest = JSON.stringify(request);
            return {
                action: "accept",
                content: { confirm: true },
            };
        },
    );
    assert.deepEqual(result.content, [{ type: "text", text: "confirmed" }]);
    assert.equal(projectedRequest.includes(httpRequestState), false);

    const calls = served.requests
        .map(({ body }) => body as {
            id?: number;
            method?: string;
            params?: {
                requestState?: string;
                inputResponses?: Record<string, unknown>;
            };
        })
        .filter(({ method }) => method === "tools/call");
    assert.equal(calls.length, 2);
    assert.notEqual(calls[0]?.id, calls[1]?.id);
    assert.equal(calls[0]?.params?.requestState, undefined);
    assert.equal(calls[1]?.params?.requestState, httpRequestState);
    assert.deepEqual(calls[1]?.params?.inputResponses, {
        confirm: { action: "accept", content: { confirm: true } },
    });
});

test("{§mcp-authority} interactive HTTP OAuth preserves discovery, PKCE, state, issuer, and resource binding", async (t) => {
    let origin = "";
    const tokenRequests: URLSearchParams[] = [];
    const served = await serveMcpHttp(t, handler(), (request) => {
        const url = new URL(request.url);
        if (url.pathname === "/mcp") {
            if (request.headers.get("authorization") === "Bearer access-token") return null;
            return new Response("unauthorized", {
                status: 401,
                headers: {
                    "www-authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`,
                },
            });
        }
        if (url.pathname === "/.well-known/oauth-protected-resource/mcp") {
            return Response.json({
                resource: `${origin}/mcp`,
                authorization_servers: [origin],
                scopes_supported: ["mcp:read"],
            });
        }
        if (url.pathname === "/.well-known/oauth-authorization-server") {
            return Response.json({
                issuer: origin,
                authorization_endpoint: `${origin}/authorize`,
                token_endpoint: `${origin}/token`,
                response_types_supported: ["code"],
                grant_types_supported: ["authorization_code", "refresh_token"],
                code_challenge_methods_supported: ["S256"],
                token_endpoint_auth_methods_supported: ["none"],
                client_id_metadata_document_supported: true,
                authorization_response_iss_parameter_supported: true,
            });
        }
        if (url.pathname === "/token") {
            return request.text().then((body) => {
                tokenRequests.push(new URLSearchParams(body));
                return Response.json({
                    access_token: "access-token",
                    token_type: "Bearer",
                    expires_in: 3600,
                    scope: "mcp:read",
                });
            });
        }
        return new Response("not found", { status: 404 });
    });
    origin = new URL(served.url).origin;
    const clientMetadataUrl = "https://client.example.test/oauth/metadata.json";
    const connection = new ServerConnection({ ...httpServer("oauth", served.url), authorization: {
            type: "oauth",
            redirectUrl: `${origin}/callback`,
            clientMetadataUrl,
            scope: "mcp:read",
        } }, floor);
    t.after(() => connection.close());

    let authorizationUrl = "";
    await assert.rejects(
        () => connection.connect(),
        (error) => {
            assert.ok(
                error instanceof AuthorizationRequiredError,
                error instanceof Error
                    ? `${error.name}: ${error.message}; cause=${String(error.cause)}`
                    : String(error),
            );
            assert.ok(error.authorizationUrl);
            authorizationUrl = error.authorizationUrl;
            return true;
        },
    );
    const authorization = new URL(authorizationUrl);
    assert.equal(authorization.origin + authorization.pathname, `${origin}/authorize`);
    assert.equal(authorization.searchParams.get("client_id"), clientMetadataUrl);
    assert.equal(authorization.searchParams.get("redirect_uri"), `${origin}/callback`);
    assert.equal(authorization.searchParams.get("resource"), `${origin}/mcp`);
    assert.equal(authorization.searchParams.get("code_challenge_method"), "S256");
    assert.ok((authorization.searchParams.get("code_challenge")?.length ?? 0) >= 43);
    const state = authorization.searchParams.get("state");
    assert.ok(state);

    await assert.rejects(
        () => connection.finishAuthorization(`${origin}/callback?code=fixture-code&state=wrong&iss=${encodeURIComponent(origin)}`),
        /state does not match/,
    );
    await connection.finishAuthorization(
        `${origin}/callback?code=fixture-code&state=${encodeURIComponent(state)}&iss=${encodeURIComponent(origin)}`,
    );
    assert.deepEqual((await connection.tools()).map(({ name }) => name), ["echo"]);
    const tokenRequest = tokenRequests[0];
    assert.ok(tokenRequest);
    assert.equal(tokenRequest.get("grant_type"), "authorization_code");
    assert.equal(tokenRequest.get("code"), "fixture-code");
    assert.equal(tokenRequest.get("redirect_uri"), `${origin}/callback`);
    assert.ok((tokenRequest.get("code_verifier")?.length ?? 0) >= 43);
    assert.equal(tokenRequest.get("resource"), `${origin}/mcp`);
});

test("{§oauth-continuation} an expired access token refreshes with the stored grant without user interaction", async (t) => {
    let origin = "";
    let issuedAt = Number.POSITIVE_INFINITY;
    const tokenRequests: URLSearchParams[] = [];
    const served = await serveMcpHttp(t, handler(), (request) => {
        const url = new URL(request.url);
        if (url.pathname === "/mcp") {
            if (
                request.headers.get("authorization") === "Bearer access-token-2"
                || (
                    request.headers.get("authorization") === "Bearer access-token-1"
                    && Date.now() - issuedAt < 1000
                )
            ) {
                return null;
            }
            return new Response("unauthorized", {
                status: 401,
                headers: {
                    "www-authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`,
                },
            });
        }
        if (url.pathname === "/.well-known/oauth-protected-resource/mcp") {
            return Response.json({
                resource: `${origin}/mcp`,
                authorization_servers: [origin],
                scopes_supported: ["mcp:read"],
            });
        }
        if (url.pathname === "/.well-known/oauth-authorization-server") {
            return Response.json({
                issuer: origin,
                authorization_endpoint: `${origin}/authorize`,
                token_endpoint: `${origin}/token`,
                response_types_supported: ["code"],
                grant_types_supported: ["authorization_code", "refresh_token"],
                code_challenge_methods_supported: ["S256"],
                token_endpoint_auth_methods_supported: ["none"],
                scopes_supported: ["mcp:read", "offline_access"],
                client_id_metadata_document_supported: true,
                authorization_response_iss_parameter_supported: true,
            });
        }
        if (url.pathname === "/token") {
            return request.text().then((body) => {
                const params = new URLSearchParams(body);
                tokenRequests.push(params);
                if (params.get("grant_type") === "refresh_token") {
                    return Response.json({
                        access_token: "access-token-2",
                        token_type: "Bearer",
                        expires_in: 3600,
                        scope: "mcp:read offline_access",
                    });
                }
                issuedAt = Date.now();
                return Response.json({
                    access_token: "access-token-1",
                    token_type: "Bearer",
                    expires_in: 1,
                    refresh_token: "refresh-token-1",
                    scope: "mcp:read offline_access",
                });
            });
        }
        return new Response("not found", { status: 404 });
    });
    origin = new URL(served.url).origin;
    const connection = new ServerConnection({ ...httpServer("oauth", served.url), authorization: {
            type: "oauth",
            redirectUrl: `${origin}/callback`,
            clientMetadataUrl: "https://client.example.test/oauth/metadata.json",
            scope: "mcp:read",
        } }, floor);
    t.after(() => connection.close());

    let authorizationUrl = "";
    await assert.rejects(
        () => connection.connect(),
        (error) => {
            assert.ok(error instanceof AuthorizationRequiredError);
            assert.ok(error.authorizationUrl);
            authorizationUrl = error.authorizationUrl;
            return true;
        },
    );
    const state = new URL(authorizationUrl).searchParams.get("state");
    assert.ok(state);
    await connection.finishAuthorization(
        `${origin}/callback?code=fixture-code&state=${encodeURIComponent(state)}&iss=${encodeURIComponent(origin)}`,
    );
    assert.deepEqual((await connection.tools()).map(({ name }) => name), ["echo"]);
    assert.equal(tokenRequests.length, 1);

    await delay(1200);
    const renewed = await connection.callTool("echo", { message: "after-expiry" });
    assert.deepEqual(renewed.content, [{ type: "text", text: "after-expiry" }]);
    assert.equal(tokenRequests.length, 2, "expiry surfaces one refresh round-trip");
    const refreshRequest = tokenRequests[1];
    assert.ok(refreshRequest);
    assert.equal(refreshRequest.get("grant_type"), "refresh_token");
    assert.equal(refreshRequest.get("refresh_token"), "refresh-token-1");
});

test("{§mcp-authority} unavailable deprecated DCR is attributed without probing it", async (t) => {
    let origin = "";
    let registrationRequests = 0;
    const served = await serveMcpHttp(t, handler(), (request) => {
        const url = new URL(request.url);
        if (url.pathname === "/mcp") {
            return new Response("unauthorized", {
                status: 401,
                headers: {
                    "www-authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`,
                },
            });
        }
        if (url.pathname === "/.well-known/oauth-protected-resource/mcp") {
            return Response.json({
                resource: `${origin}/mcp`,
                authorization_servers: [origin],
            });
        }
        if (url.pathname === "/.well-known/oauth-authorization-server") {
            return Response.json({
                issuer: origin,
                authorization_endpoint: `${origin}/authorize`,
                token_endpoint: `${origin}/token`,
                response_types_supported: ["code"],
                grant_types_supported: ["authorization_code"],
                code_challenge_methods_supported: ["S256"],
            });
        }
        if (url.pathname === "/register") registrationRequests += 1;
        return new Response("not found", { status: 404 });
    });
    origin = new URL(served.url).origin;
    const connection = new ServerConnection({ ...httpServer("dcr-unavailable", served.url), authorization: {
            type: "oauth",
            redirectUrl: `${origin}/callback`,
        } }, floor);
    t.after(() => connection.close());

    await assert.rejects(
        () => connection.connect(),
        (error) => {
            assert.match(String((error as Error).cause), /Dynamic Client Registration endpoint/);
            return true;
        },
    );
    assert.equal(registrationRequests, 0);
});

test("{§mcp-authority} OAuth rejects legacy endpoint inference without metadata", async (t) => {
    let origin = "";
    const legacyEndpointRequests: string[] = [];
    const served = await serveMcpHttp(t, handler(), (request) => {
        const url = new URL(request.url);
        if (url.pathname === "/mcp") {
            return new Response("unauthorized", {
                status: 401,
                headers: {
                    "www-authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`,
                },
            });
        }
        if (url.pathname === "/.well-known/oauth-protected-resource/mcp") {
            return Response.json({
                resource: `${origin}/mcp`,
                authorization_servers: [origin],
            });
        }
        if (["/authorize", "/token", "/register"].includes(url.pathname)) {
            legacyEndpointRequests.push(url.pathname);
        }
        return new Response("not found", { status: 404 });
    });
    origin = new URL(served.url).origin;
    const connection = new ServerConnection({ ...httpServer("missing-auth-metadata", served.url), authorization: {
            type: "oauth",
            redirectUrl: `${origin}/callback`,
        } }, floor);
    t.after(() => connection.close());

    await assert.rejects(
        () => connection.connect(),
        (error) => {
            assert.match(String((error as Error).cause), /authorization-server metadata/);
            return true;
        },
    );
    assert.deepEqual(legacyEndpointRequests, []);
});

// {§mcp-authority} — the SDK stops its aggregating walk silently when a server repeats a
// cursor and would cache the partial catalog as complete; this client refuses the repeated page.
const pagedHandler = (pages: Array<{ tools: string[]; nextCursor?: string }>): McpHttpHandler => createMcpHandler(() => {
    const server = new McpServer({ name: "paged-fixture", version: "1.0.0" });
    server.server.registerCapabilities({ tools: {} });
    server.server.setRequestHandler("tools/list", (request) => {
        const cursor = request.params?.cursor;
        const index = cursor === undefined ? 0 : Number(cursor);
        const page = pages[index];
        if (page === undefined) throw new Error(`no page ${index}`);
        return {
            tools: page.tools.map((name) => ({ name, description: name, inputSchema: { type: "object" as const } })),
            ...(page.nextCursor === undefined ? {} : { nextCursor: page.nextCursor }),
        };
    });
    return server;
}, { legacy: "reject", responseMode: "auto", keepAliveMs: 0 });

test("{§mcp-authority} a catalog whose pagination never converges is an error, never a partial listing", async (t) => {
    const served = await serveMcpHttp(t, pagedHandler([
        { tools: ["page_0"], nextCursor: "1" },
        { tools: ["page_1"], nextCursor: "1" },
    ]));
    const connection = new ServerConnection(httpServer("paged", served.url), floor);
    t.after(() => connection.close());
    await assert.rejects(connection.catalog(), {
        name: "CatalogNonConvergenceError",
        message: "tools/list: server pagination did not converge; cursor \"1\" was returned twice, so the catalog is incomplete",
    });
});

test("{§mcp-authority} a converging paginated catalog aggregates every page", async (t) => {
    const served = await serveMcpHttp(t, pagedHandler([
        { tools: ["page_0"], nextCursor: "1" },
        { tools: ["page_1"], nextCursor: "2" },
        { tools: ["page_2"] },
    ]));
    const connection = new ServerConnection(httpServer("paged", served.url), floor);
    t.after(() => connection.close());
    const catalog = await connection.catalog();
    assert.deepEqual(catalog.tools.map(({ name }) => name), ["page_0", "page_1", "page_2"]);
});

// ─────────────────────────────────────────────────────────────────────────────
// Header Declarations & Protocol Headers ({§mcp-transports}, {§mcp-transports})
// ─────────────────────────────────────────────────────────────────────────────

const invalidNumberHeader = { type: "object", properties: { score: { type: "number", "x-mcp-header": "Score" } }, required: ["score"] } as const;
const validRegionHeader = { type: "object", properties: { region: { type: "string", "x-mcp-header": "Region" } }, required: ["region"] } as const;

const headerDeclServer = (tasks: boolean) => createMcpHandler(() => {
    const instance = new McpServer(
        { name: tasks ? "tasks-leg" : "direct-leg", version: "1.0.0" },
        tasks ? { capabilities: { extensions: { [MCP_TASKS_EXTENSION_ID]: {} } } } : {},
    );
    instance.registerTool("valid_tool", { inputSchema: fromJsonSchema(validRegionHeader) }, async () => ({ content: [{ type: "text", text: "valid called" }] }));
    instance.registerTool("invalid_number_header", { inputSchema: fromJsonSchema(invalidNumberHeader) }, async () => ({ content: [{ type: "text", text: "must never run" }] }));
    return instance;
}, { legacy: "reject", responseMode: "auto", keepAliveMs: 0 });

for (const [leg, tasks] of [["direct", false], ["tasks", true]] as const) {
    test(`{§mcp-transports} on the ${leg} leg an invalid x-mcp-header declaration is refused before any request is sent`, async (t) => {
        const { url, requests } = await serveMcpHttp(t, headerDeclServer(tasks));
        const connection = new ServerConnection({ type: "streamable-http", url }, floor, { alias: `${leg}-leg` });
        try {
            const tools = await connection.tools();
            const invalid = tools.find((tool) => tool.name === "invalid_number_header");
            assert.ok(invalid, "the listing carries the invalid definition; the refusal is the call's");
            for (const definition of [invalid, undefined]) {
                await assert.rejects(
                    connection.callTool("invalid_number_header", { score: 1 }, undefined, undefined, undefined, definition),
                    (error: unknown) => {
                        assert.ok(error instanceof HeaderDeclarationError);
                        assert.equal(error.tool, "invalid_number_header");
                        assert.equal(error.declaration, "score: x-mcp-header 'Score' on type number; permitted on string, integer and boolean");
                        return true;
                    },
                    definition === undefined ? "the listing supplies the definition when the caller does not" : "the caller's definition is scanned",
                );
            }
            const calls = requests.filter((request) => wireRequest(request).method === "tools/call");
            assert.equal(calls.length, 0, "no tools/call reached the transport");
            if (!tasks) {
                const result = await connection.callTool("valid_tool", { region: "us-west1" }) as { content: Array<{ text: string }> };
                assert.equal(result.content[0]?.text, "valid called", "a valid tool on the same server is still called");
                const valid = requests.filter((request) => wireRequest(request).method === "tools/call");
                assert.equal(valid.length, 1);
                assert.equal(valid[0]?.headers.get("mcp-param-region"), "us-west1", "its declared parameter is mirrored");
            }
        } finally {
            await connection.close();
        }
    });
}

test("{§mcp-transports} MCP routing header values preserve safe ASCII and encode ambiguous values", () => {
    assert.equal(mcpRoutingHeaderValue("task-42"), "task-42");
    assert.equal(
        mcpRoutingHeaderValue(" task-α"),
        `=?base64?${Buffer.from(" task-α", "utf8").toString("base64")}?=`,
    );
    assert.equal(
        mcpRoutingHeaderValue("=?base64?already?="),
        `=?base64?${Buffer.from("=?base64?already?=", "utf8").toString("base64")}?=`,
    );
});

test("{§mcp-transports} task-aware raw tool calls mirror declared primitive routing parameters", () => {
    const tool = {
        name: "defer",
        inputSchema: {
            type: "object",
            properties: {
                tenant: { type: "string", "x-mcp-header": "Tenant" },
                verbose: { type: "boolean", "x-mcp-header": "Verbose" },
                nested: {
                    type: "object",
                    properties: {
                        priority: { type: "integer", "x-mcp-header": "Priority" },
                    },
                },
                ignored: { type: "array", items: { type: "string" } },
            },
        },
    } satisfies Tool;
    assert.deepEqual(mcpParamHeaders(tool, {
        tenant: "α",
        verbose: false,
        nested: { priority: 3 },
        ignored: ["not-a-header"],
    }), {
        "Mcp-Param-Tenant": `=?base64?${Buffer.from("α", "utf8").toString("base64")}?=`,
        "Mcp-Param-Verbose": "false",
        "Mcp-Param-Priority": "3",
    });
    assert.deepEqual(mcpParamHeaders(tool, { nested: { priority: 2.5 }, tenant: null }), {}, "a non-integer never mirrors an integer declaration");
});

test("{§mcp-transports} every declaration form SEP-2243 forbids is refused naming the tool and the declaration", () => {
    type PropertySchema = NonNullable<Tool["inputSchema"]["properties"]>[string];
    const property = (schema: PropertySchema): Tool["inputSchema"] => ({ type: "object", properties: { field: schema } });
    const cases: Array<{ name: string; inputSchema: Tool["inputSchema"]; declaration: RegExp }> = [
        { name: "root", inputSchema: { type: "object", "x-mcp-header": "Root" }, declaration: /^\(root\): x-mcp-header outside a chain of properties$/u },
        { name: "under-items", inputSchema: { type: "object", properties: { list: { type: "array", items: { type: "string", "x-mcp-header": "Item" } } } }, declaration: /^list\.<items>: x-mcp-header outside a chain of properties$/u },
        { name: "under-additional", inputSchema: { type: "object", additionalProperties: { type: "string", "x-mcp-header": "Extra" } }, declaration: /^<additionalProperties>: /u },
        { name: "under-one-of", inputSchema: { type: "object", oneOf: [{ type: "object", properties: { a: { type: "string", "x-mcp-header": "A" } } }] }, declaration: /^<oneOf>\.a: x-mcp-header outside/u },
        { name: "under-if", inputSchema: { type: "object", if: { properties: { a: { type: "string", "x-mcp-header": "A" } } } }, declaration: /^<if>\.a: /u },
        { name: "under-defs", inputSchema: { type: "object", $defs: { shared: { type: "string", "x-mcp-header": "Shared" } } }, declaration: /^<\$defs>: /u },
        { name: "empty", inputSchema: property({ type: "string", "x-mcp-header": "" }), declaration: /^field: x-mcp-header is not a non-empty string$/u },
        { name: "not-a-string", inputSchema: property({ type: "string", "x-mcp-header": 7 }), declaration: /is not a non-empty string$/u },
        { name: "space", inputSchema: property({ type: "string", "x-mcp-header": "Bad Name" }), declaration: /'Bad Name' is not an RFC 9110 token$/u },
        { name: "colon", inputSchema: property({ type: "string", "x-mcp-header": "Bad:Name" }), declaration: /is not an RFC 9110 token$/u },
        { name: "non-ascii", inputSchema: property({ type: "string", "x-mcp-header": "Région" }), declaration: /is not an RFC 9110 token$/u },
        { name: "control", inputSchema: property({ type: "string", "x-mcp-header": "Bad\nName" }), declaration: /is not an RFC 9110 token$/u },
        { name: "number", inputSchema: property({ type: "number", "x-mcp-header": "Score" }), declaration: /^field: x-mcp-header 'Score' on type number; permitted on string, integer and boolean$/u },
        { name: "object", inputSchema: property({ type: "object", "x-mcp-header": "Obj" }), declaration: /on type object;/u },
        { name: "array", inputSchema: property({ type: "array", "x-mcp-header": "Arr" }), declaration: /on type array;/u },
        { name: "null", inputSchema: property({ type: "null", "x-mcp-header": "Nil" }), declaration: /on type null;/u },
        { name: "untyped", inputSchema: property({ "x-mcp-header": "Untyped" }), declaration: /on type \(none\);/u },
        { name: "duplicate", inputSchema: { type: "object", properties: { a: { type: "string", "x-mcp-header": "Region" }, b: { type: "string", "x-mcp-header": "Region" } } }, declaration: /^b: x-mcp-header 'Region' repeats 'Region'$/u },
        { name: "duplicate-case", inputSchema: { type: "object", properties: { a: { type: "string", "x-mcp-header": "Region" }, b: { type: "integer", "x-mcp-header": "REGION" } } }, declaration: /^b: x-mcp-header 'REGION' repeats 'Region'$/u },
    ];
    for (const specimen of cases) {
        const tool = { name: `invalid_${specimen.name}`, inputSchema: specimen.inputSchema } satisfies Tool;
        assert.throws(() => assertHeaderDeclarations(tool), (error: unknown) => {
            assert.ok(error instanceof HeaderDeclarationError, specimen.name);
            assert.equal(error.tool, tool.name, specimen.name);
            assert.match(error.declaration, specimen.declaration, specimen.name);
            return true;
        }, specimen.name);
    }
    assert.doesNotThrow(() => assertHeaderDeclarations({
        name: "valid_tool",
        inputSchema: {
            type: "object",
            properties: {
                region: { type: "string", "x-mcp-header": "Region" },
                plain: { type: "number" },
                nested: { type: "object", properties: { priority: { type: "integer", "x-mcp-header": "Priority" } } },
                list: { type: "array", items: { type: "string" } },
            },
        },
    } satisfies Tool), "a plain number and an undeclared array are not declarations");
});

// ─────────────────────────────────────────────────────────────────────────────
// Extension Channel ({§mcp-authority})
// ─────────────────────────────────────────────────────────────────────────────

test("{§mcp-authority} coalesced core progress is delivered before its response settles", async () => {
    const observed: string[] = [];
    const transport: Transport = {
        start: async () => undefined,
        send: async (message) => {
            if (!("method" in message) || !("id" in message)) return;
            if (message.method === "server/discover") {
                transport.onmessage?.({
                    jsonrpc: "2.0",
                    id: message.id,
                    result: {
                        resultType: "complete",
                        protocolVersion: "2026-07-28",
                        supportedVersions: ["2026-07-28"],
                        serverInfo: { name: "fixture", version: "1.0.0" },
                        capabilities: { tools: {} },
                    },
                });
                return;
            }
            transport.onmessage?.({
                jsonrpc: "2.0",
                method: "notifications/progress",
                params: {
                    progressToken: message.id,
                    progress: 1,
                    _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28" },
                },
            });
            transport.onmessage?.({
                jsonrpc: "2.0",
                id: message.id,
                result: { resultType: "complete", tools: [], ttlMs: 0, cacheScope: "private" },
            });
        },
        close: async () => undefined,
    };
    const channel = new ExtensionChannel(
        { name: "test", version: "1.0.0" },
        { versionNegotiation: { mode: "auto" } },
    );
    await channel.connect(transport);
    await channel.listTools(undefined, {
        onprogress: () => {
            observed.push("progress");
        },
    });
    observed.push("response");

    assert.deepEqual(observed, ["progress", "response"]);
    await channel.close();
});
