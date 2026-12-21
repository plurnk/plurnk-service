// {§acp-session-owner} {§acp-proposal-resolve} {§acp-topology-scope}
// Per-connection ACP v2 AgentApp factory and JSON-RPC request/notification coordinator.

import { createRequire } from "node:module";
import { McpOverAcpHttpBridge } from "@agentclientprotocol/sdk/experimental/mcp-http";
import {
    McpOverAcpCaller,
    agent,
    methods,
    type AgentApp,
} from "@agentclientprotocol/sdk/experimental/v2/unstable";
import {
    Problems,
    createInsufficientScopeRefusal,
    evaluatePrincipalCapabilities,
    hasAnyActorAccess,
    hasAnySessionAccess,
    isRecord,
    type ProblemDetails,
    type TraceContextCarrier,
} from "@plurnk/plurnk-contracts";
import { isAllowedActorParticipantAction, isAllowedFilesPrincipalAction } from "./actions.ts";
import { registerConfigAndCancelHandlers } from "./agent/config-and-cancel.ts";
import type { AgentPeerRuntime, ConnectionAgentContext } from "./agent/context.ts";
import { registerSessionPromptHandler } from "./agent/prompt.ts";
import { registerSessionLifecycleHandlers } from "./agent/session-lifecycle.ts";
import { applyWorkspaceRenamed, broadcastWorkspaceCommandsUpdate } from "./events.ts";
import { buildAuthStatus, toRequestError, type AcpPeer } from "./sessions.ts";

export type { ConnectionAgentContext };

const ACTOR_PARTICIPANT_RPC_METHODS: ReadonlySet<string> = new Set([
    methods.agent.auth.status,
    methods.agent.auth.logout,
    methods.agent.session.list,
    methods.agent.session.resume,
    methods.agent.session.prompt,
    methods.agent.session.status,
    methods.agent.session.close,
    methods.agent.toolCall.cancel,
]);

