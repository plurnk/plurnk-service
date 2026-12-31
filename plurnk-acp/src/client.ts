// {§acp-daemon-client} {§acp-plurnk-metadata} {§acp-overview} Runtime-neutral client contracts for @plurnk/plurnk-acp/client.
import type {
    AcpDiscovery,
    ApplicationDaemonPolicy,
    ApplicationLogReadFilter,
    ApplicationOverviewWorkspace,
    ApplicationServiceUpdateResult,
    ApplicationSessionKind,
    ApplicationSessionProjection,
    ApplicationSessionReply,
    ApplicationWorkspaceArchiving,
    ApplicationWorkspaceDeletion,
    ClientEnvelope,
    ClientEntryDeleteResult,
    ClientEntryFindItem,
    ClientEntryFindResult,
    ClientEntryWriteResult,
    ClientInteractionProjection,
    ConfigListQuery,
    ConfigListResult,
    ConfigMutationResult,
    Effort,
    EntryReadResult,
    ExteriorActorInput,
    ExteriorActorProfile,
    FunctionalityDiscoverQuery,
    FunctionalityDiscoverResult,
    FunctionalityListQuery,
    FunctionalityListResult,
    FunctionalityMutationResult,
    FunctionalityPreparationActivity,
    GrantedEntryCapability,
    GrantedFileCapability,
    GrantedWorkspaceCapability,
    HttpModuleSurface,
    LogEntryWire,
    LoopLifecycle,
    McpOAuthBeginResult,
    McpOAuthCompletionResult,
    ModelCatalogPage,
    ModelCatalogQuery,
    ModelProvidersResult,
    ModelRoute,
    OperationResult,
    PassiveStreamResult,
    PersonaProfile,
    ProposalProjection,
    ProviderAccounting,
    ScheduleDefinitionState,
    ScheduleKind,
    ScheduleListQuery,
    ScheduleListResult,
    ScheduleOutcomeDetail,
    ScheduleRunResult,
    ScheduleStatus,
    ScheduleStoredDefinition,
    ScheduleTaskFields,
    ScheduledStepReceipt,
    ScheduledToolCall,
    ScimUser,
    ServiceQuiescence,
    ServiceStorageReclaimResult,
    ServiceStorageStatus,
    ServiceUsageStatus,
    WorkspaceFileDeleteResult,
    WorkspaceFileMoveResult,
    WorkspaceFileReadResult,
    WorkspaceFileRevision,
    WorkspaceFileWriteResult,
    WorkspaceFilesListResult,
} from "@plurnk/plurnk-contracts";

export type {
    ClientEntryDeleteResult,
    ClientEntryFindItem,
    ClientEntryFindResult,
    ClientEntryWriteResult,
    GrantedEntryCapability,
    GrantedFileCapability,
    GrantedWorkspaceCapability,
    PersonaProfile,
    ScheduleDefinitionState,
    ScheduleKind,
    ScheduleListQuery,
    ScheduleListResult,
    ScheduleOutcomeDetail,
    ScheduleRunResult,
    ScheduleStatus,
    ScheduleStoredDefinition,
    ScheduleTaskFields,
    ScheduledStepReceipt,
    ScheduledToolCall,
};

export interface AcpAttachmentMetadata {
    readonly uri: string;
    readonly url: string;
    readonly name?: string;
    readonly mimeType?: string;
}

export interface AcpInitializeMetadata {
    readonly policy?: ApplicationDaemonPolicy;
    readonly surfaces?: readonly HttpModuleSurface[];
}

export interface AcpThoughtMetadata {
    readonly sessionId: number;
    readonly sessionName: string;
    readonly loopId: number;
    readonly loopSeq: number;
    readonly turnId: number;
    readonly turnSeq: number;
    readonly coordinate: string;
    readonly body?: { readonly url: string; readonly mimeType: string };
}

export interface AcpOperationMetadata {
    readonly id: number;
    readonly workspaceId?: number;
    readonly sessionId: number;
    readonly sessionName: string;
    readonly coordinate: string;
    readonly op: string | null;
    readonly origin: string;
    readonly status: number;
    readonly turnId: number;
    readonly turnSeq: number;
    readonly loopId: number;
    readonly loopSeq: number;
    readonly sequence: number;
    readonly scope: null;
    readonly state?: string;
    readonly source?: string;
    readonly signal?: number;
    readonly address?: string;
    readonly target?: string;
    readonly actor?: string;
    readonly actorProfile?: ExteriorActorProfile;
    readonly actorProfiles?: readonly ExteriorActorProfile[];
    readonly actors?: readonly string[];
    readonly inReplyTo?: string;
    readonly repliedToMessageIds?: readonly string[];
    readonly originMessageId?: string;
    readonly attrs?: Readonly<Record<string, unknown>>;
    readonly receipt?: Readonly<Record<string, unknown>>;
    readonly reasoning?: { readonly url: string; readonly mimeType: string };
    readonly body?: { readonly url: string; readonly mimeType?: string };
    readonly attachments?: readonly AcpAttachmentMetadata[];
}

export interface AcpOverviewReply extends ApplicationSessionReply {
    readonly body: { readonly url: string; readonly mimeType: string };
}

