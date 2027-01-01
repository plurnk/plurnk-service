import http from "node:http";
import type { Duplex } from "node:stream";
import { WebSocket } from "ws";
import {
    client as createRawAcpClient,
    methods,
    PROTOCOL_VERSION,
    type ClientApp,
    type ClientCapabilities,
} from "@agentclientprotocol/sdk/experimental/v2/unstable";
import type { WebSocketConstructor } from "@agentclientprotocol/sdk/experimental/ws-client";
import {
    effectiveWorkspaceFileAccess,
    effectiveWorkspaceScheduleAccess,
    evaluatePrincipalCapabilities,
    globalFilesAccessCeiling,
    hasWorkspaceParticipantAccess,
    isApplicationRuntimeStreamEvent,
    isDefaultExteriorActor,
    isRecord,
    isRuntimeTelemetryNotice,
    isSessionCapabilitySubset,
    listGrantedWorkspaceFileCapabilities,
    resolvePublicOrigin,
    toDaemonNotification,
    type ApplicationActionContext,
    type ApplicationCallerPrincipal,
    type ApplicationDaemonPolicy,
    type ApplicationEventHandler,
    type ApplicationInboxMessage,
    type ApplicationLoopProjection,
    type ApplicationRuntimeStreamEvent,
    type ApplicationRuntimeStreamHandler,
    type ApplicationRuntimeStreamPayloadMap,
    type ApplicationSessionProjection,
    type ApplicationStream,
    type ClientInteractionProjection,
    type CredentialAuthority,
    type CredentialFace,
    type DaemonNotificationEvent,
    type DaemonNotificationPayloadMap,
    type Effort,
    type ExteriorActorProfile,
    type LogEntryWire,
    type ModelRoute,
    type Notice,
    type ProblemDetails,
    type ProposalPolicy,
    type ProposalProjection,
    type ProposalResolution,
    type SessionVisibility,
    type TerminatedNotification,
    type TraceContextCarrier,
    type VerifiedBearerClaims,
} from "@plurnk/plurnk-contracts";
import type { ApplicationPort } from "@plurnk/plurnk-contracts/port";
import Module, { type AcpSetupSeam } from "../src/Module.ts";

export const WsConstructor = WebSocket as unknown as WebSocketConstructor;

export const waitFor = async (predicate: () => boolean, timeoutMs = 5_000): Promise<void> => {
    const deadline = Date.now() + timeoutMs;
    while (!predicate()) {
        if (Date.now() >= deadline) {
            throw new Error(`Timed out waiting for condition after ${timeoutMs}ms`);
        }
        await new Promise((r) => setTimeout(r, 10));
    }
};

export const createAcpClient = (capabilities?: ClientCapabilities): ClientApp =>
    createRawAcpClient().onConnect((conn) => {
        void conn.agent.request(methods.agent.initialize, {
            protocolVersion: PROTOCOL_VERSION,
            info: { name: "test-client", version: "1.0.0" },
            capabilities: capabilities ?? {
                session: {
                    commands: { skill: {} },
                    promptSuggestions: {},
                },
            },
        });
    });

export interface ProblemError extends Error {
    problem?: ProblemDetails;
}

export const makeLogEntry = (
    overrides: Partial<LogEntryWire> & Pick<LogEntryWire, "id" | "sessionId" | "op">,
): LogEntryWire => ({
    sessionName: "session1",
    loopId: 1,
    loopSeq: 1,
    turnId: 1,
    turnSeq: 1,
    sequence: 1,
    at: "2026-10-25T00:00:00.000Z",
    origin: "model",
    source: null,
    signal: null,
    scheme: null,
    username: null,
    password: null,
    hostname: null,
    port: null,
    pathname: null,
    query: null,
    fragment: null,
    lineMarker: null,
    tx: null,
    mimetypeTx: "text/plain",
    rx: { status: 200, content: "", mimetype: "text/plain" },
    mimetypeRx: "text/plain",
    statusRx: 200,
    weight: 10,
    attrs: {},
    state: "resolved",
    ...overrides,
});

export const makeTerminatedEvent = (
    overrides: Partial<TerminatedNotification> & Pick<TerminatedNotification, "sessionId" | "loopId">,
): TerminatedNotification => ({
    loopSeq: 1,
    result: { status: 200 },
    hitMaxTurns: false,
    turnIds: [1],
    attributions: [],
    terminatedAt: 1700000001000,
    usage: {
        accounting: {
            requests: [],
            usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
            knownUsage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
            costUsd: "0.001",
            knownCostUsd: "0.001",
        },
        curationWeight: 100,
        curationBudget: 4000,
        contextTokens: 150,
        contextCapacity: 128000,
        meta: {},
    },
    ...overrides,
});

export interface Harness {
    readonly port: ApplicationPort & {
        emitEvent(
            workspaceId: number | null,
            method: DaemonNotificationEvent | ApplicationRuntimeStreamEvent | (string & {}),
            params: unknown,
        ): void;
        setAuthMode(mode: "none" | "oauth"): void;
        registerToken(token: string, claims: VerifiedBearerClaims): void;
        readonly moduleEntryWrites: Array<{
            readonly workspaceId: number;
            readonly namespaceOwner: string;
            readonly kind: string;
            readonly key: string;
            readonly value: unknown;
        }>;
        readonly workspaceEnvOverrides: Map<number, Record<string, string>>;
        readonly sessionOwners: Map<
            string,
            {
                readonly workspaceId: number;
                readonly address: string;
                readonly tools: readonly string[];
                readonly interactive: boolean;
            }
        >;
        readonly proposals: ProposalProjection[];
        readonly resolvedProposals: Array<{ logEntryId: number; resolution: ProposalResolution }>;
        readonly interactions: ClientInteractionProjection[];
        readonly streams: ApplicationStream[];
        readonly inbox: ApplicationInboxMessage[];
        readonly openMessages: ApplicationInboxMessage[];
        readonly logs: LogEntryWire[];
        readonly runLoopCalls: Array<{
            readonly workspaceId: number;
            readonly sessionId: number;
            readonly prompt: string;
            readonly messageAddress?: string;
            readonly actor?: ExteriorActorProfile;
            readonly principal?: ApplicationCallerPrincipal;
            readonly proposalPolicy?: ProposalPolicy | null;
            readonly outputSchema?: Record<string, unknown>;
            readonly traceContext?: TraceContextCarrier;
        }>;
        readonly invokeModuleActionCalls: Array<{
            readonly name: string;
            readonly input: Readonly<Record<string, unknown>>;
            readonly context: ApplicationActionContext;
        }>;
        readonly dispatchClientActionCalls: Array<Parameters<ApplicationPort["dispatchClientAction"]>[0]>;
        readonly entryContents: Map<string, string>;
        readonly entryMimetypes: Map<string, string>;
        readonly sessions: Array<
            Omit<
                ApplicationSessionProjection,
                "owner" | "archivedAt" | "title" | "capabilityScope" | "visibility"
            > & {
                workspaceId: number;
                owner: string;
                archivedAt: string | null;
                title?: string | null;
                capabilityScope?: readonly string[] | null;
                visibility?: SessionVisibility;
            }
        >;
        readonly workspaces: Array<{
            id: number;
            name: string;
            projectRoot: string | null;
            projectLabel: string | null;
            createdAt: string;
            archivedAt: string | null;
        }>;
    };
    readonly baseUrl: string;
    readonly wsUrl: string;
    readonly acpModule: Module;
    close(): Promise<void>;
}

