// {§http-host} {§notifications} {§application-session-observation} —
// Server-Sent Events (SSE) Watch stream of DaemonNotificationStreamEnvelope frames mounted at GET /notifications[/<workspace>[/<session>]].

import type { IncomingMessage, ServerResponse } from "node:http";
import { isAbsolute } from "node:path";
import {
    hydrateWatchState,
    projectWatchOverview,
    reduceWatchNotification,
} from "@plurnk/plurnk-client-kit";
import {
    Problems,
    admitBearerRequest,
    admitBrowserOrigin,
    buildCorsHeaders,
    createInsufficientScopeRefusal,
    effectiveWorkspaceFileAccess,
    effectiveWorkspaceScheduleAccess,
    hasAnyActorAccess,
    hasAnySessionAccess,
    hasWorkspaceParticipantAccess,
    isDaemonNotificationEvent,
    isRecord,
    isSafeInteger,
    isWorkspaceActorOnlyPrincipal,
    isWorkspaceFullAuthority,
    matchesNotificationFilter,
    notificationSeqOf,
    parseExteriorActor,
    parseHttpRequestTarget,
    parseScopedRoute,
    toDaemonControlEnvelope,
    toDaemonNotification,
    type ApplicationOverviewSession,
    type ClientInteractionProjection,
    type DaemonNotification,
    type DaemonNotificationEvent,
    type DaemonNotificationStreamEnvelope,
    type NotificationFilter,
    type NotificationsSnapshotPayload,
    type ProblemDetails,
    type ProposalProjection,
    type SessionVisibility,
} from "@plurnk/plurnk-contracts";
import { attachSseKeepAlive, writeHttpProblem, type ApplicationPort } from "@plurnk/plurnk-contracts/port";
import { Knob } from "@plurnk/plurnk-meta";
import type { DaemonModule, ModuleQuiescence } from "@plurnk/plurnk-modules";
import ProjectRootPolicy from "../config/ProjectRootPolicy.ts";
import { OperationFailureError } from "../sql/results.ts";
import {
    evaluatePrincipalFromCredentials,
    isPrincipalFullAuthority,
    isPrincipalNotificationVisible,
    type ListedWorkspaceSummary,
} from "./PrincipalAuthorization.ts";
interface ActiveConnection {
    readonly res: ServerResponse;
    readonly passive: boolean;
    readonly close: () => void;
}

const notificationsProblem = (
    slug: string,
    status: number,
    detail: string,
    fields: Readonly<Record<string, unknown>> = {},
): ProblemDetails =>
    Problems.create("daemon:notifications", slug, status, detail, {
        ...fields,
    });

const applyCorsHeaders = (res: ServerResponse, allowOrigin: string): void => {
    const headers = buildCorsHeaders(allowOrigin, {
        methods: "GET, HEAD, OPTIONS",
        allowHeaders: "Authorization, Last-Event-ID, Plurnk-Assume-Scope",
    });
    for (const [key, value] of Object.entries(headers)) {
        res.setHeader(key, value);
    }
};

const writeProblem = writeHttpProblem;

const parseRouteSegments = (pathname: string) =>
    parseScopedRoute(pathname, {
        mount: "/notifications",
        domain: "daemon:notifications",
        notFoundDetail: "The requested HTTP route does not exist.",
        malformedEncodingDetail: "The notifications route contains malformed percent-encoding.",
        emptySegmentDetail: "Notification route segments must be non-empty workspace or session identifiers.",
    });

export default class NotificationsEndpoint implements DaemonModule {
    static heartbeatMs(): number {
        return Knob.integer("PLURNK_SERVICE_NOTIFICATIONS_HEARTBEAT_MS", 0);
    }

    static bufferSize(): number {
        return Knob.integer("PLURNK_SERVICE_NOTIFICATIONS_BUFFER", 0);
    }

    static allowOrigin(): string {
        return Knob.text("PLURNK_SERVICE_NOTIFICATIONS_ALLOW_ORIGIN");
    }

    static sessionsLimit(): number {
        return Knob.integer("PLURNK_SERVICE_NOTIFICATIONS_SESSIONS", 1);
    }

    static excerptChars(): number {
        return Knob.integer("PLURNK_SERVICE_NOTIFICATIONS_EXCERPT_CHARS", 1);
    }

    readonly mounts: readonly string[] = Object.freeze(["/notifications"]);
    #seam!: ApplicationPort;
    readonly #connections = new Set<ActiveConnection>();
    #stopping = false;

