// {§acp-daemon-client} {§acp-session-owner} {§acp-action-binding} Session metadata, IDs, single-port security, and auth status.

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
    isRecord,
    isSafeInteger,
    isSessionVisibility,
    type AdmittedBearerIdentity,
    type ApplicationSessionProjection,
    type ClientInteractionProjection,
    type ExteriorActorInput,
    type ExteriorActorObject,
    type JsonSchema,
    type ProblemDetails,
    type ProposalProjection,
    type SessionCapabilityScope,
    type SessionVisibility,
} from "@plurnk/plurnk-contracts";
import type { ApplicationPort } from "@plurnk/plurnk-contracts/port";
import type { AcpDescendantState } from "../client.ts";
import type SessionTranslator from "../SessionTranslator.ts";
import { terminalIdForEntry } from "../SessionTranslator.ts";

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
    isolatedActorId?: string;
    deliveredMessageIds?: Set<string>;
    readonly translator: SessionTranslator;
    background: BackgroundWork[];
    foregroundState: "idle" | "running" | "requires_action";
    heldUpdates?: SessionUpdate[];
}

export interface AcpPeer extends Partial<AdmittedBearerIdentity> {
    readonly controllerId: string;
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
        const slug = problem.type;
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
