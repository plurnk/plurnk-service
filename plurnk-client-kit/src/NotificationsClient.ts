// {§application-session-observation} {§notifications} Runtime-neutral `/notifications` Watch SSE client
// built on Web-standard `fetch`, `ReadableStream`, and `WatchStore` (DOM + Node compatible).
import {
    Validator,
    isRecord,
    type ApplicationSessionOverview,
    type DaemonNotification,
    type DaemonNotificationEvent,
    type DaemonNotificationStreamEnvelope,
    type NotificationsResyncPayload,
    type NotificationsSnapshotPayload,
    type ServiceHibernatingNotification,
} from "@plurnk/plurnk-contracts";
import {
    createWatchState,
    projectWatchOverview,
    reduceWatchNotification,
    type WatchState,
} from "./WatchStore.ts";

const SSE_RECONNECT_MS = 3_000;
const SSE_RECONNECT_MAX_MS = 30_000;

export interface SseFrame {
    readonly id?: string;
    readonly event: string;
    readonly data: string;
    readonly retry?: number;
}

export interface NotificationsUrlOptions {
    readonly workspace?: string | number;
    readonly session?: string | number;
    readonly cwd?: string;
    readonly events?: readonly DaemonNotificationEvent[];
    readonly sinceNow?: boolean;
    readonly passive?: boolean;
    readonly accessToken?: string;
}

export type NotificationsConnectionState =
    | "idle"
    | "connecting"
    | "connected"
    | "reconnecting"
    | "hibernated"
    | "unauthorized"
    | "closed";

export interface NotificationsClientOptions {
    readonly url: string;
    readonly workspace?: string | number;
    readonly session?: string | number;
    readonly cwd?: string;
    readonly events?: readonly DaemonNotificationEvent[];
    readonly sinceNow?: boolean;
    readonly passive?: boolean;
    readonly initialLastEventId?: string;
    readonly headers?: Readonly<Record<string, string>>;
    readonly getHeaders?: () => Readonly<Record<string, string>> | Promise<Readonly<Record<string, string>>>;
    readonly token?: string;
    readonly getToken?: () => string | null | undefined | Promise<string | null | undefined>;
    readonly fetch?: typeof globalThis.fetch;
    readonly reconnect?: boolean;
    readonly reconnectBaseMs?: number;
    readonly reconnectMaxMs?: number;
    readonly onEnvelope?: (envelope: DaemonNotificationStreamEnvelope, frame: SseFrame) => void;
    readonly onNotification?: (notification: DaemonNotification) => void;
    readonly onSnapshot?: (snapshot: NotificationsSnapshotPayload, state: WatchState) => void;
    readonly onResync?: (resync: NotificationsResyncPayload) => void;
    readonly onHibernating?: (payload: ServiceHibernatingNotification) => void;
    readonly onStateChange?: (state: NotificationsConnectionState) => void;
    readonly onUnauthorized?: (problem: unknown) => boolean | Promise<boolean>;
    readonly onError?: (error: unknown) => void;
}

const unrefTimer = (timer: unknown): void => {
    if (isRecord(timer) && typeof timer.unref === "function") {
        timer.unref();
    }
};

/**
 * {§notifications} Builds a canonical `/notifications[/<workspace>[/<session>]]` URL from a daemon origin,
 * `/acp` endpoint, or `/notifications` base URL.
 */
export const buildNotificationsUrl = (rawBaseUrl: string, options?: NotificationsUrlOptions): string => {
    const parsed = new URL(rawBaseUrl);
    if (parsed.protocol === "ws:") parsed.protocol = "http:";
    else if (parsed.protocol === "wss:") parsed.protocol = "https:";

    let basePath = parsed.pathname.replace(/\/+$/u, "");
    if (basePath === "" || basePath === "/acp") {
        basePath = "/notifications";
    } else if (basePath.endsWith("/acp")) {
        basePath = `${basePath.slice(0, -"/acp".length)}/notifications`;
    } else if (!basePath.endsWith("/notifications") && !basePath.includes("/notifications/")) {
        basePath = `${basePath}/notifications`;
    }

    if (options?.workspace !== undefined) {
        const wsSeg = encodeURIComponent(String(options.workspace));
        basePath = basePath.endsWith("/notifications")
            ? `${basePath}/${wsSeg}`
            : basePath;
        if (options.session !== undefined) {
            const sessSeg = encodeURIComponent(String(options.session));
            basePath = `${basePath}/${sessSeg}`;
        }
    }
    parsed.pathname = basePath;

    if (
        options?.workspace === undefined &&
        !basePath.includes("/notifications/") &&
        options?.cwd !== undefined &&
        options.cwd.trim().length > 0
    ) {
        parsed.searchParams.set("cwd", options.cwd.trim());
    }

    if (options?.events !== undefined && options.events.length > 0) {
        parsed.searchParams.set("event", options.events.join(","));
    }
    if (options?.sinceNow === true) {
        parsed.searchParams.set("since", "now");
    }
    if (options?.passive === true) {
        parsed.searchParams.set("passive", "1");
    }
    if (options?.accessToken !== undefined && options.accessToken.length > 0) {
        parsed.searchParams.set("access_token", options.accessToken);
    }
    return parsed.toString();
};

