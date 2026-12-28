// {§workspace-files} Workspace project file operations (`file:///` only): list, collaborative UTF-8 read/write,
// move/rename, quota-exempt delete, and streaming binary download/upload.
// Honors {§membership}, {§fs-namespace}, {§file-snapshot-revision}, {§storage-quota}, and ProjectRootPolicy.

import {
    Validator,
    errnoCode,
    isProtectedControlPlaneFilePath,
    type WorkspaceFileChangedNotification,
    type WorkspaceFileDeleteResult,
    type WorkspaceFileMoveResult,
    type WorkspaceFileReadResult,
    type WorkspaceFileRevision,
    type WorkspaceFileSummary,
    type WorkspaceFileWriteResult,
    type WorkspaceFilesListResult,
} from "@plurnk/plurnk-contracts";
import type { WorkspaceFileDownload } from "@plurnk/plurnk-contracts/port";
import { ConfigurationError, Knob } from "@plurnk/plurnk-meta";
import type { Mimetypes } from "@plurnk/plurnk-mimetypes/runtime";
import { FileByteSource, TEXT_PRIMITIVE_MIMETYPE } from "@plurnk/plurnk-schemes";
import { createReadStream } from "node:fs";
import type { Stats } from "node:fs";
import { lstat, mkdir, readdir, realpath, rename, rm } from "node:fs/promises";
import { availableParallelism } from "node:os";
import { dirname, isAbsolute, join, relative } from "node:path";
import type { ByteSource } from "../content/byte-view.ts";
import { MimetypeBinary } from "../content/index.ts";
import type { Db } from "../sql/Db.ts";
import PathGlob from "../sql/PathGlob.ts";
import { contentWeight } from "../sql/content-weight.ts";
import FileMaterialization from "../schemes/file-materialization.ts";
import FilePublication from "../schemes/FilePublication.ts";
import FileSnapshot, { type FileRevision } from "../sql/FileSnapshot.ts";
import GitMembership, { type FileCreationAdmission, type OverlayResolution, type OverlayRow } from "../schemes/git-membership.ts";
import type HostPaths from "../config/HostPaths.ts";
import { governingRuleOf } from "../schemes/members-rules.ts";
import MembershipMaterialization from "../schemes/MembershipMaterialization.ts";
import Namespace from "../sql/namespace.ts";
import ProjectRootPolicy, { type ParsedProjectRootPolicy } from "../config/ProjectRootPolicy.ts";
import Results, { OperationFailureError } from "../sql/results.ts";
import type { PlurnkSchemeContext } from "../schemes/scheme-types.ts";
import EntryCrud from "../schemes/_entry-crud.ts";
import type StorageAccounting from "../schemes/StorageAccounting.ts";
import { resolveDownloadMimetype } from "./download-mimetype.ts";

export interface WorkspaceFilesDeps {
    readonly db: Db;
    readonly mimetypes: Mimetypes;
    readonly hostPaths: HostPaths;
    readonly storageAccounting: StorageAccounting;
    readonly warmWorkspaceDerivations: (workspaceId: number, signal?: AbortSignal) => Promise<void>;
    readonly notifyFileChanged: (payload: WorkspaceFileChangedNotification) => void;
}

const UPLOAD_MAX_KEY = "PLURNK_SERVICE_FILE_UPLOAD_MAX_BYTES";
const EDIT_MAX_KEY = "PLURNK_SERVICE_FILE_EDIT_MAX_BYTES";
const ROOM_FLUSH_MS_KEY = "PLURNK_SERVICE_FILE_ROOM_FLUSH_MS";
const ROOM_IDLE_MS_KEY = "PLURNK_SERVICE_FILE_ROOM_IDLE_MS";

const fail = (
    status: number,
    code: string,
    detail: string,
    extensions: Readonly<Record<string, unknown>> = {},
): OperationFailureError => new OperationFailureError(
    Results.failure("workspace:files", code, status, detail, {}, { retryable: false, ...extensions }),
);

const toPublicRevision = (rev: FileRevision): WorkspaceFileRevision => ({
    hash: rev.hash,
    fingerprint: rev.fingerprint,
});

const revisionMatches = (expected: WorkspaceFileRevision, observed: FileRevision): boolean =>
    expected.fingerprint === observed.fingerprint
    && (expected.hash === null || expected.hash === observed.hash);

const safeLstat = async (target: string): Promise<Stats | null> => {
    try {
        return await lstat(target);
    } catch (cause) {
        const code = errnoCode(cause);
        if (code === "ENOENT" || code === "ENOTDIR") return null;
        throw cause;
    }
};

const bytesSourceOf = (bytes: Buffer): ByteSource => ({
    size: async () => bytes.length,
    read: async (start, end) => bytes.subarray(start - 1, end),
});

const mapParallel = async <T, R>(
    items: readonly T[],
    fn: (item: T) => Promise<R>,
): Promise<R[]> => {
    if (items.length === 0) return [];
    const results: R[] = [];
    let nextIndex = 0;
    const workers = Array.from({ length: Math.min(availableParallelism(), items.length) }, async () => {
        while (nextIndex < items.length) {
            const i = nextIndex++;
            results[i] = await fn(items[i]);
        }
    });
    await Promise.all(workers);
    return results;
};

export default class WorkspaceFiles {
    readonly #db: Db;
    readonly #mimetypes: Mimetypes;
    readonly #hostPaths: HostPaths;
    readonly #storageAccounting: StorageAccounting;
    readonly #warmWorkspaceDerivations: (workspaceId: number, signal?: AbortSignal) => Promise<void>;
    readonly #notifyFileChanged: (payload: WorkspaceFileChangedNotification) => void;

    constructor(deps: WorkspaceFilesDeps) {
        this.#db = deps.db;
        this.#mimetypes = deps.mimetypes;
        this.#hostPaths = deps.hostPaths;
        this.#storageAccounting = deps.storageAccounting;
        this.#warmWorkspaceDerivations = deps.warmWorkspaceDerivations;
        this.#notifyFileChanged = deps.notifyFileChanged;
    }

    static uploadMaxBytes(env: NodeJS.ProcessEnv = process.env): number {
        const value = Knob.integer(UPLOAD_MAX_KEY, -1, env);
        if (value === 0) {
            throw new ConfigurationError(
                UPLOAD_MAX_KEY,
                `${UPLOAD_MAX_KEY} must be -1 or a positive safe integer byte count; got ${value}.`,
            );
        }
        return value;
    }

    static editMaxBytes(env: NodeJS.ProcessEnv = process.env): number {
        const value = Knob.integer(EDIT_MAX_KEY, -1, env);
        if (value === 0) {
            throw new ConfigurationError(
                EDIT_MAX_KEY,
                `${EDIT_MAX_KEY} must be -1 or a positive safe integer byte count; got ${value}.`,
            );
        }
        return value;
    }

    static roomFlushMs(env: NodeJS.ProcessEnv = process.env): number {
        return Knob.integer(ROOM_FLUSH_MS_KEY, 0, env);
    }

    static roomIdleMs(env: NodeJS.ProcessEnv = process.env): number {
        const value = Knob.integer(ROOM_IDLE_MS_KEY, -1, env);
        if (value === 0) {
            throw new ConfigurationError(
                ROOM_IDLE_MS_KEY,
                `${ROOM_IDLE_MS_KEY} must be -1 or a positive safe integer duration in ms; got ${value}.`,
            );
        }
        return value;
    }

