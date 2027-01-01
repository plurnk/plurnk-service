// {§mcp-http-server} — Streamable HTTP MCP server mounted at `/mcp[/<workspace>[/<session>]]`
// on the daemon's shared HTTP listener ({§http-host}, {§module-contract}).

import { AsyncLocalStorage } from "node:async_hooks";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createRequire } from "node:module";
import type {
    McpHttpHandler,
    McpServer,
    RegisteredTool,
} from "@modelcontextprotocol/server";
import { Problems, admitBrowserOrigin, isRecord, parseHttpRequestTarget, projectAdmissionSubject, resolvePublicOrigin } from "@plurnk/plurnk-contracts";
import { InFlightTracker, writeHttpProblem, type ApplicationPort } from "@plurnk/plurnk-contracts/port";
import type { DaemonModule, ModuleQuiescence } from "@plurnk/plurnk-modules";
import {
    allowOrigin as readAllowOrigin,
    eventsBufferSize,
    eventsHeartbeatMs,
    eventsMaxSubscriptions,
    eventsWebhookTtlMs,
    retryPacing,
} from "./config.ts";
import { MCP_ERROR_HEADER_MISMATCH } from "./protocol.ts";
import { validateMcpRoutingHeaders } from "./protocolHeaders.ts";
import type { EventsCoordinator, WebhookFetchFn } from "./server/EventsSurface.ts";
import {
    MCP_SERVER_SUBSCRIBED_EVENTS,
    RouteScopedEventBus,
    upgradeMaterializedTarget,
    workspaceMutationUrisOf,
    type McpCallerClaims,
    type McpRequestContext,
    type McpRouteTarget,
    type PublishScope,
} from "./server/EventBus.ts";
import {
    admitRequest,
    applyCorsHeaders,
    applyDiscoveryCorsHeaders,
    evaluateMcpBearerCapabilities,
    insufficientMcpScopeRefusal,
    isInitializePayload,
    mcpHttpProblem,
    parseRouteSegments,
    readRequestBody,
    serveHttpExchange,
    serviceStoppingProblem,
    writeJsonRpcHttpError,
    type ActiveHttpExchange,
} from "./server/HttpExchange.ts";
import type { LegacyMcpSession } from "./server/ResourceSurface.ts";
import { resolveMcpRouteTarget } from "./server/RouteTarget.ts";
import { resolveMcpServerIdentity } from "./server/ServerIdentity.ts";
import type * as ServerRuntimeModule from "./server/ServerRuntime.ts";
import type { CatalogSkillCache } from "./server/SkillCatalog.ts";
import type { CatalogToolCache } from "./server/ToolCatalog.ts";
import { DelegationCoordinator, executeMcpSend } from "./server/ToolDispatch.ts";
import {
    AI_CATALOG_MEDIA_TYPE,
    AI_CATALOG_WELL_KNOWN_PATH,
    MCP_SERVER_CARD_MEDIA_TYPE,
    PRIVATE_DISCOVERY_CACHE_CONTROL,
    PUBLIC_DISCOVERY_CACHE_CONTROL,
    buildPlurnkAiCatalog,
    buildPlurnkServerCard,
    computeEntityTag,
    isValidMetaKey,
    matchesIfNoneMatch,
    type ServerCardExtensionsInfo,
} from "./serverCard.ts";

interface LoadedServerRuntime {
    readonly module: typeof ServerRuntimeModule;
    readonly mcpHandler: McpHttpHandler;
    readonly catalogTools: CatalogToolCache;
    readonly catalogSkills: CatalogSkillCache;
    readonly events: EventsCoordinator;
}

export interface McpServerModuleOptions {
    readonly allowOrigin?: string;
    readonly env?: NodeJS.ProcessEnv;
    readonly extensionsInfo?: ServerCardExtensionsInfo;
    readonly webhookFetch?: WebhookFetchFn;
    readonly webhookMinTtlMs?: number;
    readonly webhookRotationGraceMs?: number;
    readonly webhookRetryBaseMs?: number;
}

type ServerCardPathMatch =
    | { readonly matched: false }
    | { readonly matched: true; readonly ok: false; readonly problem: ReturnType<typeof mcpHttpProblem> }
    | {
          readonly matched: true;
          readonly ok: true;
          readonly workspaceSegment?: string;
          readonly sessionSegment?: string;
      };

const EVENT_ROUTED_METHODS: ReadonlySet<string> = new Set([
    "events/poll",
    "events/stream",
    "events/subscribe",
    "events/unsubscribe",
]);

const routeTargetsMatch = (a: McpRouteTarget, b: McpRouteTarget): boolean => {
    const sameWorkspace =
        a.workspaceId !== null && b.workspaceId !== null
            ? a.workspaceId === b.workspaceId
            : a.workspaceName === b.workspaceName;
    if (!sameWorkspace || a.isPinnedSession !== b.isPinnedSession) {
        return false;
    }
    if (!a.isPinnedSession) {
        return true;
    }
    if (a.sessionId !== null && b.sessionId !== null) {
        return a.sessionId === b.sessionId;
    }
    return a.pinnedSessionName !== undefined && a.pinnedSessionName === b.pinnedSessionName;
};

