// {§module-lifecycle} {§module-shutdown-order} {§content-store}
// Boot lifecycle recovery and deadline-bounded daemon shutdown orchestration.

import type {
    ApplicationSessionDeletion,
    DaemonNotificationPayloadMap,
    ServiceStorageStatus,
} from "@plurnk/plurnk-contracts";
import type { ApplicationPort } from "@plurnk/plurnk-contracts/port";
import Meta, { ConfigurationError } from "@plurnk/plurnk-meta";
import type { Mimetypes } from "@plurnk/plurnk-mimetypes/runtime";
import type { Db } from "../sql/Db.ts";
import type Engine from "../loop/Engine.ts";
import ExecutorRegistry from "../schemes/ExecutorRegistry.ts";
import type HostPaths from "../config/HostPaths.ts";
import MembershipMaterialization from "../schemes/MembershipMaterialization.ts";
import type SchemeRegistry from "../schemes/SchemeRegistry.ts";
import StopDeadline from "../loop/StopDeadline.ts";
import { readInstructionsSystem } from "../teaching/teaching-corpus.ts";
import Exec from "../schemes/Exec.ts";
import type ClientOperations from "./ClientOperations.ts";
import type ConfigurationDiagnostics from "./ConfigurationDiagnostics.ts";
import type DaemonModules from "./DaemonModules.ts";
import type DrainSupervisor from "./DrainSupervisor.ts";
import type Functionality from "./Functionality.ts";
import FunctionalityManager from "../teaching/FunctionalityManager.ts";
import type { HostSetupSeam } from "./ModuleHost.ts";
import type NotificationHub from "./NotificationHub.ts";
import type HostResourceCache from "./HostResourceCache.ts";
import type Retention from "./Retention.ts";
import StorageAccounting from "../schemes/StorageAccounting.ts";
import type WorkspaceResidency from "./WorkspaceResidency.ts";

export const startDaemonLifecycle = async (args: {
    readonly db: Db;
    readonly hostPaths: HostPaths;
    readonly discoveryCwd: string;
    readonly configuration: ConfigurationDiagnostics;
    readonly retention: Retention | null;
    readonly hostResourceCache?: HostResourceCache;
    readonly storageAccounting: StorageAccounting;
    readonly clientOperations: ClientOperations;
    readonly drains: DrainSupervisor;
    readonly mimetypes: Mimetypes;
    readonly engine: Engine;
    readonly schemes: SchemeRegistry;
    readonly functionality: Functionality;
    readonly residency: WorkspaceResidency;
    readonly modules: DaemonModules;
    readonly notifications: NotificationHub;
    readonly hostSeam: ApplicationPort & HostSetupSeam;
    readonly isStarted: () => boolean;
    readonly storageStatus: (query?: {
        readonly workspaceId?: number;
        readonly refresh?: boolean;
        readonly readOnly?: boolean;
    }) => Promise<ServiceStorageStatus>;
    readonly deleteSession: (target: {
        readonly workspaceId: number;
        readonly sessionId: number;
    }) => Promise<ApplicationSessionDeletion>;
    readonly onFileChanged?: (payload: DaemonNotificationPayloadMap["xyz.plurnk.workspace.file-changed"]) => void;
}): Promise<void> => {
    const {
        db,
        hostPaths,
        discoveryCwd,
        configuration,
        retention,
        hostResourceCache,
        storageAccounting,
        drains,
        mimetypes,
        engine,
        schemes,
        functionality,
        residency,
        modules,
        notifications,
        hostSeam,
        isStarted,
        storageStatus,
        deleteSession,
        onFileChanged,
    } = args;
    const hostSkillAuthorities = hostResourceCache !== undefined
        ? await hostResourceCache.refreshSources()
        : ["plurnk"];
    if (retention !== null) {
        const storage = await retention.prepareStorage(hostSkillAuthorities);
        if (storage.converted) {
            console.error(
                `database: converted to auto_vacuum=${retention.policy.autoVacuum} (${storage.pagesBefore} → ${storage.pagesAfter} pages)`,
            );
        }
    }
    await storageAccounting.applySqliteLimits();
    if (retention !== null && StorageAccounting.validateConfiguration().quotaBytes > 0) {
        const initialStorage = await storageStatus({ refresh: true, readOnly: true });
        if (initialStorage.state === "pressure" || initialStorage.state === "exceeded") {
            await retention.run(Date.now(), { forceVacuum: true, pressure: true });
            await storageStatus({ refresh: true, readOnly: true });
        }
    }
    drains.start();
    retention?.start((cause) => {
        console.error("retention pass failed:", cause instanceof Error ? cause.message : String(cause));
    });
    const extensionInspection = await configuration.capture("extensions", () =>
        Meta.inspectConfiguredExtensions(discoveryCwd, process.env));
    for (const entry of extensionInspection ?? []) {
        if (entry.status === "missing" || entry.status === "invalid") {
            configuration.record("extensions", new ConfigurationError("PLURNK_SERVICE_EXTENSIONS", entry.detail));
        }
    }
    await mimetypes.ready();
    const executors = await ExecutorRegistry.build({ cwd: discoveryCwd });
    for (const { runtime, error } of executors.configurationErrors()) {
        configuration.record(`executor:${runtime}`, error);
    }
    engine.setExecutors(executors);
    engine.setFunctionalityDocuments((workspaceId) => functionality.documents(workspaceId)); // {§exec-target-routing}
    schemes.registerRuntimeSchemes(executors); // {§exec}
    await configuration.capture("schemes", () => schemes.discoverExternal(discoveryCwd)); // {§extension-discovery}
    await modules.setup(hostSeam);
    // {§functionality-model-projection} {§question-tool} {§storage-quota}
    await functionality.ready();
    engine.registerRuntimes(
        FunctionalityManager.runtimeRegistrations(functionality, {
            storagePort: {
                db,
                hostPaths,
                storageStatus,
                deleteSession,
                invalidateMembership: (workspaceId, exactPath) => MembershipMaterialization.invalidate(db, workspaceId, exactPath),
                invalidateWorkspaceFs: (projectRoot) => storageAccounting.invalidateWorkspaceFs(projectRoot),
                collectAfterDeletion: (workspaceId) => storageAccounting.collectAfterDeletion(workspaceId),
                notifyFileChanged: (payload: DaemonNotificationPayloadMap["xyz.plurnk.workspace.file-changed"]) => {
                    notifications.broadcast({ workspaceId: payload.workspaceId }, "xyz.plurnk.workspace.file-changed", payload);
                    onFileChanged?.(payload);
                },
            },
        }),
    );
    await configuration.capture("schemes", () => schemes.ready());
    residency.publish();
    await recoverDaemonLifecycle({
        db,
        engine,
        drains,
        isStarted,
    });
    await modules.start(hostSeam);
    modules.admitMounts();
};

