// {§acp-daemon-client} {§acp-proposal-resolve} {§acp-history-window} Runtime-neutral ACP v2 daemon client
// supporting Streamable HTTP and WebSocket (`?passive=1`), typed `_plurnk/action` calls, bound-session
// `_plurnk_cursor` resume across reconnects, GateController handles, and `service/hibernating` awareness.
import {
    NotificationsClient,
    resolveClientRequestHeaders,
    type NotificationsClientOptions,
    type NotificationsConnectionState,
    type WatchState,
} from "@plurnk/plurnk-client-kit";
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
    Problems,
    Validator,
    isRecord,
    type ApplicationSessionOverview,
    type ClientEntryDeleteResult,
    type ClientEntryWriteResult,
    type DaemonNotification,
    type ProblemDetails,
    type ScheduleChangedNotification,
    type ServiceHibernatingNotification,
} from "@plurnk/plurnk-contracts";
import type {
    AcpActionCallOptions,
    AcpActionDelegationOptions,
    PlurnkActionName,
    PlurnkActionParams,
    PlurnkActionResult,
} from "./client.ts";
import {
    PlurnkActorSession,
    type PlurnkActorSessionOptions,
} from "./PlurnkActorSession.ts";
import {
    ElicitationGateController,
    PermissionGateController,
    type PlurnkGateController,
} from "./client-gates.ts";

const STARTUP_RETRY_BASE_MS = 50;
const STARTUP_RETRY_MAX_MS = 400;
const STARTUP_TIMEOUT_MS = 5_000;

export type AcpTransportPreference = "auto" | "http" | "websocket";
export type ReconnectReplayMode = "cursor" | "start" | "none";
export type AcpClientStream = ReturnType<typeof createHttpStream>;

export interface PlurnkAcpClientOptions {
    readonly url: string;
    readonly transport?: AcpTransportPreference;
    readonly passive?: boolean;
    readonly replayOnReconnect?: ReconnectReplayMode;
    readonly startupRetryBaseMs?: number;
    readonly startupTimeoutMs?: number;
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
    readonly persona?: string | null;
    readonly scopes?: readonly string[];
    readonly visibility?: "workspace" | "actor";
    readonly attenuate?: boolean;
    readonly control?: boolean;
    readonly interactive?: boolean;
    readonly tools?: readonly string[];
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

export class PlurnkClientHttpError extends Error {
    readonly status: number;
    readonly problem: ProblemDetails;

