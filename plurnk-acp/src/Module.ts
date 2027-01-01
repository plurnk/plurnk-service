// {§acp-event-translation} {§acp-session-owner} {§acp-body-reference} {§acp-workspace-entries} {§acp-proposal-resolve} {§acp-topology-scope} {§acp-actor-directory} {§acp-actor-isolation}
// Pure ACP v2 server module on `/acp`.
// Exposes Streamable HTTP (`http://<host>:<port>/acp`) and WebSocket (`ws://<host>:<port>/acp`)
// backed by `@agentclientprotocol/sdk`, translating between standard ACP v2 methods/notifications
// and daemon operations with symmetric multi-client broadcast and first-responder-wins
// permission/elicitation cancellation.

import { AsyncLocalStorage } from "node:async_hooks";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocketServer, type WebSocket } from "ws";
import { AcpServer } from "@agentclientprotocol/sdk/experimental/server";
import { createNodeHttpHandler } from "@agentclientprotocol/sdk/experimental/node";
import { methods, type SessionUpdate } from "@agentclientprotocol/sdk/experimental/v2/unstable";
import {
    extractExteriorActorId,
    isRecord,
    resolvePublicOrigin,
    type TraceContextCarrier,
} from "@plurnk/plurnk-contracts";
import {
    InFlightTracker,
    type ApplicationPort,
} from "@plurnk/plurnk-contracts/port";
import type { SchemeRegistrationSeam } from "@plurnk/plurnk-schemes";
import type { DaemonModule, ModuleQuiescence, ModuleSetupSeam } from "@plurnk/plurnk-modules";
import AcpActorScheme from "./AcpActorScheme.ts";
import { ActorDirectory, type ActorPersistenceSeam } from "./actors.ts";
import { createConnectionAgent } from "./agent.ts";
import type { PromptIdempotencyEntry } from "./agent/context.ts";
import { resolveModuleOptions, type ModuleOptions, type ResolvedModuleOptions } from "./config.ts";
import {
    OptionSyncTracker,
    dispatchDaemonEvent,
    dispatchGlobalDaemonEvent,
    dispatchRuntimeStreamEvent,
} from "./events.ts";
import { GateTracker } from "./gates.ts";
import { handleAcpHttpRoute } from "./http/routes.ts";
import { handleAcpUpgrade } from "./http/ws-upgrades.ts";
import { isPassiveQuiescentRpc, type AcpHttpHost, type RequestConnectionContext } from "./http/host.ts";
import { updateMatchesActor } from "./replay.ts";
import type { AcpPeer, BoundSession } from "./sessions.ts";
import { serviceStoppingProblem } from "./transport.ts";

export type { ModuleOptions } from "./config.ts";

export type AcpSetupSeam = SchemeRegistrationSeam &
    Pick<ModuleSetupSeam, "httpAddress"> &
    ActorPersistenceSeam;


export default class Module implements DaemonModule<AcpSetupSeam> {
    readonly mounts: readonly string[] = Object.freeze(["/acp"]);
    #seam!: ApplicationPort;
    readonly #opts: ResolvedModuleOptions;
    readonly #actors: ActorDirectory;
    readonly #actorScheme: AcpActorScheme;
    readonly #rawEnv: NodeJS.ProcessEnv | undefined;
    #wss!: WebSocketServer;
    #acpServer!: AcpServer;
    #nodeHttpHandler!: (req: IncomingMessage, res: ServerResponse) => void;
    readonly #requestContext = new AsyncLocalStorage<RequestConnectionContext>();
    #offEvents: (() => void) | null = null;
    #offRuntimeStream: (() => void) | null = null;
    readonly #peers = new Set<AcpPeer>();
    readonly #sseResponses = new Set<ServerResponse>();
    readonly #passiveSseResponses = new WeakSet<ServerResponse>();
    readonly #passiveSockets = new WeakSet<WebSocket>();
    readonly #gates = new GateTracker();
    readonly #streamOffsets = new Map<string, number>();
    readonly #optionSync = new OptionSyncTracker();
    readonly #promptIdempotency = new Map<string, PromptIdempotencyEntry>();
    readonly #inFlight = new InFlightTracker();
    #activeHttpRequests = 0;
    #quiescenceProbeHttpRequests = 0;
    #activePassiveRpcRequests = 0;
    #passiveQuiescenceProbeRequests = 0;
    #activated = false;
    #stopped = false;

