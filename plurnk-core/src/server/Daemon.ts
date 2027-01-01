// Top-level daemon orchestrator. Owns the DB connection, engine, registries,
// the transport-free module seam ({§rpc}).

import type {
    ApplicationDaemonPolicy,
    ApplicationEventHandler,
    ApplicationGauge,
    ApplicationInboxMessage,
    ApplicationLoopProjection,
    ApplicationMessage,
    ApplicationOwnerIdentity,
    ApplicationPersonaProjection,
    ApplicationProviderAlias,
    ApplicationRuntimeStreamHandler,
    ApplicationServiceUpdateResult,
    ApplicationSessionCreation,
    ApplicationSessionIdentity,
    ApplicationSessionOverview,
    ApplicationSessionProjection,
    ApplicationSessionQuery,
    ApplicationWorkspaceArchiving,
    ClientEntryChannel,
    ClientEnvelope,
    ClientInteractionProjection,
    ClientInteractionResolution,
    DaemonNotificationPayloadMap,
    Effort,
    ExteriorActorProfile,
    FunctionalityFamilyHandle,
    FunctionalityPreparationActivity,
    ModelCatalogPage,
    ModelCatalogQuery,
    ModelRoute,
    Notice,
    NotificationFilter,
    NotificationReplayResult,
    PlurnkStatement,
    ProposalPolicy,
    ProposalProjection,
    ProposalResolution,
    ServiceQuiescence,
    SessionOwner,
    SessionVisibility,
    WorkspaceFileWriteResult,
} from "@plurnk/plurnk-contracts";
import type {
    ApplicationPort,
    HttpRouteHandler,
    HttpUpgradeHandler,
    ShareExportDownload,
    ShareExportFormat,
    UploadWorkspaceFileArgs,
    WriteWorkspaceFileArgs,
} from "@plurnk/plurnk-contracts/port";
import type { RuntimeRegistration } from "@plurnk/plurnk-execs";
import type { Mimetypes } from "@plurnk/plurnk-mimetypes/runtime";
import type {
    ClientToolCallInput,
    DaemonModule,
    HttpModuleSurface,
    ModuleActionContext,
    ModuleActionDescriptor,
    ModuleActionRegistration,
    ProviderMetadataContext,
    ProviderMetadataContributor,
    WorkspacePaths,
} from "@plurnk/plurnk-modules";
import {
    type Provider,
    type ProviderAccounting,
} from "@plurnk/plurnk-providers";
import type { ResourceTreeSource, SchemeHandler } from "@plurnk/plurnk-schemes";
import { SERVICE_VERSION } from "../build-info.ts";
import type { StreamEventPayload } from "../schemes/ChannelWrite.ts";
import type Engine from "../loop/Engine.ts";
import type { WorkspaceDerivationStatus } from "../loop/Engine.ts";
import type HostPaths from "../config/HostPaths.ts";
import MessageResources from "../schemes/MessageResources.ts";
import ProviderInstantiate from "../loop/ProviderInstantiate.ts";
import type { ReasoningEventPayload } from "../loop/ReasoningEvent.ts";
import type SchemeRegistry from "../schemes/SchemeRegistry.ts";
import ServiceUpdater from "./ServiceUpdater.ts";
import type StopDeadline from "../loop/StopDeadline.ts";
import Exec from "../schemes/Exec.ts";
import ResourceTreeScheme from "../schemes/ResourceTreeScheme.ts";
import ClientInput from "./client-input.ts";
import type ClientOperations from "./ClientOperations.ts";
import type ClientReads from "./ClientReads.ts";
import type ConfigurationDiagnostics from "./ConfigurationDiagnostics.ts";
import Credentials from "./Credentials.ts";
import WorkloadIdentity from "./WorkloadIdentity.ts";
import { bootstrapDaemonSubsystems, type DaemonContext, type DaemonOptions, type DaemonRuntimeState, type DaemonSubsystems } from "./DaemonBootstrap.ts";
import {
    createDaemonSession,
    deleteDaemonSession,
    forkDaemonSession,
    readDaemonActiveOpenExteriorActors,
    readDaemonSessionCausalActors,
    readDaemonSessionPrincipal,
    readDaemonSkillFileBytes,
    readDaemonSkillTrees,
    reloadDaemonEnvironmentNow,
    rewindDaemonSession,
    runDaemonDrainLoop,
    runDaemonLoop,
    setDaemonSessionArchived,
    setDaemonSessionTitle,
} from "./DaemonSessionRuntime.ts";
import {
    daemonReclaimStorage,
    daemonStorageStatus,
    daemonUsageStatus,
    deleteDaemonWorkspace,
    deleteDaemonWorkspaceFile,
    execListClientDisplayCapabilities,
    listDaemonModelProviders,
    listDaemonPersonas,
    listDaemonWorkspaceFiles,
    listDaemonWorkspaces,
    moveDaemonWorkspaceFile,
    openDaemonWorkspaceFileDownload,
    openDaemonWorkspaceFileLiveSession,
    readDaemonWorkspaceFile,
    refreshDaemonResidentSessionSelections,
    setDaemonSessionPersona,
    uploadDaemonWorkspaceFile,
    writeDaemonWorkspaceFile,
} from "./DaemonWorkspaceOps.ts";
import {
    announceDaemonHibernating,
    execClearWorkspaceModuleEntries,
    collectDaemonProviderMetadata,
    daemonConfigurationNotices,
    daemonOperatorEnvironment,
    daemonQuiescence,
    daemonServicePaths,
    daemonServiceStateDirectory,
    daemonWorkspacePaths,
    daemonWorkspaceStateDirectory,
    execDeleteWorkspaceModuleEntry,
    invokeDaemonModuleAction,
    execListWorkspaceModuleEntries,
    lowerDaemonClientCalls,
    noteDaemonActivity,
    readDaemonProvidedSkills,
    readDaemonServiceEnvironment,
    execReadServiceModuleState,
    readDaemonSessionEnvironment,
    readDaemonWorkspaceConfigKey,
    readDaemonWorkspaceEnvironment,
    execReadWorkspaceModuleEntry,
    readDaemonWorkspaceModuleState,
    registerDaemonFunctionalityAdapter,
    registerDaemonModule,
    registerDaemonPersonaReader,
    registerDaemonProviderMetadataContributor,
    registerDaemonWorkspaceCapabilityProvider,
    execReplaceServiceModuleState,
    replaceDaemonWorkspaceCapabilities,
    startDaemon,
    execStopDaemon,
    execWriteWorkspaceModuleEntry,
    execWriteWorkspaceModuleState,
} from "./DaemonModuleSeam.ts";
import {
    readPendingClientInteractions,
    readPendingProposals,
    readSessionPolicy,
    readWorkspacePolicy,
    resolvePendingClientInteraction,
    resolvePendingProposal,
    setSessionPolicy,
    setWorkspacePolicy,
    type DaemonProposalPolicyResult,
} from "./DaemonProposalPolicies.ts";
import type {
    listDaemonClientDisplayCapabilities} from "./DaemonQuiescenceAndPolicy.ts";
