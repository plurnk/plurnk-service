// {§module-seam-slices} {§provider-request-authority} {§share}
// Daemon seam collaborators: committed log/reply broadcast, provider metadata collection, workspace paths, and session policy broadcast.
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, extname, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { Worker } from "node:worker_threads";
import {
    addressOf,
    buildMessageAttachmentResourceUri,
    excerptOf,
    extractMessageId,
    isRecord,
    type ApplicationDaemonPolicy,
    type ApplicationSessionOrigin,
    type Notice,
    type SessionRepliedAttachment,
    type SessionVisibility,
} from "@plurnk/plurnk-contracts";
import type { ShareExportDownload, ShareExportFormat } from "@plurnk/plurnk-contracts/port";
import { RuntimeDeclaration, type RuntimeRegistration } from "@plurnk/plurnk-execs";
import { ConfigurationError } from "@plurnk/plurnk-meta";
import type {
    ProviderMetadataContext,
    ProviderMetadataContributor,
    WorkspaceModuleEntryListQuery,
    WorkspaceModuleEntryRecord,
    WorkspacePaths,
} from "@plurnk/plurnk-modules";
import { MODULE_METADATA_MAX_KEYS, isValidModuleMetadataKey } from "@plurnk/plurnk-providers";
import type { Db } from "../sql/Db.ts";
import type Engine from "../loop/Engine.ts";
import type { RegistryEntry } from "../schemes/ExecutorRegistry.ts";
import FileCreationPolicy from "../config/file-creation-policy.ts";
import type HostPaths from "../config/HostPaths.ts";
import ProjectRootPolicy, { type ParsedProjectRootPolicy } from "../config/ProjectRootPolicy.ts";
import Results, { OperationFailureError } from "../sql/results.ts";
import WorkspaceConfig from "../config/WorkspaceConfig.ts";
import { workspacePaths } from "../config/AgentRoots.ts";
import ClientInput from "./client-input.ts";
import type DrainSupervisor from "./DrainSupervisor.ts";
import EnvFunctionality, { ENV_OWNER } from "../schemes/EnvFunctionality.ts";
import LogEntry from "./logEntry.ts";
import type { HostSetupSeam } from "./ModuleHost.ts";
import type NotificationHub from "./NotificationHub.ts";
import NotificationsEndpoint from "./NotificationsEndpoint.ts";
import type SessionModels from "./SessionModels.ts";
import type StorageAccounting from "../schemes/StorageAccounting.ts";
import type WorkspacePlaces from "./WorkspacePlaces.ts";
import type WorkspaceResidency from "./WorkspaceResidency.ts";

