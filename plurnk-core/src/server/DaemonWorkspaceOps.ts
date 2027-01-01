// {§workspace-files} {§storage-quota} Workspace listing, personas, storage, and project-file operations for Daemon.

import type {
    ApplicationPersonaProjection,
    ApplicationWorkspaceDeletion,
    ClientDisplayCapabilities,
    ModelProvidersResult,
    ServiceStorageReclaimResult,
    ServiceStorageStatus,
    ServiceUsageStatus,
    WorkspaceFileDeleteResult,
    WorkspaceFileMoveResult,
    WorkspaceFileReadResult,
    WorkspaceFileRevision,
    WorkspaceFilesListResult,
    WorkspaceFileWriteResult,
} from "@plurnk/plurnk-contracts";
import type {
    ApplicationPort,
    UploadWorkspaceFileArgs,
    WorkspaceFileDownload,
    WorkspaceFileLivePeer,
    WorkspaceFileLiveSession,
    WriteWorkspaceFileArgs,
} from "@plurnk/plurnk-contracts/port";
import { OperationFailureError } from "../sql/results.ts";
import WorkspaceConfig from "../config/WorkspaceConfig.ts";
import ClientInput from "./client-input.ts";
import { readDaemonUsageStatus } from "./ServiceUsage.ts";
import {
    listDaemonClientDisplayCapabilities,
} from "./DaemonQuiescenceAndPolicy.ts";

import { listModelProviders } from "./model-catalog.ts";
import {
    evaluatePrincipalFromCredentials,
    filterWorkspacesForPrincipal,
    normalizeFileChangeActor,
} from "./PrincipalAuthorization.ts";


import type { DaemonContext } from "./DaemonBootstrap.ts";

export async function listDaemonModelProviders(ctx: DaemonContext, args?: { readonly workspaceId?: number }): Promise<ModelProvidersResult> {
        ctx.syncEnvironment();
        if (args?.workspaceId === undefined) {
            const serviceEntries = await ctx.sub.configService.loadServiceEntries();
            return listModelProviders(process.env, (key) => ctx.sub.configService.inspectServiceKey(key, serviceEntries));
        }
        const checkedWsId = ClientInput.assertId("models.providers", "workspaceId", args.workspaceId);
        await ctx.sub.configService.assertWorkspaceExists(checkedWsId);
        const [wsEnv, workspaceEntries, serviceEntries] = await Promise.all([
            WorkspaceConfig.resolve(ctx.sub.db, checkedWsId),
            ctx.sub.configService.loadWorkspaceEntries(checkedWsId),
            ctx.sub.configService.loadServiceEntries(),
        ]);
        return listModelProviders(wsEnv, (key) =>
            ctx.sub.configService.inspectWorkspaceKey(key, workspaceEntries, serviceEntries),
        );
    }

    // {§mcp-server-definition}
export function execListClientDisplayCapabilities(ctx: DaemonContext): Promise<ClientDisplayCapabilities> {
        return listDaemonClientDisplayCapabilities(ctx.sub.schemes, ctx.sub.mimetypes);
    }

export async function listDaemonWorkspaces(ctx: DaemonContext, 
        query: { readonly archived?: boolean; readonly scopes?: readonly string[] } = {},
    ): ReturnType<ApplicationPort["listWorkspaces"]> {
        const rows = await ctx.sub.places.listWorkspaces(
            query.archived === undefined ? {} : { archived: query.archived },
        );
        if (!("scopes" in query)) {
            return rows;
        }
        const capabilities = evaluatePrincipalFromCredentials(query.scopes, ctx.daemon.credentials);
        return await filterWorkspacesForPrincipal(rows, capabilities, { home: ctx.sub.hostPaths.home });
    }

export async function listDaemonPersonas(ctx: DaemonContext, args: { readonly workspaceId: number }): Promise<readonly ApplicationPersonaProjection[]> {
        const workspaceId = ClientInput.assertId("workspace.personas.list", "workspaceId", args.workspaceId);
        return await (ctx.state.personaReader?.(workspaceId) ?? Promise.resolve([]));
    }

export async function refreshDaemonResidentSessionSelections(ctx: DaemonContext, workspaceId: number): Promise<void> {
        if (!ctx.sub.residency.activeWorkspaceIds().includes(workspaceId)) return;
        for (const family of ["mcp", "skills"] as const) {
            if (!ctx.sub.functionality.families().includes(family)) continue;
            try {
                await ctx.sub.functionality.refresh(family, { workspaceId }, { gate: "try", ifChanged: true });
            } catch (cause) {
                if (cause instanceof OperationFailureError && cause.result.status === 409) continue;
                throw cause;
            }
        }
    }