    constructor(status: number, problem: ProblemDetails) {
        super(problem.detail);
        this.name = "PlurnkClientHttpError";
        this.status = status;
        this.problem = problem;
    }
}

export interface ReadMessagesOptions {
    readonly sessionId: string;
    readonly workspace?: string | number;
    readonly actor?: string;
    readonly projection?: "all" | "messages";
    readonly before?: number;
    readonly after?: number;
    readonly afterCursor?: string;
    readonly loop?: number;
    readonly limit?: number;
    readonly bodies?: "inline" | "link";
    readonly reasoning?: "inline" | "link";
    readonly signal?: AbortSignal;
}

export interface ReadMessagesResult {
    readonly session: string;
    readonly updates: readonly UpdateSessionNotification["update"][];
    readonly history: {
        readonly older?: string;
        readonly newer?: string;
    };
}

export interface EntryUrlOptions {
    readonly workspace?: string | number;
    readonly sessionId?: string | number;
    readonly target: string;
    readonly channel?: string;
    readonly download?: boolean;
}

export interface ReadEntryOptions extends EntryUrlOptions {
    readonly ifNoneMatch?: string;
    readonly signal?: AbortSignal;
}

export type ReadEntryResponse =
    | {
          readonly status: 200;
          readonly notModified: false;
          readonly bytes: Uint8Array;
          readonly text: string;
          readonly contentType: string;
          readonly etag: string | null;
          readonly revision: string | null;
      }
    | {
          readonly status: 304;
          readonly notModified: true;
          readonly etag: string | null;
          readonly revision: string | null;
      };

export interface WriteEntryOptions {
    readonly workspace?: string | number;
    readonly sessionId?: string | number;
    readonly target: string;
    readonly channel?: string;
    readonly body: string | Uint8Array | ArrayBuffer | Blob;
    readonly contentType?: string;
    readonly ifMatch?: string;
    readonly createOnly?: boolean;
    readonly signal?: AbortSignal;
}

export interface DeleteEntryOptions {
    readonly workspace?: string | number;
    readonly sessionId?: string | number;
    readonly target: string;
    readonly channel?: string;
    readonly ifMatch?: string;
    readonly signal?: AbortSignal;
}

export interface PlurnkActorsClient {
    list(params?: PlurnkActionParams<"workspace.actors.list">): Promise<PlurnkActionResult<"workspace.actors.list">>;
    set(params: PlurnkActionParams<"workspace.actors.set">): Promise<PlurnkActionResult<"workspace.actors.set">>;
    patch(params: Omit<PlurnkActionParams<"workspace.actors.set">, "merge">): Promise<PlurnkActionResult<"workspace.actors.set">>;
    remove(params: PlurnkActionParams<"workspace.actors.remove">): Promise<PlurnkActionResult<"workspace.actors.remove">>;
    setPolicy(
        policy: "open" | "closed",
        options?: { readonly workspace?: string; readonly workspaceId?: number; readonly cwd?: string },
    ): Promise<PlurnkActionResult<"workspace.config.set">>;
}

export interface PlurnkPersonasClient {
    profiles(
        params?: PlurnkActionParams<"workspace.personas.profiles"> & AcpActionDelegationOptions,
        options?: AcpActionDelegationOptions,
    ): Promise<PlurnkActionResult<"workspace.personas.profiles">>;
    list(params?: PlurnkActionParams<"workspace.personas.list">): Promise<PlurnkActionResult<"workspace.personas.list">>;
    discover(params: PlurnkActionParams<"workspace.personas.discover">): Promise<PlurnkActionResult<"workspace.personas.discover">>;
    add(params: PlurnkActionParams<"workspace.personas.add">): Promise<PlurnkActionResult<"workspace.personas.add">>;
    replace(params: PlurnkActionParams<"workspace.personas.replace">): Promise<PlurnkActionResult<"workspace.personas.replace">>;
    enable(params: PlurnkActionParams<"workspace.personas.enable">): Promise<PlurnkActionResult<"workspace.personas.enable">>;
    disable(params: PlurnkActionParams<"workspace.personas.disable">): Promise<PlurnkActionResult<"workspace.personas.disable">>;
    remove(params: PlurnkActionParams<"workspace.personas.remove">): Promise<PlurnkActionResult<"workspace.personas.remove">>;
}

export interface PlurnkWatchOptions
    extends Omit<
        NotificationsClientOptions,
        "url" | "headers" | "getHeaders" | "token" | "getToken" | "onUnauthorized" | "fetch"
    > {
    readonly signal?: AbortSignal;
}

export interface PlurnkWatchSubscription {
    readonly url: string;
    readonly state: NotificationsConnectionState;
    readonly lastEventId: string | null;
    readonly watchState: WatchState;
    readonly hibernating: ServiceHibernatingNotification | null;
    overview(options?: { readonly limit?: number }): ApplicationSessionOverview;
    wake(): void;
    close(): void;
    unsubscribe(): void;
    [Symbol.dispose](): void;
}

export type ScheduleWatchListener = (
    event: ScheduleChangedNotification,
    envelope: Extract<DaemonNotification, { readonly event: "schedule/changed" }>,
) => void | Promise<void>;

export interface PlurnkScheduleWatchOptions
    extends Omit<PlurnkWatchOptions, "session" | "events" | "onEnvelope" | "onNotification" | "onSnapshot"> {
    readonly workspaceId?: number;
}

export interface PlurnkScheduleClient {
    list(
        params?: PlurnkActionParams<"workspace.schedule.list"> & AcpActionDelegationOptions,
        options?: AcpActionDelegationOptions,
    ): Promise<PlurnkActionResult<"workspace.schedule.list">>;
    discover(
        params: PlurnkActionParams<"workspace.schedule.discover"> & AcpActionDelegationOptions,
        options?: AcpActionDelegationOptions,
    ): Promise<PlurnkActionResult<"workspace.schedule.discover">>;
    add(
        params: PlurnkActionParams<"workspace.schedule.add"> & AcpActionDelegationOptions,
        options?: AcpActionDelegationOptions,
    ): Promise<PlurnkActionResult<"workspace.schedule.add">>;
    replace(
        params: PlurnkActionParams<"workspace.schedule.replace"> & AcpActionDelegationOptions,
        options?: AcpActionDelegationOptions,
    ): Promise<PlurnkActionResult<"workspace.schedule.replace">>;
    run(
        params: PlurnkActionParams<"workspace.schedule.run"> & AcpActionDelegationOptions,
        options?: AcpActionDelegationOptions,
    ): Promise<PlurnkActionResult<"workspace.schedule.run">>;
    status(
        params: PlurnkActionParams<"workspace.schedule.status"> & AcpActionDelegationOptions,
        options?: AcpActionDelegationOptions,
    ): Promise<PlurnkActionResult<"workspace.schedule.status">>;
    enable(
        params: PlurnkActionParams<"workspace.schedule.enable"> & AcpActionDelegationOptions,
        options?: AcpActionDelegationOptions,
    ): Promise<PlurnkActionResult<"workspace.schedule.enable">>;
    disable(
        params: PlurnkActionParams<"workspace.schedule.disable"> & AcpActionDelegationOptions,
        options?: AcpActionDelegationOptions,
    ): Promise<PlurnkActionResult<"workspace.schedule.disable">>;
    remove(
        params: PlurnkActionParams<"workspace.schedule.remove"> & AcpActionDelegationOptions,
        options?: AcpActionDelegationOptions,
    ): Promise<PlurnkActionResult<"workspace.schedule.remove">>;
    watch(
        listener: ScheduleWatchListener,
        options?: PlurnkScheduleWatchOptions,
    ): PlurnkWatchSubscription;
}

const formatEtagHeader = (value: string): string => {
    const trimmed = value.trim();
    if (trimmed === "*" || trimmed.startsWith('"') || trimmed.startsWith('W/"')) {
        return trimmed;
    }
    return `"${trimmed}"`;
};

const unquoteEtagHeader = (etag: string | null): string | null => {
    if (etag === null) return null;
    const trimmed = etag.trim();
    const stripped = trimmed.startsWith("W/") ? trimmed.slice(2).trim() : trimmed;
    const match = /^"([^"]+)"$/u.exec(stripped);
    return match?.[1] ?? (trimmed.length > 0 ? trimmed : null);
};

