import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { WebSocket } from "ws";
import { methods } from "@agentclientprotocol/sdk/experimental/v2/unstable";
import { createWebSocketStream } from "@agentclientprotocol/sdk/experimental/ws-client";
import {
    Problems,
    Validator,
    type AcpDiscovery,
    type WorkspaceFileRevision,
    type WorkspaceFileSummary,
} from "@plurnk/plurnk-contracts";
import {
    WsConstructor,
    createAcpClient,
    createHarness,
    type ProblemError,
} from "../test/harness.ts";

interface StoredFile {
    bytes: Buffer;
    mimetype: string;
    revision: WorkspaceFileRevision;
    rule: string;
    writable: boolean;
}

const problemError = (
    status: number,
    code: string,
    detail: string,
    extensions: Record<string, unknown> = {},
): ProblemError => {
    const err = new Error(detail) as ProblemError;
    err.problem = Problems.create("workspace:files", code, status, detail, extensions);
    return err;
};

describe("{§workspace-files} plurnk-acp workspace.files actions and HTTP file routes", { concurrency: true }, () => {
    test("{§workspace-files} {§acp-action-binding}: discover advertises all 5 workspace.files.* actions and _plurnk/action round-trips without a session", async () => {
        const h = await createHarness();
        try {
            const store = new Map<string, StoredFile>([
                [
                    "README.md",
                    {
                        bytes: Buffer.from("# Hello\n", "utf8"),
                        mimetype: "text/markdown",
                        revision: { hash: "rev1", fingerprint: "1:8:1" },
                        rule: "git:**",
                        writable: true,
                    },
                ],
            ]);

            const emptyDirs = new Set<string>();

            h.port.listWorkspaceFiles = async ({ workspaceId }) => {
                assert.equal(workspaceId, 1);
                const items: WorkspaceFileSummary[] = [...store.entries()].map(([path, entry]) => ({
                    path,
                    sizeBytes: entry.bytes.length,
                    mtimeMs: 1_700_000_000_000,
                    mimetype: entry.mimetype,
                    editable: entry.mimetype.startsWith("text/"),
                    writable: entry.writable,
                    rule: entry.rule,
                    revision: entry.revision,
                }));
                return {
                    projectRootKind: "project",
                    items,
                    ...(emptyDirs.size > 0 ? { directories: [...emptyDirs].toSorted() } : {}),
                    offset: 0,
                    total: items.length,
                };
            };
            h.port.readWorkspaceFile = async ({ path }) => {
                const found = store.get(path);
                if (!found) throw problemError(404, "entry-not-member", `'${path}' is not a member.`);
                return {
                    path,
                    mimetype: found.mimetype,
                    sizeBytes: found.bytes.length,
                    writable: found.writable,
                    revision: found.revision,
                    content: found.bytes.toString("utf8"),
                };
            };
            h.port.writeWorkspaceFile = async ({ path, content, directory, expectedRevision, createOnly }) => {
                if (directory === true) {
                    if (emptyDirs.has(path) && createOnly) {
                        throw problemError(412, "file-revision-conflict", "Folder already exists.");
                    }
                    const created = !emptyDirs.has(path);
                    emptyDirs.add(path);
                    return {
                        path,
                        created,
                        sizeBytes: 0,
                        mimetype: "inode/directory",
                        revision: { hash: null, fingerprint: "dir:0:1" },
                    };
                }
                const existing = store.get(path);
                if (existing && createOnly) {
                    throw problemError(412, "file-revision-conflict", "Already exists.", { currentRevision: existing.revision });
                }
                if (existing && expectedRevision && expectedRevision.hash !== existing.revision.hash) {
                    throw problemError(412, "file-revision-conflict", "Revision mismatch.", { currentRevision: existing.revision });
                }
                const bytes = Buffer.from(content, "utf8");
                const revision = { hash: `rev-${bytes.length}`, fingerprint: `1:${bytes.length}:2` };
                store.set(path, { bytes, mimetype: "text/markdown", revision, rule: existing?.rule ?? path, writable: true });
                return { path, created: !existing, sizeBytes: bytes.length, mimetype: "text/markdown", revision };
            };
            h.port.moveWorkspaceFile = async ({ from, to }) => {
                const existing = store.get(from);
                if (!existing) throw problemError(404, "entry-not-member", "Missing source.");
                store.delete(from);
                store.set(to, existing);
                return { from, to, sizeBytes: existing.bytes.length, mimetype: existing.mimetype, revision: existing.revision };
            };
            h.port.deleteWorkspaceFile = async ({ path }) => {
                const existing = store.get(path);
                if (!existing) throw problemError(404, "entry-not-member", "Missing file.");
                store.delete(path);
                return { path, reclaimedBytes: existing.bytes.length };
            };

            const stream = createWebSocketStream(h.wsUrl, { WebSocket: WsConstructor });
            await createAcpClient().connectWith(stream, async (ctx) => {
                const discovered = Validator.assertAcpDiscovery(
                    await ctx.request<AcpDiscovery>("_plurnk/action", { kind: "discover", params: {} }),
                );
                for (const name of [
                    "workspace.files.list",
                    "workspace.files.read",
                    "workspace.files.write",
                    "workspace.files.move",
                    "workspace.files.delete",
                ]) {
                    assert.ok(name in discovered.actions, `discover advertises ${name}`);
                    assert.equal(discovered.actions[name]?.scope, "workspace");
                }

                // All 5 workspace.files.* actions run directly with workspaceId and zero active sessions.
                const listed = Validator.assertWorkspaceFilesListResult(
                    await ctx.request("_plurnk/action", { kind: "workspace.files.list", workspaceId: 1, params: {} }),
                );
                assert.equal(listed.items.length, 1);
                assert.equal(listed.items[0]?.rule, "git:**");

                const read = Validator.assertWorkspaceFileReadResult(
                    await ctx.request("_plurnk/action", { kind: "workspace.files.read", workspaceId: 1, params: { path: "README.md" } }),
                );
                assert.equal(read.content, "# Hello\n");

                const written = Validator.assertWorkspaceFileWriteResult(
                    await ctx.request("_plurnk/action", {
                        kind: "workspace.files.write",
                        workspaceId: 1,
                        params: { path: "README.md", content: "# Updated\n", expectedRevision: read.revision },
                    }),
                );
                assert.equal(written.created, false);

                // Stale revision surfaces structured 412 Problem with currentRevision.
                await assert.rejects(
                    ctx.request("_plurnk/action", {
                        kind: "workspace.files.write",
                        workspaceId: 1,
                        params: { path: "README.md", content: "# Stale\n", expectedRevision: read.revision },
                    }),
                    (err: unknown) => {
                        const data = (err as { data?: Record<string, unknown> })?.data;
                        assert.equal(data?.status, 412);
                        assert.deepEqual(data?.currentRevision, written.revision);
                        return true;
                    },
                );

                const moved = Validator.assertWorkspaceFileMoveResult(
                    await ctx.request("_plurnk/action", {
                        kind: "workspace.files.move",
                        workspaceId: 1,
                        params: { from: "README.md", to: "DOCS.md", expectedRevision: written.revision },
                    }),
                );
                assert.equal(moved.to, "DOCS.md");

                // Create then delete.
                await ctx.request("_plurnk/action", {
                    kind: "workspace.files.write",
                    workspaceId: 1,
                    params: { path: "temp.md", content: "temp\n", createOnly: true },
                });
                const deleted = Validator.assertWorkspaceFileDeleteResult(
                    await ctx.request("_plurnk/action", {
                        kind: "workspace.files.delete",
                        workspaceId: 1,
                        params: { path: "temp.md" },
                    }),
                );
                assert.equal(deleted.path, "temp.md");
                assert.equal(deleted.reclaimedBytes, 5);

                // Create folder with directory:true (omitting content) and verify list.directories (#718).
                const createdFolder = Validator.assertWorkspaceFileWriteResult(
                    await ctx.request("_plurnk/action", {
                        kind: "workspace.files.write",
                        workspaceId: 1,
                        params: { path: "drafts/empty", directory: true, createOnly: true },
                    }),
                );
                assert.equal(createdFolder.mimetype, "inode/directory");
                assert.equal(createdFolder.sizeBytes, 0);
                const listedWithFolder = Validator.assertWorkspaceFilesListResult(
                    await ctx.request("_plurnk/action", { kind: "workspace.files.list", workspaceId: 1, params: {} }),
                );
                assert.deepEqual(listedWithFolder.directories, ["drafts/empty"]);
            });
        } finally {
            await h.close();
        }
    });

    test("{§workspace-files} {§acp-http-authorization}: GET/HEAD/PUT /acp/:workspaceId/files enforces active-MIME sandbox, ETags, CORS, and OIDC query-token boundary", async () => {
        const h = await createHarness({
            authMode: "oauth",
            env: { PLURNK_ACP_ALLOW_ORIGIN: "https://web.example" },
        });
        try {
            const files = new Map<string, StoredFile>([
                [
                    "docs/readme.md",
                    {
                        bytes: Buffer.from("# Doc\n", "utf8"),
                        mimetype: "text/markdown",
                        revision: { hash: "hash-md", fingerprint: "1:6:1" },
                        rule: "git:**",
                        writable: true,
                    },
                ],
                [
                    "assets/diagram.svg",
                    {
                        bytes: Buffer.from("<svg><script>alert(1)</script></svg>", "utf8"),
                        mimetype: "image/svg+xml",
                        revision: { hash: "hash-svg", fingerprint: "2:36:1" },
                        rule: "assets/diagram.svg",
                        writable: true,
                    },
                ],
                [
                    "pages/index.html",
                    {
                        bytes: Buffer.from("<h1>Hi</h1>", "utf8"),
                        mimetype: "text/html",
                        revision: { hash: "hash-html", fingerprint: "3:11:1" },
                        rule: "pages/index.html",
                        writable: true,
                    },
                ],
            ]);

            h.port.openWorkspaceFileDownload = async ({ path }) => {
                const found = files.get(path);
                if (!found) throw problemError(404, "entry-not-member", `No member '${path}'.`);
                return {
                    path,
                    sizeBytes: found.bytes.length,
                    mimetype: found.mimetype,
                    revision: found.revision,
                    openStream: () => Readable.from([found.bytes]),
                };
            };

            h.port.uploadWorkspaceFile = async ({ path, stream, expectedHash, createOnly }) => {
                const chunks: Buffer[] = [];
                for await (const chunk of stream) {
                    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
                }
                const bytes = Buffer.concat(chunks);
                if (bytes.length > 64) {
                    throw problemError(413, "file-upload-limit", "Upload exceeds limit.");
                }
                const existing = files.get(path);
                if (existing && createOnly) {
                    throw problemError(412, "file-revision-conflict", "Already exists.", { currentRevision: existing.revision });
                }
                if (expectedHash !== undefined && existing?.revision.hash !== expectedHash) {
                    throw problemError(412, "file-revision-conflict", "ETag mismatch.", { currentRevision: existing?.revision ?? null });
                }
                const revision = { hash: `up-${bytes.length}`, fingerprint: `9:${bytes.length}:1` };
                const mimetype = path.endsWith(".png") ? "image/png" : "application/octet-stream";
                files.set(path, {
                    bytes,
                    mimetype,
                    revision,
                    rule: existing?.rule ?? path,
                    writable: true,
                });
                return {
                    path,
                    created: !existing,
                    sizeBytes: bytes.length,
                    mimetype,
                    revision,
                };
            };

            const fileUrl = (path: string, extra = ""): string =>
                `${h.baseUrl}/1/files?path=${encodeURIComponent(path)}${extra}`;

            // 1. CORS preflight advertises PUT, If-Match, If-None-Match, and exposes ETag/X-Plurnk-Revision/Content-Disposition.
            const preflight = await fetch(fileUrl("docs/readme.md"), { method: "OPTIONS" });
            assert.equal(preflight.status, 204);
            assert.match(preflight.headers.get("access-control-allow-methods") ?? "", /\bPUT\b/u);
            assert.match(preflight.headers.get("access-control-allow-headers") ?? "", /if-match/i);
            assert.match(preflight.headers.get("access-control-allow-headers") ?? "", /if-none-match/i);
            assert.match(preflight.headers.get("access-control-expose-headers") ?? "", /x-plurnk-revision/i);

            // 2. GET accepts ?access_token= under OIDC (for browser <a download> links) and sets safe headers.
            const mdRes = await fetch(fileUrl("docs/readme.md", "&access_token=valid-token"));
            assert.equal(mdRes.status, 200);
            assert.equal(mdRes.headers.get("etag"), '"hash-md"');
            assert.equal(mdRes.headers.get("x-plurnk-revision"), "1:6:1");
            assert.equal(mdRes.headers.get("x-content-type-options"), "nosniff");
            assert.equal(mdRes.headers.get("cache-control"), "no-store");
            assert.equal(mdRes.headers.get("content-disposition"), null);
            assert.equal(mdRes.headers.get("content-security-policy"), null);
            assert.equal(await mdRes.text(), "# Doc\n");

            // HEAD returns metadata without body.
            const headRes = await fetch(fileUrl("docs/readme.md"), {
                method: "HEAD",
                headers: { authorization: "Bearer valid-token" },
            });
            assert.equal(headRes.status, 200);
            assert.equal(headRes.headers.get("etag"), '"hash-md"');
            assert.equal(await headRes.text(), "");

            // download=1 forces attachment + CSP sandbox.
            const dlRes = await fetch(fileUrl("docs/readme.md", "&download=1"), {
                headers: { authorization: "Bearer valid-token" },
            });
            assert.equal(dlRes.status, 200);
            assert.match(dlRes.headers.get("content-disposition") ?? "", /^attachment;/u);
            assert.equal(dlRes.headers.get("content-security-policy"), "sandbox");

            // Active MIME types (SVG, HTML) ALWAYS force attachment + CSP sandbox even without download=1.
            for (const activePath of ["assets/diagram.svg", "pages/index.html"]) {
                const res = await fetch(fileUrl(activePath), {
                    headers: { authorization: "Bearer valid-token" },
                });
                assert.equal(res.status, 200, activePath);
                assert.match(res.headers.get("content-disposition") ?? "", /^attachment;/u, activePath);
                assert.equal(res.headers.get("content-security-policy"), "sandbox", activePath);
                await res.arrayBuffer();
            }

            // 3. PUT refuses ?access_token= under OIDC (401) — Bearer header required for mutations.
            const queryPut = await fetch(fileUrl("new.bin", "&access_token=valid-token"), {
                method: "PUT",
                body: "nope",
            });
            assert.equal(queryPut.status, 401);

            // PUT create with If-None-Match: * returns 201 + ETag; duplicate returns 412.
            const createdPut = await fetch(fileUrl("uploads/sample.bin"), {
                method: "PUT",
                headers: {
                    authorization: "Bearer valid-token",
                    "content-type": "application/octet-stream",
                    "if-none-match": "*",
                },
                body: Buffer.from([1, 2, 3, 4]),
            });
            assert.equal(createdPut.status, 201);
            assert.equal(createdPut.headers.get("etag"), '"up-4"');
            const createdBody = Validator.assertWorkspaceFileWriteResult(await createdPut.json());
            assert.equal(createdBody.created, true);

            const dupPut = await fetch(fileUrl("uploads/sample.bin"), {
                method: "PUT",
                headers: {
                    authorization: "Bearer valid-token",
                    "if-none-match": "*",
                },
                body: Buffer.from([5, 6]),
            });
            assert.equal(dupPut.status, 412);

            // PUT update with matching If-Match returns 200; mismatched returns 412; oversized returns 413.
            const updatePut = await fetch(fileUrl("uploads/sample.bin"), {
                method: "PUT",
                headers: {
                    authorization: "Bearer valid-token",
                    "if-match": '"up-4"',
                },
                body: Buffer.from([1, 2, 3, 4, 5]),
            });
            assert.equal(updatePut.status, 200);
            assert.equal(updatePut.headers.get("etag"), '"up-5"');

            const stalePut = await fetch(fileUrl("uploads/sample.bin"), {
                method: "PUT",
                headers: {
                    authorization: "Bearer valid-token",
                    "if-match": '"up-4"',
                },
                body: Buffer.from([9]),
            });
            assert.equal(stalePut.status, 412);

            const bigPut = await fetch(fileUrl("uploads/huge.bin"), {
                method: "PUT",
                headers: { authorization: "Bearer valid-token" },
                body: Buffer.alloc(100, 7),
            });
            assert.equal(bigPut.status, 413);
        } finally {
            await h.close();
        }
    });

    test("{§credential-authority} {§workspace-files} {§acp-http-authorization}: files-only principal enforces allowlist, non-enumerable 404, policy reflection, and actor attribution", async () => {
        const h = await createHarness({
            authMode: "oauth",
            scopesSupported: ["openid", "acp", "files:read", "files:write"],
            extraWorkspaces: [
                {
                    id: 2,
                    name: "beta",
                    projectRoot: "/workspace/beta",
                    projectLabel: "beta",
                    createdAt: "2026-10-25T00:00:00.000Z",
                    archivedAt: null,
                },
                {
                    id: 3,
                    name: "headless",
                    projectRoot: null,
                    projectLabel: null,
                    createdAt: "2026-10-25T00:00:00.000Z",
                    archivedAt: null,
                },
            ],
        });
        try {
            const actorsSeen: Array<string | undefined> = [];
            h.port.listWorkspaceFiles = async ({ workspaceId }) => ({
                projectRootKind: "project",
                total: 1,
                offset: 0,
                items: [
                    {
                        path: `ws${workspaceId}.md`,
                        sizeBytes: 5,
                        mimetype: "text/markdown",
                        editable: true,
                        writable: true,
                        rule: "docs/**",
                        mtimeMs: 1_733_000_000_000,
                        revision: { hash: "h1", fingerprint: "1:5:1" },
                    },
                ],
            });
            h.port.readWorkspaceFile = async ({ workspaceId, path }) => ({
                path,
                mimetype: "text/markdown",
                sizeBytes: 5,
                writable: true,
                revision: { hash: "h1", fingerprint: "1:5:1" },
                content: `ws${workspaceId}\n`,
            });
            h.port.writeWorkspaceFile = async ({ path, actor }) => {
                actorsSeen.push(actor);
                return {
                    path,
                    created: false,
                    sizeBytes: 5,
                    mimetype: "text/markdown",
                    revision: { hash: "h2", fingerprint: "2:5:1" },
                };
            };
            h.port.openWorkspaceFileDownload = async ({ workspaceId, path }) => ({
                path,
                sizeBytes: 5,
                mimetype: "text/plain",
                revision: { hash: "h1", fingerprint: "1:5:1" },
                openStream: () => Readable.from([Buffer.from(`dl-${workspaceId}`)]),
            });
            h.port.uploadWorkspaceFile = async ({ path, actor }) => {
                actorsSeen.push(actor);
                return {
                    path,
                    created: false,
                    sizeBytes: 3,
                    mimetype: "text/plain",
                    revision: { hash: "h3", fingerprint: "3:3:1" },
                };
            };
            const liveReceived: Array<{ readonly kind: "binary" | "text"; readonly value: string; readonly actor?: string }> = [];
            h.port.openWorkspaceFileLiveSession = async ({ path, actor, authenticated, peer }) => {
                assert.equal(authenticated, true);
                actorsSeen.push(actor);
                peer.sendText(JSON.stringify({ type: "ready", epoch: "ep-1", path, actor: actor ?? null }));
                peer.sendBinary(new Uint8Array([0, 2, 1, 65]));
                return {
                    epoch: "ep-1",
                    path,
                    mimetype: "text/markdown",
                    revision: { hash: "h1", fingerprint: "1:5:1" },
                    actor: actor ?? null,
                    receiveBinary(frame) {
                        liveReceived.push({ kind: "binary", value: Buffer.from(frame).toString("hex"), ...(actor ? { actor } : {}) });
                    },
                    receiveText(frame) {
                        liveReceived.push({ kind: "text", value: frame, ...(actor ? { actor } : {}) });
                    },
                    async close() {},
                };
            };

            const connectWithToken = (token: string) =>
                createWebSocketStream(h.wsUrl, {
                    WebSocket: class extends (WsConstructor as unknown as new (url: string | URL, protocols?: string | string[]) => WebSocket) {
                        constructor(url: string | URL) {
                            super(url, ["acp", `bearer.${token}`]);
                        }
                    } as unknown as typeof WsConstructor,
                });

            // 1. Read-only ws1 principal: reduced initialize policy, scoped workspace.list, read allowed, write/non-file/session denied, ws2 non-enumerable 404.
            await createAcpClient().connectWith(connectWithToken("files-ro-ws1-token"), async (ctx) => {
                const init = await ctx.initialized;
                const meta = (init.response._meta as { plurnk?: { policy?: Record<string, unknown> } } | undefined)?.plurnk;
                assert.deepEqual(meta?.policy?.capabilities, { acp: false, files: "read" });
                assert.deepEqual(meta?.policy?.families, []);
                assert.deepEqual(init.response.capabilities, {});

                const listRes: unknown = await ctx.request("_plurnk/action", {
                    kind: "workspace.list",
                    params: {},
                });
                const workspaces = (listRes as { workspaces: Array<{ id: number; capabilities?: string[] }> }).workspaces;
                assert.deepEqual(
                    workspaces.map((w) => ({ id: w.id, capabilities: w.capabilities })),
                    [{ id: 1, capabilities: ["files:read"] }],
                );

                const readRes: unknown = await ctx.request("_plurnk/action", {
                    kind: "workspace.files.read",
                    params: { workspaceId: 1, path: "ws1.md" },
                });
                assert.equal((readRes as { content: string }).content, "ws1\n");

                await assert.rejects(
                    () =>
                        ctx.request("_plurnk/action", {
                            kind: "workspace.files.write",
                            params: { workspaceId: 1, path: "ws1.md", content: "x" },
                        }),
                    (err: unknown) => {
                        const problem = Problems.fromError(err);
                        assert.equal(problem?.status, 403);
                        assert.equal(problem?.code, "acp/insufficient-scope");
                        return true;
                    },
                );

                await assert.rejects(
                    () =>
                        ctx.request("_plurnk/action", {
                            kind: "workspace.files.read",
                            params: { workspaceId: 2, path: "ws2.md" },
                        }),
                    (err: unknown) => {
                        const problem = Problems.fromError(err);
                        assert.equal(problem?.status, 404);
                        assert.equal(problem?.code, "core/workspace-not-found");
                        return true;
                    },
                );

                await assert.rejects(
                    () => ctx.request("_plurnk/action", { kind: "workspace.create", params: { name: "x" } }),
                    (err: unknown) => Problems.fromError(err)?.status === 403,
                );
                await assert.rejects(
                    () => ctx.request(methods.agent.session.new, { cwd: "/workspace/alpha", mcpServers: [] }),
                    (err: unknown) => Problems.fromError(err)?.status === 403,
                );
                await assert.rejects(
                    () => ctx.request(methods.agent.auth.status, {}),
                    (err: unknown) => Problems.fromError(err)?.status === 403,
                );
            });

            // 2. HTTP /files, /entry, and /messages under files-ro and files-rw tokens.
            assert.equal(
                (await fetch(`${h.baseUrl}/1/files?path=ws1.md`, { headers: { authorization: "Bearer files-ro-ws1-token" } })).status,
                200,
            );
            assert.equal(
                (await fetch(`${h.baseUrl}/2/files?path=ws2.md`, { headers: { authorization: "Bearer files-ro-ws1-token" } })).status,
                404,
            );
            const roPut = await fetch(`${h.baseUrl}/1/files?path=ws1.md`, {
                method: "PUT",
                headers: { authorization: "Bearer files-ro-ws1-token" },
                body: "abc",
            });
            assert.equal(roPut.status, 403);
            assert.match(roPut.headers.get("www-authenticate") ?? "", /error="insufficient_scope", scope="files:write:1"/u);

            const rwPut = await fetch(`${h.baseUrl}/1/files?path=ws1.md`, {
                method: "PUT",
                headers: { authorization: "Bearer files-rw-ws1-token" },
                body: "abc",
            });
            assert.equal(rwPut.status, 200);

            assert.equal(
                (await fetch(`${h.baseUrl}/1/1/entry?target=log:///1/1/1`, { headers: { authorization: "Bearer files-rw-ws1-token" } })).status,
                403,
            );
            assert.equal(
                (await fetch(`${h.baseUrl}/1/1/messages`, { headers: { authorization: "Bearer files-rw-ws1-token" } })).status,
                403,
            );

            // 3. Read/write ws1 principal forwards actor on ACP write; acp-full receives byte-identical full policy.
            await createAcpClient().connectWith(connectWithToken("files-rw-ws1-token"), async (ctx) => {
                const init = await ctx.initialized;
                const meta = (init.response._meta as { plurnk?: { policy?: Record<string, unknown> } } | undefined)?.plurnk;
                assert.deepEqual(meta?.policy?.capabilities, { acp: false, files: "write" });
                await ctx.request("_plurnk/action", {
                    kind: "workspace.files.write",
                    params: { workspaceId: 1, path: "ws1.md", content: "hello" },
                });
            });
            assert.deepEqual(actorsSeen, ["editor", "editor"]);

            await createAcpClient().connectWith(connectWithToken("acp-full-token"), async (ctx) => {
                const init = await ctx.initialized;
                const meta = (init.response._meta as { plurnk?: { policy?: Record<string, unknown> } } | undefined)?.plurnk;
                assert.equal(Object.hasOwn(meta?.policy ?? {}, "capabilities"), false);
                assert.ok(init.response.capabilities?.session);
            });

            // 4. Live collaborative WebSocket (/acp/:workspaceId/files/live) capability & passive quiescence matrix.
            const expectWsUpgradeStatus = (targetPath: string, token: string): Promise<number> =>
                new Promise((resolve, reject) => {
                    const ws = new WebSocket(`${h.wsUrl}${targetPath}`, [`bearer.${token}`]);
                    ws.once("unexpected-response", (_req, res) => {
                        const code = res.statusCode ?? 0;
                        res.resume();
                        resolve(code);
                    });
                    ws.once("open", () => {
                        ws.close();
                        reject(new Error(`Expected upgrade refusal on ${targetPath}, but socket opened`));
                    });
                    ws.once("error", () => {
                        /* handled via unexpected-response */
                    });
                });

            assert.equal(await expectWsUpgradeStatus("/1/files/live?path=ws1.md", "files-ro-ws1-token"), 403);
            assert.equal(await expectWsUpgradeStatus("/2/files/live?path=ws2.md", "files-rw-ws1-token"), 404);
            assert.equal(await expectWsUpgradeStatus("/1/files/live", "files-rw-ws1-token"), 400);
            assert.equal(await expectWsUpgradeStatus("/1/files/live?path=ws1.md&extra=1", "files-rw-ws1-token"), 400);

            const inboundFrames: Array<{ readonly binary: boolean; readonly payload: string }> = [];
            await new Promise<void>((resolve, reject) => {
                const ws = new WebSocket(`${h.wsUrl}/1/files/live?path=ws1.md`, ["bearer.files-rw-ws1-token"]);
                ws.on("message", (data, isBinary) => {
                    const buf = Array.isArray(data)
                        ? Buffer.concat(data)
                        : data instanceof ArrayBuffer
                            ? Buffer.from(data)
                            : data;
                    inboundFrames.push({
                        binary: isBinary,
                        payload: isBinary ? buf.toString("hex") : buf.toString("utf8"),
                    });
                    if (inboundFrames.length === 2) {
                        try {
                            assert.deepEqual(h.acpModule.quiescence().blockers, []);
                            ws.send(new Uint8Array([1, 2, 3]), { binary: true });
                            ws.send(JSON.stringify({ type: "flush" }), { binary: false });
                            setTimeout(() => ws.close(), 20);
                        } catch (err) {
                            ws.close();
                            reject(err instanceof Error ? err : new Error(String(err)));
                        }
                    }
                });
                ws.once("close", () => resolve());
                ws.once("error", reject);
            });
            assert.equal(inboundFrames.length, 2);
            assert.deepEqual(JSON.parse(inboundFrames[0].payload), {
                type: "ready",
                epoch: "ep-1",
                path: "ws1.md",
                actor: "editor",
            });
            assert.equal(inboundFrames[1].binary, true);
            assert.equal(inboundFrames[1].payload, "00020141");
            assert.deepEqual(liveReceived, [
                { kind: "binary", value: "010203", actor: "editor" },
                { kind: "text", value: '{"type":"flush"}', actor: "editor" },
            ]);
        } finally {
            await h.close();
        }
    });
});
