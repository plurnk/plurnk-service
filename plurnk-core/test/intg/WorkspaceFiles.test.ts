import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { access, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { promisify } from "node:util";
import {
    Problems,
    Validator,
    type ProblemDetails,
    type WorkspaceFileChangedNotification,
} from "@plurnk/plurnk-contracts";
import { ConfigurationError } from "@plurnk/plurnk-meta";
import { Mock } from "@plurnk/plurnk-providers";
import type { Db } from "../../src/sql/Db.ts";
import { hermeticGitEnv } from "../../src/config/git-env.ts";
import HostPaths from "../../src/config/HostPaths.ts";
import LoopLifecycle from "../../src/session/LoopLifecycle.ts";
import Daemon from "../../src/server/Daemon.ts";
import WorkspaceFiles from "../../src/server/WorkspaceFiles.ts";
import { serverProposals } from "./_approval.ts";
import { insertSession, insertWorkspace, openMigrated, rootWorkspace } from "./_db.ts";
import { makeMockResponse, mcpMockTurn } from "./_mock.ts";
import { waitForDb } from "./_rpc.ts";

const execFileP = promisify(execFile);

const exists = async (path: string): Promise<boolean> => {
    try {
        await access(path);
        return true;
    } catch {
        return false;
    }
};

const problemOf = async (attempt: Promise<unknown>): Promise<ProblemDetails> => {
    try {
        await attempt;
    } catch (cause) {
        const problem = Problems.fromError(cause);
        if (problem !== null) return problem;
        throw cause;
    }
    assert.fail("expected operation to fail with a Problem");
};

const withEnv = async (overrides: Readonly<Record<string, string | undefined>>, run: () => Promise<void>): Promise<void> => {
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

const collectStream = async (stream: Readable): Promise<Buffer> => {
    const chunks: Buffer[] = [];
    for await (const chunk of stream) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array));
    }
    return Buffer.concat(chunks);
};

const initGitRepo = async (root: string, files: Readonly<Record<string, string>>): Promise<void> => {
    const git = (args: string[]) => execFileP("git", args, { cwd: root, env: hermeticGitEnv() });
    await git(["init", "-q"]);
    for (const [rel, body] of Object.entries(files)) {
        const full = join(root, rel);
        await mkdir(join(full, ".."), { recursive: true });
        await writeFile(full, body, "utf8");
    }
    await git(["add", ...Object.keys(files)]);
    await git([
        "-c", "user.name=t",
        "-c", "user.email=t@t",
        "-c", "commit.gpgsign=false",
        "-c", "core.hooksPath=/dev/null",
        "commit", "-q", "--no-verify", "-m", "chore: seed",
    ]);
};

const withWorkspaceDaemon = async (
    options: {
        readonly provider?: Mock | null;
        readonly env?: Readonly<Record<string, string | undefined>>;
    },
    run: (ctx: {
        readonly daemon: Daemon;
        readonly db: Db;
        readonly sandbox: string;
        readonly fileEvents: WorkspaceFileChangedNotification[];
    }) => Promise<void>,
): Promise<void> => {
    const sandbox = await mkdtemp(join(tmpdir(), "plurnk-ws-files-"));
    const stateDir = join(sandbox, "state");
    const cacheDir = join(sandbox, "cache");
    const configDir = join(sandbox, "config");
    const dataDir = join(sandbox, "data");
    await Promise.all([
        mkdir(stateDir, { recursive: true }),
        mkdir(cacheDir, { recursive: true }),
        mkdir(configDir, { recursive: true }),
        mkdir(dataDir, { recursive: true }),
    ]);
    const dbPath = join(stateDir, "plurnk.db");
    await withEnv({
        PLURNK_SERVICE_STORAGE_QUOTA_BYTES: "-1",
        PLURNK_SERVICE_WORKSPACE_QUOTA_BYTES: "-1",
        PLURNK_SERVICE_STORAGE_QUOTA_SCOPE: "all",
        PLURNK_SERVICE_STORAGE_HEADROOM_BYTES: "0",
        ...options.env,
    }, async () => {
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
        const daemon = new Daemon({
            db,
            provider: options.provider ?? null,
            dbPath,
            hostPaths,
        });
        const fileEvents: WorkspaceFileChangedNotification[] = [];
        const unsubscribe = daemon.subscribeToEvents((_ws, event, payload) => {
            if (event === "xyz.plurnk.workspace.file-changed") {
                fileEvents.push(payload as WorkspaceFileChangedNotification);
            }
        });
        await daemon.start();
        try {
            await run({ daemon, db, sandbox, fileEvents });
        } finally {
            unsubscribe();
            await daemon.stop();
            await db.close();
            await rm(sandbox, { recursive: true, force: true });
        }
    });
};

