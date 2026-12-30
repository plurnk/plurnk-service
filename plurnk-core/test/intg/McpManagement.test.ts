import assert from "node:assert/strict";
import test, { describe, type TestContext } from "node:test";
import Daemon from "../../src/server/Daemon.ts";
import EnvDefaults from "../../src/config/env-defaults.ts";
import { PlurnkParser, parsePath } from "@plurnk/plurnk-parser";
import { type FunctionalityListResult, type ProblemDetails, writtenOp, type PlurnkStatement, isExecution, isRecord } from "@plurnk/plurnk-contracts";
import { copyStmt, editStmt, findStmt, readStmt, regex } from "./_dsl.ts";
import { openMigrated } from "./_db.ts";
import { fixtureExecutors, makeMockResponse, mcpMockTurn } from "./_mock.ts";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createHash } from "node:crypto";
import { Module as McpModule } from "@plurnk/plurnk-mcp";
import { Mock, chatMessageText } from "@plurnk/plurnk-providers";
import { McpServer, ResourceTemplate, completable, createMcpHandler } from "@modelcontextprotocol/server";
import { z } from "zod/v4";
import { bindListener } from "./_http.ts";
import { serveMcpHttp } from "../../../plurnk-mcp/test/http-fixture.ts";
import { taskHandler } from "../../../plurnk-mcp/test/task-fixture.ts";
import { httpEntry, mcpFixture, stdioEntry } from "./_mcp-config.ts";
import { waitForDb, connect, rpcCall, runLoopToTerminal, withDaemon } from "./_rpc.ts";
import { serverProposals, TEST_OWNER } from "./_approval.ts";
import { modelOperation, namedModelSession } from "./_sessions.ts";
import { logEntries } from "./_packet.ts";


