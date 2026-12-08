// {§storage-quota} {§workspace-horizon} Native `plurnk.storage` runtime tool for workspace-confined
// quota inspection and proposal-gated cleanup (`delete_session`, `remove_path`), admitted even when quota is exceeded.

import {
    errnoCode,
    isRecord,
    type ApplicationSessionDeletion,
    type JsonSchema,
    type ServiceStorageStatus,
    type WorkspaceFileChangedNotification,
} from "@plurnk/plurnk-contracts";
import {
    BaseExecutor,
    Results,
    type ChannelDecl,
    type Effect,
    type ExecArgs,
    type ExecResult,
    type ExecutorMetadata,
    type RuntimeAvailability,
    type RuntimeRegisteredTool,
} from "@plurnk/plurnk-execs";
import { lstat, readdir, realpath, rm } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import type { Db } from "../core/Db.ts";
import FileSnapshot from "../core/FileSnapshot.ts";
import type HostPaths from "../core/HostPaths.ts";
import MembershipMaterialization from "../core/MembershipMaterialization.ts";
import PathGlob from "../core/PathGlob.ts";
import ProjectRootPolicy from "../core/ProjectRootPolicy.ts";
import { OperationFailureError } from "../core/results.ts";

export interface StorageToolPort {
    readonly db: Db;
    readonly hostPaths?: HostPaths;
    readonly storageStatus: (args?: { readonly workspaceId?: number; readonly callerSessionId?: number; readonly refresh?: boolean; readonly readOnly?: boolean }) => Promise<ServiceStorageStatus>;
    readonly deleteSession: (args: { readonly workspaceId: number; readonly sessionId: number }) => Promise<ApplicationSessionDeletion>;
    readonly invalidateWorkspaceFs: (projectRoot?: string | null) => void;
    readonly collectAfterDeletion: (workspaceId?: number) => Promise<{ readonly reclaimedBytes: number; readonly status: ServiceStorageStatus }>;
    readonly notifyFileChanged?: (payload: WorkspaceFileChangedNotification) => void;
}

const STORAGE_TOOL_SCHEMA = {
    type: "object",
    additionalProperties: false,
    required: ["action"],
    properties: {
        action: {
            type: "string",
            enum: ["status", "delete_session", "remove_path"],
            description: "Storage action: 'status' inspects usage, 'remove_path' permanently removes a file or folder inside this workspace's project root, 'delete_session' permanently deletes a quiescent session in this workspace.",
        },
        session: {
            type: "string",
            minLength: 1,
            description: "Quiescent child or fork session name spawned by this session to delete (for action='delete_session').",
        },
        path: {
            type: "string",
            minLength: 1,
            description: "Project-root-relative file or folder path to permanently remove (for action='remove_path').",
        },
    },
    examples: [
        { action: "status" },
        { action: "remove_path", path: "exports/old-archive/" },
        { action: "delete_session", session: "old-audit" },
    ],
} as const satisfies JsonSchema;

const STORAGE_SUMMARY = "Inspect storage usage or permanently remove unused project paths or sessions in this workspace.";
const STORAGE_DETAILS = "Admitted even when storage quota is exceeded. `status` (`read`) runs without review; destructive actions (`remove_path`, `delete_session`) are `host` effects and propose for user confirmation. Use `kill` or `edit` to remove or trim Extended Storage entries (`workspace:///`, `session://`); `kill` an execution address (`exec:///...`) to stop it, or `kill` a channel (`exec:///...#stdout`), `range`, or `pattern` on a terminated execution to delete or trim its output.";

export const storageRegisteredTool: RuntimeRegisteredTool = {
    target: "storage",
    summary: STORAGE_SUMMARY,
    invocation: {
        target: { role: "Plurnk tool", kind: "literal", required: true },
        body: { role: "Storage arguments", required: true, mimetype: "application/json" },
        inputSchema: STORAGE_TOOL_SCHEMA,
    },
    details: STORAGE_DETAILS,
    definition: {
        name: "storage",
        description: `${STORAGE_SUMMARY}\n\n${STORAGE_DETAILS}`,
        inputSchema: STORAGE_TOOL_SCHEMA,
    },
};

type SubtreeInspection =
    | { readonly ok: true; readonly bytes: number; readonly isDirectory: boolean }
    | { readonly ok: false; readonly code: string; readonly detail: string };