test("{§workspace-files} validateConfiguration enforces upload, edit, and live-room timer bounds", () => {
    const baseEnv = {
        PLURNK_SERVICE_FILE_UPLOAD_MAX_BYTES: "1024",
        PLURNK_SERVICE_FILE_EDIT_MAX_BYTES: "512",
        PLURNK_SERVICE_FILE_ROOM_FLUSH_MS: "1500",
        PLURNK_SERVICE_FILE_ROOM_IDLE_MS: "300000",
    };
    const valid = WorkspaceFiles.validateConfiguration(baseEnv);
    assert.deepEqual(valid, {
        uploadMaxBytes: 1024,
        editMaxBytes: 512,
        roomFlushMs: 1500,
        roomIdleMs: 300000,
    });

    const unbounded = WorkspaceFiles.validateConfiguration({
        PLURNK_SERVICE_FILE_UPLOAD_MAX_BYTES: "-1",
        PLURNK_SERVICE_FILE_EDIT_MAX_BYTES: "-1",
        PLURNK_SERVICE_FILE_ROOM_FLUSH_MS: "0",
        PLURNK_SERVICE_FILE_ROOM_IDLE_MS: "-1",
    });
    assert.deepEqual(unbounded, {
        uploadMaxBytes: -1,
        editMaxBytes: -1,
        roomFlushMs: 0,
        roomIdleMs: -1,
    });

    for (const key of [
        "PLURNK_SERVICE_FILE_UPLOAD_MAX_BYTES",
        "PLURNK_SERVICE_FILE_EDIT_MAX_BYTES",
        "PLURNK_SERVICE_FILE_ROOM_IDLE_MS",
    ] as const) {
        for (const bad of ["0", "-2", "not-a-number"]) {
            assert.throws(
                () => WorkspaceFiles.validateConfiguration({
                    ...baseEnv,
                    [key]: bad,
                }),
                (err: unknown) => err instanceof ConfigurationError && err.key === key,
                `expected ConfigurationError for ${key}=${bad}`,
            );
        }
    }
    for (const bad of ["-1", "not-a-number"]) {
        assert.throws(
            () => WorkspaceFiles.validateConfiguration({
                ...baseEnv,
                PLURNK_SERVICE_FILE_ROOM_FLUSH_MS: bad,
            }),
            (err: unknown) => err instanceof ConfigurationError && err.key === "PLURNK_SERVICE_FILE_ROOM_FLUSH_MS",
            `expected ConfigurationError for PLURNK_SERVICE_FILE_ROOM_FLUSH_MS=${bad}`,
        );
    }
});

test("{§workspace-files} headless workspace returns projectRootKind=headless and refuses file mutations with 400", async () => {
    await withWorkspaceDaemon({}, async ({ daemon, db }) => {
        const workspaceId = await insertWorkspace(db, "headless-ws");
        const listed = await daemon.listWorkspaceFiles({ workspaceId });
        Validator.assertWorkspaceFilesListResult(listed);
        assert.equal(listed.projectRootKind, "headless");
        assert.deepEqual(listed.items, []);
        assert.equal(listed.total, 0);

        for (const attempt of [
            daemon.readWorkspaceFile({ workspaceId, path: "README.md" }),
            daemon.writeWorkspaceFile({ workspaceId, path: "notes.md", content: "hello\n" }),
            daemon.moveWorkspaceFile({ workspaceId, from: "a.md", to: "b.md" }),
            daemon.deleteWorkspaceFile({ workspaceId, path: "a.md" }),
            daemon.openWorkspaceFileDownload({ workspaceId, path: "a.md" }),
            daemon.uploadWorkspaceFile({ workspaceId, path: "a.bin", stream: Readable.from([Buffer.from("hi")]) }),
        ]) {
            const problem = await problemOf(attempt);
            assert.equal(problem.status, 400);
            assert.match(problem.type, /project-root-required$/u);
        }
    });
});