export interface AcpOverviewSessionMetadata {
    readonly workspaceId: number;
    readonly workspaceName: string;
    readonly id: number;
    readonly name: string;
    readonly parentSessionId: number | null;
    readonly kind: ApplicationSessionKind;
    readonly lifecycle: LoopLifecycle;
    readonly gates: number;
    readonly archived?: boolean;
    readonly title?: string | null;
    readonly projectRoot: string | null;
    readonly projectLabel: string | null;
    readonly reply: AcpOverviewReply | null;
}

export interface AcpOverviewResponseMetadata {
    readonly scope: { readonly workspaceId: number } | null;
    readonly workspaces: readonly ApplicationOverviewWorkspace[];
    readonly omitted: number;
    readonly recent?: readonly unknown[];
    readonly recentOmitted?: number;
}

export interface AcpDescendantState {
    readonly id: number;
    readonly name: string;
    readonly parentSessionId: number | null;
    readonly kind: string;
    readonly lifecycle: string;
    readonly gates: ReadonlyArray<ProposalProjection | ClientInteractionProjection>;
}

export interface AcpSpendState {
    readonly requests: number;
    readonly usage: ProviderAccounting["usage"];
    readonly knownUsage: ProviderAccounting["knownUsage"];
    readonly costUsd: string | null;
    readonly knownCostUsd: string | null;
}

export interface AcpInboxItem {
    readonly path: string;
    readonly id: string | null;
    readonly kind?: "message" | "event";
    readonly source?: string;
    readonly actor?: string;
    readonly actorProfile?: ExteriorActorProfile;
    readonly loopId: number;
    readonly lifecycle: string;
    readonly body?: { readonly url: string; readonly mimeType: string };
}

export interface AcpWorkspaceState {
    readonly id: number;
    readonly name: string;
    readonly projectRoot: string | null;
    readonly projectLabel: string | null;
    readonly preparation: readonly FunctionalityPreparationActivity[];
    readonly activity: {
        readonly phase: "preparing" | "indexing" | "complete" | "failed";
        readonly completed: number;
        readonly total: number;
        readonly percent: number;
        readonly message: string;
        readonly level: "info" | "warn" | "error";
    } | null;
}

export interface AcpProviderRoute {
    readonly alias: string;
    readonly provider: string;
    readonly model: string;
    readonly effort?: Effort | null;
    readonly effortSource?: "default" | "explicit";
    readonly active: boolean;
    readonly inputCapacity: number | null;
}

export interface AcpSessionStatus {
    readonly model: ModelRoute | null;
    readonly childModel?: ModelRoute | null;
    readonly loopId: number | null;
    readonly loopSeq: number | null;
    readonly packetCount: number;
    readonly lifecycle: string;
    readonly waitUntil: number | null;
    readonly claimedAt: number | null;
    readonly terminatedAt: number | null;
    readonly descendants: readonly AcpDescendantState[];
    readonly spend: AcpSpendState;
    readonly inbox: readonly AcpInboxItem[];
    readonly openMessages?: readonly AcpInboxItem[];
}

export interface AcpBudgetState {
    readonly curationWeight: number | null;
    readonly curationBudget: number | null;
    readonly contextTokens: number | null;
    readonly contextCapacity: number | null;
}

export interface AcpPlusState {
    readonly plurnk: {
        readonly workspace: AcpWorkspaceState;
        readonly providers: readonly AcpProviderRoute[];
        readonly status: AcpSessionStatus;
    };
    readonly budget: AcpBudgetState;
}

export type ActionOutcome<T = unknown> =
    | { readonly ok: true; readonly result: T }
    | { readonly ok: false; readonly problem: Record<string, unknown> };

export interface AcpActionTargetParams {
    readonly workspace?: string;
    readonly workspaceId?: number;
    readonly session?: string;
    readonly sessionId?: string | number;
    readonly cwd?: string;
    readonly projectRoot?: string | null;
}

export interface AcpActionDelegationOptions {
    readonly actor?: ExteriorActorInput;
    readonly asActor?: ExteriorActorInput;
}

export type AcpActionCallOptions = AcpActionTargetParams & AcpActionDelegationOptions;

export interface AcpWorkspaceListEntry {
    readonly id: number;
    readonly name: string;
    readonly projectRoot: string | null;
    readonly projectLabel: string | null;
    readonly createdAt: string;
    readonly archivedAt: string | null;
    readonly capabilities?: readonly GrantedWorkspaceCapability[];
}

export interface AcpSessionLoopItem {
    readonly id: number;
    readonly sequence: number;
    readonly status: number;
    readonly lifecycle: LoopLifecycle;
    readonly source: string | null;
    readonly opening: string;
    readonly continued: boolean;
    readonly claimedAt: string | null;
    readonly terminatedAt: string | null;
}

export type ScheduleHookActionInput =
    | {
          readonly target: string;
          readonly prompt: string;
          readonly persona?: string;
      }
    | {
          readonly run: readonly ScheduledToolCall[];
      };

export type ScheduleTriggerInput =
    | string
    | readonly string[]
    | {
          readonly events?: string | readonly string[];
          readonly review?: ScheduleHookActionInput;
          readonly done?: ScheduleHookActionInput;
          readonly fail?: ScheduleHookActionInput;
          readonly due?: ScheduleHookActionInput;
      };

