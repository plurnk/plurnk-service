import assert from "node:assert/strict";
import { createSign, generateKeyPairSync } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import createAcpModule from "@plurnk/plurnk-acp/module";
import createAuthModule from "@plurnk/plurnk-auth/module";
import {
    Problems,
    type WorkspaceFileChangedNotification,
} from "@plurnk/plurnk-contracts";
import createMcpModules from "@plurnk/plurnk-mcp/module";
import HostPaths from "../../src/config/HostPaths.ts";
import Daemon from "../../src/server/Daemon.ts";
import HttpListener from "../../src/server/HttpListener.ts";
import { insertSession, insertWorkspace, openMigrated, rootWorkspace } from "./_db.ts";

const withEnv = async (
    overrides: Readonly<Record<string, string | undefined>>,
    run: () => Promise<void>,
): Promise<void> => {
    const prior = new Map(Object.keys(overrides).map((k) => [k, process.env[k]]));
    for (const [key, value] of Object.entries(overrides)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
    }
    try {
        await run();
    } finally {
        for (const [key, value] of prior) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
    }
};

const startMockOidc = async (): Promise<{
    readonly issuer: string;
    sign(claims: Record<string, unknown>): string;
    close(): Promise<void>;
}> => {
    const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const publicJwk = {
        ...publicKey.export({ format: "jwk" }),
        kid: "cap-key-1",
        alg: "ES256",
        use: "sig",
    };

    let issuer = "";
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
        const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
        if (pathname === "/.well-known/openid-configuration") {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ issuer, jwks_uri: `${issuer}/jwks.json` }));
            return;
        }
        if (pathname === "/jwks.json") {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ keys: [publicJwk] }));
            return;
        }
        res.writeHead(404).end();
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    issuer = `http://127.0.0.1:${port}`;

    return {
        issuer,
        sign(claims) {
            const nowSec = Math.floor(Date.now() / 1000);
            const header = Buffer.from(JSON.stringify({ alg: "ES256", typ: "JWT", kid: "cap-key-1" })).toString("base64url");
            const payload = Buffer.from(
                JSON.stringify({
                    iss: issuer,
                    aud: "plurnk-intg",
                    iat: nowSec,
                    exp: nowSec + 300,
                    ...claims,
                }),
            ).toString("base64url");
            const signingInput = `${header}.${payload}`;
            const sig = createSign("SHA256")
                .update(signingInput)
                .sign({ key: privateKey, dsaEncoding: "ieee-p1363" })
                .toString("base64url");
            return `${signingInput}.${sig}`;
        },
        close: () => new Promise<void>((resolve) => server.close(() => resolve())),
    };
};

const openAcpWs = async (
    baseUrl: string,
    token?: string,
    query = "",
): Promise<{
    readonly init: {
        capabilities?: { session?: unknown };
        _meta?: { plurnk?: { policy?: Record<string, unknown> } };
    };
    request(method: string, params: unknown): Promise<{ readonly result?: unknown; readonly error?: unknown }>;
    close(): void;
}> => {
    const wsUrl = baseUrl.replace(/^http/u, "ws") + "/acp" + query;
    const protocols = token !== undefined ? ["acp", `bearer.${token}`] : ["acp"];
    const ws = new WebSocket(wsUrl, protocols);
    let nextId = 1;
    const pending = new Map<
        number,
        (msg: { readonly result?: unknown; readonly error?: unknown }) => void
    >();

    ws.addEventListener("message", (ev) => {
        const frame = JSON.parse(String(ev.data)) as {
            readonly id?: number;
            readonly result?: unknown;
            readonly error?: unknown;
        };
        if (typeof frame.id === "number") {
            const resolve = pending.get(frame.id);
            if (resolve !== undefined) {
                pending.delete(frame.id);
                resolve({
                    ...(frame.result !== undefined ? { result: frame.result } : {}),
                    ...(frame.error !== undefined ? { error: frame.error } : {}),
                });
            }
        }
    });

    await new Promise<void>((resolve, reject) => {
        ws.addEventListener("open", () => resolve(), { once: true });
        ws.addEventListener("error", (err) => reject(err), { once: true });
    });

    const request = (method: string, params: unknown) =>
        new Promise<{ readonly result?: unknown; readonly error?: unknown }>((resolve, reject) => {
            const id = nextId++;
            const onClose = () => {
                pending.delete(id);
                reject(new Error(`WebSocket closed before response for ${method}`));
            };
            ws.addEventListener("close", onClose, { once: true });
            pending.set(id, (msg) => {
                ws.removeEventListener("close", onClose);
                resolve(msg);
            });
            ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
        });

    const initResp = await request("initialize", {
        protocolVersion: 2,
        info: { name: "test", version: "1.0.0" },
        capabilities: {},
    });
    if (initResp.error !== undefined) {
        ws.close();
        throw new Error(`initialize failed: ${JSON.stringify(initResp.error)}`);
    }
    ws.send(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} }));

    return {
        init: initResp.result as {
            capabilities?: { session?: unknown };
            _meta?: { plurnk?: { policy?: Record<string, unknown> } };
        },
        request,
        close: () => ws.close(),
    };
};

