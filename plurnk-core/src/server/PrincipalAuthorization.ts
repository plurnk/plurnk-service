// {§credential-authority} {§workspace-files} {§operator-config-workspace-settings}
// Single daemon-side authority evaluator intersecting principal capability scopes with operator confinement.

import {
    effectiveWorkspaceEntryAccess,
    effectiveWorkspaceFileAccess,
    effectiveWorkspaceScheduleAccess,
    evaluatePrincipalCapabilities,
    globalFilesAccessCeiling,
    globalScheduleAccessCeiling,
    hasAnyActorAccess,
    hasAnySessionAccess,
    hasWorkspaceParticipantAccess,
    listGrantedWorkspaceCapabilities,
    sanitizeActorDisplayName,
    type ApplicationDaemonPolicy,
    type CredentialAuthority,
    type DaemonNotification,
    type EntryAccessLevel,
    type FileAccessLevel,
    type FunctionalityScope,
    type GrantedWorkspaceCapability,
    type PrincipalCapabilities,
    type ScheduleAccessLevel,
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
    readonly capabilities?: readonly GrantedWorkspaceCapability[];
}

export type WorkspaceFileAccessDecision =
    | { readonly ok: true; readonly access: "read" | "write" }
    | { readonly ok: false; readonly reason: "not-found" | "insufficient-scope"; readonly requiredScope?: string };

const WORKSPACE_LIFECYCLE_NOTIFICATION_EVENTS: ReadonlySet<string> = new Set([
    "xyz.plurnk.workspace.created",
    "xyz.plurnk.workspace.renamed",
    "xyz.plurnk.workspace.archived",
    "xyz.plurnk.workspace.deleted",
]);

const FILE_NOTIFICATION_EVENTS: ReadonlySet<string> = new Set([
    "xyz.plurnk.workspace.file-changed",
]);

const ENTRY_NOTIFICATION_EVENTS: ReadonlySet<string> = new Set([
    "xyz.plurnk.workspace.entry-changed",
]);

