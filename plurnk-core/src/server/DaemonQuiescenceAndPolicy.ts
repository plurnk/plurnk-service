// {§service-quiescence} {§operator-config-workspace-settings} {§mcp-server-definition}
// Daemon configuration validation, policy projection, display capabilities, and quiescence snapshot.
import {
    MCP_WORKSPACE_TRANSPORTS,
    SESSION_VISIBILITIES,
    SKILL_WORKSPACE_SOURCES,
    Validator,
    isRecord,
    type ApplicationDaemonPolicy,
    type ApplicationMcpPolicy,
    type ApplicationProvidersPolicy,
    type ApplicationSchedulePolicy,
    type ApplicationSkillsPolicy,
    type ClientDisplayCapabilities,
    type McpWorkspaceTransport,
    type ServiceQuiescence,
    type SessionVisibility,
    type SkillWorkspaceSource,
} from "@plurnk/plurnk-contracts";
import Meta, { ConfigurationError, Knob } from "@plurnk/plurnk-meta";
import type { Mimetypes } from "@plurnk/plurnk-mimetypes/runtime";
import {
    providerEgressPolicyFromEnv,
    validateAttributionHeadersFromEnv,
    validateProviderDeclarationsFromEnv,
} from "@plurnk/plurnk-providers";
import { validateConfiguration as validateSchedule } from "@plurnk/plurnk-schedule";
import ConfigPolicy from "../config/ConfigPolicy.ts";
import type { Db } from "../sql/Db.ts";
import type Engine from "../loop/Engine.ts";
import ExecutorRegistry from "../schemes/ExecutorRegistry.ts";
import FileCreationPolicy from "../config/file-creation-policy.ts";
import HostEffectBurstBreaker from "../loop/HostEffectBurstBreaker.ts";
import type HostPaths from "../config/HostPaths.ts";
import ProjectRootPolicy from "../config/ProjectRootPolicy.ts";
import ProposalPolicies from "../session/ProposalPolicies.ts";
import type SchemeRegistry from "../schemes/SchemeRegistry.ts";
import ServiceUpdater from "./ServiceUpdater.ts";
import TurnDispositionHandler from "../loop/TurnDispositionHandler.ts";
import EffectPolicy from "../schemes/EffectPolicy.ts";
import Exec from "../schemes/Exec.ts";
import { agentRootScopes } from "../config/AgentRoots.ts";
import type ClientOperations from "./ClientOperations.ts";
import type ConfigService from "./ConfigService.ts";
import type ConfigurationDiagnostics from "./ConfigurationDiagnostics.ts";
import type DaemonModules from "./DaemonModules.ts";
import type DrainSupervisor from "./DrainSupervisor.ts";
import type Functionality from "./Functionality.ts";
import { serviceMembers } from "./MembersFunctionality.ts";
import NotificationsEndpoint from "./NotificationsEndpoint.ts";
import Retention, { retentionPolicy } from "./Retention.ts";
import StorageAccounting from "../schemes/StorageAccounting.ts";
import { validateUsageConfiguration } from "./ServiceUsage.ts";
import WorkspaceFiles from "./WorkspaceFiles.ts";
import type WorkspaceResidency from "./WorkspaceResidency.ts";

export const idleExitSeconds = (): number => Knob.integer("PLURNK_SERVICE_IDLE_EXIT_SEC", 0);

export const passiveIdleExitSeconds = (): number => Knob.integer("PLURNK_SERVICE_PASSIVE_IDLE_EXIT_SEC", 0);

export const idleScheduleMode = (): "hold" | "delegate" =>
    Knob.choice("PLURNK_SERVICE_IDLE_SCHEDULE_MODE", ["hold", "delegate"] as const);

export const idleScheduleHorizonSeconds = (): number =>
    Knob.integer("PLURNK_SERVICE_IDLE_SCHEDULE_HORIZON_SEC", 0);

export const validateIdleConfiguration = (): void => {
    idleExitSeconds();
    passiveIdleExitSeconds();
    idleScheduleMode();
    idleScheduleHorizonSeconds();
};

const validateProviderCredentials = (env: NodeJS.ProcessEnv = process.env): void => {
    try {
        validateProviderDeclarationsFromEnv(env);
    } catch (cause) {
        if (cause instanceof ConfigurationError) throw cause;
        const key = cause instanceof Error && "key" in cause && typeof cause.key === "string"
            ? cause.key
            : "PLURNK_PROVIDERS_PROVIDER";
        throw new ConfigurationError(key, cause instanceof Error ? cause.message : String(cause));
    }
};