const inspectRemovalSubtree = async (
    canonical: string,
    realRoot: string,
    normalizedRel: string,
    excludeGlobs: readonly string[],
): Promise<SubtreeInspection> => {
    const isExcluded = (relPath: string): boolean =>
        excludeGlobs.some((glob) => PathGlob.matches(relPath, glob));

    if (isExcluded(normalizedRel)) {
        return {
            ok: false,
            code: "path-excluded",
            detail: `storage remove_path does not remove excluded path '${normalizedRel}'.`,
        };
    }

    const st = await lstat(canonical);
    if (st.isSymbolicLink()) {
        return { ok: false, code: "symlink-unsupported", detail: `storage remove_path does not remove symlink '${normalizedRel}'.` };
    }
    if (st.isFile()) {
        return { ok: true, bytes: st.size, isDirectory: false };
    }
    if (!st.isDirectory()) {
        return { ok: true, bytes: 0, isDirectory: false };
    }

    let total = 0;
    const stack: string[] = [canonical];
    while (stack.length > 0) {
        const dir = stack.pop()!;
        const entries = await readdir(dir, { withFileTypes: true });
        for (const entry of entries) {
            if (entry.name === ".git") {
                return {
                    ok: false,
                    code: "path-protected",
                    detail: `storage remove_path does not remove '${normalizedRel}' because it contains '.git' repository metadata.`,
                };
            }
            const full = join(dir, entry.name);
            const childRel = relative(realRoot, full).replaceAll("\\", "/");
            if (isExcluded(childRel)) {
                return {
                    ok: false,
                    code: "path-excluded",
                    detail: `storage remove_path does not remove '${normalizedRel}' because '${childRel}' is excluded from workspace membership.`,
                };
            }
            if (entry.isSymbolicLink()) continue;
            if (entry.isDirectory()) {
                stack.push(full);
            } else if (entry.isFile()) {
                try {
                    const child = await lstat(full);
                    if (child.isFile()) total += child.size;
                } catch {
                    // ignore vanished files during estimation
                }
            }
        }
    }
    return { ok: true, bytes: total, isDirectory: true };
};

export const storageActionEffect = (body: string): Effect => {
    try {
        const parsed: unknown = JSON.parse(body);
        if (!isRecord(parsed) || typeof parsed.action !== "string") return "read";
        if (parsed.action === "remove_path" || parsed.action === "delete_session") {
            return "host";
        }
        return "read";
    } catch {
        return "read";
    }
};

export default class StorageTool extends BaseExecutor {
    readonly #port: StorageToolPort;
    readonly #workspaceId: number;
    readonly #sessionId: number | undefined;
    readonly #writer: "model" | "client" | "_plurnk";

    constructor(
        port: StorageToolPort,
        options: {
            readonly workspaceId: number;
            readonly sessionId?: number;
            readonly writer?: "model" | "client" | "_plurnk";
            readonly metadata?: ExecutorMetadata;
        },
    ) {
        super(options.metadata ?? { runtime: "plurnk", glyph: "💾" });
        this.#port = port;
        this.#workspaceId = options.workspaceId;
        this.#sessionId = options.sessionId;
        this.#writer = options.writer ?? "model";
    }

    get channels(): Readonly<Record<string, ChannelDecl>> {
        return { results: { mimetype: "application/json" } };
    }

    override effect(_target: string | null): Effect {
        return "host";
    }

    override async probe(): Promise<RuntimeAvailability> {
        return { available: true, detail: "in-process" };
    }

