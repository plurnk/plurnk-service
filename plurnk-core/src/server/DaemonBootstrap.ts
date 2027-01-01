// {§rpc} {§module-lifecycle} Subsystem construction and wiring extracted from Daemon.

import { dirname, resolve } from "node:path";
import {
    isDefaultExteriorActor,
    isRecord,
    normalizeExteriorActorProfiles,
    projectExteriorActorProfile,
    sessionScheduleAccess,
} from "@plurnk/plurnk-contracts";
import type {
    ApplicationCallerPrincipal,
    ApplicationPersonaProjection,
    DaemonNotificationPayloadMap,
    ExteriorActorProfile,
} from "@plurnk/plurnk-contracts";
import { Mimetypes } from "@plurnk/plurnk-mimetypes/runtime";
import { loadCatalogCache } from "@plurnk/plurnk-models";
import type {
    ProviderMetadataContext,
    ProviderMetadataContributor,
} from "@plurnk/plurnk-modules";
import {
    resolveActiveRoute,
    type Provider,
} from "@plurnk/plurnk-providers";
import type { ResourceTreeSource } from "@plurnk/plurnk-schemes";
import { contentWeight } from "../sql/content-weight.ts";
import type { Db } from "../sql/Db.ts";
import Engine from "../loop/Engine.ts";
import HostPaths from "../config/HostPaths.ts";
import LoopLifecycle from "../session/LoopLifecycle.ts";
import ProviderInstantiate from "../loop/ProviderInstantiate.ts";
import { OperationFailureError } from "../sql/results.ts";
import SchemeRegistry from "../schemes/SchemeRegistry.ts";
import { readInstructionsSystem } from "../teaching/teaching-corpus.ts";
import WorkspaceGate from "../session/WorkspaceGate.ts";
import ClientOperations from "./ClientOperations.ts";
import ClientReads from "./ClientReads.ts";
import ConfigService, { type ConfigCascadeBridge } from "./ConfigService.ts";
import ConfigurationDiagnostics from "./ConfigurationDiagnostics.ts";
import DaemonModules from "./DaemonModules.ts";
import {
    readSessionPolicy,
} from "./DaemonProposalPolicies.ts";
import {
    type SessionPolicyAnnounceOverride,
    normalizeRuntimeRegistration,
    notifyFunctionalityAuthorizationCompleted,
} from "./DaemonSeamHelpers.ts";
import DrainSupervisor from "./DrainSupervisor.ts";
import { bindDaemonExecScheme, createDaemonEnvFunctionality } from "./EnvSchemeWiring.ts";
import Functionality from "./Functionality.ts";
import FunctionalityState from "./FunctionalityState.ts";
import type HttpListener from "./HttpListener.ts";
import MembersFunctionality from "./MembersFunctionality.ts";
import MessageDelivery from "./MessageDelivery.ts";
import type NotificationHub from "./NotificationHub.ts";
import NotificationsEndpoint from "./NotificationsEndpoint.ts";
import HostResourceCache, { loadDefaultHostSkillTrees } from "./HostResourceCache.ts";
import QuiescenceEndpoint from "./QuiescenceEndpoint.ts";
import type Retention from "./Retention.ts";
import SessionCapabilities from "../session/SessionCapabilities.ts";
import SessionModels from "./SessionModels.ts";
import ShareEndpoint from "./ShareEndpoint.ts";
import StorageAccounting from "../schemes/StorageAccounting.ts";
import StorageEndpoint from "./StorageEndpoint.ts";
import WorkspacePlaces from "./WorkspacePlaces.ts";
import WorkspaceResidency from "./WorkspaceResidency.ts";
import WorkspaceFileRooms from "./WorkspaceFileRooms.ts";
import WorkspaceFiles from "./WorkspaceFiles.ts";
import WorkspaceStorage from "./WorkspaceStorage.ts";

import type Daemon from "./Daemon.ts";

export interface DaemonOptions {
    readonly db: Db;
    readonly schemes?: SchemeRegistry;
    readonly mimetypes?: Mimetypes;
    readonly provider?: Provider | null;
    readonly nodeModulesPath?: string;
    readonly hostPaths?: HostPaths;
    readonly dbPath?: string; // {§share}
    readonly http?: HttpListener | null;
    readonly configuration?: ConfigurationDiagnostics;
    readonly configBridge?: ConfigCascadeBridge;
    readonly reloadEnvironment?: (options?: { readonly force?: boolean }) => { readonly generation: number };
}

