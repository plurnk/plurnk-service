// {§acp-daemon-client} {§acp-session-owner} {§acp-action-binding} {§acp-actor-isolation} Session and workspace binding, ownership, tenancy, and single-port admission.

import { isAbsolute } from "node:path";
import type { McpOverAcpHttpBridge } from "@agentclientprotocol/sdk/experimental/mcp-http";
import {
    RequestError,
    isMcpServerAcp,
    type AgentContext,
    type AuthAccount,
    type AuthStatusResponse,
    type BackgroundWork,
    type SessionUpdate,
} from "@agentclientprotocol/sdk/experimental/v2/unstable";
import {
    Problems,
    SKILL_NAME,
    Validator,
    actorsMatch,
    createInsufficientScopeRefusal,
    deriveWorkspaceSessionCapabilityScope,
    evaluatePrincipalCapabilities,
    formatExteriorActorInput,
    hasAnyActorAccess,
    hasAnySessionAccess,
    hasWorkspaceParticipantAccess,
    intersectSessionCapabilityScopes,
    isDefaultExteriorActor,
    isRecord,
    isSafeInteger,
    isSessionCapabilitySubset,
    isSessionVisibility,
    isWorkspaceActorOnlyPrincipal,
    isWorkspaceFullAuthority,
    normalizeSessionCapabilityScope,
    parseExteriorActor,
    sanitizeActorHandle,
    type AdmittedBearerIdentity,
    type ApplicationSessionProjection,
    type ClientInteractionProjection,
    type ExteriorActorInput,
    type ExteriorActorObject,
    type ExteriorActorProfile,
    type JsonSchema,
    type PrincipalCapabilities,
    type ProblemDetails,
    type ProposalProjection,
    type SessionCapabilityScope,
    type SessionVisibility,
    type WorkspaceScopeTarget,
} from "@plurnk/plurnk-contracts";
import type { ApplicationPort } from "@plurnk/plurnk-contracts/port";
import type { ActorDirectory, VerifiedActorClaims } from "./actors.ts";
import type { AcpDescendantState } from "./client.ts";
import SessionTranslator, { terminalIdForEntry } from "./SessionTranslator.ts";

type StreamProjectionItem = Awaited<ReturnType<ApplicationPort["readStreams"]>>[number];

export const OWNER_ADDRESS = "acp://operator";

const RESERVED_VM_EVENT_SOURCE_SCHEMES: ReadonlySet<string> = new Set([
    "acp",
    "env",
    "exec",
    "file",
    "js",
    "log",
    "mcp",
    "message",
    "note",
    "ops",
    "persona",
    "plurnk",
    "python3",
    "reasoning",
    "schedule",
    "session",
    "sh",
    "skill",
    "storage",
    "workspace",
]);

// oxlint-disable-next-line no-control-regex -- explicitly rejects ASCII control characters in URI sources
const EVENT_SOURCE_CONTROL_CHAR_RE = /[\u0000-\u0020\u007f]/u;

export const validateApplicationEventSource = (raw: unknown): string => {
    if (typeof raw !== "string" || !raw.isWellFormed()) {
        const problem = Problems.create(
            "acp",
            "event-source-invalid",
            400,
            "_meta.plurnk.source must be a valid non-reserved RFC 3986 URI.",
        );
        throw new RequestError(-32602, `${problem.detail} (event-source-invalid)`, { ...problem, problem });
    }
    const trimmed = raw.trim();
    if (trimmed.length === 0 || EVENT_SOURCE_CONTROL_CHAR_RE.test(trimmed)) {
        const problem = Problems.create(
            "acp",
            "event-source-invalid",
            400,
            "_meta.plurnk.source must be a valid non-reserved RFC 3986 URI.",
        );
        throw new RequestError(-32602, `${problem.detail} (event-source-invalid)`, { ...problem, problem });
    }
    let parsed: URL;
    try {
        parsed = new URL(trimmed);
    } catch {
        const problem = Problems.create(
            "acp",
            "event-source-invalid",
            400,
            `_meta.plurnk.source '${trimmed}' is not a valid RFC 3986 URI.`,
        );
        throw new RequestError(-32602, `${problem.detail} (event-source-invalid)`, { ...problem, problem });
    }
    const scheme = parsed.protocol.endsWith(":") ? parsed.protocol.slice(0, -1).toLowerCase() : "";
    if (!/^[a-z][a-z0-9+.-]*$/u.test(scheme)) {
        const problem = Problems.create(
            "acp",
            "event-source-invalid",
            400,
            `_meta.plurnk.source '${trimmed}' does not carry a valid URI scheme.`,
        );
        throw new RequestError(-32602, `${problem.detail} (event-source-invalid)`, { ...problem, problem });
    }
    if (RESERVED_VM_EVENT_SOURCE_SCHEMES.has(scheme)) {
        const problem = Problems.create(
            "acp",
            "event-source-invalid",
            400,
            `_meta.plurnk.source scheme '${scheme}:' is reserved for internal Plurnk VM provenance; use an application scheme (e.g. 'app:///...').`,
            { scheme, retryable: false },
        );
        throw new RequestError(-32602, `${problem.detail} (event-source-invalid)`, { ...problem, problem });
    }
    return trimmed;
};

export interface BoundSession {
    readonly acpSessionId: string;
    readonly workspaceId: number;
    workspaceName: string;
    readonly projectRoot: string | null;
    readonly projectLabel: string | null;
    readonly sessionId: number;
    readonly sessionName: string;
    persona?: string | null;
    capabilityScope: SessionCapabilityScope;
    visibility: SessionVisibility;
    control?: boolean;
    ownerInteractive?: boolean;
    ownerTools?: readonly string[];
    isolatedActorId?: string;
    deliveredMessageIds?: Set<string>;
    readonly translator: SessionTranslator;
    background: BackgroundWork[];
    foregroundState: "idle" | "running" | "requires_action";
    heldUpdates?: SessionUpdate[];
}

export interface AcpPeer extends Partial<AdmittedBearerIdentity> {
    readonly sessions: Map<string, BoundSession>;
    readonly closedSessions?: Set<string>;
    client: AgentContext | null;
    supportsSkillCommands?: boolean;
    supportsRewind?: boolean;
    lastAuthStatusJson?: string;
    suppressInitialOptionUpdates?: number;
    closeTransport?: () => void;
    closeWithProblem(problem: ProblemDetails): Promise<void>;
}
export const formatSessionId = (workspaceId: number, sessionName: string): string => `${workspaceId}#${sessionName}`;

export const parseSessionId = (
    raw: string,
): { readonly workspaceId?: number; readonly workspaceName?: string; readonly sessionName: string } | null => {
    const idx = raw.indexOf("#");
    if (idx <= 0 || idx === raw.length - 1) return null;
    const prefix = raw.slice(0, idx);
    const sessionName = raw.slice(idx + 1);
    if (sessionName.length === 0) return null;
    if (/^\d+$/u.test(prefix)) {
        if (!/^[1-9]\d*$/u.test(prefix)) return null;
        const wsId = Number(prefix);
        if (!isSafeInteger(wsId) || wsId <= 0) return null;
        return { workspaceId: wsId, sessionName };
    }
    if (
        prefix.trim() !== prefix ||
        !prefix.isWellFormed() ||
        prefix.split("/").some((segment) => segment === "." || segment === "..")
    ) {
        return null;
    }
    return { workspaceName: prefix, sessionName };
};

export const isDescendantSession = (
    sessions: readonly { readonly id: number; readonly parentSessionId: number | null }[],
    candidateSessionId: number,
    ancestorSessionId: number,
): boolean => {
    if (candidateSessionId === ancestorSessionId) return false;
    const parentById = new Map<number, number | null>();
    for (const s of sessions) {
        parentById.set(s.id, s.parentSessionId);
    }
    const visited = new Set<number>();
    let current: number | null | undefined = parentById.get(candidateSessionId);
    while (typeof current === "number" && !visited.has(current)) {
        if (current === ancestorSessionId) return true;
        visited.add(current);
        current = parentById.get(current);
    }
    return false;
};

export const buildSessionDescendants = (
    sessions: readonly ApplicationSessionProjection[],
    proposals: readonly ProposalProjection[],
    interactions: readonly ClientInteractionProjection[],
    ancestorSessionId: number,
): readonly AcpDescendantState[] =>
    sessions
        .filter((s) => s.archivedAt === null && isDescendantSession(sessions, s.id, ancestorSessionId))
        .map((s) => ({
            id: s.id,
            name: s.name,
            parentSessionId: s.parentSessionId,
            kind: s.kind,
            lifecycle: s.lifecycle,
            gates: [
                ...proposals.filter((p) => p.sessionId === s.id && p.disposition.decision === "review"),
                ...interactions.filter((i) => i.sessionId === s.id),
            ],
        }));

export const buildBackgroundWork = (
    workspaceId: number,
    sessionId: number,
    streams: readonly StreamProjectionItem[],
    workspaceSessions: readonly ApplicationSessionProjection[],
    proposals: readonly ProposalProjection[] = [],
    interactions: readonly ClientInteractionProjection[] = [],
): BackgroundWork[] => {
    const items: BackgroundWork[] = [];
    for (const s of streams) {
        if (s.target.startsWith("exec://")) {
            items.push({
                type: "terminal",
                terminalId: terminalIdForEntry(s.entryId),
                _meta: { plurnk: { ...s } },
            });
        } else if (
            isSafeInteger(s.loopSeq) &&
            isSafeInteger(s.turnSeq) &&
            isSafeInteger(s.sequence)
        ) {
            items.push({
                type: "tool_call",
                toolCallId: `${s.loopSeq}/${s.turnSeq}/${s.sequence}`,
                _meta: { plurnk: { ...s } },
            });
        } else {
            items.push({
                type: "terminal",
                terminalId: terminalIdForEntry(s.entryId),
                _meta: { plurnk: { ...s } },
            });
        }
    }
    for (const d of workspaceSessions) {
        if (d.archivedAt !== null || !isDescendantSession(workspaceSessions, d.id, sessionId)) continue;
        const hasGate =
            proposals.some((p) => p.sessionId === d.id && p.disposition.decision === "review") ||
            interactions.some((i) => i.sessionId === d.id);
        const isActive =
            hasGate ||
            d.lifecycle === "running" ||
            d.lifecycle === "queued" ||
            d.lifecycle === "parked";
        if (!isActive) continue;
        items.push({
            type: "subagent",
            sessionId: formatSessionId(workspaceId, d.name),
            _meta: {
                plurnk: {
                    id: d.id,
                    name: d.name,
                    parentSessionId: d.parentSessionId,
                    kind: d.kind,
                    lifecycle: d.lifecycle,
                },
            },
        });
    }
    return items;
};

