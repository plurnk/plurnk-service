// WebSocket handler. {§ws-lifecycle} owns its operation surface; {§ws-lifecycle} owns
// address claims and settlement. Retained sockets follow {§scheme-operation-dispatch}
// and use the canonical network identity {§network-address}.

import { Validator } from "@plurnk/plurnk-contracts";
import type {
    SchemeCtx,
    SubscriptionHandle,
    StreamSubscription,
    ChannelProducerResult,
    PassthroughResult,
    SchemeManifest,
    SchemeHandler,
    RepresentationPreparationRequest,
    RepresentationPreparationResult,
    ResolvedEditStatement,
    SendStatement,
    KillStatement,
    EntryData,
    UrlPath,
    ProposalResult,
    ProposalApplyRequest,
    ProposalApplyResult,
    SchemeResult,
} from "@plurnk/plurnk-schemes";
import { NetworkAddress, Results } from "@plurnk/plurnk-schemes";
import {
    GuardBlockedError,
    isPublicUrl,
    outboundWebSocket,
    settleAllOrAggregate,
} from "@plurnk/plurnk-meta";
import { HostPolicy } from "./Guard.ts";
import {
    headersFingerprint,
    httpHttpsOnly,
    httpMaxConcurrent,
    httpMaxResponseBytes,
    httpPublicOnly,
    httpSchemesEnabled,
    requirePositiveIntegerEnv,
    webUserAgent,
} from "./HttpShared.ts";

// The inbound-frame channel - every message the origin pushes streams here.
const MESSAGES = "messages";

// The minimal WebSocket surface Ws needs - structurally satisfied by the global
// `WebSocket` and by the test fake. Events are read loosely: a `message` carries
// `data`, a `close` carries `code`/`reason`, an `error` carries `message`.
interface SocketEvent {
    readonly data?: unknown;
    readonly code?: number;
    readonly reason?: string;
    readonly message?: string;
    readonly error?: unknown;
}
interface Socket {
    readonly readyState: number;
    addEventListener(
        type: "open" | "message" | "close" | "error",
        listener: (event: SocketEvent) => void,
        options?: { once?: boolean },
    ): void;
    send(data: string): void;
    close(code?: number, reason?: string): void;
}
type SocketFactory = (url: string, headers?: ReadonlyArray<readonly [string, string]>) => Socket;

type SocketOwnerState = "claimed" | "connecting" | "open" | "settling";
interface SocketOwner {
    socket: Socket | null;
    state: SocketOwnerState;
    opened: boolean;
    killRequested: boolean;
    shutdownRequested: boolean;
    readonly headersFingerprint: string;
    shutdown(): Promise<void>;
    readonly done: Promise<void>;
    readonly acquisition: Promise<RepresentationPreparationResult>;
}

const WS_HEADER_TOKEN_RE = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/u;
const FORBIDDEN_WS_HANDSHAKE_HEADERS: ReadonlySet<string> = new Set([
    "connection",
    "sec-websocket-accept",
    "sec-websocket-key",
    "sec-websocket-version",
    "upgrade",
]);

// An admitted frame target, or the refusal that stands in for one ({§http-manifest}).
type OpenSocket = { ok: true; address: NetworkAddress; socket: Socket } | { ok: false; result: PassthroughResult };

const SOCKET_OPEN = 1;
const SOCKET_CLOSE_NORMAL = 1000;
const SOCKET_CLOSE_UNSUPPORTED_DATA = 4003;
const SOCKET_CLOSE_MESSAGE_TOO_BIG = 4009;
const SOCKET_CLOSE_INTERNAL_ERROR = 4011;

// Default: the runtime's global WebSocket (tests always inject, so this path is
// runtime-only). Fail-hard if the runtime lacks it.
const connectGlobal: SocketFactory = (url, headers = []) => {
    const effectiveHeaders: ReadonlyArray<readonly [string, string]> = headers.some(([k]) => k.toLowerCase() === "user-agent")
        ? headers
        : [["User-Agent", webUserAgent()], ...headers];
    return outboundWebSocket(url, { publicOnly: httpPublicOnly(), headers: effectiveHeaders });
};

