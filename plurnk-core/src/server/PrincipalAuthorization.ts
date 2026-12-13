// {§credential-authority} {§workspace-files} {§operator-config-workspace-settings}
// Single daemon-side authority evaluator intersecting principal capability scopes with operator confinement.

import {
    effectiveWorkspaceFileAccess,
    evaluatePrincipalCapabilities,
    globalFilesAccessCeiling,
    hasWorkspaceSessionAccess,
    listGrantedWorkspaceFileCapabilities,
    sanitizeActorDisplayName,
    type ApplicationDaemonPolicy,
    type CredentialAuthority,
    type DaemonNotification,
    type FileAccessLevel,
    type GrantedFileCapability,
    type PrincipalCapabilities,
} from "@plurnk/plurnk-contracts";
import ProjectRootPolicy from "../core/ProjectRootPolicy.ts";

export interface WorkspaceAuthorizationTarget {
    readonly id: number;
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

const RESTRICTED_NOTIFICATION_EVENTS: ReadonlySet<string> = new Set([
    "workspace/created",
    "workspace/renamed",
    "workspace/archived",
    "workspace/deleted",
    "workspace/file-changed",
]);

const FAIL_CLOSED_CAPABILITIES: PrincipalCapabilities = {
    fullAuthority: false,
    acp: false,
    acpWorkspaces: new Set(),
    sessionAll: false,
    sessionWorkspaces: new Set(),
    filesAll: "none",
    filesByWorkspace: new Map(),
    execAll: false,
    execRuntimes: new Set(),
    mcpAll: false,
    mcpServers: new Set(),
    mcpToolsByServer: new Map(),
    netAccess: "none",
    hasRecognizedCapability: true,
    malformedScopes: [],
};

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

export const resolvePrincipalWorkspaceFileAccess = async (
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
    return effectiveWorkspaceFileAccess(capabilities, workspace.id);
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
    const scopeAccess = effectiveWorkspaceFileAccess(capabilities, workspace.id);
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
        const access = await resolvePrincipalWorkspaceFileAccess(capabilities, ws, options);
        const sessionGranted = hasWorkspaceSessionAccess(capabilities, ws.id);
        if (access === "none" && !sessionGranted) continue;
        out.push({
            ...ws,
            capabilities: access === "none" ? [] : listGrantedWorkspaceFileCapabilities(capabilities, ws.id),
        });
    }
    return out;
};

export const isPrincipalNotificationVisible = (
    capabilities: PrincipalCapabilities,
    notification: Pick<DaemonNotification, "event" | "workspaceId">,
    grantedWorkspaceIds: ReadonlySet<number>,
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
    if (hasWorkspaceSessionAccess(capabilities, notification.workspaceId)) {
        return true;
    }
    return RESTRICTED_NOTIFICATION_EVENTS.has(notification.event);
};

export const normalizeFileChangeActor = (actor: string | undefined): string | undefined => {
    if (actor === undefined) return undefined;
    return sanitizeActorDisplayName(actor);
};