    start(seam: ApplicationPort): void {
        this.#seam = seam;
        this.#stopping = false;
        seam.registerHttpRoute("/notifications", (req, res) => this.#route(req, res));
    }

    stop(): void {
        this.#stopping = true;
    }

    close(): void {
        this.#stopping = true;
        for (const conn of [...this.#connections]) {
            conn.close();
        }
    }

    quiescence(): ModuleQuiescence {
        let hasActiveWatch = false;
        for (const conn of this.#connections) {
            if (!conn.passive) {
                hasActiveWatch = true;
                break;
            }
        }
        return {
            blockers: hasActiveWatch ? ["http:watch"] : [],
        };
    }

    async #route(req: IncomingMessage, res: ServerResponse): Promise<void> {
        let allowOrigin = "";
        try {
            allowOrigin = NotificationsEndpoint.allowOrigin().trim();
        } catch {
            allowOrigin = "";
        }
        applyCorsHeaders(res, allowOrigin);
        if (req.method === "OPTIONS") {
            res.writeHead(204);
            res.end();
            return;
        }
        if (this.#stopping) {
            writeProblem(
                res,
                notificationsProblem("service-stopping", 503, "The PLURNK service is shutting down.", {
                    stage: "shutdown",
                    retryable: true,
                }),
            );
            return;
        }
        const targetResult = parseHttpRequestTarget(req.url, "/notifications", "http://listener", "daemon:notifications");
        if (!targetResult.ok) {
            writeProblem(res, targetResult.problem);
            return;
        }
        const { url } = targetResult;
        const parsedRoute = parseRouteSegments(url.pathname);
        if (!parsedRoute.ok) {
            writeProblem(
                res,
                parsedRoute.problem.status === 404
                    ? { ...parsedRoute.problem, method: req.method ?? null }
                    : parsedRoute.problem,
            );
            return;
        }
        const method = req.method ?? "GET";
        if (method !== "GET" && method !== "HEAD") {
            writeProblem(
                res,
                notificationsProblem(
                    "method-not-allowed",
                    405,
                    "The /notifications endpoint supports only GET and HEAD.",
                    {
                        method,
                        stage: "routing",
                        retryable: false,
                    },
                ),
                { allow: "GET, HEAD" },
            );
            return;
        }

        const browserOrigin = admitBrowserOrigin(req, {
            allowOrigin,
            listener: this.#seam.httpAddress(),
            domain: "daemon:notifications",
        });
        if (!browserOrigin.ok) {
            writeProblem(res, browserOrigin.problem);
            return;
        }

        const admitted = await admitBearerRequest(this.#seam.credentials, req, {
            allowQueryAssumeScope: true,
            domain: "daemon:notifications",
        });
        if (!admitted.ok) {
            writeProblem(
                res,
                admitted.problem,
                admitted.challenge.length > 0 ? { "www-authenticate": admitted.challenge } : {},
            );
            return;
        }

        const capabilities = evaluatePrincipalFromCredentials(admitted.scopes, this.#seam.credentials);
        const fullAuthority = isPrincipalFullAuthority(capabilities);
        if (
            !fullAuthority &&
            !hasAnySessionAccess(capabilities) &&
            !hasAnyActorAccess(capabilities) &&
            parsedRoute.sessionSegment !== undefined
        ) {
            const refusal = createInsufficientScopeRefusal({
                domain: "daemon:notifications",
                requiredScopes: ["acp"],
                resourceOrigin: this.#seam.credentials.face()?.issuer(req),
                detail: "Session-scoped notification streams require the 'acp' capability scope.",
            });
            writeProblem(
                res,
                refusal.problem,
                refusal.challenge.length > 0 ? { "www-authenticate": refusal.challenge } : {},
            );
            return;
        }

        const grantedWorkspaces: readonly ListedWorkspaceSummary[] | null = fullAuthority
            ? null
            : await this.#seam.listWorkspaces({ scopes: admitted.scopes });
        const grantedWorkspaceIds = new Set(grantedWorkspaces?.map((w) => w.id) ?? []);
        const grantedWorkspaceNames = new Map<number, string>(
            grantedWorkspaces?.map((w) => [w.id, w.name]) ?? [],
        );
        const entryGrantedWorkspaces: ListedWorkspaceSummary[] | null = fullAuthority
            ? null
            : [...(grantedWorkspaces ?? [])];
        if (entryGrantedWorkspaces !== null) {
            const allWorkspaces = await this.#seam.listWorkspaces();
            for (const ws of allWorkspaces) {
                if (grantedWorkspaceIds.has(ws.id)) continue;
                if (
                    ws.projectRoot === null &&
                    effectiveWorkspaceFileAccess(capabilities, { id: ws.id, name: ws.name }) !== "none"
                ) {
                    entryGrantedWorkspaces.push(ws);
                }
            }
        }
        const entryGrantedWorkspaceIds = new Set(entryGrantedWorkspaces?.map((w) => w.id) ?? []);
        const entryGrantedWorkspaceNames = new Map<number, string>(
            entryGrantedWorkspaces?.map((w) => [w.id, w.name]) ?? [],
        );

        const parsedFilter = await this.#parseFilter(
            parsedRoute.workspaceSegment,
            parsedRoute.sessionSegment,
            url.searchParams,
            entryGrantedWorkspaces,
        );
        if (!parsedFilter.ok) {
            writeProblem(res, parsedFilter.problem);
            return;
        }

        if (
            !fullAuthority &&
            parsedRoute.sessionSegment !== undefined &&
            parsedFilter.workspaceId !== undefined &&
            !hasWorkspaceParticipantAccess(capabilities, {
                id: parsedFilter.workspaceId,
                ...(parsedFilter.workspaceName !== undefined ? { name: parsedFilter.workspaceName } : {}),
            })
        ) {
            const refusal = createInsufficientScopeRefusal({
                domain: "daemon:notifications",
                requiredScopes: ["acp"],
                resourceOrigin: this.#seam.credentials.face()?.issuer(req),
                detail: "Session-scoped notification streams require the 'acp' capability scope.",
            });
            writeProblem(
                res,
                refusal.problem,
                refusal.challenge.length > 0 ? { "www-authenticate": refusal.challenge } : {},
            );
            return;
        }

        const rawSubject =
            typeof admitted.subject === "string" && admitted.subject.trim().length > 0
                ? admitted.subject.trim()
                : null;
        const callerActorId =
            rawSubject === null ? null : (parseExteriorActor(rawSubject)?.id ?? rawSubject);
        const matchesCallerActor = (actor: { readonly id: string } | null | undefined): boolean =>
            callerActorId !== null && actor !== null && actor !== undefined && actor.id === callerActorId;

        const sessionVisibilityById = new Map<number, SessionVisibility>();
        const allowedInteractionIds = new Set<number>();
        const trustedSessionOpenings = new Set<number>();
        const trustedSessionReplies = new Map<number, NonNullable<ApplicationOverviewSession["reply"]>>();

        if (!fullAuthority && parsedFilter.workspaceId !== undefined && parsedFilter.sessionId !== undefined) {
            const pinned = await this.#seam
                .readSession({
                    workspaceId: parsedFilter.workspaceId,
                    identity: { id: parsedFilter.sessionId },
                })
                .catch(() => null);
            if (pinned !== null) {
                sessionVisibilityById.set(pinned.id, pinned.visibility ?? "workspace");
            }
        }

        const wsScopeTarget = (workspaceId: number) => {
            const knownName =
                grantedWorkspaceNames.get(workspaceId) ?? entryGrantedWorkspaceNames.get(workspaceId);
            return {
                id: workspaceId,
                ...(knownName !== undefined ? { name: knownName } : {}),
            };
        };

        const isActorIsolatedForSession = (
            workspaceId: number,
            visibility: SessionVisibility | undefined,
        ): boolean => {
            if (fullAuthority) return false;
            const target = wsScopeTarget(workspaceId);
            if (isWorkspaceFullAuthority(capabilities, target)) return false;
            if (isWorkspaceActorOnlyPrincipal(capabilities, target)) return true;
            return visibility === "actor";
        };

        const sanitizeOverviewSessionForCaller = (
            session: ApplicationOverviewSession,
            openingOwned: boolean,
            replyOwned: boolean,
        ): ApplicationOverviewSession => {
            const { opening, ...rest } = session;
            return {
                ...rest,
                ...(openingOwned && opening !== undefined ? { opening } : {}),
                reply: replyOwned ? session.reply : null,
            };
        };

        res.writeHead(200, {
            "content-type": "text/event-stream; charset=utf-8",
            "cache-control": "no-cache, no-transform",
            connection: "keep-alive",
            "x-accel-buffering": "no",
        });
        if (method === "HEAD") {
            res.end();
            return;
        }
        res.flushHeaders();
        res.write(": heartbeat\n\n");

        let heartbeatMs = 0;
        try {
            heartbeatMs = NotificationsEndpoint.heartbeatMs();
        } catch {
            heartbeatMs = 0;
        }

        const epoch =
            typeof this.#seam.notificationEpoch === "string" && this.#seam.notificationEpoch.length > 0
                ? this.#seam.notificationEpoch
                : "";
        const formatWireId = (envelope: DaemonNotificationStreamEnvelope): string =>
            epoch.length > 0 && !envelope.id.includes(":") ? `${epoch}:${envelope.id}` : envelope.id;
        const writeEnvelope = (envelope: DaemonNotificationStreamEnvelope): void => {
            if (closed || res.writableEnded || res.destroyed) return;
            const wireId = formatWireId(envelope);
            const wireEnvelope = wireId === envelope.id ? envelope : { ...envelope, id: wireId };
            res.write(
                `id: ${wireId}\nevent: ${wireEnvelope.type}\ndata: ${JSON.stringify(wireEnvelope)}\n\n`,
            );
        };

        let closed = false;
        let streaming = false;
        let liveWatermark = -1;
        const buffered: DaemonNotification[] = [];
        const projectNotificationForSubscriber = (
            notification: DaemonNotification,
        ): DaemonNotification | null => {
            if (fullAuthority) return notification;
            if (notification.type === "xyz.plurnk.service.hibernating") {
                return toDaemonNotification(
                    notification.id,
                    null,
                    "xyz.plurnk.service.hibernating",
                    {
                        idleSince: notification.data.idleSince,
                        nextWakeAt: null,
                    },
                    notification.time,
                );
            }
            if (
                notification.type === "xyz.plurnk.workspace.created" &&
                notification.workspaceid !== undefined &&
                isRecord(notification.data)
            ) {
                const createdName =
                    typeof notification.data.name === "string" ? notification.data.name : undefined;
                const candidateTarget = {
                    id: notification.workspaceid,
                    ...(createdName !== undefined ? { name: createdName } : {}),
                };
                if (
                    hasWorkspaceParticipantAccess(capabilities, candidateTarget) ||
                    effectiveWorkspaceScheduleAccess(capabilities, candidateTarget) !== "none"
                ) {
                    grantedWorkspaceIds.add(notification.workspaceid);
                    entryGrantedWorkspaceIds.add(notification.workspaceid);
                    if (createdName !== undefined) {
                        grantedWorkspaceNames.set(notification.workspaceid, createdName);
                        entryGrantedWorkspaceNames.set(notification.workspaceid, createdName);
                    }
                } else if (
                    effectiveWorkspaceFileAccess(capabilities, candidateTarget) !== "none"
                ) {
                    if (notification.data.projectRoot === null) {
                        entryGrantedWorkspaceIds.add(notification.workspaceid);
                        if (createdName !== undefined) {
                            entryGrantedWorkspaceNames.set(notification.workspaceid, createdName);
                        }
                    } else if (typeof notification.data.projectRoot === "string") {
                        let rootPolicyMode: "unrestricted" | "confined" | "none" = "none";
                        try {
                            rootPolicyMode = ProjectRootPolicy.mode(process.env);
                        } catch {
                            rootPolicyMode = "none";
                        }
                        if (rootPolicyMode !== "none") {
                            grantedWorkspaceIds.add(notification.workspaceid);
                            entryGrantedWorkspaceIds.add(notification.workspaceid);
                            if (createdName !== undefined) {
                                grantedWorkspaceNames.set(notification.workspaceid, createdName);
                                entryGrantedWorkspaceNames.set(notification.workspaceid, createdName);
                            }
                        }
                    }
                }
            }
            if (
                notification.type === "xyz.plurnk.workspace.renamed" &&
                notification.workspaceid !== undefined &&
                (grantedWorkspaceIds.has(notification.workspaceid) ||
                    entryGrantedWorkspaceIds.has(notification.workspaceid)) &&
                isRecord(notification.data) &&
                typeof notification.data.name === "string"
            ) {
                if (grantedWorkspaceIds.has(notification.workspaceid)) {
                    grantedWorkspaceNames.set(notification.workspaceid, notification.data.name);
                }
                if (entryGrantedWorkspaceIds.has(notification.workspaceid)) {
                    entryGrantedWorkspaceNames.set(notification.workspaceid, notification.data.name);
                }
            }

            const visible = isPrincipalNotificationVisible(
                capabilities,
                notification,
                notification.type === "xyz.plurnk.workspace.entry-changed"
                    ? entryGrantedWorkspaceIds
                    : grantedWorkspaceIds,
                notification.type === "xyz.plurnk.workspace.entry-changed"
                    ? entryGrantedWorkspaceNames
                    : grantedWorkspaceNames,
            );
            if (notification.type === "xyz.plurnk.workspace.deleted" && notification.workspaceid !== undefined) {
                grantedWorkspaceIds.delete(notification.workspaceid);
                grantedWorkspaceNames.delete(notification.workspaceid);
                entryGrantedWorkspaceIds.delete(notification.workspaceid);
                entryGrantedWorkspaceNames.delete(notification.workspaceid);
            }
            if (!visible || notification.workspaceid === undefined) {
                return null;
            }

            const wsTarget = wsScopeTarget(notification.workspaceid);
            if (isWorkspaceFullAuthority(capabilities, wsTarget)) {
                return notification;
            }
            if (!hasWorkspaceParticipantAccess(capabilities, wsTarget)) {
                return notification;
            }

            if (
                (notification.type === "xyz.plurnk.session.created" || notification.type === "xyz.plurnk.session.policy") &&
                notification.sessionid !== undefined &&
                (notification.data.visibility === "workspace" || notification.data.visibility === "actor")
            ) {
                sessionVisibilityById.set(notification.sessionid, notification.data.visibility);
            }

            const actorOnly = isWorkspaceActorOnlyPrincipal(capabilities, wsTarget);
            const targetVis =
                notification.sessionid !== undefined
                    ? sessionVisibilityById.get(notification.sessionid)
                    : undefined;

            if (actorOnly || targetVis === "actor") {
                if (notification.type === "xyz.plurnk.workspace.entry-changed") {
                    return effectiveWorkspaceFileAccess(capabilities, wsTarget) !== "none"
                        ? notification
                        : null;
                }
                if (callerActorId === null) return null;
                switch (notification.type) {
                    case "xyz.plurnk.schedule.changed": {
                        if (effectiveWorkspaceScheduleAccess(capabilities, wsTarget) !== "none") {
                            return notification;
                        }
                        const callerActorUri = `acp://${callerActorId}`;
                        return notification.data.owner === callerActorUri ||
                            notification.data.assignee === callerActorUri
                            ? notification
                            : null;
                    }
                    case "xyz.plurnk.session.replied": {
                        const allowed =
                            Array.isArray(notification.data.repliedToActors) &&
                            notification.data.repliedToActors.some((actor) => matchesCallerActor(actor));
                        if (!allowed) return null;
                        if (
                            notification.sessionid !== undefined &&
                            notification.data.origin !== "_plurnk" &&
                            notification.data.sessionName !== "_plurnk" &&
                            !(
                                typeof notification.data.target === "string" &&
                                notification.data.target.startsWith("acp://")
                            )
                        ) {
                            trustedSessionReplies.set(notification.sessionid, notification.data.reply);
                        }
                        return notification;
                    }
                    case "xyz.plurnk.loop.started": {
                        const matchesDirect = matchesCallerActor(notification.data.actor);
                        const matchesList =
                            Array.isArray(notification.data.actors) &&
                            notification.data.actors.some((actor) => matchesCallerActor(actor));
                        if (!matchesDirect && !matchesList) return null;
                        if (notification.sessionid !== undefined && notification.data.loopSeq === 1) {
                            trustedSessionOpenings.add(notification.sessionid);
                        }
                        if (notification.data.session === undefined) {
                            return notification;
                        }
                        const s = notification.data.session;
                        const sanitizedSession = sanitizeOverviewSessionForCaller(
                            s,
                            trustedSessionOpenings.has(s.id),
                            trustedSessionReplies.has(s.id),
                        );
                        return toDaemonNotification(
                            notification.id,
                            notification.workspaceid ?? null,
                            "xyz.plurnk.loop.started",
                            {
                                ...notification.data,
                                session: {
                                    ...sanitizedSession,
                                    reply: trustedSessionReplies.get(s.id) ?? null,
                                },
                            },
                            notification.time,
                        );
                    }
                    case "xyz.plurnk.loop.interaction": {
                        if (!matchesCallerActor(notification.data.targetActor)) return null;
                        allowedInteractionIds.add(notification.data.interactionId);
                        return notification;
                    }
                    case "xyz.plurnk.loop.gate-settled": {
                        if (notification.data.kind !== "interaction") return null;
                        if (!allowedInteractionIds.has(notification.data.interactionId)) return null;
                        allowedInteractionIds.delete(notification.data.interactionId);
                        return notification;
                    }
                    default:
                        return null;
                }
            }

            return notification;
        };

        const unsubscribe = this.#seam.subscribeToEvents((_workspaceId, _method, _params, notification) => {
            if (closed || res.writableEnded || res.destroyed) return;
            if (!streaming) {
                buffered.push(notification);
                return;
            }
            const seq = notificationSeqOf(notification);
            if (seq <= liveWatermark) return;
            const projected = projectNotificationForSubscriber(notification);
            if (projected === null) return;
            if (projected.type !== "xyz.plurnk.service.hibernating" && !matchesNotificationFilter(projected, parsedFilter.filter)) {
                return;
            }
            liveWatermark = seq;
            writeEnvelope(projected);
        });

        let stopKeepAlive = (): void => {};
        const conn: ActiveConnection = {
            res,
            passive: parsedFilter.passive,
            close: () => {
                if (closed) return;
                closed = true;
                this.#connections.delete(conn);
                unsubscribe();
                stopKeepAlive();
                if (!res.writableEnded && !res.destroyed) {
                    res.end();
                }
            },
        };
        this.#connections.add(conn);
        stopKeepAlive = attachSseKeepAlive(req, res, {
            heartbeatMs,
            ...(admitted.expiresAt !== undefined ? { expiresAt: admitted.expiresAt } : {}),
            onClose: conn.close,
        });

        const flushLiveFrom = (watermark: number, emitBufferedHibernating = false): void => {
            liveWatermark = watermark;
            for (const item of buffered) {
                if (closed || res.writableEnded || res.destroyed) break;
                const itemSeq = notificationSeqOf(item);
                if (itemSeq <= liveWatermark && !(emitBufferedHibernating && item.type === "xyz.plurnk.service.hibernating")) {
                    continue;
                }
                const projected = projectNotificationForSubscriber(item);
                if (projected === null) continue;
                if (
                    projected.type !== "xyz.plurnk.service.hibernating"
                    && !matchesNotificationFilter(projected, parsedFilter.filter)
                ) {
                    continue;
                }
                const projectedSeq = notificationSeqOf(projected);
                if (projectedSeq > liveWatermark) {
                    liveWatermark = projectedSeq;
                }
                writeEnvelope(projected);
            }
            buffered.length = 0;
            streaming = true;
        };

        const scopedWorkspaceId = parsedFilter.workspaceId ?? null;
        const scopedSessionId = parsedFilter.sessionId ?? null;
        const preSeq = this.#seam.notificationLatestId ?? 0;

        const rawLastEventIdHeader = req.headers["last-event-id"];
        const rawLastEventId = Array.isArray(rawLastEventIdHeader) ? rawLastEventIdHeader[0] : rawLastEventIdHeader;
        const trimmedLastEventId = typeof rawLastEventId === "string" ? rawLastEventId.trim() : "";

        let snapshotReason: NotificationsSnapshotPayload["reason"] | null = parsedFilter.sinceNow ? null : "initial";

        if (trimmedLastEventId.length > 0 && typeof this.#seam.replayNotifications === "function") {
            const replay = this.#seam.replayNotifications({
                lastEventId: trimmedLastEventId,
                filter: parsedFilter.filter,
            });
            if (replay.status === "ok") {
                for (const notification of replay.events) {
                    const projected = projectNotificationForSubscriber(notification);
                    if (projected === null) continue;
                    writeEnvelope(projected);
                }
                flushLiveFrom(replay.latestId);
                return;
            }
            if (parsedFilter.sinceNow) {
                writeEnvelope(
                    toDaemonControlEnvelope(
                        replay.resync.latestId,
                        scopedWorkspaceId,
                        scopedSessionId,
                        "xyz.plurnk.notifications.resync",
                        replay.resync,
                        Date.now(),
                        epoch,
                    ),
                );
                flushLiveFrom(replay.resync.latestId);
                return;
            }
            snapshotReason = replay.resync.reason;
        }

        if (snapshotReason === null) {
            flushLiveFrom(preSeq);
            return;
        }

        const sessionsLimit = NotificationsEndpoint.sessionsLimit();
        const excerptChars = NotificationsEndpoint.excerptChars();

        let overview;
        if (fullAuthority) {
            try {
                overview = await this.#seam.readSessionOverview({
                    ...(parsedFilter.workspaceId === undefined ? {} : { workspaceId: parsedFilter.workspaceId }),
                    ...(parsedFilter.sessionId === undefined ? {} : { sessionId: parsedFilter.sessionId }),
                    limit: sessionsLimit,
                    excerptChars,
                });
                for (const s of overview.sessions) {
                    if (s.visibility === "actor") {
                        sessionVisibilityById.set(s.id, "actor");
                    }
                }
            } catch (error) {
                if (!closed) conn.close();
                throw error;
            }
        } else {
            const activeGranted = (grantedWorkspaces ?? []).filter(
                (ws) =>
                    ws.archivedAt === null &&
                    (parsedFilter.workspaceId === undefined || ws.id === parsedFilter.workspaceId),
            );
            const sessions: ApplicationOverviewSession[] = [];
            const proposals: ProposalProjection[] = [];
            const interactions: ClientInteractionProjection[] = [];
            let omitted = 0;

            for (const ws of activeGranted) {
                const wsTarget = { id: ws.id, name: ws.name };
                if (!hasWorkspaceParticipantAccess(capabilities, wsTarget)) {
                    continue;
                }
                let wsOverview;
                try {
                    wsOverview = await this.#seam.readSessionOverview({
                        workspaceId: ws.id,
                        ...(parsedFilter.sessionId === undefined ? {} : { sessionId: parsedFilter.sessionId }),
                        limit: sessionsLimit,
                        excerptChars,
                    });
                } catch (error) {
                    if (!closed) conn.close();
                    throw error;
                }
                omitted += wsOverview.omitted;
                const actorOnly = isWorkspaceActorOnlyPrincipal(capabilities, wsTarget);

                for (const s of wsOverview.sessions) {
                    const vis = s.visibility ?? "workspace";
                    sessionVisibilityById.set(s.id, vis);
                    if (!isActorIsolatedForSession(ws.id, vis)) {
                        sessions.push(s);
                        continue;
                    }
                    let openingOwned = false;
                    let replyOwned = false;
                    if (callerActorId !== null && s.opening !== undefined) {
                        const msgs = await this.#seam
                            .readMessages({ workspaceId: ws.id, sessionId: s.id })
                            .catch(() => []);
                        const firstInbound = msgs.find((m) => m.direction === "inbound");
                        openingOwned =
                            firstInbound !== undefined &&
                            (matchesCallerActor(firstInbound.actor) ||
                                (typeof firstInbound.source === "string" &&
                                    parseExteriorActor(firstInbound.source)?.id === callerActorId));
                    }
                    if (callerActorId !== null && s.reply !== null && typeof this.#seam.readLog === "function") {
                        const logEntries = await this.#seam
                            .readLog({
                                workspaceId: ws.id,
                                sessionId: s.id,
                                sinceId: Math.max(0, s.reply.id - 1),
                                beforeId: s.reply.id + 1,
                                limit: 1,
                            })
                            .catch(() => []);
                        const replyRow = logEntries.find((entry) => entry.id === s.reply?.id);
                        replyOwned =
                            replyRow !== undefined &&
                            Array.isArray(replyRow.repliedToActors) &&
                            replyRow.repliedToActors.some((actor) => matchesCallerActor(actor));
                    }
                    if (openingOwned) {
                        trustedSessionOpenings.add(s.id);
                    }
                    if (replyOwned && s.reply !== null) {
                        trustedSessionReplies.set(s.id, s.reply);
                    }
                    sessions.push(sanitizeOverviewSessionForCaller(s, openingOwned, replyOwned));
                }

                if (!actorOnly) {
                    for (const p of wsOverview.proposals) {
                        const vis = sessionVisibilityById.get(p.sessionId);
                        if (!isActorIsolatedForSession(ws.id, vis)) {
                            proposals.push(p);
                        }
                    }
                }

                for (const interaction of wsOverview.interactions) {
                    const vis = sessionVisibilityById.get(interaction.sessionId);
                    if (isActorIsolatedForSession(ws.id, vis)) {
                        if (matchesCallerActor(interaction.targetActor)) {
                            allowedInteractionIds.add(interaction.interactionId);
                            interactions.push(interaction);
                        }
                    } else {
                        interactions.push(interaction);
                    }
                }
            }

            overview = {
                workspaces: activeGranted.map((ws) => ({
                    id: ws.id,
                    name: ws.name,
                    projectRoot: ws.projectRoot,
                    projectLabel: ws.projectLabel,
                })),
                sessions,
                proposals,
                interactions,
                omitted,
            };
        }

        if (closed || res.writableEnded || res.destroyed) return;

        const lastBuffered = buffered.at(-1);
        const postSeq = Math.max(
            preSeq,
            this.#seam.notificationLatestId ?? 0,
            lastBuffered !== undefined ? notificationSeqOf(lastBuffered) : 0,
        );
        let watchState = hydrateWatchState(
            {
                ...overview,
                epoch,
                latestId: postSeq,
            },
            scopedWorkspaceId,
        );
        for (const item of buffered) {
            if (notificationSeqOf(item) > postSeq) continue;
            const projected = projectNotificationForSubscriber(item);
            if (projected === null) continue;
            if (
                parsedFilter.workspaceId !== undefined &&
                projected.workspaceid !== undefined &&
                projected.workspaceid !== parsedFilter.workspaceId
            ) {
                continue;
            }
            if (
                parsedFilter.sessionId !== undefined &&
                projected.sessionid !== undefined &&
                !matchesNotificationFilter(projected, { sessionId: parsedFilter.sessionId })
            ) {
                continue;
            }
            watchState = reduceWatchNotification(watchState, projected).state;
        }
        const projected = projectWatchOverview(watchState, { limit: sessionsLimit });
        const snapshotSessions = projected.sessions.map((s) =>
            sessionVisibilityById.get(s.id) === "actor" ? { ...s, visibility: "actor" as const } : s,
        );
        writeEnvelope(
            toDaemonControlEnvelope(
                postSeq,
                scopedWorkspaceId,
                scopedSessionId,
                "xyz.plurnk.notifications.snapshot",
                {
                    reason: snapshotReason,
                    epoch,
                    latestId: postSeq,
                    workspaces: projected.workspaces,
                    sessions: snapshotSessions,
                    proposals: projected.proposals,
                    interactions: projected.interactions,
                    omitted: projected.omitted,
                },
                Date.now(),
                epoch,
            ),
        );
        flushLiveFrom(postSeq, true);
    }

    async #parseFilter(
        workspaceSegment: string | undefined,
        sessionSegment: string | undefined,
        params: URLSearchParams,
        grantedWorkspaces: readonly ListedWorkspaceSummary[] | null,
    ): Promise<
        | {
              readonly ok: true;
              readonly filter: NotificationFilter | undefined;
              readonly workspaceId: number | undefined;
              readonly workspaceName: string | undefined;
              readonly sessionId: number | undefined;
              readonly sinceNow: boolean;
              readonly passive: boolean;
          }
        | { readonly ok: false; readonly problem: ProblemDetails }
    > {
        for (const key of params.keys()) {
            if (
                key !== "event" &&
                key !== "since" &&
                key !== "cwd" &&
                key !== "assume_scope" &&
                key !== "passive"
            ) {
                return {
                    ok: false,
                    problem: notificationsProblem(
                        "invalid-filter",
                        400,
                        `Notification query parameter '${key}' is not supported.`,
                        {
                            parameter: key,
                            stage: "validation",
                            recovery: "Supported query parameters: event, since, cwd, passive, assume_scope.",
                            retryable: false,
                        },
                    ),
                };
            }
        }

        const rawCwd = params.getAll("cwd");
        if (rawCwd.length > 1) {
            return {
                ok: false,
                problem: notificationsProblem(
                    "invalid-filter",
                    400,
                    `Notification query parameter 'cwd' must not be repeated.`,
                    {
                        parameter: "cwd",
                        value: rawCwd.join(","),
                        stage: "validation",
                        retryable: false,
                    },
                ),
            };
        }
        let cwdFilter: string | undefined;
        if (rawCwd.length === 1) {
            const trimmedCwd = rawCwd[0]?.trim() ?? "";
            if (trimmedCwd.length === 0 || !isAbsolute(trimmedCwd)) {
                return {
                    ok: false,
                    problem: notificationsProblem(
                        "invalid-filter",
                        400,
                        `Notification query parameter 'cwd' must be an absolute path.`,
                        {
                            parameter: "cwd",
                            value: rawCwd[0] ?? "",
                            stage: "validation",
                            retryable: false,
                        },
                    ),
                };
            }
            if (workspaceSegment !== undefined) {
                return {
                    ok: false,
                    problem: notificationsProblem(
                        "invalid-filter",
                        400,
                        `Notification query parameter 'cwd' cannot be combined with a '/notifications/<workspace>' path segment.`,
                        {
                            parameter: "cwd",
                            value: trimmedCwd,
                            stage: "validation",
                            retryable: false,
                        },
                    ),
                };
            }
            cwdFilter = trimmedCwd;
        }

        const rawPassive = params.getAll("passive");
        if (
            rawPassive.length > 1
            || (rawPassive.length === 1 && !["0", "1", "true", "false"].includes(rawPassive[0]?.trim() ?? ""))
        ) {
            return {
                ok: false,
                problem: notificationsProblem(
                    "invalid-filter",
                    400,
                    `Notification query parameter 'passive' must be '0', '1', 'true', or 'false'.`,
                    {
                        parameter: "passive",
                        value: rawPassive.join(","),
                        stage: "validation",
                        retryable: false,
                    },
                ),
            };
        }
        const passive = rawPassive.length === 1 && (rawPassive[0]?.trim() === "1" || rawPassive[0]?.trim() === "true");

        const rawSince = params.getAll("since");
        if (rawSince.length > 1 || (rawSince.length === 1 && rawSince[0]?.trim() !== "now")) {
            return {
                ok: false,
                problem: notificationsProblem(
                    "invalid-filter",
                    400,
                    `Notification query parameter 'since' must be 'now'.`,
                    {
                        parameter: "since",
                        value: rawSince.join(","),
                        stage: "validation",
                        retryable: false,
                    },
                ),
            };
        }
        const sinceNow = rawSince.length === 1;

        const rawEvents = params
            .getAll("event")
            .flatMap((value) => value.split(","))
            .map((token) => token.trim())
            .filter((token) => token.length > 0);
        const events: DaemonNotificationEvent[] = [];
        for (const token of rawEvents) {
            if (!isDaemonNotificationEvent(token)) {
                return {
                    ok: false,
                    problem: notificationsProblem(
                        "invalid-filter",
                        400,
                        `Notification event filter '${token}' is not a supported daemon notification event.`,
                        { event: token, stage: "validation", retryable: false },
                    ),
                };
            }
            if (!events.includes(token)) events.push(token);
        }

        let workspaceId: number | undefined;
        let workspaceName: string | undefined;
        if (workspaceSegment !== undefined) {
            const rawWorkspace = workspaceSegment.trim();
            const isNumeric = /^[1-9]\d*$/u.test(rawWorkspace) && isSafeInteger(Number(rawWorkspace));
            if (grantedWorkspaces !== null) {
                const matched = isNumeric
                    ? grantedWorkspaces.find((ws) => ws.id === Number(rawWorkspace))
                    : grantedWorkspaces.find((ws) => ws.name === rawWorkspace);
                if (matched === undefined) {
                    return {
                        ok: false,
                        problem: notificationsProblem(
                            "workspace-not-found",
                            404,
                            isNumeric
                                ? `Workspace ${Number(rawWorkspace)} does not exist.`
                                : `Workspace ${JSON.stringify(rawWorkspace)} does not exist.`,
                            {
                                ...(isNumeric ? { workspaceId: Number(rawWorkspace) } : { name: rawWorkspace }),
                                stage: "routing",
                                retryable: false,
                            },
                        ),
                    };
                }
                workspaceId = matched.id;
                workspaceName = matched.name;
            } else {
                try {
                    const env = isNumeric
                        ? await this.#seam.attachWorkspace({ workspaceId: Number(rawWorkspace) })
                        : await this.#seam.attachWorkspace({ name: rawWorkspace });
                    workspaceId = env.workspaceId;
                    workspaceName = env.workspaceName;
                } catch (error) {
                    if (error instanceof OperationFailureError) {
                        return { ok: false, problem: error.result.problem };
                    }
                    const problem = Problems.fromError(error);
                    if (problem !== null) {
                        return { ok: false, problem };
                    }
                    throw error;
                }
            }
        } else if (cwdFilter !== undefined) {
            const notFoundProblem = (): ProblemDetails =>
                notificationsProblem(
                    "workspace-not-found",
                    404,
                    `Workspace for cwd ${JSON.stringify(cwdFilter)} does not exist.`,
                    {
                        cwd: cwdFilter,
                        stage: "routing",
                        retryable: false,
                    },
                );
            try {
                const env = await this.#seam.attachWorkspace({ projectRoot: cwdFilter });
                if (grantedWorkspaces !== null) {
                    const matched = grantedWorkspaces.find((ws) => ws.id === env.workspaceId);
                    if (matched === undefined) {
                        return { ok: false, problem: notFoundProblem() };
                    }
                    workspaceId = matched.id;
                    workspaceName = matched.name;
                } else {
                    workspaceId = env.workspaceId;
                    workspaceName = env.workspaceName;
                }
            } catch (error) {
                if (grantedWorkspaces !== null) {
                    const extracted =
                        error instanceof OperationFailureError
                            ? error.result.problem
                            : Problems.fromError(error);
                    if (extracted !== null && extracted.status === 404) {
                        return { ok: false, problem: notFoundProblem() };
                    }
                }
                if (error instanceof OperationFailureError) {
                    return { ok: false, problem: error.result.problem };
                }
                const problem = Problems.fromError(error);
                if (problem !== null) {
                    return { ok: false, problem };
                }
                throw error;
            }
        }

        let sessionId: number | undefined;
        if (sessionSegment !== undefined && workspaceId !== undefined) {
            const rawSession = sessionSegment.trim();
            try {
                const isNumeric = /^[1-9]\d*$/u.test(rawSession) && isSafeInteger(Number(rawSession));
                const session = await this.#seam.readSession({
                    workspaceId,
                    identity: isNumeric ? { id: Number(rawSession) } : { name: rawSession },
                });
                if (session === null) {
                    return {
                        ok: false,
                        problem: notificationsProblem(
                            "session-not-found",
                            404,
                            `Session '${rawSession}' does not exist in workspace ${workspaceId}.`,
                            { workspaceId, session: rawSession, stage: "routing", retryable: false },
                        ),
                    };
                }
                sessionId = session.id;
            } catch (error) {
                if (error instanceof OperationFailureError) {
                    return { ok: false, problem: error.result.problem };
                }
                const problem = Problems.fromError(error);
                if (problem !== null) {
                    return { ok: false, problem };
                }
                throw error;
            }
        }

        const filter =
            events.length === 0 && workspaceId === undefined && sessionId === undefined
                ? undefined
                : {
                      ...(events.length === 0 ? {} : { events }),
                      ...(workspaceId === undefined ? {} : { workspaceId }),
                      ...(sessionId === undefined ? {} : { sessionId }),
                  };
        return {
            ok: true,
            filter,
            workspaceId,
            workspaceName,
            sessionId,
            sinceNow,
            passive,
        };
    }
}