export const emitCommittedLogEntry = async (
    db: Db,
    notifications: NotificationHub,
    workspaceId: number,
    logEntryId: number,
): Promise<void> => {
    const entry = await LogEntry.fetchLogEntry(db, logEntryId);
    notifications.emitRuntimeStream(workspaceId, "log/entry", { entry });
    const isProactiveAcpSend =
        entry.op === "send" &&
        entry.scheme === "acp" &&
        (entry.pathname === null || entry.pathname === "" || entry.pathname === "/");
    if (
        (entry.origin !== "model" && !isProactiveAcpSend) ||
        entry.state !== "resolved" ||
        entry.statusRx >= 400 ||
        (entry.op !== "send" && entry.op !== "done" && entry.op !== "fail")
    ) {
        return;
    }
    const row = await db.overview_reply_by_entry.get<{
        id: number;
        replyAt: string;
        workspaceName: string;
        sessionName: string;
        promptSource: string | null;
        replyCompletion: number | null;
        replyCoordinate: string;
        words: string | null;
    }>({ entry_id: logEntryId });
    if (row === undefined || (row.replyCompletion !== 200 && row.replyCompletion !== 499)) {
        return;
    }
    const effectiveOrigin: ApplicationSessionOrigin = entry.origin === "model" ? "model" : "_plurnk";
    const rawDirectTarget = isProactiveAcpSend
        ? (addressOf(entry) ??
          (isRecord(entry.rx) &&
          Array.isArray(entry.rx.repliedTo) &&
          typeof entry.rx.repliedTo[0] === "string"
              ? entry.rx.repliedTo[0]
              : null))
        : null;
    const directTarget =
        typeof rawDirectTarget === "string" && rawDirectTarget.startsWith("acp://")
            ? rawDirectTarget
            : undefined;
    const hasData = isRecord(entry.rx) && Object.hasOwn(entry.rx, "data") && entry.rx.data !== undefined;
    const rawAttachments =
        isRecord(entry.rx) && Array.isArray(entry.rx.attachments)
            ? entry.rx.attachments.filter(isRecord)
            : [];
    const attachments: SessionRepliedAttachment[] = rawAttachments.flatMap((item, index) => {
        const name =
            typeof item.name === "string" && item.name.trim().length > 0
                ? item.name.trim()
                : `attachment-${index}`;
        const mimeType =
            typeof item.mediaType === "string" && item.mediaType.trim().length > 0
                ? item.mediaType.trim()
                : typeof item.mimeType === "string" && item.mimeType.trim().length > 0
                  ? item.mimeType.trim()
                  : "application/octet-stream";
        const contentHash =
            typeof item.contentHash === "string" && item.contentHash.trim().length > 0
                ? item.contentHash.trim()
                : null;
        if (contentHash === null) return [];
        const target =
            typeof item.target === "string" && item.target.trim().length > 0
                ? item.target.trim()
                : undefined;
        return [
            {
                uri: buildMessageAttachmentResourceUri(
                    row.sessionName,
                    entry.loopId,
                    entry.id,
                    index,
                    name,
                ),
                name,
                mimeType,
                contentHash,
                ...(target !== undefined ? { target } : {}),
            },
        ];
    });
    const repliedToMessageIds =
        entry.repliedToSources !== undefined && entry.repliedToSources.length > 0
            ? entry.repliedToSources
                  .map((src) => extractMessageId(src, row.sessionName))
                  .filter((id): id is string => id !== null)
            : [];
    const originMessageId = entry.originMessageId ?? null;
    notifications.broadcast({ workspaceId }, "xyz.plurnk.session.replied", {
        workspaceId,
        sessionId: entry.sessionId,
        workspaceName: row.workspaceName,
        sessionName: row.sessionName,
        loopId: entry.loopId,
        loopSeq: entry.loopSeq,
        op: entry.op,
        origin: effectiveOrigin,
        ...(directTarget !== undefined ? { target: directTarget } : {}),
        uri: `log:///${row.replyCoordinate}/${entry.op}`,
        reply: {
            id: row.id,
            coordinate: row.replyCoordinate,
            completion: row.replyCompletion,
            at: Date.parse(row.replyAt),
            ...excerptOf(row.words ?? "", NotificationsEndpoint.excerptChars()),
        },
        ...(hasData ? { hasData: true } : {}),
        ...(attachments.length > 0 ? { attachments } : {}),
        ...(entry.repliedToActors !== undefined && entry.repliedToActors.length > 0
            ? { repliedToActors: entry.repliedToActors }
            : {}),
        ...(repliedToMessageIds.length > 0 ? { repliedToMessageIds } : {}),
        ...(originMessageId === null ? {} : { originMessageId }),
    });
};

export const notifyFunctionalityAuthorizationCompleted = async (
    db: Db,
    engine: Engine,
    drains: DrainSupervisor,
    workspaceId: number,
    family: string,
    aliases: readonly string[],
): Promise<void> => {
    const openLoops = await db.workspace_open_model_loops.all<{
        loop_id: number;
        session_id: number;
        status: number;
    }>({ workspace_id: workspaceId });
    if (openLoops.length === 0) return;
    for (const alias of aliases) {
        const notice: Notice = {
            source: `functionality:${family}`,
            kind: "authorization_completed",
            level: "info",
            message: family === "mcp"
                ? `MCP server '${alias}' is now authorized and active (mcp:///${alias}.md).`
                : `${family} '${alias}' is now authorized and active.`,
        };
        for (const row of openLoops) {
            engine.pushLoopNotice(workspaceId, row.session_id, row.loop_id, notice);
        }
    }
    await engine.flushNotices();
    for (const sessionId of new Set(openLoops.map((row) => row.session_id))) {
        void drains.wakeSession(workspaceId, sessionId);
    }
};