export const selectBoundSessionForTarget = (
    peer: AcpPeer,
    workspaceId: number,
    targetSessionId: number,
    sessions?: readonly { readonly id: number; readonly parentSessionId: number | null }[],
): BoundSession | undefined => {
    const boundById = new Map<number, BoundSession>();
    for (const session of peer.sessions.values()) {
        if (session.workspaceId !== workspaceId) continue;
        if (session.sessionId === targetSessionId) return session;
        if (!boundById.has(session.sessionId)) {
            boundById.set(session.sessionId, session);
        }
    }
    if (sessions === undefined || boundById.size === 0) return undefined;
    const parentById = new Map<number, number | null>();
    for (const s of sessions) {
        parentById.set(s.id, s.parentSessionId);
    }
    const visited = new Set<number>();
    let current: number | null | undefined = parentById.get(targetSessionId);
    while (typeof current === "number" && !visited.has(current)) {
        const ancestorBound = boundById.get(current);
        if (ancestorBound !== undefined) return ancestorBound;
        visited.add(current);
        current = parentById.get(current);
    }
    return undefined;
};

const validateInitialConfigOptions = (raw: unknown): void => {
    if (raw === undefined || raw === null) return;
    if (!Array.isArray(raw)) {
        throw RequestError.invalidParams({
            detail: "Initial 'configOptions' must be an array.",
        });
    }
    const seenIds = new Set<string>();
    for (const entry of raw) {
        if (!isRecord(entry) || typeof entry.configId !== "string" || entry.configId.length === 0) {
            throw RequestError.invalidParams({
                detail: "Initial 'configOptions' entry requires a non-empty string 'configId'.",
            });
        }
        if (seenIds.has(entry.configId)) {
            throw RequestError.invalidParams({
                detail: `Duplicate 'configId' '${entry.configId}' in initial 'configOptions'.`,
            });
        }
        seenIds.add(entry.configId);
        if (typeof entry.type !== "string" || entry.type.length === 0) {
            throw RequestError.invalidParams({
                detail: `Initial 'configOptions' entry '${entry.configId}' requires a string 'type'.`,
            });
        }
        if (entry.type === "id" && typeof entry.value !== "string") {
            throw RequestError.invalidParams({
                detail: `Initial 'configOptions' entry '${entry.configId}' of type 'id' requires a string 'value'.`,
            });
        }
        if (entry.type === "boolean" && typeof entry.value !== "boolean") {
            throw RequestError.invalidParams({
                detail: `Initial 'configOptions' entry '${entry.configId}' of type 'boolean' requires a boolean 'value'.`,
            });
        }
    }
};

export const assertSinglePortSecurity = (params: unknown): void => {
    if (!isRecord(params)) return;
    validateInitialConfigOptions(params.configOptions);
    if (params.additionalDirectories !== undefined && params.additionalDirectories !== null) {
        if (
            !Array.isArray(params.additionalDirectories) ||
            !params.additionalDirectories.every((dir) => typeof dir === "string" && isAbsolute(dir))
        ) {
            throw RequestError.invalidParams({
                detail: "'additionalDirectories' entries must be absolute paths.",
            });
        }
    }
    if (Array.isArray(params.mcpServers) && params.mcpServers.length > 0) {
        if (!params.mcpServers.every((srv) => isMcpServerAcp(srv))) {
            throw RequestError.invalidParams({
                detail: "Client-supplied stdio and http mcpServers are forbidden by the single-port security contract; only 'acp' (mcp/message) declarations are admitted.",
            });
        }
    }
    if (params.systemPrompt !== undefined && params.systemPrompt !== null) {
        if (
            !isRecord(params.systemPrompt) ||
            params.systemPrompt.mode !== "append" ||
            !Array.isArray(params.systemPrompt.content)
        ) {
            throw RequestError.invalidParams({
                detail: "Client-supplied systemPrompt overrides are forbidden by the single-port security contract; only mode 'append' is supported.",
            });
        }
        for (const block of params.systemPrompt.content) {
            if (!isRecord(block) || typeof block.type !== "string") {
                throw RequestError.invalidParams({
                    detail: "Client-supplied systemPrompt contains an invalid content block.",
                });
            }
            if (block.type === "text") {
                if (typeof block.text !== "string") {
                    throw RequestError.invalidParams({
                        detail: "Client-supplied systemPrompt text block requires a string 'text'.",
                    });
                }
            } else {
                throw RequestError.invalidParams({
                    detail: `Client-supplied systemPrompt content block type '${block.type}' is not supported; only 'text' blocks are admitted.`,
                });
            }
        }
    }
};

export const applySystemPrompt = async (
    seam: ApplicationPort,
    workspaceId: number,
    sessionId: number,
    sessionName: string,
    systemPrompt: unknown,
): Promise<void> => {
    if (!isRecord(systemPrompt) || systemPrompt.mode !== "append" || !Array.isArray(systemPrompt.content)) {
        return;
    }
    const parts: string[] = [];
    for (const block of systemPrompt.content) {
        if (!isRecord(block)) continue;
        if (block.type === "text" && typeof block.text === "string" && block.text.length > 0) {
            parts.push(block.text);
        }
    }
    const body = parts.join("\n\n");
    if (body.length === 0) return;
    const targetUri = `session://${sessionName}/AGENTS.md`;
    const existing = await seam.readEntry({
        workspaceId,
        sessionId,
        target: targetUri,
    });
    if (existing.status === 200 && existing.entry?.channels.body?.content === body) {
        return;
    }
    if (typeof seam.writeEntry === "function") {
        await seam.writeEntry({
            workspaceId,
            sessionId,
            actor: OWNER_ADDRESS,
            target: targetUri,
            content: body,
            mode: "replace",
        });
        return;
    }
    await seam.ensureRuntimeSession(workspaceId);
    await seam.dispatchClientAction({
        workspaceId,
        actor: OWNER_ADDRESS,
        contextSessionId: sessionId,
        statements: [
            {
                op: "edit",
                aside: null,
                headers: null,
                target: {
                    kind: "url",
                    raw: targetUri,
                    scheme: "session",
                    username: null,
                    password: null,
                    hostname: sessionName,
                    port: null,
                    pathname: "/AGENTS.md",
                    query: null,
                    fragment: null,
                },
                lineMarker: { marks: [1, -1] },
                matcher: null,
                body,
                position: { line: 0, column: 0 },
            },
        ],
    });
};

export const applyAcpMcpServers = async (
    seam: ApplicationPort,
    bridge: McpOverAcpHttpBridge,
    client: NonNullable<AcpPeer["client"]>,
    workspaceId: number,
    mcpServers: readonly unknown[] | null | undefined,
): Promise<void> => {
    if (!Array.isArray(mcpServers) || mcpServers.length === 0) return;
    const actions = seam.listModuleActions?.() ?? [];
    const actionName = actions.some((a) => a.name === "workspace.mcp.replace")
        ? "workspace.mcp.replace"
        : actions.some((a) => a.name === "workspace.mcp.add")
          ? "workspace.mcp.add"
          : null;
    for (const srv of mcpServers) {
        if (!isMcpServerAcp(srv)) continue;
        const httpDecl = await bridge.toHttp(client, srv);
        if (actionName === null) continue;
        const alias =
            srv.name
                .toLowerCase()
                .replace(/[^a-z0-9_-]+/gu, "-")
                .replace(/^[-_]+|[-_]+$/gu, "")
                .replace(/^([0-9])/u, "mcp-$1") || "acp-mcp";
        const headers: Record<string, string> = {};
        for (const h of httpDecl.headers) {
            headers[h.name] = h.value;
        }
        await seam.invokeModuleAction(
            actionName,
            {
                alias,
                type: "streamable-http",
                url: httpDecl.url,
                ...(Object.keys(headers).length > 0 ? { headers } : {}),
            },
            { scope: "workspace", workspaceId },
        );
    }
};

export const extractProblemFromError = (err: unknown): ProblemDetails | null =>
    Problems.fromError(err) ??
    (isRecord(err) && isRecord(err.problem)
        ? // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- guarded as record at the RPC error boundary
          (err.problem as unknown as ProblemDetails)
        : null);

export const toRequestError = (err: unknown): RequestError => {
    if (err instanceof RequestError) return err;
    const problem = extractProblemFromError(err);
    if (problem !== null) {
        const slug = typeof problem.code === "string" ? problem.code : problem.type;
        const code =
            problem.status === 404
                ? -32002
                : problem.status === 400 || problem.type.endsWith("/cursor-invalid") || slug.endsWith("cursor-invalid")
                  ? -32602
                  : -32000;
        return new RequestError(code, problem.detail, { ...problem, problem });
    }
    console.error("ACP request failed unexpectedly:", err);
    return RequestError.internalError({ detail: "Internal server error." });
};

const tryListProviders = (
    seam: ApplicationPort,
): {
    readonly aliases: Awaited<ReturnType<ApplicationPort["listProviders"]>>["aliases"] | null;
    readonly problem: ProblemDetails | null;
} => {
    try {
        return { aliases: seam.listProviders().aliases, problem: null };
    } catch (err) {
        return { aliases: null, problem: extractProblemFromError(err) };
    }
};