    static validateConfiguration(env: NodeJS.ProcessEnv = process.env): {
        readonly uploadMaxBytes: number;
        readonly editMaxBytes: number;
        readonly roomFlushMs: number;
        readonly roomIdleMs: number;
    } {
        return {
            uploadMaxBytes: WorkspaceFiles.uploadMaxBytes(env),
            editMaxBytes: WorkspaceFiles.editMaxBytes(env),
            roomFlushMs: WorkspaceFiles.roomFlushMs(env),
            roomIdleMs: WorkspaceFiles.roomIdleMs(env),
        };
    }

    effectiveEditMaxBytes(): number {
        const editMax = WorkspaceFiles.editMaxBytes();
        const materializeMax = FileMaterialization.maximumBytes();
        if (editMax < 0) return materializeMax;
        if (materializeMax < 0) return editMax;
        return Math.min(editMax, materializeMax);
    }

    async resolveCanonicalPath(workspaceId: number, path: string): Promise<string | null> {
        try {
            const { root, realRoot, policy } = await this.#requireProjectRoot(workspaceId);
            const resolved = await this.#resolvePath(root, realRoot, policy, path);
            return resolved.canonical;
        } catch {
            return null;
        }
    }

    async isWritableMember(workspaceId: number, path: string): Promise<boolean> {
        try {
            const { root, realRoot, policy } = await this.#requireProjectRoot(workspaceId);
            const resolved = await this.#resolvePath(root, realRoot, policy, path);
            if (!resolved.exists) return false;
            const { rule } = await this.#assertExistingMember(workspaceId, resolved.rel, resolved.requested);
            return this.#isWritable(resolved.rel, rule, policy, realRoot, resolved.canonical);
        } catch {
            return false;
        }
    }

    async assertControlPlaneWriteAdmitted(
        workspaceId: number,
        rawPath: string,
        isFullWorkspaceAuthority?: boolean,
    ): Promise<void> {
        if (isFullWorkspaceAuthority !== false) return;
        const { root, realRoot, policy } = await this.#requireProjectRoot(workspaceId);
        const resolved = await this.#resolvePath(root, realRoot, policy, rawPath);
        this.#assertControlPlaneWriteAdmitted(workspaceId, resolved, realRoot, false);
    }

