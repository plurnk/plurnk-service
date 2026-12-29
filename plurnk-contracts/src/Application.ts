import type { DaemonNotification, DaemonNotificationEvent } from "./ApplicationNotifications.ts";
import type { ExteriorActorProfile } from "./ActorIdentity.ts";
import type { ScheduleAccessLevel } from "./Capabilities.ts";
import type { FunctionalityScope } from "./Functionality.ts";
import type { LoopLifecycle } from "./LoopLifecycle.ts";
import type { LogAddressColumns } from "./LogRow.ts";
import type { RequestHeaders } from "./HttpOrigin.ts";
import type {
    ClientInteractionProjection,
    Effort,
    FunctionalityDefinitionState,
    FunctionalityListQuery,
    FunctionalityListResult,
    JsonSchema,
    ModelRoute,
    OperationResult,
    ProblemDetails,
    ProposalProjection,
} from "./types.ts";

export type ProposalDecision = "accept" | "reject" | "cancel";
export type ProposalScope = "once" | "always";

/** {§operator-config-workspace-settings} Operator project-root confinement posture. */
export const PROJECT_ROOT_CONFINEMENTS = ["unrestricted", "confined", "none"] as const;
export type ProjectRootConfinement = typeof PROJECT_ROOT_CONFINEMENTS[number];

/** {§mcp-configuration} Admitted workspace MCP transports. */
export const MCP_WORKSPACE_TRANSPORTS = ["stdio", "streamable-http"] as const;
export type McpWorkspaceTransport = typeof MCP_WORKSPACE_TRANSPORTS[number];

/** {§provider-configuration} Operator-enforced outbound provider egress confinement posture. */
export interface ApplicationProvidersPolicy {
    readonly publicOnly: boolean;
    readonly httpsOnly: boolean;
    readonly hosts?: readonly string[];
}

/** {§mcp-configuration} Operator-enforced workspace MCP confinement posture. */
export interface ApplicationMcpPolicy {
    readonly workspaceTransports: readonly McpWorkspaceTransport[];
    readonly publicOnly: boolean;
    readonly httpsOnly?: boolean;
    readonly hosts?: readonly string[];
}

/** {§skills-module} Admitted workspace skill source kinds. */
export const SKILL_WORKSPACE_SOURCES = ["mcp", "git", "local"] as const;
export type SkillWorkspaceSource = typeof SKILL_WORKSPACE_SOURCES[number];

/** {§skills-module} Operator-enforced workspace skill confinement posture. */
export interface ApplicationSkillsPolicy {
    readonly workspaceSources: readonly SkillWorkspaceSource[];
    readonly publicOnly: boolean;
    readonly httpsOnly?: boolean;
    readonly hosts?: readonly string[];
}

/** {§schedule-residency} Operator-enforced workspace schedule confinement posture. */
export interface ApplicationSchedulePolicy {
    readonly minIntervalSeconds: number;
    readonly maxPerWorkspace: number;
    readonly maxTotal: number;
}

/** {§operator-config-precedence} Operator-enforced client configuration policy advertised to clients. */
export interface ApplicationConfigPolicy {
    readonly allowlist: readonly string[];
    readonly writable: boolean;
}

/** {§credential-authority} {§workspace-files} {§session-capability-scope} Effective capability ceiling reflected to a non-global-full-authority principal in `initialize`. */
export interface ApplicationPrincipalCapabilities {
    readonly acp: boolean;
    readonly session?: boolean;
    readonly actor?: boolean;
    readonly files: "none" | "read" | "write";
    readonly schedule?: ScheduleAccessLevel;
}

/** {§operator-config-workspace-settings} Operator-enforced daemon policy advertised to clients. */
export interface ApplicationDaemonPolicy {
    readonly projectRoot: ProjectRootConfinement;
    readonly capabilities?: ApplicationPrincipalCapabilities;
    readonly families?: readonly string[];
    readonly familyScopes?: Readonly<Record<string, readonly FunctionalityScope[]>>;
    readonly config?: ApplicationConfigPolicy;
    readonly providers?: ApplicationProvidersPolicy;
    readonly mcp?: ApplicationMcpPolicy;
    readonly skills?: ApplicationSkillsPolicy;
    readonly schedule?: ApplicationSchedulePolicy;
}
export interface ApplicationOwnerIdentity {
    readonly workspaceId: number;
    readonly address: string;
}

