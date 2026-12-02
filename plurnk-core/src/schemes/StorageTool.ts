// {§storage-quota} Native `plurnk.storage` runtime tool for quota inspection and
// proposal-gated cleanup (`delete_session`, `delete_workspace`, `remove_path`)
// admitted even when quota is exceeded.

import {
    errnoCode,
    isRecord,
    type ApplicationSessionDeletion,
    type ApplicationWorkspaceDeletion,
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
import ProjectRootPolicy from "../core/ProjectRootPolicy.ts";
import { OperationFailureError } from "../core/results.ts";

export interface StorageToolPort {
    readonly db: Db;
    readonly storageStatus: (args?: { readonly workspaceId?: number; readonly refresh?: boolean }) => Promise<ServiceStorageStatus>;
    readonly deleteSession: (args: { readonly workspaceId: number; readonly sessionId: number }) => Promise<ApplicationSessionDeletion>;
    readonly deleteWorkspace: (args: { readonly workspaceId: number; readonly deleteFiles?: boolean; readonly allowUnconfinedFiles?: boolean }) => Promise<ApplicationWorkspaceDeletion>;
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
            enum: ["status", "delete_session", "delete_workspace", "remove_path"],
            description: "Storage action: 'status' inspects usage, 'remove_path' removes a file or folder inside the workspace project root, 'delete_session' permanently deletes a quiescent session, 'delete_workspace' permanently deletes a quiescent workspace.",
        },
        session: {
            type: "string",
            minLength: 1,
            description: "Quiescent model session name in this workspace to delete (for action='delete_session').",
        },
        workspace: {
            type: "string",
            minLength: 1,
            description: "Quiescent workspace name (other than the active workspace) to delete (for action='delete_workspace').",
        },
        path: {
            type: "string",
            minLength: 1,
            description: "Project-root-relative file or folder path to permanently remove (for action='remove_path').",
        },
        deleteFiles: {
            type: "boolean",
            description: "Optional flag for action='delete_workspace' (confined workspace files only for model callers).",
        },
    },
    examples: [
        { action: "status" },
        { action: "remove_path", path: "exports/old-archive/" },
        { action: "delete_session", session: "old-audit" },
    ],
} as const satisfies JsonSchema;

const STORAGE_SUMMARY = "Inspect storage usage or permanently remove unused project paths, sessions, or workspaces.";
const STORAGE_DETAILS = "Admitted even when storage quota is exceeded. `status` (`read`) runs without review; destructive actions (`remove_path`, `delete_session`, `delete_workspace`) are `host` effects and propose for user confirmation. Use `kill` or `edit` to remove or trim Extended Storage entries (`workspace:///`, `session://`).";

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