test("{§workspace-files} rooted Git and non-Git lifecycle: list with governing rule attribution, read, optimistic write, move, membership rules curation, upload, download, and confinement", async () => {
    await withWorkspaceDaemon({
        env: {
            PLURNK_SERVICE_FILE_EDIT_MAX_BYTES: "4096",
            PLURNK_SERVICE_FILE_UPLOAD_MAX_BYTES: "8192",
        },
    }, async ({ daemon, db, sandbox, fileEvents }) => {
        const projectRoot = join(sandbox, "repo");
        const outsideFile = join(sandbox, "secret.txt");
        await mkdir(projectRoot, { recursive: true });
        await writeFile(outsideFile, "outside secret\n", "utf8");
        await initGitRepo(projectRoot, {
            "README.md": "# Bylaws\nSection 1\n",
            "docs/guide.md": "# Guide\n",
            "docs/report[1].md": "bracket filename\n",
        });
        await writeFile(join(projectRoot, "untracked.md"), "not a member\n", "utf8");
        await writeFile(join(projectRoot, "AGENTS.local.md"), "# Local rules\n", "utf8");
        await symlink(outsideFile, join(projectRoot, "escape.txt"));

        const workspaceId = await insertWorkspace(db, "collab-repo");
        await rootWorkspace(db, workspaceId, projectRoot);

        // 1. List with filtering, prefix, pagination, and governing rule attribution.
        const all = await daemon.listWorkspaceFiles({ workspaceId });
        assert.equal(all.projectRootKind, "project");
        assert.deepEqual(
            all.items.map((i) => `${i.path}:${i.rule}`),
            [
                "AGENTS.local.md:**/AGENTS.local.md",
                "README.md:git:**",
                "docs/guide.md:git:**",
                "docs/report[1].md:git:**",
            ],
        );
        assert.equal(all.items[0]?.editable, true);
        assert.equal(all.items[0]?.writable, true);

        const docsOnly = await daemon.listWorkspaceFiles({ workspaceId, prefix: "docs/" });
        assert.deepEqual(docsOnly.items.map((i) => i.path), ["docs/guide.md", "docs/report[1].md"]);

        const paged1 = await daemon.listWorkspaceFiles({ workspaceId, limit: 2, offset: 0 });
        assert.equal(paged1.items.length, 2);
        assert.equal(paged1.nextOffset, 2);
        const paged2 = await daemon.listWorkspaceFiles({ workspaceId, limit: 2, offset: paged1.nextOffset });
        assert.equal(paged2.items.length, 2);
        assert.equal(paged2.nextOffset, undefined);

        // Vanished Git-tracked member on disk does not corrupt total or nextOffset pagination invariants!
        await rm(join(projectRoot, "docs/guide.md"));
        const pagedWithVanished = await daemon.listWorkspaceFiles({ workspaceId, limit: 1, offset: 0 });
        Validator.assertWorkspaceFilesListResult(pagedWithVanished);
        assert.equal(pagedWithVanished.total, 3);
        assert.equal(pagedWithVanished.items.length, 1);
        assert.equal(pagedWithVanished.nextOffset, 1);
        await writeFile(join(projectRoot, "docs/guide.md"), "# Guide\n", "utf8");

        const queried = await daemon.listWorkspaceFiles({ workspaceId, query: "GUIDE" });
        assert.deepEqual(queried.items.map((i) => i.path), ["docs/guide.md"]);

        // 2. Read UTF-8 member returns WorkspaceFileRevision without leaking host canonical path.
        const readme = await daemon.readWorkspaceFile({ workspaceId, path: "README.md" });
        assert.equal(readme.content, "# Bylaws\nSection 1\n");
        assert.equal(readme.writable, true);
        assert.ok(readme.revision.hash !== null);
        assert.equal("canonical" in readme.revision, false);

        // Non-member read returns 404; symlink escape returns 403; confined mode blocks ../ mounts with 403.
        assert.equal((await problemOf(daemon.readWorkspaceFile({ workspaceId, path: "untracked.md" }))).status, 404);
        assert.equal((await problemOf(daemon.readWorkspaceFile({ workspaceId, path: "escape.txt" }))).status, 403);
        assert.equal((await problemOf(daemon.readWorkspaceFile({ workspaceId, path: "../secret.txt" }))).status, 404);
        await withEnv({ PLURNK_SERVICE_PROJECT_ROOT_BASE: sandbox }, async () => {
            assert.equal((await problemOf(daemon.readWorkspaceFile({ workspaceId, path: "../secret.txt" }))).status, 403);
        });

        // 3. Optimistic write: update with matching revision, 412 with currentRevision on stale revision.
        const updated = await daemon.writeWorkspaceFile({
            workspaceId,
            path: "README.md",
            content: "# Bylaws\nSection 1 (revised)\n",
            expectedRevision: readme.revision,
        });
        assert.equal(updated.created, false);
        assert.notEqual(updated.revision.hash, readme.revision.hash);

        const staleProblem = await problemOf(daemon.writeWorkspaceFile({
            workspaceId,
            path: "README.md",
            content: "# Bylaws\nStale attempt\n",
            expectedRevision: readme.revision,
        }));
        assert.equal(staleProblem.status, 412);
        assert.match(staleProblem.type, /file-revision-conflict$/u);
        assert.deepEqual(staleProblem.currentRevision, updated.revision);

        // 4. Create new file (auto-membership creation record) + createOnly conflict + nonmember refusal.
        const created = await daemon.writeWorkspaceFile({
            workspaceId,
            path: "docs/bylaws.md",
            content: "# Draft Bylaws\n",
            createOnly: true,
        });
        assert.equal(created.created, true);
        const dupProblem = await problemOf(daemon.writeWorkspaceFile({
            workspaceId,
            path: "docs/bylaws.md",
            content: "duplicate\n",
            createOnly: true,
        }));
        assert.equal(dupProblem.status, 412);
        assert.deepEqual(dupProblem.currentRevision, created.revision);

        const nonMemberWrite = await problemOf(daemon.writeWorkspaceFile({
            workspaceId,
            path: "untracked.md",
            content: "overwrite nonmember\n",
        }));
        assert.equal(nonMemberWrite.status, 403);
        assert.match(nonMemberWrite.type, /path-occupied-by-nonmember$/u);

        // Over inline edit limit returns 413.
        const tooLargeEdit = await problemOf(daemon.writeWorkspaceFile({
            workspaceId,
            path: "docs/huge.txt",
            content: "x".repeat(5000),
        }));
        assert.equal(tooLargeEdit.status, 413);

        // 5. Move/rename preserves content, rejects existing destination (409) and stale revision (412).
        const staleMove = await problemOf(daemon.moveWorkspaceFile({
            workspaceId,
            from: "docs/bylaws.md",
            to: "docs/bylaws-v2.md",
            expectedRevision: readme.revision,
        }));
        assert.equal(staleMove.status, 412);

        const conflictMove = await problemOf(daemon.moveWorkspaceFile({
            workspaceId,
            from: "docs/bylaws.md",
            to: "docs/guide.md",
            expectedRevision: created.revision,
        }));
        assert.equal(conflictMove.status, 409);

        const moved = await daemon.moveWorkspaceFile({
            workspaceId,
            from: "docs/bylaws.md",
            to: "docs/bylaws-v2.md",
            expectedRevision: created.revision,
        });
        assert.equal(moved.from, "docs/bylaws.md");
        assert.equal(moved.to, "docs/bylaws-v2.md");
        assert.equal(await exists(join(projectRoot, "docs/bylaws.md")), false);
        assert.equal(await readFile(join(projectRoot, "docs/bylaws-v2.md"), "utf8"), "# Draft Bylaws\n");

        // 6. Upload binary PNG (with If-None-Match / If-Match), download raw bytes, and verify 415 on text read/write.
        const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
        const uploaded = await daemon.uploadWorkspaceFile({
            workspaceId,
            path: "assets/logo.png",
            stream: Readable.from([pngBytes.subarray(0, 6), pngBytes.subarray(6)]),
            createOnly: true,
        });
        assert.equal(uploaded.created, true);
        assert.equal(uploaded.sizeBytes, pngBytes.length);

        const downloaded = await daemon.openWorkspaceFileDownload({ workspaceId, path: "assets/logo.png" });
        assert.deepEqual(await collectStream(downloaded.openStream()), pngBytes);
        assert.equal(downloaded.revision.hash, uploaded.revision.hash);

        assert.equal((await problemOf(daemon.readWorkspaceFile({ workspaceId, path: "assets/logo.png" }))).status, 415);
        assert.equal((await problemOf(daemon.writeWorkspaceFile({ workspaceId, path: "assets/logo.png", content: "text" }))).status, 415);

        // NUL-byte sniffing rejects binary content disguised as .txt.
        await daemon.uploadWorkspaceFile({
            workspaceId,
            path: "assets/nul.txt",
            stream: Readable.from([Buffer.from("abc\0def")]),
            createOnly: true,
        });
        assert.equal((await problemOf(daemon.readWorkspaceFile({ workspaceId, path: "assets/nul.txt" }))).status, 415);

        // Upload If-Match mismatch -> 412; upload exceeding PLURNK_SERVICE_FILE_UPLOAD_MAX_BYTES -> 413.
        const badUploadMatch = await problemOf(daemon.uploadWorkspaceFile({
            workspaceId,
            path: "assets/logo.png",
            stream: Readable.from([pngBytes]),
            expectedHash: "deadbeef",
        }));
        assert.equal(badUploadMatch.status, 412);

        const oversizedUpload = await problemOf(daemon.uploadWorkspaceFile({
            workspaceId,
            path: "assets/oversize.bin",
            stream: Readable.from([Buffer.alloc(4096, 1), Buffer.alloc(4097, 2)]),
        }));
        assert.equal(oversizedUpload.status, 413);

        // 7. Created files project as visible workspace rules in workspace.members.list and can be removed/excluded via workspace.members.* without modifying disk.
        const beforeMembers = await daemon.invokeModuleAction(
            "workspace.members.list",
            {},
            { scope: "workspace", workspaceId },
        ) as { definitions: Array<{ alias: string; origin: string; state: string }> };
        assert.ok(
            beforeMembers.definitions.some((d) => d.alias === "docs/bylaws-v2.md" && d.origin === "workspace"),
            "created file projects as a first-class workspace members rule",
        );
        const beforeFiles = await daemon.listWorkspaceFiles({ workspaceId });
        assert.equal(
            beforeFiles.items.find((i) => i.path === "docs/bylaws-v2.md")?.rule,
            "docs/bylaws-v2.md",
        );

        await daemon.invokeModuleAction(
            "workspace.members.remove",
            { file: "docs/bylaws-v2.md" },
            { scope: "workspace", workspaceId },
        );
        assert.equal(await exists(join(projectRoot, "docs/bylaws-v2.md")), true, "removing created rule preserves disk file");

        await daemon.invokeModuleAction(
            "workspace.members.add",
            { files: ["!docs/report\\[1\\].md"] },
            { scope: "workspace", workspaceId },
        );
        assert.equal(await exists(join(projectRoot, "docs/report[1].md")), true, "excluding Git-tracked file preserves disk file");

        const afterRules = await daemon.listWorkspaceFiles({ workspaceId });
        assert.equal(afterRules.items.some((i) => i.path === "docs/bylaws-v2.md"), false);
        assert.equal(afterRules.items.some((i) => i.path === "docs/report[1].md"), false);
        assert.equal(fileEvents.some((e) => (e.event as string) === "untrack"), false);
    });
});

