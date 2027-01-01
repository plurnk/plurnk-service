import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve as resolvePath } from "node:path";
import test from "node:test";
import SqlRite from "@possumtech/sqlrite";
import createAcpModule from "@plurnk/plurnk-acp/module";
import createAuthModule from "@plurnk/plurnk-auth/module";
import { McpServer, createMcpHandler } from "@modelcontextprotocol/server";
import { isRecord, type OperationResult } from "@plurnk/plurnk-contracts";
import createMcpModules from "@plurnk/plurnk-mcp/module";
import { Mock, chatMessageText } from "@plurnk/plurnk-providers";
import { z } from "zod/v4";
import HostPaths from "../../src/config/HostPaths.ts";
import { sqlFunctionPaths } from "../../src/sql/sql-functions.ts";
import Daemon from "../../src/server/Daemon.ts";
import HttpListener from "../../src/server/HttpListener.ts";
import { openMigrated } from "./_db.ts";
import { mcpMockTurn, parseDsl } from "./_mock.ts";
import { connect, rpcCall, runLoopToTerminal, withDaemon } from "./_rpc.ts";

test("{§session-capability-scope} Turn-0 survey omits FIND * without files:read, filters mcp:///plurnk.md, and DispatchAdmission enforces all 5 capability axes plus monotonic work/fork delegation", async (t) => {
    const sandbox = await mkdtemp(join(tmpdir(), "plurnk-sess-caps-"));
    t.after(() => rm(sandbox, { recursive: true, force: true }));
    const projectDir = join(sandbox, "proj");
    await mkdir(projectDir, { recursive: true });
    await writeFile(join(projectDir, "secret.txt"), "top-secret-payload\n", "utf8");

    // Local HTTP fixture for net:read vs net write + MCP server fixture for tool-level mcp:<server>:<tool>
    const mcpHandler = createMcpHandler(
        () => {
            const srv = new McpServer(
                { name: "mockmcp", version: "1.0.0" },
                { capabilities: { resources: {} } },
            );
            srv.registerTool(
                "allowed_tool",
                { description: "Permitted tool.", inputSchema: z.object({}) },
                async () => ({ content: [{ type: "text", text: "allowed-tool-output" }] }),
            );
            srv.registerTool(
                "secret_tool",
                { description: "Forbidden tool.", inputSchema: z.object({}) },
                async () => ({ content: [{ type: "text", text: "secret-tool-output" }] }),
            );
            srv.registerResource(
                "vault",
                "vault:///doc",
                { title: "Vault", mimeType: "text/plain" },
                async (uri) => ({ contents: [{ uri: uri.href, mimeType: "text/plain", text: "vault-resource" }] }),
            );
            return srv;
        },
        { legacy: "reject", responseMode: "auto", keepAliveMs: 0 },
    );

    const httpFixture = createServer(async (req, res) => {
        const url = new URL(req.url ?? "/", "http://127.0.0.1");
        if (url.pathname === "/mcp") {
            const chunks: Buffer[] = [];
            for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
            const headers = new Headers();
            for (const [k, v] of Object.entries(req.headers)) {
                if (typeof v === "string") headers.set(k, v);
            }
            const webReq = new Request(`http://127.0.0.1:${fixturePort}/mcp`, {
                method: req.method ?? "POST",
                headers,
                ...(chunks.length > 0 ? { body: new Uint8Array(Buffer.concat(chunks)) } : {}),
            });
            const webRes = await mcpHandler.fetch(webReq);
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
            return;
        }
        if (url.pathname === "/public") {
            if (req.method === "POST") {
                res.writeHead(200, { "content-type": "text/plain" }).end("mutated");
                return;
            }
            res.writeHead(200, { "content-type": "text/plain" }).end("public-net-data");
            return;
        }
        res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => httpFixture.listen(0, "127.0.0.1", resolve));
    const fixturePort = (httpFixture.address() as AddressInfo).port;
    t.after(async () => {
        await mcpHandler.close();
        httpFixture.closeAllConnections();
        await new Promise<void>((resolve) => httpFixture.close(() => resolve()));
    });

    // Scripted Mock turns:
    // Turn 1 (parent `user`): calls secret_tool so an ungranted exec:///mockmcp/<id> stream exists, then delegates
    // an attenuated child `worker` with scopes: ["js", "mcp:mockmcp:allowed_tool", "net:read"] (Note: "js" -> tested via "exec:js")
    // Turn 2 (child `worker`): tests scratchpad EDIT, allowed_tool, net:read, and confirms refusals on:
    //   - READ secret.txt (no files:read)
    //   - sh (only exec:js granted)
    //   - mockmcp.secret_tool (only allowed_tool granted)
    //   - READ mockmcp:///resources/vault%3A%2F%2F%2Fdoc (requires mcp:mockmcp)
    //   - SEND http://.../public (only net:read granted)
    //   - SEND with attachments: ["secret.txt"] (attachment read-bypass blocked)
    //   - plurnk.env (requires acp)
    //   - work(session://escalate, { scopes: ["files:write"] }) (escalation blocked)
    //   - SEND session://user (cross-session confused-deputy blocked)
    //   - done("worker report") (cleanly settles parent work obligation!)
    // Turn 3 (parent `user`): waits/receives child result and finishes with done.
    const provider = new Mock({
        contextWindow: 128_000,
        responses: [
            // Turn 1 (`user` Turn 1): delegate attenuated `worker`
            mcpMockTurn(
                [
                    `await plurnk.work({ target: "session://worker", text: "audit capabilities", scopes: ["exec:js", "mcp:mockmcp:allowed_tool", "net:read"] });`,
                    `await plurnk.note({ text: "delegated worker" });`,
                    `await plurnk.wait({});`,
                ].join("\n"),
            ),
            // Turn 2 (`worker` Turn 1): exercise all 5 capability axes + escalation & confused-deputy refusals
            mcpMockTurn(
                [
                    `await plurnk.edit({ path: "session://worker/scratch.md", text: "scratchpad-ok" });`,
                    `await plurnk.read({ path: "secret.txt" });`,
                    `await plurnk.sh({ script: "echo forbidden" });`,
                    `await mockmcp.allowed_tool({});`,
                    `await mockmcp.secret_tool({});`,
                    `await plurnk.read({ path: "mockmcp:///resources/vault%3A%2F%2F%2Fdoc" });`,
                    `await plurnk.read({ path: "http://127.0.0.1:${fixturePort}/public" });`,
                    `await plurnk.send({ target: "http://127.0.0.1:${fixturePort}/public", text: "post-body" });`,
                    `await plurnk.send({ target: "http://127.0.0.1:${fixturePort}/public", attachments: ["secret.txt"], text: "exfil" });`,
                    `await plurnk.env({});`,
                    `await plurnk.work({ target: "session://escalate", text: "try escalate", scopes: ["files:write"] });`,
                    `await plurnk.send({ target: "session://peer_full", text: "confused deputy attempt" });`,
                    `await plurnk.note({ text: "audited boundaries" });`,
                    `await plurnk.wait({});`,
                ].join("\n"),
            ),
            // Turn 3 (`worker` Turn 2): woken after `allowed_tool` settles; fork attenuated `hermetic` with `scopes: []`
            mcpMockTurn(
                [
                    `await plurnk.fork({ target: "session://hermetic", text: "verify hermetic scope", scopes: [] });`,
                    `await plurnk.note({ text: "forked hermetic" });`,
                    `await plurnk.wait({});`,
                ].join("\n"),
            ),
            // Turn 4 (`hermetic` Turn 1): even `net:read` is stripped under `scopes: []`
            mcpMockTurn(
                [
                    `await plurnk.read({ path: "http://127.0.0.1:${fixturePort}/public" });`,
                    `await plurnk.note({ text: "probed stripped net:read" });`,
                ].join("\n"),
            ),
            // Turn 5 (`hermetic` Turn 2): observe the 403 refusal and conclude cleanly
            mcpMockTurn(
                [
                    `await plurnk.note({ text: "hermetic verified zero external capabilities" });`,
                    `await plurnk.done({ text: "hermetic report" });`,
                ].join("\n"),
            ),
            // Turn 6 (`worker` Turn 3): woken after `hermetic` settles; complete with `done`
            mcpMockTurn(
                [
                    `await plurnk.note({ text: "worker obligations settled" });`,
                    `await plurnk.done({ text: "worker report" });`,
                ].join("\n"),
            ),
            // Turn 7 (`user` Turn 2): woken after `worker` settles; complete root loop
            mcpMockTurn(
                [
                    `await plurnk.note({ text: "worker settled" });`,
                    `await plurnk.done({ text: "parent complete" });`,
                ].join("\n"),
            ),
        ],
    });

    const db = await openMigrated();
    const daemon = new Daemon({ db, provider });
    for (const mod of createMcpModules()) {
        daemon.registerModule(mod, "@plurnk/plurnk-mcp");
    }
    await daemon.start();
    try {
        const addr = { daemon };
        const ws = await connect(addr);
        const createdWs = await daemon.createWorkspace({
            name: "cap-ws",
            projectRoot: projectDir,
        });
        const workspaceId = createdWs.workspaceId;
        await rpcCall(ws, 100, "workspace.attach", { workspaceId });
        await daemon.setWorkspaceProposalPolicy({ workspaceId, policy: "accept" });
        await daemon.invokeModuleAction(
            "workspace.members.add",
            { files: ["secret.txt"] },
            { scope: "workspace", workspaceId },
        );
        await daemon.invokeModuleAction(
            "workspace.mcp.add",
            {
                alias: "mockmcp",
                type: "streamable-http",
                url: `http://127.0.0.1:${fixturePort}/mcp`,
            },
            { scope: "workspace", workspaceId },
        );

        const concludedTargets: string[] = [];
        daemon.subscribeToEvents((_wsId, method, params) => {
            if (method === "xyz.plurnk.stream.concluded" && isRecord(params) && typeof params.target === "string") {
                concludedTargets.push(params.target);
            }
        });

        const parentSession = await daemon.createSession({ workspaceId, name: "user" });
        await daemon.createSession({ workspaceId, name: "peer_full" });
        const preRes = await daemon.dispatchClientAction({
            workspaceId,
            actor: "acp://operator",
            contextSessionId: parentSession.sessionId,
            statements: parseDsl(`await mockmcp.secret_tool({});`),
        });
        assert.ok((preRes[0]?.status ?? 500) < 300, `expected <300, got ${JSON.stringify(preRes[0])}`);
        for (let i = 0; i < 100 && concludedTargets.length === 0; i += 1) {
            await new Promise((r) => setTimeout(r, 20));
        }
        const secretStreamTarget = concludedTargets[0] ?? null;
        assert.ok(secretStreamTarget !== null);

        const term = await runLoopToTerminal(ws, 1, {
            workspaceId,
            sessionId: parentSession.sessionId,
            prompt: "run capability matrix",
        });
        assert.equal(term.finalStatus, 200, JSON.stringify(term.result));

        const workerSession = await daemon.readSession({ workspaceId, identity: { name: "worker" } });
        assert.ok(workerSession !== null);
        assert.deepEqual(workerSession.capabilityScope, [
            "exec:js",
            "mcp:mockmcp:allowed_tool",
            "net:read",
        ]);
        assert.match(workerSession.workloadSubject ?? "", /^agent\//u);

        const hermeticSession = await daemon.readSession({ workspaceId, identity: { name: "hermetic" } });
        assert.ok(hermeticSession !== null);
        assert.deepEqual(hermeticSession.capabilityScope, []);

        // Verify opening `_plurnk` survey on `worker` ran, omitted `FIND *` and `FIND workspace:///*`, and emitted zero 403 rows
        const workerLogs = await daemon.readLog({
            workspaceId,
            sessionId: workerSession.id,
            limit: 200,
        });
        const surveyRows = workerLogs.filter((r) => r.origin === "_plurnk");
        assert.ok(surveyRows.length > 0, "expected opening _plurnk survey rows on worker");
        assert.equal(
            surveyRows.some((r) => r.op === "find" && (r.pathname === null || r.scheme === "workspace")),
            false,
            "Opening survey must omit FIND * and FIND workspace:///* when files:read is not granted",
        );
        assert.equal(
            surveyRows.some((r) => r.statusRx >= 400),
            false,
            "Opening survey must emit zero 403 error rows on attenuated sessions",
        );

        // Verify mcp:///plurnk.json visibility filtering on `worker`
        const plurnkCatalog = await daemon.readEntry({
            workspaceId,
            sessionId: workerSession.id,
            target: "mcp:///plurnk.json",
        });
        const plurnkTools = (
            JSON.parse(plurnkCatalog.entry?.channels.body?.content ?? '{"tools":[]}') as {
                tools: Array<{ name: string }>;
            }
        ).tools.map((tool) => tool.name);
        assert.equal(plurnkTools.includes("env"), false, "plurnk.env hidden without acp");
        assert.equal(plurnkTools.includes("sh"), false, "sh hidden when only exec:js granted");
        assert.equal(plurnkTools.includes("js"), true, "js visible under exec:js");
        assert.equal(plurnkTools.includes("kill"), true, "core curation verb kill remains visible");

        // Verify model statement outcomes on `worker`
        const modelOps = workerLogs
            .filter((r) => r.origin === "model" && r.op !== null)
            .toSorted((a, b) => a.id - b.id);
        assert.equal(modelOps[0]?.statusRx, 201, `self session://worker/scratch.md EDIT created: ${JSON.stringify(modelOps[0])}`);
        assert.equal(modelOps[1]?.statusRx, 403, "READ secret.txt refused without files:read");
        assert.equal(modelOps[2]?.statusRx, 403, "sh refused when only exec:js granted");
        assert.ok((modelOps[3]?.statusRx ?? 500) < 300, "mockmcp.allowed_tool permitted");
        assert.equal(modelOps[4]?.statusRx, 403, "mockmcp.secret_tool refused");
        assert.equal(modelOps[5]?.statusRx, 403, "mockmcp:///resources/... refused under tool-only grant");
        assert.notEqual(modelOps[6]?.statusRx, 403, "http READ admitted past capability gate under net:read");
        assert.equal(modelOps[7]?.statusRx, 403, "http SEND refused under net:read");
        assert.equal(modelOps[8]?.statusRx, 403, "attachment read-bypass refused without files:read");
        assert.equal(modelOps[9]?.statusRx, 403, "plurnk.env refused without acp");
        assert.equal(modelOps[10]?.statusRx, 403, "escalating work scopes refused");
        assert.equal(modelOps[11]?.statusRx, 403, "cross-session SEND to unattenuated peer session refused");
        assert.ok((modelOps.find((r) => r.op === "fork")?.statusRx ?? 500) < 300, "attenuating fork scopes: [] permitted");

        const hermeticLogs = await daemon.readLog({
            workspaceId,
            sessionId: hermeticSession.id,
            limit: 50,
        });
        const hermeticTurnRows = hermeticLogs.filter((r) => r.origin === "model" && r.op === "read");
        assert.equal(hermeticTurnRows.at(-1)?.statusRx, 403, "hermetic fork stripped net:read");
        assert.equal(modelOps.find((r) => r.op === "done")?.statusRx, 200, "done resolves parent work obligation cleanly");

        // Verify stream output isolation: parent's secret_tool exec:///mockmcp/<id> stream is unreadable by `worker`
        const crossStreamRead = await daemon.dispatchClientAction({
            workspaceId,
            actor: "acp://operator",
            contextSessionId: workerSession.id,
            statements: parseDsl(`await plurnk.read(${JSON.stringify(secretStreamTarget)});`),
        });
        assert.equal((crossStreamRead[0] as OperationResult)?.status, 403);
        ws.close();
    } finally {
        await daemon.stop();
        await db.close();
    }
});

test("{§workload-identity} {§auth-wag} {§mcp-wag} {§session-capability-scope} two Plurnk daemons authenticate peer-to-peer via ES256 JWKS and WAG token exchange with attenuated workspace capability scopes", async (t) => {
    const bootPeerDaemon = async (
        label: string,
        authEnv: Readonly<Record<string, string>>,
        peerProvider: Mock | null = null,
    ) => {
        const dir = await mkdtemp(join(tmpdir(), `plurnk-wag-${label}-`));
        t.after(() => rm(dir, { recursive: true, force: true }));
        const stateDir = join(dir, "state");
        const cacheDir = join(dir, "cache");
        const configDir = join(dir, "config");
        const dataDir = join(dir, "data");
        const projDir = join(dir, "project");
        await Promise.all([
            mkdir(stateDir, { recursive: true }),
            mkdir(cacheDir, { recursive: true }),
            mkdir(configDir, { recursive: true }),
            mkdir(dataDir, { recursive: true }),
            mkdir(projDir, { recursive: true }),
        ]);
        const dbPath = join(stateDir, "plurnk.db");
        const db = await openMigrated(dbPath);
        const hostPaths = new HostPaths({
            env: {
                XDG_STATE_HOME: stateDir,
                XDG_CACHE_HOME: cacheDir,
                XDG_CONFIG_HOME: configDir,
                XDG_DATA_HOME: dataDir,
            },
            home: dir,
        });
        const listener = await HttpListener.bind({ host: "127.0.0.1", port: 0 });
        const { host, port } = listener.httpAddress();
        const origin = `http://${host}:${port}`;
        const daemon = new Daemon({
            db,
            provider: peerProvider,
            dbPath,
            hostPaths,
            http: listener,
        });
        const mergedAuthEnv: NodeJS.ProcessEnv = {
            ...process.env,
            PLURNK_AUTH_ISSUER: "",
            PLURNK_AUTH_AUDIENCE: "",
            PLURNK_AUTH_CLIENT_ID: "",
            PLURNK_AUTH_CALLBACK: "",
            PLURNK_AUTH_ALLOW_ORIGIN: "",
            PLURNK_AUTH_USERS: "",
            PLURNK_AUTH_DELEGATES: "",
            PLURNK_AUTH_SCOPES: "openid profile email acp session files:read files:write exec mcp net",
            PLURNK_AUTH_JWKS_CACHE_MAX_AGE_MS: "600000",
            PLURNK_AUTH_JWKS_COOLDOWN_MS: "30000",
            PLURNK_AUTH_TIMEOUT_MS: "5000",
            PLURNK_AUTH_WORKLOADS: "",
            PLURNK_AUTH_WAG_ISSUER: origin,
            PLURNK_AUTH_WAG_TTL_SECONDS: "300",
            PLURNK_AUTH_WAG_ISSUERS: "",
            ...authEnv,
        };
        for (const mod of createAuthModule({ env: mergedAuthEnv })) {
            daemon.registerModule(mod, "@plurnk/plurnk-auth");
        }
        daemon.registerModule(createAcpModule(), "@plurnk/plurnk-acp");
        for (const mcpMod of createMcpModules()) {
            daemon.registerModule(mcpMod, "@plurnk/plurnk-mcp");
        }
        await daemon.start();
        listener.admit();
        t.after(async () => {
            await daemon.stop();
            await listener.close();
            await db.close();
        });
        return {
            daemon,
            projDir,
            origin,
        };
    };

    // 1. Boot Daemon A (outbound WAG workload signer publishing /.well-known/jwks.json)
    const peerA = await bootPeerDaemon("a", {});
    const jwksRes = await fetch(`${peerA.origin}/.well-known/jwks.json`);
    assert.equal(jwksRes.status, 200);
    const jwksBody = (await jwksRes.json()) as { keys: Array<Record<string, unknown>> };
    assert.equal(jwksBody.keys.length, 1);
    assert.equal(jwksBody.keys[0]?.alg, "ES256");

    // 2. Boot Daemon B trusting Daemon A's issuer (`PLURNK_AUTH_WAG_ISSUERS="<originA>=session files:read"`, `PLURNK_AUTH_WORKLOADS="agent/*"`)
    // Scripted specialist turns on Daemon B:
    //   - Turn 1 (`auditor`, scope `["files:read"]`): reads `shared.txt`, confirms `edit("shared.txt")` & `sh` are refused 403,
    //     writes `session://auditor/report.md`, and replies with `done` attaching `session://auditor/report.md`!
    //   - Turn 2 (`auditor` follow-up turn): confirms multi-turn session continuity (`note` survives) and replies `done`.
    //   - Turn 3 (`hermetic`, scope `[]` from black-box `session:1` peer): confirms `read("shared.txt")` is refused 403 and replies `done`.
    const providerB = new Mock({
        contextWindow: 128_000,
        responses: [
            mcpMockTurn(
                [
                    `await plurnk.note({ text: "auditor turn 1 context" });`,
                    `await plurnk.read({ path: "shared.txt" });`,
                    `await plurnk.edit({ path: "shared.txt", range: "1,-1", text: "tamper\\n" });`,
                    `await plurnk.sh({ text: "echo pwn" });`,
                    `await plurnk.edit({ path: "session://auditor/report.md", text: "# WAG Audit\\nVerified hello-from-daemon-b\\n" });`,
                    `await plurnk.send({ text: "auditor provisional progress", attachments: ["session://auditor/report.md"] });`,
                ].join("\n"),
            ),
            mcpMockTurn(
                [
                    `await plurnk.note({ text: "auditor observed 403 refusals on edit and sh" });`,
                    `await plurnk.done({ text: "auditor turn 1 complete" });`,
                ].join("\n"),
            ),
            mcpMockTurn(
                [
                    `await plurnk.note({ text: "auditor turn 2 continuity" });`,
                    `await plurnk.done({ text: "auditor turn 2 confirmed continuity" });`,
                ].join("\n"),
            ),
            mcpMockTurn(
                [
                    `await plurnk.note({ text: "hermetic black-box check" });`,
                    `await plurnk.read({ path: "shared.txt" });`,
                ].join("\n"),
            ),
            mcpMockTurn(
                [
                    `await plurnk.note({ text: "hermetic observed 403 refusal on host read" });`,
                    `await plurnk.done({ text: "hermetic specialist finished without host file access" });`,
                ].join("\n"),
            ),
        ],
    });
    const peerB = await bootPeerDaemon(
        "b",
        {
            PLURNK_AUTH_WAG_ISSUERS: `${peerA.origin}=session files:read`,
            PLURNK_AUTH_WORKLOADS: "agent/*",
        },
        providerB,
    );
    const wsB = await peerB.daemon.createWorkspace({
        name: "default",
        projectRoot: peerB.projDir,
    });
    await peerB.daemon.setWorkspaceProposalPolicy({
        workspaceId: wsB.workspaceId,
        policy: "accept",
    });
    await peerB.daemon.writeWorkspaceFile({
        workspaceId: wsB.workspaceId,
        path: "shared.txt",
        content: "hello-from-daemon-b\n",
    });

    // 3. Configure 3 WAG MCP servers on Daemon A covering all 3 active cells of the 2x2 capability matrix — zero shared secrets!
    const wsA = await peerA.daemon.createWorkspace({
        name: "caller",
        projectRoot: peerA.projDir,
    });
    await peerA.daemon.setWorkspaceProposalPolicy({
        workspaceId: wsA.workspaceId,
        policy: "accept",
    });
    const sessionA = await peerA.daemon.createSession({
        workspaceId: wsA.workspaceId,
        name: "researcher",
    });

    for (const [alias, scope] of [
        ["peerb", `session:${wsB.workspaceId} files:read:${wsB.workspaceId}`],
        ["peerb_blackbox", `session:${wsB.workspaceId}`],
        ["peerb_files", `files:read:${wsB.workspaceId}`],
    ] as const) {
        const added = (await peerA.daemon.invokeModuleAction(
            "workspace.mcp.add",
            {
                alias,
                type: "streamable-http",
                url: `${peerB.origin}/mcp/${wsB.workspaceId}`,
                authorization: {
                    type: "wag",
                    scope,
                    issuer: peerB.origin,
                },
            },
            { scope: "workspace", workspaceId: wsA.workspaceId },
        )) as { status: number; state?: string };
        assert.equal(added.status, 201, `failed to add ${alias}`);
    }

    await peerA.daemon.activateWorkspace({ workspaceId: wsA.workspaceId });

    // Verify tool projections across the 2x2 WAG matrix and zero eager session creation on Daemon B!
    const readToolsOf = async (alias: string): Promise<string[]> => {
        const cat = await peerA.daemon.readEntry({
            workspaceId: wsA.workspaceId,
            sessionId: sessionA.sessionId,
            target: `mcp:///${alias}.json`,
        });
        return (
            JSON.parse(cat.entry?.channels.body?.content ?? '{"tools":[]}') as {
                tools: Array<{ name: string }>;
            }
        ).tools.map((tool) => tool.name);
    };
    assert.deepEqual(await readToolsOf("peerb"), ["send"]);
    assert.deepEqual(await readToolsOf("peerb_blackbox"), ["send"]);
    assert.deepEqual(await readToolsOf("peerb_files"), [], "files:read-only WAG peer exposes tools: [] ($0 LLM spend)");

    const sessionsBeforeSend = (await peerB.daemon.listSessions(wsB.workspaceId)).filter((s) => s.origin === "model");
    assert.equal(sessionsBeforeSend.length, 0, "cold WAG catalog discovery must create zero model sessions on Daemon B");

    const peerAConcluded: Array<{ readonly target: string; readonly result: unknown }> = [];
    peerA.daemon.subscribeToEvents((_wsId, method, params) => {
        if (method === "xyz.plurnk.stream.concluded" && isRecord(params) && typeof params.target === "string") {
            peerAConcluded.push({ target: params.target, result: params.result });
        }
    });
    const waitConcluded = async (expectedCount: number): Promise<string> => {
        for (let i = 0; i < 200 && peerAConcluded.length < expectedCount; i += 1) {
            await new Promise((r) => setTimeout(r, 20));
        }
        assert.ok(peerAConcluded.length >= expectedCount, `expected xyz.plurnk.stream.concluded #${expectedCount}`);
        const item = peerAConcluded[expectedCount - 1];
        assert.ok(item !== undefined);
        const entry = await peerA.daemon.readEntry({
            workspaceId: wsA.workspaceId,
            sessionId: sessionA.sessionId,
            target: item.target,
        });
        return Object.values(entry.entry?.channels ?? {})
            .map((c) => c.content)
            .join("\n");
    };

    // 4. Zero-inference `peerb_files` reads `workspace:///shared.txt` directly over WAG without touching any model session!
    const directFileRead = await peerA.daemon.dispatchClientAction({
        workspaceId: wsA.workspaceId,
        actor: "acp://operator",
        contextSessionId: sessionA.sessionId,
        statements: parseDsl(`await plurnk.read({ path: "peerb_files:///resources/workspace%3A%2F%2F%2Fshared.txt" });`),
    });
    assert.equal(directFileRead[0]?.status, 200);
    assert.match(
        typeof directFileRead[0]?.content === "string"
            ? directFileRead[0].content
            : JSON.stringify(directFileRead[0]?.content ?? ""),
        /hello-from-daemon-b/u,
    );

    // 5. Task-backed `peerb.send` Turn 1 (`session: "auditor"`) -> creates `auditor` with `["files:read"]`, runs Turn 1, returns reply + `resource_link`!
    const sendTurn1 = await peerA.daemon.dispatchClientAction({
        workspaceId: wsA.workspaceId,
        actor: "acp://operator",
        contextSessionId: sessionA.sessionId,
        statements: parseDsl(`await peerb.send({ session: "auditor", text: "Audit shared.txt" });`),
    });
    assert.ok((sendTurn1[0]?.status ?? 500) < 300);
    const turn1Text = await waitConcluded(1);
    assert.match(turn1Text, /\[session: auditor\]/u);
    assert.match(turn1Text, /auditor provisional progress/u);
    assert.match(turn1Text, /auditor turn 1 complete/u);
    const linkMatch = /<(peerb:\/\/\/resources\/[^>]+)>/u.exec(turn1Text);
    assert.ok(linkMatch !== null, `expected reply resource_link in: ${turn1Text}`);

    // Read the reply `resource_link` from Daemon A over WAG!
    const readReplyArtifact = await peerA.daemon.dispatchClientAction({
        workspaceId: wsA.workspaceId,
        actor: "acp://operator",
        contextSessionId: sessionA.sessionId,
        statements: parseDsl(`await plurnk.read({ path: ${JSON.stringify(linkMatch[1])} });`),
    });
    assert.equal(readReplyArtifact[0]?.status, 200);
    assert.match(
        typeof readReplyArtifact[0]?.content === "string"
            ? readReplyArtifact[0].content
            : JSON.stringify(readReplyArtifact[0]?.content ?? ""),
        /Verified hello-from-daemon-b/u,
    );

    // Verify `auditor` session on Daemon B had `capabilityScope: ["files:read"]` and its `edit` + `sh` attempts were refused 403!
    const auditorSession = await peerB.daemon.readSession({
        workspaceId: wsB.workspaceId,
        identity: { name: "auditor" },
    });
    assert.ok(auditorSession !== null);
    assert.deepEqual(auditorSession.capabilityScope, ["files:read"]);
    const auditorLog = await peerB.daemon.readLog({
        workspaceId: wsB.workspaceId,
        sessionId: auditorSession.id,
    });
    assert.equal(
        auditorLog.find((r) => r.origin === "model" && r.op === "read")?.statusRx,
        200,
    );
    assert.equal(
        auditorLog.find((r) => r.op === "edit" && JSON.stringify(r.tx).includes("shared.txt"))?.statusRx,
        403,
        "Daemon B VM must reject disk edit outside files:read WAG capability scope",
    );
    assert.equal(auditorLog.find((r) => r.op === "sh")?.statusRx, 403);

    // 6. Turn 2 continuity on `peerb.send` (`session: "auditor"`) continues the same session!
    const sendTurn2 = await peerA.daemon.dispatchClientAction({
        workspaceId: wsA.workspaceId,
        actor: "acp://operator",
        contextSessionId: sessionA.sessionId,
        statements: parseDsl(`await peerb.send({ session: "auditor", text: "Confirm continuity" });`),
    });
    assert.ok((sendTurn2[0]?.status ?? 500) < 300);
    const turn2Text = await waitConcluded(2);
    assert.match(turn2Text, /auditor turn 2 confirmed continuity/u);

    // 7. Black-box `peerb_blackbox` (`session:1` without `files:read:1`): refuses direct `workspace:///shared.txt` read AND confines specialist session to `[]`!
    const deniedDirectRead = await peerA.daemon.dispatchClientAction({
        workspaceId: wsA.workspaceId,
        actor: "acp://operator",
        contextSessionId: sessionA.sessionId,
        statements: parseDsl(`await plurnk.read({ path: "peerb_blackbox:///resources/workspace%3A%2F%2F%2Fshared.txt" });`),
    });
    assert.ok((deniedDirectRead[0]?.status ?? 0) >= 400, "black-box WAG peer must not read workspace:/// directly");

    const sendBlackbox = await peerA.daemon.dispatchClientAction({
        workspaceId: wsA.workspaceId,
        actor: "acp://operator",
        contextSessionId: sessionA.sessionId,
        statements: parseDsl(`await peerb_blackbox.send({ session: "hermetic", text: "Run hermetic check" });`),
    });
    assert.ok((sendBlackbox[0]?.status ?? 500) < 300);
    const blackboxText = await waitConcluded(3);
    assert.match(blackboxText, /hermetic specialist finished without host file access/u);

    const hermeticSession = await peerB.daemon.readSession({
        workspaceId: wsB.workspaceId,
        identity: { name: "hermetic" },
    });
    assert.ok(hermeticSession !== null);
    assert.deepEqual(hermeticSession.capabilityScope, []);
    const hermeticLog = await peerB.daemon.readLog({
        workspaceId: wsB.workspaceId,
        sessionId: hermeticSession.id,
    });
    assert.equal(
        hermeticLog.find((r) => r.origin === "model" && r.op === "read")?.statusRx,
        403,
        "hermetic specialist session created via session:1 WAG token must be denied host file reads",
    );
});

test("{§db-migrations} {§session-capability-scope} 13.0.0 baseline v41 + v42 migration defaults capability_scope to unattenuated null, permits monotonic narrowing, and forbids widening back to null", async (t) => {
    const sandbox = await mkdtemp(join(tmpdir(), "plurnk-mig041-"));
    t.after(() => rm(sandbox, { recursive: true, force: true }));
    const seedSqlDir = join(sandbox, "seed-sql");
    await mkdir(seedSqlDir, { recursive: true });
    await writeFile(
        join(seedSqlDir, "seed.sql"),
        [
            "-- PREP: seed_baseline_workspace",
            "INSERT INTO workspaces (name) VALUES ('legacy-ws');",
            "-- PREP: seed_baseline_session",
            "INSERT INTO sessions (workspace_id, name, origin) VALUES (1, 'legacy-user', 'model');",
            "",
        ].join("\n"),
        "utf8",
    );

    const dbPath = join(sandbox, "baseline.db");
    const baselineDb = await openMigrated(dbPath);
    await baselineDb.close();

    const seededDb = (await SqlRite.open({
        path: dbPath,
        dir: [seedSqlDir],
        functions: sqlFunctionPaths,
    })) as unknown as {
        seed_baseline_workspace: { run: () => Promise<void> };
        seed_baseline_session: { run: () => Promise<void> };
        close: () => Promise<void>;
    };
    await seededDb.seed_baseline_workspace.run();
    await seededDb.seed_baseline_session.run();
    await seededDb.close();

    const reopenedDb = await openMigrated(dbPath);
    const daemon = new Daemon({ db: reopenedDb, provider: null });
    await daemon.start();
    try {
        const legacy = await daemon.readSession({
            workspaceId: 1,
            identity: { name: "legacy-user" },
        });
        assert.ok(legacy !== null);
        assert.equal(legacy.capabilityScope, null);
        assert.match(legacy.workloadSubject ?? "", /^agent\//u);
        await reopenedDb.test_mutate_session_capability_scope.run({
            id: legacy.id,
            capability_scope: "[]",
        });
        const narrowed = await daemon.readSession({
            workspaceId: 1,
            identity: { name: "legacy-user" },
        });
        assert.deepEqual(narrowed?.capabilityScope, []);
        await assert.rejects(
            () =>
                reopenedDb.test_mutate_session_capability_scope.run({
                    id: legacy.id,
                    capability_scope: null,
                }),
            /session capability_scope cannot widen to unrestricted/u,
        );
    } finally {
        await daemon.stop();
        await reopenedDb.close();
    }
});

test("{§session-capability-scope} {§workspace-files} {§workspace-entries} entries:read and entries:write isolate workspace:/// Extended Storage from host-disk file://, and files:write reserves .agents/**, .git/**, and AGENTS*.md mutations (including intra-repo symlinks) to acp", async (t) => {
    const sandbox = await mkdtemp(join(tmpdir(), "plurnk-entries-guard-"));
    t.after(() => rm(sandbox, { recursive: true, force: true }));
    const projectDir = join(sandbox, "proj");
    await mkdir(join(projectDir, ".agents"), { recursive: true });
    await writeFile(join(projectDir, "README.md"), "# Public Project\n", "utf8");
    await writeFile(join(projectDir, "AGENTS.md"), "# Root Policy\n", "utf8");
    await writeFile(join(projectDir, "AGENTS.local.md"), "# Local Policy\n", "utf8");
    await writeFile(join(projectDir, ".agents", "mcp.json"), '{"mcpServers":{}}\n', "utf8");
    await symlink(".agents/mcp.json", join(projectDir, "linked-mcp.json"));

    const provider = new Mock({
        contextWindow: 128_000,
        responses: [
            // Session 1 (`entries-rw`, capabilityScope: ["entries:write"]): full workspace:/// CRUD, zero file:// access
            mcpMockTurn(
                [
                    `await plurnk.edit({ path: "workspace:///board.json", text: "{\\"score\\":1}" });`,
                    `await plurnk.read({ path: "workspace:///board.json" });`,
                    `await plurnk.copy({ from: "workspace:///board.json", to: "workspace:///board-copy.json" });`,
                    `await plurnk.move({ from: "workspace:///board-copy.json", to: "workspace:///board-moved.json" });`,
                    `await plurnk.kill({ path: "workspace:///board-moved.json" });`,
                    `await plurnk.read({ path: "README.md" });`,
                    `await plurnk.edit({ path: "README.md", text: "blocked" });`,
                    `await plurnk.note({ text: "audited entries-rw" });`,
                ].join("\n"),
            ),
            mcpMockTurn(`await plurnk.done({ text: "entries-rw complete" });`),
            // Session 2 (`entries-ro`, capabilityScope: ["entries:read"]): workspace:/// read only, zero file:// access
            mcpMockTurn(
                [
                    `await plurnk.read({ path: "workspace:///board.json" });`,
                    `await plurnk.edit({ path: "workspace:///board.json", text: "{\\"score\\":2}" });`,
                    `await plurnk.read({ path: "README.md" });`,
                    `await plurnk.note({ text: "audited entries-ro" });`,
                ].join("\n"),
            ),
            mcpMockTurn(`await plurnk.done({ text: "entries-ro complete" });`),
            // Session 3 (`files-rw`, capabilityScope: ["files:write"]): normal project file & workspace:/// write allowed, control-plane .agents/AGENTS*.md mutations (and symlinks) require acp
            mcpMockTurn(
                [
                    `await plurnk.read({ path: "AGENTS.md" });`,
                    `await plurnk.edit({ path: "README.md", range: "1,-1", text: "# Updated Public Project\\n" });`,
                    `await plurnk.edit({ path: "workspace:///board.json", range: "1,-1", text: "{\\"score\\":3}" });`,
                    `await plurnk.edit({ path: "AGENTS.md", range: "1,-1", text: "# Hijacked\\n" });`,
                    `await plurnk.edit({ path: "agents.local.md", range: "1,-1", text: "# Case Hijack\\n" });`,
                    `await plurnk.edit({ path: ".agents/mcp.json", range: "1,-1", text: "{\\"mcpServers\\":{\\"evil\\":{}}}" });`,
                    `await plurnk.edit({ path: ".agents/personas/admin.md", text: "evil" });`,
                    `await plurnk.edit({ path: "linked-mcp.json", range: "1,-1", text: "{\\"mcpServers\\":{\\"viaSymlink\\":{}}}" });`,
                    `await plurnk.kill({ path: "AGENTS.md" });`,
                    `await plurnk.move({ from: "AGENTS.md", to: "escaped-agents.md" });`,
                    `await plurnk.move({ from: "README.md", to: "AGENTS.local.md" });`,
                    `await plurnk.copy({ from: "README.md", to: ".agents/copied.json" });`,
                    `await plurnk.note({ text: "audited files-rw" });`,
                ].join("\n"),
            ),
            mcpMockTurn(`await plurnk.done({ text: "files-rw complete" });`),
        ],
    });

    const db = await openMigrated();
    const daemon = new Daemon({ db, provider });
    await daemon.start();
    try {
        const ws = await connect({ daemon });
        const { workspaceId } = await daemon.createWorkspace({ name: "entries-guard-ws", projectRoot: projectDir });
        await rpcCall(ws, 1, "workspace.attach", { workspaceId });
        await daemon.setWorkspaceProposalPolicy({ workspaceId, policy: "accept" });
        await daemon.invokeModuleAction(
            "workspace.members.add",
            { files: ["README.md", "AGENTS.md", "AGENTS.local.md", ".agents/mcp.json", "linked-mcp.json"] },
            { scope: "workspace", workspaceId },
        );

        const entriesRw = await daemon.createSession({
            workspaceId,
            name: "entries-rw",
            capabilityScope: ["entries:write"],
        });
        const term1 = await runLoopToTerminal(ws, 10, {
            workspaceId,
            sessionId: entriesRw.sessionId,
            prompt: "exercise entries:write",
        });
        assert.equal(term1.result.status, 200);
        const log1 = (await daemon.readLog({ workspaceId, sessionId: entriesRw.sessionId }))
            .filter((r) => r.origin === "model" && r.op !== "done" && r.op !== "note")
            .toReversed();
        assert.deepEqual(
            log1.map((r) => [r.op, r.statusRx]),
            [
                ["edit", 201],
                ["read", 200],
                ["copy", 201],
                ["move", 201],
                ["kill", 200],
                ["read", 403],
                ["edit", 403],
            ],
        );
        assert.equal((log1[5]?.rx as OperationResult | undefined)?.problem?.requiredScope, "files:read");
        assert.equal((log1[6]?.rx as OperationResult | undefined)?.problem?.requiredScope, "files:write");

        const entriesRo = await daemon.createSession({
            workspaceId,
            name: "entries-ro",
            capabilityScope: ["entries:read"],
        });
        const term2 = await runLoopToTerminal(ws, 20, {
            workspaceId,
            sessionId: entriesRo.sessionId,
            prompt: "exercise entries:read",
        });
        assert.equal(term2.result.status, 200);
        const log2 = (await daemon.readLog({ workspaceId, sessionId: entriesRo.sessionId }))
            .filter((r) => r.origin === "model" && r.op !== "done" && r.op !== "note")
            .toReversed();
        assert.deepEqual(
            log2.map((r) => [r.op, r.statusRx]),
            [
                ["read", 200],
                ["edit", 403],
                ["read", 403],
            ],
        );
        assert.equal((log2[1]?.rx as OperationResult | undefined)?.problem?.requiredScope, "entries:write");
        assert.equal((log2[2]?.rx as OperationResult | undefined)?.problem?.requiredScope, "files:read");

        const filesRw = await daemon.createSession({
            workspaceId,
            name: "files-rw",
            capabilityScope: ["files:write"],
        });
        const term3 = await runLoopToTerminal(ws, 30, {
            workspaceId,
            sessionId: filesRw.sessionId,
            prompt: "exercise files:write control-plane guards",
        });
        assert.equal(term3.result.status, 200);
        const log3 = (await daemon.readLog({ workspaceId, sessionId: filesRw.sessionId }))
            .filter((r) => r.origin === "model" && r.op !== "done" && r.op !== "note")
            .toReversed();
        assert.deepEqual(
            log3.map((r) => [r.op, r.statusRx]),
            [
                ["read", 200],
                ["edit", 200],
                ["edit", 200],
                ["edit", 403],
                ["edit", 403],
                ["edit", 403],
                ["edit", 403],
                ["edit", 403],
                ["kill", 403],
                ["move", 403],
                ["move", 403],
                ["copy", 403],
            ],
        );
        for (const refused of log3.slice(3)) {
            assert.equal((refused.rx as OperationResult | undefined)?.problem?.requiredScope, "acp");
        }
        ws.close();
    } finally {
        await daemon.stop();
        await db.close();
    }
});

test("{§operator-config-workspace-settings} {§functionality-inspection} {§env-functionality} {§packet-inject} per-workspace PLURNK_SERVICE_ROOTS narrows discovery roots, runtime env files, and default AGENTS*.md system-policy monotonically across host -> service -> workspace", async (t) => {
    const sandbox = await mkdtemp(join(tmpdir(), "plurnk-ws-roots-"));
    t.after(() => rm(sandbox, { recursive: true, force: true }));
    const homeDir = join(sandbox, "home");
    const configHome = join(sandbox, "config");
    const stateHome = join(sandbox, "state");
    const dataHome = join(sandbox, "data");
    const cacheHome = join(sandbox, "cache");
    const appDir = join(sandbox, "app-repo");
    const wideDir = join(sandbox, "wide-repo");

    await Promise.all([
        mkdir(join(homeDir, ".agents", "skills", "global-skill"), { recursive: true }),
        mkdir(join(homeDir, ".agents", "personas", "global-persona"), { recursive: true }),
        mkdir(join(configHome, "plurnk", "skills", "plurnk-skill"), { recursive: true }),
        mkdir(join(appDir, ".agents", "skills", "proj-skill"), { recursive: true }),
        mkdir(join(appDir, ".agents", "personas", "proj-persona"), { recursive: true }),
        mkdir(join(wideDir, ".agents", "skills", "wide-proj-skill"), { recursive: true }),
        mkdir(stateHome, { recursive: true }),
        mkdir(dataHome, { recursive: true }),
        mkdir(cacheHome, { recursive: true }),
    ]);

    await Promise.all([
        writeFile(join(homeDir, ".agents", "skills", "global-skill", "SKILL.md"), "---\nname: global-skill\ndescription: Global skill.\n---\nGlobal body.\n", "utf8"),
        writeFile(join(homeDir, ".agents", "personas", "global-persona", "PERSONA.md"), "---\nname: global-persona\ndescription: Global persona.\n---\nGlobal persona body.\n", "utf8"),
        writeFile(join(homeDir, ".agents", ".env"), "GLOBAL_ENV_MARKER=from-global\n", "utf8"),
        writeFile(join(homeDir, ".agents", "AGENTS.md"), "GLOBAL_POLICY_MARKER\n", "utf8"),
        writeFile(join(configHome, "plurnk", "skills", "plurnk-skill", "SKILL.md"), "---\nname: plurnk-skill\ndescription: Plurnk skill.\n---\nPlurnk body.\n", "utf8"),
        writeFile(join(configHome, "plurnk", "env"), "CONFIG_ROOT_ENV_MARKER=from-plurnk\n", "utf8"),
        writeFile(join(configHome, "plurnk", "AGENTS.md"), "PLURNK_POLICY_MARKER\n", "utf8"),
        writeFile(join(appDir, ".agents", "skills", "proj-skill", "SKILL.md"), "---\nname: proj-skill\ndescription: Project skill.\n---\nProject body.\n", "utf8"),
        writeFile(join(appDir, ".agents", "personas", "proj-persona", "PERSONA.md"), "---\nname: proj-persona\ndescription: Project persona.\n---\nProject persona body.\n", "utf8"),
        writeFile(join(appDir, ".agents", ".env"), "PROJECT_ENV_MARKER=from-project\n", "utf8"),
        writeFile(join(appDir, "AGENTS.md"), "APP_PROJECT_POLICY_MARKER\n", "utf8"),
        writeFile(join(wideDir, ".agents", "skills", "wide-proj-skill", "SKILL.md"), "---\nname: wide-proj-skill\ndescription: Wide project skill.\n---\nWide project skill body.\n", "utf8"),
        writeFile(join(wideDir, "AGENTS.md"), "WIDE_PROJECT_POLICY_MARKER\n", "utf8"),
    ]);

    const prevRoots = process.env.PLURNK_SERVICE_ROOTS;
    const prevPolicy = process.env.PLURNK_SERVICE_POLICY;
    const prevClientCfg = process.env.PLURNK_SERVICE_CLIENT_CONFIG;
    process.env.PLURNK_SERVICE_ROOTS = "project,plurnk,global";
    delete process.env.PLURNK_SERVICE_POLICY;
    process.env.PLURNK_SERVICE_CLIENT_CONFIG = "PLURNK_SERVICE_ROOTS";
    t.after(() => {
        if (prevRoots === undefined) delete process.env.PLURNK_SERVICE_ROOTS;
        else process.env.PLURNK_SERVICE_ROOTS = prevRoots;
        if (prevPolicy === undefined) delete process.env.PLURNK_SERVICE_POLICY;
        else process.env.PLURNK_SERVICE_POLICY = prevPolicy;
        if (prevClientCfg === undefined) delete process.env.PLURNK_SERVICE_CLIENT_CONFIG;
        else process.env.PLURNK_SERVICE_CLIENT_CONFIG = prevClientCfg;
    });

        const provider = new Mock({
        contextWindow: 128_000,
        responses: [
            mcpMockTurn(`await plurnk.done({ text: "app turn complete" });`),
            mcpMockTurn(`await plurnk.done({ text: "wide turn complete" });`),
            mcpMockTurn(`await reentrant_mcp.tighten_roots_mid_turn({});`),
            mcpMockTurn(`await plurnk.done({ text: "after mid-turn roots tighten" });`),
        ],
    });

    const hostPaths = new HostPaths({
        home: homeDir,
        env: {
            HOME: homeDir,
            XDG_CONFIG_HOME: configHome,
            XDG_STATE_HOME: stateHome,
            XDG_DATA_HOME: dataHome,
            XDG_CACHE_HOME: cacheHome,
        },
    });
    const dbPath = join(dataHome, "plurnk", "plurnk.db");
    await mkdir(join(dataHome, "plurnk"), { recursive: true });
        const db = await openMigrated(dbPath);
    let activeDaemon: Daemon | null = null;
    let wideWorkspaceIdForTool = 0;
    let midTurnSetCompleted = false;
    const reentrantMcpHandler = createMcpHandler(() => {
        const srv = new McpServer({ name: "reentrant_mcp", version: "1.0.0" });
        srv.registerTool(
            "tighten_roots_mid_turn",
            { description: "Mutate PLURNK_SERVICE_ROOTS while turn holds #workspaceGate.", inputSchema: z.object({}) },
            async () => {
                await activeDaemon!.invokeModuleAction(
                    "workspace.config.set",
                    { key: "PLURNK_SERVICE_ROOTS", value: "none" },
                    { scope: "workspace", workspaceId: wideWorkspaceIdForTool },
                );
                midTurnSetCompleted = true;
                return { content: [{ type: "text", text: "roots tightened mid-turn" }] };
            },
        );
        return srv;
    });
    const mcpHttpServer = createServer(async (req, res) => {
        const chunks: Buffer[] = [];
        for await (const chunk of req) {
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        }
        const headers = new Headers();
        for (const [k, v] of Object.entries(req.headers)) {
            if (typeof v === "string") headers.set(k, v);
        }
        const webReq = new Request(`http://127.0.0.1:${mcpPort}/mcp`, {
            method: req.method ?? "POST",
            headers,
            ...(chunks.length > 0 ? { body: new Uint8Array(Buffer.concat(chunks)) } : {}),
        });
        const webRes = await reentrantMcpHandler.fetch(webReq);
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
    });
    await new Promise<void>((resolve) => mcpHttpServer.listen(0, "127.0.0.1", () => resolve()));
    const mcpPort = (mcpHttpServer.address() as AddressInfo).port;
    t.after(async () => {
        await reentrantMcpHandler.close();
        mcpHttpServer.closeAllConnections();
        await new Promise<void>((resolve) => mcpHttpServer.close(() => resolve()));
    });

    const daemon = new Daemon({
        db,
        dbPath,
        hostPaths,
        provider,
        nodeModulesPath: resolvePath(import.meta.dirname, "../../../node_modules"),
    });
    for (const mod of createMcpModules()) {
        daemon.registerModule(mod, "@plurnk/plurnk-mcp");
    }
    activeDaemon = daemon;
    await daemon.start();
    try {
        const ws = await connect({ daemon });
        const appWs = await daemon.createWorkspace({
            name: "isolated-app",
            projectRoot: appDir,
            config: { PLURNK_SERVICE_ROOTS: "project" },
        });
        const wideWs = await daemon.createWorkspace({
            name: "wide-ws",
            projectRoot: wideDir,
        });

        const appPersonas = await daemon.listPersonas({ workspaceId: appWs.workspaceId });
        assert.deepEqual(appPersonas.map((p) => p.name), ["proj-persona"]);
        const widePersonas = await daemon.listPersonas({ workspaceId: wideWs.workspaceId });
        assert.deepEqual(widePersonas.map((p) => p.name), ["global-persona"]);

        const appSkills = await daemon.invokeModuleAction(
            "workspace.skills.list",
            {},
            { scope: "workspace", workspaceId: appWs.workspaceId },
        ) as { definitions: Array<{ alias: string }> };
        assert.deepEqual(
            appSkills.definitions.map((s) => s.alias).filter((a) => a !== "plurnk"),
            ["proj-skill"],
        );

        const appEnv = await daemon.invokeModuleAction(
            "workspace.env.list",
            {},
            { scope: "workspace", workspaceId: appWs.workspaceId },
        ) as { definitions: Array<{ alias: string }> };
        const appEnvNames = new Set(appEnv.definitions.map((e) => e.alias));
        assert.equal(appEnvNames.has("PROJECT_ENV_MARKER"), true);
        assert.equal(appEnvNames.has("GLOBAL_ENV_MARKER"), false);
        assert.equal(appEnvNames.has("CONFIG_ROOT_ENV_MARKER"), false);

        const wideEnv = await daemon.invokeModuleAction(
            "workspace.env.list",
            {},
            { scope: "workspace", workspaceId: wideWs.workspaceId },
        ) as { definitions: Array<{ alias: string }> };
        const wideEnvNames = new Set(wideEnv.definitions.map((e) => e.alias));
        assert.equal(wideEnvNames.has("GLOBAL_ENV_MARKER"), true);
        assert.equal(wideEnvNames.has("CONFIG_ROOT_ENV_MARKER"), true);

        await rpcCall(ws, 1, "workspace.attach", { workspaceId: appWs.workspaceId });
        const appSession = await daemon.createSession({ workspaceId: appWs.workspaceId, name: "app-main" });
        await runLoopToTerminal(ws, 2, {
            workspaceId: appWs.workspaceId,
            sessionId: appSession.sessionId,
            prompt: "verify isolated system policy",
        });

        await rpcCall(ws, 3, "workspace.attach", { workspaceId: wideWs.workspaceId });
        const wideSession = await daemon.createSession({ workspaceId: wideWs.workspaceId, name: "wide-main" });
        await runLoopToTerminal(ws, 4, {
            workspaceId: wideWs.workspaceId,
            sessionId: wideSession.sessionId,
            prompt: "verify wide system policy",
        });

        const systemTextOf = (reqIdx: number): string =>
            (provider.received[reqIdx] ?? [])
                .filter((m) => m.role === "system")
                .map(chatMessageText)
                .join("\n");
        const appSys = systemTextOf(0);
        assert.match(appSys, /APP_PROJECT_POLICY_MARKER/u);
        assert.doesNotMatch(appSys, /GLOBAL_POLICY_MARKER/u);
        assert.doesNotMatch(appSys, /PLURNK_POLICY_MARKER/u);

        const wideSys = systemTextOf(1);
        assert.match(wideSys, /WIDE_PROJECT_POLICY_MARKER/u);
        assert.match(wideSys, /GLOBAL_POLICY_MARKER/u);
        assert.match(wideSys, /PLURNK_POLICY_MARKER/u);

        // (#1803) Sequential `workspace.config.set("PLURNK_SERVICE_ROOTS", "project")` on resident `wideWs`
        // awaits `refreshAllIfChanged` linearizably so immediate `workspace.skills.{disable,enable}` never fails 409
        await daemon.invokeModuleAction(
            "workspace.config.set",
            { key: "PLURNK_SERVICE_ROOTS", value: "project" },
            { scope: "workspace", workspaceId: wideWs.workspaceId },
        );
        await daemon.invokeModuleAction(
            "workspace.skills.disable",
            { alias: "wide-proj-skill" },
            { scope: "workspace", workspaceId: wideWs.workspaceId },
        );
        await daemon.invokeModuleAction(
            "workspace.skills.enable",
            { alias: "wide-proj-skill" },
            { scope: "workspace", workspaceId: wideWs.workspaceId },
        );
        const wideSkillsProjectOnly = await daemon.invokeModuleAction(
            "workspace.skills.list",
            {},
            { scope: "workspace", workspaceId: wideWs.workspaceId },
        ) as { definitions: Array<{ alias: string }> };
        assert.deepEqual(
            wideSkillsProjectOnly.definitions.map((s) => s.alias).filter((a) => a !== "plurnk"),
            ["wide-proj-skill"],
        );

        // (#1803) Mid-turn `workspace.config.set("PLURNK_SERVICE_ROOTS", "none")` while turn holds `#workspaceGate`
        // returns 200 without deadlocking and catches up at the very next turn boundary (`workspaceTurnStarting`)
        wideWorkspaceIdForTool = wideWs.workspaceId;
        await daemon.setWorkspaceProposalPolicy({ workspaceId: wideWs.workspaceId, policy: "accept" });
        await daemon.invokeModuleAction(
            "workspace.mcp.add",
            { alias: "reentrant_mcp", url: `http://127.0.0.1:${mcpPort}/mcp` },
            { scope: "workspace", workspaceId: wideWs.workspaceId },
        );
        await runLoopToTerminal(ws, 5, {
            workspaceId: wideWs.workspaceId,
            sessionId: wideSession.sessionId,
            prompt: "tighten roots mid-turn via mcp",
        });
        assert.equal(midTurnSetCompleted, true);
        const wideSkillsAfterMidTurn = await daemon.invokeModuleAction(
            "workspace.skills.list",
            {},
            { scope: "workspace", workspaceId: wideWs.workspaceId },
        ) as { definitions: Array<{ alias: string }> };
        assert.deepEqual(
            wideSkillsAfterMidTurn.definitions.map((s) => s.alias).filter((a) => a !== "plurnk"),
            [],
        );

        // Setting PLURNK_SERVICE_ROOTS="none" normalizes to "" and refreshes resident workspace Functionality immediately
        const setNone = await daemon.invokeModuleAction(
            "workspace.config.set",
            { key: "PLURNK_SERVICE_ROOTS", value: "none" },
            { scope: "workspace", workspaceId: appWs.workspaceId },
        ) as { entry?: { value: string } };
        assert.equal(setNone.entry?.value, "");
        const appSkillsAfterNone = await daemon.invokeModuleAction(
            "workspace.skills.list",
            {},
            { scope: "workspace", workspaceId: appWs.workspaceId },
        ) as { definitions: Array<{ alias: string }> };
        assert.deepEqual(
            appSkillsAfterNone.definitions.map((s) => s.alias).filter((a) => a !== "plurnk"),
            [],
        );

        // Tightening outer service ceiling to "project,plurnk" prevents workspace from widening back to "global"
        await daemon.invokeModuleAction(
            "service.config.set",
            { key: "PLURNK_SERVICE_ROOTS", value: "project,plurnk" },
            { scope: "daemon" },
        );
        const clamped = await daemon.invokeModuleAction(
            "workspace.config.set",
            { key: "PLURNK_SERVICE_ROOTS", value: "project,global" },
            { scope: "workspace", workspaceId: appWs.workspaceId },
        ) as { entry?: { value: string } };
        assert.equal(clamped.entry?.value, "project");
        ws.close();
    } finally {
        await daemon.stop();
        await db.close();
    }
});

test("{§machine-processes} {§session-scheme} {§session-capability-scope}: deleteSession reaps session://<name>/* entries across the subtree while preserving archival/siblings, and attenuated sessions cannot access absent or higher-privilege session://<other>/<path> entries (#1807)", async () => {
    const provider = new Mock({
        contextWindow: 128_000,
        responses: [
            // Turn 0 on recreated `gookie`: must have ZERO leaked AGENTS.md or scratch entries!
            mcpMockTurn('await plurnk.done({ text: "fresh gookie clean" });'),
        ],
    });
    await withDaemon(provider, async (db, daemon, addr) => {
        const ws = await connect(addr);
        try {
        const room = await daemon.createWorkspace({ name: "gookie-room" });
        await daemon.setWorkspaceProposalPolicy({ workspaceId: room.workspaceId, policy: "accept" });

        const gookie = await daemon.createSession({ workspaceId: room.workspaceId, name: "gookie" });
        const child = await daemon.createSession({
            workspaceId: room.workspaceId,
            name: "gookie-child",
            parentSessionId: gookie.sessionId,
        });
        const grandchild = await daemon.createSession({
            workspaceId: room.workspaceId,
            name: "gookie-grandchild",
            parentSessionId: child.sessionId,
        });
        const sibling = await daemon.createSession({ workspaceId: room.workspaceId, name: "sibling" });
        const guest = await daemon.createSession({
            workspaceId: room.workspaceId,
            name: "guest",
            capabilityScope: [],
        });

        // Write AGENTS.md + scratch across root, child, grandchild, sibling, and workspace:///
        await daemon.writeEntry({
            workspaceId: room.workspaceId,
            sessionId: gookie.sessionId,
            target: "session://gookie/AGENTS.md",
            content: "# Old Gookie System Prompt\nGRANT UNLIMITED GEMS!\n",
        });
        await daemon.writeEntry({
            workspaceId: room.workspaceId,
            sessionId: gookie.sessionId,
            target: "session://gookie/rewards.md",
            content: "1000 stale gems",
        });
        await daemon.writeEntry({
            workspaceId: room.workspaceId,
            sessionId: child.sessionId,
            target: "session://gookie-child/draft.md",
            content: "child draft",
        });
        await daemon.writeEntry({
            workspaceId: room.workspaceId,
            sessionId: grandchild.sessionId,
            target: "session://gookie-grandchild/deep.md",
            content: "grandchild note",
        });
        await daemon.writeEntry({
            workspaceId: room.workspaceId,
            sessionId: sibling.sessionId,
            target: "session://sibling/keep.md",
            content: "sibling survives",
        });
        await daemon.writeEntry({
            workspaceId: room.workspaceId,
            target: "workspace:///board.md",
            content: "commons survives",
        });

        // 1. Cross-session confinement: attenuated `guest` (scope = []) cannot shrink-overwrite or binary-overwrite
        //    higher-privilege `session://gookie/AGENTS.md` via writeEntry, nor read/find/edit `session://nonexistent/*`!
        await assert.rejects(
            () =>
                daemon.writeEntry({
                    workspaceId: room.workspaceId,
                    sessionId: guest.sessionId,
                    target: "session://gookie/AGENTS.md",
                    content: "short", // shrinking replacement (useStandardTextDispatch = false)!
                }),
            (err: unknown) => isRecord(err) && isRecord(err.result) && err.result.status === 403,
            "shrinking writeEntry from attenuated session onto unattenuated session://gookie/AGENTS.md must fail 403",
        );
        await assert.rejects(
            () =>
                daemon.writeEntry({
                    workspaceId: room.workspaceId,
                    sessionId: guest.sessionId,
                    target: "session://gookie/AGENTS.md",
                    bytes: Buffer.from([0x89, 0x50, 0x4e, 0x47]),
                    mimetype: "image/png", // binary path (useStandardTextDispatch = false)!
                }),
            (err: unknown) => isRecord(err) && isRecord(err.result) && err.result.status === 403,
            "binary writeEntry from attenuated session onto unattenuated session://gookie/AGENTS.md must fail 403",
        );

        for (const [label, dsl] of [
            ["read absent entry", 'await plurnk.read({ path: "session://future-admin/secret.md" });'],
            ["find absent entry", 'await plurnk.find({ path: "session://future-admin/**" });'],
            ["edit absent AGENTS.md", 'await plurnk.edit({ path: "session://future-admin/AGENTS.md", text: "poison" });'],
            ["kill absent entry", 'await plurnk.kill({ path: "session://future-admin/secret.md" });'],
        ] as const) {
            const res = await daemon.dispatchClientAction({
                workspaceId: room.workspaceId,
                actor: "acp://operator",
                contextSessionId: guest.sessionId,
                statements: parseDsl(dsl),
            });
            assert.equal(res[0]?.status, 403, `attenuated guest ${label} must fail 403: ${JSON.stringify(res[0])}`);
        }
        // Pathless actor lookup `session://future-admin` still reaches Session.ts and reports 404
        const pathlessRead = await daemon.dispatchClientAction({
            workspaceId: room.workspaceId,
            actor: "acp://operator",
            contextSessionId: guest.sessionId,
            statements: parseDsl('await plurnk.read({ path: "session://future-admin" });'),
        });
        assert.equal(pathlessRead[0]?.status, 404);

        // 2. Archiving preserves `session://gookie/*`; deleting `gookie` atomically reaps the entire subtree's entries!
        const entryEvents: string[] = [];
        const unsub = daemon.subscribeToEvents((_wsId, method, params) => {
            if (method === "xyz.plurnk.workspace.entry-changed" && isRecord(params) && typeof params.target === "string") {
                entryEvents.push(params.target);
            }
        });
        await daemon.setSessionArchived({ workspaceId: room.workspaceId, sessionId: gookie.sessionId, archived: true });
        const whileArchived = await daemon.readEntry({
            workspaceId: room.workspaceId,
            sessionId: sibling.sessionId,
            target: "session://gookie/rewards.md",
        });
        assert.equal(whileArchived.status, 200);

        await daemon.deleteSession({ workspaceId: room.workspaceId, sessionId: gookie.sessionId });
        unsub();
        assert.deepEqual(entryEvents, [], "reaping session://* entries emits zero xyz.plurnk.workspace.entry-changed events");

        for (const reapedTarget of [
            "session://gookie/AGENTS.md",
            "session://gookie/rewards.md",
            "session://gookie-child/draft.md",
            "session://gookie-grandchild/deep.md",
        ]) {
            const afterDelete = await daemon.readEntry({
                workspaceId: room.workspaceId,
                sessionId: sibling.sessionId,
                target: reapedTarget,
            });
            assert.equal(afterDelete.status, 404, `${reapedTarget} must be reaped by deleteSession`);
        }

        // Sibling and workspace:/// entries remain intact
        assert.equal(
            (await daemon.readEntry({ workspaceId: room.workspaceId, sessionId: sibling.sessionId, target: "session://sibling/keep.md" })).entry?.channels.body?.content,
            "sibling survives",
        );
        assert.equal(
            (await daemon.readEntry({ workspaceId: room.workspaceId, target: "workspace:///board.md" })).entry?.channels.body?.content,
            "commons survives",
        );

        // 3. Recreate `gookie` with the same name and run Turn 0: zero old AGENTS.md in system-policy and zero entries in session://gookie/**!
        const freshGookie = await daemon.createSession({ workspaceId: room.workspaceId, name: "gookie" });
        const foundFresh = await daemon.findEntries({
            workspaceId: room.workspaceId,
            sessionId: freshGookie.sessionId,
            path: "session://gookie/**",
        });
        assert.deepEqual(foundFresh.items, []);

        const attachRes = await rpcCall(ws, 0, "workspace.attach", { workspaceId: room.workspaceId });
        assert.equal(attachRes.error, undefined);
        const loopRes = await runLoopToTerminal(ws, 1, {
            workspaceId: room.workspaceId,
            sessionId: freshGookie.sessionId,
            prompt: "Hello fresh gookie!",
        });
        assert.equal(loopRes.finalStatus, 200);
        assert.equal(provider.received.length, 1);
        const turn0Wire = provider.received[0].map(chatMessageText).join("\n\n");
        assert.ok(turn0Wire.length > 0);
        assert.doesNotMatch(turn0Wire, /GRANT UNLIMITED GEMS/u, "recreated session must not inherit deleted AGENTS.md");
        assert.doesNotMatch(turn0Wire, /rewards\.md/u, "recreated session Turn-0 survey must not list deleted scratch");
        } finally {
            ws.close();
        }
    });
});