export const tryListProvidersAsync = async (
    seam: ApplicationPort,
    workspaceId?: number,
): Promise<{
    readonly aliases: Awaited<ReturnType<ApplicationPort["listProviders"]>>["aliases"] | null;
    readonly problem: ProblemDetails | null;
}> => {
    try {
        const res = await seam.listProviders(workspaceId === undefined ? undefined : { workspaceId });
        return { aliases: res.aliases, problem: null };
    } catch (err) {
        return { aliases: null, problem: extractProblemFromError(err) };
    }
};

export const buildAuthStatus = (seam: ApplicationPort): AuthStatusResponse => {
    const { aliases } = tryListProviders(seam);
    const aliasList = aliases ?? [];
    const accounts: AuthAccount[] = [];
    const seenLabels = new Set<string>();

    for (const a of aliasList) {
        if (seenLabels.has(a.alias)) continue;
        seenLabels.add(a.alias);
        accounts.push({
            label: a.alias,
            name: `${a.provider}/${a.model}`,
            active: a.active,
        });
    }

    const catalogItems = (() => {
        try {
            return seam.listModels?.({})?.items ?? [];
        } catch {
            return [];
        }
    })();

    for (const entry of catalogItems) {
        if (!entry.readiness?.ready) continue;
        if (seenLabels.has(entry.provider)) continue;
        seenLabels.add(entry.provider);
        accounts.push({
            label: entry.provider,
            name: entry.providerName || entry.provider,
            active: aliasList.some((a) => a.provider === entry.provider && a.active) || aliasList.length === 0,
        });
    }

    return {
        state: accounts.length > 0 ? "authenticated" : "unauthenticated",
        ...(accounts.length > 0 ? { accounts } : {}),
    };
};

export const extractPlurnkMeta = (meta: unknown): {
    readonly workspaceId?: number;
    readonly workspaceName?: string;
    readonly sessionName?: string;
    readonly fromSession?: string;
    readonly reason?: string;
    readonly create?: boolean;
    readonly activate?: boolean;
    readonly control?: boolean;
    readonly interactive?: boolean;
    readonly tools?: readonly string[];
    readonly archived?: boolean;
    readonly window?: boolean;
    readonly reasoning?: "link" | "inline";
    readonly bodies?: "link" | "inline";
    readonly projection?: "all" | "messages";
    readonly historyLoops?: number;
    readonly historyPageChars?: number;
    readonly messageId?: string;
    readonly actor?: ExteriorActorInput;
    readonly projectRoot?: string | null;
    readonly config?: Readonly<Record<string, string>>;
    readonly maxTurns?: number;
    readonly proposalPolicy?: "review" | "accept" | "reject" | null;
    readonly openPaths?: string[];
    readonly envelope?: Readonly<Record<string, unknown>>;
    readonly reply?: boolean;
    readonly wake?: boolean;
    readonly outputSchema?: JsonSchema;
    readonly reference?: { readonly namespace: string; readonly reference: string };
    readonly persona?: string | null;
    readonly scopes?: readonly string[];
    readonly visibility?: SessionVisibility;
    readonly attenuate?: boolean;
    readonly kind?: "message" | "event";
    readonly rawEventSource?: unknown;
} => {
    if (!isRecord(meta) || !isRecord(meta.plurnk)) return {};
    const p = meta.plurnk;
    const workspaceId = typeof p.workspaceId === "number" && Number.isInteger(p.workspaceId) && p.workspaceId > 0
        ? p.workspaceId
        : undefined;
    const workspaceName = typeof p.workspaceName === "string" && p.workspaceName.trim().length > 0
        ? p.workspaceName.trim()
        : typeof p.workspace === "string" && p.workspace.trim().length > 0
            ? p.workspace.trim()
            : undefined;
    const sessionName = typeof p.sessionName === "string" && p.sessionName.trim().length > 0
        ? p.sessionName.trim()
        : typeof p.session === "string" && p.session.trim().length > 0
            ? p.session.trim()
            : typeof p.name === "string" && p.name.trim().length > 0
                ? p.name.trim()
                : undefined;
    const fromSession = typeof p.fromSession === "string" && p.fromSession.trim().length > 0
        ? p.fromSession.trim()
        : typeof p.from === "string" && p.from.trim().length > 0
            ? p.from.trim()
            : undefined;
    const reason = typeof p.reason === "string" && p.reason.trim().length > 0 ? p.reason.trim() : undefined;
    const create = typeof p.create === "boolean" ? p.create : undefined;
    const activate = typeof p.activate === "boolean" ? p.activate : undefined;
    const control = typeof p.control === "boolean" ? p.control : undefined;
    const interactive = typeof p.interactive === "boolean" ? p.interactive : undefined;
    const tools = Array.isArray(p.tools)
        ? p.tools.filter((x): x is string => typeof x === "string")
        : undefined;
    const archived = typeof p.archived === "boolean" ? p.archived : undefined;
    const window = typeof p.window === "boolean" ? p.window : undefined;
    const reasoning = p.reasoning === "link" ? "link" : p.reasoning === "inline" ? "inline" : undefined;
    const bodies = p.bodies === "link" ? "link" : p.bodies === "inline" ? "inline" : undefined;
    if (p.projection !== undefined && p.projection !== null && p.projection !== "all" && p.projection !== "messages") {
        throw RequestError.invalidParams({
            detail: "_meta.plurnk.projection must be 'all' or 'messages'.",
        });
    }
    const projection = p.projection === "messages" ? "messages" : p.projection === "all" ? "all" : undefined;
    const historyLoops = typeof p.historyLoops === "number" && Number.isInteger(p.historyLoops) && p.historyLoops > 0
        ? p.historyLoops
        : undefined;
    const historyPageChars = typeof p.historyPageChars === "number" && Number.isInteger(p.historyPageChars) && p.historyPageChars > 0
        ? p.historyPageChars
        : undefined;
    const messageId = typeof p.messageId === "string" && p.messageId.trim().length > 0
        ? p.messageId.trim()
        : undefined;
    if (p.actor !== undefined && p.actor !== null && typeof p.actor !== "string" && !isRecord(p.actor)) {
        const problem = Problems.create(
            "acp",
            "actor-invalid",
            400,
            "_meta.plurnk.actor must be a string or an object { id, handle?, name? }.",
        );
        throw new RequestError(-32602, problem.detail, { ...problem, problem });
    }
    const actor: ExteriorActorInput | undefined =
        typeof p.actor === "string"
            ? p.actor
            : isRecord(p.actor)
              ? // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- validated structurally by parseExteriorActor at admission
                (p.actor as unknown as ExteriorActorObject)
              : undefined;
    const projectRoot = p.projectRoot === null || typeof p.projectRoot === "string"
        ? p.projectRoot
        : undefined;
    const config = isRecord(p.config)
        ? Object.fromEntries(Object.entries(p.config).filter((entry): entry is [string, string] => typeof entry[1] === "string"))
        : undefined;
    const maxTurns = typeof p.maxTurns === "number" && Number.isInteger(p.maxTurns) && p.maxTurns > 0
        ? p.maxTurns
        : undefined;
    if (
        p.proposalPolicy !== undefined &&
        p.proposalPolicy !== null &&
        p.proposalPolicy !== "review" &&
        p.proposalPolicy !== "accept" &&
        p.proposalPolicy !== "reject"
    ) {
        throw RequestError.invalidParams({
            detail: "_meta.plurnk.proposalPolicy must be null, 'review', 'accept', or 'reject'.",
        });
    }
    const proposalPolicy = p.proposalPolicy;
    const openPaths = Array.isArray(p.openPaths)
        ? p.openPaths.filter((x): x is string => typeof x === "string")
        : undefined;
    const envelope = isRecord(p.envelope) ? p.envelope : undefined;
    if (p.reply !== undefined && typeof p.reply !== "boolean") {
        throw RequestError.invalidParams({
            detail: "_meta.plurnk.reply must be a boolean.",
        });
    }
    if (p.wake !== undefined && typeof p.wake !== "boolean") {
        throw RequestError.invalidParams({
            detail: "_meta.plurnk.wake must be a boolean.",
        });
    }
    const reply = p.reply;
    const wake = p.wake;
    const effectiveReply = reply ?? true;
    const effectiveWake = wake ?? effectiveReply;
    if (effectiveReply && !effectiveWake) {
        const problem = Problems.create(
            "acp",
            "wake-required-for-reply",
            400,
            "_meta.plurnk.wake: false requires _meta.plurnk.reply: false.",
        );
        throw new RequestError(-32602, `${problem.detail} (wake-required-for-reply)`, { ...problem, problem });
    }
    let outputSchema: JsonSchema | undefined;
    if (p.outputSchema !== undefined && p.outputSchema !== null) {
        if (!effectiveReply) {
            const problem = Problems.create(
                "acp",
                "output-schema-invalid-definition",
                400,
                "_meta.plurnk.outputSchema cannot be combined with _meta.plurnk.reply: false.",
            );
            throw new RequestError(-32602, `${problem.detail} (output-schema-invalid-definition)`, { ...problem, problem });
        }
        const checked = Validator.validateOutputSchemaDefinition(p.outputSchema);
        if (!checked.ok) {
            const problem = Problems.create(
                "acp",
                "output-schema-invalid-definition",
                400,
                `Invalid _meta.plurnk.outputSchema: ${checked.detail}`,
            );
            throw new RequestError(-32602, `${problem.detail} (output-schema-invalid-definition)`, { ...problem, problem });
        }
        outputSchema = checked.schema;
    }
    let reference: { readonly namespace: string; readonly reference: string } | undefined;
    if (p.reference !== undefined && p.reference !== null) {
        if (typeof p.reference === "string") {
            const trimmed = p.reference.trim();
            if (trimmed.length === 0) {
                throw RequestError.invalidParams({ detail: "_meta.plurnk.reference must be a non-empty string or { namespace?, reference }." });
            }
            reference = { namespace: "acp", reference: trimmed };
        } else if (isRecord(p.reference) && typeof p.reference.reference === "string" && p.reference.reference.trim().length > 0) {
            const ns = p.reference.namespace === undefined ? "acp" : typeof p.reference.namespace === "string" ? p.reference.namespace.trim() : "";
            if (ns.length === 0) {
                throw RequestError.invalidParams({ detail: "_meta.plurnk.reference.namespace must be a non-empty string." });
            }
            reference = { namespace: ns, reference: p.reference.reference.trim() };
        } else {
            throw RequestError.invalidParams({ detail: "_meta.plurnk.reference must be a non-empty string or { namespace?, reference }." });
        }
    }
    let persona: string | null | undefined;
    if (p.persona !== undefined) {
        if (p.persona === null) {
            persona = null;
        } else if (typeof p.persona === "string") {
            const trimmed = p.persona.trim();
            if (trimmed.length === 0 || trimmed === "none") {
                persona = null;
            } else if (!SKILL_NAME.test(trimmed)) {
                throw RequestError.invalidParams({
                    detail: "_meta.plurnk.persona must be null or a valid persona name.",
                });
            } else {
                persona = trimmed;
            }
        } else {
            throw RequestError.invalidParams({
                detail: "_meta.plurnk.persona must be a string or null.",
            });
        }
    }
    let scopes: readonly string[] | undefined;
    if (p.scopes !== undefined && p.scopes !== null) {
        if (!Array.isArray(p.scopes) || !p.scopes.every((s): s is string => typeof s === "string")) {
            throw RequestError.invalidParams({
                detail: "_meta.plurnk.scopes must be an array of capability scope strings.",
            });
        }
        scopes = p.scopes;
    }
    let visibility: SessionVisibility | undefined;
    if (p.visibility !== undefined && p.visibility !== null) {
        if (!isSessionVisibility(p.visibility)) {
            throw RequestError.invalidParams({
                detail: "_meta.plurnk.visibility must be 'workspace' or 'actor'.",
            });
        }
        visibility = p.visibility;
    }
    if (p.attenuate !== undefined && typeof p.attenuate !== "boolean") {
        throw RequestError.invalidParams({
            detail: "_meta.plurnk.attenuate must be a boolean.",
        });
    }
    const attenuate = p.attenuate;
    let kind: "message" | "event" | undefined;
    if (p.kind !== undefined && p.kind !== null) {
        if (p.kind !== "message" && p.kind !== "event") {
            const problem = Problems.create(
                "acp",
                "invalid-session-metadata",
                400,
                "_meta.plurnk.kind must be 'message' or 'event'.",
            );
            throw new RequestError(-32602, `${problem.detail} (invalid-session-metadata)`, { ...problem, problem });
        }
        kind = p.kind;
    }
    const rawEventSource = p.source !== undefined && p.source !== null ? p.source : undefined;
    return {
        ...(workspaceId !== undefined ? { workspaceId } : {}),
        ...(workspaceName !== undefined ? { workspaceName } : {}),
        ...(sessionName !== undefined ? { sessionName } : {}),
        ...(fromSession !== undefined ? { fromSession } : {}),
        ...(reason !== undefined ? { reason } : {}),
        ...(create !== undefined ? { create } : {}),
        ...(activate !== undefined ? { activate } : {}),
        ...(control !== undefined ? { control } : {}),
        ...(interactive !== undefined ? { interactive } : {}),
        ...(tools !== undefined ? { tools } : {}),
        ...(archived !== undefined ? { archived } : {}),
        ...(window !== undefined ? { window } : {}),
        ...(reasoning !== undefined ? { reasoning } : {}),
        ...(bodies !== undefined ? { bodies } : {}),
        ...(projection !== undefined ? { projection } : {}),
        ...(historyLoops !== undefined ? { historyLoops } : {}),
        ...(historyPageChars !== undefined ? { historyPageChars } : {}),
        ...(messageId !== undefined ? { messageId } : {}),
        ...(actor !== undefined ? { actor } : {}),
        ...(projectRoot !== undefined ? { projectRoot } : {}),
        ...(config !== undefined ? { config } : {}),
        ...(maxTurns !== undefined ? { maxTurns } : {}),
        ...(proposalPolicy !== undefined ? { proposalPolicy } : {}),
        ...(openPaths !== undefined ? { openPaths } : {}),
        ...(envelope !== undefined ? { envelope } : {}),
        ...(reply !== undefined ? { reply } : {}),
        ...(wake !== undefined ? { wake } : {}),
        ...(outputSchema !== undefined ? { outputSchema } : {}),
        ...(reference !== undefined ? { reference } : {}),
        ...(persona !== undefined ? { persona } : {}),
        ...(scopes !== undefined ? { scopes } : {}),
        ...(visibility !== undefined ? { visibility } : {}),
        ...(attenuate !== undefined ? { attenuate } : {}),
        ...(kind !== undefined ? { kind } : {}),
        ...(rawEventSource !== undefined ? { rawEventSource } : {}),
    };
};

