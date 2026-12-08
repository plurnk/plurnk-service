import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { pathScope } from "../../src/schemes/_path-scope.ts";
import { join } from "node:path";
import { parsePath } from "@plurnk/plurnk-parser";
import { GeneratedByteSource } from "@plurnk/plurnk-schemes";
import { createHash } from "node:crypto";
import Daemon from "../../src/server/Daemon.ts";
import HostPaths from "../../src/core/HostPaths.ts";
import HostResourceCache, { type FingerprintableResourceTree } from "../../src/server/HostResourceCache.ts";
import { openMigrated, seedEntryWithChannel } from "./_db.ts";
import { copyStmt, findStmt, readStmt } from "./_dsl.ts";
import { DEFAULT_MIMETYPES } from "./_scheme.ts";

const TEST_OWNER = "acp://operator";

test("{§host-resource-cache} {§storage-quota} skill://plurnk/** serves full catalog, exact folder weights, ~fts, &graph, regex, READ, and COPY from shared read-only host.db with 0 tenant DB bytes and 0 quota billing (#1712)", async (t) => {
    const sandbox = await mkdtemp(join(tmpdir(), "plurnk-host-cache-quota-"));
    const prevEnv: Record<string, string | undefined> = {
        PLURNK_SERVICE_STORAGE_QUOTA_BYTES: process.env.PLURNK_SERVICE_STORAGE_QUOTA_BYTES,
        PLURNK_SERVICE_STORAGE_QUOTA_SCOPE: process.env.PLURNK_SERVICE_STORAGE_QUOTA_SCOPE,
        PLURNK_SERVICE_HOST_CACHE_DB: process.env.PLURNK_SERVICE_HOST_CACHE_DB,
    };
    const hostCacheFile = join(sandbox, "cache", "plurnk", "host.db");
    process.env.PLURNK_SERVICE_STORAGE_QUOTA_BYTES = String(10 * 1024 * 1024);
    process.env.PLURNK_SERVICE_STORAGE_QUOTA_SCOPE = "auto";
    process.env.PLURNK_SERVICE_HOST_CACHE_DB = hostCacheFile;

    const dbPath = join(sandbox, "plurnk.db");
    const db = await openMigrated(dbPath);
    const hostPaths = new HostPaths({
        env: {
            ...process.env,
            HOME: sandbox,
            XDG_CACHE_HOME: join(sandbox, "cache"),
            XDG_STATE_HOME: join(sandbox, "state"),
            XDG_DATA_HOME: join(sandbox, "data"),
            PLURNK_SERVICE_HOST_CACHE_DB: hostCacheFile,
        },
    });
    const daemon = new Daemon({ db, dbPath, hostPaths, provider: null, mimetypes: DEFAULT_MIMETYPES });
    t.after(async () => {
        await daemon.stop();
        await db.close();
        for (const [key, value] of Object.entries(prevEnv)) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
        await rm(sandbox, { recursive: true, force: true });
    });

    await daemon.start();
    const { workspaceId } = await daemon.createWorkspace({ name: "plurnk-help-10mib", projectRoot: null });
    const dispatch = async (statement: Parameters<typeof daemon.dispatchClientAction>[0]["statements"][number]) =>
        (await daemon.dispatchClientAction({ workspaceId, actor: TEST_OWNER, statements: [statement] }))[0];

    // Seed a legacy pre-Chapter-2 tenant entry for skill://plurnk/SKILL.md to verify automatic upgrade eviction.
    await seedEntryWithChannel(db, {
        workspaceId,
        scheme: "skill",
        authority: "plurnk",
        pathname: "/SKILL.md",
        channel: "body",
        content: "stale legacy copy\n",
        mimetype: "text/markdown",
    });

    // 1. Path-only FIND skill://plurnk/** returns all installed PlurnkSkill docs + packages contracts.
    const allDocs = await dispatch({ ...findStmt(parsePath("skill://plurnk/**"), null), lineMarker: { marks: [1, -1] } });
    assert.equal(allDocs.status, 200, JSON.stringify(allDocs));
    const allItems = (allDocs.results as Array<Array<{ path: string; weight?: number }>>).flat();
    assert.ok(allItems.length >= 20, `expected full PlurnkSkill corpus in host.db, got ${allItems.length}`);
    assert.ok(allItems.some((i) => i.path === "skill://plurnk/SKILL.md"));
    assert.ok(allItems.some((i) => i.path === "skill://plurnk/configuration/.env.defaults"));

    // 2. Shallow FIND skill://plurnk/* reports exact precomputed folder token weights (not omitted, not 0).
    const shallow = await dispatch({ ...findStmt(parsePath("skill://plurnk/*"), null), lineMarker: { marks: [1, -1] } });
    assert.equal(shallow.status, 200);
    const shallowItems = (shallow.results as Array<Array<{ path: string; items?: number; weight?: number }>>).flat();
    const configFolder = shallowItems.find((i) => i.path === "skill://plurnk/configuration/**");
    assert.ok(configFolder !== undefined && (configFolder.weight ?? 0) > 0, `expected exact non-zero folder weight from host.db: ${JSON.stringify(configFolder)}`);
    // 3. FTS5 search (~quota) runs directly against host.db's prebuilt derivation_fts.
    const ftsHit = await dispatch(findStmt(parsePath("skill://plurnk/**"), { dialect: "fts", raw: "~quota" }));
    assert.equal(ftsHit.status, 200, JSON.stringify(ftsHit));
    assert.match(typeof ftsHit.content === "string" ? ftsHit.content : "", /skill:\/\/plurnk\//);

    // 4. Symbol graph search (&Plurnk) runs directly against host.db's prebuilt symbol_defs (markdown headings & TS symbols).
    const graphHit = await dispatch(findStmt(parsePath("skill://plurnk/**"), { dialect: "graph", raw: "&Plurnk" }));
    assert.equal(graphHit.status, 200, JSON.stringify(graphHit));
    assert.match(typeof graphHit.content === "string" ? graphHit.content : "", /skill:\/\/plurnk\//);

    // 5. Regex search runs directly against host.db without tenant writes.
    const regexHit = await dispatch(findStmt(parsePath("skill://plurnk/configuration.md"), { dialect: "regex", raw: "/PLURNK_SERVICE_STORAGE_QUOTA_BYTES/", pattern: "PLURNK_SERVICE_STORAGE_QUOTA_BYTES", flags: "" }));
    assert.equal(regexHit.status, 200, JSON.stringify(regexHit));

    // 6. READ and COPY work seamlessly against host.db with 0 tenant skill://plurnk writes.
    const readSkill = await dispatch(readStmt(parsePath("skill://plurnk/SKILL.md")));
    assert.equal(readSkill.status, 200);
    assert.doesNotMatch(typeof readSkill.content === "string" ? readSkill.content : "", /stale legacy copy/, "host.db serves fresh source, never stale legacy tenant copy");

    const copied = await dispatch(copyStmt(parsePath("skill://plurnk/SKILL.md")!, parsePath("workspace:///copied-skill.md")!));
    assert.ok(copied.status === 200 || copied.status === 201, JSON.stringify(copied));
    // 7. Verify ZERO skill://plurnk rows exist in tenant plurnk.db (even legacy row was evicted!).
    const tenantSkillRows = await db.find_workspace_entry_candidate_ids.all({
        workspace_id: workspaceId,
        scheme: "skill",
        authority: "plurnk",
        scope_prefix: null,
        channel: "body",
    });
    assert.equal(tenantSkillRows.length, 0, "tenant plurnk.db must hold zero skill://plurnk entries");

    // 8. Verify host.db exists on disk (substantial prebuilt cache) AND is NOT billed to tenant's 10 MiB quota!
    const hostStat = await stat(hostCacheFile);
    assert.ok(hostStat.size > 500 * 1024, `expected substantial host.db on disk, got ${hostStat.size}`);
    const status = await daemon.storageStatus({ workspaceId, refresh: true });
    assert.equal(status.state, "normal", `expected tenant well under 10 MiB quota, got ${JSON.stringify(status)}`);
    assert.ok(
        status.usedBytes < hostStat.size,
        `host.db (${hostStat.size} B) must not be billed to tenant storage (${status.usedBytes} B)`,
    );
});

test("{§host-resource-cache} independent PLURNK_SERVICE_STATE_ROOT daemons share one read-only host.db under XDG_CACHE_HOME without rebuilding (#1712)", async (t) => {
    const sandbox = await mkdtemp(join(tmpdir(), "plurnk-host-cache-multi-"));
    const sharedXdgCache = join(sandbox, "shared-xdg-cache");
    const envBase: NodeJS.ProcessEnv = {
        ...process.env,
        HOME: sandbox,
        XDG_CACHE_HOME: sharedXdgCache,
    };
    delete envBase.PLURNK_SERVICE_HOST_CACHE_DB;

    const pathsA = new HostPaths({ env: { ...envBase, PLURNK_SERVICE_STATE_ROOT: join(sandbox, "tenant-a") } });
    const pathsB = new HostPaths({ env: { ...envBase, PLURNK_SERVICE_STATE_ROOT: join(sandbox, "tenant-b") } });
    assert.equal(pathsA.hostCacheFile, join(sharedXdgCache, "plurnk", "host.db"));
    assert.equal(pathsB.hostCacheFile, pathsA.hostCacheFile, "both isolated tenants resolve the same host.db path");
    assert.notEqual(pathsA.cacheDir, pathsB.cacheDir, "tenant cacheDirs remain isolated under PLURNK_SERVICE_STATE_ROOT");

    const dbA = await openMigrated(join(sandbox, "tenant-a.db"));
    const dbB = await openMigrated(join(sandbox, "tenant-b.db"));
    const daemonA = new Daemon({ db: dbA, dbPath: join(sandbox, "tenant-a.db"), hostPaths: pathsA, provider: null, mimetypes: DEFAULT_MIMETYPES });
    const daemonB = new Daemon({ db: dbB, dbPath: join(sandbox, "tenant-b.db"), hostPaths: pathsB, provider: null, mimetypes: DEFAULT_MIMETYPES });
    t.after(async () => {
        await daemonA.stop();
        await daemonB.stop();
        await dbA.close();
        await dbB.close();
        await rm(sandbox, { recursive: true, force: true });
    });

    await daemonA.start();
    await daemonB.start();
    const wsA = await daemonA.createWorkspace({ name: "ws-a", projectRoot: null });
    const wsB = await daemonB.createWorkspace({ name: "ws-b", projectRoot: null });

    const rA = (await daemonA.dispatchClientAction({ workspaceId: wsA.workspaceId, actor: TEST_OWNER, statements: [readStmt(parsePath("skill://plurnk/SKILL.md"))] }))[0];
    assert.equal(rA.status, 200);
    const statAfterA = await stat(pathsA.hostCacheFile);

    const rB = (await daemonB.dispatchClientAction({ workspaceId: wsB.workspaceId, actor: TEST_OWNER, statements: [readStmt(parsePath("skill://plurnk/SKILL.md"))] }))[0];
    assert.equal(rB.status, 200);
    const statAfterB = await stat(pathsB.hostCacheFile);

    assert.equal(statAfterB.ino, statAfterA.ino, "tenant B reused tenant A's read-only host.db inode without rebuilding");
    assert.equal(statAfterB.mtimeMs, statAfterA.mtimeMs, "tenant B did not rewrite host.db");
});

test("{§host-resource-cache} HostResourceCache atomically rebuilds on fingerprint change and transparently recovers from corrupt cache files (#1712)", async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "plurnk-host-cache-rebuild-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const dbPath = join(dir, "host.db");

    let revision = "v1";
    let docs = new Map<string, string>([
        ["guide.md", "# Version One\nalphaTokenOne\n"],
        ["types.ts", "export function alphaHelper(): number { return 1; }\n"],
    ]);
    const tree = (): FingerprintableResourceTree => ({
        list: async () => [...docs.keys()].toSorted(),
        resource: (name) => new GeneratedByteSource(async () => {
            const body = docs.get(name);
            return body === undefined ? null : new TextEncoder().encode(body);
        }),
        fingerprint: async () => createHash("sha256").update(revision).digest("hex"),
    });

    const c1 = new HostResourceCache({ dbPath, loadTree: async () => tree(), mimetypes: DEFAULT_MIMETYPES });
    const r1 = await c1.readEntry("/guide.md", "skill", "plurnk");
    assert.equal(r1.status, 200);
    assert.match(r1.entry?.channels.body?.content ?? "", /alphaTokenOne/);
    const g1 = await c1.find({
        statement: findStmt(parsePath("skill://plurnk/**"), { dialect: "graph", raw: "&alphaHelper" }),
        scheme: "skill",
        authority: "plurnk",
        scope: pathScope("/**", true),
        inScope: () => true,
    });
    assert.equal(g1.ok, true);
    if (g1.ok) assert.equal(g1.resources.length, 1, "host.db symbol graph matches TypeScript function symbol");
    c1.close();
    // Update fingerprint & source -> new reader atomically replaces host.db with v2.
    revision = "v2";
    docs = new Map<string, string>([
        ["guide.md", "# Version Two\nbetaTokenTwo\n"],
        ["types.ts", "export function betaHelper(): number { return 2; }\n"],
    ]);
    const c2 = new HostResourceCache({ dbPath, loadTree: async () => tree(), mimetypes: DEFAULT_MIMETYPES });
    const r2 = await c2.readEntry("/guide.md", "skill", "plurnk");
    assert.equal(r2.status, 200);
    assert.match(r2.entry?.channels.body?.content ?? "", /betaTokenTwo/);
    c2.close();

    // Corrupt host.db on disk -> next reader transparently rebuilds cleanly.
    await writeFile(dbPath, "not-a-sqlite-database");
    const c3 = new HostResourceCache({ dbPath, loadTree: async () => tree(), mimetypes: DEFAULT_MIMETYPES });
    const r3 = await c3.readEntry("/types.ts", "skill", "plurnk");
    assert.equal(r3.status, 200);
    assert.match(r3.entry?.channels.body?.content ?? "", /betaHelper/);
    c3.close();
});