export const createHarness = async (options?: {
    authMode?: "none" | "oauth";
    issuer?: string;
    scopesSupported?: readonly string[];
    extraWorkspaces?: Harness["port"]["workspaces"];
    env?: Record<string, string>;
}): Promise<Harness> => {
    const routes = new Map<string, (req: http.IncomingMessage, res: http.ServerResponse) => void | Promise<void>>();
    const upgrades = new Map<string, (req: http.IncomingMessage, socket: Duplex, head: Buffer) => void | Promise<void>>();
    const eventHandlers = new Set<ApplicationEventHandler>();
    const runtimeStreamHandlers = new Set<ApplicationRuntimeStreamHandler>();
    let authMode: "none" | "oauth" = options?.authMode ?? "none";

    const workspaces: Harness["port"]["workspaces"] = [
        {
            id: 1,
            name: "alpha",
            projectRoot: "/workspace/alpha",
            projectLabel: "alpha",
            createdAt: "2026-10-25T00:00:00.000Z",
            archivedAt: null,
        },
        ...(options?.extraWorkspaces ?? []),
    ];
    const sessions: Harness["port"]["sessions"] = [
        {
            id: 1,
            workspaceId: 1,
            name: "session1",
            createdAt: "2026-10-25T00:00:00.000Z",
            origin: "model",
            owner: "acp://operator",
            parentSessionId: null,
            kind: "root",
            lifecycle: "idle",
            archivedAt: null,
        },
    ];
    const proposals: ProposalProjection[] = [];
    const resolvedProposals: Array<{ logEntryId: number; resolution: ProposalResolution }> = [];
    const interactions: ClientInteractionProjection[] = [];
    const streams: ApplicationStream[] = [];
    const inbox: ApplicationInboxMessage[] = [];
    const openMessages: ApplicationInboxMessage[] = [];
    const logs: LogEntryWire[] = [];
    const runLoopCalls: Harness["port"]["runLoopCalls"] = [];
    const invokeModuleActionCalls: Harness["port"]["invokeModuleActionCalls"] = [];
    const dispatchClientActionCalls: Harness["port"]["dispatchClientActionCalls"] = [];
    const entryContents = new Map<string, string>();
    const entryMimetypes = new Map<string, string>();
    const messageAddresses = new Map<string, string>();
    const memberDefinitions = new Map<number, string[]>();
    const mcpDefinitions = new Map<number, Array<{ alias: string; definition: unknown }>>();
    const sessionPolicies = new Map<number, ProposalPolicy | null>();
    let currentModel: ModelRoute = {
        alias: "fast",
        provider: "mocktest",
        model: "mock-v1",
        effort: "medium",
        effortSource: "default",
    };
    let currentChildModel: ModelRoute | null = null;
    let currentEffort: Effort = "medium";
    let currentEffortSource: "default" | "explicit" = "default";
    let currentPolicy: ProposalPolicy | null = null;

    const server = http.createServer(async (req, res) => {
        const url = new URL(req.url ?? "/", "http://127.0.0.1");
        for (const [prefix, handler] of [...routes.entries()].toSorted((a, b) => b[0].length - a[0].length)) {
            if (url.pathname === prefix || url.pathname.startsWith(`${prefix}/`)) {
                await handler(req, res);
                return;
            }
        }
        res.writeHead(404).end();
    });

    server.on("upgrade", async (req, socket, head) => {
        const url = new URL(req.url ?? "/", "http://127.0.0.1");
        for (const [prefix, handler] of [...upgrades.entries()].toSorted((a, b) => b[0].length - a[0].length)) {
            if (url.pathname === prefix || url.pathname.startsWith(`${prefix}/`)) {
                await handler(req, socket, head);
                return;
            }
        }
        socket.destroy();
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const address = server.address();
    const portNum = typeof address === "object" && address !== null ? address.port : 0;

    const verifyToken: CredentialFace["verify"] = async (token) => {
        const custom = customTokens.get(token);
        if (custom !== undefined) {
            return custom;
        }
        if (token === "valid-token") {
            return {
                subject: "operator",
                scopes: ["openid"],
                expiresAt: Date.now() + 60_000,
            };
        }
        if (token === "scoutproxy-token") {
            return {
                subject: "scoutproxy",
                scopes: ["openid"],
                expiresAt: Date.now() + 60_000,
            };
        }
        if (token === "hazool17-token") {
            return {
                subject: "hazool17",
                scopes: ["openid"],
                expiresAt: Date.now() + 60_000,
            };
        }
        if (token === "bridge-delegate-token") {
            return {
                subject: "plurnkbot",
                scopes: ["openid"],
                expiresAt: Date.now() + 60_000,
                canDelegateActor: true,
            };
        }
        if (token === "oidc-alice-token") {
            return {
                subject: "auth0|507f1f77",
                handle: "alice",
                name: "Alice Smith",
                scopes: ["openid", "profile", "email"],
                expiresAt: Date.now() + 60_000,
                identityAssertion: "oidc-alice-id-token",
            };
        }
        if (token === "session-mcp-ws1-token") {
            return {
                subject: "bob-sub",
                handle: "bob",
                name: "Bob Jones",
                scopes: ["session:1", "mcp:github"],
                expiresAt: Date.now() + 60_000,
            };
        }
        if (token === "files-ro-ws1-token") {
            return {
                subject: "collab-ro",
                handle: "viewer",
                scopes: ["openid", "files:read:1"],
                expiresAt: Date.now() + 60_000,
            };
        }
        if (token === "files-rw-ws1-token") {
            return {
                subject: "collab-rw",
                handle: "editor",
                name: "Editor User",
                scopes: ["openid", "files:write:1"],
                expiresAt: Date.now() + 60_000,
            };
        }
        if (token === "acp-full-token") {
            return {
                subject: "owner-acp",
                scopes: ["openid", "acp"],
                expiresAt: Date.now() + 60_000,
            };
        }
        if (token === "wag-session-ws1-token") {
            return {
                subject: "agent/7f3d9as3",
                scopes: ["session:1", "files:read:1", "exec:python3"],
                expiresAt: Date.now() + 60_000,
            };
        }
        if (token === "acp-ws1-token") {
            return {
                subject: "ws1-admin",
                scopes: ["acp:1"],
                expiresAt: Date.now() + 60_000,
            };
        }
        if (token.startsWith("expiring-acp-")) {
            const ttl = Number(token.slice("expiring-acp-".length));
            return {
                subject: "operator",
                scopes: ["openid", "acp"],
                expiresAt: Date.now() + ttl,
            };
        }
        if (token.startsWith("expiring-files-")) {
            const ttl = Number(token.slice("expiring-files-".length));
            return {
                subject: "collab-rw",
                handle: "editor",
                scopes: ["openid", "files:write:1"],
                expiresAt: Date.now() + ttl,
            };
        }
        return null;
    };

    const oauthFace: CredentialFace = {
        issuer: (req) => options?.issuer ?? resolvePublicOrigin(req ?? { headers: {} }, port.httpAddress()),
        ...(options?.scopesSupported === undefined ? {} : { scopesSupported: options.scopesSupported }),
        verify: verifyToken,
    };

    const credentials: CredentialAuthority = {
        verify: (token) => (authMode === "oauth" ? verifyToken(token) : null),
        publish: () => {},
        face: () => (authMode === "oauth" ? oauthFace : null),
    };

    const sessionRefs = new Map<string, { workspaceId: number; sessionId: number }>();
    const unboundRefs = new Set<string>();
    const customTokens = new Map<string, VerifiedBearerClaims>();
    const moduleEntries = new Map<string, { value: unknown; updatedAt: string }>();
    const moduleEntryWrites: Harness["port"]["moduleEntryWrites"] = [];
    const workspaceEnvOverrides = new Map<number, Record<string, string>>();
    const sessionOwners: Harness["port"]["sessionOwners"] = new Map([
        [
            "1\0acp://operator",
            {
                workspaceId: 1,
                address: "acp://operator",
                tools: ["request_approval", "question", "mcp_input_required"],
                interactive: true,
            },
        ],
    ]);
    const sessionOwnerPostures = new Map<string, { readonly interactive: boolean; readonly tools: readonly string[] }>();
    const sessionControlLeases = new Map<string, Map<string, { readonly owner: string; readonly interactive: boolean; readonly tools: readonly string[] }>>();

    const port: Harness["port"] = {
        workspaces,
        sessions,
        proposals,
        resolvedProposals,
        interactions,
        streams,
        inbox,
        openMessages,
        logs,
        runLoopCalls,
        invokeModuleActionCalls,
        dispatchClientActionCalls,
        entryContents,
        entryMimetypes,
        moduleEntryWrites,
        workspaceEnvOverrides,
        sessionOwners,
        registerToken(token, claims) {
            customTokens.set(token, claims);
        },
        emitEvent(workspaceId, method, params) {
            if (isApplicationRuntimeStreamEvent(method)) {
                if (workspaceId === null) return;
                for (const handler of runtimeStreamHandlers) {
                    handler(
                        workspaceId,
                        method,
                        params as ApplicationRuntimeStreamPayloadMap[typeof method],
                    );
                }
                return;
            }
            if (
                workspaceId !== null &&
                method === "xyz.plurnk.notice.event" &&
                isRecord(params) &&
                isRecord(params.notice) &&
                isRuntimeTelemetryNotice(params.notice as Notice)
            ) {
                const telemetryPayload: ApplicationRuntimeStreamPayloadMap["runtime/telemetry"] = {
                    sessionId: typeof params.sessionId === "number" ? params.sessionId : null,
                    loopId: typeof params.loopId === "number" ? params.loopId : 0,
                    notice: params.notice as Notice,
                };
                for (const handler of runtimeStreamHandlers) {
                    handler(workspaceId, "runtime/telemetry", telemetryPayload);
                }
                return;
            }
            const event = method as DaemonNotificationEvent;
            const notification = toDaemonNotification(
                1,
                workspaceId,
                event,
                params as DaemonNotificationPayloadMap[DaemonNotificationEvent],
            );
            for (const handler of eventHandlers) handler(workspaceId, event, params, notification);
        },
        setAuthMode(mode) {
            authMode = mode;
        },
        registerHttpRoute(prefix, handler) {
            routes.set(prefix, handler);
        },
        registerHttpUpgrade(prefix, handler) {
            upgrades.set(prefix, handler);
        },
        httpAddress() {
            return { host: "127.0.0.1", port: portNum };
        },
        credentials,
        registerSessionOwner: async (workspaceId, owner) => {
            sessionOwners.set(`${workspaceId}\0${owner.address}`, {
                workspaceId,
                address: owner.address,
                tools: [...owner.tools],
                interactive: owner.interactive,
            });
        },
        readSessionOwner: async ({ workspaceId, sessionId }) => {
            const sess = sessions.find((s) => s.workspaceId === workspaceId && s.id === sessionId);
            const owner = sess?.owner ?? "acp://operator";
            const registered = sessionOwners.get(`${workspaceId}\0${owner}`);
            const override = sessionOwnerPostures.get(`${workspaceId}:${sessionId}`);
            return {
                address: owner,
                tools: override !== undefined ? [...override.tools] : (registered !== undefined ? [...registered.tools] : ["request_approval", "question", "mcp_input_required"]),
                interactive: override !== undefined ? override.interactive : (registered?.interactive ?? true),
            };
        },
        claimSessionOwner: async ({ workspaceId, sessionId, owner, posture }) => {
            const subtree = new Set<number>([sessionId]);
            let changed = true;
            while (changed) {
                changed = false;
                for (const s of sessions) {
                    if (
                        s.workspaceId === workspaceId &&
                        s.parentSessionId !== null &&
                        subtree.has(s.parentSessionId) &&
                        !subtree.has(s.id)
                    ) {
                        subtree.add(s.id);
                        changed = true;
                    }
                }
            }
            for (const s of sessions) {
                if (s.workspaceId === workspaceId && subtree.has(s.id)) {
                    s.owner = owner;
                    if (posture !== undefined) {
                        sessionOwnerPostures.set(`${workspaceId}:${s.id}`, {
                            interactive: posture.interactive,
                            tools: [...posture.tools],
                        });
                    } else {
                        sessionOwnerPostures.delete(`${workspaceId}:${s.id}`);
                    }
                }
            }
            for (let i = 0; i < interactions.length; i += 1) {
                const item = interactions[i];
                if (item !== undefined && subtree.has(item.sessionId)) {
                    interactions[i] = { ...item, recipient: owner };
                }
            }
            const registered = sessionOwners.get(`${workspaceId}\0${owner}`);
            return {
                address: owner,
                tools: posture !== undefined ? [...posture.tools] : (registered !== undefined ? [...registered.tools] : ["request_approval", "question", "mcp_input_required"]),
                interactive: posture !== undefined ? posture.interactive : (registered?.interactive ?? true),
            };
        },
        acquireSessionControl: async ({ workspaceId, sessionId, controllerId, owner, interactive, tools }) => {
            const key = `${workspaceId}:${sessionId}`;
            let leases = sessionControlLeases.get(key);
            if (leases === undefined) {
                leases = new Map();
                sessionControlLeases.set(key, leases);
            }
            leases.set(controllerId, { owner, interactive, tools: [...tools] });
            let effInteractive = false;
            const effTools = new Set<string>();
            for (const lease of leases.values()) {
                if (lease.interactive) effInteractive = true;
                for (const t of lease.tools) effTools.add(t);
            }
            return port.claimSessionOwner({
                workspaceId,
                sessionId,
                owner,
                posture: { interactive: effInteractive, tools: [...effTools] },
            });
        },
        releaseSessionControl: async ({ controllerId, workspaceId, sessionId }) => {
            for (const [key, leases] of [...sessionControlLeases.entries()]) {
                if (!leases.has(controllerId)) continue;
                const [wsText, sessText] = key.split(":");
                const wsId = Number(wsText);
                const sId = Number(sessText);
                if (workspaceId !== undefined && wsId !== workspaceId) continue;
                if (sessionId !== undefined && sId !== sessionId) continue;
                leases.delete(controllerId);
                if (leases.size === 0) {
                    sessionControlLeases.delete(key);
                    continue;
                }
                let effOwner = "acp://operator";
                let effInteractive = false;
                const effTools = new Set<string>();
                for (const lease of leases.values()) {
                    effOwner = lease.owner;
                    if (lease.interactive) effInteractive = true;
                    for (const t of lease.tools) effTools.add(t);
                }
                await port.claimSessionOwner({
                    workspaceId: wsId,
                    sessionId: sId,
                    owner: effOwner,
                    posture: { interactive: effInteractive, tools: [...effTools] },
                });
            }
        },
        configurationNotices: () => [],
        listClientDisplayCapabilities: async () => [],
        listModuleActions: () => [
            {
                name: "workspace.mcp.list",
                scope: "workspace",
                inputSchema: { type: "object", additionalProperties: false, properties: {} },
                outputSchema: {
                    type: "object",
                    required: ["family", "definitions"],
                    additionalProperties: false,
                    properties: {
                        family: { type: "string" },
                        definitions: { type: "array", items: { type: "object" } },
                    },
                },
            },
            {
                name: "workspace.mcp.replace",
                scope: "workspace",
                inputSchema: {
                    type: "object",
                    additionalProperties: true,
                    required: ["alias"],
                    properties: { alias: { type: "string" } },
                },
                outputSchema: { type: "object" },
            },
            {
                name: "workspace.mcp.oauth.begin",
                scope: "workspace",
                inputSchema: {
                    type: "object",
                    additionalProperties: false,
                    required: ["alias", "redirectUrl"],
                    properties: { alias: { type: "string" }, redirectUrl: { type: "string" } },
                },
                outputSchema: { type: "object" },
            },
            {
                name: "workspace.members.list",
                scope: "workspace",
                inputSchema: { type: "object", additionalProperties: false, properties: {} },
                outputSchema: {
                    type: "object",
                    required: ["definitions"],
                    additionalProperties: false,
                    properties: { definitions: { type: "array", items: { type: "object" } } },
                },
            },
            {
                name: "workspace.members.add",
                scope: "workspace",
                inputSchema: {
                    type: "object",
                    additionalProperties: false,
                    required: ["files"],
                    properties: { files: { type: "array", items: { type: "string" } } },
                },
                outputSchema: { type: "object" },
            },
            {
                name: "workspace.schedule.list",
                scope: "workspace",
                inputSchema: { type: "object", additionalProperties: false, properties: {} },
                outputSchema: { type: "object" },
            },
            {
                name: "workspace.schedule.discover",
                scope: "workspace",
                inputSchema: { type: "object", additionalProperties: false, properties: {} },
                outputSchema: { type: "object" },
            },
            {
                name: "workspace.schedule.add",
                scope: "workspace",
                inputSchema: {
                    type: "object",
                    additionalProperties: true,
                    required: ["alias"],
                    properties: { alias: { type: "string" } },
                },
                outputSchema: { type: "object" },
            },
            {
                name: "workspace.schedule.replace",
                scope: "workspace",
                inputSchema: {
                    type: "object",
                    additionalProperties: true,
                    required: ["alias"],
                    properties: { alias: { type: "string" } },
                },
                outputSchema: { type: "object" },
            },
            {
                name: "workspace.schedule.status",
                scope: "workspace",
                inputSchema: {
                    type: "object",
                    additionalProperties: false,
                    required: ["alias", "status"],
                    properties: {
                        alias: { type: "string" },
                        status: { type: "string", enum: ["open", "review", "done"] },
                        occurrence: { type: "string" },
                    },
                },
                outputSchema: { type: "object" },
            },
            {
                name: "workspace.schedule.enable",
                scope: "workspace",
                inputSchema: {
                    type: "object",
                    additionalProperties: false,
                    required: ["alias"],
                    properties: { alias: { type: "string" } },
                },
                outputSchema: { type: "object" },
            },
            {
                name: "workspace.schedule.disable",
                scope: "workspace",
                inputSchema: {
                    type: "object",
                    additionalProperties: false,
                    required: ["alias"],
                    properties: { alias: { type: "string" } },
                },
                outputSchema: { type: "object" },
            },
            {
                name: "workspace.schedule.remove",
                scope: "workspace",
                inputSchema: {
                    type: "object",
                    additionalProperties: false,
                    required: ["alias"],
                    properties: { alias: { type: "string" } },
                },
                outputSchema: { type: "object" },
            },
            {
                name: "workspace.schedule.run",
                scope: "workspace",
                inputSchema: {
                    type: "object",
                    additionalProperties: false,
                    required: ["alias"],
                    properties: { alias: { type: "string" } },
                },
                outputSchema: { type: "object" },
            },
            {
                name: "workspace.config.list",
                scope: "workspace",
                inputSchema: { type: "object", additionalProperties: false, properties: {} },
                outputSchema: { type: "object" },
            },
            {
                name: "workspace.config.set",
                scope: "workspace",
                inputSchema: {
                    type: "object",
                    additionalProperties: false,
                    required: ["key", "value"],
                    properties: {
                        key: { type: "string" },
                        value: { type: "string" },
                        secret: { type: "boolean" },
                    },
                },
                outputSchema: { type: "object" },
            },
            {
                name: "workspace.config.unset",
                scope: "workspace",
                inputSchema: {
                    type: "object",
                    additionalProperties: false,
                    required: ["key"],
                    properties: { key: { type: "string" } },
                },
                outputSchema: { type: "object" },
            },
            {
                name: "workspace.personas.list",
                scope: "workspace",
                inputSchema: { type: "object", additionalProperties: true, properties: {} },
                outputSchema: { type: "object" },
            },
            {
                name: "workspace.personas.discover",
                scope: "workspace",
                inputSchema: { type: "object", additionalProperties: true, properties: {} },
                outputSchema: { type: "object" },
            },
            {
                name: "workspace.personas.add",
                scope: "workspace",
                inputSchema: {
                    type: "object",
                    additionalProperties: true,
                    required: ["alias"],
                    properties: { alias: { type: "string" } },
                },
                outputSchema: { type: "object" },
            },
            {
                name: "workspace.personas.replace",
                scope: "workspace",
                inputSchema: {
                    type: "object",
                    additionalProperties: true,
                    required: ["alias"],
                    properties: { alias: { type: "string" } },
                },
                outputSchema: { type: "object" },
            },
            {
                name: "workspace.personas.enable",
                scope: "workspace",
                inputSchema: {
                    type: "object",
                    additionalProperties: false,
                    required: ["alias"],
                    properties: { alias: { type: "string" } },
                },
                outputSchema: { type: "object" },
            },
            {
                name: "workspace.personas.disable",
                scope: "workspace",
                inputSchema: {
                    type: "object",
                    additionalProperties: false,
                    required: ["alias"],
                    properties: { alias: { type: "string" } },
                },
                outputSchema: { type: "object" },
            },
            {
                name: "workspace.personas.remove",
                scope: "workspace",
                inputSchema: {
                    type: "object",
                    additionalProperties: false,
                    required: ["alias"],
                    properties: { alias: { type: "string" } },
                },
                outputSchema: { type: "object" },
            },
        ],
        invokeModuleAction: async (name, input, context) => {
            invokeModuleActionCalls.push({ name, input, context });
            const wsId = context.scope === "workspace" ? context.workspaceId : 1;
            if (name === "workspace.mcp.oauth.begin") {
                const { alias } = input as { alias: string };
                return { status: 202, alias, subject: context.subject ?? null, authorization: { url: "https://auth.example.com/authorize?state=123" } };
            }
            if (name === "workspace.mcp.list") {
                const defs = mcpDefinitions.get(wsId) ?? [];
                return {
                    family: "mcp",
                    definitions: defs.map((d) => ({ alias: d.alias, origin: "workspace", definition: d.definition, state: "active" })),
                };
            }
            if (name === "workspace.mcp.replace") {
                const { alias, ...definition } = input as { alias: string; [key: string]: unknown };
                const existing = mcpDefinitions.get(wsId) ?? [];
                const idx = existing.findIndex((d) => d.alias === alias);
                if (idx >= 0) existing[idx] = { alias, definition };
                else existing.push({ alias, definition });
                mcpDefinitions.set(wsId, existing);
                return { definition: { alias, origin: "workspace", definition, state: "active" } };
            }
            if (name === "workspace.members.add") {
                const { files } = input as { files: string[] };
                const existing = memberDefinitions.get(wsId) ?? [];
                for (const p of files) {
                    if (!existing.includes(p)) existing.push(p);
                }
                memberDefinitions.set(wsId, existing);
                return {
                    family: "members",
                    definitions: existing.map((alias) => ({ alias, origin: "workspace", state: "active" })),
                };
            }
            if (name === "workspace.members.list") {
                const existing = memberDefinitions.get(wsId) ?? [];
                return {
                    family: "members",
                    definitions: existing.map((alias) => ({ alias, origin: "workspace", state: "active" })),
                };
            }
            if (name === "workspace.schedule.list" || name === "workspace.schedule.discover") {
                return { family: "schedule", definitions: [] };
            }
            if (name === "workspace.config.list") {
                const overrides = workspaceEnvOverrides.get(wsId) ?? {};
                return {
                    entries: Object.entries(overrides).map(([key, value]) => ({
                        key,
                        value,
                        origin: "workspace",
                        secret: false,
                        configured: true,
                        editable: true,
                    })),
                };
            }
            if (name === "workspace.config.set") {
                const { key, value, secret } = input as { key: string; value: string; secret?: boolean };
                const overrides = { ...workspaceEnvOverrides.get(wsId), [key]: value };
                workspaceEnvOverrides.set(wsId, overrides);
                return {
                    entry: {
                        key,
                        value: secret === true ? "" : value,
                        origin: "workspace",
                        secret: secret === true,
                        configured: true,
                        editable: true,
                    },
                };
            }
            if (name === "workspace.config.unset") {
                const { key } = input as { key: string };
                const overrides = { ...workspaceEnvOverrides.get(wsId) };
                delete overrides[key];
                workspaceEnvOverrides.set(wsId, overrides);
                return { key, removed: true };
            }
            if (name === "workspace.schedule.add" || name === "workspace.schedule.replace") {
                const { alias } = input as { alias: string };
                return {
                    family: "schedule",
                    definition: { alias, origin: "workspace", state: "active", detail: input },
                };
            }
            if (name === "workspace.schedule.status") {
                const { alias, status } = input as { alias: string; status: "open" | "review" | "done" };
                return { alias, status, occurrence: "2026-12-21" };
            }
            if (name === "workspace.schedule.enable" || name === "workspace.schedule.disable") {
                const { alias } = input as { alias: string };
                return {
                    family: "schedule",
                    definition: {
                        alias,
                        origin: "workspace",
                        state: name.endsWith(".enable") ? "active" : "disabled",
                        detail: {},
                    },
                };
            }
            if (name === "workspace.schedule.remove") {
                const { alias } = input as { alias: string };
                return { family: "schedule", alias, removed: true };
            }
            if (name === "workspace.schedule.run") {
                const { alias } = input as { alias: string };
                return { alias, firedAt: "2026-12-21T00:00:00.000Z" };
            }
            if (name === "workspace.personas.list") {
                const list = (await port.listPersonas?.({ workspaceId: wsId })) ?? [];
                return {
                    family: "personas",
                    definitions: list.map((p) => ({
                        alias: p.name,
                        origin: "workspace",
                        state: "active",
                        detail: p,
                    })),
                    offset: 0,
                    total: list.length,
                };
            }
            if (name === "workspace.personas.discover") {
                return { family: "personas", candidates: [] };
            }
            if (name === "workspace.personas.add" || name === "workspace.personas.replace") {
                const { alias } = input as { alias: string };
                return {
                    status: 200,
                    family: "personas",
                    alias,
                    definition: { alias, origin: "workspace", state: "active", detail: input },
                };
            }
            if (name === "workspace.personas.enable" || name === "workspace.personas.disable") {
                const { alias } = input as { alias: string };
                return {
                    status: 200,
                    family: "personas",
                    alias,
                    definition: {
                        alias,
                        origin: "workspace",
                        state: name.endsWith(".enable") ? "active" : "disabled",
                    },
                };
            }
            if (name === "workspace.personas.remove") {
                const { alias } = input as { alias: string };
                return { status: 200, family: "personas", alias, removed: true };
            }
            throw new Error(`Unexpected module action ${name}`);
        },
        subscribeToEvents: (handler) => {
            eventHandlers.add(handler);
            return () => eventHandlers.delete(handler);
        },
        subscribeToRuntimeStream: (handler) => {
            runtimeStreamHandlers.add(handler);
            return () => runtimeStreamHandlers.delete(handler);
        },
        pendingProposals: async () => proposals,
        resolveProposal: async (logEntryId, resolution, owner) => {
            const idx = proposals.findIndex((p) => p.logEntryId === logEntryId);
            if (idx === -1) {
                const err: ProblemError = new Error(
                    `The named proposal or interaction interrupt '${logEntryId}' is not pending`,
                );
                err.problem = {
                    type: "https://plurnk.xyz/problems/acp/interrupt-not-pending",
                    title: "Conflict",
                    status: 409,
                    detail: `The named proposal or interaction interrupt '${logEntryId}' is not pending`,
                };
                throw err;
            }
            const [matched] = proposals.splice(idx, 1);
            resolvedProposals.push({ logEntryId, resolution });
            if (matched !== undefined) {
                port.emitEvent(owner.workspaceId, "xyz.plurnk.loop.gate-settled", {
                    kind: "proposal",
                    sessionId: matched.sessionId,
                    loopId: matched.loopId,
                    logEntryId,
                    decision: resolution.decision,
                    outcome: resolution.outcome ?? resolution.decision,
                    ...(resolution.resolvedBy !== undefined ? { resolvedBy: resolution.resolvedBy } : {}),
                });
            }
        },
        pendingClientInteractions: async () => interactions,
        resolveClientInteraction: async (interactionId, resolution, respondent) => {
            const idx = interactions.findIndex((i) => i.interactionId === interactionId);
            if (idx === -1) {
                const err: ProblemError = new Error(
                    `The named proposal or interaction interrupt '${interactionId}' is not pending`,
                );
                err.problem = {
                    type: "https://plurnk.xyz/problems/acp/interrupt-not-pending",
                    title: "Conflict",
                    status: 409,
                    detail: `The named proposal or interaction interrupt '${interactionId}' is not pending`,
                };
                throw err;
            }
            const [matched] = interactions.splice(idx, 1);
            if (matched !== undefined) {
                port.emitEvent(respondent.workspaceId, "xyz.plurnk.loop.gate-settled", {
                    kind: "interaction",
                    sessionId: matched.sessionId,
                    loopId: matched.loopId,
                    interactionId,
                    action: resolution.action,
                });
            }
        },
        readMessages: async () => [],
        readInbox: async () => inbox,
        readOpenMessages: async () => [
            ...inbox,
            ...openMessages.filter((msg) => !inbox.some((item) => item.path === msg.path)),
        ],
        readStreams: async () => streams,
        messageAdmission: async ({ address: msgAddr, body }) => {
            const existing = messageAddresses.get(msgAddr);
            if (existing === undefined) {
                messageAddresses.set(msgAddr, body);
                return "new";
            }
            if (existing === body) return "accepted";
            const err: ProblemError = new Error("Message address reused with different body");
            err.problem = {
                type: "https://plurnk.xyz/problems/core/message-address-reused",
                title: "Unprocessable Entity",
                status: 422,
                detail: "Message address reused with different body.",
            };
            throw err;
        },
        ensureRuntimeSession: async () => 999,
        runLoop: async ({ workspaceId, sessionId, prompt, messageAddress, actor, principal: callerPrincipal, proposalPolicy, outputSchema, traceContext }) => {
            runLoopCalls.push({
                workspaceId,
                sessionId,
                prompt,
                ...(messageAddress !== undefined ? { messageAddress } : {}),
                ...(actor !== undefined ? { actor } : {}),
                ...(callerPrincipal !== undefined ? { principal: callerPrincipal } : {}),
                ...(proposalPolicy !== undefined ? { proposalPolicy } : {}),
                ...(outputSchema !== undefined ? { outputSchema } : {}),
                ...(traceContext !== undefined ? { traceContext } : {}),
            });
            const sessionName = sessions.find((w) => w.id === sessionId)?.name ?? "session1";
            const principalMatch = typeof messageAddress === "string"
                ? /^acp:\/\/([^/?#]+)\//u.exec(messageAddress)
                : null;
            const principal = principalMatch?.[1] ?? "";
            let decodedPrincipal = principal;
            try {
                decodedPrincipal = decodeURIComponent(principal);
            } catch {
                decodedPrincipal = principal;
            }
            const prefixHandle = actor !== undefined && !isDefaultExteriorActor(actor.handle)
                ? encodeURIComponent(actor.handle)
                : !isDefaultExteriorActor(decodedPrincipal) && decodedPrincipal !== "_plurnk"
                  ? principal
                  : "";
            const keyPrefix = prefixHandle.length > 0 ? `${prefixHandle}_` : "";
            const resource = `message://${sessionName}/${keyPrefix}00`;
            setImmediate(() => {
                const replyBody = outputSchema !== undefined ? JSON.stringify({ echoed: prompt }) : `Echo: ${prompt}`;
                const replyEntry = makeLogEntry({
                    id: logs.length + 1,
                    sessionId,
                    sessionName,
                    op: "done",
                    attrs: {
                        kind: "message",
                        to: "acp://operator",
                        body: replyBody,
                    },
                    rx: {
                        status: 200,
                        completion: 200,
                        repliedTo: [resource],
                        content: replyBody,
                        mimetype: "text/markdown",
                        ...(outputSchema !== undefined ? { data: { echoed: prompt } } : {}),
                    },
                    mimetypeRx: "text/markdown",
                    ...(typeof messageAddress === "string" && messageAddress.length > 0
                        ? { repliedToSources: [messageAddress] }
                        : {}),
                    ...(actor !== undefined ? { repliedToActors: [actor] } : {}),
                });
                logs.push(replyEntry);
                port.emitEvent(workspaceId, "log/entry", { entry: replyEntry });
                port.emitEvent(
                    workspaceId,
                    "xyz.plurnk.loop.terminated",
                    makeTerminatedEvent({ sessionId, loopId: 1 }),
                );
            });
            return {
                status: 102,
                action: "enqueued_new_loop",
                loopId: 1,
                resource,
            };
        },
        cancelDrain: () => true,
        cancelSession: async () => {},
        cancelStream: async ({ workspaceId, sessionId, entryId, coordinate }) => {
            const idx = streams.findIndex(
                (st) =>
                    st.sessionId === sessionId &&
                    (entryId !== undefined
                        ? st.entryId === entryId
                        : coordinate !== undefined
                          ? `${st.loopSeq}/${st.turnSeq}/${st.sequence}` === coordinate
                          : false),
            );
            if (idx === -1) return false;
            const [removed] = streams.splice(idx, 1);
            if (removed !== undefined) {
                port.emitEvent(workspaceId, "xyz.plurnk.stream.concluded", {
                    entryId: removed.entryId,
                    sessionId,
                    target: removed.target,
                    result: { status: 499 },
                });
            }
            return true;
        },
        dispatchClientAction: async (req) => {
            dispatchClientActionCalls.push(req);
            const { statements } = req;
            for (const stmt of statements) {
                if (
                    stmt.op === "edit" &&
                    stmt.target?.kind === "url" &&
                    typeof stmt.body === "string"
                ) {
                    const ch = stmt.target.fragment ?? "body";
                    entryContents.set(`${stmt.target.raw}#${ch}`, stmt.body);
                }
            }
            return statements.map(() => ({
                status: 200,
                message: "OK",
                content: "executed",
                mimetype: "text/plain",
            }));
        },
        cancelLoop: async () => true,
        executorTags: () => ["sh", "js"],
        readLog: async ({ sessionId, loopSeq, beforeLoopSeq, afterLoopSeq, lastLoops, loopId, beforeId, limit }) => {
            let allowedLoopSeqs: Set<number> | null = null;
            if (lastLoops !== undefined) {
                const activeSeqs = [
                    ...new Set(
                        logs
                            .filter(
                                (l) =>
                                    l.sessionId === sessionId &&
                                    !("inherited_history" in l && l.inherited_history === 1) &&
                                    (beforeLoopSeq === undefined || l.loopSeq < beforeLoopSeq) &&
                                    (afterLoopSeq === undefined || l.loopSeq > afterLoopSeq),
                            )
                            .map((l) => l.loopSeq),
                    ),
                ].toSorted((a, b) => a - b);
                allowedLoopSeqs = new Set(
                    afterLoopSeq !== undefined ? activeSeqs.slice(0, lastLoops) : activeSeqs.slice(-lastLoops),
                );
            }
            const matched = logs
                .filter(
                    (l) =>
                        l.sessionId === sessionId &&
                        (loopSeq === undefined || l.loopSeq === loopSeq) &&
                        (beforeLoopSeq === undefined || l.loopSeq < beforeLoopSeq) &&
                        (afterLoopSeq === undefined || l.loopSeq > afterLoopSeq) &&
                        (allowedLoopSeqs === null ||
                            (!("inherited_history" in l && l.inherited_history === 1) &&
                                allowedLoopSeqs.has(l.loopSeq))) &&
                        (loopId === undefined || l.loopId === loopId) &&
                        (beforeId === undefined || l.id < beforeId),
                )
                .toSorted((a, b) => b.id - a.id);
            const pageSize = Math.min(limit ?? 100, 100);
            return matched.slice(0, pageSize);
        },
        listProviders: () => ({
            aliases: [
                {
                    alias: "fast",
                    provider: "mocktest",
                    model: "mock-v1",
                    effort: "medium",
                    effortSource: "default",
                    active: true,
                    inputCapacity: 128000,
                },
            ],
        }),
        listModels: () => ({
            total: 1,
            offset: 0,
            items: [
                {
                    selector: "mocktest/mock-v1",
                    provider: "mocktest",
                    providerName: "MockTest",
                    model: "mock-v1",
                    modelName: "Mock V1",
                    limits: { contextTokens: 128000, inputTokens: 128000, outputTokens: 16000 },
                    capabilities: {
                        attachment: false,
                        reasoning: true,
                        efforts: ["low", "medium", "high"],
                        toolCall: false,
                        structuredOutput: false,
                        inputModalities: ["text"],
                        outputModalities: ["text"],
                    },
                    readiness: { ready: true, causes: [] },
                },
            ],
        }),
        createWorkspace: async ({ name, projectRoot }) => {
            const existing = workspaces.find((w) => (name ? w.name === name : w.projectRoot === projectRoot));
            if (existing) {
                return {
                    workspaceId: existing.id,
                    workspaceName: existing.name,
                    projectRoot: existing.projectRoot,
                    projectLabel: existing.projectLabel,
                };
            }
            const created = {
                id: workspaces.length + 1,
                name: name ?? `ws-${workspaces.length + 1}`,
                projectRoot: projectRoot ?? null,
                projectLabel: name ?? `ws-${workspaces.length + 1}`,
                createdAt: new Date().toISOString(),
                archivedAt: null,
            };
            workspaces.push(created);
            return {
                workspaceId: created.id,
                workspaceName: created.name,
                projectRoot: created.projectRoot,
                projectLabel: created.projectLabel,
            };
        },
        attachWorkspace: async (args) => {
            const found = workspaces.find((w) =>
                "workspaceId" in args && args.workspaceId !== undefined
                    ? w.id === args.workspaceId
                    : "name" in args && args.name !== undefined
                      ? w.name === args.name
                      : "projectRoot" in args
                        ? w.projectRoot === args.projectRoot
                        : false,
            );
            if (!found) {
                const err: ProblemError = new Error("Workspace not found");
                err.problem = {
                    type: "https://plurnk.xyz/problems/core/workspace-not-found",
                    title: "Not Found",
                    status: 404,
                    detail: "Workspace not found.",
                };
                throw err;
            }
            return {
                workspaceId: found.id,
                workspaceName: found.name,
                projectRoot: found.projectRoot,
                projectLabel: found.projectLabel,
            };
        },
        readSessionReference: async ({ namespace, reference }) => {
            const key = `${namespace}\0${reference}`;
            const bound = sessionRefs.get(key);
            if (bound !== undefined) return bound;
            if (namespace === "acp" && !unboundRefs.has(key)) {
                const found = sessions.find((w) => w.name === reference);
                if (found) return { workspaceId: found.workspaceId, sessionId: found.id };
            }
            return null;
        },
        ensureSessionReference: async ({ namespace, reference, capabilityScope }) => {
            const key = `${namespace}\0${reference}`;
            const bound = sessionRefs.get(key);
            if (bound !== undefined) return bound;
            if (namespace === "acp" && !unboundRefs.has(key)) {
                const found = sessions.find((w) => w.name === reference);
                if (found) {
                    const target = { workspaceId: found.workspaceId, sessionId: found.id };
                    sessionRefs.set(key, target);
                    return target;
                }
            }
            const createdWs = {
                id: workspaces.length + 1,
                name: `ws-ref-${workspaces.length + 1}`,
                projectRoot: null,
                projectLabel: `ws-ref-${workspaces.length + 1}`,
                createdAt: "2026-10-25T00:00:00.000Z",
                archivedAt: null,
            };
            workspaces.push(createdWs);
            const created: ApplicationSessionProjection & { workspaceId: number } = {
                id: sessions.length + 1,
                workspaceId: createdWs.id,
                name: "main",
                createdAt: "2026-10-25T00:00:00.000Z",
                origin: "model",
                owner: "acp://operator",
                parentSessionId: null,
                kind: "root",
                lifecycle: "idle",
                archivedAt: null,
                capabilityScope: capabilityScope ?? null,
            };
            sessions.push(created);
            const target = { workspaceId: createdWs.id, sessionId: created.id };
            unboundRefs.delete(key);
            sessionRefs.set(key, target);
            return target;
        },
        bindSessionReference: async ({ workspaceId, sessionId, namespace, reference }) => {
            const key = `${namespace}\0${reference}`;
            const existing = sessionRefs.get(key);
            if (existing !== undefined) {
                if (existing.workspaceId === workspaceId && existing.sessionId === sessionId) {
                    return existing;
                }
                const err: ProblemError = new Error(
                    `Session reference '${namespace}:${reference}' is already bound to session ${existing.sessionId} in workspace ${existing.workspaceId}.`,
                );
                err.problem = {
                    type: "https://plurnk.xyz/problems/daemon:session/reference-conflict",
                    title: "Conflict",
                    status: 409,
                    code: "reference-conflict",
                    detail: err.message,
                };
                throw err;
            }
            const target = { workspaceId, sessionId };
            unboundRefs.delete(key);
            sessionRefs.set(key, target);
            return target;
        },
        unbindSessionReference: async ({ namespace, reference }) => {
            const key = `${namespace}\0${reference}`;
            unboundRefs.add(key);
            return sessionRefs.delete(key);
        },
        listSessionReferences: async ({ workspaceId, sessionId, namespace }) => {
            const out: string[] = [];
            for (const [key, val] of sessionRefs.entries()) {
                if (val.workspaceId === workspaceId && val.sessionId === sessionId && key.startsWith(`${namespace}\0`)) {
                    out.push(key.slice(namespace.length + 1));
                }
            }
            return out.toSorted();
        },
        daemonPolicy: (args) => {
            const basePolicy: ApplicationDaemonPolicy = {
                projectRoot: "unrestricted",
                families: ["env", "mcp", "members", "personas", "schedule", "skills"],
                familyScopes: {
                    env: ["service", "workspace", "session"],
                    mcp: ["service", "workspace", "session"],
                    members: ["workspace"],
                    personas: ["service", "workspace"],
                    schedule: ["service", "workspace"],
                    skills: ["service", "workspace", "session"],
                },
            };
            const evaluated = evaluatePrincipalCapabilities(args?.scopes, {
                scopesSupported: oauthFace.scopesSupported,
            });
            if (!evaluated.ok || evaluated.capabilities.acp || evaluated.capabilities.fullAuthority) {
                return basePolicy;
            }
            const filesCeiling = globalFilesAccessCeiling(evaluated.capabilities, basePolicy.projectRoot);
            return {
                projectRoot: basePolicy.projectRoot,
                capabilities: { acp: false, files: filesCeiling },
                families: [],
                familyScopes: {},
            };
        },
        listWorkspaces: async (query) => {
            const base = workspaces.filter((w) =>
                query?.archived === undefined ? true : query.archived ? w.archivedAt !== null : w.archivedAt === null,
            );
            const evaluated = evaluatePrincipalCapabilities(query?.scopes, {
                scopesSupported: oauthFace.scopesSupported,
            });
            if (!evaluated.ok || evaluated.capabilities.acp || evaluated.capabilities.fullAuthority) {
                return base;
            }
            return base
                .filter(
                    (w) =>
                        hasWorkspaceParticipantAccess(evaluated.capabilities, { id: w.id, name: w.name }) ||
                        effectiveWorkspaceScheduleAccess(evaluated.capabilities, {
                            id: w.id,
                            name: w.name,
                        }) !== "none" ||
                        (w.projectRoot !== null &&
                            effectiveWorkspaceFileAccess(evaluated.capabilities, { id: w.id, name: w.name }) !==
                                "none"),
                )
                .map((w) => ({
                    ...w,
                    capabilities: listGrantedWorkspaceFileCapabilities(
                        evaluated.capabilities,
                        { id: w.id, name: w.name },
                    ),
                }));
        },
        listSessions: async (workspaceId, query) =>
            sessions.filter(
                (w) =>
                    w.workspaceId === workspaceId &&
                    (query?.archived === undefined
                        ? true
                        : query.archived
                          ? w.archivedAt !== null
                          : w.archivedAt === null),
            ),
        readSession: async ({ workspaceId, identity }) => {
            const found = sessions.find(
                (w) =>
                    w.workspaceId === workspaceId &&
                    ("id" in identity && identity.id !== undefined ? w.id === identity.id : w.name === identity.name),
            );
            return found ?? null;
        },
        listSessionLoops: async ({ sessionId }): Promise<ApplicationLoopProjection[]> => [
            {
                id: 1,
                sessionId,
                sequence: 1,
                status: 200,
                prompt: "Hello world",
                promptSource: "acp://operator/sessions/1%23session1/messages/msg-1",
                claimedAt: "2026-10-25T00:00:00.000Z",
                terminatedAt: "2026-10-25T00:00:01.000Z",
                terminalResult: { status: 200 },
                packetCount: 1,
                waitUntil: null,
                invocation: null,
            },
        ],
        readSessionOverview: async ({ workspaceId, sessionId, limit }) => {
            if (workspaceId !== undefined && !workspaces.some((w) => w.id === workspaceId)) {
                const err: ProblemError = new Error(`Workspace ${workspaceId} does not exist.`);
                err.problem = {
                    type: "https://plurnk.xyz/problems/daemon:workspace/workspace-not-found",
                    title: "Not Found",
                    status: 404,
                    code: "daemon:workspace/workspace-not-found",
                    detail: `Workspace ${workspaceId} does not exist.`,
                };
                throw err;
            }
            const byKey = new Map(sessions.map((s) => [`${s.workspaceId}:${s.id}`, s]));
            const matching = sessions
                .filter(
                    (w) =>
                        w.archivedAt === null &&
                        (!workspaceId || w.workspaceId === workspaceId) &&
                        (sessionId === undefined || w.id === sessionId),
                )
                .map((w) => {
                    const parentRow =
                        w.parentSessionId !== null ? byKey.get(`${w.workspaceId}:${w.parentSessionId}`) : undefined;
                    const gateCount =
                        proposals.filter((p) => p.sessionId === w.id && p.disposition.decision === "review").length +
                        interactions.filter((i) => i.sessionId === w.id).length;
                    return {
                        workspaceId: w.workspaceId,
                        id: w.id,
                        name: w.name,
                        parentSessionId: w.parentSessionId,
                        parentName: w.parentSessionId === null ? null : (parentRow?.name ?? "_plurnk"),
                        parentOrigin: w.parentSessionId === null ? null : (parentRow?.origin ?? "_plurnk"),
                        kind: w.kind,
                        lifecycle: w.lifecycle,
                        gates: gateCount,
                        opening: "Hello world",
                        ...(typeof w.title === "string" ? { title: w.title } : {}),
                        ...(typeof w.persona === "string" ? { persona: w.persona } : {}),
                        reply: {
                            id: 1,
                            coordinate: "1/1/1",
                            completion: 200 as const,
                            at: 1700000001000,
                            excerpt: "Echo: hello",
                            continued: false,
                        },
                    };
                });
            const matchingSessionIds = new Set(matching.map((s) => s.id));
            const gated = matching.filter((s) => s.gates > 0);
            const nonGated = matching.filter((s) => s.gates === 0);
            const keptNonGated = limit !== undefined ? nonGated.slice(0, limit) : nonGated;
            const omitted = nonGated.length - keptNonGated.length;
            return {
                workspaces: workspaces
                    .filter((w) => w.archivedAt === null || w.id === workspaceId)
                    .map((w) => ({
                        id: w.id,
                        name: w.name,
                        projectRoot: w.projectRoot,
                        projectLabel: w.projectLabel,
                    })),
                sessions: [...gated, ...keptNonGated],
                proposals: proposals.filter(
                    (p) => p.disposition.decision === "review" && matchingSessionIds.has(p.sessionId),
                ),
                interactions: interactions.filter((i) => matchingSessionIds.has(i.sessionId)),
                omitted,
            };
        },
        sessionAccounting: async () => ({
            requests: [],
            usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 },
            knownUsage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 },
            costUsd: "0.0025",
            knownCostUsd: "0.0025",
        }),
        sessionGauge: async () => ({
            curationWeight: 120,
            curationBudget: 4000,
            contextTokens: 150,
            contextCapacity: 128000,
        }),
        listPrompts: async () => ["Hello world"],
        shareWorkspace: async ({ folder }) => ({ folder }),
        renameWorkspace: async (workspaceId, name) => {
            const ws = workspaces.find((w) => w.id === workspaceId);
            if (ws) ws.name = name;
            port.emitEvent(workspaceId, "xyz.plurnk.workspace.renamed", { id: workspaceId, name });
            return { id: workspaceId, name };
        },
        setWorkspaceArchived: async ({ workspaceId, archived }) => {
            const ws = workspaces.find((w) => w.id === workspaceId);
            if (ws) ws.archivedAt = archived ? new Date().toISOString() : null;
            const res = { id: workspaceId, archivedAt: ws?.archivedAt ?? null };
            port.emitEvent(workspaceId, "xyz.plurnk.workspace.archived", res);
            return res;
        },
        setSessionArchived: async ({ workspaceId, sessionId, archived }) => {
            const w = sessions.find((item) => item.id === sessionId);
            if (w) w.archivedAt = archived ? new Date().toISOString() : null;
            const res = { id: sessionId, archivedAt: w?.archivedAt ?? null, sessionIds: [sessionId] };
            port.emitEvent(workspaceId, "xyz.plurnk.session.archived", res);
            return res;
        },
        deleteSession: async ({ workspaceId, sessionId }) => {
            const toDelete = new Set<number>([sessionId]);
            let changed = true;
            while (changed) {
                changed = false;
                for (const s of sessions) {
                    if (
                        s.workspaceId === workspaceId &&
                        s.parentSessionId !== null &&
                        toDelete.has(s.parentSessionId) &&
                        !toDelete.has(s.id)
                    ) {
                        toDelete.add(s.id);
                        changed = true;
                    }
                }
            }
            const deletedIds = [...toDelete];
            const deletedNames = new Set<string>();
            for (let i = sessions.length - 1; i >= 0; i -= 1) {
                const row = sessions[i];
                if (row !== undefined && toDelete.has(row.id)) {
                    deletedNames.add(row.name);
                    sessions.splice(i, 1);
                }
            }
            for (const deletedName of deletedNames) {
                const prefix = `session://${deletedName}/`;
                for (const key of [...entryContents.keys()]) {
                    if (key.startsWith(prefix)) {
                        entryContents.delete(key);
                        entryMimetypes.delete(key);
                    }
                }
            }
            const res = { id: sessionId, sessionIds: deletedIds };
            port.emitEvent(workspaceId, "xyz.plurnk.session.deleted", res);
            return res;
        },
        setSessionTitle: async ({ workspaceId, sessionId, title }) => {
            const normalized = title.trim();
            const w = sessions.find((item) => item.id === sessionId);
            const prev = w?.title ?? null;
            if (w) w.title = normalized;
            const res = { id: sessionId, title: normalized };
            if (prev !== normalized) {
                port.emitEvent(workspaceId, "xyz.plurnk.session.titled", res);
            }
            return res;
        },
        rewindSession: async ({ cursorId }) => ({
            cursorId: cursorId.includes(":") ? cursorId : `after:${cursorId.replace(/^log:\/\/\//u, "").replace(/\/[A-Za-z]+$/u, "")}`,
            restored: [],
            skipped: [],
            stopped: null,
        }),
        activateWorkspace: async () => {},
        workspacePreparationStatus: () => [],
        workspaceDerivationStatus: () => null,
        readEntry: async ({ target, channel, offset = 0 }) => {
            if (channel === undefined) {
                const prefix = `${target}#`;
                const matchedChannels: Record<
                    string,
                    {
                        content: string;
                        contentOffset: number;
                        contentLength: number;
                        mimetype: string;
                        weight: number;
                        state: "static";
                    }
                > = {};
                for (const [key, val] of entryContents.entries()) {
                    if (key.startsWith(prefix)) {
                        const chName = key.slice(prefix.length);
                        matchedChannels[chName] = {
                            content: val,
                            contentOffset: 0,
                            contentLength: val.length,
                            mimetype: entryMimetypes.get(key) ?? "text/plain",
                            weight: 1,
                            state: "static",
                        };
                    }
                }
                if (Object.keys(matchedChannels).length > 0) {
                    return {
                        status: 200,
                        entry: {
                            entryId: 1,
                            target,
                            channels: matchedChannels,
                        },
                    };
                }
            }
            const effectiveChannel = channel ?? "body";
            const full = entryContents.get(`${target}#${effectiveChannel}`) ?? `Body for ${target}`;
            const mimetype = entryMimetypes.get(`${target}#${effectiveChannel}`) ?? "text/plain";
            const sliced = full.slice(offset);
            return {
                status: 200,
                entry: {
                    entryId: 1,
                    target,
                    channels: {
                        [effectiveChannel]: {
                            content: sliced,
                            contentOffset: offset,
                            contentLength: full.length,
                            mimetype,
                            weight: 1,
                            state: "static",
                        },
                    },
                },
            };
        },
        readEntryChannel: async ({ target }) => {
            const full = entryContents.get(`${target}#body`) ?? `Body for ${target}`;
            const mimetype = entryMimetypes.get(`${target}#body`) ?? "text/plain";
            return {
                status: 200,
                entry: {
                    entryId: 1,
                    target,
                    channels: {
                        body: {
                            content: full,
                            contentOffset: 0,
                            contentLength: full.length,
                            mimetype,
                            weight: 1,
                            state: "static",
                        },
                    },
                },
            };
        },
        findEntries: async ({ path, limit = 100 }) => {
            const prefix = path.replace(/\*.*$/u, "");
            const uris = new Set<string>();
            for (const key of entryContents.keys()) {
                const uri = key.split("#")[0] ?? "";
                if (uri.startsWith(prefix)) uris.add(uri);
            }
            const items = [...uris].slice(0, limit).map((uri) => ({
                uri,
                mimetype: entryMimetypes.get(`${uri}#body`) ?? "text/plain",
                weight: 1,
                channels: ["body"],
                lines: 1,
                matchCount: 1,
            }));
            return {
                status: 200,
                items,
                total: uris.size,
                truncated: uris.size > items.length,
            };
        },
        forkSession: async ({ workspaceId, sessionId, fromSessionId, cursorId, name, capabilityScope }) => {
            const donorId = fromSessionId ?? sessionId;
            const donorEntries = logs
                .filter((e) => e.sessionId === donorId)
                .toSorted((a, b) => a.id - b.id);
            let throughId: number | null = null;
            if (cursorId !== undefined && cursorId !== null) {
                const match = /^(before|after):([1-9]\d*)\/([1-9]\d*)\/([1-9]\d*)$/u.exec(cursorId);
                if (match === null) {
                    const err: ProblemError = new Error(`Cursor '${cursorId}' is not a valid fork cursor.`);
                    err.problem = {
                        type: "https://problems.plurnk.xyz/daemon/session/cursor-invalid",
                        title: "Cursor invalid",
                        status: 400,
                        detail: `Cursor '${cursorId}' is not a valid fork cursor.`,
                    };
                    throw err;
                }
                const pos = match[1];
                const lSeq = Number(match[2]);
                const tSeq = Number(match[3]);
                const seq = Number(match[4]);
                const anchorIdx = donorEntries.findIndex(
                    (e) => e.loopSeq === lSeq && e.turnSeq === tSeq && e.sequence === seq,
                );
                if (anchorIdx === -1) {
                    const err: ProblemError = new Error(`Cursor '${cursorId}' does not exist in this session.`);
                    err.problem = {
                        type: "https://problems.plurnk.xyz/daemon/session/cursor-invalid",
                        title: "Cursor invalid",
                        status: 400,
                        detail: `Cursor '${cursorId}' does not exist in this session.`,
                    };
                    throw err;
                }
                const anchor = donorEntries[anchorIdx];
                if (anchor === undefined) {
                    throw new Error(`Unexpected missing anchor at ${anchorIdx}`);
                }
                if (pos === "before") {
                    if (!(anchor.origin === "_plurnk" && anchor.op === "send")) {
                        const err: ProblemError = new Error(`Cursor '${cursorId}' is not a forkable message boundary.`);
                        err.problem = {
                            type: "https://problems.plurnk.xyz/daemon/session/cursor-invalid",
                            title: "Cursor invalid",
                            status: 400,
                            detail: `Cursor '${cursorId}' is not a forkable message boundary.`,
                        };
                        throw err;
                    }
                    throughId = anchorIdx > 0 ? (donorEntries[anchorIdx - 1]?.id ?? 0) : 0;
                } else {
                    if (anchor.state === "proposed") {
                        const err: ProblemError = new Error(`Cursor '${cursorId}' is not a settled forkable boundary.`);
                        err.problem = {
                            type: "https://problems.plurnk.xyz/daemon/session/cursor-invalid",
                            title: "Cursor invalid",
                            status: 400,
                            detail: `Cursor '${cursorId}' is not a settled forkable boundary.`,
                        };
                        throw err;
                    }
                    throughId = anchor.id;
                }
            }
            const created: ApplicationSessionProjection & { workspaceId: number } = {
                id: sessions.length + 1,
                workspaceId,
                name: name ?? `fork-${sessions.length + 1}`,
                createdAt: "2026-10-25T00:00:00.000Z",
                origin: "model",
                owner: "acp://operator",
                parentSessionId: sessionId,
                kind: "fork",
                lifecycle: "idle",
                archivedAt: null,
                capabilityScope:
                    capabilityScope !== undefined
                        ? capabilityScope
                        : (sessions.find((s) => s.id === donorId)?.capabilityScope ?? null),
            };
            sessions.push(created);
            let nextLogId = Math.max(0, ...logs.map((e) => e.id)) + 1;
            for (const entry of donorEntries) {
                if (throughId !== null && entry.id > throughId) continue;
                logs.push({
                    ...entry,
                    id: nextLogId++,
                    sessionId: created.id,
                    sessionName: created.name,
                });
            }
            if (sessionPolicies.has(donorId)) {
                sessionPolicies.set(created.id, sessionPolicies.get(donorId) ?? null);
            }
            return {
                sessionId: created.id,
                sessionName: created.name,
                parentSessionId: sessionId,
                sourceSessionId: donorId,
            };
        },
        createSession: async ({ workspaceId, name, owner, capabilityScope }) => {
            if (name === "_plurnk") {
                const err: ProblemError = new Error("Reserved session name");
                err.problem = {
                    type: "https://plurnk.xyz/problems/core/session-name-reserved",
                    title: "Bad Request",
                    status: 400,
                    detail: "Session name '_plurnk' is reserved.",
                };
                throw err;
            }
            const existing = sessions.find((w) => w.workspaceId === workspaceId && w.name === name);
            if (existing) return { sessionId: existing.id, sessionName: existing.name };
            const created: ApplicationSessionProjection & { workspaceId: number } = {
                id: sessions.length + 1,
                workspaceId,
                name: name ?? `session-${sessions.length + 1}`,
                createdAt: "2026-10-25T00:00:00.000Z",
                origin: "model",
                owner: owner ?? "acp://operator",
                parentSessionId: null,
                kind: "root",
                lifecycle: "idle",
                archivedAt: null,
                capabilityScope: capabilityScope ?? null,
            };
            sessions.push(created);
            return { sessionId: created.id, sessionName: created.name };
        },
        readSessionModel: async () => ({ model: currentModel, childModel: currentChildModel }),
        setSessionModel: async ({ selector, effort }) => {
            const nextEffort = (effort as Effort | undefined) ?? currentEffort;
            currentModel = {
                ...(selector.includes("/") ? {} : { alias: selector }),
                provider: selector.includes("/") ? (selector.split("/")[0] ?? "mocktest") : "mocktest",
                model: selector.includes("/") ? (selector.split("/")[1] ?? selector) : selector,
                effort: nextEffort,
                effortSource: effort ? "explicit" : currentEffortSource,
            };
            return currentModel;
        },
        setSessionChildModel: async ({ selector }) => {
            currentChildModel = selector
                ? { provider: "mocktest", model: selector }
                : null;
            return currentChildModel;
        },
        readSessionEffort: async () => ({
            effort: currentEffort,
            source: currentEffortSource,
            supportedEfforts: ["low", "medium", "high"],
        }),
        setSessionEffort: async ({ effort }) => {
            currentEffort = effort as Effort;
            currentEffortSource = "explicit";
            currentModel = {
                ...currentModel,
                effort: currentEffort,
                effortSource: "explicit",
            };
            return {
                effort: currentEffort,
                source: "explicit",
                supportedEfforts: ["low", "medium", "high"],
            };
        },
        readWorkspaceProposalPolicy: async () => ({
            policy: currentPolicy,
            effective: currentPolicy ?? "review",
        }),
        setWorkspaceProposalPolicy: async ({ policy }) => {
            currentPolicy = policy;
            return {
                policy: currentPolicy,
                effective: currentPolicy ?? "review",
            };
        },
        readSessionProposalPolicy: async ({ sessionId }) => {
            const policy = sessionPolicies.get(sessionId) ?? null;
            return {
                policy,
                effective: policy ?? currentPolicy ?? "review",
            };
        },
        setSessionProposalPolicy: async ({ sessionId, policy }) => {
            sessionPolicies.set(sessionId, policy);
            return {
                policy,
                effective: policy ?? currentPolicy ?? "review",
            };
        },
        attenuateSessionCapabilityScope: async ({ workspaceId, sessionId, capabilityScope }) => {
            const found = sessions.find((s) => s.workspaceId === workspaceId && s.id === sessionId);
            if (!found) {
                const err: ProblemError = new Error("Session not found");
                err.problem = {
                    type: "https://plurnk.xyz/problems/core/session-not-found",
                    title: "Not Found",
                    status: 404,
                    detail: "Session not found.",
                };
                throw err;
            }
            const currentScope = found.capabilityScope ?? null;
            if (!isSessionCapabilitySubset(capabilityScope, currentScope)) {
                const err: ProblemError = new Error("Cannot widen session capability scope.");
                err.problem = {
                    type: "https://plurnk.xyz/problems/acp/insufficient-scope",
                    title: "Forbidden",
                    status: 403,
                    detail: "Cannot widen session capability scope.",
                };
                throw err;
            }
            found.capabilityScope = capabilityScope;
            port.emitEvent(workspaceId, "xyz.plurnk.session.policy", {
                sessionId,
                model: currentModel,
                childModel: currentChildModel,
                persona: found.persona ?? null,
                visibility: found.visibility ?? "workspace",
                capabilityScope,
            });
            return { capabilityScope };
        },
        readSessionVisibility: async ({ workspaceId, sessionId }) => {
            const found = sessions.find((s) => s.workspaceId === workspaceId && s.id === sessionId);
            return { visibility: found?.visibility ?? "workspace" };
        },
        setSessionVisibility: async ({ workspaceId, sessionId, visibility }) => {
            const found = sessions.find((s) => s.workspaceId === workspaceId && s.id === sessionId);
            if (found) {
                found.visibility = visibility;
                port.emitEvent(workspaceId, "xyz.plurnk.session.policy", {
                    sessionId,
                    model: currentModel,
                    childModel: currentChildModel,
                    persona: found.persona ?? null,
                    visibility,
                    capabilityScope: found.capabilityScope ?? null,
                });
            }
            return { visibility };
        },
        updateService: async () => ({
            catalog: {
                status: "updated",
                providers: 12,
                models: 450,
                addedModels: 3,
                updatedAt: "2026-10-26T00:00:00.000Z",
                path: "/tmp/models.db",
            },
            service: {
                package: "@plurnk/plurnk-service",
                version: "4.4.0",
                artifact: "source",
                upgradeCommand: "npm install -g --ignore-scripts @plurnk/plurnk-service@latest @plurnk/plurnk@latest",
            },
        }),
    };

    const acpModule = Module.create({ env: options?.env });
    const entryKey = (wsId: number, ns: string, kind: string, key: string): string =>
        `${wsId}\0${ns}\0${kind}\0${key}`;
    const setupSeam: AcpSetupSeam = {
        registerScheme: async () => {},
        httpAddress: () => ({ host: "127.0.0.1", port: portNum }),
        operatorEnvironment: () => ({ ...process.env, ...options?.env }),
        readWorkspaceEnvironment: async (workspaceId) => (ambient) => ({
            ...ambient,
            ...options?.env,
            ...workspaceEnvOverrides.get(workspaceId),
        }),
        readWorkspaceModuleEntry: async (workspaceId, namespaceOwner, kind, key) => {
            const stored = moduleEntries.get(entryKey(workspaceId, namespaceOwner, kind, key));
            if (stored === undefined) return null;
            return {
                workspaceId,
                namespaceOwner,
                kind,
                key,
                value: structuredClone(stored.value),
                updatedAt: stored.updatedAt,
            };
        },
        listWorkspaceModuleEntries: async (workspaceId, namespaceOwner, kind) => {
            const prefix = `${workspaceId}\0${namespaceOwner}\0${kind ?? ""}`;
            const out = [];
            for (const [fullKey, stored] of moduleEntries.entries()) {
                if (!fullKey.startsWith(prefix)) continue;
                const parts = fullKey.split("\0");
                if (kind !== undefined && parts[2] !== kind) continue;
                out.push({
                    workspaceId,
                    namespaceOwner,
                    kind: parts[2] ?? "",
                    key: parts[3] ?? "",
                    value: structuredClone(stored.value),
                    updatedAt: stored.updatedAt,
                });
            }
            return out;
        },
        writeWorkspaceModuleEntry: async (workspaceId, namespaceOwner, kind, key, value) => {
            const updatedAt = new Date().toISOString();
            const storedValue = structuredClone(value);
            moduleEntryWrites.push({ workspaceId, namespaceOwner, kind, key, value: storedValue });
            moduleEntries.set(entryKey(workspaceId, namespaceOwner, kind, key), {
                value: storedValue,
                updatedAt,
            });
            return {
                workspaceId,
                namespaceOwner,
                kind,
                key,
                value: structuredClone(storedValue),
                updatedAt,
            };
        },
        deleteWorkspaceModuleEntry: async (workspaceId, namespaceOwner, kind, key) =>
            moduleEntries.delete(entryKey(workspaceId, namespaceOwner, kind, key)),
    };
    await acpModule.setup(setupSeam);
    await acpModule.start(port);

    return {
        port,
        baseUrl: `http://127.0.0.1:${portNum}/acp`,
        wsUrl: `ws://127.0.0.1:${portNum}/acp`,
        acpModule,
        async close() {
            acpModule.stop();
            await acpModule.close();
            await new Promise<void>((resolve) => server.close(() => resolve()));
        },
    };
};