export interface ProposalResolution {
    readonly decision: ProposalDecision;
    readonly scope?: ProposalScope;
    readonly body?: string;
    readonly outcome?: string;
    /** {§acp-session-owner} {§credential-authority} Verified approving principal when authentication is active. */
    readonly resolvedBy?: ExteriorActorProfile;
}

/** {§credential-authority} Transient in-memory authenticated caller principal propagated to outbound delegation. */
export interface ApplicationCallerPrincipal {
    readonly subject: string;
    readonly idToken?: string;
    readonly expiresAt?: number;
}

export type ApplicationActionContext =
    | {
          readonly scope: "daemon";
          readonly subject?: string;
          readonly actor?: ExteriorActorProfile;
          readonly scopes?: readonly string[];
          readonly isAdmin?: boolean;
          readonly scheduleAccess?: ScheduleAccessLevel;
      }
    | {
          readonly scope: "workspace";
          readonly workspaceId: number;
          readonly sessionId?: number;
          readonly sessionName?: string;
          readonly subject?: string;
          readonly actor?: ExteriorActorProfile;
          readonly scopes?: readonly string[];
          readonly isAdmin?: boolean;
          readonly scheduleAccess?: ScheduleAccessLevel;
      }
    | {
          readonly scope: "session";
          readonly workspaceId: number;
          readonly sessionId: number;
          readonly sessionName?: string;
          readonly subject?: string;
          readonly actor?: ExteriorActorProfile;
          readonly scopes?: readonly string[];
          readonly isAdmin?: boolean;
          readonly scheduleAccess?: ScheduleAccessLevel;
      };

export interface ApplicationActionDescriptor {
    readonly name: string;
    readonly scope: ApplicationActionContext["scope"];
    readonly inputSchema: JsonSchema;
    readonly outputSchema: JsonSchema;
}

// The bound workspace. Binding one mints nothing: a client operation journals in the workspace's
// runtime session ({§connection-lifecycle}), and the session a thread binds is resolved separately by the
// client-interface module.
export interface ClientEnvelope {
    readonly workspaceId: number;
    readonly workspaceName: string;
    readonly projectRoot: string | null;
    /** {§execution-output-identity} The folder as the daemon spells it for display; null without a folder. */
    readonly projectLabel: string | null;
}

export type ApplicationSessionOrigin = "model" | "_plurnk";

/** {§application-session-observation} {§session-capability-scope} Workspace multi-actor session visibility. */
export const SESSION_VISIBILITIES = Object.freeze(["workspace", "actor"] as const);
export type SessionVisibility = (typeof SESSION_VISIBILITIES)[number];
export const isSessionVisibility = (value: unknown): value is SessionVisibility =>
    value === "workspace" || value === "actor";

// {§application-session-observation} — `kind` is how the session was minted (a root session, a FORK
// child with a forked log, a WORK child with a fresh log); `lifecycle` projects its representative loop
// through the shared {§application-session-observation}, so a directory row can carry the same glyph the
// bound session's own status gauge shows. Neither is inferred by a client.
export type ApplicationSessionKind = "root" | "fork" | "work";
export interface ApplicationSessionProjection {
    readonly id: number;
    readonly name: string;
    readonly createdAt: string;
    readonly origin: ApplicationSessionOrigin;
    readonly owner: string;
    readonly parentSessionId: number | null;
    readonly kind: ApplicationSessionKind;
    readonly lifecycle: LoopLifecycle;
    /** {§machine-processes} When the session was archived, or null while it is unarchived. */
    readonly archivedAt: string | null;
    /** {§machine-processes} Optional human-readable title set via `session/set_title`. */
    readonly title?: string | null;
    /** {§persona-discovery} Durable workspace persona bound to this session, or null when unset. */
    readonly persona?: string | null;
    /** {§session-capability-scope} Canonical workspace capability ceiling (`null` when unattenuated). */
    readonly capabilityScope?: readonly string[] | null;
    /** {§application-session-observation} Workspace-wide vs. causal-actor-only visibility for `actor[:<ws>]` participants. */
    readonly visibility?: SessionVisibility;
    /** {§workload-identity} Immutable, never-reassigned workload subject (`agent/<provider_identity>`). */
    readonly workloadSubject?: string;
}

/** {§application-session-observation} A session's latest finished reply ({§message-completion}). */
export interface ApplicationSessionReply {
    /** The reply's durable log row. */
    readonly id: number;
    /** Its log coordinate `L/T/S` in its session's log. */
    readonly coordinate: string;
    /** The message completion its receipt records. */
    readonly completion: 200 | 499;
    /** When it was recorded, Unix milliseconds. */
    readonly at: number;
    /** {§application-session-observation} */
    readonly excerpt: string;
    readonly continued: boolean;
}