    #isProtectedControlPlaneTarget(rel: string, realRoot: string, canonical: string): boolean {
        if (isProtectedControlPlaneFilePath(rel)) return true;
        const relToRealRoot = relative(realRoot, canonical).replaceAll("\\", "/");
        return (
            relToRealRoot.length > 0
            && !relToRealRoot.startsWith("..")
            && !isAbsolute(relToRealRoot)
            && isProtectedControlPlaneFilePath(relToRealRoot)
        );
    }

    #assertControlPlaneWriteAdmitted(
        workspaceId: number,
        resolved: { readonly rel: string; readonly canonical: string },
        realRoot: string,
        isFullWorkspaceAuthority?: boolean,
    ): void {
        if (isFullWorkspaceAuthority !== false) return;
        if (this.#isProtectedControlPlaneTarget(resolved.rel, realRoot, resolved.canonical)) {
            throw fail(
                403,
                "insufficient-scope",
                `Modifying control-plane path '${resolved.rel}' requires unattenuated workspace authority ('acp').`,
                {
                    path: resolved.rel,
                    requiredScope: `acp:${workspaceId}`,
                },
            );
        }
    }

    #rootPolicy(): ParsedProjectRootPolicy {
        try {
            return ProjectRootPolicy.parse(process.env, this.#hostPaths.home);
        } catch (cause) {
            if (cause instanceof ConfigurationError) {
                throw new OperationFailureError(Results.configurationFailure(cause), { cause });
            }
            throw cause;
        }
    }

    async #loadWorkspace(workspaceId: number): Promise<{ readonly id: number; readonly projectRoot: string | null }> {
        const row = await this.#db.envelope_get_workspace.get<{ id: number; project_root: string | null }>({ id: workspaceId });
        if (row === undefined) {
            throw fail(404, "workspace-not-found", `Workspace ${workspaceId} does not exist.`, { workspaceId });
        }
        return { id: row.id, projectRoot: row.project_root };
    }

    async #requireProjectRoot(workspaceId: number): Promise<{ readonly root: string; readonly realRoot: string; readonly policy: ParsedProjectRootPolicy }> {
        const ws = await this.#loadWorkspace(workspaceId);
        if (ws.projectRoot === null) {
            throw fail(400, "project-root-required", "This workspace has no project folder.", {
                workspaceId,
                recovery: "Open a workspace backed by a project folder to manage project files.",
            });
        }
        const policy = this.#rootPolicy();
        if (policy.mode === "none") {
            throw fail(403, "project-root-forbidden", "Project roots are disabled by operator policy.", { workspaceId });
        }
        if (policy.mode === "confined" && !(await ProjectRootPolicy.isWithinDirectory(policy.base, ws.projectRoot))) {
            throw fail(403, "project-root-confined", "The workspace project root is outside the operator-permitted directory.", { workspaceId });
        }
        const realRoot = await realpath(ws.projectRoot);
        return { root: ws.projectRoot, realRoot, policy };
    }

    async #resolvePath(
        root: string,
        realRoot: string,
        policy: ParsedProjectRootPolicy,
        rawPath: string,
    ): Promise<{
        readonly rel: string;
        readonly requested: string;
        readonly canonical: string;
        readonly isMount: boolean;
        readonly exists: boolean;
    }> {
        const trimmed = rawPath.trim();
        if (trimmed.length === 0) {
            throw fail(400, "path-required", "A non-empty file path is required.");
        }
        const key = Namespace.canonicalize(trimmed, root);
        if (key === null) {
            throw fail(403, "path-names-no-file", `The spelling '${rawPath}' does not name a file: it is empty, or it names a directory.`, {
                requestedPath: rawPath,
            });
        }
        const isMount = key.startsWith("../");
        const requested = join(root, key);
        if (policy.mode === "confined") {
            if (isMount || !(await ProjectRootPolicy.isWithinDirectory(root, requested))) {
                throw fail(403, "path-outside-workspace", `Operator policy confines file operations to the workspace project root; '${rawPath}' resolves outside it.`, {
                    requestedPath: rawPath,
                });
            }
        }
        let canonical: string;
        let exists = true;
        try {
            canonical = await realpath(requested);
        } catch (cause) {
            if (errnoCode(cause) !== "ENOENT") throw cause;
            const dangling = await safeLstat(requested);
            if (dangling !== null) {
                throw fail(403, "path-occupied-by-nonmember", `A non-member file already occupies '${key}'.`, { path: key });
            }
            canonical = await FileSnapshot.prospectivePath(requested);
            exists = false;
        }
        if (!isMount) {
            const relBare = relative(realRoot, canonical);
            if (relBare.startsWith("..") || isAbsolute(relBare)) {
                throw fail(403, "path-outside-workspace", `A symlink on '${rawPath}' resolves outside the workspace project root.`, {
                    requestedPath: rawPath,
                });
            }
        }
        return { rel: key, requested, canonical, isMount, exists };
    }

    #schemeContext(workspaceId: number, signal?: AbortSignal): PlurnkSchemeContext {
        return {
            db: this.#db,
            hostPaths: this.#hostPaths,
            workspaceId,
            sessionId: 0,
            loopId: 0,
            turnId: 0,
            writer: "client",
            signal,
            mimetypes: this.#mimetypes,
            weigh: contentWeight,
            defaultChannelFor: () => "body",
        };
    }

    async #resolveMemberOverlay(workspaceId: number, signal?: AbortSignal): Promise<{
        readonly overlay: OverlayResolution;
        readonly creationKeys: ReadonlySet<string>;
    }> {
        const constraints = await this.#db.crud_list_workspace_constraints.all<OverlayRow>({ workspace_id: workspaceId });
        const creationKeys = new Set(
            constraints.filter((c) => c.effect === "include" && c.source === "create").map((c) => c.glob),
        );
        const overlay = await GitMembership.resolveOverlay(this.#db, workspaceId, undefined, signal);
        if (overlay === null) {
            throw fail(400, "project-root-required", "This workspace has no project folder.", { workspaceId });
        }
        return { overlay, creationKeys };
    }

    #ruleOf(
        path: string,
        overlay: OverlayResolution,
        creationKeys: ReadonlySet<string>,
    ): string {
        return governingRuleOf(path, overlay.scans, overlay.tracked, creationKeys);
    }

    #isWritable(
        rel: string,
        rule: string,
        policy: ParsedProjectRootPolicy,
        realRoot: string,
        canonical: string,
        isFullWorkspaceAuthority?: boolean,
    ): boolean {
        const isMount = rel.startsWith("../");
        if (isMount && rule === "git:**") return false;
        if (policy.mode === "confined") {
            if (isMount) return false;
            const relBare = relative(realRoot, canonical);
            if (relBare.startsWith("..") || isAbsolute(relBare)) return false;
        }
        if (isFullWorkspaceAuthority === false && this.#isProtectedControlPlaneTarget(rel, realRoot, canonical)) {
            return false;
        }
        return true;
    }

    async #assertExistingMember(
        workspaceId: number,
        rel: string,
        requested: string,
        signal?: AbortSignal,
    ): Promise<{
        readonly overlay: OverlayResolution;
        readonly rule: string;
    }> {
        const { overlay, creationKeys } = await this.#resolveMemberOverlay(workspaceId, signal);
        if (!overlay.members.includes(rel)) {
            const occupant = await safeLstat(requested);
            if (occupant?.isDirectory()) {
                throw fail(404, "path-is-directory", `'${rel}' is a directory.`, { path: rel });
            }
            throw fail(
                404,
                occupant !== null ? "entry-not-member" : "entry-not-found",
                occupant !== null
                    ? `'${rel}' is not a member of this workspace.`
                    : `No file exists at '${rel}'.`,
                { path: rel },
            );
        }
        return {
            overlay,
            rule: this.#ruleOf(rel, overlay, creationKeys),
        };
    }

    async #syncEntryRow(
        workspaceId: number,
        rel: string,
        mimetype: string,
        bytes: Buffer,
        revision: FileRevision,
        binary: boolean,
        signal?: AbortSignal,
    ): Promise<number | null> {
        const ctx = this.#schemeContext(workspaceId, signal);
        const syncedSig = JSON.stringify(revision);
        let entryData: Parameters<typeof EntryCrud.writeEntry>[1];
        if (binary) {
            entryData = {
                channels: { body: { content: "", mimetype } },
                attributes: {},
            };
        } else {
            const materialization = FileMaterialization.classify(bytes.length);
            if (materialization.disposition === "input-limit") {
                entryData = {
                    channels: {
                        body: {
                            content: "",
                            mimetype,
                            producerResult: FileMaterialization.failure(rel, materialization),
                        },
                    },
                    attributes: FileMaterialization.attributes(materialization),
                };
            } else {
                entryData = {
                    channels: { body: { content: bytes.toString("utf8"), mimetype } },
                    attributes: FileMaterialization.attributes(materialization),
                };
            }
        }
        const write = await EntryCrud.writeEntry({ authority: "", pathname: rel }, entryData, ctx, "file", { syncedSig });
        return write.entryId;
    }

    async #discoverEmptyDirectories(args: {
        readonly workspaceId: number;
        readonly root: string;
        readonly realRoot: string;
        readonly overlay: OverlayResolution;
        readonly signal?: AbortSignal;
    }): Promise<string[]> {
        const nonEmptyDirs = new Set<string>();
        for (const memberPath of args.overlay.members) {
            if (memberPath.startsWith("../")) continue;
            let slash = memberPath.indexOf("/");
            while (slash > 0) {
                nonEmptyDirs.add(memberPath.slice(0, slash));
                slash = memberPath.indexOf("/", slash + 1);
            }
        }
        const excludeGlobs = args.overlay.excludeGlobs;
        const isDirExcluded = (dirRel: string): boolean =>
            excludeGlobs.some((glob) => PathGlob.matches(dirRel, glob) || PathGlob.matches(`${dirRel}/_`, glob));

        const discovered: string[] = [];
        let frontier: string[] = [""];
        while (frontier.length > 0) {
            args.signal?.throwIfAborted();
            const levelCandidates: string[] = [];
            for (const parentRel of frontier) {
                const absParent = parentRel === "" ? args.root : join(args.root, parentRel);
                let entries;
                try {
                    entries = await readdir(absParent, { withFileTypes: true });
                } catch {
                    continue;
                }
                for (const entry of entries) {
                    if (entry.name === ".git") continue;
                    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
                    const childRel = parentRel === "" ? entry.name : `${parentRel}/${entry.name}`;
                    const absChild = join(args.root, childRel);
                    let realChild: string;
                    try {
                        realChild = await realpath(absChild);
                    } catch {
                        continue;
                    }
                    const childStats = await safeLstat(realChild);
                    if (childStats === null || !childStats.isDirectory()) continue;
                    const relToRoot = relative(args.realRoot, realChild);
                    if (relToRoot === "" || relToRoot.startsWith("..") || isAbsolute(relToRoot)) continue;
                    if (isDirExcluded(childRel)) continue;
                    levelCandidates.push(childRel);
                }
            }
            if (levelCandidates.length === 0) break;
            const probeKeys = levelCandidates.map((dirRel) => `${dirRel}/_`);
            const ignored = await GitMembership.ignoredSubset(this.#db, args.workspaceId, probeKeys, args.signal);
            const nextFrontier: string[] = [];
            for (const dirRel of levelCandidates) {
                if (ignored.has(`${dirRel}/_`)) continue;
                nextFrontier.push(dirRel);
                if (!nonEmptyDirs.has(dirRel)) {
                    discovered.push(dirRel);
                }
            }
            frontier = nextFrontier;
        }
        return discovered.toSorted();
    }

    async list(args: {
        readonly workspaceId: number;
        readonly prefix?: string;
        readonly query?: string;
        readonly offset?: number;
        readonly limit?: number;
        readonly isFullWorkspaceAuthority?: boolean;
        readonly signal?: AbortSignal;
    }): Promise<WorkspaceFilesListResult> {
        const ws = await this.#loadWorkspace(args.workspaceId);
        if (ws.projectRoot === null) {
            return Validator.assertWorkspaceFilesListResult({
                projectRootKind: "headless",
                total: 0,
                offset: 0,
                items: [],
            });
        }
        const { root, realRoot, policy } = await this.#requireProjectRoot(args.workspaceId);
        const { overlay, creationKeys } = await this.#resolveMemberOverlay(args.workspaceId, args.signal);

        const rawPrefix = args.prefix?.trim().replace(/^\/+/u, "") ?? "";
        const normalizedDirPrefix = rawPrefix.replace(/\/+$/u, "");
        const rawQuery = args.query?.trim().toLowerCase() ?? "";
        const filtered = overlay.members.filter((path) => {
            if (rawPrefix.length > 0 && !path.startsWith(rawPrefix)) return false;
            if (rawQuery.length > 0 && !path.toLowerCase().includes(rawQuery)) return false;
            return true;
        });

        const offset = Math.max(0, Math.floor(args.offset ?? 0));
        const limit = args.limit === undefined ? 200 : Math.min(1000, Math.max(1, Math.floor(args.limit)));
        const editMax = this.effectiveEditMaxBytes();

        const [observedCandidates, knownRows, allEmptyDirs] = await Promise.all([
            mapParallel(filtered, async (rel) => {
                const requested = join(root, rel);
                const observed = await FileSnapshot.observe(requested);
                if (observed === null || !observed.stats.isFile()) return null;
                if (!rel.startsWith("../")) {
                    const relBare = relative(realRoot, observed.canonical);
                    if (relBare.startsWith("..") || isAbsolute(relBare)) return null;
                }
                return { rel, observed };
            }),
            this.#db.crud_list_workspace_file_sigs.all<{
                pathname: string;
                synced_sig: string | null;
                mimetype: string | null;
            }>({ workspace_id: args.workspaceId }),
            offset === 0
                ? this.#discoverEmptyDirectories({
                      workspaceId: args.workspaceId,
                      root,
                      realRoot,
                      overlay,
                      signal: args.signal,
                  })
                : Promise.resolve([] as string[]),
        ]);

        const directories = allEmptyDirs.filter((dirRel) => {
            if (
                normalizedDirPrefix.length > 0
                && dirRel !== normalizedDirPrefix
                && !dirRel.startsWith(`${normalizedDirPrefix}/`)
            ) {
                return false;
            }
            if (rawQuery.length > 0 && !dirRel.toLowerCase().includes(rawQuery)) return false;
            return true;
        });

        const validObserved = observedCandidates.filter((entry): entry is NonNullable<typeof entry> => entry !== null);
        const total = validObserved.length;
        const pageObserved = validObserved.slice(offset, offset + limit);
        const knownByPath = new Map(knownRows.map((row) => [row.pathname, row]));

        let sawExternalDivergence = false;
        const items = await mapParallel(pageObserved, async ({ rel, observed }) => {
            const known = knownByPath.get(rel);
            const decoded = FileSnapshot.decode(known?.synced_sig ?? null);
            const sameSnapshot = decoded !== null
                && decoded.canonical === observed.canonical
                && decoded.fingerprint === observed.fingerprint;
            if (decoded !== null && !sameSnapshot) {
                sawExternalDivergence = true;
            }
            const mimetype = (sameSnapshot && known?.mimetype !== null && known?.mimetype !== undefined)
                ? known.mimetype
                : await FileMaterialization.detectMimetype(observed.canonical, this.#mimetypes);
            const sizeBytes = Number(observed.stats.size);
            const binary = await MimetypeBinary.isBinaryMimetype(mimetype, this.#mimetypes);
            const rule = this.#ruleOf(rel, overlay, creationKeys);
            const writable = this.#isWritable(rel, rule, policy, realRoot, observed.canonical, args.isFullWorkspaceAuthority);
            return {
                path: rel,
                sizeBytes,
                mimetype,
                editable: !binary && (editMax < 0 || sizeBytes <= editMax),
                writable,
                rule,
                mtimeMs: Number(observed.stats.mtimeNs / 1_000_000n),
                revision: {
                    hash: sameSnapshot ? decoded.hash : null,
                    fingerprint: observed.fingerprint,
                },
            } satisfies WorkspaceFileSummary;
        });

        if (sawExternalDivergence) {
            await this.#warmWorkspaceDerivations(args.workspaceId, args.signal);
        }

        const nextOffset = offset + items.length < total ? offset + items.length : undefined;
        return Validator.assertWorkspaceFilesListResult({
            projectRootKind: "project",
            total,
            offset,
            ...(nextOffset === undefined ? {} : { nextOffset }),
            items,
            ...(directories.length > 0 ? { directories } : {}),
        });
    }

    async read(args: {
        readonly workspaceId: number;
        readonly path: string;
        readonly isFullWorkspaceAuthority?: boolean;
        readonly signal?: AbortSignal;
    }): Promise<WorkspaceFileReadResult> {
        const { root, realRoot, policy } = await this.#requireProjectRoot(args.workspaceId);
        const resolved = await this.#resolvePath(root, realRoot, policy, args.path);
        const { rule } = await this.#assertExistingMember(args.workspaceId, resolved.rel, resolved.requested, args.signal);

        const observed = await FileSnapshot.observe(resolved.requested);
        if (observed === null) {
            throw fail(404, "entry-not-found", `No file exists at '${resolved.rel}'.`, { path: resolved.rel });
        }
        if (!observed.stats.isFile()) {
            throw fail(404, "path-is-directory", `'${resolved.rel}' is not a regular file.`, { path: resolved.rel });
        }
        const editMax = this.effectiveEditMaxBytes();
        const sizeBytes = Number(observed.stats.size);
        if (editMax >= 0 && sizeBytes > editMax) {
            throw fail(413, "file-edit-limit", `File '${resolved.rel}' (${sizeBytes} bytes) exceeds the ${editMax}-byte inline editor limit.`, {
                path: resolved.rel,
                observedBytes: sizeBytes,
                maximumBytes: editMax,
                recovery: "Download or upload this file directly instead of opening it in the inline editor.",
            });
        }

        const acquired = await FileSnapshot.acquire(resolved.requested, editMax);
        if (acquired === null || acquired.bytes === null || acquired.revision.hash === null) {
            throw fail(409, "file-read-raced", `File '${resolved.rel}' changed while being read; retry.`, {
                path: resolved.rel,
                retryable: true,
            });
        }
        const mimetype = await FileMaterialization.detectSourceMimetype(
            acquired.canonical,
            bytesSourceOf(acquired.bytes),
            this.#mimetypes,
        );
        if (await MimetypeBinary.isBinaryMimetype(mimetype, this.#mimetypes)) {
            throw fail(415, "binary-read-unsupported", `File '${resolved.rel}' (${mimetype}) is binary and cannot be opened in the text editor.`, {
                path: resolved.rel,
                mimetype,
                recovery: "Download this file directly instead of opening it in the text editor.",
            });
        }

        const writable = this.#isWritable(resolved.rel, rule, policy, realRoot, acquired.canonical, args.isFullWorkspaceAuthority);
        return Validator.assertWorkspaceFileReadResult({
            path: resolved.rel,
            mimetype,
            sizeBytes: acquired.bytes.length,
            writable,
            revision: toPublicRevision(acquired.revision),
            content: acquired.bytes.toString("utf8"),
        });
    }

    async write(args: {
        readonly workspaceId: number;
        readonly path: string;
        readonly content: string;
        readonly directory?: boolean;
        readonly expectedRevision?: WorkspaceFileRevision;
        readonly createOnly?: boolean;
        readonly actor?: string;
        readonly isFullWorkspaceAuthority?: boolean;
        readonly signal?: AbortSignal;
    }): Promise<WorkspaceFileWriteResult> {
        const { root, realRoot, policy } = await this.#requireProjectRoot(args.workspaceId);
        const resolved = await this.#resolvePath(root, realRoot, policy, args.path);
        this.#assertControlPlaneWriteAdmitted(args.workspaceId, resolved, realRoot, args.isFullWorkspaceAuthority);
        if (args.directory === true) {
            return await this.#writeDirectory({
                workspaceId: args.workspaceId,
                root,
                realRoot,
                policy,
                rawPath: args.path,
                resolved,
                createOnly: args.createOnly,
                expectedRevision: args.expectedRevision,
                actor: args.actor,
                isFullWorkspaceAuthority: args.isFullWorkspaceAuthority,
                signal: args.signal,
            });
        }
        const bytes = Buffer.from(args.content, "utf8");
        const editMax = this.effectiveEditMaxBytes();
        if (editMax >= 0 && bytes.length > editMax) {
            throw fail(413, "file-edit-limit", `Content for '${resolved.rel}' (${bytes.length} bytes) exceeds the ${editMax}-byte inline editor limit.`, {
                path: resolved.rel,
                observedBytes: bytes.length,
                maximumBytes: editMax,
            });
        }

        return FileSnapshot.serialize(resolved.canonical, async () => {
            const currentResolved = await this.#resolvePath(root, realRoot, policy, args.path);
            this.#assertControlPlaneWriteAdmitted(args.workspaceId, currentResolved, realRoot, args.isFullWorkspaceAuthority);
            if (currentResolved.canonical !== resolved.canonical) {
                throw fail(412, "file-revision-conflict", `Target '${resolved.rel}' changed concurrently.`, {
                    path: resolved.rel,
                    currentRevision: null,
                });
            }
            const observed = await FileSnapshot.observe(currentResolved.requested);
            let baseline: FileRevision | null = null;
            let existed = false;
            let existingBytes = 0;
            let creationAdmission: Extract<FileCreationAdmission, { ok: true }> | null = null;

            if (observed !== null) {
                if (!observed.stats.isFile()) {
                    throw fail(403, "path-is-directory", `'${resolved.rel}' is a directory.`, { path: resolved.rel });
                }
                const { overlay, creationKeys } = await this.#resolveMemberOverlay(args.workspaceId, args.signal);
                if (!overlay.members.includes(resolved.rel)) {
                    throw fail(403, "path-occupied-by-nonmember", `A non-member file already occupies '${resolved.rel}'.`, { path: resolved.rel });
                }
                const rule = this.#ruleOf(resolved.rel, overlay, creationKeys);
                if (!this.#isWritable(resolved.rel, rule, policy, realRoot, observed.canonical)) {
                    throw fail(403, "member-read-only", `The mounted member '${resolved.rel}' is read-only.`, { path: resolved.rel });
                }
                const current = await FileSnapshot.acquire(currentResolved.requested, null);
                if (current === null) {
                    throw fail(412, "file-revision-conflict", `File '${resolved.rel}' changed concurrently.`, {
                        path: resolved.rel,
                        currentRevision: null,
                    });
                }
                if (args.createOnly === true) {
                    throw fail(412, "file-revision-conflict", `File '${resolved.rel}' already exists.`, {
                        path: resolved.rel,
                        currentRevision: toPublicRevision(current.revision),
                    });
                }
                if (args.expectedRevision !== undefined && !revisionMatches(args.expectedRevision, current.revision)) {
                    throw fail(412, "file-revision-conflict", `File '${resolved.rel}' was modified since your revision.`, {
                        path: resolved.rel,
                        currentRevision: toPublicRevision(current.revision),
                    });
                }
                const existingMimetype = await FileMaterialization.detectMimetype(observed.canonical, this.#mimetypes);
                if (await MimetypeBinary.isBinaryMimetype(existingMimetype, this.#mimetypes)) {
                    throw fail(415, "binary-write-unsupported", `A text write cannot overwrite binary '${existingMimetype}'.`, {
                        path: resolved.rel,
                        mimetype: existingMimetype,
                    });
                }
                existed = true;
                existingBytes = Number(current.stats.size);
                baseline = current.revision;
            } else {
                if (args.expectedRevision !== undefined) {
                    throw fail(412, "file-revision-conflict", `File '${resolved.rel}' no longer exists.`, {
                        path: resolved.rel,
                        currentRevision: null,
                    });
                }
                const admission = await GitMembership.planCreation(this.#db, args.workspaceId, resolved.rel, args.signal);
                if (!admission.ok) {
                    throw fail(admission.status, admission.code, admission.detail, admission.extensions);
                }
                creationAdmission = admission;
            }

            // Strictly shrinking an existing file reclaims space and remains admitted under quota pressure.
            const deltaBytes = bytes.length - existingBytes;
            if (!(existed && deltaBytes < 0)) {
                await this.#storageAccounting.assertWriteAdmitted({
                    workspaceId: args.workspaceId,
                    estimatedDeltaBytes: Math.max(0, deltaBytes),
                    operation: "workspace.files.write",
                });
            }

            const mimetype = await FileMaterialization.detectSourceMimetype(
                currentResolved.canonical,
                bytesSourceOf(bytes),
                this.#mimetypes,
            );
            if (await MimetypeBinary.isBinaryMimetype(mimetype, this.#mimetypes)) {
                throw fail(415, "binary-write-unsupported", `A text write cannot author binary '${mimetype}'.`, {
                    path: resolved.rel,
                    mimetype,
                });
            }

            const publication = await FilePublication.write(currentResolved.requested, currentResolved.canonical, baseline, bytes);
            if (publication.status === "conflict") {
                const latest = await FileSnapshot.acquire(currentResolved.requested, null);
                throw fail(412, "file-revision-conflict", `File '${resolved.rel}' changed during publication.`, {
                    path: resolved.rel,
                    currentRevision: latest === null ? null : toPublicRevision(latest.revision),
                });
            }
            if (publication.status === "failed") {
                throw fail(500, "write-failed", `Failed to write '${resolved.rel}'.`, { path: resolved.rel });
            }

            const entryId = await this.#syncEntryRow(
                args.workspaceId,
                resolved.rel,
                mimetype,
                bytes,
                publication.revision,
                false,
                args.signal,
            );
            if (!existed && entryId !== null && creationAdmission !== null) {
                await GitMembership.incorporateCreation(this.#db, args.workspaceId, entryId, resolved.rel, creationAdmission);
            }
            MembershipMaterialization.invalidate(this.#db, args.workspaceId, resolved.rel);
            this.#storageAccounting.invalidateWorkspaceFs(root);
            if (existed && deltaBytes < 0) {
                await this.#storageAccounting.noteContentDeletion({ workspaceId: args.workspaceId });
            }
            this.#notifyFileChanged({
                workspaceId: args.workspaceId,
                paths: [resolved.rel],
                source: "client",
                event: "write",
                ...(args.actor !== undefined && args.actor.length > 0 ? { actor: args.actor } : {}),
            });
            return Validator.assertWorkspaceFileWriteResult({
                path: resolved.rel,
                created: !existed,
                sizeBytes: bytes.length,
                mimetype,
                revision: toPublicRevision(publication.revision),
            });
        });
    }

    async #writeDirectory(args: {
        readonly workspaceId: number;
        readonly root: string;
        readonly realRoot: string;
        readonly policy: ParsedProjectRootPolicy;
        readonly rawPath: string;
        readonly resolved: {
            readonly rel: string;
            readonly requested: string;
            readonly canonical: string;
            readonly isMount: boolean;
        };
        readonly createOnly?: boolean;
        readonly expectedRevision?: WorkspaceFileRevision;
        readonly actor?: string;
        readonly isFullWorkspaceAuthority?: boolean;
        readonly signal?: AbortSignal;
    }): Promise<WorkspaceFileWriteResult> {
        const { resolved } = args;
        if (resolved.isMount) {
            throw fail(403, "path-outside-workspace", `Directory creation is confined to the workspace project root; '${args.rawPath}' resolves outside it.`, {
                requestedPath: args.rawPath,
            });
        }
        if (resolved.rel.split("/").includes(".git")) {
            throw fail(403, "git-metadata-forbidden", `Cannot create directory '${resolved.rel}' inside '.git'.`, {
                path: resolved.rel,
            });
        }
        return FileSnapshot.serialize(resolved.canonical, async () => {
            const currentResolved = await this.#resolvePath(args.root, args.realRoot, args.policy, args.rawPath);
            this.#assertControlPlaneWriteAdmitted(args.workspaceId, currentResolved, args.realRoot, args.isFullWorkspaceAuthority);
            if (currentResolved.canonical !== resolved.canonical) {
                throw fail(412, "file-revision-conflict", `Target '${resolved.rel}' changed concurrently.`, {
                    path: resolved.rel,
                    currentRevision: null,
                });
            }
            const occupant = await safeLstat(currentResolved.requested);
            let existed = false;
            if (occupant !== null) {
                if (occupant.isSymbolicLink()) {
                    throw fail(403, "path-occupied-by-nonmember", `A symbolic link already occupies '${resolved.rel}'.`, {
                        path: resolved.rel,
                    });
                }
                if (!occupant.isDirectory()) {
                    throw fail(409, "path-occupied-by-file", `A file already occupies '${resolved.rel}'.`, {
                        path: resolved.rel,
                    });
                }
                existed = true;
                if (args.createOnly === true) {
                    const existingObs = await FileSnapshot.observe(currentResolved.requested);
                    throw fail(412, "file-revision-conflict", `Folder '${resolved.rel}' already exists.`, {
                        path: resolved.rel,
                        currentRevision: existingObs === null ? null : { hash: null, fingerprint: existingObs.fingerprint },
                    });
                }
            } else if (args.expectedRevision !== undefined) {
                throw fail(412, "file-revision-conflict", `Folder '${resolved.rel}' does not exist.`, {
                    path: resolved.rel,
                    currentRevision: null,
                });
            }

            const probeKey = `${resolved.rel}/_`;
            const dirExclusion = await GitMembership.exclusionOf(this.#db, args.workspaceId, resolved.rel);
            if (dirExclusion !== null) {
                throw fail(403, "file-create-excluded", `A members exclusion (\`!${dirExclusion}\`) covers '${resolved.rel}'.`, {
                    path: resolved.rel,
                    glob: dirExclusion,
                });
            }
            const admission = await GitMembership.planCreation(this.#db, args.workspaceId, probeKey, args.signal);
            if (!admission.ok) {
                const detail = admission.detail.replaceAll(probeKey, resolved.rel);
                const extensions = {
                    ...admission.extensions,
                    path: resolved.rel,
                };
                throw fail(admission.status, admission.code, detail, extensions);
            }

            await this.#storageAccounting.assertWriteAdmitted({
                workspaceId: args.workspaceId,
                estimatedDeltaBytes: 0,
                operation: "workspace.files.write",
            });

            await mkdir(currentResolved.requested, { recursive: true });
            const dirObserved = await FileSnapshot.observe(currentResolved.requested);
            if (dirObserved === null || !dirObserved.stats.isDirectory()) {
                throw fail(500, "write-failed", `Failed to create folder '${resolved.rel}'.`, { path: resolved.rel });
            }
            this.#storageAccounting.invalidateWorkspaceFs(args.root);
            if (!existed) {
                this.#notifyFileChanged({
                    workspaceId: args.workspaceId,
                    paths: [resolved.rel],
                    source: "client",
                    event: "write",
                    ...(args.actor !== undefined && args.actor.length > 0 ? { actor: args.actor } : {}),
                });
            }
            return Validator.assertWorkspaceFileWriteResult({
                path: resolved.rel,
                created: !existed,
                sizeBytes: 0,
                mimetype: "inode/directory",
                revision: {
                    hash: null,
                    fingerprint: dirObserved.fingerprint,
                },
            });
        });
    }

    async move(args: {
        readonly workspaceId: number;
        readonly from: string;
        readonly to: string;
        readonly expectedRevision?: WorkspaceFileRevision;
        readonly actor?: string;
        readonly isFullWorkspaceAuthority?: boolean;
        readonly signal?: AbortSignal;
    }): Promise<WorkspaceFileMoveResult> {
        const { root, realRoot, policy } = await this.#requireProjectRoot(args.workspaceId);
        const fromResolved = await this.#resolvePath(root, realRoot, policy, args.from);
        const toResolved = await this.#resolvePath(root, realRoot, policy, args.to);
        this.#assertControlPlaneWriteAdmitted(args.workspaceId, fromResolved, realRoot, args.isFullWorkspaceAuthority);
        this.#assertControlPlaneWriteAdmitted(args.workspaceId, toResolved, realRoot, args.isFullWorkspaceAuthority);
        if (fromResolved.rel === toResolved.rel) {
            throw fail(400, "move-same-path", "Source and destination paths are identical.", { path: fromResolved.rel });
        }

        const lockOrder = [fromResolved.canonical, toResolved.canonical].toSorted();
        const runMove = async (): Promise<WorkspaceFileMoveResult> => {
            const { overlay, rule } = await this.#assertExistingMember(args.workspaceId, fromResolved.rel, fromResolved.requested, args.signal);
            if (!this.#isWritable(fromResolved.rel, rule, policy, realRoot, fromResolved.canonical)) {
                throw fail(403, "member-read-only", `The mounted member '${fromResolved.rel}' is read-only.`, { path: fromResolved.rel });
            }
            const current = await FileSnapshot.acquire(fromResolved.requested, null);
            if (current === null) {
                throw fail(404, "entry-not-found", `No file exists at '${fromResolved.rel}'.`, { path: fromResolved.rel });
            }
            if (args.expectedRevision !== undefined && !revisionMatches(args.expectedRevision, current.revision)) {
                throw fail(412, "file-revision-conflict", `File '${fromResolved.rel}' changed before move.`, {
                    path: fromResolved.rel,
                    currentRevision: toPublicRevision(current.revision),
                });
            }

            const destOccupant = await safeLstat(toResolved.requested);
            if (destOccupant !== null) {
                if (!overlay.members.includes(toResolved.rel) || destOccupant.isDirectory()) {
                    throw fail(403, "path-occupied-by-nonmember", `A non-member or directory already occupies '${toResolved.rel}'.`, {
                        path: toResolved.rel,
                    });
                }
                throw fail(409, "destination-exists", `A file already exists at '${toResolved.rel}'.`, {
                    path: toResolved.rel,
                });
            }

            const admission = await GitMembership.planCreation(this.#db, args.workspaceId, toResolved.rel, args.signal);
            if (!admission.ok) {
                throw fail(admission.status, admission.code, admission.detail, admission.extensions);
            }

            await mkdir(dirname(toResolved.canonical), { recursive: true });
            await rename(fromResolved.canonical, toResolved.canonical);

            const landed = await FileSnapshot.acquire(toResolved.requested, null);
            if (landed === null) {
                throw fail(500, "move-failed", `Moved '${fromResolved.rel}' to '${toResolved.rel}', but failed to verify destination.`, {
                    from: fromResolved.rel,
                    to: toResolved.rel,
                });
            }
            const sizeBytes = Number(landed.stats.size);
            const mimetype = await FileMaterialization.detectMimetype(landed.canonical, this.#mimetypes);
            const binary = await MimetypeBinary.isBinaryMimetype(mimetype, this.#mimetypes);
            const ctx = this.#schemeContext(args.workspaceId, args.signal);

            await EntryCrud.deleteEntry({ authority: "", pathname: fromResolved.rel }, ctx, "file");
            await GitMembership.removeCreationRecord(this.#db, args.workspaceId, fromResolved.rel);

            let bodyBytes: Buffer = Buffer.alloc(0);
            if (!binary && sizeBytes <= FileMaterialization.maximumBytes()) {
                const bounded = await FileSnapshot.acquire(toResolved.requested, FileMaterialization.maximumBytes());
                if (bounded?.bytes !== null && bounded?.bytes !== undefined) {
                    bodyBytes = bounded.bytes;
                }
            }
            const entryId = await this.#syncEntryRow(
                args.workspaceId,
                toResolved.rel,
                mimetype,
                bodyBytes,
                landed.revision,
                binary,
                args.signal,
            );
            if (entryId !== null) {
                await GitMembership.incorporateCreation(this.#db, args.workspaceId, entryId, toResolved.rel, admission);
            }
            MembershipMaterialization.invalidate(this.#db, args.workspaceId, fromResolved.rel);
            MembershipMaterialization.invalidate(this.#db, args.workspaceId, toResolved.rel);
            this.#storageAccounting.invalidateWorkspaceFs(root);
            this.#notifyFileChanged({
                workspaceId: args.workspaceId,
                paths: [fromResolved.rel, toResolved.rel],
                source: "client",
                event: "move",
                ...(args.actor !== undefined && args.actor.length > 0 ? { actor: args.actor } : {}),
            });
            return Validator.assertWorkspaceFileMoveResult({
                from: fromResolved.rel,
                to: toResolved.rel,
                sizeBytes,
                mimetype,
                revision: toPublicRevision(landed.revision),
            });
        };

        return FileSnapshot.serialize(lockOrder[0], () =>
            lockOrder[0] === lockOrder[1]
                ? runMove()
                : FileSnapshot.serialize(lockOrder[1], runMove),
        );
    }

    // {§storage-quota} {§workspace-files} Exempt from 507 write gate so users can free quota when exceeded.
    async delete(args: {
        readonly workspaceId: number;
        readonly path: string;
        readonly expectedRevision?: WorkspaceFileRevision;
        readonly actor?: string;
        readonly isFullWorkspaceAuthority?: boolean;
        readonly signal?: AbortSignal;
    }): Promise<WorkspaceFileDeleteResult> {
        const { root, realRoot, policy } = await this.#requireProjectRoot(args.workspaceId);
        const resolved = await this.#resolvePath(root, realRoot, policy, args.path);
        this.#assertControlPlaneWriteAdmitted(args.workspaceId, resolved, realRoot, args.isFullWorkspaceAuthority);

        return FileSnapshot.serialize(resolved.canonical, async () => {
            const { rule } = await this.#assertExistingMember(args.workspaceId, resolved.rel, resolved.requested, args.signal);
            if (!this.#isWritable(resolved.rel, rule, policy, realRoot, resolved.canonical)) {
                throw fail(403, "member-read-only", `The mounted member '${resolved.rel}' is read-only.`, { path: resolved.rel });
            }
            const current = await FileSnapshot.acquire(resolved.requested, null);
            if (current === null) {
                throw fail(404, "entry-not-found", `No file exists at '${resolved.rel}'.`, { path: resolved.rel });
            }
            if (args.expectedRevision !== undefined && !revisionMatches(args.expectedRevision, current.revision)) {
                throw fail(412, "file-revision-conflict", `File '${resolved.rel}' changed before deletion.`, {
                    path: resolved.rel,
                    currentRevision: toPublicRevision(current.revision),
                });
            }

            const beforeStatus = await this.#storageAccounting.status({
                workspaceId: args.workspaceId,
                refresh: true,
                autoReclaimOnPressure: false,
            });
            await rm(resolved.requested);
            const ctx = this.#schemeContext(args.workspaceId, args.signal);
            await EntryCrud.deleteEntry({ authority: "", pathname: resolved.rel }, ctx, "file");
            await GitMembership.removeCreationRecord(this.#db, args.workspaceId, resolved.rel);
            MembershipMaterialization.invalidate(this.#db, args.workspaceId, resolved.rel);
            this.#storageAccounting.invalidateWorkspaceFs(root);
            const collected = await this.#storageAccounting.collectAfterDeletion(args.workspaceId, beforeStatus.usedBytes);

            this.#notifyFileChanged({
                workspaceId: args.workspaceId,
                paths: [resolved.rel],
                source: "client",
                event: "delete",
                ...(args.actor !== undefined && args.actor.length > 0 ? { actor: args.actor } : {}),
            });
            return Validator.assertWorkspaceFileDeleteResult({
                path: resolved.rel,
                reclaimedBytes: Math.max(collected.reclaimedBytes, Number(current.stats.size)),
            });
        });
    }

    async openDownload(args: {
        readonly workspaceId: number;
        readonly path: string;
        readonly signal?: AbortSignal;
    }): Promise<WorkspaceFileDownload> {
        const { root, realRoot, policy } = await this.#requireProjectRoot(args.workspaceId);
        const resolved = await this.#resolvePath(root, realRoot, policy, args.path);
        await this.#assertExistingMember(args.workspaceId, resolved.rel, resolved.requested, args.signal);
        const acquired = await FileSnapshot.acquire(resolved.requested, null);
        if (acquired === null) {
            throw fail(404, "entry-not-found", `No file exists at '${resolved.rel}'.`, { path: resolved.rel });
        }
        const { mimetype } = await resolveDownloadMimetype({
            path: acquired.canonical,
            source: new FileByteSource(async () => acquired.canonical),
            mimetypes: this.#mimetypes,
            fallback: TEXT_PRIMITIVE_MIMETYPE,
        });
        return {
            path: resolved.rel,
            sizeBytes: Number(acquired.stats.size),
            mimetype,
            revision: toPublicRevision(acquired.revision),
            openStream: () => createReadStream(acquired.canonical),
        };
    }

    async upload(args: {
        readonly workspaceId: number;
        readonly path: string;
        readonly stream: AsyncIterable<Uint8Array>;
        readonly expectedHash?: string;
        readonly createOnly?: boolean;
        readonly actor?: string;
        readonly isFullWorkspaceAuthority?: boolean;
        readonly signal?: AbortSignal;
    }): Promise<WorkspaceFileWriteResult> {
        const { root, realRoot, policy } = await this.#requireProjectRoot(args.workspaceId);
        const resolved = await this.#resolvePath(root, realRoot, policy, args.path);
        this.#assertControlPlaneWriteAdmitted(args.workspaceId, resolved, realRoot, args.isFullWorkspaceAuthority);
        const uploadMax = WorkspaceFiles.uploadMaxBytes();

        // Fast-fail new file creation before buffering stream bytes if already over quota,
        // while allowing replacements of existing files to buffer so shrinking uploads recover quota ({§storage-quota}).
        const preObserved = await FileSnapshot.observe(resolved.requested);
        if (preObserved === null || !preObserved.stats.isFile() || args.createOnly === true) {
            await this.#storageAccounting.assertWriteAdmitted({
                workspaceId: args.workspaceId,
                estimatedDeltaBytes: 1,
                operation: "workspace.files.upload",
            });
        }

        const chunks: Buffer[] = [];
        let totalBytes = 0;
        for await (const chunk of args.stream) {
            args.signal?.throwIfAborted();
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            totalBytes += buf.length;
            if (uploadMax >= 0 && totalBytes > uploadMax) {
                throw fail(413, "file-upload-limit", `Upload for '${resolved.rel}' exceeds the ${uploadMax}-byte upload limit.`, {
                    path: resolved.rel,
                    observedBytes: totalBytes,
                    maximumBytes: uploadMax,
                });
            }
            chunks.push(buf);
        }
        const buffer = Buffer.concat(chunks, totalBytes);

        return FileSnapshot.serialize(resolved.canonical, async () => {
            const currentResolved = await this.#resolvePath(root, realRoot, policy, args.path);
            this.#assertControlPlaneWriteAdmitted(args.workspaceId, currentResolved, realRoot, args.isFullWorkspaceAuthority);
            if (currentResolved.canonical !== resolved.canonical) {
                throw fail(412, "file-revision-conflict", `Target '${resolved.rel}' changed concurrently.`, {
                    path: resolved.rel,
                    currentRevision: null,
                });
            }
            const observed = await FileSnapshot.observe(currentResolved.requested);
            let baseline: FileRevision | null = null;
            let existed = false;
            let existingBytes = 0;
            let creationAdmission: Extract<FileCreationAdmission, { ok: true }> | null = null;

            if (observed !== null) {
                if (!observed.stats.isFile()) {
                    throw fail(403, "path-is-directory", `'${resolved.rel}' is a directory.`, { path: resolved.rel });
                }
                const { overlay, creationKeys } = await this.#resolveMemberOverlay(args.workspaceId, args.signal);
                if (!overlay.members.includes(resolved.rel)) {
                    throw fail(403, "path-occupied-by-nonmember", `A non-member file already occupies '${resolved.rel}'.`, { path: resolved.rel });
                }
                const rule = this.#ruleOf(resolved.rel, overlay, creationKeys);
                if (!this.#isWritable(resolved.rel, rule, policy, realRoot, observed.canonical)) {
                    throw fail(403, "member-read-only", `The mounted member '${resolved.rel}' is read-only.`, { path: resolved.rel });
                }
                const current = await FileSnapshot.acquire(currentResolved.requested, null);
                if (current === null) {
                    throw fail(412, "file-revision-conflict", `File '${resolved.rel}' changed concurrently.`, {
                        path: resolved.rel,
                        currentRevision: null,
                    });
                }
                if (args.createOnly === true) {
                    throw fail(412, "file-revision-conflict", `File '${resolved.rel}' already exists.`, {
                        path: resolved.rel,
                        currentRevision: toPublicRevision(current.revision),
                    });
                }
                if (args.expectedHash !== undefined && current.revision.hash !== args.expectedHash) {
                    throw fail(412, "file-revision-conflict", `File '${resolved.rel}' ETag does not match If-Match.`, {
                        path: resolved.rel,
                        currentRevision: toPublicRevision(current.revision),
                    });
                }
                existed = true;
                existingBytes = Number(current.stats.size);
                baseline = current.revision;
            } else {
                if (args.expectedHash !== undefined) {
                    throw fail(412, "file-revision-conflict", `File '${resolved.rel}' does not exist.`, {
                        path: resolved.rel,
                        currentRevision: null,
                    });
                }
                const admission = await GitMembership.planCreation(this.#db, args.workspaceId, resolved.rel, args.signal);
                if (!admission.ok) {
                    throw fail(admission.status, admission.code, admission.detail, admission.extensions);
                }
                creationAdmission = admission;
            }

            // Strictly shrinking an existing file reclaims space and remains admitted under quota pressure.
            const deltaBytes = buffer.length - existingBytes;
            if (!(existed && deltaBytes < 0)) {
                await this.#storageAccounting.assertWriteAdmitted({
                    workspaceId: args.workspaceId,
                    estimatedDeltaBytes: Math.max(0, deltaBytes),
                    operation: "workspace.files.upload",
                });
            }

            const mimetype = await FileMaterialization.detectSourceMimetype(
                currentResolved.canonical,
                bytesSourceOf(buffer),
                this.#mimetypes,
            );
            const binary = await MimetypeBinary.isBinaryMimetype(mimetype, this.#mimetypes);

            const publication = await FilePublication.write(currentResolved.requested, currentResolved.canonical, baseline, buffer);
            if (publication.status === "conflict") {
                const latest = await FileSnapshot.acquire(currentResolved.requested, null);
                throw fail(412, "file-revision-conflict", `File '${resolved.rel}' changed during upload.`, {
                    path: resolved.rel,
                    currentRevision: latest === null ? null : toPublicRevision(latest.revision),
                });
            }
            if (publication.status === "failed") {
                throw fail(500, "write-failed", `Failed to write uploaded file '${resolved.rel}'.`, { path: resolved.rel });
            }

            const entryId = await this.#syncEntryRow(
                args.workspaceId,
                resolved.rel,
                mimetype,
                buffer,
                publication.revision,
                binary,
                args.signal,
            );
            if (!existed && entryId !== null && creationAdmission !== null) {
                await GitMembership.incorporateCreation(this.#db, args.workspaceId, entryId, resolved.rel, creationAdmission);
            }
            MembershipMaterialization.invalidate(this.#db, args.workspaceId, resolved.rel);
            this.#storageAccounting.invalidateWorkspaceFs(root);
            if (existed && deltaBytes < 0) {
                await this.#storageAccounting.noteContentDeletion({ workspaceId: args.workspaceId });
            }
            this.#notifyFileChanged({
                workspaceId: args.workspaceId,
                paths: [resolved.rel],
                source: "client",
                event: "write",
                ...(args.actor !== undefined && args.actor.length > 0 ? { actor: args.actor } : {}),
            });
            return Validator.assertWorkspaceFileWriteResult({
                path: resolved.rel,
                created: !existed,
                sizeBytes: buffer.length,
                mimetype,
                revision: toPublicRevision(publication.revision),
            });
        });
    }
}
