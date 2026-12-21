// {§credential-authority} {§workspace-files} {§operator-config-workspace-settings}
// Single daemon-side authority evaluator intersecting principal capability scopes with operator confinement.

import {
    effectiveWorkspaceFileAccess,
    effectiveWorkspaceScheduleAccess,
    evaluatePrincipalCapabilities,
    globalFilesAccessCeiling,
    hasWorkspaceParticipantAccess,
    listGrantedWorkspaceFileCapabilities,
    sanitizeActorDisplayName,
    type ApplicationDaemonPolicy,
    type CredentialAuthority,
    type DaemonNotification,
    type FileAccessLevel,
    type GrantedFileCapability,
    type PrincipalCapabilities,
} from "@plurnk/plurnk-contracts";
import ProjectRootPolicy from "../config/ProjectRootPolicy.ts";

export interface WorkspaceAuthorizationTarget {
    readonly id: number;
    readonly name?: string;
    readonly projectRoot: string | null;
}

export interface ListedWorkspaceSummary {
    readonly id: number;
    readonly name: string;
    readonly projectRoot: string | null;
    readonly projectLabel: string | null;
    readonly createdAt: string;
    readonly archivedAt: string | null;
    readonly capabilities?: readonly GrantedFileCapability[];
}

export type WorkspaceFileAccessDecision =
    | { readonly ok: true; readonly access: "read" | "write" }
    | { readonly ok: false; readonly reason: "not-found" | "insufficient-scope"; readonly requiredScope?: string };

const WORKSPACE_LIFECYCLE_NOTIFICATION_EVENTS: ReadonlySet<string> = new Set([
    "workspace/created",
    "workspace/renamed",
    "workspace/archived",
    "workspace/deleted",
]);

const FILE_NOTIFICATION_EVENTS: ReadonlySet<string> = new Set([
    "workspace/file-changed",
    "workspace/entry-changed",
]);

const SCHEDULE_NOTIFICATION_EVENTS: ReadonlySet<string> = new Set([
    "schedule/changed",
    "functionality/changed",
]);

const FAIL_CLOSED_CAPABILITIES: PrincipalCapabilities = {
    fullAuthority: false,
    acp: false,
    acpWorkspaces: new Set(),
    acpWorkspaceNames: new Set(),
    sessionAll: false,
    sessionWorkspaces: new Set(),
    sessionWorkspaceNames: new Set(),
    actorAll: false,
    actorWorkspaces: new Set(),
    actorWorkspaceNames: new Set(),
    filesAll: "none",
    filesByWorkspace: new Map(),
    filesByWorkspaceName: new Map(),
    scheduleAll: "none",
    scheduleByWorkspace: new Map(),
    scheduleByWorkspaceName: new Map(),
    execAll: false,
    execRuntimes: new Set(),
    mcpAll: false,
    mcpServers: new Set(),
    mcpToolsByServer: new Map(),
    netAccess: "none",
    hasRecognizedCapability: true,
    malformedScopes: [],
};

const toWorkspaceScopeTarget = (workspace: WorkspaceAuthorizationTarget) => ({
    id: workspace.id,
    ...(workspace.name !== undefined ? { name: workspace.name } : {}),
});

export const evaluatePrincipalFromCredentials = (
    scopes: readonly string[] | undefined,
    credentials?: Pick<CredentialAuthority, "face"> | null,
): PrincipalCapabilities => {
    const scopesSupported = credentials?.face?.()?.scopesSupported;
    const result = evaluatePrincipalCapabilities(scopes, { scopesSupported });
    return result.ok ? result.capabilities : FAIL_CLOSED_CAPABILITIES;
};

export const isPrincipalFullAuthority = (capabilities: PrincipalCapabilities): boolean =>
    capabilities.acp || capabilities.fullAuthority;

export const reflectDaemonPolicyForPrincipal = (
    basePolicy: ApplicationDaemonPolicy,
    capabilities: PrincipalCapabilities,
): ApplicationDaemonPolicy => {
    if (isPrincipalFullAuthority(capabilities)) {
        return basePolicy;
    }
    const filesCeiling: FileAccessLevel = globalFilesAccessCeiling(capabilities, basePolicy.projectRoot);
    return {
        projectRoot: basePolicy.projectRoot,
        capabilities: {
            acp: false,
            files: filesCeiling,
        },
        families: [],
        familyScopes: {},
    };
};

