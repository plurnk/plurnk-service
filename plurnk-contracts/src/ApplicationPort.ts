import type { IncomingMessage, ServerResponse } from "node:http";
import type { Duplex, Readable } from "node:stream";
import type {
    ClientEntryDeleteResult,
    ClientEntryFindResult,
    ClientEntryWriteResult,
    FunctionalityPreparationActivity,
    HttpModuleSurface,
    JsonSchema,
    PassiveStreamResult,
    ProviderAccounting,
    RewindReport,
    ServiceQuiescence,
    ServiceStorageReclaimResult,
    ServiceStorageStatus,
    ServiceUsageStatus,
    WorkspaceFileDeleteResult,
    WorkspaceFileMoveResult,
    WorkspaceFileReadResult,
    WorkspaceFileRevision,
    WorkspaceFilesListResult,
    WorkspaceFileWriteResult,
} from "./types.generated.ts";
import type { ExteriorActorProfile } from "./ActorIdentity.ts";
import type { TraceContextCarrier } from "./TraceContext.ts";
import type { GrantedWorkspaceCapability } from "./Capabilities.ts";
import type { ApplicationInboxMessage, ApplicationMessage, MessageResource } from "./MessageResource.ts";
import type { ApplicationStream } from "./ApplicationStream.ts";
import type {
    ClientDisplayCapabilities,
    ClientInteractionProjection,
    ClientInteractionResolution,
    EntryReadResult,
    ModelCatalogPage,
    ModelCatalogQuery,
    ModelProvidersResult,
    ModelRoute,
    OperationResult,
    PlurnkStatement,
    ProposalPolicy,
    ProposalProjection,
    Notice,
    Effort,
    SessionOwner,
} from "./types.ts";
import type {
    ApplicationDaemonPolicy,
    ApplicationLogReadFilter,
    ApplicationOwnerIdentity,
    ApplicationCallerPrincipal,
    ProposalResolution,
    ApplicationActionContext,
    ApplicationActionDescriptor,
    ClientEnvelope,
    ApplicationSessionOverview,
    ApplicationSessionProjection,
    ApplicationSessionQuery,
    ApplicationSessionArchiving,
    ApplicationSessionDeletion,
    ApplicationSessionTitling,
    ApplicationWorkspaceArchiving,
    ApplicationWorkspaceDeletion,
    ApplicationSessionIdentity,
    ApplicationSessionCreation,
    ApplicationLoopAdmission,
    ApplicationLoopProjection,
    ApplicationGauge,
    ApplicationProviderAlias,
    ApplicationPersonaProjection,
    ApplicationServiceUpdateResult,
    LogEntryWire,
    ApplicationEventHandler,
    CredentialAuthority,
    SessionVisibility,
    WorkloadIdentityAuthority,
} from "./Application.ts";
import type {
    ApplicationRuntimeStreamHandler,
    DaemonNotificationEvent,
    DaemonNotificationPayloadMap,
    NotificationFilter,
    NotificationReplayResult,
} from "./ApplicationNotifications.ts";

export {
    InFlightTracker,
    attachSseKeepAlive,
    readIncomingMessageBody,
    scheduleBearerExpiry,
    writeHttpProblem,
    writeUpgradeProblem,
    type SseKeepAliveOptions,
} from "./HttpPort.ts";

/** {§http-host} One request on the daemon's listener, handed to the adapter that mounted its prefix. */
export type HttpRouteHandler = (req: IncomingMessage, res: ServerResponse) => void | Promise<void>;

/** {§http-host} One upgrade request on the daemon's listener, handed to the adapter that mounted its prefix. */
export type HttpUpgradeHandler = (req: IncomingMessage, socket: Duplex, head: Buffer) => void | Promise<void>;

/**
 * {§http-host} The daemon's one HTTP listener, offered to exterior adapters. Core binds
 * `PLURNK_HOST:PLURNK_PORT` before admitting durable state, answers 503 until admission, then
 * routes to the longest mounted prefix or answers 404. Adapters mount at `start()`; none opens a
 * socket of its own. This is the one place the application port names a transport, by ruling (#641):
 * the standards address by URL, never by port, so every exterior interface shares the address.
 */
export interface HttpHost {
    registerHttpRoute(prefix: string, handler: HttpRouteHandler): void;
    registerHttpUpgrade(prefix: string, handler: HttpUpgradeHandler): void;
    httpAddress(): { readonly host: string; readonly port: number; readonly socketPath?: string };
}

