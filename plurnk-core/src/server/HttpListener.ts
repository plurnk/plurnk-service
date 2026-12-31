// {§http-host} — the daemon's one HTTP listener. Core binds it before it admits durable state
// ({§startup-admission}); exterior adapters mount routes on it at start() and never open
// a socket of their own (#641). Until the daemon admits it, after every module has started
// ({§module-contract}), every request is answered 503; after that each request goes to the
// longest mounted prefix, or receives 404 when no mounted prefix claims it.
import { lstat, mkdir, unlink } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createConnection } from "node:net";
import { dirname } from "node:path";
import type { Duplex } from "node:stream";
import { admitBrowserOrigin, errnoCode, Problems, type ProblemDetails } from "@plurnk/plurnk-contracts";
import {
    writeHttpProblem,
    writeUpgradeProblem,
    type HttpHost,
    type HttpRouteHandler,
    type HttpUpgradeHandler,
} from "@plurnk/plurnk-contracts/port";
import { ConfigurationError } from "@plurnk/plurnk-meta";

interface Mount {
    readonly prefix: string;
    readonly handler?: HttpRouteHandler;
    readonly upgrade?: HttpUpgradeHandler;
}

export const SECURITY_TXT_BODY = [
    "Contact: https://github.com/plurnk/plurnk-service/security/advisories/new",
    "Expires: 2027-12-01T00:00:00.000Z",
    "Preferred-Languages: en",
    "Policy: https://github.com/plurnk/plurnk-service/blob/main/SECURITY.md",
    "",
].join("\n");

export const LLMS_TXT_BODY = [
    "# Plurnk",
    "",
    "> Agentic operating environment exposing ACP v2, Streamable HTTP MCP, Watch SSE notifications, and OAuth 2.1 discovery on a single HTTP listener.",
    "",
    "## Endpoints",
    "",
    "- `/acp`: ACP v2 JSON-RPC 2.0 session control and collaboration over Streamable HTTP and WebSocket.",
    "- `/mcp`: Streamable HTTP Model Context Protocol server surface (`/mcp[/<workspace>[/<session>]]`).",
    "- `/mcp/server-card`: SEP-2127 MCP Server Card metadata (`application/mcp-server-card+json`, `/mcp[/<workspace>[/<session>]]/server-card`).",
    "- `/notifications`: Read-only Watch Server-Sent Events state replication (`/notifications[/<workspace>[/<session>]]`).",
    "- `/health`: Unauthenticated `GET`/`HEAD` readiness probe (`application/health+json`).",
    "- `/.well-known/ai-catalog.json`: AI Catalog advertising the hosted MCP Server Card (`application/ai-catalog+json`).",
    "- `/.well-known/oauth-protected-resource`: RFC 9728 OAuth 2.1 Protected Resource Metadata (when authentication is enabled).",
    "- `/.well-known/oauth-authorization-server`: RFC 8414 Authorization Server Metadata (when workload token exchange is enabled).",
    "- `/.well-known/jwks.json`: Public JSON Web Key Set for workload identity verification (when workload identity is hosted).",
    "- `/.well-known/security.txt`: RFC 9116 vulnerability disclosure policy.",
    "",
].join("\n");

