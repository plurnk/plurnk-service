// {§acp-daemon-client} {§acp-proposal-resolve} {§acp-history-window} Runtime-neutral ACP v2 daemon client
// supporting Streamable HTTP and WebSocket (`?passive=1`), typed `_plurnk/action` calls, bound-session
// `_plurnk_cursor` resume across reconnects, GateController handles, and `xyz.plurnk.service.hibernating` awareness.
import { resolveClientRequestHeaders } from "@plurnk/plurnk-client-kit";
import { MemoryAcpCookieStore, type AcpCookieStore } from "@agentclientprotocol/sdk/experimental/http-client";
import {
    methods,
    type ArchiveSessionRequest,
    type ArchiveSessionResponse,
    type AuthStatusResponse,
    type AuthStatusUpdateNotification,
    type CancelSessionNotification,
    type CancelTerminalRequest,
    type CancelTerminalResponse,
    type CancelToolCallRequest,
    type CancelToolCallResponse,
    type ClientConnection,
    type CloseSessionRequest,
    type CloseSessionResponse,
    type DeleteSessionRequest,
    type DeleteSessionResponse,
    type ForkSessionRequest,
    type ForkSessionResponse,
    type InitializeResponse,
    type ListProvidersRequest,
    type ListProvidersResponse,
    type ListSessionsRequest,
    type ListSessionsResponse,
    type LogoutAuthResponse,
    type NewSessionRequest,
    type NewSessionResponse,
    type PromptRequest,
    type PromptResponse,
    type ResumeSessionRequest,
    type ResumeSessionResponse,
    type RewindSessionRequest,
    type RewindSessionResponse,
    type SessionOptionsRequest,
    type SessionOptionsResponse,
    type SessionStatusRequest,
    type SessionStatusResponse,
    type SetSessionConfigOptionRequest,
    type SetSessionConfigOptionResponse,
    type SetSessionTitleRequest,
    type SetSessionTitleResponse,
    type UnarchiveSessionRequest,
    type UnarchiveSessionResponse,
    type UpdateSessionNotification,
} from "@agentclientprotocol/sdk/experimental/v2/unstable";
import type { WebSocketConstructor } from "@agentclientprotocol/sdk/experimental/ws-client";
import {
    isRecord,
    type ClientEntryDeleteResult,
    type ClientEntryWriteResult,
    type ServiceHibernatingNotification,
} from "@plurnk/plurnk-contracts";
import type {
    AcpActionCallOptions,
    PlurnkActionName,
    PlurnkActionParams,
    PlurnkActionResult,
} from "./client.ts";
import { PlurnkActorSession, type PlurnkActorSessionOptions } from "./PlurnkActorSession.ts";
import type {
    ElicitationGateController,
    PermissionGateController,
    PlurnkGateController,
} from "./client-gates.ts";
import { connectPlurnkAcpClient } from "./client/connect.ts";
import {
    STARTUP_RETRY_BASE_MS,
    STARTUP_RETRY_MAX_MS,
    STARTUP_TIMEOUT_MS,
    classifyPreFlightDisconnect,
    createRuntimeWebSocketConstructor,
    isStartupStartingProblem,
    normalizeAcpUrl,
    normalizeWebSocketError,
    pickNewerAfterCursor,
    readHttpProblemFromResponse,
    resolveCanonicalBoundSessionId,
    sleepWithSignal,
    toAcpHttpUrl,
    toAcpWebSocketUrl,
} from "./client/helpers.ts";
import {
    buildEntryUrl,
    createPlurnkClientFacades,
    createWatchSubscription,
    deleteEntryHttp,
    readEntryHttp,
    readMessagesHttp,
    writeEntryHttp,
    type PlurnkClientHttpHost,
} from "./client/http-and-facades.ts";
import {
    PlurnkClientHttpError,
    type AcpTransportPreference,
    type DeleteEntryOptions,
    type ReconnectReplayMode,
    type EnsureSessionOptions,
    type EnsureSessionResponse,
    type EntryUrlOptions,
    type PlurnkAcpClientOptions,
    type PlurnkActorsClient,
    type PlurnkPersonasClient,
    type PlurnkScheduleClient,
    type PlurnkWatchOptions,
    type PlurnkWatchSubscription,
    type ReadEntryOptions,
    type ReadEntryResponse,
    type ReadMessagesOptions,
    type ReadMessagesResult,
    type TrackedSessionRecord,
    type WriteEntryOptions,
} from "./client/types.ts";

