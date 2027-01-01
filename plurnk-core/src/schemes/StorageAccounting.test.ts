import test from "node:test";
import assert from "node:assert/strict";
import { link, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import SqlRite from "@possumtech/sqlrite";
import { ConfigurationError } from "@plurnk/plurnk-meta";
import { Validator, type StorageChangedNotification } from "@plurnk/plurnk-contracts";
import { contentHash } from "../sql/content-hash.ts";
import HostPaths from "../config/HostPaths.ts";
import { sqlFunctionPaths } from "../sql/sql-functions.ts";
import Paths from "../Paths.ts";
import Retention, { retentionPolicy } from "../server/Retention.ts";
import StorageAccounting, {
    classifyStorageState,
    effectiveJournalSizeLimit,
    storagePolicy,
} from "./StorageAccounting.ts";

const openFileDb = async (dbPath: string): Promise<SqlRite> => {
    const db = await SqlRite.open({
        path: dbPath,
        readers: 0,
        dir: [Paths.migrations, resolve(Paths.packageRoot, "src")],
        functions: sqlFunctionPaths,
    });
    return db;
};

const envWith = (overrides: Readonly<Record<string, string>> = {}): NodeJS.ProcessEnv => ({
    ...process.env,
    ...overrides,
});

test("{§storage-quota} storagePolicy validates every quota knob and derives journal limits and states", () => {
    const defaults = storagePolicy(envWith());
    assert.equal(defaults.quotaBytes, -1);
    assert.equal(defaults.scope, "auto");
    assert.equal(defaults.pressureThreshold, 0.8);
    assert.equal(defaults.largestItems, 5);
    assert.equal(defaults.headroomBytes, 8_388_608);
    assert.equal(defaults.workspaceQuotaBytes, -1);
    assert.equal(defaults.journalSizeLimit, -1);
    assert.equal(effectiveJournalSizeLimit(defaults), -1);

    const active = storagePolicy(envWith({
        PLURNK_SERVICE_STORAGE_QUOTA_BYTES: String(20 * 1024 * 1024),
        PLURNK_SERVICE_STORAGE_QUOTA_SCOPE: "all",
        PLURNK_SERVICE_STORAGE_PRESSURE: "75%",
        PLURNK_SERVICE_STORAGE_LARGEST_ITEMS: "3",
        PLURNK_SERVICE_STORAGE_HEADROOM_BYTES: "4194304",
        PLURNK_SERVICE_WORKSPACE_QUOTA_BYTES: String(10 * 1024 * 1024),
        PLURNK_SERVICE_SQLITE_JOURNAL_SIZE_LIMIT: "-1",
    }));
    assert.equal(active.quotaBytes, 20 * 1024 * 1024);
    assert.equal(active.scope, "all");
    assert.equal(active.pressureThreshold, 0.75);
    assert.equal(active.largestItems, 3);
    assert.equal(active.headroomBytes, 4_194_304);
    assert.equal(active.workspaceQuotaBytes, 10 * 1024 * 1024);
    assert.equal(effectiveJournalSizeLimit(active), Math.floor(20 * 1024 * 1024 * 0.1));

    // Auto journal size limit clamps at 64 KiB floor and 16 MiB ceiling.
    assert.equal(
        effectiveJournalSizeLimit(storagePolicy(envWith({ PLURNK_SERVICE_STORAGE_QUOTA_BYTES: "100000" }))),
        65_536,
    );
    assert.equal(
        effectiveJournalSizeLimit(storagePolicy(envWith({ PLURNK_SERVICE_STORAGE_QUOTA_BYTES: String(1024 * 1024 * 1024) }))),
        16 * 1024 * 1024,
    );
    assert.equal(
        effectiveJournalSizeLimit(storagePolicy(envWith({ PLURNK_SERVICE_SQLITE_JOURNAL_SIZE_LIMIT: "131072" }))),
        131_072,
    );

    for (const [key, value] of [
        ["PLURNK_SERVICE_STORAGE_QUOTA_BYTES", "0"],
        ["PLURNK_SERVICE_STORAGE_QUOTA_BYTES", "-2"],
        ["PLURNK_SERVICE_STORAGE_QUOTA_BYTES", "abc"],
        ["PLURNK_SERVICE_STORAGE_QUOTA_SCOPE", "everything"],
        ["PLURNK_SERVICE_STORAGE_PRESSURE", "101%"],
        ["PLURNK_SERVICE_STORAGE_PRESSURE", "80"],
        ["PLURNK_SERVICE_STORAGE_LARGEST_ITEMS", "-1"],
        ["PLURNK_SERVICE_STORAGE_HEADROOM_BYTES", "-1"],
        ["PLURNK_SERVICE_WORKSPACE_QUOTA_BYTES", "0"],
        ["PLURNK_SERVICE_SQLITE_JOURNAL_SIZE_LIMIT", "-2"],
    ] as const) {
        assert.throws(
            () => storagePolicy(envWith({ [key]: value })),
            ConfigurationError,
            `expected ConfigurationError for ${key}=${value}`,
        );
    }

    assert.deepEqual(classifyStorageState(50, null, 0.8), { state: "unlimited", percent: null });
    assert.deepEqual(classifyStorageState(79, 100, 0.8), { state: "normal", percent: 79 });
    assert.deepEqual(classifyStorageState(80, 100, 0.8), { state: "pressure", percent: 80 });
    assert.deepEqual(classifyStorageState(99, 100, 0.8), { state: "pressure", percent: 99 });
    assert.deepEqual(classifyStorageState(100, 100, 0.8), { state: "exceeded", percent: 100 });
    assert.deepEqual(classifyStorageState(120, 100, 0.8), { state: "exceeded", percent: 120 });
});

test("{§storage-quota} StorageAccounting measures physical DB/WAL/state/files across auto/state/all scopes, deduplicates hardlinks, skips symlinks, and enforces SQLite PRAGMA limits", async () => {
    const sandbox = await mkdtemp(join(tmpdir(), "plurnk-storage-unit-"));
    const stateDir = join(sandbox, "state");
    const cacheDir = join(sandbox, "cache");
    const configDir = join(sandbox, "config");
    const dataDir = join(sandbox, "data");
    const confinedBase = join(sandbox, "workspaces");
    const confinedWs = join(confinedBase, "ws-confined");
    const outsideWs = join(sandbox, "ws-outside");
    await Promise.all([
        mkdir(stateDir, { recursive: true }),
        mkdir(cacheDir, { recursive: true }),
        mkdir(configDir, { recursive: true }),
        mkdir(dataDir, { recursive: true }),
        mkdir(confinedWs, { recursive: true }),
        mkdir(outsideWs, { recursive: true }),
    ]);

    const dbPath = join(dataDir, "plurnk.db");
    const db = await openFileDb(dbPath);
    const retention = new Retention(db, retentionPolicy());
    await retention.prepareStorage();

    // Seed confined workspace, stray file under confinedBase, hardlink, symlink loop, outside workspace,
    // and Extended Storage entries in both workspaces.
    const confinedRowInserted = await db.envelope_insert_workspace.get<{ id: number }>({ name: "confined", project_root: confinedWs, settings: "{}" });
    const outsideRowInserted = await db.envelope_insert_workspace.get<{ id: number }>({ name: "outside", project_root: outsideWs, settings: "{}" });
    assert.ok(confinedRowInserted !== undefined && outsideRowInserted !== undefined);

    const confinedExtendedBody = "e".repeat(32 * 1024);
    await db.crud_publish_entry.get({
        workspace_id: confinedRowInserted.id,
        scheme: "workspace",
        authority: "",
        pathname: "/big-notes.md",
        attributes: null,
        default_channel: "body",
        output: 0,
        synced_sig: null,
        create_only: 0,
        channels: JSON.stringify({
            body: {
                content: confinedExtendedBody,
                mimetype: "text/markdown",
                weight: 100,
                content_hash: contentHash(confinedExtendedBody),
                state: "static",
                producer_result: null,
            },
        }),
    });
    const outsideExtendedBody = "f".repeat(32 * 1024);
    await db.crud_publish_entry.get({
        workspace_id: outsideRowInserted.id,
        scheme: "workspace",
        authority: "",
        pathname: "/foreign-secret.md",
        attributes: null,
        default_channel: "body",
        output: 0,
        synced_sig: null,
        create_only: 0,
        channels: JSON.stringify({
            body: {
                content: outsideExtendedBody,
                mimetype: "text/markdown",
                weight: 100,
                content_hash: contentHash(outsideExtendedBody),
                state: "static",
                producer_result: null,
            },
        }),
    });

    const mainPayload = Buffer.alloc(64 * 1024, 0x61);
    await writeFile(join(confinedWs, "big.bin"), mainPayload);
    await link(join(confinedWs, "big.bin"), join(confinedWs, "big-hardlink.bin"));
    await symlink(confinedWs, join(confinedWs, "loop-link"));
    await writeFile(join(confinedBase, "stray.bin"), Buffer.alloc(16 * 1024, 0x62));
    await writeFile(join(outsideWs, "outside.bin"), Buffer.alloc(48 * 1024, 0x63));
    const hostPaths = new HostPaths({
        env: {
            XDG_STATE_HOME: stateDir,
            XDG_CACHE_HOME: cacheDir,
            XDG_CONFIG_HOME: configDir,
            XDG_DATA_HOME: dataDir,
        },
        home: sandbox,
    });
    await mkdir(hostPaths.stateDir, { recursive: true });
    await writeFile(join(hostPaths.stateDir, "daemon-artifact.bin"), Buffer.alloc(8 * 1024, 0x64));
    const emitted: unknown[] = [];
    const accounting = new StorageAccounting({
        db,
        hostPaths,
        dbPath,
        retention: () => retention,
        notifyChanged: (payload) => emitted.push(payload),
    });

    try {
        // 1. Apply SQLite PRAGMA limits under an active quota (auto-deriving journal_size_limit & max_page_count).
        const quotaEnv: NodeJS.ProcessEnv = envWith({
            PLURNK_SERVICE_PROJECT_ROOT_BASE: confinedBase,
            PLURNK_SERVICE_STORAGE_QUOTA_BYTES: String(10 * 1024 * 1024),
            PLURNK_SERVICE_STORAGE_HEADROOM_BYTES: String(2 * 1024 * 1024),
            PLURNK_SERVICE_STORAGE_QUOTA_SCOPE: "auto",
            PLURNK_SERVICE_SQLITE_JOURNAL_SIZE_LIMIT: "-1",
        });
        const limits = await accounting.applySqliteLimits(quotaEnv);
        assert.equal(limits.journalSizeLimit, Math.floor(10 * 1024 * 1024 * 0.1));
        assert.ok(limits.maxPageCount !== null && limits.maxPageCount > 0);
        const pragmas = await db.storage_read_pragmas.get<{ journalSizeLimit: number; maxPageCount: number }>({});
        assert.equal(pragmas?.journalSizeLimit, limits.journalSizeLimit);
        assert.equal(pragmas?.maxPageCount, limits.maxPageCount);

        // 2. Scope = auto under confined base: counts confined workspace (hardlink counted once!) + stray file, ignores outside workspace.
        const autoStatus = await accounting.status({ workspaceId: confinedRowInserted.id, refresh: true, env: quotaEnv });
        Validator.assertServiceStorageStatus(autoStatus);
        assert.equal(autoStatus.breakdown.filesBytes, 64 * 1024 + 16 * 1024);
        assert.equal(autoStatus.breakdown.extendedBytes, 64 * 1024);
        assert.ok(autoStatus.breakdown.otherBytes >= 8 * 1024);
        assert.equal(
            autoStatus.breakdown.filesBytes
            + autoStatus.breakdown.extendedBytes
            + autoStatus.breakdown.sessionsBytes
            + autoStatus.breakdown.otherBytes,
            autoStatus.usedBytes,
            "daemon domain breakdown sums exactly to usedBytes",
        );
        const confinedRow = autoStatus.workspaces.find((w) => w.name === "confined");
        const outsideRow = autoStatus.workspaces.find((w) => w.name === "outside");
        assert.ok(confinedRow !== undefined);
        assert.equal(confinedRow.filesInScope, true);
        assert.equal(confinedRow.filesBytes, 64 * 1024);
        assert.equal(confinedRow.extendedBytes, 32 * 1024);
        assert.equal(
            (confinedRow.filesInScope ? confinedRow.filesBytes : 0)
            + confinedRow.extendedBytes
            + confinedRow.sessionsBytes
            + confinedRow.otherBytes,
            confinedRow.totalBytes,
            "workspace domain breakdown sums exactly to totalBytes",
        );
        assert.equal(outsideRow?.filesInScope, false);
        assert.equal(outsideRow?.filesBytes, 0);
        assert.equal(outsideRow?.extendedBytes, 32 * 1024);
        assert.ok(autoStatus.workspace?.topEntries.some((e) => e.path === "workspace:///big-notes.md" && e.bytes === 32 * 1024));
        assert.ok(autoStatus.largest.some((item) => item.kind === "entry" && item.path === "workspace:///big-notes.md"));
        assert.equal(autoStatus.largest.some((item) => item.path?.includes("foreign-secret.md")), false, "never leaks foreign workspace Extended Storage entry");

        // 3. Scope = state: excludes all workspace files.
        const stateStatus = await accounting.status({
            refresh: true,
            env: { ...quotaEnv, PLURNK_SERVICE_STORAGE_QUOTA_SCOPE: "state" },
        });
        assert.equal(stateStatus.breakdown.filesBytes, 0);

        // 4. Scope = all: includes both confined and outside workspace files (plus stray confined file).
        const allStatus = await accounting.status({
            refresh: true,
            env: { ...quotaEnv, PLURNK_SERVICE_STORAGE_QUOTA_SCOPE: "all" },
        });
        assert.equal(allStatus.breakdown.filesBytes, 64 * 1024 + 48 * 1024 + 16 * 1024);

        // 5. Reclaim runs cleanly and returns validated result + emits xyz.plurnk.storage.changed.
        const reclaimed = await accounting.reclaim();
        Validator.assertServiceStorageReclaimResult(reclaimed);
        assert.ok(emitted.length >= 1);

        // 6. Write admission blocks with 507 Problem when quota is tight and admits when generous.
        const prevQuota = process.env.PLURNK_SERVICE_STORAGE_QUOTA_BYTES;
        try {
            process.env.PLURNK_SERVICE_STORAGE_QUOTA_BYTES = String(100 * 1024 * 1024);
            assert.equal(await accounting.checkWriteAdmission({ workspaceId: 1, operation: "file.edit" }), null);

            process.env.PLURNK_SERVICE_STORAGE_QUOTA_BYTES = "1024";
            const problem = await accounting.checkWriteAdmission({ workspaceId: 1, operation: "file.edit" });
            assert.ok(problem !== null);
            assert.equal(problem.status, 507);
            assert.equal(problem.type, "https://problems.plurnk.xyz/storage/quota-exceeded");
        } finally {
            if (prevQuota === undefined) delete process.env.PLURNK_SERVICE_STORAGE_QUOTA_BYTES;
            else process.env.PLURNK_SERVICE_STORAGE_QUOTA_BYTES = prevQuota;
        }
    } finally {
        await db.close();
        await rm(sandbox, { recursive: true, force: true });
    }
});

test("{§storage-quota} overlapping workspace roots preserve per-workspace filesBytes across cached scans while deduplicating daemon filesBytes, and workspace-only quota transitions emit xyz.plurnk.storage.changed", async () => {
    const sandbox = await mkdtemp(join(tmpdir(), "plurnk-storage-overlap-"));
    const stateDir = join(sandbox, "state");
    const cacheDir = join(sandbox, "cache");
    const configDir = join(sandbox, "config");
    const dataDir = join(sandbox, "data");
    const confinedBase = join(sandbox, "workspaces");
    const parentWs = join(confinedBase, "parent");
    const childWs = join(parentWs, "nested-child");
    await Promise.all([
        mkdir(stateDir, { recursive: true }),
        mkdir(cacheDir, { recursive: true }),
        mkdir(configDir, { recursive: true }),
        mkdir(dataDir, { recursive: true }),
        mkdir(childWs, { recursive: true }),
    ]);
    await writeFile(join(parentWs, "root.bin"), Buffer.alloc(32 * 1024, 0x41));
    await writeFile(join(childWs, "shared.bin"), Buffer.alloc(64 * 1024, 0x42));

    const dbPath = join(dataDir, "plurnk.db");
    const db = await openFileDb(dbPath);
    const retention = new Retention(db, retentionPolicy());
    await retention.prepareStorage();

    const parentRow = await db.envelope_insert_workspace.get<{ id: number }>({ name: "parent", project_root: parentWs, settings: "{}" });
    const childRow = await db.envelope_insert_workspace.get<{ id: number }>({ name: "child", project_root: childWs, settings: "{}" });
    assert.ok(parentRow !== undefined && childRow !== undefined);

    const hostPaths = new HostPaths({
        env: {
            XDG_STATE_HOME: stateDir,
            XDG_CACHE_HOME: cacheDir,
            XDG_CONFIG_HOME: configDir,
            XDG_DATA_HOME: dataDir,
        },
        home: sandbox,
    });
    const emitted: StorageChangedNotification[] = [];
    const accounting = new StorageAccounting({
        db,
        hostPaths,
        dbPath,
        retention: () => retention,
        notifyChanged: (payload) => emitted.push(payload),
    });

    const baseEnv = envWith({
        PLURNK_SERVICE_PROJECT_ROOT_BASE: confinedBase,
        PLURNK_SERVICE_STORAGE_QUOTA_BYTES: "-1",
        PLURNK_SERVICE_STORAGE_QUOTA_SCOPE: "auto",
        PLURNK_SERVICE_WORKSPACE_QUOTA_BYTES: "-1",
    });

    try {
        // Uncached pass: parent sees 96 KiB, nested child sees 64 KiB (never poisoned to 0!), daemon deduplicates to 96 KiB.
        const first = await accounting.status({ workspaceId: childRow.id, refresh: true, env: baseEnv });
        assert.equal(first.breakdown.filesBytes, 96 * 1024, "daemon deduplicates overlapping workspace inodes");
        assert.equal(first.workspaces.find((w) => w.id === parentRow.id)?.filesBytes, 96 * 1024);
        assert.equal(first.workspaces.find((w) => w.id === childRow.id)?.filesBytes, 64 * 1024);

        // Cached pass (`refresh: false`): both per-workspace and daemon deduplicated bytes stay exact.
        const cached = await accounting.status({ workspaceId: childRow.id, refresh: false, env: baseEnv });
        assert.equal(cached.breakdown.filesBytes, 96 * 1024);
        assert.equal(cached.workspaces.find((w) => w.id === parentRow.id)?.filesBytes, 96 * 1024);
        assert.equal(cached.workspaces.find((w) => w.id === childRow.id)?.filesBytes, 64 * 1024);

        // Workspace-only quota transition (with unlimited daemon quota) emits xyz.plurnk.storage.changed carrying workspaceId.
        emitted.length = 0;
        const tightWsEnv = { ...baseEnv, PLURNK_SERVICE_WORKSPACE_QUOTA_BYTES: String(48 * 1024) };
        const exceededWs = await accounting.status({ workspaceId: childRow.id, refresh: false, env: tightWsEnv });
        assert.equal(exceededWs.state, "unlimited");
        assert.equal(exceededWs.workspace?.state, "exceeded");
        assert.equal(emitted.length, 1, "workspace-only quota transition emits xyz.plurnk.storage.changed");
        assert.equal(emitted[0]?.workspaceId, childRow.id);

        // packetStatus fast-paths unlimited quotas when no prior active quota is held, runs when a quota is active,
        // and runs once to emit xyz.plurnk.storage.changed when clearing an active quota back to unlimited.
        const activePacket = await accounting.packetStatus({ workspaceId: childRow.id, env: tightWsEnv });
        assert.equal(activePacket?.workspace?.state, "exceeded");

        emitted.length = 0;
        const clearedPacket = await accounting.packetStatus({ workspaceId: childRow.id, env: baseEnv });
        assert.equal(clearedPacket?.workspace?.state, "unlimited");
        assert.equal(emitted.length, 1, "clearing active quota emits xyz.plurnk.storage.changed transition to unlimited");

        const fastUnlimited = await accounting.packetStatus({ workspaceId: childRow.id, env: baseEnv });
        assert.equal(fastUnlimited, null, "steady-state unlimited quota skips per-turn storage measurement");

        // Unconfined workspace under scope=auto is never scanned even when workspaceId is explicitly queried.
        const unconfinedWs = join(sandbox, "unconfined-outside");
        await mkdir(unconfinedWs, { recursive: true });
        await writeFile(join(unconfinedWs, "outside.bin"), Buffer.alloc(32 * 1024, 0x43));
        const unconfinedRow = await db.envelope_insert_workspace.get<{ id: number }>({
            name: "unconfined-outside",
            project_root: unconfinedWs,
            settings: "{}",
        });
        assert.ok(unconfinedRow !== undefined);
        const unconfinedStatus = await accounting.status({
            workspaceId: unconfinedRow.id,
            refresh: true,
            env: baseEnv,
        });
        assert.equal(unconfinedStatus.workspace?.filesInScope, false);
        assert.equal(unconfinedStatus.workspace?.filesBytes, 0);
        assert.deepEqual(unconfinedStatus.workspace?.topPaths, []);
    } finally {
        await db.close();
        await rm(sandbox, { recursive: true, force: true });
    }
});