export const collectProviderMetadata = async (
    contributors: readonly ProviderMetadataContributor[],
    context: ProviderMetadataContext,
): Promise<Readonly<Record<string, string>> | undefined> => {
    if (contributors.length === 0) return undefined;
    const merged: Record<string, string> = {};
    let count = 0;
    for (const contributor of contributors) {
        const contributed = await contributor(context);
        if (contributed === undefined) continue;
        if (!isRecord(contributed)) {
            throw new TypeError("provider metadata contributor must return a plain string record or undefined");
        }
        for (const [key, value] of Object.entries(contributed)) {
            if (!isValidModuleMetadataKey(key)) {
                throw new TypeError(
                    `provider metadata contributor returned invalid key ${JSON.stringify(key)}; keys must match /^[a-z0-9][a-z0-9-]{0,63}$/`,
                );
            }
            if (typeof value !== "string") {
                throw new TypeError(`provider metadata contributor returned non-string value for key ${JSON.stringify(key)}`);
            }
            if (Object.hasOwn(merged, key)) {
                throw new Error(`provider metadata key ${JSON.stringify(key)} was contributed by more than one module`);
            }
            count += 1;
            if (count > MODULE_METADATA_MAX_KEYS) {
                throw new RangeError(
                    `provider metadata contributors emitted more than ${MODULE_METADATA_MAX_KEYS} keys`,
                );
            }
            merged[key] = value;
        }
    }
    return count === 0 ? undefined : merged;
};

const readProjectRootConfinement = (hostPaths: HostPaths): ApplicationDaemonPolicy["projectRoot"] => {
    try {
        return ProjectRootPolicy.parse(process.env, hostPaths.home).mode;
    } catch (cause) {
        if (!(cause instanceof ConfigurationError)) throw cause;
        return "none";
    }
};

export const buildServicePaths = (hostPaths: HostPaths): WorkspacePaths => ({
    ...workspacePaths(hostPaths, null),
    projectRootConfinement: readProjectRootConfinement(hostPaths),
});

export const buildWorkspacePaths = async (
    db: Db,
    hostPaths: HostPaths,
    workspaceId: number,
): ReturnType<HostSetupSeam["workspacePaths"]> => {
    const projectRootConfinement = readProjectRootConfinement(hostPaths);
    const [workspace, wsEnv] = await Promise.all([
        db.envelope_get_workspace.get<{ name: string; project_root: string | null }>({
            id: workspaceId,
        }),
        WorkspaceConfig.resolve(db, workspaceId),
    ]);
    return {
        ...workspacePaths(hostPaths, workspace?.project_root ?? null, wsEnv),
        projectRootConfinement,
        ...(workspace === undefined ? {} : { workspaceName: workspace.name }),
    };
};

export const readSessionEnvironmentSnapshot = async (
    db: Db,
    hostPaths: HostPaths,
    places: WorkspacePlaces,
    workspaceId: number,
    sessionId: number,
): Promise<(ambient?: NodeJS.ProcessEnv) => NodeJS.ProcessEnv> => {
    await places.assertSessionOwned(workspaceId, sessionId);
    const shared = await EnvFunctionality.workspace(db, workspaceId, hostPaths);
    const row = await db.session_module_state_get.get<{ state: string }>({
        session_id: sessionId,
        namespace_owner: ENV_OWNER,
    });
    const state: unknown = row === undefined ? { version: 1, definitions: {} } : JSON.parse(row.state);
    return (ambient) => {
        const sharedResult = shared(ambient);
        const locked = new Set(
            Object.entries(sharedResult.record)
                .filter(([, item]) => item.source === "masked")
                .map(([name]) => name),
        );
        return EnvFunctionality.compose(sharedResult.env, state, "session", locked).env;
    };
};

const sanitizeFilenameSlug = (raw: string): string => {
    const cleaned = raw.replace(/[^A-Za-z0-9._-]+/gu, "-").replace(/^-+|-+$/gu, "");
    return cleaned.length > 0 ? cleaned.slice(0, 64) : "workspace";
};

const shareTimestampSlug = (now = new Date()): string =>
    now.toISOString().replace(/[-:]/gu, "").replace(/\.\d+Z$/u, "Z");