const sessionVisibilityDefault = (): SessionVisibility =>
    Knob.choice("PLURNK_SESSION_VISIBILITY", SESSION_VISIBILITIES);

export const validateDaemonConfiguration = (): void => {
    Meta.allowedExtensions(process.env);
    ConfigPolicy.validateAllowlist(process.env);
    ProjectRootPolicy.parse();
    FileCreationPolicy.serviceScope();
    EffectPolicy.validateConfiguration();
    ProposalPolicies.read();
    sessionVisibilityDefault();
    HostEffectBurstBreaker.validateConfiguration();
    TurnDispositionHandler.configuredWaitSeconds();
    retentionPolicy();
    StorageAccounting.validateConfiguration();
    validateUsageConfiguration();
    WorkspaceFiles.validateConfiguration();
    Exec.validateConfiguration();
    ExecutorRegistry.validateConfiguration();
    ServiceUpdater.validateConfiguration();
    NotificationsEndpoint.heartbeatMs();
    NotificationsEndpoint.bufferSize();
    validateIdleConfiguration();
    providerEgressPolicyFromEnv(process.env, "daemon");
    validateAttributionHeadersFromEnv(process.env);
    validateProviderCredentials(process.env);
};

export const validateWorkspaceConfiguration = (): void => {
    agentRootScopes();
    serviceMembers();
};

export const captureReloadableConfiguration = (
    configuration: ConfigurationDiagnostics,
    hostPaths: HostPaths,
): void => {
    configuration.captureSync("client-config", () => ConfigPolicy.validateAllowlist(process.env));
    configuration.captureSync("project-root-confinement", () => ProjectRootPolicy.parse(process.env, hostPaths.home));
    configuration.captureSync("file-creation", () => FileCreationPolicy.serviceScope());
    configuration.captureSync("effect-policy", () => EffectPolicy.validateConfiguration());
    configuration.captureSync("proposal-policy", () => ProposalPolicies.read());
    configuration.captureSync("session-visibility", () => sessionVisibilityDefault());
    configuration.captureSync("host-effect-burst", () => HostEffectBurstBreaker.validateConfiguration());
    configuration.captureSync("wait", () => TurnDispositionHandler.configuredWaitSeconds());
    configuration.captureSync("retention", () => retentionPolicy());
    configuration.captureSync("storage", () => StorageAccounting.validateConfiguration());
    configuration.captureSync("usage", () => validateUsageConfiguration());
    configuration.captureSync("workspace-files", () => WorkspaceFiles.validateConfiguration());
    configuration.captureSync("execution", () => Exec.validateConfiguration(hostPaths));
    configuration.captureSync("updater", () => ServiceUpdater.validateConfiguration());
    configuration.captureSync("notifications", () => {
        NotificationsEndpoint.heartbeatMs();
        NotificationsEndpoint.bufferSize();
        NotificationsEndpoint.sessionsLimit();
        NotificationsEndpoint.excerptChars();
    });
    configuration.captureSync("idle-hibernation", () => validateIdleConfiguration());
    configuration.captureSync("schedule", () => validateSchedule());
    configuration.captureSync("workspace-config", () => {
        agentRootScopes();
        serviceMembers();
    });
    configuration.captureSync("provider-egress", () => providerEgressPolicyFromEnv(process.env, "daemon"));
    configuration.captureSync("provider-attribution", () => validateAttributionHeadersFromEnv(process.env));
    configuration.captureSync("provider-credentials", () => validateProviderCredentials(process.env));
};

export const captureStartupConfiguration = async (
    db: Db,
    configuration: ConfigurationDiagnostics,
    hostPaths: HostPaths,
): Promise<Retention | null> => {
    await configuration.capture("project-root-confinement", () => ProjectRootPolicy.parse(process.env, hostPaths.home));
    await configuration.capture("file-creation", () => FileCreationPolicy.serviceScope());
    await configuration.capture("effect-policy", () => EffectPolicy.validateConfiguration());
    await configuration.capture("proposal-policy", () => ProposalPolicies.read());
    await configuration.capture("host-effect-burst", () => HostEffectBurstBreaker.validateConfiguration());
    await configuration.capture("wait", () => TurnDispositionHandler.configuredWaitSeconds());
    await configuration.capture("execution", () => Exec.validateConfiguration(hostPaths));
    await configuration.capture("notifications", () => {
        NotificationsEndpoint.heartbeatMs();
        NotificationsEndpoint.bufferSize();
        NotificationsEndpoint.sessionsLimit();
        NotificationsEndpoint.excerptChars();
    });
    await configuration.capture("idle-hibernation", () => validateIdleConfiguration());
    await configuration.capture("provider-egress", () => providerEgressPolicyFromEnv(process.env, "daemon"));
    await configuration.capture("provider-attribution", () => validateAttributionHeadersFromEnv(process.env));
    await configuration.capture("storage", () => StorageAccounting.validateConfiguration());
    await configuration.capture("workspace-files", () => WorkspaceFiles.validateConfiguration());
    return await configuration.capture("retention", () => new Retention(db, retentionPolicy()));
};