    #fail(
        setState: ExecArgs["setState"],
        code: string,
        status: number,
        detail: string,
        extensions: Readonly<Record<string, unknown>> = {},
    ): ExecResult {
        setState("results", "errored");
        return Results.failure("executor:storage", code, status, detail, {}, { retryable: false, ...extensions });
    }

    override async run({ body, signal, write, setState }: ExecArgs): Promise<ExecResult> {
        const workingForm = 'mcp({ server: "plurnk", tool: "storage", aside: "...", arguments: { action: "status" } })';
        let parsed: unknown;
        try {
            parsed = JSON.parse(body);
        } catch {
            return this.#fail(
                setState,
                "invalid-body",
                400,
                "storage requires a JSON object with `action` (`status`, `remove_path`, or `delete_session`).",
                { recovery: workingForm },
            );
        }
        if (!isRecord(parsed) || typeof parsed.action !== "string") {
            return this.#fail(
                setState,
                "action-required",
                400,
                "storage requires a JSON object with `action` (`status`, `remove_path`, or `delete_session`).",
                { recovery: workingForm },
            );
        }

        signal.throwIfAborted();
        const emit = (payload: unknown): ExecResult => {
            write("results", `${JSON.stringify(payload, null, 2)}\n`, "application/json");
            setState("results", "closed");
            return { status: 200 };
        };

        try {
            switch (parsed.action) {
                case "status": {
                    const callerSessionId = this.#writer === "model" ? this.#sessionId : undefined;
                    const status = await this.#port.storageStatus({
                        workspaceId: this.#workspaceId,
                        ...(callerSessionId === undefined ? {} : { callerSessionId }),
                        refresh: true,
                        readOnly: true,
                    });
                    // {§workspace-horizon}: preserve host/service posture while confining workspaces and largest to this workspace.
                    return emit({
                        ...status,
                        workspaces: status.workspaces.filter((w) => w.id === this.#workspaceId),
                        largest: status.largest.filter((item) => item.workspaceId === this.#workspaceId && item.kind !== "workspace"),
                    });
                }
                case "delete_session": {
                    if (typeof parsed.session !== "string" || parsed.session.trim().length === 0) {
                        return this.#fail(setState, "session-required", 400, "delete_session requires a non-empty `session` name.");
                    }
                    const sessionName = parsed.session.trim();
                    const row = await this.#port.db.envelope_get_session_by_name.get<{ id: number; origin: string }>({
                        workspace_id: this.#workspaceId,
                        name: sessionName,
                    });
                    if (row === undefined) {
                        return this.#fail(setState, "session-not-found", 404, `Session '${sessionName}' does not exist in this workspace.`);
                    }
                    if (this.#sessionId !== undefined && row.id === this.#sessionId) {
                        return this.#fail(setState, "cannot-delete-current-session", 409, "A session cannot delete itself while running.");
                    }
                    if (this.#writer === "model" && this.#sessionId !== undefined) {
                        const descendants = await this.#port.db.storage_session_descendants.all<{ id: number }>({
                            workspace_id: this.#workspaceId,
                            session_id: this.#sessionId,
                        });
                        if (!descendants.some((d) => d.id === row.id)) {
                            return this.#fail(
                                setState,
                                "session-not-descendant",
                                403,
                                `Session '${sessionName}' is not a child or fork of the current session; a model session may only delete its own quiescent children and forks.`,
                            );
                        }
                    }
                    const deletion = await this.#port.deleteSession({
                        workspaceId: this.#workspaceId,
                        sessionId: row.id,
                    });
                    const status = await this.#port.storageStatus({ workspaceId: this.#workspaceId, refresh: true });
                    return emit({
                        action: "delete_session",
                        session: sessionName,
                        deletedSessionIds: deletion.sessionIds,
                        reclaimedBytes: deletion.reclaimedBytes ?? 0,
                        usedBytes: status.usedBytes,
                        quotaBytes: status.quotaBytes,
                        state: status.state,
                    });
                }
                case "remove_path": {
                    if (typeof parsed.path !== "string" || parsed.path.trim().length === 0) {
                        return this.#fail(setState, "path-required", 400, "remove_path requires a non-empty project-relative `path`.");
                    }
                    const wsRow = await this.#port.db.envelope_get_workspace.get<{ project_root: string | null }>({ id: this.#workspaceId });
                    const projectRoot = wsRow?.project_root ?? null;
                    if (projectRoot === null) {
                        return this.#fail(setState, "project-root-required", 400, "This workspace is headless and has no project directory.");
                    }
                    const rootPolicy = ProjectRootPolicy.parse(process.env, this.#port.hostPaths?.home);
                    if (rootPolicy.mode === "none") {
                        return this.#fail(setState, "project-root-forbidden", 403, "Project roots are disabled by operator policy.");
                    }
                    if (rootPolicy.mode === "confined" && !(await ProjectRootPolicy.isWithinDirectory(rootPolicy.base, projectRoot))) {
                        return this.#fail(setState, "project-root-confined", 403, "The workspace project root is outside the operator-permitted directory.");
                    }

                    const rawRel = parsed.path.trim().replace(/^\/+/u, "").replace(/\/+$/u, "");
                    const segments = rawRel.split("/");
                    if (
                        rawRel.length === 0
                        || rawRel === "."
                        || rawRel === ".."
                        || isAbsolute(parsed.path.trim())
                        || segments.some((segment) => segment === "" || segment === "." || segment === "..")
                    ) {
                        return this.#fail(setState, "path-invalid", 403, `'${parsed.path}' must be a relative path strictly inside the workspace project root.`);
                    }
                    if (segments.includes(".git")) {
                        return this.#fail(setState, "path-protected", 403, "storage remove_path does not remove '.git' repository metadata.");
                    }

                    const realRoot = await realpath(projectRoot);
                    const candidate = resolve(realRoot, rawRel);
                    const relToRoot = relative(realRoot, candidate);
                    if (relToRoot === "" || relToRoot === ".." || relToRoot.startsWith("../") || isAbsolute(relToRoot)) {
                        return this.#fail(setState, "path-outside-workspace", 403, `'${rawRel}' resolves outside the workspace project root.`);
                    }

                    let targetStat;
                    try {
                        targetStat = await lstat(candidate);
                    } catch (cause) {
                        if (errnoCode(cause) === "ENOENT" || errnoCode(cause) === "ENOTDIR") {
                            return this.#fail(setState, "path-not-found", 404, `'${rawRel}' does not exist in this workspace.`);
                        }
                        throw cause;
                    }
                    if (targetStat.isSymbolicLink()) {
                        return this.#fail(setState, "symlink-unsupported", 403, `storage remove_path does not remove symlink '${rawRel}'.`);
                    }
                    const canonical = await realpath(candidate);
                    const relCanonical = relative(realRoot, canonical);
                    if (relCanonical === "" || relCanonical === ".." || relCanonical.startsWith("../") || isAbsolute(relCanonical)) {
                        return this.#fail(setState, "path-outside-workspace", 403, `'${rawRel}' resolves outside the workspace project root.`);
                    }
                    const normalizedRel = relCanonical.replaceAll("\\", "/");
                    if (normalizedRel.split("/").includes(".git")) {
                        return this.#fail(setState, "path-protected", 403, "storage remove_path does not remove '.git' repository metadata.");
                    }

                    return await FileSnapshot.serialize(canonical, async () => {
                        let lockedStat;
                        try {
                            lockedStat = await lstat(candidate);
                        } catch (cause) {
                            if (errnoCode(cause) === "ENOENT" || errnoCode(cause) === "ENOTDIR") {
                                return this.#fail(setState, "path-not-found", 404, `'${rawRel}' does not exist in this workspace.`);
                            }
                            throw cause;
                        }
                        if (lockedStat.isSymbolicLink()) {
                            return this.#fail(setState, "symlink-unsupported", 403, `storage remove_path does not remove symlink '${rawRel}'.`);
                        }
                        const lockedCanonical = await realpath(candidate);
                        if (lockedCanonical !== canonical) {
                            return this.#fail(setState, "path-changed", 409, `'${rawRel}' changed concurrently before removal.`);
                        }

                        const constraints = await this.#port.db.crud_list_workspace_constraints.all<{
                            effect: "include" | "exclude";
                            glob: string;
                        }>({ workspace_id: this.#workspaceId });
                        const excludeGlobs = constraints
                            .filter((c) => c.effect === "exclude")
                            .map((c) => c.glob);

                        const inspection = await inspectRemovalSubtree(canonical, realRoot, normalizedRel, excludeGlobs);
                        if (!inspection.ok) {
                            return this.#fail(setState, inspection.code, 403, inspection.detail);
                        }

                        await rm(canonical, { recursive: true, force: false });

                        await this.#port.db.storage_delete_workspace_file_entries.run({
                            workspace_id: this.#workspaceId,
                            exact_path: normalizedRel,
                        });
                        await this.#port.db.storage_delete_workspace_creation_constraints.run({
                            workspace_id: this.#workspaceId,
                            exact_path: normalizedRel,
                        });
                        MembershipMaterialization.invalidate(
                            this.#port.db,
                            this.#workspaceId,
                            inspection.isDirectory ? undefined : normalizedRel,
                        );

                        this.#port.invalidateWorkspaceFs(projectRoot);
                        const collected = await this.#port.collectAfterDeletion(this.#workspaceId);
                        this.#port.notifyFileChanged?.({
                            workspaceId: this.#workspaceId,
                            paths: [normalizedRel],
                            source: this.#writer === "client" ? "client" : "model",
                            event: "delete",
                        });
                        return emit({
                            action: "remove_path",
                            path: normalizedRel,
                            removedBytes: inspection.bytes,
                            reclaimedBytes: collected.reclaimedBytes,
                            usedBytes: collected.status.usedBytes,
                            quotaBytes: collected.status.quotaBytes,
                            state: collected.status.state,
                        });
                    });
                }
                default:
                    return this.#fail(
                        setState,
                        "action-invalid",
                        400,
                        `Unknown storage action ${JSON.stringify(parsed.action)}; expected 'status', 'delete_session', or 'remove_path'.`,
                    );
            }
        } catch (cause) {
            if (cause instanceof OperationFailureError) {
                setState("results", "errored");
                return cause.result;
            }
            throw cause;
        }
    }
}