const isExistingDirectory = async (candidate: string): Promise<boolean> => {
    try {
        return (await stat(candidate)).isDirectory();
    } catch {
        return false;
    }
};

const pathExists = async (candidate: string): Promise<boolean> => {
    try {
        await stat(candidate);
        return true;
    } catch {
        return false;
    }
};

export const shareDaemonWorkspace = async (
    deps: {
        readonly db: Db;
        readonly dbPath: string | undefined;
        readonly hostPaths: HostPaths;
        readonly storageAccounting: StorageAccounting;
        readonly serviceVersion?: string;
    },
    {
        workspaceId,
        folder,
        format,
        defaultFolder,
    }: {
        readonly workspaceId: number;
        readonly folder: string;
        readonly format?: ShareExportFormat;
        readonly defaultFolder?: boolean;
    },
): Promise<{ readonly folder: string }> => {
    const checkedWorkspaceId = ClientInput.assertId("workspace.share", "workspaceId", workspaceId);
    if (deps.dbPath === undefined) throw new Error("this daemon was started without its database path");

    let policy: ParsedProjectRootPolicy;
    try {
        policy = ProjectRootPolicy.parse();
    } catch (cause) {
        if (cause instanceof ConfigurationError) {
            throw new OperationFailureError(Results.configurationFailure(cause), { cause });
        }
        throw cause;
    }

    const wsEnv = await WorkspaceConfig.resolve(deps.db, checkedWorkspaceId);
    const effectiveCreateScope = ProjectRootPolicy.clampScope(FileCreationPolicy.serviceScope(wsEnv), wsEnv);
    if (policy.mode === "none" || effectiveCreateScope === "none") {
        throw new OperationFailureError(
            Results.failure(
                "daemon:share",
                "share-folder-forbidden",
                403,
                "Server-side share folder writes are disabled by operator policy.",
                {},
                {
                    recovery: "Download the export from GET /share.",
                    retryable: false,
                },
            ),
        );
    }

    const workspaceRow = await deps.db.envelope_get_workspace.get<{ name: string; project_root: string | null }>({
        id: checkedWorkspaceId,
    });
    let checkedFolder: string;
    if (defaultFolder === true) {
        const baseShare =
            policy.mode === "confined"
                ? join(
                      workspaceRow?.project_root !== null
                          && workspaceRow?.project_root !== undefined
                          && (await ProjectRootPolicy.isWithinDirectory(policy.base, workspaceRow.project_root))
                          ? workspaceRow.project_root
                          : policy.base,
                      `share-${shareTimestampSlug()}`,
                  )
                : deps.hostPaths.shareFolder();
        checkedFolder =
            format === "sqlite"
                ? `${baseShare}.db`
                : format === "digest-tar"
                  ? `${baseShare}.tar.gz`
                  : format === "atif"
                    ? `${baseShare}.json`
                    : baseShare;
    } else {
        checkedFolder = ClientInput.assertShareFolder("workspace.share", folder);
    }

    if (policy.mode === "confined" && !(await ProjectRootPolicy.isWithinDirectory(policy.base, checkedFolder))) {
        throw new OperationFailureError(
            Results.failure(
                "daemon:share",
                "share-folder-confined",
                403,
                "The requested share folder is outside the operator-permitted directory.",
                {},
                {
                    folder: checkedFolder,
                    recovery: "Download the export from GET /share or choose a folder inside the operator-permitted directory.",
                    retryable: false,
                },
            ),
        );
    }

    await deps.storageAccounting.assertWriteAdmitted({
        workspaceId: checkedWorkspaceId,
        operation: "workspace.share",
    });

    if (format === "sqlite" || format === "digest-tar") {
        const exported = await openDaemonShareExport(deps.dbPath, {
            format,
            ...(format === "sqlite"
                ? {}
                : {
                      workspaceId: checkedWorkspaceId,
                      ...(workspaceRow?.name === undefined ? {} : { workspaceName: workspaceRow.name }),
                  }),
            ...(deps.serviceVersion === undefined ? {} : { serviceVersion: deps.serviceVersion }),
        });
        try {
            const targetPath = (await isExistingDirectory(checkedFolder))
                ? join(checkedFolder, exported.filename)
                : checkedFolder;
            if (await pathExists(targetPath)) {
                throw new OperationFailureError(
                    Results.failure(
                        "daemon:share",
                        "share-exists",
                        409,
                        `Share destination '${targetPath}' already exists.`,
                        {},
                        { folder: targetPath, retryable: false },
                    ),
                );
            }
            await mkdir(dirname(targetPath), { recursive: true, mode: 0o700 });
            await pipeline(exported.openStream(), createWriteStream(targetPath, { flags: "wx", mode: 0o600 }));
            return { folder: targetPath };
        } finally {
            await exported.close();
        }
    }

    const [{ AtifSelectionError, Share }, { default: EvidenceReader }] = await Promise.all([
        import("@plurnk/plurnk-digest"),
        import("@plurnk/plurnk-service/evidence"),
    ]);
    if (format === "atif") {
        try {
            const shared = Share.atif({
                openEvidence: EvidenceReader.open,
                dbPath: deps.dbPath,
                dest: checkedFolder,
                workspaceId: checkedWorkspaceId,
                ...(deps.serviceVersion === undefined ? {} : { agentVersion: deps.serviceVersion }),
            });
            return { folder: shared.path };
        } catch (cause) {
            if (cause instanceof AtifSelectionError) {
                throw new OperationFailureError(
                    Results.failure(
                        "daemon:share",
                        cause.code,
                        cause.status,
                        cause.message,
                        {},
                        { retryable: false },
                    ),
                    { cause },
                );
            }
            throw cause;
        }
    }
    return await Share.write({
        openEvidence: EvidenceReader.open,
        dbPath: deps.dbPath,
        folder: checkedFolder,
        workspaceId: checkedWorkspaceId,
    });
};