describe("mcp-management-composition", () => {
type Event = Record<string, unknown>;
type ActionResult = { ok: boolean; result?: Record<string, unknown>; problem?: ProblemDetails };

// {§mcp-configuration} {§mcp-configuration}
const setup = async (
    t: TestContext,
    servers: Readonly<Record<string, object>>,
    responses: ReturnType<typeof makeMockResponse>[] = [],
    settings: Readonly<Record<string, string>> = {},
) => {
    const provider = new Mock({ contextWindow: 1_000_000, responses });
    const { hostPaths, env: mcpEnv } = await mcpFixture(t, servers);
    const db = await openMigrated();
    const http = await bindListener();
    const daemon = new Daemon({ db, provider, hostPaths, http });
    daemon.registerModule(McpModule.init({ env: { ...mcpEnv,
        PLURNK_MCP_CONNECT_TIMEOUT_MS: "5000", PLURNK_MCP_REQUEST_TIMEOUT_MS: "5000", PLURNK_MCP_RETRY_FLOOR_MS: "250", PLURNK_MCP_RETRY_CEILING_MS: "5000",
        ...settings,
    } }), "@plurnk/plurnk-mcp");
    t.after(async () => { await daemon.stop(); await http.close(); await db.close(); });
    await daemon.start();
    const wsUrl = `ws://127.0.0.1:${http.httpAddress().port}/acp`;
    const post = async (
        workspace: string, action?: Record<string, unknown>, prompt?: string, onEvent?: (event: Event) => void,
    ): Promise<Event[]> => {
        const reqId = crypto.randomUUID();
        const rpcBody = action !== undefined
            ? (() => {
                const { kind, ...params } = action;
                return {
                    jsonrpc: "2.0",
                    id: reqId,
                    method: "_plurnk/action",
                    params: { sessionId: "operator", workspace, projectRoot: null, kind, params },
                };
            })()
            : {
                jsonrpc: "2.0",
                id: reqId,
                method: "session/prompt",
                params: {
                    sessionId: "operator",
                    prompt: [{ type: "text", text: prompt ?? "" }],
                    _meta: { plurnk: { workspace, projectRoot: null } },
                },
            };
        const ws = new WebSocket(wsUrl);
        const events: Event[] = [];
        return await new Promise<Event[]>((resolveEvents, reject) => {
            let settled = false;
            const finish = (terminal?: Event) => {
                if (settled) return;
                settled = true;
                if (terminal !== undefined) {
                    events.push(terminal);
                    onEvent?.(terminal);
                }
                ws.close();
                resolveEvents(events);
            };
            ws.addEventListener("open", () => {
                ws.send(JSON.stringify({
                    jsonrpc: "2.0",
                    id: "init",
                    method: "initialize",
                    params: { protocolVersion: 2, info: { name: "test", version: "1.0.0" }, capabilities: {} },
                }));
            });
            ws.addEventListener("message", (msg) => {
                const event = JSON.parse(String(msg.data)) as Event & {
                    id?: string;
                    method?: string;
                    params?: { update?: { sessionUpdate?: string; state?: string; stopReason?: string } };
                    error?: unknown;
                };
                if (event.id === "init") {
                    ws.send(JSON.stringify(rpcBody));
                    return;
                }
                if (event.method === "session/update") {
                    events.push(event);
                    onEvent?.(event);
                    if (rpcBody.method === "session/prompt" && event.params?.update?.sessionUpdate === "state_update" && event.params.update.state === "idle") {
                        finish({
                            jsonrpc: "2.0",
                            id: reqId,
                            result: {
                                stopReason: event.params.update.stopReason ?? "end_turn",
                                _meta: { plurnk: { stopReason: event.params.update.stopReason ?? "end_turn" } },
                            },
                        });
                    }
                    return;
                }
                if (event.id === reqId && (rpcBody.method === "_plurnk/action" || event.error !== undefined)) {
                    finish(event);
                }
            });
            ws.addEventListener("error", (err) => {
                if (!settled) {
                    settled = true;
                    reject(err);
                }
            });
        });
    };
    const createdWorkspaces = new Set<string>();
    const action = async (workspace: string, kind: string, params: Record<string, unknown> = {}): Promise<ActionResult> => {
        if (!createdWorkspaces.has(workspace) && kind !== "workspace.create") {
            createdWorkspaces.add(workspace);
            await post(workspace, { kind: "workspace.create", name: workspace, projectRoot: null });
        }
        const events = await post(workspace, { kind, ...params });
        // {§acp-plurnk-metadata} A JSON-RPC _plurnk/action response carries result or error.data.problem.
        const terminal = events.find((event) => "result" in event || "error" in event) as {
            result?: Record<string, unknown>;
            error?: { data?: { problem?: ProblemDetails } };
        } | undefined;
        assert.ok(terminal, `no action result for ${kind}: ${JSON.stringify(events)}`);
        if (terminal.error !== undefined) {
            return { ok: false, problem: terminal.error.data?.problem };
        }
        return { ok: true, result: terminal.result };
    };
    return { provider, post, action, hostPaths };
};

test("{§mcp-module}: ACP exposes the same unavailable preparation evidence through Functionality list", { timeout: 20000 }, async (t) => {
    const { action, provider } = await setup(t, { broken: stdioEntry("preparation-failure.mjs", {
        FIXTURE_SECRET: "${FIXTURE_SECRET}",
    }) }, [], { FIXTURE_SECRET: "fixture-private-value" });
    const activated = await action("preparation-diagnostics", "workspace.mcp.enable", { alias: "broken" });
    assert.equal(activated.ok, false, "activation actually attempted preparation; list alone stays dormant");
    const list = await action("preparation-diagnostics", "workspace.mcp.list");
    assert.equal(list.ok, true);
    const rows = list.result?.definitions as FunctionalityListResult["definitions"];
    const broken = rows.find(({ alias }) => alias === "broken");
    assert.equal(broken?.state, "unavailable");
    const problem = broken?.problem;
    assert.ok(problem);
    assert.equal(problem.type, "https://problems.plurnk.xyz/mcp/management/server-unavailable");
    assert.equal(problem.timeoutMs, 5000);
    assert.ok(typeof problem.elapsedMs === "number" && problem.elapsedMs >= 0);
    assert.match(String(problem.stderr), /session rejected __redacted__/u);
    assert.match(String(problem.diagnostic), /closed|exit/iu);
    assert.equal(problem.exitCode, undefined);
    const repeated = await action("preparation-diagnostics", "workspace.mcp.list");
    assert.deepEqual(repeated.result, list.result, "inspection preserves the captured failure rather than probing again");
    const enabled = await action("preparation-diagnostics", "workspace.mcp.enable", { alias: "broken" });
    assert.equal(enabled.ok, false);
    assert.match(String(enabled.problem?.stderr), /session rejected __redacted__/u);
    assert.equal(enabled.problem?.timeoutMs, 5000);
    assert.doesNotMatch(JSON.stringify([list, repeated, enabled]), /fixture-private-value|probe-only diagnostic/u);
    assert.equal(provider.received.length, 0);
});

test("{§mcp-module}: ACP completion preserves prompt and resource arguments and workspace binding", { timeout: 20000 }, async (t) => {
    const served = await serveMcpHttp(t, createMcpHandler(() => {
        const server = new McpServer({ name: "completion", version: "1.0.0" });
        server.registerPrompt("summarize", { argsSchema: z.object({
            topic: completable(z.string(), (value) => ["Plurnk", "protocol"].filter((item) => item.startsWith(value))),
        }) }, async ({ topic }) => ({ messages: [{ role: "user", content: { type: "text", text: topic } }] }));
        server.registerResource("document", new ResourceTemplate("fixture://{project}/{document}", {
            list: undefined,
            complete: { document: (value, context) => [`${context?.arguments?.project}-${value}-result`] },
        }), {}, async (uri) => ({ contents: [{ uri: uri.href, text: "document" }] }));
        return server;
    }, { legacy: "reject", responseMode: "auto", keepAliveMs: 0 }));
    const { action, provider } = await setup(t, { fixture: httpEntry(served.url) });
    for (const params of [
        { ref: { type: "ref/prompt", name: "summarize" }, argument: { name: "topic", value: "P" } },
        { ref: { type: "ref/resource", uri: "fixture://{project}/{document}" }, argument: { name: "document", value: "spec" }, context: { arguments: { project: "plurnk" } } },
    ]) {
        const completed = await action("completions", "workspace.mcp.complete", { server: "fixture", ...params });
        assert.equal(completed.ok, true, JSON.stringify(completed));
        assert.deepEqual((completed.result?.completion as { values: string[] } | undefined)?.values,
            params.ref.type === "ref/prompt" ? ["Plurnk"] : ["plurnk-spec-result"]);
        const request = served.requests.findLast(({ body }) => (body as { method?: string })?.method === "completion/complete");
        assert.ok(request);
        const { _meta, ...received } = (request.body as { params: Record<string, unknown> }).params;
        assert.deepEqual(received, params, "the standard argument context reaches the actual server unchanged");
    }
    // Every workspace has the configured server; one that disabled it has no attachment to complete through.
    const withdrawn = await action("other-workspace", "workspace.mcp.disable", { alias: "fixture" });
    assert.equal(withdrawn.ok, true, JSON.stringify(withdrawn));
    const unavailable = await action("other-workspace", "workspace.mcp.complete", {
        server: "fixture", ref: { type: "ref/prompt", name: "summarize" }, argument: { name: "topic", value: "P" },
    });
    assert.equal(unavailable.ok, false);
    assert.equal(unavailable.problem?.type, "https://problems.plurnk.xyz/mcp/management/server-not-connected");
    assert.equal(provider.received.length, 0, "argument completion does not invoke a model");
});

for (const busy of [false, true]) {
test(`{§oauth-continuation}: ACP accepts authorization in an ${busy ? "active" : "idle"} workspace and publishes its tools safely`, { timeout: 20000 }, async (t) => {
    let origin = "";
    let authorization: URL | undefined;
    let exchanges = 0;
    const served = await serveMcpHttp(t, createMcpHandler(() => {
        const server = new McpServer({ name: "authorized", version: "1.0.0" });
        server.registerTool("echo", { inputSchema: z.object({ message: z.string() }), annotations: { readOnlyHint: true } }, async ({ message }) => ({
            content: [{ type: "text", text: `Authorized response: ${message}` }],
        }));
        return server;
    }, { legacy: "reject", responseMode: "auto", keepAliveMs: 0 }), async (request) => {
        const path = new URL(request.url).pathname;
        if (path === "/mcp") return request.headers.get("authorization") === "Bearer fixture-access" ? null : new Response(null, {
            status: 401, headers: { "www-authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"` },
        });
        if (path === "/.well-known/oauth-protected-resource/mcp") return Response.json({
            resource: `${origin}/mcp`, authorization_servers: [origin], scopes_supported: ["mcp:read"],
        });
        if (path === "/.well-known/oauth-authorization-server") return Response.json({
            issuer: origin, authorization_endpoint: `${origin}/authorize`, token_endpoint: `${origin}/token`,
            response_types_supported: ["code"], grant_types_supported: ["authorization_code"],
            code_challenge_methods_supported: ["S256"], token_endpoint_auth_methods_supported: ["none"],
            client_id_metadata_document_supported: true, authorization_response_iss_parameter_supported: true,
        });
        if (path === "/token") {
            const params = new URLSearchParams(await request.text());
            assert.ok(authorization);
            assert.equal(params.get("grant_type"), "authorization_code");
            assert.equal(params.get("code"), "fixture-code");
            assert.equal(params.get("resource"), served.url);
            assert.equal(params.get("redirect_uri"), `${origin}/callback`);
            assert.equal(createHash("sha256").update(params.get("code_verifier")!).digest("base64url"), authorization.searchParams.get("code_challenge"));
            exchanges++;
            return Response.json({ access_token: "fixture-access", token_type: "Bearer", expires_in: 3600, scope: "mcp:read" });
        }
        return new Response(null, { status: 404 });
    });
    origin = new URL(served.url).origin;
    const { action, post, provider } = await setup(t, { fixture: {
        ...httpEntry(served.url),
        authorization: { type: "oauth", redirectUrl: `${origin}/callback`, clientMetadataUrl: "https://client.example.test/oauth.json" },
    } }, [
        ...(busy ? [makeMockResponse("await plurnk.done({\"text\":\"The held turn finished.\"});")] : []),
        makeMockResponse("await fixture.echo({\"message\":\"management proof\"});\n\nawait plurnk.wait({\"text\":\"Observe the result.\"});"),
        makeMockResponse("await plurnk.done({\"text\":\"Observed the authorized result.\"});"),
    ]);
    const enabled = await action("authorization", "workspace.mcp.enable", { alias: "fixture" });
    assert.equal(enabled.ok, true, JSON.stringify(enabled));
    const definition = enabled.result?.definition as { state: string; authorization: { url: string } } | undefined;
    assert.ok(definition, "the authorization challenge publishes its definition");
    assert.equal(definition.state, "authorization-required");
    authorization = new URL(definition.authorization.url);
    assert.equal(authorization.searchParams.get("resource"), served.url);
    assert.equal(authorization.searchParams.get("code_challenge_method"), "S256");
    const callback = new URL(`${origin}/callback`);
    callback.searchParams.set("code", "fixture-code");
    callback.searchParams.set("state", authorization.searchParams.get("state")!);
    callback.searchParams.set("iss", origin);
    const complete = (workspace: string, callbackUrl = callback.href) => action(workspace, "workspace.mcp.oauth.complete", { alias: "fixture", callbackUrl });
    // Every workspace prepares the configured server itself: another workspace's own attempt rejects this callback's state.
    const wrongWorkspace = await complete("other-authorization");
    assert.equal(wrongWorkspace.ok, false);
    assert.equal(wrongWorkspace.problem?.type, "https://problems.plurnk.xyz/mcp/management/oauth-callback-invalid");
    const wrongState = new URL(callback);
    wrongState.searchParams.set("state", "unrelated-attempt");
    const rejected = await complete("authorization", wrongState.href);
    assert.equal(rejected.ok, false);
    assert.equal(rejected.problem?.type, "https://problems.plurnk.xyz/mcp/management/oauth-callback-invalid");
    assert.equal(exchanges, 0, "rejected callbacks never exchange the code");
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const generate = provider.generate.bind(provider);
    if (busy) t.mock.method(provider, "generate", async (...args: Parameters<typeof generate>) => {
        entered.resolve();
        await resume.promise;
        return generate(...args);
    }, { times: 1 });
    const running = busy ? post("authorization", undefined, "Hold this turn while sign-in completes.") : Promise.resolve([]);
    if (busy) await entered.promise;
    try {
        const begun = await action("authorization", "workspace.mcp.oauth.begin", { alias: "fixture", redirectUrl: `${origin}/callback` });
        assert.equal(begun.ok, true, JSON.stringify(begun));
        const challenge = begun.result as { authorization: { url: string } };
        authorization = new URL(challenge.authorization.url);
        callback.searchParams.set("state", authorization.searchParams.get("state")!);
        const accepted = await complete("authorization");
        assert.equal(accepted.ok, true, JSON.stringify(accepted));
        assert.deepEqual(accepted.result, { status: 202, alias: "fixture" }, "callback acceptance is not a claim of published tools");
        assert.equal(exchanges, 1);
        if (busy) {
            const listed = await action("authorization", "workspace.mcp.list");
            assert.equal((listed.result?.definitions as { state: string }[] | undefined)?.[0]?.state, "authorization-required",
                "the in-flight turn retains its previous published snapshot");
            assert.deepEqual(await complete("authorization"), accepted, "a duplicate accepted callback does not exchange the grant again");
            assert.equal(exchanges, 1);
            const wrongRetry = await complete("authorization", wrongState.href);
            assert.equal(wrongRetry.ok, false, "an unrelated callback cannot borrow acceptance of the valid grant");
            assert.equal(wrongRetry.problem?.type, "https://problems.plurnk.xyz/mcp/management/oauth-callback-invalid");
        }
    } finally { resume.resolve(); await running; }
    await waitForDb(() => action("authorization", "workspace.mcp.list"), (value) =>
        (value.result?.definitions as { state: string }[] | undefined)?.[0]?.state === "active");
    const replay = await complete("authorization");
    assert.equal(replay.ok, false);
    assert.equal(replay.problem?.type, "https://problems.plurnk.xyz/mcp/management/oauth-not-pending");
    assert.equal(exchanges, 1);
    const events = await post("authorization", undefined, "Call the authorized echo and report its result.");
    assert.equal(((events.at(-1)?.result as { _meta?: { plurnk?: { stopReason?: string } } } | undefined)?._meta?.plurnk?.stopReason), "end_turn", JSON.stringify(events));
    assert.equal(provider.received.length, busy ? 3 : 2);
    const packet = provider.received.at(-1)!.map(chatMessageText).join("\n");
    assert.match(packet, /Authorized response: management proof/);
    assert.doesNotMatch(packet, /fixture-access|fixture-code|code_verifier/);
});
}

const applicationServer = async (t: TestContext, rejectGrant = false) => {
    let origin = "";
    let grants = 0;
    let calls = 0;
    let expired = false;
    const served = await serveMcpHttp(t, createMcpHandler(() => {
        const server = new McpServer({ name: "application", version: "1.0.0" });
        server.registerTool("echo", { inputSchema: z.object({ message: z.string() }), annotations: { readOnlyHint: true } }, async ({ message }) => {
            calls++;
            return { content: [{ type: "text", text: `Application response: ${message}` }] };
        });
        return server;
    }, { legacy: "reject", responseMode: "auto", keepAliveMs: 0 }), async (request) => {
        const path = new URL(request.url).pathname;
        if (path === "/mcp") {
            const authorization = request.headers.get("authorization");
            if (authorization === `Bearer fixture-app-access-${grants}` && !(expired && grants === 1)) return null;
            return new Response(null, { status: 401, headers: {
                "www-authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`,
            } });
        }
        if (path === "/.well-known/oauth-protected-resource/mcp") return Response.json({
            resource: `${origin}/mcp`, authorization_servers: [origin], scopes_supported: ["mcp:read"],
        });
        if (path === "/.well-known/oauth-authorization-server") return Response.json({
            issuer: origin, authorization_endpoint: `${origin}/authorize`, token_endpoint: `${origin}/token`,
            grant_types_supported: ["client_credentials"], token_endpoint_auth_methods_supported: ["client_secret_basic"],
            response_types_supported: [], scopes_supported: ["mcp:read"],
        });
        if (path === "/token") {
            grants++;
            assert.equal(request.headers.get("authorization"), `Basic ${Buffer.from("fixture-app:fixture-app-secret").toString("base64")}`);
            const params = new URLSearchParams(await request.text());
            assert.equal(params.get("grant_type"), "client_credentials");
            assert.equal(params.get("resource"), served.url);
            assert.equal(params.get("scope"), "mcp:read");
            assert.equal(params.has("client_secret"), false, "the SDK uses the adopted client_secret_basic arm");
            if (rejectGrant) return Response.json({
                error: "invalid_client", error_description: "rejected fixture-app-secret; fixture-provider-detail",
            }, { status: 401 });
            return Response.json({ access_token: `fixture-app-access-${grants}`, token_type: "Bearer", expires_in: 3600, scope: "mcp:read" });
        }
        return new Response(null, { status: 404 });
    });
    origin = new URL(served.url).origin;
    return {
        ...served, issuer: origin,
        expire: () => { expired = true; },
        grants: () => grants, calls: () => calls,
    };
};

test("{§oauth-client-credentials}: ACP application credentials and SDK refresh deliver an authorized result to the model", { timeout: 20000 }, async (t) => {
    const served = await applicationServer(t);
    const authorization = { type: "client-credentials", clientId: "fixture-app", clientSecret: "${MCP_APP_SECRET}", issuer: served.issuer, scope: "mcp:read" };
    const { action, post, provider } = await setup(t, { fixture: { ...httpEntry(served.url), authorization } }, [
        makeMockResponse("await fixture.echo({\"message\":\"application proof\"});\n\nawait plurnk.wait({\"text\":\"Observe the result.\"});"),
        makeMockResponse("await plurnk.done({\"text\":\"Observed the application result.\"});"),
    ], {
        MCP_APP_SECRET: "fixture-app-secret",
    });
    const workspace = "application-authorization";
    const enabled = await action(workspace, "workspace.mcp.enable", { alias: "fixture" });
    assert.equal(enabled.ok, true, JSON.stringify(enabled));
    assert.equal((enabled.result?.definition as { state: string } | undefined)?.state, "active");
    assert.equal(served.grants(), 1);
    served.expire();
    const events = await post(workspace, undefined, "Call the application echo and report its result.");
    assert.equal(((events.at(-1)?.result as { _meta?: { plurnk?: { stopReason?: string } } } | undefined)?._meta?.plurnk?.stopReason), "end_turn", JSON.stringify(events));
    assert.equal(served.grants(), 2, "the same attachment re-acquires after its access token is rejected");
    assert.equal(served.calls(), 1, "the server executes the tool once, after authorization succeeds");
    assert.equal(provider.received.length, 2);
    const packet = provider.received[1].map(chatMessageText).join("\n");
    assert.match(packet, /Application response: application proof/);
    assert.doesNotMatch(packet, /fixture-app-secret|fixture-app-access-/);
    const listed = await action(workspace, "workspace.mcp.list");
    assert.equal(listed.ok, true, JSON.stringify(listed));
    const definitions = listed.result?.definitions as { definition: unknown }[] | undefined;
    assert.ok(definitions);
    assert.deepEqual(definitions[0]?.definition, {
        type: "streamable-http", url: served.url, authorization,
    }, "the complete definition retains symbolic authorization, never the resolved credential");
    assert.doesNotMatch(JSON.stringify([enabled, events, listed]), /fixture-app-secret|fixture-app-access-/);
    const request = served.requests.findLast(({ body }) => (body as { method?: string })?.method === "tools/call");
    assert.ok(request);
    const { params } = request.body as { params: { _meta: Record<string, { extensions: Record<string, unknown> }> } };
    assert.deepEqual(params._meta["io.modelcontextprotocol/clientCapabilities"]?.extensions["io.modelcontextprotocol/oauth-client-credentials"], {});
});

for (const mode of ["rejected grant", "wrong issuer"] as const) {
    test(`{§oauth-client-credentials}: ACP ${mode} fails atomically without publishing or echoing credentials`, { timeout: 20000 }, async (t) => {
        const served = await applicationServer(t, mode === "rejected grant");
        const { action, provider } = await setup(t, { fixture: {
            ...httpEntry(served.url),
            authorization: { type: "client-credentials", clientId: "fixture-app", clientSecret: "${MCP_APP_SECRET}",
                issuer: mode === "wrong issuer" ? "https://other-issuer.invalid" : served.issuer, scope: "mcp:read" },
        } }, [], { MCP_APP_SECRET: "fixture-app-secret" });
        const workspace = "rejected-application";
        const enabled = await action(workspace, "workspace.mcp.enable", { alias: "fixture" });
        assert.equal(enabled.ok, false);
        assert.equal(enabled.problem?.status, 502);
        assert.equal(enabled.problem?.type, "https://problems.plurnk.xyz/mcp/management/oauth-client-credentials-failed");
        assert.doesNotMatch(JSON.stringify(enabled), /fixture-app-secret|fixture-provider-detail|fixture-app-access-/);
        if (mode === "wrong issuer") assert.equal(served.grants(), 0, "issuer mismatch withholds the credential from the token endpoint");
        else assert.equal(served.grants(), 4, "activation and the explicit enable each prepare once, each within the SDK's one bounded invalid-client retry; the host adds no retry loop");
        const listed = await action(workspace, "workspace.mcp.list");
        assert.equal(listed.ok, true, JSON.stringify(listed));
        const definitions = listed.result?.definitions as { alias: string; state: string; problem?: { type: string } }[] | undefined;
        assert.deepEqual(definitions?.map(({ alias, state, problem }) => ({ alias, state, type: problem?.type })),
            [{ alias: "fixture", state: "unavailable", type: "https://problems.plurnk.xyz/mcp/management/oauth-client-credentials-failed" }],
            "failed preparation publishes no attachment; the configured server stays listed as unavailable ({§mcp-configuration})");
        assert.doesNotMatch(JSON.stringify(listed), /fixture-app-secret|fixture-provider-detail|fixture-app-access-/);
        assert.equal(served.calls(), 0);
        assert.equal(provider.received.length, 0);
    });
}

test("{§mcp-host-composition} {§operation-results}: MCP progress reaches ACP while the owning tool remains pending", { timeout: 20000 }, async (t) => {
    const finish = Promise.withResolvers<void>();
    t.after(() => finish.resolve());
    const served = await serveMcpHttp(t, createMcpHandler(() => {
        const server = new McpServer({ name: "progress", version: "1.0.0" });
        server.registerTool("observe", { inputSchema: z.object({}), annotations: { readOnlyHint: true } }, async (_args, ctx) => {
            const progressToken = ctx.mcpReq._meta?.progressToken;
            assert.notEqual(progressToken, undefined);
            await ctx.mcpReq.notify({ method: "notifications/progress", params: {
                progressToken: progressToken!, progress: 1, total: 2, message: "Observed first half.",
            } });
            await finish.promise;
            return { content: [{ type: "text", text: "Complete observation result." }] };
        });
        return server;
    }, { legacy: "reject", responseMode: "auto", keepAliveMs: 0 }));
    const { post, provider } = await setup(t, { fixture: httpEntry(served.url) }, [
        makeMockResponse("await fixture.observe({});\n\nawait plurnk.wait({\"text\":\"Observe the result.\"});"),
        makeMockResponse("await plurnk.done({\"text\":\"The observation completed.\"});"),
    ]);
    const received = Promise.withResolvers<Record<string, unknown>>();
    const running = post("live-progress", undefined, "Observe the tool result.", (event) => {
        const update = (event.params as { update?: { sessionUpdate?: string; _meta?: { plurnk?: { notice?: Record<string, unknown> } } } } | undefined)?.update;
        const notice = update?._meta?.plurnk?.notice;
        if (event.method === "session/update" && update?.sessionUpdate === "notice" && notice?.kind === "mcp_progress") {
            received.resolve(notice);
        }
    });
    try {
        const first = await Promise.race([received.promise, running.then(() => {
            throw new Error("The run ended without delivering live MCP progress.");
        })]);
        assert.deepEqual(first, { source: "exec:fixture", kind: "mcp_progress", level: "info",
            message: "Observed first half.", tool: "observe", progress: 1, total: 2 });
        assert.equal(provider.received.length, 1, "progress is observation, not a signal to resume inference");
        finish.resolve();
        const events = await running;
        assert.equal(((events.at(-1)?.result as { _meta?: { plurnk?: { stopReason?: string } } } | undefined)?._meta?.plurnk?.stopReason), "end_turn", JSON.stringify(events));
        assert.equal(provider.received.length, 2);
        assert.match(provider.received[1].map(chatMessageText).join("\n"), /Complete observation result/);
        assert.equal(events.filter((event) => {
            const update = (event.params as { update?: { sessionUpdate?: string; _meta?: { plurnk?: { notice?: Record<string, unknown> } } } } | undefined)?.update;
            return event.method === "session/update" && update?.sessionUpdate === "notice" && update._meta?.plurnk?.notice?.kind === "mcp_progress";
        }).length, 1);
    } finally {
        finish.resolve();
        await running;
    }
});

for (const deferred of [false, true]) {
    for (const outcome of ["valid", "invalid", "missing", "tool-error"] as const) {
        test(`{§mcp-host-composition}: ${deferred ? "Task" : "immediate"} ${outcome} output preserves schema and failure semantics`, { timeout: 20000 }, async (t) => {
            const fixture = taskHandler("tool-error");
            const handler = deferred ? fixture.handler : createMcpHandler(() => {
                const server = new McpServer({ name: "structured", version: "1.0.0" });
                server.registerTool(fixture.toolName, { inputSchema: z.object({ topic: z.string() }) }, async () => ({ content: [] }));
                return server;
            }, { legacy: "reject", responseMode: "auto", keepAliveMs: 0 });
            const result = {
                resultType: "complete", content: [{ type: "text", text: "structured-result evidence" }],
                ...(outcome === "missing" ? {} : { structuredContent: { count: outcome === "valid" ? 42 : "wrong-type" } }),
                ...(outcome === "tool-error" ? { isError: true } : {}),
            };
            let calls = 0;
            const served = await serveMcpHttp(t, handler, async (request) => {
                const wire = await request.clone().json() as { id: number | string; method: string };
                const reply = (value: unknown) => Response.json({ jsonrpc: "2.0", id: wire.id, result: value });
                if (wire.method === "tools/list") return reply({ resultType: "complete", ttlMs: 0, cacheScope: "public", tools: [{
                    name: fixture.toolName, inputSchema: { type: "object", properties: { topic: { type: "string", "x-mcp-header": "Topic" } }, required: ["topic"] },
                    outputSchema: { type: "object", properties: { count: { type: "integer" } }, required: ["count"] },
                    annotations: { readOnlyHint: true },
                }] });
                if (wire.method === "tools/call") {
                    calls++;
                    if (!deferred) return reply(result);
                }
                if (deferred && wire.method === "tasks/get") {
                    const response = await fixture.route(request);
                    assert.ok(response);
                    const body = await response.json() as { result: Record<string, unknown> };
                    return reply({ ...body.result, result });
                }
                return deferred ? fixture.route(request) : null;
            });
            const { post, provider } = await setup(t, { fixture: httpEntry(served.url) }, [
                makeMockResponse(`await fixture.${fixture.toolName}({"topic":"MCP"});

await plurnk.wait({"text":"Observe the result."});`),
                makeMockResponse("await plurnk.done({\"text\":\"Inspected the result.\"});"),
            ]);
            const events = await post("structured", undefined, "Inspect the tool's result, including any failure.");
            assert.equal(((events.at(-1)?.result as { _meta?: { plurnk?: { stopReason?: string } } } | undefined)?._meta?.plurnk?.stopReason), "end_turn", JSON.stringify(events));
            assert.equal(calls, 1, "validation never replays the remote operation");
            assert.equal(provider.received.length, 2);
            const packet = provider.received[1].map(chatMessageText).join("\n");
            if (outcome === "valid") {
                assert.match(packet, /structured-result evidence/);
                assert.doesNotMatch(packet, /tool-call-failed|tool-reported-error/);
            } else if (outcome === "tool-error") {
                assert.match(packet, /structured-result evidence/);
                assert.match(packet, /executor\/mcp\/tool-reported-error/);
                assert.doesNotMatch(packet, /tool-call-failed/);
            } else {
                assert.match(packet, /executor\/mcp\/tool-call-failed/);
                const diagnostic = outcome === "missing" ? /did not return structured content/
                    : deferred ? /returned invalid structured content: data\/count must be integer/
                        : /Structured content does not match the tool's output schema: data\/count must be integer/;
                assert.match(packet, diagnostic);
                assert.doesNotMatch(packet, /structured-result evidence/, "an invalid success result is never presented as accepted content");
            }
        });
    }
}
});

describe("plurnk-skill", () => {
test("{§tools-resource-materialization} the discoverable COPY/MOVE chapter provides executable operand examples", async (t) => {
    await withDaemon(new Mock({ contextWindow: 32768, responses: [] }), async (db, daemon, addr) => {
        const ws = await connect(addr);
        t.after(() => ws.close());
        const created = await rpcCall(ws, 1, "workspace.create", { name: "transfer-reference" });
        const workspaceId = (created.result as { id: number }).id;
        const dispatch = async (statement: PlurnkStatement) =>
            (await daemon.dispatchClientAction({ workspaceId, actor: TEST_OWNER, statements: [statement] }))[0];
        const read = (uri: string) => dispatch(readStmt(parsePath(uri), { marks: [1, -1] }));
        const uri = "skill://plurnk/copy-move.md";
        const found = await dispatch(findStmt(parsePath("skill://plurnk/*.md"), regex("`copy`")));
        assert.equal(found.status, 200);
        assert.ok(Array.isArray(found.results));
        assert.ok((found.results.flat() as Array<{ path: string }>).some(({ path }) => path === uri),
            "ordinary skill search discovers the chapter by the operation the model needs");
        assert.match(String((await read("skill://plurnk/SKILL.md")).content), /\(copy-move\.md\)/u);
        const chapter = await read(uri);
        assert.equal(chapter.status, 200);
        assert.equal(chapter.content, (await readFile("docs/copy-move.md", "utf8")).trimEnd(), "the skill exposes its owning source verbatim");
        const examples: PlurnkStatement[] = [];
        for (const line of chapter.content.split("\n")) {
            const head = /^- `(copy|move)` /u.exec(line);
            if (head === null) continue;
            const tool = head[1];
            for (const match of line.matchAll(/`(\{"from":[^`]+\})`/gu)) {
                const lowered = PlurnkParser.lowerMcpCall({
                    name: "mcp",
                    arguments: { server: "plurnk", tool, arguments: JSON.parse(match[1]) as Record<string, unknown> },
                });
                assert.deepEqual(lowered.items.filter((item) => item.kind === "error"), []);
                examples.push(...lowered.items.flatMap((item) => item.kind === "statement" ? [item.statement] : []));
            }
        }
        assert.deepEqual(examples.map(writtenOp), ["copy", "copy", "move"]);
        assert.equal((await dispatch(editStmt(parsePath("workspace:///src.md"), "one\ntwo\nthree\nfour\n"))).status, 201);
        for (const [index, statement] of examples.entries()) {
            const result = await dispatch(statement);
            assert.equal(result.status, index === 1 ? 200 : 201, JSON.stringify(result));
        }
        assert.equal((await read("workspace:///archive.md")).content, "two\nthree\none");
        assert.equal((await read("workspace:///src.md")).content, "one\ntwo\nthree\nfour");
        const content = async (pathname: string) => (await db.test_get_channel_by_pathname.get<{ content: string }>({ pathname, name: "body" }))?.content;
        assert.equal(await content("/archive.md"), "two\nthree\none\n", "transfers retain source line separators, not the READ projection");
        assert.equal(await content("/src.md"), "one\ntwo\nthree\nfour\n", "COPY leaves source bytes unchanged");
        const moved = await read("workspace:///slice.md");
        assert.equal(moved.status, 404, "MOVE removes the transferred source channel");
        assert.equal((moved.problem as { type: string }).type, "https://problems.plurnk.xyz/scheme/workspace/entry-not-found");
    });
});

test("{§teaching-corpus} {§tools-resource-materialization} defaults are the operator catalog through ordinary READ and Session enablement", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "plurnk-own-skill-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    await withDaemon(new Mock({ contextWindow: 32768, responses: [] }), async (db, daemon, addr) => {
        const ws = await connect(addr);
        t.after(() => ws.close());
        const created = await rpcCall(ws, 1, "workspace.create", { projectRoot: root });
        const workspaceId = (created.result as { id: number }).id;
        const sessionId = await namedModelSession(daemon, workspaceId, "main");
        const dispatch = async (statement: PlurnkStatement) =>
            (await daemon.dispatchClientAction({ workspaceId, actor: TEST_OWNER, statements: [statement] }))[0];
        const read = (uri: string) => dispatch(readStmt(parsePath(uri), { marks: [1, -1] }));
        const catalog = await dispatch({ ...findStmt(parsePath("skill://*/SKILL.md")), lineMarker: { marks: [1, -1] satisfies [number, number] } });
        assert.equal(catalog.status, 200);
        assert.match(JSON.stringify(catalog.results), /skill:\/\/plurnk\/SKILL\.md/);
        assert.doesNotMatch(JSON.stringify(catalog.results), /PLURNK_SERVICE_MAX_TURNS/,
            "catalog discovery does not inject configuration bodies");
        const entry = await read("skill://plurnk/SKILL.md");
        assert.equal(entry.status, 200);
        assert.match(String(entry.content), /name: plurnk/);
        assert.match(String(entry.content), /configuration\/\.env\.defaults/);
        const defaults = await read("skill://plurnk/configuration/.env.defaults");
        assert.equal(defaults.status, 200);
        const expected = EnvDefaults.renderCatalog(await EnvDefaults.collect(resolve("."), resolve("../node_modules")));
        assert.equal(defaults.content, expected.trimEnd(), "the source matches the operator's complete installed catalog");
        const matches = await dispatch({ ...findStmt(parsePath("skill://plurnk/configuration/.env.defaults"), regex("PLURNK_PROVIDERS_OUTPUT_BUDGET")), lineMarker: { marks: [1, -1] satisfies [number, number] } });
        assert.equal(matches.status, 200);
        assert.match(JSON.stringify(matches.results), /PLURNK_PROVIDERS_OUTPUT_BUDGET/);
        assert.equal((await dispatch(copyStmt(parsePath("skill://plurnk/configuration/.env.defaults")!, parsePath("workspace:///defaults.md")!))).status, 201);
        assert.equal((await read("workspace:///defaults.md")).content, expected.trimEnd(), "COPY consumes the generated resource through ordinary source access");
        const config = await read("skill://plurnk/configuration.md");
        assert.equal(config.status, 200);
        assert.equal(config.content, (await readFile("docs/configuration.md", "utf8")).trimEnd(), "configuration has one package owner");
        const context = { scope: "workspace" as const, workspaceId };
        const child = await daemon.forkSession({ workspaceId, sessionId });
        // The child's own READ.
        const childRead = () => modelOperation(daemon, db, { workspaceId, sessionId: child.sessionId, statement: readStmt(parsePath("skill://plurnk/configuration/.env.defaults"), { marks: [1, 3] }) });
        assert.equal((await childRead()).status, 200, "children use the same workspace skill");
        await daemon.invokeModuleAction("workspace.skills.disable", { alias: "plurnk" }, context);
        assert.equal((await read("skill://plurnk/configuration/.env.defaults")).status, 404);
        assert.equal((await childRead()).status, 404, "disablement affects existing children too");
        await daemon.invokeModuleAction("workspace.skills.disable", { alias: "plurnk" }, context);
        assert.equal((await childRead()).status, 404);
        await daemon.invokeModuleAction("workspace.skills.enable", { alias: "plurnk" }, context);
        assert.equal((await read("skill://plurnk/configuration/.env.defaults")).status, 200);
        assert.equal((await childRead()).status, 200, "enablement restores the shared skill to the child");

        const custom = join(root, ".agents", "skills", "plurnk");
        await mkdir(custom, { recursive: true });
        await writeFile(join(custom, "SKILL.md"), "---\nname: plurnk\ndescription: Project-owned Plurnk guidance\n---\nProject guidance.\n");
        await daemon.invokeModuleAction("workspace.skills.enable", { alias: "plurnk" }, context);
        assert.match(String((await read("skill://plurnk/SKILL.md")).content), /Project guidance/);
        assert.equal((await read("skill://plurnk/configuration/.env.defaults")).status, 404, "shadowing replaces the tree, not an overlay leaking service resources");
    });
});

test("{§tools-resource-materialization} Turn0 catalogs the skill; only a requested READ adds defaults to the next packet", async (t) => {
    serverProposals(t, "accept");
    const root = await mkdtemp(join(tmpdir(), "plurnk-skill-packet-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    class CapturingMock extends Mock {
        readonly requests: string[] = [];
        override generate(...args: Parameters<Mock["generate"]>): ReturnType<Mock["generate"]> {
            this.requests.push(args[0].messages.map((message) => chatMessageText(message)).join("\n\n"));
            return super.generate(...args);
        }
    }
    const provider = new CapturingMock({ contextWindow: 32768, responses: [
        mcpMockTurn("await plurnk.read({\"path\":\"skill://plurnk/configuration/.env.defaults\",\"range\":\"1,3\"});\n\nawait plurnk.note({\"text\":\"Inspect the reference.\"});"),
        mcpMockTurn("await plurnk.done({\"text\":\"Reference received.\"});"),
    ] });
    await withDaemon(provider, async (_db, _daemon, addr) => {
        const ws = await connect(addr);
        t.after(() => ws.close());
        await rpcCall(ws, 1, "workspace.create", { projectRoot: root, config: { PLURNK_SERVICE_FILES_ITEMS: "-1" } });
        assert.equal((await runLoopToTerminal(ws, 2, { prompt: "Inspect configuration." })).finalStatus, 200);
        assert.equal(provider.requests.length, 2);
        assert.match(provider.requests[0], /skill:\/\/plurnk\/SKILL\.md/);
        assert.doesNotMatch(provider.requests[0], /# Plurnk installed configuration defaults/);
        const chapterHeading = (await readFile("docs/configuration.md", "utf8")).split("\n")[0];
        assert.ok(!provider.requests[0].includes(chapterHeading), "the configuration chapter is not startup teaching");
        assert.doesNotMatch(provider.requests[0], /# Copy and move/u, "the transfer chapter is also pull-only");
        assert.match(provider.requests[1], /# Plurnk installed configuration defaults/);
    });
});
});


describe("tools-expanded-survey", () => {
test("{§tools-resource-materialization} mcp:///plurnk.md exposes executable inline-program bodies in interpreter summaries", { timeout: 30_000 }, async () => {
    const provider = new Mock({ contextWindow: 1_000_000, responses: [
        makeMockResponse("await plurnk.read({\"path\":\"mcp:///plurnk.md\",\"range\":\"1,-1\"});\n\nawait plurnk.note({\"text\":\"Inspect the tool catalog.\"});"),
        makeMockResponse("await plurnk.done({\"text\":\"Surveyed.\"});"),
    ] });
    const db = await openMigrated();
    const daemon = new Daemon({ db, provider, nodeModulesPath: join(import.meta.dirname, "../../node_modules") });
    await daemon.start();
    const ws = await connect({ daemon });
    try {
        await rpcCall(ws, 1, "workspace.create", { name: "interpreter-summary-bodies", config: { PLURNK_SERVICE_FILES_ITEMS: "-1" } });
        const { finalStatus, turnIds } = await runLoopToTerminal(ws, 2, { prompt: "Inspect the available tools." });
        assert.equal(finalStatus, 200);
        const turn0Row = await db.test_get_packet.get<{ packet: string }>({ id: turnIds![1] });
        const turn0Survey = logEntries(JSON.parse(turn0Row!.packet)).find((entry) => entry.path === "mcp:///*.md");
        assert.ok(turn0Survey && JSON.stringify(turn0Survey).includes("mcp:///plurnk.md"), "turn 0 surveys mcp:///*.md");
        const row = await db.test_get_packet.get<{ packet: string }>({ id: turnIds![2] });
        const survey = logEntries(JSON.parse(row!.packet)).find((entry) => entry.path === "mcp:///plurnk.md");
        assert.ok(survey && typeof survey.body === "string", "reading mcp:///plurnk.md delivers the generated tool catalog");
        const body = survey.body.replace(/^ *\d+:/gm, "");
        const aside = body.split("\n").find((line) => line.startsWith("`js` "));
        assert.ok(typeof aside === "string" && aside.includes("console.log(42)"), "js witness includes its inline body, not just an empty invocation");
        const match = /^`js` `(\{[^`]+\})` — (.+)$/u.exec(aside);
        assert.ok(match !== null, `unexpected js witness line: ${aside}`);
        const lowered = PlurnkParser.lowerMcpCall({
            name: "mcp",
            arguments: { server: "plurnk", tool: "js", arguments: JSON.parse(match[1]) as Record<string, unknown>, aside: match[2] },
        }, { executors: fixtureExecutors("js") });
        assert.equal(lowered.items.length, 1);
        const item = lowered.items[0];
        assert.ok(item?.kind === "statement" && isExecution(item.statement));
        assert.equal(item.statement.runtime, "js");
        assert.equal(item.statement.target, null, "the program is not a script path or metadata modifier");
        assert.ok(typeof item.statement.body === "string" && item.statement.body.length > 0);
        assert.ok(item.statement.aside?.includes("JavaScript"), "the description stays on the invocation line");
    } finally {
        ws.close();
        await daemon.stop();
        await db.close();
    }
});
});

describe("http-scheme-enablement", () => {
test("{§http-host-policy}: PLURNK_SCHEMES_HTTP_ENABLED=0 omits plurnk:///https.md and returns 501 on https reads", async (t) => {
    const previous = process.env.PLURNK_SCHEMES_HTTP_ENABLED;
    process.env.PLURNK_SCHEMES_HTTP_ENABLED = "0";
    t.after(() => {
        if (previous === undefined) delete process.env.PLURNK_SCHEMES_HTTP_ENABLED;
        else process.env.PLURNK_SCHEMES_HTTP_ENABLED = previous;
    });
    const db = await openMigrated();
    const daemon = new Daemon({ db, provider: null });
    try {
        await daemon.start();
        const { workspaceId } = await daemon.createWorkspace({ name: `http-disabled-${crypto.randomUUID()}` });
        const references = await daemon.engine.referenceEntries(workspaceId);
        assert.equal(references.some(({ scheme, pathname }) => scheme === "plurnk" && pathname === "/https.md"), false);
        const [result] = await daemon.dispatchClientAction({
            workspaceId,
            actor: TEST_OWNER,
            statements: [readStmt(parsePath("https://example.com"))],
        });
        assert.equal(result?.status, 501);
        assert.equal(isRecord(result?.problem) ? result.problem.type : undefined, "https://problems.plurnk.xyz/engine/dispatcher/scheme-not-found");
    } finally {
        await daemon.stop();
        await db.close();
    }
});
});

