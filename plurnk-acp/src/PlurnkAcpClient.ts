// {§acp-daemon-client} {§acp-proposal-resolve} {§acp-history-window} Runtime-neutral ACP v2 daemon client
// supporting Streamable HTTP and WebSocket (`?passive=1`), typed `_plurnk/action` calls, bound-session
// `_plurnk_cursor` resume across reconnects, GateController handles, and `service/hibernating` awareness.
import {
    MemoryAcpCookieStore,
    createHttpStream,
    type AcpCookieStore,
} from "@agentclientprotocol/sdk/experimental/http-client";
import {
    client as createRawAcpClient,
    methods,
    PROTOCOL_VERSION,
    type ArchiveSessionRequest,
    type ArchiveSessionResponse,
    type AuthStatusResponse,
    type AuthStatusUpdateNotification,
    type CancelSessionNotification,
    type CancelTerminalRequest,
    type CancelTerminalResponse,
    type CancelToolCallRequest,
    type CancelToolCallResponse,
    type ClientCapabilities,
    type ClientConnection,
    type CloseSessionRequest,
    type CloseSessionResponse,
    type CreateElicitationRequest,
    type CreateElicitationResponse,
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
    type RequestPermissionRequest,
    type RequestPermissionResponse,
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
import {
    createWebSocketStream,
    type WebSocketConstructor,
    type WebSocketLike,
} from "@agentclientprotocol/sdk/experimental/ws-client";
import {
    isRecord,
    type ServiceHibernatingNotification,
} from "@plurnk/plurnk-contracts";
import type {
    AcpActionTargetParams,
    PlurnkActionName,
    PlurnkActionParams,
    PlurnkActionResult,
} from "./client.ts";
import {
    ElicitationGateController,
    PermissionGateController,
    type PlurnkGateController,
} from "./client-gates.ts";

export type AcpTransportPreference = "auto" | "http" | "websocket";
export type ReconnectReplayMode = "cursor" | "start" | "none";
export type AcpClientStream = ReturnType<typeof createHttpStream>;

export interface PlurnkAcpClientOptions {
    readonly url: string;
    readonly transport?: AcpTransportPreference;
    readonly passive?: boolean;
    readonly replayOnReconnect?: ReconnectReplayMode;
    readonly token?: string;
    readonly getToken?: () => string | null | undefined | Promise<string | null | undefined>;
    readonly headers?: Readonly<Record<string, string>>;
    readonly getHeaders?: () => Readonly<Record<string, string>> | Promise<Readonly<Record<string, string>>>;
    readonly onUnauthorized?: (error: unknown) => boolean | Promise<boolean>;
    readonly fetch?: typeof globalThis.fetch;
    readonly WebSocket?: WebSocketConstructor;
    readonly cookieStore?: AcpCookieStore;
    readonly streamWrapper?: (stream: AcpClientStream) => AcpClientStream;
    readonly clientInfo?: {
        readonly name: string;
        readonly title?: string;
        readonly version: string;
    };
    readonly capabilities?: ClientCapabilities;
    readonly onSessionUpdate?: (notification: UpdateSessionNotification) => void | Promise<void>;
    readonly onAuthStatusUpdate?: (notification: AuthStatusUpdateNotification) => void | Promise<void>;
    readonly onDisconnect?: (info: { readonly hibernating: ServiceHibernatingNotification | null }) => void | Promise<void>;
    readonly onHibernating?: (payload: ServiceHibernatingNotification) => void | Promise<void>;
    readonly onGate?: (gate: PlurnkGateController) => void | Promise<void>;
    readonly onPermissionGate?: (gate: PermissionGateController) => void | Promise<void>;
    readonly onElicitationGate?: (gate: ElicitationGateController) => void | Promise<void>;
    readonly onPermissionRequest?: (
        request: RequestPermissionRequest,
        signal: AbortSignal,
    ) => Promise<RequestPermissionResponse>;
    readonly onElicitationRequest?: (
        request: CreateElicitationRequest,
        signal: AbortSignal,
    ) => Promise<CreateElicitationResponse>;
}

export interface EnsureSessionOptions {
    readonly cwd: string;
    readonly sessionId?: string;
    readonly workspaceId?: number;
    readonly workspaceName?: string;
    readonly sessionName?: string;
    readonly projectRoot?: string | null;
    readonly reference?: string | { readonly namespace?: string; readonly reference: string };
    readonly control?: boolean;
    readonly interactive?: boolean;
    readonly activate?: boolean;
    readonly bodies?: "inline" | "link";
    readonly reasoning?: "inline" | "link";
    readonly projection?: "all" | "messages";
    readonly window?: boolean;
    readonly historyLoops?: number;
    readonly historyPageChars?: number;
    readonly replayFrom?: ResumeSessionRequest["replayFrom"];
    readonly configOptions?: NewSessionRequest["configOptions"];
    readonly systemPrompt?: NewSessionRequest["systemPrompt"];
    readonly additionalDirectories?: NewSessionRequest["additionalDirectories"];
    readonly mcpServers?: NewSessionRequest["mcpServers"];
}

export type EnsureSessionResponse = (NewSessionResponse | ResumeSessionResponse) & {
    readonly sessionId: string;
};

interface TrackedSessionRecord {
    readonly sessionId: string;
    readonly cwd: string;
    readonly plurnkMeta: Record<string, unknown>;
    latestCursorId: string | null;
}

export const normalizeAcpUrl = (
    rawUrl: string,
    options?: { readonly passive?: boolean },
): string => {
    const parsed = new URL(rawUrl);
    if (parsed.pathname === "" || parsed.pathname === "/") {
        parsed.pathname = "/acp";
    }
    if (options?.passive === true) {
        parsed.searchParams.set("passive", "1");
    }
    return parsed.toString();
};

export const toAcpWebSocketUrl = (
    rawUrl: string,
    options?: { readonly passive?: boolean },
): string => {
    const parsed = new URL(normalizeAcpUrl(rawUrl, options));
    if (parsed.protocol === "http:") parsed.protocol = "ws:";
    else if (parsed.protocol === "https:") parsed.protocol = "wss:";
    return parsed.toString();
};

const toAcpHttpUrl = (
    rawUrl: string,
    options?: { readonly passive?: boolean },
): string => {
    const parsed = new URL(normalizeAcpUrl(rawUrl, options));
    if (parsed.protocol === "ws:") parsed.protocol = "http:";
    else if (parsed.protocol === "wss:") parsed.protocol = "https:";
    return parsed.toString();
};

const CREDENTIAL_PROBLEM_CODES = new Set([
    "acp/http/bearer-token-invalid",
    "bearer-token-invalid",
]);

const CREDENTIAL_PROBLEM_TYPES = new Set([
    "https://problems.plurnk.xyz/acp/http/bearer-token-invalid",
    "https://problems.plurnk.xyz/acp/bearer-token-invalid",
]);

const isCredentialProblemRecord = (rec: Readonly<Record<string, unknown>>): boolean =>
    (typeof rec.code === "string" && CREDENTIAL_PROBLEM_CODES.has(rec.code))
    || (typeof rec.type === "string" && CREDENTIAL_PROBLEM_TYPES.has(rec.type));

export const classifyPreFlightDisconnect = (
    err: unknown,
    connSignal?: AbortSignal,
): { readonly staleConnection: boolean; readonly credentialInvalid: boolean } => {
    if (!isRecord(err)) {
        return { staleConnection: false, credentialInvalid: false };
    }
    const directStatus = typeof err.status === "number" ? err.status : undefined;
    const dataRec = isRecord(err.data) ? err.data : undefined;
    const dataStatus = typeof dataRec?.status === "number" ? dataRec.status : undefined;
    const status = directStatus ?? dataStatus;

    if (status === 409) {
        return { staleConnection: false, credentialInvalid: false };
    }

    let bodyRec: Record<string, unknown> | undefined;
    if (typeof err.body === "string" && err.body.trim().startsWith("{")) {
        try {
            const parsed: unknown = JSON.parse(err.body);
            if (isRecord(parsed)) bodyRec = parsed;
        } catch {
            // Non-JSON response body
        }
    } else if (isRecord(err.body)) {
        bodyRec = err.body;
    }

    const credentialInvalid =
        status === 401
        || (dataRec !== undefined && isCredentialProblemRecord(dataRec))
        || (bodyRec !== undefined && isCredentialProblemRecord(bodyRec));
    if (credentialInvalid) {
        return { staleConnection: true, credentialInvalid: true };
    }

    const dataType = typeof dataRec?.type === "string" ? dataRec.type : undefined;
    const isDomainProblem =
        dataType !== undefined && !dataType.startsWith("https://problems.plurnk.xyz/acp/http/");
    if (isDomainProblem) {
        return { staleConnection: false, credentialInvalid: false };
    }

    if (directStatus === 404 || (dataStatus === 404 && !isDomainProblem)) {
        return { staleConnection: true, credentialInvalid: false };
    }

    if (typeof err.code === "number" && !connSignal?.aborted) {
        return { staleConnection: false, credentialInvalid: false };
    }

    if (
        connSignal?.aborted === true
        || (err.code === undefined && status === undefined && err.message === "ACP HTTP stream is closed")
    ) {
        return { staleConnection: true, credentialInvalid: false };
    }

    return { staleConnection: false, credentialInvalid: false };
};

const extractBearerToken = (headers: Readonly<Record<string, string>>): string | null => {
    const raw = headers.Authorization ?? headers.authorization;
    if (typeof raw !== "string") return null;
    const match = /^Bearer\s+(\S+)$/iu.exec(raw.trim());
    return match !== null ? match[1] : null;
};

const isWebSocketLike = (value: unknown): value is WebSocketLike =>
    isRecord(value) && typeof value.send === "function" && typeof value.close === "function";

const instantiateGlobalWebSocket = (
    url: string,
    protocols?: string | string[],
    options?: { headers?: Record<string, string> },
): WebSocketLike => {
    const WsGlobal = globalThis.WebSocket;
    if (typeof WsGlobal !== "function") {
        throw new Error("No WebSocket implementation found on globalThis; pass options.WebSocket.");
    }
    const protoList =
        protocols === undefined
            ? []
            : Array.isArray(protocols)
              ? [...protocols]
              : [protocols];
    const headers = options?.headers;
    const hasHeaders = headers !== undefined && Object.keys(headers).length > 0;
    const isBrowserDom = typeof document === "object" && document !== null;

    if (isBrowserDom) {
        if (hasHeaders) {
            const bearer = extractBearerToken(headers);
            if (bearer !== null) {
                const subprotocols = protoList.length > 0 ? protoList : ["acp"];
                const tokenProto = `bearer.${bearer}`;
                if (!subprotocols.includes(tokenProto)) {
                    subprotocols.push(tokenProto);
                }
                return new WsGlobal(url, subprotocols);
            }
        }
        return protoList.length > 0 ? new WsGlobal(url, protoList) : new WsGlobal(url);
    }

    if (hasHeaders) {
        const wsInit: Record<string, unknown> = {
            ...(protoList.length > 0 ? { protocols: protoList } : {}),
            headers,
        };
        const constructed: unknown = Reflect.construct(WsGlobal, [url, wsInit]);
        if (!isWebSocketLike(constructed)) {
            throw new Error("Constructed WebSocket does not implement WebSocketLike.");
        }
        return constructed;
    }
    return protoList.length > 0 ? new WsGlobal(url, protoList) : new WsGlobal(url);
};

const createRuntimeWebSocketConstructor = (): WebSocketConstructor => {
    return class RuntimeWebSocket implements WebSocketLike {
        readonly #inner: WebSocketLike;

        constructor(
            url: string,
            protocols?: string | string[],
            options?: { headers?: Record<string, string> },
        ) {
            this.#inner = instantiateGlobalWebSocket(url, protocols, options);
        }

        get readyState(): number | undefined {
            return this.#inner.readyState;
        }

        get bufferedAmount(): number | undefined {
            return this.#inner.bufferedAmount;
        }

        send(data: string): void {
            this.#inner.send(data);
        }

        close(code?: number, reason?: string): void {
            this.#inner.close(code, reason);
        }

        addEventListener(type: string, listener: (event: unknown) => void): void {
            this.#inner.addEventListener?.(type, listener);
        }

        removeEventListener(type: string, listener: (event: unknown) => void): void {
            this.#inner.removeEventListener?.(type, listener);
        }
    };
};

const ROOT_COORDINATE_PATTERN = /^[1-9]\d*\/[1-9]\d*\/[1-9]\d*$/u;

const parseAfterCursorTuple = (cursorId: string): readonly [number, number, number] | null => {
    if (!cursorId.startsWith("after:")) return null;
    const coord = cursorId.slice("after:".length);
    if (!ROOT_COORDINATE_PATTERN.test(coord)) return null;
    const parts = coord.split("/");
    return [Number(parts[0]), Number(parts[1]), Number(parts[2])];
};

const clampCursorAfterRewind = (
    current: string | null | undefined,
    rewoundCursorId: string,
): string | null => {
    if (current === null || current === undefined) return null;
    if (rewoundCursorId.startsWith("before:")) {
        const cutCoord = rewoundCursorId.slice("before:".length);
        if (!ROOT_COORDINATE_PATTERN.test(cutCoord)) return null;
        const cutParts = cutCoord.split("/");
        const cutTuple: readonly [number, number, number] = [
            Number(cutParts[0]),
            Number(cutParts[1]),
            Number(cutParts[2]),
        ];
        const curTuple = parseAfterCursorTuple(current);
        if (curTuple === null) return null;
        const cmp = (curTuple[0] - cutTuple[0]) || (curTuple[1] - cutTuple[1]) || (curTuple[2] - cutTuple[2]);
        return cmp < 0 ? current : null;
    }
    const rewoundTuple = parseAfterCursorTuple(rewoundCursorId);
    const curTuple = parseAfterCursorTuple(current);
    if (rewoundTuple === null || curTuple === null) return null;
    const cmp = (curTuple[0] - rewoundTuple[0]) || (curTuple[1] - rewoundTuple[1]) || (curTuple[2] - rewoundTuple[2]);
    return cmp <= 0 ? current : rewoundCursorId;
};

const pickNewerAfterCursor = (current: string | null | undefined, candidate: string | null | undefined): string | null => {
    if (candidate === null || candidate === undefined) return current ?? null;
    if (current === null || current === undefined) return candidate;
    const curTuple = parseAfterCursorTuple(current);
    const nextTuple = parseAfterCursorTuple(candidate);
    if (nextTuple === null) return current;
    if (curTuple === null) return candidate;
    const cmp = (nextTuple[0] - curTuple[0]) || (nextTuple[1] - curTuple[1]) || (nextTuple[2] - curTuple[2]);
    return cmp >= 0 ? candidate : current;
};

const extractAfterCursorFromUpdate = (update: UpdateSessionNotification["update"]): string | null => {
    if (
        update.sessionUpdate === "cursor_update"
        && typeof update.cursorId === "string"
        && parseAfterCursorTuple(update.cursorId) !== null
    ) {
        return update.cursorId;
    }
    if (update.sessionUpdate === "user_message_chunk" || update.sessionUpdate === "agent_message_chunk") {
        const meta = update._meta;
        if (
            isRecord(meta)
            && isRecord(meta.plurnk)
            && typeof meta.plurnk.coordinate === "string"
            && ROOT_COORDINATE_PATTERN.test(meta.plurnk.coordinate)
        ) {
            return `after:${meta.plurnk.coordinate}`;
        }
    }
    return null;
};

const resolveCanonicalBoundSessionId = (meta: unknown, fallbackSessionId: string): string =>
    isRecord(meta)
    && isRecord(meta.plurnk)
    && isRecord(meta.plurnk.workspace)
    && typeof meta.plurnk.workspace.id === "number"
    && isRecord(meta.plurnk.session)
    && typeof meta.plurnk.session.name === "string"
        ? `${meta.plurnk.workspace.id}#${meta.plurnk.session.name}`
        : fallbackSessionId;

const extractHibernatingTelemetry = (update: UpdateSessionNotification["update"]): ServiceHibernatingNotification | null => {
    if (update.sessionUpdate !== "_plurnk_telemetry") return null;
    const meta = update._meta;
    if (!isRecord(meta) || !isRecord(meta.plurnk) || !isRecord(meta.plurnk.hibernating)) return null;
    const hib = meta.plurnk.hibernating;
    if (typeof hib.idleSince !== "string") return null;
    const nextWakeAt = typeof hib.nextWakeAt === "string" ? hib.nextWakeAt : null;
    return { idleSince: hib.idleSince, nextWakeAt };
};

export class PlurnkAcpClient {
    readonly #options: PlurnkAcpClientOptions;
    readonly #passive: boolean;
    readonly #transportPref: AcpTransportPreference;
    readonly #replayOnReconnect: ReconnectReplayMode;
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

    constructor(options: PlurnkAcpClientOptions) {
        this.#options = options;
        this.#passive = options.passive === true;
        this.#transportPref = options.transport ?? "auto";
        this.#replayOnReconnect = options.replayOnReconnect ?? "cursor";
        this.#cookieStore = options.cookieStore ?? new MemoryAcpCookieStore();
        this.#fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
        this.#wsConstructor = options.WebSocket ?? createRuntimeWebSocketConstructor();
        this.#permissionHandler = options.onPermissionRequest;
        this.#elicitationHandler = options.onElicitationRequest;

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
        const dynamicHeaders = this.#options.getHeaders !== undefined ? await this.#options.getHeaders() : {};
        const dynamicToken = this.#options.getToken !== undefined ? await this.#options.getToken() : this.#options.token;
        const headers: Record<string, string> = {
            ...this.#options.headers,
            ...dynamicHeaders,
        };
        if (
            typeof dynamicToken === "string"
            && dynamicToken.length > 0
            && headers.Authorization === undefined
            && headers.authorization === undefined
        ) {
            headers.Authorization = `Bearer ${dynamicToken}`;
        }
        return headers;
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
        const first = await this.#fetchImpl(input, await mergeInit());
        if (first.status !== 401 || this.#options.onUnauthorized === undefined) {
            return first;
        }
        const refreshed = await this.#options.onUnauthorized({ status: 401 });
        if (!refreshed) return first;
        return await this.#fetchImpl(input, await mergeInit());
    }

    #supportsElicitation(): boolean {
        return (
            this.#elicitationHandler !== undefined
            || this.#elicitationGateListeners.size > 0
            || this.#gateListeners.size > 0
        );
    }

    async connect(): Promise<InitializeResponse> {
        if (this.#connection !== null && !this.#connection.signal.aborted && this.#initResponse !== null) {
            return this.#initResponse;
        }
        this.#explicitlyClosed = false;
        this.#hibernating = null;

        const targetUrl = this.url;
        const parsedUrl = new URL(targetUrl);
        const useWebSocket = parsedUrl.protocol === "ws:" || parsedUrl.protocol === "wss:";
        const initialHeaders = await this.#resolveHeaders();

        const clientInfo = this.#options.clientInfo ?? {
            name: "@plurnk/plurnk-acp-client",
            version: "1.0.0",
        };
        const app = createRawAcpClient({ name: clientInfo.name });
        let activeConn: ClientConnection | null = null;

        let updateChain = Promise.resolve();
        app.onNotification(methods.client.session.update, (ctx) => {
            const { sessionId, update } = ctx.params;
            const resolvedSessionId = this.#resolveTrackedSessionId(sessionId);
            if (update.sessionUpdate === "session_rewound" && typeof update.cursorId === "string") {
                const clamped = clampCursorAfterRewind(this.#observedCursors.get(sessionId), update.cursorId);
                if (clamped === null) this.#observedCursors.delete(sessionId);
                else this.#observedCursors.set(sessionId, clamped);
                if (resolvedSessionId !== sessionId) {
                    const clampedResolved = clampCursorAfterRewind(
                        this.#observedCursors.get(resolvedSessionId),
                        update.cursorId,
                    );
                    if (clampedResolved === null) this.#observedCursors.delete(resolvedSessionId);
                    else this.#observedCursors.set(resolvedSessionId, clampedResolved);
                }
                const tracked = this.#boundSessions.get(resolvedSessionId);
                if (tracked !== undefined) {
                    tracked.latestCursorId = clampCursorAfterRewind(tracked.latestCursorId, update.cursorId);
                }
            }
            const candidateCursor = extractAfterCursorFromUpdate(update);
            if (candidateCursor !== null) {
                const nextObserved = pickNewerAfterCursor(this.#observedCursors.get(sessionId), candidateCursor);
                if (nextObserved !== null) {
                    this.#observedCursors.set(sessionId, nextObserved);
                }
                if (resolvedSessionId !== sessionId) {
                    const nextCanonicalObserved = pickNewerAfterCursor(
                        this.#observedCursors.get(resolvedSessionId),
                        candidateCursor,
                    );
                    if (nextCanonicalObserved !== null) {
                        this.#observedCursors.set(resolvedSessionId, nextCanonicalObserved);
                    }
                }
                const tracked = this.#boundSessions.get(resolvedSessionId);
                if (tracked !== undefined) {
                    tracked.latestCursorId = pickNewerAfterCursor(tracked.latestCursorId, candidateCursor);
                }
            }
            const hib = extractHibernatingTelemetry(update);
            if (hib !== null) {
                this.#hibernating = hib;
                for (const listener of this.#hibernatingListeners) {
                    void Promise.resolve(listener(hib)).catch(() => undefined);
                }
            }
            updateChain = updateChain
                .then(async () => {
                    for (const listener of this.#updateListeners) {
                        await listener(ctx.params);
                    }
                })
                .catch(() => undefined);
            return updateChain;
        });

        app.onNotification(methods.client.auth.statusUpdate, async (ctx) => {
            for (const listener of this.#authStatusListeners) {
                await listener(ctx.params);
            }
        });

        app.onNotification(methods.client.elicitation.complete, ({ params }) => {
            const existing = this.#elicitationGates.get(params.elicitationId);
            if (existing !== undefined) {
                existing.completeExternally();
            }
        });

        app.onRequest(methods.client.session.requestPermission, async (ctx): Promise<RequestPermissionResponse> => {
            if (this.#permissionHandler !== undefined) {
                return await this.#permissionHandler(ctx.params, ctx.signal);
            }
            if (this.#permissionGateListeners.size === 0 && this.#gateListeners.size === 0) {
                throw new Error("No permission gate handler registered on PlurnkAcpClient.");
            }
            const gate = new PermissionGateController(
                ctx.params,
                ctx.signal,
                () => {
                    if (this.#permissionGates.get(gate.id) === gate) {
                        this.#permissionGates.delete(gate.id);
                    }
                },
                () => activeConn === null || activeConn.signal.aborted,
            );
            const previous = this.#permissionGates.get(gate.id);
            if (previous !== undefined && previous !== gate) {
                previous.abortOnDisconnect();
            }
            this.#permissionGates.set(gate.id, gate);
            for (const listener of this.#permissionGateListeners) {
                await listener(gate);
            }
            for (const listener of this.#gateListeners) {
                await listener(gate);
            }
            return await gate.responsePromise;
        });

        app.onRequest(methods.client.elicitation.create, async (ctx): Promise<CreateElicitationResponse> => {
            if (this.#elicitationHandler !== undefined) {
                return await this.#elicitationHandler(ctx.params, ctx.signal);
            }
            if (this.#elicitationGateListeners.size === 0 && this.#gateListeners.size === 0) {
                throw new Error("No elicitation gate handler registered on PlurnkAcpClient.");
            }
            const gate = new ElicitationGateController(
                ctx.params,
                ctx.signal,
                () => {
                    if (this.#elicitationGates.get(gate.id) === gate) {
                        this.#elicitationGates.delete(gate.id);
                    }
                },
                () => activeConn === null || activeConn.signal.aborted,
            );
            const previous = this.#elicitationGates.get(gate.id);
            if (previous !== undefined && previous !== gate) {
                previous.abortOnDisconnect();
            }
            this.#elicitationGates.set(gate.id, gate);
            for (const listener of this.#elicitationGateListeners) {
                await listener(gate);
            }
            for (const listener of this.#gateListeners) {
                await listener(gate);
            }
            return await gate.responsePromise;
        });

        const rawStream = useWebSocket
            ? createWebSocketStream(targetUrl, {
                  WebSocket: this.#wsConstructor,
                  headers: initialHeaders,
                  cookieStore: this.#cookieStore,
              })
            : createHttpStream(targetUrl, {
                  fetch: (input, init) => this.#fetchWithAuth(input, init),
                  cookieStore: this.#cookieStore,
              });
        const stream = this.#options.streamWrapper !== undefined
            ? this.#options.streamWrapper(rawStream)
            : rawStream;

        const conn = app.connect(stream);
        activeConn = conn;
        this.#connection = conn;
        void conn.closed.finally(() => {
            if (this.#connection === conn) {
                this.#connection = null;
                this.#initResponse = null;
                for (const gate of [...this.#permissionGates.values()]) {
                    gate.abortOnDisconnect();
                }
                this.#permissionGates.clear();
                for (const gate of [...this.#elicitationGates.values()]) {
                    gate.abortOnDisconnect();
                }
                this.#elicitationGates.clear();
                if (!this.#explicitlyClosed) {
                    const snapshotHibernating = this.#hibernating;
                    for (const listener of this.#disconnectListeners) {
                        void Promise.resolve(listener({ hibernating: snapshotHibernating })).catch(() => undefined);
                    }
                }
            }
        });

        const defaultCapabilities: ClientCapabilities = {
            session: {
                commands: { skill: {} },
                promptSuggestions: {},
                rewind: {},
                ...this.#options.capabilities?.session,
            },
            ...(this.#supportsElicitation()
                ? { elicitation: { form: {}, url: {}, ...this.#options.capabilities?.elicitation } }
                : this.#options.capabilities?.elicitation !== undefined
                  ? { elicitation: this.#options.capabilities.elicitation }
                  : {}),
            ...this.#options.capabilities,
        };

        try {
            const initRes = await conn.agent.request(methods.agent.initialize, {
                protocolVersion: PROTOCOL_VERSION,
                info: clientInfo,
                capabilities: defaultCapabilities,
            });
            this.#initResponse = initRes;
            this.#hasConnected = true;
            return initRes;
        } catch (err) {
            conn.close();
            if (this.#connection === conn) {
                this.#connection = null;
                this.#initResponse = null;
            }
            throw err;
        }
    }

    async wake(): Promise<InitializeResponse> {
        this.#hibernating = null;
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
        options?: { readonly excludeSessionId?: string },
    ): Promise<T> {
        const conn = await this.#ensureConnection(options);
        let updatesDuringCall = 0;
        const off = this.onSessionUpdate(() => {
            updatesDuringCall += 1;
        });
        try {
            return await fn(conn);
        } catch (err) {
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
            for (const key of [
                "control",
                "interactive",
                "bodies",
                "reasoning",
                "projection",
                "window",
                "historyLoops",
                "historyPageChars",
                "descendants",
            ]) {
                if (rawMeta.plurnk[key] !== undefined) {
                    nextPlurnk[key] = rawMeta.plurnk[key];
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

    async action<K extends PlurnkActionName>(
        kind: K,
        params: PlurnkActionParams<K>,
        target?: AcpActionTargetParams,
    ): Promise<PlurnkActionResult<K>> {
        return await this.#withAutoReconnect((conn) =>
            conn.agent.request<PlurnkActionResult<K>>("_plurnk/action", {
                ...(target !== undefined ? target : {}),
                kind,
                params,
            }),
        );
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
            ...(options.control !== undefined ? { control: options.control } : {}),
            ...(options.interactive !== undefined ? { interactive: options.interactive } : {}),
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

    async prompt(params: PromptRequest): Promise<PromptResponse> {
        return await this.#withAutoReconnect((conn) =>
            conn.agent.request(methods.agent.session.prompt, params),
        );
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
}