/** {§application-session-observation} One place of the overview and what waits there. */
export interface ApplicationOverviewSession {
    readonly workspaceId: number;
    readonly id: number;
    readonly name: string;
    readonly parentSessionId: number | null;
    readonly parentName: string | null;
    readonly parentOrigin: ApplicationSessionOrigin | null;
    readonly kind: ApplicationSessionKind;
    readonly lifecycle: LoopLifecycle;
    /** The review proposals and client interactions it waits on. */
    readonly gates: number;
    /** Bounded single-line excerpt of the session's opening prompt, when present. */
    readonly opening?: string;
    readonly reply: ApplicationSessionReply | null;
    readonly title?: string | null;
    readonly persona?: string | null;
    readonly visibility?: SessionVisibility;
}

/** {§application-session-observation} A workspace the overview's places belong to. */
export interface ApplicationOverviewWorkspace {
    readonly id: number;
    readonly name: string;
    readonly projectRoot: string | null;
    /** {§execution-output-identity} */
    readonly projectLabel: string | null;
}

/** {§application-session-observation} The places in a scope, most recently finished first, the workspaces in scope, and the open gates waiting there. */
export interface ApplicationSessionOverview {
    readonly sessions: readonly ApplicationOverviewSession[];
    readonly workspaces: readonly ApplicationOverviewWorkspace[];
    readonly proposals: readonly ProposalProjection[];
    readonly interactions: readonly ClientInteractionProjection[];
    /** The non-gated places in scope the overview leaves out past `limit`. */
    readonly omitted: number;
}

/** {§machine-processes} A workspace's mark after an archive or unarchive. */
export interface ApplicationWorkspaceArchiving {
    readonly id: number;
    /** When the workspace was archived, or null while it is unarchived. */
    readonly archivedAt: string | null;
}

/** {§machine-processes} {§storage-quota} A workspace permanently removed by `deleteWorkspace`. */
export interface ApplicationWorkspaceDeletion {
    readonly id: number;
    /** Canonical workspace name prior to removal. */
    readonly name: string;
    /** Whether the workspace's managed filesystem directory was removed along with database and module state. */
    readonly deletedFiles: boolean;
    /** Physical bytes reclaimed during deletion cleanup. */
    readonly reclaimedBytes: number;
}

/** {§machine-processes} A session's mark after an archive or unarchive. */
export interface ApplicationSessionArchiving {
    readonly id: number;
    /** When the session was archived, or null while it is unarchived. */
    readonly archivedAt: string | null;
    /** The sessions whose mark the call changed, in id order: the group it archived or unarchived, none when nothing changed. */
    readonly sessionIds: readonly number[];
}

/** {§machine-processes} A session subtree removed by `deleteSession`. */
export interface ApplicationSessionDeletion {
    readonly id: number;
    /** Every session id deleted in the subtree, in id order. */
    readonly sessionIds: readonly number[];
    /** Physical bytes reclaimed after session deletion, when measured. */
    readonly reclaimedBytes?: number;
}

/** {§machine-processes} A session's normalized title stored by `setSessionTitle`. */
export interface ApplicationSessionTitling {
    readonly id: number;
    readonly title: string;
}

export interface ApplicationSessionQuery {
    readonly origin?: ApplicationSessionOrigin;
    /** Omitted means every lineage position; null means roots only. */
    readonly parentSessionId?: number | null;
    /** {§machine-processes} Omitted lists every session; true only archived ones, false only unarchived ones. */
    readonly archived?: boolean;
}

export type ApplicationSessionIdentity =
    | { readonly id: number; readonly name?: never }
    | { readonly id?: never; readonly name: string };

export type ApplicationSessionCreation = {
    readonly workspaceId: number;
    readonly name?: string;
    readonly persona?: string | null;
    readonly capabilityScope?: readonly string[] | null;
    readonly visibility?: SessionVisibility;
} & (
    | { readonly parentSessionId: number; readonly owner?: never }
    | { readonly parentSessionId?: never; readonly owner?: string }
);

