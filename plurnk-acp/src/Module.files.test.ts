import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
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
    origin: "git" | "members" | "create";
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
    test("{§workspace-files} {§acp-action-binding}: discover advertises all 6 workspace.files.* actions and _plurnk/action round-trips without a session", async () => {
        const h = await createHarness();
        try {
            const store = new Map<string, StoredFile>([
                [
                    "README.md",
                    {
                        bytes: Buffer.from("# Hello\n", "utf8"),
                        mimetype: "text/markdown",
                        revision: { hash: "rev1", fingerprint: "1:8:1" },
                        origin: "git",
                        writable: true,
                    },
                ],
            ]);

            h.port.listWorkspaceFiles = async ({ workspaceId }) => {
                assert.equal(workspaceId, 1);
                const items: WorkspaceFileSummary[] = [...store.entries()].map(([path, entry]) => ({
                    path,
                    sizeBytes: entry.bytes.length,
                    mtimeMs: 1_700_000_000_000,
                    mimetype: entry.mimetype,
                    editable: entry.mimetype.startsWith("text/"),
                    writable: entry.writable,
                    origin: entry.origin,
                    revision: entry.revision,
                }));
                return { projectRootKind: "project", items, offset: 0, total: items.length };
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
            h.port.writeWorkspaceFile = async ({ path, content, expectedRevision, createOnly }) => {
                const existing = store.get(path);
                if (existing && createOnly) {
                    throw problemError(412, "file-revision-conflict", "Already exists.", { currentRevision: existing.revision });
                }
                if (existing && expectedRevision && expectedRevision.hash !== existing.revision.hash) {
                    throw problemError(412, "file-revision-conflict", "Revision mismatch.", { currentRevision: existing.revision });
                }
                const bytes = Buffer.from(content, "utf8");
                const revision = { hash: `rev-${bytes.length}`, fingerprint: `1:${bytes.length}:2` };
                store.set(path, { bytes, mimetype: "text/markdown", revision, origin: existing?.origin ?? "create", writable: true });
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
            h.port.untrackWorkspaceFile = async ({ path }) => {
                store.delete(path);
                return { path, mode: "excluded" };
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
                    "workspace.files.untrack",
                ]) {
                    assert.ok(name in discovered.actions, `discover advertises ${name}`);
                    assert.equal(discovered.actions[name]?.scope, "workspace");
                }

                // All 6 workspace.files.* actions run directly with workspaceId and zero active sessions.
                const listed = Validator.assertWorkspaceFilesListResult(
                    await ctx.request("_plurnk/action", { kind: "workspace.files.list", workspaceId: 1, params: {} }),
                );
                assert.equal(listed.items.length, 1);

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

                const untracked = Validator.assertWorkspaceFileUntrackResult(
                    await ctx.request("_plurnk/action", {
                        kind: "workspace.files.untrack",
                        workspaceId: 1,
                        params: { path: "DOCS.md" },
                    }),
                );
                assert.equal(untracked.mode, "excluded");

                // Re-create then delete.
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
                        origin: "git",
                        writable: true,
                    },
                ],
                [
                    "assets/diagram.svg",
                    {
                        bytes: Buffer.from("<svg><script>alert(1)</script></svg>", "utf8"),
                        mimetype: "image/svg+xml",
                        revision: { hash: "hash-svg", fingerprint: "2:36:1" },
                        origin: "create",
                        writable: true,
                    },
                ],
                [
                    "pages/index.html",
                    {
                        bytes: Buffer.from("<h1>Hi</h1>", "utf8"),
                        mimetype: "text/html",
                        revision: { hash: "hash-html", fingerprint: "3:11:1" },
                        origin: "create",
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

            h.port.uploadWorkspaceFile = async ({ path, stream, contentType, expectedHash, createOnly }) => {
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
                files.set(path, {
                    bytes,
                    mimetype: contentType ?? "application/octet-stream",
                    revision,
                    origin: existing?.origin ?? "create",
                    writable: true,
                });
                return {
                    path,
                    created: !existing,
                    sizeBytes: bytes.length,
                    mimetype: contentType ?? "application/octet-stream",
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
});
