// {§storage-quota} Physical OS storage accounting, SQLite WAL/max_page_count control,
// logical workspace/session attribution, coalesced auto-reclamation, and 507 write gating.

import { formatBytes } from "@plurnk/plurnk-client-kit";
import {
    Problems,
    Validator,
    errnoCode,
    type ProblemDetails,
    type ServiceStorageReclaimResult,
    type ServiceStorageStatus,
    type StorageBreakdown,
    type StorageChangedNotification,
    type StorageConsumerItem,
    type StorageExtendedEntry,
    type StoragePathEntry,
    type StorageQuotaScope,
    type StorageQuotaState,
    type SessionStorageSummary,
    type WorkspaceStorageDetail,
    type WorkspaceStorageSummary,
} from "@plurnk/plurnk-contracts";
import { ConfigurationError, Knob } from "@plurnk/plurnk-meta";
import type { Dirent, Stats } from "node:fs";
import { lstat, readdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import type { Db } from "../sql/Db.ts";
import type HostPaths from "../config/HostPaths.ts";
import { renderAddress } from "../sql/plurnk-uri.ts";
import ProjectRootPolicy from "../config/ProjectRootPolicy.ts";
import Results, { OperationFailureError } from "../sql/results.ts";
import WorkspaceConfig from "../config/WorkspaceConfig.ts";
import ExecScratch from "./ExecScratch.ts";
import type Retention from "../server/Retention.ts";

export interface StoragePolicy {
    readonly quotaBytes: number;          // -1 = unlimited, else positive integer
    readonly scope: StorageQuotaScope;    // auto | state | all
    readonly pressureThreshold: number;   // 0..1
    readonly largestItems: number;        // >= 0
    readonly headroomBytes: number;       // >= 0
    readonly workspaceQuotaBytes: number; // -1 = unlimited, else positive integer
    readonly journalSizeLimit: number;    // -1 = auto-derive when quota active, else >= 0
}

export interface StorageWriteCheck {
    readonly workspaceId?: number;
    readonly estimatedDeltaBytes?: number;
    readonly operation: string;
}

const AUTO_JOURNAL_CEILING_BYTES = 16 * 1024 * 1024;
const AUTO_JOURNAL_FLOOR_BYTES = 65_536;
const AUTO_RECLAIM_COOLDOWN_MS = 5_000;
const FS_CACHE_TTL_MS = 5_000;
const WAL_AUTO_RECLAIM_BYTES = 65_536;
const TOP_PATHS_LIMIT = 12;

interface WorkspaceFsScan {
    readonly totalBytes: number;
    readonly topPaths: readonly StoragePathEntry[];
    readonly inodeSizes: ReadonlyMap<string, number>;
    readonly measuredAtMs: number;
}

interface WorkspaceRow {
    readonly id: number;
    readonly name: string;
    readonly project_root: string | null;
    readonly created_at: string;
    readonly archived_at: string | null;
    readonly storage_key: string | null;
    readonly updated_at: string;
    readonly db_bytes: number;
    readonly extended_bytes: number;
    readonly sessions_bytes: number;
}

interface DaemonBucketsRow {
    readonly extended_bytes: number;
    readonly sessions_bytes: number;
}

interface ExtendedEntryRow {
    readonly scheme: string;
    readonly authority: string;
    readonly pathname: string;
    readonly updated_at: string;
    readonly bytes: number;
}

interface MeasuredStorage {
    readonly status: ServiceStorageStatus;
    readonly freelistBytes: number;
    readonly walBytes: number;
    readonly binBytes: number;
    readonly physicalUsedBytes: number;
    readonly physicalState: StorageQuotaState;
    readonly physicalWorkspaceState?: StorageQuotaState;
}

interface SessionRow {
    readonly id: number;
    readonly name: string;
    readonly title: string | null;
    readonly archived_at: string | null;
    readonly updated_at: string;
    readonly active: number;
    readonly total_bytes: number;
    readonly exclusive_bytes: number;
}

const VIRTUAL_KERNEL_ROOTS = new Set(["/proc", "/sys", "/dev"]);

const isIgnorableFsErrno = (code: string | undefined): boolean =>
    code === "ENOENT"
    || code === "ENOTDIR"
    || code === "EACCES"
    || code === "EPERM"
    || code === "ELOOP"
    || code === "EINVAL"
    || code === "ESRCH"
    || code === "ENXIO"
    || code === "EBADF";

const safeLstat = async (target: string): Promise<Stats | null> => {
    try {
        return await lstat(target);
    } catch (cause) {
        if (isIgnorableFsErrno(errnoCode(cause))) return null;
        throw cause;
    }
};

const safeRealpath = async (target: string): Promise<string | null> => {
    try {
        return await realpath(target);
    } catch (cause) {
        if (isIgnorableFsErrno(errnoCode(cause))) return null;
        throw cause;
    }
};

const inodeKey = (st: Stats): string => `${st.dev}:${st.ino}`;

const walkDirectoryBytes = async (
    rootDir: string,
    seenInodes: Set<string>,
    skipDirs?: ReadonlySet<string>,
): Promise<{ bytes: number; newestMtimeMs: number }> => {
    if (VIRTUAL_KERNEL_ROOTS.has(rootDir)) return { bytes: 0, newestMtimeMs: 0 };
    let bytes = 0;
    let newestMtimeMs = 0;
    const rootStat = await safeLstat(rootDir);
    if (rootStat === null || rootStat.isSymbolicLink()) return { bytes: 0, newestMtimeMs: 0 };
    if (rootStat.isFile()) {
        const key = inodeKey(rootStat);
        if (seenInodes.has(key)) return { bytes: 0, newestMtimeMs: rootStat.mtimeMs };
        seenInodes.add(key);
        return { bytes: rootStat.size, newestMtimeMs: rootStat.mtimeMs };
    }
    if (!rootStat.isDirectory()) return { bytes: 0, newestMtimeMs: 0 };
    newestMtimeMs = rootStat.mtimeMs;
    const stack: string[] = [rootDir];
    while (stack.length > 0) {
        const current = stack.pop()!;
        if (VIRTUAL_KERNEL_ROOTS.has(current) || skipDirs?.has(current)) continue;
        let entries;
        try {
            entries = await readdir(current, { withFileTypes: true });
        } catch (cause) {
            if (isIgnorableFsErrno(errnoCode(cause))) continue;
            throw cause;
        }
        for (const entry of entries) {
            if (entry.isSymbolicLink()) continue;
            const fullPath = join(current, entry.name);
            if (VIRTUAL_KERNEL_ROOTS.has(fullPath)) continue;
            if (entry.isDirectory()) {
                if (!skipDirs?.has(fullPath)) stack.push(fullPath);
                continue;
            }
            if (!entry.isFile()) continue;
            const st = await safeLstat(fullPath);
            if (st === null || st.isSymbolicLink() || !st.isFile()) continue;
            const key = inodeKey(st);
            if (seenInodes.has(key)) continue;
            seenInodes.add(key);
            bytes += st.size;
            if (st.mtimeMs > newestMtimeMs) newestMtimeMs = st.mtimeMs;
        }
    }
    return { bytes, newestMtimeMs };
};

const scanWorkspaceFilesystem = async (
    projectRoot: string,
): Promise<WorkspaceFsScan> => {
    const measuredAtMs = Date.now();
    const inodeSizes = new Map<string, number>();
    if (VIRTUAL_KERNEL_ROOTS.has(projectRoot)) {
        return { totalBytes: 0, topPaths: [], inodeSizes, measuredAtMs };
    }
    const rootStat = await safeLstat(projectRoot);
    if (rootStat === null || !rootStat.isDirectory()) {
        return { totalBytes: 0, topPaths: [], inodeSizes, measuredAtMs };
    }
    let entries;
    try {
        entries = await readdir(projectRoot, { withFileTypes: true });
    } catch (cause) {
        if (isIgnorableFsErrno(errnoCode(cause))) {
            return { totalBytes: 0, topPaths: [], inodeSizes, measuredAtMs };
        }
        throw cause;
    }

    let totalBytes = 0;
    const topItems: StoragePathEntry[] = [];
    const nestedLargestFiles: StoragePathEntry[] = [];

    for (const entry of entries) {
        if (entry.isSymbolicLink()) continue;
        const fullPath = join(projectRoot, entry.name);
        if (VIRTUAL_KERNEL_ROOTS.has(fullPath)) continue;
        if (entry.isFile()) {
            const st = await safeLstat(fullPath);
            if (st === null || st.isSymbolicLink() || !st.isFile()) continue;
            const key = inodeKey(st);
            if (inodeSizes.has(key)) continue;
            inodeSizes.set(key, st.size);
            totalBytes += st.size;
            if (st.size > 0) {
                topItems.push({
                    kind: "file",
                    path: entry.name,
                    bytes: st.size,
                    modifiedAt: new Date(st.mtimeMs).toISOString(),
                });
            }
            continue;
        }
        if (!entry.isDirectory()) continue;
        // Walk each top-level directory while also capturing heavy nested files.
        let dirBytes = 0;
        let dirMtimeMs = 0;
        const dirStat = await safeLstat(fullPath);
        if (dirStat !== null && !dirStat.isSymbolicLink()) dirMtimeMs = dirStat.mtimeMs;
        const stack: Array<{ readonly abs: string; readonly rel: string }> = [{ abs: fullPath, rel: entry.name }];
        while (stack.length > 0) {
            const current = stack.pop()!;
            if (VIRTUAL_KERNEL_ROOTS.has(current.abs)) continue;
            let children;
            try {
                children = await readdir(current.abs, { withFileTypes: true });
            } catch (cause) {
                if (isIgnorableFsErrno(errnoCode(cause))) continue;
                throw cause;
            }
            for (const child of children) {
                if (child.isSymbolicLink()) continue;
                const childAbs = join(current.abs, child.name);
                if (VIRTUAL_KERNEL_ROOTS.has(childAbs)) continue;
                const childRel = `${current.rel}/${child.name}`;
                if (child.isDirectory()) {
                    stack.push({ abs: childAbs, rel: childRel });
                    continue;
                }
                if (!child.isFile()) continue;
                const st = await safeLstat(childAbs);
                if (st === null || st.isSymbolicLink() || !st.isFile()) continue;
                const key = inodeKey(st);
                if (inodeSizes.has(key)) continue;
                inodeSizes.set(key, st.size);
                dirBytes += st.size;
                if (st.mtimeMs > dirMtimeMs) dirMtimeMs = st.mtimeMs;
                if (st.size > 0) {
                    nestedLargestFiles.push({
                        kind: "file",
                        path: childRel,
                        bytes: st.size,
                        modifiedAt: new Date(st.mtimeMs).toISOString(),
                    });
                }
            }
        }
        totalBytes += dirBytes;
        if (dirBytes > 0) {
            topItems.push({
                kind: "dir",
                path: `${entry.name}/`,
                bytes: dirBytes,
                modifiedAt: new Date(dirMtimeMs > 0 ? dirMtimeMs : measuredAtMs).toISOString(),
            });
        }
    }

    // Keep top-level directories/files first, plus any individual nested files that represent
    // notable storage weight inside folders (without crowding out top-level dirs).
    const sortedDirsAndFiles = topItems.toSorted((a, b) => b.bytes - a.bytes || a.path.localeCompare(b.path));
    const sortedNested = nestedLargestFiles
        .toSorted((a, b) => b.bytes - a.bytes || a.path.localeCompare(b.path))
        .slice(0, Math.max(4, Math.floor(TOP_PATHS_LIMIT / 2)));
    const combined = [...sortedDirsAndFiles.slice(0, TOP_PATHS_LIMIT)];
    const existing = new Set(combined.map((item) => item.path));
    for (const file of sortedNested) {
        if (combined.length >= TOP_PATHS_LIMIT * 2) break;
        if (!existing.has(file.path)) {
            combined.push(file);
            existing.add(file.path);
        }
    }
    const topPaths = combined
        .toSorted((a, b) => b.bytes - a.bytes || a.path.localeCompare(b.path))
        .slice(0, TOP_PATHS_LIMIT);

    return { totalBytes, topPaths, inodeSizes, measuredAtMs };
};

export const classifyStorageState = (
    usedBytes: number,
    quotaBytes: number | null,
    pressureThreshold: number,
): { readonly state: StorageQuotaState; readonly percent: number | null } => {
    if (quotaBytes === null || quotaBytes <= 0) {
        return { state: "unlimited", percent: null };
    }
    const percent = Math.floor((usedBytes * 100) / quotaBytes);
    if (usedBytes >= quotaBytes) {
        return { state: "exceeded", percent };
    }
    if (usedBytes >= Math.floor(quotaBytes * pressureThreshold)) {
        return { state: "pressure", percent };
    }
    return { state: "normal", percent };
};

export const storagePolicy = (env: NodeJS.ProcessEnv = process.env): StoragePolicy => {
    const quotaBytes = Knob.integer("PLURNK_SERVICE_STORAGE_QUOTA_BYTES", -1, env);
    if (quotaBytes === 0) {
        throw new ConfigurationError(
            "PLURNK_SERVICE_STORAGE_QUOTA_BYTES",
            "PLURNK_SERVICE_STORAGE_QUOTA_BYTES must be -1 (unlimited) or a positive integer byte count; got 0.",
        );
    }
    const scope = Knob.choice("PLURNK_SERVICE_STORAGE_QUOTA_SCOPE", ["auto", "state", "all"], env);
    const pressureThreshold = Knob.percent("PLURNK_SERVICE_STORAGE_PRESSURE", env);
    const largestItems = Knob.integer("PLURNK_SERVICE_STORAGE_LARGEST_ITEMS", 0, env);
    const headroomBytes = Knob.integer("PLURNK_SERVICE_STORAGE_HEADROOM_BYTES", 0, env);
    const workspaceQuotaBytes = Knob.integer("PLURNK_SERVICE_WORKSPACE_QUOTA_BYTES", -1, env);
    if (workspaceQuotaBytes === 0) {
        throw new ConfigurationError(
            "PLURNK_SERVICE_WORKSPACE_QUOTA_BYTES",
            "PLURNK_SERVICE_WORKSPACE_QUOTA_BYTES must be -1 (unlimited) or a positive integer byte count; got 0.",
        );
    }
    const journalSizeLimit = Knob.integer("PLURNK_SERVICE_SQLITE_JOURNAL_SIZE_LIMIT", -1, env);
    return {
        quotaBytes,
        scope,
        pressureThreshold,
        largestItems,
        headroomBytes,
        workspaceQuotaBytes,
        journalSizeLimit,
    };
};

export const effectiveJournalSizeLimit = (policy: StoragePolicy): number => {
    if (policy.journalSizeLimit >= 0) return policy.journalSizeLimit;
    if (policy.quotaBytes > 0) {
        return Math.min(AUTO_JOURNAL_CEILING_BYTES, Math.max(AUTO_JOURNAL_FLOOR_BYTES, Math.floor(policy.quotaBytes * 0.1)));
    }
    return -1;
};

const storageQuotaExceededProblem = (args: {
    readonly usedBytes: number;
    readonly quotaBytes: number;
    readonly percent: number;
    readonly workspaceId?: number;
    readonly workspaceName?: string;
    readonly operation?: string;
}): ProblemDetails => {
    const scopeLabel = args.workspaceName !== undefined
        ? `Workspace '${args.workspaceName}' storage usage`
        : "Storage usage";
    const detail = `${scopeLabel} (${formatBytes(args.usedBytes)}) meets or exceeds the ${formatBytes(args.quotaBytes)} quota.`;
    return Problems.create(
        "storage",
        "quota-exceeded",
        507,
        detail,
        {
            usedBytes: args.usedBytes,
            quotaBytes: args.quotaBytes,
            percent: args.percent,
            ...(args.workspaceId === undefined ? {} : { workspaceId: args.workspaceId }),
            ...(args.operation === undefined ? {} : { operation: args.operation }),
            retryable: false,
        },
        { title: "Storage Quota Exceeded" },
    );
};

export default class StorageAccounting {
    readonly #db: Db;
    readonly #hostPaths: HostPaths;
    readonly #dbPath: string | undefined;
    readonly #retention: () => Retention | null;
    readonly #notifyChanged: (payload: StorageChangedNotification) => void;
    readonly #fsCache = new Map<string, WorkspaceFsScan>();
    #inFlightReclaim: Promise<void> | null = null;
    #lastAutoReclaimMs = 0;
    #pendingContentCollection = false;
    #appliedQuotaBytes: number | undefined;
    #appliedJournalLimit: number | undefined;
    #lastObservedState: {
        state: StorageQuotaState;
        usedBytes: number;
        quotaBytes: number | null;
        reclaimableBytes: number;
        workspaceStates: ReadonlyMap<number, { readonly state: StorageQuotaState; readonly quotaBytes: number | null }>;
    } | null = null;

    constructor(args: {
        readonly db: Db;
        readonly hostPaths: HostPaths;
        readonly dbPath?: string;
        readonly retention: () => Retention | null;
        readonly notifyChanged?: (payload: StorageChangedNotification) => void;
    }) {
        this.#db = args.db;
        this.#hostPaths = args.hostPaths;
        this.#dbPath = args.dbPath;
        this.#retention = args.retention;
        this.#notifyChanged = args.notifyChanged ?? (() => {});
    }

    static validateConfiguration(env: NodeJS.ProcessEnv = process.env): StoragePolicy {
        return storagePolicy(env);
    }

    invalidateWorkspaceFs(projectRoot?: string | null): void {
        if (projectRoot === undefined || projectRoot === null) {
            this.#fsCache.clear();
            return;
        }
        this.#fsCache.delete(projectRoot);
    }

    invalidateAll(): void {
        this.#fsCache.clear();
    }

    // {§storage-quota} Apply PRAGMA journal_size_limit and, when quota is active without an
    // explicit PLURNK_SERVICE_SQLITE_MAX_PAGE_COUNT, derive a defense-in-depth max_page_count
    // above quota + headroom so conversational and cleanup turns never hit SQLITE_FULL.
    async applySqliteLimits(env: NodeJS.ProcessEnv = process.env): Promise<{
        readonly journalSizeLimit: number;
        readonly maxPageCount: number | null;
    }> {
        const policy = storagePolicy(env);
        const journalLimit = effectiveJournalSizeLimit(policy);
        await this.#db.storage_set_journal_size_limit({ limit: journalLimit });

        const explicitMaxPages = env.PLURNK_SERVICE_SQLITE_MAX_PAGE_COUNT?.trim();
        let appliedMaxPages: number | null = null;
        if ((explicitMaxPages === undefined || explicitMaxPages.length === 0) && policy.quotaBytes > 0) {
            const pageRow = await this.#db.retention_page_counts.get<{ pages: number; free: number; pageSize: number }>({});
            const pageSize = pageRow?.pageSize ?? 4096;
            const currentBytes = (pageRow?.pages ?? 0) * pageSize;
            const ceilingBytes = Math.max(policy.quotaBytes, currentBytes) + policy.headroomBytes;
            appliedMaxPages = Math.max(1, Math.ceil(ceilingBytes / pageSize));
            await this.#db.storage_set_max_page_count({ pages: appliedMaxPages });
        }
        this.#appliedQuotaBytes = policy.quotaBytes;
        this.#appliedJournalLimit = journalLimit;
        return { journalSizeLimit: journalLimit, maxPageCount: appliedMaxPages };
    }

    async #syncSqliteLimitsIfChanged(env: NodeJS.ProcessEnv): Promise<void> {
        const policy = storagePolicy(env);
        const desiredJournalLimit = effectiveJournalSizeLimit(policy);
        if (this.#appliedQuotaBytes !== policy.quotaBytes || this.#appliedJournalLimit !== desiredJournalLimit) {
            await this.applySqliteLimits(env);
        }
    }

    async #databaseMetrics(): Promise<{
        readonly databaseBytes: number;
        readonly freelistBytes: number;
        readonly walBytes: number;
        readonly dbInodes: readonly string[];
    }> {
        const pageRow = await this.#db.retention_page_counts.get<{ pages: number; free: number; pageSize: number }>({});
        const pageSize = pageRow?.pageSize ?? 4096;
        const pageCount = pageRow?.pages ?? 0;
        const freelistCount = pageRow?.free ?? 0;
        const freelistBytes = freelistCount * pageSize;
        const logicalLiveBytes = Math.max(0, (pageCount - freelistCount) * pageSize);

        if (this.#dbPath === undefined || this.#dbPath === ":memory:") {
            return {
                databaseBytes: logicalLiveBytes,
                freelistBytes,
                walBytes: 0,
                dbInodes: [],
            };
        }

        const [mainStat, walStat, shmStat] = await Promise.all([
            safeLstat(this.#dbPath),
            safeLstat(`${this.#dbPath}-wal`),
            safeLstat(`${this.#dbPath}-shm`),
        ]);
        const dbInodes: string[] = [];
        for (const st of [mainStat, walStat, shmStat]) {
            if (st !== null) dbInodes.push(inodeKey(st));
        }
        const physicalMainBytes = mainStat !== null && mainStat.isFile() ? mainStat.size : pageCount * pageSize;
        const databaseBytes = Math.max(0, physicalMainBytes - freelistBytes);
        const walBytes =
            (walStat !== null && walStat.isFile() ? walStat.size : 0)
            + (shmStat !== null && shmStat.isFile() ? shmStat.size : 0);

        return { databaseBytes, freelistBytes, walBytes, dbInodes };
    }

    async #measureStateDir(seenInodes: Set<string>, env: NodeJS.ProcessEnv): Promise<{
        readonly totalStateBytes: number;
        readonly perStorageKeyBytes: Map<string, number>;
    }> {
        const perStorageKeyBytes = new Map<string, number>();
        let totalStateBytes = 0;

        // Walk workspace state subdirectories first so we attribute each workspace's stateDir bytes cleanly.
        const workspacesStateDir = join(this.#hostPaths.stateDir, "workspaces");
        const wsStateStat = await safeLstat(workspacesStateDir);
        if (wsStateStat !== null && wsStateStat.isDirectory()) {
            let entries: Dirent[];
            try {
                entries = await readdir(workspacesStateDir, { withFileTypes: true });
            } catch {
                entries = [];
            }
            for (const entry of entries) {
                if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
                const { bytes } = await walkDirectoryBytes(join(workspacesStateDir, entry.name), seenInodes);
                perStorageKeyBytes.set(entry.name, bytes);
                totalStateBytes += bytes;
            }
        }

        // {§host-resource-cache} Shared read-only host caches (host.db, models.db) are host-wide
        // rebuildable caches, never billed against an individual tenant's storage quota (#1712).
        for (const sharedBase of [this.#hostPaths.hostCacheFile, this.#hostPaths.modelsCacheFile]) {
            for (const candidate of [sharedBase, `${sharedBase}-wal`, `${sharedBase}-shm`]) {
                const st = await safeLstat(candidate);
                if (st !== null && st.isFile()) seenInodes.add(inodeKey(st));
            }
        }

        // Measure remaining daemon stateDir, cacheDir, and explicit/private execScratch (never global /tmp).
        const roots: string[] = [this.#hostPaths.stateDir, this.#hostPaths.cacheDir];
        const explicitScratch = env[ExecScratch.KNOB];
        if ((explicitScratch !== undefined && explicitScratch.length > 0) || this.#hostPaths.runtimeDir !== null) {
            try {
                roots.push(ExecScratch.directory(env, this.#hostPaths));
            } catch {
                // Invalid scratch config is reported by Exec.validateConfiguration.
            }
        }

        const visitedRoots = new Set<string>();
        for (const dir of roots) {
            const resolved = await safeRealpath(dir);
            if (resolved === null || visitedRoots.has(resolved)) continue;
            visitedRoots.add(resolved);
            const { bytes } = await walkDirectoryBytes(resolved, seenInodes);
            totalStateBytes += bytes;
        }

        return { totalStateBytes, perStorageKeyBytes };
    }

    async #workspaceFilesInScope(
        projectRoot: string | null,
        policy: StoragePolicy,
        rootPolicy: ReturnType<typeof ProjectRootPolicy.parse>,
    ): Promise<boolean> {
        if (projectRoot === null) return false;
        if (policy.scope === "state") return false;
        if (policy.scope === "all") return true;
        // policy.scope === "auto"
        if (rootPolicy.mode !== "confined") return false;
        return ProjectRootPolicy.isWithinDirectory(rootPolicy.base, projectRoot);
    }

    async #scanWorkspaceFs(
        projectRoot: string,
        refresh: boolean,
    ): Promise<WorkspaceFsScan> {
        const cached = this.#fsCache.get(projectRoot);
        if (!refresh && cached !== undefined && Date.now() - cached.measuredAtMs < FS_CACHE_TTL_MS) {
            return cached;
        }
        const scan = await scanWorkspaceFilesystem(projectRoot);
        this.#fsCache.set(projectRoot, scan);
        return scan;
    }

    async #effectiveWorkspaceQuota(workspaceId: number, env: NodeJS.ProcessEnv): Promise<number | null> {
        const raw = await WorkspaceConfig.readEffectiveKey(
            this.#db,
            workspaceId,
            "PLURNK_SERVICE_WORKSPACE_QUOTA_BYTES",
            env,
        );
        if (raw === undefined || raw.trim() === "") return null;
        const parsed = Number.parseInt(raw, 10);
        return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
    }

    async #measure(options: {
        readonly workspaceId?: number;
        readonly callerSessionId?: number;
        readonly refresh?: boolean;
        readonly env?: NodeJS.ProcessEnv;
    } = {}): Promise<MeasuredStorage> {
        const env = options.env ?? process.env;
        const refresh = options.refresh === true;
        const policy = storagePolicy(env);
        let rootPolicy: ReturnType<typeof ProjectRootPolicy.parse>;
        try {
            rootPolicy = ProjectRootPolicy.parse(env, this.#hostPaths.home);
        } catch {
            rootPolicy = { mode: "none", base: null };
        }

        const dbMetrics = await this.#databaseMetrics();
        const seenInodes = new Set<string>(dbMetrics.dbInodes);
        const { totalStateBytes, perStorageKeyBytes } = await this.#measureStateDir(seenInodes, env);

        const [workspaceRows, daemonBuckets] = await Promise.all([
            this.#db.storage_workspaces.all<WorkspaceRow>({}),
            this.#db.storage_daemon_buckets.get<DaemonBucketsRow>({}),
        ]);
        const workspaceSummaries: WorkspaceStorageSummary[] = [];
        const fsScansByWorkspaceId = new Map<number, WorkspaceFsScan>();
        const inScopeResolvedRoots = new Set<string>();
        let filesBytes = 0;

        const inScopeFlags = new Map<number, boolean>();
        for (const row of workspaceRows) {
            const inScope = await this.#workspaceFilesInScope(row.project_root, policy, rootPolicy);
            inScopeFlags.set(row.id, inScope);
            if (inScope && row.project_root !== null) {
                const resolved = await safeRealpath(row.project_root);
                if (resolved !== null) {
                    inScopeResolvedRoots.add(resolved);
                }
            }
        }

        for (const row of workspaceRows) {
            const filesInScope = inScopeFlags.get(row.id) === true;
            let wsFilesBytes = 0;
            if (row.project_root !== null && filesInScope) {
                const scan = await this.#scanWorkspaceFs(row.project_root, refresh);
                fsScansByWorkspaceId.set(row.id, scan);
                wsFilesBytes = scan.totalBytes;
                if (filesInScope) {
                    for (const [inode, size] of scan.inodeSizes) {
                        if (seenInodes.has(inode)) continue;
                        seenInodes.add(inode);
                        filesBytes += size;
                    }
                }
            }

            const wsStateBytes = row.storage_key !== null ? (perStorageKeyBytes.get(row.storage_key) ?? 0) : 0;
            const wsDbBytes = Math.max(0, row.db_bytes || 0);
            const wsNonFileBytes = wsDbBytes + wsStateBytes;
            const wsExtendedBytes = Math.min(Math.max(0, row.extended_bytes || 0), wsNonFileBytes);
            const wsSessionsBytes = Math.min(Math.max(0, row.sessions_bytes || 0), Math.max(0, wsNonFileBytes - wsExtendedBytes));
            const wsOtherBytes = Math.max(0, wsNonFileBytes - wsExtendedBytes - wsSessionsBytes);
            const wsTotalBytes = wsNonFileBytes + (filesInScope ? wsFilesBytes : 0);
            const wsQuotaBytes = await this.#effectiveWorkspaceQuota(row.id, env);
            const wsClass = classifyStorageState(wsTotalBytes, wsQuotaBytes, policy.pressureThreshold);

            workspaceSummaries.push({
                id: row.id,
                name: row.name,
                projectRoot: row.project_root,
                projectLabel: row.project_root === null ? null : this.#hostPaths.abbreviateUserPath(row.project_root),
                archived: row.archived_at !== null,
                updatedAt: row.updated_at,
                filesInScope,
                filesBytes: wsFilesBytes,
                extendedBytes: wsExtendedBytes,
                sessionsBytes: wsSessionsBytes,
                otherBytes: wsOtherBytes,
                totalBytes: wsTotalBytes,
                quotaBytes: wsQuotaBytes,
                state: wsClass.state,
                percent: wsClass.percent,
            });
        }

        // In confined `auto` or `all` mode, count any unmanaged stray files directly inside projectRootBase too
        // while skipping already-measured workspace roots so cached workspace scans are never double-counted.
        if (policy.scope !== "state" && rootPolicy.mode === "confined") {
            const resolvedBase = await safeRealpath(rootPolicy.base);
            if (resolvedBase !== null && !inScopeResolvedRoots.has(resolvedBase)) {
                const stray = await walkDirectoryBytes(resolvedBase, seenInodes, inScopeResolvedRoots);
                filesBytes += stray.bytes;
            }
        }

        const physicalUsedBytes =
            dbMetrics.databaseBytes
            + dbMetrics.freelistBytes
            + dbMetrics.walBytes
            + totalStateBytes
            + filesBytes;
        const physicalNonFileBytes = Math.max(0, physicalUsedBytes - filesBytes);
        const extendedBytes = Math.min(Math.max(0, daemonBuckets?.extended_bytes ?? 0), physicalNonFileBytes);
        const physicalSessionsBytes = Math.min(Math.max(0, daemonBuckets?.sessions_bytes ?? 0), Math.max(0, physicalNonFileBytes - extendedBytes));
        const physicalOtherBytes = Math.max(0, physicalNonFileBytes - extendedBytes - physicalSessionsBytes);

        // {§storage-quota} Hidden recycle bin (#1713): exclusive bytes held only by retired (active=0)
        // completed-turn log rows and unreferenced ops/reasoning turn sources. Invisible on model views;
        // exposed as optional `binBytes` on operator surfaces.
        const binRow = await this.#db.storage_recycle_bin_bytes.get<{ bin_bytes: number }>({ workspace_id: null });
        const daemonBinBytes = Math.min(Math.max(0, binRow?.bin_bytes ?? 0), physicalNonFileBytes);
        const isModelView = options.callerSessionId !== undefined;
        const usedBytes = isModelView ? Math.max(0, physicalUsedBytes - daemonBinBytes) : physicalUsedBytes;
        const liveNonFileBytes = Math.max(0, usedBytes - filesBytes);
        const sessionsBytes = isModelView
            ? Math.min(Math.max(0, physicalSessionsBytes - daemonBinBytes), Math.max(0, liveNonFileBytes - extendedBytes))
            : physicalSessionsBytes;
        const otherBytes = isModelView
            ? Math.max(0, liveNonFileBytes - extendedBytes - sessionsBytes)
            : physicalOtherBytes;
        const breakdown: StorageBreakdown = {
            filesBytes,
            extendedBytes,
            sessionsBytes,
            otherBytes,
        };
        const quotaBytes = policy.quotaBytes > 0 ? policy.quotaBytes : null;
        const physicalClass = classifyStorageState(physicalUsedBytes, quotaBytes, policy.pressureThreshold);
        const { state, percent } = isModelView
            ? classifyStorageState(usedBytes, quotaBytes, policy.pressureThreshold)
            : physicalClass;
        const reclaimableBytes = dbMetrics.freelistBytes + (dbMetrics.walBytes > WAL_AUTO_RECLAIM_BYTES ? dbMetrics.walBytes : 0);
        let physicalWorkspaceState: StorageQuotaState | undefined;
        if (options.workspaceId !== undefined) {
            const wsIndex = workspaceSummaries.findIndex((w) => w.id === options.workspaceId);
            if (wsIndex >= 0) {
                const wsSummary = workspaceSummaries[wsIndex];
                physicalWorkspaceState = wsSummary.state;
                if (isModelView) {
                    const wsBinRow = await this.#db.storage_recycle_bin_bytes.get<{ bin_bytes: number }>({ workspace_id: options.workspaceId });
                    const wsBinBytes = Math.min(Math.max(0, wsBinRow?.bin_bytes ?? 0), Math.max(0, wsSummary.totalBytes - (wsSummary.filesInScope ? wsSummary.filesBytes : 0)));
                    if (wsBinBytes > 0) {
                        const liveWsTotal = Math.max(0, wsSummary.totalBytes - wsBinBytes);
                        const liveWsNonFile = Math.max(0, liveWsTotal - (wsSummary.filesInScope ? wsSummary.filesBytes : 0));
                        const liveWsSessions = Math.min(Math.max(0, wsSummary.sessionsBytes - wsBinBytes), Math.max(0, liveWsNonFile - wsSummary.extendedBytes));
                        const liveWsOther = Math.max(0, liveWsNonFile - wsSummary.extendedBytes - liveWsSessions);
                        const liveWsClass = classifyStorageState(liveWsTotal, wsSummary.quotaBytes, policy.pressureThreshold);
                        workspaceSummaries[wsIndex] = {
                            ...wsSummary,
                            sessionsBytes: liveWsSessions,
                            otherBytes: liveWsOther,
                            totalBytes: liveWsTotal,
                            state: liveWsClass.state,
                            percent: liveWsClass.percent,
                        };
                    }
                }
            }
        }
        let workspaceDetail: WorkspaceStorageDetail | undefined;
        let activeSessions: SessionStorageSummary[] = [];
        let activeTopEntries: StorageExtendedEntry[] = [];
        let activeExecEntries: StorageExtendedEntry[] = [];
        if (options.workspaceId !== undefined) {
            const summary = workspaceSummaries.find((w) => w.id === options.workspaceId);
            if (summary !== undefined) {
                const [sessionRows, entryRows, execRows] = await Promise.all([
                    this.#db.storage_workspace_sessions.all<SessionRow>({
                        workspace_id: options.workspaceId,
                    }),
                    this.#db.storage_workspace_extended_entries.all<ExtendedEntryRow>({
                        workspace_id: options.workspaceId,
                        limit: TOP_PATHS_LIMIT,
                    }),
                    this.#db.storage_workspace_exec_entries.all<ExtendedEntryRow & { readonly channel: string }>({
                        workspace_id: options.workspaceId,
                        limit: TOP_PATHS_LIMIT,
                    }),
                ]);
                activeSessions = sessionRows.map((s) => ({
                    id: s.id,
                    name: s.name,
                    title: s.title,
                    archived: s.archived_at !== null,
                    active: s.active === 1,
                    exclusiveBytes: Math.max(0, s.exclusive_bytes || 0),
                    totalBytes: Math.max(0, s.total_bytes || 0),
                    updatedAt: s.updated_at,
                }));
                activeTopEntries = entryRows
                    .filter((e) => (e.bytes || 0) > 0)
                    .map((e) => ({
                        path: renderAddress({ scheme: e.scheme, authority: e.authority, pathname: e.pathname }),
                        bytes: Math.max(0, e.bytes || 0),
                        updatedAt: e.updated_at,
                    }));
                activeExecEntries = execRows
                    .filter((e) => (e.bytes || 0) > 0)
                    .map((e) => ({
                        path: `${renderAddress({ scheme: e.scheme, authority: e.authority, pathname: e.pathname })}#${e.channel}`,
                        bytes: Math.max(0, e.bytes || 0),
                        updatedAt: e.updated_at,
                    }));
                const fsScan = fsScansByWorkspaceId.get(options.workspaceId);
                workspaceDetail = {
                    ...summary,
                    topPaths: [...(fsScan?.topPaths ?? [])],
                    topEntries: activeTopEntries,
                    sessions: activeSessions,
                };
            }
        }

        // Build ranked largest consumers.
        // Cross-workspace privacy invariant: when scoped to a workspaceId, expose file paths,
        // Extended Storage entries, settled exec outputs, and sessions ONLY for that active workspace,
        // and represent other workspaces solely as workspace-level rows.
        const candidates: StorageConsumerItem[] = [];
        if (workspaceDetail !== undefined) {
            if (workspaceDetail.filesInScope) {
                for (const entry of workspaceDetail.topPaths) {
                    candidates.push({
                        kind: entry.kind,
                        workspaceId: workspaceDetail.id,
                        workspace: workspaceDetail.name,
                        path: entry.path,
                        bytes: entry.bytes,
                        modifiedAt: entry.modifiedAt,
                    });
                }
            }
            for (const entry of [...activeTopEntries, ...activeExecEntries]) {
                candidates.push({
                    kind: "entry",
                    workspaceId: workspaceDetail.id,
                    workspace: workspaceDetail.name,
                    path: entry.path,
                    bytes: entry.bytes,
                    updatedAt: entry.updatedAt,
                });
            }
            let descendantSessionIds: ReadonlySet<number> | null = null;
            if (options.callerSessionId !== undefined) {
                const descendantRows = await this.#db.storage_session_descendants.all<{ id: number }>({
                    workspace_id: workspaceDetail.id,
                    session_id: options.callerSessionId,
                });
                descendantSessionIds = new Set(descendantRows.map((row) => row.id));
            }
            for (const sess of activeSessions) {
                if (descendantSessionIds !== null && (sess.active || !descendantSessionIds.has(sess.id))) continue;
                const sessionBytes = sess.exclusiveBytes > 0 ? sess.exclusiveBytes : sess.totalBytes;
                if (sessionBytes <= 0) continue;
                candidates.push({
                    kind: "session",
                    workspaceId: workspaceDetail.id,
                    workspace: workspaceDetail.name,
                    sessionId: sess.id,
                    session: sess.name,
                    archived: sess.archived,
                    bytes: sessionBytes,
                    updatedAt: sess.updatedAt,
                });
            }
            for (const other of workspaceSummaries) {
                if (other.id === workspaceDetail.id || other.totalBytes <= 0) continue;
                candidates.push({
                    kind: "workspace",
                    workspaceId: other.id,
                    workspace: other.name,
                    archived: other.archived,
                    bytes: other.totalBytes,
                    updatedAt: other.updatedAt,
                });
            }
        } else {
            for (const ws of workspaceSummaries) {
                if (ws.totalBytes <= 0) continue;
                candidates.push({
                    kind: "workspace",
                    workspaceId: ws.id,
                    workspace: ws.name,
                    archived: ws.archived,
                    bytes: ws.totalBytes,
                    updatedAt: ws.updatedAt,
                });
            }
        }

        const largestLimit = Math.max(0, policy.largestItems);
        const largest = candidates
            .toSorted((a, b) => b.bytes - a.bytes || a.workspace.localeCompare(b.workspace) || (a.path ?? a.session ?? "").localeCompare(b.path ?? b.session ?? ""))
            .slice(0, largestLimit);

        const sortedWorkspaces = workspaceSummaries.toSorted((a, b) => b.totalBytes - a.totalBytes || a.id - b.id);

        const status = Validator.assertServiceStorageStatus({
            state,
            scope: policy.scope,
            quotaBytes,
            pressureThreshold: policy.pressureThreshold,
            headroomBytes: policy.headroomBytes,
            usedBytes,
            percent,
            reclaimableBytes,
            ...(isModelView ? {} : { binBytes: daemonBinBytes }),
            breakdown,
            workspaces: sortedWorkspaces,
            largest,
            ...(workspaceDetail === undefined ? {} : { workspace: workspaceDetail }),
            measuredAt: new Date().toISOString(),
        });

        return {
            status,
            freelistBytes: dbMetrics.freelistBytes,
            walBytes: dbMetrics.walBytes,
            binBytes: daemonBinBytes,
            physicalUsedBytes,
            physicalState: physicalClass.state,
            ...(physicalWorkspaceState === undefined ? {} : { physicalWorkspaceState }),
        };
    }

    #maybeEmitChange(status: ServiceStorageStatus, force = false): void {
        const prev = this.#lastObservedState;
        const nextWorkspaceStates = new Map<number, { readonly state: StorageQuotaState; readonly quotaBytes: number | null }>();
        let workspaceTransitioned = false;
        let anyWorkspacePressured = false;
        let changedWorkspaceId: number | undefined = status.workspace?.id;

        for (const ws of status.workspaces) {
            nextWorkspaceStates.set(ws.id, { state: ws.state, quotaBytes: ws.quotaBytes });
            if (ws.state === "pressure" || ws.state === "exceeded") {
                anyWorkspacePressured = true;
            }
            const prevWs = prev?.workspaceStates.get(ws.id);
            if (prevWs === undefined) {
                if (prev !== null && (ws.state === "pressure" || ws.state === "exceeded")) {
                    workspaceTransitioned = true;
                    changedWorkspaceId ??= ws.id;
                }
            } else if (prevWs.state !== ws.state || prevWs.quotaBytes !== ws.quotaBytes) {
                workspaceTransitioned = true;
                changedWorkspaceId ??= ws.id;
            }
        }
        if (prev !== null && !workspaceTransitioned) {
            for (const [wsId, prevWs] of prev.workspaceStates) {
                if (!nextWorkspaceStates.has(wsId) && (prevWs.state === "pressure" || prevWs.state === "exceeded")) {
                    workspaceTransitioned = true;
                    changedWorkspaceId ??= wsId;
                    break;
                }
            }
        }

        const transitioned =
            force
            || prev === null
            || prev.state !== status.state
            || prev.quotaBytes !== status.quotaBytes
            || workspaceTransitioned;
        this.#lastObservedState = {
            state: status.state,
            usedBytes: status.usedBytes,
            quotaBytes: status.quotaBytes,
            reclaimableBytes: status.reclaimableBytes,
            workspaceStates: nextWorkspaceStates,
        };
        if (transitioned && (force || prev !== null || status.state === "pressure" || status.state === "exceeded" || anyWorkspacePressured)) {
            this.#notifyChanged({
                state: status.state,
                usedBytes: status.usedBytes,
                quotaBytes: status.quotaBytes,
                percent: status.percent,
                reclaimableBytes: status.reclaimableBytes,
                ...(changedWorkspaceId === undefined ? {} : { workspaceId: changedWorkspaceId }),
            });
        }
    }

    async #coalescedAutoReclaim(options: {
        readonly bypassCooldown?: boolean;
        readonly aggressiveStreamTrim?: boolean;
        readonly emergencyForensicDrain?: boolean;
        readonly workspaceId?: number;
    } = {}): Promise<boolean> {
        const bypassCooldown = options.bypassCooldown === true;
        const aggressiveStreamTrim = options.aggressiveStreamTrim === true;
        const emergencyForensicDrain = options.emergencyForensicDrain === true;
        if (this.#inFlightReclaim !== null) {
            await this.#inFlightReclaim;
            if (!bypassCooldown && !aggressiveStreamTrim && !emergencyForensicDrain) return true;
        }
        const now = Date.now();
        if (!bypassCooldown && now - this.#lastAutoReclaimMs < AUTO_RECLAIM_COOLDOWN_MS) {
            return false;
        }
        const retention = this.#retention();
        if (retention === null) return false;
        const run = (async () => {
            this.#lastAutoReclaimMs = Date.now();
            await retention.run(undefined, {
                forceVacuum: true,
                waitForIdle: false,
                aggressiveStreamTrim,
                pressure: true,
                emergencyForensicDrain,
                ...(options.workspaceId === undefined ? {} : { workspaceId: options.workspaceId }),
                onCollected: () => { this.#pendingContentCollection = false; },
            });
        })();
        this.#inFlightReclaim = run;
        try {
            await run;
            return true;
        } finally {
            if (this.#inFlightReclaim === run) this.#inFlightReclaim = null;
        }
    }
    // SearchIndex warming while daemon or workspace storage is pressured/exceeded (#1712).
    isPressured(workspaceId?: number): boolean {
        const state = this.#lastObservedState;
        if (state === null) return false;
        if (state.state === "pressure" || state.state === "exceeded") return true;
        if (workspaceId !== undefined) {
            const ws = state.workspaceStates.get(workspaceId);
            if (ws?.state === "pressure" || ws?.state === "exceeded") return true;
        }
        return false;
    }

    // {§storage-quota} Note that a file or entry deletion may have orphaned content rows;
    // when a quota is active and usage is already pressured or exceeded, immediately collect
    // and broadcast the updated gauge so subsequent same-turn reads and writes see freed bytes.
    async noteContentDeletion(options: { readonly workspaceId?: number } = {}): Promise<void> {
        this.#pendingContentCollection = true;
        const policy = storagePolicy();
        const hasDaemonQuota = policy.quotaBytes > 0;
        const hasWorkspaceQuota = options.workspaceId !== undefined
            && (await this.#effectiveWorkspaceQuota(options.workspaceId, process.env)) !== null;
        if (!hasDaemonQuota && !hasWorkspaceQuota) return;
        if (this.#lastObservedState === null) {
            const measured = await this.#measure({ workspaceId: options.workspaceId, refresh: false });
            this.#maybeEmitChange(measured.status, false);
        }
        const daemonState = this.#lastObservedState?.state;
        const wsState = options.workspaceId === undefined
            ? undefined
            : this.#lastObservedState?.workspaceStates.get(options.workspaceId)?.state;
        if (
            daemonState === "pressure"
            || daemonState === "exceeded"
            || wsState === "pressure"
            || wsState === "exceeded"
        ) {
            await this.collectAfterDeletion(options.workspaceId);
        }
    }

    // {§storage-quota} Fast-path per-turn model packet gauge probe: returns null without DB or
    // filesystem measurement when neither daemon nor workspace quota is active (unless clearing
    // a previously observed active quota).
    async packetStatus(options: {
        readonly workspaceId: number;
        readonly callerSessionId?: number;
        readonly env?: NodeJS.ProcessEnv;
    }): Promise<ServiceStorageStatus | null> {
        const env = options.env ?? process.env;
        const policy = storagePolicy(env);
        const hasDaemonQuota = policy.quotaBytes > 0;
        const hasWorkspaceQuota = (await this.#effectiveWorkspaceQuota(options.workspaceId, env)) !== null;
        const prevHadQuota =
            this.#lastObservedState !== null
            && (this.#lastObservedState.quotaBytes !== null
                || (this.#lastObservedState.workspaceStates.get(options.workspaceId)?.quotaBytes ?? null) !== null);
        if (!hasDaemonQuota && !hasWorkspaceQuota && !prevHadQuota) {
            return null;
        }
        return this.status({
            workspaceId: options.workspaceId,
            ...(options.callerSessionId === undefined ? {} : { callerSessionId: options.callerSessionId }),
            env,
        });
    }

    async status(options: {
        readonly workspaceId?: number;
        readonly callerSessionId?: number;
        readonly refresh?: boolean;
        readonly autoReclaimOnPressure?: boolean;
        readonly readOnly?: boolean;
        readonly env?: NodeJS.ProcessEnv;
    } = {}): Promise<ServiceStorageStatus> {
        if (options.readOnly !== true) {
            await this.#syncSqliteLimitsIfChanged(options.env ?? process.env);
        }
        let measured = await this.#measure(options);
        if (options.readOnly === true) {
            return measured.status;
        }
        const physicalExceeded =
            measured.physicalState === "exceeded"
            || measured.physicalWorkspaceState === "exceeded";
        const exceeded =
            physicalExceeded
            || measured.status.state === "exceeded"
            || measured.status.workspace?.state === "exceeded";
        const pressured =
            exceeded
            || measured.physicalState === "pressure"
            || measured.physicalWorkspaceState === "pressure"
            || measured.status.state === "pressure"
            || measured.status.workspace?.state === "pressure";
        if (
            options.autoReclaimOnPressure !== false
            && pressured
            && (measured.freelistBytes > 0 || measured.walBytes > WAL_AUTO_RECLAIM_BYTES || this.#pendingContentCollection || this.#retention() !== null)
        ) {
            const daemonPressured =
                measured.physicalState === "pressure"
                || measured.physicalState === "exceeded"
                || measured.status.state === "pressure"
                || measured.status.state === "exceeded";
            const scopedWs = daemonPressured || options.workspaceId === undefined ? {} : { workspaceId: options.workspaceId };
            const ran = await this.#coalescedAutoReclaim({
                bypassCooldown: exceeded || this.#pendingContentCollection,
                aggressiveStreamTrim: false,
                ...scopedWs,
            });
            if (ran) {
                measured = await this.#measure({ ...options, refresh: true });
            }
            // {§storage-quota} If physical bytes still exceed the hard ceiling and retired rows sit in
            // the hidden recycle bin, purge oldest-killed bin rows proactively without trimming streams (#1713).
            const stillPhysicalExceeded =
                measured.physicalState === "exceeded"
                || measured.physicalWorkspaceState === "exceeded";
            const retention = this.#retention();
            if (stillPhysicalExceeded && measured.binBytes > 0 && retention !== null) {
                const purged = await retention.purgeRecycleBin({
                    limit: 64,
                    waitForIdle: false,
                    ...scopedWs,
                    onCollected: () => { this.#pendingContentCollection = false; },
                });
                if (purged.purgedLogs > 0 || purged.purgedSources > 0) {
                    measured = await this.#measure({ ...options, refresh: true });
                }
            }
        }
        this.#maybeEmitChange(measured.status, false);
        return measured.status;
    }

    async reclaim(): Promise<ServiceStorageReclaimResult> {
        const before = await this.#measure({ refresh: true });
        const retention = this.#retention();
        let report = {
            retiredPackets: 0,
            retiredResponses: 0,
            evictedStreamSegments: 0,
            collectedItems: 0,
            collectedDerivations: 0,
            collectedContents: 0,
            reclaimedPages: 0,
        };
        if (retention !== null) {
            const underQuotaPressure =
                before.status.state === "pressure"
                || before.status.state === "exceeded"
                || before.status.workspaces.some((w) => w.state === "pressure" || w.state === "exceeded");
            report = await retention.run(Date.now(), {
                forceVacuum: true,
                waitForIdle: true,
                pressure: underQuotaPressure,
                onCollected: () => { this.#pendingContentCollection = false; },
            });
        }
        this.#fsCache.clear();
        const after = await this.#measure({ refresh: true });
        this.#maybeEmitChange(after.status, true);
        return Validator.assertServiceStorageReclaimResult({
            bytesBefore: before.status.usedBytes,
            bytesAfter: after.status.usedBytes,
            reclaimedBytes: Math.max(0, before.status.usedBytes - after.status.usedBytes),
            retiredPackets: report.retiredPackets,
            retiredResponses: report.retiredResponses,
            collectedItems: report.collectedItems,
            collectedDerivations: report.collectedDerivations,
            collectedContents: report.collectedContents,
            reclaimedPages: report.reclaimedPages,
            status: after.status,
        });
    }

    async collectAfterDeletion(workspaceId?: number, bytesBefore?: number): Promise<{ readonly reclaimedBytes: number; readonly status: ServiceStorageStatus }> {
        const beforeBytes = bytesBefore ?? (await this.#measure({ refresh: true })).status.usedBytes;
        const retention = this.#retention();
        if (retention !== null) {
            await retention.collectAndReclaim({
                forceVacuum: true,
                waitForIdle: true,
                onCollected: () => { this.#pendingContentCollection = false; },
            });
        }
        this.#fsCache.clear();
        const after = await this.#measure({ workspaceId, refresh: true });
        this.#maybeEmitChange(after.status, true);
        return {
            reclaimedBytes: Math.max(0, beforeBytes - after.status.usedBytes),
            status: after.status,
        };
    }

    // {§storage-quota} Pre-write admission gate: returns null when admitted or a typed 507
    // Problem when daemon or workspace quota is exceeded (after one emergency auto-reclaim pass).
    async checkWriteAdmission(check: StorageWriteCheck): Promise<ProblemDetails | null> {
        const policy = storagePolicy();
        const delta = Math.max(0, Math.floor(check.estimatedDeltaBytes ?? 0));
        const hasDaemonQuota = policy.quotaBytes > 0;
        let hasWorkspaceQuota = false;
        if (check.workspaceId !== undefined) {
            hasWorkspaceQuota = (await this.#effectiveWorkspaceQuota(check.workspaceId, process.env)) !== null;
        }
        if (!hasDaemonQuota && !hasWorkspaceQuota) return null;

        let measured = await this.#measure({ workspaceId: check.workspaceId, refresh: false });
        const exceedsDaemon = (s: ServiceStorageStatus): boolean =>
            s.quotaBytes !== null && (s.usedBytes >= s.quotaBytes || s.usedBytes + delta > s.quotaBytes);
        const exceedsWorkspace = (s: ServiceStorageStatus): boolean =>
            s.workspace !== undefined
            && s.workspace.quotaBytes !== null
            && (s.workspace.totalBytes >= s.workspace.quotaBytes || s.workspace.totalBytes + delta > s.workspace.quotaBytes);

        if (!exceedsDaemon(measured.status) && !exceedsWorkspace(measured.status)) {
            this.#maybeEmitChange(measured.status, false);
            return null;
        }

        // {§storage-quota} Unified physical-ceiling purge ladder before refusing with 507 (#1712, #1713):
        //   Step 1: expire forensic tails + evict cold reproducible derivations + FTS5 optimize/vacuum.
        //   Step 2: purge oldest-killed hidden recycle-bin rows (active=0 log rows + unreferenced ops/reasoning)
        //           in FIFO kill order until physical bytes fit or the bin empties.
        //   Step 3: only if still over quota, run aggressive sealed-stream head-segment trim.
        //   Step 4: refuse 507 only when live bytes still exceed the ceiling.
        const daemonExceeded = exceedsDaemon(measured.status);
        const scopedWorkspace = daemonExceeded || check.workspaceId === undefined ? {} : { workspaceId: check.workspaceId };
        const retention = this.#retention();
        if (measured.freelistBytes > 0 || measured.walBytes > WAL_AUTO_RECLAIM_BYTES || retention !== null) {
            await this.#coalescedAutoReclaim({
                bypassCooldown: true,
                aggressiveStreamTrim: false,
                emergencyForensicDrain: true,
                ...scopedWorkspace,
            });
            measured = await this.#measure({ workspaceId: check.workspaceId, refresh: true });
            if ((exceedsDaemon(measured.status) || exceedsWorkspace(measured.status)) && retention !== null) {
                for (let pass = 0; pass < 32; pass += 1) {
                    if (!exceedsDaemon(measured.status) && !exceedsWorkspace(measured.status)) break;
                    const purged = await retention.purgeRecycleBin({
                        limit: 64,
                        waitForIdle: false,
                        ...scopedWorkspace,
                        onCollected: () => { this.#pendingContentCollection = false; },
                    });
                    if (purged.purgedLogs === 0 && purged.purgedSources === 0) break;
                    measured = await this.#measure({ workspaceId: check.workspaceId, refresh: true });
                }
            }
            if (exceedsDaemon(measured.status) || exceedsWorkspace(measured.status)) {
                await this.#coalescedAutoReclaim({
                    bypassCooldown: true,
                    aggressiveStreamTrim: true,
                    ...scopedWorkspace,
                });
                measured = await this.#measure({ workspaceId: check.workspaceId, refresh: true });
            }
        }
        this.#maybeEmitChange(measured.status, false);

        if (exceedsDaemon(measured.status) && measured.status.quotaBytes !== null) {
            return storageQuotaExceededProblem({
                usedBytes: measured.status.usedBytes,
                quotaBytes: measured.status.quotaBytes,
                percent: measured.status.percent ?? 100,
                ...(check.workspaceId === undefined ? {} : { workspaceId: check.workspaceId }),
                operation: check.operation,
            });
        }
        if (exceedsWorkspace(measured.status) && measured.status.workspace !== undefined && measured.status.workspace.quotaBytes !== null) {
            return storageQuotaExceededProblem({
                usedBytes: measured.status.workspace.totalBytes,
                quotaBytes: measured.status.workspace.quotaBytes,
                percent: measured.status.workspace.percent ?? 100,
                workspaceId: measured.status.workspace.id,
                workspaceName: measured.status.workspace.name,
                operation: check.operation,
            });
        }
        return null;
    }

    async assertWriteAdmitted(check: StorageWriteCheck): Promise<void> {
        const problem = await this.checkWriteAdmission(check);
        if (problem === null) return;
        throw new OperationFailureError(
            Results.assert({ status: 507, problem }),
        );
    }
}
