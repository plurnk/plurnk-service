// {§module-lifecycle} {§service-quiescence} Module host seam, config/state entries, quiescence, and lifecycle orchestration for Daemon.

import {
    sessionScheduleAccess,
} from "@plurnk/plurnk-contracts";
import type {
    ApplicationPersonaProjection,
    FunctionalityFamilyHandle,
    Notice,
    PlurnkStatement,
    ServiceQuiescence,
} from "@plurnk/plurnk-contracts";
import type {
    ClientToolCallInput,
    DaemonModule,
    ModuleActionContext,
    ProviderMetadataContext,
    ProviderMetadataContributor,
    WorkspaceModuleEntryListQuery,
    WorkspaceModuleEntryRecord,
    WorkspacePaths,
} from "@plurnk/plurnk-modules";
import type StopDeadline from "../loop/StopDeadline.ts";
import PlurnkSkill from "../teaching/PlurnkSkill.ts";
import ConfigPolicy from "../config/ConfigPolicy.ts";
import WorkspaceConfig from "../config/WorkspaceConfig.ts";
import ExecEnv from "../config/exec-env.ts";
import { lowerClientToolCalls } from "./ClientCallLowering.ts";
import { startDaemonLifecycle, stopDaemon } from "./DaemonLifecycle.ts";
import {
    captureStartupConfiguration,
    computeDaemonQuiescence,
} from "./DaemonQuiescenceAndPolicy.ts";
import {
    buildServicePaths,
    buildWorkspacePaths,
    clearDaemonWorkspaceModuleEntries,
    collectProviderMetadata,
    deleteDaemonWorkspaceModuleEntry,
    listDaemonWorkspaceModuleEntries,
    readDaemonServiceModuleState,
    readDaemonWorkspaceModuleEntry,
    readSessionEnvironmentSnapshot,
    replaceDaemonServiceModuleState,
    writeDaemonWorkspaceModuleEntry,
    writeDaemonWorkspaceModuleState,
} from "./DaemonSeamHelpers.ts";

import EnvFunctionality from "../schemes/EnvFunctionality.ts";
import type {
    HostFunctionalityAdapter,
    HostSetupSeam,
    WorkspaceCapabilityProvider,
    WorkspaceCapabilityPublication,
    WorkspaceCapabilityReplacement,
} from "./ModuleHost.ts";
import SessionCapabilities from "../session/SessionCapabilities.ts";


import type { DaemonContext } from "./DaemonBootstrap.ts";