export const createConnectionAgent = (
    host: ConnectionAgentContext,
    connInfo: {
        readonly subject?: string | null;
        readonly handle?: string;
        readonly name?: string;
        readonly picture?: string;
        readonly locale?: string;
        readonly zoneinfo?: string;
        readonly scopes?: readonly string[];
        readonly canDelegateActor?: boolean;
        readonly identityAssertion?: string;
        readonly traceContext?: TraceContextCarrier;
        readonly expiresAt?: number;
        readonly closeTransport?: (code?: number, reason?: string) => void;
        readonly onRpcRequest?: <T>(method: string, params: unknown, run: () => Promise<T>) => Promise<T>;
    },
): AgentApp => {
    const { seam, opts, peers, gates, optionSync, notifyPeerSession } = host;

    const notifyAuthStatusChanged = (): void => {
        const status = buildAuthStatus(seam);
        const json = JSON.stringify(status);
        const scopesSupported = seam.credentials.face()?.scopesSupported;
        for (const p of peers) {
            if (p.client === null || p.lastAuthStatusJson === json) continue;
            const peerEval = evaluatePrincipalCapabilities(p.scopes, { scopesSupported });
            if (
                !peerEval.ok ||
                (!hasAnySessionAccess(peerEval.capabilities) && !hasAnyActorAccess(peerEval.capabilities))
            ) {
                continue;
            }
            p.lastAuthStatusJson = json;
            void p.client.notify(methods.client.auth.statusUpdate, status).catch(() => undefined);
        }
    };

    const notifyWorkspaceCommandsChanged = async (workspaceId: number, excludePeer?: AcpPeer): Promise<void> => {
        await broadcastWorkspaceCommandsUpdate(seam, peers, notifyPeerSession, workspaceId, excludePeer);
    };

    const actionCallbacks = {
        excerptChars: opts.excerptChars,
        ...(host.actorDirectory !== undefined ? { actorDirectory: host.actorDirectory } : {}),
        peers,
        ...(host.withQuiescenceProbe !== undefined ? { withQuiescenceProbe: host.withQuiescenceProbe } : {}),
        onWorkspaceRenamed: (workspaceId: number, name: string) =>
            applyWorkspaceRenamed(peers, notifyPeerSession, workspaceId, name),
        onAuthStatusChanged: notifyAuthStatusChanged,
        getCommandsGeneration: (workspaceId: number) => optionSync.commandsGeneration(workspaceId),
        onWorkspaceCommandsChanged: async (workspaceId: number, prevGeneration?: number) => {
            if (prevGeneration !== undefined && optionSync.commandsGeneration(workspaceId) > prevGeneration) {
                await optionSync.flush(workspaceId);
                return;
            }
            await notifyWorkspaceCommandsChanged(workspaceId);
        },
        onSessionRewound: (workspaceId: number, sessionId: number, cursorId: string) => {
            for (const p of peers) {
                const notifiedIds = new Set<string>();
                for (const s of p.sessions.values()) {
                    if (s.workspaceId !== workspaceId || s.sessionId !== sessionId) continue;
                    s.translator.rewindToCursor(cursorId);
                    if (p.supportsRewind === true && !notifiedIds.has(s.acpSessionId)) {
                        notifiedIds.add(s.acpSessionId);
                        notifyPeerSession(p, s.acpSessionId, {
                            sessionUpdate: "session_rewound",
                            cursorId,
                        });
                    }
                }
            }
        },
    };

    const peer: AcpPeer = {
        subject: connInfo.subject ?? null,
        ...(connInfo.handle !== undefined ? { handle: connInfo.handle } : {}),
        ...(connInfo.name !== undefined ? { name: connInfo.name } : {}),
        ...(connInfo.picture !== undefined ? { picture: connInfo.picture } : {}),
        ...(connInfo.locale !== undefined ? { locale: connInfo.locale } : {}),
        ...(connInfo.zoneinfo !== undefined ? { zoneinfo: connInfo.zoneinfo } : {}),
        ...(connInfo.scopes !== undefined ? { scopes: connInfo.scopes } : {}),
        canDelegateActor: connInfo.canDelegateActor === true,
        ...(connInfo.identityAssertion !== undefined ? { identityAssertion: connInfo.identityAssertion } : {}),
        ...(connInfo.expiresAt !== undefined ? { expiresAt: connInfo.expiresAt } : {}),
        sessions: new Map(),
        closedSessions: new Set(),
        client: null,
        closeTransport: connInfo.closeTransport,
        closeWithProblem: async (problem: ProblemDetails) => {
            if (peer.client !== null) {
                const deliveries: Promise<unknown>[] = [];
                for (const session of new Set(peer.sessions.values())) {
                    deliveries.push(
                        peer.client
                            .notify(methods.client.session.update, {
                                sessionId: session.acpSessionId,
                                update: {
                                    sessionUpdate: "notice",
                                    severity: "error",
                                    title: problem.title,
                                    description: problem.detail,
                                    _meta: { plurnk: { problem } },
                                },
                            })
                            .catch(() => undefined),
                    );
                }
                await Promise.allSettled(deliveries);
                await new Promise<void>((resolve) => setImmediate(resolve));
            }
            peer.closeTransport?.();
        },
    };

    const acpPkg: unknown = createRequire(import.meta.url)("../package.json");
    if (!isRecord(acpPkg) || typeof acpPkg.version !== "string" || acpPkg.version.length === 0) {
        throw new Error("@plurnk/plurnk-acp package.json is missing a valid version.");
    }
    const acpPackageVersion = acpPkg.version;
    const serviceVersion =
        typeof seam.serviceVersion === "string" && seam.serviceVersion.length > 0
            ? seam.serviceVersion
            : acpPackageVersion;

    const mcpCaller = new McpOverAcpCaller({
        clientInfo: { name: "@plurnk/plurnk-service", version: serviceVersion },
    });
    const mcpBridge = new McpOverAcpHttpBridge(mcpCaller);

    const app = agent({ name: "@plurnk/plurnk-service" });
    {
        const origOnRequest: (...a: unknown[]) => unknown = app.onRequest.bind(app);
        const wrapRpc = connInfo.onRpcRequest;
        const wrappedOnRequest = (...args: unknown[]): AgentApp => {
            const method = String(args[0]);
            const rawHandler = args[args.length - 1];
            if (typeof rawHandler !== "function") {
                throw new TypeError(`Invalid ACP request handler for '${method}'.`);
            }
            const wrappedHandler = async (ctx: unknown): Promise<unknown> => {
                if (connInfo.expiresAt !== undefined && Date.now() >= connInfo.expiresAt) {
                    connInfo.closeTransport?.(1008, "token_expired");
                    throw toRequestError({
                        problem: Problems.create(
                            "acp:http",
                            "bearer-token-invalid",
                            401,
                            "The bearer token is invalid, expired, or not authorized for this resource.",
                            {
                                code: "acp/http/bearer-token-invalid",
                                stage: "authorization",
                                retryable: false,
                            },
                        ),
                    });
                }
                const params = isRecord(ctx) ? ctx.params : undefined;
                if (method !== methods.agent.initialize) {
                    const activeScopes = host.requestScopes ? host.requestScopes(peer.scopes) : peer.scopes;
                    const evaluated = evaluatePrincipalCapabilities(activeScopes, {
                        scopesSupported: seam.credentials.face()?.scopesSupported,
                    });
                    if (!evaluated.ok) {
                        throw toRequestError({
                            problem: createInsufficientScopeRefusal({
                                domain: "acp",
                                codePrefix: "acp",
                                requiredScopes: evaluated.requiredScopes,
                            }).problem,
                        });
                    }
                    if (!hasAnySessionAccess(evaluated.capabilities)) {
                        const actorAccess = hasAnyActorAccess(evaluated.capabilities);
                        if (method === "_plurnk/action") {
                            const kind = isRecord(params) && typeof params.kind === "string" ? params.kind : "";
                            const allowed =
                                isAllowedFilesPrincipalAction(kind, evaluated.capabilities) ||
                                (actorAccess && isAllowedActorParticipantAction(kind));
                            if (!allowed) {
                                throw toRequestError({
                                    problem: createInsufficientScopeRefusal({
                                        domain: "acp",
                                        codePrefix: "acp",
                                        requiredScopes: ["acp"],
                                    }).problem,
                                });
                            }
                        } else if (!(actorAccess && ACTOR_PARTICIPANT_RPC_METHODS.has(method))) {
                            throw toRequestError({
                                problem: createInsufficientScopeRefusal({
                                    domain: "acp",
                                    codePrefix: "acp",
                                    requiredScopes: ["acp"],
                                }).problem,
                            });
                        }
                    }
                }
                const invoke = () => Promise.resolve(Reflect.apply(rawHandler, undefined, [ctx]));
                return wrapRpc !== undefined ? wrapRpc(method, params, invoke) : invoke();
            };
            origOnRequest(...args.slice(0, -1), wrappedHandler);
            return app;
        };
        Reflect.set(app, "onRequest", wrappedOnRequest);
    }
    app.onNotification(methods.agent.mcp.message, (ctx) => {
        if (connInfo.expiresAt !== undefined && Date.now() >= connInfo.expiresAt) {
            connInfo.closeTransport?.(1008, "token_expired");
            return;
        }
        const activeScopes = host.requestScopes ? host.requestScopes(peer.scopes) : peer.scopes;
        const evaluated = evaluatePrincipalCapabilities(activeScopes, {
            scopesSupported: seam.credentials.face()?.scopesSupported,
        });
        if (
            !evaluated.ok ||
            (!evaluated.capabilities.acp &&
                !evaluated.capabilities.fullAuthority &&
                evaluated.capabilities.acpWorkspaces.size === 0 &&
                evaluated.capabilities.acpWorkspaceNames.size === 0)
        ) {
            return;
        }
        return mcpCaller.handleNotification(ctx);
    });

    app.onConnect((conn) => {
        peer.client = conn.client;
        peers.add(peer);
        void conn.closed.finally(() => {
            peers.delete(peer);
            gates.removePeer(peer);
            for (const bound of new Set(peer.sessions.values())) {
                bound.translator.clear();
            }
            peer.sessions.clear();
        });
    });

    const rt: AgentPeerRuntime = {
        host,
        peer,
        serviceVersion,
        mcpCaller,
        mcpBridge,
        actionCallbacks,
        notifyWorkspaceCommandsChanged,
        activeScopes: () => (host.requestScopes ? host.requestScopes(peer.scopes) : peer.scopes),
        activeTraceContext: () =>
            host.requestTraceContext ? host.requestTraceContext(connInfo.traceContext) : connInfo.traceContext,
    };

    registerConfigAndCancelHandlers(app, rt);
    registerSessionLifecycleHandlers(app, rt);
    registerSessionPromptHandler(app, rt);

    return app;
};