export const listDaemonClientDisplayCapabilities = async (
    schemes: SchemeRegistry,
    mimetypes: Mimetypes,
): Promise<ClientDisplayCapabilities> => {
    const schemeItems: ClientDisplayCapabilities = schemes
        .list()
        .filter((scheme) => scheme !== "exec")
        .map((scheme) => {
            const glyph = schemes.manifestFor(scheme)?.glyph;
            return {
                kind: "scheme" as const,
                scheme,
                display: glyph === undefined ? {} : { glyph },
            };
        });
    const mimetypeItems: ClientDisplayCapabilities = (await mimetypes.displayMetadata()).map(
        ({ mimetype, glyph }) => ({
            kind: "mimetype" as const,
            mimetype,
            display: glyph.length === 0 ? {} : { glyph },
        }),
    );
    return Validator.assertClientDisplayCapabilities([...schemeItems, ...mimetypeItems]);
};

export const computeDaemonPolicy = (
    hostPaths: HostPaths,
    functionality: Functionality,
    configService: ConfigService,
): ApplicationDaemonPolicy => {
    let projectRoot: ApplicationDaemonPolicy["projectRoot"] = "none";
    try {
        projectRoot = ProjectRootPolicy.parse(process.env, hostPaths.home).mode;
    } catch (cause) {
        if (!(cause instanceof ConfigurationError)) throw cause;
    }
    let providers: ApplicationProvidersPolicy | undefined;
    try {
        const egress = providerEgressPolicyFromEnv(process.env, "daemon");
        providers = {
            publicOnly: egress.publicOnly,
            httpsOnly: egress.httpsOnly,
            ...(egress.hosts !== undefined ? { hosts: [...egress.hosts] } : {}),
        };
    } catch (cause) {
        if (!(cause instanceof ConfigurationError)) throw cause;
        providers = { publicOnly: true, httpsOnly: true, hosts: [] };
    }
    const rawMcp = functionality.policy("mcp");
    let mcp: ApplicationMcpPolicy | undefined;
    if (
        isRecord(rawMcp)
        && Array.isArray(rawMcp.workspaceTransports)
        && rawMcp.workspaceTransports.every((item): item is McpWorkspaceTransport =>
            typeof item === "string" && (MCP_WORKSPACE_TRANSPORTS as readonly string[]).includes(item))
        && typeof rawMcp.publicOnly === "boolean"
    ) {
        mcp = {
            workspaceTransports: [...rawMcp.workspaceTransports],
            publicOnly: rawMcp.publicOnly,
            ...(typeof rawMcp.httpsOnly === "boolean" ? { httpsOnly: rawMcp.httpsOnly } : {}),
            ...(Array.isArray(rawMcp.hosts) && rawMcp.hosts.every((h): h is string => typeof h === "string")
                ? { hosts: [...rawMcp.hosts] }
                : {}),
        };
    }
    const rawSkills = functionality.policy("skills");
    let skills: ApplicationSkillsPolicy | undefined;
    if (
        isRecord(rawSkills)
        && Array.isArray(rawSkills.workspaceSources)
        && rawSkills.workspaceSources.every((item): item is SkillWorkspaceSource =>
            typeof item === "string" && (SKILL_WORKSPACE_SOURCES as readonly string[]).includes(item))
        && typeof rawSkills.publicOnly === "boolean"
    ) {
        skills = {
            workspaceSources: [...rawSkills.workspaceSources],
            publicOnly: rawSkills.publicOnly,
            ...(typeof rawSkills.httpsOnly === "boolean" ? { httpsOnly: rawSkills.httpsOnly } : {}),
            ...(Array.isArray(rawSkills.hosts) && rawSkills.hosts.every((h): h is string => typeof h === "string")
                ? { hosts: [...rawSkills.hosts] }
                : {}),
        };
    }
    const rawSchedule = functionality.policy("schedule");
    let schedule: ApplicationSchedulePolicy | undefined;
    if (
        isRecord(rawSchedule)
        && typeof rawSchedule.minIntervalSeconds === "number"
        && typeof rawSchedule.maxPerWorkspace === "number"
        && typeof rawSchedule.maxTotal === "number"
    ) {
        schedule = {
            minIntervalSeconds: rawSchedule.minIntervalSeconds,
            maxPerWorkspace: rawSchedule.maxPerWorkspace,
            maxTotal: rawSchedule.maxTotal,
        };
    }
    return {
        projectRoot,
        families: functionality.families(),
        familyScopes: functionality.familyScopes(),
        config: configService.policy(),
        ...(providers === undefined ? {} : { providers }),
        ...(mcp === undefined ? {} : { mcp }),
        ...(skills === undefined ? {} : { skills }),
        ...(schedule === undefined ? {} : { schedule }),
    };
};