const recoverDaemonLifecycle = async (args: {
    readonly db: Db;
    readonly engine: Engine;
    readonly drains: DrainSupervisor;
    readonly isStarted: () => boolean;
}): Promise<void> => {
    const { db, engine, drains, isStarted } = args;
    await db.recovery_settle_process_owners({});

    const systemPrompt = await readInstructionsSystem(); // {§packet-inject}
    await engine.rehydrateGatesAfterRecovery(async ({ workspaceId, sessionId, loopId }) => {
        if (!isStarted()) return;
        const woke = await engine.wakeGatedLoop(loopId);
        if (!woke) return;
        const freshSystemPrompt = await readInstructionsSystem();
        const started = await drains.ensureDrain({
            workspaceId,
            sessionId,
            systemPrompt: freshSystemPrompt,
        });
        started?.drainPromise.catch((err: unknown) => {
            if (isStarted()) {
                console.error(`resumed proposal drain failed for session ${sessionId}:`, err);
            }
        });
    });
    const queued = await db.recovery_queued_sessions.all<{
        session_id: number;
        workspace_id: number;
        origin: string;
    }>({});
    const invalidQueued = queued.find(({ origin }) => origin !== "model");
    if (invalidQueued !== undefined) {
        throw new Error(
            `Queued provider work belongs to ${invalidQueued.origin} session ${invalidQueued.session_id}; only model sessions may enter inference.`,
        );
    }
    const parked = await db.recovery_parked_sessions.all<{
        session_id: number;
        workspace_id: number;
        origin: string;
    }>({});
    const invalidParked = parked.find(({ origin }) => origin !== "model");
    if (invalidParked !== undefined) {
        throw new Error(
            `Parked provider work belongs to ${invalidParked.origin} session ${invalidParked.session_id}; only model sessions may enter inference.`,
        );
    }
    for (const row of queued) {
        const started = await drains.ensureDrain({
            workspaceId: row.workspace_id,
            sessionId: row.session_id,
            systemPrompt,
        });
        started?.drainPromise.catch((err: unknown) => {
            if (isStarted()) {
                console.error(`recovered drain failed for session ${row.session_id}:`, err);
            }
        });
    }
    for (const row of parked) {
        await drains.scheduleWakes(
            row.workspace_id,
            row.session_id,
            systemPrompt,
        );
    }
};

