// {§acp-http-authorization} {§workspace-files} ACP JSON-RPC and collaborative live-file WebSocket upgrade handlers.

import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import type { WebSocket } from "ws";
import {
    Problems,
    createInsufficientScopeRefusal,
    evaluatePrincipalCapabilities,
    extractW3cTraceContext,
    isWorkspaceFullAuthority,
    projectAdmissionSubject,
    satisfiesCapabilityScope,
} from "@plurnk/plurnk-contracts";
import { scheduleBearerExpiry, type WorkspaceFileLiveSession } from "@plurnk/plurnk-contracts/port";
import { createConnectionAgent } from "../agent.ts";
import { workspaceScopeTarget } from "../sessions.ts";
import {
    HEADER_CONNECTION_ID,
    admitAcpBrowserOrigin,
    admitRequest,
    httpProblem,
    serviceStoppingProblem,
    writeSocketProblem,
} from "../transport.ts";
import {
    isPassiveQuiescentRpc,
    parsePassiveQuery,
    type AcpHttpHost,
} from "./host.ts";
export async function handleAcpUpgrade(host: AcpHttpHost, req: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
        if (host.isStopped()) {
            writeSocketProblem(socket, serviceStoppingProblem());
            return;
        }
        let url: URL;
        try {
            url = new URL(req.url ?? "/acp", "http://listener");
        } catch {
            writeSocketProblem(
                socket,
                httpProblem("route-not-found", 404, "The requested ACP route does not exist.", {
                    stage: "routing",
                    retryable: false,
                }),
            );
            return;
        }
        const liveFilesMatch = /^\/acp\/([1-9]\d*)\/files\/live$/.exec(url.pathname);
        if (url.pathname !== "/acp" && liveFilesMatch === null) {
            writeSocketProblem(
                socket,
                httpProblem("route-not-found", 404, "The requested ACP route does not exist.", {
                    stage: "routing",
                    retryable: false,
                }),
            );
            return;
        }
        const browserOrigin = admitAcpBrowserOrigin(req, host.opts.allowOrigin, host.seam.httpAddress());
        if (!browserOrigin.ok) {
            writeSocketProblem(socket, browserOrigin.problem);
            return;
        }
        const admission = await admitRequest(host.seam.credentials, req, {
            allowWebSocketBearer: true,
            allowQueryAssumeScope: true,
        });
        if (!admission.ok) {
            writeSocketProblem(
                socket,
                admission.problem,
                admission.challenge.length > 0 ? { "WWW-Authenticate": admission.challenge } : {},
            );
            return;
        }
        if (liveFilesMatch !== null) {
            await handleLiveFileUpgrade(host, req, socket, head, url, Number(liveFilesMatch[1]), admission);
            return;
        }
        const parsedPassive = parsePassiveQuery(url);
        if (!parsedPassive.ok) {
            writeSocketProblem(socket, parsedPassive.problem);
            return;
        }
        let closeWs: ((code?: number, reason?: string) => void) | undefined;
        const wsOrigin = host.httpOrigin(req);
        const wsTraceContext = extractW3cTraceContext(req.headers);
        const app = createConnectionAgent(host.agentContext(wsOrigin), {
            ...projectAdmissionSubject(admission),
            ...(admission.picture !== undefined ? { picture: admission.picture } : {}),
            ...(admission.locale !== undefined ? { locale: admission.locale } : {}),
            ...(admission.zoneinfo !== undefined ? { zoneinfo: admission.zoneinfo } : {}),
            canDelegateActor: admission.canDelegateActor === true,
            ...(admission.identityAssertion !== undefined ? { identityAssertion: admission.identityAssertion } : {}),
            ...(wsTraceContext !== undefined ? { traceContext: wsTraceContext } : {}),
            ...(admission.expiresAt !== undefined ? { expiresAt: admission.expiresAt } : {}),
            closeTransport: (code, reason) => closeWs?.(code, reason),
            ...(parsedPassive.passive
                ? {
                      onRpcRequest: async <T>(method: string, params: unknown, run: () => Promise<T>): Promise<T> => {
                          const quiescent = isPassiveQuiescentRpc(method, params);
                          if (!quiescent) {
                              host.seam.noteActivity?.();
                          }
                          host.adjustActivePassiveRpc(1);
                          try {
                              return await host.requestContext.run(
                                  {
                                      ...projectAdmissionSubject(admission),
                                      ...(admission.picture !== undefined ? { picture: admission.picture } : {}),
                                      ...(admission.locale !== undefined ? { locale: admission.locale } : {}),
                                      ...(admission.zoneinfo !== undefined ? { zoneinfo: admission.zoneinfo } : {}),
                                      canDelegateActor: admission.canDelegateActor === true,
                                      ...(admission.identityAssertion !== undefined
                                          ? { identityAssertion: admission.identityAssertion }
                                          : {}),
                                      ...(admission.expiresAt !== undefined ? { expiresAt: admission.expiresAt } : {}),
                                      ...(wsTraceContext !== undefined ? { traceContext: wsTraceContext } : {}),
                                      origin: wsOrigin,
                                      passive: true,
                                      trackPassiveRpc: true,
                                  },
                                  run,
                              );
                          } finally {
                              host.adjustActivePassiveRpc(-1);
                              if (!quiescent) {
                                  host.seam.noteActivity?.();
                              }
                          }
                      },
                  }
                : {}),
        });
        const upgrade = host.acpServer.prepareWebSocketUpgrade({ agent: app });
        let hasAccepted = false;
        const onHeaders = (headers: string[], request: IncomingMessage): void => {
            if (request !== req) return;
            headers.push(`${HEADER_CONNECTION_ID}: ${upgrade.connectionId}`);
        };
        const cleanup = (): void => {
            host.wss.off("headers", onHeaders);
            socket.off("close", onUpgradeFailed);
            socket.off("error", onUpgradeFailed);
        };
        const onUpgradeFailed = (): void => {
            if (hasAccepted) return;
            cleanup();
            upgrade.reject();
        };
        try {
            host.wss.on("headers", onHeaders);
            socket.once("close", onUpgradeFailed);
            socket.once("error", onUpgradeFailed);
            host.wss.handleUpgrade(req, socket, head, (ws) => {
                hasAccepted = true;
                cleanup();
                if (parsedPassive.passive) {
                    host.passiveSockets.add(ws);
                }
                closeWs = (code = 1008, reason = "Connection closed") => {
                    try {
                        ws.close(code, reason);
                    } catch {
                        ws.terminate();
                    }
                };
                const stopExpiry = scheduleBearerExpiry(admission.expiresAt, () => {
                    closeWs?.(1008, "token_expired");
                });
                ws.once("close", stopExpiry);
                ws.once("error", stopExpiry);
                upgrade.accept(ws);
            });
        } catch {
            cleanup();
            upgrade.reject();
            writeSocketProblem(
                socket,
                httpProblem("request-failed", 500, "Failed to upgrade ACP WebSocket connection.", {
                    stage: "upgrade",
                    retryable: false,
                }),
            );
        }
    }

