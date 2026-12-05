// {§module-seam-slices} {§provider-request-authority} {§share}
// Daemon seam collaborators: committed log/reply broadcast, provider metadata collection, workspace paths, and session policy broadcast.
import {
    excerptOf,
    extractMessageId,
    isRecord,
    type ApplicationDaemonPolicy,
    type Notice,
} from "@plurnk/plurnk-contracts";
import { RuntimeDeclaration, type RuntimeRegistration } from "@plurnk/plurnk-execs";
import { ConfigurationError } from "@plurnk/plurnk-meta";
import type {
    ProviderMetadataContext,
    ProviderMetadataContributor,
    WorkspacePaths,
} from "@plurnk/plurnk-modules";
import { MODULE_METADATA_MAX_KEYS, isValidModuleMetadataKey } from "@plurnk/plurnk-providers";
import type { Db } from "../core/Db.ts";
import type Engine from "../core/Engine.ts";
import type { RegistryEntry } from "../core/ExecutorRegistry.ts";
import type HostPaths from "../core/HostPaths.ts";
import ProjectRootPolicy from "../core/ProjectRootPolicy.ts";
import { workspacePaths } from "./AgentRoots.ts";
import ClientInput from "./client-input.ts";
import type DrainSupervisor from "./DrainSupervisor.ts";
import EnvFunctionality, { ENV_OWNER } from "./EnvFunctionality.ts";
import LogEntry from "./logEntry.ts";
import type { HostSetupSeam } from "./ModuleHost.ts";
import type NotificationHub from "./NotificationHub.ts";
import NotificationsEndpoint from "./NotificationsEndpoint.ts";
import type SessionModels from "./SessionModels.ts";
import type WorkspacePlaces from "./WorkspacePlaces.ts";

export const emitCommittedLogEntry = async (
    db: Db,
    notifications: NotificationHub,
    workspaceId: number,
    logEntryId: number,
): Promise<void> => {
    const entry = await LogEntry.fetchLogEntry(db, logEntryId);
    notifications.emitRuntimeStream(workspaceId, "log/entry", { entry });
    if (
        entry.origin !== "model" ||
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
    const repliedToMessageIds =
        entry.repliedToSources !== undefined && entry.repliedToSources.length > 0
            ? entry.repliedToSources
                  .map((src) => extractMessageId(src, row.sessionName))
                  .filter((id): id is string => id !== null)
            : [];
    const originMessageId = extractMessageId(row.promptSource, row.sessionName);
    notifications.broadcast({ workspaceId }, "session/replied", {
        workspaceId,
        sessionId: entry.sessionId,
        workspaceName: row.workspaceName,
        sessionName: row.sessionName,
        loopId: entry.loopId,
        loopSeq: entry.loopSeq,
        op: entry.op,
        uri: `log:///${row.replyCoordinate}/${entry.op}`,
        reply: {
            id: row.id,
            coordinate: row.replyCoordinate,
            completion: row.replyCompletion,
            at: Date.parse(row.replyAt),
            ...excerptOf(row.words ?? "", NotificationsEndpoint.excerptChars()),
        },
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
    const workspace = await db.envelope_get_workspace.get<{ name: string; project_root: string | null }>({
        id: workspaceId,
    });
    return {
        ...workspacePaths(hostPaths, workspace?.project_root ?? null),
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
    return (ambient) => EnvFunctionality.compose(shared(ambient).env, state).env;
};

export const shareDaemonWorkspace = async (
    dbPath: string | undefined,
    { workspaceId, folder }: { readonly workspaceId: number; readonly folder: string },
): Promise<{ readonly folder: string }> => {
    const checkedWorkspaceId = ClientInput.assertId("workspace.share", "workspaceId", workspaceId);
    const checkedFolder = ClientInput.assertShareFolder("workspace.share", folder);
    if (dbPath === undefined) throw new Error("this daemon was started without its database path");
    const [{ Share }, { default: EvidenceReader }] = await Promise.all([
        import("@plurnk/plurnk-digest"),
        import("@plurnk/plurnk-service/evidence"),
    ]);
    return await Share.write({
        openEvidence: EvidenceReader.open,
        dbPath,
        folder: checkedFolder,
        workspaceId: checkedWorkspaceId,
    });
};

export const announceSessionPolicy = async (
    db: Db,
    sessionModels: SessionModels,
    places: WorkspacePlaces,
    notifications: NotificationHub,
    sessionId: number,
    override?: { readonly persona: string | null },
): Promise<void> => {
    const workspaceId = (
        await db.drain_get_session_workspace.get<{ workspace_id: number }>({ session_id: sessionId })
    )?.workspace_id;
    if (workspaceId === undefined) return;
    const [{ model, childModel }, session] = await Promise.all([
        sessionModels.readSessionModel({ workspaceId, sessionId }),
        places.readSession({ workspaceId, identity: { id: sessionId } }),
    ]);
    const persona = override !== undefined ? override.persona : session?.persona;
    notifications.broadcast({ workspaceId }, "session/policy", {
        sessionId,
        model,
        childModel,
        ...(override !== undefined || persona != null ? { persona: persona ?? null } : {}),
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