export interface ApplicationLoopProjection {
    readonly id: number;
    readonly sessionId: number;
    readonly sequence: number;
    readonly status: number;
    readonly prompt: string;
    readonly promptSource: string | null;
    /** When the loop first ran ({§session-wait-timing}), ISO 8601 UTC; null until it has. */
    readonly claimedAt: string | null;
    /** When the loop concluded, ISO 8601 UTC; null while it is unfinished. */
    readonly terminatedAt: string | null;
    readonly terminalResult: OperationResult | null;
    /** Exact count of durable packet-bearing turns; retries and administrative turns do not contribute. */
    readonly packetCount: number;
    /** Durable observation deadline, Unix milliseconds; null outside bounded parks. */
    readonly waitUntil: number | null;
    /**
     * {§loop-completion} The operation that opened the loop, by sending its first message: its session and its log
     * address in that session's log. Null when no session's operation did, or none was recorded.
     */
    readonly invocation: { readonly sessionId: number; readonly address: string } | null;
}

export interface ApplicationLoopPacket {
    readonly sessionId: number;
    readonly loopId: number;
    /** The loop's number among its session's loops, the L of its log coordinates. */
    readonly loopSeq: number;
    readonly packetCount: number;
    /** The loop's client gauge once this packet's turn has its call. */
    readonly gauge: ApplicationGauge;
}

/** {§tokenomics} The client gauge: a packet's curation pair and the physical pair of its emission call. */
export interface ApplicationGauge {
    readonly curationWeight: number | null;
    readonly curationBudget: number | null;
    readonly contextTokens: number | null;
    readonly contextCapacity: number | null;
}

// Every log entry carries its logical coordinate — loopSeq/turnSeq/sequence — so the
// client renders ordering without re-deriving it from DB keys. {§methods-invocation}
// A type alias, not an interface: a serialized wire bag must satisfy index-signature
// consumers (Record<string, unknown>), which TypeScript grants aliases but not interfaces.
export type LogEntryWire = LogAddressColumns & {
    id: number;
    sessionId: number;
    // {§methods-invocation} The session whose log holds the row, by its immutable name.
    sessionName: string;
    loopId: number;
    loopSeq: number;
    turnId: number;
    turnSeq: number;
    sequence: number;
    at: string;
    origin: string;
    source: string | null;
    op: string | null;
    signal: unknown;
    lineMarker: unknown;
    tx: unknown;
    mimetypeTx: string;
    rx: unknown;
    mimetypeRx: string;
    statusRx: number;
    weight: number;
    attrs: unknown;
    // {§proposal} The row's lifecycle: `proposed` while its operation awaits its decision.
    state: "proposed" | "resolved" | "failed" | "cancelled";
    reasoning?: string;
    // {§methods-invocation} The request that streamed `reasoning`; absent for history a FORK inherited.
    reasoningModelCallId?: number;
    reasoningRequestSequence?: number;
    // {§methods-invocation} On a row that discharges an obligation, the log address of the operation that opened it.
    invocation?: string;
    // {§methods-invocation} On a reply to a message this session's operation sent, the log address of that operation.
    answering?: string;
    // {§message-completion} On a reply (`send`, `done`, `fail`) or bodied `wait`, the originating source/address URIs.
    repliedToSources?: readonly string[];
    // {§message-completion} {§client-session-status} On a reply (`send`, `done`, `fail`) or bodied `wait`, the originating exterior actor profiles.
    repliedToActors?: readonly ExteriorActorProfile[];
    // {§message-completion} Causal client `messageId` extracted from the enclosing loop's opening `prompt_source` when present.
    originMessageId?: string;
};
/** {§methods} A prompt's admission: its acknowledgement, the loop it landed on and how it landed. */
export type ApplicationLoopAdmission = OperationResult & {
    readonly action: "injected_next_turn" | "enqueued_new_loop" | "published_passive";
    readonly loopId: number;
    readonly turnSeq?: number;
};

/** {§acp-status-descendants} A declared alias as the route a session seeded from it gets, its configured effort included. */
export type ApplicationProviderAlias = ModelRoute & {
    readonly alias: string;
    readonly active: boolean;
    readonly inputCapacity: number | null;
};

/** {§startup-admission} Result of an explicit operator-triggered model catalog refresh. */
export interface ApplicationServiceUpdateResult {
    readonly catalog: {
        readonly status: "updated" | "unchanged";
        readonly providers: number;
        readonly models: number;
        readonly addedModels: number;
        readonly updatedAt: string;
        readonly path: string;
    };
    readonly service: {
        readonly package: string;
        readonly version: string;
        readonly artifact: "source" | "dist";
        readonly upgradeCommand: string;
    };
}