const resolvePrincipalWorkspaceFileAccess = async (
    capabilities: PrincipalCapabilities,
    workspace: WorkspaceAuthorizationTarget,
    options: { readonly env?: NodeJS.ProcessEnv; readonly home?: string } = {},
): Promise<FileAccessLevel> => {
    if (workspace.projectRoot === null) {
        return "none";
    }
    const env = options.env ?? process.env;
    const admitted = await ProjectRootPolicy.isRootAdmitted(workspace.projectRoot, env, options.home);
    if (!admitted) {
        return "none";
    }
    return effectiveWorkspaceFileAccess(capabilities, toWorkspaceScopeTarget(workspace));
};

export const authorizeWorkspaceFileAccess = async (
    capabilities: PrincipalCapabilities,
    workspace: WorkspaceAuthorizationTarget | null,
    required: "read" | "write",
    options: { readonly env?: NodeJS.ProcessEnv; readonly home?: string } = {},
): Promise<WorkspaceFileAccessDecision> => {
    if (isPrincipalFullAuthority(capabilities)) {
        return { ok: true, access: "write" };
    }
    if (workspace === null) {
        return { ok: false, reason: "not-found" };
    }
    const scopeAccess = effectiveWorkspaceFileAccess(capabilities, toWorkspaceScopeTarget(workspace));
    if (scopeAccess === "none") {
        return { ok: false, reason: "not-found" };
    }
    const env = options.env ?? process.env;
    const admitted =
        workspace.projectRoot !== null &&
        (await ProjectRootPolicy.isRootAdmitted(workspace.projectRoot, env, options.home));
    if (!admitted) {
        return { ok: false, reason: "not-found" };
    }
    if (required === "write" && scopeAccess !== "write") {
        return {
            ok: false,
            reason: "insufficient-scope",
            requiredScope: `files:write:${workspace.id}`,
        };
    }
    return { ok: true, access: scopeAccess };
};

export const filterWorkspacesForPrincipal = async <T extends WorkspaceAuthorizationTarget>(
    workspaces: readonly T[],
    capabilities: PrincipalCapabilities,
    options: { readonly env?: NodeJS.ProcessEnv; readonly home?: string } = {},
): Promise<Array<T & { readonly capabilities?: readonly GrantedFileCapability[] }>> => {
    if (isPrincipalFullAuthority(capabilities)) {
        return [...workspaces];
    }
    const out: Array<T & { readonly capabilities?: readonly GrantedFileCapability[] }> = [];
    for (const ws of workspaces) {
        const target = toWorkspaceScopeTarget(ws);
        const access = await resolvePrincipalWorkspaceFileAccess(capabilities, ws, options);
        const participantGranted = hasWorkspaceParticipantAccess(capabilities, target);
        const scheduleGranted = effectiveWorkspaceScheduleAccess(capabilities, target) !== "none";
        if (access === "none" && !participantGranted && !scheduleGranted) continue;
        out.push({
            ...ws,
            capabilities: access === "none" ? [] : listGrantedWorkspaceFileCapabilities(capabilities, target),
        });
    }
    return out;
};

export const isPrincipalNotificationVisible = (
    capabilities: PrincipalCapabilities,
    notification: Pick<DaemonNotification, "event" | "workspaceId">,
    grantedWorkspaceIds: ReadonlySet<number>,
    grantedWorkspaceNames?: ReadonlyMap<number, string>,
): boolean => {
    if (isPrincipalFullAuthority(capabilities)) {
        return true;
    }
    if (notification.workspaceId === null) {
        return false;
    }
    if (!grantedWorkspaceIds.has(notification.workspaceId)) {
        return false;
    }
    const target = {
        id: notification.workspaceId,
        ...(grantedWorkspaceNames?.get(notification.workspaceId) !== undefined
            ? { name: grantedWorkspaceNames.get(notification.workspaceId) }
            : {}),
    };
    if (hasWorkspaceParticipantAccess(capabilities, target)) {
        return true;
    }
    if (WORKSPACE_LIFECYCLE_NOTIFICATION_EVENTS.has(notification.event)) {
        return true;
    }
    if (
        FILE_NOTIFICATION_EVENTS.has(notification.event) &&
        effectiveWorkspaceFileAccess(capabilities, target) !== "none"
    ) {
        return true;
    }
    if (
        SCHEDULE_NOTIFICATION_EVENTS.has(notification.event) &&
        effectiveWorkspaceScheduleAccess(capabilities, target) !== "none"
    ) {
        return true;
    }
    return false;
};

export const normalizeFileChangeActor = (actor: string | undefined): string | undefined => {
    if (actor === undefined) return undefined;
    return sanitizeActorDisplayName(actor);
};