const startComposedDaemon = async (
    t: test.TestContext,
    envOverrides: Readonly<Record<string, string | undefined>>,
) => {
    const sandbox = await mkdtemp(join(tmpdir(), "plurnk-caps-intg-"));
    t.after(() => rm(sandbox, { recursive: true, force: true }));
    const stateDir = join(sandbox, "state");
    const cacheDir = join(sandbox, "cache");
    const configDir = join(sandbox, "config");
    const dataDir = join(sandbox, "data");
    const confinedBase = join(sandbox, "projects");
    const outsideBase = join(sandbox, "outside");
    await Promise.all([
        mkdir(stateDir, { recursive: true }),
        mkdir(cacheDir, { recursive: true }),
        mkdir(configDir, { recursive: true }),
        mkdir(dataDir, { recursive: true }),
        mkdir(confinedBase, { recursive: true }),
        mkdir(outsideBase, { recursive: true }),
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
        home: sandbox,
    });
    const listener = await HttpListener.bind({ host: "127.0.0.1", port: 0 });
    const daemon = new Daemon({
        db,
        provider: null,
        dbPath,
        hostPaths,
        http: listener,
    });
    const baseEnv: Record<string, string | undefined> = {
        PLURNK_SERVICE_STORAGE_QUOTA_BYTES: "-1",
        PLURNK_SERVICE_WORKSPACE_QUOTA_BYTES: "-1",
        PLURNK_SERVICE_STORAGE_QUOTA_SCOPE: "all",
        PLURNK_SERVICE_STORAGE_HEADROOM_BYTES: "0",
        PLURNK_SERVICE_PROJECT_ROOT_BASE: confinedBase,
        PLURNK_AUTH_CLIENT_ID: "plurnk-intg",
        PLURNK_AUTH_SCOPES: "openid profile email",
        ...envOverrides,
    };
    const prior = new Map(Object.keys(baseEnv).map((k) => [k, process.env[k]]));
    for (const [key, value] of Object.entries(baseEnv)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
    }

    for (const authMod of createAuthModule()) {
        daemon.registerModule(authMod, "@plurnk/plurnk-auth");
    }
    daemon.registerModule(createAcpModule(), "@plurnk/plurnk-acp");
    for (const mcpMod of createMcpModules()) {
        daemon.registerModule(mcpMod, "@plurnk/plurnk-mcp");
    }

    await daemon.start();
    listener.admit();
    t.after(async () => {
        try {
            await daemon.stop();
        } finally {
            await listener.close();
            await db.close();
            for (const [key, value] of prior) {
                if (value === undefined) delete process.env[key];
                else process.env[key] = value;
            }
        }
    });

    const { host, port } = listener.httpAddress();
    const baseUrl = `http://${host}:${port}`;

    // Seed 5 workspaces: ws1 (rw granted), ws2 (ro granted), ws3 (ungranted), ws4 (headless), ws5 (outside confinedBase).
    const ws1Root = join(confinedBase, "ws1");
    const ws2Root = join(confinedBase, "ws2");
    const ws3Root = join(confinedBase, "ws3");
    const ws5Root = join(outsideBase, "ws5");
    await Promise.all([
        mkdir(ws1Root, { recursive: true }),
        mkdir(ws2Root, { recursive: true }),
        mkdir(ws3Root, { recursive: true }),
        mkdir(ws5Root, { recursive: true }),
    ]);
    await writeFile(join(ws1Root, "notes.md"), "ws1 initial\n", "utf8");
    await writeFile(join(ws2Root, "readme.md"), "ws2 readonly\n", "utf8");
    await writeFile(join(ws3Root, "secret.md"), "ws3 secret\n", "utf8");
    await writeFile(join(ws5Root, "outside.md"), "ws5 outside\n", "utf8");

    const ws1 = await insertWorkspace(db, "ws1");
    await rootWorkspace(db, ws1, ws1Root);
    await insertSession(db, ws1, null, "session1", "model");
    await daemon.invokeModuleAction("workspace.members.add", { files: ["notes.md"] }, { scope: "workspace", workspaceId: ws1 });

    const ws2 = await insertWorkspace(db, "ws2");
    await rootWorkspace(db, ws2, ws2Root);
    await insertSession(db, ws2, null, "session1", "model");
    await daemon.invokeModuleAction("workspace.members.add", { files: ["readme.md"] }, { scope: "workspace", workspaceId: ws2 });

    const ws3 = await insertWorkspace(db, "ws3");
    await rootWorkspace(db, ws3, ws3Root);
    await insertSession(db, ws3, null, "session1", "model");
    await daemon.invokeModuleAction("workspace.members.add", { files: ["secret.md"] }, { scope: "workspace", workspaceId: ws3 });

    const ws4 = await insertWorkspace(db, "headless");
    const ws5 = await insertWorkspace(db, "outside");
    await rootWorkspace(db, ws5, ws5Root);
    return { sandbox, db, daemon, baseUrl, ws1, ws2, ws3, ws4, ws5, ws1Root };
};

