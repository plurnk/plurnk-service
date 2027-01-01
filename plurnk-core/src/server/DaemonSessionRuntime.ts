// {§rpc} {§session-ownership} Session loop, drain, actor causality, rewind, fork, and skill helpers for Daemon.

import {
    errnoCode,
    isDefaultExteriorActor,
    isRecord,
    normalizeExteriorActorProfiles,
    parseExteriorActor,
    projectExteriorActorProfile,
} from "@plurnk/plurnk-contracts";
import type {
    ApplicationCallerPrincipal,
    ApplicationSessionArchiving,
    ApplicationSessionCreation,
    ApplicationSessionDeletion,
    ApplicationSessionProjection,
    ApplicationSessionTitling,
    ExteriorActorProfile,
    JsonSchema,
    MessageResource,
    ProposalPolicy,
    RewindReport,
    SessionVisibility,
    TraceContextCarrier,
} from "@plurnk/plurnk-contracts";
import MessageResources from "../schemes/MessageResources.ts";
import { OperationFailureError, type SchemeResult } from "../sql/results.ts";
import ClientInput from "./client-input.ts";
import Rewind from "./Rewind.ts";
import type DrainSupervisor from "./DrainSupervisor.ts";



import type { DaemonContext } from "./DaemonBootstrap.ts";
type DrainCallbacks = ConstructorParameters<typeof DrainSupervisor>[0];
type DrainRunLoopArgs = Parameters<DrainCallbacks["runLoop"]>[0];
type DrainRunLoopResult = Awaited<ReturnType<DrainCallbacks["runLoop"]>>;

export async function reloadDaemonEnvironmentNow(ctx: DaemonContext, options: {
        readonly force?: boolean;
        readonly hydrateServiceConfig?: boolean;
        readonly broadcastReload?: boolean;
    } = {}): Promise<void> {
        if (options.force && options.hydrateServiceConfig !== false) {
            await ctx.sub.configService.hydrate({ notify: false });
        }
        const { generation } = ctx.syncEnvironment(options);
        if (!ctx.state.started) return;
        await ctx.sub.hostResourceCache.refreshSources();
        await ctx.sub.storageAccounting.applySqliteLimits();
        for (const workspaceId of ctx.sub.residency.activeWorkspaceIds()) {
            if (!options.force && ctx.state.workspaceEnvGenerations.get(workspaceId) === generation) continue;
            try {
                await ctx.sub.functionality.refreshAllIfChanged({ workspaceId }, { gate: "try" });
                ctx.state.workspaceEnvGenerations.set(workspaceId, generation);
            } catch (cause) {
                if (cause instanceof OperationFailureError && cause.result.status === 409) continue;
                throw cause;
            }
        }
        if (options.force) {
            await ctx.sub.modules.reload();
            if (options.broadcastReload !== false) {
                ctx.state.notifications.broadcast("all", "xyz.plurnk.config.changed", {
                    workspaceId: null,
                    scope: "service",
                    key: "*",
                });
            }
        }
    }