export const resolveWorkspace = async (
    seam: ApplicationPort,
    cwd: string | undefined,
    workspaceIdHint: number | undefined,
    workspaceNameHint: string | undefined,
    createIfMissing: boolean,
    explicitProjectRoot?: string | null,
    config?: Readonly<Record<string, string>>,
): Promise<{
    readonly workspaceId: number;
    readonly workspaceName: string;
    readonly projectRoot: string | null;
    readonly projectLabel: string | null;
}> => {
    if (workspaceIdHint !== undefined) {
        const attached = await seam.attachWorkspace({ workspaceId: workspaceIdHint });
        return {
            workspaceId: attached.workspaceId,
            workspaceName: attached.workspaceName,
            projectRoot: attached.projectRoot ?? null,
            projectLabel: attached.projectLabel ?? null,
        };
    }

    const effectiveProjectRoot = explicitProjectRoot !== undefined
        ? (explicitProjectRoot === "" ? null : explicitProjectRoot)
        : typeof cwd === "string" && cwd.length > 0 && cwd !== "/"
          ? cwd
          : undefined;

    if (workspaceNameHint !== undefined && workspaceNameHint.length > 0) {
        try {
            const attached = await seam.attachWorkspace({ name: workspaceNameHint });
            return {
                workspaceId: attached.workspaceId,
                workspaceName: attached.workspaceName,
                projectRoot: attached.projectRoot ?? null,
                projectLabel: attached.projectLabel ?? null,
            };
        } catch (err) {
            const problem = extractProblemFromError(err);
            if (!createIfMissing || (problem !== null && problem.status !== 404)) {
                throw err;
            }
            const created = await seam.createWorkspace({
                name: workspaceNameHint,
                ...(effectiveProjectRoot !== undefined ? { projectRoot: effectiveProjectRoot } : {}),
                ...(config !== undefined ? { config } : {}),
            });
            return {
                workspaceId: created.workspaceId,
                workspaceName: created.workspaceName,
                projectRoot: created.projectRoot ?? null,
                projectLabel: created.projectLabel ?? null,
            };
        }
    }

    if (effectiveProjectRoot !== undefined && effectiveProjectRoot !== null) {
        try {
            const attached = await seam.attachWorkspace({ projectRoot: effectiveProjectRoot });
            return {
                workspaceId: attached.workspaceId,
                workspaceName: attached.workspaceName,
                projectRoot: attached.projectRoot ?? null,
                projectLabel: attached.projectLabel ?? null,
            };
        } catch (err) {
            const problem = extractProblemFromError(err);
            if (!createIfMissing || (problem !== null && problem.status !== 404)) {
                throw err;
            }
            const created = await seam.createWorkspace({
                projectRoot: effectiveProjectRoot,
                ...(config !== undefined ? { config } : {}),
            });
            return {
                workspaceId: created.workspaceId,
                workspaceName: created.workspaceName,
                projectRoot: created.projectRoot ?? null,
                projectLabel: created.projectLabel ?? null,
            };
        }
    }

    try {
        const attached = await seam.attachWorkspace({ name: "default" });
        return {
            workspaceId: attached.workspaceId,
            workspaceName: attached.workspaceName,
            projectRoot: attached.projectRoot ?? null,
            projectLabel: attached.projectLabel ?? null,
        };
    } catch (err) {
        const problem = extractProblemFromError(err);
        if (!createIfMissing || (problem !== null && problem.status !== 404)) {
            throw err;
        }
        const created = await seam.createWorkspace({
            name: "default",
            ...(config !== undefined ? { config } : {}),
        });
        return {
            workspaceId: created.workspaceId,
            workspaceName: created.workspaceName,
            projectRoot: created.projectRoot ?? null,
            projectLabel: created.projectLabel ?? null,
        };
    }
};

export const throwAcpInsufficientScope = (
    requiredScopes: readonly string[],
    detail?: string,
): never => {
    throw toRequestError({
        problem: createInsufficientScopeRefusal({
            domain: "acp",
            codePrefix: "acp",
            requiredScopes,
            ...(detail === undefined ? {} : { detail }),
        }).problem,
    });
};

export const evaluatePeerCapabilities = (
    seam: ApplicationPort,
    scopes: readonly string[] | undefined,
): PrincipalCapabilities => {
    const evaluated = evaluatePrincipalCapabilities(scopes, {
        scopesSupported: seam.credentials.face()?.scopesSupported,
    });
    if (!evaluated.ok) {
        return throwAcpInsufficientScope(evaluated.requiredScopes);
    }
    return evaluated.capabilities;
};

export const workspaceScopeTarget = (
    workspaceId: number,
    workspaceName?: string,
): WorkspaceScopeTarget =>
    workspaceName !== undefined && workspaceName.length > 0
        ? { id: workspaceId, name: workspaceName }
        : workspaceId;

const workspaceTargetSuffix = (wsTarget: WorkspaceScopeTarget): string =>
    typeof wsTarget === "number"
        ? String(wsTarget)
        : typeof wsTarget.id === "number"
          ? String(wsTarget.id)
          : (wsTarget.name ?? "");