export interface ScheduleTaskCommonInput extends Omit<ScheduleTaskFields<ScheduleTriggerInput>, "rule"> {
    readonly alias: string;
    readonly rule?: string;
    readonly posture?: "active" | "opt-in";
}

export type ScheduleActionInput =
    | (ScheduleTaskCommonInput & {
          readonly target: string;
          readonly prompt: string;
          readonly persona?: string;
          readonly outputSchema?: Readonly<Record<string, unknown>>;
      })
    | (ScheduleTaskCommonInput & {
          readonly run: readonly ScheduledToolCall[];
          readonly target?: string;
      })
    | (ScheduleTaskCommonInput & {
          readonly persona?: string;
      });

export type McpServerActionInput =
    | {
          readonly alias: string;
          readonly type: "streamable-http";
          readonly url: string;
          readonly headers?: Readonly<Record<string, string>>;
          readonly authorization?: Readonly<Record<string, unknown>>;
          readonly secrets?: Readonly<Record<string, string>>;
          readonly plurnkSkills?: readonly string[] | Readonly<Record<string, { readonly sha256?: string }>>;
          readonly posture?: "active" | "opt-in";
      }
    | {
          readonly alias: string;
          readonly type: "stdio";
          readonly command: string;
          readonly args?: readonly string[];
          readonly cwd?: string;
          readonly env?: Readonly<Record<string, string>>;
          readonly secrets?: Readonly<Record<string, string>>;
          readonly plurnkSkills?: readonly string[] | Readonly<Record<string, { readonly sha256?: string }>>;
          readonly posture?: "active" | "opt-in";
      };

export interface PersonaActionInput {
    readonly alias: string;
    readonly source?: string;
    readonly title?: string;
    readonly description?: string;
    readonly body?: string;
    readonly model?: string;
    readonly effort?: Effort;
    readonly outputSchema?: Readonly<Record<string, unknown>>;
    readonly scopes?: readonly string[];
    readonly skills?: readonly string[];
    readonly mcp?: readonly string[];
    readonly visibility?: "workspace" | "actor";
    readonly metadata?: Readonly<Record<string, unknown>>;
    readonly posture?: "active" | "opt-in";
}

export interface SkillActionInput {
    readonly alias: string;
    readonly source?: string;
    readonly ref?: string;
    readonly posture?: "active" | "opt-in";
}

/**
 * {§acp-daemon-client} {§acp-action-binding} Typed parameter and result map for `_plurnk/action` verbs.
 */
export interface AcpSessionReferenceBinding {
    readonly namespace: string;
    readonly reference: string;
    readonly workspaceId: number;
    readonly workspaceName: string;
    readonly sessionId: number;
    readonly sessionName: string;
    readonly canonicalSessionId: string;
}

