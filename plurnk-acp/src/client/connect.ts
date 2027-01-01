// {§acp-daemon-client} {§acp-proposal-resolve} Connection handshake, session update/gate dispatch, and startup retry loop for PlurnkAcpClient.
import { createHttpStream, type AcpCookieStore } from "@agentclientprotocol/sdk/experimental/http-client";
import {
    client as createRawAcpClient,
    methods,
    PROTOCOL_VERSION,
    type AuthStatusUpdateNotification,
    type ClientCapabilities,
    type ClientConnection,
    type CreateElicitationResponse,
    type InitializeResponse,
    type RequestPermissionResponse,
    type UpdateSessionNotification,
} from "@agentclientprotocol/sdk/experimental/v2/unstable";
import {
    createWebSocketStream,
    type WebSocketConstructor,
} from "@agentclientprotocol/sdk/experimental/ws-client";
import {
    isRecord,
    type ServiceHibernatingNotification,
} from "@plurnk/plurnk-contracts";
import {
    ElicitationGateController,
    PermissionGateController,
    type PlurnkGateController,
} from "../client-gates.ts";
import {
    STARTUP_RETRY_MAX_MS,
    clampCursorAfterRewind,
    extractAfterCursorFromUpdate,
    extractHibernatingTelemetry,
    isStartupStartingProblem,
    normalizeWebSocketError,
    pickNewerAfterCursor,
    readHttpProblemFromResponse,
    sleepWithSignal,
    toAcpHttpUrl,
} from "./helpers.ts";
import {
    PlurnkClientHttpError,
    type PlurnkAcpClientOptions,
    type TrackedSessionRecord,
} from "./types.ts";

export interface PlurnkClientConnectHost {
    readonly options: PlurnkAcpClientOptions;
    readonly targetUrl: string;
    readonly wsConstructor: WebSocketConstructor;
    readonly cookieStore: AcpCookieStore;
    readonly fetchImpl: typeof fetch;
    readonly startupTimeoutMs: number;
    readonly startupRetryBaseMs: number;
    readonly observedCursors: Map<string, string>;
    readonly boundSessions: Map<string, TrackedSessionRecord>;
    readonly updateListeners: ReadonlySet<(n: UpdateSessionNotification) => void | Promise<void>>;
    readonly authStatusListeners: ReadonlySet<(n: AuthStatusUpdateNotification) => void | Promise<void>>;
    readonly disconnectListeners: ReadonlySet<(info: { readonly hibernating: ServiceHibernatingNotification | null }) => void | Promise<void>>;
    readonly gateListeners: ReadonlySet<(gate: PlurnkGateController) => void | Promise<void>>;
    readonly permissionGateListeners: ReadonlySet<(gate: PermissionGateController) => void | Promise<void>>;
    readonly elicitationGateListeners: ReadonlySet<(gate: ElicitationGateController) => void | Promise<void>>;
    readonly permissionGates: Map<string, PermissionGateController>;
    readonly elicitationGates: Map<string, ElicitationGateController>;
    readonly getPermissionHandler: () => PlurnkAcpClientOptions["onPermissionRequest"] | undefined;
    readonly getElicitationHandler: () => PlurnkAcpClientOptions["onElicitationRequest"] | undefined;
    readonly getConnection: () => ClientConnection | null;
    readonly setConnection: (conn: ClientConnection | null) => void;
    readonly getInitResponse: () => InitializeResponse | null;
    readonly setInitResponse: (res: InitializeResponse | null) => void;
    readonly setHasConnected: () => void;
    readonly isExplicitlyClosed: () => boolean;
    readonly setExplicitlyClosed: (closed: boolean) => void;
    readonly getHibernating: () => ServiceHibernatingNotification | null;
    readonly setHibernating: (payload: ServiceHibernatingNotification | null) => void;
    readonly recordHibernating: (payload: ServiceHibernatingNotification) => void;
    readonly wakeHibernatedWatchers: () => void;
    readonly supportsElicitation: () => boolean;
    readonly resolveHeaders: () => Promise<Record<string, string>>;
    readonly resolveTrackedSessionId: (sessionId: string) => string;
    readonly fetchWithAuth: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
}