export {
    PlurnkClientHttpError,
    classifyPreFlightDisconnect,
    createRuntimeWebSocketConstructor,
    normalizeAcpUrl,
    normalizeWebSocketError,
    toAcpWebSocketUrl,
};
export type {
    AcpClientStream,
    AcpTransportPreference,
    DeleteEntryOptions,
    EnsureSessionOptions,
    EnsureSessionResponse,
    EntryUrlOptions,
    PlurnkAcpClientOptions,
    PlurnkActorsClient,
    PlurnkPersonasClient,
    PlurnkScheduleClient,
    PlurnkScheduleWatchOptions,
    PlurnkWatchOptions,
    PlurnkWatchSubscription,
    ReadEntryOptions,
    ReadEntryResponse,
    ReadMessagesOptions,
    ReadMessagesResult,
    ReconnectReplayMode,
    ScheduleWatchListener,
    WriteEntryOptions,
} from "./client/types.ts";

export class PlurnkAcpClient {
    readonly #options: PlurnkAcpClientOptions;
    readonly #passive: boolean;
    readonly #transportPref: AcpTransportPreference;
    readonly #replayOnReconnect: ReconnectReplayMode;
    readonly #startupRetryBaseMs: number;
    readonly #startupTimeoutMs: number;
    readonly #cookieStore: AcpCookieStore;
    readonly #fetchImpl: typeof globalThis.fetch;
    readonly #wsConstructor: WebSocketConstructor;

    #connection: ClientConnection | null = null;
    #initResponse: InitializeResponse | null = null;
    #hasConnected = false;
    #explicitlyClosed = false;
    #hibernating: ServiceHibernatingNotification | null = null;
    #reconnectPromise: Promise<ClientConnection> | null = null;
    #permissionHandler: PlurnkAcpClientOptions["onPermissionRequest"];
    #elicitationHandler: PlurnkAcpClientOptions["onElicitationRequest"];

    readonly #boundSessions = new Map<string, TrackedSessionRecord>();
    readonly #observedCursors = new Map<string, string>();
    readonly #sessionAliases = new Map<string, string>();
    readonly #permissionGates = new Map<string, PermissionGateController>();
    readonly #elicitationGates = new Map<string, ElicitationGateController>();

    readonly #updateListeners = new Set<(notification: UpdateSessionNotification) => void | Promise<void>>();
    readonly #authStatusListeners = new Set<(notification: AuthStatusUpdateNotification) => void | Promise<void>>();
    readonly #disconnectListeners = new Set<(info: { readonly hibernating: ServiceHibernatingNotification | null }) => void | Promise<void>>();
    readonly #hibernatingListeners = new Set<(payload: ServiceHibernatingNotification) => void | Promise<void>>();
    readonly #gateListeners = new Set<(gate: PlurnkGateController) => void | Promise<void>>();
    readonly #permissionGateListeners = new Set<(gate: PermissionGateController) => void | Promise<void>>();
    readonly #elicitationGateListeners = new Set<(gate: ElicitationGateController) => void | Promise<void>>();
    readonly #activeWatchers = new Set<PlurnkWatchSubscription>();

    readonly actors: PlurnkActorsClient;
    readonly personas: PlurnkPersonasClient;
    readonly schedule: PlurnkScheduleClient;

    constructor(options: PlurnkAcpClientOptions) {
        this.#options = options;
        this.#passive = options.passive === true;
        this.#transportPref = options.transport ?? "auto";
        this.#replayOnReconnect = options.replayOnReconnect ?? "cursor";
        this.#startupRetryBaseMs =
            typeof options.startupRetryBaseMs === "number" && options.startupRetryBaseMs >= 0
                ? options.startupRetryBaseMs
                : STARTUP_RETRY_BASE_MS;
        this.#startupTimeoutMs =
            typeof options.startupTimeoutMs === "number" && options.startupTimeoutMs >= 0
                ? options.startupTimeoutMs
                : STARTUP_TIMEOUT_MS;
        this.#cookieStore = options.cookieStore ?? new MemoryAcpCookieStore();
        this.#fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
        this.#wsConstructor = options.WebSocket ?? createRuntimeWebSocketConstructor();
        this.#permissionHandler = options.onPermissionRequest;
        this.#elicitationHandler = options.onElicitationRequest;

        const facades = createPlurnkClientFacades({
            action: (kind, params, callOptions) => this.action(kind, params, callOptions),
            sendAction: (kind, params, callOptions) => this.#sendAction(kind, params, callOptions),
            watch: (watchOpts) => this.watch(watchOpts),
        });
        this.actors = facades.actors;
        this.personas = facades.personas;
        this.schedule = facades.schedule;

        if (options.onSessionUpdate !== undefined) this.#updateListeners.add(options.onSessionUpdate);
        if (options.onAuthStatusUpdate !== undefined) this.#authStatusListeners.add(options.onAuthStatusUpdate);
        if (options.onDisconnect !== undefined) this.#disconnectListeners.add(options.onDisconnect);
        if (options.onHibernating !== undefined) this.#hibernatingListeners.add(options.onHibernating);
        if (options.onGate !== undefined) this.#gateListeners.add(options.onGate);
        if (options.onPermissionGate !== undefined) this.#permissionGateListeners.add(options.onPermissionGate);
        if (options.onElicitationGate !== undefined) this.#elicitationGateListeners.add(options.onElicitationGate);
    }