/** {§workspace-files} Arguments for `ApplicationPort.writeWorkspaceFile`. */
export interface WriteWorkspaceFileArgs {
    readonly workspaceId: number;
    readonly path: string;
    readonly content: string;
    readonly directory?: boolean;
    readonly expectedRevision?: WorkspaceFileRevision;
    readonly createOnly?: boolean;
    readonly actor?: string;
    readonly isFullWorkspaceAuthority?: boolean;
}

/** {§workspace-files} Streamed download descriptor returned by `ApplicationPort.openWorkspaceFileDownload`. */
export interface WorkspaceFileDownload {
    readonly path: string;
    readonly sizeBytes: number;
    readonly mimetype: string;
    readonly revision: WorkspaceFileRevision;
    readonly openStream: () => Readable;
}

/** {§methods} Streamed virtual entry download descriptor returned by `ApplicationPort.openWorkspaceEntryDownload`. */
export interface WorkspaceEntryDownload {
    readonly target: string;
    readonly channel: string;
    readonly mimetype: string;
    readonly binary: boolean;
    readonly sizeBytes: number;
    readonly revision: string;
    readonly openStream: () => Readable;
}

/** {§workspace-files} Outbound frame sink for a connected live collaborative file room peer. */
export interface WorkspaceFileLivePeer {
    sendBinary(frame: Uint8Array): void;
    sendText(frame: string): void;
    close(code: number, reason: string): void;
}

/** {§workspace-files} Transport-neutral live collaborative session over an ephemeral UTF-8 workspace file room. */
export interface WorkspaceFileLiveSession {
    readonly epoch: string;
    readonly path: string;
    readonly mimetype: string;
    readonly revision: WorkspaceFileRevision;
    readonly actor: string | null;
    receiveBinary(frame: Uint8Array): void;
    receiveText(frame: string): void;
    close(): Promise<void>;
}

/** {§share} Supported archive formats for authenticated HTTP `GET /share` exports. */
export type ShareExportFormat = "sqlite" | "digest-tar" | "atif";

/** {§share} Streamed export descriptor returned by `ApplicationPort.openShareExport`. */
export interface ShareExportDownload {
    readonly format: ShareExportFormat;
    readonly filename: string;
    readonly contentType: string;
    readonly sizeBytes: number;
    readonly openStream: () => Readable;
    readonly close: () => Promise<void>;
}