export interface DaemonSubsystems {
    db: Db;
    dbPath: string | undefined;
    hostPaths: HostPaths;
    hostResourceCache: HostResourceCache;
    engine: Engine;
    workspaceGate: WorkspaceGate;
    lifecycle: LoopLifecycle;
    drains: DrainSupervisor;
    schemes: SchemeRegistry;
    mimetypes: Mimetypes;
    ownsMimetypes: boolean;
    provider: Provider | null;
    nodeModulesPath: string;
    http: HttpListener | null;
    discoveryCwd: string;
    modules: DaemonModules;
    clientOperations: ClientOperations;
    delivery: MessageDelivery;
    residency: WorkspaceResidency;
    functionality: Functionality;
    members: MembersFunctionality;
    sessionModels: SessionModels;
    reads: ClientReads;
    storage: WorkspaceStorage;
    storageAccounting: StorageAccounting;
    workspaceFiles: WorkspaceFiles;
    workspaceFileRooms: WorkspaceFileRooms;
    configuration: ConfigurationDiagnostics;
    configService: ConfigService;
    places: WorkspacePlaces;
    reloadEnvironment: ((options?: { readonly force?: boolean }) => { readonly generation: number }) | undefined;
}

type DrainCallbacks = ConstructorParameters<typeof DrainSupervisor>[0];
type DrainRunLoopArgs = Parameters<DrainCallbacks["runLoop"]>[0];
type DrainRunLoopResult = Awaited<ReturnType<DrainCallbacks["runLoop"]>>;


export interface DaemonRuntimeState {
    started: boolean;
    retention: Retention | null;
    personaReader: ((workspaceId: number) => Promise<readonly ApplicationPersonaProjection[]>) | null;
    skillTreeSource: ResourceTreeSource | null;
    readonly providerMetadataContributors: ProviderMetadataContributor[];
    readonly notifications: NotificationHub;
    readonly workspaceEnvGenerations: Map<number, number>;
    readonly sessionPrincipals: Map<string, ApplicationCallerPrincipal>;
    readonly sessionCausalActors: Map<string, readonly ExteriorActorProfile[]>;
    lastActivityMs: number;
    idleSinceMs: number | null;
    activityGeneration: number;
}

export interface DaemonContext {
    readonly daemon: Daemon;
    readonly sub: DaemonSubsystems;
    readonly state: DaemonRuntimeState;
    readonly syncEnvironment: (options?: { readonly force?: boolean }) => { readonly generation: number };
    readonly emitCommittedLogEntry: (workspaceId: number, logEntryId: number) => Promise<void>;
    readonly runDrainLoop: (args: DrainRunLoopArgs) => Promise<DrainRunLoopResult>;
    readonly collectProviderMetadata: (context: ProviderMetadataContext) => Promise<Readonly<Record<string, string>> | undefined>;
    readonly announceSessionPolicy: (sessionId: number, override?: SessionPolicyAnnounceOverride) => Promise<void>;
    readonly readActiveOpenExteriorActors: (workspaceId: number, sessionId: number) => Promise<readonly ExteriorActorProfile[]>;
    readonly sessionHasActiveStreams: (sessionId: number) => boolean;
    readonly refreshResidentSessionSelections: (workspaceId: number) => Promise<void>;
}

export interface DaemonBootstrapHost extends Pick<
    Daemon,
    | "credentials"
    | "workloadIdentity"
    | "inject"
    | "invokeModuleAction"
    | "isWorkspaceResident"
    | "listSessions"
    | "noteActivity"
    | "notifyNotice"
    | "notifyReasoningEvent"
    | "notifyStreamEvent"
    | "readServiceModuleState"
    | "readSession"
    | "readSessionCausalActors"
    | "readSessionOverview"
    | "readSkillFileBytes"
    | "readWorkspaceModuleState"
    | "registerModuleAction"
    | "registerWorkspaceCapabilityProvider"
    | "reloadEnvironmentNow"
    | "replaceServiceModuleState"
    | "replaceWorkspaceCapabilities"
    | "setSessionChildModel"
    | "setSessionEffort"
    | "setSessionModel"
    | "setSessionPersona"
    | "setSessionProposalPolicy"
    | "setSessionVisibility"