export interface ApplicationLogReadFilter {
    readonly loopId?: number;
    readonly turnId?: number;
    readonly sinceId?: number;
    readonly beforeId?: number;
    readonly limit?: number;
    readonly loopSeq?: number;
    readonly beforeLoopSeq?: number;
    readonly afterLoopSeq?: number;
    readonly lastLoops?: number;
    readonly turnSeq?: number;
    readonly sequence?: number;
}

export type ScheduleStatus = "open" | "review" | "done" | "fail";

export type ScheduleKind = "prompt" | "run" | "task";

export interface ScheduledToolCall {
    readonly server: string;
    readonly tool: string;
    readonly arguments?: Readonly<Record<string, unknown>>;
    readonly aside?: string;
}

export type ScheduleHookActionDefinition =
    | {
          readonly target: string;
          readonly prompt: string;
          readonly persona?: string;
      }
    | {
          readonly run: readonly ScheduledToolCall[];
      };

export type ScheduleTriggerDefinition =
    | string
    | readonly string[]
    | {
          readonly events?: string | readonly string[];
          readonly review?: ScheduleHookActionDefinition;
          readonly done?: ScheduleHookActionDefinition;
          readonly fail?: ScheduleHookActionDefinition;
          readonly due?: ScheduleHookActionDefinition;
      };

export interface ScheduleTaskFields<On = ScheduleTriggerDefinition> {
    readonly rule: string;
    readonly title?: string;
    readonly description?: string;
    readonly owner?: string;
    readonly assignee?: string;
    readonly sticky?: boolean;
    readonly catchup?: boolean;
    readonly ephemeral?: boolean;
    readonly on?: On;
    readonly [extension: `${string}:${string}`]: unknown;
}

export interface ScheduleStoredDefinition extends ScheduleTaskFields {
    readonly target?: string;
    readonly prompt?: string;
    readonly persona?: string;
    readonly outputSchema?: JsonSchema;
    readonly run?: readonly ScheduledToolCall[];
}

export interface ScheduleOutcomeDetail {
    readonly path: string;
    readonly kind: ScheduleKind;
    readonly status: ScheduleStatus;
    readonly occurrence: string | null;
    readonly rule: string;
    readonly zone: string;
    readonly text: string;
    readonly next: string | null;
    readonly exhausted: boolean;
    readonly catchup: boolean;
    readonly sticky: boolean;
    readonly ephemeral?: boolean;
    readonly lastFiredAt: string | null;
    readonly reviewAt: string | null;
    readonly doneAt: string | null;
    readonly lastDoneAt: string | null;
    readonly loopId: number | null;
    readonly title?: string;
    readonly description?: string;
    readonly owner?: string;
    readonly assignee?: string;
    readonly target?: string;
    readonly persona?: string;
}

export interface ScheduleListQuery extends FunctionalityListQuery {
    readonly status?: ScheduleStatus;
    readonly exhausted?: boolean;
}

export interface ScheduleDefinitionState extends Omit<FunctionalityDefinitionState, "definition" | "detail"> {
    definition?: ScheduleStoredDefinition;
    detail?: ScheduleOutcomeDetail;
}

export interface ScheduleListResult extends Omit<FunctionalityListResult, "definitions"> {
    definitions: ScheduleDefinitionState[];
}

export interface ScheduledStepReceipt {
    readonly index: number;
    readonly server: string;
    readonly tool: string;
    readonly status: number;
    readonly uri?: string;
    readonly preview?: string;
    readonly problem?: ProblemDetails;
}

export interface ScheduleRunResult {
    readonly alias: string;
    readonly status: ScheduleStatus;
    readonly loopId?: number | null;
    readonly lastFiredAt?: string | null;
    readonly reviewAt?: string | null;
    readonly doneAt?: string | null;
    readonly lastDoneAt?: string | null;
    readonly occurrence?: string | null;
    readonly owner?: string | null;
    readonly assignee?: string | null;
    readonly results?: readonly ScheduledStepReceipt[];
}

export type ApplicationEventHandler = (
    workspaceId: number | null,
    method: DaemonNotificationEvent,
    params: unknown,
    notification: DaemonNotification,
) => void;

/**
 * {§credential-authority} The verified identity claims extracted from a presented OIDC / OAuth 2.1
 * bearer token (`sub`, plus optional `email` and `expiresAt`).
 */