test("{§workspace-files} {§storage-quota} delete and shrinking writes stay admitted over quota while growing writes fail 507", async () => {
    await withWorkspaceDaemon({
        env: {
            PLURNK_SERVICE_STORAGE_QUOTA_BYTES: "-1",
            PLURNK_SERVICE_WORKSPACE_QUOTA_BYTES: "-1",
        },
    }, async ({ daemon, db, sandbox }) => {
        const projectRoot = join(sandbox, "quota-proj");
        await mkdir(projectRoot, { recursive: true });

        const workspaceId = await insertWorkspace(db, "quota-ws");
        await rootWorkspace(db, workspaceId, projectRoot);

        // Warm workspace derivations once so built-in workspace entries are in the baseline measurement.
        await daemon.writeWorkspaceFile({ workspaceId, path: "seed.txt", content: "x\n", createOnly: true });
        await daemon.invokeModuleAction("workspace.members.add", { files: ["seed.txt"] }, { scope: "workspace", workspaceId });
        const baselineStatus = await daemon.storageStatus({ workspaceId, refresh: true });
        const baselineBytes = baselineStatus.workspace?.totalBytes ?? 0;
        const tightQuota = baselineBytes + 32_768;

        await writeFile(join(projectRoot, "big.txt"), "A".repeat(131_072), "utf8");
        await daemon.invokeModuleAction("workspace.members.add", { files: ["big.txt"] }, { scope: "workspace", workspaceId });

        await withEnv({ PLURNK_SERVICE_WORKSPACE_QUOTA_BYTES: String(tightQuota) }, async () => {
            // Refresh accounting so workspace usage reflects big.txt.
            await daemon.storageStatus({ workspaceId, refresh: true });

            // Growing write and upload are refused with 507 while over quota.
            const blockedWrite = await problemOf(daemon.writeWorkspaceFile({
                workspaceId,
                path: "new.txt",
                content: "blocked by quota\n",
            }));
            assert.equal(blockedWrite.status, 507);

            const blockedUpload = await problemOf(daemon.uploadWorkspaceFile({
                workspaceId,
                path: "up.bin",
                stream: Readable.from([Buffer.from("blocked")]),
            }));
            assert.equal(blockedUpload.status, 507);

            // Shrinking an existing file via write AND via streaming upload stays admitted while over quota.
            const current = await daemon.readWorkspaceFile({ workspaceId, path: "big.txt" });
            const shrunk = await daemon.writeWorkspaceFile({
                workspaceId,
                path: "big.txt",
                content: "B".repeat(80_000),
                expectedRevision: current.revision,
            });
            assert.equal(shrunk.sizeBytes, 80_000);

            const shrunkUpload = await daemon.uploadWorkspaceFile({
                workspaceId,
                path: "big.txt",
                stream: Readable.from([Buffer.alloc(50_000, 0x43)]),
                expectedHash: shrunk.revision.hash ?? undefined,
            });
            assert.equal(shrunkUpload.sizeBytes, 50_000);

            // Growing an existing file via upload while over quota still fails 507.
            const growingUpload = await problemOf(daemon.uploadWorkspaceFile({
                workspaceId,
                path: "big.txt",
                stream: Readable.from([Buffer.alloc(90_000, 0x44)]),
                expectedHash: shrunkUpload.revision.hash ?? undefined,
            }));
            assert.equal(growingUpload.status, 507);

            // Delete is unconditionally 507-exempt and reclaims quota so subsequent writes succeed.
            const deleted = await daemon.deleteWorkspaceFile({
                workspaceId,
                path: "big.txt",
                expectedRevision: shrunkUpload.revision,
            });
            assert.ok(deleted.reclaimedBytes >= 50_000);
            assert.equal(await exists(join(projectRoot, "big.txt")), false);

            const admitted = await daemon.writeWorkspaceFile({
                workspaceId,
                path: "small.txt",
                content: "fits now\n",
                createOnly: true,
            });
            assert.equal(admitted.created, true);
        });
    });
});

