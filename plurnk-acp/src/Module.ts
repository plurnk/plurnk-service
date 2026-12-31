// {§acp-event-translation} {§acp-session-owner} {§acp-body-reference} {§acp-workspace-entries} {§acp-proposal-resolve} {§acp-topology-scope} {§acp-actor-directory} {§acp-actor-isolation}
// Pure ACP v2 server module on `/acp`.
// Exposes Streamable HTTP (`http://<host>:<port>/acp`) and WebSocket (`ws://<host>:<port>/acp`)
// backed by `@agentclientprotocol/sdk`, translating between standard ACP v2 methods/notifications
// and daemon operations with symmetric multi-client broadcast and first-responder-wins
// permission/elicitation cancellation.

import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocketServer, type WebSocket } from "ws";
import { AcpServer } from "@agentclientprotocol/sdk/experimental/server";
import { createNodeHttpHandler } from "@agentclientprotocol/sdk/experimental/node";
import { methods, type SessionUpdate } from "@agentclientprotocol/sdk/experimental/v2/unstable";
import {
    Problems,
    createInsufficientScopeRefusal,
    deriveWorkspaceSessionCapabilityScope,
    effectiveWorkspaceEntryAccess,
    effectiveWorkspaceFileAccess,
    evaluatePrincipalCapabilities,
    extractExteriorActorId,
    extractW3cTraceContext,
    hasWorkspaceParticipantAccess,
    hasWorkspaceSessionAccess,
    isDefaultExteriorActor,
    isRecord,
    isSafeInteger,
    isSessionCapabilitySubset,
    isWorkspaceActorOnlyPrincipal,
    isWorkspaceFullAuthority,
    projectAdmissionSubject,
    resolvePublicOrigin,
    satisfiesCapabilityScope,
    sessionAllowsEntries,
    type AdmittedBearerIdentity,
    type ApplicationSessionProjection,
    type BearerAdmission,
    type ProblemDetails,
    type TraceContextCarrier,
    type WorkspaceScopeTarget,
} from "@plurnk/plurnk-contracts";
import {
    InFlightTracker,
    attachSseKeepAlive,
    scheduleBearerExpiry,
    type ApplicationPort,
    type WorkspaceFileLiveSession,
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
import { updateMatchesActor } from "./replay.ts";
import { SCIM_MEDIA_TYPE, handleScimUsersRoute } from "./scim.ts";
import {
    computeIsolatedActorId,
    parseSessionId,
    resolveCallerIdentity,
    workspaceScopeTarget,
    type AcpPeer,
    type BoundSession,
} from "./sessions.ts";
import {
    HEADER_CONNECTION_ID,
    admitAcpBrowserOrigin,
    admitRequest,
    applyCorsHeaders,
    assertIsolatedEntryAccess,
    handleEntryRoute,
    handleMessagesRoute,
    handleWorkspaceEntriesDownloadRoute,
    handleWorkspaceEntriesMutationRoute,
    handleWorkspaceFileDownloadRoute,
    handleWorkspaceFileUploadRoute,
    httpProblem,
    serviceStoppingProblem,
    writeHttpProblem,
    writeSocketProblem,
} from "./transport.ts";

export type { ModuleOptions } from "./config.ts";

export type AcpSetupSeam = SchemeRegistrationSeam &
    Pick<ModuleSetupSeam, "httpAddress"> &
    ActorPersistenceSeam;

interface RequestConnectionContext extends Omit<AdmittedBearerIdentity, "canDelegateActor"> {
    readonly canDelegateActor: boolean;
    readonly traceContext?: TraceContextCarrier;
    readonly origin: string;
    readonly passive?: boolean;
    readonly trackHttpRequest?: boolean;
    readonly trackPassiveRpc?: boolean;
}

const isPassiveQuiescentRpc = (method: string, params: unknown): boolean =>
    method === methods.agent.initialize
    || method === methods.agent.auth.status
    || (method === "_plurnk/action"
        && isRecord(params)
        && (params.kind === "service.quiescence"
            || params.kind === "service.storage.status"
            || params.kind === "service.usage.status"
            || params.kind === "session.reference.read"
            || params.kind === "stream.append"
            || params.kind === "stream.close"
            || params.kind === "workspace.mcp.enable"
            || params.kind === "workspace.mcp.disable"
            || params.kind === "workspace.mcp.list"
            || params.kind === "workspace.skills.list"
            || params.kind === "workspace.personas.list"
            || params.kind === "workspace.personas.profiles"
            || params.kind === "workspace.actors.list"
            || params.kind === "workspace.schedule.list"
            || params.kind === "workspace.config.list"));

const extractPathlessAcpActorTarget = (
    rawTarget: string,
): { readonly actorId: string; readonly fragment: string | null } | null => {
    const hashIdx = rawTarget.indexOf("#");
    const beforeHash = (hashIdx >= 0 ? rawTarget.slice(0, hashIdx) : rawTarget).trim();
    const fragment = hashIdx >= 0 ? rawTarget.slice(hashIdx + 1).trim() : null;
    const match = /^acp:\/\/([^/?#]+)\/?$/iu.exec(beforeHash);
    if (match === null) return null;
    const rawAuthority = match[1] ?? "";
    let decoded: string;
    try {
        decoded = decodeURIComponent(rawAuthority).trim();
    } catch {
        decoded = rawAuthority.trim();
    }
    return decoded.length > 0 ? { actorId: decoded, fragment } : null;
};

const matchesEtagIfNoneMatch = (
    rawHeader: string | readonly string[] | undefined,
    revision: string,
): boolean => {
    const combined = Array.isArray(rawHeader)
        ? rawHeader.join(",")
        : typeof rawHeader === "string"
          ? rawHeader
          : "";
    const trimmed = combined.trim();
    if (trimmed.length === 0) return false;
    if (trimmed === "*") return true;
    const expected = revision.toLowerCase();
    for (const token of trimmed.split(",")) {
        const part = token.trim();
        if (part === "*") return true;
        const stripped = part.startsWith("W/") ? part.slice(2).trim() : part;
        const m = /^"([^"]+)"$/u.exec(stripped);
        if (m !== null && (m[1] ?? "").toLowerCase() === expected) {
            return true;
        }
    }
    return false;
};

const parsePassiveQuery = (
    url: URL,
): { readonly ok: true; readonly passive: boolean } | { readonly ok: false; readonly problem: ProblemDetails } => {
    const raw = url.searchParams.getAll("passive");
    if (raw.length === 0) return { ok: true, passive: false };
    if (raw.length === 1) {
        const val = raw[0]?.trim() ?? "";
        if (val === "1" || val === "true") return { ok: true, passive: true };
        if (val === "0" || val === "false") return { ok: true, passive: false };
    }
    return {
        ok: false,
        problem: httpProblem(
            "query-invalid",
            400,
            "ACP query parameter 'passive' must be '0', '1', 'true', or 'false'.",
            {
                parameter: "passive",
                value: raw.join(","),
                stage: "validation",
                retryable: false,
            },
        ),
    };
};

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
            handleProtocols: (protocols) => (protocols.has("acp") ? "acp" : protocols.values().next().value ?? false),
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

    async #resolveWorkspaceSpecifier(
        req: IncomingMessage,
        res: ServerResponse,
        rawSegment: string,
        admission: Extract<BearerAdmission, { readonly ok: true }>,
        evaluated: ReturnType<typeof evaluatePrincipalCapabilities>,
        fullAuthority: boolean,
    ): Promise<
        | {
              readonly ok: true;
              readonly workspaceId: number;
              readonly workspaceName: string;
              readonly projectRoot: string | null;
              readonly wsTarget: WorkspaceScopeTarget;
              readonly granted: Awaited<ReturnType<ApplicationPort["listWorkspaces"]>> | null;
          }
        | { readonly ok: false }
    > {
        let decoded: string;
        try {
            decoded = decodeURIComponent(rawSegment).trim();
        } catch {
            writeHttpProblem(
                res,
                httpProblem("route-encoding-invalid", 400, "Workspace specifier contains malformed percent-encoding.", {
                    stage: "routing",
                    retryable: false,
                }),
            );
            return { ok: false };
        }
        if (decoded.length === 0 || decoded === "." || decoded === "..") {
            writeHttpProblem(
                res,
                httpProblem("route-not-found", 404, "The requested HTTP route does not exist.", {
                    stage: "routing",
                    retryable: false,
                }),
            );
            return { ok: false };
        }
        const isNumeric = /^[1-9]\d*$/u.test(decoded) && isSafeInteger(Number(decoded));
        if (fullAuthority) {
            try {
                const attached = isNumeric
                    ? await this.#seam.attachWorkspace({ workspaceId: Number(decoded) })
                    : await this.#seam.attachWorkspace({ name: decoded });
                return {
                    ok: true,
                    workspaceId: attached.workspaceId,
                    workspaceName: attached.workspaceName,
                    projectRoot: attached.projectRoot,
                    wsTarget: workspaceScopeTarget(attached.workspaceId, attached.workspaceName),
                    granted: null,
                };
            } catch (cause) {
                const problem =
                    Problems.fromError(cause) ??
                    Problems.create(
                        "core",
                        "workspace-not-found",
                        404,
                        isNumeric
                            ? `Workspace ${Number(decoded)} does not exist.`
                            : `Workspace ${JSON.stringify(decoded)} does not exist.`,
                        { code: "core/workspace-not-found" },
                    );
                writeHttpProblem(res, problem);
                return { ok: false };
            }
        }

        if (!evaluated.ok) {
            const refusal = createInsufficientScopeRefusal({
                domain: "acp:http",
                codePrefix: "acp/http",
                resourceOrigin: this.#authResourceOrigin(req),
                requiredScopes: evaluated.requiredScopes,
            });
            if (refusal.challenge.length > 0) {
                res.setHeader("www-authenticate", refusal.challenge);
            }
            writeHttpProblem(res, refusal.problem);
            return { ok: false };
        }

        const granted = await this.#seam.listWorkspaces({ scopes: admission.scopes });
        const grantedIds = new Set(granted.map((w) => w.id));
        const allWorkspaces = await this.#seam.listWorkspaces();
        const candidates = [...granted];
        for (const ws of allWorkspaces) {
            if (grantedIds.has(ws.id)) continue;
            const wsScope = workspaceScopeTarget(ws.id, ws.name);
            if (
                hasWorkspaceParticipantAccess(evaluated.capabilities, wsScope) ||
                effectiveWorkspaceEntryAccess(evaluated.capabilities, wsScope) !== "none" ||
                (ws.projectRoot === null &&
                    effectiveWorkspaceFileAccess(evaluated.capabilities, wsScope) !== "none")
            ) {
                candidates.push(ws);
            }
        }
        const matched = isNumeric
            ? candidates.find((w) => w.id === Number(decoded))
            : candidates.find((w) => w.name === decoded);
        if (matched === undefined) {
            writeHttpProblem(
                res,
                Problems.create(
                    "core",
                    "workspace-not-found",
                    404,
                    isNumeric
                        ? `Workspace ${Number(decoded)} does not exist.`
                        : `Workspace ${JSON.stringify(decoded)} does not exist.`,
                    { code: "core/workspace-not-found" },
                ),
            );
            return { ok: false };
        }
        return {
            ok: true,
            workspaceId: matched.id,
            workspaceName: matched.name,
            projectRoot: matched.projectRoot,
            wsTarget: workspaceScopeTarget(matched.id, matched.name),
            granted,
        };
    }

    async #resolveOptionalEntriesSession(
        res: ServerResponse,
        workspaceId: number,
        workspaceName: string,
        rawSession: string | null,
    ): Promise<
        | { readonly ok: true; readonly session: ApplicationSessionProjection | null }
        | { readonly ok: false }
    > {
        if (rawSession === null) {
            return { ok: true, session: null };
        }
        const trimmed = rawSession.trim();
        if (trimmed.length === 0) {
            writeHttpProblem(
                res,
                httpProblem("entries-query-invalid", 400, "Query parameter 'session' must not be empty.", {
                    stage: "validation",
                    retryable: false,
                }),
            );
            return { ok: false };
        }
        const parsed = parseSessionId(trimmed);
        if (
            parsed !== null &&
            ((parsed.workspaceId !== undefined && parsed.workspaceId !== workspaceId) ||
                (parsed.workspaceName !== undefined && parsed.workspaceName !== workspaceName))
        ) {
            writeHttpProblem(
                res,
                httpProblem(
                    "session-not-found",
                    404,
                    `Session '${trimmed}' does not exist in workspace ${workspaceId}.`,
                    { workspaceId, session: trimmed, stage: "routing", retryable: false },
                ),
            );
            return { ok: false };
        }
        let session: ApplicationSessionProjection | null = null;
        if (parsed !== null) {
            session = await this.#seam
                .readSession({ workspaceId, identity: { name: parsed.sessionName } })
                .catch(() => null);
        } else if (/^[1-9]\d*$/u.test(trimmed) && isSafeInteger(Number(trimmed))) {
            session = await this.#seam
                .readSession({ workspaceId, identity: { id: Number(trimmed) } })
                .catch(() => null);
        } else {
            session = await this.#seam
                .readSession({ workspaceId, identity: { name: trimmed } })
                .catch(() => null);
            if (session === null) {
                const ref = await this.#seam
                    .readSessionReference({ namespace: "acp", reference: trimmed })
                    .catch(() => null);
                if (ref !== null && ref.workspaceId === workspaceId) {
                    session = await this.#seam
                        .readSession({ workspaceId, identity: { id: ref.sessionId } })
                        .catch(() => null);
                }
            }
        }
        if (session === null) {
            writeHttpProblem(
                res,
                httpProblem(
                    "session-not-found",
                    404,
                    `Session '${trimmed}' does not exist in workspace ${workspaceId}.`,
                    { workspaceId, session: trimmed, stage: "routing", retryable: false },
                ),
            );
            return { ok: false };
        }
        return { ok: true, session };
    }

    async #servePathlessAcpActorHttp(args: {
        readonly req: IncomingMessage;
        readonly res: ServerResponse;
        readonly workspaceId: number;
        readonly actorId: string;
        readonly fragment: string | null;
        readonly channelParam: string | null;
        readonly offset?: number;
        readonly forceDownload: boolean;
        readonly method: "GET" | "HEAD";
        readonly isSteward: boolean;
        readonly callerActorId: string;
    }): Promise<void> {
        const {
            req,
            res,
            workspaceId,
            actorId,
            fragment,
            channelParam,
            offset = 0,
            forceDownload,
            method,
            isSteward,
            callerActorId,
        } = args;
        const effectiveChannel =
            channelParam ?? (fragment !== null && fragment.length > 0 ? fragment : "body");
        if (effectiveChannel !== "body") {
            writeHttpProblem(
                res,
                Problems.create(
                    "scheme:acp",
                    "actor-channel-not-found",
                    404,
                    `Channel '${effectiveChannel}' does not exist on 'acp://${actorId}'.`,
                    { retryable: false },
                ),
            );
            return;
        }
        const rawUser = isDefaultExteriorActor(actorId)
            ? undefined
            : (await this.#actors.inspectActor(workspaceId, actorId)).actor;
        const projected =
            rawUser !== undefined
                ? this.#actors.projectActorForViewer(rawUser, { isSteward, callerActorId })
                : undefined;
        if (projected === undefined) {
            writeHttpProblem(
                res,
                Problems.create(
                    "scheme:acp",
                    "actor-not-found",
                    404,
                    `Actor 'acp://${actorId}' does not exist in this workspace.`,
                    { retryable: false },
                ),
            );
            return;
        }
        const fullJson = `${JSON.stringify(projected, null, 2)}\n`;
        const slicedJson = offset > 0 ? fullJson.slice(offset) : fullJson;
        const bodyBytes = Buffer.from(slicedJson, "utf8");
        const revision = createHash("sha256").update(Buffer.from(fullJson, "utf8")).digest("hex");
        const etag = `"${revision}"`;
        const safeAsciiName =
            actorId.replace(/["\\\r\n]/gu, "_").replace(/[^\x20-\x7e]/gu, "_") || "actor";
        const dispositionHeaders: Record<string, string> = forceDownload
            ? {
                  "content-disposition": `attachment; filename="${safeAsciiName}.json"; filename*=UTF-8''${encodeURIComponent(`${actorId}.json`)}`,
              }
            : {};
        if (matchesEtagIfNoneMatch(req.headers["if-none-match"], revision)) {
            res.writeHead(304, {
                "cache-control": "no-store",
                "x-content-type-options": "nosniff",
                "x-plurnk-revision": revision,
                etag,
                ...dispositionHeaders,
            });
            res.end();
            return;
        }
        const acceptHeader = req.headers.accept ?? "";
        const prefersScimMedia = acceptHeader.toLowerCase().includes("application/scim+json");
        res.writeHead(200, {
            "content-type": prefersScimMedia ? SCIM_MEDIA_TYPE : "application/json; charset=utf-8",
            "content-length": String(bodyBytes.byteLength),
            "cache-control": "no-store",
            "x-content-type-options": "nosniff",
            "x-plurnk-revision": revision,
            etag,
            ...dispositionHeaders,
        });
        if (method === "HEAD") {
            res.end();
            return;
        }
        res.end(bodyBytes);
    }

    async #handleEntriesHttpRoute(
        req: IncomingMessage,
        res: ServerResponse,
        url: URL,
        rawWorkspaceSegment: string,
        admission: Extract<BearerAdmission, { readonly ok: true }>,
        evaluated: ReturnType<typeof evaluatePrincipalCapabilities>,
        fullAuthority: boolean,
    ): Promise<void> {
        const method = req.method ?? "GET";
        if (method !== "GET" && method !== "HEAD" && method !== "PUT" && method !== "DELETE") {
            writeHttpProblem(
                res,
                httpProblem(
                    "method-not-allowed",
                    405,
                    "The /acp/<workspace>/entries endpoint supports GET, HEAD, PUT, DELETE, and OPTIONS.",
                    { method, stage: "routing", retryable: false },
                ),
                { allow: "GET, HEAD, PUT, DELETE, OPTIONS" },
            );
            return;
        }
        const isRead = method === "GET" || method === "HEAD";
        for (const key of url.searchParams.keys()) {
            const allowed = isRead
                ? key === "target" ||
                  key === "channel" ||
                  key === "session" ||
                  key === "download" ||
                  key === "access_token" ||
                  key === "assume_scope"
                : key === "target" || key === "channel" || key === "session";
            if (!allowed) {
                writeHttpProblem(
                    res,
                    httpProblem("entries-query-invalid", 400, `Unsupported query parameter '${key}'.`, {
                        parameter: key,
                        stage: "validation",
                        retryable: false,
                    }),
                );
                return;
            }
        }
        const target = url.searchParams.get("target");
        if (target === null || target.trim().length === 0) {
            writeHttpProblem(
                res,
                httpProblem("entry-target-required", 400, "Query parameter 'target' is required.", {
                    stage: "validation",
                    retryable: false,
                }),
            );
            return;
        }
        const channelParam = url.searchParams.get("channel");
        if (channelParam !== null && channelParam.trim().length === 0) {
            writeHttpProblem(
                res,
                httpProblem("entries-query-invalid", 400, "Query parameter 'channel' must not be empty.", {
                    stage: "validation",
                    retryable: false,
                }),
            );
            return;
        }

        const resolvedWs = await this.#resolveWorkspaceSpecifier(
            req,
            res,
            rawWorkspaceSegment,
            admission,
            evaluated,
            fullAuthority,
        );
        if (!resolvedWs.ok) return;
        const { workspaceId, workspaceName, projectRoot, wsTarget, granted } = resolvedWs;

        const resolvedSessionOutcome = await this.#resolveOptionalEntriesSession(
            res,
            workspaceId,
            workspaceName,
            url.searchParams.get("session"),
        );
        if (!resolvedSessionOutcome.ok) return;
        const resolvedSession = resolvedSessionOutcome.session;

        const strippedTarget = target.split("#", 1)[0]?.trim() ?? "";
        const schemeMatch = /^([a-z][a-z0-9+.-]*):/iu.exec(strippedTarget);
        const scheme = schemeMatch?.[1]?.toLowerCase() ?? null;
        if (scheme === null || scheme === "file") {
            writeHttpProblem(
                res,
                httpProblem(
                    "entry-target-invalid",
                    400,
                    `Target '${target}' is not a virtual entry URI.`,
                    {
                        target,
                        stage: "validation",
                        recovery: "Use a virtual scheme://path URI, or /acp/<workspace>/files for project files.",
                        retryable: false,
                    },
                ),
            );
            return;
        }

        const resourceOrigin = this.#authResourceOrigin(req);
        const rejectInsufficientScope = (requiredScopes: readonly string[]): void => {
            const refusal = createInsufficientScopeRefusal({
                domain: "acp:http",
                codePrefix: "acp/http",
                resourceOrigin,
                requiredScopes: [...requiredScopes],
            });
            if (refusal.challenge.length > 0) {
                res.setHeader("www-authenticate", refusal.challenge);
            }
            writeHttpProblem(res, refusal.problem);
        };
        const isWsFullAuth =
            fullAuthority || (evaluated.ok && isWorkspaceFullAuthority(evaluated.capabilities, wsTarget));

        const verifyActorRoster = async () => {
            try {
                const caller = resolveCallerIdentity(this.#seam, {
                    subject: admission.subject,
                    handle: admission.handle,
                    name: admission.name,
                    picture: admission.picture,
                    locale: admission.locale,
                    zoneinfo: admission.zoneinfo,
                    canDelegateActor: admission.canDelegateActor,
                    scopes: admission.scopes,
                });
                await this.#actors.assertActorRosterAdmitted({
                    workspaceId,
                    actorId: caller.principalId,
                    isFullWorkspaceAuthority: isWsFullAuth,
                    isDelegatedExteriorActor: caller.isDelegatedExteriorActor,
                });
                return { ok: true as const, caller };
            } catch (err) {
                const problem =
                    Problems.fromError(err) ??
                    (isRecord(err) && isRecord(err.data) && isRecord(err.data.problem)
                        ? // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- guarded ProblemDetails from RequestError.data
                          (err.data.problem as unknown as ProblemDetails)
                        : httpProblem("actor-not-authorized", 403, err instanceof Error ? err.message : "Forbidden."));
                writeHttpProblem(res, problem);
                return { ok: false as const };
            }
        };

        const assertTargetSessionWithinScope = async (
            contextSession: NonNullable<typeof resolvedSession>,
        ): Promise<boolean> => {
            const authorityMatch = /^session:\/\/([^/?#]+)(?:\/|$)/u.exec(strippedTarget);
            const rawAuthority = authorityMatch?.[1] ?? "";
            let authority = rawAuthority;
            try {
                authority = decodeURIComponent(rawAuthority);
            } catch {
                authority = rawAuthority;
            }
            if (authority.length === 0 || authority === contextSession.name) {
                return true;
            }
            const targetSess = await this.#seam
                .readSession({ workspaceId, identity: { name: authority } })
                .catch(() => null);
            return (
                targetSess !== null &&
                targetSess.origin === "model" &&
                isSessionCapabilitySubset(
                    targetSess.capabilityScope ?? null,
                    contextSession.capabilityScope ?? null,
                )
            );
        };

        if (isRead) {
            if (!isWsFullAuth) {
                if (!evaluated.ok) {
                    rejectInsufficientScope([`acp:${workspaceId}`]);
                    return;
                }
                const caps = evaluated.capabilities;
                const hasFilesRead =
                    projectRoot === null
                        ? effectiveWorkspaceFileAccess(caps, wsTarget) !== "none"
                        : granted !== null &&
                          satisfiesCapabilityScope(caps, `files:read:${workspaceId}`, granted);
                const hasEntriesRead =
                    effectiveWorkspaceEntryAccess(caps, wsTarget) !== "none" ||
                    (granted !== null &&
                        satisfiesCapabilityScope(caps, `entries:read:${workspaceId}`, granted));
                const hasSession = hasWorkspaceSessionAccess(caps, wsTarget);
                const hasParticipant = hasWorkspaceParticipantAccess(caps, wsTarget);

                if (scheme === "workspace") {
                    if (!hasSession && !hasEntriesRead) {
                        rejectInsufficientScope([`entries:read:${workspaceId}`]);
                        return;
                    }
                    if (hasSession && !hasEntriesRead && resolvedSession !== null) {
                        const derived = deriveWorkspaceSessionCapabilityScope(caps, wsTarget);
                        if (
                            !derived.allowed ||
                            !isSessionCapabilitySubset(resolvedSession.capabilityScope ?? null, derived.scope) ||
                            !sessionAllowsEntries(resolvedSession.capabilityScope ?? null, "read")
                        ) {
                            rejectInsufficientScope([`entries:read:${workspaceId}`]);
                            return;
                        }
                    }
                } else if (scheme === "skill") {
                    if (!hasParticipant && !hasFilesRead) {
                        rejectInsufficientScope([`files:read:${workspaceId}`]);
                        return;
                    }
                    if (hasParticipant && !hasFilesRead && isWorkspaceActorOnlyPrincipal(caps, wsTarget)) {
                        const verified = await verifyActorRoster();
                        if (!verified.ok) return;
                    }
                } else if (scheme === "persona") {
                    if (!hasSession) {
                        rejectInsufficientScope([`acp:${workspaceId}`, `session:${workspaceId}`]);
                        return;
                    }
                } else if (scheme === "acp") {
                    if (!hasParticipant) {
                        rejectInsufficientScope([
                            `acp:${workspaceId}`,
                            `session:${workspaceId}`,
                            `actor:${workspaceId}`,
                        ]);
                        return;
                    }
                    const verified = await verifyActorRoster();
                    if (!verified.ok) return;
                    const isolatedActorId = computeIsolatedActorId(
                        caps,
                        wsTarget,
                        resolvedSession?.visibility,
                        verified.caller.principalId,
                    );
                    if (isolatedActorId !== undefined) {
                        const permitted = await assertIsolatedEntryAccess({
                            seam: this.#seam,
                            res,
                            resourceOrigin,
                            workspaceId,
                            wsTarget,
                            ...(resolvedSession !== null ? { sessionId: resolvedSession.id } : {}),
                            target,
                            channelParam,
                            isolatedActorId,
                            capabilities: caps,
                        });
                        if (!permitted) return;
                    }
                } else if (scheme === "session") {
                    if (!hasSession) {
                        rejectInsufficientScope([`acp:${workspaceId}`, `session:${workspaceId}`]);
                        return;
                    }
                    if (resolvedSession === null) {
                        writeHttpProblem(
                            res,
                            httpProblem(
                                "session-required",
                                400,
                                "Reading a session:// entry requires query parameter 'session'.",
                                { target, scheme: "session", stage: "validation", retryable: false },
                            ),
                        );
                        return;
                    }
                    const verified = await verifyActorRoster();
                    if (!verified.ok) return;
                    const derived = deriveWorkspaceSessionCapabilityScope(caps, wsTarget);
                    if (
                        !derived.allowed ||
                        !isSessionCapabilitySubset(resolvedSession.capabilityScope ?? null, derived.scope) ||
                        !(await assertTargetSessionWithinScope(resolvedSession))
                    ) {
                        rejectInsufficientScope([`acp:${workspaceId}`]);
                        return;
                    }
                    const isolatedActorId = computeIsolatedActorId(
                        caps,
                        wsTarget,
                        resolvedSession.visibility,
                        verified.caller.principalId,
                    );
                    if (isolatedActorId !== undefined) {
                        const permitted = await assertIsolatedEntryAccess({
                            seam: this.#seam,
                            res,
                            resourceOrigin,
                            workspaceId,
                            wsTarget,
                            sessionId: resolvedSession.id,
                            target,
                            channelParam,
                            isolatedActorId,
                            capabilities: caps,
                        });
                        if (!permitted) return;
                    }
                } else if (scheme === "plurnk" || scheme === "message" || scheme === "log") {
                    if (!hasParticipant) {
                        rejectInsufficientScope([
                            `acp:${workspaceId}`,
                            `session:${workspaceId}`,
                            `actor:${workspaceId}`,
                        ]);
                        return;
                    }
                    if (scheme === "log" && resolvedSession === null) {
                        writeHttpProblem(
                            res,
                            httpProblem(
                                "session-required",
                                400,
                                "Reading a log:/// entry requires query parameter 'session'.",
                                { target, scheme: "log", stage: "validation", retryable: false },
                            ),
                        );
                        return;
                    }
                    const verified = await verifyActorRoster();
                    if (!verified.ok) return;

                    let targetSession = resolvedSession;
                    if (targetSession === null) {
                        const attachmentMatch =
                            /^plurnk:\/\/\/messages\/([^/]+)\/\d+\/\d+\/\d+\/.+$/u.exec(strippedTarget);
                        const messageMatch = /^message:\/\/([^/?#]+)\//u.exec(strippedTarget);
                        const rawSessionName = attachmentMatch?.[1] ?? messageMatch?.[1];
                        if (rawSessionName !== undefined) {
                            try {
                                const decodedName = decodeURIComponent(rawSessionName).trim();
                                if (decodedName.length > 0) {
                                    targetSession = await this.#seam
                                        .readSession({ workspaceId, identity: { name: decodedName } })
                                        .catch(() => null);
                                }
                            } catch {
                                targetSession = null;
                            }
                        }
                    }

                    const isolatedActorId = computeIsolatedActorId(
                        caps,
                        wsTarget,
                        targetSession?.visibility,
                        verified.caller.principalId,
                    );
                    if (isolatedActorId === undefined) {
                        const derived = deriveWorkspaceSessionCapabilityScope(caps, wsTarget);
                        if (
                            !derived.allowed ||
                            (targetSession !== null &&
                                !isSessionCapabilitySubset(
                                    targetSession.capabilityScope ?? null,
                                    derived.scope,
                                ))
                        ) {
                            rejectInsufficientScope([`acp:${workspaceId}`]);
                            return;
                        }
                    } else {
                        const permitted = await assertIsolatedEntryAccess({
                            seam: this.#seam,
                            res,
                            resourceOrigin,
                            workspaceId,
                            wsTarget,
                            ...(targetSession !== null ? { sessionId: targetSession.id } : {}),
                            target,
                            channelParam,
                            isolatedActorId,
                            capabilities: caps,
                        });
                        if (!permitted) return;
                    }
                } else {
                    if (!hasSession) {
                        rejectInsufficientScope([`acp:${workspaceId}`, `session:${workspaceId}`]);
                        return;
                    }
                    const verified = await verifyActorRoster();
                    if (!verified.ok) return;
                    const isolatedActorId = computeIsolatedActorId(
                        caps,
                        wsTarget,
                        resolvedSession?.visibility,
                        verified.caller.principalId,
                    );
                    if (isolatedActorId !== undefined) {
                        const permitted = await assertIsolatedEntryAccess({
                            seam: this.#seam,
                            res,
                            resourceOrigin,
                            workspaceId,
                            wsTarget,
                            ...(resolvedSession !== null ? { sessionId: resolvedSession.id } : {}),
                            target,
                            channelParam,
                            isolatedActorId,
                            capabilities: caps,
                        });
                        if (!permitted) return;
                    }
                }
            } else if ((scheme === "session" || scheme === "log") && resolvedSession === null) {
                writeHttpProblem(
                    res,
                    httpProblem(
                        "session-required",
                        400,
                        `Reading a ${scheme}:// entry requires query parameter 'session'.`,
                        { target, scheme, stage: "validation", retryable: false },
                    ),
                );
                return;
            }

            this.#trackHttpRequest(res);
            const pathlessActor = extractPathlessAcpActorTarget(target);
            if (pathlessActor !== null) {
                const caller = resolveCallerIdentity(this.#seam, {
                    subject: admission.subject,
                    handle: admission.handle,
                    name: admission.name,
                    picture: admission.picture,
                    locale: admission.locale,
                    zoneinfo: admission.zoneinfo,
                    canDelegateActor: admission.canDelegateActor,
                    scopes: admission.scopes,
                    wsTarget,
                });
                await this.#servePathlessAcpActorHttp({
                    req,
                    res,
                    workspaceId,
                    actorId: pathlessActor.actorId,
                    fragment: pathlessActor.fragment,
                    channelParam,
                    forceDownload: url.searchParams.get("download") === "1",
                    method: method === "HEAD" ? "HEAD" : "GET",
                    isSteward: isWsFullAuth,
                    callerActorId: caller.principalId,
                });
                return;
            }
            await handleWorkspaceEntriesDownloadRoute({
                seam: this.#seam,
                req,
                res,
                workspaceId,
                ...(resolvedSession !== null ? { sessionId: resolvedSession.id } : {}),
                target,
                channelParam,
                forceDownload: url.searchParams.get("download") === "1",
                method: method === "HEAD" ? "HEAD" : "GET",
            });
            return;
        }

        // PUT / DELETE mutations: confined to workspace:///* and session://*
        if (scheme !== "workspace" && scheme !== "session") {
            writeHttpProblem(
                res,
                httpProblem(
                    "scheme-not-writable",
                    403,
                    `Scheme '${scheme}:' does not support ${method} on /acp/<workspace>/entries.`,
                    {
                        target,
                        scheme,
                        method,
                        stage: "authorization",
                        recovery: "Only workspace:///<path> and session://<name>/<path> entries are mutable.",
                        retryable: false,
                    },
                ),
            );
            return;
        }

        if (!isWsFullAuth) {
            if (!evaluated.ok) {
                rejectInsufficientScope([
                    scheme === "workspace" ? `entries:write:${workspaceId}` : `acp:${workspaceId}`,
                ]);
                return;
            }
            const caps = evaluated.capabilities;
            const hasEntriesWrite =
                effectiveWorkspaceEntryAccess(caps, wsTarget) === "write" ||
                (granted !== null &&
                    satisfiesCapabilityScope(caps, `entries:write:${workspaceId}`, granted));
            const hasSession = hasWorkspaceSessionAccess(caps, wsTarget);

            if (scheme === "workspace") {
                if (hasSession && !hasEntriesWrite) {
                    const derived = deriveWorkspaceSessionCapabilityScope(caps, wsTarget);
                    const allowedBySession =
                        derived.allowed &&
                        (resolvedSession !== null
                            ? isSessionCapabilitySubset(
                                  resolvedSession.capabilityScope ?? null,
                                  derived.scope,
                              ) && sessionAllowsEntries(resolvedSession.capabilityScope ?? null, "write")
                            : sessionAllowsEntries(derived.scope, "write"));
                    if (!allowedBySession) {
                        rejectInsufficientScope([`entries:write:${workspaceId}`]);
                        return;
                    }
                } else if (!hasEntriesWrite) {
                    rejectInsufficientScope([`entries:write:${workspaceId}`]);
                    return;
                }
            } else {
                if (!hasSession) {
                    rejectInsufficientScope([`acp:${workspaceId}`, `session:${workspaceId}`]);
                    return;
                }
            }
        }

        if (scheme === "session" && resolvedSession === null) {
            writeHttpProblem(
                res,
                httpProblem(
                    "session-required",
                    400,
                    `${method} on a session:// entry requires query parameter 'session'.`,
                    { target, scheme: "session", method, stage: "validation", retryable: false },
                ),
            );
            return;
        }
        if (scheme === "session" && !isWsFullAuth && resolvedSession !== null && evaluated.ok) {
            const verified = await verifyActorRoster();
            if (!verified.ok) return;
            const derived = deriveWorkspaceSessionCapabilityScope(evaluated.capabilities, wsTarget);
            if (
                !derived.allowed ||
                !isSessionCapabilitySubset(resolvedSession.capabilityScope ?? null, derived.scope) ||
                !(await assertTargetSessionWithinScope(resolvedSession))
            ) {
                rejectInsufficientScope([`acp:${workspaceId}`]);
                return;
            }
            const isolatedActorId = computeIsolatedActorId(
                evaluated.capabilities,
                wsTarget,
                resolvedSession.visibility,
                verified.caller.principalId,
            );
            if (isolatedActorId !== undefined) {
                writeHttpProblem(
                    res,
                    httpProblem(
                        "actor-not-authorized",
                        403,
                        `Actor '${isolatedActorId}' is not authorized to mutate session resource '${target}'.`,
                        { actor: isolatedActorId, target, stage: "authorization", retryable: false },
                    ),
                );
                return;
            }
        }

        this.#trackHttpRequest(res);
        const entryActor = admission.handle ?? admission.name ?? (admission.subject ?? undefined);
        await handleWorkspaceEntriesMutationRoute({
            seam: this.#seam,
            req,
            res,
            workspaceId,
            ...(resolvedSession !== null ? { sessionId: resolvedSession.id } : {}),
            target,
            channelParam,
            method: method === "DELETE" ? "DELETE" : "PUT",
            ...(entryActor !== undefined ? { actor: entryActor } : {}),
        });
    }
    async #resolveHttpWorkspaceTarget(workspaceId: number): Promise<WorkspaceScopeTarget> {
        try {
            const attached = await this.#seam.attachWorkspace({ workspaceId });
            return workspaceScopeTarget(attached.workspaceId, attached.workspaceName);
        } catch {
            const allWs = await this.#seam.listWorkspaces().catch(() => []);
            const found = allWs.find((w) => w.id === workspaceId);
            return workspaceScopeTarget(workspaceId, found?.name);
        }
    }

    async #authorizeHttpSessionRead(
        req: IncomingMessage,
        res: ServerResponse,
        targetWorkspaceId: number,
        targetSessionId: number,
        admission: AdmittedBearerIdentity,
        evaluated: ReturnType<typeof evaluatePrincipalCapabilities>,
        fullAuthority: boolean,
    ): Promise<
        | {
              readonly ok: true;
              readonly wsTarget: WorkspaceScopeTarget;
              readonly targetSession: Awaited<ReturnType<ApplicationPort["readSession"]>>;
              readonly isolatedActorId?: string;
          }
        | { readonly ok: false }
    > {
        const wsTarget = await this.#resolveHttpWorkspaceTarget(targetWorkspaceId);
        const targetSession = await this.#seam
            .readSession({
                workspaceId: targetWorkspaceId,
                identity: { id: targetSessionId },
            })
            .catch(() => null);

        if (!fullAuthority) {
            if (!evaluated.ok || !hasWorkspaceParticipantAccess(evaluated.capabilities, wsTarget)) {
                const refusal = createInsufficientScopeRefusal({
                    domain: "acp:http",
                    codePrefix: "acp/http",
                    resourceOrigin: this.#authResourceOrigin(req),
                    requiredScopes: [
                        `acp:${targetWorkspaceId}`,
                        `session:${targetWorkspaceId}`,
                        `actor:${targetWorkspaceId}`,
                    ],
                });
                if (refusal.challenge.length > 0) {
                    res.setHeader("www-authenticate", refusal.challenge);
                }
                writeHttpProblem(res, refusal.problem);
                return { ok: false };
            }
            const actorOnly = isWorkspaceActorOnlyPrincipal(evaluated.capabilities, wsTarget);
            if (!actorOnly) {
                const derived = deriveWorkspaceSessionCapabilityScope(evaluated.capabilities, wsTarget);
                if (
                    !derived.allowed ||
                    (targetSession !== null &&
                        !isSessionCapabilitySubset(targetSession.capabilityScope ?? null, derived.scope))
                ) {
                    const refusal = createInsufficientScopeRefusal({
                        domain: "acp:http",
                        codePrefix: "acp/http",
                        resourceOrigin: this.#authResourceOrigin(req),
                        requiredScopes: [`acp:${targetWorkspaceId}`],
                    });
                    if (refusal.challenge.length > 0) {
                        res.setHeader("www-authenticate", refusal.challenge);
                    }
                    writeHttpProblem(res, refusal.problem);
                    return { ok: false };
                }
            }
        }

        try {
            const caller = resolveCallerIdentity(this.#seam, {
                subject: admission.subject,
                handle: admission.handle,
                name: admission.name,
                picture: admission.picture,
                locale: admission.locale,
                zoneinfo: admission.zoneinfo,
                canDelegateActor: admission.canDelegateActor,
                scopes: admission.scopes,
            });
            const isWsFullAuth =
                fullAuthority ||
                (evaluated.ok && isWorkspaceFullAuthority(evaluated.capabilities, wsTarget));
            await this.#actors.assertActorRosterAdmitted({
                workspaceId: targetWorkspaceId,
                actorId: caller.principalId,
                isFullWorkspaceAuthority: isWsFullAuth,
                isDelegatedExteriorActor: caller.isDelegatedExteriorActor,
            });
            const isolatedActorId = evaluated.ok
                ? computeIsolatedActorId(
                      evaluated.capabilities,
                      wsTarget,
                      targetSession?.visibility,
                      caller.principalId,
                  )
                : undefined;
            return {
                ok: true,
                wsTarget,
                targetSession,
                ...(isolatedActorId !== undefined ? { isolatedActorId } : {}),
            };
        } catch (err) {
            const problem =
                Problems.fromError(err) ??
                (isRecord(err) && isRecord(err.data) && isRecord(err.data.problem)
                    ? // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- guarded ProblemDetails from RequestError.data
                      (err.data.problem as unknown as ProblemDetails)
                    : httpProblem("actor-not-authorized", 403, err instanceof Error ? err.message : "Forbidden."));
            writeHttpProblem(res, problem);
            return { ok: false };
        }
    }

    async #route(req: IncomingMessage, res: ServerResponse): Promise<void> {
        applyCorsHeaders(res, this.#opts.allowOrigin);
        if (req.method === "OPTIONS") {
            res.writeHead(204);
            res.end();
            return;
        }
        res.setHeader("cache-control", "no-store");
        if (this.#stopped) {
            writeHttpProblem(res, serviceStoppingProblem());
            return;
        }
        let url: URL;
        try {
            url = new URL(req.url ?? "/acp", "http://listener");
        } catch {
            writeHttpProblem(
                res,
                httpProblem("route-not-found", 404, "The requested HTTP route does not exist.", {
                    method: req.method ?? null,
                    path: req.url ?? null,
                    stage: "routing",
                    retryable: false,
                }),
            );
            return;
        }
        const browserOrigin = admitAcpBrowserOrigin(req, this.#opts.allowOrigin, this.#seam.httpAddress());
        if (!browserOrigin.ok) {
            writeHttpProblem(res, browserOrigin.problem);
            return;
        }
        const entryMatch = /^\/acp\/([1-9]\d*)\/([1-9]\d*)\/entry$/.exec(url.pathname);
        const isEntryRead = entryMatch !== null && (req.method === "GET" || req.method === "HEAD");
        const entriesMatch = /^\/acp\/([^/]+)\/entries$/u.exec(url.pathname);
        const isEntriesRead = entriesMatch !== null && (req.method === "GET" || req.method === "HEAD");
        if (
            entriesMatch !== null &&
            req.method !== "GET" &&
            req.method !== "HEAD" &&
            req.method !== "PUT" &&
            req.method !== "DELETE"
        ) {
            writeHttpProblem(
                res,
                httpProblem(
                    "method-not-allowed",
                    405,
                    "The /acp/<workspace>/entries endpoint supports GET, HEAD, PUT, DELETE, and OPTIONS.",
                    { method: req.method ?? null, stage: "routing", retryable: false },
                ),
                { allow: "GET, HEAD, PUT, DELETE, OPTIONS" },
            );
            return;
        }
        const scimMatch = /^\/acp\/([^/]+)\/scim\/v2\/Users(?:\/([^/]+))?$/u.exec(url.pathname);
        const isScimRead = scimMatch !== null && (req.method === "GET" || req.method === "HEAD");
        const filesMatch = /^\/acp\/([1-9]\d*)\/files$/.exec(url.pathname);
        const isFileDownload = filesMatch !== null && (req.method === "GET" || req.method === "HEAD");
        const isFileUpload = filesMatch !== null && req.method === "PUT";
        const admission = await admitRequest(
            this.#seam.credentials,
            req,
            isEntryRead || isFileDownload || isEntriesRead || isScimRead,
        );
        if (!admission.ok) {
            if (admission.challenge.length > 0) {
                res.setHeader("www-authenticate", admission.challenge);
            }
            writeHttpProblem(res, admission.problem);
            return;
        }

        const evaluated = evaluatePrincipalCapabilities(admission.scopes, {
            scopesSupported: this.#seam.credentials.face()?.scopesSupported,
        });
        const fullAuthority = evaluated.ok && (evaluated.capabilities.acp || evaluated.capabilities.fullAuthority);

        if (scimMatch !== null) {
            const resolvedWs = await this.#resolveWorkspaceSpecifier(
                req,
                res,
                scimMatch[1] ?? "",
                admission,
                evaluated,
                fullAuthority,
            );
            if (!resolvedWs.ok) return;
            this.#trackHttpRequest(res);
            await handleScimUsersRoute({
                seam: this.#seam,
                actorDirectory: this.#actors,
                req,
                res,
                url,
                workspaceId: resolvedWs.workspaceId,
                wsTarget: resolvedWs.wsTarget,
                rawActorSegment: scimMatch[2],
                admission,
                evaluated,
                fullAuthority,
                publicOrigin: this.#httpOrigin(req),
                authResourceOrigin: this.#authResourceOrigin(req),
            });
            return;
        }

        if (entriesMatch !== null) {
            await this.#handleEntriesHttpRoute(
                req,
                res,
                url,
                entriesMatch[1] ?? "",
                admission,
                evaluated,
                fullAuthority,
            );
            return;
        }

        if (isEntryRead && entryMatch !== null) {
            const targetWorkspaceId = Number(entryMatch[1]);
            const targetSessionId = Number(entryMatch[2]);
            const authz = await this.#authorizeHttpSessionRead(
                req,
                res,
                targetWorkspaceId,
                targetSessionId,
                admission,
                evaluated,
                fullAuthority,
            );
            if (!authz.ok) {
                return;
            }
            this.#trackHttpRequest(res);
            const rawEntryTarget = url.searchParams.get("target") ?? "";
            const pathlessEntryActor = extractPathlessAcpActorTarget(rawEntryTarget);
            if (pathlessEntryActor !== null) {
                const entryChannelParam = url.searchParams.get("channel");
                const entryOffsetParam = url.searchParams.get("offset");
                let validEntryQuery = true;
                for (const key of url.searchParams.keys()) {
                    if (
                        key !== "target" &&
                        key !== "channel" &&
                        key !== "offset" &&
                        key !== "download" &&
                        key !== "access_token" &&
                        key !== "assume_scope"
                    ) {
                        validEntryQuery = false;
                        break;
                    }
                }
                if (
                    validEntryQuery &&
                    (entryChannelParam === null || entryChannelParam.trim().length > 0) &&
                    (entryOffsetParam === null || /^\d+$/.test(entryOffsetParam))
                ) {
                    const isWsFullAuth =
                        fullAuthority ||
                        (evaluated.ok && isWorkspaceFullAuthority(evaluated.capabilities, authz.wsTarget));
                    const caller = resolveCallerIdentity(this.#seam, {
                        subject: admission.subject,
                        handle: admission.handle,
                        name: admission.name,
                        picture: admission.picture,
                        locale: admission.locale,
                        zoneinfo: admission.zoneinfo,
                        canDelegateActor: admission.canDelegateActor,
                        scopes: admission.scopes,
                        wsTarget: authz.wsTarget,
                    });
                    await this.#servePathlessAcpActorHttp({
                        req,
                        res,
                        workspaceId: targetWorkspaceId,
                        actorId: pathlessEntryActor.actorId,
                        fragment: pathlessEntryActor.fragment,
                        channelParam: entryChannelParam,
                        ...(entryOffsetParam !== null ? { offset: Number(entryOffsetParam) } : {}),
                        forceDownload: url.searchParams.get("download") === "1",
                        method: req.method === "HEAD" ? "HEAD" : "GET",
                        isSteward: isWsFullAuth,
                        callerActorId: caller.principalId,
                    });
                    return;
                }
            }
            await handleEntryRoute(
                this.#seam,
                res,
                targetWorkspaceId,
                targetSessionId,
                url,
                req.method === "HEAD" ? "HEAD" : "GET",
                authz.isolatedActorId !== undefined && evaluated.ok
                    ? {
                          isolatedActorId: authz.isolatedActorId,
                          capabilities: evaluated.capabilities,
                          wsTarget: authz.wsTarget,
                          resourceOrigin: this.#authResourceOrigin(req),
                      }
                    : undefined,
                req,
            );
            return;
        }

        if ((isFileDownload || isFileUpload) && filesMatch !== null) {
            const workspaceId = Number(filesMatch[1]);
            let isWsFullAuth = fullAuthority;
            if (!fullAuthority) {
                const granted = await this.#seam.listWorkspaces({ scopes: admission.scopes });
                const matchedWs = granted.find((w) => w.id === workspaceId);
                if (matchedWs === undefined) {
                    writeHttpProblem(
                        res,
                        Problems.create(
                            "core",
                            "workspace-not-found",
                            404,
                            `Workspace ${workspaceId} does not exist.`,
                            { code: "core/workspace-not-found" },
                        ),
                    );
                    return;
                }
                isWsFullAuth =
                    evaluated.ok &&
                    isWorkspaceFullAuthority(
                        evaluated.capabilities,
                        workspaceScopeTarget(matchedWs.id, matchedWs.name),
                    );
                const requiredFileScope = isFileUpload ? `files:write:${workspaceId}` : `files:read:${workspaceId}`;
                if (!evaluated.ok || !satisfiesCapabilityScope(evaluated.capabilities, requiredFileScope, granted)) {
                    if (
                        isFileDownload &&
                        (!evaluated.ok ||
                            !hasWorkspaceSessionAccess(
                                evaluated.capabilities,
                                workspaceScopeTarget(matchedWs.id, matchedWs.name),
                            ))
                    ) {
                        writeHttpProblem(
                            res,
                            Problems.create(
                                "core",
                                "workspace-not-found",
                                404,
                                `Workspace ${workspaceId} does not exist.`,
                                { code: "core/workspace-not-found" },
                            ),
                        );
                        return;
                    }
                    const refusal = createInsufficientScopeRefusal({
                        domain: "acp:http",
                        codePrefix: "acp/http",
                        resourceOrigin: this.#authResourceOrigin(req),
                        requiredScopes: [requiredFileScope],
                    });
                    if (refusal.challenge.length > 0) {
                        res.setHeader("www-authenticate", refusal.challenge);
                    }
                    writeHttpProblem(res, refusal.problem);
                    return;
                }
            }
            this.#trackHttpRequest(res);
            if (isFileDownload) {
                await handleWorkspaceFileDownloadRoute(
                    this.#seam,
                    req,
                    res,
                    workspaceId,
                    url,
                    req.method === "HEAD" ? "HEAD" : "GET",
                );
            } else {
                const fileActor = admission.handle ?? admission.name;
                await handleWorkspaceFileUploadRoute(
                    this.#seam,
                    req,
                    res,
                    workspaceId,
                    url,
                    fileActor,
                    isWsFullAuth,
                    this.#authResourceOrigin(req),
                );
            }
            return;
        }

        const messagesMatch = /^\/acp\/([^/]+)\/([^/]+)\/messages$/u.exec(url.pathname);
        if (messagesMatch !== null && req.method === "GET") {
            let rawWs = "";
            let rawSess = "";
            try {
                rawWs = decodeURIComponent(messagesMatch[1] ?? "").trim();
                rawSess = decodeURIComponent(messagesMatch[2] ?? "").trim();
            } catch {
                writeHttpProblem(
                    res,
                    httpProblem("route-not-found", 404, "The requested HTTP route does not exist.", {
                        method: req.method ?? null,
                        path: req.url ?? null,
                        stage: "routing",
                        retryable: false,
                    }),
                );
                return;
            }
            if (rawWs.length === 0 || rawSess.length === 0) {
                writeHttpProblem(
                    res,
                    httpProblem("route-not-found", 404, "The requested HTTP route does not exist.", {
                        method: req.method ?? null,
                        path: req.url ?? null,
                        stage: "routing",
                        retryable: false,
                    }),
                );
                return;
            }
            let targetWorkspaceId: number;
            if (/^[1-9]\d*$/u.test(rawWs) && isSafeInteger(Number(rawWs))) {
                targetWorkspaceId = Number(rawWs);
            } else {
                const allWs = await this.#seam.listWorkspaces().catch(() => []);
                const foundWs = allWs.find((w) => w.name === rawWs);
                if (foundWs === undefined) {
                    writeHttpProblem(
                        res,
                        Problems.create(
                            "core",
                            "workspace-not-found",
                            404,
                            `Workspace ${JSON.stringify(rawWs)} does not exist.`,
                            { code: "core/workspace-not-found" },
                        ),
                    );
                    return;
                }
                targetWorkspaceId = foundWs.id;
            }
            let targetSessionId: number | null = null;
            const numericSession = /^[1-9]\d*$/u.test(rawSess) && isSafeInteger(Number(rawSess));
            if (numericSession) {
                targetSessionId = Number(rawSess);
            } else {
                const byName = await this.#seam
                    .readSession({ workspaceId: targetWorkspaceId, identity: { name: rawSess } })
                    .catch(() => null);
                if (byName !== null) {
                    targetSessionId = byName.id;
                } else {
                    const ref = await this.#seam
                        .readSessionReference({ namespace: "acp", reference: rawSess })
                        .catch(() => null);
                    if (ref !== null && ref.workspaceId === targetWorkspaceId) {
                        targetSessionId = ref.sessionId;
                    }
                }
            }
            const authz = await this.#authorizeHttpSessionRead(
                req,
                res,
                targetWorkspaceId,
                targetSessionId ?? 0,
                admission,
                evaluated,
                fullAuthority,
            );
            if (!authz.ok) {
                return;
            }
            if (
                targetSessionId === null ||
                authz.targetSession === null ||
                authz.targetSession.origin !== "model"
            ) {
                writeHttpProblem(
                    res,
                    httpProblem(
                        "session-not-found",
                        404,
                        `Session '${rawSess}' does not exist in workspace ${targetWorkspaceId}.`,
                        { workspaceId: targetWorkspaceId, session: rawSess, stage: "routing", retryable: false },
                    ),
                );
                return;
            }
            this.#trackHttpRequest(res);
            await handleMessagesRoute(
                this.#seam,
                this.#opts,
                this.#httpOrigin(req),
                res,
                targetWorkspaceId,
                targetSessionId,
                authz.targetSession.name,
                url,
                authz.isolatedActorId,
            );
            return;
        }

        if (
            url.pathname === "/acp" &&
            (req.method === "POST" ||
                req.method === "DELETE" ||
                (req.method === "GET" &&
                    (req.headers["acp-connection-id"] !== undefined ||
                        req.headers.accept?.toLowerCase().includes("text/event-stream") === true)))
        ) {
            const parsedPassive = parsePassiveQuery(url);
            if (!parsedPassive.ok) {
                writeHttpProblem(res, parsedPassive.problem);
                return;
            }
            const origFlushHeaders = res.flushHeaders.bind(res);
            let initialCommentSent = false;
            res.flushHeaders = (): void => {
                if (!res.headersSent) {
                    res.setHeader("cache-control", "no-store");
                }
                const isEventStream =
                    req.method === "GET" &&
                    res.statusCode === 200 &&
                    String(res.getHeader("content-type") ?? "")
                        .toLowerCase()
                        .includes("text/event-stream");
                if (!initialCommentSent && isEventStream && !res.headersSent) {
                    res.setHeader("X-Accel-Buffering", "no");
                }
                origFlushHeaders();
                if (
                    !initialCommentSent &&
                    isEventStream &&
                    !res.writableEnded &&
                    !res.destroyed
                ) {
                    initialCommentSent = true;
                    res.write(": heartbeat\n\n");
                }
            };
            const isGetStream = req.method === "GET";
            if (isGetStream) {
                this.#sseResponses.add(res);
                if (parsedPassive.passive) {
                    this.#passiveSseResponses.add(res);
                }
                attachSseKeepAlive(req, res, {
                    heartbeatMs: this.#opts.heartbeatMs,
                    ...(admission.expiresAt !== undefined ? { expiresAt: admission.expiresAt } : {}),
                    requireEventStreamHeader: true,
                    onClose: () => {
                        this.#sseResponses.delete(res);
                    },
                });
            } else {
                this.#trackHttpRequest(res);
            }
            const reqTraceContext = extractW3cTraceContext(req.headers);
            this.#requestContext.run(
                {
                    ...projectAdmissionSubject(admission),
                    ...(admission.picture !== undefined ? { picture: admission.picture } : {}),
                    ...(admission.locale !== undefined ? { locale: admission.locale } : {}),
                    ...(admission.zoneinfo !== undefined ? { zoneinfo: admission.zoneinfo } : {}),
                    canDelegateActor: admission.canDelegateActor === true,
                    ...(admission.identityAssertion !== undefined ? { identityAssertion: admission.identityAssertion } : {}),
                    ...(admission.expiresAt !== undefined ? { expiresAt: admission.expiresAt } : {}),
                    ...(reqTraceContext !== undefined ? { traceContext: reqTraceContext } : {}),
                    origin: this.#httpOrigin(req),
                    passive: parsedPassive.passive,
                    trackHttpRequest: !isGetStream,
                },
                () => {
                    this.#nodeHttpHandler(req, res);
                },
            );
            return;
        }

        writeHttpProblem(
            res,
            httpProblem("route-not-found", 404, "The requested HTTP route does not exist.", {
                method: req.method ?? null,
                path: req.url ?? null,
                stage: "routing",
                retryable: false,
            }),
        );
    }

    async #handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
        if (this.#stopped) {
            writeSocketProblem(socket, serviceStoppingProblem());
            return;
        }
        let url: URL;
        try {
            url = new URL(req.url ?? "/acp", "http://listener");
        } catch {
            writeSocketProblem(
                socket,
                httpProblem("route-not-found", 404, "The requested ACP route does not exist.", {
                    stage: "routing",
                    retryable: false,
                }),
            );
            return;
        }
        const liveFilesMatch = /^\/acp\/([1-9]\d*)\/files\/live$/.exec(url.pathname);
        if (url.pathname !== "/acp" && liveFilesMatch === null) {
            writeSocketProblem(
                socket,
                httpProblem("route-not-found", 404, "The requested ACP route does not exist.", {
                    stage: "routing",
                    retryable: false,
                }),
            );
            return;
        }
        const browserOrigin = admitAcpBrowserOrigin(req, this.#opts.allowOrigin, this.#seam.httpAddress());
        if (!browserOrigin.ok) {
            writeSocketProblem(socket, browserOrigin.problem);
            return;
        }
        const admission = await admitRequest(this.#seam.credentials, req, true);
        if (!admission.ok) {
            writeSocketProblem(
                socket,
                admission.problem,
                admission.challenge.length > 0 ? { "WWW-Authenticate": admission.challenge } : {},
            );
            return;
        }
        if (liveFilesMatch !== null) {
            await this.#handleLiveFileUpgrade(req, socket, head, url, Number(liveFilesMatch[1]), admission);
            return;
        }
        const parsedPassive = parsePassiveQuery(url);
        if (!parsedPassive.ok) {
            writeSocketProblem(socket, parsedPassive.problem);
            return;
        }
        let closeWs: ((code?: number, reason?: string) => void) | undefined;
        const wsOrigin = this.#httpOrigin(req);
        const wsTraceContext = extractW3cTraceContext(req.headers);
        const app = createConnectionAgent(this.#agentContext(wsOrigin), {
            ...projectAdmissionSubject(admission),
            ...(admission.picture !== undefined ? { picture: admission.picture } : {}),
            ...(admission.locale !== undefined ? { locale: admission.locale } : {}),
            ...(admission.zoneinfo !== undefined ? { zoneinfo: admission.zoneinfo } : {}),
            canDelegateActor: admission.canDelegateActor === true,
            ...(admission.identityAssertion !== undefined ? { identityAssertion: admission.identityAssertion } : {}),
            ...(wsTraceContext !== undefined ? { traceContext: wsTraceContext } : {}),
            ...(admission.expiresAt !== undefined ? { expiresAt: admission.expiresAt } : {}),
            closeTransport: (code, reason) => closeWs?.(code, reason),
            ...(parsedPassive.passive
                ? {
                      onRpcRequest: async <T>(method: string, params: unknown, run: () => Promise<T>): Promise<T> => {
                          const quiescent = isPassiveQuiescentRpc(method, params);
                          if (!quiescent) {
                              this.#seam.noteActivity?.();
                          }
                          this.#activePassiveRpcRequests += 1;
                          try {
                              return await this.#requestContext.run(
                                  {
                                      ...projectAdmissionSubject(admission),
                                      ...(admission.picture !== undefined ? { picture: admission.picture } : {}),
                                      ...(admission.locale !== undefined ? { locale: admission.locale } : {}),
                                      ...(admission.zoneinfo !== undefined ? { zoneinfo: admission.zoneinfo } : {}),
                                      canDelegateActor: admission.canDelegateActor === true,
                                      ...(admission.identityAssertion !== undefined
                                          ? { identityAssertion: admission.identityAssertion }
                                          : {}),
                                      ...(admission.expiresAt !== undefined ? { expiresAt: admission.expiresAt } : {}),
                                      ...(wsTraceContext !== undefined ? { traceContext: wsTraceContext } : {}),
                                      origin: wsOrigin,
                                      passive: true,
                                      trackPassiveRpc: true,
                                  },
                                  run,
                              );
                          } finally {
                              this.#activePassiveRpcRequests -= 1;
                              if (!quiescent) {
                                  this.#seam.noteActivity?.();
                              }
                          }
                      },
                  }
                : {}),
        });
        const upgrade = this.#acpServer.prepareWebSocketUpgrade({ agent: app });
        let hasAccepted = false;
        const onHeaders = (headers: string[], request: IncomingMessage): void => {
            if (request !== req) return;
            headers.push(`${HEADER_CONNECTION_ID}: ${upgrade.connectionId}`);
        };
        const cleanup = (): void => {
            this.#wss.off("headers", onHeaders);
            socket.off("close", onUpgradeFailed);
            socket.off("error", onUpgradeFailed);
        };
        const onUpgradeFailed = (): void => {
            if (hasAccepted) return;
            cleanup();
            upgrade.reject();
        };
        try {
            this.#wss.on("headers", onHeaders);
            socket.once("close", onUpgradeFailed);
            socket.once("error", onUpgradeFailed);
            this.#wss.handleUpgrade(req, socket, head, (ws) => {
                hasAccepted = true;
                cleanup();
                if (parsedPassive.passive) {
                    this.#passiveSockets.add(ws);
                }
                closeWs = (code = 1008, reason = "Connection closed") => {
                    try {
                        ws.close(code, reason);
                    } catch {
                        ws.terminate();
                    }
                };
                const stopExpiry = scheduleBearerExpiry(admission.expiresAt, () => {
                    closeWs?.(1008, "token_expired");
                });
                ws.once("close", stopExpiry);
                ws.once("error", stopExpiry);
                upgrade.accept(ws);
            });
        } catch {
            cleanup();
            upgrade.reject();
            writeSocketProblem(
                socket,
                httpProblem("request-failed", 500, "Failed to upgrade ACP WebSocket connection.", {
                    stage: "upgrade",
                    retryable: false,
                }),
            );
        }
    }

    async #handleLiveFileUpgrade(
        req: IncomingMessage,
        socket: Duplex,
        head: Buffer,
        url: URL,
        workspaceId: number,
        admission: {
            readonly subject: string | null;
            readonly handle?: string;
            readonly name?: string;
            readonly scopes?: readonly string[];
            readonly expiresAt?: number;
        },
    ): Promise<void> {
        if (typeof this.#seam.openWorkspaceFileLiveSession !== "function") {
            writeSocketProblem(
                socket,
                httpProblem("route-not-found", 404, "Live collaborative workspace files are not supported by this daemon.", {
                    stage: "routing",
                    retryable: false,
                }),
            );
            return;
        }
        for (const key of url.searchParams.keys()) {
            if (key !== "path" && key !== "access_token" && key !== "assume_scope") {
                writeSocketProblem(
                    socket,
                    httpProblem("files-query-invalid", 400, `Unsupported query parameter '${key}'.`, {
                        stage: "validation",
                        retryable: false,
                    }),
                );
                return;
            }
        }
        const filePath = url.searchParams.get("path");
        if (!filePath || filePath.trim().length === 0) {
            writeSocketProblem(
                socket,
                httpProblem("files-path-required", 400, "Query parameter 'path' is required.", {
                    stage: "validation",
                    retryable: false,
                }),
            );
            return;
        }

        const authActive = this.#seam.credentials.face() !== null;
        const evaluated = evaluatePrincipalCapabilities(admission.scopes, {
            scopesSupported: this.#seam.credentials.face()?.scopesSupported,
        });
        const fullAuthority = evaluated.ok && (evaluated.capabilities.acp || evaluated.capabilities.fullAuthority);
        let isWsFullAuth = fullAuthority;
        if (!fullAuthority) {
            const granted = await this.#seam.listWorkspaces({ scopes: admission.scopes });
            const matchedWs = granted.find((w) => w.id === workspaceId);
            if (matchedWs === undefined) {
                writeSocketProblem(
                    socket,
                    Problems.create(
                        "core",
                        "workspace-not-found",
                        404,
                        `Workspace ${workspaceId} does not exist.`,
                        { code: "core/workspace-not-found" },
                    ),
                );
                return;
            }
            isWsFullAuth =
                evaluated.ok &&
                isWorkspaceFullAuthority(
                    evaluated.capabilities,
                    workspaceScopeTarget(matchedWs.id, matchedWs.name),
                );
            const requiredScope = `files:write:${workspaceId}`;
            if (!evaluated.ok || !satisfiesCapabilityScope(evaluated.capabilities, requiredScope, granted)) {
                const refusal = createInsufficientScopeRefusal({
                    domain: "acp:http",
                    codePrefix: "acp/http",
                    resourceOrigin: this.#authResourceOrigin(req),
                    requiredScopes: [requiredScope],
                });
                writeSocketProblem(
                    socket,
                    refusal.problem,
                    refusal.challenge.length > 0 ? { "WWW-Authenticate": refusal.challenge } : {},
                );
                return;
            }
        }

        let liveWs: WebSocket | null = null;
        const queuedFrames: Array<
            | { readonly kind: "binary"; readonly frame: Uint8Array }
            | { readonly kind: "text"; readonly frame: string }
        > = [];
        let pendingClose: { readonly code: number; readonly reason: string } | null = null;

        let liveSession: WorkspaceFileLiveSession;
        try {
            const actor = admission.handle ?? admission.name;
            liveSession = await this.#seam.openWorkspaceFileLiveSession({
                workspaceId,
                path: filePath,
                ...(actor !== undefined ? { actor } : {}),
                authenticated: authActive,
                isFullWorkspaceAuthority: isWsFullAuth,
                peer: {
                    sendBinary: (frame: Uint8Array) => {
                        if (liveWs === null) {
                            queuedFrames.push({ kind: "binary", frame });
                            return;
                        }
                        if (liveWs.readyState === liveWs.OPEN) {
                            liveWs.send(frame, { binary: true });
                        }
                    },
                    sendText: (frame: string) => {
                        if (liveWs === null) {
                            queuedFrames.push({ kind: "text", frame });
                            return;
                        }
                        if (liveWs.readyState === liveWs.OPEN) {
                            liveWs.send(frame, { binary: false });
                        }
                    },
                    close: (code: number, reason: string) => {
                        if (liveWs === null) {
                            pendingClose = { code, reason };
                            return;
                        }
                        try {
                            liveWs.close(code, reason);
                        } catch {
                            liveWs.terminate();
                        }
                    },
                },
            });
        } catch (cause) {
            const problem = Problems.fromError(cause) ?? httpProblem(
                "request-failed",
                500,
                "Failed to open live collaborative file room.",
                { stage: "upgrade", retryable: false },
            );
            if (problem.status === 403 && problem.type.endsWith("/insufficient-scope")) {
                const reqScope = typeof problem.requiredScope === "string" ? problem.requiredScope : `acp:${workspaceId}`;
                const refusal = createInsufficientScopeRefusal({
                    domain: "acp:http",
                    codePrefix: "acp/http",
                    resourceOrigin: this.#authResourceOrigin(req),
                    requiredScopes: [reqScope],
                    detail: problem.detail,
                });
                writeSocketProblem(
                    socket,
                    problem,
                    refusal.challenge.length > 0 ? { "WWW-Authenticate": refusal.challenge } : {},
                );
                return;
            }
            writeSocketProblem(socket, problem);
            return;
        }

        let hasAccepted = false;
        const onUpgradeFailed = (): void => {
            if (hasAccepted) return;
            socket.off("close", onUpgradeFailed);
            socket.off("error", onUpgradeFailed);
            void liveSession.close();
        };
        try {
            socket.once("close", onUpgradeFailed);
            socket.once("error", onUpgradeFailed);
            this.#wss.handleUpgrade(req, socket, head, (ws) => {
                hasAccepted = true;
                socket.off("close", onUpgradeFailed);
                socket.off("error", onUpgradeFailed);
                this.#passiveSockets.add(ws);
                liveWs = ws;
                for (const item of queuedFrames) {
                    if (ws.readyState !== ws.OPEN) break;
                    ws.send(item.frame, { binary: item.kind === "binary" });
                }
                queuedFrames.length = 0;
                if (pendingClose !== null) {
                    try {
                        ws.close(pendingClose.code, pendingClose.reason);
                    } catch {
                        ws.terminate();
                    }
                    void liveSession.close();
                    return;
                }
                ws.on("message", (rawData, isBinary) => {
                    if (admission.expiresAt !== undefined && Date.now() >= admission.expiresAt) {
                        try {
                            ws.close(1008, "token_expired");
                        } catch {
                            ws.terminate();
                        }
                        return;
                    }
                    if (isBinary) {
                        const bytes = rawData instanceof ArrayBuffer
                            ? new Uint8Array(rawData)
                            : Array.isArray(rawData)
                                ? new Uint8Array(Buffer.concat(rawData))
                                : new Uint8Array(rawData.buffer, rawData.byteOffset, rawData.byteLength);
                        liveSession.receiveBinary(bytes);
                    } else {
                        const text = Array.isArray(rawData)
                            ? Buffer.concat(rawData).toString("utf8")
                            : rawData instanceof ArrayBuffer
                                ? Buffer.from(rawData).toString("utf8")
                                : rawData.toString("utf8");
                        liveSession.receiveText(text);
                    }
                });
                let closed = false;
                let stopExpiry = (): void => {};
                const detach = (): void => {
                    if (closed) return;
                    closed = true;
                    stopExpiry();
                    void liveSession.close();
                };
                stopExpiry = scheduleBearerExpiry(admission.expiresAt, () => {
                    try {
                        ws.close(1008, "token_expired");
                    } catch {
                        ws.terminate();
                    }
                });
                ws.once("close", detach);
                ws.once("error", detach);
            });
        } catch {
            socket.off("close", onUpgradeFailed);
            socket.off("error", onUpgradeFailed);
            await liveSession.close();
            writeSocketProblem(
                socket,
                httpProblem("request-failed", 500, "Failed to upgrade live file WebSocket connection.", {
                    stage: "upgrade",
                    retryable: false,
                }),
            );
        }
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