const SCHEDULE_NOTIFICATION_EVENTS: ReadonlySet<string> = new Set([
    "xyz.plurnk.schedule.changed",
    "xyz.plurnk.functionality.changed",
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
    entriesAll: "none",
    entriesByWorkspace: new Map(),
    entriesByWorkspaceName: new Map(),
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
    const hasWorkspaceAcp =
        capabilities.acpWorkspaces.size > 0 || capabilities.acpWorkspaceNames.size > 0;
    const sessionGranted = hasAnySessionAccess(capabilities);
    const actorGranted = sessionGranted || hasAnyActorAccess(capabilities);
    const filesCeiling: FileAccessLevel = globalFilesAccessCeiling(capabilities, basePolicy.projectRoot);
    const scheduleCeiling: ScheduleAccessLevel = globalScheduleAccessCeiling(capabilities);

    const reflectedCapabilities = {
        acp: false,
        session: sessionGranted,
        actor: actorGranted,
        files: filesCeiling,
        schedule: scheduleCeiling,
    } as const;

    if (hasWorkspaceAcp) {
        const familyScopes: Record<string, readonly FunctionalityScope[]> = {};
        if (basePolicy.familyScopes !== undefined) {
            for (const [family, scopes] of Object.entries(basePolicy.familyScopes)) {
                const scoped = scopes.filter((scope) => scope !== "service");
                if (scoped.length > 0) {
                    familyScopes[family] = scoped;
                }
            }
        }
        const families = (basePolicy.families ?? []).filter(
            (family) => basePolicy.familyScopes === undefined || familyScopes[family] !== undefined,
        );
        return {
            projectRoot: basePolicy.projectRoot,
            capabilities: reflectedCapabilities,
            families,
            familyScopes,
            ...(basePolicy.config !== undefined ? { config: basePolicy.config } : {}),
            ...(basePolicy.providers !== undefined ? { providers: basePolicy.providers } : {}),
            ...(basePolicy.mcp !== undefined ? { mcp: basePolicy.mcp } : {}),
            ...(basePolicy.skills !== undefined ? { skills: basePolicy.skills } : {}),
            ...(basePolicy.schedule !== undefined ? { schedule: basePolicy.schedule } : {}),
        };
    }

    if (scheduleCeiling !== "none") {
        const baseHasSchedule =
            (basePolicy.families ?? []).includes("schedule") &&
            (basePolicy.familyScopes?.schedule ?? ["workspace"]).includes("workspace");
        if (baseHasSchedule) {
            return {
                projectRoot: basePolicy.projectRoot,
                capabilities: reflectedCapabilities,
                families: ["schedule"],
                familyScopes: { schedule: ["workspace"] },
                ...(basePolicy.schedule !== undefined ? { schedule: basePolicy.schedule } : {}),
            };
        }
    }

    return {
        projectRoot: basePolicy.projectRoot,
        capabilities: reflectedCapabilities,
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
): Promise<Array<T & { readonly capabilities?: readonly GrantedWorkspaceCapability[] }>> => {
    if (isPrincipalFullAuthority(capabilities)) {
        return [...workspaces];
    }
    const out: Array<T & { readonly capabilities?: readonly GrantedWorkspaceCapability[] }> = [];
    for (const ws of workspaces) {
        const target = toWorkspaceScopeTarget(ws);
        const access = await resolvePrincipalWorkspaceFileAccess(capabilities, ws, options);
        const hasExplicitEntries =
            capabilities.entriesAll !== "none" ||
            capabilities.entriesByWorkspace.has(ws.id) ||
            (ws.name !== undefined && capabilities.entriesByWorkspaceName.has(ws.name));
        const entryAccess: EntryAccessLevel = hasExplicitEntries
            ? effectiveWorkspaceEntryAccess(capabilities, target)
            : access;
        const participantGranted = hasWorkspaceParticipantAccess(capabilities, target);
        const scheduleGranted = effectiveWorkspaceScheduleAccess(capabilities, target) !== "none";
        if (access === "none" && entryAccess === "none" && !participantGranted && !scheduleGranted) continue;
        out.push({
            ...ws,
            capabilities: listGrantedWorkspaceCapabilities(capabilities, target, {
                fileAccess: access,
                entryAccess,
            }),
        });
    }
    return out;
};

export const isPrincipalNotificationVisible = (
    capabilities: PrincipalCapabilities,
    notification: Pick<DaemonNotification, "type" | "workspaceid">,
    grantedWorkspaceIds: ReadonlySet<number>,
    grantedWorkspaceNames?: ReadonlyMap<number, string>,
): boolean => {
    if (isPrincipalFullAuthority(capabilities)) {
        return true;
    }
    if (notification.workspaceid === undefined) {
        return false;
    }
    if (!grantedWorkspaceIds.has(notification.workspaceid)) {
        return false;
    }
    const target = {
        id: notification.workspaceid,
        ...(grantedWorkspaceNames?.get(notification.workspaceid) !== undefined
            ? { name: grantedWorkspaceNames.get(notification.workspaceid) }
            : {}),
    };
    if (hasWorkspaceParticipantAccess(capabilities, target)) {
        return true;
    }
    if (WORKSPACE_LIFECYCLE_NOTIFICATION_EVENTS.has(notification.type)) {
        return true;
    }
    if (
        FILE_NOTIFICATION_EVENTS.has(notification.type) &&
        effectiveWorkspaceFileAccess(capabilities, target) !== "none"
    ) {
        return true;
    }
    if (
        ENTRY_NOTIFICATION_EVENTS.has(notification.type) &&
        effectiveWorkspaceEntryAccess(capabilities, target) !== "none"
    ) {
        return true;
    }
    if (
        SCHEDULE_NOTIFICATION_EVENTS.has(notification.type) &&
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