> {
    readonly notifications: NotificationHub;
    readonly workspaceEnvGenerations: Map<number, number>;
    readonly sessionCausalActors: Map<string, readonly ExteriorActorProfile[]>;
    readonly syncEnvironment: (options?: { readonly force?: boolean }) => { readonly generation: number };
    readonly emitCommittedLogEntry: (workspaceId: number, logEntryId: number) => Promise<void>;
    readonly runDrainLoop: (args: DrainRunLoopArgs) => Promise<DrainRunLoopResult>;
    readonly collectProviderMetadata: (context: ProviderMetadataContext) => Promise<Readonly<Record<string, string>> | undefined>;
    readonly announceSessionPolicy: (sessionId: number, override?: SessionPolicyAnnounceOverride) => Promise<void>;
    readonly readActiveOpenExteriorActors: (workspaceId: number, sessionId: number) => Promise<readonly ExteriorActorProfile[]>;
    readonly sessionHasActiveStreams: (sessionId: number) => boolean;
    readonly getPersonaReader: () => ((workspaceId: number) => Promise<readonly ApplicationPersonaProjection[]>) | null;
    readonly getSkillTreeSource: () => ResourceTreeSource | null;
    readonly getRetention: () => Retention | null;
}

export const bootstrapDaemonSubsystems = (
    {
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
    }: DaemonOptions,
    sub: DaemonSubsystems,
    host: DaemonBootstrapHost,
): DaemonSubsystems => {
    // Also assign credentials/workloadIdentity via constructor on Daemon before calling bootstrapDaemonSubsystems
        sub.db = db;
        sub.hostPaths = hostPaths;
        try {
            loadCatalogCache(hostPaths.modelsCacheFile);
        } catch {
            /* ignore unreadable cache on boot */
        }
        sub.dbPath = dbPath;
        sub.http = http;
        sub.configuration = configuration;
        sub.reloadEnvironment = reloadEnvironment;

        sub.storage = new WorkspaceStorage(db, hostPaths);
        sub.storageAccounting = new StorageAccounting({
            db,
            hostPaths,
            ...(dbPath === undefined ? {} : { dbPath }),
            retention: () => host.getRetention(),
            notifyChanged: (payload) => host.notifications.broadcast("all", "xyz.plurnk.storage.changed", payload),
        });
        sub.lifecycle = new LoopLifecycle(db);
        sub.schemes = schemes ?? new SchemeRegistry();
        sub.provider = provider ?? null;
        sub.nodeModulesPath = nodeModulesPath ?? resolve(process.cwd(), "node_modules");
        sub.discoveryCwd = dirname(sub.nodeModulesPath);
        // {§copy} {§mimetype}
        sub.ownsMimetypes = mimetypes === undefined;
        sub.mimetypes = mimetypes ?? new Mimetypes({ discoverOptions: { cwd: sub.discoveryCwd } });
        const bootSpec = sub.provider === null ? null : resolveActiveRoute();
        if (sub.provider !== null && bootSpec !== null) {
            ProviderInstantiate.registerInstance(sub.provider, bootSpec);
        }
        sub.workspaceGate = new WorkspaceGate(async (sessionId, rootSessionId) => {
            const row = await sub.db.session_lineage_contains.get<{ member: number }>({
                session_id: sessionId,
                root_session_id: rootSessionId,
            });
            return row !== undefined;
        });
        sub.residency = new WorkspaceResidency({
            db,
            engine: () => sub.engine,
            workspaceGate: sub.workspaceGate,
            normalizeRuntime: (registration) => normalizeRuntimeRegistration(registration),
        });
        sub.modules = new DaemonModules({
            db,
            http: sub.http,
            configuration: sub.configuration,
            residency: sub.residency,
            workspaceGate: sub.workspaceGate,
            discoveryCwd: sub.discoveryCwd,
            syncEnvironment: () => {
                host.syncEnvironment();
            },
        });
        if (sub.http !== null) {
            sub.modules.register(new NotificationsEndpoint(), "@plurnk/plurnk-service");
            sub.modules.register(new QuiescenceEndpoint(), "@plurnk/plurnk-service");
            sub.modules.register(new StorageEndpoint(), "@plurnk/plurnk-service");
            sub.modules.register(new ShareEndpoint(), "@plurnk/plurnk-service");
        }
        host.notifications.subscribeToEvents((_workspaceId, event) => {
            if (event === "xyz.plurnk.service.hibernating") return;
            host.noteActivity();
        });
        host.notifications.subscribeToRuntimeStream(() => {
            if (host.notifications.isSuppressingRuntimeActivity) return;
            host.noteActivity();
        });
        sub.functionality = new Functionality({
            signal: sub.residency.signal,
            registerModuleAction: (registration) => host.registerModuleAction(registration),
            invokeModuleAction: (name, params, context) => host.invokeModuleAction(name, params, context),
            resolveSessionAuthority: async (_workspaceId, sessionId) => {
                const sess = await SessionCapabilities.readSession(sub.db, sessionId);
                if (sess === null) return null;
                const isAdmin = sess.origin === "_plurnk" || sess.scope === null || sess.scope.includes("acp");
                const scheduleAccess = sess.origin === "_plurnk" ? "write" : sessionScheduleAccess(sess.scope);
                const openTurn = await sub.db.turn_active_model_timestamp.get<{ timestamp: string }>({ session_id: sessionId });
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
                host.registerWorkspaceCapabilityProvider(owner, capabilities),
            readWorkspaceModuleState: (workspaceId, owner) => host.readWorkspaceModuleState(workspaceId, owner),
            replaceWorkspaceCapabilities: (replacement, options) =>
                host.replaceWorkspaceCapabilities(replacement, options),
            readServiceModuleState: (owner) => host.readServiceModuleState(owner),
            replaceServiceModuleState: (owner, state) => host.replaceServiceModuleState(owner, state),
            activeWorkspaceIds: () => sub.residency.activeWorkspaceIds(),
            readSessionModuleState: (sessionId, owner) => sub.residency.readSessionModuleState(sessionId, owner),
            replaceSessionModuleState: (sessionId, owner, state) =>
                sub.residency.replaceSessionModuleState(sessionId, owner, state),
            readSessionPersonaTokens: async (workspaceId, sessionId, family) => {
                if (family !== "skills" && family !== "mcp") return undefined;
                const row = await sub.db.envelope_get_session_by_id.get<{ workspace_id: number; persona: string | null }>({ id: sessionId });
                if (row === undefined || row.workspace_id !== workspaceId || typeof row.persona !== "string" || row.persona.length === 0) {
                    return undefined;
                }
                const personas = await (host.getPersonaReader()?.(workspaceId) ?? Promise.resolve([]));
                const matched = personas.find((p) => p.name === row.persona);
                if (matched === undefined) return undefined;
                return family === "skills" ? matched.skills : matched.mcp;
            },
            listWorkspaceDemandedOptInAliases: async (workspaceId, family, namespaceOwner, optInDefinitions) => {
                if (family !== "skills" && family !== "mcp") return new Set();
                const rows = await sub.db.workspace_active_session_selections.all<{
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
                    ? await (host.getPersonaReader()?.(workspaceId) ?? Promise.resolve([]))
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
                sub.residency.exclusively(workspaceId, owner, gate, run, signal),
            atWorkspaceBoundary: (workspaceId, run) => sub.workspaceGate.atBoundary(workspaceId, run),
            retainWorkspace: (workspaceId) => sub.residency.retain(workspaceId),
            preparationChanged: (workspaceId, preparation) =>
                host.notifications.emitRuntimeStream(workspaceId, "workspace/preparation", { workspaceId, preparation }),
            functionalityChanged: (workspaceId, sessionId, family) => {
                host.notifications.broadcast(workspaceId === null ? "all" : { workspaceId }, "xyz.plurnk.functionality.changed", { workspaceId, sessionId, family });
                if (family === "members" && workspaceId !== null) {
                    void sub.workspaceFileRooms.reconcileWorkspaceMembership(workspaceId);
                }
            },
            authorizationCompleted: (workspaceId, family, aliases) =>
                notifyFunctionalityAuthorizationCompleted(sub.db, sub.engine, sub.drains, workspaceId, family, aliases),
        });
        sub.members = new MembersFunctionality({ db, engine: () => sub.engine, home: sub.hostPaths.home, handle: () => membersHandle });
        const membersHandle = sub.functionality.register(sub.members);
        sub.functionality.register(
            createDaemonEnvFunctionality({
                db: sub.db,
                hostPaths: sub.hostPaths,
                mimetypes: sub.mimetypes,
                nodeModulesPath: sub.nodeModulesPath,
                functionality: sub.functionality,
                readSession: (a) => host.readSession(a),
                listSessions: (wsId) => host.listSessions(wsId),
            }),
        );
        bindDaemonExecScheme({
            db: sub.db,
            mimetypes: sub.mimetypes,
            schemes: sub.schemes,
            residency: sub.residency,
            functionality: sub.functionality,
        });
        sub.hostResourceCache = new HostResourceCache({
            dbPath: sub.hostPaths.hostCacheFile,
            loadTrees: () => loadDefaultHostSkillTrees(sub.nodeModulesPath, process.env),
            mimetypes: sub.mimetypes,
            weigh: contentWeight,
        });
        sub.engine = new Engine({
            db,
            lifecycle: sub.lifecycle,
            schemes: sub.schemes,
            mimetypes: sub.mimetypes,
            hostPaths: sub.hostPaths,
            weigh: contentWeight, // {§tokenomics}
            storageStatus: (args) => sub.storageAccounting.status(args),
            packetStorageStatus: (workspaceId, callerSessionId) =>
                sub.storageAccounting.packetStatus({
                    workspaceId,
                    ...(callerSessionId === undefined ? {} : { callerSessionId }),
                }),
            storageInvalidateFs: (projectRoot) => sub.storageAccounting.invalidateWorkspaceFs(projectRoot),
            checkStorageAdmission: (args) => sub.storageAccounting.checkWriteAdmission(args),
            noteStorageDeletion: (args) => sub.storageAccounting.noteContentDeletion(args),
            isStoragePressured: (workspaceId) => sub.storageAccounting.isPressured(workspaceId),
            beforeWorkspaceOperation: (workspaceId) => sub.workspaceFileRooms.beginWorkspaceOperation(workspaceId),
            afterWorkspaceExec: (workspaceId) => sub.workspaceFileRooms.syncWorkspaceFromDisk(workspaceId, "model"),
            hostResourceCache: (scheme, authority, tree) => (scheme === "skill" && sub.hostResourceCache.matchesTree(authority, tree) ? sub.hostResourceCache : null),
            resolveSessionFamilySelection: async ({ family, workspaceId, sessionId }) => {
                if (!sub.functionality.families().includes(family)) return null;
                return sub.functionality.resolveSessionSelection(family, workspaceId, sessionId);
            },
            streamEventNotify: (workspaceId, event) => host.notifyStreamEvent(workspaceId, event),
            operationSettledNotify: (workspaceId, logEntryId) => sub.drains.operationSettled(workspaceId, logEntryId),
            reasoningEventNotify: (workspaceId, event) => host.notifyReasoningEvent(workspaceId, event),
            wakeSessionNotify: (payload) => sub.drains.notifyWakeSession(payload),
            injectSession: (args) => sub.delivery.injectSession(args),
            resolveCausalActors: (args) => host.readSessionCausalActors(args),
            resolvePersona: async (workspaceId, personaName) => {
                const personas = await (host.getPersonaReader()?.(workspaceId) ?? Promise.resolve([]));
                return personas.find((p) => p.name === personaName) ?? null;
            },
            collectProviderMetadata: (context) => host.collectProviderMetadata(context),
            preflightSpawn: (args) => sub.delivery.preflightSpawn(args),
            withWorkspaceTurn: (workspaceId, sessionId, run, signal) =>
                sub.workspaceGate.withTurn(workspaceId, sessionId, run, signal),
            // {§functionality-inspection}
            workspaceTurnStarting: async ({ workspaceId }) => {
                const { generation } = host.syncEnvironment();
                if (host.workspaceEnvGenerations.get(workspaceId) !== generation) {
                    await sub.hostResourceCache.refreshSources();
                    await sub.functionality.refreshAllIfChanged({ workspaceId }, { gate: "none" });
                    host.workspaceEnvGenerations.set(workspaceId, generation);
                } else {
                    for (const family of ["mcp", "skills"] as const) {
                        if (sub.functionality.families().includes(family)) {
                            await sub.functionality.refresh(family, { workspaceId }, { gate: "none", ifChanged: true });
                        }
                    }
                }
                await sub.functionality.refreshChanged({ workspaceId });
                return [];
            },
            cancelSession: async (sessionId, reason) => sub.drains.cancelSessionTree(sessionId, reason),
            // {§membership-auto-add} (#1717): announce only files that actually materialized as workspace members.
            admitMembers: async (identity, files) => {
                try {
                    const result = await sub.functionality.invoke("members", "add", { files }, identity, "operation");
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
            noticeNotify: (workspaceId, payload) => host.notifyNotice(workspaceId, payload),
            loopPacketNotify: (workspaceId, payload) => {
                host.notifications.emitRuntimeStream(workspaceId, "loop/packet", payload);
            },
            fileChangedNotify: (payload) => {
                host.notifications.broadcast({ workspaceId: payload.workspaceId }, "xyz.plurnk.workspace.file-changed", payload);
                sub.workspaceFileRooms.onFileChanged(payload);
            },
            entryChangedNotify: (payload) => {
                host.notifications.broadcast({ workspaceId: payload.workspaceId }, "xyz.plurnk.workspace.entry-changed", payload);
            },
        });
        sub.workspaceFiles = new WorkspaceFiles({
            db,
            mimetypes: sub.mimetypes,
            hostPaths: sub.hostPaths,
            storageAccounting: sub.storageAccounting,
            warmWorkspaceDerivations: (workspaceId, signal) => sub.engine.warmWorkspaceDerivations(workspaceId, signal),
            notifyFileChanged: (payload) => {
                host.notifications.broadcast({ workspaceId: payload.workspaceId }, "xyz.plurnk.workspace.file-changed", payload);
                sub.workspaceFileRooms.onFileChanged(payload);
            },
        });
        sub.workspaceFileRooms = new WorkspaceFileRooms({
            workspaceFiles: sub.workspaceFiles,
            noteActivity: () => host.noteActivity(),
            notifyFileChanged: (payload) => {
                host.notifications.broadcast({ workspaceId: payload.workspaceId }, "xyz.plurnk.workspace.file-changed", payload);
            },
        });
        sub.drains = new DrainSupervisor({
            db,
            engine: sub.engine,
            lifecycle: sub.lifecycle,
            runLoop: (args) => host.runDrainLoop(args),
            hasActiveStreams: (sessionId) => host.sessionHasActiveStreams(sessionId),
            readSystemPrompt: () => readInstructionsSystem(), // {§packet-inject}
            resolvePassiveProvider: (workspaceId, sessionId, loopId) => {
                host.syncEnvironment();
                return sub.sessionModels.optionalProviderForPassiveFit(workspaceId, sessionId, loopId);
            },
            emitLogEntry: async (workspaceId, logEntryId) => {
                await host.emitCommittedLogEntry(workspaceId, logEntryId);
            },
            readSessionSummary: async (workspaceId, sessionId) => {
                const overview = await host.readSessionOverview({
                    workspaceId,
                    sessionId,
                    limit: 1,
                    excerptChars: NotificationsEndpoint.excerptChars(),
                });
                return overview.sessions[0] ?? null;
            },
            readLoopActors: (workspaceId, sessionId, loopId) =>
                host.readSessionCausalActors({ workspaceId, sessionId, loopId }),
            emit: (workspaceId, method, params) => {
                if (method === "xyz.plurnk.notice.event") {
                    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- method narrowed to "xyz.plurnk.notice.event"
                    host.notifyNotice(workspaceId, params as DaemonNotificationPayloadMap["xyz.plurnk.notice.event"]);
                    return;
                }
                host.notifications.broadcast({ workspaceId }, method, params);
            },
        });
        sub.engine.onProposalPending((event) => {
            const { workspaceId, ...proposal } = event;
            host.notifications.broadcast({ workspaceId }, "xyz.plurnk.loop.proposal", proposal);
        });
        sub.engine.onClientInteractionPending((event) => {
            const { workspaceId, ...interaction } = event;
            host.notifications.broadcast({ workspaceId }, "xyz.plurnk.loop.interaction", interaction);
        });
        sub.engine.onGateSettled((event) => {
            const { workspaceId, ...settled } = event;
            host.notifications.broadcast({ workspaceId }, "xyz.plurnk.loop.gate-settled", settled);
        });
        sub.sessionModels = new SessionModels({
            db: sub.db,
            provider: sub.provider,
            policyChanged: (sessionId) => host.announceSessionPolicy(sessionId),
            sessionCurationOverflow: (sessionId, selectedProvider) =>
                sub.engine.sessionCurationOverflow(sessionId, selectedProvider),
            serviceOwnedKeys: () => sub.configService.serviceOwnedKeys(),
            workspaceOwnedKeys: (workspaceId) => sub.configService.workspaceOwnedKeys(workspaceId),
            hostEnv: () => sub.configService.hostEnv(),
        });
        sub.delivery = new MessageDelivery({
            db,
            sessionModels: sub.sessionModels,
            mimetypes: sub.mimetypes,
            inject: (args) => host.inject(args),
            sessionCreated: (workspaceId, sessionId) => sub.places.announceSessionCreated(workspaceId, sessionId),
            assertStorageWrite: (args) => sub.storageAccounting.assertWriteAdmitted(args),
            resolvePersona: async (workspaceId, personaName) => {
                const personas = await (host.getPersonaReader()?.(workspaceId) ?? Promise.resolve([]));
                return personas.find((p) => p.name === personaName) ?? null;
            },
            onSessionInjected: async ({ workspaceId, sourceSessionId, sourceLoopId, targetSessionId, explicitActor }) => {
                if (sourceSessionId === targetSessionId && explicitActor === undefined) return;
                const targetKey = `${workspaceId}:${targetSessionId}`;
                const targetOpen = await host.readActiveOpenExteriorActors(workspaceId, targetSessionId);
                if (explicitActor !== undefined && !isDefaultExteriorActor(explicitActor.id)) {
                    const normalized = projectExteriorActorProfile(explicitActor);
                    if (normalized !== undefined) {
                        host.sessionCausalActors.set(
                            targetKey,
                            normalizeExteriorActorProfiles([...targetOpen, normalized]),
                        );
                    }
                    return;
                }
                const parentActors = await host.readSessionCausalActors({
                    workspaceId,
                    sessionId: sourceSessionId,
                    loopId: sourceLoopId,
                });
                if (parentActors.length > 0) {
                    host.sessionCausalActors.set(
                        targetKey,
                        normalizeExteriorActorProfiles([...targetOpen, ...parentActors]),
                    );
                } else if (targetOpen.length === 0) {
                    host.sessionCausalActors.delete(targetKey);
                }
            },
        });
        sub.reads = new ClientReads({
            db: sub.db,
            engine: sub.engine,
            workspaceGate: sub.workspaceGate,
            residency: sub.residency,
            mimetypes: sub.mimetypes,
            hasSkillTreeSource: () => host.getSkillTreeSource() !== null,
            readSkillFileBytes: (args) => host.readSkillFileBytes(args),
        });
        sub.configService = new ConfigService({
            db: sub.db,
            hostPaths: sub.hostPaths,
            bridge: configBridge ?? null,
            sessionDelegate: {
                read: async (workspaceId, sessionId) => {
                    const [modelState, proposalState, session, visibility] = await Promise.all([
                        sub.sessionModels.readSessionConfigOverrides({ workspaceId, sessionId }),
                        readSessionPolicy(sub.db, sub.sessionModels, workspaceId, sessionId),
                        sub.places.readSession({ workspaceId, identity: { id: sessionId } }),
                        sub.places.readSessionVisibilityOverride({ workspaceId, sessionId }),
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
                    await host.setSessionModel({ workspaceId, sessionId, selector });
                },
                unsetModel: (workspaceId, sessionId) =>
                    sub.sessionModels.unsetSessionModel({ workspaceId, sessionId }),
                setChildModel: async (workspaceId, sessionId, selector) => {
                    await host.setSessionChildModel({ workspaceId, sessionId, selector });
                },
                unsetChildModel: async (workspaceId, sessionId) => {
                    const before = await sub.sessionModels.readSessionConfigOverrides({ workspaceId, sessionId });
                    if (before.childSelector === null) return false;
                    await host.setSessionChildModel({ workspaceId, sessionId, selector: null });
                    return true;
                },
                setPersona: async (workspaceId, sessionId, persona) => {
                    await host.setSessionPersona({
                        workspaceId,
                        sessionId,
                        persona: persona.length === 0 || persona === "none" ? null : persona,
                    });
                },
                unsetPersona: async (workspaceId, sessionId) => {
                    const before = await sub.places.readSession({ workspaceId, identity: { id: sessionId } });
                    if (before?.persona === undefined) return false;
                    await host.setSessionPersona({ workspaceId, sessionId, persona: null });
                    return true;
                },
                setEffort: async (workspaceId, sessionId, effort) => {
                    await host.setSessionEffort({ workspaceId, sessionId, effort });
                },
                unsetEffort: (workspaceId, sessionId) =>
                    sub.sessionModels.unsetSessionEffort({ workspaceId, sessionId }),
                setProposalPolicy: async (workspaceId, sessionId, policy) => {
                    await host.setSessionProposalPolicy({ workspaceId, sessionId, policy });
                },
                unsetProposalPolicy: async (workspaceId, sessionId) => {
                    const before = await readSessionPolicy(sub.db, sub.sessionModels, workspaceId, sessionId);
                    if (before.policy === null) return false;
                    await host.setSessionProposalPolicy({ workspaceId, sessionId, policy: null });
                    return true;
                },
                setVisibility: async (workspaceId, sessionId, visibility) => {
                    await host.setSessionVisibility({ workspaceId, sessionId, visibility });
                },
                unsetVisibility: (workspaceId, sessionId) =>
                    sub.places.unsetSessionVisibilityOverride({ workspaceId, sessionId }),
            },
            onServiceConfigChanged: () => host.reloadEnvironmentNow({ force: true, hydrateServiceConfig: false, broadcastReload: false }),
            onConfigChanged: async (event) => {
                if (
                    event.scope === "workspace"
                    && event.key === "PLURNK_SERVICE_ROOTS"
                    && event.workspaceId !== null
                ) {
                    host.workspaceEnvGenerations.set(event.workspaceId, -1);
                    if (host.isWorkspaceResident(event.workspaceId)) {
                        try {
                            await sub.functionality.refreshAllIfChanged(
                                { workspaceId: event.workspaceId },
                                { gate: "try" },
                            );
                            host.workspaceEnvGenerations.set(
                                event.workspaceId,
                                host.syncEnvironment().generation,
                            );
                        } catch (cause) {
                            if (!(cause instanceof OperationFailureError && cause.result.status === 409)) {
                                throw cause;
                            }
                        }
                    }
                }
                host.notifications.broadcast(
                    event.workspaceId === null ? "all" : { workspaceId: event.workspaceId },
                    "xyz.plurnk.config.changed",
                    event,
                );
            },
        });
        for (const action of sub.configService.actions()) {
            host.registerModuleAction(action);
        }
        sub.places = new WorkspacePlaces({
            db: sub.db,
            hostPaths: sub.hostPaths,
            engine: () => sub.engine,
            sessionModels: () => sub.sessionModels,
            storageAccounting: () => sub.storageAccounting,
            workspaceStorage: sub.storage,
            evictWorkspace: (workspaceId) => sub.residency.evict(workspaceId),
            parseWorkspaceConfig: (raw) => sub.configService.parseWorkspaceCreateConfig(raw),
            writeWorkspaceSecrets: (workspaceId, secrets) =>
                sub.configService.writeWorkspaceSecrets(workspaceId, secrets),
            resolvePersona: async (workspaceId, personaName) => {
                const personas = await (host.getPersonaReader()?.(workspaceId) ?? Promise.resolve([]));
                return personas.find((p) => p.name === personaName) ?? null;
            },
            personaPolicyChanged: (sessionId, override) => host.announceSessionPolicy(sessionId, override),
            broadcast: (target, method, params) => host.notifications.broadcast(target, method, params),
        });
        sub.clientOperations = new ClientOperations({
            db,
            engine: sub.engine,
            schemes: sub.schemes,
            mimetypes: sub.mimetypes,
            storageAccounting: sub.storageAccounting,
            notifyStreamEvent: (workspaceId, event) => host.notifyStreamEvent(workspaceId, event),
            notifyEntryChanged: (payload) =>
                host.notifications.broadcast({ workspaceId: payload.workspaceId }, "xyz.plurnk.workspace.entry-changed", payload),
            residency: sub.residency,
            workspaceGate: sub.workspaceGate,
            assertModelSession: (workspaceId, sessionId) =>
                sub.sessionModels.assertModelSession(workspaceId, sessionId),
            assertSessionOwned: (workspaceId, sessionId) => sub.places.assertSessionOwned(workspaceId, sessionId),
            emitLogEntry: async (workspaceId, logEntryId) => {
                await host.emitCommittedLogEntry(workspaceId, logEntryId);
            },
        });
    return sub;
};