test("{§workspace-files} xyz.plurnk.workspace.file-changed fires for client, model (edit/kill/storage), and external sources", async (t) => {
    serverProposals(t, "accept");
    const provider = new Mock({
        contextWindow: 100_000,
        responses: [
            mcpMockTurn([
                'await plurnk.read({"path":"doc.md"});',
                'await plurnk.edit({"path":"doc.md","range":"1,-1","content":"Model revised line\\n"});',
            ].join("\n")),
            makeMockResponse('await plurnk.done({"text":"Updated doc.md."});'),
        ],
    });

    await withWorkspaceDaemon({ provider }, async ({ daemon, db, sandbox, fileEvents }) => {
        const projectRoot = join(sandbox, "events-proj");
        await mkdir(projectRoot, { recursive: true });
        await initGitRepo(projectRoot, { "doc.md": "Initial line\n" });

        const workspaceId = await insertWorkspace(db, "events-ws");
        await rootWorkspace(db, workspaceId, projectRoot);
        const sessionId = await insertSession(db, workspaceId, null, "collab", "model");

        // Warm membership so initial indexing completes before capturing events.
        await daemon.listWorkspaceFiles({ workspaceId });
        fileEvents.length = 0;

        // 1. Model edit emits source="model", event="write".
        const loop = await daemon.runLoop({ workspaceId, sessionId, prompt: "Update doc.md", maxTurns: 3 });
        const lifecycle = new LoopLifecycle(db);
        await waitForDb(() => lifecycle.status(loop.loopId), (status) => status !== null && status >= 200);
        assert.ok(
            fileEvents.some((e) => e.source === "model" && e.event === "write" && e.paths.includes("doc.md")),
            `expected model write event, got ${JSON.stringify(fileEvents)}`,
        );

        // 2. External out-of-band filesystem write emits source="external", event="write" on refresh.
        fileEvents.length = 0;
        await writeFile(join(projectRoot, "doc.md"), "External editor edit\n", "utf8");
        await daemon.listWorkspaceFiles({ workspaceId });
        assert.ok(
            fileEvents.some((e) => e.source === "external" && e.event === "write" && e.paths.includes("doc.md")),
            `expected external write event, got ${JSON.stringify(fileEvents)}`,
        );

        // 3. Client write and delete emit source="client".
        fileEvents.length = 0;
        const read = await daemon.readWorkspaceFile({ workspaceId, path: "doc.md" });
        const written = await daemon.writeWorkspaceFile({
            workspaceId,
            path: "doc.md",
            content: "Client edit\n",
            expectedRevision: read.revision,
        });
        await daemon.deleteWorkspaceFile({ workspaceId, path: "doc.md", expectedRevision: written.revision });
        assert.deepEqual(
            fileEvents.map((e) => `${e.source}:${e.event}:${e.paths.join(",")}`),
            ["client:write:doc.md", "client:delete:doc.md"],
        );
    });
});

