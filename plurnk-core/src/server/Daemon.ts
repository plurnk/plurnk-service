// Top-level daemon orchestrator. Owns the DB connection, engine, registries,
// the transport-free module seam ({§rpc}).

import { dirname, resolve } from "node:path";
import {
    errnoCode,
    isDefaultExteriorActor,
    isRecord,
    normalizeExteriorActorProfiles,
    parseExteriorActor,
    projectExteriorActorProfile,
    sessionScheduleAccess,
} from "@plurnk/plurnk-contracts";
import type {
    ApplicationCallerPrincipal,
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
    ApplicationSessionArchiving,
    ApplicationSessionCreation,
    ApplicationSessionDeletion,
    ApplicationSessionIdentity,
    ApplicationSessionOverview,
    ApplicationSessionProjection,
    ApplicationSessionQuery,
    ApplicationSessionTitling,
    ApplicationWorkspaceArchiving,
    ApplicationWorkspaceDeletion,
    ClientDisplayCapabilities,
    ClientEntryChannel,
    ClientEnvelope,
    ClientInteractionProjection,
    ClientInteractionResolution,
    DaemonNotificationPayloadMap,
    Effort,
    ExteriorActorProfile,
    FunctionalityFamilyHandle,
    FunctionalityPreparationActivity,
    JsonSchema,
    MessageResource,
    ModelCatalogPage,
    ModelCatalogQuery,
    ModelProvidersResult,
    ModelRoute,
    Notice,
    NotificationFilter,
    NotificationReplayResult,
    PlurnkStatement,
    ProposalPolicy,
    ProposalProjection,
    ProposalResolution,
    RewindReport,
    ServiceQuiescence,
    ServiceStorageReclaimResult,
    ServiceStorageStatus,
    ServiceUsageStatus,
    SessionOwner,
    SessionVisibility,
    TraceContextCarrier,
    WorkspaceFileDeleteResult,
    WorkspaceFileMoveResult,
    WorkspaceFileReadResult,
    WorkspaceFileRevision,
    WorkspaceFilesListResult,
    WorkspaceFileWriteResult,
} from "@plurnk/plurnk-contracts";
import type {
    ApplicationPort,
    HttpRouteHandler,
    HttpUpgradeHandler,
    ShareExportDownload,
    ShareExportFormat,
    UploadWorkspaceFileArgs,
    WorkspaceFileDownload,
    WorkspaceFileLivePeer,
    WorkspaceFileLiveSession,
    WriteWorkspaceFileArgs,
} from "@plurnk/plurnk-contracts/port";
import type { RuntimeRegistration } from "@plurnk/plurnk-execs";
import { Mimetypes } from "@plurnk/plurnk-mimetypes/runtime";
import { loadCatalogCache } from "@plurnk/plurnk-models";
import type {
    ClientToolCallInput,
    DaemonModule,
    HttpModuleSurface,
    ModuleActionContext,
    ModuleActionDescriptor,
    ModuleActionRegistration,
    ProviderMetadataContext,
    ProviderMetadataContributor,
    WorkspaceModuleEntryListQuery,
    WorkspaceModuleEntryRecord,
    WorkspacePaths,
} from "@plurnk/plurnk-modules";
import {
    resolveActiveRoute,
    type Provider,
    type ProviderAccounting,
} from "@plurnk/plurnk-providers";
import type { ResourceTreeSource, SchemeHandler } from "@plurnk/plurnk-schemes";
import { SERVICE_VERSION } from "../build-info.ts";
import type { StreamEventPayload } from "../schemes/ChannelWrite.ts";
import { contentWeight } from "../sql/content-weight.ts";
import type { Db } from "../sql/Db.ts";
import Engine, { type WorkspaceDerivationStatus } from "../loop/Engine.ts";
import HostPaths from "../config/HostPaths.ts";
import LoopLifecycle from "../session/LoopLifecycle.ts";
import MessageResources from "../schemes/MessageResources.ts";
import ProviderInstantiate from "../loop/ProviderInstantiate.ts";
import type { ReasoningEventPayload } from "../loop/ReasoningEvent.ts";
import { OperationFailureError, type SchemeResult } from "../sql/results.ts";
import SchemeRegistry from "../schemes/SchemeRegistry.ts";
import ServiceUpdater from "./ServiceUpdater.ts";
import type StopDeadline from "../loop/StopDeadline.ts";
import PlurnkSkill from "../teaching/PlurnkSkill.ts";
import { readInstructionsSystem } from "../teaching/teaching-corpus.ts";
import ConfigPolicy from "../config/ConfigPolicy.ts";
import WorkspaceConfig from "../config/WorkspaceConfig.ts";
import WorkspaceGate from "../session/WorkspaceGate.ts";
import Exec from "../schemes/Exec.ts";
import ExecEnv from "../config/exec-env.ts";
import ResourceTreeScheme from "../schemes/ResourceTreeScheme.ts";
import ClientInput from "./client-input.ts";
import { lowerClientToolCalls } from "./ClientCallLowering.ts";
import ClientOperations from "./ClientOperations.ts";
import ClientReads from "./ClientReads.ts";
import Rewind from "./Rewind.ts";
import ConfigService, { type ConfigCascadeBridge } from "./ConfigService.ts";
import ConfigurationDiagnostics from "./ConfigurationDiagnostics.ts";
import Credentials from "./Credentials.ts";
import WorkloadIdentity from "./WorkloadIdentity.ts";
import { startDaemonLifecycle, stopDaemon } from "./DaemonLifecycle.ts";
import { readDaemonUsageStatus } from "./ServiceUsage.ts";
import DaemonModules from "./DaemonModules.ts";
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
import {
    captureReloadableConfiguration,
    captureStartupConfiguration,
    computeDaemonPolicy,
    computeDaemonQuiescence,
    idleExitSeconds,
    idleScheduleHorizonSeconds,
    idleScheduleMode,
    listDaemonClientDisplayCapabilities,
    passiveIdleExitSeconds,
    validateDaemonConfiguration,
    validateIdleConfiguration,
    validateWorkspaceConfiguration,
} from "./DaemonQuiescenceAndPolicy.ts";
import {
    announceSessionPolicy,
    type SessionPolicyAnnounceOverride,
    buildServicePaths,
    buildWorkspacePaths,
    clearDaemonWorkspaceModuleEntries,
    collectProviderMetadata,
    deleteDaemonWorkspaceModuleEntry,
    emitCommittedLogEntry,
    listDaemonWorkspaceModuleEntries,
    normalizeRuntimeRegistration,
    notifyFunctionalityAuthorizationCompleted,
    openDaemonShareExport,
    readDaemonServiceModuleState,
    readDaemonWorkspaceModuleEntry,
    readSessionEnvironmentSnapshot,
    replaceDaemonServiceModuleState,
    shareDaemonWorkspace,
    writeDaemonWorkspaceModuleEntry,
    writeDaemonWorkspaceModuleState,
} from "./DaemonSeamHelpers.ts";
import DrainSupervisor, { type DrainInjectionArgs, type DrainInjectionResult } from "./DrainSupervisor.ts";
import EnvFunctionality from "../schemes/EnvFunctionality.ts";
import { bindDaemonExecScheme, createDaemonEnvFunctionality } from "./EnvSchemeWiring.ts";
import Functionality from "./Functionality.ts";
import FunctionalityState from "./FunctionalityState.ts";
import type HttpListener from "./HttpListener.ts";
import MembersFunctionality from "./MembersFunctionality.ts";
import MessageDelivery from "./MessageDelivery.ts";
import { listModelProviders } from "./model-catalog.ts";
import type {
    HostFunctionalityAdapter,
    HostSetupSeam,
    WorkspaceCapabilityProvider,
    WorkspaceCapabilityPublication,
    WorkspaceCapabilityReplacement,
} from "./ModuleHost.ts";
import NotificationHub, { type NotifyTarget } from "./NotificationHub.ts";
import NotificationsEndpoint from "./NotificationsEndpoint.ts";
import HostResourceCache, { loadDefaultHostSkillTrees } from "./HostResourceCache.ts";
import QuiescenceEndpoint from "./QuiescenceEndpoint.ts";
import type Retention from "./Retention.ts";
import SessionCapabilities from "../session/SessionCapabilities.ts";
import SessionModels, { type EffortSource } from "./SessionModels.ts";
import ShareEndpoint from "./ShareEndpoint.ts";
import StorageAccounting from "../schemes/StorageAccounting.ts";
import StorageEndpoint from "./StorageEndpoint.ts";
import WorkspacePlaces from "./WorkspacePlaces.ts";
import WorkspaceResidency from "./WorkspaceResidency.ts";
import {
    evaluatePrincipalFromCredentials,
    filterWorkspacesForPrincipal,
    normalizeFileChangeActor,
    reflectDaemonPolicyForPrincipal,
} from "./PrincipalAuthorization.ts";
import WorkspaceFileRooms from "./WorkspaceFileRooms.ts";
import WorkspaceFiles from "./WorkspaceFiles.ts";
import WorkspaceStorage from "./WorkspaceStorage.ts";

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

    #db: Db;
    readonly #dbPath: string | undefined;
    readonly #hostPaths: HostPaths;
    readonly #hostResourceCache: HostResourceCache;
    #engine: Engine;
    #workspaceGate: WorkspaceGate;
    #lifecycle: LoopLifecycle;
    #drains: DrainSupervisor;
    #schemes: SchemeRegistry;
    #mimetypes: Mimetypes;
    readonly #ownsMimetypes: boolean;
    #provider: Provider | null;
    #nodeModulesPath: string;
    readonly #http: HttpListener | null; // {§http-host}
    readonly serviceVersion = SERVICE_VERSION;
    readonly credentials: Credentials; // {§credential-authority} {§methods}
    readonly workloadIdentity: WorkloadIdentity; // {§workload-identity}
    #discoveryCwd: string;
    #started = false; // {§module-lifecycle}
    readonly #modules: DaemonModules;
    readonly #clientOperations: ClientOperations; // {§connection-lifecycle}
    readonly #delivery: MessageDelivery; // {§methods} {§machine-processes}
    #residency: WorkspaceResidency; // {§module-workspace-residency}
    readonly #functionality: Functionality; // {§functionality-coordinator}
    #retention: Retention | null = null; // {§content-store}
    #personaReader: ((workspaceId: number) => Promise<readonly ApplicationPersonaProjection[]>) | null = null;
    #skillTreeSource: ResourceTreeSource | null = null;
    readonly #providerMetadataContributors: ProviderMetadataContributor[] = [];
    readonly #members: MembersFunctionality; // {§tools-resource-materialization}
    readonly #notifications = new NotificationHub();
    readonly notificationEpoch = this.#notifications.epoch;
    get notificationLatestId(): number {
        return this.#notifications.latestId;
    }
    readonly #sessionModels: SessionModels;
    readonly #reads: ClientReads;
    readonly #storage: WorkspaceStorage;
    readonly #storageAccounting: StorageAccounting;
    readonly #workspaceFiles: WorkspaceFiles;
    readonly #workspaceFileRooms: WorkspaceFileRooms;
    readonly #configuration: ConfigurationDiagnostics;
    readonly #configService: ConfigService;
    readonly #places: WorkspacePlaces;
    readonly #reloadEnvironment: ((options?: { readonly force?: boolean }) => { readonly generation: number }) | undefined;
    readonly #workspaceEnvGenerations = new Map<number, number>();
    readonly #sessionPrincipals = new Map<string, ApplicationCallerPrincipal>();
    readonly #sessionCausalActors = new Map<string, readonly ExteriorActorProfile[]>();
    #lastActivityMs: number = Date.now();
    #idleSinceMs: number | null = this.#lastActivityMs;
    #activityGeneration = 0;

    constructor({
        db,
        schemes,
        mimetypes,
        provider,
        nodeModulesPath,
        hostPaths = new HostPaths(),
        http = null,
        dbPath,
        configuration = new ConfigurationDiagnostics(),
        configBridge,
        reloadEnvironment,
    }: {
        db: Db;
        schemes?: SchemeRegistry;
        mimetypes?: Mimetypes;
        provider?: Provider | null;
        nodeModulesPath?: string;
        hostPaths?: HostPaths;
        dbPath?: string; // {§share}
        http?: HttpListener | null;
        configuration?: ConfigurationDiagnostics;
        configBridge?: ConfigCascadeBridge;
        reloadEnvironment?: (options?: { readonly force?: boolean }) => { readonly generation: number };
    }) {
        this.#db = db;
        this.#hostPaths = hostPaths;
        try {
            loadCatalogCache(hostPaths.modelsCacheFile);
        } catch {
            /* ignore unreadable cache on boot */
        }
        this.#dbPath = dbPath;
        this.#http = http;
        this.#configuration = configuration;
        this.#reloadEnvironment = reloadEnvironment;
        this.credentials = new Credentials();
        this.workloadIdentity = new WorkloadIdentity();
        this.#storage = new WorkspaceStorage(db, hostPaths);
        this.#storageAccounting = new StorageAccounting({
            db,
            hostPaths,
            ...(dbPath === undefined ? {} : { dbPath }),
            retention: () => this.#retention,
            notifyChanged: (payload) => this.#notifications.broadcast("all", "xyz.plurnk.storage.changed", payload),
        });
        this.#lifecycle = new LoopLifecycle(db);
        this.#schemes = schemes ?? new SchemeRegistry();
        this.#provider = provider ?? null;
        this.#nodeModulesPath = nodeModulesPath ?? resolve(process.cwd(), "node_modules");
        this.#discoveryCwd = dirname(this.#nodeModulesPath);
        // {§copy} {§mimetype}
        this.#ownsMimetypes = mimetypes === undefined;
        this.#mimetypes = mimetypes ?? new Mimetypes({ discoverOptions: { cwd: this.#discoveryCwd } });
        const bootSpec = this.#provider === null ? null : resolveActiveRoute();
        if (this.#provider !== null && bootSpec !== null) {
            ProviderInstantiate.registerInstance(this.#provider, bootSpec);
        }
        this.#workspaceGate = new WorkspaceGate(async (sessionId, rootSessionId) => {
            const row = await this.#db.session_lineage_contains.get<{ member: number }>({
                session_id: sessionId,
                root_session_id: rootSessionId,
            });
            return row !== undefined;
        });
        this.#residency = new WorkspaceResidency({
            db,
            engine: () => this.#engine,
            workspaceGate: this.#workspaceGate,
            normalizeRuntime: (registration) => normalizeRuntimeRegistration(registration),
        });
        this.#modules = new DaemonModules({
            db,
            http: this.#http,
            configuration: this.#configuration,
            residency: this.#residency,
            workspaceGate: this.#workspaceGate,
            discoveryCwd: this.#discoveryCwd,
            syncEnvironment: () => {
                this.#syncEnvironment();
            },
        });
        if (this.#http !== null) {
            this.#modules.register(new NotificationsEndpoint(), "@plurnk/plurnk-service");
            this.#modules.register(new QuiescenceEndpoint(), "@plurnk/plurnk-service");
            this.#modules.register(new StorageEndpoint(), "@plurnk/plurnk-service");
            this.#modules.register(new ShareEndpoint(), "@plurnk/plurnk-service");
        }
        this.#notifications.subscribeToEvents((_workspaceId, event) => {
            if (event === "xyz.plurnk.service.hibernating") return;
            this.noteActivity();
        });
        this.#notifications.subscribeToRuntimeStream(() => {
            if (this.#notifications.isSuppressingRuntimeActivity) return;
            this.noteActivity();
        });
        this.#functionality = new Functionality({
            signal: this.#residency.signal,
            registerModuleAction: (registration) => this.registerModuleAction(registration),
            invokeModuleAction: (name, params, context) => this.invokeModuleAction(name, params, context),
            resolveSessionAuthority: async (_workspaceId, sessionId) => {
                const sess = await SessionCapabilities.readSession(this.#db, sessionId);
                if (sess === null) return null;
                const isAdmin = sess.origin === "_plurnk" || sess.scope === null || sess.scope.includes("acp");
                const scheduleAccess = sess.origin === "_plurnk" ? "write" : sessionScheduleAccess(sess.scope);
                const openTurn = await this.#db.turn_active_model_timestamp.get<{ timestamp: string }>({ session_id: sessionId });
                const parsedTurnTs = openTurn !== undefined ? Date.parse(openTurn.timestamp) : Number.NaN;
                const initiatedAt = Number.isFinite(parsedTurnTs) ? parsedTurnTs : undefined;
                return {
                    sessionName: sess.name,
                    isAdmin,
                    scheduleAccess,
                    ...(initiatedAt === undefined ? {} : { initiatedAt }),
                };
            },
            registerWorkspaceCapabilityProvider: (owner, capabilities) =>
                this.registerWorkspaceCapabilityProvider(owner, capabilities),
            readWorkspaceModuleState: (workspaceId, owner) => this.readWorkspaceModuleState(workspaceId, owner),
            replaceWorkspaceCapabilities: (replacement, options) =>
                this.replaceWorkspaceCapabilities(replacement, options),
            readServiceModuleState: (owner) => this.readServiceModuleState(owner),
            replaceServiceModuleState: (owner, state) => this.replaceServiceModuleState(owner, state),
            activeWorkspaceIds: () => this.#residency.activeWorkspaceIds(),
            readSessionModuleState: (sessionId, owner) => this.#residency.readSessionModuleState(sessionId, owner),
            replaceSessionModuleState: (sessionId, owner, state) =>
                this.#residency.replaceSessionModuleState(sessionId, owner, state),
            readSessionPersonaTokens: async (workspaceId, sessionId, family) => {
                if (family !== "skills" && family !== "mcp") return undefined;
                const row = await this.#db.envelope_get_session_by_id.get<{ workspace_id: number; persona: string | null }>({ id: sessionId });
                if (row === undefined || row.workspace_id !== workspaceId || typeof row.persona !== "string" || row.persona.length === 0) {
                    return undefined;
                }
                const personas = await (this.#personaReader?.(workspaceId) ?? Promise.resolve([]));
                const matched = personas.find((p) => p.name === row.persona);
                if (matched === undefined) return undefined;
                return family === "skills" ? matched.skills : matched.mcp;
            },
            listWorkspaceDemandedOptInAliases: async (workspaceId, family, namespaceOwner, optInDefinitions) => {
                if (family !== "skills" && family !== "mcp") return new Set();
                const rows = await this.#db.workspace_active_session_selections.all<{
                    session_id: number;
                    persona: string | null;
                    module_state: string | null;
                }>({
                    workspace_id: workspaceId,
                    namespace_owner: namespaceOwner,
                });
                if (rows.length === 0) return new Set();
                const needsPersonas = rows.some((row) => typeof row.persona === "string" && row.persona.length > 0);
                const personas = needsPersonas
                    ? await (this.#personaReader?.(workspaceId) ?? Promise.resolve([]))
                    : [];
                const personasByName = new Map(personas.map((p) => [p.name, p] as const));
                const demanded = new Set<string>();
                for (const row of rows) {
                    const matchedPersona = typeof row.persona === "string" && row.persona.length > 0
                        ? personasByName.get(row.persona)
                        : undefined;
                    const personaTokens = matchedPersona === undefined
                        ? undefined
                        : (family === "skills" ? matchedPersona.skills : matchedPersona.mcp);
                    let parsedDefinitions: Record<string, { origin: "host" | "service" | "workspace" | "session"; enabled: boolean }> = {};
                    if (row.module_state !== null) {
                        try {
                            const raw: unknown = JSON.parse(row.module_state);
                            if (isRecord(raw) && isRecord(raw.definitions)) {
                                for (const [alias, rec] of Object.entries(raw.definitions)) {
                                    if (isRecord(rec) && typeof rec.enabled === "boolean") {
                                        parsedDefinitions[alias] = { origin: "workspace", enabled: rec.enabled };
                                    }
                                }
                            }
                        } catch {
                            parsedDefinitions = {};
                        }
                    }
                    const evaluated = FunctionalityState.evaluateSessionSelection(
                        optInDefinitions,
                        personaTokens,
                        { version: 1, definitions: parsedDefinitions },
                        family,
                    );
                    for (const [alias, def] of evaluated) {
                        if (def.enabled) demanded.add(alias);
                    }
                }
                return demanded;
            },
            withWorkspaceGate: (workspaceId, owner, gate, run, signal) =>
                this.#residency.exclusively(workspaceId, owner, gate, run, signal),
            atWorkspaceBoundary: (workspaceId, run) => this.#workspaceGate.atBoundary(workspaceId, run),
            retainWorkspace: (workspaceId) => this.#residency.retain(workspaceId),
            preparationChanged: (workspaceId, preparation) =>
                this.#notifications.emitRuntimeStream(workspaceId, "workspace/preparation", { workspaceId, preparation }),
            functionalityChanged: (workspaceId, sessionId, family) => {
                this.#notifications.broadcast(workspaceId === null ? "all" : { workspaceId }, "xyz.plurnk.functionality.changed", { workspaceId, sessionId, family });
                if (family === "members" && workspaceId !== null) {
                    void this.#workspaceFileRooms.reconcileWorkspaceMembership(workspaceId);
                }
            },
            authorizationCompleted: (workspaceId, family, aliases) =>
                notifyFunctionalityAuthorizationCompleted(this.#db, this.#engine, this.#drains, workspaceId, family, aliases),
        });
        this.#members = new MembersFunctionality({ db, engine: () => this.#engine, home: this.#hostPaths.home, handle: () => membersHandle });
        const membersHandle = this.#functionality.register(this.#members);
        this.#functionality.register(
            createDaemonEnvFunctionality({
                db: this.#db,
                hostPaths: this.#hostPaths,
                mimetypes: this.#mimetypes,
                nodeModulesPath: this.#nodeModulesPath,
                functionality: this.#functionality,
                readSession: (a) => this.readSession(a),
                listSessions: (wsId) => this.listSessions(wsId),
            }),
        );
        bindDaemonExecScheme({
            db: this.#db,
            mimetypes: this.#mimetypes,
            schemes: this.#schemes,
            residency: this.#residency,
            functionality: this.#functionality,
        });
        this.#hostResourceCache = new HostResourceCache({
            dbPath: this.#hostPaths.hostCacheFile,
            loadTrees: () => loadDefaultHostSkillTrees(this.#nodeModulesPath, process.env),
            mimetypes: this.#mimetypes,
            weigh: contentWeight,
        });
        this.#engine = new Engine({
            db,
            lifecycle: this.#lifecycle,
            schemes: this.#schemes,
            mimetypes: this.#mimetypes,
            hostPaths: this.#hostPaths,
            weigh: contentWeight, // {§tokenomics}
            storageStatus: (args) => this.#storageAccounting.status(args),
            packetStorageStatus: (workspaceId, callerSessionId) =>
                this.#storageAccounting.packetStatus({
                    workspaceId,
                    ...(callerSessionId === undefined ? {} : { callerSessionId }),
                }),
            storageInvalidateFs: (projectRoot) => this.#storageAccounting.invalidateWorkspaceFs(projectRoot),
            checkStorageAdmission: (args) => this.#storageAccounting.checkWriteAdmission(args),
            noteStorageDeletion: (args) => this.#storageAccounting.noteContentDeletion(args),
            isStoragePressured: (workspaceId) => this.#storageAccounting.isPressured(workspaceId),
            beforeWorkspaceOperation: (workspaceId) => this.#workspaceFileRooms.beginWorkspaceOperation(workspaceId),
            afterWorkspaceExec: (workspaceId) => this.#workspaceFileRooms.syncWorkspaceFromDisk(workspaceId, "model"),
            hostResourceCache: (scheme, authority, tree) => (scheme === "skill" && this.#hostResourceCache.matchesTree(authority, tree) ? this.#hostResourceCache : null),
            resolveSessionFamilySelection: async ({ family, workspaceId, sessionId }) => {
                if (!this.#functionality.families().includes(family)) return null;
                return this.#functionality.resolveSessionSelection(family, workspaceId, sessionId);
            },
            streamEventNotify: (workspaceId, event) => this.notifyStreamEvent(workspaceId, event),
            operationSettledNotify: (workspaceId, logEntryId) => this.#drains.operationSettled(workspaceId, logEntryId),
            reasoningEventNotify: (workspaceId, event) => this.notifyReasoningEvent(workspaceId, event),
            wakeSessionNotify: (payload) => this.#drains.notifyWakeSession(payload),
            injectSession: (args) => this.#delivery.injectSession(args),
            resolveCausalActors: (args) => this.readSessionCausalActors(args),
            resolvePersona: async (workspaceId, personaName) => {
                const personas = await (this.#personaReader?.(workspaceId) ?? Promise.resolve([]));
                return personas.find((p) => p.name === personaName) ?? null;
            },
            collectProviderMetadata: (context) => this.#collectProviderMetadata(context),
            preflightSpawn: (args) => this.#delivery.preflightSpawn(args),
            withWorkspaceTurn: (workspaceId, sessionId, run, signal) =>
                this.#workspaceGate.withTurn(workspaceId, sessionId, run, signal),
            // {§functionality-inspection}
            workspaceTurnStarting: async ({ workspaceId }) => {
                const { generation } = this.#syncEnvironment();
                if (this.#workspaceEnvGenerations.get(workspaceId) !== generation) {
                    await this.#hostResourceCache.refreshSources();
                    await this.#functionality.refreshAllIfChanged({ workspaceId }, { gate: "none" });
                    this.#workspaceEnvGenerations.set(workspaceId, generation);
                } else {
                    for (const family of ["mcp", "skills"] as const) {
                        if (this.#functionality.families().includes(family)) {
                            await this.#functionality.refresh(family, { workspaceId }, { gate: "none", ifChanged: true });
                        }
                    }
                }
                await this.#functionality.refreshChanged({ workspaceId });
                return [];
            },
            cancelSession: async (sessionId, reason) => this.#drains.cancelSessionTree(sessionId, reason),
            // {§membership-auto-add} (#1717): announce only files that actually materialized as workspace members.
            admitMembers: async (identity, files) => {
                try {
                    const result = await this.#functionality.invoke("members", "add", { files }, identity, "operation");
                    if (result.status >= 400) return [];
                    const materialized: string[] = [];
                    for (const file of files) {
                        const member = await db.crud_get_member_sig.get<{ synced_sig: string | null }>({
                            workspace_id: identity.workspaceId,
                            scheme: "file",
                            authority: "",
                            pathname: file,
                        });
                        if (member !== undefined) materialized.push(file);
                    }
                    return materialized;
                } catch (cause) {
                    if (cause instanceof OperationFailureError && cause.result.status < 500) return [];
                    throw cause;
                }
            },
            noticeNotify: (workspaceId, payload) => this.notifyNotice(workspaceId, payload),
            loopPacketNotify: (workspaceId, payload) => {
                this.#notifications.emitRuntimeStream(workspaceId, "loop/packet", payload);
            },
            fileChangedNotify: (payload) => {
                this.#notifications.broadcast({ workspaceId: payload.workspaceId }, "xyz.plurnk.workspace.file-changed", payload);
                this.#workspaceFileRooms.onFileChanged(payload);
            },
            entryChangedNotify: (payload) => {
                this.#notifications.broadcast({ workspaceId: payload.workspaceId }, "xyz.plurnk.workspace.entry-changed", payload);
            },
        });
        this.#workspaceFiles = new WorkspaceFiles({
            db,
            mimetypes: this.#mimetypes,
            hostPaths: this.#hostPaths,
            storageAccounting: this.#storageAccounting,
            warmWorkspaceDerivations: (workspaceId, signal) => this.#engine.warmWorkspaceDerivations(workspaceId, signal),
            notifyFileChanged: (payload) => {
                this.#notifications.broadcast({ workspaceId: payload.workspaceId }, "xyz.plurnk.workspace.file-changed", payload);
                this.#workspaceFileRooms.onFileChanged(payload);
            },
        });
        this.#workspaceFileRooms = new WorkspaceFileRooms({
            workspaceFiles: this.#workspaceFiles,
            noteActivity: () => this.noteActivity(),
            notifyFileChanged: (payload) => {
                this.#notifications.broadcast({ workspaceId: payload.workspaceId }, "xyz.plurnk.workspace.file-changed", payload);
            },
        });
        this.#drains = new DrainSupervisor({
            db,
            engine: this.#engine,
            lifecycle: this.#lifecycle,
            runLoop: (args) => this.#runDrainLoop(args),
            hasActiveStreams: (sessionId) => this.#sessionHasActiveStreams(sessionId),
            readSystemPrompt: () => readInstructionsSystem(), // {§packet-inject}
            resolvePassiveProvider: (workspaceId, sessionId, loopId) => {
                this.#syncEnvironment();
                return this.#sessionModels.optionalProviderForPassiveFit(workspaceId, sessionId, loopId);
            },
            emitLogEntry: async (workspaceId, logEntryId) => {
                await this.#emitCommittedLogEntry(workspaceId, logEntryId);
            },
            readSessionSummary: async (workspaceId, sessionId) => {
                const overview = await this.readSessionOverview({
                    workspaceId,
                    sessionId,
                    limit: 1,
                    excerptChars: NotificationsEndpoint.excerptChars(),
                });
                return overview.sessions[0] ?? null;
            },
            readLoopActors: (workspaceId, sessionId, loopId) =>
                this.readSessionCausalActors({ workspaceId, sessionId, loopId }),
            emit: (workspaceId, method, params) => {
                if (method === "xyz.plurnk.notice.event") {
                    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- method narrowed to "xyz.plurnk.notice.event"
                    this.notifyNotice(workspaceId, params as DaemonNotificationPayloadMap["xyz.plurnk.notice.event"]);
                    return;
                }
                this.#notifications.broadcast({ workspaceId }, method, params);
            },
        });
        this.#engine.onProposalPending((event) => {
            const { workspaceId, ...proposal } = event;
            this.#notifications.broadcast({ workspaceId }, "xyz.plurnk.loop.proposal", proposal);
        });
        this.#engine.onClientInteractionPending((event) => {
            const { workspaceId, ...interaction } = event;
            this.#notifications.broadcast({ workspaceId }, "xyz.plurnk.loop.interaction", interaction);
        });
        this.#engine.onGateSettled((event) => {
            const { workspaceId, ...settled } = event;
            this.#notifications.broadcast({ workspaceId }, "xyz.plurnk.loop.gate-settled", settled);
        });
        this.#sessionModels = new SessionModels({
            db: this.#db,
            provider: this.#provider,
            policyChanged: (sessionId) => this.#announceSessionPolicy(sessionId),
            sessionCurationOverflow: (sessionId, selectedProvider) =>
                this.#engine.sessionCurationOverflow(sessionId, selectedProvider),
            serviceOwnedKeys: () => this.#configService.serviceOwnedKeys(),
            workspaceOwnedKeys: (workspaceId) => this.#configService.workspaceOwnedKeys(workspaceId),
            hostEnv: () => this.#configService.hostEnv(),
        });
        this.#delivery = new MessageDelivery({
            db,
            sessionModels: this.#sessionModels,
            mimetypes: this.#mimetypes,
            inject: (args) => this.inject(args),
            sessionCreated: (workspaceId, sessionId) => this.#places.announceSessionCreated(workspaceId, sessionId),
            assertStorageWrite: (args) => this.#storageAccounting.assertWriteAdmitted(args),
            resolvePersona: async (workspaceId, personaName) => {
                const personas = await (this.#personaReader?.(workspaceId) ?? Promise.resolve([]));
                return personas.find((p) => p.name === personaName) ?? null;
            },
            onSessionInjected: async ({ workspaceId, sourceSessionId, sourceLoopId, targetSessionId, explicitActor }) => {
                if (sourceSessionId === targetSessionId && explicitActor === undefined) return;
                const targetKey = `${workspaceId}:${targetSessionId}`;
                const targetOpen = await this.#readActiveOpenExteriorActors(workspaceId, targetSessionId);
                if (explicitActor !== undefined && !isDefaultExteriorActor(explicitActor.id)) {
                    const normalized = projectExteriorActorProfile(explicitActor);
                    if (normalized !== undefined) {
                        this.#sessionCausalActors.set(
                            targetKey,
                            normalizeExteriorActorProfiles([...targetOpen, normalized]),
                        );
                    }
                    return;
                }
                const parentActors = await this.readSessionCausalActors({
                    workspaceId,
                    sessionId: sourceSessionId,
                    loopId: sourceLoopId,
                });
                if (parentActors.length > 0) {
                    this.#sessionCausalActors.set(
                        targetKey,
                        normalizeExteriorActorProfiles([...targetOpen, ...parentActors]),
                    );
                } else if (targetOpen.length === 0) {
                    this.#sessionCausalActors.delete(targetKey);
                }
            },
        });
        this.#reads = new ClientReads({
            db: this.#db,
            engine: this.#engine,
            workspaceGate: this.#workspaceGate,
            residency: this.#residency,
            mimetypes: this.#mimetypes,
            hasSkillTreeSource: () => this.#skillTreeSource !== null,
            readSkillFileBytes: (args) => this.readSkillFileBytes(args),
        });
        this.#configService = new ConfigService({
            db: this.#db,
            hostPaths: this.#hostPaths,
            bridge: configBridge ?? null,
            sessionDelegate: {
                read: async (workspaceId, sessionId) => {
                    const [modelState, proposalState, session, visibility] = await Promise.all([
                        this.#sessionModels.readSessionConfigOverrides({ workspaceId, sessionId }),
                        readSessionPolicy(this.#db, this.#sessionModels, workspaceId, sessionId),
                        this.#places.readSession({ workspaceId, identity: { id: sessionId } }),
                        this.#places.readSessionVisibilityOverride({ workspaceId, sessionId }),
                    ]);
                    return {
                        modelSelector: modelState.modelSelector,
                        childSelector: modelState.childSelector,
                        persona: session?.persona ?? null,
                        explicitEffort: modelState.explicitEffort,
                        proposalPolicy: proposalState.policy,
                        visibility,
                    };
                },
                setModel: async (workspaceId, sessionId, selector) => {
                    await this.setSessionModel({ workspaceId, sessionId, selector });
                },
                unsetModel: (workspaceId, sessionId) =>
                    this.#sessionModels.unsetSessionModel({ workspaceId, sessionId }),
                setChildModel: async (workspaceId, sessionId, selector) => {
                    await this.setSessionChildModel({ workspaceId, sessionId, selector });
                },
                unsetChildModel: async (workspaceId, sessionId) => {
                    const before = await this.#sessionModels.readSessionConfigOverrides({ workspaceId, sessionId });
                    if (before.childSelector === null) return false;
                    await this.setSessionChildModel({ workspaceId, sessionId, selector: null });
                    return true;
                },
                setPersona: async (workspaceId, sessionId, persona) => {
                    await this.setSessionPersona({
                        workspaceId,
                        sessionId,
                        persona: persona.length === 0 || persona === "none" ? null : persona,
                    });
                },
                unsetPersona: async (workspaceId, sessionId) => {
                    const before = await this.#places.readSession({ workspaceId, identity: { id: sessionId } });
                    if (before?.persona === undefined) return false;
                    await this.setSessionPersona({ workspaceId, sessionId, persona: null });
                    return true;
                },
                setEffort: async (workspaceId, sessionId, effort) => {
                    await this.setSessionEffort({ workspaceId, sessionId, effort });
                },
                unsetEffort: (workspaceId, sessionId) =>
                    this.#sessionModels.unsetSessionEffort({ workspaceId, sessionId }),
                setProposalPolicy: async (workspaceId, sessionId, policy) => {
                    await this.setSessionProposalPolicy({ workspaceId, sessionId, policy });
                },
                unsetProposalPolicy: async (workspaceId, sessionId) => {
                    const before = await readSessionPolicy(this.#db, this.#sessionModels, workspaceId, sessionId);
                    if (before.policy === null) return false;
                    await this.setSessionProposalPolicy({ workspaceId, sessionId, policy: null });
                    return true;
                },
                setVisibility: async (workspaceId, sessionId, visibility) => {
                    await this.setSessionVisibility({ workspaceId, sessionId, visibility });
                },
                unsetVisibility: (workspaceId, sessionId) =>
                    this.#places.unsetSessionVisibilityOverride({ workspaceId, sessionId }),
            },
            onServiceConfigChanged: () => this.reloadEnvironmentNow({ force: true, hydrateServiceConfig: false, broadcastReload: false }),
            onConfigChanged: async (event) => {
                if (
                    event.scope === "workspace"
                    && event.key === "PLURNK_SERVICE_ROOTS"
                    && event.workspaceId !== null
                ) {
                    this.#workspaceEnvGenerations.set(event.workspaceId, -1);
                    if (this.isWorkspaceResident(event.workspaceId)) {
                        try {
                            await this.#functionality.refreshAllIfChanged(
                                { workspaceId: event.workspaceId },
                                { gate: "try" },
                            );
                            this.#workspaceEnvGenerations.set(
                                event.workspaceId,
                                this.#syncEnvironment().generation,
                            );
                        } catch (cause) {
                            if (!(cause instanceof OperationFailureError && cause.result.status === 409)) {
                                throw cause;
                            }
                        }
                    }
                }
                this.#notifications.broadcast(
                    event.workspaceId === null ? "all" : { workspaceId: event.workspaceId },
                    "xyz.plurnk.config.changed",
                    event,
                );
            },
        });
        for (const action of this.#configService.actions()) {
            this.registerModuleAction(action);
        }
        this.#places = new WorkspacePlaces({
            db: this.#db,
            hostPaths: this.#hostPaths,
            engine: () => this.#engine,
            sessionModels: () => this.#sessionModels,
            storageAccounting: () => this.#storageAccounting,
            workspaceStorage: this.#storage,
            evictWorkspace: (workspaceId) => this.#residency.evict(workspaceId),
            parseWorkspaceConfig: (raw) => this.#configService.parseWorkspaceCreateConfig(raw),
            writeWorkspaceSecrets: (workspaceId, secrets) =>
                this.#configService.writeWorkspaceSecrets(workspaceId, secrets),
            resolvePersona: async (workspaceId, personaName) => {
                const personas = await (this.#personaReader?.(workspaceId) ?? Promise.resolve([]));
                return personas.find((p) => p.name === personaName) ?? null;
            },
            personaPolicyChanged: (sessionId, override) => this.#announceSessionPolicy(sessionId, override),
            broadcast: (target, method, params) => this.#notifications.broadcast(target, method, params),
        });
        this.#clientOperations = new ClientOperations({
            db,
            engine: this.#engine,
            schemes: this.#schemes,
            mimetypes: this.#mimetypes,
            storageAccounting: this.#storageAccounting,
            notifyStreamEvent: (workspaceId, event) => this.notifyStreamEvent(workspaceId, event),
            notifyEntryChanged: (payload) =>
                this.#notifications.broadcast({ workspaceId: payload.workspaceId }, "xyz.plurnk.workspace.entry-changed", payload),
            residency: this.#residency,
            workspaceGate: this.#workspaceGate,
            assertModelSession: (workspaceId, sessionId) =>
                this.#sessionModels.assertModelSession(workspaceId, sessionId),
            assertSessionOwned: (workspaceId, sessionId) => this.#places.assertSessionOwned(workspaceId, sessionId),
            emitLogEntry: async (workspaceId, logEntryId) => {
                await this.#emitCommittedLogEntry(workspaceId, logEntryId);
            },
        });
    }

    #emitCommittedLogEntry(workspaceId: number, logEntryId: number): Promise<void> {
        return emitCommittedLogEntry(this.#db, this.#notifications, workspaceId, logEntryId);
    }

    #syncEnvironment(options?: { readonly force?: boolean }): { readonly generation: number } {
        const result = this.#reloadEnvironment?.(options) ?? { generation: 0 };
        if (result.generation > 0) {
            ProviderInstantiate.advanceGeneration(result.generation);
            return result;
        }
        if (options?.force) {
            return { generation: ProviderInstantiate.advanceGeneration() };
        }
        return result;
    }

    async reloadEnvironmentNow(options: {
        readonly force?: boolean;
        readonly hydrateServiceConfig?: boolean;
        readonly broadcastReload?: boolean;
    } = {}): Promise<void> {
        if (options.force && options.hydrateServiceConfig !== false) {
            await this.#configService.hydrate({ notify: false });
        }
        const { generation } = this.#syncEnvironment(options);
        if (!this.#started) return;
        await this.#hostResourceCache.refreshSources();
        await this.#storageAccounting.applySqliteLimits();
        for (const workspaceId of this.#residency.activeWorkspaceIds()) {
            if (!options.force && this.#workspaceEnvGenerations.get(workspaceId) === generation) continue;
            try {
                await this.#functionality.refreshAllIfChanged({ workspaceId }, { gate: "try" });
                this.#workspaceEnvGenerations.set(workspaceId, generation);
            } catch (cause) {
                if (cause instanceof OperationFailureError && cause.result.status === 409) continue;
                throw cause;
            }
        }
        if (options.force) {
            await this.#modules.reload();
            if (options.broadcastReload !== false) {
                this.#notifications.broadcast("all", "xyz.plurnk.config.changed", {
                    workspaceId: null,
                    scope: "service",
                    key: "*",
                });
            }
        }
    }

    async #runDrainLoop({
        workspaceId,
        sessionId,
        loopId,
        maxTurns,
        prompt,
        systemPrompt,
        signal,
        onSettled,
    }: DrainRunLoopArgs): Promise<DrainRunLoopResult> {
        this.#syncEnvironment();
        await this.#sessionModels.assertModelSession(workspaceId, sessionId);
        const releaseCapabilities = await this.#residency.acquire(workspaceId);
        try {
            await this.#residency.reconcile(workspaceId);
            const { provider: loopProvider, fallbackProviders, childProvider } = await this.#sessionModels.providersForLoop(loopId, workspaceId, sessionId);
            return await this.#engine.runLoop({
                provider: loopProvider,
                fallbackProviders,
                childProvider,
                resolveProviders: () => {
                    this.#syncEnvironment();
                    return this.#sessionModels.providersForLoop(loopId, workspaceId, sessionId);
                },
                workspaceId,
                sessionId,
                loopId,
                maxTurns,
                messages: [
                    { role: "system", content: systemPrompt },
                    { role: "user", content: prompt },
                ],
                signal,
                onSettled,
            });
        } finally {
            releaseCapabilities();
        }
    }

    subscribeToEvents(handler: ApplicationEventHandler, filter?: NotificationFilter): () => void {
        return this.#notifications.subscribeToEvents(handler, filter);
    }

    subscribeToRuntimeStream(handler: ApplicationRuntimeStreamHandler): () => void {
        return this.#notifications.subscribeToRuntimeStream(handler);
    }

    replayNotifications(args: {
        readonly lastEventId: string;
        readonly filter?: NotificationFilter;
    }): NotificationReplayResult {
        return this.#notifications.replay(args);
    }

    registerSessionOwner(workspaceId: number, owner: SessionOwner): Promise<void> {
        return this.#places.registerSessionOwner(workspaceId, owner);
    }

    readSessionOwner(args: { readonly workspaceId: number; readonly sessionId: number }): Promise<SessionOwner> {
        return this.#places.readSessionOwner(args);
    }

    claimSessionOwner(args: {
        readonly workspaceId: number;
        readonly sessionId: number;
        readonly owner: string;
        readonly posture?: { readonly interactive: boolean; readonly tools: readonly string[] };
    }): Promise<SessionOwner> {
        return this.#places.claimSessionOwner(args);
    }

    acquireSessionControl(args: {
        readonly workspaceId: number;
        readonly sessionId: number;
        readonly controllerId: string;
        readonly owner: string;
        readonly interactive: boolean;
        readonly tools: readonly string[];
    }): Promise<SessionOwner> {
        return this.#places.acquireSessionControl(args);
    }

    releaseSessionControl(args: {
        readonly controllerId: string;
        readonly workspaceId?: number;
        readonly sessionId?: number;
    }): Promise<void> {
        return this.#places.releaseSessionControl(args);
    }

    pendingProposals(workspaceId: number): Promise<ProposalProjection[]> {
        return readPendingProposals(this.#engine, workspaceId);
    }

    async resolveProposal(logEntryId: number, resolution: ProposalResolution, owner: ApplicationOwnerIdentity): Promise<void> {
        if (typeof owner?.workspaceId === "number" && Number.isSafeInteger(owner.workspaceId) && owner.workspaceId > 0) {
            await this.#workspaceFileRooms.flushWorkspace(owner.workspaceId);
        }
        return resolvePendingProposal(this.#db, this.#engine, logEntryId, resolution, owner);
    }

    pendingClientInteractions(workspaceId: number): Promise<ClientInteractionProjection[]> {
        return readPendingClientInteractions(this.#engine, workspaceId);
    }

    resolveClientInteraction(
        interactionId: number,
        resolution: ClientInteractionResolution,
        respondent: ApplicationOwnerIdentity,
        message?: { readonly body: string; readonly source: string; readonly envelope: Readonly<Record<string, unknown>> },
    ): Promise<void> {
        return resolvePendingClientInteraction(this.#engine, interactionId, resolution, respondent, message);
    }

    async readMessages(args: { workspaceId: number; sessionId: number; loopId?: number }): Promise<ApplicationMessage[]> {
        await this.#sessionModels.assertModelSession(args.workspaceId, args.sessionId);
        return MessageResources.read(this.#db, args);
    }

    async readInbox(args: { workspaceId: number; sessionId: number }): Promise<ApplicationInboxMessage[]> {
        await this.#sessionModels.assertModelSession(args.workspaceId, args.sessionId);
        return MessageResources.inbox(this.#db, args);
    }

    async readOpenMessages(args: { workspaceId: number; sessionId: number }): Promise<ApplicationInboxMessage[]> {
        await this.#sessionModels.assertModelSession(args.workspaceId, args.sessionId);
        return MessageResources.open(this.#db, args);
    }

    async messageAdmission(args: { workspaceId: number; address: string; body: string }): Promise<"new" | "accepted"> {
        const workspaceId = ClientInput.assertId("messageAdmission", "workspaceId", args.workspaceId);
        return await MessageResources.admission(this.#db, workspaceId, args.address, args.body);
    }

    static #extractExteriorActorFromSourceAndActor(
        source: string | null | undefined,
        actor: unknown,
    ): ExteriorActorProfile | undefined {
        const projected = projectExteriorActorProfile(actor);
        if (projected !== undefined && !isDefaultExteriorActor(projected.id)) {
            return projected;
        }
        if (typeof source === "string" && (source.startsWith("acp://") || source.startsWith("mcp://"))) {
            const parsed = parseExteriorActor(source);
            if (parsed !== null && !isDefaultExteriorActor(parsed.id)) {
                return {
                    id: parsed.id,
                    handle: parsed.handle,
                    ...(parsed.name !== undefined ? { name: parsed.name } : {}),
                };
            }
        }
        return undefined;
    }

    async #readActiveOpenExteriorActors(
        workspaceId: number,
        sessionId: number,
    ): Promise<readonly ExteriorActorProfile[]> {
        const openMessages = await MessageResources.open(this.#db, { workspaceId, sessionId }).catch(() => []);
        const collected: ExteriorActorProfile[] = [];
        for (const msg of openMessages) {
            if (msg.lifecycle !== "queued" && msg.lifecycle !== "running" && msg.lifecycle !== "parked") {
                continue;
            }
            const actor = Daemon.#extractExteriorActorFromSourceAndActor(msg.source, msg.actor);
            if (actor !== undefined) collected.push(actor);
        }
        return normalizeExteriorActorProfiles(collected);
    }

    async readSessionCausalActors(args: {
        readonly workspaceId: number;
        readonly sessionId: number;
        readonly loopId?: number;
    }): Promise<readonly ExteriorActorProfile[]> {
        const { workspaceId, sessionId, loopId } = args;
        if (
            !Number.isSafeInteger(workspaceId) ||
            workspaceId <= 0 ||
            !Number.isSafeInteger(sessionId) ||
            sessionId <= 0
        ) {
            return [];
        }
        if (loopId !== undefined && (!Number.isSafeInteger(loopId) || loopId <= 0)) {
            return [];
        }
        const openMessages = await MessageResources.open(this.#db, { workspaceId, sessionId }).catch(() => []);
        const relevantOpen = openMessages.filter((msg) =>
            loopId !== undefined
                ? msg.loopId === loopId
                : msg.lifecycle === "queued" || msg.lifecycle === "running" || msg.lifecycle === "parked",
        );
        const openActors: ExteriorActorProfile[] = [];
        for (const msg of relevantOpen) {
            const actor = Daemon.#extractExteriorActorFromSourceAndActor(msg.source, msg.actor);
            if (actor !== undefined) openActors.push(actor);
        }
        if (openActors.length > 0) {
            return normalizeExteriorActorProfiles(openActors);
        }

        const activeRows = await this.#db.session_active_loop_messages
            .all<{ source: string | null; evidence: string; loop_id: number; loop_status: number }>({
                workspace_id: workspaceId,
                session_id: sessionId,
                loop_id: loopId ?? null,
            })
            .catch(() => []);
        const loopActors: ExteriorActorProfile[] = [];
        let sawUnattendedNonSessionSource = false;
        for (const row of activeRows) {
            let evidenceActor: unknown;
            try {
                const parsed: unknown = JSON.parse(row.evidence);
                if (isRecord(parsed)) evidenceActor = parsed.actor;
            } catch {
                evidenceActor = undefined;
            }
            const actor = Daemon.#extractExteriorActorFromSourceAndActor(row.source, evidenceActor);
            if (actor !== undefined) {
                loopActors.push(actor);
            } else if (!(typeof row.source === "string" && row.source.startsWith("session://"))) {
                sawUnattendedNonSessionSource = true;
            }
        }
        if (loopActors.length > 0) {
            return normalizeExteriorActorProfiles(loopActors);
        }
        if (sawUnattendedNonSessionSource) {
            return [];
        }
        return this.#sessionCausalActors.get(`${workspaceId}:${sessionId}`) ?? [];
    }

    async runLoop(args: {
        workspaceId: number;
        sessionId: number;
        loopId?: number;
        prompt: string;
        kind?: "message" | "event";
        source?: string;
        messageAddress?: string;
        actor?: ExteriorActorProfile;
        attachments?: readonly MessageResource[];
        envelope?: Readonly<Record<string, unknown>>;
        maxTurns?: number;
        openPaths?: string[];
        selector?: string;
        childSelector?: string | null;
        proposalPolicy?: ProposalPolicy | null;
        reply?: boolean;
        wake?: boolean;
        outputSchema?: JsonSchema;
        traceContext?: TraceContextCarrier;
        principal?: ApplicationCallerPrincipal;
    }): Promise<SchemeResult & { action: "injected_next_turn" | "enqueued_new_loop" | "published_passive"; loopId: number; turnSeq?: number }> {
        this.#syncEnvironment();
        const { principal, ...deliveryArgs } = args;
        if (
            typeof args.workspaceId === "number" &&
            Number.isSafeInteger(args.workspaceId) &&
            args.workspaceId > 0 &&
            typeof args.sessionId === "number" &&
            Number.isSafeInteger(args.sessionId) &&
            args.sessionId > 0
        ) {
            const key = `${args.workspaceId}:${args.sessionId}`;
            if (principal !== undefined && typeof principal.subject === "string" && principal.subject.trim().length > 0) {
                if (principal.expiresAt !== undefined && principal.expiresAt <= Date.now()) {
                    this.#sessionPrincipals.delete(key);
                } else {
                    this.#sessionPrincipals.set(key, {
                        subject: principal.subject.trim(),
                        ...(typeof principal.idToken === "string" && principal.idToken.length > 0
                            ? { idToken: principal.idToken }
                            : {}),
                        ...(typeof principal.expiresAt === "number" && Number.isFinite(principal.expiresAt)
                            ? { expiresAt: principal.expiresAt }
                            : {}),
                    });
                }
            } else if (args.wake !== false && !(typeof args.source === "string" && args.source.startsWith("session://"))) {
                this.#sessionPrincipals.delete(key);
            }

            const incomingActor = Daemon.#extractExteriorActorFromSourceAndActor(args.source, args.actor);
            if (incomingActor !== undefined) {
                const openActors = await this.#readActiveOpenExteriorActors(args.workspaceId, args.sessionId);
                this.#sessionCausalActors.set(
                    key,
                    normalizeExteriorActorProfiles([...openActors, incomingActor]),
                );
            } else if (args.wake !== false && !(typeof args.source === "string" && args.source.startsWith("session://"))) {
                const openActors = await this.#readActiveOpenExteriorActors(args.workspaceId, args.sessionId);
                if (openActors.length > 0) {
                    this.#sessionCausalActors.set(key, openActors);
                } else {
                    this.#sessionCausalActors.delete(key);
                }
            }
        }
        return this.#delivery.runLoop(deliveryArgs);
    }

    async readSessionPrincipal(args: {
        readonly workspaceId: number;
        readonly sessionId: number;
    }): Promise<ApplicationCallerPrincipal | null> {
        const wsId = args.workspaceId;
        if (!Number.isSafeInteger(wsId) || wsId <= 0) return null;
        let curId: number | null = args.sessionId;
        const visited = new Set<number>();
        const now = Date.now();
        while (typeof curId === "number" && Number.isSafeInteger(curId) && curId > 0 && !visited.has(curId)) {
            visited.add(curId);
            const key = `${wsId}:${curId}`;
            const held = this.#sessionPrincipals.get(key);
            if (held !== undefined) {
                if (held.expiresAt !== undefined && held.expiresAt <= now) {
                    this.#sessionPrincipals.delete(key);
                } else {
                    return held;
                }
            }
            const session: ApplicationSessionProjection | null = await this.readSession({
                workspaceId: wsId,
                identity: { id: curId },
            }).catch(() => null);
            curId = session?.parentSessionId ?? null;
        }
        return null;
    }

    ensureRuntimeSession(workspaceId: number): Promise<number> {
        return this.#places.ensureRuntimeSession(workspaceId);
    }

    readWorkspaceProposalPolicy(args: { readonly workspaceId: number }): Promise<DaemonProposalPolicyResult> {
        this.#syncEnvironment();
        return readWorkspacePolicy(this.#db, args.workspaceId);
    }

    readSessionProposalPolicy(args: {
        readonly workspaceId: number;
        readonly sessionId: number;
    }): Promise<DaemonProposalPolicyResult> {
        this.#syncEnvironment();
        return readSessionPolicy(this.#db, this.#sessionModels, args.workspaceId, args.sessionId);
    }

    setSessionProposalPolicy(args: {
        readonly workspaceId: number;
        readonly sessionId: number;
        readonly policy: ProposalPolicy | null;
    }): Promise<DaemonProposalPolicyResult> {
        this.#syncEnvironment();
        return setSessionPolicy({
            db: this.#db,
            engine: this.#engine,
            sessionModels: this.#sessionModels,
            announceSessionPolicy: (sessionId) => this.#announceSessionPolicy(sessionId),
            ...args,
        });
    }

    setWorkspaceProposalPolicy(args: {
        readonly workspaceId: number;
        readonly policy: ProposalPolicy | null;
    }): Promise<DaemonProposalPolicyResult> {
        this.#syncEnvironment();
        return setWorkspacePolicy(this.#db, args.workspaceId, args.policy);
    }

    // {§session-model-selection}
    readSessionModel(args: { workspaceId: number; sessionId: number }): Promise<{ model: ModelRoute | null; childModel: ModelRoute | null }> {
        this.#syncEnvironment();
        return this.#sessionModels.readSessionModel(args);
    }

    setSessionModel(args: { workspaceId: number; sessionId: number; selector: string; effort?: unknown }): Promise<ModelRoute> {
        this.#syncEnvironment();
        return this.#sessionModels.setSessionModel(args);
    }

    readSessionEffort(args: { workspaceId: number; sessionId: number }): Promise<{ effort: Effort | null; source: EffortSource; supportedEfforts: readonly Effort[] }> {
        this.#syncEnvironment();
        return this.#sessionModels.readSessionEffort(args);
    }

    setSessionEffort(args: { workspaceId: number; sessionId: number; effort: unknown }): Promise<{ effort: Effort; source: "explicit"; supportedEfforts: readonly Effort[] }> {
        this.#syncEnvironment();
        return this.#sessionModels.setSessionEffort(args);
    }

    setSessionChildModel(args: { workspaceId: number; sessionId: number; selector: string | null }): Promise<ModelRoute | null> {
        this.#syncEnvironment();
        return this.#sessionModels.setSessionChildModel(args);
    }

    // {§functionality-model-projection}
    async settleFunctionality(workspaceId?: number): Promise<void> {
        await this.#functionality.settle(workspaceId);
    }

    executorTags(workspaceId: number): readonly string[] {
        return this.#engine.executorTags(workspaceId);
    }

    dispatchClientAction(args: {
        workspaceId: number;
        actor: string;
        contextSessionId?: number;
        capabilityScope?: readonly string[] | null;
        statements: PlurnkStatement[];
        onLoop?: (loop: { sessionId: number; loopId: number }) => void;
    }): Promise<Array<{ status: number; [key: string]: unknown }>> {
        this.#syncEnvironment();
        return this.#clientOperations.dispatchClientAction(args);
    }

    cancelLoop(args: { workspaceId: number; loopId: number; reason?: string }): Promise<boolean> {
        return this.#clientOperations.cancelLoop(args);
    }

    cancelStream(args: {
        readonly workspaceId: number;
        readonly sessionId: number;
        readonly entryId?: number;
        readonly target?: string;
        readonly coordinate?: string;
    }): Promise<boolean> {
        return this.#clientOperations.cancelStream(args);
    }

    listProviders(): { readonly aliases: ApplicationProviderAlias[] };
    listProviders(args?: { readonly workspaceId?: number }):
        | { readonly aliases: ApplicationProviderAlias[] }
        | Promise<{ readonly aliases: ApplicationProviderAlias[] }>;
    listProviders(args?: { readonly workspaceId?: number }):
        | { readonly aliases: ApplicationProviderAlias[] }
        | Promise<{ readonly aliases: ApplicationProviderAlias[] }> {
        this.#syncEnvironment();
        return this.#sessionModels.listProviders(args);
    }

    listModels(query: ModelCatalogQuery): ModelCatalogPage;
    listModels(query: ModelCatalogQuery, args?: { readonly workspaceId?: number }): ModelCatalogPage | Promise<ModelCatalogPage>;
    listModels(query: ModelCatalogQuery, args?: { readonly workspaceId?: number }): ModelCatalogPage | Promise<ModelCatalogPage> {
        this.#syncEnvironment();
        return this.#sessionModels.listModels(query, args);
    }

    async listModelProviders(args?: { readonly workspaceId?: number }): Promise<ModelProvidersResult> {
        this.#syncEnvironment();
        if (args?.workspaceId === undefined) {
            const serviceEntries = await this.#configService.loadServiceEntries();
            return listModelProviders(process.env, (key) => this.#configService.inspectServiceKey(key, serviceEntries));
        }
        const checkedWsId = ClientInput.assertId("models.providers", "workspaceId", args.workspaceId);
        await this.#configService.assertWorkspaceExists(checkedWsId);
        const [wsEnv, workspaceEntries, serviceEntries] = await Promise.all([
            WorkspaceConfig.resolve(this.#db, checkedWsId),
            this.#configService.loadWorkspaceEntries(checkedWsId),
            this.#configService.loadServiceEntries(),
        ]);
        return listModelProviders(wsEnv, (key) =>
            this.#configService.inspectWorkspaceKey(key, workspaceEntries, serviceEntries),
        );
    }

    // {§mcp-server-definition}
    listClientDisplayCapabilities(): Promise<ClientDisplayCapabilities> {
        return listDaemonClientDisplayCapabilities(this.#schemes, this.#mimetypes);
    }

    async listWorkspaces(
        query: { readonly archived?: boolean; readonly scopes?: readonly string[] } = {},
    ): ReturnType<ApplicationPort["listWorkspaces"]> {
        const rows = await this.#places.listWorkspaces(
            query.archived === undefined ? {} : { archived: query.archived },
        );
        if (!("scopes" in query)) {
            return rows;
        }
        const capabilities = evaluatePrincipalFromCredentials(query.scopes, this.credentials);
        return await filterWorkspacesForPrincipal(rows, capabilities, { home: this.#hostPaths.home });
    }

    async listPersonas(args: { readonly workspaceId: number }): Promise<readonly ApplicationPersonaProjection[]> {
        const workspaceId = ClientInput.assertId("workspace.personas.list", "workspaceId", args.workspaceId);
        return await (this.#personaReader?.(workspaceId) ?? Promise.resolve([]));
    }

    async #refreshResidentSessionSelections(workspaceId: number): Promise<void> {
        if (!this.#residency.activeWorkspaceIds().includes(workspaceId)) return;
        for (const family of ["mcp", "skills"] as const) {
            if (!this.#functionality.families().includes(family)) continue;
            try {
                await this.#functionality.refresh(family, { workspaceId }, { gate: "try", ifChanged: true });
            } catch (cause) {
                if (cause instanceof OperationFailureError && cause.result.status === 409) continue;
                throw cause;
            }
        }
    }

    async setSessionPersona(args: {
        readonly workspaceId: number;
        readonly sessionId: number;
        readonly persona: string | null;
    }): Promise<{ readonly persona: string | null }> {
        this.#syncEnvironment();
        const result = await this.#places.setSessionPersona(args);
        await this.#refreshResidentSessionSelections(args.workspaceId);
        return result;
    }

    listSessions(workspaceId: number, query: ApplicationSessionQuery = {}): Promise<ApplicationSessionProjection[]> {
        return this.#places.listSessions(workspaceId, query);
    }

    readSession(args: { workspaceId: number; identity: ApplicationSessionIdentity }): Promise<ApplicationSessionProjection | null> {
        return this.#places.readSession(args);
    }

    sessionAccounting(args: { workspaceId: number; sessionId: number }): Promise<ProviderAccounting> {
        return this.#places.sessionAccounting(args);
    }

    sessionGauge(args: { workspaceId: number; sessionId: number }): Promise<ApplicationGauge> {
        return this.#places.sessionGauge(args);
    }

    listSessionLoops(args: { workspaceId: number; sessionId: number }): Promise<ApplicationLoopProjection[]> {
        return this.#places.listSessionLoops(args);
    }

    readSessionOverview(args: {
        readonly workspaceId?: number;
        readonly sessionId?: number;
        readonly limit: number;
        readonly excerptChars: number;
    }): Promise<ApplicationSessionOverview> {
        return this.#places.readSessionOverview(args);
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
                db: this.#db,
                dbPath: this.#dbPath,
                hostPaths: this.#hostPaths,
                storageAccounting: this.#storageAccounting,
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
        await this.#drains.awaitTerminalDrains(args.signal);
        return openDaemonShareExport(this.#dbPath, {
            ...args,
            serviceVersion: this.serviceVersion,
        });
    }

    // {§startup-admission}
    async updateService(): Promise<ApplicationServiceUpdateResult> {
        return await ServiceUpdater.run({ hostPaths: this.#hostPaths });
    }

    listPrompts(workspaceId: number, limit?: number, sessionId?: number): Promise<string[]> {
        return this.#places.listPrompts(workspaceId, limit, sessionId);
    }

    // {§methods-workspace-create}
    async activateWorkspace(args: { readonly workspaceId: number }): Promise<void> {
        this.#syncEnvironment();
        const workspaceId = ClientInput.assertId("workspace.activate", "workspaceId", args.workspaceId);
        const release = await this.#residency.acquire(workspaceId);
        release();
    }

    // {§module-workspace-residency}
    isWorkspaceResident(workspaceId: number): boolean {
        return this.#residency.isActive(ClientInput.assertId("workspace.resident", "workspaceId", workspaceId));
    }

    workspacePreparationStatus(workspaceId: number): readonly FunctionalityPreparationActivity[] {
        return this.#functionality.preparationStatus(
            ClientInput.assertId("workspace preparation", "workspaceId", workspaceId),
        );
    }

    workspaceDerivationStatus(workspaceId: number): WorkspaceDerivationStatus | null {
        return this.#engine.workspaceDerivationStatus(
            ClientInput.assertId("workspace.derivation", "workspaceId", workspaceId),
        );
    }

    // {§operator-config-workspace-settings}
    daemonPolicy(args?: { readonly scopes?: readonly string[] }): ApplicationDaemonPolicy {
        this.#syncEnvironment();
        const base = computeDaemonPolicy(this.#hostPaths, this.#functionality, this.#configService);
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
        return this.#places.createWorkspace(args);
    }

    attachWorkspace(args: Parameters<ApplicationPort["attachWorkspace"]>[0]): Promise<ClientEnvelope> {
        this.#syncEnvironment();
        return this.#places.attachWorkspace(args);
    }

    readSessionReference(args: Parameters<ApplicationPort["readSessionReference"]>[0]): Promise<Awaited<ReturnType<ApplicationPort["readSessionReference"]>>> {
        return this.#places.readSessionReference(args);
    }

    ensureSessionReference(args: Parameters<ApplicationPort["ensureSessionReference"]>[0]): Promise<Awaited<ReturnType<ApplicationPort["ensureSessionReference"]>>> {
        return this.#places.ensureSessionReference(args);
    }

    bindSessionReference(args: Parameters<NonNullable<ApplicationPort["bindSessionReference"]>>[0]): Promise<Awaited<ReturnType<NonNullable<ApplicationPort["bindSessionReference"]>>>> {
        return this.#places.bindSessionReference(args);
    }

    unbindSessionReference(args: Parameters<NonNullable<ApplicationPort["unbindSessionReference"]>>[0]): Promise<boolean> {
        return this.#places.unbindSessionReference(args);
    }

    listSessionReferences(args: Parameters<ApplicationPort["listSessionReferences"]>[0]): Promise<string[]> {
        return this.#places.listSessionReferences(args);
    }

    async rewindSession(args: {
        readonly workspaceId: number;
        readonly sessionId: number;
        readonly actor: string;
        readonly cursorId: string;
    }): Promise<RewindReport> {
        const workspaceId = ClientInput.assertId("session.rewind", "workspaceId", args.workspaceId);
        const sessionId = ClientInput.assertId("session.rewind", "sessionId", args.sessionId);
        const actor = ClientInput.assertActor("session.rewind", args.actor);
        await this.#sessionModels.assertModelSession(workspaceId, sessionId);
        const { cursorId, throughId } = await Rewind.resolveCursor(this.#db, sessionId, args.cursorId);
        const resume = this.#drains.suspendSession(sessionId);
        try {
            await this.#drains.cancelSessionForRewind(sessionId, throughId, "session_rewound");
            const spawnedChildren = await this.#db.rewind_spawned_children_after.all<{ id: number }>({
                session_id: sessionId,
                through_id: throughId,
            });
            for (const child of spawnedChildren) {
                const subtree = await this.#db.place_session_subtree.all<{ id: number }>({
                    workspace_id: workspaceId,
                    session_id: child.id,
                });
                if (subtree.length === 0) continue;
                await this.#drains.cancelSessionTree(child.id, "session_rewound");
                await this.#drains.awaitSessionsDrained(subtree.map((s) => s.id));
                await this.#places.deleteSession({ workspaceId, sessionId: child.id });
            }
            return await this.#clientOperations.rewindSession({
                workspaceId,
                sessionId,
                actor,
                cursorId,
                throughId,
            });
        } finally {
            await resume();
        }
    }

    renameWorkspace(workspaceId: number, name: string): Promise<{ id: number; name: string }> {
        return this.#places.renameWorkspace(workspaceId, name);
    }

    async setWorkspaceArchived(args: { readonly workspaceId: number; readonly archived: boolean }): Promise<ApplicationWorkspaceArchiving> {
        if (args.archived && typeof args.workspaceId === "number" && Number.isSafeInteger(args.workspaceId) && args.workspaceId > 0) {
            await this.#workspaceFileRooms.closeWorkspace(args.workspaceId, true);
        }
        return this.#places.setWorkspaceArchived(args);
    }

    async deleteWorkspace(args: { readonly workspaceId: number; readonly deleteFiles?: boolean }): Promise<ApplicationWorkspaceDeletion> {
        this.#syncEnvironment();
        if (typeof args.workspaceId === "number" && Number.isSafeInteger(args.workspaceId) && args.workspaceId > 0) {
            await this.#workspaceFileRooms.closeWorkspace(args.workspaceId, false);
        }
        const deleted = await this.#places.deleteWorkspace(args);
        const prefix = `${deleted.id}:`;
        for (const key of this.#sessionPrincipals.keys()) {
            if (key.startsWith(prefix)) this.#sessionPrincipals.delete(key);
        }
        for (const key of this.#sessionCausalActors.keys()) {
            if (key.startsWith(prefix)) this.#sessionCausalActors.delete(key);
        }
        await this.#configService.clearWorkspaceSecrets(deleted.id);
        return deleted;
    }

    storageStatus(args?: { readonly workspaceId?: number; readonly callerSessionId?: number; readonly refresh?: boolean; readonly readOnly?: boolean }): Promise<ServiceStorageStatus> {
        if (args?.readOnly !== true) {
            this.#syncEnvironment();
        }
        const workspaceId = args?.workspaceId === undefined
            ? undefined
            : ClientInput.assertId("service.storage.status", "workspaceId", args.workspaceId);
        return this.#storageAccounting.status({
            ...(workspaceId === undefined ? {} : { workspaceId }),
            ...(args?.callerSessionId === undefined ? {} : { callerSessionId: args.callerSessionId }),
            ...(args?.refresh === undefined ? {} : { refresh: args.refresh }),
            ...(args?.readOnly === undefined ? {} : { readOnly: args.readOnly }),
        });
    }

    reclaimStorage(): Promise<ServiceStorageReclaimResult> {
        this.#syncEnvironment();
        return this.#storageAccounting.reclaim();
    }

    usageStatus(args?: { readonly workspaceId?: number; readonly days?: number; readonly timeZone?: string }): Promise<ServiceUsageStatus> {
        const workspaceId = args?.workspaceId === undefined
            ? undefined
            : ClientInput.assertId("service.usage.status", "workspaceId", args.workspaceId);
        return readDaemonUsageStatus(this.#db, {
            ...(workspaceId === undefined ? {} : { workspaceId }),
            ...(args?.days === undefined ? {} : { days: args.days }),
            ...(args?.timeZone === undefined ? {} : { timeZone: args.timeZone }),
        });
    }

    listWorkspaceFiles(args: {
        readonly workspaceId: number;
        readonly prefix?: string;
        readonly query?: string;
        readonly offset?: number;
        readonly limit?: number;
        readonly isFullWorkspaceAuthority?: boolean;
    }): Promise<WorkspaceFilesListResult> {
        this.#syncEnvironment();
        const workspaceId = ClientInput.assertId("workspace.files.list", "workspaceId", args.workspaceId);
        return this.#workspaceFileRooms.withWorkspaceFlush(workspaceId, () =>
            this.#workspaceFiles.list({ ...args, workspaceId }),
        );
    }

    readWorkspaceFile(args: {
        readonly workspaceId: number;
        readonly path: string;
        readonly isFullWorkspaceAuthority?: boolean;
    }): Promise<WorkspaceFileReadResult> {
        this.#syncEnvironment();
        const workspaceId = ClientInput.assertId("workspace.files.read", "workspaceId", args.workspaceId);
        return this.#workspaceFileRooms.withWorkspaceFlush(workspaceId, () =>
            this.#workspaceFiles.read({
                workspaceId,
                path: args.path,
                ...(args.isFullWorkspaceAuthority === undefined ? {} : { isFullWorkspaceAuthority: args.isFullWorkspaceAuthority }),
            }),
        );
    }

    writeWorkspaceFile(args: WriteWorkspaceFileArgs): Promise<WorkspaceFileWriteResult> {
        this.#syncEnvironment();
        const workspaceId = ClientInput.assertId("workspace.files.write", "workspaceId", args.workspaceId);
        const actor = normalizeFileChangeActor(args.actor);
        return this.#workspaceFileRooms.withWorkspaceOperation(workspaceId, () =>
            this.#workspaceFiles.write({
                ...args,
                workspaceId,
                ...(actor === undefined ? {} : { actor }),
            }),
        );
    }

    moveWorkspaceFile(args: {
        readonly workspaceId: number;
        readonly from: string;
        readonly to: string;
        readonly expectedRevision?: WorkspaceFileRevision;
        readonly actor?: string;
        readonly isFullWorkspaceAuthority?: boolean;
    }): Promise<WorkspaceFileMoveResult> {
        this.#syncEnvironment();
        const workspaceId = ClientInput.assertId("workspace.files.move", "workspaceId", args.workspaceId);
        const actor = normalizeFileChangeActor(args.actor);
        return this.#workspaceFileRooms.withWorkspaceOperation(workspaceId, () =>
            this.#workspaceFiles.move({
                ...args,
                workspaceId,
                ...(actor === undefined ? {} : { actor }),
            }),
        );
    }

    deleteWorkspaceFile(args: {
        readonly workspaceId: number;
        readonly path: string;
        readonly expectedRevision?: WorkspaceFileRevision;
        readonly actor?: string;
        readonly isFullWorkspaceAuthority?: boolean;
    }): Promise<WorkspaceFileDeleteResult> {
        this.#syncEnvironment();
        const workspaceId = ClientInput.assertId("workspace.files.delete", "workspaceId", args.workspaceId);
        const actor = normalizeFileChangeActor(args.actor);
        return this.#workspaceFileRooms.withWorkspaceOperation(workspaceId, () =>
            this.#workspaceFiles.delete({
                ...args,
                workspaceId,
                ...(actor === undefined ? {} : { actor }),
            }),
        );
    }

    openWorkspaceFileDownload(args: {
        readonly workspaceId: number;
        readonly path: string;
    }): Promise<WorkspaceFileDownload> {
        this.#syncEnvironment();
        const workspaceId = ClientInput.assertId("workspace.files.download", "workspaceId", args.workspaceId);
        return this.#workspaceFileRooms.withWorkspaceFlush(workspaceId, () =>
            this.#workspaceFiles.openDownload({ workspaceId, path: args.path }),
        );
    }

    uploadWorkspaceFile(args: UploadWorkspaceFileArgs): Promise<WorkspaceFileWriteResult> {
        this.#syncEnvironment();
        const workspaceId = ClientInput.assertId("workspace.files.upload", "workspaceId", args.workspaceId);
        const actor = normalizeFileChangeActor(args.actor);
        return this.#workspaceFileRooms.withWorkspaceOperation(workspaceId, () =>
            this.#workspaceFiles.upload({
                ...args,
                workspaceId,
                ...(actor === undefined ? {} : { actor }),
            }),
        );
    }

    openWorkspaceFileLiveSession(args: {
        readonly workspaceId: number;
        readonly path: string;
        readonly actor?: string;
        readonly authenticated?: boolean;
        readonly isFullWorkspaceAuthority?: boolean;
        readonly peer: WorkspaceFileLivePeer;
    }): Promise<WorkspaceFileLiveSession> {
        this.#syncEnvironment();
        const workspaceId = ClientInput.assertId("workspace.files.live", "workspaceId", args.workspaceId);
        const actor = normalizeFileChangeActor(args.actor);
        return this.#workspaceFileRooms.openSession({
            workspaceId,
            path: args.path,
            ...(actor === undefined ? {} : { actor }),
            ...(args.authenticated !== undefined ? { authenticated: args.authenticated } : {}),
            ...(args.isFullWorkspaceAuthority !== undefined
                ? { isFullWorkspaceAuthority: args.isFullWorkspaceAuthority }
                : {}),
            peer: args.peer,
        });
    }

    async setSessionArchived(args: { readonly workspaceId: number; readonly sessionId: number; readonly archived: boolean }): Promise<ApplicationSessionArchiving> {
        const result = await this.#places.setSessionArchived(args);
        await this.#refreshResidentSessionSelections(args.workspaceId);
        return result;
    }

    async deleteSession(args: { readonly workspaceId: number; readonly sessionId: number }): Promise<ApplicationSessionDeletion> {
        if (
            typeof args.workspaceId === "number" &&
            Number.isSafeInteger(args.workspaceId) &&
            typeof args.sessionId === "number" &&
            Number.isSafeInteger(args.sessionId)
        ) {
            const key = `${args.workspaceId}:${args.sessionId}`;
            this.#sessionPrincipals.delete(key);
            this.#sessionCausalActors.delete(key);
        }
        const deleted = await this.#places.deleteSession(args);
        for (const deletedId of deleted.sessionIds) {
            const key = `${args.workspaceId}:${deletedId}`;
            this.#sessionPrincipals.delete(key);
            this.#sessionCausalActors.delete(key);
        }
        await this.#refreshResidentSessionSelections(args.workspaceId);
        return deleted;
    }

    setSessionTitle(args: { readonly workspaceId: number; readonly sessionId: number; readonly title: string }): Promise<ApplicationSessionTitling> {
        return this.#places.setSessionTitle(args);
    }

    async createSession(args: ApplicationSessionCreation): Promise<{ sessionId: number; sessionName: string }> {
        this.#syncEnvironment();
        const created = await this.#places.createSession(args);
        await this.#refreshResidentSessionSelections(args.workspaceId);
        return created;
    }

    async forkSession(args: {
        workspaceId: number;
        sessionId: number;
        fromSessionId?: number;
        cursorId?: string | null;
        name?: string;
        capabilityScope?: readonly string[] | null;
        visibility?: SessionVisibility;
    }): Promise<{ sessionId: number; sessionName: string | null; parentSessionId: number; sourceSessionId?: number }> {
        this.#syncEnvironment();
        const forked = await this.#places.forkSession(args);
        const donorId = args.fromSessionId ?? args.sessionId;
        const donorActors = await this.readSessionCausalActors({
            workspaceId: args.workspaceId,
            sessionId: donorId,
        });
        if (donorActors.length > 0) {
            this.#sessionCausalActors.set(`${args.workspaceId}:${forked.sessionId}`, donorActors);
        }
        await this.#refreshResidentSessionSelections(args.workspaceId);
        return forked;
    }

    attenuateSessionCapabilityScope(args: {
        readonly workspaceId: number;
        readonly sessionId: number;
        readonly capabilityScope: readonly string[] | null;
    }): Promise<{ readonly capabilityScope: readonly string[] | null }> {
        return this.#places.attenuateSessionCapabilityScope(args);
    }

    readSessionVisibility(args: {
        readonly workspaceId: number;
        readonly sessionId: number;
    }): Promise<{ readonly visibility: SessionVisibility }> {
        return this.#places.readSessionVisibility(args);
    }

    setSessionVisibility(args: {
        readonly workspaceId: number;
        readonly sessionId: number;
        readonly visibility: SessionVisibility;
    }): Promise<{ readonly visibility: SessionVisibility }> {
        return this.#places.setSessionVisibility(args);
    }

    async registerRuntimes(registrations: readonly RuntimeRegistration[]): Promise<void> {
        const normalized = registrations.map((registration) => normalizeRuntimeRegistration(registration));
        this.#engine.registerRuntimes(normalized);
        await this.#residency.rematerializeActive();
    }

    async registerRuntime(registration: RuntimeRegistration): Promise<void> {
        await this.registerRuntimes([registration]);
    }

    async registerScheme(name: string, handler: SchemeHandler): Promise<void> {
        this.#schemes.register(name, handler);
        if (this.#residency.published) await this.#configuration.capture("schemes", () => this.#schemes.ready());
        await this.#residency.rematerializeActive();
    }

    registerResourceTreeScheme(name: string, source: ResourceTreeSource): Promise<void> {
        if (name === "skill") this.#skillTreeSource = source;
        return this.registerScheme(name, new ResourceTreeScheme(name, source));
    }

    // {§http-host} {§module-contract} {§module-seam-slices}
    registerHttpRoute(prefix: string, handler: HttpRouteHandler): void {
        this.#modules.registerHttpRoute(prefix, handler);
    }

    registerHttpUpgrade(prefix: string, handler: HttpUpgradeHandler): void {
        this.#modules.registerHttpUpgrade(prefix, handler);
    }

    httpAddress(): { readonly host: string; readonly port: number } {
        return this.#modules.httpAddress();
    }

    listHttpSurfaces(): readonly HttpModuleSurface[] {
        return this.#modules.listSurfaces();
    }

    registerModuleAction(registration: ModuleActionRegistration): void {
        this.#modules.registerAction(registration);
    }

    listModuleActions(): ModuleActionDescriptor[] {
        return this.#modules.listActions();
    }

    async invokeModuleAction(name: string, params: Readonly<Record<string, unknown>>, context: ModuleActionContext): Promise<unknown> {
        this.#syncEnvironment();
        let resolvedContext = context;
        if (
            context.scope === "workspace" &&
            context.sessionId !== undefined &&
            (context.isAdmin === undefined || context.scheduleAccess === undefined)
        ) {
            const sess = await SessionCapabilities.readSession(this.#db, context.sessionId);
            if (sess !== null) {
                const isAdmin = sess.origin === "_plurnk" || sess.scope === null || sess.scope.includes("acp");
                const scheduleAccess = sess.origin === "_plurnk" ? "write" : sessionScheduleAccess(sess.scope);
                resolvedContext = {
                    ...context,
                    ...(context.sessionName === undefined ? { sessionName: sess.name } : {}),
                    ...(context.isAdmin === undefined ? { isAdmin } : {}),
                    ...(context.scheduleAccess === undefined ? { scheduleAccess } : {}),
                };
            }
        }
        return await this.#modules.invokeAction(name, params, resolvedContext);
    }

    registerWorkspaceCapabilityProvider(namespaceOwner: string, provider: WorkspaceCapabilityProvider): void {
        this.#residency.registerProvider(namespaceOwner, provider);
    }

    registerFunctionalityAdapter(adapter: HostFunctionalityAdapter): FunctionalityFamilyHandle {
        return this.#functionality.register(adapter);
    }

    registerPersonaReader(reader: (workspaceId: number) => Promise<readonly ApplicationPersonaProjection[]>): void {
        if (this.#personaReader !== null) throw new Error("registerPersonaReader: persona reader is already registered");
        this.#personaReader = reader;
    }

    // {§module-seam-slices} {§provider-request-authority}
    registerProviderMetadataContributor(contributor: ProviderMetadataContributor): void {
        if (typeof contributor !== "function") {
            throw new TypeError("registerProviderMetadataContributor: contributor must be a function");
        }
        this.#providerMetadataContributors.push(contributor);
    }

    #collectProviderMetadata(context: ProviderMetadataContext): Promise<Readonly<Record<string, string>> | undefined> {
        return collectProviderMetadata(this.#providerMetadataContributors, context);
    }

    async readServiceEnvironment(): Promise<(ambient?: NodeJS.ProcessEnv) => NodeJS.ProcessEnv> {
        const snapshot = await EnvFunctionality.service(this.#db, this.#hostPaths);
        return (ambient) => snapshot(ambient).env;
    }

    async readWorkspaceEnvironment(workspaceId: number): Promise<(ambient?: NodeJS.ProcessEnv) => NodeJS.ProcessEnv> {
        const snapshot = await EnvFunctionality.workspace(this.#db, workspaceId, this.#hostPaths);
        return (ambient) => snapshot(ambient).env;
    }

    serviceStateDirectory(namespaceOwner: string): Promise<string> {
        return this.#storage.serviceDirectory(namespaceOwner);
    }

    workspaceStateDirectory(workspaceId: number, namespaceOwner: string): Promise<string> {
        return this.#storage.directory(workspaceId, namespaceOwner);
    }

    servicePaths(): WorkspacePaths {
        this.#syncEnvironment();
        return buildServicePaths(this.#hostPaths);
    }

    workspacePaths(workspaceId: number): ReturnType<HostSetupSeam["workspacePaths"]> {
        this.#syncEnvironment();
        return buildWorkspacePaths(this.#db, this.#hostPaths, workspaceId);
    }

    async readProvidedSkills(): ReturnType<HostSetupSeam["readProvidedSkills"]> {
        const tree = await PlurnkSkill.load(this.#nodeModulesPath);
        return new Map([[tree.document.name, tree]]);
    }

    // {§mcp-module}
    operatorEnvironment(source?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
        const combined = source === undefined || source === process.env
            ? process.env
            : { ...process.env, ...source };
        return ExecEnv.withoutOwnSecrets(combined, this.#hostPaths);
    }

    readSessionEnvironment(workspaceId: number, sessionId: number): Promise<(ambient?: NodeJS.ProcessEnv) => NodeJS.ProcessEnv> {
        return readSessionEnvironmentSnapshot(this.#db, this.#hostPaths, this.#places, workspaceId, sessionId);
    }

    async readWorkspaceConfigKey(
        workspaceId: number,
        key: string,
        baseEnv?: NodeJS.ProcessEnv,
    ): Promise<string | undefined> {
        this.#syncEnvironment();
        const base =
            baseEnv === undefined || baseEnv === process.env
                ? process.env
                : { ...process.env, ...baseEnv };
        if (ExecEnv.isRuntimeSecretKey(key) || ExecEnv.providerCredentialNames(base).has(key)) {
            return undefined;
        }
        const outer = base[key];
        if (ConfigPolicy.isHostOnly(key)) return outer;
        if (!ConfigPolicy.isWorkspaceKey(key, base)) return outer;
        const inner = await WorkspaceConfig.readRawKey(this.#db, workspaceId, key);
        if (inner === undefined) return outer;
        return ConfigPolicy.composeCeiling(key, outer, inner);
    }

    readServiceModuleState(namespaceOwner: string): Promise<unknown> {
        return readDaemonServiceModuleState(this.#db, namespaceOwner);
    }

    replaceServiceModuleState(namespaceOwner: string, state: unknown): Promise<void> {
        return replaceDaemonServiceModuleState(this.#db, namespaceOwner, state);
    }

    async readWorkspaceModuleState(workspaceId: number, namespaceOwner: string): Promise<unknown> {
        return this.#residency.readModuleState(workspaceId, namespaceOwner);
    }

    writeWorkspaceModuleState(workspaceId: number, namespaceOwner: string, state: unknown): Promise<void> {
        return writeDaemonWorkspaceModuleState(this.#db, workspaceId, namespaceOwner, state);
    }

    readWorkspaceModuleEntry(
        workspaceId: number,
        namespaceOwner: string,
        kind: string,
        key: string,
    ): Promise<WorkspaceModuleEntryRecord | null> {
        return readDaemonWorkspaceModuleEntry(this.#db, this.#residency, workspaceId, namespaceOwner, kind, key);
    }

    listWorkspaceModuleEntries(
        workspaceId: number,
        namespaceOwner: string,
        kind: string,
        query?: WorkspaceModuleEntryListQuery,
    ): Promise<readonly WorkspaceModuleEntryRecord[]> {
        return listDaemonWorkspaceModuleEntries(this.#db, this.#residency, workspaceId, namespaceOwner, kind, query);
    }

    writeWorkspaceModuleEntry(
        workspaceId: number,
        namespaceOwner: string,
        kind: string,
        key: string,
        value: unknown,
    ): Promise<WorkspaceModuleEntryRecord> {
        return writeDaemonWorkspaceModuleEntry(
            this.#db,
            this.#residency,
            this.#storageAccounting,
            workspaceId,
            namespaceOwner,
            kind,
            key,
            value,
        );
    }

    deleteWorkspaceModuleEntry(
        workspaceId: number,
        namespaceOwner: string,
        kind: string,
        key: string,
    ): Promise<boolean> {
        return deleteDaemonWorkspaceModuleEntry(
            this.#db,
            this.#residency,
            this.#storageAccounting,
            workspaceId,
            namespaceOwner,
            kind,
            key,
        );
    }

    clearWorkspaceModuleEntries(workspaceId: number, namespaceOwner: string, kind: string): Promise<number> {
        return clearDaemonWorkspaceModuleEntries(
            this.#db,
            this.#residency,
            this.#storageAccounting,
            workspaceId,
            namespaceOwner,
            kind,
        );
    }

    async lowerClientCalls(calls: readonly ClientToolCallInput[], workspaceId?: number): Promise<readonly PlurnkStatement[]> {
        return lowerClientToolCalls(calls, this.#engine.executors, workspaceId);
    }

    async replaceWorkspaceCapabilities(
        replacement: WorkspaceCapabilityReplacement,
        options: WorkspaceCapabilityPublication = {},
    ): Promise<void> {
        await this.#residency.replace(replacement, options);
    }

    get engine(): Engine { return this.#engine; }
    get drains(): DrainSupervisor { return this.#drains; }
    get activityGeneration(): number { return this.#activityGeneration; }

    noteActivity(): void {
        this.#activityGeneration++;
        this.#lastActivityMs = Math.max(this.#lastActivityMs, Date.now());
        this.#idleSinceMs = null;
    }

    announceHibernating(payload: { readonly idleSince: string; readonly nextWakeAt: string | null }): void {
        this.#notifications.broadcast("all", "xyz.plurnk.service.hibernating", payload);
    }

    // {§service-quiescence} — daemon-wide idle readiness snapshot across loops, spawns,
    // derivations, ephemeral interactions, module connections, and armed schedules.
    quiescence(): Promise<ServiceQuiescence> {
        return computeDaemonQuiescence({
            db: this.#db,
            engine: this.#engine,
            clientOperations: this.#clientOperations,
            drains: this.#drains,
            schemes: this.#schemes,
            residency: this.#residency,
            functionality: this.#functionality,
            modules: this.#modules,
            hasPendingFileRoomFlushes: () => this.#workspaceFileRooms.hasPendingFlushes(),
            lastActivityMs: this.#lastActivityMs,
            idleSinceMs: this.#idleSinceMs,
            setActivityTiming: (lastActivityMs, idleSinceMs) => {
                this.#lastActivityMs = lastActivityMs;
                this.#idleSinceMs = idleSinceMs;
            },
        });
    }
    configurationNotices(workspaceId?: number): readonly Notice[] {
        this.#syncEnvironment();
        if (workspaceId === undefined) return this.#configuration.notices();
        const combined = new Map<string, Notice>();
        for (const notice of [
            ...this.#configuration.notices(),
            ...this.#functionality.configurationNotices(workspaceId),
        ]) {
            combined.set(JSON.stringify(notice), notice);
        }
        return [...combined.values()];
    }
    get provider(): Provider | null { return this.#provider; }
    get schemes(): SchemeRegistry { return this.#schemes; }
    get mimetypes(): Mimetypes { return this.#mimetypes; }

    registerModule(module: DaemonModule<HostSetupSeam>, owner: string): void {
        if (this.#started) throw new Error("registerModule: modules must be registered before daemon start");
        this.#modules.register(module, owner);
    }

    async start(): Promise<void> {
        if (this.#started) throw new Error("daemon already started");
        await this.#configService.hydrate();
        this.#retention = await captureStartupConfiguration(this.#db, this.#configuration, this.#hostPaths);
        this.#clientOperations.start();
        this.#started = true;
        await startDaemonLifecycle({
            db: this.#db,
            hostPaths: this.#hostPaths,
            discoveryCwd: this.#discoveryCwd,
            configuration: this.#configuration,
            retention: this.#retention,
            hostResourceCache: this.#hostResourceCache,
            storageAccounting: this.#storageAccounting,
            clientOperations: this.#clientOperations,
            drains: this.#drains,
            mimetypes: this.#mimetypes,
            engine: this.#engine,
            schemes: this.#schemes,
            functionality: this.#functionality,
            residency: this.#residency,
            modules: this.#modules,
            notifications: this.#notifications,
            hostSeam: this,
            isStarted: () => this.#started,
            storageStatus: (args) => this.storageStatus(args),
            deleteSession: (args) => this.deleteSession(args),
            onFileChanged: (payload) => this.#workspaceFileRooms.onFileChanged(payload),
        });
    }

    async stop(deadline?: StopDeadline): Promise<void> {
        if (!this.#started) return;
        this.#started = false;
        this.#sessionPrincipals.clear();
        this.#sessionCausalActors.clear();
        this.#places.clearControlLeases();
        await this.#workspaceFileRooms.closeAll();
        await stopDaemon({
            db: this.#db,
            engine: this.#engine,
            drains: this.#drains,
            clientOperations: this.#clientOperations,
            residency: this.#residency,
            functionality: this.#functionality,
            modules: this.#modules,
            schemes: this.#schemes,
            mimetypes: this.#mimetypes,
            ownsMimetypes: this.#ownsMimetypes,
            retention: this.#retention,
            deadline,
        });
        this.#hostResourceCache.close();
        this.#configService.restoreStandalone();
    }

    notifyStreamEvent(workspaceId: number, event: StreamEventPayload): void {
        this.#notifications.notifyStreamEvent(workspaceId, event);
    }

    notifyReasoningEvent(workspaceId: number, event: ReasoningEventPayload): void {
        this.#notifications.notifyReasoningEvent(workspaceId, event);
    }

    notifyNotice(workspaceId: number, payload: { sessionId: number | null; loopId: number; notice: Notice }): void {
        this.#notifications.notifyNotice(workspaceId, payload);
    }

    emitNotification<E extends keyof DaemonNotificationPayloadMap>(
        workspaceId: number | null,
        event: E,
        data: DaemonNotificationPayloadMap[E],
    ): void {
        this.#notifications.broadcast(workspaceId === null ? "all" : { workspaceId }, event, data);
    }

    inject(args: DrainInjectionArgs): Promise<DrainInjectionResult> {
        return this.#drains.inject(args);
    }

    cancelDrain(sessionId: number, reason: string = "user_cancelled"): boolean {
        return this.#drains.cancel(sessionId, reason);
    }

    async cancelSession(args: { workspaceId: number; sessionId: number; reason?: string }): Promise<void> {
        const workspaceId = ClientInput.assertId("session.cancel", "workspaceId", args.workspaceId);
        const sessionId = ClientInput.assertId("session.cancel", "sessionId", args.sessionId);
        await this.#places.assertSessionOwned(workspaceId, sessionId);
        await this.#drains.cancelSessionTree(sessionId, args.reason ?? "user_cancelled");
    }

    #sessionHasActiveStreams(sessionId: number): boolean {
        const exec = this.#schemes.get("exec");
        return exec instanceof Exec && exec.hasActiveSpawns(sessionId);
    }

    #announceSessionPolicy(sessionId: number, override?: SessionPolicyAnnounceOverride): Promise<void> {
        return announceSessionPolicy(
            this.#db,
            this.#sessionModels,
            this.#places,
            this.#notifications,
            sessionId,
            override,
        );
    }

    readEntry(...args: Parameters<ClientReads["readEntry"]>): ReturnType<ClientReads["readEntry"]> {
        return this.#workspaceFileRooms.withWorkspaceFlush(args[0].workspaceId, () =>
            this.#reads.readEntry(...args),
        );
    }

    async readLog(...args: Parameters<ClientReads["readLog"]>): ReturnType<ClientReads["readLog"]> {
        return this.#reads.readLog(...args);
    }

    readEntryChannel(...args: Parameters<ClientReads["readEntryChannel"]>): ReturnType<ClientReads["readEntryChannel"]> {
        return this.#workspaceFileRooms.withWorkspaceFlush(args[0].workspaceId, () =>
            this.#reads.readEntryChannel(...args),
        );
    }

    writeEntry(...args: Parameters<ClientOperations["writeEntry"]>): ReturnType<ClientOperations["writeEntry"]> {
        return this.#workspaceFileRooms.withWorkspaceOperation(args[0].workspaceId, () =>
            this.#clientOperations.writeEntry(...args),
        );
    }

    deleteEntry(...args: Parameters<ClientOperations["deleteEntry"]>): ReturnType<ClientOperations["deleteEntry"]> {
        return this.#workspaceFileRooms.withWorkspaceOperation(args[0].workspaceId, () =>
            this.#clientOperations.deleteEntry(...args),
        );
    }

    openWorkspaceEntryDownload(
        ...args: Parameters<ClientReads["openWorkspaceEntryDownload"]>
    ): ReturnType<ClientReads["openWorkspaceEntryDownload"]> {
        return this.#workspaceFileRooms.withWorkspaceFlush(args[0].workspaceId, () =>
            this.#reads.openWorkspaceEntryDownload(...args),
        );
    }

    async appendPassiveStream(...args: Parameters<ClientOperations["appendPassiveStream"]>): ReturnType<ClientOperations["appendPassiveStream"]> {
        return this.#clientOperations.appendPassiveStream(...args);
    }

    async closePassiveStream(...args: Parameters<ClientOperations["closePassiveStream"]>): ReturnType<ClientOperations["closePassiveStream"]> {
        return this.#clientOperations.closePassiveStream(...args);
    }

    findEntries(...args: Parameters<ClientReads["findEntries"]>): ReturnType<ClientReads["findEntries"]> {
        return this.#workspaceFileRooms.withWorkspaceFlush(args[0].workspaceId, () =>
            this.#reads.findEntries(...args),
        );
    }

    async readSkillTrees(args: {
        readonly workspaceId: number;
    }): Promise<ReadonlyArray<{ readonly alias: string; readonly paths: readonly string[] }>> {
        const workspaceId = ClientInput.assertId("skills.trees", "workspaceId", args.workspaceId);
        const source = this.#skillTreeSource;
        if (source === null) return [];
        const release = await this.#residency.acquire(workspaceId);
        try {
            await this.#residency.reconcile(workspaceId);
            const trees = source.trees(workspaceId);
            const sorted = [...trees.entries()].toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
            const out: Array<{ readonly alias: string; readonly paths: readonly string[] }> = [];
            for (const [alias, tree] of sorted) {
                const paths = await tree.list();
                out.push({ alias, paths });
            }
            return out;
        } finally {
            release();
        }
    }

    async readSkillFileBytes(args: {
        readonly workspaceId: number;
        readonly alias: string;
        readonly path: string;
    }): Promise<Uint8Array | null> {
        const workspaceId = ClientInput.assertId("skills.read", "workspaceId", args.workspaceId);
        const source = this.#skillTreeSource;
        if (source === null || args.alias.length === 0) return null;
        const relPath = args.path.replace(/^\/+/u, "");
        if (relPath.length === 0 || relPath.split("/").some((seg) => seg === "." || seg === "..")) {
            return null;
        }
        const release = await this.#residency.acquire(workspaceId);
        try {
            await this.#residency.reconcile(workspaceId);
            const tree = source.trees(workspaceId).get(args.alias);
            if (tree === undefined) return null;
            const byteSource = tree.resource(relPath);
            const size = await byteSource.size();
            if (size === null) return null;
            if (size === 0) return new Uint8Array(0);
            return await byteSource.read(1, size);
        } catch (cause) {
            if (errnoCode(cause) === "ENOENT") return null;
            if (source.refusal?.(cause, { authority: args.alias, pathname: `/${relPath}` }) != null) {
                return null;
            }
            throw cause;
        } finally {
            release();
        }
    }

    async readStreams(...args: Parameters<ClientReads["readStreams"]>): ReturnType<ClientReads["readStreams"]> {
        return this.#reads.readStreams(...args);
    }
}