export interface PlurnkActionMap {
    readonly ping: {
        readonly params: Readonly<Record<string, never>>;
        readonly result: Readonly<Record<string, never>>;
    };
    readonly discover: {
        readonly params: Readonly<Record<string, never>>;
        readonly result: AcpDiscovery;
    };
    readonly "models.list": {
        readonly params: ModelCatalogQuery & { readonly all?: boolean };
        readonly result: ModelCatalogPage;
    };
    readonly "models.providers": {
        readonly params: Record<string, never>;
        readonly result: ModelProvidersResult;
    };
    readonly "service.update": {
        readonly params: Readonly<Record<string, never>>;
        readonly result: ApplicationServiceUpdateResult;
    };
    readonly "service.quiescence": {
        readonly params: Readonly<Record<string, never>>;
        readonly result: ServiceQuiescence;
    };
    readonly "service.storage.status": {
        readonly params: {
            readonly workspaceId?: number;
            readonly workspace?: string;
            readonly refresh?: boolean;
        };
        readonly result: ServiceStorageStatus;
    };
    readonly "service.storage.reclaim": {
        readonly params: Readonly<Record<string, never>>;
        readonly result: ServiceStorageReclaimResult;
    };
    readonly "service.usage.status": {
        readonly params: {
            readonly workspaceId?: number;
            readonly workspace?: string;
            readonly days?: number;
            readonly timeZone?: string;
        };
        readonly result: ServiceUsageStatus;
    };
    readonly "workspace.create": {
        readonly params: {
            readonly name?: string;
            readonly projectRoot?: string | null;
            readonly config?: Readonly<Record<string, string>>;
            readonly client?: string;
        };
        readonly result: ClientEnvelope;
    };
    readonly "workspace.attach": {
        readonly params: {
            readonly id?: number;
            readonly workspaceId?: number;
            readonly name?: string;
            readonly projectRoot?: string;
        };
        readonly result: ClientEnvelope;
    };
    readonly "workspace.list": {
        readonly params: {
            readonly archived?: boolean;
            readonly includeArchived?: boolean;
        };
        readonly result: { readonly workspaces: readonly AcpWorkspaceListEntry[] };
    };
    readonly "workspace.sessions": {
        readonly params: AcpActionTargetParams & {
            readonly archived?: boolean;
            readonly includeArchived?: boolean;
        };
        readonly result: { readonly sessions: readonly ApplicationSessionProjection[] };
    };
    readonly "workspace.rename": {
        readonly params: AcpActionTargetParams & {
            readonly from?: string;
            readonly name?: string;
            readonly to?: string;
        };
        readonly result: { readonly id: number; readonly name: string };
    };
    readonly "workspace.archive": {
        readonly params: AcpActionTargetParams & {
            readonly archived?: boolean;
        };
        readonly result: ApplicationWorkspaceArchiving;
    };
    readonly "workspace.delete": {
        readonly params: AcpActionTargetParams & {
            readonly deleteFiles?: boolean;
        };
        readonly result: ApplicationWorkspaceDeletion;
    };
    readonly "workspace.share": {
        readonly params: AcpActionTargetParams & {
            readonly folder?: string;
            readonly format?: "sqlite" | "digest-tar" | "digest" | "atif";
        };
        readonly result: { readonly folder: string };
    };
    readonly "workspace.files.list": {
        readonly params: AcpActionTargetParams & {
            readonly prefix?: string;
            readonly query?: string;
            readonly offset?: number;
            readonly limit?: number;
        };
        readonly result: WorkspaceFilesListResult;
    };
    readonly "workspace.files.read": {
        readonly params: AcpActionTargetParams & {
            readonly path: string;
        };
        readonly result: WorkspaceFileReadResult;
    };
    readonly "workspace.files.write": {
        readonly params: AcpActionTargetParams & {
            readonly path: string;
            readonly content: string;
            readonly expectedRevision?: WorkspaceFileRevision;
            readonly createOnly?: boolean;
        };
        readonly result: WorkspaceFileWriteResult;
    };
    readonly "workspace.files.move": {
        readonly params: AcpActionTargetParams & {
            readonly from: string;
            readonly to: string;
            readonly expectedRevision?: WorkspaceFileRevision;
        };
        readonly result: WorkspaceFileMoveResult;
    };
    readonly "workspace.files.delete": {
        readonly params: AcpActionTargetParams & {
            readonly path: string;
            readonly expectedRevision?: WorkspaceFileRevision;
        };
        readonly result: WorkspaceFileDeleteResult;
    };
    readonly "workspace.prompts": {
        readonly params: AcpActionTargetParams & {
            readonly limit?: number;
        };
        readonly result: { readonly prompts: readonly string[] };
    };
    readonly "workspace.actors.list": {
        readonly params: AcpActionTargetParams & {
            readonly includeInactive?: boolean;
        };
        readonly result: {
            readonly policy: "open" | "closed";
            readonly actors: readonly ScimUser[];
        };
    };
    readonly "workspace.actors.set": {
        readonly params: AcpActionTargetParams & {
            readonly actor: Readonly<Record<string, unknown>>;
            readonly merge?: boolean;
        };
        readonly result: { readonly actor: ScimUser };
    };
    readonly "workspace.actors.remove": {
        readonly params: AcpActionTargetParams & {
            readonly id: string;
        };
        readonly result: { readonly id: string; readonly removed: boolean };
    };
    readonly "session.capability.attenuate": {
        readonly params: AcpActionTargetParams & {
            readonly scopes: readonly string[];
        };
        readonly result: {
            readonly workspaceId: number;
            readonly sessionId: number;
            readonly capabilityScope: readonly string[] | null;
        };
    };
    readonly "session.loops": {
        readonly params: AcpActionTargetParams & {
            readonly loopSeq?: number;
        };
        readonly result: {
            readonly items: readonly AcpSessionLoopItem[];
            readonly updates?: readonly unknown[];
        };
    };
    readonly "log.read": {
        readonly params: AcpActionTargetParams & ApplicationLogReadFilter;
        readonly result: { readonly entries: readonly LogEntryWire[] };
    };
    readonly "entry.read": {
        readonly params: AcpActionTargetParams & {
            readonly target: string;
            readonly channel?: string;
            readonly offset?: number;
        };
        readonly result: EntryReadResult;
    };
    readonly "entry.write": {
        readonly params: AcpActionTargetParams & {
            readonly target: string;
            readonly content: string;
            readonly mimetype?: string;
            readonly encoding?: "utf8" | "base64";
            readonly mode?: "replace" | "append";
            readonly expectedRevision?: string | null;
            readonly createOnly?: boolean;
        };
        readonly result: ClientEntryWriteResult;
    };
    readonly "entry.delete": {
        readonly params: AcpActionTargetParams & {
            readonly target: string;
            readonly channel?: string;
            readonly expectedRevision?: string | null;
        };
        readonly result: ClientEntryDeleteResult;
    };
    readonly "entry.find": {
        readonly params: AcpActionTargetParams & {
            readonly path: string;
            readonly pattern?: string;
            readonly limit?: number;
        };
        readonly result: ClientEntryFindResult;
    };
    readonly "stream.append": {
        readonly params: AcpActionTargetParams & {
            readonly target: string;
            readonly content: string;
            readonly mimetype?: string;
            readonly mode?: "append" | "replace";
        };
        readonly result: PassiveStreamResult;
    };
    readonly "stream.close": {
        readonly params: AcpActionTargetParams & {
            readonly target: string;
        };
        readonly result: PassiveStreamResult;
    };
    readonly "op.exec": {
        readonly params: AcpActionTargetParams & {
            readonly text: string;
        };
        readonly result: { readonly results: readonly OperationResult[] };
    };
    readonly "service.config.list": { readonly params: ConfigListQuery; readonly result: ConfigListResult };
    readonly "service.config.set": { readonly params: { readonly key: string; readonly value: string }; readonly result: ConfigMutationResult };
    readonly "service.config.unset": { readonly params: { readonly key: string }; readonly result: ConfigMutationResult };
    readonly "workspace.config.list": { readonly params: AcpActionTargetParams & ConfigListQuery; readonly result: ConfigListResult };
    readonly "workspace.config.set": { readonly params: AcpActionTargetParams & { readonly key: string; readonly value: string }; readonly result: ConfigMutationResult };
    readonly "workspace.config.unset": { readonly params: AcpActionTargetParams & { readonly key: string }; readonly result: ConfigMutationResult };
    readonly "session.config.list": { readonly params: AcpActionTargetParams & ConfigListQuery; readonly result: ConfigListResult };
    readonly "session.config.set": { readonly params: AcpActionTargetParams & { readonly key: string; readonly value: string }; readonly result: ConfigMutationResult };
    readonly "session.config.unset": { readonly params: AcpActionTargetParams & { readonly key: string }; readonly result: ConfigMutationResult };
    readonly "service.mcp.list": { readonly params: FunctionalityListQuery; readonly result: FunctionalityListResult };
    readonly "service.mcp.discover": { readonly params: FunctionalityDiscoverQuery; readonly result: FunctionalityDiscoverResult };
    readonly "service.mcp.add": { readonly params: McpServerActionInput; readonly result: Readonly<Record<string, unknown>> };
    readonly "service.mcp.replace": { readonly params: McpServerActionInput; readonly result: Readonly<Record<string, unknown>> };
    readonly "service.mcp.enable": { readonly params: { readonly alias: string }; readonly result: Readonly<Record<string, unknown>> };
    readonly "service.mcp.disable": { readonly params: { readonly alias: string; readonly posture?: "disabled" | "opt-in" }; readonly result: Readonly<Record<string, unknown>> };
    readonly "service.mcp.remove": { readonly params: { readonly alias: string }; readonly result: Readonly<Record<string, unknown>> };
    readonly "service.mcp.oauth.begin": { readonly params: { readonly alias: string; readonly redirectUrl?: string }; readonly result: McpOAuthBeginResult };
    readonly "service.mcp.oauth.complete": { readonly params: { readonly alias: string; readonly callbackUrl: string }; readonly result: McpOAuthCompletionResult };
    readonly "service.mcp.secrets.list": {
        readonly params: { readonly alias?: string };
        readonly result: { readonly alias?: string; readonly keys?: readonly string[]; readonly byServer: Readonly<Record<string, readonly string[]>> };
    };
    readonly "service.mcp.secrets.set": {
        readonly params: { readonly alias: string; readonly secrets: Readonly<Record<string, string>> };
        readonly result: { readonly alias: string; readonly keys: readonly string[] };
    };
    readonly "service.mcp.secrets.unset": {
        readonly params: { readonly alias: string; readonly keys?: readonly string[] };
        readonly result: { readonly alias: string; readonly keys: readonly string[] };
    };
    readonly "service.skills.list": { readonly params: FunctionalityListQuery; readonly result: FunctionalityListResult };
    readonly "service.skills.discover": { readonly params: FunctionalityDiscoverQuery; readonly result: FunctionalityDiscoverResult };
    readonly "service.skills.add": { readonly params: SkillActionInput; readonly result: Readonly<Record<string, unknown>> };
    readonly "service.skills.replace": { readonly params: SkillActionInput; readonly result: Readonly<Record<string, unknown>> };
    readonly "service.skills.enable": { readonly params: { readonly alias: string }; readonly result: Readonly<Record<string, unknown>> };
    readonly "service.skills.disable": { readonly params: { readonly alias: string; readonly posture?: "disabled" | "opt-in" }; readonly result: Readonly<Record<string, unknown>> };
    readonly "service.skills.remove": { readonly params: { readonly alias: string }; readonly result: Readonly<Record<string, unknown>> };
    readonly "service.personas.list": { readonly params: FunctionalityListQuery; readonly result: FunctionalityListResult };
    readonly "service.personas.discover": { readonly params: FunctionalityDiscoverQuery; readonly result: FunctionalityDiscoverResult };
    readonly "service.personas.add": { readonly params: PersonaActionInput; readonly result: Readonly<Record<string, unknown>> };
    readonly "service.personas.replace": { readonly params: PersonaActionInput; readonly result: Readonly<Record<string, unknown>> };
    readonly "service.personas.enable": { readonly params: { readonly alias: string }; readonly result: Readonly<Record<string, unknown>> };
    readonly "service.personas.disable": { readonly params: { readonly alias: string; readonly posture?: "disabled" | "opt-in" }; readonly result: Readonly<Record<string, unknown>> };
    readonly "service.personas.remove": { readonly params: { readonly alias: string }; readonly result: Readonly<Record<string, unknown>> };
    readonly "service.env.list": { readonly params: FunctionalityListQuery; readonly result: FunctionalityListResult };
    readonly "service.env.discover": { readonly params: FunctionalityDiscoverQuery; readonly result: FunctionalityDiscoverResult };
    readonly "service.env.add": { readonly params: { readonly alias: string; readonly value: string; readonly posture?: "active" | "opt-in" }; readonly result: Readonly<Record<string, unknown>> };
    readonly "service.env.replace": { readonly params: { readonly alias: string; readonly value: string; readonly posture?: "active" | "opt-in" }; readonly result: Readonly<Record<string, unknown>> };
    readonly "service.env.enable": { readonly params: { readonly alias: string }; readonly result: Readonly<Record<string, unknown>> };
    readonly "service.env.disable": { readonly params: { readonly alias: string; readonly posture?: "disabled" | "opt-in" }; readonly result: Readonly<Record<string, unknown>> };
    readonly "service.env.remove": { readonly params: { readonly alias: string }; readonly result: Readonly<Record<string, unknown>> };
    readonly "workspace.mcp.list": { readonly params: AcpActionTargetParams & FunctionalityListQuery; readonly result: FunctionalityListResult };
    readonly "workspace.mcp.discover": { readonly params: AcpActionTargetParams & FunctionalityDiscoverQuery; readonly result: FunctionalityDiscoverResult };
    readonly "workspace.mcp.add": { readonly params: AcpActionTargetParams & McpServerActionInput; readonly result: Readonly<Record<string, unknown>> };
    readonly "workspace.mcp.replace": { readonly params: AcpActionTargetParams & McpServerActionInput; readonly result: Readonly<Record<string, unknown>> };
    readonly "workspace.mcp.enable": { readonly params: AcpActionTargetParams & { readonly alias: string }; readonly result: Readonly<Record<string, unknown>> };
    readonly "workspace.mcp.disable": { readonly params: AcpActionTargetParams & { readonly alias: string; readonly posture?: "disabled" | "opt-in" }; readonly result: Readonly<Record<string, unknown>> };
    readonly "workspace.mcp.remove": { readonly params: AcpActionTargetParams & { readonly alias: string }; readonly result: Readonly<Record<string, unknown>> };
    readonly "workspace.mcp.complete": { readonly params: AcpActionTargetParams & Readonly<Record<string, unknown>>; readonly result: Readonly<Record<string, unknown>> };
    readonly "workspace.mcp.skills": { readonly params: AcpActionTargetParams & Readonly<Record<string, unknown>>; readonly result: Readonly<Record<string, unknown>> };
    readonly "workspace.mcp.declaredSkills": {
        readonly params: AcpActionTargetParams;
        readonly result: {
            readonly skills: ReadonlyArray<{
                readonly alias: string;
                readonly server: string;
                readonly source: string;
                readonly sha256?: string;
                readonly origin: "host" | "service" | "workspace" | "session";
                readonly provenance: {
                    readonly kind: string;
                    readonly source: string;
                    readonly reference?: string;
                };
            }>;
        };
    };
    readonly "workspace.mcp.events.watch": {
        readonly params: AcpActionTargetParams & {
            readonly server: string;
            readonly event: string;
            readonly query?: Readonly<Record<string, unknown>>;
            readonly unwatch?: boolean;
        };
        readonly result: {
            readonly watching: boolean;
            readonly target: string;
        };
    };
    readonly "workspace.mcp.oauth.begin": { readonly params: AcpActionTargetParams & { readonly alias: string; readonly redirectUrl?: string }; readonly result: McpOAuthBeginResult };
    readonly "workspace.mcp.oauth.complete": { readonly params: AcpActionTargetParams & { readonly alias: string; readonly callbackUrl: string }; readonly result: McpOAuthCompletionResult };
    readonly "workspace.mcp.secrets.list": {
        readonly params: AcpActionTargetParams & { readonly alias?: string };
        readonly result: {
            readonly alias?: string;
            readonly keys?: readonly string[];
            readonly inheritedKeys?: readonly string[];
            readonly byServer: Readonly<Record<string, { readonly keys: readonly string[]; readonly inheritedKeys: readonly string[] }>>;
        };
    };
    readonly "workspace.mcp.secrets.set": {
        readonly params: AcpActionTargetParams & { readonly alias: string; readonly secrets: Readonly<Record<string, string>> };
        readonly result: { readonly alias: string; readonly keys: readonly string[] };
    };
    readonly "workspace.mcp.secrets.unset": {
        readonly params: AcpActionTargetParams & { readonly alias: string; readonly keys?: readonly string[] };
        readonly result: { readonly alias: string; readonly keys: readonly string[] };
    };
    readonly "workspace.skills.list": { readonly params: AcpActionTargetParams & FunctionalityListQuery; readonly result: FunctionalityListResult };
    readonly "workspace.skills.discover": { readonly params: AcpActionTargetParams & FunctionalityDiscoverQuery; readonly result: FunctionalityDiscoverResult };
    readonly "workspace.skills.add": { readonly params: AcpActionTargetParams & SkillActionInput; readonly result: Readonly<Record<string, unknown>> };
    readonly "workspace.skills.replace": { readonly params: AcpActionTargetParams & SkillActionInput; readonly result: Readonly<Record<string, unknown>> };
    readonly "workspace.skills.enable": { readonly params: AcpActionTargetParams & { readonly alias: string }; readonly result: Readonly<Record<string, unknown>> };
    readonly "workspace.skills.disable": { readonly params: AcpActionTargetParams & { readonly alias: string; readonly posture?: "disabled" | "opt-in" }; readonly result: Readonly<Record<string, unknown>> };
    readonly "workspace.skills.remove": { readonly params: AcpActionTargetParams & { readonly alias: string }; readonly result: Readonly<Record<string, unknown>> };
    readonly "workspace.personas.profiles": {
        readonly params: AcpActionTargetParams;
        readonly result: { readonly personas: readonly PersonaProfile[] };
    };
    readonly "workspace.personas.list": { readonly params: AcpActionTargetParams & FunctionalityListQuery; readonly result: FunctionalityListResult };
    readonly "workspace.personas.discover": { readonly params: AcpActionTargetParams & FunctionalityDiscoverQuery; readonly result: FunctionalityDiscoverResult };
    readonly "workspace.personas.add": { readonly params: AcpActionTargetParams & PersonaActionInput; readonly result: FunctionalityMutationResult & Readonly<Record<string, unknown>> };
    readonly "workspace.personas.replace": { readonly params: AcpActionTargetParams & PersonaActionInput; readonly result: FunctionalityMutationResult & Readonly<Record<string, unknown>> };
    readonly "workspace.personas.enable": { readonly params: AcpActionTargetParams & { readonly alias: string }; readonly result: FunctionalityMutationResult & Readonly<Record<string, unknown>> };
    readonly "workspace.personas.disable": { readonly params: AcpActionTargetParams & { readonly alias: string; readonly posture?: "disabled" | "opt-in" }; readonly result: FunctionalityMutationResult & Readonly<Record<string, unknown>> };
    readonly "workspace.personas.remove": { readonly params: AcpActionTargetParams & { readonly alias: string }; readonly result: FunctionalityMutationResult & Readonly<Record<string, unknown>> };
    readonly "workspace.members.list": { readonly params: AcpActionTargetParams & FunctionalityListQuery; readonly result: FunctionalityListResult };
    readonly "workspace.members.discover": { readonly params: AcpActionTargetParams & FunctionalityDiscoverQuery; readonly result: FunctionalityDiscoverResult };
    readonly "workspace.members.add": { readonly params: AcpActionTargetParams & { readonly files: readonly string[] }; readonly result: Readonly<Record<string, unknown>> };
    readonly "workspace.members.enable": { readonly params: AcpActionTargetParams & { readonly file: string }; readonly result: Readonly<Record<string, unknown>> };
    readonly "workspace.members.disable": { readonly params: AcpActionTargetParams & { readonly file: string }; readonly result: Readonly<Record<string, unknown>> };
    readonly "workspace.members.remove": { readonly params: AcpActionTargetParams & { readonly file: string }; readonly result: Readonly<Record<string, unknown>> };
    readonly "workspace.schedule.list": { readonly params: AcpActionTargetParams & ScheduleListQuery; readonly result: ScheduleListResult };
    readonly "workspace.schedule.discover": { readonly params: AcpActionTargetParams & FunctionalityDiscoverQuery; readonly result: FunctionalityDiscoverResult };
    readonly "workspace.schedule.add": { readonly params: AcpActionTargetParams & ScheduleActionInput; readonly result: Readonly<Record<string, unknown>> };
    readonly "workspace.schedule.replace": { readonly params: AcpActionTargetParams & ScheduleActionInput; readonly result: Readonly<Record<string, unknown>> };
    readonly "workspace.schedule.enable": { readonly params: AcpActionTargetParams & { readonly alias: string }; readonly result: Readonly<Record<string, unknown>> };
    readonly "workspace.schedule.disable": { readonly params: AcpActionTargetParams & { readonly alias: string; readonly posture?: "disabled" | "opt-in" }; readonly result: Readonly<Record<string, unknown>> };
    readonly "workspace.schedule.remove": { readonly params: AcpActionTargetParams & { readonly alias: string }; readonly result: Readonly<Record<string, unknown>> };
    readonly "workspace.schedule.run": { readonly params: AcpActionTargetParams & { readonly alias: string }; readonly result: ScheduleRunResult };
    readonly "workspace.schedule.status": { readonly params: AcpActionTargetParams & { readonly alias: string; readonly status: ScheduleStatus }; readonly result: ScheduleRunResult };
    readonly "workspace.env.list": { readonly params: AcpActionTargetParams & FunctionalityListQuery; readonly result: FunctionalityListResult };
    readonly "workspace.env.discover": { readonly params: AcpActionTargetParams & FunctionalityDiscoverQuery; readonly result: FunctionalityDiscoverResult };
    readonly "workspace.env.add": { readonly params: AcpActionTargetParams & { readonly alias: string; readonly value: string; readonly posture?: "active" | "opt-in" }; readonly result: Readonly<Record<string, unknown>> };
    readonly "workspace.env.replace": { readonly params: AcpActionTargetParams & { readonly alias: string; readonly value: string; readonly posture?: "active" | "opt-in" }; readonly result: Readonly<Record<string, unknown>> };
    readonly "workspace.env.enable": { readonly params: AcpActionTargetParams & { readonly alias: string }; readonly result: Readonly<Record<string, unknown>> };
    readonly "workspace.env.disable": { readonly params: AcpActionTargetParams & { readonly alias: string; readonly posture?: "disabled" | "opt-in" }; readonly result: Readonly<Record<string, unknown>> };
    readonly "workspace.env.remove": { readonly params: AcpActionTargetParams & { readonly alias: string }; readonly result: Readonly<Record<string, unknown>> };
    readonly "session.reference.bind": {
        readonly params: AcpActionTargetParams & {
            readonly namespace?: string;
            readonly reference: string;
        };
        readonly result: AcpSessionReferenceBinding;
    };
    readonly "session.reference.read": {
        readonly params: {
            readonly namespace?: string;
            readonly reference: string;
        };
        readonly result: AcpSessionReferenceBinding | null;
    };
    readonly "session.reference.ensure": {
        readonly params: {
            readonly namespace?: string;
            readonly reference: string;
        };
        readonly result: AcpSessionReferenceBinding;
    };
    readonly "session.reference.unbind": {
        readonly params: {
            readonly namespace?: string;
            readonly reference: string;
        };
        readonly result: {
            readonly namespace: string;
            readonly reference: string;
            readonly unbound: boolean;
        };
    };
    readonly "session.env.list": { readonly params: AcpActionTargetParams & FunctionalityListQuery; readonly result: FunctionalityListResult };
    readonly "session.env.discover": { readonly params: AcpActionTargetParams & FunctionalityDiscoverQuery; readonly result: FunctionalityDiscoverResult };
    readonly "session.env.add": { readonly params: AcpActionTargetParams & { readonly alias: string; readonly value: string }; readonly result: Readonly<Record<string, unknown>> };
    readonly "session.env.replace": { readonly params: AcpActionTargetParams & { readonly alias: string; readonly value: string }; readonly result: Readonly<Record<string, unknown>> };
    readonly "session.env.enable": { readonly params: AcpActionTargetParams & { readonly alias: string }; readonly result: Readonly<Record<string, unknown>> };
    readonly "session.env.disable": { readonly params: AcpActionTargetParams & { readonly alias: string }; readonly result: Readonly<Record<string, unknown>> };
    readonly "session.env.remove": { readonly params: AcpActionTargetParams & { readonly alias: string }; readonly result: Readonly<Record<string, unknown>> };
    readonly "session.mcp.list": { readonly params: AcpActionTargetParams & FunctionalityListQuery; readonly result: FunctionalityListResult };
    readonly "session.mcp.enable": { readonly params: AcpActionTargetParams & { readonly alias: string }; readonly result: Readonly<Record<string, unknown>> };
    readonly "session.mcp.disable": { readonly params: AcpActionTargetParams & { readonly alias: string }; readonly result: Readonly<Record<string, unknown>> };
    readonly "session.mcp.remove": { readonly params: AcpActionTargetParams & { readonly alias: string }; readonly result: Readonly<Record<string, unknown>> };
    readonly "session.skills.list": { readonly params: AcpActionTargetParams & FunctionalityListQuery; readonly result: FunctionalityListResult };
    readonly "session.skills.enable": { readonly params: AcpActionTargetParams & { readonly alias: string }; readonly result: Readonly<Record<string, unknown>> };
    readonly "session.skills.disable": { readonly params: AcpActionTargetParams & { readonly alias: string }; readonly result: Readonly<Record<string, unknown>> };
    readonly "session.skills.remove": { readonly params: AcpActionTargetParams & { readonly alias: string }; readonly result: Readonly<Record<string, unknown>> };
}