async function handleLiveFileUpgrade(
    host: AcpHttpHost,
        req: IncomingMessage,
        socket: Duplex,
        head: Buffer,
        url: URL,
        workspaceId: number,
        admission: {
            readonly subject: string | null;
            readonly handle?: string;
            readonly name?: string;
            readonly scopes?: readonly string[];
            readonly expiresAt?: number;
        },
    ): Promise<void> {
        if (typeof host.seam.openWorkspaceFileLiveSession !== "function") {
            writeSocketProblem(
                socket,
                httpProblem("route-not-found", 404, "Live collaborative workspace files are not supported by this daemon.", {
                    stage: "routing",
                    retryable: false,
                }),
            );
            return;
        }
        for (const key of url.searchParams.keys()) {
            if (key !== "path" && key !== "assume_scope") {
                writeSocketProblem(
                    socket,
                    httpProblem("files-query-invalid", 400, `Unsupported query parameter '${key}'.`, {
                        stage: "validation",
                        retryable: false,
                    }),
                );
                return;
            }
        }
        const filePath = url.searchParams.get("path");
        if (!filePath || filePath.trim().length === 0) {
            writeSocketProblem(
                socket,
                httpProblem("files-path-required", 400, "Query parameter 'path' is required.", {
                    stage: "validation",
                    retryable: false,
                }),
            );
            return;
        }

        const authActive = host.seam.credentials.face() !== null;
        const evaluated = evaluatePrincipalCapabilities(admission.scopes, {
            scopesSupported: host.seam.credentials.face()?.scopesSupported,
        });
        const fullAuthority = evaluated.ok && (evaluated.capabilities.acp || evaluated.capabilities.fullAuthority);
        let isWsFullAuth = fullAuthority;
        if (!fullAuthority) {
            const granted = await host.seam.listWorkspaces({ scopes: admission.scopes });
            const matchedWs = granted.find((w) => w.id === workspaceId);
            if (matchedWs === undefined) {
                writeSocketProblem(
                    socket,
                    Problems.create(
                        "core",
                        "workspace-not-found",
                        404,
                        `Workspace ${workspaceId} does not exist.`,
                        {},
                    ),
                );
                return;
            }
            isWsFullAuth =
                evaluated.ok &&
                isWorkspaceFullAuthority(
                    evaluated.capabilities,
                    workspaceScopeTarget(matchedWs.id, matchedWs.name),
                );
            const requiredScope = `files:write:${workspaceId}`;
            if (!evaluated.ok || !satisfiesCapabilityScope(evaluated.capabilities, requiredScope, granted)) {
                const refusal = createInsufficientScopeRefusal({
                    domain: "acp:http",
                    resourceOrigin: host.authResourceOrigin(req),
                    requiredScopes: [requiredScope],
                });
                writeSocketProblem(
                    socket,
                    refusal.problem,
                    refusal.challenge.length > 0 ? { "WWW-Authenticate": refusal.challenge } : {},
                );
                return;
            }
        }

        let liveWs: WebSocket | null = null;
        const queuedFrames: Array<
            | { readonly kind: "binary"; readonly frame: Uint8Array }
            | { readonly kind: "text"; readonly frame: string }
        > = [];
        let pendingClose: { readonly code: number; readonly reason: string } | null = null;

        let liveSession: WorkspaceFileLiveSession;
        try {
            const actor = admission.handle ?? admission.name;
            liveSession = await host.seam.openWorkspaceFileLiveSession({
                workspaceId,
                path: filePath,
                ...(actor !== undefined ? { actor } : {}),
                authenticated: authActive,
                isFullWorkspaceAuthority: isWsFullAuth,
                peer: {
                    sendBinary: (frame: Uint8Array) => {
                        if (liveWs === null) {
                            queuedFrames.push({ kind: "binary", frame });
                            return;
                        }
                        if (liveWs.readyState === liveWs.OPEN) {
                            liveWs.send(frame, { binary: true });
                        }
                    },
                    sendText: (frame: string) => {
                        if (liveWs === null) {
                            queuedFrames.push({ kind: "text", frame });
                            return;
                        }
                        if (liveWs.readyState === liveWs.OPEN) {
                            liveWs.send(frame, { binary: false });
                        }
                    },
                    close: (code: number, reason: string) => {
                        if (liveWs === null) {
                            pendingClose = { code, reason };
                            return;
                        }
                        try {
                            liveWs.close(code, reason);
                        } catch {
                            liveWs.terminate();
                        }
                    },
                },
            });
        } catch (cause) {
            const problem = Problems.fromError(cause) ?? httpProblem(
                "request-failed",
                500,
                "Failed to open live collaborative file room.",
                { stage: "upgrade", retryable: false },
            );
            if (problem.status === 403 && problem.type.endsWith("/insufficient-scope")) {
                const reqScope = typeof problem.requiredScope === "string" ? problem.requiredScope : `acp:${workspaceId}`;
                const refusal = createInsufficientScopeRefusal({
                    domain: "acp:http",
                    resourceOrigin: host.authResourceOrigin(req),
                    requiredScopes: [reqScope],
                    detail: problem.detail,
                });
                writeSocketProblem(
                    socket,
                    problem,
                    refusal.challenge.length > 0 ? { "WWW-Authenticate": refusal.challenge } : {},
                );
                return;
            }
            writeSocketProblem(socket, problem);
            return;
        }

        let hasAccepted = false;
        const onUpgradeFailed = (): void => {
            if (hasAccepted) return;
            socket.off("close", onUpgradeFailed);
            socket.off("error", onUpgradeFailed);
            void liveSession.close();
        };
        try {
            socket.once("close", onUpgradeFailed);
            socket.once("error", onUpgradeFailed);
            host.wss.handleUpgrade(req, socket, head, (ws) => {
                hasAccepted = true;
                socket.off("close", onUpgradeFailed);
                socket.off("error", onUpgradeFailed);
                host.passiveSockets.add(ws);
                liveWs = ws;
                for (const item of queuedFrames) {
                    if (ws.readyState !== ws.OPEN) break;
                    ws.send(item.frame, { binary: item.kind === "binary" });
                }
                queuedFrames.length = 0;
                if (pendingClose !== null) {
                    try {
                        ws.close(pendingClose.code, pendingClose.reason);
                    } catch {
                        ws.terminate();
                    }
                    void liveSession.close();
                    return;
                }
                ws.on("message", (rawData, isBinary) => {
                    if (admission.expiresAt !== undefined && Date.now() >= admission.expiresAt) {
                        try {
                            ws.close(1008, "token_expired");
                        } catch {
                            ws.terminate();
                        }
                        return;
                    }
                    if (isBinary) {
                        const bytes = rawData instanceof ArrayBuffer
                            ? new Uint8Array(rawData)
                            : Array.isArray(rawData)
                                ? new Uint8Array(Buffer.concat(rawData))
                                : new Uint8Array(rawData.buffer, rawData.byteOffset, rawData.byteLength);
                        liveSession.receiveBinary(bytes);
                    } else {
                        const text = Array.isArray(rawData)
                            ? Buffer.concat(rawData).toString("utf8")
                            : rawData instanceof ArrayBuffer
                                ? Buffer.from(rawData).toString("utf8")
                                : rawData.toString("utf8");
                        liveSession.receiveText(text);
                    }
                });
                let closed = false;
                let stopExpiry = (): void => {};
                const detach = (): void => {
                    if (closed) return;
                    closed = true;
                    stopExpiry();
                    void liveSession.close();
                };
                stopExpiry = scheduleBearerExpiry(admission.expiresAt, () => {
                    try {
                        ws.close(1008, "token_expired");
                    } catch {
                        ws.terminate();
                    }
                });
                ws.once("close", detach);
                ws.once("error", detach);
            });
        } catch {
            socket.off("close", onUpgradeFailed);
            socket.off("error", onUpgradeFailed);
            await liveSession.close();
            writeSocketProblem(
                socket,
                httpProblem("request-failed", 500, "Failed to upgrade live file WebSocket connection.", {
                    stage: "upgrade",
                    retryable: false,
                }),
            );
        }
    }