/**
 * {§notifications} WHATWG-compliant Server-Sent Events byte-stream parser handling `\r\n`, `\n`, and `\r`
 * line endings across arbitrary chunk boundaries, leading UTF-8 BOM, `: heartbeat` comments, `id:`, `event:`,
 * multi-line `data:`, and `retry:`.
 */
export async function* parseSseByteStream(
    stream: ReadableStream<Uint8Array>,
): AsyncGenerator<SseFrame, void, undefined> {
    const reader = stream.getReader();
    const decoder = new TextDecoder("utf-8");
    let buffer = "";
    let firstChunk = true;

    let eventType = "";
    let dataLines: string[] = [];
    let lastId: string | undefined;
    let frameRetry: number | undefined;

    const flushFrame = (): SseFrame | null => {
        const retry = frameRetry;
        frameRetry = undefined;
        if (dataLines.length === 0) {
            eventType = "";
            if (retry !== undefined) {
                return {
                    ...(lastId !== undefined ? { id: lastId } : {}),
                    event: "",
                    data: "",
                    retry,
                };
            }
            return null;
        }
        const frame: SseFrame = {
            ...(lastId !== undefined ? { id: lastId } : {}),
            event: eventType.length > 0 ? eventType : "message",
            data: dataLines.join("\n"),
            ...(retry !== undefined ? { retry } : {}),
        };
        eventType = "";
        dataLines = [];
        return frame;
    };

    const processLine = (line: string): SseFrame | null => {
        if (line.length === 0) {
            return flushFrame();
        }
        if (line.startsWith(":")) {
            return null;
        }
        const colonIdx = line.indexOf(":");
        const field = colonIdx === -1 ? line : line.slice(0, colonIdx);
        let value = colonIdx === -1 ? "" : line.slice(colonIdx + 1);
        if (value.startsWith(" ")) {
            value = value.slice(1);
        }
        if (field === "event") {
            eventType = value;
        } else if (field === "data") {
            dataLines.push(value);
        } else if (field === "id") {
            if (!value.includes("\0")) {
                lastId = value;
            }
        } else if (field === "retry") {
            if (/^\d+$/u.test(value)) {
                frameRetry = Number.parseInt(value, 10);
            }
        }
        return null;
    };

    const drainBuffer = function* (final: boolean): Generator<SseFrame, void, undefined> {
        let idx = 0;
        while (idx < buffer.length) {
            const ch = buffer[idx];
            if (ch === "\r") {
                if (idx + 1 >= buffer.length && !final) {
                    return;
                }
                const line = buffer.slice(0, idx);
                const step = buffer[idx + 1] === "\n" ? 2 : 1;
                buffer = buffer.slice(idx + step);
                idx = 0;
                const emitted = processLine(line);
                if (emitted !== null && (emitted.data.length > 0 || emitted.retry !== undefined)) {
                    yield emitted;
                }
                continue;
            }
            if (ch === "\n") {
                const line = buffer.slice(0, idx);
                buffer = buffer.slice(idx + 1);
                idx = 0;
                const emitted = processLine(line);
                if (emitted !== null && (emitted.data.length > 0 || emitted.retry !== undefined)) {
                    yield emitted;
                }
                continue;
            }
            idx += 1;
        }
        if (final && buffer.length > 0) {
            const trailing = buffer;
            buffer = "";
            const emitted = processLine(trailing);
            if (emitted !== null && (emitted.data.length > 0 || emitted.retry !== undefined)) {
                yield emitted;
            }
        }
    };

    try {
        while (true) {
            const { done, value } = await reader.read();
            if (done) {
                buffer += decoder.decode();
                yield* drainBuffer(true);
                return;
            }
            let chunk = decoder.decode(value, { stream: true });
            if (firstChunk) {
                firstChunk = false;
                if (chunk.startsWith("\uFEFF")) {
                    chunk = chunk.slice(1);
                }
            }
            buffer += chunk;
            yield* drainBuffer(false);
        }
    } finally {
        reader.releaseLock();
    }
}

/**
 * {§application-session-observation} {§notifications} {§service-quiescence} Managed `/notifications` Watch client
 * maintaining `Last-Event-ID`, `WatchState`, reconnect backoff, bearer refresh, and `?passive=1` hibernation pause.
 */