export const openDaemonShareExport = async (
    dbPath: string | undefined,
    args: {
        readonly format: ShareExportFormat;
        readonly workspaceId?: number;
        readonly workspaceName?: string;
        readonly session?: string;
        readonly serviceVersion?: string;
        readonly signal?: AbortSignal;
    },
): Promise<ShareExportDownload> => {
    if (dbPath === undefined) {
        throw new OperationFailureError(
            Results.failure(
                "daemon:share",
                "share-unavailable",
                501,
                "This daemon was started without an on-disk database file.",
                {},
                { retryable: false },
            ),
        );
    }
    if (args.format === "sqlite" && (args.workspaceId !== undefined || args.session !== undefined)) {
        throw new OperationFailureError(
            Results.failure(
                "daemon:share",
                "query-invalid",
                400,
                "format='sqlite' exports the whole database and cannot be combined with workspaceId or session.",
                {},
                { retryable: false },
            ),
        );
    }
    if (args.format === "digest-tar" && args.session !== undefined) {
        throw new OperationFailureError(
            Results.failure(
                "daemon:share",
                "query-invalid",
                400,
                "session is only supported with format='atif'.",
                {},
                { retryable: false },
            ),
        );
    }

    const scratchDir = await mkdtemp(join(tmpdir(), "plurnk-share-export-"));
    let cleaned = false;
    const cleanup = async (): Promise<void> => {
        if (cleaned) return;
        cleaned = true;
        await rm(scratchDir, { recursive: true, force: true });
    };

    try {
        if (args.signal?.aborted) {
            throw new DOMException("The share export was aborted.", "AbortError");
        }
        const artifactPath = join(
            scratchDir,
            args.format === "sqlite"
                ? "snapshot.db"
                : args.format === "atif"
                  ? "trajectory.json"
                  : "digest.tar.gz",
        );
        const workerUrl = new URL(`./share-worker${extname(import.meta.filename)}`, import.meta.url);
        let workerSelectionError: { code: string; status: number; detail: string } | null = null;
        await new Promise<void>((resolveWorker, rejectWorker) => {
            const worker = new Worker(workerUrl, {
                workerData: {
                    dbPath,
                    artifactPath,
                    scratchDir,
                    format: args.format,
                    ...(args.workspaceId === undefined ? {} : { workspaceId: args.workspaceId }),
                    ...(args.session === undefined ? {} : { session: args.session }),
                    ...(args.serviceVersion === undefined ? {} : { agentVersion: args.serviceVersion }),
                },
            });
            worker.on("message", (msg: unknown) => {
                if (isRecord(msg) && isRecord(msg.selectionError)) {
                    const sel = msg.selectionError;
                    if (
                        typeof sel.code === "string"
                        && typeof sel.status === "number"
                        && typeof sel.detail === "string"
                    ) {
                        workerSelectionError = { code: sel.code, status: sel.status, detail: sel.detail };
                    }
                }
            });
            let settled = false;
            const onAbort = (): void => {
                if (settled) return;
                settled = true;
                void worker.terminate().finally(() => {
                    rejectWorker(new DOMException("The share export was aborted.", "AbortError"));
                });
            };
            args.signal?.addEventListener("abort", onAbort, { once: true });

            worker.once("error", (err) => {
                if (settled) return;
                settled = true;
                args.signal?.removeEventListener("abort", onAbort);
                rejectWorker(err);
            });
            worker.once("exit", (code) => {
                if (settled) return;
                settled = true;
                args.signal?.removeEventListener("abort", onAbort);
                if (code === 0) {
                    resolveWorker();
                } else if (workerSelectionError !== null) {
                    rejectWorker(
                        new OperationFailureError(
                            Results.failure(
                                "daemon:share",
                                workerSelectionError.code,
                                workerSelectionError.status,
                                workerSelectionError.detail,
                                {},
                                { retryable: false },
                            ),
                        ),
                    );
                } else {
                    rejectWorker(new Error(`Share export worker exited with code ${code}.`));
                }
            });
        });

        const st = await stat(artifactPath);
        const stamp = shareTimestampSlug();
        const filename =
            args.format === "sqlite"
                ? `plurnk-${stamp}.db`
                : args.format === "atif"
                  ? "trajectory.json"
                  : args.workspaceName !== undefined
                    ? `plurnk-share-${sanitizeFilenameSlug(args.workspaceName)}-${stamp}.tar.gz`
                    : `plurnk-share-${stamp}.tar.gz`;
        const contentType =
            args.format === "sqlite"
                ? "application/vnd.sqlite3"
                : args.format === "atif"
                  ? "application/json; charset=utf-8"
                  : "application/gzip";

        return {
            format: args.format,
            filename,
            contentType,
            sizeBytes: st.size,
            openStream: () => createReadStream(artifactPath),
            close: cleanup,
        };
    } catch (cause) {
        await cleanup();
        throw cause;
    }
};