test("{§credential-authority} {§workspace-files} {§operator-config-workspace-settings} {§notifications} end-to-end capability enforcement, policy reflection, non-enumerability, quota, and actor attribution", async (t) => {
    const idp = await startMockOidc();
    t.after(() => idp.close());

    // Phase 1: PLURNK_AUTH_SCOPES unset (identity scopes only) preserves unrestricted full authority for unscoped/identity tokens.
    {
        const ctx = await startComposedDaemon(t, {
            PLURNK_AUTH_ISSUER: idp.issuer,
            PLURNK_AUTH_SCOPES: "openid profile email",
        });
        const identityToken = idp.sign({ sub: "owner|1", scope: "openid profile email" });
        const client = await openAcpWs(ctx.baseUrl, identityToken);
        try {
            assert.ok(client.init.capabilities?.session);
            assert.equal(Object.hasOwn(client.init._meta?.plurnk?.policy ?? {}, "capabilities"), false);

            const list = await client.request("_plurnk/action", { kind: "workspace.list", params: {} });
            const listed = (list.result as { workspaces: Array<{ id: number; capabilities?: unknown }> }).workspaces;
            assert.equal(listed.length, 5);
            assert.equal(Object.hasOwn(listed[0] ?? {}, "capabilities"), false);
            assert.equal((await fetch(`${ctx.baseUrl}/quiescence`, { headers: { authorization: `Bearer ${identityToken}` } })).status, 200);
        } finally {
            client.close();
        }
    }

    // Phase 2: PLURNK_AUTH_SCOPES configured with capability scopes enforces fail-closed, mixed-role RW/RO, confinement, non-enumerability, allowlist, 507, and actor.
    const ctx = await startComposedDaemon(t, {
        PLURNK_AUTH_ISSUER: idp.issuer,
        PLURNK_AUTH_SCOPES: "openid acp files:read files:write",
    });

    const identityOnlyToken = idp.sign({ sub: "stranger|0", scope: "openid profile email" });
    const acpToken = idp.sign({ sub: "owner|1", scope: "openid acp" });
    const collabToken = idp.sign({
        sub: "oidc|secret-sub-99",
        preferred_username: "collab",
        scp: ["openid", `files:write:${ctx.ws1}`, `files:read:${ctx.ws2}`, `files:write:${ctx.ws4}`, `files:write:${ctx.ws5}`],
    });
    const globalReadToken = idp.sign({ sub: "auditor|1", scope: "files:read" });

    // 1. Identity-only token fails closed with 403 insufficient_scope on every perimeter.
    const identityEndpoints: ReadonlyArray<{
        readonly url: string;
        readonly method?: string;
        readonly headers?: Readonly<Record<string, string>>;
        readonly body?: string;
    }> = [
        { url: `${ctx.baseUrl}/acp`, method: "POST", headers: { "content-type": "application/json" }, body: "{}" },
        { url: `${ctx.baseUrl}/notifications` },
        { url: `${ctx.baseUrl}/share` },
        { url: `${ctx.baseUrl}/storage` },
        { url: `${ctx.baseUrl}/quiescence` },
        { url: `${ctx.baseUrl}/mcp`, method: "POST", body: "{}" },
    ];
    for (const ep of identityEndpoints) {
        const res = await fetch(ep.url, {
            ...(ep.method !== undefined ? { method: ep.method } : {}),
            ...(ep.body !== undefined ? { body: ep.body } : {}),
            headers: { ...ep.headers, authorization: `Bearer ${identityOnlyToken}` },
        });
        assert.equal(res.status, 403, ep.url);
        assert.match(res.headers.get("www-authenticate") ?? "", /error="insufficient_scope"/u);
        const problem = (await res.json()) as { type?: string };
        assert.match(problem.type ?? "", /capability-scope-missing$/u, ep.url);
    }

    const acpClient = await openAcpWs(ctx.baseUrl, acpToken);
    const collabClient = await openAcpWs(ctx.baseUrl, collabToken);
    t.after(() => {
        acpClient.close();
        collabClient.close();
    });

    // 2. Full `acp` principal sees byte-identical policy (no `capabilities` key) and reaches workspace-scoped non-file endpoints.
    assert.equal(Object.hasOwn(acpClient.init._meta?.plurnk?.policy ?? {}, "capabilities"), false);
    assert.equal((await fetch(`${ctx.baseUrl}/quiescence`, { headers: { authorization: `Bearer ${acpToken}` } })).status, 200);
    assert.equal((await fetch(`${ctx.baseUrl}/storage`, { headers: { authorization: `Bearer ${acpToken}` } })).status, 200);
    assert.equal((await fetch(`${ctx.baseUrl}/storage?workspaceId=${ctx.ws1}`, { headers: { authorization: `Bearer ${acpToken}` } })).status, 200);
    const shareAllRes = await fetch(`${ctx.baseUrl}/share`, { headers: { authorization: `Bearer ${acpToken}` } });
    assert.equal(shareAllRes.status, 200);
    await shareAllRes.arrayBuffer();
    const shareWs1Res = await fetch(`${ctx.baseUrl}/share?workspaceId=${ctx.ws1}&format=digest-tar`, {
        headers: { authorization: `Bearer ${acpToken}` },
    });
    assert.equal(shareWs1Res.status, 200);
    await shareWs1Res.arrayBuffer();
    const acpSessionsRes = await acpClient.request("session/list", { _meta: { plurnk: { workspaceId: ctx.ws1 } } });
    assert.equal(acpSessionsRes.error, undefined, "acp principal must reach session/list when PLURNK_AUTH_SCOPES is configured");

    // 3. Mixed-role collaborator (`ws1` RW, `ws2` RO; `ws4` headless & `ws5` outside confinement omitted).
    assert.deepEqual(collabClient.init.capabilities, {});
    assert.deepEqual(collabClient.init._meta?.plurnk?.policy, {
        projectRoot: "confined",
        capabilities: { acp: false, session: false, actor: false, files: "write", schedule: "none" },
        families: [],
        familyScopes: {},
    });

    const collabList = await collabClient.request("_plurnk/action", { kind: "workspace.list", params: {} });
    assert.deepEqual(
        (collabList.result as { workspaces: Array<{ id: number; capabilities?: string[] }> }).workspaces
            .map((w) => ({
                id: w.id,
                capabilities: w.capabilities,
            }))
            .toSorted((a, b) => a.id - b.id),
        [
            { id: ctx.ws1, capabilities: ["files:read", "files:write"] },
            { id: ctx.ws2, capabilities: ["files:read"] },
        ],
    );

    // 4. Read + write verbs on granted ws1, read-only + write refusal on ws2, non-enumerable 404 on ws3 / headless ws4 / outside ws5.
    const readWs2 = await collabClient.request("_plurnk/action", {
        kind: "workspace.files.read",
        params: { workspaceId: ctx.ws2, path: "readme.md" },
    });
    assert.equal((readWs2.result as { content: string }).content, "ws2 readonly\n");

    for (const [kind, params] of [
        ["workspace.files.write", { workspaceId: ctx.ws2, path: "readme.md", content: "nope" }],
        ["workspace.files.move", { workspaceId: ctx.ws2, from: "readme.md", to: "moved.md" }],
        ["workspace.files.delete", { workspaceId: ctx.ws2, path: "readme.md" }],
    ] as const) {
        const res = await collabClient.request("_plurnk/action", { kind, params });
        const err = res.error as { data?: { problem?: { status?: number; type?: string } } } | undefined;
        assert.equal(err?.data?.problem?.status, 403, kind);
        assert.equal(err?.data?.problem?.type, "https://problems.plurnk.xyz/acp/insufficient-scope", kind);
    }

    for (const forbiddenWs of [ctx.ws3, ctx.ws4, ctx.ws5, 9999]) {
        const acpRes = await collabClient.request("_plurnk/action", {
            kind: "workspace.files.read",
            params: { workspaceId: forbiddenWs, path: "x.md" },
        });
        const err = acpRes.error as { data?: { problem?: { status?: number; type?: string } } } | undefined;
        assert.equal(err?.data?.problem?.status, 404, `ACP ${forbiddenWs}`);
        assert.equal(err?.data?.problem?.type, "https://problems.plurnk.xyz/core/workspace-not-found", `ACP ${forbiddenWs}`);

        const httpRes = await fetch(`${ctx.baseUrl}/acp/${forbiddenWs}/files?path=x.md`, {
            headers: { authorization: `Bearer ${collabToken}` },
        });
        assert.equal(httpRes.status, 404, `HTTP ${forbiddenWs}`);

        // Global files:read must also return non-enumerable 404 for headless/outside confinement workspaces.
        if (forbiddenWs === ctx.ws4 || forbiddenWs === ctx.ws5) {
            const globalRes = await fetch(`${ctx.baseUrl}/acp/${forbiddenWs}/files?path=x.md`, {
                headers: { authorization: `Bearer ${globalReadToken}` },
            });
            assert.equal(globalRes.status, 404, `Global HTTP ${forbiddenWs}`);
        }
    }

    // HTTP PUT on read-only ws2 is refused 403 insufficient_scope with workspace-qualified scope; PUT on ws1 succeeds.
    const roPutRes = await fetch(`${ctx.baseUrl}/acp/${ctx.ws2}/files?path=readme.md`, {
        method: "PUT",
        headers: { authorization: `Bearer ${collabToken}`, "content-type": "text/plain" },
        body: "nope\n",
    });
    assert.equal(roPutRes.status, 403, "HTTP PUT on read-only workspace");
    assert.match(roPutRes.headers.get("www-authenticate") ?? "", new RegExp(`scope="files:write:${ctx.ws2}"`, "u"));

    // 5. Default-deny probes on session, non-file actions, /entry, /messages, /share, /storage, /quiescence, /mcp.
    for (const [method, params] of [
        ["session/new", { cwd: ctx.ws1Root, mcpServers: [] }],
        ["_plurnk/action", { kind: "workspace.create", params: { name: "x" } }],
        ["_plurnk/action", { kind: "workspace.sessions", params: { workspaceId: ctx.ws1 } }],
        ["_plurnk/action", { kind: "workspace.members.list", params: { workspaceId: ctx.ws1 } }],
        ["_plurnk/action", { kind: "op.exec", params: { workspaceId: ctx.ws1, text: "note('hi')" } }],
    ] as const) {
        const res = await collabClient.request(method, params);
        assert.equal(Problems.fromError(res.error)?.status, 403, method);
    }
    const forbiddenRoutes: ReadonlyArray<{
        readonly url: string;
        readonly method?: string;
        readonly body?: string;
    }> = [
        { url: `${ctx.baseUrl}/acp/${ctx.ws1}/1/entry?target=log:///1/1/1` },
        { url: `${ctx.baseUrl}/acp/${ctx.ws1}/1/messages` },
        { url: `${ctx.baseUrl}/share` },
        { url: `${ctx.baseUrl}/storage` },
        { url: `${ctx.baseUrl}/quiescence` },
        { url: `${ctx.baseUrl}/mcp/${ctx.ws3}`, method: "POST", body: "{}" },
        { url: `${ctx.baseUrl}/mcp/${ctx.ws1}/session1`, method: "POST", body: "{}" },
    ];
    for (const ep of forbiddenRoutes) {
        const res = await fetch(ep.url, {
            ...(ep.method !== undefined ? { method: ep.method } : {}),
            ...(ep.body !== undefined ? { body: ep.body } : {}),
            headers: { authorization: `Bearer ${collabToken}` },
        });
        assert.equal(res.status, 403, ep.url);
        assert.match(res.headers.get("www-authenticate") ?? "", /error="insufficient_scope"/u);
    }
    // Granted `files:read` workspace route `/mcp/<ws2>` admits the collaborator with `tools: []` (zero inference spend).
    const mcpFilesListRes = await fetch(`${ctx.baseUrl}/mcp/${ctx.ws2}`, {
        method: "POST",
        headers: {
            authorization: `Bearer ${collabToken}`,
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    assert.equal(mcpFilesListRes.status, 200);
    const mcpFilesRaw = await mcpFilesListRes.text();
    const mcpFilesLine = mcpFilesRaw.split("\n").find((l) => l.startsWith("data: "));
    const mcpFilesPayload = JSON.parse(mcpFilesLine !== undefined ? mcpFilesLine.slice(6) : mcpFilesRaw) as {
        result?: { tools?: unknown[] };
    };
    assert.deepEqual(mcpFilesPayload.result?.tools, []);

    // 6. /notifications SSE filters to granted workspaces and carries ephemeral `actor: "collab"` without leaking `sub`.
    const fileEvents: WorkspaceFileChangedNotification[] = [];
    const unsub = ctx.daemon.subscribeToEvents((_ws, event, payload) => {
        if (event === "xyz.plurnk.workspace.file-changed") {
            fileEvents.push(payload as WorkspaceFileChangedNotification);
        }
    });
    t.after(unsub);

    const sseAc = new AbortController();
    t.after(() => sseAc.abort());
    const sseRes = await fetch(`${ctx.baseUrl}/notifications`, {
        headers: { authorization: `Bearer ${collabToken}` },
        signal: sseAc.signal,
    });
    assert.equal(sseRes.status, 200);
    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();
    let sseText = "";
    const readUntil = async (needle: string): Promise<void> => {
        const deadline = Date.now() + 5000;
        while (!sseText.includes(needle)) {
            if (Date.now() > deadline) {
                assert.fail(`Timed out waiting for SSE payload containing ${JSON.stringify(needle)}; got:\n${sseText}`);
            }
            const { done, value } = await reader.read();
            if (done) break;
            sseText += decoder.decode(value, { stream: true });
        }
    };
    await readUntil("event: xyz.plurnk.notifications.snapshot");
    assert.doesNotMatch(sseText, /ws3|secret|headless|outside/u);
    assert.match(sseText, /"sessions":\[\]/u);

    // Emit ungranted ws3 file change via acpToken, then granted ws1 write + HTTP PUT via collabToken.
    const acpWriteWs3 = await acpClient.request("_plurnk/action", {
        kind: "workspace.files.write",
        params: { workspaceId: ctx.ws3, path: "secret.md", content: "updated\n" },
    });
    assert.equal(acpWriteWs3.error, undefined);

    const collabWrite = await collabClient.request("_plurnk/action", {
        kind: "workspace.files.write",
        params: { workspaceId: ctx.ws1, path: "notes.md", content: "by collab\n" },
    });
    assert.equal((collabWrite.result as { sizeBytes: number }).sizeBytes, 10);

    const collabPut = await fetch(`${ctx.baseUrl}/acp/${ctx.ws1}/files?path=uploaded.md`, {
        method: "PUT",
        headers: { authorization: `Bearer ${collabToken}`, "content-type": "text/plain" },
        body: "via http\n",
    });
    assert.equal(collabPut.status, 201);

    await readUntil('"uploaded.md"');
    sseAc.abort();
    await reader.cancel().catch(() => undefined);

    assert.match(sseText, /"actor":"collab"/u);
    assert.doesNotMatch(sseText, /secret-sub-99|secret\.md/u);
    assert.equal(fileEvents.some((e) => e.workspaceId === ctx.ws1 && e.paths.includes("notes.md") && e.actor === "collab"), true);
    assert.equal(fileEvents.some((e) => e.workspaceId === ctx.ws1 && e.paths.includes("uploaded.md") && e.actor === "collab"), true);

    // Ungranted workspace /notifications returns 404; session /notifications returns 403.
    assert.equal(
        (await fetch(`${ctx.baseUrl}/notifications/${ctx.ws3}`, { headers: { authorization: `Bearer ${collabToken}` } })).status,
        404,
    );
    assert.equal(
        (await fetch(`${ctx.baseUrl}/notifications/${ctx.ws1}/session1`, { headers: { authorization: `Bearer ${collabToken}` } })).status,
        403,
    );

    // 7. Storage quota (507) and delete exemption work identically under a files:write token.
    await withEnv({ PLURNK_SERVICE_WORKSPACE_QUOTA_BYTES: "1" }, async () => {
        await ctx.daemon.storageStatus({ workspaceId: ctx.ws1, refresh: true });
        const blocked = await collabClient.request("_plurnk/action", {
            kind: "workspace.files.write",
            params: { workspaceId: ctx.ws1, path: "new.md", content: "too big\n" },
        });
        assert.equal(Problems.fromError(blocked.error)?.status, 507);

        const deleted = await collabClient.request("_plurnk/action", {
            kind: "workspace.files.delete",
            params: { workspaceId: ctx.ws1, path: "notes.md" },
        });
        assert.equal((deleted.result as { path: string }).path, "notes.md");
    });

    // 8. Multi-role capability projection (`acp:<ws1>`, `session:<ws1>`) & OIDC `Plurnk-Assume-Scope` / `?assume_scope=` attenuation.
    const wsAdminToken = idp.sign({ sub: "wsadmin|1", scope: `openid acp:${ctx.ws1}` });
    const sessionToken = idp.sign({ sub: "sessuser|1", scope: `openid session:${ctx.ws1} files:read:${ctx.ws1}` });
    const wsAdminClient = await openAcpWs(ctx.baseUrl, wsAdminToken);
    const sessionClient = await openAcpWs(ctx.baseUrl, sessionToken);
    const attenuatedOidcClient = await openAcpWs(
        ctx.baseUrl,
        acpToken,
        `?assume_scope=${encodeURIComponent(`files:read:${ctx.ws2}`)}`,
    );
    t.after(() => {
        wsAdminClient.close();
        sessionClient.close();
        attenuatedOidcClient.close();
    });

    assert.deepEqual(wsAdminClient.init._meta?.plurnk?.policy?.capabilities, {
        acp: false,
        session: true,
        actor: true,
        files: "write",
        schedule: "write",
    });
    const wsAdminList = await wsAdminClient.request("_plurnk/action", { kind: "workspace.list", params: {} });
    assert.deepEqual(
        (wsAdminList.result as { workspaces: Array<{ id: number; capabilities?: string[] }> }).workspaces.map((w) => ({
            id: w.id,
            capabilities: w.capabilities,
        })),
        [
            {
                id: ctx.ws1,
                capabilities: [
                    "acp",
                    "session",
                    "actor",
                    "files:read",
                    "files:write",
                    "schedule:read",
                    "schedule:write",
                ],
            },
        ],
    );

    assert.deepEqual(sessionClient.init._meta?.plurnk?.policy?.capabilities, {
        acp: false,
        session: true,
        actor: true,
        files: "read",
        schedule: "none",
    });
    const sessionList = await sessionClient.request("_plurnk/action", { kind: "workspace.list", params: {} });
    assert.deepEqual(
        (sessionList.result as { workspaces: Array<{ id: number; capabilities?: string[] }> }).workspaces.map((w) => ({
            id: w.id,
            capabilities: w.capabilities,
        })),
        [{ id: ctx.ws1, capabilities: ["session", "actor", "files:read"] }],
    );

    assert.deepEqual(attenuatedOidcClient.init._meta?.plurnk?.policy?.capabilities, {
        acp: false,
        session: false,
        actor: false,
        files: "read",
        schedule: "none",
    });
    const attenuatedWrite = await attenuatedOidcClient.request("_plurnk/action", {
        kind: "workspace.files.write",
        params: { workspaceId: ctx.ws2, path: "readme.md", content: "blocked" },
    });
    assert.equal(Problems.fromError(attenuatedWrite.error)?.status, 403);
    assert.equal(
        (
            await fetch(`${ctx.baseUrl}/share`, {
                headers: {
                    authorization: `Bearer ${acpToken}`,
                    "plurnk-assume-scope": `files:read:${ctx.ws2}`,
                },
            })
        ).status,
        403,
    );
    const escalatedRes = await fetch(`${ctx.baseUrl}/quiescence`, {
        headers: {
            authorization: `Bearer ${collabToken}`,
            "plurnk-assume-scope": "acp",
        },
    });
    assert.equal(escalatedRes.status, 403);
    const escalatedProblem = (await escalatedRes.json()) as { type?: string };
    assert.match(escalatedProblem.type ?? "", /capability-attenuation-exceeded$/u);
});

test("{§credential-authority} {§http-admission} {§acp-http-authorization} unauthenticated loopback enforces Plurnk-Assume-Scope and ?assume_scope= attenuation across ACP, HTTP files, /share, /quiescence, and /notifications", async (t) => {
    const ctx = await startComposedDaemon(t, {
        PLURNK_AUTH_ISSUER: "",
    });

    const previewClient = await openAcpWs(
        ctx.baseUrl,
        undefined,
        `?assume_scope=${encodeURIComponent(`files:read:${ctx.ws2}`)}`,
    );
    t.after(() => previewClient.close());

    assert.deepEqual(previewClient.init.capabilities, {});
    assert.deepEqual(previewClient.init._meta?.plurnk?.policy, {
        projectRoot: "confined",
        capabilities: { acp: false, session: false, actor: false, files: "read", schedule: "none" },
        families: [],
        familyScopes: {},
    });

    const wsList = await previewClient.request("_plurnk/action", { kind: "workspace.list", params: {} });
    assert.deepEqual(
        (wsList.result as { workspaces: Array<{ id: number; capabilities?: string[] }> }).workspaces.map((w) => ({
            id: w.id,
            capabilities: w.capabilities,
        })),
        [{ id: ctx.ws2, capabilities: ["files:read"] }],
    );

    const readOk = await previewClient.request("_plurnk/action", {
        kind: "workspace.files.read",
        params: { workspaceId: ctx.ws2, path: "readme.md" },
    });
    assert.equal((readOk.result as { content: string }).content, "ws2 readonly\n");

    const writeDenied = await previewClient.request("_plurnk/action", {
        kind: "workspace.files.write",
        params: { workspaceId: ctx.ws2, path: "readme.md", content: "denied" },
    });
    assert.equal(Problems.fromError(writeDenied.error)?.status, 403);

    const ungrantedRead = await previewClient.request("_plurnk/action", {
        kind: "workspace.files.read",
        params: { workspaceId: ctx.ws1, path: "notes.md" },
    });
    assert.equal(Problems.fromError(ungrantedRead.error)?.status, 404);

    assert.equal(
        (
            await fetch(`${ctx.baseUrl}/acp/${ctx.ws2}/files?path=readme.md`, {
                method: "PUT",
                headers: {
                    "content-type": "text/plain",
                    "Plurnk-Assume-Scope": `files:read:${ctx.ws2}`,
                },
                body: "denied",
            })
        ).status,
        403,
    );
    assert.equal(
        (
            await fetch(`${ctx.baseUrl}/share?assume_scope=${encodeURIComponent(`files:read:${ctx.ws2}`)}`)
        ).status,
        403,
    );
    assert.equal(
        (
            await fetch(`${ctx.baseUrl}/quiescence`, {
                headers: { "Plurnk-Assume-Scope": `files:read:${ctx.ws2}` },
            })
        ).status,
        403,
    );

    const sseAc = new AbortController();
    t.after(() => sseAc.abort());
    const sseRes = await fetch(
        `${ctx.baseUrl}/notifications?assume_scope=${encodeURIComponent(`files:read:${ctx.ws2}`)}`,
        { signal: sseAc.signal },
    );
    assert.equal(sseRes.status, 200);
    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();
    let sseText = "";
    while (!sseText.includes("event: xyz.plurnk.notifications.snapshot")) {
        const { done, value } = await reader.read();
        if (done) break;
        sseText += decoder.decode(value, { stream: true });
    }
    sseAc.abort();
    await reader.cancel().catch(() => undefined);
    assert.doesNotMatch(sseText, /ws1|ws3|headless|outside/u);
    assert.match(sseText, /"sessions":\[\]/u);
});
