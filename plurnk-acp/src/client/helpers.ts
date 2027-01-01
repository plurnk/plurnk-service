// {§acp-daemon-client} {§acp-history-window} Runtime-neutral URL, WebSocket, cursor, and problem helpers for PlurnkAcpClient.
import type { UpdateSessionNotification } from "@agentclientprotocol/sdk/experimental/v2/unstable";
import type { WebSocketConstructor, WebSocketLike } from "@agentclientprotocol/sdk/experimental/ws-client";
import {
    Problems,
    Validator,
    isRecord,
    type ProblemDetails,
    type ServiceHibernatingNotification,
} from "@plurnk/plurnk-contracts";

export const STARTUP_RETRY_BASE_MS = 50;
export const STARTUP_RETRY_MAX_MS = 400;
export const STARTUP_TIMEOUT_MS = 5_000;

export const formatEtagHeader = (value: string): string => {
    const trimmed = value.trim();
    if (trimmed === "*" || trimmed.startsWith('"') || trimmed.startsWith('W/"')) {
        return trimmed;
    }
    return `"${trimmed}"`;
};

export const unquoteEtagHeader = (etag: string | null): string | null => {
    if (etag === null) return null;
    const trimmed = etag.trim();
    const stripped = trimmed.startsWith("W/") ? trimmed.slice(2).trim() : trimmed;
    const match = /^"([^"]+)"$/u.exec(stripped);
    return match?.[1] ?? (trimmed.length > 0 ? trimmed : null);
};

export const parseWorkspaceAndSession = (args: {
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

export const readHttpProblemFromResponse = async (res: Response): Promise<ProblemDetails> => {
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

export const toAcpHttpUrl = (
    rawUrl: string,
    options?: { readonly passive?: boolean },
): string => {
    const parsed = new URL(normalizeAcpUrl(rawUrl, options));
    if (parsed.protocol === "ws:") parsed.protocol = "http:";
    else if (parsed.protocol === "wss:") parsed.protocol = "https:";
    return parsed.toString();
};

const CREDENTIAL_PROBLEM_TYPES = new Set([
    "https://problems.plurnk.xyz/acp/http/bearer-token-invalid",
    "https://problems.plurnk.xyz/acp/bearer-token-invalid",
]);

const isCredentialProblemRecord = (rec: Readonly<Record<string, unknown>>): boolean =>
    typeof rec.type === "string" && CREDENTIAL_PROBLEM_TYPES.has(rec.type);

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

export const sleepWithSignal = (waitMs: number, signal?: AbortSignal | null): Promise<boolean> => {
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

export const isStartupStartingProblem = (problem: ProblemDetails): boolean =>
    problem.status === 503
    && (problem.stage === "startup" || problem.type.endsWith("/service-starting"));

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

export const clampCursorAfterRewind = (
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

export const pickNewerAfterCursor = (current: string | null | undefined, candidate: string | null | undefined): string | null => {
    if (candidate === null || candidate === undefined) return current ?? null;
    if (current === null || current === undefined) return candidate;
    const curTuple = parseAfterCursorTuple(current);
    const nextTuple = parseAfterCursorTuple(candidate);
    if (nextTuple === null) return current;
    if (curTuple === null) return candidate;
    const cmp = (nextTuple[0] - curTuple[0]) || (nextTuple[1] - curTuple[1]) || (nextTuple[2] - curTuple[2]);
    return cmp >= 0 ? candidate : current;
};

export const extractAfterCursorFromUpdate = (update: UpdateSessionNotification["update"]): string | null => {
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

export const resolveCanonicalBoundSessionId = (meta: unknown, fallbackSessionId: string): string =>
    isRecord(meta)
    && isRecord(meta.plurnk)
    && isRecord(meta.plurnk.workspace)
    && typeof meta.plurnk.workspace.id === "number"
    && isRecord(meta.plurnk.session)
    && typeof meta.plurnk.session.name === "string"
        ? `${meta.plurnk.workspace.id}#${meta.plurnk.session.name}`
        : fallbackSessionId;

export const extractHibernatingTelemetry = (update: UpdateSessionNotification["update"]): ServiceHibernatingNotification | null => {
    if (update.sessionUpdate !== "_plurnk_telemetry") return null;
    const meta = update._meta;
    if (!isRecord(meta) || !isRecord(meta.plurnk) || !isRecord(meta.plurnk.hibernating)) return null;
    const hib = meta.plurnk.hibernating;
    if (typeof hib.idleSince !== "string") return null;
    const nextWakeAt = typeof hib.nextWakeAt === "string" ? hib.nextWakeAt : null;
    return { idleSince: hib.idleSince, nextWakeAt };
};