export const resolveClientRequestHeaders = async (
    options: {
        readonly headers?: Readonly<Record<string, string>>;
        readonly getHeaders?: () => Readonly<Record<string, string>> | Promise<Readonly<Record<string, string>>>;
        readonly token?: string | null;
        readonly getToken?: () => string | null | undefined | Promise<string | null | undefined>;
    },
    defaults: Readonly<Record<string, string>> = {},
): Promise<Record<string, string>> => {
    const dynamicHeaders = options.getHeaders !== undefined ? await options.getHeaders() : {};
    const dynamicToken = options.getToken !== undefined ? await options.getToken() : options.token;
    const headers: Record<string, string> = {
        ...defaults,
        ...options.headers,
        ...dynamicHeaders,
    };
    if (typeof dynamicToken === "string" && dynamicToken.length > 0 && headers.Authorization === undefined && headers.authorization === undefined) {
        headers.Authorization = `Bearer ${dynamicToken}`;
    }
    return headers;
};

export class NotificationsClient {
    readonly #endpointUrl: string;
    readonly #passive: boolean;
    readonly #sinceNow: boolean;
    readonly #reconnectEnabled: boolean;
    readonly #baseRetryMs: number;
    readonly #maxRetryMs: number;
    readonly #fetchImpl: typeof globalThis.fetch;
    readonly #options: NotificationsClientOptions;

    #state: NotificationsConnectionState = "idle";
    #lastEventId: string | null;
    #watchState: WatchState = createWatchState();
    #hibernating: ServiceHibernatingNotification | null = null;
    #serverRetryMs: number | null = null;
    #attempt = 0;
    #abortController: AbortController | null = null;
    #reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    #runToken = 0;