export async function setDaemonSessionPersona(ctx: DaemonContext, args: {
        readonly workspaceId: number;
        readonly sessionId: number;
        readonly persona: string | null;
    }): Promise<{ readonly persona: string | null }> {
        ctx.syncEnvironment();
        const result = await ctx.sub.places.setSessionPersona(args);
        await ctx.refreshResidentSessionSelections(args.workspaceId);
        return result;
    }


export async function deleteDaemonWorkspace(ctx: DaemonContext, args: { readonly workspaceId: number; readonly deleteFiles?: boolean }): Promise<ApplicationWorkspaceDeletion> {
        ctx.syncEnvironment();
        if (typeof args.workspaceId === "number" && Number.isSafeInteger(args.workspaceId) && args.workspaceId > 0) {
            await ctx.sub.workspaceFileRooms.closeWorkspace(args.workspaceId, false);
        }
        const deleted = await ctx.sub.places.deleteWorkspace(args);
        const prefix = `${deleted.id}:`;
        for (const key of ctx.state.sessionPrincipals.keys()) {
            if (key.startsWith(prefix)) ctx.state.sessionPrincipals.delete(key);
        }
        for (const key of ctx.state.sessionCausalActors.keys()) {
            if (key.startsWith(prefix)) ctx.state.sessionCausalActors.delete(key);
        }
        await ctx.sub.configService.clearWorkspaceSecrets(deleted.id);
        return deleted;
    }

export function daemonStorageStatus(ctx: DaemonContext, args?: { readonly workspaceId?: number; readonly callerSessionId?: number; readonly refresh?: boolean; readonly readOnly?: boolean }): Promise<ServiceStorageStatus> {
        if (args?.readOnly !== true) {
            ctx.syncEnvironment();
        }
        const workspaceId = args?.workspaceId === undefined
            ? undefined
            : ClientInput.assertId("service.storage.status", "workspaceId", args.workspaceId);
        return ctx.sub.storageAccounting.status({
            ...(workspaceId === undefined ? {} : { workspaceId }),
            ...(args?.callerSessionId === undefined ? {} : { callerSessionId: args.callerSessionId }),
            ...(args?.refresh === undefined ? {} : { refresh: args.refresh }),
            ...(args?.readOnly === undefined ? {} : { readOnly: args.readOnly }),
        });
    }

export function daemonReclaimStorage(ctx: DaemonContext): Promise<ServiceStorageReclaimResult> {
        ctx.syncEnvironment();
        return ctx.sub.storageAccounting.reclaim();
    }

export function daemonUsageStatus(ctx: DaemonContext, args?: { readonly workspaceId?: number; readonly days?: number; readonly timeZone?: string }): Promise<ServiceUsageStatus> {
        const workspaceId = args?.workspaceId === undefined
            ? undefined
            : ClientInput.assertId("service.usage.status", "workspaceId", args.workspaceId);
        return readDaemonUsageStatus(ctx.sub.db, {
            ...(workspaceId === undefined ? {} : { workspaceId }),
            ...(args?.days === undefined ? {} : { days: args.days }),
            ...(args?.timeZone === undefined ? {} : { timeZone: args.timeZone }),
        });
    }

export function listDaemonWorkspaceFiles(ctx: DaemonContext, args: {
        readonly workspaceId: number;
        readonly prefix?: string;
        readonly query?: string;
        readonly offset?: number;
        readonly limit?: number;
        readonly isFullWorkspaceAuthority?: boolean;
    }): Promise<WorkspaceFilesListResult> {
        ctx.syncEnvironment();
        const workspaceId = ClientInput.assertId("workspace.files.list", "workspaceId", args.workspaceId);
        return ctx.sub.workspaceFileRooms.withWorkspaceFlush(workspaceId, () =>
            ctx.sub.workspaceFiles.list({ ...args, workspaceId }),
        );
    }

export function readDaemonWorkspaceFile(ctx: DaemonContext, args: {
        readonly workspaceId: number;
        readonly path: string;
        readonly isFullWorkspaceAuthority?: boolean;
    }): Promise<WorkspaceFileReadResult> {
        ctx.syncEnvironment();
        const workspaceId = ClientInput.assertId("workspace.files.read", "workspaceId", args.workspaceId);
        return ctx.sub.workspaceFileRooms.withWorkspaceFlush(workspaceId, () =>
            ctx.sub.workspaceFiles.read({
                workspaceId,
                path: args.path,
                ...(args.isFullWorkspaceAuthority === undefined ? {} : { isFullWorkspaceAuthority: args.isFullWorkspaceAuthority }),
            }),
        );
    }