export const canPeerDelegateInWorkspace = (
    seam: ApplicationPort,
    capabilities: PrincipalCapabilities,
    canDelegateActor: boolean,
    wsTarget?: WorkspaceScopeTarget,
): boolean => {
    if (seam.credentials?.face() === null && !capabilities.hasRecognizedCapability) return true;
    if (canDelegateActor) return true;
    if (!capabilities.hasRecognizedCapability) return false;
    if (capabilities.acp) return true;
    return wsTarget !== undefined && isWorkspaceFullAuthority(capabilities, wsTarget);
};

export interface ResolvedCallerIdentity {
    readonly principalId: string;
    readonly actorProfile?: ExteriorActorProfile;
    readonly isDelegatedExteriorActor: boolean;
    readonly claims?: VerifiedActorClaims;
}

export const resolveCallerIdentity = (
    seam: ApplicationPort,
    identity: {
        readonly subject?: string | null;
        readonly handle?: string;
        readonly name?: string;
        readonly picture?: string;
        readonly locale?: string;
        readonly zoneinfo?: string;
        readonly canDelegateActor?: boolean;
        readonly scopes?: readonly string[];
        readonly wsTarget?: WorkspaceScopeTarget;
    },
    explicitActor?: ExteriorActorInput,
): ResolvedCallerIdentity => {
    const authActive = seam.credentials?.face() !== null || identity.scopes !== undefined;
    const verifiedSubject = identity.subject ?? null;
    const verifiedHandle = identity.handle;
    const verifiedName = identity.name;
    const canDelegateActor = identity.canDelegateActor === true;
    const evaluatedIdentity = authActive
        ? evaluatePrincipalCapabilities(identity.scopes, {
              scopesSupported: seam.credentials?.face()?.scopesSupported,
          })
        : null;

    let principalId: string;
    let actorProfile: ExteriorActorProfile | undefined;
    let subjectMatches = false;

    if (explicitActor !== undefined) {
        const parsedActor = parseExteriorActor(explicitActor, "acp");
        if (parsedActor === null) {
            const formatted = formatExteriorActorInput(explicitActor);
            const problem = Problems.create(
                "acp",
                "actor-invalid",
                400,
                `Invalid exterior actor '${formatted}'.`,
            );
            throw new RequestError(-32602, problem.detail, { ...problem, problem });
        }
        subjectMatches = verifiedSubject !== null && actorsMatch(explicitActor, verifiedSubject);
        const canDelegate =
            !authActive ||
            canDelegateActor ||
            (evaluatedIdentity !== null &&
                evaluatedIdentity.ok &&
                canPeerDelegateInWorkspace(
                    seam,
                    evaluatedIdentity.capabilities,
                    canDelegateActor,
                    identity.wsTarget,
                ));
        const delegatedAllowed = canDelegate && !isDefaultExteriorActor(parsedActor.id);
        if (authActive && !subjectMatches && !delegatedAllowed) {
            const problem = Problems.create(
                "acp",
                "actor-not-authorized",
                403,
                `Actor '${parsedActor.id}' does not match authenticated subject '${verifiedSubject ?? ""}'.`,
            );
            throw new RequestError(-32000, problem.detail, { ...problem, problem });
        }
        principalId = parsedActor.id;
        if (!isDefaultExteriorActor(principalId)) {
            const explicitHandleProvided =
                typeof explicitActor === "object" &&
                explicitActor !== null &&
                explicitActor.handle !== undefined &&
                explicitActor.handle !== null;
            const explicitNameProvided =
                typeof explicitActor === "object" &&
                explicitActor !== null &&
                explicitActor.name !== undefined &&
                explicitActor.name !== null;
            const effectiveName = explicitNameProvided
                ? parsedActor.name
                : subjectMatches
                  ? verifiedName
                  : parsedActor.name;
            const effectiveHandle = explicitHandleProvided
                ? parsedActor.handle
                : subjectMatches && verifiedHandle !== undefined
                  ? verifiedHandle
                  : parsedActor.handle;
            actorProfile = {
                id: principalId,
                handle: effectiveHandle,
                ...(effectiveName !== undefined ? { name: effectiveName } : {}),
            };
        }
    } else if (verifiedSubject !== null && verifiedSubject.trim().length > 0) {
        const parsedSubject = parseExteriorActor(verifiedSubject, "acp");
        const fallbackSubject = verifiedSubject.replace(/^acp:\/\//u, "").trim();
        principalId = parsedSubject?.id ?? (fallbackSubject.length > 0 ? fallbackSubject : "operator");
        subjectMatches = true;
        if (!isDefaultExteriorActor(principalId)) {
            actorProfile = {
                id: principalId,
                handle: verifiedHandle ?? parsedSubject?.handle ?? sanitizeActorHandle(principalId) ?? "actor",
                ...(verifiedName !== undefined ? { name: verifiedName } : {}),
            };
        }
    } else {
        principalId = "operator";
    }

    if (authActive) {
        if (
            evaluatedIdentity !== null &&
            evaluatedIdentity.ok &&
            !evaluatedIdentity.capabilities.acp &&
            !evaluatedIdentity.capabilities.fullAuthority &&
            !hasAnySessionAccess(evaluatedIdentity.capabilities) &&
            hasAnyActorAccess(evaluatedIdentity.capabilities) &&
            (verifiedSubject === null || isDefaultExteriorActor(principalId))
        ) {
            const problem = Problems.create(
                "acp",
                "actor-not-authorized",
                403,
                "Actor participant tokens require a non-default verified subject.",
            );
            throw new RequestError(-32000, problem.detail, { ...problem, problem });
        }
    }

    const isDelegatedExteriorActor =
        explicitActor !== undefined && !subjectMatches && !isDefaultExteriorActor(principalId);
    const claims: VerifiedActorClaims | undefined = !isDefaultExteriorActor(principalId)
        ? {
              id: principalId,
              ...(actorProfile?.handle !== undefined ? { handle: actorProfile.handle } : {}),
              ...(actorProfile?.name !== undefined ? { name: actorProfile.name } : {}),
              ...(subjectMatches && identity.picture !== undefined ? { picture: identity.picture } : {}),
              ...(subjectMatches && identity.locale !== undefined ? { locale: identity.locale } : {}),
              ...(subjectMatches && identity.zoneinfo !== undefined ? { zoneinfo: identity.zoneinfo } : {}),
          }
        : undefined;

    return {
        principalId,
        ...(actorProfile !== undefined ? { actorProfile } : {}),
        isDelegatedExteriorActor,
        ...(claims !== undefined ? { claims } : {}),
    };
};

export const computeIsolatedActorId = (
    capabilities: PrincipalCapabilities,
    wsTarget: WorkspaceScopeTarget,
    visibility: SessionVisibility | undefined,
    principalId: string,
): string | undefined => {
    if (capabilities.acp || capabilities.fullAuthority || isWorkspaceFullAuthority(capabilities, wsTarget)) {
        return undefined;
    }
    const actorOnly = isWorkspaceActorOnlyPrincipal(capabilities, wsTarget);
    if (!actorOnly && (visibility ?? "workspace") !== "actor") {
        return undefined;
    }
    if (isDefaultExteriorActor(principalId)) {
        const problem = Problems.create(
            "acp",
            "actor-not-authorized",
            403,
            "Actor-isolated session access requires a non-default verified actor identity.",
        );
        throw new RequestError(-32000, problem.detail, { ...problem, problem });
    }
    return principalId;
};

export const assertPeerWorkspaceCeiling = (
    seam: ApplicationPort,
    scopes: readonly string[] | undefined,
    wsTarget: WorkspaceScopeTarget,
): { readonly capabilities: PrincipalCapabilities; readonly ceiling: SessionCapabilityScope } => {
    const suffix = workspaceTargetSuffix(wsTarget);
    const capabilities = evaluatePeerCapabilities(seam, scopes);
    const derived = deriveWorkspaceSessionCapabilityScope(capabilities, wsTarget);
    if (!derived.allowed) {
        return throwAcpInsufficientScope([`acp:${suffix}`, `session:${suffix}`]);
    }
    return { capabilities, ceiling: derived.scope };
};

export const assertPeerSessionCeiling = (
    seam: ApplicationPort,
    scopes: readonly string[] | undefined,
    wsTarget: WorkspaceScopeTarget,
    sessionScope: SessionCapabilityScope,
    sessionName?: string,
): { readonly capabilities: PrincipalCapabilities; readonly ceiling: SessionCapabilityScope } => {
    const suffix = workspaceTargetSuffix(wsTarget);
    const { capabilities, ceiling } = assertPeerWorkspaceCeiling(seam, scopes, wsTarget);
    if (!isSessionCapabilitySubset(sessionScope, ceiling)) {
        return throwAcpInsufficientScope(
            [`acp:${suffix}`],
            sessionName !== undefined
                ? `Session '${sessionName}' holds capabilities outside the bearer token's capability scope.`
                : "Target session holds capabilities outside the bearer token's capability scope.",
        );
    }
    return { capabilities, ceiling };
};

export const parseRequestedSessionScope = (
    requestedScopes: readonly string[] | undefined,
    ceiling: SessionCapabilityScope,
    workspaceId: number,
): SessionCapabilityScope => {
    if (requestedScopes === undefined) {
        return ceiling;
    }
    const normalized = normalizeSessionCapabilityScope(requestedScopes);
    if (!normalized.ok) {
        const problem = Problems.create(
            "acp",
            "capability-scope-invalid",
            400,
            `Invalid _meta.plurnk.scopes: ${normalized.malformedScopes.join(", ")}.`,
            {
                malformedScopes: [...normalized.malformedScopes],
                retryable: false,
            },
        );
        throw new RequestError(-32602, `${problem.detail} (capability-scope-invalid)`, {
            ...problem,
            problem,
        });
    }
    if (!isSessionCapabilitySubset(normalized.scope, ceiling)) {
        return throwAcpInsufficientScope(
            [`acp:${workspaceId}`],
            "Requested _meta.plurnk.scopes exceed the bearer token's capability scope.",
        );
    }
    return intersectSessionCapabilityScopes(ceiling, normalized.scope);
};

export const assertPeerWorkspaceFullAuthority = (
    seam: ApplicationPort,
    scopes: readonly string[] | undefined,
    wsTarget: WorkspaceScopeTarget,
): void => {
    const suffix = workspaceTargetSuffix(wsTarget);
    const capabilities = evaluatePeerCapabilities(seam, scopes);
    if (!isWorkspaceFullAuthority(capabilities, wsTarget)) {
        throwAcpInsufficientScope([`acp:${suffix}`]);
    }
};

export const throwSessionNotFound = (sessionId: string): never => {
    const problem = Problems.create("acp", "session-not-found", 404, `Session '${sessionId}' does not exist.`);
    throw new RequestError(
        -32002,
        `Session '${sessionId}' does not exist. (session-not-found)`,
        { sessionId, ...problem, problem },
    );
};

export const lookupSessionTarget = async (
    seam: ApplicationPort,
    rawSessionId: string,
    cwd?: string,
    meta?: unknown,
    activeScopes?: readonly string[],
    options?: { readonly allowActorParticipant?: boolean },
): Promise<{
    readonly workspaceId: number;
    readonly workspaceName: string;
    readonly projectRoot: string | null;
    readonly projectLabel: string | null;
    readonly session: ApplicationSessionProjection;
    readonly canonicalSessionId: string;
}> => {
    const plurnkMeta = extractPlurnkMeta(meta);
    let workspaceId: number;
    let workspaceName: string;
    let projectRoot: string | null = null;
    let projectLabel: string | null = null;
    let requestedSessionName: string;

    if (rawSessionId.includes("#")) {
        const parsed = parseSessionId(rawSessionId);
        if (parsed === null) {
            throw new RequestError(
                -32602,
                `Invalid session address '${rawSessionId}'. (session-address-invalid)`,
                Problems.create("acp", "session-address-invalid", 400, `Invalid session address '${rawSessionId}'.`),
            );
        }
        try {
            const attached = await seam.attachWorkspace(
                parsed.workspaceId !== undefined
                    ? { workspaceId: parsed.workspaceId }
                    : { name: parsed.workspaceName! },
            );
            workspaceId = attached.workspaceId;
            workspaceName = attached.workspaceName;
            projectRoot = attached.projectRoot ?? null;
            projectLabel = attached.projectLabel ?? null;
        } catch (err) {
            const problem = extractProblemFromError(err);
            if (problem !== null && problem.status === 404) {
                return throwSessionNotFound(rawSessionId);
            }
            throw err;
        }
        requestedSessionName = parsed.sessionName;
    } else if (rawSessionId.length > 0) {
        const ref = await seam.readSessionReference({ namespace: "acp", reference: rawSessionId });
        if (ref !== null) {
            let attached: Awaited<ReturnType<ApplicationPort["attachWorkspace"]>>;
            try {
                attached = await seam.attachWorkspace({ workspaceId: ref.workspaceId });
            } catch (err) {
                const problem = extractProblemFromError(err);
                if (problem !== null && problem.status === 404) {
                    return throwSessionNotFound(rawSessionId);
                }
                throw err;
            }
            const session = await seam.readSession({
                workspaceId: ref.workspaceId,
                identity: { id: ref.sessionId },
            });
            if (session === null) {
                return throwSessionNotFound(rawSessionId);
            }
            if (activeScopes !== undefined) {
                const wsTarget = workspaceScopeTarget(attached.workspaceId, attached.workspaceName);
                const caps = evaluatePeerCapabilities(seam, activeScopes);
                if (!(options?.allowActorParticipant === true && isWorkspaceActorOnlyPrincipal(caps, wsTarget))) {
                    assertPeerSessionCeiling(
                        seam,
                        activeScopes,
                        wsTarget,
                        session.capabilityScope ?? null,
                        session.name,
                    );
                }
            }
            return {
                workspaceId: attached.workspaceId,
                workspaceName: attached.workspaceName,
                projectRoot: attached.projectRoot ?? null,
                projectLabel: attached.projectLabel ?? null,
                session,
                canonicalSessionId: formatSessionId(attached.workspaceId, session.name),
            };
        }
        try {
            const resolved = await resolveWorkspace(
                seam,
                cwd,
                plurnkMeta.workspaceId,
                plurnkMeta.workspaceName,
                false,
                plurnkMeta.projectRoot,
                plurnkMeta.config,
            );
            workspaceId = resolved.workspaceId;
            workspaceName = resolved.workspaceName;
            projectRoot = resolved.projectRoot;
            projectLabel = resolved.projectLabel;
        } catch (err) {
            const problem = extractProblemFromError(err);
            if (problem !== null && problem.status === 404) {
                return throwSessionNotFound(rawSessionId);
            }
            throw err;
        }
        requestedSessionName = rawSessionId;
    } else {
        return throwSessionNotFound(rawSessionId);
    }

    const session = await seam.readSession({ workspaceId, identity: { name: requestedSessionName } });
    if (session === null) {
        return throwSessionNotFound(rawSessionId);
    }
    if (activeScopes !== undefined) {
        const wsTarget = workspaceScopeTarget(workspaceId, workspaceName);
        const caps = evaluatePeerCapabilities(seam, activeScopes);
        if (!(options?.allowActorParticipant === true && isWorkspaceActorOnlyPrincipal(caps, wsTarget))) {
            assertPeerSessionCeiling(
                seam,
                activeScopes,
                wsTarget,
                session.capabilityScope ?? null,
                session.name,
            );
        }
    }
    return {
        workspaceId,
        workspaceName,
        projectRoot,
        projectLabel,
        session,
        canonicalSessionId: formatSessionId(workspaceId, session.name),
    };
};

export interface AcpOwnerPosture {
    readonly address: string;
    readonly interactive: boolean;
    readonly tools: readonly string[];
}

const ACP_INTERACTIVE_OWNER_TOOLS = ["request_approval", "question", "mcp_input_required"] as const;

export const isAcpOwnerAddress = (address: string): boolean =>
    address === OWNER_ADDRESS ||
    address.startsWith(`${OWNER_ADDRESS}/`) ||
    address.startsWith(`${OWNER_ADDRESS}?`);

const formatAcpOwnerAddress = (interactive: boolean, tools: readonly string[]): string => {
    const uniqueSorted = [...new Set(tools)].toSorted();
    if (
        interactive &&
        uniqueSorted.length === ACP_INTERACTIVE_OWNER_TOOLS.length &&
        ACP_INTERACTIVE_OWNER_TOOLS.every((tool) => uniqueSorted.includes(tool))
    ) {
        return OWNER_ADDRESS;
    }
    const base = interactive ? OWNER_ADDRESS : `${OWNER_ADDRESS}/noninteractive`;
    if (uniqueSorted.length === 0) {
        return base;
    }
    return `${base}?tools=${uniqueSorted.map((t) => encodeURIComponent(t)).join(",")}`;
};

export const resolveAcpOwnerPosture = (
    plurnkMeta: { readonly interactive?: boolean; readonly tools?: readonly string[] },
    fallback?: { readonly interactive: boolean; readonly tools: readonly string[] },
): AcpOwnerPosture => {
    const interactive = plurnkMeta.interactive ?? fallback?.interactive ?? true;
    const clientTools =
        plurnkMeta.tools ??
        (plurnkMeta.interactive === undefined && fallback !== undefined
            ? fallback.tools
            : interactive
              ? ["question", "mcp_input_required"]
              : []);
    const tools = interactive
        ? ["request_approval", ...new Set(clientTools.filter((t) => t !== "request_approval"))]
        : [...new Set(clientTools)];
    return {
        address: formatAcpOwnerAddress(interactive, tools),
        interactive,
        tools,
    };
};

export const computeEffectiveSessionOwnerPosture = (
    peerPosture: AcpOwnerPosture,
    peer: AcpPeer,
    workspaceId: number,
    sessionId: number | undefined,
    peers?: Iterable<AcpPeer>,
): AcpOwnerPosture => {
    if (sessionId === undefined || peers === undefined) {
        return peerPosture;
    }
    let interactive = peerPosture.interactive;
    const toolSet = new Set<string>(peerPosture.tools);
    for (const other of peers) {
        if (other === peer || other.client === null) continue;
        for (const bound of other.sessions.values()) {
            if (
                bound.workspaceId === workspaceId &&
                bound.sessionId === sessionId &&
                bound.control === true &&
                bound.isolatedActorId === undefined
            ) {
                if (bound.ownerInteractive === true) {
                    interactive = true;
                }
                for (const tool of bound.ownerTools ?? []) {
                    toolSet.add(tool);
                }
            }
        }
    }
    const tools = interactive
        ? ["request_approval", ...[...toolSet].filter((t) => t !== "request_approval")]
        : [...toolSet];
    return {
        address: formatAcpOwnerAddress(interactive, tools),
        interactive,
        tools,
    };
};

export const resolveCurrentAcpOwnerAddress = async (
    seam: ApplicationPort,
    workspaceId: number,
    sessionId: number,
    fallbackAddress?: string,
): Promise<string> => {
    const current = await seam.readSession({ workspaceId, identity: { id: sessionId } }).catch(() => null);
    if (current !== null && typeof current.owner === "string" && isAcpOwnerAddress(current.owner)) {
        return current.owner;
    }
    if (typeof fallbackAddress === "string" && isAcpOwnerAddress(fallbackAddress)) {
        return fallbackAddress;
    }
    return OWNER_ADDRESS;
};

export const resolveSessionBinding = async (
    seam: ApplicationPort,
    origin: string,
    peer: AcpPeer,
    rawSessionId: string | undefined,
    cwd: string | undefined,
    createIfMissing: boolean,
    meta?: unknown,
    historyPageChars?: number,
    activeScopes?: readonly string[],
    bindingOptions?: {
        readonly actorDirectory?: ActorDirectory;
        readonly peers?: Iterable<AcpPeer>;
        readonly requestIdentity?: {
            readonly subject?: string | null;
            readonly handle?: string;
            readonly name?: string;
            readonly picture?: string;
            readonly locale?: string;
            readonly zoneinfo?: string;
            readonly canDelegateActor?: boolean;
        };
    },
): Promise<BoundSession> => {
    const plurnkMeta = extractPlurnkMeta(meta);
    const allowCreate = plurnkMeta.create ?? createIfMissing;
    const effectiveScopes = activeScopes ?? peer.scopes;
    const peerCapabilities = evaluatePeerCapabilities(seam, effectiveScopes);
    const hasGlobalCreate = peerCapabilities.acp || peerCapabilities.fullAuthority;
    const allowCreateWorkspace = allowCreate && hasGlobalCreate;
    const resolveScopedWorkspace = async (): Promise<{
        readonly workspaceId: number;
        readonly workspaceName: string;
        readonly projectRoot: string | null;
        readonly projectLabel: string | null;
    }> => {
        try {
            return await resolveWorkspace(
                seam,
                cwd,
                plurnkMeta.workspaceId,
                plurnkMeta.workspaceName,
                allowCreateWorkspace,
                plurnkMeta.projectRoot,
                plurnkMeta.config,
            );
        } catch (err) {
            const problem = extractProblemFromError(err);
            if (problem !== null && problem.status === 404 && !hasGlobalCreate) {
                if (
                    cwd === undefined &&
                    plurnkMeta.workspaceId === undefined &&
                    plurnkMeta.workspaceName === undefined &&
                    plurnkMeta.projectRoot === undefined
                ) {
                    const granted = await seam.listWorkspaces({ archived: false, scopes: effectiveScopes });
                    const matching = granted.find((ws) => {
                        const target = workspaceScopeTarget(ws.id, ws.name);
                        return allowCreate
                            ? deriveWorkspaceSessionCapabilityScope(peerCapabilities, target).allowed
                            : hasWorkspaceParticipantAccess(peerCapabilities, target);
                    });
                    if (matching !== undefined) {
                        return {
                            workspaceId: matching.id,
                            workspaceName: matching.name,
                            projectRoot: matching.projectRoot ?? null,
                            projectLabel: matching.projectLabel ?? null,
                        };
                    }
                }
                if (allowCreate) {
                    return throwAcpInsufficientScope(["acp"]);
                }
            }
            throw err;
        }
    };

    let workspaceId: number;
    let workspaceName: string;
    let projectRoot: string | null = null;
    let projectLabel: string | null = null;
    let requestedSessionName: string | undefined;

    if (rawSessionId !== undefined && rawSessionId.includes("#")) {
        const parsed = parseSessionId(rawSessionId);
        if (parsed === null) {
            throw new RequestError(
                -32602,
                `Invalid session address '${rawSessionId}'. (session-address-invalid)`,
                Problems.create("acp", "session-address-invalid", 400, `Invalid session address '${rawSessionId}'.`),
            );
        }
        try {
            const attached = await seam.attachWorkspace(
                parsed.workspaceId !== undefined
                    ? { workspaceId: parsed.workspaceId }
                    : { name: parsed.workspaceName! },
            );
            workspaceId = attached.workspaceId;
            workspaceName = attached.workspaceName;
            projectRoot = attached.projectRoot ?? null;
            projectLabel = attached.projectLabel ?? null;
        } catch (err) {
            const problem = extractProblemFromError(err);
            if (problem !== null && problem.status === 404) {
                return throwSessionNotFound(rawSessionId);
            }
            throw err;
        }
        requestedSessionName = parsed.sessionName;
    } else if (rawSessionId !== undefined && rawSessionId.length > 0) {
        const lookupNamespace = plurnkMeta.reference?.namespace ?? "acp";
        const ref = await seam.readSessionReference({ namespace: lookupNamespace, reference: rawSessionId });
        if (ref !== null) {
            const attached = await seam.attachWorkspace({ workspaceId: ref.workspaceId });
            const session = await seam.readSession({
                workspaceId: ref.workspaceId,
                identity: { id: ref.sessionId },
            });
            if (session === null) {
                return throwSessionNotFound(rawSessionId);
            }
            workspaceId = attached.workspaceId;
            workspaceName = attached.workspaceName;
            projectRoot = attached.projectRoot ?? null;
            projectLabel = attached.projectLabel ?? null;
            requestedSessionName = session.name;
        } else {
            try {
                const resolved = await resolveScopedWorkspace();
                workspaceId = resolved.workspaceId;
                workspaceName = resolved.workspaceName;
                projectRoot = resolved.projectRoot;
                projectLabel = resolved.projectLabel;
            } catch (err) {
                const problem = extractProblemFromError(err);
                if (!allowCreate && problem !== null && problem.status === 404) {
                    return throwSessionNotFound(rawSessionId);
                }
                throw err;
            }
            requestedSessionName = rawSessionId;
        }
    } else if (plurnkMeta.reference !== undefined) {
        const existingRef = await seam.readSessionReference(plurnkMeta.reference);
        const hasExplicitWorkspaceConflict =
            existingRef !== null &&
            plurnkMeta.workspaceId !== undefined &&
            plurnkMeta.workspaceId !== existingRef.workspaceId;
        if (existingRef !== null && !hasExplicitWorkspaceConflict) {
            const attached = await seam.attachWorkspace({ workspaceId: existingRef.workspaceId });
            const existingSession = await seam.readSession({
                workspaceId: existingRef.workspaceId,
                identity: { id: existingRef.sessionId },
            });
            if (existingSession === null) {
                return throwSessionNotFound(plurnkMeta.reference.reference);
            }
            if (plurnkMeta.sessionName !== undefined && plurnkMeta.sessionName !== existingSession.name) {
                workspaceId = attached.workspaceId;
                workspaceName = attached.workspaceName;
                projectRoot = attached.projectRoot ?? null;
                projectLabel = attached.projectLabel ?? null;
                requestedSessionName = plurnkMeta.sessionName;
            } else {
                workspaceId = attached.workspaceId;
                workspaceName = attached.workspaceName;
                projectRoot = attached.projectRoot ?? null;
                projectLabel = attached.projectLabel ?? null;
                requestedSessionName = existingSession.name;
            }
        } else {
            const resolved = await resolveScopedWorkspace();
            workspaceId = resolved.workspaceId;
            workspaceName = resolved.workspaceName;
            projectRoot = resolved.projectRoot;
            projectLabel = resolved.projectLabel;
            requestedSessionName = plurnkMeta.sessionName;
        }
    } else {
        const resolved = await resolveScopedWorkspace();
        workspaceId = resolved.workspaceId;
        workspaceName = resolved.workspaceName;
        projectRoot = resolved.projectRoot;
        projectLabel = resolved.projectLabel;
        requestedSessionName = plurnkMeta.sessionName;
    }

    const wsTarget = workspaceScopeTarget(workspaceId, workspaceName);
    const actorOnly = isWorkspaceActorOnlyPrincipal(peerCapabilities, wsTarget);
    const callerIdentity = resolveCallerIdentity(
        seam,
        {
            subject:
                bindingOptions?.requestIdentity?.subject !== undefined
                    ? bindingOptions.requestIdentity.subject
                    : peer.subject,
            handle: bindingOptions?.requestIdentity?.handle ?? peer.handle,
            name: bindingOptions?.requestIdentity?.name ?? peer.name,
            picture: bindingOptions?.requestIdentity?.picture ?? peer.picture,
            locale: bindingOptions?.requestIdentity?.locale ?? peer.locale,
            zoneinfo: bindingOptions?.requestIdentity?.zoneinfo ?? peer.zoneinfo,
            canDelegateActor:
                bindingOptions?.requestIdentity?.canDelegateActor ?? peer.canDelegateActor,
            scopes: effectiveScopes,
            wsTarget,
        },
        plurnkMeta.actor,
    );

    if (bindingOptions?.actorDirectory !== undefined) {
        await bindingOptions.actorDirectory.assertActorRosterAdmitted({
            workspaceId,
            actorId: callerIdentity.principalId,
            isFullWorkspaceAuthority: isWorkspaceFullAuthority(peerCapabilities, wsTarget),
            isDelegatedExteriorActor: callerIdentity.isDelegatedExteriorActor,
        });
    }

    let peerControl = false;
    let peerOwnerPosture: AcpOwnerPosture | undefined;
    let session: ApplicationSessionProjection | null;
    if (actorOnly) {
        if (allowCreate || plurnkMeta.create === true) {
            return throwAcpInsufficientScope(
                [`acp:${workspaceId}`, `session:${workspaceId}`],
                "Actor participant tokens cannot create sessions.",
            );
        }
        if (
            plurnkMeta.scopes !== undefined ||
            plurnkMeta.attenuate === true ||
            plurnkMeta.persona !== undefined ||
            plurnkMeta.visibility !== undefined
        ) {
            return throwAcpInsufficientScope(
                [`acp:${workspaceId}`, `session:${workspaceId}`],
                "Actor participant tokens cannot modify session capability scopes, persona, or visibility.",
            );
        }
        session =
            requestedSessionName !== undefined
                ? await seam.readSession({ workspaceId, identity: { name: requestedSessionName } })
                : null;
        if (session === null) {
            const label = rawSessionId ?? requestedSessionName ?? "unknown";
            return throwSessionNotFound(label);
        }
        if (bindingOptions?.actorDirectory !== undefined && callerIdentity.claims !== undefined) {
            await bindingOptions.actorDirectory.autoUpsertActorClaims(workspaceId, callerIdentity.claims);
        }
    } else {
        const derived = deriveWorkspaceSessionCapabilityScope(peerCapabilities, wsTarget);
        if (!derived.allowed) {
            return throwAcpInsufficientScope([`acp:${workspaceId}`, `session:${workspaceId}`]);
        }
        const requestedScope = parseRequestedSessionScope(plurnkMeta.scopes, derived.scope, workspaceId);

        const takeControl = plurnkMeta.control !== false;
        session =
            requestedSessionName !== undefined
                ? await seam.readSession({ workspaceId, identity: { name: requestedSessionName } })
                : null;

        const existingPeerSession =
            session !== null
                ? [...peer.sessions.values()].find(
                      (s) => s.workspaceId === workspaceId && s.sessionId === session!.id,
                  )
                : undefined;
        const priorFallback =
            existingPeerSession?.control === true &&
            existingPeerSession.ownerInteractive !== undefined &&
            existingPeerSession.ownerTools !== undefined
                ? {
                      interactive: existingPeerSession.ownerInteractive,
                      tools: existingPeerSession.ownerTools,
                  }
                : undefined;
        const peerPosture = resolveAcpOwnerPosture(plurnkMeta, priorFallback);
        const effectivePosture = computeEffectiveSessionOwnerPosture(
            peerPosture,
            peer,
            workspaceId,
            session?.id,
            bindingOptions?.peers,
        );
        if (takeControl) {
            peerControl = true;
            peerOwnerPosture = peerPosture;
            if (plurnkMeta.activate === true) {
                await seam.activateWorkspace({ workspaceId });
            }
            await seam.registerSessionOwner(workspaceId, {
                address: effectivePosture.address,
                tools: [...effectivePosture.tools],
                interactive: effectivePosture.interactive,
            });
        }

        if (session === null) {
            if (!allowCreate) {
                const label = rawSessionId ?? requestedSessionName ?? "unknown";
                return throwSessionNotFound(label);
            }
            const created = await seam.createSession({
                workspaceId,
                ...(requestedSessionName !== undefined ? { name: requestedSessionName } : {}),
                ...(takeControl ? { owner: effectivePosture.address } : {}),
                ...(plurnkMeta.persona !== undefined ? { persona: plurnkMeta.persona } : {}),
                ...(requestedScope !== null ? { capabilityScope: requestedScope } : {}),
                ...(plurnkMeta.visibility !== undefined ? { visibility: plurnkMeta.visibility } : {}),
            });
            session = await seam.readSession({
                workspaceId,
                identity: { id: created.sessionId },
            });
            if (session === null) throw new Error(`Failed to read newly created session ${created.sessionId}`);
        } else {
            let existingScope = session.capabilityScope ?? null;
            if (!isSessionCapabilitySubset(existingScope, derived.scope)) {
                return throwAcpInsufficientScope(
                    [`acp:${workspaceId}`],
                    `Session '${session.name}' holds capabilities outside the bearer token's capability scope.`,
                );
            }
            const syncBoundPeerSession = (updated: ApplicationSessionProjection): void => {
                for (const p of bindingOptions?.peers ?? [peer]) {
                    for (const s of p.sessions.values()) {
                        if (s.workspaceId === workspaceId && s.sessionId === updated.id) {
                            s.persona = updated.persona ?? null;
                            s.capabilityScope = updated.capabilityScope ?? null;
                            if (updated.visibility !== undefined) {
                                s.visibility = updated.visibility;
                            }
                        }
                    }
                }
            };
            const applyPersonaAndRefresh = async (
                targetPersona: string | null,
                options?: { readonly ignoreNotFound?: boolean },
            ): Promise<void> => {
                if (typeof seam.setSessionPersona !== "function") return;
                try {
                    await seam.setSessionPersona({
                        workspaceId,
                        sessionId: session!.id,
                        persona: targetPersona,
                    });
                } catch (err) {
                    const problem = extractProblemFromError(err);
                    if (options?.ignoreNotFound === true && problem !== null && problem.status === 404) {
                        return;
                    }
                    throw err;
                }
                const refreshed = await seam.readSession({
                    workspaceId,
                    identity: { id: session!.id },
                });
                if (refreshed !== null) {
                    session = refreshed;
                } else {
                    session = { ...session!, persona: targetPersona };
                }
                existingScope = session.capabilityScope ?? null;
                syncBoundPeerSession(session);
            };

            const currentPersona = session.persona ?? null;
            const reclampExistingPersona =
                currentPersona !== null &&
                (plurnkMeta.persona === currentPersona || (plurnkMeta.persona === undefined && takeControl));
            if (reclampExistingPersona) {
                await applyPersonaAndRefresh(currentPersona, {
                    ignoreNotFound: plurnkMeta.persona === undefined,
                });
            }

            if (plurnkMeta.attenuate === true && plurnkMeta.scopes !== undefined) {
                const targetScope = intersectSessionCapabilityScopes(existingScope, requestedScope);
                if (!isSessionCapabilitySubset(existingScope, targetScope)) {
                    if (typeof seam.attenuateSessionCapabilityScope === "function") {
                        const attenuated = await seam.attenuateSessionCapabilityScope({
                            workspaceId,
                            sessionId: session.id,
                            capabilityScope: targetScope,
                        });
                        session = { ...session, capabilityScope: attenuated.capabilityScope };
                        existingScope = session.capabilityScope ?? null;
                        syncBoundPeerSession(session);
                    } else {
                        session = { ...session, capabilityScope: targetScope };
                        existingScope = targetScope;
                    }
                }
            } else if (
                plurnkMeta.scopes !== undefined &&
                !isSessionCapabilitySubset(existingScope, requestedScope)
            ) {
                return throwAcpInsufficientScope(
                    [`acp:${workspaceId}`],
                    `Session '${session.name}' holds capabilities outside the requested _meta.plurnk.scopes.`,
                );
            }
            if (
                plurnkMeta.persona !== undefined &&
                plurnkMeta.persona !== (session.persona ?? null)
            ) {
                await applyPersonaAndRefresh(plurnkMeta.persona);
            }
            if (
                plurnkMeta.visibility !== undefined &&
                plurnkMeta.visibility !== session.visibility &&
                typeof seam.setSessionVisibility === "function"
            ) {
                const updatedVis = await seam.setSessionVisibility({
                    workspaceId,
                    sessionId: session.id,
                    visibility: plurnkMeta.visibility,
                });
                session = { ...session, visibility: updatedVis.visibility };
                for (const p of bindingOptions?.peers ?? [peer]) {
                    for (const s of p.sessions.values()) {
                        if (s.workspaceId === workspaceId && s.sessionId === session.id) {
                            s.visibility = updatedVis.visibility;
                        }
                    }
                }
            }
            if (takeControl) {
                if (session.archivedAt !== null) {
                    await seam.setSessionArchived({
                        workspaceId,
                        sessionId: session.id,
                        archived: false,
                    });
                }
                await seam.claimSessionOwner({
                    workspaceId,
                    sessionId: session.id,
                    owner: effectivePosture.address,
                });
            }
        }

        if (plurnkMeta.reference !== undefined && typeof seam.bindSessionReference === "function") {
            await seam.bindSessionReference({
                workspaceId,
                sessionId: session.id,
                namespace: plurnkMeta.reference.namespace,
                reference: plurnkMeta.reference.reference,
            });
        }
        if (bindingOptions?.actorDirectory !== undefined && callerIdentity.claims !== undefined) {
            await bindingOptions.actorDirectory.autoUpsertActorClaims(workspaceId, callerIdentity.claims);
        }
    }

    const visibility: SessionVisibility =
        session.visibility ??
        (typeof seam.readSessionVisibility === "function"
            ? (await seam.readSessionVisibility({ workspaceId, sessionId: session.id }).catch(() => null))?.visibility
            : undefined) ??
        "workspace";
    const isolatedActorId = computeIsolatedActorId(
        peerCapabilities,
        wsTarget,
        visibility,
        callerIdentity.principalId,
    );

    const canonicalSessionId = formatSessionId(workspaceId, session.name);
    const acpSessionId = rawSessionId !== undefined && rawSessionId.length > 0 ? rawSessionId : canonicalSessionId;
    const existingBound = peer.sessions.get(acpSessionId) ?? peer.sessions.get(canonicalSessionId);
    const translator =
        existingBound !== undefined &&
        existingBound.workspaceId === workspaceId &&
        existingBound.sessionId === session.id &&
        existingBound.acpSessionId === acpSessionId
            ? existingBound.translator
            : new SessionTranslator({
                  acpSessionId,
                  workspaceId,
                  sessionId: session.id,
                  sessionName: session.name,
                  origin,
                  supportsRewind: peer.supportsRewind === true,
                  ...(plurnkMeta.reasoning !== undefined ? { reasoningMode: plurnkMeta.reasoning } : {}),
                  ...(plurnkMeta.bodies !== undefined ? { bodiesMode: plurnkMeta.bodies } : {}),
                  ...(historyPageChars !== undefined ? { historyPageChars } : {}),
              });
    translator.configureModes({
        supportsRewind: peer.supportsRewind === true,
        ...(plurnkMeta.reasoning !== undefined ? { reasoning: plurnkMeta.reasoning } : {}),
        ...(plurnkMeta.bodies !== undefined ? { bodies: plurnkMeta.bodies } : {}),
    });

    const bound: BoundSession = {
        acpSessionId,
        workspaceId,
        workspaceName,
        projectRoot,
        projectLabel,
        sessionId: session.id,
        sessionName: session.name,
        persona: session.persona ?? null,
        capabilityScope: session.capabilityScope ?? null,
        visibility,
        control: peerControl,
        ...(peerOwnerPosture !== undefined
            ? {
                  ownerInteractive: peerOwnerPosture.interactive,
                  ownerTools: peerOwnerPosture.tools,
              }
            : {}),
        ...(isolatedActorId !== undefined ? { isolatedActorId } : {}),
        ...(existingBound?.deliveredMessageIds !== undefined
            ? { deliveredMessageIds: existingBound.deliveredMessageIds }
            : {}),
        translator,
        background: isolatedActorId !== undefined ? [] : (existingBound?.background ?? []),
        foregroundState: existingBound?.foregroundState ?? "idle",
    };
    peer.sessions.set(acpSessionId, bound);
    if (canonicalSessionId !== acpSessionId) {
        peer.sessions.set(canonicalSessionId, bound);
    }
    return bound;
};