/** {§application-session-observation} The transport-neutral application contract consumed by exterior adapters. */
export interface ApplicationPort extends HttpHost {
    readonly serviceVersion?: string;
    readonly credentials: CredentialAuthority;
    readonly workloadIdentity?: WorkloadIdentityAuthority;
    /** {§operator-config-workspace-settings} Operator-enforced daemon confinement policy. */
    daemonPolicy?(args?: { readonly scopes?: readonly string[] }): ApplicationDaemonPolicy;
    /** {§module-contract} User-facing HTTP entry surfaces mounted by active daemon modules. */
    listHttpSurfaces?(): readonly HttpModuleSurface[];
    /** {§application-session-observation} Read-only daemon quiescence and next-wake projection across all activity planes. */
    quiescence?(): Promise<ServiceQuiescence>;
    /** {§service-quiescence} Record non-probe client activity so `idleSince` resets and concurrent idle hibernation aborts. */
    noteActivity?(): void;
    /** {§storage-quota} Physical and logical daemon storage footprint, quota state, and largest consumers. */
    storageStatus?(args?: { readonly workspaceId?: number; readonly refresh?: boolean; readonly readOnly?: boolean }): Promise<ServiceStorageStatus>;
    /** {§storage-quota} Run retention retirement, unreferenced content GC, incremental vacuum, and WAL truncation. */
    reclaimStorage?(): Promise<ServiceStorageReclaimResult>;
    /** {§provider-request-accounting} {§application-session-observation} Daemon or workspace token usage, spend, daily window series, and per-route model breakdown. */
    usageStatus?(args?: { readonly workspaceId?: number; readonly days?: number; readonly timeZone?: string }): Promise<ServiceUsageStatus>;
    registerSessionOwner(workspaceId: number, owner: SessionOwner): Promise<void>;
    claimSessionOwner(args: {
        readonly workspaceId: number;
        readonly sessionId: number;
        readonly owner: string;
        readonly posture?: { readonly interactive: boolean; readonly tools: readonly string[] };
    }): Promise<SessionOwner>;
    readSessionOwner?(args: { readonly workspaceId: number; readonly sessionId: number }): Promise<SessionOwner>;
    acquireSessionControl?(args: {
        readonly workspaceId: number;
        readonly sessionId: number;
        readonly controllerId: string;
        readonly owner: string;
        readonly interactive: boolean;
        readonly tools: readonly string[];
    }): Promise<SessionOwner>;
    releaseSessionControl?(args: {
        readonly controllerId: string;
        readonly workspaceId?: number;
        readonly sessionId?: number;
    }): Promise<void>;
    configurationNotices(workspaceId?: number): readonly Notice[];
    listClientDisplayCapabilities(): Promise<ClientDisplayCapabilities>;
    listModuleActions(): ApplicationActionDescriptor[];
    invokeModuleAction(
        name: string,
        params: Readonly<Record<string, unknown>>,
        context: ApplicationActionContext,
    ): Promise<unknown>;
    subscribeToEvents(handler: ApplicationEventHandler, filter?: NotificationFilter): () => void;
    emitNotification?<E extends DaemonNotificationEvent>(
        workspaceId: number | null,
        event: E,
        data: DaemonNotificationPayloadMap[E],
    ): void;
    subscribeToRuntimeStream?(handler: ApplicationRuntimeStreamHandler): () => void;
    readonly notificationEpoch?: string;
    readonly notificationLatestId?: number;
    replayNotifications?(args: {
        readonly lastEventId: string;
        readonly filter?: NotificationFilter;
    }): NotificationReplayResult;
    pendingProposals(workspaceId: number): Promise<ProposalProjection[]>;
    resolveProposal(logEntryId: number, resolution: ProposalResolution, owner: ApplicationOwnerIdentity): Promise<void>;
    pendingClientInteractions(workspaceId: number): Promise<ClientInteractionProjection[]>;
    resolveClientInteraction(
        interactionId: number,
        resolution: ClientInteractionResolution,
        respondent: ApplicationOwnerIdentity,
        message?: { readonly body: string; readonly source: string; readonly envelope: Readonly<Record<string, unknown>> },
    ): Promise<void>;
    readMessages(args: { readonly workspaceId: number; readonly sessionId: number; readonly loopId?: number }): Promise<ApplicationMessage[]>;
    /** {§methods} The accepted messages the session has not yet observed at a turn boundary, in acceptance order, each with the lifecycle of the loop holding it. */
    readInbox(args: { readonly workspaceId: number; readonly sessionId: number }): Promise<ApplicationInboxMessage[]>;
    /** {§methods} The accepted messages the session has not yet completed, in acceptance order, each with the lifecycle of the loop holding it. */
    readOpenMessages(args: { readonly workspaceId: number; readonly sessionId: number }): Promise<ApplicationInboxMessage[]>;
    /** {§methods} The streams the session holds open, in opening order, each with its channels' states. */
    readStreams(args: { readonly workspaceId: number; readonly sessionId: number }): Promise<ApplicationStream[]>;
    /** {§methods} A client message's address is its idempotency key: `new` when nothing is accepted there,
     *  `accepted` when the same body is; another body under an accepted address is refused, 422 `message-address-reused`. */
    messageAdmission(args: { readonly workspaceId: number; readonly address: string; readonly body: string }): Promise<"new" | "accepted">;
    ensureRuntimeSession(workspaceId: number): Promise<number>;
    runLoop(args: {
        readonly workspaceId: number;
        readonly sessionId: number;
        readonly loopId?: number;
        readonly prompt: string;
        readonly kind?: "message" | "event";
        readonly source?: string;
        readonly actor?: ExteriorActorProfile;
        readonly messageAddress?: string;
        readonly attachments?: readonly MessageResource[];
        readonly envelope?: Readonly<Record<string, unknown>>;
        readonly maxTurns?: number;
        readonly openPaths?: string[];
        readonly selector?: string;
        readonly childSelector?: string | null;
        readonly proposalPolicy?: ProposalPolicy | null;
        readonly reply?: boolean;
        readonly wake?: boolean;
        readonly outputSchema?: JsonSchema;
        readonly traceContext?: TraceContextCarrier;
        /** {§credential-authority} Transient in-memory verified caller identity for outbound delegation. */
        readonly principal?: ApplicationCallerPrincipal;
    }): Promise<ApplicationLoopAdmission>;
    /** {§credential-authority} Read the active in-memory causal human principal driving a session (or null when unattended/unauthenticated). */
    readSessionPrincipal?(args: {
        readonly workspaceId: number;
        readonly sessionId: number;
    }): Promise<ApplicationCallerPrincipal | null> | ApplicationCallerPrincipal | null;
    cancelDrain(sessionId: number, reason?: string): boolean;
    cancelSession(args: {
        readonly workspaceId: number;
        readonly sessionId: number;
        readonly reason?: string;
    }): Promise<void>;
    // {§connection-lifecycle} — a person's client operation: one loop in the workspace's runtime session,
    // attributed to `actor`, its `log:///` addresses read in `contextSessionId`'s log
    // ({§connection-lifecycle}); `onLoop` hears that loop before any statement runs.
    dispatchClientAction(args: {
        readonly workspaceId: number;
        readonly actor: string;
        readonly contextSessionId?: number;
        readonly capabilityScope?: readonly string[] | null;
        readonly statements: PlurnkStatement[];
        readonly onLoop?: (loop: { readonly sessionId: number; readonly loopId: number }) => void;
    }): Promise<OperationResult[]>;
    // {§connection-lifecycle} — cancel exactly one client operation: its dispatch while it runs and every execution its
    // rows started that still runs; false when nothing of it was running.
    cancelLoop(args: { readonly workspaceId: number; readonly loopId: number; readonly reason?: string }): Promise<boolean>;
    // {§expression-boundaries} — the workspace's available names also permit slotless invocation.
    executorTags(workspaceId: number): readonly string[];
    readLog(args: ApplicationLogReadFilter & {
        readonly workspaceId: number;
        readonly sessionId: number;
    }): Promise<LogEntryWire[]>;
    /** {§acp-status-descendants} Each alias is the route a session seeded from it gets, its configured effort included. */
    listProviders(): { readonly aliases: Array<ApplicationProviderAlias> };
    listProviders(args?: {
        readonly workspaceId?: number;
    }): { readonly aliases: Array<ApplicationProviderAlias> } | Promise<{ readonly aliases: Array<ApplicationProviderAlias> }>;
    listModels(query: ModelCatalogQuery): ModelCatalogPage;
    listModels(
        query: ModelCatalogQuery,
        args?: { readonly workspaceId?: number },
    ): ModelCatalogPage | Promise<ModelCatalogPage>;
    listModelProviders?(args?: { readonly workspaceId?: number }): Promise<ModelProvidersResult>;
    /** {§startup-admission} Explicitly refresh the Models.dev catalog cache when `PLURNK_SERVICE_UPDATEABLE=1`. */
    updateService?(): Promise<ApplicationServiceUpdateResult>;
    createWorkspace(args: {
        readonly name?: string;
        readonly projectRoot?: string | null;
        readonly config?: Readonly<Record<string, string | { readonly value: string; readonly secret?: boolean }>>;
        readonly client?: string;
    }): Promise<ClientEnvelope>;
    /** {§methods-workspace-create} Read-only selection; folder defaults are derived by the daemon. */
    attachWorkspace(args:
        | { readonly workspaceId: number; readonly name?: never; readonly projectRoot?: never }
        | { readonly name: string; readonly workspaceId?: never; readonly projectRoot?: never }
        | { readonly projectRoot: string; readonly workspaceId?: never; readonly name?: never }
    ): Promise<ClientEnvelope>;
    /** {§session-external-reference} Opaque, adapter-namespaced identity; reading never allocates. */
    readSessionReference(args: { readonly namespace: string; readonly reference: string }): Promise<{ readonly workspaceId: number; readonly sessionId: number } | null>;
    /** {§session-external-reference} Atomically allocate a folderless workspace and model session when absent. */
    ensureSessionReference(args: {
        readonly namespace: string;
        readonly reference: string;
        readonly capabilityScope?: readonly string[] | null;
    }): Promise<{ readonly workspaceId: number; readonly sessionId: number }>;
    /** {§session-external-reference} Bind `(namespace, reference)` to an existing model session idempotently (`409` if already bound elsewhere). */
    bindSessionReference?(args: { readonly workspaceId: number; readonly sessionId: number; readonly namespace: string; readonly reference: string }): Promise<{ readonly workspaceId: number; readonly sessionId: number }>;
    /** {§session-external-reference} Remove an explicit `(namespace, reference)` binding without deleting the session. */
    unbindSessionReference?(args: { readonly namespace: string; readonly reference: string }): Promise<boolean>;
    /** {§session-external-reference} Inspect the adapter's retained references to this session. */
    listSessionReferences(args: { readonly workspaceId: number; readonly sessionId: number; readonly namespace: string }): Promise<string[]>;
    /** {§machine-processes} Omitted `archived` lists every workspace; true only archived ones, false only unarchived ones. */
    listWorkspaces(query?: { readonly archived?: boolean; readonly scopes?: readonly string[] }): Promise<Array<{
        readonly id: number;
        readonly name: string;
        readonly projectRoot: string | null;
        /** {§execution-output-identity} */
        readonly projectLabel: string | null;
        readonly createdAt: string;
        /** {§machine-processes} When the workspace was archived, or null while it is unarchived. */
        readonly archivedAt: string | null;
        readonly capabilities?: readonly GrantedWorkspaceCapability[];
    }>>;
    listSessions(
        workspaceId: number,
        query?: ApplicationSessionQuery,
    ): Promise<ApplicationSessionProjection[]>;
    readSession(args: {
        readonly workspaceId: number;
        readonly identity: ApplicationSessionIdentity;
    }): Promise<ApplicationSessionProjection | null>;
    listSessionLoops(args: {
        readonly workspaceId: number;
        readonly sessionId: number;
    }): Promise<ApplicationLoopProjection[]>;
    // {§methods-workspace-create} — the places of the daemon, of one workspace, or of one session, with what waits there.
    readSessionOverview(args: {
        readonly workspaceId?: number;
        readonly sessionId?: number;
        readonly limit: number;
        readonly excerptChars: number;
    }): Promise<ApplicationSessionOverview>;
    // {§methods-workspace-create} — the spend of the session and its descendants since it began.
    sessionAccounting(args: {
        readonly workspaceId: number;
        readonly sessionId: number;
    }): Promise<ProviderAccounting>;
    // {§methods-workspace-create} — the client gauge the session's latest packet reported.
    sessionGauge(args: {
        readonly workspaceId: number;
        readonly sessionId: number;
    }): Promise<ApplicationGauge>;
    // {§methods-workspace-create} — an omitted sessionId lists every model session's client-addressed seeds.
    listPrompts(workspaceId: number, limit?: number, sessionId?: number): Promise<string[]>;
    // {§share} — the workspace's share, from a consistent copy of the daemon's database, into an absolute folder or export path.
    shareWorkspace(args: {
        readonly workspaceId: number;
        readonly folder: string;
        readonly format?: ShareExportFormat;
        readonly defaultFolder?: boolean;
    }): Promise<{ readonly folder: string }>;
    renameWorkspace(workspaceId: number, name: string): Promise<{ readonly id: number; readonly name: string }>;
    /** {§methods-workspace-create} Archive or unarchive a workspace; an archive is refused while it holds live work. */
    setWorkspaceArchived(args: { readonly workspaceId: number; readonly archived: boolean }): Promise<ApplicationWorkspaceArchiving>;
    /** {§methods-workspace-create} {§storage-quota} Permanently delete a quiescent workspace, its database rows, its module state, and (when permitted) its managed files. */
    deleteWorkspace?(args: { readonly workspaceId: number; readonly deleteFiles?: boolean }): Promise<ApplicationWorkspaceDeletion>;
    /** {§methods-workspace-create} Archive or unarchive a session with every session beneath it; an archive is refused while they hold live work. */
    setSessionArchived(args: { readonly workspaceId: number; readonly sessionId: number; readonly archived: boolean }): Promise<ApplicationSessionArchiving>;
    /** {§methods-workspace-create} Permanently delete a session and its descendant subtree; refused while they hold live work. */
    deleteSession(args: { readonly workspaceId: number; readonly sessionId: number }): Promise<ApplicationSessionDeletion>;
    /** {§methods-workspace-create} Store a normalized human-readable title on a session. */
    setSessionTitle(args: { readonly workspaceId: number; readonly sessionId: number; readonly title: string }): Promise<ApplicationSessionTitling>;
    /** {§methods-workspace-create} Cancel a single live stream subscription owned by a session without cancelling the whole session. */
    cancelStream(args: {
        readonly workspaceId: number;
        readonly sessionId: number;
        readonly entryId?: number;
        readonly target?: string;
        readonly coordinate?: string;
    }): Promise<boolean>;
    // {§log-wire-format} — rewind `sessionId`'s conversation history and, when rooted, settled file
    // mutations after `cursorId` (`before:<loop>/<turn>/<item>` or `after:<loop>/<turn>/<item>`),
    // stopping post-cursor streams and child sessions and reversing file mutations latest-first as
    // client operations of `actor` ({§connection-lifecycle}).
    rewindSession(args: {
        readonly workspaceId: number;
        readonly sessionId: number;
        readonly actor: string;
        readonly cursorId: string;
    }): Promise<RewindReport>;
    /** {§methods-workspace-create} Activate a cold workspace's Functionality without a turn; resolves when it is active. */
    activateWorkspace(args: { readonly workspaceId: number }): Promise<void>;
    /** {§module-workspace-residency} Whether a workspace's Functionality is currently warm in memory. */
    isWorkspaceResident?(workspaceId: number): boolean;
    workspacePreparationStatus(workspaceId: number): readonly FunctionalityPreparationActivity[];
    workspaceDerivationStatus(workspaceId: number): {
        readonly phase: "preparing" | "indexing" | "complete" | "failed";
        readonly completed: number;
        readonly total: number;
        readonly percent: number;
        readonly message: string;
        // {§operation-results}: the producer's level rides unchanged — `warn` when a completed pass carries failed members.
        readonly level: "info" | "warn" | "error";
    } | null;
    readEntry(args: {
        readonly workspaceId: number;
        readonly sessionId?: number;
        readonly target: string;
        readonly channel?: string;
        readonly offset?: number;
    }): Promise<EntryReadResult>;
    // {§methods} — the channel `target` selects, its fragment's or else its scheme's default, complete.
    readEntryChannel(args: {
        readonly workspaceId: number;
        readonly sessionId: number;
        readonly target: string;
    }): Promise<EntryReadResult>;
    /** {§methods} Write or append a client-writable virtual Extended Storage entry (`session://` or `workspace:///`). */
    writeEntry?(args: {
        readonly workspaceId: number;
        readonly sessionId?: number;
        readonly actor?: string;
        readonly target: string;
        readonly content?: string;
        readonly bytes?: Uint8Array;
        readonly mimetype?: string;
        readonly encoding?: "utf8" | "base64";
        readonly mode?: "replace" | "append";
        readonly expectedRevision?: string;
        readonly createOnly?: boolean;
    }): Promise<ClientEntryWriteResult>;
    /** {§methods} Delete a client-writable virtual Extended Storage entry or named channel (`session://` or `workspace:///`). */
    deleteEntry?(args: {
        readonly workspaceId: number;
        readonly sessionId?: number;
        readonly actor?: string;
        readonly target: string;
        readonly channel?: string;
        readonly expectedRevision?: string;
    }): Promise<ClientEntryDeleteResult>;
    /** {§methods} Open a binary or UTF-8 streamed virtual entry download with SHA-256 `revision` without requiring a `sessionId`. */
    openWorkspaceEntryDownload?(args: {
        readonly workspaceId: number;
        readonly sessionId?: number;
        readonly target: string;
        readonly channel?: string;
    }): Promise<WorkspaceEntryDownload>;
    /** {§methods} Discover virtual entries across non-file URI schemes (`session://`, `workspace:///`, `plurnk:///`, `skill://`, `mcp:///`, `log:///`, `exec:///`, `ops://`). */
    findEntries?(args: {
        readonly workspaceId: number;
        readonly sessionId?: number;
        readonly path: string;
        readonly pattern?: string;
        readonly limit?: number;
    }): Promise<ClientEntryFindResult>;
    /** {§mcp-http-server} {§skills-module} Enumerate active workspace `skill://` trees and their relative file paths. */
    readSkillTrees?(args: {
        readonly workspaceId: number;
    }): Promise<
        ReadonlyArray<{
            readonly alias: string;
            readonly paths: readonly string[];
        }>
    >;
    /** {§mcp-http-server} {§skills-module} Read raw bytes of a file inside an active workspace `skill://` tree. */
    readSkillFileBytes?(args: {
        readonly workspaceId: number;
        readonly alias: string;
        readonly path: string;
    }): Promise<Uint8Array | null>;
    /** {§stream} {§methods} Idempotently append or replace content on an external producer passive stream under `<scheme>://` without waking sessions or resetting daemon quiescence. */
    appendPassiveStream?(args: {
        readonly workspaceId: number;
        readonly sessionId?: number;
        readonly target: string;
        readonly content: string;
        readonly mode?: "append" | "replace";
        readonly mimetype?: string;
    }): Promise<PassiveStreamResult>;
    /** {§stream} {§methods} Close an external producer passive stream under `<scheme>://` while retaining its stored segments for reading. */
    closePassiveStream?(args: {
        readonly workspaceId: number;
        readonly target: string;
    }): Promise<PassiveStreamResult>;
    forkSession(args: {
        readonly workspaceId: number;
        readonly sessionId: number;
        readonly fromSessionId?: number;
        readonly cursorId?: string | null;
        readonly name?: string;
        readonly capabilityScope?: readonly string[] | null;
    }): Promise<{
        readonly sessionId: number;
        readonly sessionName: string | null;
        readonly parentSessionId: number;
        readonly sourceSessionId?: number;
    }>;
    createSession(args: ApplicationSessionCreation): Promise<{ readonly sessionId: number; readonly sessionName: string }>;
    readSessionModel(args: {
        readonly workspaceId: number;
        readonly sessionId: number;
    }): Promise<{ readonly model: ModelRoute | null; readonly childModel: ModelRoute | null }>;
    setSessionModel(args: {
        readonly workspaceId: number;
        readonly sessionId: number;
        readonly selector: string;
        /** An effort chosen with the model; the daemon validates and persists the pair as one. */
        readonly effort?: unknown;
    }): Promise<ModelRoute>;
    setSessionChildModel(args: {
        readonly workspaceId: number;
        readonly sessionId: number;
        readonly selector: string | null;
    }): Promise<ModelRoute | null>;
    readSessionEffort(args: {
        readonly workspaceId: number;
        readonly sessionId: number;
    }): Promise<{
        readonly effort: Effort | null;
        // {§session-model-selection} — `explicit` only after setSessionEffort.
        readonly source: "default" | "explicit";
        readonly supportedEfforts: readonly Effort[];
    }>;
    setSessionEffort(args: {
        readonly workspaceId: number;
        readonly sessionId: number;
        readonly effort: unknown;
    }): Promise<{
        readonly effort: Effort;
        readonly source: "explicit";
        readonly supportedEfforts: readonly Effort[];
    }>;
    readWorkspaceProposalPolicy(args: {
        readonly workspaceId: number;
    }): Promise<{
        readonly policy: ProposalPolicy | null;
        readonly effective: ProposalPolicy;
    }>;
    setWorkspaceProposalPolicy(args: {
        readonly workspaceId: number;
        readonly policy: ProposalPolicy | null;
    }): Promise<{
        readonly policy: ProposalPolicy | null;
        readonly effective: ProposalPolicy;
    }>;
    readSessionProposalPolicy(args: {
        readonly workspaceId: number;
        readonly sessionId: number;
    }): Promise<{
        readonly policy: ProposalPolicy | null;
        readonly effective: ProposalPolicy;
    }>;
    setSessionProposalPolicy(args: {
        readonly workspaceId: number;
        readonly sessionId: number;
        readonly policy: ProposalPolicy | null;
    }): Promise<{
        readonly policy: ProposalPolicy | null;
        readonly effective: ProposalPolicy;
    }>;
    listPersonas?(args: { readonly workspaceId: number }): Promise<readonly ApplicationPersonaProjection[]>;
    setSessionPersona?(args: {
        readonly workspaceId: number;
        readonly sessionId: number;
        readonly persona: string | null;
    }): Promise<{ readonly persona: string | null }>;
    /** {§session-capability-scope} Monotonically attenuate a session's workspace capability ceiling. */
    attenuateSessionCapabilityScope?(args: {
        readonly workspaceId: number;
        readonly sessionId: number;
        readonly capabilityScope: readonly string[] | null;
    }): Promise<{ readonly capabilityScope: readonly string[] | null }>;
    /** {§application-session-observation} Read a session's workspace vs. causal-actor visibility. */
    readSessionVisibility?(args: {
        readonly workspaceId: number;
        readonly sessionId: number;
    }): Promise<{ readonly visibility: SessionVisibility }>;
    /** {§application-session-observation} Update a session's workspace vs. causal-actor visibility. */
    setSessionVisibility?(args: {
        readonly workspaceId: number;
        readonly sessionId: number;
        readonly visibility: SessionVisibility;
    }): Promise<{ readonly visibility: SessionVisibility }>;
    /** {§application-session-observation} Read verified causal exterior actors participating in a session (or specific loop). */
    readSessionCausalActors?(args: {
        readonly workspaceId: number;
        readonly sessionId: number;
        readonly loopId?: number;
    }): Promise<readonly ExteriorActorProfile[]>;
    /** {§workspace-files} Paginated projection of workspace member project files (file:/// only). */
    listWorkspaceFiles?(args: {
        readonly workspaceId: number;
        readonly prefix?: string;
        readonly query?: string;
        readonly offset?: number;
        readonly limit?: number;
        readonly isFullWorkspaceAuthority?: boolean;
    }): Promise<WorkspaceFilesListResult>;
    /** {§workspace-files} UTF-8 collaborative read of one workspace member file. */
    readWorkspaceFile?(args: {
        readonly workspaceId: number;
        readonly path: string;
        readonly isFullWorkspaceAuthority?: boolean;
    }): Promise<WorkspaceFileReadResult>;
    /** {§workspace-files} Atomic optimistic-concurrency text write or directory create in a workspace project root. */
    writeWorkspaceFile?(args: WriteWorkspaceFileArgs): Promise<WorkspaceFileWriteResult>;
    /** {§workspace-files} Move or rename a writable workspace member project file. */
    moveWorkspaceFile?(args: {
        readonly workspaceId: number;
        readonly from: string;
        readonly to: string;
        readonly expectedRevision?: WorkspaceFileRevision;
        readonly actor?: string;
        readonly isFullWorkspaceAuthority?: boolean;
    }): Promise<WorkspaceFileMoveResult>;
    /** {§workspace-files} Permanently delete a writable workspace member project file (exempt from 507 write gate). */
    deleteWorkspaceFile?(args: {
        readonly workspaceId: number;
        readonly path: string;
        readonly expectedRevision?: WorkspaceFileRevision;
        readonly actor?: string;
        readonly isFullWorkspaceAuthority?: boolean;
    }): Promise<WorkspaceFileDeleteResult>;
    /** {§workspace-files} Open a streaming binary download of one workspace member file without session binding. */
    openWorkspaceFileDownload?(args: {
        readonly workspaceId: number;
        readonly path: string;
    }): Promise<WorkspaceFileDownload>;
    /** {§workspace-files} Stream a binary or text upload directly to a workspace project file with quota and revision checks. */
    uploadWorkspaceFile?(args: UploadWorkspaceFileArgs): Promise<WorkspaceFileWriteResult>;
    /** {§workspace-files} Attach a write-capable peer to an ephemeral UTF-8 Yjs collaborative file room. */
    openWorkspaceFileLiveSession?(args: {
        readonly workspaceId: number;
        readonly path: string;
        readonly actor?: string;
        readonly authenticated?: boolean;
        readonly isFullWorkspaceAuthority?: boolean;
        readonly peer: WorkspaceFileLivePeer;
    }): Promise<WorkspaceFileLiveSession>;
    /** {§share} Prepare a consistent WAL-safe whole-database, workspace, or ATIF trajectory export for streaming download. */
    openShareExport?(args: {
        readonly format: ShareExportFormat;
        readonly workspaceId?: number;
        readonly workspaceName?: string;
        readonly session?: string;
        readonly signal?: AbortSignal;
    }): Promise<ShareExportDownload>;
}

export interface UploadWorkspaceFileArgs {
    readonly workspaceId: number;
    readonly path: string;
    readonly stream: AsyncIterable<Uint8Array>;
    readonly expectedHash?: string;
    readonly createOnly?: boolean;
    readonly signal?: AbortSignal;
    readonly actor?: string;
    readonly isFullWorkspaceAuthority?: boolean;
}

export {
    createUnixSocketFetch,
    parseUnixSocketUrl,
    type ParsedUnixSocketUrl,
} from "./UnixSocketFetch.ts";
export {
    extractTarGzStream,
    packTarGzDirectory,
} from "./TarArchive.ts";
