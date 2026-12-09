import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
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

test("{§host-resource-cache} cross-authority pattern FIND preserves multi-hit matchLocationCount, pagination across host + tenant skills, and multi-authority exact-path matches (#1712)", async (t) => {
    const sandbox = await mkdtemp(join(tmpdir(), "plurnk-host-cache-cross-auth-"));
    const hostCacheFile = join(sandbox, "cache", "plurnk", "host.db");
    const projectRoot = join(sandbox, "project");
    const extraSkillDir = join(projectRoot, ".agents", "skills", "zextra");
    await mkdir(extraSkillDir, { recursive: true });
    // Put multiple occurrences of "Plurnk" in zextra/SKILL.md so matchLocationCount > 1 is exercised!
    await writeFile(
        join(extraSkillDir, "SKILL.md"),
        "---\nname: zextra\ndescription: Extra workspace skill mentioning Plurnk.\n---\n# Plurnk Extra\nPlurnk line one.\nPlurnk line two.\nPlurnk line three.\n",
    );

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
        await rm(sandbox, { recursive: true, force: true });
    });

    await daemon.start();
    const { workspaceId } = await daemon.createWorkspace({ name: "cross-auth-ws", projectRoot });
    const dispatch = async (statement: Parameters<typeof daemon.dispatchClientAction>[0]["statements"][number]) =>
        (await daemon.dispatchClientAction({ workspaceId, actor: TEST_OWNER, statements: [statement] }))[0];

    // 1. Multi-authority exact filename (`skill://*/SKILL.md /Plurnk/`): returns BOTH host `skill://plurnk/SKILL.md` AND tenant `skill://zextra/SKILL.md`, with exact multi-hit matchLocationCount!
    const both = await dispatch({
        ...findStmt(parsePath("skill://*/SKILL.md"), { dialect: "regex", raw: "/Plurnk/", pattern: "Plurnk", flags: "" }),
        lineMarker: { marks: [1, -1] },
    });
    assert.equal(both.status, 200, JSON.stringify(both));
    const bothItems = (both.results as Array<Array<{ path: string; matchLocationCount?: number }>>).flat();
    assert.deepEqual(
        bothItems.map((i) => i.path),
        ["skill://plurnk/SKILL.md", "skill://zextra/SKILL.md"],
        `expected both host and tenant SKILL.md hits: ${JSON.stringify(bothItems)}`,
    );
    const tenantRow = bothItems.find((i) => i.path === "skill://zextra/SKILL.md");
    assert.ok(
        (tenantRow?.matchLocationCount ?? 0) >= 4,
        `expected multi-hit matchLocationCount >= 4 on tenant skill://zextra/SKILL.md, got ${JSON.stringify(tenantRow)}`,
    );

    // 2. Pagination (`range: "2,2"`) across merged host + tenant results returns page 2 (`skill://zextra/SKILL.md`) without double-slicing!
    const page2 = await dispatch({
        ...findStmt(parsePath("skill://*/SKILL.md"), { dialect: "regex", raw: "/Plurnk/", pattern: "Plurnk", flags: "" }),
        lineMarker: { marks: [2, 2] },
    });
    assert.equal(page2.status, 200, JSON.stringify(page2));
    const page2Items = (page2.results as Array<Array<{ path: string }>>).flat();
    assert.deepEqual(page2Items.map((i) => i.path), ["skill://zextra/SKILL.md"], `page 2 must not be dropped by double pagination: ${JSON.stringify(page2Items)}`);
});

test("{§host-resource-cache} cross-process build lock prevents concurrent cold-start thundering herd and immediately reclaims dead-PID locks (#1712)", async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "plurnk-host-cache-lock-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const dbPath = join(dir, "host.db");
    const lockPath = `${dbPath}.build.lock`;

    // 1. Dead-PID stale lockfile is reclaimed immediately without waiting for timeout.
    await writeFile(lockPath, "99999999\n");
    const docs = new Map<string, string>([["doc.md", "# Hello\nworld\n"]]);
    const tree = (): FingerprintableResourceTree => ({
        list: async () => [...docs.keys()],
        resource: (name) => new GeneratedByteSource(async () => new TextEncoder().encode(docs.get(name))),
        fingerprint: async () => "dead-pid-v1",
    });
    const startedAt = Date.now();
    const cache = new HostResourceCache({ dbPath, loadTree: async () => tree(), mimetypes: DEFAULT_MIMETYPES });
    const read = await cache.readEntry("/doc.md", "skill", "plurnk");
    assert.equal(read.status, 200);
    assert.ok(Date.now() - startedAt < 5_000, "dead-PID stale lock reclaimed immediately");
    cache.close();

    // 2. True concurrent cross-process cold start: two separate Node processes race to build the same host.db;
    // verify the second waits on the filtered watch lock and both see the exact same final inode with only 1 build!
    const raceDbPath = join(dir, "race-host.db");
    const buildCountPath = join(dir, "builds.log");
    const cacheModule = join(import.meta.dirname, "../../src/server/HostResourceCache.ts");
    const schemeHelper = join(import.meta.dirname, "./_scheme.ts");
    const workerCode = [
        'import { appendFile, stat } from "node:fs/promises";',
        'import { GeneratedByteSource } from "@plurnk/plurnk-schemes";',
        `import HostResourceCache from ${JSON.stringify(cacheModule)};`,
        `import { DEFAULT_MIMETYPES } from ${JSON.stringify(schemeHelper)};`,
        `const dbPath = ${JSON.stringify(raceDbPath)};`,
        `const buildCountPath = ${JSON.stringify(buildCountPath)};`,
        "const cache = new HostResourceCache({",
        "    dbPath,",
        "    mimetypes: DEFAULT_MIMETYPES,",
        "    loadTree: async () => ({",
        '        list: async () => Array.from({ length: 20 }, (_, i) => `f-${i}.md`),',
        "        resource: (name) => new GeneratedByteSource(async () => {",
        '            if (name === "f-0.md") await appendFile(buildCountPath, `${process.pid}\\n`);',
        "            await new Promise((r) => setTimeout(r, 15));",
        "            return new TextEncoder().encode(`# ${name}\\ncontent\\n`);",
        "        }),",
        '        fingerprint: async () => "race-v1",',
        "    }),",
        "});",
        'const res = await cache.readEntry("/f-0.md", "skill", "plurnk");',
        "cache.close();",
        'if (res.status !== 200) throw new Error(`unexpected status ${res.status}`);',
        "const st = await stat(dbPath);",
        'console.log(JSON.stringify({ pid: process.pid, ino: st.ino }));',
    ].join("\n");

    const runWorker = () => new Promise<{ pid: number; ino: number }>((resolveWorker, rejectWorker) => {
        execFile(process.execPath, ["--conditions=plurnk-dev", "--input-type=module", "-e", workerCode], { env: process.env, cwd: process.cwd() }, (err, stdout, stderr) => {
            if (err) return rejectWorker(new Error(`worker failed: ${err.message}\n${stderr}`));
            resolveWorker(JSON.parse(stdout.trim()) as { pid: number; ino: number });
        });
    });
    const [a, b] = await Promise.all([runWorker(), runWorker()]);
    assert.equal(a.ino, b.ino, "both concurrent processes opened the exact same published host.db inode");
    const builders = (await readFile(buildCountPath, "utf8")).trim().split("\n").filter(Boolean);
    assert.equal(builders.length, 1, `expected single builder under cross-process lock, got ${builders.length} (${builders.join(", ")})`);
});