test("{§workspace-files} directory creation (directory:true) and empty-folder discovery without placeholder files (#718)", async () => {
    await withWorkspaceDaemon({}, async ({ daemon, db, sandbox, fileEvents }) => {
        const projectRoot = join(sandbox, "dir-repo");
        await mkdir(projectRoot, { recursive: true });
        await initGitRepo(projectRoot, {
            ".gitignore": "ignored-dir/\n",
            "README.md": "# Repo\n",
            "docs/guide.md": "# Guide\n",
        });

        const workspaceId = await insertWorkspace(db, "dir-ws");
        await rootWorkspace(db, workspaceId, projectRoot);
        await daemon.invokeModuleAction(
            "workspace.members.add",
            { files: ["!excluded-dir/**"] },
            { scope: "workspace", workspaceId },
        );

        fileEvents.length = 0;

        // 1. Create nested empty folders via writeWorkspaceFile({ directory: true, createOnly: true }) — no .gitkeep created.
        const createdDir = await daemon.writeWorkspaceFile({
            workspaceId,
            path: "docs/drafts/2026",
            content: "",
            directory: true,
            createOnly: true,
        });
        Validator.assertWorkspaceFileWriteResult(createdDir);
        assert.equal(createdDir.path, "docs/drafts/2026");
        assert.equal(createdDir.created, true);
        assert.equal(createdDir.sizeBytes, 0);
        assert.equal(createdDir.mimetype, "inode/directory");
        assert.equal(createdDir.revision.hash, null);
        assert.equal(await exists(join(projectRoot, "docs/drafts/2026")), true);
        assert.equal(await exists(join(projectRoot, "docs/drafts/2026/.gitkeep")), false);
        assert.ok(fileEvents.some((e) => e.source === "client" && e.event === "write" && e.paths.includes("docs/drafts/2026")));

        await daemon.writeWorkspaceFile({
            workspaceId,
            path: "empty-top",
            content: "",
            directory: true,
            createOnly: true,
        });

        // Ignored and excluded directories on disk must NEVER surface in list.directories.
        await mkdir(join(projectRoot, "ignored-dir"), { recursive: true });
        await mkdir(join(projectRoot, "excluded-dir"), { recursive: true });

        // 2. listWorkspaceFiles projects empty directories on offset=0, respects prefix, and hides directories once populated.
        const listedAll = await daemon.listWorkspaceFiles({ workspaceId });
        Validator.assertWorkspaceFilesListResult(listedAll);
        assert.deepEqual(listedAll.directories, ["docs/drafts", "docs/drafts/2026", "empty-top"]);

        const listedDocs = await daemon.listWorkspaceFiles({ workspaceId, prefix: "docs/" });
        Validator.assertWorkspaceFilesListResult(listedDocs);
        assert.deepEqual(listedDocs.directories, ["docs/drafts", "docs/drafts/2026"]);

        const pagedOffset1 = await daemon.listWorkspaceFiles({ workspaceId, limit: 1, offset: 1 });
        Validator.assertWorkspaceFilesListResult(pagedOffset1);
        assert.equal(pagedOffset1.directories, undefined);

        // 3. Conflict and policy boundaries: createOnly->412, idempotent without createOnly, file collision->409, .git/outside/ignored/excluded->403.
        const dupDir = await problemOf(daemon.writeWorkspaceFile({
            workspaceId,
            path: "empty-top",
            content: "",
            directory: true,
            createOnly: true,
        }));
        assert.equal(dupDir.status, 412);

        const idempotentDir = await daemon.writeWorkspaceFile({
            workspaceId,
            path: "empty-top",
            content: "",
            directory: true,
        });
        assert.equal(idempotentDir.created, false);

        const fileCollision = await problemOf(daemon.writeWorkspaceFile({
            workspaceId,
            path: "README.md",
            content: "",
            directory: true,
        }));
        assert.equal(fileCollision.status, 409);
        assert.match(fileCollision.type, /path-occupied-by-file$/u);

        const gitDir = await problemOf(daemon.writeWorkspaceFile({
            workspaceId,
            path: ".git/custom-sub",
            content: "",
            directory: true,
        }));
        assert.equal(gitDir.status, 403);
        assert.match(gitDir.type, /git-metadata-forbidden$/u);

        const outsideDir = await problemOf(daemon.writeWorkspaceFile({
            workspaceId,
            path: "../escape-folder",
            content: "",
            directory: true,
        }));
        assert.equal(outsideDir.status, 403);
        assert.match(outsideDir.type, /path-outside-workspace$/u);

        const ignoredRefused = await problemOf(daemon.writeWorkspaceFile({
            workspaceId,
            path: "ignored-dir/sub",
            content: "",
            directory: true,
        }));
        assert.equal(ignoredRefused.status, 403);

        const excludedRefused = await problemOf(daemon.writeWorkspaceFile({
            workspaceId,
            path: "excluded-dir/sub",
            content: "",
            directory: true,
        }));
        assert.equal(excludedRefused.status, 403);

        // Populating docs/drafts/2026 removes both docs/drafts and docs/drafts/2026 from empty directories list.
        await daemon.writeWorkspaceFile({
            workspaceId,
            path: "docs/drafts/2026/chapter1.md",
            content: "# Chapter 1\n",
            createOnly: true,
        });
        const afterPopulate = await daemon.listWorkspaceFiles({ workspaceId });
        assert.deepEqual(afterPopulate.directories, ["empty-top"]);
    });
});