export const stopDaemon = async (args: {
    readonly db: Db;
    readonly engine: Engine;
    readonly drains: DrainSupervisor;
    readonly clientOperations: ClientOperations;
    readonly residency: WorkspaceResidency;
    readonly functionality: Functionality;
    readonly modules: DaemonModules;
    readonly schemes: SchemeRegistry;
    readonly mimetypes: Mimetypes;
    readonly ownsMimetypes: boolean;
    readonly retention: Retention | null;
    readonly deadline?: StopDeadline;
}): Promise<void> => {
    const {
        db,
        engine,
        drains,
        clientOperations,
        residency,
        functionality,
        modules,
        schemes,
        mimetypes,
        ownsMimetypes,
        retention,
        deadline,
    } = args;

    const derivationAbort = new DOMException("daemon stopping", "AbortError");
    const shutdown = deadline ?? new StopDeadline();
    retention?.stop();
    const exec = schemes.get("exec");
    const questionStartupResult = exec instanceof Exec
        ? await shutdown.settle("await question startups", () => exec.awaitQuestionStartups())
        : null;
    const proposalStartupResult = await shutdown.settle(
        "await proposal preparations",
        () => engine.awaitProposalPreparations(),
    );
    if (exec instanceof Exec) {
        exec.wakeAllTurnSettlements();
    }
    const suspendedProposalSessions = engine.suspendProposalsForShutdown();
    const questionSessions = exec instanceof Exec ? exec.questionActiveSessionIds() : [];
    const gateSessionIds = [...new Set([...suspendedProposalSessions, ...questionSessions])];
    const gateSuspendResult = gateSessionIds.length > 0
        ? await shutdown.settle("suspend gate drains", () => drains.awaitSessionsDrained(gateSessionIds))
        : null;
    const questionSuspendResult = await shutdown.settle(
        "suspend question interactions",
        () => engine.suspendQuestionsForShutdown(),
    );
    engine.cancelDerivations(derivationAbort);
    drains.beginStop("daemon_stopping");
    clientOperations.beginStop("daemon_stopping");
    residency.beginStop();

    // Stop accepting external work immediately, but do not await listener
    // closure before cancelling active sessions: an SSE connection may itself be
    // waiting for the session cancellation that follows.
    const modulePhases = modules.beginStop();
    const moduleStop = shutdown.settle("modules stop", () => modulePhases.stop());

    // {§module-shutdown-order} — the settle sequence is DEADLINE-BOUNDED: a child
    // that never closes (a wedged MCP server, a stuck stream) must not hang
    // the daemon forever.
    const drainResult = await shutdown.settle("drains idle", () => drains.idle());
    const clientResult = await shutdown.settle("client operations idle", () => clientOperations.idle());
    const residencyResult = await shutdown.settle("workspace Functionality transitions", () => residency.settle());
    const functionalityResult = await shutdown.settle("functionality publications", () => functionality.settle());
    const moduleStopResult = await moduleStop;
    const streamingResult = await shutdown.settle("streaming schemes idle", async () => {
        if (!(exec instanceof Exec)) return;
        await exec.idle();
    });
    const derivationResult = await shutdown.settle("derivation drain", () => engine.drainDerivations(derivationAbort));
    const mimetypeResult = ownsMimetypes
        ? await shutdown.settle("mimetypes dispose", () => mimetypes.dispose())
        : null;
    const schemeResult = await shutdown.settle("schemes close", () => schemes.close());
    const wakeResult = await shutdown.settle("drains idle (wake)", () => drains.idle());
    const moduleCloseResult = await shutdown.settle("modules close", () => modulePhases.close());
    // {§content-store} — the operator's retention runs once more before the statistics.
    const collectResult = await shutdown.settle("retention", async () => retention?.run());
    const optimizeResult = await shutdown.settle("database optimize", () => db.maintenance_optimize.run({}));
    const checkpointResult = await shutdown.settle("database wal checkpoint", () => db.maintenance_wal_checkpoint_truncate.run({}));
    const flattenErrors = (reason: unknown): readonly unknown[] =>
        reason instanceof AggregateError ? reason.errors.flatMap(flattenErrors) : [reason];
    const closeErrors = [
        ...(questionStartupResult === null ? [] : [questionStartupResult]),
        proposalStartupResult,
        ...(gateSuspendResult === null ? [] : [gateSuspendResult]),
        questionSuspendResult,
        moduleStopResult,
        moduleCloseResult,
        residencyResult,
        functionalityResult,
        drainResult,
        clientResult,
        streamingResult,
        derivationResult,
        collectResult,
        ...(mimetypeResult === null ? [] : [mimetypeResult]),
        schemeResult,
        wakeResult,
        optimizeResult,
        checkpointResult,
    ]
        .filter((result): result is PromiseRejectedResult => result.status === "rejected")
        .flatMap((result) => flattenErrors(result.reason))
        .filter((error) => error !== derivationAbort);
    if (closeErrors.length > 0) throw new AggregateError(closeErrors, "daemon shutdown failed");
};