export interface SessionPolicyAnnounceOverride {
    readonly persona?: string | null;
    readonly visibility?: SessionVisibility;
    readonly capabilityScope?: readonly string[] | null;
}

export const announceSessionPolicy = async (
    db: Db,
    sessionModels: SessionModels,
    places: WorkspacePlaces,
    notifications: NotificationHub,
    sessionId: number,
    override?: SessionPolicyAnnounceOverride,
): Promise<void> => {
    const workspaceId = (
        await db.drain_get_session_workspace.get<{ workspace_id: number }>({ session_id: sessionId })
    )?.workspace_id;
    if (workspaceId === undefined) return;
    const [{ model, childModel }, session] = await Promise.all([
        sessionModels.readSessionModel({ workspaceId, sessionId }),
        places.readSession({ workspaceId, identity: { id: sessionId } }),
    ]);
    const hasPersonaOverride = override !== undefined && Object.hasOwn(override, "persona");
    const persona = hasPersonaOverride ? override.persona : session?.persona;
    const hasVisibilityOverride = override !== undefined && Object.hasOwn(override, "visibility");
    const visibility = hasVisibilityOverride ? override.visibility : session?.visibility;
    const hasScopeOverride = override !== undefined && Object.hasOwn(override, "capabilityScope");
    const capabilityScope = hasScopeOverride ? override.capabilityScope : session?.capabilityScope;
    notifications.broadcast({ workspaceId }, "xyz.plurnk.session.policy", {
        sessionId,
        model,
        childModel,
        ...(hasPersonaOverride || persona != null ? { persona: persona ?? null } : {}),
        ...(hasScopeOverride || capabilityScope != null ? { capabilityScope: capabilityScope ?? null } : {}),
        ...(hasVisibilityOverride || (visibility !== undefined && visibility !== "workspace")
            ? { visibility }
            : {}),
    });
};