const parseQValue = (params: readonly string[]): number | null => {
    for (const rawParam of params) {
        const eq = rawParam.indexOf("=");
        if (eq <= 0) continue;
        const name = rawParam.slice(0, eq).trim().toLowerCase();
        if (name !== "q") continue;
        const val = rawParam.slice(eq + 1).trim();
        if (!/^(?:0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/u.test(val)) return null;
        return Number.parseFloat(val);
    }
    return 1;
};

// {§http-host} RFC 9110 §12.5.1 content negotiation for root `GET /` and `HEAD /`:
// returns true ONLY when `Accept` explicitly names `text/markdown` with `q > 0` strictly
// ahead of `text/html` (never matching wildcard `*/*`, `text/*`, or browser `text/html,...`).
export const prefersMarkdownOverHtml = (acceptHeader: string | readonly string[] | undefined): boolean => {
    const raw = typeof acceptHeader === "string"
        ? acceptHeader
        : Array.isArray(acceptHeader)
          ? acceptHeader.join(",")
          : "";
    if (raw.trim().length === 0) return false;
    let explicitMarkdownQ: number | null = null;
    let explicitHtmlQ: number | null = null;
    let textWildcardQ: number | null = null;
    let anyWildcardQ: number | null = null;
    for (const item of raw.split(",")) {
        const trimmed = item.trim();
        if (trimmed.length === 0) continue;
        const parts = trimmed.split(";");
        const mediaRange = (parts[0] ?? "").trim().toLowerCase();
        const q = parseQValue(parts.slice(1));
        if (q === null) continue;
        if (mediaRange === "text/markdown") {
            explicitMarkdownQ = explicitMarkdownQ === null ? q : Math.max(explicitMarkdownQ, q);
        } else if (mediaRange === "text/html") {
            explicitHtmlQ = explicitHtmlQ === null ? q : Math.max(explicitHtmlQ, q);
        } else if (mediaRange === "text/*") {
            textWildcardQ = textWildcardQ === null ? q : Math.max(textWildcardQ, q);
        } else if (mediaRange === "*/*") {
            anyWildcardQ = anyWildcardQ === null ? q : Math.max(anyWildcardQ, q);
        }
    }
    if (explicitMarkdownQ === null || explicitMarkdownQ <= 0) return false;
    const htmlQ = explicitHtmlQ ?? textWildcardQ ?? anyWildcardQ ?? 0;
    return explicitMarkdownQ > htmlQ;
};

export default class HttpListener implements HttpHost {
    static readonly #HEALTH_PATHS = new Set(["/health"]);
    static readonly #RESERVED_PATHS = new Set(["/health", "/.well-known/security.txt", "/llms.txt"]);
    static readonly #PROBE_PATHS = new Set(["/health", "/.well-known/security.txt", "/llms.txt", "/quiescence", "/storage"]);

    static #isPassiveObserver(method: string, url: URL): boolean {
        const { pathname } = url;
        if (pathname === "/acp") {
            if (method !== "GET" && method !== "HEAD" && method !== "POST" && method !== "DELETE") return false;
        } else if (pathname === "/notifications" || pathname.startsWith("/notifications/")) {
            if (method !== "GET" && method !== "HEAD") return false;
        } else {
            return false;
        }
        const values = url.searchParams.getAll("passive");
        return values.length === 1 && (values[0] === "1" || values[0] === "true");
    }
    static readonly #HEALTH_BODY = JSON.stringify({ status: "pass" });
    readonly #server: Server;
    readonly #host: string;
    readonly #socketPath: string | null;
    readonly #inheritedFd: boolean;
    readonly #onHealthProbe: (() => void | Promise<void>) | undefined;
    readonly #onActivity: ((pathname: string) => void) | undefined;
    #mounts: readonly Mount[] = [];
    #admitted = false;
    readonly #admissionBarrier = Promise.withResolvers<boolean>();
    #closing: Promise<void> | null = null;

    private constructor(
        host: string,
        socketPath: string | null,
        inheritedFd: boolean,
        onHealthProbe?: () => void | Promise<void>,
        onActivity?: (pathname: string) => void,
    ) {
        this.#host = host;
        this.#socketPath = socketPath;
        this.#inheritedFd = inheritedFd;
        this.#onHealthProbe = onHealthProbe;
        this.#onActivity = onActivity;
        this.#server = createServer((req, res) => { void this.#dispatch(req, res); });
        // {§http-host} Long-lived streaming/SSE routes manage their own heartbeats and expiry;
        // disable Node's default 300s requestTimeout while keeping headersTimeout active (#668).
        this.#server.requestTimeout = 0;
        this.#server.on("upgrade", (req, socket, head) => { void this.#upgrade(req, socket, head); });
    }

    // {§startup-admission} {§http-host} — consume systemd `sd_listen_fds(3)` socket activation
    // once at startup and scrub `LISTEN_*` from the environment so child subprocesses never inherit it.
    static consumeSocketActivation(
        env: NodeJS.ProcessEnv = process.env,
        pid: number = process.pid,
    ): number | null {
        const rawPid = env.LISTEN_PID;
        const rawFds = env.LISTEN_FDS;
        delete env.LISTEN_PID;
        delete env.LISTEN_FDS;
        delete env.LISTEN_FDNAMES;
        if (rawPid === undefined || rawPid.trim() !== String(pid)) return null;
        if (rawFds === undefined) return null;
        const trimmedFds = rawFds.trim();
        if (trimmedFds === "" || trimmedFds === "0") return null;
        if (!/^\d+$/u.test(trimmedFds)) {
            throw new ConfigurationError(
                "LISTEN_FDS",
                `LISTEN_FDS must be a non-negative integer; got ${JSON.stringify(rawFds)}.`,
            );
        }
        const count = Number.parseInt(trimmedFds, 10);
        if (count !== 1) {
            throw new ConfigurationError(
                "LISTEN_FDS",
                `PLURNK binds one HTTP listener and accepts LISTEN_FDS=1 (fd 3); got LISTEN_FDS=${count}.`,
            );
        }
        return 3;
    }

    static #probeUnixSocketInUse(socketPath: string): Promise<boolean> {
        return new Promise((resolvePromise) => {
            const probe = createConnection({ path: socketPath });
            probe.once("connect", () => {
                probe.destroy();
                resolvePromise(true);
            });
            probe.once("error", (err: NodeJS.ErrnoException) => {
                probe.destroy();
                resolvePromise(err.code !== "ECONNREFUSED" && err.code !== "ENOENT");
            });
        });
    }

    static async #prepareUnixSocketPath(socketPath: string): Promise<void> {
        await mkdir(dirname(socketPath), { recursive: true, mode: 0o700 });
        let stats;
        try {
            stats = await lstat(socketPath);
        } catch (cause) {
            if (errnoCode(cause) === "ENOENT") return;
            throw cause;
        }
        if (!stats.isSocket()) {
            const err: NodeJS.ErrnoException = new Error(
                `listen EADDRINUSE: path already exists and is not a socket ${socketPath}`,
            );
            err.code = "EADDRINUSE";
            throw err;
        }
        if (await HttpListener.#probeUnixSocketInUse(socketPath)) {
            const err: NodeJS.ErrnoException = new Error(
                `listen EADDRINUSE: address already in use ${socketPath}`,
            );
            err.code = "EADDRINUSE";
            throw err;
        }
        await unlink(socketPath).catch((cause: unknown) => {
            if (errnoCode(cause) !== "ENOENT") throw cause;
        });
    }

    // {§startup-admission} — a lost bind race rejects with the socket's own error, before
    // anything durable has been touched.
    static async bind(options: {
        readonly host: string;
        readonly port: number;
        readonly socketPath?: string | null;
        readonly fd?: number | null;
        readonly onHealthProbe?: () => void | Promise<void>;
        readonly onActivity?: (pathname: string) => void;
    }): Promise<HttpListener> {
        const inheritedFd = options.fd != null;
        const normalizedSocket =
            !inheritedFd && typeof options.socketPath === "string" && options.socketPath.trim().length > 0
                ? options.socketPath.trim()
                : null;
        if (normalizedSocket !== null) {
            await HttpListener.#prepareUnixSocketPath(normalizedSocket);
        }
        const listener = new HttpListener(
            options.host,
            normalizedSocket,
            inheritedFd,
            options.onHealthProbe,
            options.onActivity,
        );
        await new Promise<void>((resolve, reject) => {
            const onError = (cause: Error): void => {
                listener.#server.off("listening", onListening);
                reject(cause);
            };
            const onListening = (): void => {
                listener.#server.off("error", onError);
                resolve();
            };
            listener.#server.once("error", onError);
            listener.#server.once("listening", onListening);
            if (options.fd != null) {
                listener.#server.listen({ fd: options.fd });
            } else if (normalizedSocket !== null) {
                listener.#server.listen(normalizedSocket);
            } else {
                listener.#server.listen(options.port, options.host);
            }
        });
        return listener;
    }

    httpAddress(): { readonly host: string; readonly port: number; readonly socketPath?: string } {
        if (!this.#server.listening) throw new Error("http listener: not bound");
        const address = this.#server.address();
        if (typeof address === "string") {
            return {
                host: "127.0.0.1",
                port: 0,
                ...(address.length > 0 ? { socketPath: address } : this.#socketPath !== null ? { socketPath: this.#socketPath } : {}),
            };
        }
        if (address === null) {
            if (this.#inheritedFd) {
                return { host: "127.0.0.1", port: 0 };
            }
            if (this.#socketPath !== null) {
                return { host: "127.0.0.1", port: 0, socketPath: this.#socketPath };
            }
            throw new Error("http listener: not bound to a TCP address");
        }
        const host = this.#inheritedFd && address.address.length > 0 ? address.address : this.#host;
        return { host, port: address.port };
    }

    // A prefix is an absolute pathname. "/" is the root and receives what nothing longer claims;
    // any other prefix claims itself and the subtree beneath it, never a longer sibling name.
    static isPrefix(prefix: string): boolean {
        const absolute = prefix.startsWith("/") && !prefix.includes("?") && !prefix.includes("#");
        return absolute && !(prefix.length > 1 && prefix.endsWith("/"));
    }

    registerHttpRoute(prefix: string, handler: HttpRouteHandler): void {
        if (!HttpListener.isPrefix(prefix)) throw new Error(`http listener: '${prefix}' is not an absolute pathname prefix`);
        if (HttpListener.#RESERVED_PATHS.has(prefix)) throw new Error(`http listener: '${prefix}' is reserved`);
        const existing = this.#mounts.find((mount) => mount.prefix === prefix);
        if (existing?.handler !== undefined) {
            throw new Error(`http listener: '${prefix}' is already mounted`);
        }
        const entry: Mount = { prefix, handler, ...(existing?.upgrade === undefined ? {} : { upgrade: existing.upgrade }) };
        this.#mounts = [...this.#mounts.filter((mount) => mount.prefix !== prefix), entry]
            .toSorted((a, b) => b.prefix.length - a.prefix.length);
    }

    registerHttpUpgrade(prefix: string, upgrade: HttpUpgradeHandler): void {
        if (!HttpListener.isPrefix(prefix)) throw new Error(`http listener: '${prefix}' is not an absolute pathname prefix`);
        if (HttpListener.#RESERVED_PATHS.has(prefix)) throw new Error(`http listener: '${prefix}' is reserved`);
        const existing = this.#mounts.find((mount) => mount.prefix === prefix);
        if (existing?.upgrade !== undefined) {
            throw new Error(`http listener: '${prefix}' upgrade is already mounted`);
        }
        const entry: Mount = { prefix, upgrade, ...(existing?.handler === undefined ? {} : { handler: existing.handler }) };
        this.#mounts = [...this.#mounts.filter((mount) => mount.prefix !== prefix), entry]
            .toSorted((a, b) => b.prefix.length - a.prefix.length);
    }

    // {§module-contract} — the daemon admits the listener once every module has started, so
    // readiness never depends on the order modules mounted in.
    admit(): void {
        this.#admitted = true;
        this.#admissionBarrier.resolve(true);
    }

    async close(): Promise<void> {
        if (!this.#admitted) {
            this.#admissionBarrier.resolve(false);
        }
        this.#closing ??= new Promise<void>((resolve, reject) => {
            this.#server.close((cause) => (cause === undefined ? resolve() : reject(cause)));
            this.#server.closeIdleConnections();
        });
        await this.#closing;
    }

    #mountFor(pathname: string): Mount | null {
        for (const mount of this.#mounts) {
            const { prefix } = mount;
            if (prefix === "/" || pathname === prefix || pathname.startsWith(`${prefix}/`)) return mount;
        }
        return null;
    }

    async #dispatch(req: IncomingMessage, res: ServerResponse): Promise<void> {
        let parsedUrl: URL;
        try {
            parsedUrl = new URL(req.url ?? "/", "http://listener");
        } catch {
            HttpListener.#answer(res, Problems.create(
                "http", "request-target-invalid", 400, "The request target is not a URL the listener can route.",
                { stage: "routing", retryable: false },
            ));
            return;
        }
        const { pathname } = parsedUrl;
        if (!this.#admitted) {
            if (this.#inheritedFd && !HttpListener.#RESERVED_PATHS.has(pathname)) {
                const admitted = await this.#admissionBarrier.promise;
                if (!admitted) {
                    HttpListener.#answer(res, Problems.create(
                        "http",
                        "service-starting",
                        503,
                        "The PLURNK service owns this listener but has not admitted its client interface yet.",
                        { stage: "startup", retryable: true },
                    ));
                    return;
                }
            } else {
                // The daemon has not admitted its client interface. A request that arrives in that
                // window is told to come back, not that the address is wrong.
                HttpListener.#answer(res, Problems.create(
                    "http",
                    "service-starting",
                    503,
                    "The PLURNK service owns this listener but has not admitted its client interface yet.",
                    { stage: "startup", retryable: true },
                ));
                return;
            }
        }
        if (HttpListener.#HEALTH_PATHS.has(pathname)) {
            const method = req.method ?? "GET";
            if (method !== "GET" && method !== "HEAD") {
                HttpListener.#answer(
                    res,
                    Problems.create(
                        "http",
                        "method-not-allowed",
                        405,
                        "Health probes support only GET and HEAD.",
                        { stage: "routing", retryable: false },
                    ),
                    { allow: "GET, HEAD" },
                );
                return;
            }
            try {
                await this.#onHealthProbe?.();
            } catch (cause) {
                console.error("Health probe hook failed:", cause);
            }
            res.writeHead(200, {
                "content-type": "application/health+json; charset=utf-8",
                "cache-control": "no-store",
                "content-length": String(Buffer.byteLength(HttpListener.#HEALTH_BODY)),
            });
            res.end(method === "HEAD" ? undefined : HttpListener.#HEALTH_BODY);
            return;
        }
        if (pathname === "/.well-known/security.txt") {
            const method = req.method ?? "GET";
            if (method !== "GET" && method !== "HEAD") {
                HttpListener.#answer(
                    res,
                    Problems.create(
                        "http",
                        "method-not-allowed",
                        405,
                        "/.well-known/security.txt supports only GET and HEAD.",
                        { stage: "routing", retryable: false },
                    ),
                    { allow: "GET, HEAD" },
                );
                return;
            }
            res.writeHead(200, {
                "content-type": "text/plain; charset=utf-8",
                "cache-control": "public, max-age=86400",
                "content-length": String(Buffer.byteLength(SECURITY_TXT_BODY)),
            });
            res.end(method === "HEAD" ? undefined : SECURITY_TXT_BODY);
            return;
        }
        if (
            pathname === "/llms.txt"
            || (pathname === "/"
                && (req.method === "GET" || req.method === "HEAD" || req.method === undefined)
                && prefersMarkdownOverHtml(req.headers.accept))
        ) {
            const method = req.method ?? "GET";
            if (method !== "GET" && method !== "HEAD") {
                HttpListener.#answer(
                    res,
                    Problems.create(
                        "http",
                        "method-not-allowed",
                        405,
                        "/llms.txt supports only GET and HEAD.",
                        { stage: "routing", retryable: false },
                    ),
                    { allow: "GET, HEAD" },
                );
                return;
            }
            const browserOrigin = admitBrowserOrigin(req, {
                allowOrigin: "",
                listener: this.httpAddress(),
                domain: "http",
                codePrefix: "http",
            });
            if (!browserOrigin.ok) {
                HttpListener.#answer(res, browserOrigin.problem);
                return;
            }
            res.writeHead(200, {
                "content-type": "text/markdown; charset=utf-8",
                "cache-control": "public, max-age=300",
                "x-content-type-options": "nosniff",
                ...(pathname === "/" ? { vary: "Accept" } : {}),
                "content-length": String(Buffer.byteLength(LLMS_TXT_BODY)),
            });
            res.end(method === "HEAD" ? undefined : LLMS_TXT_BODY);
            return;
        }
        const handler = this.#mountFor(pathname)?.handler ?? null;
        if (handler === null) {
            HttpListener.#answer(res, Problems.create(
                "http", "route-not-found", 404, "The requested HTTP route does not exist.",
                { stage: "routing", retryable: false },
            ));
            return;
        }
        const isActiveRequest =
            !HttpListener.#PROBE_PATHS.has(pathname)
            && !pathname.startsWith("/quiescence/")
            && !pathname.startsWith("/storage/")
            && !HttpListener.#isPassiveObserver(req.method ?? "GET", parsedUrl);
        let closeNoted = false;
        const noteRequestEnd = (): void => {
            if (closeNoted) return;
            closeNoted = true;
            this.#onActivity?.(pathname);
        };
        if (isActiveRequest) {
            this.#onActivity?.(pathname);
            res.once("close", noteRequestEnd);
            res.once("finish", noteRequestEnd);
        }
        try {
            await handler(req, res);
        } catch (cause) {
            // {§http-host} A mounted route's failure ends its own request, never the daemon.
            console.error(`HTTP route failed: ${req.method ?? "GET"} ${pathname}:`, cause);
            if (res.writableEnded) return;
            if (res.headersSent) {
                res.destroy();
                return;
            }
            HttpListener.#answer(res, Problems.create(
                "http", "route-failed", 500, "The mounted route failed while answering the request.",
                { stage: "route", retryable: false },
            ));
        } finally {
            if (isActiveRequest && (res.writableEnded || res.destroyed)) {
                noteRequestEnd();
            }
        }
    }

    async #upgrade(req: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
        let parsedUrl: URL;
        try {
            parsedUrl = new URL(req.url ?? "/", "http://listener");
        } catch {
            HttpListener.#answerUpgrade(socket, Problems.create(
                "http", "request-target-invalid", 400, "The request target is not a URL the listener can route.",
                { stage: "routing", retryable: false },
            ));
            return;
        }
        const { pathname } = parsedUrl;
        if (!this.#admitted) {
            if (this.#inheritedFd && !HttpListener.#RESERVED_PATHS.has(pathname)) {
                const admitted = await this.#admissionBarrier.promise;
                if (!admitted) {
                    HttpListener.#answerUpgrade(socket, Problems.create(
                        "http",
                        "service-starting",
                        503,
                        "The PLURNK service owns this listener but has not admitted its client interface yet.",
                        { stage: "startup", retryable: true },
                    ));
                    return;
                }
            } else {
                HttpListener.#answerUpgrade(socket, Problems.create(
                    "http",
                    "service-starting",
                    503,
                    "The PLURNK service owns this listener but has not admitted its client interface yet.",
                    { stage: "startup", retryable: true },
                ));
                return;
            }
        }
        const handler = this.#mountFor(pathname)?.upgrade ?? null;
        if (handler === null) {
            HttpListener.#answerUpgrade(socket, Problems.create(
                "http", "route-not-found", 404, "The requested HTTP route does not exist.",
                { stage: "routing", retryable: false },
            ));
            return;
        }
        const isActiveUpgrade =
            !HttpListener.#PROBE_PATHS.has(pathname)
            && !pathname.startsWith("/quiescence/")
            && !pathname.startsWith("/storage/")
            && !HttpListener.#isPassiveObserver(req.method ?? "GET", parsedUrl);
        if (isActiveUpgrade) {
            this.#onActivity?.(pathname);
            socket.once("close", () => {
                this.#onActivity?.(pathname);
            });
        }
        try {
            await handler(req, socket, head);
        } catch (cause) {
            // {§http-host} A mounted route's failure ends its own request, never the daemon.
            console.error(`HTTP upgrade failed: ${req.method ?? "GET"} ${pathname}:`, cause);
            if (socket.writableEnded || socket.destroyed) return;
            if ("bytesWritten" in socket && typeof socket.bytesWritten === "number" && socket.bytesWritten > 0) {
                socket.destroy();
                return;
            }
            HttpListener.#answerUpgrade(socket, Problems.create(
                "http", "route-failed", 500, "The mounted route failed while answering the request.",
                { stage: "route", retryable: false },
            ));
        }
    }

    static #answer(res: ServerResponse, problem: ProblemDetails, extraHeaders?: Record<string, string>): void {
        writeHttpProblem(res, problem, extraHeaders);
    }

    static #answerUpgrade(socket: Duplex, problem: ProblemDetails): void {
        writeUpgradeProblem(socket, problem);
    }
}