test("{§workspace-files} {§session-capability-scope} non-acp isFullWorkspaceAuthority: false callers see writable: false on .agents/** and AGENTS*.md and fail 403 insufficient-scope across write, directory create, move, delete, and upload (including intra-repo symlinks)", async () => {
    await withWorkspaceDaemon({}, async ({ daemon, sandbox }) => {
        const repoRoot = join(sandbox, "guarded-repo");
        await mkdir(repoRoot, { recursive: true });
        await initGitRepo(repoRoot, {
            "README.md": "# Guarded Repo\n",
            "AGENTS.md": "# Protected Policy\n",
            "AGENTS.local.md": "# Local Protected Policy\n",
            ".agents/mcp.json": '{"mcpServers":{}}\n',
        });
        await symlink(".agents/mcp.json", join(repoRoot, "sneaky-mcp.json"));
        const { workspaceId } = await daemon.createWorkspace({ name: "guarded-ws", projectRoot: repoRoot });
        await daemon.invokeModuleAction(
            "workspace.members.add",
            { files: ["sneaky-mcp.json"] },
            { scope: "workspace", workspaceId },
        );

        const listedRestricted = await daemon.listWorkspaceFiles({
            workspaceId,
            isFullWorkspaceAuthority: false,
        });
        const byPath = new Map(listedRestricted.items.map((item) => [item.path, item.writable]));
        assert.equal(byPath.get("README.md"), true);
        assert.equal(byPath.get("AGENTS.md"), false);
        assert.equal(byPath.get("AGENTS.local.md"), false);
        assert.equal(byPath.get(".agents/mcp.json"), false);
        assert.equal(byPath.get("sneaky-mcp.json"), false);

        const readAgentsRestricted = await daemon.readWorkspaceFile({
            workspaceId,
            path: "AGENTS.md",
            isFullWorkspaceAuthority: false,
        });
        assert.equal(readAgentsRestricted.writable, false);

        const readAgentsAdmin = await daemon.readWorkspaceFile({
            workspaceId,
            path: "AGENTS.md",
            isFullWorkspaceAuthority: true,
        });
        assert.equal(readAgentsAdmin.writable, true);

        for (const attempt of [
            () => daemon.writeWorkspaceFile({ workspaceId, path: "AGENTS.md", content: "hijack", isFullWorkspaceAuthority: false }),
            () => daemon.writeWorkspaceFile({ workspaceId, path: "agents.local.md", content: "hijack", isFullWorkspaceAuthority: false }),
            () => daemon.writeWorkspaceFile({ workspaceId, path: ".agents/mcp.json", content: "{}", isFullWorkspaceAuthority: false }),
            () => daemon.writeWorkspaceFile({ workspaceId, path: "sneaky-mcp.json", content: "{}", isFullWorkspaceAuthority: false }),
            () => daemon.writeWorkspaceFile({ workspaceId, path: ".agents/personas", content: "", directory: true, isFullWorkspaceAuthority: false }),
            () => daemon.moveWorkspaceFile({ workspaceId, from: "AGENTS.md", to: "moved.md", isFullWorkspaceAuthority: false }),
            () => daemon.moveWorkspaceFile({ workspaceId, from: "README.md", to: ".agents/hijack.md", isFullWorkspaceAuthority: false }),
            () => daemon.deleteWorkspaceFile({ workspaceId, path: "AGENTS.md", isFullWorkspaceAuthority: false }),
            () => daemon.uploadWorkspaceFile({
                workspaceId,
                path: ".agents/mcp.json",
                stream: Readable.from([Buffer.from("{}", "utf8")]),
                isFullWorkspaceAuthority: false,
            }),
        ]) {
            const prob = await problemOf(attempt());
            assert.equal(prob.status, 403);
            assert.match(prob.type, /insufficient-scope$/u);
            assert.equal(prob.requiredScope, `acp:${workspaceId}`);
        }

        // Normal member file write succeeds under isFullWorkspaceAuthority: false, and control-plane write succeeds under isFullWorkspaceAuthority: true.
        const readmeWrite = await daemon.writeWorkspaceFile({
            workspaceId,
            path: "README.md",
            content: "# Updated README\n",
            isFullWorkspaceAuthority: false,
        });
        assert.equal(readmeWrite.path, "README.md");

        const stewardAgentsWrite = await daemon.writeWorkspaceFile({
            workspaceId,
            path: "AGENTS.md",
            content: "# Steward Updated Policy\n",
            isFullWorkspaceAuthority: true,
        });
        assert.equal(stewardAgentsWrite.path, "AGENTS.md");
        assert.equal(await readFile(join(repoRoot, "AGENTS.md"), "utf8"), "# Steward Updated Policy\n");
    });
});