export const normalizeRuntimeRegistration = ({
    namespaceOwner,
    decl,
    executor,
    availability,
    scheme,
}: RuntimeRegistration): {
    tag: string;
    entry: RegistryEntry;
    scheme: RuntimeRegistration["scheme"];
} => {
    if (typeof namespaceOwner !== "string" || namespaceOwner.trim().length === 0) {
        throw new Error("runtime registration namespaceOwner must be a non-empty string");
    }
    const runtime = RuntimeDeclaration.assert(decl, namespaceOwner);
    return {
        tag: runtime.name,
        entry: {
            executor,
            namespaceOwner: { kind: "module", name: namespaceOwner },
            glyph: runtime.glyph ?? "",
            summary: runtime.summary,
            invocation: runtime.invocation,
            details: runtime.details ?? "",
            ...(runtime.resourcesPath === undefined ? {} : { resourcesPath: runtime.resourcesPath }),
            available: availability.available,
            detail: availability.detail,
        },
        scheme,
    };
};

export const readDaemonServiceModuleState = async (db: Db, namespaceOwner: string): Promise<unknown> => {
    const row = await db.service_module_state_get.get<{ state: string }>({ namespace_owner: namespaceOwner });
    return row === undefined ? null : JSON.parse(row.state);
};

export const replaceDaemonServiceModuleState = async (
    db: Db,
    namespaceOwner: string,
    state: unknown,
): Promise<void> => {
    if (state === null || state === undefined) {
        await db.service_module_state_delete.run({ namespace_owner: namespaceOwner });
    } else {
        await db.service_module_state_put.run({
            namespace_owner: namespaceOwner,
            state: JSON.stringify(state),
        });
    }
};

export const writeDaemonWorkspaceModuleState = async (
    db: Db,
    workspaceId: number,
    namespaceOwner: string,
    state: unknown,
): Promise<void> => {
    const key = { workspace_id: workspaceId, namespace_owner: namespaceOwner };
    if (state === null || state === undefined) {
        await db.workspace_module_state_delete.run(key);
    } else {
        await db.workspace_module_state_put.run({ ...key, state: JSON.stringify(state) });
    }
};

const assertModuleEntryScope = (namespaceOwner: string, kind: string, key?: string): void => {
    if (typeof namespaceOwner !== "string" || namespaceOwner.trim().length === 0) {
        throw new Error("workspace module entry requires a non-empty namespace owner");
    }
    if (typeof kind !== "string" || kind.length === 0) {
        throw new Error("workspace module entry requires a non-empty kind");
    }
    if (key !== undefined && (typeof key !== "string" || key.length === 0)) {
        throw new Error("workspace module entry requires a non-empty key");
    }
};

export const readDaemonWorkspaceModuleEntry = async (
    db: Db,
    residency: WorkspaceResidency,
    workspaceId: number,
    namespaceOwner: string,
    kind: string,
    key: string,
): Promise<WorkspaceModuleEntryRecord | null> => {
    const identity = await residency.identity(workspaceId);
    assertModuleEntryScope(namespaceOwner, kind, key);
    const row = await db.workspace_module_entry_get.get<{
        entry_key: string;
        value: string;
        updated_at: string;
    }>({
        workspace_id: identity.workspaceId,
        module: namespaceOwner,
        kind,
        entry_key: key,
    });
    if (row === undefined) return null;
    return {
        key: row.entry_key,
        value: JSON.parse(row.value) as unknown,
        updatedAt: row.updated_at,
    };
};