import {
    captureReloadableConfiguration,
    computeDaemonPolicy,
    idleExitSeconds,
    idleScheduleHorizonSeconds,
    idleScheduleMode,
    passiveIdleExitSeconds,
    validateDaemonConfiguration,
    validateIdleConfiguration,
    validateWorkspaceConfiguration,
} from "./DaemonQuiescenceAndPolicy.ts";
import {
    type deleteDaemonWorkspaceModuleEntry,
    type listDaemonWorkspaceModuleEntries,
    type readDaemonWorkspaceModuleEntry,
    type writeDaemonWorkspaceModuleEntry,
    announceSessionPolicy,
    type SessionPolicyAnnounceOverride,
    emitCommittedLogEntry,
    normalizeRuntimeRegistration,
    openDaemonShareExport,
    shareDaemonWorkspace
} from "./DaemonSeamHelpers.ts";
import type DrainSupervisor from "./DrainSupervisor.ts";
import type { DrainInjectionArgs, DrainInjectionResult } from "./DrainSupervisor.ts";
import type {
    HostFunctionalityAdapter,
    HostSetupSeam,
    WorkspaceCapabilityProvider,
} from "./ModuleHost.ts";
import NotificationHub, { type NotifyTarget } from "./NotificationHub.ts";
import { type EffortSource } from "./SessionModels.ts";
import {
    evaluatePrincipalFromCredentials,
    reflectDaemonPolicyForPrincipal,
} from "./PrincipalAuthorization.ts";

export type { NotifyTarget };
export type ChannelRow = { name: string } & ClientEntryChannel;
type DrainCallbacks = ConstructorParameters<typeof DrainSupervisor>[0];
type DrainRunLoopArgs = Parameters<DrainCallbacks["runLoop"]>[0];
type DrainRunLoopResult = Awaited<ReturnType<DrainCallbacks["runLoop"]>>;

export default class Daemon implements ApplicationPort, HostSetupSeam {
    static idleExitSeconds(): number {
        return idleExitSeconds();
    }

    static passiveIdleExitSeconds(): number {
        return passiveIdleExitSeconds();
    }

    static idleScheduleMode(): "hold" | "delegate" {
        return idleScheduleMode();
    }

    static idleScheduleHorizonSeconds(): number {
        return idleScheduleHorizonSeconds();
    }

    static validateIdleConfiguration(): void {
        validateIdleConfiguration();
    }

    static validateConfiguration(): void {
        validateDaemonConfiguration();
    }

    static validateWorkspaceConfiguration(): void {
        validateWorkspaceConfiguration();
    }

    static captureReloadableConfiguration(configuration: ConfigurationDiagnostics, hostPaths: HostPaths): void {
        captureReloadableConfiguration(configuration, hostPaths);
    }

    readonly serviceVersion = SERVICE_VERSION;
    readonly credentials: Credentials; // {§credential-authority} {§methods}
    readonly workloadIdentity: WorkloadIdentity; // {§workload-identity}
    readonly #sub: DaemonSubsystems;
    readonly #state: DaemonRuntimeState;
    readonly #ctx: DaemonContext;
    readonly notificationEpoch: string;
    get notificationLatestId(): number {
        return this.#state.notifications.latestId;
    }

