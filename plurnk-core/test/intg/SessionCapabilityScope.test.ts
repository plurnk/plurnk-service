import assert from "node:assert/strict";
import { copyFile, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import SqlRite from "@possumtech/sqlrite";
import createAcpModule from "@plurnk/plurnk-acp/module";
import createAuthModule from "@plurnk/plurnk-auth/module";
import { McpServer, createMcpHandler } from "@modelcontextprotocol/server";
import { isRecord, type OperationResult } from "@plurnk/plurnk-contracts";
import createMcpModules from "@plurnk/plurnk-mcp/module";
import { Mock } from "@plurnk/plurnk-providers";
import { z } from "zod/v4";
import HostPaths from "../../src/core/HostPaths.ts";
import { sqlFunctionPaths } from "../../src/core/sql-functions.ts";
import Daemon from "../../src/server/Daemon.ts";
import HttpListener from "../../src/server/HttpListener.ts";
import { MIGRATIONS_DIR, openMigrated } from "./_db.ts";
import { mcpMockTurn, parseDsl } from "./_mock.ts";
import { connect, rpcCall, runLoopToTerminal } from "./_rpc.ts";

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
            if (method === "stream/concluded" && isRecord(params) && typeof params.target === "string") {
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
            provider: null,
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
    const peerB = await bootPeerDaemon("b", {
        PLURNK_AUTH_WAG_ISSUERS: `${peerA.origin}=session files:read`,
        PLURNK_AUTH_WORKLOADS: "agent/*",
    });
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

    // 3. Configure MCP server `peerb` on Daemon A using `{ type: "wag", scope: "session:1 files:read:1" }` — zero shared secrets!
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
    const added = (await peerA.daemon.invokeModuleAction(
        "workspace.mcp.add",
        {
            alias: "peerb",
            type: "streamable-http",
            url: `${peerB.origin}/mcp/${wsB.workspaceId}`,
            authorization: {
                type: "wag",
                scope: `session:${wsB.workspaceId} files:read:${wsB.workspaceId}`,
                issuer: peerB.origin,
            },
        },
        { scope: "workspace", workspaceId: wsA.workspaceId },
    )) as { status: number; state?: string };
    assert.equal(added.status, 201);

    await peerA.daemon.activateWorkspace({ workspaceId: wsA.workspaceId });

    // Verify peerb's exposed tools on Daemon A exclude admin & host-exec tools from Daemon B
    const peerbCatalog = await peerA.daemon.readEntry({
        workspaceId: wsA.workspaceId,
        sessionId: sessionA.sessionId,
        target: "mcp:///peerb.json",
    });
    const peerbTools = (
        JSON.parse(peerbCatalog.entry?.channels.body?.content ?? '{"tools":[]}') as {
            tools: Array<{ name: string }>;
        }
    ).tools.map((tool) => tool.name);
    assert.equal(peerbTools.includes("read"), true);
    assert.equal(peerbTools.includes("sh"), false);
    assert.equal(peerbTools.includes("env"), false);

    const peerAConcluded: Array<{ readonly target: string; readonly result: unknown }> = [];
    peerA.daemon.subscribeToEvents((_wsId, method, params) => {
        if (method === "stream/concluded" && isRecord(params) && typeof params.target === "string") {
            peerAConcluded.push({ target: params.target, result: params.result });
        }
    });

    // 4. Invoke `peerb.read({ path: "shared.txt" })` from Daemon A -> succeeds via WAG token!
    const readDispatch = await peerA.daemon.dispatchClientAction({
        workspaceId: wsA.workspaceId,
        actor: "acp://operator",
        contextSessionId: sessionA.sessionId,
        statements: parseDsl(`await peerb.read({ path: "shared.txt" });`),
    });
    const readOutcome = readDispatch[0] as OperationResult;
    assert.ok(readOutcome.status < 300, `readDispatch failed: ${JSON.stringify(readOutcome)}`);

    for (let i = 0; i < 150 && peerAConcluded.length < 1; i += 1) {
        await new Promise((r) => setTimeout(r, 20));
    }
    assert.ok(peerAConcluded.length >= 1, "expected peerb.read stream/concluded");
    const firstConcluded = peerAConcluded[0];
    assert.ok(firstConcluded !== undefined);
    const readEntry = await peerA.daemon.readEntry({
        workspaceId: wsA.workspaceId,
        sessionId: sessionA.sessionId,
        target: firstConcluded.target,
    });
    const settledContent = Object.values(readEntry.entry?.channels ?? {})
        .map((c) => c.content)
        .join("\n");
    assert.match(settledContent, /hello-from-daemon-b/u);

    // 5. Invoke `peerb.edit({ path: "shared.txt", text: "tamper" })` -> refused 403 by Daemon B's WAG files:read ceiling!
    const editDispatch = await peerA.daemon.dispatchClientAction({
        workspaceId: wsA.workspaceId,
        actor: "acp://operator",
        contextSessionId: sessionA.sessionId,
        statements: parseDsl(`await peerb.edit({ path: "shared.txt", text: "tamper" });`),
    });
    assert.ok((editDispatch[0]?.status ?? 500) < 300);

    for (let i = 0; i < 150 && peerAConcluded.length < 2; i += 1) {
        await new Promise((r) => setTimeout(r, 20));
    }
    assert.ok(peerAConcluded.length >= 2, "expected peerb.edit stream/concluded");
    const secondConcluded = peerAConcluded[1];
    assert.ok(secondConcluded !== undefined);
    const editEntry = await peerA.daemon.readEntry({
        workspaceId: wsA.workspaceId,
        sessionId: sessionA.sessionId,
        target: secondConcluded.target,
    });
    const editChannels = Object.values(editEntry.entry?.channels ?? {});
    const editErrored =
        editChannels.some((c) => c.state === "errored") ||
        (isRecord(secondConcluded.result) &&
            typeof secondConcluded.result.status === "number" &&
            secondConcluded.result.status >= 400);
    const editResultText = [
        ...editChannels.map((c) => c.content),
        JSON.stringify(secondConcluded.result ?? {}),
    ].join("\n");
    assert.equal(editErrored, true, "Daemon B must reject edit outside files:read WAG capability scope");
    assert.match(editResultText, /files:write|insufficient-scope|403/iu);
});