export default class Ws implements SchemeHandler {
    static manifest: SchemeManifest = {
        name: "wss",
        authority: "resource",
        channels: { [MESSAGES]: "text/plain" },
        defaultChannel: MESSAGES,
        category: "data",
        writableBy: ["model", "client"],
        volatile: true,
        modelVisible: true,
        glyph: "🔌",
        traits: ["web"],
    };

    static enabled(env: NodeJS.ProcessEnv = process.env): boolean {
        return httpSchemesEnabled(env);
    }

    // The socket factory (injectable for tests) and the live-owner registry.
    // One READ owns each workspace+addressed scheme+canonical network pathname
    // through terminal cleanup; SEND/KILL act only through that owner.
    readonly #connect: SocketFactory;
    readonly #sockets = new Map<string, SocketOwner>();
    constructor(connect: SocketFactory = connectGlobal) {
        this.#connect = connect;
    }

    // {§ws-lifecycle} Claim and connect through native open plus durable channel
    // activation. READ then returns 102 while the owner and its retained
    // subscription continue to stream and settle independently.
    async prepareRepresentation(
        request: RepresentationPreparationRequest,
        ctx: SchemeCtx,
    ): Promise<RepresentationPreparationResult> {
        if (request.target.kind !== "url") {
            return Ws.#bad(400, "bad-target", "read requires a ws(s):// URL target.", {
                stage: "target-validation",
                retryable: false,
            });
        }
        const parsedHeaders = Ws.#parseHandshakeHeaders(request.headers);
        if (!Array.isArray(parsedHeaders)) return parsedHeaders;
        const requestedFingerprint = headersFingerprint(parsedHeaders);
        const address = Ws.#address(request.target);
        if (!(address instanceof NetworkAddress)) return address;
        const { url } = address;
        if (httpPublicOnly() && !(await isPublicUrl(url, { protocols: ["ws:", "wss:"] }))) {
            return Ws.#bad(403, "url-not-public", `${new URL(url).hostname} resolves to a non-public address outside operator policy.`, {
                target: url,
                stage: "target-validation",
                retryable: false,
            });
        }
        const pathname = request.pathname;
        const key = Ws.#key(ctx.workspaceId, address);
        const existing = this.#sockets.get(key);
        if (existing !== undefined) {
            if (parsedHeaders.length > 0 && requestedFingerprint !== existing.headersFingerprint) {
                return Ws.#bad(
                    409,
                    "active-socket-conflict",
                    `A WebSocket connection is already open for ${url} with different handshake headers; kill it before reconnecting.`,
                    {
                        target: url,
                        connectionState: existing.state,
                        stage: "connection",
                        retryable: false,
                    },
                );
            }
            return existing.opened ? { status: 200, connectionState: existing.state } : existing.acquisition;
        }
        const maxConcurrent = httpMaxConcurrent();
        if (maxConcurrent > 0 && this.#sockets.size >= maxConcurrent) {
            return Ws.#bad(
                429,
                "concurrency-limit",
                `Maximum concurrent WebSocket connections (${maxConcurrent}) reached.`,
                {
                    target: url,
                    maximumConcurrent: maxConcurrent,
                    stage: "connection",
                    retryable: true,
                },
            );
        }
        const done = Promise.withResolvers<void>();
        const shared = Promise.withResolvers<RepresentationPreparationResult>();
        const owner: SocketOwner = {
            socket: null,
            state: "claimed",
            opened: false,
            killRequested: false,
            shutdownRequested: false,
            headersFingerprint: requestedFingerprint,
            async shutdown() {},
            done: done.promise,
            acquisition: shared.promise,
        };
        this.#sockets.set(key, owner);
        const acquire = async (): Promise<RepresentationPreparationResult> => {
            let retained = false;
            let settled = false;

            try {
                // {§ws-lifecycle} Seed the declared channel before subscription open.
                const written = await ctx.entries.write(pathname, Ws.#seedEntry());
                if (Results.isErrorStatus(written.status)) return Ws.#passthrough(written);
                if (owner.shutdownRequested) return Ws.#cancelled(url);

                let requestCancel = () => { owner.shutdownRequested = true; };
                const handle: SubscriptionHandle = { cancel: () => requestCancel() };
                const subscription: StreamSubscription = await ctx.subscriptions.open(pathname, handle);
                if (owner.shutdownRequested) {
                    const cancelled = Ws.#cancelled(url);
                    await subscription.close(cancelled, "WebSocket execution was cancelled.");
                    return cancelled;
                }

                let socket: Socket;
                try {
                    socket = this.#connect(url, parsedHeaders);
                } catch (err) {
                    console.error("WebSocket connection failed", { url, err });
                    const detail = `The WebSocket connection to ${url} failed.`;
                    const result = Ws.#bad(502, "connect-failed", detail, {
                        target: url,
                        stage: "connection",
                        retryable: true,
                    });
                    await subscription.close(result, detail);
                    return result;
                }
                owner.socket = socket;
                owner.state = "connecting";
                const handshakeTimeoutMs = requirePositiveIntegerEnv("PLURNK_SCHEMES_HTTP_FETCH_TIMEOUT_MS");
                const handshakeSignal = AbortSignal.timeout(handshakeTimeoutMs);

                const acquisition = Promise.withResolvers<PassthroughResult>();
                let messages = 0;
                let settlement: Promise<void> | null = null;
                let frameFailure: { result: PassthroughResult & ChannelProducerResult; summary: string } | null = null;
                const pending = new Set<Promise<void>>();
                const onHandshakeTimeout = (): void => {
                    if (owner.state !== "connecting" || settled) return;
                    const detail = `The WebSocket connection to ${url} timed out after ${handshakeTimeoutMs}ms.`;
                    const result = Ws.#bad(502, "connection-timeout", detail, {
                        target: url,
                        timeoutMs: handshakeTimeoutMs,
                        stage: "connection",
                        retryable: true,
                    });
                    void settle(result, detail, {
                        code: SOCKET_CLOSE_INTERNAL_ERROR,
                        reason: "handshake timeout",
                    }).catch(reportCleanupFailure);
                };
                handshakeSignal.addEventListener("abort", onHandshakeTimeout, { once: true });
                const settle = (
                    terminal: PassthroughResult & ChannelProducerResult,
                    summary: string | (() => string),
                    transportClose?: { code: number; reason: string },
                    initial: PassthroughResult = terminal,
                ): Promise<void> => {
                    if (settled) return settlement ?? Promise.resolve();
                    settled = true;
                    owner.state = "settling";
                    handshakeSignal.removeEventListener("abort", onHandshakeTimeout);
                    subscription.removeEventListener("abort", onAbort);
                    settlement = (async () => {
                        const errors: unknown[] = [];
                        try {
                            await Promise.allSettled([...pending]);
                            const failedFrame = frameFailure;
                            const effectiveTerminal = !Results.isErrorStatus(terminal.status) && failedFrame !== null
                                ? failedFrame.result
                                : terminal;
                            const effectiveSummary = !Results.isErrorStatus(terminal.status) && failedFrame !== null
                                ? failedFrame.summary
                                : typeof summary === "function" ? summary() : summary;
                            if (transportClose !== undefined) {
                                try {
                                    socket.close(transportClose.code, transportClose.reason);
                                } catch (error) {
                                    errors.push(error);
                                }
                            }
                            try {
                                await subscription.close(effectiveTerminal, effectiveSummary);
                                if (!owner.opened) acquisition.resolve(initial);
                            } catch (error) {
                                if (!owner.opened) acquisition.reject(error);
                                errors.push(error);
                            }
                        } finally {
                            if (this.#sockets.get(key) === owner) this.#sockets.delete(key);
                            done.resolve();
                        }
                        if (errors.length === 1) throw errors[0];
                        if (errors.length > 1) throw new AggregateError(errors, "WebSocket terminal cleanup failed");
                    })();
                    return settlement;
                };
                const reportCleanupFailure = (error: unknown) => {
                    console.error("WebSocket terminal cleanup failed", { url, error });
                };
                const track = (task: Promise<void>): Promise<void> => {
                    pending.add(task);
                    void task.then(
                        () => pending.delete(task),
                        () => pending.delete(task),
                    );
                    return task;
                };
                const cancelled = () => Ws.#cancelled(url);
                requestCancel = () => {
                    owner.shutdownRequested = true;
                    const result = cancelled();
                    void settle(result, "WebSocket execution was cancelled.", {
                        code: SOCKET_CLOSE_NORMAL,
                        reason: "cancelled",
                    }).catch(reportCleanupFailure);
                };
                owner.shutdown = () => {
                    const result = cancelled();
                    return settle(result, () => `ws closed (${SOCKET_CLOSE_NORMAL}); ${messages} messages`, {
                        code: SOCKET_CLOSE_NORMAL,
                        reason: "shutdown",
                    });
                };

                const onAbort = () => requestCancel();
                subscription.addEventListener("abort", onAbort, { once: true });
                const setChannelState = ctx.channels.setState.bind(ctx.channels);
                const streamEvent = ctx.notify.streamEvent.bind(ctx.notify);
                let nativeOpened = false;
                let activation: Promise<void> = Promise.resolve();
                let persistenceTail: Promise<void> = Promise.resolve();
                socket.addEventListener("open", () => {
                    if (owner.state !== "connecting") return;
                    handshakeSignal.removeEventListener("abort", onHandshakeTimeout);
                    nativeOpened = true;
                    activation = track((async () => {
                        try {
                            const activated = await setChannelState(pathname, MESSAGES, "active");
                            if (Results.isErrorStatus(activated.status)) {
                                const result = Ws.#passthrough(activated);
                                void settle(
                                    result,
                                    result.problem?.detail ?? "WebSocket channel activation failed.",
                                    { code: SOCKET_CLOSE_INTERNAL_ERROR, reason: "activation failed" },
                                ).catch(reportCleanupFailure);
                                return;
                            }
                            if (owner.state !== "connecting") return;
                            streamEvent(pathname, MESSAGES, "active", 0);
                            owner.opened = true;
                            owner.state = "open";
                            acquisition.resolve({ shape: "passthrough", status: 102 });
                        } catch (err) {
                            console.error("WebSocket channel activation failed", { url, err });
                            const result = Ws.#bad(
                                500,
                                "channel-activation-failed",
                                "The WebSocket message channel could not enter its active state.",
                                {
                                    target: url,
                                    stage: "persistence",
                                    retryable: false,
                                },
                            );
                            void settle(
                                result,
                                result.problem?.detail ?? "WebSocket channel activation failed.",
                                { code: SOCKET_CLOSE_INTERNAL_ERROR, reason: "activation failed" },
                            ).catch(reportCleanupFailure);
                        }
                    })());
                }, { once: true });
                // {§ws-lifecycle} One owner chain makes transport order independent
                // of the subscription implementation's asynchronous scheduler.
                socket.addEventListener("message", (event) => {
                    if (!nativeOpened || settled || frameFailure !== null) return;
                    const data = event.data;
                    const persistence = persistenceTail.then(async () => {
                        await activation;
                        if (!owner.opened || frameFailure !== null) return;
                        if (typeof data !== "string") {
                            const detail = "The received WebSocket frame is binary; the messages channel accepts text only.";
                            const result = Ws.#bad(
                                415,
                                "binary-frame-unsupported",
                                detail,
                                {
                                    target: url,
                                    stage: "materialization",
                                    retryable: false,
                                },
                            );
                            frameFailure = { result, summary: detail };
                            void settle(
                                result,
                                detail,
                                { code: SOCKET_CLOSE_UNSUPPORTED_DATA, reason: "binary unsupported" },
                            ).catch(reportCleanupFailure);
                            return;
                        }
                        const maxFrameBytes = httpMaxResponseBytes();
                        const observedBytes = Buffer.byteLength(data, "utf8");
                        if (maxFrameBytes > 0 && observedBytes > maxFrameBytes) {
                            const detail = `The received WebSocket frame (${observedBytes} bytes) exceeded the ${maxFrameBytes}-byte limit.`;
                            const result = Ws.#bad(
                                413,
                                "frame-too-large",
                                detail,
                                {
                                    target: url,
                                    maximumBytes: maxFrameBytes,
                                    observedBytes,
                                    stage: "materialization",
                                    retryable: false,
                                },
                            );
                            frameFailure = { result, summary: detail };
                            void settle(
                                result,
                                detail,
                                { code: SOCKET_CLOSE_MESSAGE_TOO_BIG, reason: "message too big" },
                            ).catch(reportCleanupFailure);
                            return;
                        }
                        try {
                            await subscription.notifyChunk(MESSAGES, data, "text/plain");
                            messages += 1;
                        } catch (err) {
                            if (frameFailure !== null) return;
                            console.error("WebSocket message persistence failed", { url, err });
                            const result = Ws.#bad(
                                500,
                                "message-persistence-failed",
                                "The received WebSocket message could not be persisted.",
                                {
                                    target: url,
                                    stage: "persistence",
                                    retryable: false,
                                },
                            );
                            const failureSummary = result.problem?.detail ?? "WebSocket message persistence failed.";
                            frameFailure = { result, summary: failureSummary };
                            void settle(
                                result,
                                failureSummary,
                                { code: SOCKET_CLOSE_INTERNAL_ERROR, reason: "persistence failed" },
                            ).catch(reportCleanupFailure);
                        }
                    });
                    persistenceTail = persistence;
                    void track(persistence);
                });
                socket.addEventListener("error", (event) => {
                    const errCause = event.error instanceof Error ? (event.error.cause ?? event.error) : event.error;
                    if (errCause instanceof GuardBlockedError) {
                        const detail = `${new URL(url).hostname} resolves to a non-public address outside operator policy.`;
                        const result = Ws.#bad(403, "url-not-public", detail, {
                            target: url,
                            stage: "connection",
                            retryable: false,
                        });
                        void settle(result, detail).catch(reportCleanupFailure);
                        return;
                    }
                    console.error("WebSocket transport failed", { url, message: event.message });
                    const detail = `The WebSocket connection to ${url} failed.`;
                    const result = Ws.#bad(502, "connection-failed", detail, {
                        target: url,
                        stage: "connection",
                        retryable: true,
                    });
                    void settle(result, detail, {
                        code: SOCKET_CLOSE_INTERNAL_ERROR,
                        reason: "transport failed",
                    }).catch(reportCleanupFailure);
                });
                socket.addEventListener("close", (event) => {
                    if (!owner.opened && !owner.killRequested && !subscription.aborted) {
                        const detail = `The WebSocket connection to ${url} closed before it opened.`;
                        const result = Ws.#bad(502, "connection-failed", detail, {
                            target: url,
                            stage: "connection",
                            retryable: true,
                        });
                        void settle(result, detail).catch(reportCleanupFailure);
                        return;
                    }
                    const summary = () => `ws closed (${event.code ?? 0}); ${messages} messages`;
                    const initial = subscription.aborted ? cancelled() : { shape: "passthrough", status: 102 } as const;
                    const terminal = subscription.aborted ? initial : { shape: "passthrough", status: 200 } as const;
                    void settle(terminal, summary, undefined, initial).catch(reportCleanupFailure);
                });

                if (owner.shutdownRequested || subscription.aborted) requestCancel();
                const result = await acquisition.promise;
                if (owner.opened && result.status === 102) retained = true;
                return result;
            } finally {
                if (!retained && !settled) {
                    if (this.#sockets.get(key) === owner) this.#sockets.delete(key);
                    done.resolve();
                }
            }
        };
        void acquire().then(shared.resolve, shared.reject);
        return shared.promise;
    }

    async close(): Promise<void> {
        const owners = [...this.#sockets.values()];
        for (const owner of owners) owner.shutdownRequested = true;
        await settleAllOrAggregate(
            owners.map(async (owner) => {
                let shutdownError: unknown;
                try {
                    await owner.shutdown();
                } catch (error) {
                    shutdownError = error;
                }
                await owner.done;
                if (shutdownError !== undefined) throw shutdownError;
            }),
            "WebSocket shutdown failed",
        );
    }

    // edit and a recipient send target only an open owner whose native transport
    // is still OPEN. Both operations converge on one outbound-frame path.
    async editBatch(statements: readonly ResolvedEditStatement[], ctx: SchemeCtx): Promise<PassthroughResult | ProposalResult> {
        if (statements.length !== 1) {
            return Ws.#bad(
                409,
                "non-atomic-edit-batch",
                `${statements.length} edit statements cannot be committed atomically to one WebSocket connection.`,
                {
                    statements: statements.length,
                    stage: "mutation",
                    retryable: false,
                },
            );
        }
        const statement = statements[0];
        if (statement.headers !== null) return Ws.#optionsUnsupported();
        if (statement.target === null || statement.target.kind !== "url") {
            return Ws.#bad(400, "bad-target", "edit requires a ws(s):// URL target.", {
                stage: "target-validation",
                retryable: false,
            });
        }
        if (statement.lineMarker !== null) {
            return Ws.#bad(
                400,
                "line-edit-unsupported",
                "WebSocket edit sends one whole message and does not accept a line range.",
                {
                    stage: "mutation",
                    retryable: false,
                },
            );
        }
        const open = this.#openFor(statement.target, ctx, "edit");
        if (!open.ok) return open.result;
        return Ws.#propose("edit", statement.target, statement.body ?? "");
    }

    // {§op-shapes} — send is messaging; a kill closes the owner.
    async send(statement: SendStatement, ctx: SchemeCtx): Promise<PassthroughResult | ProposalResult> {
        if (statement.headers !== null || statement.attachments !== null) return Ws.#optionsUnsupported();
        if (statement.target === null || statement.target.kind !== "url") {
            return Ws.#bad(400, "bad-target", "send requires a ws(s):// URL target.", {
                stage: "target-validation",
                retryable: false,
            });
        }
        const open = this.#openFor(statement.target, ctx, "send");
        if (!open.ok) return open.result;
        return Ws.#propose("send", statement.target, statement.body?.raw ?? "");
    }

    // {§http-manifest} — a frame is data leaving the process, so edit and send propose
    // and write on the settlement. The socket is live, so this admission runs twice: once before
    // the proposal, so nobody is asked to approve a frame on a socket that is not open, and again
    // at apply, because it may have closed while the question was open.
    static #propose(operation: "edit" | "send", target: UrlPath, body: string): ProposalResult {
        return {
            shape: "proposal",
            status: 202,
            body: `${operation} ${target.raw}`,
            attrs: { effect: "host", operation, target, body },
        };
    }

    async applyResolution(request: ProposalApplyRequest, ctx: SchemeCtx): Promise<ProposalApplyResult> {
        const attrs = request.attrs as { operation?: unknown; target?: unknown; body?: unknown };
        const { operation, target } = attrs;
        if (typeof target !== "object" || target === null) {
            throw new Error("A WebSocket proposal is missing its target.");
        }
        const url = Validator.assertParsedPath(target);
        if (url.kind !== "url") throw new Error("A WebSocket proposal's target is a URL.");
        // This scheme proposes exactly two operations; a settlement never widens that set.
        if (operation !== "edit" && operation !== "send") {
            throw new Error(`A WebSocket proposal named an operation this scheme never proposes: ${String(operation)}.`);
        }
        const body = request.body ?? (typeof attrs.body === "string" ? attrs.body : "");
        return this.#write(url, body, ctx, operation);
    }

    #openFor(
        target: UrlPath,
        ctx: SchemeCtx,
        operation: "edit" | "send",
    ): OpenSocket {
        const address = Ws.#address(target);
        if (!(address instanceof NetworkAddress)) return { ok: false, result: address };
        const owner = this.#sockets.get(Ws.#key(ctx.workspaceId, address));
        if (owner === undefined) {
            return { ok: false, result: Ws.#bad(
                409,
                "no-open-socket",
                `No WebSocket connection is open for ${address.url}.`,
                {
                    target: address.url,
                    stage: "connection",
                    retryable: false,
                },
            ) };
        }
        const socket = owner.socket;
        if (owner.state !== "open" || socket === null || socket.readyState !== SOCKET_OPEN) {
            const connectionState = owner.state === "open" && socket?.readyState !== SOCKET_OPEN
                ? "settling"
                : owner.state;
            if (connectionState === "settling") owner.state = "settling";
            return { ok: false, result: Ws.#bad(
                409,
                "socket-not-open",
                `The WebSocket connection to ${address.url} is ${connectionState}; ${operation} requires open.`,
                {
                    target: address.url,
                    connectionState,
                    stage: "connection",
                    retryable: connectionState !== "settling",
                },
            ) };
        }
        return { ok: true, address, socket };
    }

    async #write(
        target: UrlPath,
        body: string,
        ctx: SchemeCtx,
        operation: "edit" | "send",
    ): Promise<PassthroughResult> {
        const open = this.#openFor(target, ctx, operation);
        if (!open.ok) return open.result;
        const { address, socket } = open;
        try {
            socket.send(body);
            return { shape: "passthrough", status: 200 };
        } catch (err) {
            console.error("WebSocket send failed", { operation, target: address.url, err });
            return Ws.#bad(502, "send-failed", "The WebSocket message could not be sent.", {
                target: address.url,
                stage: "transfer",
                retryable: false,
            });
        }
    }

    // kill closes or cancels the one claimed owner. Its terminal path settles
    // the read subscription before releasing the address.
    async kill(statement: KillStatement, ctx: SchemeCtx): Promise<PassthroughResult> {
        if (statement.headers !== null || statement.remote === true) return Ws.#optionsUnsupported();
        if (statement.target === null || statement.target.kind !== "url") {
            return Ws.#bad(400, "bad-target", "kill requires a ws(s):// URL target.", {
                stage: "target-validation",
                retryable: false,
            });
        }
        const address = Ws.#address(statement.target);
        if (!(address instanceof NetworkAddress)) return address;
        const owner = this.#sockets.get(Ws.#key(ctx.workspaceId, address));
        if (owner === undefined) {
            return Ws.#bad(
                404,
                "no-open-socket",
                `No WebSocket connection is open for ${address.url}.`,
                {
                    target: address.url,
                    stage: "connection",
                    retryable: false,
                },
            );
        }
        if (owner.state === "settling") return { shape: "passthrough", status: 200 };
        const socket = owner.socket;
        if (socket === null) {
            owner.killRequested = true;
            owner.shutdownRequested = true;
            owner.state = "settling";
            return { shape: "passthrough", status: 200 };
        }
        const priorState = owner.state;
        owner.killRequested = true;
        owner.state = "settling";
        try {
            socket.close(1000, "killed");
            return { shape: "passthrough", status: 200 };
        } catch (err) {
            if (this.#sockets.get(Ws.#key(ctx.workspaceId, address)) === owner) {
                owner.killRequested = false;
                owner.state = priorState;
            }
            console.error("WebSocket close failed", { target: address.url, err });
            return Ws.#bad(502, "close-failed", "The WebSocket connection could not be closed.", {
                target: address.url,
                stage: "connection",
                retryable: true,
            });
        }
    }

    // {§execution-output-identity}: all workspace callers address the same live connection.
    static #key(workspaceId: number, address: NetworkAddress): string {
        return `${workspaceId}:${address.url}`;
    }

    static #address(target: UrlPath): NetworkAddress | PassthroughResult {
        let address: NetworkAddress;
        try {
            address = NetworkAddress.from(target);
        } catch {
            return Ws.#bad(400, "bad-target", "WebSocket operations require a ws(s):// URL with an authority.", {
                stage: "target-validation",
                retryable: false,
            });
        }
        if (address.scheme !== "ws" && address.scheme !== "wss") {
            return Ws.#bad(400, "bad-target", "WebSocket operations require a ws(s):// URL target.", {
                stage: "target-validation",
                retryable: false,
            });
        }
        if (httpHttpsOnly() && address.scheme !== "wss") {
            return Ws.#bad(403, "scheme-not-permitted", "Plain ws:// is disabled by operator policy.", {
                target: address.url,
                stage: "target-validation",
                retryable: false,
            });
        }
        if (address.hasCredentials) {
            return Ws.#bad(400, "userinfo-not-allowed", "WebSocket URL userinfo is not allowed.", {
                target: address.url,
                stage: "target-validation",
                retryable: false,
            });
        }
        // {§http-host-policy} — an operator-confined deployment refuses other hosts before any I/O.
        if (!HostPolicy.permits(address.url)) {
            return Ws.#bad(403, "host-not-permitted", `${new URL(address.url).hostname} is outside the operator's web host policy.`, {
                target: address.url,
                stage: "target-validation",
                retryable: false,
            });
        }
        return address;
    }

    // {§ws-lifecycle} open() binds an existing entry, so seed the manifest shape.
    static #seedEntry(): EntryData {
        const channels = Object.fromEntries(
            Object.entries(Ws.manifest.channels).map(([name, mimetype]) => [name, { content: "", mimetype }]),
        );
        return { channels };
    }

    static #passthrough(result: SchemeResult): PassthroughResult & ChannelProducerResult {
        return Results.assertChannelProducerResult(
            { ...result, shape: "passthrough" },
        );
    }

    static #cancelled(url: string): PassthroughResult & ChannelProducerResult {
        return Ws.#bad(499, "cancelled", "WebSocket execution was cancelled.", {
            target: url,
            stage: "connection",
            retryable: false,
        });
    }

    static #parseHandshakeHeaders(
        headers: Readonly<Record<string, string>> | null,
    ): Array<[string, string]> | (PassthroughResult & ChannelProducerResult) {
        const out: Array<[string, string]> = [];
        for (const [name, value] of Object.entries(headers ?? {})) {
            if (!WS_HEADER_TOKEN_RE.test(name)) {
                return Ws.#bad(400, "invalid-header-name", `WebSocket header '${name}' is not a valid header name.`, {
                    stage: "target-validation",
                    retryable: false,
                });
            }
            if (FORBIDDEN_WS_HANDSHAKE_HEADERS.has(name.toLowerCase())) {
                return Ws.#bad(400, "invalid-header-name", `WebSocket handshake header '${name}' is managed by the transport.`, {
                    stage: "target-validation",
                    retryable: false,
                });
            }
            if (typeof value !== "string" || /[\r\n\0]/u.test(value)) {
                return Ws.#bad(400, "invalid-header-value", `WebSocket header '${name}' contains an invalid header value.`, {
                    stage: "target-validation",
                    retryable: false,
                });
            }
            out.push([name, value.trim()]);
        }
        return out;
    }

    static #optionsUnsupported(): PassthroughResult & ChannelProducerResult {
        return Ws.#bad(400, "options-unsupported", "WebSocket edit, send, and kill do not accept request headers, remote, or attachments.", {
            retryable: false,
        });
    }

    static #bad(
        status: number,
        kind: string,
        message: string,
        extensions: Readonly<Record<string, unknown>> = {},
    ): PassthroughResult & ChannelProducerResult {
        return Results.failure(
            "scheme:wss",
            kind,
            status,
            message,
            { shape: "passthrough" },
            extensions,
        );
    }
}