export interface VerifiedBearerClaims {
    readonly subject: string;
    readonly handle?: string;
    readonly name?: string;
    readonly email?: string;
    readonly picture?: string;
    readonly locale?: string;
    readonly zoneinfo?: string;
    readonly scopes?: readonly string[];
    readonly expiresAt?: number;
    /** {§auth-oauth} True when the operator authorized this subject to attribute exterior speakers (`_meta.plurnk.actor`). */
    readonly canDelegateActor?: boolean;
    /** {§auth-oauth} {§credential-authority} Verified raw OIDC JWT assertion (memory-only, omitted for local WAG `at+jwt` tokens). */
    readonly identityAssertion?: string;
}

/**
 * {§credential-authority} The resource-server credential verifier published at setup by an
 * authentication module (such as `@plurnk/plurnk-auth` when `PLURNK_AUTH_ISSUER` is configured):
 * resolves the daemon's public resource origin for RFC 9728 `resource_metadata` challenges
 * ({§http-host}) and verifies presented bearer tokens. Published, the daemon authenticates every
 * mounted resource; absent, every mounted resource admits without bearer tokens.
 */
export interface CredentialFace {
    readonly issuer: (req?: RequestHeaders) => string;
    readonly authorizationServer?: string;
    readonly scopesSupported?: readonly string[];
    readonly verify: (token: string) => Promise<VerifiedBearerClaims | null> | VerifiedBearerClaims | null;
}

/**
 * {§credential-authority} The daemon's one authority over bearer credentials presented to its
 * listener. Every exterior adapter verifies through it; at most one authentication module publishes
 * the active `CredentialFace` at `setup()`.
 */
export interface CredentialAuthority {
    /** Verifies a presented bearer token against the published face; null when invalid or unconfigured. */
    verify(token: string): Promise<VerifiedBearerClaims | null> | VerifiedBearerClaims | null;
    /** Publishes the one credential face; a second publication is a configuration fault. */
    publish(face: CredentialFace): void;
    /** The published face, or null when no authentication module is active. */
    face(): CredentialFace | null;
}

/** {§workload-identity} Parameters for signing a short-lived `typ: "oauth-wag+jwt"` workload assertion. */
export interface WorkloadGrantSignRequest {
    readonly subject: string;
    readonly audience: string;
    readonly scope?: string;
    readonly ttlSeconds?: number;
}

/** {§workload-identity} A signed `typ: "oauth-wag+jwt"` assertion ready for RFC 7523 `jwt-bearer` exchange. */
export interface SignedWorkloadGrant {
    readonly assertion: string;
    readonly issuer: string;
    readonly subject: string;
    readonly audience: string;
    readonly jti: string;
    readonly expiresAt: number;
}

/** {§workload-identity} The daemon's outbound workload signing and JWKS publication face. */
export interface WorkloadIdentityFace {
    readonly issuer: (req?: RequestHeaders) => string | null;
    readonly jwks: () => Promise<{ readonly keys: ReadonlyArray<Readonly<Record<string, unknown>>> }>;
    readonly signGrant: (request: WorkloadGrantSignRequest) => Promise<SignedWorkloadGrant>;
}

/** {§workload-identity} The daemon's authority over workload assertions (`oauth-wag+jwt`). */
export interface WorkloadIdentityAuthority {
    publish(face: WorkloadIdentityFace): void;
    face(): WorkloadIdentityFace | null;
}

export interface ApplicationPersonaProjection {
    readonly name: string;
    readonly title?: string;
    readonly description: string;
    readonly body: string;
    readonly source: string;
    readonly model?: string;
    readonly effort?: Effort;
    readonly outputSchema?: JsonSchema;
    readonly scopes?: readonly string[];
    readonly skills?: readonly string[];
    readonly mcp?: readonly string[];
    readonly visibility?: SessionVisibility;
    readonly metadata?: Readonly<Record<string, unknown>>;
}

/**
 * {§persona-discovery} {§acp-action-binding} Prompt-confidential public presentation profile of an
 * enabled workspace persona, omitting instruction `body`, host `source` path, and model/capability ceilings.
 */
export type PersonaProfile = Pick<
    ApplicationPersonaProjection,
    "name" | "title" | "description" | "metadata"
>;

export const projectPersonaProfile = (
    persona: Pick<ApplicationPersonaProjection, "name" | "title" | "description" | "metadata">,
): PersonaProfile => ({
    name: persona.name,
    ...(persona.title !== undefined ? { title: persona.title } : {}),
    description: persona.description,
    ...(persona.metadata !== undefined ? { metadata: persona.metadata } : {}),
});