    constructor(options: DaemonOptions) {
        this.credentials = new Credentials();
        this.workloadIdentity = new WorkloadIdentity();
        const now = Date.now();
        this.#state = {
            started: false,
            retention: null,
            personaReader: null,
            skillTreeSource: null,
            providerMetadataContributors: [],
            notifications: new NotificationHub(),
            workspaceEnvGenerations: new Map(),
            sessionPrincipals: new Map(),
            sessionCausalActors: new Map(),
            lastActivityMs: now,
            idleSinceMs: now,
            activityGeneration: 0,
        };
        this.notificationEpoch = this.#state.notifications.epoch;
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- populated synchronously by bootstrapDaemonSubsystems below
        this.#sub = {} as DaemonSubsystems;
        this.#ctx = {
            daemon: this,
            sub: this.#sub,
            state: this.#state,
            syncEnvironment: (opts) => this.#syncEnvironment(opts),
            emitCommittedLogEntry: (wsId, id) => this.#emitCommittedLogEntry(wsId, id),
            runDrainLoop: (args) => this.#runDrainLoop(args),
            collectProviderMetadata: (ctx) => this.#collectProviderMetadata(ctx),
            announceSessionPolicy: (sid, ov) => this.#announceSessionPolicy(sid, ov),
            readActiveOpenExteriorActors: (wsId, sid) => this.#readActiveOpenExteriorActors(wsId, sid),
            sessionHasActiveStreams: (sid) => this.#sessionHasActiveStreams(sid),
            refreshResidentSessionSelections: (wsId) => this.#refreshResidentSessionSelections(wsId),
        };
        bootstrapDaemonSubsystems(options, this.#sub, {
            credentials: this.credentials,
            workloadIdentity: this.workloadIdentity,
            notifications: this.#state.notifications,
            workspaceEnvGenerations: this.#state.workspaceEnvGenerations,
            sessionCausalActors: this.#state.sessionCausalActors,
            syncEnvironment: (opts) => this.#syncEnvironment(opts),
            emitCommittedLogEntry: (wsId, id) => this.#emitCommittedLogEntry(wsId, id),
            runDrainLoop: (args) => this.#runDrainLoop(args),
            collectProviderMetadata: (ctx) => this.#collectProviderMetadata(ctx),
            announceSessionPolicy: (sid, ov) => this.#announceSessionPolicy(sid, ov),
            readActiveOpenExteriorActors: (wsId, sid) => this.#readActiveOpenExteriorActors(wsId, sid),
            sessionHasActiveStreams: (sid) => this.#sessionHasActiveStreams(sid),
            getPersonaReader: () => this.#state.personaReader,
            getSkillTreeSource: () => this.#state.skillTreeSource,
            getRetention: () => this.#state.retention,
            inject: (a) => this.inject(a),
            invokeModuleAction: (n, p, c) => this.invokeModuleAction(n, p, c),
            isWorkspaceResident: (wsId) => this.isWorkspaceResident(wsId),
            listSessions: (wsId, q) => this.listSessions(wsId, q),
            noteActivity: () => this.noteActivity(),
            notifyNotice: (wsId, p) => this.notifyNotice(wsId, p),
            notifyReasoningEvent: (wsId, e) => this.notifyReasoningEvent(wsId, e),
            notifyStreamEvent: (wsId, e) => this.notifyStreamEvent(wsId, e),
            readServiceModuleState: (o) => this.readServiceModuleState(o),
            readSession: (a) => this.readSession(a),
            readSessionCausalActors: (a) => this.readSessionCausalActors(a),
            readSessionOverview: (a) => this.readSessionOverview(a),
            readSkillFileBytes: (a) => this.readSkillFileBytes(a),
            readWorkspaceModuleState: (wsId, o) => this.readWorkspaceModuleState(wsId, o),
            registerModuleAction: (r) => this.registerModuleAction(r),
            registerWorkspaceCapabilityProvider: (o, p) => this.registerWorkspaceCapabilityProvider(o, p),
            reloadEnvironmentNow: (o) => this.reloadEnvironmentNow(o),
            replaceServiceModuleState: (o, st) => this.replaceServiceModuleState(o, st),
            replaceWorkspaceCapabilities: (r, o) => this.replaceWorkspaceCapabilities(r, o),
            setSessionChildModel: (a) => this.setSessionChildModel(a),
            setSessionEffort: (a) => this.setSessionEffort(a),
            setSessionModel: (a) => this.setSessionModel(a),
            setSessionPersona: (a) => this.setSessionPersona(a),
            setSessionProposalPolicy: (a) => this.setSessionProposalPolicy(a),
            setSessionVisibility: (a) => this.setSessionVisibility(a),
        });
    }

    #emitCommittedLogEntry(workspaceId: number, logEntryId: number): Promise<void> {
        return emitCommittedLogEntry(this.#sub.db, this.#state.notifications, workspaceId, logEntryId);
    }

    #syncEnvironment(options?: { readonly force?: boolean }): { readonly generation: number } {
        const result = this.#sub.reloadEnvironment?.(options) ?? { generation: 0 };
        if (result.generation > 0) {
            ProviderInstantiate.advanceGeneration(result.generation);
            return result;
        }
        if (options?.force) {
            return { generation: ProviderInstantiate.advanceGeneration() };
        }
        return result;
    }

    reloadEnvironmentNow(options?: Parameters<typeof reloadDaemonEnvironmentNow>[1]): ReturnType<typeof reloadDaemonEnvironmentNow> { return reloadDaemonEnvironmentNow(this.#ctx, options); }
    #runDrainLoop(args: DrainRunLoopArgs): Promise<DrainRunLoopResult> {
        return runDaemonDrainLoop(this.#ctx, args);
    }

    subscribeToEvents(handler: ApplicationEventHandler, filter?: NotificationFilter): () => void { return this.#state.notifications.subscribeToEvents(handler, filter); }
    subscribeToRuntimeStream(handler: ApplicationRuntimeStreamHandler): () => void { return this.#state.notifications.subscribeToRuntimeStream(handler); }
    replayNotifications(args: {
        readonly lastEventId: string;
        readonly filter?: NotificationFilter;
    }): NotificationReplayResult {
        return this.#state.notifications.replay(args);
    }

    registerSessionOwner(workspaceId: number, owner: SessionOwner): Promise<void> { return this.#sub.places.registerSessionOwner(workspaceId, owner); }
    readSessionOwner(args: { readonly workspaceId: number; readonly sessionId: number }): Promise<SessionOwner> { return this.#sub.places.readSessionOwner(args); }
    claimSessionOwner(args: {
        readonly workspaceId: number;
        readonly sessionId: number;
        readonly owner: string;
        readonly posture?: { readonly interactive: boolean; readonly tools: readonly string[] };
    }): Promise<SessionOwner> {
        return this.#sub.places.claimSessionOwner(args);
    }

    acquireSessionControl(args: {
        readonly workspaceId: number;
        readonly sessionId: number;
        readonly controllerId: string;
        readonly owner: string;
        readonly interactive: boolean;
        readonly tools: readonly string[];
    }): Promise<SessionOwner> {
        return this.#sub.places.acquireSessionControl(args);
    }

    releaseSessionControl(args: {
        readonly controllerId: string;
        readonly workspaceId?: number;
        readonly sessionId?: number;
    }): Promise<void> {
        return this.#sub.places.releaseSessionControl(args);
    }

    pendingProposals(workspaceId: number): Promise<ProposalProjection[]> { return readPendingProposals(this.#sub.engine, workspaceId); }
    async resolveProposal(logEntryId: number, resolution: ProposalResolution, owner: ApplicationOwnerIdentity): Promise<void> {
        if (typeof owner?.workspaceId === "number" && Number.isSafeInteger(owner.workspaceId) && owner.workspaceId > 0) {
            await this.#sub.workspaceFileRooms.flushWorkspace(owner.workspaceId);
        }
        return resolvePendingProposal(this.#sub.db, this.#sub.engine, logEntryId, resolution, owner);
    }

    pendingClientInteractions(workspaceId: number): Promise<ClientInteractionProjection[]> { return readPendingClientInteractions(this.#sub.engine, workspaceId); }
    resolveClientInteraction(
        interactionId: number,
        resolution: ClientInteractionResolution,
        respondent: ApplicationOwnerIdentity,
        message?: { readonly body: string; readonly source: string; readonly envelope: Readonly<Record<string, unknown>> },
    ): Promise<void> {
        return resolvePendingClientInteraction(this.#sub.engine, interactionId, resolution, respondent, message);
    }

    async readMessages(args: { workspaceId: number; sessionId: number; loopId?: number }): Promise<ApplicationMessage[]> {
        await this.#sub.sessionModels.assertModelSession(args.workspaceId, args.sessionId);
        return MessageResources.read(this.#sub.db, args);
    }

    async readInbox(args: { workspaceId: number; sessionId: number }): Promise<ApplicationInboxMessage[]> {
        await this.#sub.sessionModels.assertModelSession(args.workspaceId, args.sessionId);
        return MessageResources.inbox(this.#sub.db, args);
    }

    async readOpenMessages(args: { workspaceId: number; sessionId: number }): Promise<ApplicationInboxMessage[]> {
        await this.#sub.sessionModels.assertModelSession(args.workspaceId, args.sessionId);
        return MessageResources.open(this.#sub.db, args);
    }

    async messageAdmission(args: { workspaceId: number; address: string; body: string }): Promise<"new" | "accepted"> {
        const workspaceId = ClientInput.assertId("messageAdmission", "workspaceId", args.workspaceId);
        return await MessageResources.admission(this.#sub.db, workspaceId, args.address, args.body);
    }


    #readActiveOpenExteriorActors(workspaceId: number, sessionId: number): Promise<readonly ExteriorActorProfile[]> {
        return readDaemonActiveOpenExteriorActors(this.#ctx, workspaceId, sessionId);
    }

    readSessionCausalActors(args: Parameters<typeof readDaemonSessionCausalActors>[1]): ReturnType<typeof readDaemonSessionCausalActors> { return readDaemonSessionCausalActors(this.#ctx, args); }
    runLoop(args: Parameters<typeof runDaemonLoop>[1]): ReturnType<typeof runDaemonLoop> { return runDaemonLoop(this.#ctx, args); }
    readSessionPrincipal(args: Parameters<typeof readDaemonSessionPrincipal>[1]): ReturnType<typeof readDaemonSessionPrincipal> { return readDaemonSessionPrincipal(this.#ctx, args); }
    ensureRuntimeSession(workspaceId: number): Promise<number> { return this.#sub.places.ensureRuntimeSession(workspaceId); }
    readWorkspaceProposalPolicy(args: { readonly workspaceId: number }): Promise<DaemonProposalPolicyResult> {
        this.#syncEnvironment();
        return readWorkspacePolicy(this.#sub.db, args.workspaceId);
    }

    readSessionProposalPolicy(args: {
        readonly workspaceId: number;
        readonly sessionId: number;
    }): Promise<DaemonProposalPolicyResult> {
        this.#syncEnvironment();
        return readSessionPolicy(this.#sub.db, this.#sub.sessionModels, args.workspaceId, args.sessionId);
    }

    setSessionProposalPolicy(args: {
        readonly workspaceId: number;
        readonly sessionId: number;
        readonly policy: ProposalPolicy | null;
    }): Promise<DaemonProposalPolicyResult> {
        this.#syncEnvironment();
        return setSessionPolicy({
            db: this.#sub.db,
            engine: this.#sub.engine,
            sessionModels: this.#sub.sessionModels,
            announceSessionPolicy: (sessionId) => this.#announceSessionPolicy(sessionId),
            ...args,
        });
    }

    setWorkspaceProposalPolicy(args: {
        readonly workspaceId: number;
        readonly policy: ProposalPolicy | null;
    }): Promise<DaemonProposalPolicyResult> {
        this.#syncEnvironment();
        return setWorkspacePolicy(this.#sub.db, args.workspaceId, args.policy);
    }

    // {§session-model-selection}
    readSessionModel(args: { workspaceId: number; sessionId: number }): Promise<{ model: ModelRoute | null; childModel: ModelRoute | null }> {
        this.#syncEnvironment();
        return this.#sub.sessionModels.readSessionModel(args);
    }

    setSessionModel(args: { workspaceId: number; sessionId: number; selector: string; effort?: unknown }): Promise<ModelRoute> {
        this.#syncEnvironment();
        return this.#sub.sessionModels.setSessionModel(args);
    }

    readSessionEffort(args: { workspaceId: number; sessionId: number }): Promise<{ effort: Effort | null; source: EffortSource; supportedEfforts: readonly Effort[] }> {
        this.#syncEnvironment();
        return this.#sub.sessionModels.readSessionEffort(args);
    }

    setSessionEffort(args: { workspaceId: number; sessionId: number; effort: unknown }): Promise<{ effort: Effort; source: "explicit"; supportedEfforts: readonly Effort[] }> {
        this.#syncEnvironment();
        return this.#sub.sessionModels.setSessionEffort(args);
    }

    setSessionChildModel(args: { workspaceId: number; sessionId: number; selector: string | null }): Promise<ModelRoute | null> {
        this.#syncEnvironment();
        return this.#sub.sessionModels.setSessionChildModel(args);
    }

    // {§functionality-model-projection}
    async settleFunctionality(workspaceId?: number): Promise<void> {
        await this.#sub.functionality.settle(workspaceId);
    }

    executorTags(workspaceId: number): readonly string[] { return this.#sub.engine.executorTags(workspaceId); }
    dispatchClientAction(args: {
        workspaceId: number;
        actor: string;
        contextSessionId?: number;
        capabilityScope?: readonly string[] | null;
        statements: PlurnkStatement[];
        onLoop?: (loop: { sessionId: number; loopId: number }) => void;
    }): Promise<Array<{ status: number; [key: string]: unknown }>> {
        this.#syncEnvironment();
        return this.#sub.clientOperations.dispatchClientAction(args);
    }

    cancelLoop(args: { workspaceId: number; loopId: number; reason?: string }): Promise<boolean> { return this.#sub.clientOperations.cancelLoop(args); }
    cancelStream(args: {
        readonly workspaceId: number;
        readonly sessionId: number;
        readonly entryId?: number;
        readonly target?: string;
        readonly coordinate?: string;
    }): Promise<boolean> {
        return this.#sub.clientOperations.cancelStream(args);
    }

    listProviders(): { readonly aliases: ApplicationProviderAlias[] };
    listProviders(args?: { readonly workspaceId?: number }):
        | { readonly aliases: ApplicationProviderAlias[] }
        | Promise<{ readonly aliases: ApplicationProviderAlias[] }>;
    listProviders(args?: { readonly workspaceId?: number }):
        | { readonly aliases: ApplicationProviderAlias[] }
        | Promise<{ readonly aliases: ApplicationProviderAlias[] }> {
        this.#syncEnvironment();
        return this.#sub.sessionModels.listProviders(args);
    }

    listModels(query: ModelCatalogQuery): ModelCatalogPage;
    listModels(query: ModelCatalogQuery, args?: { readonly workspaceId?: number }): ModelCatalogPage | Promise<ModelCatalogPage>;
    listModels(query: ModelCatalogQuery, args?: { readonly workspaceId?: number }): ModelCatalogPage | Promise<ModelCatalogPage> {
        this.#syncEnvironment();
        return this.#sub.sessionModels.listModels(query, args);
    }

    listModelProviders(args?: Parameters<typeof listDaemonModelProviders>[1]): ReturnType<typeof listDaemonModelProviders> { return listDaemonModelProviders(this.#ctx, args); }
    listClientDisplayCapabilities(): ReturnType<typeof listDaemonClientDisplayCapabilities> { return execListClientDisplayCapabilities(this.#ctx); }
    listWorkspaces(options?: Parameters<typeof listDaemonWorkspaces>[1]): ReturnType<typeof listDaemonWorkspaces> { return listDaemonWorkspaces(this.#ctx, options); }
    listPersonas(args: Parameters<typeof listDaemonPersonas>[1]): ReturnType<typeof listDaemonPersonas> { return listDaemonPersonas(this.#ctx, args); }
    #refreshResidentSessionSelections(workspaceId: number): Promise<void> {
        return refreshDaemonResidentSessionSelections(this.#ctx, workspaceId);
    }

    setSessionPersona(args: Parameters<typeof setDaemonSessionPersona>[1]): ReturnType<typeof setDaemonSessionPersona> { return setDaemonSessionPersona(this.#ctx, args); }
    listSessions(workspaceId: number, query: ApplicationSessionQuery = {}): Promise<ApplicationSessionProjection[]> { return this.#sub.places.listSessions(workspaceId, query); }
    readSession(args: { workspaceId: number; identity: ApplicationSessionIdentity }): Promise<ApplicationSessionProjection | null> { return this.#sub.places.readSession(args); }
    sessionAccounting(args: { workspaceId: number; sessionId: number }): Promise<ProviderAccounting> { return this.#sub.places.sessionAccounting(args); }
    sessionGauge(args: { workspaceId: number; sessionId: number }): Promise<ApplicationGauge> { return this.#sub.places.sessionGauge(args); }
    listSessionLoops(args: { workspaceId: number; sessionId: number }): Promise<ApplicationLoopProjection[]> { return this.#sub.places.listSessionLoops(args); }
    readSessionOverview(args: {
        readonly workspaceId?: number;
        readonly sessionId?: number;
        readonly limit: number;
        readonly excerptChars: number;
    }): Promise<ApplicationSessionOverview> {
        return this.#sub.places.readSessionOverview(args);
    }

    // {§share}
    shareWorkspace(args: {
        readonly workspaceId: number;
        readonly folder: string;
        readonly format?: ShareExportFormat;
        readonly defaultFolder?: boolean;
    }): Promise<{ readonly folder: string }> {
        this.#syncEnvironment();
        return shareDaemonWorkspace(
            {
                db: this.#sub.db,
                dbPath: this.#sub.dbPath,
                hostPaths: this.#sub.hostPaths,
                storageAccounting: this.#sub.storageAccounting,
                serviceVersion: this.serviceVersion,
            },
            args,
        );
    }

    async openShareExport(args: {
        readonly format: ShareExportFormat;
        readonly workspaceId?: number;
        readonly workspaceName?: string;
        readonly session?: string;
        readonly signal?: AbortSignal;
    }): Promise<ShareExportDownload> {
        await this.#sub.drains.awaitTerminalDrains(args.signal);
        return openDaemonShareExport(this.#sub.dbPath, {
            ...args,
            serviceVersion: this.serviceVersion,
        });
    }

    // {§startup-admission}
    async updateService(): Promise<ApplicationServiceUpdateResult> { return await ServiceUpdater.run({ hostPaths: this.#sub.hostPaths }); }
    listPrompts(workspaceId: number, limit?: number, sessionId?: number): Promise<string[]> { return this.#sub.places.listPrompts(workspaceId, limit, sessionId); }
    // {§methods-workspace-create}
    async activateWorkspace(args: { readonly workspaceId: number }): Promise<void> {
        this.#syncEnvironment();
        const workspaceId = ClientInput.assertId("workspace.activate", "workspaceId", args.workspaceId);
        const release = await this.#sub.residency.acquire(workspaceId);
        release();
    }

    // {§module-workspace-residency}
    isWorkspaceResident(workspaceId: number): boolean { return this.#sub.residency.isActive(ClientInput.assertId("workspace.resident", "workspaceId", workspaceId)); }
    workspacePreparationStatus(workspaceId: number): readonly FunctionalityPreparationActivity[] {
        return this.#sub.functionality.preparationStatus(
            ClientInput.assertId("workspace preparation", "workspaceId", workspaceId),
        );
    }

    workspaceDerivationStatus(workspaceId: number): WorkspaceDerivationStatus | null {
        return this.#sub.engine.workspaceDerivationStatus(
            ClientInput.assertId("workspace.derivation", "workspaceId", workspaceId),
        );
    }

    // {§operator-config-workspace-settings}
    daemonPolicy(args?: { readonly scopes?: readonly string[] }): ApplicationDaemonPolicy {
        this.#syncEnvironment();
        const base = computeDaemonPolicy(this.#sub.hostPaths, this.#sub.functionality, this.#sub.configService);
        if (args === undefined || !("scopes" in args)) {
            return base;
        }
        const capabilities = evaluatePrincipalFromCredentials(args.scopes, this.credentials);
        return reflectDaemonPolicyForPrincipal(base, capabilities);
    }

    createWorkspace(args: {
        name?: string;
        projectRoot?: string | null;
        config?: Readonly<Record<string, string | { readonly value: string; readonly secret?: boolean }>>;
        client?: string;
    }): Promise<ClientEnvelope> {
        this.#syncEnvironment();
        return this.#sub.places.createWorkspace(args);
    }

    attachWorkspace(args: Parameters<ApplicationPort["attachWorkspace"]>[0]): Promise<ClientEnvelope> {
        this.#syncEnvironment();
        return this.#sub.places.attachWorkspace(args);
    }

    readSessionReference(args: Parameters<ApplicationPort["readSessionReference"]>[0]): Promise<Awaited<ReturnType<ApplicationPort["readSessionReference"]>>> { return this.#sub.places.readSessionReference(args); }
    ensureSessionReference(args: Parameters<ApplicationPort["ensureSessionReference"]>[0]): Promise<Awaited<ReturnType<ApplicationPort["ensureSessionReference"]>>> { return this.#sub.places.ensureSessionReference(args); }
    bindSessionReference(args: Parameters<NonNullable<ApplicationPort["bindSessionReference"]>>[0]): Promise<Awaited<ReturnType<NonNullable<ApplicationPort["bindSessionReference"]>>>> { return this.#sub.places.bindSessionReference(args); }
    unbindSessionReference(args: Parameters<NonNullable<ApplicationPort["unbindSessionReference"]>>[0]): Promise<boolean> { return this.#sub.places.unbindSessionReference(args); }
    listSessionReferences(args: Parameters<ApplicationPort["listSessionReferences"]>[0]): Promise<string[]> { return this.#sub.places.listSessionReferences(args); }
    rewindSession(args: Parameters<typeof rewindDaemonSession>[1]): ReturnType<typeof rewindDaemonSession> { return rewindDaemonSession(this.#ctx, args); }
    renameWorkspace(workspaceId: number, name: string): Promise<{ id: number; name: string }> {
        return this.#sub.places.renameWorkspace(workspaceId, name);
    }

    async setWorkspaceArchived(args: { readonly workspaceId: number; readonly archived: boolean }): Promise<ApplicationWorkspaceArchiving> {
        if (args.archived && typeof args.workspaceId === "number" && Number.isSafeInteger(args.workspaceId) && args.workspaceId > 0) {
            await this.#sub.workspaceFileRooms.closeWorkspace(args.workspaceId, true);
        }
        return this.#sub.places.setWorkspaceArchived(args);
    }

    deleteWorkspace(args: Parameters<typeof deleteDaemonWorkspace>[1]): ReturnType<typeof deleteDaemonWorkspace> { return deleteDaemonWorkspace(this.#ctx, args); }
    storageStatus(args?: Parameters<typeof daemonStorageStatus>[1]): ReturnType<typeof daemonStorageStatus> { return daemonStorageStatus(this.#ctx, args); }
    reclaimStorage(): ReturnType<typeof daemonReclaimStorage> { return daemonReclaimStorage(this.#ctx); }
    usageStatus(args?: Parameters<typeof daemonUsageStatus>[1]): ReturnType<typeof daemonUsageStatus> { return daemonUsageStatus(this.#ctx, args); }
    listWorkspaceFiles(args: Parameters<typeof listDaemonWorkspaceFiles>[1]): ReturnType<typeof listDaemonWorkspaceFiles> { return listDaemonWorkspaceFiles(this.#ctx, args); }
    readWorkspaceFile(args: Parameters<typeof readDaemonWorkspaceFile>[1]): ReturnType<typeof readDaemonWorkspaceFile> { return readDaemonWorkspaceFile(this.#ctx, args); }
    writeWorkspaceFile(args: WriteWorkspaceFileArgs): Promise<WorkspaceFileWriteResult> { return writeDaemonWorkspaceFile(this.#ctx, args); }
    moveWorkspaceFile(args: Parameters<typeof moveDaemonWorkspaceFile>[1]): ReturnType<typeof moveDaemonWorkspaceFile> { return moveDaemonWorkspaceFile(this.#ctx, args); }
    deleteWorkspaceFile(args: Parameters<typeof deleteDaemonWorkspaceFile>[1]): ReturnType<typeof deleteDaemonWorkspaceFile> { return deleteDaemonWorkspaceFile(this.#ctx, args); }
    openWorkspaceFileDownload(args: Parameters<typeof openDaemonWorkspaceFileDownload>[1]): ReturnType<typeof openDaemonWorkspaceFileDownload> { return openDaemonWorkspaceFileDownload(this.#ctx, args); }
    uploadWorkspaceFile(args: UploadWorkspaceFileArgs): Promise<WorkspaceFileWriteResult> { return uploadDaemonWorkspaceFile(this.#ctx, args); }
    openWorkspaceFileLiveSession(args: Parameters<typeof openDaemonWorkspaceFileLiveSession>[1]): ReturnType<typeof openDaemonWorkspaceFileLiveSession> { return openDaemonWorkspaceFileLiveSession(this.#ctx, args); }
    setSessionArchived(args: Parameters<typeof setDaemonSessionArchived>[1]): ReturnType<typeof setDaemonSessionArchived> { return setDaemonSessionArchived(this.#ctx, args); }
    deleteSession(args: Parameters<typeof deleteDaemonSession>[1]): ReturnType<typeof deleteDaemonSession> { return deleteDaemonSession(this.#ctx, args); }
    setSessionTitle(args: Parameters<typeof setDaemonSessionTitle>[1]): ReturnType<typeof setDaemonSessionTitle> { return setDaemonSessionTitle(this.#ctx, args); }
    createSession(args: ApplicationSessionCreation): Promise<{ sessionId: number; sessionName: string }> {
        return createDaemonSession(this.#ctx, args);
    }

    forkSession(args: Parameters<typeof forkDaemonSession>[1]): ReturnType<typeof forkDaemonSession> { return forkDaemonSession(this.#ctx, args); }
    attenuateSessionCapabilityScope(args: {
        readonly workspaceId: number;
        readonly sessionId: number;
        readonly capabilityScope: readonly string[] | null;
    }): Promise<{ readonly capabilityScope: readonly string[] | null }> {
        return this.#sub.places.attenuateSessionCapabilityScope(args);
    }

    readSessionVisibility(args: {
        readonly workspaceId: number;
        readonly sessionId: number;
    }): Promise<{ readonly visibility: SessionVisibility }> {
        return this.#sub.places.readSessionVisibility(args);
    }

    setSessionVisibility(args: {
        readonly workspaceId: number;
        readonly sessionId: number;
        readonly visibility: SessionVisibility;
    }): Promise<{ readonly visibility: SessionVisibility }> {
        return this.#sub.places.setSessionVisibility(args);
    }

    async registerRuntimes(registrations: readonly RuntimeRegistration[]): Promise<void> {
        const normalized = registrations.map((registration) => normalizeRuntimeRegistration(registration));
        this.#sub.engine.registerRuntimes(normalized);
        await this.#sub.residency.rematerializeActive();
    }

    async registerRuntime(registration: RuntimeRegistration): Promise<void> {
        await this.registerRuntimes([registration]);
    }

    async registerScheme(name: string, handler: SchemeHandler): Promise<void> {
        this.#sub.schemes.register(name, handler);
        if (this.#sub.residency.published) await this.#sub.configuration.capture("schemes", () => this.#sub.schemes.ready());
        await this.#sub.residency.rematerializeActive();
    }

    registerResourceTreeScheme(name: string, source: ResourceTreeSource): Promise<void> {
        if (name === "skill") this.#state.skillTreeSource = source;
        return this.registerScheme(name, new ResourceTreeScheme(name, source));
    }

    // {§http-host} {§module-contract} {§module-seam-slices}
    registerHttpRoute(prefix: string, handler: HttpRouteHandler): void {
        this.#sub.modules.registerHttpRoute(prefix, handler);
    }

    registerHttpUpgrade(prefix: string, handler: HttpUpgradeHandler): void {
        this.#sub.modules.registerHttpUpgrade(prefix, handler);
    }

    httpAddress(): { readonly host: string; readonly port: number } {
        return this.#sub.modules.httpAddress();
    }

    listHttpSurfaces(): readonly HttpModuleSurface[] { return this.#sub.modules.listSurfaces(); }
    registerModuleAction(registration: ModuleActionRegistration): void {
        this.#sub.modules.registerAction(registration);
    }

    listModuleActions(): ModuleActionDescriptor[] { return this.#sub.modules.listActions(); }
    invokeModuleAction(name: string, params: Readonly<Record<string, unknown>>, context: ModuleActionContext): Promise<unknown> { return invokeDaemonModuleAction(this.#ctx, name, params, context); }
    registerWorkspaceCapabilityProvider(namespaceOwner: string, provider: WorkspaceCapabilityProvider): void {
        registerDaemonWorkspaceCapabilityProvider(this.#ctx, namespaceOwner, provider);
    }

    registerFunctionalityAdapter(adapter: HostFunctionalityAdapter): FunctionalityFamilyHandle { return registerDaemonFunctionalityAdapter(this.#ctx, adapter); }
    registerPersonaReader(reader: (workspaceId: number) => Promise<readonly ApplicationPersonaProjection[]>): void {
        registerDaemonPersonaReader(this.#ctx, reader);
    }

    registerProviderMetadataContributor(contributor: ProviderMetadataContributor): void {
        registerDaemonProviderMetadataContributor(this.#ctx, contributor);
    }

    #collectProviderMetadata(context: ProviderMetadataContext): Promise<Readonly<Record<string, string>> | undefined> {
        return collectDaemonProviderMetadata(this.#ctx, context);
    }

    readServiceEnvironment(): Promise<(ambient?: NodeJS.ProcessEnv) => NodeJS.ProcessEnv> { return readDaemonServiceEnvironment(this.#ctx); }
    readWorkspaceEnvironment(workspaceId: number): Promise<(ambient?: NodeJS.ProcessEnv) => NodeJS.ProcessEnv> { return readDaemonWorkspaceEnvironment(this.#ctx, workspaceId); }
    serviceStateDirectory(namespaceOwner: string): Promise<string> { return daemonServiceStateDirectory(this.#ctx, namespaceOwner); }
    workspaceStateDirectory(workspaceId: number, namespaceOwner: string): Promise<string> { return daemonWorkspaceStateDirectory(this.#ctx, workspaceId, namespaceOwner); }
    servicePaths(): WorkspacePaths { return daemonServicePaths(this.#ctx); }
    workspacePaths(workspaceId: number): ReturnType<HostSetupSeam["workspacePaths"]> { return daemonWorkspacePaths(this.#ctx, workspaceId); }
    readProvidedSkills(): ReturnType<HostSetupSeam["readProvidedSkills"]> { return readDaemonProvidedSkills(this.#ctx); }
    operatorEnvironment(source?: NodeJS.ProcessEnv): NodeJS.ProcessEnv { return daemonOperatorEnvironment(this.#ctx, source); }
    readSessionEnvironment(workspaceId: number, sessionId: number): Promise<(ambient?: NodeJS.ProcessEnv) => NodeJS.ProcessEnv> { return readDaemonSessionEnvironment(this.#ctx, workspaceId, sessionId); }
    readWorkspaceConfigKey(workspaceId: number, key: string): ReturnType<typeof readDaemonWorkspaceConfigKey> { return readDaemonWorkspaceConfigKey(this.#ctx, workspaceId, key); }
    readServiceModuleState(namespaceOwner: string): Promise<unknown> { return execReadServiceModuleState(this.#ctx, namespaceOwner); }
    replaceServiceModuleState(namespaceOwner: string, state: unknown): Promise<void> { return execReplaceServiceModuleState(this.#ctx, namespaceOwner, state); }
    readWorkspaceModuleState(workspaceId: number, namespaceOwner: string): Promise<unknown> { return readDaemonWorkspaceModuleState(this.#ctx, workspaceId, namespaceOwner); }
    writeWorkspaceModuleState(workspaceId: number, namespaceOwner: string, state: unknown): Promise<void> { return execWriteWorkspaceModuleState(this.#ctx, workspaceId, namespaceOwner, state); }
    readWorkspaceModuleEntry(workspaceId: number, namespaceOwner: string, kind: string, key: string): ReturnType<typeof readDaemonWorkspaceModuleEntry> { return execReadWorkspaceModuleEntry(this.#ctx, workspaceId, namespaceOwner, kind, key); }
    listWorkspaceModuleEntries(workspaceId: number, namespaceOwner: string, kind: string, query?: Parameters<typeof listDaemonWorkspaceModuleEntries>[5]): ReturnType<typeof listDaemonWorkspaceModuleEntries> { return execListWorkspaceModuleEntries(this.#ctx, workspaceId, namespaceOwner, kind, query); }
    writeWorkspaceModuleEntry(workspaceId: number, namespaceOwner: string, kind: string, key: string, value: unknown): ReturnType<typeof writeDaemonWorkspaceModuleEntry> { return execWriteWorkspaceModuleEntry(this.#ctx, workspaceId, namespaceOwner, kind, key, value); }
    deleteWorkspaceModuleEntry(workspaceId: number, namespaceOwner: string, kind: string, key: string): ReturnType<typeof deleteDaemonWorkspaceModuleEntry> { return execDeleteWorkspaceModuleEntry(this.#ctx, workspaceId, namespaceOwner, kind, key); }
    clearWorkspaceModuleEntries(workspaceId: number, namespaceOwner: string, kind: string): Promise<number> { return execClearWorkspaceModuleEntries(this.#ctx, workspaceId, namespaceOwner, kind); }
    lowerClientCalls(calls: readonly ClientToolCallInput[], workspaceId?: number): Promise<readonly PlurnkStatement[]> { return lowerDaemonClientCalls(this.#ctx, calls, workspaceId); }
    replaceWorkspaceCapabilities(
        replacement: Parameters<typeof replaceDaemonWorkspaceCapabilities>[1],
        options?: Parameters<typeof replaceDaemonWorkspaceCapabilities>[2],
    ): ReturnType<typeof replaceDaemonWorkspaceCapabilities> {
        return replaceDaemonWorkspaceCapabilities(this.#ctx, replacement, options);
    }

    noteActivity(): void {
        noteDaemonActivity(this.#ctx);
    }

    announceHibernating(payload: { readonly idleSince: string; readonly nextWakeAt: string | null }): void {
        announceDaemonHibernating(this.#ctx, payload);
    }

    quiescence(): Promise<ServiceQuiescence> { return daemonQuiescence(this.#ctx); }
    configurationNotices(workspaceId?: number): readonly Notice[] { return daemonConfigurationNotices(this.#ctx, workspaceId); }
    registerModule(module: DaemonModule<HostSetupSeam>, owner: string): void {
        registerDaemonModule(this.#ctx, module, owner);
    }

    start(): Promise<void> { return startDaemon(this.#ctx); }
    stop(deadline?: StopDeadline): Promise<void> { return execStopDaemon(this.#ctx, deadline); }
    notifyStreamEvent(workspaceId: number, event: StreamEventPayload): void {
        this.#state.notifications.notifyStreamEvent(workspaceId, event);
    }

    notifyReasoningEvent(workspaceId: number, event: ReasoningEventPayload): void {
        this.#state.notifications.notifyReasoningEvent(workspaceId, event);
    }

    notifyNotice(workspaceId: number, payload: { sessionId: number | null; loopId: number; notice: Notice }): void {
        this.#state.notifications.notifyNotice(workspaceId, payload);
    }

    emitNotification<E extends keyof DaemonNotificationPayloadMap>(
        workspaceId: number | null,
        event: E,
        data: DaemonNotificationPayloadMap[E],
    ): void {
        this.#state.notifications.broadcast(workspaceId === null ? "all" : { workspaceId }, event, data);
    }

    inject(args: DrainInjectionArgs): Promise<DrainInjectionResult> { return this.#sub.drains.inject(args); }
    cancelDrain(sessionId: number, reason: string = "user_cancelled"): boolean { return this.#sub.drains.cancel(sessionId, reason); }
    async cancelSession(args: { workspaceId: number; sessionId: number; reason?: string }): Promise<void> {
        const workspaceId = ClientInput.assertId("session.cancel", "workspaceId", args.workspaceId);
        const sessionId = ClientInput.assertId("session.cancel", "sessionId", args.sessionId);
        await this.#sub.places.assertSessionOwned(workspaceId, sessionId);
        await this.#sub.drains.cancelSessionTree(sessionId, args.reason ?? "user_cancelled");
    }

    #sessionHasActiveStreams(sessionId: number): boolean {
        const exec = this.#sub.schemes.get("exec");
        return exec instanceof Exec && exec.hasActiveSpawns(sessionId);
    }

    #announceSessionPolicy(sessionId: number, override?: SessionPolicyAnnounceOverride): Promise<void> {
        return announceSessionPolicy(
            this.#sub.db,
            this.#sub.sessionModels,
            this.#sub.places,
            this.#state.notifications,
            sessionId,
            override,
        );
    }

    readEntry(...args: Parameters<ClientReads["readEntry"]>): ReturnType<ClientReads["readEntry"]> {
        return this.#sub.workspaceFileRooms.withWorkspaceFlush(args[0].workspaceId, () =>
            this.#sub.reads.readEntry(...args),
        );
    }

    async readLog(...args: Parameters<ClientReads["readLog"]>): ReturnType<ClientReads["readLog"]> { return this.#sub.reads.readLog(...args); }
    readEntryChannel(...args: Parameters<ClientReads["readEntryChannel"]>): ReturnType<ClientReads["readEntryChannel"]> {
        return this.#sub.workspaceFileRooms.withWorkspaceFlush(args[0].workspaceId, () =>
            this.#sub.reads.readEntryChannel(...args),
        );
    }

    writeEntry(...args: Parameters<ClientOperations["writeEntry"]>): ReturnType<ClientOperations["writeEntry"]> {
        return this.#sub.workspaceFileRooms.withWorkspaceOperation(args[0].workspaceId, () =>
            this.#sub.clientOperations.writeEntry(...args),
        );
    }

    deleteEntry(...args: Parameters<ClientOperations["deleteEntry"]>): ReturnType<ClientOperations["deleteEntry"]> {
        return this.#sub.workspaceFileRooms.withWorkspaceOperation(args[0].workspaceId, () =>
            this.#sub.clientOperations.deleteEntry(...args),
        );
    }

    openWorkspaceEntryDownload(
        ...args: Parameters<ClientReads["openWorkspaceEntryDownload"]>
    ): ReturnType<ClientReads["openWorkspaceEntryDownload"]> {
        return this.#sub.workspaceFileRooms.withWorkspaceFlush(args[0].workspaceId, () =>
            this.#sub.reads.openWorkspaceEntryDownload(...args),
        );
    }

    async appendPassiveStream(...args: Parameters<ClientOperations["appendPassiveStream"]>): ReturnType<ClientOperations["appendPassiveStream"]> { return this.#sub.clientOperations.appendPassiveStream(...args); }
    async closePassiveStream(...args: Parameters<ClientOperations["closePassiveStream"]>): ReturnType<ClientOperations["closePassiveStream"]> { return this.#sub.clientOperations.closePassiveStream(...args); }
    findEntries(...args: Parameters<ClientReads["findEntries"]>): ReturnType<ClientReads["findEntries"]> {
        return this.#sub.workspaceFileRooms.withWorkspaceFlush(args[0].workspaceId, () =>
            this.#sub.reads.findEntries(...args),
        );
    }

    readSkillTrees(args: Parameters<typeof readDaemonSkillTrees>[1]): ReturnType<typeof readDaemonSkillTrees> { return readDaemonSkillTrees(this.#ctx, args); }
    readSkillFileBytes(args: Parameters<typeof readDaemonSkillFileBytes>[1]): ReturnType<typeof readDaemonSkillFileBytes> { return readDaemonSkillFileBytes(this.#ctx, args); }
    async readStreams(...args: Parameters<ClientReads["readStreams"]>): ReturnType<ClientReads["readStreams"]> {
        return this.#sub.reads.readStreams(...args);
    }
    get engine(): Engine { return this.#sub.engine; }
    get drains(): DrainSupervisor { return this.#sub.drains; }
    get activityGeneration(): number { return this.#state.activityGeneration; }
    get provider(): Provider | null { return this.#sub.provider; }
    get schemes(): SchemeRegistry { return this.#sub.schemes; }
    get mimetypes(): Mimetypes { return this.#sub.mimetypes; }
}