export const computeDaemonQuiescence = async (deps: {
    readonly db: Db;
    readonly engine: Engine;
    readonly clientOperations: ClientOperations;
    readonly drains: DrainSupervisor;
    readonly schemes: SchemeRegistry;
    readonly residency: WorkspaceResidency;
    readonly functionality: Functionality;
    readonly modules: DaemonModules;
    readonly hasPendingFileRoomFlushes?: () => boolean;
    readonly lastActivityMs: number;
    readonly idleSinceMs: number | null;
    readonly setActivityTiming: (lastActivityMs: number, idleSinceMs: number | null) => void;
}): Promise<ServiceQuiescence> => {
    const now = Date.now();
    const blockers = new Set<string>();
    const paused = deps.engine.indefiniteReviewWaitState();
    const activeLoopRows = await deps.db.quiescence_active_loop_ids.all<{ id: number }>({});
    const hasRunningDbLoop = activeLoopRows.some(({ id }) => !paused.loopIds.has(id));
    if (
        deps.clientOperations.hasActiveOperations()
        || deps.drains.hasActiveWork(paused.sessionIds)
        || hasRunningDbLoop
    ) {
        blockers.add("loop:running");
    }
    const exec = deps.schemes.get("exec");
    if (exec instanceof Exec && exec.hasActiveNonQuestionSpawns()) {
        blockers.add("exec:running");
    }
    if (deps.engine.hasActiveDerivations()) {
        blockers.add("workspace:deriving");
    }
    if (deps.residency.hasActiveTransitions() || deps.functionality.hasActivePreparations()) {
        blockers.add("workspace:preparing");
    }
    if (deps.engine.hasEphemeralClientInteractions()) {
        blockers.add("interaction:ephemeral");
    }
    if (deps.hasPendingFileRoomFlushes?.() === true) {
        blockers.add("files:flushing");
    }
    const moduleQuiescence = await deps.modules.quiescence();
    for (const blocker of moduleQuiescence.blockers) {
        blockers.add(blocker);
    }
    const { nextWakeAt } = moduleQuiescence;
    if (nextWakeAt !== null) {
        let mode: "hold" | "delegate" = "hold";
        let horizonSeconds = 60;
        try {
            mode = idleScheduleMode();
        } catch {
            mode = "hold";
        }
        try {
            horizonSeconds = idleScheduleHorizonSeconds();
        } catch {
            horizonSeconds = 60;
        }
        const remainingMs = Date.parse(nextWakeAt) - now;
        if (!Number.isNaN(remainingMs) && remainingMs <= horizonSeconds * 1000) {
            blockers.add("schedule:imminent");
        } else if (mode === "hold") {
            blockers.add("schedule:armed");
        }
    }
    const sortedBlockers = [...blockers].toSorted();
    if (sortedBlockers.length > 0) {
        deps.setActivityTiming(Math.max(deps.lastActivityMs, now), null);
        return Validator.assertServiceQuiescence({
            idle: false,
            idleSince: null,
            blockers: sortedBlockers,
            nextWakeAt,
        });
    }
    const resolvedIdleSince = deps.idleSinceMs ?? Math.min(now, deps.lastActivityMs);
    deps.setActivityTiming(deps.lastActivityMs, resolvedIdleSince);
    return Validator.assertServiceQuiescence({
        idle: true,
        idleSince: new Date(resolvedIdleSince).toISOString(),
        blockers: [],
        nextWakeAt,
    });
};