function extractExteriorActorFromSourceAndActor(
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



export async function runDaemonDrainLoop(ctx: DaemonContext, {
        workspaceId,
        sessionId,
        loopId,
        maxTurns,
        prompt,
        systemPrompt,
        signal,
        onSettled,
    }: DrainRunLoopArgs): Promise<DrainRunLoopResult> {
        ctx.syncEnvironment();
        await ctx.sub.sessionModels.assertModelSession(workspaceId, sessionId);
        const releaseCapabilities = await ctx.sub.residency.acquire(workspaceId);
        try {
            await ctx.sub.residency.reconcile(workspaceId);
            const { provider: loopProvider, fallbackProviders, childProvider } = await ctx.sub.sessionModels.providersForLoop(loopId, workspaceId, sessionId);
            return await ctx.sub.engine.runLoop({
                provider: loopProvider,
                fallbackProviders,
                childProvider,
                resolveProviders: () => {
                    ctx.syncEnvironment();
                    return ctx.sub.sessionModels.providersForLoop(loopId, workspaceId, sessionId);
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


export async function readDaemonActiveOpenExteriorActors(ctx: DaemonContext, 
        workspaceId: number,
        sessionId: number,
    ): Promise<readonly ExteriorActorProfile[]> {
        const openMessages = await MessageResources.open(ctx.sub.db, { workspaceId, sessionId }).catch(() => []);
        const collected: ExteriorActorProfile[] = [];
        for (const msg of openMessages) {
            if (msg.lifecycle !== "queued" && msg.lifecycle !== "running" && msg.lifecycle !== "parked") {
                continue;
            }
            const actor = extractExteriorActorFromSourceAndActor(msg.source, msg.actor);
            if (actor !== undefined) collected.push(actor);
        }
        return normalizeExteriorActorProfiles(collected);
    }

export async function readDaemonSessionCausalActors(ctx: DaemonContext, args: {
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
        const openMessages = await MessageResources.open(ctx.sub.db, { workspaceId, sessionId }).catch(() => []);
        const relevantOpen = openMessages.filter((msg) =>
            loopId !== undefined
                ? msg.loopId === loopId
                : msg.lifecycle === "queued" || msg.lifecycle === "running" || msg.lifecycle === "parked",
        );
        const openActors: ExteriorActorProfile[] = [];
        for (const msg of relevantOpen) {
            const actor = extractExteriorActorFromSourceAndActor(msg.source, msg.actor);
            if (actor !== undefined) openActors.push(actor);
        }
        if (openActors.length > 0) {
            return normalizeExteriorActorProfiles(openActors);
        }

        const activeRows = await ctx.sub.db.session_active_loop_messages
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
            const actor = extractExteriorActorFromSourceAndActor(row.source, evidenceActor);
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
        return ctx.state.sessionCausalActors.get(`${workspaceId}:${sessionId}`) ?? [];
    }

export async function runDaemonLoop(ctx: DaemonContext, args: {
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
        ctx.syncEnvironment();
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
                    ctx.state.sessionPrincipals.delete(key);
                } else {
                    ctx.state.sessionPrincipals.set(key, {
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
                ctx.state.sessionPrincipals.delete(key);
            }

            const incomingActor = extractExteriorActorFromSourceAndActor(args.source, args.actor);
            if (incomingActor !== undefined) {
                const openActors = await ctx.readActiveOpenExteriorActors(args.workspaceId, args.sessionId);
                ctx.state.sessionCausalActors.set(
                    key,
                    normalizeExteriorActorProfiles([...openActors, incomingActor]),
                );
            } else if (args.wake !== false && !(typeof args.source === "string" && args.source.startsWith("session://"))) {
                const openActors = await ctx.readActiveOpenExteriorActors(args.workspaceId, args.sessionId);
                if (openActors.length > 0) {
                    ctx.state.sessionCausalActors.set(key, openActors);
                } else {
                    ctx.state.sessionCausalActors.delete(key);
                }
            }
        }
        return ctx.sub.delivery.runLoop(deliveryArgs);
    }

export async function readDaemonSessionPrincipal(ctx: DaemonContext, args: {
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
            const held = ctx.state.sessionPrincipals.get(key);
            if (held !== undefined) {
                if (held.expiresAt !== undefined && held.expiresAt <= now) {
                    ctx.state.sessionPrincipals.delete(key);
                } else {
                    return held;
                }
            }
            const session: ApplicationSessionProjection | null = await ctx.daemon.readSession({
                workspaceId: wsId,
                identity: { id: curId },
            }).catch(() => null);
            curId = session?.parentSessionId ?? null;
        }
        return null;
    }


export async function rewindDaemonSession(ctx: DaemonContext, args: {
        readonly workspaceId: number;
        readonly sessionId: number;
        readonly actor: string;
        readonly cursorId: string;
    }): Promise<RewindReport> {
        const workspaceId = ClientInput.assertId("session.rewind", "workspaceId", args.workspaceId);
        const sessionId = ClientInput.assertId("session.rewind", "sessionId", args.sessionId);
        const actor = ClientInput.assertActor("session.rewind", args.actor);
        await ctx.sub.sessionModels.assertModelSession(workspaceId, sessionId);
        const { cursorId, throughId } = await Rewind.resolveCursor(ctx.sub.db, sessionId, args.cursorId);
        const resume = ctx.sub.drains.suspendSession(sessionId);
        try {
            await ctx.sub.drains.cancelSessionForRewind(sessionId, throughId, "session_rewound");
            const spawnedChildren = await ctx.sub.db.rewind_spawned_children_after.all<{ id: number }>({
                session_id: sessionId,
                through_id: throughId,
            });
            for (const child of spawnedChildren) {
                const subtree = await ctx.sub.db.place_session_subtree.all<{ id: number }>({
                    workspace_id: workspaceId,
                    session_id: child.id,
                });
                if (subtree.length === 0) continue;
                await ctx.sub.drains.cancelSessionTree(child.id, "session_rewound");
                await ctx.sub.drains.awaitSessionsDrained(subtree.map((s) => s.id));
                await ctx.sub.places.deleteSession({ workspaceId, sessionId: child.id });
            }
            return await ctx.sub.clientOperations.rewindSession({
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


export async function setDaemonSessionArchived(ctx: DaemonContext, args: { readonly workspaceId: number; readonly sessionId: number; readonly archived: boolean }): Promise<ApplicationSessionArchiving> {
        const result = await ctx.sub.places.setSessionArchived(args);
        await ctx.refreshResidentSessionSelections(args.workspaceId);
        return result;
    }

export async function deleteDaemonSession(ctx: DaemonContext, args: { readonly workspaceId: number; readonly sessionId: number }): Promise<ApplicationSessionDeletion> {
        if (
            typeof args.workspaceId === "number" &&
            Number.isSafeInteger(args.workspaceId) &&
            typeof args.sessionId === "number" &&
            Number.isSafeInteger(args.sessionId)
        ) {
            const key = `${args.workspaceId}:${args.sessionId}`;
            ctx.state.sessionPrincipals.delete(key);
            ctx.state.sessionCausalActors.delete(key);
        }
        const deleted = await ctx.sub.places.deleteSession(args);
        for (const deletedId of deleted.sessionIds) {
            const key = `${args.workspaceId}:${deletedId}`;
            ctx.state.sessionPrincipals.delete(key);
            ctx.state.sessionCausalActors.delete(key);
        }
        await ctx.refreshResidentSessionSelections(args.workspaceId);
        return deleted;
    }

export function setDaemonSessionTitle(ctx: DaemonContext, args: { readonly workspaceId: number; readonly sessionId: number; readonly title: string }): Promise<ApplicationSessionTitling> {
        return ctx.sub.places.setSessionTitle(args);
    }

export async function createDaemonSession(ctx: DaemonContext, args: ApplicationSessionCreation): Promise<{ sessionId: number; sessionName: string }> {
        ctx.syncEnvironment();
        const created = await ctx.sub.places.createSession(args);
        await ctx.refreshResidentSessionSelections(args.workspaceId);
        return created;
    }

export async function forkDaemonSession(ctx: DaemonContext, args: {
        workspaceId: number;
        sessionId: number;
        fromSessionId?: number;
        cursorId?: string | null;
        name?: string;
        capabilityScope?: readonly string[] | null;
        visibility?: SessionVisibility;
    }): Promise<{ sessionId: number; sessionName: string | null; parentSessionId: number; sourceSessionId?: number }> {
        ctx.syncEnvironment();
        const forked = await ctx.sub.places.forkSession(args);
        const donorId = args.fromSessionId ?? args.sessionId;
        const donorActors = await ctx.daemon.readSessionCausalActors({
            workspaceId: args.workspaceId,
            sessionId: donorId,
        });
        if (donorActors.length > 0) {
            ctx.state.sessionCausalActors.set(`${args.workspaceId}:${forked.sessionId}`, donorActors);
        }
        await ctx.refreshResidentSessionSelections(args.workspaceId);
        return forked;
    }


export async function readDaemonSkillTrees(ctx: DaemonContext, args: {
        readonly workspaceId: number;
    }): Promise<ReadonlyArray<{ readonly alias: string; readonly paths: readonly string[] }>> {
        const workspaceId = ClientInput.assertId("skills.trees", "workspaceId", args.workspaceId);
        const source = ctx.state.skillTreeSource;
        if (source === null) return [];
        const release = await ctx.sub.residency.acquire(workspaceId);
        try {
            await ctx.sub.residency.reconcile(workspaceId);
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

export async function readDaemonSkillFileBytes(ctx: DaemonContext, args: {
        readonly workspaceId: number;
        readonly alias: string;
        readonly path: string;
    }): Promise<Uint8Array | null> {
        const workspaceId = ClientInput.assertId("skills.read", "workspaceId", args.workspaceId);
        const source = ctx.state.skillTreeSource;
        if (source === null || args.alias.length === 0) return null;
        const relPath = args.path.replace(/^\/+/u, "");
        if (relPath.length === 0 || relPath.split("/").some((seg) => seg === "." || seg === "..")) {
            return null;
        }
        const release = await ctx.sub.residency.acquire(workspaceId);
        try {
            await ctx.sub.residency.reconcile(workspaceId);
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