    get url(): string {
        if (this.#transportPref === "websocket") {
            return toAcpWebSocketUrl(this.#options.url, { passive: this.#passive });
        }
        if (this.#transportPref === "http") {
            return toAcpHttpUrl(this.#options.url, { passive: this.#passive });
        }
        return normalizeAcpUrl(this.#options.url, { passive: this.#passive });
    }

    get httpUrl(): string {
        return toAcpHttpUrl(this.#options.url, { passive: this.#passive });
    }

    get wsUrl(): string {
        return toAcpWebSocketUrl(this.#options.url, { passive: this.#passive });
    }

    get connected(): boolean {
        return this.#connection !== null && !this.#connection.signal.aborted && this.#initResponse !== null;
    }

    get closed(): Promise<void> {
        return this.#connection?.closed ?? Promise.resolve();
    }

    get signal(): AbortSignal | undefined {
        return this.#connection?.signal;
    }

    get initializeResponse(): InitializeResponse | null {
        return this.#initResponse;
    }

    get hibernating(): ServiceHibernatingNotification | null {
        return this.#hibernating;
    }

    get activePermissionGates(): readonly PermissionGateController[] {
        return [...this.#permissionGates.values()];
    }

    get activeElicitationGates(): readonly ElicitationGateController[] {
        return [...this.#elicitationGates.values()];
    }

    get trackedSessionIds(): readonly string[] {
        return [...this.#boundSessions.keys()];
    }

    latestCursorId(sessionId: string): string | null {
        const resolved = this.#resolveTrackedSessionId(sessionId);
        return (
            this.#boundSessions.get(resolved)?.latestCursorId
            ?? this.#observedCursors.get(resolved)
            ?? this.#observedCursors.get(sessionId)
            ?? null
        );
    }

    onSessionUpdate(listener: (notification: UpdateSessionNotification) => void | Promise<void>): () => void {
        this.#updateListeners.add(listener);
        return () => {
            this.#updateListeners.delete(listener);
        };
    }

    onAuthStatusUpdate(listener: (notification: AuthStatusUpdateNotification) => void | Promise<void>): () => void {
        this.#authStatusListeners.add(listener);
        return () => {
            this.#authStatusListeners.delete(listener);
        };
    }

    onDisconnect(
        listener: (info: { readonly hibernating: ServiceHibernatingNotification | null }) => void | Promise<void>,
    ): () => void {
        this.#disconnectListeners.add(listener);
        return () => {
            this.#disconnectListeners.delete(listener);
        };
    }

    onHibernating(listener: (payload: ServiceHibernatingNotification) => void | Promise<void>): () => void {
        this.#hibernatingListeners.add(listener);
        return () => {
            this.#hibernatingListeners.delete(listener);
        };
    }

    onGate(listener: (gate: PlurnkGateController) => void | Promise<void>): () => void {
        this.#gateListeners.add(listener);
        return () => {
            this.#gateListeners.delete(listener);
        };
    }

    onPermissionGate(listener: (gate: PermissionGateController) => void | Promise<void>): () => void {
        this.#permissionGateListeners.add(listener);
        return () => {
            this.#permissionGateListeners.delete(listener);
        };
    }

    onElicitationGate(listener: (gate: ElicitationGateController) => void | Promise<void>): () => void {
        this.#elicitationGateListeners.add(listener);
        return () => {
            this.#elicitationGateListeners.delete(listener);
        };
    }

    setPermissionHandler(handler: PlurnkAcpClientOptions["onPermissionRequest"] | undefined): void {
        this.#permissionHandler = handler;
    }

    setElicitationHandler(handler: PlurnkAcpClientOptions["onElicitationRequest"] | undefined): void {
        this.#elicitationHandler = handler;
    }

    untrackSession(sessionId: string): void {
        this.#dropTrackedSession(sessionId);
    }

    async #resolveHeaders(): Promise<Record<string, string>> {
        return resolveClientRequestHeaders(this.#options);
    }

    #wakeHibernatedWatchers(): void {
        for (const watcher of [...this.#activeWatchers]) {
            if (watcher.state === "hibernated") {
                watcher.wake();
            }
        }
    }

    #recordHibernating(payload: ServiceHibernatingNotification): void {
        const prev = this.#hibernating;
        this.#hibernating = payload;
        if (prev !== null && prev.idleSince === payload.idleSince && prev.nextWakeAt === payload.nextWakeAt) {
            return;
        }
        for (const listener of this.#hibernatingListeners) {
            void Promise.resolve(listener(payload)).catch(() => undefined);
        }
    }

    async #fetchWithAuth(
        input: Parameters<typeof globalThis.fetch>[0],
        init?: Parameters<typeof globalThis.fetch>[1],
    ): Promise<Response> {
        const mergeInit = async (): Promise<RequestInit> => {
            const authHeaders = await this.#resolveHeaders();
            const merged = new Headers(init?.headers);
            for (const [k, v] of Object.entries(authHeaders)) {
                if (!merged.has(k)) merged.set(k, v);
            }
            return { ...init, headers: merged };
        };
        const finalizeReachableResponse = (res: Response): Response => {
            if (res.status !== 503) {
                this.#hibernating = null;
                this.#wakeHibernatedWatchers();
            }
            return res;
        };

        const deadline = Date.now() + this.#startupTimeoutMs;
        let delayMs = this.#startupRetryBaseMs;
        let unauthorizedRetried = false;

        while (true) {
            const res = await this.#fetchImpl(input, await mergeInit());
            if (res.status === 503 && !this.#explicitlyClosed && !init?.signal?.aborted) {
                const remaining = deadline - Date.now();
                if (remaining > 0) {
                    const problem = await readHttpProblemFromResponse(res.clone());
                    if (isStartupStartingProblem(problem)) {
                        const waitMs = Math.min(delayMs, STARTUP_RETRY_MAX_MS, remaining);
                        delayMs = Math.min(STARTUP_RETRY_MAX_MS, Math.max(1, delayMs) * 2);
                        const waited = await sleepWithSignal(waitMs, init?.signal);
                        if (waited && !this.#explicitlyClosed) {
                            continue;
                        }
                    }
                }
                return finalizeReachableResponse(res);
            }
            if (res.status === 401 && !unauthorizedRetried && this.#options.onUnauthorized !== undefined) {
                unauthorizedRetried = true;
                let problem: unknown = { status: 401 };
                try {
                    problem = await readHttpProblemFromResponse(res.clone());
                } catch {
                    problem = { status: 401 };
                }
                const refreshed = await this.#options.onUnauthorized(problem);
                if (refreshed && !this.#explicitlyClosed && !init?.signal?.aborted) {
                    continue;
                }
            }
            return finalizeReachableResponse(res);
        }
    }

    #supportsElicitation(): boolean {
        return (
            this.#elicitationHandler !== undefined
            || this.#elicitationGateListeners.size > 0
            || this.#gateListeners.size > 0
        );
    }

    async connect(): Promise<InitializeResponse> {
        return await connectPlurnkAcpClient({
            options: this.#options,
            targetUrl: this.url,
            wsConstructor: this.#wsConstructor,
            cookieStore: this.#cookieStore,
            fetchImpl: this.#fetchImpl,
            startupTimeoutMs: this.#startupTimeoutMs,
            startupRetryBaseMs: this.#startupRetryBaseMs,
            observedCursors: this.#observedCursors,
            boundSessions: this.#boundSessions,
            updateListeners: this.#updateListeners,
            authStatusListeners: this.#authStatusListeners,
            disconnectListeners: this.#disconnectListeners,
            gateListeners: this.#gateListeners,
            permissionGateListeners: this.#permissionGateListeners,
            elicitationGateListeners: this.#elicitationGateListeners,
            permissionGates: this.#permissionGates,
            elicitationGates: this.#elicitationGates,
            getPermissionHandler: () => this.#permissionHandler,
            getElicitationHandler: () => this.#elicitationHandler,
            getConnection: () => this.#connection,
            setConnection: (conn) => {
                this.#connection = conn;
            },
            getInitResponse: () => this.#initResponse,
            setInitResponse: (res) => {
                this.#initResponse = res;
            },
            setHasConnected: () => {
                this.#hasConnected = true;
            },
            isExplicitlyClosed: () => this.#explicitlyClosed,
            setExplicitlyClosed: (closed) => {
                this.#explicitlyClosed = closed;
            },
            getHibernating: () => this.#hibernating,
            setHibernating: (payload) => {
                this.#hibernating = payload;
            },
            recordHibernating: (payload) => this.#recordHibernating(payload),
            wakeHibernatedWatchers: () => this.#wakeHibernatedWatchers(),
            supportsElicitation: () => this.#supportsElicitation(),
            resolveHeaders: () => this.#resolveHeaders(),
            resolveTrackedSessionId: (sid) => this.#resolveTrackedSessionId(sid),
            fetchWithAuth: (input, init) => this.#fetchWithAuth(input, init),
        });
    }

    async wake(): Promise<InitializeResponse> {
        this.#hibernating = null;
        for (const watcher of [...this.#activeWatchers]) {
            watcher.wake();
        }
        if (this.connected && this.#initResponse !== null) {
            return this.#initResponse;
        }
        await this.#ensureConnection();
        if (this.#initResponse === null) {
            throw new Error("PlurnkAcpClient failed to wake.");
        }
        return this.#initResponse;
    }

    close(): void {
        this.#explicitlyClosed = true;
        for (const watcher of [...this.#activeWatchers]) {
            watcher.close();
        }
        this.#activeWatchers.clear();
        this.#boundSessions.clear();
        this.#observedCursors.clear();
        this.#sessionAliases.clear();
        for (const gate of [...this.#permissionGates.values()]) {
            gate.abortOnDisconnect();
        }
        this.#permissionGates.clear();
        for (const gate of [...this.#elicitationGates.values()]) {
            gate.abortOnDisconnect();
        }
        this.#elicitationGates.clear();
        this.#connection?.close();
        this.#connection = null;
        this.#initResponse = null;
    }

    async #reconnectTrackedSessions(conn: ClientConnection, excludeSessionId?: string): Promise<void> {
        const resolvedExclude = excludeSessionId !== undefined
            ? this.#resolveTrackedSessionId(excludeSessionId)
            : undefined;
        for (const [sessionId, entry] of this.#boundSessions) {
            if (sessionId === resolvedExclude || sessionId === excludeSessionId) continue;
            const metaPlurnk = { ...entry.plurnkMeta };
            delete metaPlurnk.reference;
            delete metaPlurnk.create;

            const resumeWithReplay = async (
                replayFrom: ResumeSessionRequest["replayFrom"],
            ): Promise<ResumeSessionResponse> => {
                return await conn.agent.request(methods.agent.session.resume, {
                    sessionId,
                    cwd: entry.cwd,
                    ...(replayFrom !== undefined ? { replayFrom } : {}),
                    ...(Object.keys(metaPlurnk).length > 0 ? { _meta: { plurnk: metaPlurnk } } : {}),
                });
            };

            if (this.#replayOnReconnect === "start") {
                await resumeWithReplay({ type: "start" });
            } else if (this.#replayOnReconnect === "cursor" && entry.latestCursorId !== null) {
                try {
                    await resumeWithReplay({ type: "_plurnk_cursor", cursorId: entry.latestCursorId });
                } catch {
                    entry.latestCursorId = null;
                    await resumeWithReplay(undefined);
                }
            } else {
                await resumeWithReplay(undefined);
            }
        }
    }

    async #ensureConnection(options?: { readonly excludeSessionId?: string }): Promise<ClientConnection> {
        if (this.#connection !== null && !this.#connection.signal.aborted) {
            return this.#connection;
        }
        if (this.#explicitlyClosed) {
            throw new Error("PlurnkAcpClient is closed.");
        }
        if (this.#reconnectPromise !== null) {
            return await this.#reconnectPromise;
        }
        const wasConnected = this.#hasConnected;
        this.#reconnectPromise = (async () => {
            this.#connection = null;
            this.#initResponse = null;
            await this.connect();
            const conn = this.#connection;
            if (conn === null) {
                throw new Error("PlurnkAcpClient failed to establish connection.");
            }
            if (wasConnected && this.#boundSessions.size > 0) {
                await this.#reconnectTrackedSessions(conn, options?.excludeSessionId);
            }
            return conn;
        })();
        try {
            return await this.#reconnectPromise;
        } finally {
            this.#reconnectPromise = null;
        }
    }

    async #withAutoReconnect<T>(
        fn: (conn: ClientConnection) => Promise<T>,
        options?: { readonly excludeSessionId?: string; readonly retryOnMidFlightAbort?: boolean },
    ): Promise<T> {
        const conn = await this.#ensureConnection(options);
        let updatesDuringCall = 0;
        const off = this.onSessionUpdate(() => {
            updatesDuringCall += 1;
        });
        try {
            const out = await fn(conn);
            this.#hibernating = null;
            this.#wakeHibernatedWatchers();
            return out;
        } catch (err) {
            if (options?.retryOnMidFlightAbort === false && conn.signal.aborted) {
                throw err;
            }
            const classification = classifyPreFlightDisconnect(err, conn.signal);
            const isStalePreFlight = updatesDuringCall === 0 && classification.staleConnection;
            if (!isStalePreFlight || this.#explicitlyClosed) {
                throw err;
            }
            if (classification.credentialInvalid && this.#options.onUnauthorized !== undefined) {
                const refreshed = await this.#options.onUnauthorized(err);
                if (!refreshed) throw err;
            }
            if (this.#connection === conn) {
                this.#connection = null;
                this.#initResponse = null;
            }
            const reconnected = await this.#ensureConnection(options);
            return await fn(reconnected);
        } finally {
            off();
        }
    }

    #resolveTrackedSessionId(sessionId: string): string {
        return this.#sessionAliases.get(sessionId) ?? sessionId;
    }

    #dropTrackedSession(sessionId: string): string {
        const canonicalId = this.#resolveTrackedSessionId(sessionId);
        this.#boundSessions.delete(canonicalId);
        this.#boundSessions.delete(sessionId);
        this.#observedCursors.delete(canonicalId);
        this.#observedCursors.delete(sessionId);
        this.#sessionAliases.delete(sessionId);
        for (const [alias, target] of this.#sessionAliases) {
            if (target === canonicalId) {
                this.#sessionAliases.delete(alias);
            }
        }
        return canonicalId;
    }

    #trackBoundSession(sessionId: string, cwd: string, rawMeta: unknown, requestedSessionId?: string): void {
        const existing = this.#boundSessions.get(sessionId);
        const priorAliasRecord = requestedSessionId !== undefined && requestedSessionId !== sessionId
            ? this.#boundSessions.get(requestedSessionId)
            : undefined;
        if (requestedSessionId !== undefined && requestedSessionId !== sessionId) {
            this.#sessionAliases.set(requestedSessionId, sessionId);
            this.#boundSessions.delete(requestedSessionId);
        }
        const nextPlurnk: Record<string, unknown> = {
            ...priorAliasRecord?.plurnkMeta,
            ...existing?.plurnkMeta,
        };
        if (isRecord(rawMeta) && isRecord(rawMeta.plurnk)) {
            if (rawMeta.plurnk.interactive !== undefined && rawMeta.plurnk.tools === undefined) {
                delete nextPlurnk.tools;
            }
            for (const key of [
                "control",
                "interactive",
                "tools",
                "bodies",
                "reasoning",
                "projection",
                "window",
                "historyLoops",
                "historyPageChars",
                "descendants",
            ]) {
                if (rawMeta.plurnk[key] !== undefined) {
                    const val = rawMeta.plurnk[key];
                    nextPlurnk[key] = Array.isArray(val) ? [...val] : val;
                }
            }
        }
        const observedForSession = pickNewerAfterCursor(
            this.#observedCursors.get(sessionId),
            requestedSessionId !== undefined ? this.#observedCursors.get(requestedSessionId) : undefined,
        );
        if (observedForSession !== null) {
            this.#observedCursors.set(sessionId, observedForSession);
        }
        const mergedCursor = pickNewerAfterCursor(
            pickNewerAfterCursor(existing?.latestCursorId, priorAliasRecord?.latestCursorId),
            observedForSession,
        );
        this.#boundSessions.set(sessionId, {
            sessionId,
            cwd,
            plurnkMeta: nextPlurnk,
            latestCursorId: mergedCursor,
        });
    }

    async #sendAction<R>(
        kind: string,
        params: unknown,
        target?: AcpActionCallOptions,
    ): Promise<R> {
        const { actor, asActor, ...restTarget } = target ?? {};
        const delegatedActor = actor ?? asActor;
        return await this.#withAutoReconnect((conn) =>
            conn.agent.request<R>("_plurnk/action", {
                ...restTarget,
                ...(delegatedActor !== undefined
                    ? {
                          actor: delegatedActor,
                          _meta: { plurnk: { actor: delegatedActor } },
                      }
                    : {}),
                kind,
                params,
            }),
        );
    }

    async action<K extends PlurnkActionName>(
        kind: K,
        params: PlurnkActionParams<K>,
        target?: AcpActionCallOptions,
    ): Promise<PlurnkActionResult<K>> {
        return await this.#sendAction<PlurnkActionResult<K>>(kind, params, target);
    }

    async newSession(params: NewSessionRequest): Promise<NewSessionResponse> {
        const res = await this.#withAutoReconnect((conn) =>
            conn.agent.request(methods.agent.session.new, params),
        );
        this.#trackBoundSession(res.sessionId, params.cwd, params._meta);
        return res;
    }

    async resumeSession(params: ResumeSessionRequest): Promise<ResumeSessionResponse> {
        const excludeId = this.#resolveTrackedSessionId(params.sessionId);
        const res = await this.#withAutoReconnect(
            (conn) => conn.agent.request(methods.agent.session.resume, params),
            { excludeSessionId: excludeId },
        );
        const canonicalSessionId = resolveCanonicalBoundSessionId(res._meta, params.sessionId);
        this.#trackBoundSession(canonicalSessionId, params.cwd, params._meta, params.sessionId);
        return res;
    }

    async ensureSession(options: EnsureSessionOptions): Promise<EnsureSessionResponse> {
        const plurnkMeta: Record<string, unknown> = {
            ...(options.workspaceId !== undefined ? { workspaceId: options.workspaceId } : {}),
            ...(options.workspaceName !== undefined ? { workspaceName: options.workspaceName } : {}),
            ...(options.sessionName !== undefined ? { sessionName: options.sessionName } : {}),
            ...(options.projectRoot !== undefined ? { projectRoot: options.projectRoot } : {}),
            ...(options.reference !== undefined ? { reference: options.reference } : {}),
            ...(options.persona !== undefined ? { persona: options.persona } : {}),
            ...(options.scopes !== undefined ? { scopes: [...options.scopes] } : {}),
            ...(options.visibility !== undefined ? { visibility: options.visibility } : {}),
            ...(options.attenuate !== undefined ? { attenuate: options.attenuate } : {}),
            ...(options.control !== undefined ? { control: options.control } : {}),
            ...(options.interactive !== undefined ? { interactive: options.interactive } : {}),
            ...(options.tools !== undefined ? { tools: [...options.tools] } : {}),
            ...(options.activate !== undefined ? { activate: options.activate } : {}),
            ...(options.bodies !== undefined ? { bodies: options.bodies } : {}),
            ...(options.reasoning !== undefined ? { reasoning: options.reasoning } : {}),
            ...(options.projection !== undefined ? { projection: options.projection } : {}),
            ...(options.window !== undefined ? { window: options.window } : {}),
            ...(options.historyLoops !== undefined ? { historyLoops: options.historyLoops } : {}),
            ...(options.historyPageChars !== undefined ? { historyPageChars: options.historyPageChars } : {}),
        };
        const common = {
            cwd: options.cwd,
            ...(options.configOptions !== undefined ? { configOptions: options.configOptions } : {}),
            ...(options.systemPrompt !== undefined ? { systemPrompt: options.systemPrompt } : {}),
            ...(options.additionalDirectories !== undefined ? { additionalDirectories: options.additionalDirectories } : {}),
            ...(options.mcpServers !== undefined ? { mcpServers: options.mcpServers } : {}),
        };
        if (options.sessionId !== undefined && options.reference === undefined) {
            const resumed = await this.resumeSession({
                ...common,
                sessionId: options.sessionId,
                ...(options.replayFrom !== undefined ? { replayFrom: options.replayFrom } : {}),
                _meta: {
                    plurnk: {
                        ...plurnkMeta,
                        create: true,
                    },
                },
            });
            return {
                ...resumed,
                sessionId: resolveCanonicalBoundSessionId(resumed._meta, options.sessionId),
            };
        }
        const created = await this.newSession({
            ...common,
            ...(Object.keys(plurnkMeta).length > 0 ? { _meta: { plurnk: plurnkMeta } } : {}),
        });
        if (options.replayFrom !== undefined) {
            const resumePlurnkMeta = { ...plurnkMeta };
            delete resumePlurnkMeta.reference;
            delete resumePlurnkMeta.create;
            const resumed = await this.resumeSession({
                cwd: options.cwd,
                sessionId: created.sessionId,
                replayFrom: options.replayFrom,
                ...(Object.keys(resumePlurnkMeta).length > 0 ? { _meta: { plurnk: resumePlurnkMeta } } : {}),
            });
            return {
                ...resumed,
                sessionId: created.sessionId,
            };
        }
        return created;
    }

    async forkSession(params: ForkSessionRequest): Promise<ForkSessionResponse> {
        const res = await this.#withAutoReconnect((conn) =>
            conn.agent.request(methods.agent.session.fork, params),
        );
        this.#trackBoundSession(res.sessionId, params.cwd, params._meta);
        return res;
    }

    async rewindSession(params: RewindSessionRequest): Promise<RewindSessionResponse> {
        return await this.#withAutoReconnect((conn) =>
            conn.agent.request(methods.agent.session.rewind, params),
        );
    }

    async closeSession(params: CloseSessionRequest): Promise<CloseSessionResponse> {
        const canonicalId = this.#dropTrackedSession(params.sessionId);
        return await this.#withAutoReconnect(
            (conn) => conn.agent.request(methods.agent.session.close, params),
            { excludeSessionId: canonicalId },
        );
    }

    async listSessions(params: ListSessionsRequest = {}): Promise<ListSessionsResponse> {
        return await this.#withAutoReconnect((conn) =>
            conn.agent.request(methods.agent.session.list, params),
        );
    }

    async archiveSession(params: ArchiveSessionRequest): Promise<ArchiveSessionResponse> {
        const canonicalId = this.#dropTrackedSession(params.sessionId);
        return await this.#withAutoReconnect(
            (conn) => conn.agent.request(methods.agent.session.archive, params),
            { excludeSessionId: canonicalId },
        );
    }

    async unarchiveSession(params: UnarchiveSessionRequest): Promise<UnarchiveSessionResponse> {
        return await this.#withAutoReconnect((conn) =>
            conn.agent.request(methods.agent.session.unarchive, params),
        );
    }

    async deleteSession(params: DeleteSessionRequest): Promise<DeleteSessionResponse> {
        const canonicalId = this.#dropTrackedSession(params.sessionId);
        return await this.#withAutoReconnect(
            (conn) => conn.agent.request(methods.agent.session.delete, params),
            { excludeSessionId: canonicalId },
        );
    }

    async sessionOptions(params: SessionOptionsRequest): Promise<SessionOptionsResponse> {
        return await this.#withAutoReconnect((conn) =>
            conn.agent.request(methods.agent.session.options, params),
        );
    }

    async sessionStatus(params: SessionStatusRequest): Promise<SessionStatusResponse> {
        return await this.#withAutoReconnect((conn) =>
            conn.agent.request(methods.agent.session.status, params),
        );
    }

    async setSessionTitle(params: SetSessionTitleRequest): Promise<SetSessionTitleResponse> {
        return await this.#withAutoReconnect((conn) =>
            conn.agent.request(methods.agent.session.setTitle, params),
        );
    }

    async setConfigOption(params: SetSessionConfigOptionRequest): Promise<SetSessionConfigOptionResponse> {
        return await this.#withAutoReconnect((conn) =>
            conn.agent.request(methods.agent.session.setConfigOption, params),
        );
    }

    async prompt(
        params: PromptRequest,
        options?: { readonly retryOnMidFlightAbort?: boolean },
    ): Promise<PromptResponse> {
        const res = await this.#withAutoReconnect(
            (conn) => conn.agent.request(methods.agent.session.prompt, params),
            options,
        );
        if (isRecord(params._meta) && isRecord(params._meta.plurnk) && params._meta.plurnk.control !== false) {
            const p = params._meta.plurnk;
            if (p.interactive !== undefined || p.tools !== undefined) {
                const canonicalId = this.#resolveTrackedSessionId(params.sessionId);
                const tracked = this.#boundSessions.get(canonicalId);
                if (tracked !== undefined) {
                    this.#trackBoundSession(canonicalId, tracked.cwd, {
                        plurnk: {
                            ...(p.control !== undefined ? { control: p.control } : {}),
                            ...(p.interactive !== undefined ? { interactive: p.interactive } : {}),
                            ...(p.tools !== undefined ? { tools: p.tools } : {}),
                        },
                    });
                }
            }
        }
        return res;
    }

    async cancelSession(params: CancelSessionNotification): Promise<void> {
        const conn = await this.#ensureConnection();
        await conn.agent.notify(methods.agent.session.cancel, params);
    }

    async cancelToolCall(params: CancelToolCallRequest): Promise<CancelToolCallResponse> {
        return await this.#withAutoReconnect((conn) =>
            conn.agent.request(methods.agent.toolCall.cancel, params),
        );
    }

    async cancelTerminal(params: CancelTerminalRequest): Promise<CancelTerminalResponse> {
        return await this.#withAutoReconnect((conn) =>
            conn.agent.request(methods.agent.terminal.cancel, params),
        );
    }

    async listProviders(params: ListProvidersRequest = {}): Promise<ListProvidersResponse> {
        return await this.#withAutoReconnect((conn) =>
            conn.agent.request(methods.agent.providers.list, params),
        );
    }

    async authStatus(): Promise<AuthStatusResponse> {
        return await this.#withAutoReconnect((conn) =>
            conn.agent.request(methods.agent.auth.status, {}),
        );
    }

    async logout(): Promise<LogoutAuthResponse> {
        return await this.#withAutoReconnect((conn) =>
            conn.agent.request(methods.agent.auth.logout, {}),
        );
    }

    #httpHost(): PlurnkClientHttpHost {
        return {
            url: this.#options.url,
            fetchWithAuth: (url, init) => this.#fetchWithAuth(url, init),
            resolveTrackedSessionId: (sessionId) => this.#resolveTrackedSessionId(sessionId),
        };
    }

    entryUrl(options: EntryUrlOptions): string {
        return buildEntryUrl(this.#options.url, options);
    }

    readEntry(options: ReadEntryOptions): Promise<ReadEntryResponse> {
        return readEntryHttp(this.#httpHost(), options);
    }

    writeEntry(options: WriteEntryOptions): Promise<ClientEntryWriteResult> {
        return writeEntryHttp(this.#httpHost(), options);
    }

    deleteEntry(options: DeleteEntryOptions): Promise<ClientEntryDeleteResult> {
        return deleteEntryHttp(this.#httpHost(), options);
    }

    readMessages(options: ReadMessagesOptions): Promise<ReadMessagesResult> {
        return readMessagesHttp(this.#httpHost(), options);
    }

    watch(options: PlurnkWatchOptions = {}): PlurnkWatchSubscription {
        return createWatchSubscription(
            {
                options: this.#options,
                passive: this.#passive,
                isExplicitlyClosed: () => this.#explicitlyClosed,
                fetchImpl: this.#fetchImpl,
                recordHibernating: (payload) => this.#recordHibernating(payload),
                activeWatchers: this.#activeWatchers,
            },
            options,
        );
    }

    createActorSession(options?: PlurnkActorSessionOptions): PlurnkActorSession {
        return new PlurnkActorSession(this, options);
    }
}