export const listDaemonWorkspaceModuleEntries = async (
    db: Db,
    residency: WorkspaceResidency,
    workspaceId: number,
    namespaceOwner: string,
    kind: string,
    query?: WorkspaceModuleEntryListQuery,
): Promise<readonly WorkspaceModuleEntryRecord[]> => {
    const identity = await residency.identity(workspaceId);
    assertModuleEntryScope(namespaceOwner, kind);
    if (query?.prefix !== undefined && typeof query.prefix !== "string") {
        throw new TypeError("workspace module entry list prefix must be a string");
    }
    if (query?.afterKey !== undefined && typeof query.afterKey !== "string") {
        throw new TypeError("workspace module entry list afterKey must be a string");
    }
    if (query?.limit !== undefined) {
        if (!Number.isSafeInteger(query.limit) || query.limit < 0) {
            throw new Error("workspace module entry list limit must be a non-negative safe integer");
        }
        if (query.limit === 0) return [];
    }
    const prefix = query?.prefix !== undefined && query.prefix.length > 0 ? query.prefix : null;
    const afterKey = query?.afterKey !== undefined ? query.afterKey : null;
    const limit = query?.limit ?? -1;
    const rows = await db.workspace_module_entry_list.all<{
        entry_key: string;
        value: string;
        updated_at: string;
    }>({
        workspace_id: identity.workspaceId,
        module: namespaceOwner,
        kind,
        prefix,
        after_key: afterKey,
        limit,
    });
    return rows.map((row) => ({
        key: row.entry_key,
        value: JSON.parse(row.value) as unknown,
        updatedAt: row.updated_at,
    }));
};

export const writeDaemonWorkspaceModuleEntry = async (
    db: Db,
    residency: WorkspaceResidency,
    storageAccounting: StorageAccounting,
    workspaceId: number,
    namespaceOwner: string,
    kind: string,
    key: string,
    value: unknown,
): Promise<WorkspaceModuleEntryRecord> => {
    const identity = await residency.identity(workspaceId);
    assertModuleEntryScope(namespaceOwner, kind, key);
    const encoded = JSON.stringify(value);
    if (encoded === undefined) {
        throw new OperationFailureError(
            Results.failure(
                "daemon:workspace-functionality",
                "state-not-json",
                400,
                "Workspace module entry value is not JSON-serializable.",
                {},
                { namespaceOwner, kind, key, retryable: false },
            ),
        );
    }
    const existing = await db.workspace_module_entry_get.get<{ value: string }>({
        workspace_id: identity.workspaceId,
        module: namespaceOwner,
        kind,
        entry_key: key,
    });
    const encodedBytes = Buffer.byteLength(encoded, "utf8");
    const estimatedDeltaBytes =
        existing === undefined
            ? Buffer.byteLength(namespaceOwner, "utf8")
              + Buffer.byteLength(kind, "utf8")
              + Buffer.byteLength(key, "utf8")
              + encodedBytes
            : Math.max(0, encodedBytes - Buffer.byteLength(existing.value, "utf8"));
    if (estimatedDeltaBytes > 0) {
        await storageAccounting.assertWriteAdmitted({
            workspaceId: identity.workspaceId,
            estimatedDeltaBytes,
            operation: "workspace.module.entry",
        });
    }
    const updatedAt = new Date().toISOString();
    await db.workspace_module_entry_put.run({
        workspace_id: identity.workspaceId,
        module: namespaceOwner,
        kind,
        entry_key: key,
        value: encoded,
        updated_at: updatedAt,
    });
    return {
        key,
        value: JSON.parse(encoded) as unknown,
        updatedAt,
    };
};

export const deleteDaemonWorkspaceModuleEntry = async (
    db: Db,
    residency: WorkspaceResidency,
    storageAccounting: StorageAccounting,
    workspaceId: number,
    namespaceOwner: string,
    kind: string,
    key: string,
): Promise<boolean> => {
    const identity = await residency.identity(workspaceId);
    assertModuleEntryScope(namespaceOwner, kind, key);
    const deleted = await db.workspace_module_entry_delete.get<{ entry_key: string }>({
        workspace_id: identity.workspaceId,
        module: namespaceOwner,
        kind,
        entry_key: key,
    });
    if (deleted === undefined) return false;
    await storageAccounting.noteContentDeletion({ workspaceId: identity.workspaceId });
    return true;
};

export const clearDaemonWorkspaceModuleEntries = async (
    db: Db,
    residency: WorkspaceResidency,
    storageAccounting: StorageAccounting,
    workspaceId: number,
    namespaceOwner: string,
    kind: string,
): Promise<number> => {
    const identity = await residency.identity(workspaceId);
    assertModuleEntryScope(namespaceOwner, kind);
    const result = await db.workspace_module_entry_clear.run({
        workspace_id: identity.workspaceId,
        module: namespaceOwner,
        kind,
    });
    if (result.changes > 0) {
        await storageAccounting.noteContentDeletion({ workspaceId: identity.workspaceId });
    }
    return result.changes;
};