    private constructor(opts: ModuleOptions) {
        this.#opts = resolveModuleOptions(opts);
        this.#rawEnv = opts.env;
        this.#actors = new ActorDirectory(this.#rawEnv);
        this.#actorScheme = new AcpActorScheme(this.#actors);
    }

    static create(opts: ModuleOptions = {}): Module {
        return new Module(opts);
    }

    async setup(seam: AcpSetupSeam): Promise<void> {
        this.#actors.bindSetupSeam(seam);
        await seam.registerScheme?.("acp", this.#actorScheme);
    }

    async start(seam: ApplicationPort): Promise<void> {
        if (this.#stopped) throw new Error("plurnk-acp: stopped module cannot be activated");
        if (this.#activated) throw new Error("plurnk-acp: module already activated");
        this.#actorScheme.bindApplicationPort(seam);
        seam.registerHttpRoute("/acp", (req, res) => this.#route(req, res));
        seam.registerHttpUpgrade("/acp", (req, socket, head) =>
            this.#inFlight.track(this.#handleUpgrade(req, socket, head)),
        );
        this.#seam = seam;
        this.#wss = new WebSocketServer({
            noServer: true,
            handleProtocols: (protocols) => {
                if (protocols.has("acp")) return "acp";
                for (const proto of protocols) {
                    if (!proto.toLowerCase().startsWith("bearer.")) return proto;
                }
                return protocols.values().next().value ?? false;
            },
        });
        this.#acpServer = new AcpServer({
            createAgent: () => {
                const ctx = this.#requestContext.getStore();
                return createConnectionAgent(this.#agentContext(ctx?.origin), {
                    subject: ctx?.subject ?? null,
                    ...(ctx?.handle !== undefined ? { handle: ctx.handle } : {}),
                    ...(ctx?.name !== undefined ? { name: ctx.name } : {}),
                    ...(ctx?.picture !== undefined ? { picture: ctx.picture } : {}),
                    ...(ctx?.locale !== undefined ? { locale: ctx.locale } : {}),
                    ...(ctx?.zoneinfo !== undefined ? { zoneinfo: ctx.zoneinfo } : {}),
                    ...(ctx?.scopes !== undefined ? { scopes: ctx.scopes } : {}),
                    canDelegateActor: ctx?.canDelegateActor === true,
                    ...(ctx?.identityAssertion !== undefined ? { identityAssertion: ctx.identityAssertion } : {}),
                    ...(ctx?.expiresAt !== undefined ? { expiresAt: ctx.expiresAt } : {}),
                    ...(ctx?.traceContext !== undefined ? { traceContext: ctx.traceContext } : {}),
                    ...(ctx?.passive === true
                        ? {
                              onRpcRequest: async <T>(
                                  method: string,
                                  params: unknown,
                                  run: () => Promise<T>,
                              ): Promise<T> => {
                                  const quiescent = isPassiveQuiescentRpc(method, params);
                                  if (!quiescent) {
                                      this.#seam.noteActivity?.();
                                  }
                                  try {
                                      return await run();
                                  } finally {
                                      if (!quiescent) {
                                          this.#seam.noteActivity?.();
                                      }
                                  }
                              },
                          }
                        : {}),
                });
            },
        });
        this.#nodeHttpHandler = createNodeHttpHandler(this.#acpServer);
        const eventCtx = {
            seam: this.#seam,
            peers: this.#peers,
            gates: this.#gates,
            streamOffsets: this.#streamOffsets,
            optionSync: this.#optionSync,
            notifyPeerSession: this.#notifyPeerSession,
            broadcastSessionUpdate: this.#broadcastSessionUpdate,
        };
        this.#offEvents = seam.subscribeToEvents((workspaceId, method, params) => {
            if (workspaceId !== null) {
                dispatchDaemonEvent(eventCtx, workspaceId, method, params);
            } else {
                dispatchGlobalDaemonEvent(eventCtx, method, params);
            }
        });
        this.#offRuntimeStream =
            seam.subscribeToRuntimeStream?.((workspaceId, method, params) => {
                dispatchRuntimeStreamEvent(eventCtx, workspaceId, method, params);
            }) ?? null;
        this.#activated = true;
    }

    // {§acp-daemon-client} — non-passive WebSockets/SSE streams, in-flight passive RPCs, and non-probe HTTP requests.
    quiescence(): ModuleQuiescence {
        const hasActiveWs = [...(this.#wss?.clients ?? [])].some((ws) => !this.#passiveSockets.has(ws));
        const hasActiveSse = [...this.#sseResponses].some((res) => !this.#passiveSseResponses.has(res));
        const activeHttp = Math.max(0, this.#activeHttpRequests - this.#quiescenceProbeHttpRequests);
        const activePassiveRpc = Math.max(0, this.#activePassiveRpcRequests - this.#passiveQuiescenceProbeRequests);
        const connected =
            hasActiveWs
            || hasActiveSse
            || activeHttp > 0
            || activePassiveRpc > 0
            || this.#inFlight.size > 0;
        return { blockers: connected ? ["acp:connected"] : [] };
    }

    stop(): void {
        this.#stopped = true;
    }

    async close(): Promise<void> {
        this.#stopped = true;
        if (!this.#activated) return;
        this.#activated = false;
        for (const detach of [this.#offEvents, this.#offRuntimeStream]) detach?.();
        this.#offEvents = null;
        this.#offRuntimeStream = null;
        this.#gates.clear();
        this.#streamOffsets.clear();
        this.#optionSync.clear();
        this.#promptIdempotency.clear();
        const stopping = serviceStoppingProblem();
        const closingPeers = [...this.#peers];
        this.#peers.clear();
        await Promise.allSettled(closingPeers.map((peer) => peer.closeWithProblem(stopping)));
        for (const peer of closingPeers) {
            for (const bound of new Set(peer.sessions.values())) {
                bound.translator.clear();
            }
            peer.sessions.clear();
            void this.#seam.releaseSessionControl?.({ controllerId: peer.controllerId }).catch(() => undefined);
        }
        await this.#acpServer.close();
        for (const res of [...this.#sseResponses]) {
            this.#sseResponses.delete(res);
            if (!res.writableEnded && !res.destroyed) {
                res.end();
            }
        }
        await new Promise<void>((resolve) => this.#wss.close(() => resolve()));
        // {§module-contract} Join admitted route work before returning from close().
        await this.#inFlight.drain();
    }

    #agentContext(defaultOrigin?: string) {
        return {
            seam: this.#seam,
            opts: this.#opts,
            actorDirectory: this.#actors,
            peers: this.#peers,
            gates: this.#gates,
            optionSync: this.#optionSync,
            promptIdempotency: this.#promptIdempotency,
            httpOrigin: () => this.#requestContext.getStore()?.origin ?? defaultOrigin ?? this.#httpOrigin(),
            requestSubject: (fallback?: string | null) => {
                const store = this.#requestContext.getStore();
                return store !== undefined ? store.subject : (fallback ?? null);
            },
            requestHandle: (fallback?: string) => {
                const store = this.#requestContext.getStore();
                return store !== undefined ? store.handle : fallback;
            },
            requestName: (fallback?: string) => {
                const store = this.#requestContext.getStore();
                return store !== undefined ? store.name : fallback;
            },
            requestPicture: (fallback?: string) => {
                const store = this.#requestContext.getStore();
                return store !== undefined ? store.picture : fallback;
            },
            requestLocale: (fallback?: string) => {
                const store = this.#requestContext.getStore();
                return store !== undefined ? store.locale : fallback;
            },
            requestZoneinfo: (fallback?: string) => {
                const store = this.#requestContext.getStore();
                return store !== undefined ? store.zoneinfo : fallback;
            },
            requestScopes: (fallback?: readonly string[]) => {
                const store = this.#requestContext.getStore();
                return store !== undefined ? store.scopes : fallback;
            },
            requestCanDelegateActor: (fallback?: boolean) => {
                const store = this.#requestContext.getStore();
                return store !== undefined ? store.canDelegateActor : fallback;
            },
            requestIdentityAssertion: (fallback?: string) => {
                const store = this.#requestContext.getStore();
                return store !== undefined ? store.identityAssertion : fallback;
            },
            requestExpiresAt: (fallback?: number) => {
                const store = this.#requestContext.getStore();
                return store !== undefined ? store.expiresAt : fallback;
            },
            requestTraceContext: (fallback?: TraceContextCarrier) => {
                const store = this.#requestContext.getStore();
                return store?.traceContext ?? fallback;
            },
            requestPassive: () => this.#requestContext.getStore()?.passive,
            withQuiescenceProbe: async <T>(run: () => Promise<T>): Promise<T> => {
                const store = this.#requestContext.getStore();
                const trackedHttp = store?.trackHttpRequest === true;
                const trackedPassiveRpc = store?.trackPassiveRpc === true;
                if (!trackedHttp && !trackedPassiveRpc) return run();
                if (trackedHttp) this.#quiescenceProbeHttpRequests += 1;
                if (trackedPassiveRpc) this.#passiveQuiescenceProbeRequests += 1;
                try {
                    return await run();
                } finally {
                    if (trackedHttp) this.#quiescenceProbeHttpRequests -= 1;
                    if (trackedPassiveRpc) this.#passiveQuiescenceProbeRequests -= 1;
                }
            },
            notifyPeerSession: this.#notifyPeerSession,
            broadcastSessionUpdate: this.#broadcastSessionUpdate,
        };
    }

    #httpOrigin(req?: IncomingMessage): string {
        return resolvePublicOrigin(req, this.#seam.httpAddress(), this.#seam?.credentials);
    }

    #authResourceOrigin(req?: IncomingMessage): string | undefined {
        return this.#seam?.credentials.face()?.issuer(req);
    }

    #trackHttpRequest(res: ServerResponse): void {
        this.#activeHttpRequests += 1;
        let released = false;
        const release = (): void => {
            if (released) return;
            released = true;
            this.#activeHttpRequests -= 1;
        };
        res.once("finish", release);
        res.once("close", release);
    }

    #httpHost(): AcpHttpHost {
        return {
            seam: this.#seam,
            actors: this.#actors,
            opts: this.#opts,
            requestContext: this.#requestContext,
            sseResponses: this.#sseResponses,
            passiveSseResponses: this.#passiveSseResponses,
            passiveSockets: this.#passiveSockets,
            wss: this.#wss,
            acpServer: this.#acpServer,
            nodeHttpHandler: this.#nodeHttpHandler,
            isStopped: () => this.#stopped,
            httpOrigin: (req) => this.#httpOrigin(req),
            authResourceOrigin: (req) => this.#authResourceOrigin(req),
            trackHttpRequest: (res) => this.#trackHttpRequest(res),
            agentContext: (defaultOrigin) => this.#agentContext(defaultOrigin),
            adjustActivePassiveRpc: (delta) => {
                this.#activePassiveRpcRequests += delta;
            },
        };
    }

    #route(req: IncomingMessage, res: ServerResponse): Promise<void> {
        return handleAcpHttpRoute(this.#httpHost(), req, res);
    }

    #handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
        return handleAcpUpgrade(this.#httpHost(), req, socket, head);
    }


    #filterIsolatedSessionUpdate(bound: BoundSession, update: SessionUpdate): SessionUpdate | null {
        const isolatedId = bound.isolatedActorId;
        if (isolatedId === undefined) return update;

        switch (update.sessionUpdate) {
            case "replay_complete":
            case "session_info_update":
                return update;

            case "user_message_chunk":
            case "agent_message_chunk": {
                if (!updateMatchesActor(update, isolatedId, true)) {
                    return null;
                }
                if (typeof update.messageId === "string" && update.messageId.length > 0) {
                    bound.deliveredMessageIds ??= new Set();
                    bound.deliveredMessageIds.add(update.messageId);
                }
                return update;
            }

            case "user_message":
            case "agent_message": {
                const msgId = typeof update.messageId === "string" ? update.messageId : "";
                if (
                    (msgId.length > 0 && bound.deliveredMessageIds?.has(msgId) === true) ||
                    updateMatchesActor(update, isolatedId, true)
                ) {
                    if (msgId.length > 0) {
                        bound.deliveredMessageIds ??= new Set();
                        bound.deliveredMessageIds.add(msgId);
                    }
                    return update;
                }
                return null;
            }

            case "cursor_update": {
                const anchor = isRecord(update.anchor) ? update.anchor : null;
                if (
                    anchor !== null &&
                    (anchor.type === "user_message" || anchor.type === "agent_message") &&
                    typeof anchor.messageId === "string" &&
                    bound.deliveredMessageIds?.has(anchor.messageId) === true
                ) {
                    return update;
                }
                return null;
            }

            case "tool_call_update": {
                if (
                    typeof update.toolCallId === "string" &&
                    update.toolCallId.startsWith("int:") &&
                    isRecord(update._meta) &&
                    isRecord(update._meta.plurnk) &&
                    isRecord(update._meta.plurnk.interaction) &&
                    isRecord(update._meta.plurnk.interaction.targetActor) &&
                    update._meta.plurnk.interaction.targetActor.id === isolatedId
                ) {
                    return update;
                }
                return null;
            }

            case "state_update": {
                const rawMeta = update._meta;
                let sanitizedMeta: Record<string, unknown> | undefined;
                if (isRecord(rawMeta) && isRecord(rawMeta.plurnk)) {
                    const plurnkRec = rawMeta.plurnk;
                    const profileId =
                        isRecord(plurnkRec.actorProfile) && typeof plurnkRec.actorProfile.id === "string"
                            ? plurnkRec.actorProfile.id
                            : undefined;
                    const matchesProfiles =
                        Array.isArray(plurnkRec.actorProfiles) &&
                        plurnkRec.actorProfiles.some(
                            (p) => isRecord(p) && typeof p.id === "string" && p.id === isolatedId,
                        );
                    const hasStructuredActor =
                        profileId !== undefined ||
                        (Array.isArray(plurnkRec.actorProfiles) && plurnkRec.actorProfiles.length > 0);
                    const matchesSelf =
                        matchesProfiles ||
                        profileId === isolatedId ||
                        (!hasStructuredActor &&
                            typeof plurnkRec.actor === "string" &&
                            plurnkRec.actor === isolatedId);

                    const statusRec = isRecord(plurnkRec.status) ? plurnkRec.status : null;
                    const matchesItem = (item: unknown): boolean => {
                        if (!isRecord(item)) return false;
                        if (isRecord(item.actorProfile) && item.actorProfile.id === isolatedId) return true;
                        if (typeof item.path === "string" && extractExteriorActorId(item.path) === isolatedId) {
                            return true;
                        }
                        return false;
                    };
                    const filteredInbox =
                        statusRec !== null && Array.isArray(statusRec.inbox)
                            ? statusRec.inbox.filter(matchesItem)
                            : undefined;
                    const filteredOpen =
                        statusRec !== null && Array.isArray(statusRec.openMessages)
                            ? statusRec.openMessages.filter(matchesItem)
                            : undefined;
                    const nextPlurnk: Record<string, unknown> = {
                        ...(typeof plurnkRec.loopId === "number" ? { loopId: plurnkRec.loopId } : {}),
                        ...(filteredInbox !== undefined || filteredOpen !== undefined
                            ? {
                                  status: {
                                      ...(filteredInbox !== undefined ? { inbox: filteredInbox } : {}),
                                      ...(filteredOpen !== undefined ? { openMessages: filteredOpen } : {}),
                                  },
                              }
                            : {}),
                        ...(matchesSelf
                            ? {
                                  ...(typeof plurnkRec.actor === "string" ? { actor: plurnkRec.actor } : {}),
                                  ...(isRecord(plurnkRec.actorProfile)
                                      ? { actorProfile: plurnkRec.actorProfile }
                                      : {}),
                                  ...(isRecord(plurnkRec.terminal)
                                      ? {
                                            terminal: Object.fromEntries(
                                                Object.entries(plurnkRec.terminal).filter(
                                                    ([k]) => k !== "usage",
                                                ),
                                            ),
                                        }
                                      : {}),
                              }
                            : {}),
                    };
                    if (Object.keys(nextPlurnk).length > 0) {
                        sanitizedMeta = { plurnk: nextPlurnk };
                    }
                }
                if (update.state === "running") {
                    return {
                        sessionUpdate: "state_update",
                        state: "running",
                        background: [],
                        ...(sanitizedMeta !== undefined ? { _meta: sanitizedMeta } : {}),
                    };
                }
                if (update.state === "requires_action") {
                    return {
                        sessionUpdate: "state_update",
                        state: "requires_action",
                        background: [],
                        ...(sanitizedMeta !== undefined ? { _meta: sanitizedMeta } : {}),
                    };
                }
                if (update.state === "idle") {
                    const { _meta: _omittedMeta, ...idleBase } = update;
                    return {
                        ...idleBase,
                        background: [],
                        ...(sanitizedMeta !== undefined ? { _meta: sanitizedMeta } : {}),
                    };
                }
                return null;
            }

            case "_plurnk_telemetry": {
                if (!isRecord(update._meta) || !isRecord(update._meta.plurnk)) return null;
                const plurnkRec = update._meta.plurnk;
                const hibRec =
                    isRecord(plurnkRec.hibernating) && typeof plurnkRec.hibernating.idleSince === "string"
                        ? { idleSince: plurnkRec.hibernating.idleSince, nextWakeAt: null }
                        : undefined;
                const statusRec = isRecord(plurnkRec.status) ? plurnkRec.status : null;
                const matchesItem = (item: unknown): boolean => {
                    if (!isRecord(item)) return false;
                    if (isRecord(item.actorProfile) && item.actorProfile.id === isolatedId) return true;
                    if (typeof item.path === "string" && extractExteriorActorId(item.path) === isolatedId) return true;
                    return false;
                };
                const filteredInbox =
                    statusRec !== null && Array.isArray(statusRec.inbox)
                        ? statusRec.inbox.filter(matchesItem)
                        : undefined;
                const filteredOpen =
                    statusRec !== null && Array.isArray(statusRec.openMessages)
                        ? statusRec.openMessages.filter(matchesItem)
                        : undefined;
                const hasStatus = filteredInbox !== undefined || filteredOpen !== undefined;
                if (!hasStatus && hibRec === undefined) {
                    return null;
                }
                return {
                    sessionUpdate: "_plurnk_telemetry",
                    _meta: {
                        plurnk: {
                            ...(hasStatus
                                ? {
                                      status: {
                                          ...(filteredInbox !== undefined ? { inbox: filteredInbox } : {}),
                                          ...(filteredOpen !== undefined ? { openMessages: filteredOpen } : {}),
                                      },
                                  }
                                : {}),
                            ...(hibRec !== undefined ? { hibernating: hibRec } : {}),
                        },
                    },
                };
            }

            default:
                return null;
        }
    }

    #notifyPeerSession = (peer: AcpPeer, sessionId: string, update: SessionUpdate): void => {
        if (peer.client === null) return;
        const bound = peer.sessions.get(sessionId);
        if (bound?.heldUpdates !== undefined) {
            bound.heldUpdates.push(update);
            return;
        }
        const filtered = bound !== undefined ? this.#filterIsolatedSessionUpdate(bound, update) : update;
        if (filtered === null) return;
        let deliveredUpdate = filtered;
        if (filtered.sessionUpdate === "state_update") {
            if (bound !== undefined) {
                if (
                    filtered.state === "idle" ||
                    filtered.state === "running" ||
                    filtered.state === "requires_action"
                ) {
                    bound.foregroundState = filtered.state;
                }
                if (bound.isolatedActorId !== undefined) {
                    bound.background = [];
                    deliveredUpdate = { ...filtered, background: [] };
                } else if (filtered.background === undefined) {
                    deliveredUpdate = { ...filtered, background: bound.background };
                } else if (Array.isArray(filtered.background)) {
                    bound.background = [...filtered.background];
                }
            } else if (filtered.background === undefined) {
                deliveredUpdate = { ...filtered, background: [] };
            }
        }
        void peer.client
            .notify(methods.client.session.update, {
                sessionId,
                update: deliveredUpdate,
            })
            .catch(() => undefined);
    };

    #broadcastSessionUpdate = (
        workspaceId: number,
        sessionId: number,
        buildUpdates: (session: BoundSession) => readonly { readonly sessionId: string; readonly update: SessionUpdate }[],
    ): void => {
        for (const peer of this.#peers) {
            const visited = new Set<BoundSession>();
            for (const session of peer.sessions.values()) {
                if (visited.has(session)) continue;
                visited.add(session);
                if (session.workspaceId !== workspaceId || session.sessionId !== sessionId) continue;
                for (const { sessionId: acpSessionId, update } of buildUpdates(session)) {
                    this.#notifyPeerSession(peer, acpSessionId, update);
                }
            }
        }
    };
}
