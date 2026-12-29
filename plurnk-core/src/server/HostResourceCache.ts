// {§host-resource-cache} Rebuildable, host-shared, read-only SQLite cache (`host.db`) for immutable
// host-owned read-only projections (`skill://plurnk/**` and host-configured local `PLURNK_SKILLS_<alias>`)
// and their prebuilt FTS5 + symbol indexes (#1712, #1840).
// Modeled on `$XDG_CACHE_HOME/plurnk/models.db`: built lazily via temp file + atomic rename, opened
// read-only by all tenants on the host, and excluded from tenant storage quotas.

import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, open as openFile, readFile, rename, rm, stat, watch } from "node:fs/promises";
import { availableParallelism } from "node:os";
import { basename, dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import SqlRiteSync from "@possumtech/sqlrite/sync";
import {
    MimetypeDerivationError,
    MimetypeInputLimitError,
    TextCoordinates,
    isMimetypeInputError,
    type MimeRef,
    type MimeSymbol,
    type Mimetypes,
} from "@plurnk/plurnk-mimetypes/runtime";
import { errnoCode, isRecord, type FindStatement } from "@plurnk/plurnk-contracts";
import type { ByteSource, MatchEvidence, ProblemDetails, ResourceTree } from "@plurnk/plurnk-schemes";
import { loadHostLocalSkillTrees } from "@plurnk/plurnk-skills";
import Paths from "../Paths.ts";
import { Knob } from "@plurnk/plurnk-meta";
import PlurnkSkill from "../teaching/PlurnkSkill.ts";
import { contentHash } from "../sql/content-hash.ts";
import { contentWeight } from "../sql/content-weight.ts";
import FileMaterialization from "../schemes/file-materialization.ts";
import Results from "../sql/results.ts";
import MimetypeBinary from "../content/mimetype-binary.ts";
import Matcher, { type CandidateMatch } from "../content/matcher.ts";
import type { ReadEntryResult } from "../schemes/_entry-crud.ts";
import type { CatalogScope, FindProjectionResource } from "../schemes/_entry-find.ts";
import EntryFts from "../content/_entry-fts.ts";
import EntryManifest from "../schemes/_entry-manifest.ts";
import { sizeExclusion } from "../content/_search-exclusion.ts";
import { pathFolderSummaries, pathScopeMatches, type PathScope } from "../schemes/_path-scope.ts";

const HOST_CACHE_SCHEMA_VERSION = "2";
const WRITE_SQL_DIR = join(Paths.hostCacheSql, "write");
const READ_SQL_DIR = join(Paths.hostCacheSql, "read");

type SyncRun = { run: (params?: Record<string, unknown>) => { changes: number } };
type SyncGet<R> = { get: (params?: Record<string, unknown>) => R | undefined };
type SyncAll<R> = { all: (params?: Record<string, unknown>) => R[] };

type CatalogRow = {
    readonly pathname: string;
    readonly mimetype: string;
    readonly source_mimetype: string;
    readonly weight: number;
    readonly lines: number;
    readonly summary: string | null;
};

type ResourceRow = CatalogRow & {
    readonly id: number;
    readonly content: string;
    readonly deep_hash: string;
};

type FtsRow = {
    readonly pathname: string;
    readonly content: string;
    readonly highlighted: string;
};

type GraphRow = {
    readonly pathname: string;
    readonly content: string;
    readonly line: number | null;
    readonly column: number | null;
    readonly end_line: number | null;
    readonly end_column: number | null;
};

type HostCacheReadHandle = {
    readonly host_get_meta: SyncGet<{ value: string }>;
    readonly host_count_resources: SyncGet<{ count: number }>;
    readonly host_list_catalog: SyncAll<CatalogRow>;
    readonly host_get_resource: SyncGet<ResourceRow>;
    readonly host_fts_rank_candidates: SyncAll<FtsRow>;
    readonly host_graph_match_candidates: SyncAll<GraphRow>;
    close(): void;
};

type HostCacheWriteHandle = {
    readonly host_begin: SyncRun;
    readonly host_commit: SyncRun;
    readonly host_rollback: SyncRun;
    readonly host_put_meta: SyncRun;
    readonly host_put_resource: SyncGet<{ id: number }>;
    readonly host_index_fts: SyncRun;
    readonly host_put_symbol_defs_bulk: SyncRun;
    readonly host_put_symbol_refs_bulk: SyncRun;
    readonly host_optimize_fts: SyncRun;
    readonly host_seal_journal: SyncRun;
    readonly host_seal_vacuum: SyncRun;
    close(): void;
};

export interface FingerprintableResourceTree extends ResourceTree {
    fingerprint(): Promise<string>;
}

export interface HostCachedTreeDescriptor {
    readonly tree: FingerprintableResourceTree;
    readonly canonicalPath?: string;
}

export type HostCachedTreeInput = FingerprintableResourceTree | HostCachedTreeDescriptor;

const normalizeTreeDescriptor = (entry: HostCachedTreeInput): HostCachedTreeDescriptor => {
    if ("tree" in entry && typeof entry.tree === "object" && entry.tree !== null && "fingerprint" in entry.tree) {
        return entry;
    }
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- discriminated above against HostCachedTreeDescriptor
    const tree = entry as FingerprintableResourceTree;
    const directory = isRecord(tree) && typeof tree.directory === "string" ? tree.directory : undefined;
    return directory === undefined ? { tree } : { tree, canonicalPath: directory };
};

// {§host-resource-cache} {§skills-module} — built-in `skill://plurnk/**` plus all active and opt-in
// host-configured local `PLURNK_SKILLS_<alias>` trees.
export const loadDefaultHostSkillTrees = async (
    nodeModulesPath: string,
    env: NodeJS.ProcessEnv = process.env,
): Promise<ReadonlyMap<string, HostCachedTreeDescriptor>> => {
    const [plurnkTree, localTrees] = await Promise.all([
        PlurnkSkill.load(nodeModulesPath),
        loadHostLocalSkillTrees(env),
    ]);
    const out = new Map<string, HostCachedTreeDescriptor>([
        ["plurnk", { tree: plurnkTree }],
    ]);
    for (const [alias, entry] of [...localTrees.entries()].toSorted(([a], [b]) => a.localeCompare(b))) {
        if (alias === "plurnk") continue;
        out.set(alias, { tree: entry.tree, canonicalPath: entry.canonicalPath });
    }
    return out;
};

export interface HostCacheWarmResult {
    readonly dbPath: string;
    readonly fingerprint: string;
    readonly bytes: number;
    readonly resources: number;
    readonly rebuilt: boolean;
}

const openReadHandle = (dbPath: string): HostCacheReadHandle =>
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- SqlRiteSync binds statements from host-cache-sql/read
    new SqlRiteSync({ path: dbPath, dir: READ_SQL_DIR, readOnly: true }) as unknown as HostCacheReadHandle;

const openWriteHandle = (dbPath: string): HostCacheWriteHandle =>
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- SqlRiteSync binds statements from host-cache-sql/write
    new SqlRiteSync({ path: dbPath, dir: WRITE_SQL_DIR }) as unknown as HostCacheWriteHandle;

async function *byteChunks(source: ByteSource, size: number): AsyncGenerator<Uint8Array> {
    for (let start = 1; start <= size; start += 65536) {
        yield await source.read(start, Math.min(start + 65535, size));
    }
}

export default class HostResourceCache {
    static readonly #inFlightBuilds = new Map<string, Promise<void>>();

    readonly #dbPath: string;
    readonly #loadTrees: () => Promise<ReadonlyMap<string, HostCachedTreeDescriptor>>;
    readonly #mimetypes: Mimetypes;
    readonly #weigh: (text: string) => number;
    readonly #canonicalPaths = new Map<string, string>();
    readonly #treeInstances = new Map<string, FingerprintableResourceTree>();
    readonly #knownAuthorities = new Set<string>(["plurnk"]);
    #handle: { readonly fingerprint: string; readonly db: HostCacheReadHandle } | null = null;
    #closed = false;

    constructor(options: {
        readonly dbPath: string;
        readonly loadTree?: () => Promise<FingerprintableResourceTree>;
        readonly loadTrees?: () => Promise<ReadonlyMap<string, HostCachedTreeInput>>;
        readonly mimetypes: Mimetypes;
        readonly weigh?: (text: string) => number;
    }) {
        const { loadTrees, loadTree } = options;
        if (loadTrees === undefined && loadTree === undefined) {
            throw new TypeError("HostResourceCache requires loadTrees or loadTree.");
        }
        this.#dbPath = options.dbPath;
        this.#loadTrees = loadTrees !== undefined
            ? async () => {
                const raw = await loadTrees();
                const out = new Map<string, HostCachedTreeDescriptor>();
                for (const [authority, item] of [...raw.entries()].toSorted(([a], [b]) => a.localeCompare(b))) {
                    out.set(authority, normalizeTreeDescriptor(item));
                }
                return out;
            }
            : async () => new Map([["plurnk", normalizeTreeDescriptor(await loadTree!())]]);
        this.#mimetypes = options.mimetypes;
        this.#weigh = options.weigh ?? contentWeight;
    }

    get dbPath(): string {
        return this.#dbPath;
    }

    authorities(): readonly string[] {
        return [...this.#knownAuthorities].toSorted();
    }

    matchesTree(authority: string, tree: unknown): boolean {
        if (authority === "plurnk" && tree instanceof PlurnkSkill) return true;
        if (this.#treeInstances.get(authority) === tree) return true;
        const expectedPath = this.#canonicalPaths.get(authority);
        return (
            expectedPath !== undefined
            && isRecord(tree)
            && typeof tree.directory === "string"
            && tree.directory === expectedPath
        );
    }

    #recordDescriptors(trees: ReadonlyMap<string, HostCachedTreeDescriptor>): void {
        this.#canonicalPaths.clear();
        this.#treeInstances.clear();
        this.#knownAuthorities.clear();
        this.#knownAuthorities.add("plurnk");
        for (const [authority, descriptor] of trees) {
            this.#knownAuthorities.add(authority);
            this.#treeInstances.set(authority, descriptor.tree);
            if (descriptor.canonicalPath !== undefined) {
                this.#canonicalPaths.set(authority, descriptor.canonicalPath);
            }
        }
    }

    async refreshSources(): Promise<readonly string[]> {
        if (this.#closed) return this.authorities();
        const trees = await this.#loadTrees();
        this.#recordDescriptors(trees);
        if (this.#handle !== null) {
            const fingerprint = await this.#expectedFingerprint(trees);
            if (this.#handle.fingerprint !== fingerprint) {
                try {
                    this.#handle.db.close();
                } finally {
                    this.#handle = null;
                }
            }
        }
        return this.authorities();
    }

    close(): void {
        this.#closed = true;
        if (this.#handle !== null) {
            try {
                this.#handle.db.close();
            } finally {
                this.#handle = null;
            }
        }
    }

    async #expectedFingerprint(trees: ReadonlyMap<string, HostCachedTreeDescriptor>): Promise<string> {
        const digest = createHash("sha256");
        digest.update(`schema:${HOST_CACHE_SCHEMA_VERSION}\0`);
        const mimetypes = new Set<string>(["text/plain"]);
        for (const [authority, { tree }] of [...trees.entries()].toSorted(([a], [b]) => a.localeCompare(b))) {
            const [treeHash, relativePaths] = await Promise.all([tree.fingerprint(), tree.list()]);
            digest.update(`authority:${authority}\0tree:${treeHash}\0`);
            for (const rel of relativePaths) {
                const detected = await this.#mimetypes.detect({ path: `/${rel}` });
                if (detected !== null) mimetypes.add(detected);
            }
        }
        for (const mime of [...mimetypes].toSorted()) {
            digest.update(`${mime}:${await this.#mimetypes.projectionIdentity(mime)}\0`);
        }
        return digest.digest("hex");
    }

    static #readValidatedHandle(dbPath: string, fingerprint: string): HostCacheReadHandle | null {
        if (!existsSync(dbPath)) return null;
        let reader: HostCacheReadHandle | null = null;
        try {
            reader = openReadHandle(dbPath);
            const version = reader.host_get_meta.get({ key: "schema_version" })?.value;
            const stored = reader.host_get_meta.get({ key: "fingerprint" })?.value;
            if (version === HOST_CACHE_SCHEMA_VERSION && stored === fingerprint) {
                return reader;
            }
            reader.close();
            return null;
        } catch {
            try { reader?.close(); } catch { /* ignore broken cache during rebuild */ }
            return null;
        }
    }

    async warm(): Promise<HostCacheWarmResult> {
        const { db, fingerprint, rebuilt } = await this.#ensureReaderWithMeta();
        const resources = db.host_count_resources.get({})?.count ?? 0;
        const { size: bytes } = await stat(this.#dbPath);
        return {
            dbPath: this.#dbPath,
            fingerprint,
            bytes,
            resources,
            rebuilt,
        };
    }

    async #ensureReader(): Promise<HostCacheReadHandle> {
        return (await this.#ensureReaderWithMeta()).db;
    }

    async #ensureReaderWithMeta(): Promise<{ readonly db: HostCacheReadHandle; readonly fingerprint: string; readonly rebuilt: boolean }> {
        if (this.#closed) throw new Error("HostResourceCache is closed");
        if (this.#handle !== null) {
            return { db: this.#handle.db, fingerprint: this.#handle.fingerprint, rebuilt: false };
        }
        const trees = await this.#loadTrees();
        this.#recordDescriptors(trees);
        const fingerprint = await this.#expectedFingerprint(trees);

        const existing = HostResourceCache.#readValidatedHandle(this.#dbPath, fingerprint);
        if (existing !== null) {
            this.#handle = { fingerprint, db: existing };
            return { db: existing, fingerprint, rebuilt: false };
        }

        const buildKey = `${this.#dbPath}\0${fingerprint}`;
        let build = HostResourceCache.#inFlightBuilds.get(buildKey);
        if (build === undefined) {
            build = this.#buildAtomically(trees, fingerprint).finally(() => {
                if (HostResourceCache.#inFlightBuilds.get(buildKey) === build) {
                    HostResourceCache.#inFlightBuilds.delete(buildKey);
                }
            });
            HostResourceCache.#inFlightBuilds.set(buildKey, build);
        }
        await build;

        const opened = HostResourceCache.#readValidatedHandle(this.#dbPath, fingerprint);
        if (opened === null) {
            throw new Error(`HostResourceCache failed to open rebuilt cache at ${this.#dbPath}`);
        }
        if (this.#closed) {
            opened.close();
            throw new Error("HostResourceCache is closed");
        }
        this.#handle = { fingerprint, db: opened };
        return { db: opened, fingerprint, rebuilt: true };
    }
    static #isProcessAlive(pid: number): boolean {
        if (!Number.isSafeInteger(pid) || pid <= 0) return false;
        try {
            process.kill(pid, 0);
            return true;
        } catch (cause) {
            return errnoCode(cause) !== "ESRCH";
        }
    }

    static async #lockHolderIsStale(lockPath: string, maxAgeMs: number): Promise<boolean> {
        try {
            const [rawPid, st] = await Promise.all([readFile(lockPath, "utf8"), stat(lockPath)]);
            const pid = Number.parseInt(rawPid.trim(), 10);
            if (Number.isSafeInteger(pid) && pid > 0 && !HostResourceCache.#isProcessAlive(pid)) {
                return true;
            }
            return Date.now() - st.mtimeMs > maxAgeMs;
        } catch {
            return false;
        }
    }

    #rethrowWriteError(cause: unknown, fingerprint: string): never {
        const code = errnoCode(cause);
        if (code === "EROFS" || code === "EACCES" || code === "EPERM") {
            throw new Error(
                `Host resource cache at ${this.#dbPath} (fingerprint ${fingerprint.slice(0, 12)}) could not be written (${code}). `
                + "Prebuild it on a writable mount with `plurnk-service host-cache` or point PLURNK_SERVICE_HOST_CACHE_DB to a writable path.",
                { cause },
            );
        }
        throw cause;
    }

    async #buildAtomically(trees: ReadonlyMap<string, HostCachedTreeDescriptor>, fingerprint: string): Promise<void> {
        const dir = dirname(this.#dbPath);
        try {
            await mkdir(dir, { recursive: true });
        } catch (cause) {
            this.#rethrowWriteError(cause, fingerprint);
        }
        // {§host-resource-cache} Cross-process build lock prevents a multi-tenant thundering herd
        // when many daemons start simultaneously after a package upgrade (#1712).
        const lockPath = `${this.#dbPath}.build.lock`;
        const waitTimeoutMs = Knob.integer("PLURNK_SERVICE_DERIVE_PROGRESS_HEARTBEAT_MS", 1);
        const staleMaxAgeMs = waitTimeoutMs * 4;
        let lockHandle: Awaited<ReturnType<typeof openFile>> | null = null;
        for (;;) {
            try {
                lockHandle = await openFile(lockPath, "wx");
                await lockHandle.writeFile(`${process.pid}\n`);
                break;
            } catch (cause) {
                if (errnoCode(cause) !== "EEXIST") this.#rethrowWriteError(cause, fingerprint);
                const ready = HostResourceCache.#readValidatedHandle(this.#dbPath, fingerprint);
                if (ready !== null) {
                    ready.close();
                    return;
                }
                if (await HostResourceCache.#lockHolderIsStale(lockPath, staleMaxAgeMs)) {
                    await rm(lockPath, { force: true }).catch(() => {});
                    continue;
                }
                await HostResourceCache.#waitForCacheEvent(dir, this.#dbPath, lockPath, fingerprint, waitTimeoutMs);
            }
        }
        try {
            const alreadyBuilt = HostResourceCache.#readValidatedHandle(this.#dbPath, fingerprint);
            if (alreadyBuilt !== null) {
                alreadyBuilt.close();
                return;
            }
            try {
                await this.#writeAndPublish(dir, trees, fingerprint);
            } catch (cause) {
                this.#rethrowWriteError(cause, fingerprint);
            }
        } finally {
            await lockHandle.close().catch(() => {});
            await rm(lockPath, { force: true }).catch(() => {});
        }
    }

    static async #waitForCacheEvent(
        dir: string,
        dbPath: string,
        lockPath: string,
        fingerprint: string,
        timeoutMs: number,
    ): Promise<void> {
        const isPublishedOrUnlocked = (): boolean => {
            const ready = HostResourceCache.#readValidatedHandle(dbPath, fingerprint);
            if (ready !== null) {
                ready.close();
                return true;
            }
            return !existsSync(lockPath);
        };
        if (isPublishedOrUnlocked()) return;

        const dbName = basename(dbPath);
        const lockName = basename(lockPath);
        const controller = new AbortController();
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(timeoutMs)]);
        try {
            const watcher = watch(dir, { signal });
            if (isPublishedOrUnlocked()) {
                controller.abort();
                return;
            }
            for await (const event of watcher) {
                if (event.filename !== null && event.filename !== dbName && event.filename !== lockName) {
                    continue;
                }
                if (isPublishedOrUnlocked()) {
                    controller.abort();
                    return;
                }
            }
        } catch (cause) {
            if (cause instanceof Error && (cause.name === "AbortError" || cause.name === "TimeoutError")) return;
            const code = errnoCode(cause);
            if (code === "EMFILE" || code === "ENFILE" || code === "ENOSPC") {
                const deadline = Date.now() + timeoutMs;
                const stepMs = Math.max(1, Math.ceil(Math.sqrt(timeoutMs)));
                while (Date.now() < deadline) {
                    await delay(Math.min(stepMs, Math.max(1, deadline - Date.now())));
                    if (isPublishedOrUnlocked()) return;
                }
                return;
            }
            throw cause;
        }
    }

    async #writeAndPublish(dir: string, trees: ReadonlyMap<string, HostCachedTreeDescriptor>, fingerprint: string): Promise<void> {
        const tmpPath = join(dir, `.host-${process.pid}-${randomUUID()}.tmp.db`);

        type PreparedResource = {
            readonly authority: string;
            readonly pathname: string;
            readonly mimetype: string;
            readonly sourceMimetype: string;
            readonly content: string;
            readonly weight: number;
            readonly lines: number;
            readonly summary: string | null;
            readonly deepHash: string;
            readonly indexText: boolean;
            readonly symbols: readonly MimeSymbol[];
            readonly references: readonly MimeRef[];
        };

        const workItems: Array<{ readonly authority: string; readonly rel: string; readonly tree: FingerprintableResourceTree }> = [];
        for (const [authority, { tree }] of [...trees.entries()].toSorted(([a], [b]) => a.localeCompare(b))) {
            const relativePaths = await tree.list();
            for (const rel of relativePaths) {
                workItems.push({ authority, rel, tree });
            }
        }
        const concurrency = Math.max(2, Math.min(8, Math.floor(Math.sqrt(availableParallelism()))));
        const prepared: PreparedResource[] = [];
        let cursor = 0;

        const worker = async (): Promise<void> => {
            for (;;) {
                const index = cursor;
                cursor += 1;
                if (index >= workItems.length) return;
                const { authority, rel, tree } = workItems[index];
                const pathname = `/${rel}`;
                const source = tree.resource(rel);
                const size = await source.size();
                if (size === null) continue;
                const sourceMimetype = await FileMaterialization.detectSourceMimetype(pathname, source, this.#mimetypes);
                let content = "";
                let mimetype = sourceMimetype;
                if (await MimetypeBinary.isBinaryMimetype(sourceMimetype, this.#mimetypes)) {
                    try {
                        const projected = await this.#mimetypes.projectReadableStream(byteChunks(source, size), sourceMimetype);
                        if (projected !== null) {
                            content = projected.content;
                            mimetype = "text/markdown";
                        }
                    } catch (cause) {
                        if (!(cause instanceof MimetypeInputLimitError)) throw cause;
                    }
                } else {
                    const classification = FileMaterialization.classify(size);
                    if (classification.disposition === "input-limit") continue;
                    content = new TextDecoder().decode(await source.read(1, size));
                }

                const binary = (await this.#mimetypes.classify(mimetype)).binary;
                const excluded = sizeExclusion(content.length);
                let summary: string | null = null;
                let symbols: readonly MimeSymbol[] = [];
                let references: readonly MimeRef[] = [];
                if (!binary && content.length > 0 && excluded === undefined) {
                    try {
                        const derived = await this.#mimetypes.process(
                            { content, hint: mimetype, path: pathname },
                            { channels: ["symbols", "references"], summary: true },
                        );
                        summary = derived.summary ?? null;
                        symbols = (derived.symbols ?? []).filter((s) => s.name.length > 0);
                        references = derived.references ?? [];
                    } catch (cause) {
                        if (!(cause instanceof MimetypeDerivationError) && !isMimetypeInputError(cause)) throw cause;
                    }
                }
                const hash = contentHash(`${authority}\0${pathname}\0${mimetype}\0${content}`);
                prepared.push({
                    authority,
                    pathname,
                    mimetype,
                    sourceMimetype,
                    content,
                    weight: this.#weigh(content),
                    lines: TextCoordinates.lineCount(content),
                    summary,
                    deepHash: hash,
                    indexText: !binary && content.length > 0 && excluded === undefined,
                    symbols,
                    references,
                });
            }
        };

        await Promise.all(Array.from({ length: Math.min(concurrency, Math.max(1, workItems.length)) }, () => worker()));
        prepared.sort((left, right) => {
            if (left.authority !== right.authority) return left.authority < right.authority ? -1 : 1;
            return left.pathname < right.pathname ? -1 : left.pathname > right.pathname ? 1 : 0;
        });

        let writer: HostCacheWriteHandle | null = null;
        try {
            writer = openWriteHandle(tmpPath);
            writer.host_begin.run({});
            try {
                writer.host_put_meta.run({ key: "schema_version", value: HOST_CACHE_SCHEMA_VERSION });
                writer.host_put_meta.run({ key: "fingerprint", value: fingerprint });
                for (const item of prepared) {
                    const row = writer.host_put_resource.get({
                        authority: item.authority,
                        pathname: item.pathname,
                        mimetype: item.mimetype,
                        source_mimetype: item.sourceMimetype,
                        content: item.content,
                        weight: item.weight,
                        lines: item.lines,
                        summary: item.summary,
                        deep_hash: item.deepHash,
                    });
                    if (row === undefined) throw new Error(`HostResourceCache failed to insert ${item.authority}${item.pathname}`);
                    if (item.indexText) {
                        writer.host_index_fts.run({ resource_id: row.id, content: item.content });
                    }
                    if (item.symbols.length > 0) {
                        for (let offset = 0; offset < item.symbols.length; offset += 1024) {
                            writer.host_put_symbol_defs_bulk.run({
                                resource_id: row.id,
                                rows: JSON.stringify(item.symbols.slice(offset, offset + 1024)),
                            });
                        }
                    }
                    if (item.references.length > 0) {
                        for (let offset = 0; offset < item.references.length; offset += 1024) {
                            writer.host_put_symbol_refs_bulk.run({
                                resource_id: row.id,
                                rows: JSON.stringify(item.references.slice(offset, offset + 1024)),
                            });
                        }
                    }
                }
                writer.host_optimize_fts.run({});
                writer.host_commit.run({});
            } catch (cause) {
                try { writer.host_rollback.run({}); } catch { /* ignore rollback error */ }
                throw cause;
            }
            writer.host_seal_journal.run({});
            writer.host_seal_vacuum.run({});
            writer.close();
            writer = null;
            await rename(tmpPath, this.#dbPath);
        } finally {
            try { writer?.close(); } catch { /* ignore */ }
            await rm(tmpPath, { force: true }).catch(() => {});
            await rm(`${tmpPath}-wal`, { force: true }).catch(() => {});
            await rm(`${tmpPath}-shm`, { force: true }).catch(() => {});
        }
    }

    async has(pathname: string, authority = "plurnk"): Promise<boolean> {
        const reader = await this.#ensureReader();
        return reader.host_get_resource.get({ authority, pathname }) !== undefined;
    }

    async readEntry(pathname: string, scheme: string, authority: string): Promise<ReadEntryResult> {
        const reader = await this.#ensureReader();
        const row = reader.host_get_resource.get({ authority, pathname });
        if (row === undefined) {
            const target = `${scheme}://${authority}${pathname}`;
            return {
                entry: null,
                ...Results.failure(`scheme:${scheme}`, "entry-not-found", 404, `No resource exists at ${target}.`, {}, { target }),
            };
        }
        return {
            status: 200,
            entry: {
                channels: {
                    body: {
                        content: row.content,
                        mimetype: row.mimetype,
                        state: "closed",
                    },
                },
            },
        };
    }

    async find(options: {
        readonly statement: FindStatement;
        readonly scheme: string;
        readonly authority: string;
        readonly scope: PathScope;
        readonly inScope: (pathname: string) => boolean;
    }): Promise<
        | { readonly ok: true; readonly resources: FindProjectionResource[]; readonly scopes: CatalogScope[] }
        | { readonly ok: false; readonly status: number; readonly problem?: ProblemDetails }
    > {
        const { statement, scheme, authority, scope, inScope } = options;
        const reader = await this.#ensureReader();
        const allCatalog = reader.host_list_catalog.all({ authority });
        const scopedRows = allCatalog.filter((row) => inScope(row.pathname));
        const directRows = scopedRows.filter((row) => pathScopeMatches(scope, row.pathname));
        const byPathname = new Map(scopedRows.map((row) => [row.pathname, row] as const));

        const toCatalogMatch = (row: CatalogRow, extra?: { readonly matches: MatchEvidence[] }): FindProjectionResource => {
            const path = EntryManifest.toPath(scheme, authority, row.pathname);
            const aside = EntryManifest.catalogAside(row.summary, scheme, row.pathname);
            const sourceMimetype = row.source_mimetype !== row.mimetype ? row.source_mimetype : undefined;
            return {
                item: [{
                    path,
                    mimetype: row.mimetype,
                    ...(sourceMimetype === undefined ? {} : { sourceMimetype }),
                    weight: row.weight,
                    lines: row.lines,
                    ...(aside === undefined ? {} : { aside }),
                }],
                match: { pathname: path, matches: extra?.matches ?? [] },
            };
        };

        if (statement.matcher === null) {
            const resources = directRows.map((row) => toCatalogMatch(row));
            const scopes: CatalogScope[] = pathFolderSummaries(scope, scopedRows.map((row) => row.pathname)).map((folder) => {
                let weight = 0;
                for (const pathname of folder.pathnames) {
                    weight += byPathname.get(pathname)?.weight ?? 0;
                }
                return {
                    path: `${EntryManifest.toPath(scheme, authority, folder.selector.slice(0, -2))}**`,
                    items: folder.pathnames.length,
                    weight,
                };
            });
            return { ok: true, resources, scopes };
        }

        const matcher = statement.matcher;
        const directPathnames = directRows.map((row) => row.pathname);
        if (directPathnames.length === 0) {
            return { ok: true, resources: [], scopes: [] };
        }

        let matched: CandidateMatch[];
        if (matcher.dialect === "fts") {
            const query = matcher.raw.slice(1);
            let marker = "\u001f";
            for (;;) {
                const open = `${marker}[`;
                const close = `${marker}]`;
                let rows: FtsRow[];
                try {
                    rows = reader.host_fts_rank_candidates.all({
                        authority,
                        pathnames: JSON.stringify(directPathnames),
                        query: EntryFts.nativeQuery(query),
                        open,
                        close,
                    });
                } catch (cause) {
                    if (!(cause instanceof Error) || !/^(?:fts5: syntax error|unterminated string$|no such column:|expected integer, got )/.test(cause.message)) {
                        throw cause;
                    }
                    const recovery = "An FTS5 query is barewords, \"quoted phrases\", and AND, OR, NOT and NEAR between them.";
                    const failure = Results.failure(
                        "schemes:matcher",
                        "invalid-expression",
                        400,
                        "The full-text matcher expression is invalid.",
                        {},
                        { stage: "matcher", dialect: "fts", diagnostic: cause.message, recovery, retryable: false },
                    );
                    return { ok: false, status: failure.status, problem: failure.problem };
                }
                if (rows.some(({ content }) => content.includes(open) || content.includes(close))) {
                    do { marker += marker; } while (rows.some(({ content }) => content.includes(marker)));
                    continue;
                }
                matched = rows.map(({ pathname, content, highlighted }) => ({
                    key: pathname,
                    matches: EntryFts.extractEvidence(content, highlighted, open, close),
                }));
                break;
            }
        } else if (matcher.dialect === "graph") {
            const parsed = /^&([<>]?)([^\s<>]\S*)$/.exec(matcher.raw);
            if (parsed === null) {
                const failure = Results.failure(
                    "schemes:matcher",
                    "invalid-expression",
                    400,
                    "Malformed graph matcher; expected &symbol, &<symbol, or &>symbol.",
                );
                return { ok: false, status: failure.status, problem: failure.problem };
            }
            const [, direction, name] = parsed;
            const rows = reader.host_graph_match_candidates.all({
                authority,
                pathnames: JSON.stringify(directPathnames),
                direction,
                name,
            });
            const grouped = new Map<string, MatchEvidence[]>();
            for (const { pathname, content, line, column, end_line, end_column } of rows) {
                if (line === null || end_line === null) continue;
                const region = column === null || end_column === null
                    ? TextCoordinates.lineRegion(content, line, end_line)
                    : { startLine: line, startColumn: column, endLine: end_line, endColumn: end_column };
                if (region === null) continue;
                const list = grouped.get(pathname) ?? [];
                list.push({ region });
                grouped.set(pathname, list);
            }
            matched = [...grouped].map(([key, matches]) => ({ key, matches }));
        } else {
            const textCandidates: Array<{ key: string; content: string; mimetype: string }> = [];
            for (const pathname of directPathnames) {
                const row = reader.host_get_resource.get({ authority, pathname });
                if (row !== undefined) {
                    textCandidates.push({ key: row.pathname, content: row.content, mimetype: row.mimetype });
                }
            }
            const result = await Matcher.matchCandidates(matcher, textCandidates, this.#mimetypes);
            if (result.status !== 200) {
                return { ok: false, status: result.status, ...(result.problem === undefined ? {} : { problem: result.problem }) };
            }
            matched = result.matches;
        }

        const resources: FindProjectionResource[] = [];
        for (const entry of matched) {
            const row = byPathname.get(entry.key);
            if (row === undefined) continue;
            resources.push(toCatalogMatch(row, { matches: entry.matches.map((ev) => ({ channel: "body", ...ev })) }));
        }
        return { ok: true, resources, scopes: [] };
    }
}