export default class McpServerModule implements DaemonModule<never> {
    readonly mounts: readonly string[] = Object.freeze(["/mcp", AI_CATALOG_WELL_KNOWN_PATH]);
    readonly #allowOrigin: string;
    readonly #env: NodeJS.ProcessEnv | undefined;
    readonly #extensionsInfo: ServerCardExtensionsInfo | undefined;
    readonly #webhookFetch: WebhookFetchFn | undefined;
    readonly #webhookMinTtlMs: number | undefined;
    readonly #webhookRotationGraceMs: number | undefined;
    readonly #webhookRetryBaseMs: number | undefined;
    #seam!: ApplicationPort;
    #runtime: LoadedServerRuntime | null = null;
    #runtimePromise: Promise<LoadedServerRuntime> | null = null;
    #packageVersion: string | null = null;
    readonly #requestContext = new AsyncLocalStorage<McpRequestContext>();
    readonly #eventBus = new RouteScopedEventBus(this.#requestContext);
    readonly #legacySessions = new Map<string, LegacyMcpSession>();
    readonly #inFlight = new InFlightTracker();
    readonly #activeExchanges = new Set<ActiveHttpExchange>();
    readonly #delegations = new DelegationCoordinator();
    #offEvents: (() => void) | null = null;
    #offRuntimeStream: (() => void) | null = null;
    #activated = false;
    #stopped = false;

    private constructor(opts: McpServerModuleOptions) {
        if (opts.extensionsInfo !== undefined) {
            for (const [key, val] of Object.entries(opts.extensionsInfo)) {
                if (!isValidMetaKey(key, true) || !isRecord(val)) {
                    throw new TypeError(`Invalid McpServerModule extensionsInfo entry '${key}'.`);
                }
            }
        }
        this.#env = opts.env;
        this.#extensionsInfo = opts.extensionsInfo;
        this.#webhookFetch = opts.webhookFetch;
        this.#webhookMinTtlMs = opts.webhookMinTtlMs;
        this.#webhookRotationGraceMs = opts.webhookRotationGraceMs;
        this.#webhookRetryBaseMs = opts.webhookRetryBaseMs;
        this.#allowOrigin =
            opts.allowOrigin === undefined ? readAllowOrigin(opts.env ?? process.env) : opts.allowOrigin;
    }

    static create(opts: McpServerModuleOptions = {}): McpServerModule {
        return new McpServerModule(opts);
    }

    #pollIntervalMs(): number {
        return retryPacing(this.#env ?? process.env).floorMs;
    }