export type PlurnkActionName = keyof PlurnkActionMap;
export type PlurnkActionParams<K extends PlurnkActionName> = PlurnkActionMap[K]["params"];
export type PlurnkActionResult<K extends PlurnkActionName> = PlurnkActionMap[K]["result"];

export {
    MemoryAcpCookieStore,
    type AcpCookieStore,
} from "@agentclientprotocol/sdk/experimental/http-client";
export {
    ElicitationGateController,
    PermissionGateController,
    type ElicitationAcceptContent,
    type ElicitationGateSettledReason,
    type PermissionGateSettledReason,
    type PlurnkGateController,
} from "./client-gates.ts";
export {
    PlurnkAcpClient,
    PlurnkClientHttpError,
    classifyPreFlightDisconnect,
    normalizeAcpUrl,
    toAcpWebSocketUrl,
    type AcpClientStream,
    type AcpTransportPreference,
    type DeleteEntryOptions,
    type EnsureSessionOptions,
    type EnsureSessionResponse,
    type EntryUrlOptions,
    type PlurnkAcpClientOptions,
    type PlurnkActorsClient,
    type PlurnkPersonasClient,
    type PlurnkScheduleClient,
    type PlurnkScheduleWatchOptions,
    type PlurnkWatchOptions,
    type PlurnkWatchSubscription,
    type ReadEntryOptions,
    type ReadEntryResponse,
    type ReadMessagesOptions,
    type ReadMessagesResult,
    type ReconnectReplayMode,
    type ScheduleWatchListener,
    type WriteEntryOptions,
} from "./PlurnkAcpClient.ts";
export {
    PlurnkActorSession,
    createActorSession,
    reduceActorThreadMessages,
    type ActorHistoryPage,
    type ActorHistoryPageOptions,
    type ActorLifecycleState,
    type ActorMessageAttachment,
    type ActorSendEventOptions,
    type ActorSendOptions,
    type ActorSendResult,
    type ActorSessionOptions,
    type ActorStopReason,
    type ActorSubscriptionHandlers,
    type ActorThreadMessage,
    type ActorThreadState,
    type PlurnkActorSessionOptions,
} from "./PlurnkActorSession.ts";