    constructor(options: NotificationsClientOptions) {
        this.#options = options;
        this.#passive = options.passive === true;
        this.#sinceNow = options.sinceNow === true;
        this.#reconnectEnabled = options.reconnect !== false;
        this.#baseRetryMs =
            typeof options.reconnectBaseMs === "number" && options.reconnectBaseMs >= 0
                ? options.reconnectBaseMs
                : SSE_RECONNECT_MS;
        this.#maxRetryMs =
            typeof options.reconnectMaxMs === "number" && options.reconnectMaxMs >= this.#baseRetryMs
                ? options.reconnectMaxMs
                : Math.max(this.#baseRetryMs, SSE_RECONNECT_MAX_MS);
        this.#fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
        this.#lastEventId =
            typeof options.initialLastEventId === "string" && options.initialLastEventId.length > 0
                ? options.initialLastEventId
                : null;
        this.#endpointUrl = buildNotificationsUrl(options.url, {
            ...(options.workspace !== undefined ? { workspace: options.workspace } : {}),
            ...(options.session !== undefined ? { session: options.session } : {}),
            ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
            ...(options.events !== undefined ? { events: options.events } : {}),
            ...(this.#sinceNow ? { sinceNow: true } : {}),
            ...(this.#passive ? { passive: true } : {}),
        });
    }

    get url(): string {
        return this.#endpointUrl;
    }

    get state(): NotificationsConnectionState {
        return this.#state;
    }

    get lastEventId(): string | null {
        return this.#lastEventId;
    }

    get watchState(): WatchState {
        return this.#watchState;
    }

    get hibernating(): ServiceHibernatingNotification | null {
        return this.#hibernating;
    }

    overview(options?: { readonly limit?: number }): ApplicationSessionOverview {
        return projectWatchOverview(this.#watchState, options);
    }

    start(): void {
        if (this.#state === "closed") return;
        if (this.#state === "connecting" || this.#state === "connected") return;
        this.#clearReconnectTimer();
        this.#hibernating = null;
        this.#attempt = 0;
        const token = ++this.#runToken;
        void this.#connectLoop(token);
    }

    wake(): void {
        if (this.#state === "closed") return;
        if (this.#state === "connecting" || this.#state === "connected") return;
        this.#clearReconnectTimer();
        this.#hibernating = null;
        this.#attempt = 0;
        const token = ++this.#runToken;
        void this.#connectLoop(token);
    }

    close(): void {
        if (this.#state === "closed") return;
        this.#runToken += 1;
        this.#clearReconnectTimer();
        this.#abortController?.abort();
        this.#abortController = null;
        this.#setState("closed");
    }

    #setState(next: NotificationsConnectionState): void {
        if (this.#state === next) return;
        this.#state = next;
        this.#options.onStateChange?.(next);
    }

    #clearReconnectTimer(): void {
        if (this.#reconnectTimer !== null) {
            clearTimeout(this.#reconnectTimer);
            this.#reconnectTimer = null;
        }
    }

    async #buildHeaders(): Promise<Record<string, string>> {
        const headers = await resolveClientRequestHeaders(this.#options, { Accept: "text/event-stream" });
        if (this.#lastEventId !== null && this.#lastEventId.length > 0) {
            headers["Last-Event-ID"] = this.#lastEventId;
        }
        return headers;
    }

    #scheduleReconnect(token: number, immediate = false): void {
        if (token !== this.#runToken || this.#state === "closed" || !this.#reconnectEnabled) {
            return;
        }
        this.#clearReconnectTimer();
        this.#setState("reconnecting");
        const base = this.#serverRetryMs ?? this.#baseRetryMs;
        const exp = Math.min(this.#maxRetryMs, base * 2 ** Math.min(this.#attempt, 6));
        const delayMs = immediate ? 0 : Math.floor(exp * (0.85 + Math.random() * 0.3));
        this.#attempt += 1;
        const timer = setTimeout(() => {
            this.#reconnectTimer = null;
            if (token !== this.#runToken || this.#state === "closed") return;
            void this.#connectLoop(token);
        }, delayMs);
        unrefTimer(timer);
        this.#reconnectTimer = timer;
    }

    #isInactive(token: number): boolean {
        return token !== this.#runToken || this.#state === "closed";
    }

    async #connectLoop(token: number): Promise<void> {
        if (this.#isInactive(token)) return;
        this.#setState(this.#attempt === 0 ? "connecting" : "reconnecting");

        const controller = new AbortController();
        this.#abortController = controller;
        let sawHibernating = false;
        let forceSnapshotReconnect = false;

        try {
            const headers = await this.#buildHeaders();
            if (this.#isInactive(token)) return;

            const response = await this.#fetchImpl(this.#endpointUrl, {
                method: "GET",
                headers,
                signal: controller.signal,
            });

            if (response.status === 401) {
                let problem: unknown = null;
                try {
                    problem = await response.json();
                } catch {
                    problem = { status: 401 };
                }
                const refreshed =
                    this.#options.onUnauthorized !== undefined
                        ? await this.#options.onUnauthorized(problem)
                        : false;
                if (this.#isInactive(token)) return;
                if (refreshed) {
                    this.#attempt = 0;
                    this.#scheduleReconnect(token, true);
                    return;
                }
                this.#setState("unauthorized");
                return;
            }

            if (!response.ok || response.body === null) {
                let detail = `HTTP ${response.status}`;
                try {
                    const text = await response.text();
                    if (text.length > 0) detail = `${detail}: ${text.slice(0, 300)}`;
                } catch {
                    // ignore unreadable error body
                }
                throw new Error(`Notifications stream failed (${detail})`);
            }

            this.#attempt = 0;
            this.#hibernating = null;
            this.#setState("connected");

            for await (const frame of parseSseByteStream(response.body)) {
                if (this.#isInactive(token)) return;
                if (frame.retry !== undefined) {
                    this.#serverRetryMs = frame.retry;
                }
                if (frame.data.length === 0) {
                    continue;
                }
                if (frame.id !== undefined && frame.id.length > 0) {
                    this.#lastEventId = frame.id;
                }

                let parsedJson: unknown;
                try {
                    parsedJson = JSON.parse(frame.data);
                } catch (cause) {
                    this.#options.onError?.(cause);
                    continue;
                }

                let envelope: DaemonNotificationStreamEnvelope;
                try {
                    envelope = Validator.assertDaemonNotification(parsedJson);
                } catch (cause) {
                    this.#options.onError?.(cause);
                    continue;
                }

                const reduced = reduceWatchNotification(this.#watchState, envelope);
                this.#watchState = reduced.state;

                this.#options.onEnvelope?.(envelope, frame);
                if (envelope.event === "notifications/snapshot") {
                    this.#options.onSnapshot?.(envelope.data, this.#watchState);
                } else if (envelope.event === "notifications/resync") {
                    this.#options.onResync?.(envelope.data);
                } else {
                    if (envelope.event === "service/hibernating") {
                        this.#hibernating = envelope.data;
                        sawHibernating = true;
                        this.#options.onHibernating?.(envelope.data);
                    }
                    const matchesRequestedEvents =
                        this.#options.events === undefined
                        || this.#options.events.length === 0
                        || this.#options.events.includes(envelope.event);
                    if (matchesRequestedEvents) {
                        this.#options.onNotification?.(envelope);
                    }
                }

                if (reduced.resyncRequired && !this.#sinceNow) {
                    this.#lastEventId = null;
                    forceSnapshotReconnect = true;
                    controller.abort();
                    break;
                }
            }
        } catch (cause) {
            if (this.#isInactive(token)) return;
            if (!forceSnapshotReconnect && !controller.signal.aborted) {
                this.#options.onError?.(cause);
            }
        } finally {
            if (this.#abortController === controller) {
                this.#abortController = null;
            }
        }

        if (this.#isInactive(token)) return;
        if (sawHibernating && this.#passive) {
            this.#setState("hibernated");
            return;
        }
        this.#scheduleReconnect(token, forceSnapshotReconnect);
    }
}