    // Load `@modelcontextprotocol/server`, resource surface, and tool catalog lazily
    // on the first `/mcp` HTTP request so idle daemons retain zero MCP server SDK heap (#1578).
    #ensureRuntime(): Promise<LoadedServerRuntime> {
        if (this.#runtime !== null) return Promise.resolve(this.#runtime);
        if (this.#runtimePromise === null) {
            const pending = import("./server/ServerRuntime.ts")
                .then((mod): LoadedServerRuntime => {
                    const env = this.#env ?? process.env;
                    const catalogTools = new mod.CatalogToolCache();
                    const catalogSkills = new mod.CatalogSkillCache();
                    const events = new mod.EventsCoordinator({
                        bufferSize: eventsBufferSize(env),
                        heartbeatMs: eventsHeartbeatMs(env),
                        maxSubscriptions: eventsMaxSubscriptions(env),
                        webhookTtlMs: eventsWebhookTtlMs(env),
                        ...(this.#webhookFetch !== undefined ? { webhookFetch: this.#webhookFetch } : {}),
                        ...(this.#webhookMinTtlMs !== undefined ? { webhookMinTtlMs: this.#webhookMinTtlMs } : {}),
                        ...(this.#webhookRotationGraceMs !== undefined ? { webhookRotationGraceMs: this.#webhookRotationGraceMs } : {}),
                        ...(this.#webhookRetryBaseMs !== undefined ? { webhookRetryBaseMs: this.#webhookRetryBaseMs } : {}),
                    });
                    const mcpHandler = mod.createMcpHandler((ctx) => this.#buildServer(ctx.era), {
                        bus: this.#eventBus,
                    });
                    const loaded: LoadedServerRuntime = { module: mod, mcpHandler, catalogTools, catalogSkills, events };
                    this.#runtime = loaded;
                    return loaded;
                })
                .catch((error: unknown) => {
                    if (this.#runtimePromise === pending) this.#runtimePromise = null;
                    throw error;
                });
            this.#runtimePromise = pending;
        }
        return this.#runtimePromise;
    }

    start(seam: ApplicationPort): void {
        if (this.#stopped) throw new Error("plurnk-mcp: stopped server module cannot be activated");
        if (this.#activated) throw new Error("plurnk-mcp: server module already activated");
        this.#seam = seam;
        this.#offEvents = seam.subscribeToEvents(
            (workspaceId, method, params) => {
                this.#handleDaemonEvent(workspaceId, method, params);
            },
            { events: MCP_SERVER_SUBSCRIBED_EVENTS },
        );
        this.#offRuntimeStream =
            seam.subscribeToRuntimeStream?.((workspaceId, method, params) => {
                if (method === "log/entry" || method === "loop/packet") {
                    this.#handleDaemonEvent(workspaceId, method, params);
                }
            }) ?? null;
        seam.registerHttpRoute("/mcp", (req, res) => this.#inFlight.track(this.#route(req, res)));
        seam.registerHttpRoute(AI_CATALOG_WELL_KNOWN_PATH, (req, res) =>
            this.#inFlight.track(this.#routeAiCatalog(req, res)),
        );
        this.#activated = true;
    }

    // {§mcp-http-server} — active `/mcp` HTTP requests and open SSE subscription streams.
    quiescence(): ModuleQuiescence {
        const connected = this.#activeExchanges.size > 0 || this.#inFlight.size > 0;
        return { blockers: connected ? ["mcp:connected"] : [] };
    }

    stop(): void {
        this.#stopped = true;
        this.#runtime?.catalogTools.clear();
        this.#runtime?.catalogSkills.clear();
    }

    async close(): Promise<void> {
        this.stop();
        if (!this.#activated) return;
        this.#activated = false;
        this.#offEvents?.();
        this.#offEvents = null;
        this.#offRuntimeStream?.();
        this.#offRuntimeStream = null;
        this.#delegations.abortAll();
        const runtime =
            this.#runtime ??
            (this.#runtimePromise === null ? null : await this.#runtimePromise.catch(() => null));
        this.#runtime = null;
        this.#runtimePromise = null;
        runtime?.catalogTools.clear();
        runtime?.catalogSkills.clear();
        runtime?.events.close();
        const closingSessions = [...this.#legacySessions.values()];
        this.#legacySessions.clear();
        await Promise.allSettled(closingSessions.map((session) => session.close()));
        if (runtime !== null) {
            await runtime.mcpHandler.close();
            await new Promise<void>((resolve) => setImmediate(resolve));
        }
        for (const exchange of [...this.#activeExchanges]) {
            exchange.controller.abort(new Error("Service shutting down"));
            if (!exchange.res.writableEnded && !exchange.res.destroyed) {
                exchange.res.end();
            }
        }
        this.#eventBus.clear();
        await this.#inFlight.drain();
    }

    #handleDaemonEvent(workspaceId: number | null, method: string, params: unknown): void {
        if (!isRecord(params)) return;
        const resolvedWorkspaceId =
            workspaceId ??
            (typeof params.workspaceId === "number"
                ? params.workspaceId
                : method === "xyz.plurnk.workspace.deleted" && typeof params.id === "number"
                  ? params.id
                  : null);
        if (resolvedWorkspaceId === null) return;

        switch (method) {
            case "loop/packet": {
                const sessionId = typeof params.sessionId === "number" ? params.sessionId : null;
                const packetCount = typeof params.packetCount === "number" ? params.packetCount : null;
                if (sessionId !== null && packetCount !== null) {
                    this.#delegations.notifyLoopPacket(resolvedWorkspaceId, sessionId, packetCount);
                }
                return;
            }
            case "xyz.plurnk.functionality.changed": {
                const runtime = this.#runtime;
                if (runtime === null) return;
                const family =
                    typeof params.family === "string" && params.family.length > 0 ? params.family : null;
                if (family === "skills") {
                    runtime.catalogSkills.invalidate(resolvedWorkspaceId);
                    this.#eventBus.publishScoped(
                        { kind: "resources_list_changed" },
                        { workspaceId: resolvedWorkspaceId },
                    );
                } else if (family === "personas" || family === "env") {
                    this.#eventBus.publishScoped(
                        { kind: "tools_list_changed" },
                        { workspaceId: resolvedWorkspaceId },
                    );
                }
                return;
            }
            case "log/entry": {
                const entry = isRecord(params.entry) ? params.entry : params;
                const sessionId = typeof entry.sessionId === "number" ? entry.sessionId : null;
                this.#delegations.notifyActivity(resolvedWorkspaceId, sessionId);
                const runtime = this.#runtime;
                if (runtime === null) return;
                if (sessionId !== null) {
                    this.#eventBus.publishScoped(
                        { kind: "resource_updated", uri: "plurnk:///recent.json" },
                        { workspaceId: resolvedWorkspaceId, sessionId, pinnedOnly: true },
                    );
                    this.#eventBus.publishScoped(
                        { kind: "resource_updated", uri: "plurnk:///status.json" },
                        { workspaceId: resolvedWorkspaceId, sessionId, pinnedOnly: true },
                    );
                }
                const mutatedUris = workspaceMutationUrisOf(entry);
                if (mutatedUris.length > 0) {
                    const mutationScope: PublishScope = { workspaceId: resolvedWorkspaceId };
                    const op = typeof entry.op === "string" ? entry.op.toLowerCase() : "edit";
                    const coordinate =
                        typeof entry.loopSeq === "number" && typeof entry.turnSeq === "number" && typeof entry.sequence === "number"
                            ? `${entry.loopSeq}/${entry.turnSeq}/${entry.sequence}`
                            : undefined;
                    for (const uri of mutatedUris) {
                        this.#eventBus.publishScoped({ kind: "resource_updated", uri }, mutationScope);
                        runtime.events.recordEvent({
                            workspaceId: resolvedWorkspaceId,
                            sessionId,
                            name: "workspace.file.changed",
                            data: {
                                uri,
                                op,
                                ...(coordinate !== undefined ? { coordinate } : {}),
                            },
                        });
                    }
                    this.#eventBus.publishScoped({ kind: "resources_list_changed" }, mutationScope);
                }
                const entryOp = typeof entry.op === "string" ? entry.op.toLowerCase() : null;
                if (sessionId !== null && (entryOp === "send" || entryOp === "done" || entryOp === "fail")) {
                    const sessionName = typeof entry.sessionName === "string"
                        ? entry.sessionName
                        : typeof params.sessionName === "string"
                          ? params.sessionName
                          : String(sessionId);
                    const direction = entry.origin === "model" ? "outbound" : "inbound";
                    const coordinate =
                        typeof entry.loopSeq === "number" && typeof entry.turnSeq === "number" && typeof entry.sequence === "number"
                            ? `${entry.loopSeq}/${entry.turnSeq}/${entry.sequence}`
                            : undefined;
                    runtime.events.recordEvent({
                        workspaceId: resolvedWorkspaceId,
                        sessionId,
                        sessionName,
                        name: "session.message.created",
                        data: {
                            session: sessionName,
                            direction,
                            ...(typeof entry.source === "string" ? { actor: entry.source } : {}),
                            ...(coordinate !== undefined ? { coordinate } : {}),
                        },
                    });
                }
                return;
            }
            case "xyz.plurnk.session.replied":
            case "xyz.plurnk.notice.event": {
                const sessionId = typeof params.sessionId === "number" ? params.sessionId : null;
                this.#delegations.notifyActivity(resolvedWorkspaceId, sessionId);
                return;
            }
            case "xyz.plurnk.session.policy":
            case "xyz.plurnk.session.titled":
            case "xyz.plurnk.loop.started":
            case "xyz.plurnk.loop.parked":
            case "xyz.plurnk.loop.proposal":
            case "xyz.plurnk.loop.interaction":
            case "xyz.plurnk.loop.gate-settled":
            case "xyz.plurnk.loop.terminated": {
                const sessionId =
                    typeof params.sessionId === "number"
                        ? params.sessionId
                        : typeof params.id === "number"
                          ? params.id
                          : null;
                this.#delegations.notifyActivity(resolvedWorkspaceId, sessionId);
                if (this.#runtime !== null && sessionId !== null) {
                    const sessionName = typeof params.sessionName === "string"
                        ? params.sessionName
                        : typeof params.session === "string"
                          ? params.session
                          : String(sessionId);
                    if (method === "xyz.plurnk.loop.started" || method === "xyz.plurnk.loop.parked" || method === "xyz.plurnk.loop.terminated") {
                        const status =
                            method === "xyz.plurnk.loop.started"
                                ? "running"
                                : method === "xyz.plurnk.loop.parked"
                                  ? "parked"
                                  : "idle";
                        this.#runtime.events.recordEvent({
                            workspaceId: resolvedWorkspaceId,
                            sessionId,
                            sessionName,
                            name: "session.status.changed",
                            data: {
                                session: sessionName,
                                status,
                                ...(typeof params.loopId === "number" ? { loopId: params.loopId } : {}),
                                ...(typeof params.reason === "string" ? { reason: params.reason } : {}),
                            },
                        });
                    } else if (method === "xyz.plurnk.loop.proposal" || method === "xyz.plurnk.loop.interaction") {
                        const kind = method === "xyz.plurnk.loop.proposal" ? "proposal" : "interaction";
                        const gateId =
                            kind === "proposal"
                                ? (typeof params.logEntryId === "number" ? params.logEntryId : 0)
                                : (typeof params.interactionId === "number" ? params.interactionId : 0);
                        this.#runtime.events.recordEvent({
                            workspaceId: resolvedWorkspaceId,
                            sessionId,
                            sessionName,
                            name: "session.gate.opened",
                            data: {
                                session: sessionName,
                                kind,
                                gateId,
                                ...(typeof params.message === "string" ? { summary: params.message } : {}),
                            },
                        });
                    }
                    this.#eventBus.publishScoped(
                        { kind: "resource_updated", uri: "plurnk:///status.json" },
                        { workspaceId: resolvedWorkspaceId, sessionId, pinnedOnly: true },
                    );
                    if (method === "xyz.plurnk.session.policy") {
                        this.#eventBus.publishScoped(
                            { kind: "tools_list_changed" },
                            { workspaceId: resolvedWorkspaceId, sessionId, pinnedOnly: true },
                        );
                    }
                }
                return;
            }
            case "xyz.plurnk.workspace.deleted": {
                this.#delegations.notifyActivity(resolvedWorkspaceId, null);
                this.#runtime?.catalogSkills.invalidate(resolvedWorkspaceId);
                this.#runtime?.events.workspaceDeleted(resolvedWorkspaceId);
                return;
            }
            case "xyz.plurnk.session.created":
            case "xyz.plurnk.session.archived":
            case "xyz.plurnk.session.deleted": {
                const sessionId =
                    typeof params.id === "number"
                        ? params.id
                        : typeof params.sessionId === "number"
                          ? params.sessionId
                          : null;
                this.#delegations.notifyActivity(resolvedWorkspaceId, sessionId);
                if (this.#runtime !== null) {
                    this.#eventBus.publishScoped(
                        { kind: "resources_list_changed" },
                        { workspaceId: resolvedWorkspaceId },
                    );
                }
                return;
            }
            default:
                return;
        }
    }

    #readPackageVersion(): string {
        if (this.#packageVersion !== null) return this.#packageVersion;
        const mcpPkg: unknown = createRequire(import.meta.url)("../package.json");
        const version =
            isRecord(mcpPkg) && typeof mcpPkg.version === "string" && mcpPkg.version.length > 0
                ? mcpPkg.version
                : "4.0.0";
        this.#packageVersion = version;
        return version;
    }

    #resolveDiscoveryOrigin(req: IncomingMessage): string {
        const publicOrigin = resolvePublicOrigin(req, this.#seam.httpAddress(), this.#seam.credentials);
        if (publicOrigin.length > 0) return publicOrigin;
        const hostHeader =
            typeof req.headers.host === "string" && req.headers.host.trim().length > 0
                ? req.headers.host.trim()
                : "127.0.0.1";
        return `http://${hostHeader}`;
    }

    #writeDiscoveryDocument(
        req: IncomingMessage,
        res: ServerResponse,
        method: string,
        mediaType: string,
        document: unknown,
        cacheControl: string,
        varyAuth = false,
    ): void {
        const body = `${JSON.stringify(document, null, 2)}\n`;
        const etag = computeEntityTag(body);
        const headers: Record<string, string | number> = {
            "cache-control": cacheControl,
            etag,
            ...(varyAuth ? { vary: "Authorization" } : {}),
        };
        if (matchesIfNoneMatch(req.headers["if-none-match"], etag)) {
            res.writeHead(304, headers);
            res.end();
            return;
        }
        headers["content-type"] = `${mediaType}; charset=utf-8`;
        headers["content-length"] = Buffer.byteLength(body);
        res.writeHead(200, headers);
        res.end(method === "HEAD" ? undefined : body);
    }

    async #routeAiCatalog(req: IncomingMessage, res: ServerResponse): Promise<void> {
        applyDiscoveryCorsHeaders(res, this.#allowOrigin);
        const method = (req.method ?? "GET").toUpperCase();
        if (method === "OPTIONS") {
            res.writeHead(204);
            res.end();
            return;
        }
        if (this.#stopped) {
            writeHttpProblem(res, serviceStoppingProblem());
            return;
        }
        const browserOrigin = admitBrowserOrigin(req, {
            allowOrigin: this.#allowOrigin,
            listener: this.#seam.httpAddress(),
            domain: "mcp:http",
        });
        if (!browserOrigin.ok) {
            writeHttpProblem(res, browserOrigin.problem);
            return;
        }
        const hostHeader =
            typeof req.headers.host === "string" && req.headers.host.trim().length > 0
                ? req.headers.host.trim()
                : "127.0.0.1";
        const targetResult = parseHttpRequestTarget(
            req.url,
            AI_CATALOG_WELL_KNOWN_PATH,
            `http://${hostHeader}`,
            "mcp:http",
        );
        if (!targetResult.ok) {
            writeHttpProblem(res, targetResult.problem);
            return;
        }
        if (targetResult.url.pathname !== AI_CATALOG_WELL_KNOWN_PATH) {
            writeHttpProblem(
                res,
                mcpHttpProblem("route-not-found", 404, "The requested AI Catalog route does not exist.", {
                    path: targetResult.url.pathname,
                    stage: "routing",
                    retryable: false,
                }),
            );
            return;
        }
        if (method !== "GET" && method !== "HEAD") {
            writeHttpProblem(
                res,
                mcpHttpProblem("method-not-allowed", 405, "Method not allowed.", {
                    stage: "routing",
                    retryable: false,
                }),
                { allow: "GET, HEAD, OPTIONS" },
            );
            return;
        }
        const origin = this.#resolveDiscoveryOrigin(req);
        this.#writeDiscoveryDocument(
            req,
            res,
            method,
            AI_CATALOG_MEDIA_TYPE,
            buildPlurnkAiCatalog(origin),
            PUBLIC_DISCOVERY_CACHE_CONTROL,
        );
    }

    #matchServerCardPathname(pathname: string): ServerCardPathMatch {
        if (!pathname.startsWith("/mcp/")) return { matched: false };
        const trimmed = pathname.endsWith("/") ? pathname.slice("/mcp/".length, -1) : pathname.slice("/mcp/".length);
        if (trimmed.length === 0) return { matched: false };
        const rawParts = trimmed.split("/");
        if (rawParts.at(-1) !== "server-card") return { matched: false };
        if (rawParts.length > 3 || rawParts.some((part) => part.length === 0)) {
            return {
                matched: true,
                ok: false,
                problem: mcpHttpProblem("route-not-found", 404, "The requested MCP route does not exist.", {
                    path: pathname,
                    stage: "routing",
                    retryable: false,
                }),
            };
        }
        try {
            const scopeParts = rawParts.slice(0, -1).map((part) => decodeURIComponent(part));
            return {
                matched: true,
                ok: true,
                ...(scopeParts[0] !== undefined ? { workspaceSegment: scopeParts[0] } : {}),
                ...(scopeParts[1] !== undefined ? { sessionSegment: scopeParts[1] } : {}),
            };
        } catch {
            return {
                matched: true,
                ok: false,
                problem: mcpHttpProblem(
                    "request-target-invalid",
                    400,
                    "The MCP route contains malformed percent-encoding.",
                    {
                        path: pathname,
                        stage: "routing",
                        retryable: false,
                    },
                ),
            };
        }
    }

    async #routeServerCard(
        req: IncomingMessage,
        res: ServerResponse,
        method: string,
        cardMatch: Extract<ServerCardPathMatch, { readonly matched: true }>,
    ): Promise<void> {
        applyDiscoveryCorsHeaders(res, this.#allowOrigin);
        if (method === "OPTIONS") {
            res.writeHead(204);
            res.end();
            return;
        }
        if (this.#stopped) {
            writeHttpProblem(res, serviceStoppingProblem());
            return;
        }
        const browserOrigin = admitBrowserOrigin(req, {
            allowOrigin: this.#allowOrigin,
            listener: this.#seam.httpAddress(),
            domain: "mcp:http",
        });
        if (!browserOrigin.ok) {
            writeHttpProblem(res, browserOrigin.problem);
            return;
        }
        if (!cardMatch.ok) {
            writeHttpProblem(res, cardMatch.problem);
            return;
        }
        if (method !== "GET" && method !== "HEAD") {
            writeHttpProblem(
                res,
                mcpHttpProblem("method-not-allowed", 405, "Method not allowed.", {
                    stage: "routing",
                    retryable: false,
                }),
                { allow: "GET, HEAD, OPTIONS" },
            );
            return;
        }

        const origin = this.#resolveDiscoveryOrigin(req);
        const version = this.#readPackageVersion();
        const { workspaceSegment, sessionSegment } = cardMatch;
        const isScoped = workspaceSegment !== undefined || sessionSegment !== undefined;
        const authEnabled = this.#seam.credentials.face() !== null;
        const hasAuthHeader =
            typeof req.headers.authorization === "string" && req.headers.authorization.trim().length > 0;
        const hasAssumeScope =
            typeof req.headers["plurnk-assume-scope"] === "string"
            && req.headers["plurnk-assume-scope"].trim().length > 0;

        // Pre-connection public discovery on root `/mcp/server-card`: when authentication is active and
        // the caller presents no credentials, advertise the static daemon-level endpoint without reading
        // private workspace, persona, or session state.
        if (authEnabled && !isScoped && !hasAuthHeader && !hasAssumeScope) {
            const card = buildPlurnkServerCard({
                remoteUrl: `${origin}/mcp`,
                version,
                title: "Plurnk",
                ...(this.#extensionsInfo !== undefined ? { extensionsInfo: this.#extensionsInfo } : {}),
            });
            this.#writeDiscoveryDocument(
                req,
                res,
                method,
                MCP_SERVER_CARD_MEDIA_TYPE,
                card,
                PUBLIC_DISCOVERY_CACHE_CONTROL,
                true,
            );
            return;
        }

        const admission = await admitRequest(this.#seam.credentials, req);
        if (!admission.ok) {
            writeHttpProblem(res, admission.problem, { "www-authenticate": admission.challenge });
            return;
        }
        const capabilities = evaluateMcpBearerCapabilities(this.#seam.credentials, admission.scopes);
        const buildInsufficientScope = (requiredScopes: readonly string[], detail?: string) =>
            insufficientMcpScopeRefusal(this.#seam.credentials, req, requiredScopes, detail);

        let target: McpRouteTarget;
        try {
            target = await resolveMcpRouteTarget(
                this.#seam,
                workspaceSegment,
                sessionSegment,
                {
                    capabilities,
                    activateWorkspace: false,
                    buildInsufficientScope,
                },
            );
        } catch (cause) {
            const problem = Problems.fromError(cause);
            if (problem !== null) {
                const challenge: Readonly<Record<string, string>> | undefined =
                    isRecord(cause) && typeof cause.challenge === "string"
                        ? { "www-authenticate": cause.challenge }
                        : undefined;
                writeHttpProblem(res, problem, challenge);
                return;
            }
            throw cause;
        }

        const identity = await resolveMcpServerIdentity(this.#seam, target, version);
        const remotePath =
            workspaceSegment === undefined
                ? "/mcp"
                : sessionSegment === undefined
                  ? `/mcp/${encodeURIComponent(workspaceSegment)}`
                  : `/mcp/${encodeURIComponent(workspaceSegment)}/${encodeURIComponent(sessionSegment)}`;
        const card = buildPlurnkServerCard({
            remoteUrl: `${origin}${remotePath}`,
            version,
            title: identity.serverInfo.title,
            ...(identity.serverInfo.description !== undefined
                ? { description: identity.serverInfo.description }
                : {}),
            ...(this.#extensionsInfo !== undefined ? { extensionsInfo: this.#extensionsInfo } : {}),
        });
        this.#writeDiscoveryDocument(
            req,
            res,
            method,
            MCP_SERVER_CARD_MEDIA_TYPE,
            card,
            authEnabled ? PRIVATE_DISCOVERY_CACHE_CONTROL : PUBLIC_DISCOVERY_CACHE_CONTROL,
            authEnabled,
        );
    }

    async #route(req: IncomingMessage, res: ServerResponse): Promise<void> {
        const method = (req.method ?? "GET").toUpperCase();
        const hostHeader =
            typeof req.headers.host === "string" && req.headers.host.trim().length > 0
                ? req.headers.host.trim()
                : "127.0.0.1";
        const targetResult = parseHttpRequestTarget(req.url, "/mcp", `http://${hostHeader}`, "mcp:http");
        if (targetResult.ok) {
            const cardMatch = this.#matchServerCardPathname(targetResult.url.pathname);
            if (cardMatch.matched) {
                await this.#routeServerCard(req, res, method, cardMatch);
                return;
            }
        }

        applyCorsHeaders(res, this.#allowOrigin, req);
        if (method === "OPTIONS") {
            res.writeHead(204);
            res.end();
            return;
        }
        if (this.#stopped) {
            writeHttpProblem(res, serviceStoppingProblem());
            return;
        }
        const browserOrigin = admitBrowserOrigin(req, {
            allowOrigin: this.#allowOrigin,
            listener: this.#seam.httpAddress(),
            domain: "mcp:http",
        });
        if (!browserOrigin.ok) {
            writeHttpProblem(res, browserOrigin.problem);
            return;
        }
        const admission = await admitRequest(this.#seam.credentials, req);
        if (!admission.ok) {
            writeHttpProblem(res, admission.problem, { "www-authenticate": admission.challenge });
            return;
        }
        const capabilities = evaluateMcpBearerCapabilities(this.#seam.credentials, admission.scopes);
        const buildInsufficientScope = (requiredScopes: readonly string[], detail?: string) =>
            insufficientMcpScopeRefusal(this.#seam.credentials, req, requiredScopes, detail);

        if (!targetResult.ok) {
            writeHttpProblem(res, targetResult.problem);
            return;
        }
        const { url } = targetResult;

        const parsedRoute = parseRouteSegments(url.pathname);
        if (!parsedRoute.ok) {
            writeHttpProblem(res, parsedRoute.problem);
            return;
        }

        if (method !== "POST" && method !== "GET" && method !== "DELETE") {
            writeJsonRpcHttpError(res, 405, -32_000, "Method not allowed.", {
                allow: "GET, POST, DELETE, OPTIONS",
            });
            return;
        }

        const rawSessionHeader = req.headers["mcp-session-id"];
        const mcpSessionId =
            typeof rawSessionHeader === "string" && rawSessionHeader.trim().length > 0
                ? rawSessionHeader.trim()
                : null;

        let target: McpRouteTarget;
        try {
            target = await resolveMcpRouteTarget(
                this.#seam,
                parsedRoute.workspaceSegment,
                parsedRoute.sessionSegment,
                {
                    capabilities,
                    buildInsufficientScope,
                },
            );
        } catch (cause) {
            const problem = Problems.fromError(cause);
            if (problem !== null) {
                const challenge: Readonly<Record<string, string>> | undefined =
                    isRecord(cause) && typeof cause.challenge === "string"
                        ? { "www-authenticate": cause.challenge }
                        : undefined;
                writeHttpProblem(res, problem, challenge);
                return;
            }
            throw cause;
        }

        if (method === "GET" || method === "DELETE") {
            if (mcpSessionId === null) {
                writeJsonRpcHttpError(res, 405, -32_000, "Method not allowed.", { allow: "POST" });
                return;
            }
            const legacySession = this.#lookupLegacySession(mcpSessionId, admission.subject, target);
            if (legacySession === null) {
                writeJsonRpcHttpError(res, 404, -32_001, "Session not found");
                return;
            }
            await serveHttpExchange({
                activeExchanges: this.#activeExchanges,
                requestContext: this.#requestContext,
                req,
                res,
                url,
                method,
                bodyBuffer: null,
                target: legacySession.target,
                subject: admission.subject,
                ...(admission.handle !== undefined ? { handle: admission.handle } : {}),
                ...(admission.name !== undefined ? { name: admission.name } : {}),
                ...(admission.canDelegateActor === true ? { canDelegateActor: true } : {}),
                ...(admission.identityAssertion !== undefined
                    ? { identityAssertion: admission.identityAssertion }
                    : {}),
                ...(admission.expiresAt !== undefined ? { expiresAt: admission.expiresAt } : {}),
                capabilityScope: target.capabilityScope,
                dispatch: (webRequest) => legacySession.transport.handleRequest(webRequest),
            });
            return;
        }

        const bodyBuffer = await readRequestBody(req);
        let parsedBody: unknown;
        let hasParsedBody = false;
        if (bodyBuffer.byteLength > 0) {
            try {
                parsedBody = JSON.parse(bodyBuffer.toString("utf8"));
                hasParsedBody = true;
            } catch {
                hasParsedBody = false;
            }
        }

        const runtime = await this.#ensureRuntime();
        await serveHttpExchange({
            activeExchanges: this.#activeExchanges,
            requestContext: this.#requestContext,
            req,
            res,
            url,
            method,
            bodyBuffer,
            target,
            subject: admission.subject,
            ...(admission.handle !== undefined ? { handle: admission.handle } : {}),
            ...(admission.name !== undefined ? { name: admission.name } : {}),
            ...(admission.canDelegateActor === true ? { canDelegateActor: true } : {}),
            ...(admission.identityAssertion !== undefined ? { identityAssertion: admission.identityAssertion } : {}),
            ...(admission.expiresAt !== undefined ? { expiresAt: admission.expiresAt } : {}),
            capabilityScope: target.capabilityScope,
            dispatch: async (webRequest) => {
                const legacy = await runtime.module.isLegacyRequest(
                    webRequest,
                    hasParsedBody ? parsedBody : undefined,
                );
                if (!legacy) {
                    if (
                        hasParsedBody &&
                        isRecord(parsedBody) &&
                        typeof parsedBody.method === "string" &&
                        EVENT_ROUTED_METHODS.has(parsedBody.method) &&
                        isRecord(parsedBody.params) &&
                        typeof parsedBody.params.name === "string"
                    ) {
                        const eventName = parsedBody.params.name;
                        const descriptor = runtime.module.serverEventDescriptor(eventName);
                        const headerErr = validateMcpRoutingHeaders({
                            headers: req.headers,
                            expectedName: eventName,
                            ...(descriptor !== undefined ? { descriptor } : {}),
                            ...(isRecord(parsedBody.params.arguments)
                                ? { paramsArguments: parsedBody.params.arguments }
                                : {}),
                        });
                        if (headerErr !== null) {
                            return Response.json(
                                {
                                    jsonrpc: "2.0",
                                    id: parsedBody.id ?? null,
                                    error: {
                                        code: MCP_ERROR_HEADER_MISMATCH,
                                        message: headerErr,
                                    },
                                },
                                { status: 400 },
                            );
                        }
                    }
                    return runtime.mcpHandler.fetch(webRequest);
                }
                if (mcpSessionId !== null) {
                    const legacySession = this.#lookupLegacySession(mcpSessionId, admission.subject, target);
                    if (legacySession === null) {
                        return Response.json(
                            { jsonrpc: "2.0", error: { code: -32_001, message: "Session not found" }, id: null },
                            { status: 404 },
                        );
                    }
                    if (legacySession.toolsDirty) {
                        await this.#syncTools(
                            runtime,
                            legacySession.server,
                            () => legacySession.target,
                            legacySession.claims,
                            legacySession.registeredTools,
                            (next) => {
                                legacySession.target = next;
                            },
                        );
                        legacySession.toolsDirty = false;
                    }
                    return legacySession.transport.handleRequest(
                        webRequest,
                        hasParsedBody ? { parsedBody } : undefined,
                    );
                }
                if (hasParsedBody && isInitializePayload(parsedBody)) {
                    const claims: McpCallerClaims = {
                        ...projectAdmissionSubject(admission),
                        ...(admission.canDelegateActor === true ? { canDelegateActor: true } : {}),
                        capabilityScope: target.capabilityScope,
                    };
                    return this.#serveLegacyInitialize(runtime, webRequest, parsedBody, claims, target);
                }
                return runtime.mcpHandler.fetch(webRequest);
            },
        });
    }

    #lookupLegacySession(
        sessionId: string,
        subject: string | null,
        target: McpRouteTarget,
    ): LegacyMcpSession | null {
        const existing = this.#legacySessions.get(sessionId);
        if (
            existing === undefined ||
            existing.closed ||
            existing.subject !== subject ||
            !routeTargetsMatch(existing.target, target)
        ) {
            return null;
        }
        existing.target = target;
        this.#legacySessions.delete(sessionId);
        this.#legacySessions.set(sessionId, existing);
        return existing;
    }

    async #serveLegacyInitialize(
        runtime: LoadedServerRuntime,
        webRequest: Request,
        parsedBody: unknown,
        claims: McpCallerClaims,
        target: McpRouteTarget,
    ): Promise<Response> {
        const registeredTools = new Map<string, RegisteredTool>();
        const subscribedUris = new Set<string>();
        let server!: McpServer;
        const transport = new runtime.module.WebStandardStreamableHTTPServerTransport({
            sessionIdGenerator: () => crypto.randomUUID(),
            onsessioninitialized: (sid) => {
                legacySession.sessionId = sid;
                this.#legacySessions.set(sid, legacySession);
                while (this.#legacySessions.size > 256) {
                    const oldestKey = this.#legacySessions.keys().next().value;
                    if (oldestKey === undefined) break;
                    const evicted = this.#legacySessions.get(oldestKey);
                    this.#legacySessions.delete(oldestKey);
                    void evicted?.close();
                }
            },
        });
        const legacySession: LegacyMcpSession = {
            sessionId: null,
            subject: claims.subject,
            claims,
            target,
            get server(): McpServer {
                return server;
            },
            transport,
            subscribedUris,
            registeredTools,
            toolsDirty: false,
            unsubscribeBus: null,
            closed: false,
            close: async () => {
                if (legacySession.closed) return;
                legacySession.closed = true;
                legacySession.unsubscribeBus?.();
                legacySession.unsubscribeBus = null;
                if (legacySession.sessionId !== null) {
                    this.#legacySessions.delete(legacySession.sessionId);
                }
                await Promise.allSettled([transport.close(), server.close()]);
            },
        };
        server = await this.#buildServer("legacy", legacySession, runtime);
        legacySession.unsubscribeBus = this.#requestContext.run({ target, ...claims }, () =>
            this.#eventBus.subscribe((event) => {
                if (legacySession.closed) return;
                switch (event.kind) {
                    case "tools_list_changed":
                        legacySession.toolsDirty = true;
                        server.sendToolListChanged();
                        return;
                    case "resources_list_changed":
                        server.sendResourceListChanged();
                        return;
                    case "resource_updated":
                        if (legacySession.subscribedUris.has(event.uri)) {
                            void server.server
                                .sendResourceUpdated({ uri: event.uri })
                                .catch(() => undefined);
                        }
                        return;
                    case "prompts_list_changed":
                        return;
                }
            }),
        );
        transport.onclose = () => {
            void legacySession.close();
        };
        await server.connect(transport);
        const response = await transport.handleRequest(webRequest, { parsedBody });
        if (!response.ok || legacySession.sessionId === null) {
            await legacySession.close();
        }
        return response;
    }

    #syncTools(
        runtime: LoadedServerRuntime,
        server: McpServer,
        getTarget: () => McpRouteTarget,
        fallbackClaims: McpCallerClaims,
        registry?: Map<string, RegisteredTool>,
        onTargetMaterialized?: (next: McpRouteTarget) => void,
    ): Promise<void> {
        const pollIntervalMs = this.#pollIntervalMs();
        return runtime.catalogTools.syncServerTools({
            seam: this.#seam,
            server,
            getTarget,
            fallbackClaims,
            registry,
            invokeTool: (call) =>
                executeMcpSend({
                    seam: this.#seam,
                    delegations: this.#delegations,
                    requestContext: this.#requestContext,
                    pollIntervalMs,
                    onTargetMaterialized,
                    ...call,
                }),
        });
    }

    async #buildServer(
        era: "modern" | "legacy" = "modern",
        legacySession?: LegacyMcpSession,
        loadedRuntime?: LoadedServerRuntime,
    ): Promise<McpServer> {
        const runtime = loadedRuntime ?? (await this.#ensureRuntime());
        const reqCtx = this.#requestContext.getStore();
        let currentTarget = legacySession?.target ?? reqCtx?.target;
        if (currentTarget === undefined) {
            throw new Error("plurnk-mcp: missing request target context");
        }
        const getTarget = (): McpRouteTarget => legacySession?.target ?? currentTarget!;
        const onTargetMaterialized = (next: McpRouteTarget): void => {
            currentTarget = next;
            if (legacySession !== undefined) {
                legacySession.target = next;
            }
            this.#eventBus.materializeTarget(next);
            for (const ls of this.#legacySessions.values()) {
                ls.target = upgradeMaterializedTarget(ls.target, next);
            }
        };
        const fallbackClaims: McpCallerClaims = legacySession?.claims ?? {
            subject: reqCtx?.subject ?? null,
            ...(reqCtx?.handle !== undefined ? { handle: reqCtx.handle } : {}),
            ...(reqCtx?.name !== undefined ? { name: reqCtx.name } : {}),
            ...(reqCtx?.canDelegateActor === true ? { canDelegateActor: true } : {}),
            capabilityScope:
                reqCtx?.capabilityScope !== undefined
                    ? reqCtx.capabilityScope
                    : currentTarget.capabilityScope,
        };
        const version = this.#readPackageVersion();
        const identity = await runtime.module.resolveMcpServerIdentity(
            this.#seam,
            currentTarget,
            version,
        );
        const tasksExtension = runtime.module.createTasksExtension({
            seam: this.#seam,
            delegations: this.#delegations,
            requestContext: this.#requestContext,
            getTarget,
            fallbackClaims,
            pollIntervalMs: this.#pollIntervalMs(),
            onTargetMaterialized,
        });
        const eventsExtension = runtime.module.createEventsExtension({
            seam: this.#seam,
            events: runtime.events,
            requestContext: this.#requestContext,
            getTarget,
            fallbackClaims,
            pollIntervalMs: this.#pollIntervalMs(),
        });
        const skillsExtension = runtime.catalogSkills.createSkillsExtension({
            seam: this.#seam,
            getTarget,
        });
        const server = new runtime.module.McpServer(identity.serverInfo, {
            ...(identity.instructions !== undefined ? { instructions: identity.instructions } : {}),
            capabilities: {
                tools: { listChanged: true },
                resources: { subscribe: true, listChanged: true },
            },
            extensions: [tasksExtension, eventsExtension, skillsExtension],
        });
        await this.#syncTools(
            runtime,
            server,
            getTarget,
            fallbackClaims,
            legacySession?.registeredTools,
            onTargetMaterialized,
        );
        runtime.module.registerMcpResources({
            server,
            seam: this.#seam,
            getTarget,
            era,
            legacySession,
            ...(fallbackClaims.capabilityScope !== undefined
                ? { capabilityScope: fallbackClaims.capabilityScope }
                : {}),
        });
        return server;
    }
}
