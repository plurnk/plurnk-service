// {§http-host} {§http-admission} Node-bound HTTP Problem, WebSocket upgrade, SSE keepalive,
// and in-flight work settlement helpers exported from `@plurnk/plurnk-contracts/port`.
import { STATUS_CODES, type IncomingMessage, type ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import type { ProblemDetails } from "./types.generated.ts";
import { MAX_TIMER_MS } from "./types.ts";

/**
 * {§http-admission} Reads an incoming Node HTTP request stream into a single `Buffer`.
 */
export const readIncomingMessageBody = async (req: IncomingMessage): Promise<Buffer> => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    return Buffer.concat(chunks);
};

const sanitizeProblemHeaders = (
    extraHeaders: Readonly<Record<string, string>>,
): Record<string, string> => {
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(extraHeaders)) {
        if (key.toLowerCase() === "www-authenticate" && value.trim().length === 0) {
            continue;
        }
        out[key] = value;
    }
    return out;
};

const isAbortedHttpRequest = (res: ServerResponse): boolean => {
    if (res.socket?.destroyed) return true;
    if (!("req" in res) || typeof res.req !== "object" || res.req === null) return false;
    if ("socket" in res.req && typeof res.req.socket === "object" && res.req.socket !== null && res.req.socket.destroyed) {
        return true;
    }
    return res.req.destroyed && !res.req.complete;
};

const normalizeHttpWireProblem = (problem: ProblemDetails): ProblemDetails =>
    problem.status === 499
        ? {
              ...problem,
              status: 409,
              ...(problem.sourceStatus === undefined ? { sourceStatus: 499 } : {}),
          }
        : problem;

/**
 * {§http-admission} Writes an RFC 9457 `application/problem+json` HTTP response when headers
 * have not yet been sent, destroying already-aborted client responses without sending an
 * unregistered `499` wire status and mapping deliverable `499` cancellations to `409 Conflict`
 * (`sourceStatus: 499`).
 */
export const writeHttpProblem = (
    res: ServerResponse,
    problem: ProblemDetails,
    extraHeaders: Readonly<Record<string, string>> = {},
): void => {
    if (res.headersSent || res.writableEnded || res.destroyed) return;
    if (isAbortedHttpRequest(res)) {
        res.destroy?.();
        return;
    }
    const existingAuth = res.getHeader?.("www-authenticate");
    if (typeof existingAuth === "string" && existingAuth.trim().length === 0) {
        res.removeHeader?.("www-authenticate");
    }
    const wireProblem = normalizeHttpWireProblem(problem);
    const body = JSON.stringify(wireProblem);
    res.writeHead(wireProblem.status, {
        "content-type": "application/problem+json",
        "cache-control": "no-store",
        "content-length": String(Buffer.byteLength(body)),
        ...sanitizeProblemHeaders(extraHeaders),
    });
    res.end(body);
};

/**
 * {§http-admission} Writes an HTTP/1.1 `application/problem+json` refusal onto a raw upgrade socket
 * and closes the connection.
 */
export const writeUpgradeProblem = (
    socket: Duplex,
    problem: ProblemDetails,
    extraHeaders: Readonly<Record<string, string>> = {},
): void => {
    if (socket.writableEnded || socket.destroyed) return;
    const wireProblem = normalizeHttpWireProblem(problem);
    const body = JSON.stringify(wireProblem);
    const statusText = STATUS_CODES[wireProblem.status] ?? "Error";
    const lines = [
        `HTTP/1.1 ${wireProblem.status} ${statusText}`,
        "Content-Type: application/problem+json",
        "Cache-Control: no-store",
        "Connection: close",
        `Content-Length: ${Buffer.byteLength(body)}`,
        ...Object.entries(sanitizeProblemHeaders(extraHeaders)).map(([key, value]) => `${key}: ${value}`),
        "",
        body,
    ];
    socket.end(lines.join("\r\n"));
};

export interface SseKeepAliveOptions {
    readonly heartbeatMs: number;
    readonly expiresAt?: number;
    readonly requireEventStreamHeader?: boolean;
    readonly onClose?: () => void;
}

/**
 * {§credential-authority} {§http-admission} Schedules a bounded `.unref()`ed timer that invokes
 * `onExpire` once when `expiresAt` (epoch ms) elapses, slicing waits longer than `MAX_TIMER_MS`
 * and returning an idempotent cancellation callback.
 */
export const scheduleBearerExpiry = (
    expiresAt: number | undefined,
    onExpire: () => void,
): (() => void) => {
    if (typeof expiresAt !== "number" || !Number.isFinite(expiresAt)) {
        return () => {};
    }
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const tick = (): void => {
        timer = null;
        if (cancelled) return;
        const remaining = expiresAt - Date.now();
        if (remaining <= 0) {
            cancelled = true;
            onExpire();
            return;
        }
        arm(remaining);
    };
    const arm = (remaining: number): void => {
        timer = setTimeout(tick, Math.max(0, Math.min(MAX_TIMER_MS, remaining)));
        timer.unref?.();
    };
    arm(expiresAt - Date.now());
    return () => {
        cancelled = true;
        if (timer !== null) {
            clearTimeout(timer);
            timer = null;
        }
    };
};

/**
 * {§http-admission} Disables the Node HTTP socket idle timeout on an SSE stream, schedules an
 * `.unref()`ed `: heartbeat\n\n` interval when `heartbeatMs > 0`, enforces optional `expiresAt`
 * bearer expiry, and returns an idempotent `close()` callback wired to `req`/`res` close and error events.
 */
export const attachSseKeepAlive = (
    req: IncomingMessage,
    res: ServerResponse,
    options: SseKeepAliveOptions,
): (() => void) => {
    req.socket?.setTimeout?.(0);
    let timer: ReturnType<typeof setInterval> | null = null;
    if (options.heartbeatMs > 0) {
        timer = setInterval(() => {
            if (res.writableEnded || res.destroyed) return;
            if (options.requireEventStreamHeader === true) {
                if (!res.headersSent) return;
                const ct = String(res.getHeader("content-type") ?? "").toLowerCase();
                if (!ct.includes("text/event-stream")) return;
            }
            res.write(": heartbeat\n\n");
        }, options.heartbeatMs);
        timer.unref?.();
    }
    let closed = false;
    let stopExpiry = (): void => {};
    const cleanup = (): void => {
        if (closed) return;
        closed = true;
        stopExpiry();
        if (timer !== null) {
            clearInterval(timer);
            timer = null;
        }
        req.off("close", cleanup);
        res.off("close", cleanup);
        res.off("error", cleanup);
        options.onClose?.();
    };
    stopExpiry = scheduleBearerExpiry(options.expiresAt, () => {
        if (!res.writableEnded && !res.destroyed) {
            res.end();
        }
        cleanup();
    });
    req.on("close", cleanup);
    res.on("close", cleanup);
    res.on("error", cleanup);
    return cleanup;
};

/**
 * {§module-contract} {§http-admission} Tracks admitted asynchronous HTTP/upgrade route promises so
 * `module.close()` awaits every in-flight task before returning.
 */
export class InFlightTracker {
    readonly #active = new Set<Promise<unknown>>();

    get size(): number {
        return this.#active.size;
    }

    track<T>(work: Promise<T>): Promise<T> {
        this.#active.add(work);
        const remove = (): void => {
            this.#active.delete(work);
        };
        void work.then(remove, remove);
        return work;
    }

    async drain(): Promise<void> {
        while (this.#active.size > 0) {
            await Promise.allSettled([...this.#active]);
        }
    }
}