test("{§db-migrations} {§session-capability-scope} migration 041 upgrades version-40 databases in place with unattenuated null capability_scope and enforces SQLite immutability", async (t) => {
    const sandbox = await mkdtemp(join(tmpdir(), "plurnk-mig041-"));
    t.after(() => rm(sandbox, { recursive: true, force: true }));
    const v40MigrationsDir = join(sandbox, "migrations-v40");
    const v40SeedSqlDir = join(sandbox, "seed-sql");
    await Promise.all([
        mkdir(v40MigrationsDir, { recursive: true }),
        mkdir(v40SeedSqlDir, { recursive: true }),
    ]);
    for (const file of (await readdir(MIGRATIONS_DIR)).toSorted()) {
        if (file.endsWith(".sql") && Number(file.split("_")[0]) <= 40) {
            await copyFile(join(MIGRATIONS_DIR, file), join(v40MigrationsDir, file));
        }
    }
    await writeFile(
        join(v40SeedSqlDir, "seed.sql"),
        [
            "-- PREP: seed_v40_workspace",
            "INSERT INTO workspaces (name) VALUES ('legacy-ws');",
            "-- PREP: seed_v40_owner",
            "INSERT INTO session_owners (workspace_id, address, tools) VALUES (1, '_plurnk', '[]');",
            "-- PREP: seed_v40_session",
            "INSERT INTO sessions (workspace_id, name, origin) VALUES (1, 'legacy-user', 'model');",
            "",
        ].join("\n"),
        "utf8",
    );

    const dbPath = join(sandbox, "upgrade.db");
    const v40Db = (await SqlRite.open({
        path: dbPath,
        dir: [v40MigrationsDir, v40SeedSqlDir],
        functions: sqlFunctionPaths,
    })) as unknown as {
        seed_v40_workspace: { run: () => Promise<void> };
        seed_v40_owner: { run: () => Promise<void> };
        seed_v40_session: { run: () => Promise<void> };
        close: () => Promise<void>;
    };
    await v40Db.seed_v40_workspace.run();
    await v40Db.seed_v40_owner.run();
    await v40Db.seed_v40_session.run();
    await v40Db.close();

    const upgradedDb = await openMigrated(dbPath);
    const daemon = new Daemon({ db: upgradedDb, provider: null });
    await daemon.start();
    try {
        const legacy = await daemon.readSession({
            workspaceId: 1,
            identity: { name: "legacy-user" },
        });
        assert.ok(legacy !== null);
        assert.equal(legacy.capabilityScope, null);
        assert.match(legacy.workloadSubject ?? "", /^agent\//u);
        await assert.rejects(
            () =>
                upgradedDb.test_mutate_session_capability_scope.run({
                    id: legacy.id,
                    capability_scope: "[]",
                }),
            /session capability_scope is immutable/u,
        );
    } finally {
        await daemon.stop();
        await upgradedDb.close();
    }
});