const measureSubtreeBytes = async (targetPath: string): Promise<number> => {
    let total = 0;
    const st = await lstat(targetPath);
    if (st.isSymbolicLink()) return 0;
    if (st.isFile()) return st.size;
    if (!st.isDirectory()) return 0;
    const stack: string[] = [targetPath];
    while (stack.length > 0) {
        const dir = stack.pop()!;
        const entries = await readdir(dir, { withFileTypes: true });
        for (const entry of entries) {
            if (entry.isSymbolicLink()) continue;
            const full = join(dir, entry.name);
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
    return total;
};

export const storageActionEffect = (body: string): Effect => {
    try {
        const parsed: unknown = JSON.parse(body);
        if (!isRecord(parsed) || typeof parsed.action !== "string") return "read";
        if (parsed.action === "remove_path" || parsed.action === "delete_session" || parsed.action === "delete_workspace") {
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

    constructor(
        port: StorageToolPort,
        options: { readonly workspaceId: number; readonly sessionId?: number; readonly metadata?: ExecutorMetadata },
    ) {
        super(options.metadata ?? { runtime: "plurnk", glyph: "💾" });
        this.#port = port;
        this.#workspaceId = options.workspaceId;
        this.#sessionId = options.sessionId;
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
        let parsed: unknown;
        try {
            parsed = JSON.parse(body);
        } catch {
            return this.#fail(
                setState,
                "invalid-body",
                400,
                "The storage tool arguments must be valid JSON.",
                { recovery: 'Pass `{"action":"status"}`, `{"action":"remove_path","path":"..."}`, `{"action":"delete_session","session":"..."}`, or `{"action":"delete_workspace","workspace":"..."}`.' },
            );
        }
        if (!isRecord(parsed) || typeof parsed.action !== "string") {
            return this.#fail(
                setState,
                "action-required",
                400,
                "storage requires an `action` field ('status', 'delete_session', 'delete_workspace', or 'remove_path').",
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
                    const status = await this.#port.storageStatus({ workspaceId: this.#workspaceId, refresh: true });
                    return emit({
                        ...status,
                        largest: status.largest.filter((item) => item.workspaceId === this.#workspaceId || item.kind === "workspace"),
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
                case "delete_workspace": {
                    if (typeof parsed.workspace !== "string" || parsed.workspace.trim().length === 0) {
                        return this.#fail(setState, "workspace-required", 400, "delete_workspace requires a non-empty `workspace` name.");
                    }
                    const workspaceName = parsed.workspace.trim();
                    const wsRow = await this.#port.db.envelope_get_workspace_by_name.get<{ id: number }>({ name: workspaceName });
                    if (wsRow === undefined) {
                        return this.#fail(setState, "workspace-not-found", 404, `Workspace '${workspaceName}' does not exist.`);
                    }
                    if (wsRow.id === this.#workspaceId) {
                        return this.#fail(setState, "cannot-delete-active-workspace", 409, "Cannot delete the currently active workspace from within itself.");
                    }
                    const deletion = await this.#port.deleteWorkspace({
                        workspaceId: wsRow.id,
                        ...(typeof parsed.deleteFiles === "boolean" ? { deleteFiles: parsed.deleteFiles } : {}),
                        // Never allow model-driven workspace deletion to delete an unrestricted host directory on disk.
                        allowUnconfinedFiles: false,
                    });
                    const status = await this.#port.storageStatus({ workspaceId: this.#workspaceId, refresh: true });
                    return emit({
                        action: "delete_workspace",
                        workspace: workspaceName,
                        deletedWorkspaceId: deletion.id,
                        deletedFiles: deletion.deletedFiles,
                        reclaimedBytes: deletion.reclaimedBytes,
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
                    const rawRel = parsed.path.trim().replace(/^\/+/u, "").replace(/\/+$/u, "");
                    if (
                        rawRel.length === 0
                        || rawRel === "."
                        || rawRel === ".."
                        || isAbsolute(parsed.path.trim())
                        || rawRel.split("/").some((segment) => segment === "" || segment === "." || segment === "..")
                    ) {
                        return this.#fail(setState, "path-invalid", 403, `'${parsed.path}' must be a relative path strictly inside the workspace project root.`);
                    }
                    const candidate = resolve(projectRoot, rawRel);
                    const realRoot = await realpath(projectRoot);
                    if (!(await ProjectRootPolicy.isWithinDirectory(realRoot, candidate))) {
                        return this.#fail(setState, "path-outside-workspace", 403, `'${rawRel}' resolves outside the workspace project root.`);
                    }
                    const relToRoot = relative(realRoot, candidate);
                    if (relToRoot === "" || relToRoot.startsWith("..") || isAbsolute(relToRoot)) {
                        return this.#fail(setState, "path-outside-workspace", 403, `'${rawRel}' cannot target the workspace root itself.`);
                    }
                    let targetStat;
                    try {
                        targetStat = await lstat(candidate);
                    } catch (cause) {
                        if (errnoCode(cause) === "ENOENT") {
                            return this.#fail(setState, "path-not-found", 404, `'${rawRel}' does not exist in this workspace.`);
                        }
                        throw cause;
                    }
                    if (targetStat.isSymbolicLink()) {
                        return this.#fail(setState, "symlink-unsupported", 403, `Refusing to remove symlink '${rawRel}' via storage tool.`);
                    }
                    const canonical = await realpath(candidate);
                    const relCanonical = relative(realRoot, canonical);
                    if (relCanonical === "" || relCanonical.startsWith("..") || isAbsolute(relCanonical)) {
                        return this.#fail(setState, "path-outside-workspace", 403, `'${rawRel}' resolves outside the workspace project root.`);
                    }

                    const estimatedBytes = await measureSubtreeBytes(canonical);
                    await rm(canonical, { recursive: true, force: false });

                    // Clean up matching file entries and creation constraints beneath this path.
                    const normalizedRel = relCanonical.replaceAll("\\", "/");
                    await this.#port.db.storage_delete_workspace_file_entries.run({
                        workspace_id: this.#workspaceId,
                        exact_path: normalizedRel,
                        prefix_glob: `${normalizedRel}/*`,
                    });
                    await this.#port.db.storage_delete_workspace_creation_constraints.run({
                        workspace_id: this.#workspaceId,
                        exact_path: normalizedRel,
                        prefix_glob: `${normalizedRel}/*`,
                    });

                    this.#port.invalidateWorkspaceFs(projectRoot);
                    const collected = await this.#port.collectAfterDeletion(this.#workspaceId);
                    this.#port.notifyFileChanged?.({
                        workspaceId: this.#workspaceId,
                        paths: [normalizedRel],
                        source: "model",
                        event: "delete",
                    });
                    return emit({
                        action: "remove_path",
                        path: normalizedRel,
                        removedBytes: estimatedBytes,
                        reclaimedBytes: collected.reclaimedBytes,
                        usedBytes: collected.status.usedBytes,
                        quotaBytes: collected.status.quotaBytes,
                        state: collected.status.state,
                    });
                }
                default:
                    return this.#fail(
                        setState,
                        "action-invalid",
                        400,
                        `Unknown storage action ${JSON.stringify(parsed.action)}; expected 'status', 'delete_session', 'delete_workspace', or 'remove_path'.`,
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