export const connectPlurnkAcpClient = async (host: PlurnkClientConnectHost): Promise<InitializeResponse> => {
    const existingConn = host.getConnection();
    const existingInit = host.getInitResponse();
    if (existingConn !== null && !existingConn.signal.aborted && existingInit !== null) {
        return existingInit;
    }
    host.setExplicitlyClosed(false);
    host.setHibernating(null);

    const targetUrl = host.targetUrl;
    const parsedUrl = new URL(targetUrl);
    const useWebSocket = parsedUrl.protocol === "ws:" || parsedUrl.protocol === "wss:";
    const clientInfo = host.options.clientInfo ?? {
        name: "@plurnk/plurnk-acp-client",
        version: "1.0.0",
    };
    const defaultCapabilities: ClientCapabilities = {
        session: {
            commands: { skill: {} },
            promptSuggestions: {},
            rewind: {},
            ...host.options.capabilities?.session,
        },
        ...(host.supportsElicitation()
            ? { elicitation: { form: {}, url: {}, ...host.options.capabilities?.elicitation } }
            : host.options.capabilities?.elicitation !== undefined
              ? { elicitation: host.options.capabilities.elicitation }
              : {}),
        ...host.options.capabilities,
    };

    const connectOnce = async (): Promise<InitializeResponse> => {
        const initialHeaders = await host.resolveHeaders();
        const app = createRawAcpClient({ name: clientInfo.name });
        let activeConn: ClientConnection | null = null;

        let updateChain = Promise.resolve();
        app.onNotification(methods.client.session.update, (ctx) => {
            const { sessionId, update } = ctx.params;
            const resolvedSessionId = host.resolveTrackedSessionId(sessionId);
            if (update.sessionUpdate === "session_rewound" && typeof update.cursorId === "string") {
                const clamped = clampCursorAfterRewind(host.observedCursors.get(sessionId), update.cursorId);
                if (clamped === null) host.observedCursors.delete(sessionId);
                else host.observedCursors.set(sessionId, clamped);
                if (resolvedSessionId !== sessionId) {
                    const clampedResolved = clampCursorAfterRewind(
                        host.observedCursors.get(resolvedSessionId),
                        update.cursorId,
                    );
                    if (clampedResolved === null) host.observedCursors.delete(resolvedSessionId);
                    else host.observedCursors.set(resolvedSessionId, clampedResolved);
                }
                const tracked = host.boundSessions.get(resolvedSessionId);
                if (tracked !== undefined) {
                    tracked.latestCursorId = clampCursorAfterRewind(tracked.latestCursorId, update.cursorId);
                }
            }
            const candidateCursor = extractAfterCursorFromUpdate(update);
            if (candidateCursor !== null) {
                const nextObserved = pickNewerAfterCursor(host.observedCursors.get(sessionId), candidateCursor);
                if (nextObserved !== null) {
                    host.observedCursors.set(sessionId, nextObserved);
                }
                if (resolvedSessionId !== sessionId) {
                    const nextCanonicalObserved = pickNewerAfterCursor(
                        host.observedCursors.get(resolvedSessionId),
                        candidateCursor,
                    );
                    if (nextCanonicalObserved !== null) {
                        host.observedCursors.set(resolvedSessionId, nextCanonicalObserved);
                    }
                }
                const tracked = host.boundSessions.get(resolvedSessionId);
                if (tracked !== undefined) {
                    tracked.latestCursorId = pickNewerAfterCursor(tracked.latestCursorId, candidateCursor);
                }
            }
            const hib = extractHibernatingTelemetry(update);
            if (hib !== null) {
                host.recordHibernating(hib);
            }
            updateChain = updateChain
                .then(async () => {
                    for (const listener of host.updateListeners) {
                        await listener(ctx.params);
                    }
                })
                .catch(() => undefined);
            return updateChain;
        });

        app.onNotification(methods.client.auth.statusUpdate, async (ctx) => {
            for (const listener of host.authStatusListeners) {
                await listener(ctx.params);
            }
        });

        app.onNotification(methods.client.elicitation.complete, ({ params }) => {
            const existing = host.elicitationGates.get(params.elicitationId);
            if (existing !== undefined) {
                existing.completeExternally();
            }
        });

        app.onRequest(
            methods.client.session.requestPermission,
            async (ctx): Promise<RequestPermissionResponse> => {
                const permissionHandler = host.getPermissionHandler();
                if (permissionHandler !== undefined) {
                    return await permissionHandler(ctx.params, ctx.signal);
                }
                if (host.permissionGateListeners.size === 0 && host.gateListeners.size === 0) {
                    throw new Error("No permission gate handler registered on PlurnkAcpClient.");
                }
                const gate = new PermissionGateController(
                    ctx.params,
                    ctx.signal,
                    () => {
                        if (host.permissionGates.get(gate.id) === gate) {
                            host.permissionGates.delete(gate.id);
                        }
                    },
                    () => activeConn === null || activeConn.signal.aborted,
                );
                const previous = host.permissionGates.get(gate.id);
                if (previous !== undefined && previous !== gate) {
                    previous.abortOnDisconnect();
                }
                host.permissionGates.set(gate.id, gate);
                for (const listener of host.permissionGateListeners) {
                    await listener(gate);
                }
                for (const listener of host.gateListeners) {
                    await listener(gate);
                }
                return await gate.responsePromise;
            },
        );

        app.onRequest(methods.client.elicitation.create, async (ctx): Promise<CreateElicitationResponse> => {
            const elicitationHandler = host.getElicitationHandler();
            if (elicitationHandler !== undefined) {
                return await elicitationHandler(ctx.params, ctx.signal);
            }
            if (host.elicitationGateListeners.size === 0 && host.gateListeners.size === 0) {
                throw new Error("No elicitation gate handler registered on PlurnkAcpClient.");
            }
            const gate = new ElicitationGateController(
                ctx.params,
                ctx.signal,
                () => {
                    if (host.elicitationGates.get(gate.id) === gate) {
                        host.elicitationGates.delete(gate.id);
                    }
                },
                () => activeConn === null || activeConn.signal.aborted,
            );
            const previous = host.elicitationGates.get(gate.id);
            if (previous !== undefined && previous !== gate) {
                previous.abortOnDisconnect();
            }
            host.elicitationGates.set(gate.id, gate);
            for (const listener of host.elicitationGateListeners) {
                await listener(gate);
            }
            for (const listener of host.gateListeners) {
                await listener(gate);
            }
            return await gate.responsePromise;
        });

        const rawStream = useWebSocket
            ? createWebSocketStream(targetUrl, {
                  WebSocket: host.wsConstructor,
                  headers: initialHeaders,
                  cookieStore: host.cookieStore,
              })
            : createHttpStream(targetUrl, {
                  fetch: (input, init) => host.fetchWithAuth(input, init),
                  cookieStore: host.cookieStore,
              });
        const stream =
            host.options.streamWrapper !== undefined
                ? host.options.streamWrapper(rawStream)
                : rawStream;

        const conn = app.connect(stream);
        activeConn = conn;
        host.setConnection(conn);
        void conn.closed
            .finally(() => {
                if (host.getConnection() === conn) {
                    host.setConnection(null);
                    host.setInitResponse(null);
                    for (const gate of [...host.permissionGates.values()]) {
                        gate.abortOnDisconnect();
                    }
                    host.permissionGates.clear();
                    for (const gate of [...host.elicitationGates.values()]) {
                        gate.abortOnDisconnect();
                    }
                    host.elicitationGates.clear();
                    if (!host.isExplicitlyClosed()) {
                        const snapshotHibernating = host.getHibernating();
                        for (const listener of host.disconnectListeners) {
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
            host.setInitResponse(initRes);
            host.setHasConnected();
            host.wakeHibernatedWatchers();
            return initRes;
        } catch (err) {
            conn.close();
            if (host.getConnection() === conn) {
                host.setConnection(null);
                host.setInitResponse(null);
            }
            throw err;
        }
    };

    const deadline = Date.now() + host.startupTimeoutMs;
    let delayMs = host.startupRetryBaseMs;
    let unauthorizedRetried = false;
    let postAdmitRetried = false;
    const probeUrl = toAcpHttpUrl(host.options.url, { passive: true });

    while (true) {
        try {
            return await connectOnce();
        } catch (err) {
            if (!useWebSocket || host.isExplicitlyClosed()) {
                throw err;
            }
            if (isRecord(err) && typeof err.code === "number" && err.code !== -32000) {
                throw err;
            }
            const normalizedErr = normalizeWebSocketError(err, targetUrl);
            let probeRes: Response;
            try {
                const probeHeaders = await host.resolveHeaders();
                probeRes = await host.fetchImpl(probeUrl, {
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
                if (isStartupStartingProblem(problem) && remaining > 0 && !host.isExplicitlyClosed()) {
                    const waitMs = Math.min(delayMs, STARTUP_RETRY_MAX_MS, remaining);
                    delayMs = Math.min(STARTUP_RETRY_MAX_MS, Math.max(1, delayMs) * 2);
                    const waited = await sleepWithSignal(waitMs);
                    if (waited && !host.isExplicitlyClosed()) {
                        continue;
                    }
                }
                throw new PlurnkClientHttpError(503, problem);
            }

            if (probeRes.status === 401) {
                const problem = await readHttpProblemFromResponse(probeRes);
                if (!unauthorizedRetried && host.options.onUnauthorized !== undefined) {
                    unauthorizedRetried = true;
                    const refreshed = await host.options.onUnauthorized(problem);
                    if (refreshed && !host.isExplicitlyClosed()) {
                        continue;
                    }
                }
                throw new PlurnkClientHttpError(401, problem);
            }

            if (probeRes.status === 403) {
                const problem = await readHttpProblemFromResponse(probeRes);
                throw new PlurnkClientHttpError(403, problem);
            }

            if ((probeRes.status === 404 || probeRes.ok) && !postAdmitRetried && !host.isExplicitlyClosed()) {
                postAdmitRetried = true;
                continue;
            }

            throw normalizedErr;
        }
    }
};