export function writeDaemonWorkspaceFile(ctx: DaemonContext, args: WriteWorkspaceFileArgs): Promise<WorkspaceFileWriteResult> {
        ctx.syncEnvironment();
        const workspaceId = ClientInput.assertId("workspace.files.write", "workspaceId", args.workspaceId);
        const actor = normalizeFileChangeActor(args.actor);
        return ctx.sub.workspaceFileRooms.withWorkspaceOperation(workspaceId, () =>
            ctx.sub.workspaceFiles.write({
                ...args,
                workspaceId,
                ...(actor === undefined ? {} : { actor }),
            }),
        );
    }

export function moveDaemonWorkspaceFile(ctx: DaemonContext, args: {
        readonly workspaceId: number;
        readonly from: string;
        readonly to: string;
        readonly expectedRevision?: WorkspaceFileRevision;
        readonly actor?: string;
        readonly isFullWorkspaceAuthority?: boolean;
    }): Promise<WorkspaceFileMoveResult> {
        ctx.syncEnvironment();
        const workspaceId = ClientInput.assertId("workspace.files.move", "workspaceId", args.workspaceId);
        const actor = normalizeFileChangeActor(args.actor);
        return ctx.sub.workspaceFileRooms.withWorkspaceOperation(workspaceId, () =>
            ctx.sub.workspaceFiles.move({
                ...args,
                workspaceId,
                ...(actor === undefined ? {} : { actor }),
            }),
        );
    }

export function deleteDaemonWorkspaceFile(ctx: DaemonContext, args: {
        readonly workspaceId: number;
        readonly path: string;
        readonly expectedRevision?: WorkspaceFileRevision;
        readonly actor?: string;
        readonly isFullWorkspaceAuthority?: boolean;
    }): Promise<WorkspaceFileDeleteResult> {
        ctx.syncEnvironment();
        const workspaceId = ClientInput.assertId("workspace.files.delete", "workspaceId", args.workspaceId);
        const actor = normalizeFileChangeActor(args.actor);
        return ctx.sub.workspaceFileRooms.withWorkspaceOperation(workspaceId, () =>
            ctx.sub.workspaceFiles.delete({
                ...args,
                workspaceId,
                ...(actor === undefined ? {} : { actor }),
            }),
        );
    }

export function openDaemonWorkspaceFileDownload(ctx: DaemonContext, args: {
        readonly workspaceId: number;
        readonly path: string;
    }): Promise<WorkspaceFileDownload> {
        ctx.syncEnvironment();
        const workspaceId = ClientInput.assertId("workspace.files.download", "workspaceId", args.workspaceId);
        return ctx.sub.workspaceFileRooms.withWorkspaceFlush(workspaceId, () =>
            ctx.sub.workspaceFiles.openDownload({ workspaceId, path: args.path }),
        );
    }

export function uploadDaemonWorkspaceFile(ctx: DaemonContext, args: UploadWorkspaceFileArgs): Promise<WorkspaceFileWriteResult> {
        ctx.syncEnvironment();
        const workspaceId = ClientInput.assertId("workspace.files.upload", "workspaceId", args.workspaceId);
        const actor = normalizeFileChangeActor(args.actor);
        return ctx.sub.workspaceFileRooms.withWorkspaceOperation(workspaceId, () =>
            ctx.sub.workspaceFiles.upload({
                ...args,
                workspaceId,
                ...(actor === undefined ? {} : { actor }),
            }),
        );
    }

export function openDaemonWorkspaceFileLiveSession(ctx: DaemonContext, args: {
        readonly workspaceId: number;
        readonly path: string;
        readonly actor?: string;
        readonly authenticated?: boolean;
        readonly isFullWorkspaceAuthority?: boolean;
        readonly peer: WorkspaceFileLivePeer;
    }): Promise<WorkspaceFileLiveSession> {
        ctx.syncEnvironment();
        const workspaceId = ClientInput.assertId("workspace.files.live", "workspaceId", args.workspaceId);
        const actor = normalizeFileChangeActor(args.actor);
        return ctx.sub.workspaceFileRooms.openSession({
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