const parseWorkspaceAndSession = (args: {
    readonly workspace?: string | number;
    readonly sessionId?: string | number;
}): { readonly workspace: string; readonly session?: string } => {
    if (typeof args.sessionId === "string" && args.sessionId.includes("#")) {
        const idx = args.sessionId.indexOf("#");
        const wsPart = args.sessionId.slice(0, idx).trim();
        const sessPart = args.sessionId.slice(idx + 1).trim();
        const resolvedWs = args.workspace !== undefined ? String(args.workspace).trim() : wsPart;
        if (resolvedWs.length === 0) {
            throw new TypeError("Workspace specifier must not be empty.");
        }
        return {
            workspace: resolvedWs,
            ...(sessPart.length > 0 ? { session: sessPart } : {}),
        };
    }
    if (args.workspace === undefined || String(args.workspace).trim().length === 0) {
        throw new TypeError("A workspace specifier or qualified '<workspace>#<session>' sessionId is required.");
    }
    const session =
        args.sessionId !== undefined && String(args.sessionId).trim().length > 0
            ? String(args.sessionId).trim()
            : undefined;
    return {
        workspace: String(args.workspace).trim(),
        ...(session !== undefined ? { session } : {}),
    };
};

const readHttpProblemFromResponse = async (res: Response): Promise<ProblemDetails> => {
    const rawText = await res.text().catch(() => "");
    if (rawText.trim().startsWith("{")) {
        try {
            const parsed: unknown = JSON.parse(rawText);
            const fromErr = Problems.fromError({ problem: parsed });
            if (fromErr !== null) return fromErr;
            if (isRecord(parsed)) {
                try {
                    return Validator.assertProblemDetails(parsed);
                } catch {
                    // Fall through to synthesized ProblemDetails
                }
            }
        } catch {
            // Fall through
        }
    }
    return Problems.create(
        "acp:http",
        `http-${res.status}`,
        res.status,
        rawText.trim().length > 0 ? rawText.trim() : `HTTP request failed with status ${res.status}.`,
    );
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

const unrefTimer = (timer: unknown): void => {
    if (isRecord(timer) && typeof timer.unref === "function") {
        timer.unref();
    }
};

const sleepWithSignal = (waitMs: number, signal?: AbortSignal | null): Promise<boolean> => {
    if (signal?.aborted === true) return Promise.resolve(false);
    return new Promise<boolean>((resolve) => {
        let onAbort: (() => void) | undefined;
        const timer = setTimeout(() => {
            if (onAbort !== undefined) signal?.removeEventListener("abort", onAbort);
            resolve(true);
        }, Math.max(0, waitMs));
        unrefTimer(timer);
        if (signal !== undefined && signal !== null) {
            onAbort = (): void => {
                clearTimeout(timer);
                resolve(false);
            };
            signal.addEventListener("abort", onAbort, { once: true });
        }
    });
};

const isStartupStartingProblem = (problem: ProblemDetails): boolean =>
    problem.status === 503
    && (problem.stage === "startup"
        || problem.code === "service-starting"
        || problem.code === "http/service-starting"
        || problem.code === "acp/service-starting"
        || problem.type.endsWith("/service-starting"));

export const normalizeWebSocketError = (raw: unknown, fallbackUrl?: string): Error => {
    if (raw instanceof Error) {
        if (raw.message.length > 0) return raw;
        const causeMsg = raw.cause instanceof Error && raw.cause.message.length > 0 ? raw.cause.message : "";
        const detail =
            causeMsg.length > 0
                ? causeMsg
                : fallbackUrl !== undefined
                  ? `WebSocket connection to ${fallbackUrl} failed.`
                  : "WebSocket connection failed.";
        return new Error(detail, { cause: raw.cause ?? raw });
    }
    if (isRecord(raw)) {
        const nested = raw.error;
        const rawMessage = typeof raw.message === "string" && raw.message.trim().length > 0 ? raw.message.trim() : "";
        if (nested instanceof Error) {
            if (nested.message.length > 0) return nested;
            const causeMsg =
                nested.cause instanceof Error && nested.cause.message.length > 0 ? nested.cause.message : rawMessage;
            const detail =
                causeMsg.length > 0
                    ? causeMsg
                    : fallbackUrl !== undefined
                      ? `WebSocket connection to ${fallbackUrl} failed.`
                      : "WebSocket connection failed.";
            return new Error(detail, { cause: nested.cause ?? nested });
        }
        const detail =
            rawMessage.length > 0
                ? rawMessage
                : fallbackUrl !== undefined
                  ? `WebSocket connection to ${fallbackUrl} failed.`
                  : "WebSocket connection failed.";
        return new Error(detail, nested !== undefined ? { cause: nested } : undefined);
    }
    const text = typeof raw === "string" && raw.trim().length > 0 ? raw.trim() : "";
    return new Error(
        text.length > 0
            ? text
            : fallbackUrl !== undefined
              ? `WebSocket connection to ${fallbackUrl} failed.`
              : "WebSocket connection failed.",
    );
};

export const createRuntimeWebSocketConstructor = (
    onSocket?: (ws: WebSocketLike) => void,
): WebSocketConstructor => {
    return class RuntimeWebSocket implements WebSocketLike {
        readonly #inner: WebSocketLike;
        readonly #url: string;
        readonly #errorWrappers = new Map<(event: unknown) => void, (event: unknown) => void>();

        constructor(
            url: string,
            protocols?: string | string[],
            options?: { headers?: Record<string, string> },
        ) {
            this.#url = url;
            this.#inner = instantiateGlobalWebSocket(url, protocols, options);
            onSocket?.(this.#inner);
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
            if (type === "error") {
                let wrapped = this.#errorWrappers.get(listener);
                if (wrapped === undefined) {
                    wrapped = (event: unknown): void => {
                        listener(normalizeWebSocketError(event, this.#url));
                    };
                    this.#errorWrappers.set(listener, wrapped);
                }
                this.#inner.addEventListener?.(type, wrapped);
                return;
            }
            this.#inner.addEventListener?.(type, listener);
        }

        removeEventListener(type: string, listener: (event: unknown) => void): void {
            if (type === "error") {
                const wrapped = this.#errorWrappers.get(listener);
                if (wrapped !== undefined) {
                    this.#errorWrappers.delete(listener);
                    this.#inner.removeEventListener?.(type, wrapped);
                    return;
                }
            }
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

        this.actors = {
            list: (params = {}) => this.action("workspace.actors.list", params),
            set: (params) => this.action("workspace.actors.set", params),
            patch: (params) => this.action("workspace.actors.set", { ...params, merge: true }),
            remove: (params) => this.action("workspace.actors.remove", params),
            setPolicy: (policy, targetOptions) =>
                this.action(
                    "workspace.config.set",
                    {
                        ...(targetOptions !== undefined ? targetOptions : {}),
                        key: "PLURNK_ACTORS_POLICY",
                        value: policy,
                    },
                    targetOptions,
                ),
        };
        const invokeDelegatedAction = <K extends PlurnkActionName>(
            kind: K,
            raw: (PlurnkActionParams<K> & AcpActionDelegationOptions) | undefined,
            callOpts?: AcpActionDelegationOptions,
        ): Promise<PlurnkActionResult<K>> => {
            const inlineActor = raw?.actor ?? raw?.asActor;
            const delegatedActor = callOpts?.actor ?? callOpts?.asActor ?? inlineActor;
            const cleaned: Record<string, unknown> = {};
            if (isRecord(raw)) {
                for (const [k, v] of Object.entries(raw)) {
                    if (k !== "actor" && k !== "asActor") {
                        cleaned[k] = v;
                    }
                }
            }
            return this.#sendAction<PlurnkActionResult<K>>(
                kind,
                cleaned,
                delegatedActor !== undefined ? { actor: delegatedActor } : undefined,
            );
        };
        this.personas = {
            profiles: (params = {}, callOpts) =>
                invokeDelegatedAction("workspace.personas.profiles", params, callOpts),
            list: (params = {}) => this.action("workspace.personas.list", params),
            discover: (params) => this.action("workspace.personas.discover", params),
            add: (params) => this.action("workspace.personas.add", params),
            replace: (params) => this.action("workspace.personas.replace", params),
            enable: (params) => this.action("workspace.personas.enable", params),
            disable: (params) => this.action("workspace.personas.disable", params),
            remove: (params) => this.action("workspace.personas.remove", params),
        };
        this.schedule = {
            list: (params = {}, callOpts) => invokeDelegatedAction("workspace.schedule.list", params, callOpts),
            discover: (params, callOpts) => invokeDelegatedAction("workspace.schedule.discover", params, callOpts),
            add: (params, callOpts) => invokeDelegatedAction("workspace.schedule.add", params, callOpts),
            replace: (params, callOpts) => invokeDelegatedAction("workspace.schedule.replace", params, callOpts),
            run: (params, callOpts) => invokeDelegatedAction("workspace.schedule.run", params, callOpts),
            status: (params, callOpts) => invokeDelegatedAction("workspace.schedule.status", params, callOpts),
            enable: (params, callOpts) => invokeDelegatedAction("workspace.schedule.enable", params, callOpts),
            disable: (params, callOpts) => invokeDelegatedAction("workspace.schedule.disable", params, callOpts),
            remove: (params, callOpts) => invokeDelegatedAction("workspace.schedule.remove", params, callOpts),
            watch: (listener, watchOptions = {}) => {
                const targetWorkspace = watchOptions.workspace ?? watchOptions.workspaceId;
                return this.watch({
                    ...(targetWorkspace !== undefined ? { workspace: targetWorkspace } : {}),
                    ...(watchOptions.cwd !== undefined ? { cwd: watchOptions.cwd } : {}),
                    events: ["schedule/changed"],
                    sinceNow: watchOptions.sinceNow ?? true,
                    ...(watchOptions.passive !== undefined ? { passive: watchOptions.passive } : {}),
                    ...(watchOptions.initialLastEventId !== undefined
                        ? { initialLastEventId: watchOptions.initialLastEventId }
                        : {}),
                    ...(watchOptions.reconnect !== undefined ? { reconnect: watchOptions.reconnect } : {}),
                    ...(watchOptions.reconnectBaseMs !== undefined
                        ? { reconnectBaseMs: watchOptions.reconnectBaseMs }
                        : {}),
                    ...(watchOptions.reconnectMaxMs !== undefined
                        ? { reconnectMaxMs: watchOptions.reconnectMaxMs }
                        : {}),
                    ...(watchOptions.signal !== undefined ? { signal: watchOptions.signal } : {}),
                    ...(watchOptions.onResync !== undefined ? { onResync: watchOptions.onResync } : {}),
                    ...(watchOptions.onHibernating !== undefined
                        ? { onHibernating: watchOptions.onHibernating }
                        : {}),
                    ...(watchOptions.onStateChange !== undefined
                        ? { onStateChange: watchOptions.onStateChange }
                        : {}),
                    ...(watchOptions.onError !== undefined ? { onError: watchOptions.onError } : {}),
                    onNotification: (notification) => {
                        if (notification.event !== "schedule/changed") return;
                        void Promise.resolve(listener(notification.data, notification)).catch((err) => {
                            watchOptions.onError?.(err);
                        });
                    },
                });
            },
        };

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
        if (this.#connection !== null && !this.#connection.signal.aborted && this.#initResponse !== null) {
            return this.#initResponse;
        }
        this.#explicitlyClosed = false;
        this.#hibernating = null;

        const targetUrl = this.url;
        const parsedUrl = new URL(targetUrl);
        const useWebSocket = parsedUrl.protocol === "ws:" || parsedUrl.protocol === "wss:";
        const clientInfo = this.#options.clientInfo ?? {
            name: "@plurnk/plurnk-acp-client",
            version: "1.0.0",
        };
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

        const connectOnce = async (): Promise<InitializeResponse> => {
            const initialHeaders = await this.#resolveHeaders();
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
                    this.#recordHibernating(hib);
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

            app.onRequest(
                methods.client.session.requestPermission,
                async (ctx): Promise<RequestPermissionResponse> => {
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
                },
            );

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
            const stream =
                this.#options.streamWrapper !== undefined
                    ? this.#options.streamWrapper(rawStream)
                    : rawStream;

            const conn = app.connect(stream);
            activeConn = conn;
            this.#connection = conn;
            void conn.closed
                .finally(() => {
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
                                void Promise.resolve(listener({ hibernating: snapshotHibernating })).catch(
                                    () => undefined,
                                );
                            }
                        }
                    }
                })
                .catch(() => undefined);

            try {
                const initRes = await conn.agent.request(methods.agent.initialize, {
                    protocolVersion: PROTOCOL_VERSION,
                    info: clientInfo,
                    capabilities: defaultCapabilities,
                });
                this.#initResponse = initRes;
                this.#hasConnected = true;
                this.#wakeHibernatedWatchers();
                return initRes;
            } catch (err) {
                conn.close();
                if (this.#connection === conn) {
                    this.#connection = null;
                    this.#initResponse = null;
                }
                throw err;
            }
        };

        const deadline = Date.now() + this.#startupTimeoutMs;
        let delayMs = this.#startupRetryBaseMs;
        let unauthorizedRetried = false;
        let postAdmitRetried = false;
        const probeUrl = toAcpHttpUrl(this.#options.url, { passive: true });

        while (true) {
            try {
                return await connectOnce();
            } catch (err) {
                if (!useWebSocket || this.#explicitlyClosed) {
                    throw err;
                }
                if (isRecord(err) && typeof err.code === "number" && err.code !== -32000) {
                    throw err;
                }
                const normalizedErr = normalizeWebSocketError(err, targetUrl);
                let probeRes: Response;
                try {
                    const probeHeaders = await this.#resolveHeaders();
                    probeRes = await this.#fetchImpl(probeUrl, {
                        method: "GET",
                        headers: {
                            ...probeHeaders,
                            Accept: "application/problem+json",
                        },
                    });
                } catch {
                    throw normalizedErr;
                }

                if (probeRes.status === 503) {
                    const problem = await readHttpProblemFromResponse(probeRes);
                    const remaining = deadline - Date.now();
                    if (isStartupStartingProblem(problem) && remaining > 0 && !this.#explicitlyClosed) {
                        const waitMs = Math.min(delayMs, STARTUP_RETRY_MAX_MS, remaining);
                        delayMs = Math.min(STARTUP_RETRY_MAX_MS, Math.max(1, delayMs) * 2);
                        const waited = await sleepWithSignal(waitMs);
                        if (waited && !this.#explicitlyClosed) {
                            continue;
                        }
                    }
                    throw new PlurnkClientHttpError(503, problem);
                }

                if (probeRes.status === 401) {
                    const problem = await readHttpProblemFromResponse(probeRes);
                    if (!unauthorizedRetried && this.#options.onUnauthorized !== undefined) {
                        unauthorizedRetried = true;
                        const refreshed = await this.#options.onUnauthorized(problem);
                        if (refreshed && !this.#explicitlyClosed) {
                            continue;
                        }
                    }
                    throw new PlurnkClientHttpError(401, problem);
                }

                if (probeRes.status === 403) {
                    const problem = await readHttpProblemFromResponse(probeRes);
                    throw new PlurnkClientHttpError(403, problem);
                }

                if ((probeRes.status === 404 || probeRes.ok) && !postAdmitRetried && !this.#explicitlyClosed) {
                    postAdmitRetried = true;
                    continue;
                }

                throw normalizedErr;
            }
        }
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

    #acpBaseUrl(): URL {
        const base = new URL(toAcpHttpUrl(this.#options.url));
        base.search = "";
        base.hash = "";
        base.pathname = base.pathname.replace(/\/+$/u, "") || "/acp";
        return base;
    }

    entryUrl(options: EntryUrlOptions): string {
        if (options.target.trim().length === 0) {
            throw new TypeError("Entry target URI must not be empty.");
        }
        const { workspace, session } = parseWorkspaceAndSession({
            ...(options.workspace !== undefined ? { workspace: options.workspace } : {}),
            ...(options.sessionId !== undefined ? { sessionId: options.sessionId } : {}),
        });
        const base = this.#acpBaseUrl();
        base.pathname = `${base.pathname}/${encodeURIComponent(workspace)}/entries`;
        base.searchParams.set("target", options.target);
        if (options.channel !== undefined && options.channel.length > 0) {
            base.searchParams.set("channel", options.channel);
        }
        if (session !== undefined) {
            base.searchParams.set("session", session);
        }
        if (options.download === true) {
            base.searchParams.set("download", "1");
        }
        return base.toString();
    }

    async readEntry(options: ReadEntryOptions): Promise<ReadEntryResponse> {
        const url = this.entryUrl(options);
        const headers: Record<string, string> = {};
        if (options.ifNoneMatch !== undefined && options.ifNoneMatch.trim().length > 0) {
            headers["if-none-match"] = formatEtagHeader(options.ifNoneMatch);
        }
        const res = await this.#fetchWithAuth(url, {
            method: "GET",
            headers,
            ...(options.signal !== undefined ? { signal: options.signal } : {}),
        });
        const etag = res.headers.get("etag");
        const revision = res.headers.get("x-plurnk-revision") ?? unquoteEtagHeader(etag);
        if (res.status === 304) {
            return {
                status: 304,
                notModified: true,
                etag,
                revision,
            };
        }
        if (!res.ok) {
            throw new PlurnkClientHttpError(res.status, await readHttpProblemFromResponse(res));
        }
        const bytes = new Uint8Array(await res.arrayBuffer());
        const contentType = res.headers.get("content-type") ?? "application/octet-stream";
        const decoder = new TextDecoder("utf-8", { fatal: false });
        return {
            status: 200,
            notModified: false,
            bytes,
            get text(): string {
                return decoder.decode(bytes);
            },
            contentType,
            etag,
            revision,
        };
    }

    async writeEntry(options: WriteEntryOptions): Promise<ClientEntryWriteResult> {
        const url = this.entryUrl(options);
        const headers: Record<string, string> = {};
        if (options.contentType !== undefined && options.contentType.trim().length > 0) {
            headers["content-type"] = options.contentType.trim();
        } else if (typeof options.body === "string") {
            headers["content-type"] = "text/plain; charset=utf-8";
        } else if (options.body instanceof Blob && options.body.type.length > 0) {
            headers["content-type"] = options.body.type;
        } else {
            headers["content-type"] = "application/octet-stream";
        }
        if (options.ifMatch !== undefined && options.ifMatch.trim().length > 0) {
            headers["if-match"] = formatEtagHeader(options.ifMatch);
        }
        if (options.createOnly === true) {
            headers["if-none-match"] = "*";
        }
        const fetchBody: BodyInit =
            options.body instanceof Uint8Array
                ? new Uint8Array(options.body).buffer
                : options.body;
        const res = await this.#fetchWithAuth(url, {
            method: "PUT",
            headers,
            body: fetchBody,
            ...(options.signal !== undefined ? { signal: options.signal } : {}),
        });
        if (!res.ok) {
            throw new PlurnkClientHttpError(res.status, await readHttpProblemFromResponse(res));
        }
        return Validator.assertClientEntryWriteResult(await res.json());
    }

    async deleteEntry(options: DeleteEntryOptions): Promise<ClientEntryDeleteResult> {
        const url = this.entryUrl(options);
        const headers: Record<string, string> = {};
        if (options.ifMatch !== undefined && options.ifMatch.trim().length > 0) {
            headers["if-match"] = formatEtagHeader(options.ifMatch);
        }
        const res = await this.#fetchWithAuth(url, {
            method: "DELETE",
            headers,
            ...(options.signal !== undefined ? { signal: options.signal } : {}),
        });
        if (!res.ok) {
            throw new PlurnkClientHttpError(res.status, await readHttpProblemFromResponse(res));
        }
        return Validator.assertClientEntryDeleteResult(await res.json());
    }

    async readMessages(options: ReadMessagesOptions): Promise<ReadMessagesResult> {
        const resolvedId = this.#resolveTrackedSessionId(options.sessionId);
        const { workspace, session } = parseWorkspaceAndSession({
            ...(options.workspace !== undefined ? { workspace: options.workspace } : {}),
            sessionId: resolvedId,
        });
        if (session === undefined || session.length === 0) {
            throw new TypeError("readMessages requires a session name or '<workspace>#<session>' sessionId.");
        }
        const base = this.#acpBaseUrl();
        base.pathname = `${base.pathname}/${encodeURIComponent(workspace)}/${encodeURIComponent(session)}/messages`;
        if (options.actor !== undefined && options.actor.trim().length > 0) {
            base.searchParams.set("actor", options.actor.trim());
        }
        if (options.projection !== undefined) {
            base.searchParams.set("projection", options.projection);
        }
        if (options.before !== undefined) {
            base.searchParams.set("before", String(options.before));
        }
        if (options.after !== undefined) {
            base.searchParams.set("after", String(options.after));
        }
        if (options.afterCursor !== undefined) {
            base.searchParams.set("afterCursor", options.afterCursor);
        }
        if (options.loop !== undefined) {
            base.searchParams.set("loop", String(options.loop));
        }
        if (options.limit !== undefined) {
            base.searchParams.set("limit", String(options.limit));
        }
        if (options.bodies === "link") {
            base.searchParams.set("bodies", "link");
        }
        if (options.reasoning === "link") {
            base.searchParams.set("reasoning", "link");
        }
        const res = await this.#fetchWithAuth(base.toString(), {
            method: "GET",
            ...(options.signal !== undefined ? { signal: options.signal } : {}),
        });
        if (!res.ok) {
            throw new PlurnkClientHttpError(res.status, await readHttpProblemFromResponse(res));
        }
        const payload: unknown = await res.json();
        if (!isRecord(payload) || typeof payload.session !== "string" || !Array.isArray(payload.updates)) {
            throw new Error("Invalid /messages response payload.");
        }
        const histRec = isRecord(payload.history) ? payload.history : {};
        const updates = payload.updates as readonly UpdateSessionNotification["update"][];
        return {
            session: payload.session,
            updates,
            history: {
                ...(typeof histRec.older === "string" ? { older: histRec.older } : {}),
                ...(typeof histRec.newer === "string" ? { newer: histRec.newer } : {}),
            },
        };
    }

    watch(options: PlurnkWatchOptions = {}): PlurnkWatchSubscription {
        if (this.#explicitlyClosed) {
            throw new Error("PlurnkAcpClient is closed.");
        }
        let abortCleanup: (() => void) | undefined;
        let handle!: PlurnkWatchSubscription;
        const { signal, onHibernating, onStateChange, passive, ...watchOptions } = options;
        const innerOptions: NotificationsClientOptions = {
            ...watchOptions,
            url: this.#options.url,
            passive: passive ?? this.#passive,
            ...(this.#options.headers !== undefined ? { headers: this.#options.headers } : {}),
            ...(this.#options.getHeaders !== undefined ? { getHeaders: this.#options.getHeaders } : {}),
            ...(this.#options.token !== undefined ? { token: this.#options.token } : {}),
            ...(this.#options.getToken !== undefined ? { getToken: this.#options.getToken } : {}),
            ...(this.#options.onUnauthorized !== undefined
                ? { onUnauthorized: this.#options.onUnauthorized }
                : {}),
            fetch: this.#fetchImpl,
            onHibernating: (payload) => {
                this.#recordHibernating(payload);
                onHibernating?.(payload);
            },
            onStateChange: (state) => {
                if (state === "closed" && handle !== undefined) {
                    abortCleanup?.();
                    abortCleanup = undefined;
                    this.#activeWatchers.delete(handle);
                }
                onStateChange?.(state);
            },
        };
        const notifications = new NotificationsClient(innerOptions);
        const stop = (): void => {
            abortCleanup?.();
            abortCleanup = undefined;
            this.#activeWatchers.delete(handle);
            notifications.close();
        };
        handle = {
            get url(): string {
                return notifications.url;
            },
            get state(): NotificationsConnectionState {
                return notifications.state;
            },
            get lastEventId(): string | null {
                return notifications.lastEventId;
            },
            get watchState(): WatchState {
                return notifications.watchState;
            },
            get hibernating(): ServiceHibernatingNotification | null {
                return notifications.hibernating;
            },
            overview: (ovOpts) => notifications.overview(ovOpts),
            wake: () => notifications.wake(),
            close: stop,
            unsubscribe: stop,
            [Symbol.dispose]: stop,
        };
        if (signal !== undefined) {
            if (signal.aborted) {
                notifications.close();
                return handle;
            }
            const onAbort = (): void => {
                stop();
            };
            signal.addEventListener("abort", onAbort, { once: true });
            abortCleanup = () => signal.removeEventListener("abort", onAbort);
        }
        this.#activeWatchers.add(handle);
        notifications.start();
        return handle;
    }

    createActorSession(options?: PlurnkActorSessionOptions): PlurnkActorSession {
        return new PlurnkActorSession(this, options);
    }
}