export async function invokeDaemonModuleAction(ctx: DaemonContext, name: string, params: Readonly<Record<string, unknown>>, context: ModuleActionContext): Promise<unknown> {
        ctx.syncEnvironment();
        let resolvedContext = context;
        if (
            context.scope === "workspace" &&
            context.sessionId !== undefined &&
            (context.isAdmin === undefined || context.scheduleAccess === undefined)
        ) {
            const sess = await SessionCapabilities.readSession(ctx.sub.db, context.sessionId);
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
        return await ctx.sub.modules.invokeAction(name, params, resolvedContext);
    }

export function registerDaemonWorkspaceCapabilityProvider(ctx: DaemonContext, namespaceOwner: string, provider: WorkspaceCapabilityProvider): void {
        ctx.sub.residency.registerProvider(namespaceOwner, provider);
    }

export function registerDaemonFunctionalityAdapter(ctx: DaemonContext, adapter: HostFunctionalityAdapter): FunctionalityFamilyHandle {
        return ctx.sub.functionality.register(adapter);
    }

export function registerDaemonPersonaReader(ctx: DaemonContext, reader: (workspaceId: number) => Promise<readonly ApplicationPersonaProjection[]>): void {
        if (ctx.state.personaReader !== null) throw new Error("registerPersonaReader: persona reader is already registered");
        ctx.state.personaReader = reader;
    }

    // {§module-seam-slices} {§provider-request-authority}
export function registerDaemonProviderMetadataContributor(ctx: DaemonContext, contributor: ProviderMetadataContributor): void {
        if (typeof contributor !== "function") {
            throw new TypeError("registerProviderMetadataContributor: contributor must be a function");
        }
        ctx.state.providerMetadataContributors.push(contributor);
    }

export function collectDaemonProviderMetadata(ctx: DaemonContext, context: ProviderMetadataContext): Promise<Readonly<Record<string, string>> | undefined> {
        return collectProviderMetadata(ctx.state.providerMetadataContributors, context);
    }

export async function readDaemonServiceEnvironment(ctx: DaemonContext): Promise<(ambient?: NodeJS.ProcessEnv) => NodeJS.ProcessEnv> {
        const snapshot = await EnvFunctionality.service(ctx.sub.db, ctx.sub.hostPaths);
        return (ambient) => snapshot(ambient).env;
    }

export async function readDaemonWorkspaceEnvironment(ctx: DaemonContext, workspaceId: number): Promise<(ambient?: NodeJS.ProcessEnv) => NodeJS.ProcessEnv> {
        const snapshot = await EnvFunctionality.workspace(ctx.sub.db, workspaceId, ctx.sub.hostPaths);
        return (ambient) => snapshot(ambient).env;
    }

export function daemonServiceStateDirectory(ctx: DaemonContext, namespaceOwner: string): Promise<string> {
        return ctx.sub.storage.serviceDirectory(namespaceOwner);
    }

export function daemonWorkspaceStateDirectory(ctx: DaemonContext, workspaceId: number, namespaceOwner: string): Promise<string> {
        return ctx.sub.storage.directory(workspaceId, namespaceOwner);
    }

export function daemonServicePaths(ctx: DaemonContext): WorkspacePaths {
        ctx.syncEnvironment();
        return buildServicePaths(ctx.sub.hostPaths);
    }

export function daemonWorkspacePaths(ctx: DaemonContext, workspaceId: number): ReturnType<HostSetupSeam["workspacePaths"]> {
        ctx.syncEnvironment();
        return buildWorkspacePaths(ctx.sub.db, ctx.sub.hostPaths, workspaceId);
    }

export async function readDaemonProvidedSkills(ctx: DaemonContext): ReturnType<HostSetupSeam["readProvidedSkills"]> {
        const tree = await PlurnkSkill.load(ctx.sub.nodeModulesPath);
        return new Map([[tree.document.name, tree]]);
    }

    // {§mcp-module}
export function daemonOperatorEnvironment(ctx: DaemonContext, source?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
        const combined = source === undefined || source === process.env
            ? process.env
            : { ...process.env, ...source };
        return ExecEnv.withoutOwnSecrets(combined, ctx.sub.hostPaths);
    }

export function readDaemonSessionEnvironment(ctx: DaemonContext, workspaceId: number, sessionId: number): Promise<(ambient?: NodeJS.ProcessEnv) => NodeJS.ProcessEnv> {
        return readSessionEnvironmentSnapshot(ctx.sub.db, ctx.sub.hostPaths, ctx.sub.places, workspaceId, sessionId);
    }

export async function readDaemonWorkspaceConfigKey(ctx: DaemonContext, 
        workspaceId: number,
        key: string,
        baseEnv?: NodeJS.ProcessEnv,
    ): Promise<string | undefined> {
        ctx.syncEnvironment();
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
        const inner = await WorkspaceConfig.readRawKey(ctx.sub.db, workspaceId, key);
        if (inner === undefined) return outer;
        return ConfigPolicy.composeCeiling(key, outer, inner);
    }

export function execReadServiceModuleState(ctx: DaemonContext, namespaceOwner: string): Promise<unknown> {
        return readDaemonServiceModuleState(ctx.sub.db, namespaceOwner);
    }

export function execReplaceServiceModuleState(ctx: DaemonContext, namespaceOwner: string, state: unknown): Promise<void> {
        return replaceDaemonServiceModuleState(ctx.sub.db, namespaceOwner, state);
    }

export async function readDaemonWorkspaceModuleState(ctx: DaemonContext, workspaceId: number, namespaceOwner: string): Promise<unknown> {
        return ctx.sub.residency.readModuleState(workspaceId, namespaceOwner);
    }

export function execWriteWorkspaceModuleState(ctx: DaemonContext, workspaceId: number, namespaceOwner: string, state: unknown): Promise<void> {
        return writeDaemonWorkspaceModuleState(ctx.sub.db, workspaceId, namespaceOwner, state);
    }

export function execReadWorkspaceModuleEntry(ctx: DaemonContext, 
        workspaceId: number,
        namespaceOwner: string,
        kind: string,
        key: string,
    ): Promise<WorkspaceModuleEntryRecord | null> {
        return readDaemonWorkspaceModuleEntry(ctx.sub.db, ctx.sub.residency, workspaceId, namespaceOwner, kind, key);
    }

export function execListWorkspaceModuleEntries(ctx: DaemonContext, 
        workspaceId: number,
        namespaceOwner: string,
        kind: string,
        query?: WorkspaceModuleEntryListQuery,
    ): Promise<readonly WorkspaceModuleEntryRecord[]> {
        return listDaemonWorkspaceModuleEntries(ctx.sub.db, ctx.sub.residency, workspaceId, namespaceOwner, kind, query);
    }

export function execWriteWorkspaceModuleEntry(ctx: DaemonContext, 
        workspaceId: number,
        namespaceOwner: string,
        kind: string,
        key: string,
        value: unknown,
    ): Promise<WorkspaceModuleEntryRecord> {
        return writeDaemonWorkspaceModuleEntry(
            ctx.sub.db,
            ctx.sub.residency,
            ctx.sub.storageAccounting,
            workspaceId,
            namespaceOwner,
            kind,
            key,
            value,
        );
    }

export function execDeleteWorkspaceModuleEntry(ctx: DaemonContext, 
        workspaceId: number,
        namespaceOwner: string,
        kind: string,
        key: string,
    ): Promise<boolean> {
        return deleteDaemonWorkspaceModuleEntry(
            ctx.sub.db,
            ctx.sub.residency,
            ctx.sub.storageAccounting,
            workspaceId,
            namespaceOwner,
            kind,
            key,
        );
    }

export function execClearWorkspaceModuleEntries(ctx: DaemonContext, workspaceId: number, namespaceOwner: string, kind: string): Promise<number> {
        return clearDaemonWorkspaceModuleEntries(
            ctx.sub.db,
            ctx.sub.residency,
            ctx.sub.storageAccounting,
            workspaceId,
            namespaceOwner,
            kind,
        );
    }

export async function lowerDaemonClientCalls(ctx: DaemonContext, calls: readonly ClientToolCallInput[], workspaceId?: number): Promise<readonly PlurnkStatement[]> {
        return lowerClientToolCalls(calls, ctx.sub.engine.executors, workspaceId);
    }

export async function replaceDaemonWorkspaceCapabilities(ctx: DaemonContext, 
        replacement: WorkspaceCapabilityReplacement,
        options: WorkspaceCapabilityPublication = {},
    ): Promise<void> {
        await ctx.sub.residency.replace(replacement, options);
    }


export function noteDaemonActivity(ctx: DaemonContext): void {
        ctx.state.activityGeneration++;
        ctx.state.lastActivityMs = Math.max(ctx.state.lastActivityMs, Date.now());
        ctx.state.idleSinceMs = null;
    }

export function announceDaemonHibernating(ctx: DaemonContext, payload: { readonly idleSince: string; readonly nextWakeAt: string | null }): void {
        ctx.state.notifications.broadcast("all", "xyz.plurnk.service.hibernating", payload);
    }

    // {§service-quiescence} — daemon-wide idle readiness snapshot across loops, spawns,
    // derivations, ephemeral interactions, module connections, and armed schedules.
export function daemonQuiescence(ctx: DaemonContext): Promise<ServiceQuiescence> {
        return computeDaemonQuiescence({
            db: ctx.sub.db,
            engine: ctx.sub.engine,
            clientOperations: ctx.sub.clientOperations,
            drains: ctx.sub.drains,
            schemes: ctx.sub.schemes,
            residency: ctx.sub.residency,
            functionality: ctx.sub.functionality,
            modules: ctx.sub.modules,
            hasPendingFileRoomFlushes: () => ctx.sub.workspaceFileRooms.hasPendingFlushes(),
            lastActivityMs: ctx.state.lastActivityMs,
            idleSinceMs: ctx.state.idleSinceMs,
            setActivityTiming: (lastActivityMs, idleSinceMs) => {
                ctx.state.lastActivityMs = lastActivityMs;
                ctx.state.idleSinceMs = idleSinceMs;
            },
        });
    }
export function daemonConfigurationNotices(ctx: DaemonContext, workspaceId?: number): readonly Notice[] {
        ctx.syncEnvironment();
        if (workspaceId === undefined) return ctx.sub.configuration.notices();
        const combined = new Map<string, Notice>();
        for (const notice of [
            ...ctx.sub.configuration.notices(),
            ...ctx.sub.functionality.configurationNotices(workspaceId),
        ]) {
            combined.set(JSON.stringify(notice), notice);
        }
        return [...combined.values()];
    }

export function registerDaemonModule(ctx: DaemonContext, module: DaemonModule<HostSetupSeam>, owner: string): void {
        if (ctx.state.started) throw new Error("registerModule: modules must be registered before daemon start");
        ctx.sub.modules.register(module, owner);
    }

export async function startDaemon(ctx: DaemonContext): Promise<void> {
        if (ctx.state.started) throw new Error("daemon already started");
        await ctx.sub.configService.hydrate();
        ctx.state.retention = await captureStartupConfiguration(ctx.sub.db, ctx.sub.configuration, ctx.sub.hostPaths);
        ctx.sub.clientOperations.start();
        ctx.state.started = true;
        await startDaemonLifecycle({
            db: ctx.sub.db,
            hostPaths: ctx.sub.hostPaths,
            discoveryCwd: ctx.sub.discoveryCwd,
            configuration: ctx.sub.configuration,
            retention: ctx.state.retention,
            hostResourceCache: ctx.sub.hostResourceCache,
            storageAccounting: ctx.sub.storageAccounting,
            clientOperations: ctx.sub.clientOperations,
            drains: ctx.sub.drains,
            mimetypes: ctx.sub.mimetypes,
            engine: ctx.sub.engine,
            schemes: ctx.sub.schemes,
            functionality: ctx.sub.functionality,
            residency: ctx.sub.residency,
            modules: ctx.sub.modules,
            notifications: ctx.state.notifications,
            hostSeam: ctx.daemon,
            isStarted: () => ctx.state.started,
            storageStatus: (args) => ctx.daemon.storageStatus(args),
            deleteSession: (args) => ctx.daemon.deleteSession(args),
            onFileChanged: (payload) => ctx.sub.workspaceFileRooms.onFileChanged(payload),
        });
    }

export async function execStopDaemon(ctx: DaemonContext, deadline?: StopDeadline): Promise<void> {
        if (!ctx.state.started) return;
        ctx.state.started = false;
        ctx.state.sessionPrincipals.clear();
        ctx.state.sessionCausalActors.clear();
        ctx.sub.places.clearControlLeases();
        await ctx.sub.workspaceFileRooms.closeAll();
        await stopDaemon({
            db: ctx.sub.db,
            engine: ctx.sub.engine,
            drains: ctx.sub.drains,
            clientOperations: ctx.sub.clientOperations,
            residency: ctx.sub.residency,
            functionality: ctx.sub.functionality,
            modules: ctx.sub.modules,
            schemes: ctx.sub.schemes,
            mimetypes: ctx.sub.mimetypes,
            ownsMimetypes: ctx.sub.ownsMimetypes,
            retention: ctx.state.retention,
            deadline,
        });
        ctx.sub.hostResourceCache.close();
        ctx.sub.configService.restoreStandalone();
    }

