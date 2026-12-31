// {§acp-daemon-client} {§acp-actor-session} {§acp-actor-isolation}
// Runtime-neutral multiplexed actor-thread controller for browser SPAs, BFFs, and messaging bridges.
import {
    ContentBlock,
    SessionUpdate,
    type ContentBlock as AcpContentBlock,
    type PromptRequest,
    type PromptResponse,
    type UpdateSessionNotification,
} from "@agentclientprotocol/sdk/experimental/v2/unstable";
import {
    Problems,
    actorsMatch,
    extractExteriorActorId,
    isRecord,
    parseExteriorActor,
    type ExteriorActorInput,
    type ExteriorActorProfile,
    type ProblemDetails,
    type ServiceHibernatingNotification,
} from "@plurnk/plurnk-contracts";
import type {
    EnsureSessionOptions,
    PlurnkAcpClient,
    ReadMessagesOptions,
    ReadMessagesResult,
} from "./PlurnkAcpClient.ts";
import type { ElicitationGateController } from "./client-gates.ts";

export interface ActorMessageAttachment {
    readonly uri: string;
    readonly url: string;
    readonly name?: string;
    readonly mimeType?: string;
}

export interface ActorThreadMessage {
    readonly messageId: string;
    readonly role: "user" | "agent";
    readonly text: string;
    readonly contentBlocks: readonly AcpContentBlock[];
    readonly attachments: readonly ActorMessageAttachment[];
    readonly coordinate?: string;
    readonly op?: string;
    readonly status?: number;
    readonly loopId?: number;
    readonly loopSeq?: number;
    readonly source?: string;
    readonly actor?: string;
    readonly actorProfile?: ExteriorActorProfile;
    readonly actorProfiles?: readonly ExteriorActorProfile[];
    readonly inReplyTo?: string;
    readonly repliedToMessageIds?: readonly string[];
    readonly data?: unknown;
}

export interface ActorHistoryPageOptions {
    readonly before?: number;
    readonly after?: number;
    readonly afterCursor?: string;
    readonly loop?: number;
    readonly limit?: number;
    readonly signal?: AbortSignal;
}

export interface ActorHistoryPage {
    readonly sessionId: string;
    readonly actor: ExteriorActorProfile;
    readonly messages: readonly ActorThreadMessage[];
    readonly updates: readonly UpdateSessionNotification["update"][];
    readonly history: ReadMessagesResult["history"];
    readonly older?: ActorHistoryPageOptions;
    readonly newer?: ActorHistoryPageOptions;
    readonly olderUrl?: string;
    readonly newerUrl?: string;
}

export type ActorStopReason =
    | "end_turn"
    | "max_tokens"
    | "max_turn_requests"
    | "refusal"
    | "cancelled"
    | "error";

export type ActorLifecycleState =
    | "idle"
    | "running"
    | "requires_action"
    | "hibernating"
    | "disconnected";

export interface ActorThreadState {
    readonly state: ActorLifecycleState;
    readonly phase: ActorLifecycleState;
    readonly thinking: boolean;
    readonly pendingSends: number;
    readonly stopReason?: ActorStopReason | null;
    readonly hibernating?: ServiceHibernatingNotification | null;
    readonly problem?: ProblemDetails | null;
    readonly lastError?: string | null;
}

export interface ActorSubscriptionHandlers {
    readonly onMessage?: (message: ActorThreadMessage) => void | Promise<void>;
    readonly onChunk?: (update: UpdateSessionNotification["update"]) => void | Promise<void>;
    readonly onState?: (state: ActorThreadState) => void | Promise<void>;
    readonly onElicitation?: (gate: ElicitationGateController) => void | Promise<void>;
}

export interface ActorSendOptions {
    readonly messageId?: string;
    readonly idempotencyKey?: string;
    readonly dedupeWindowMs?: number;
    readonly kind?: "message" | "event";
    readonly source?: string;
    readonly outputSchema?: Readonly<Record<string, unknown>>;
    readonly reply?: boolean;
    readonly wake?: boolean;
    readonly waitForReply?: boolean;
    readonly delegateActor?: boolean;
    readonly signal?: AbortSignal;
}

export interface ActorSendEventOptions extends Omit<ActorSendOptions, "kind"> {
    readonly source: string;
}

export interface ActorSendResult {
    readonly sessionId: string;
    readonly actor: ExteriorActorProfile;
    readonly messageId: string;
    readonly loopId: number | null;
    readonly resource?: string;
    readonly stopReason: ActorStopReason | null;
    readonly replies: readonly ActorThreadMessage[];
    readonly data?: unknown;
    readonly status?: number;
    readonly problem?: ProblemDetails;
}

export interface PlurnkActorSessionOptions {
    readonly sessionId?: string;
    readonly cwd?: string;
    readonly workspaceId?: number;
    readonly workspaceName?: string;
    readonly sessionName?: string;
    readonly projectRoot?: string | null;
    readonly reference?: EnsureSessionOptions["reference"];
    readonly persona?: string | null;
    readonly scopes?: readonly string[];
    readonly visibility?: "workspace" | "actor";
    readonly attenuate?: boolean;
    readonly control?: boolean;
    readonly interactive?: boolean;
    readonly tools?: readonly string[];
    readonly create?: boolean;
    readonly delegateActor?: boolean;
    readonly projection?: "all" | "messages";
    readonly dedupeWindowMs?: number;
    readonly closeClientOnDispose?: boolean;
}

export type ActorSessionOptions = PlurnkActorSessionOptions;

interface MutableThreadMessage {
    readonly messageId: string;
    readonly role: "user" | "agent";
    textParts: string[];
    contentBlocks: AcpContentBlock[];
    attachments: ActorMessageAttachment[];
    seenAttachmentUrls: Set<string>;
    coordinate?: string;
    op?: string;
    status?: number;
    loopId?: number;
    loopSeq?: number;
    source?: string;
    actor?: string;
    actorProfile?: ExteriorActorProfile;
    actorProfiles?: readonly ExteriorActorProfile[];
    inReplyTo?: string;
    repliedToMessageIds?: readonly string[];
    hasData: boolean;
    data?: unknown;
}

interface PendingSendTurn {
    readonly key: string;
    readonly actor: ExteriorActorProfile;
    readonly messageId: string;
    readonly deliveryKind: "message" | "event";
    readonly eventSource: string | undefined;
    readonly trimmedText: string | null;
    readonly hasExplicitMessageId: boolean;
    readonly promise: Promise<ActorSendResult>;
    admittedLoopId: number | null;
    resource?: string;
    seenInOpenMessages: boolean;
    lastNoticeProblem: ProblemDetails | null;
    readonly replyIds: string[];
    readonly repliesById: Map<string, ActorThreadMessage>;
    readonly settle: (outcome: {
        readonly stopReason: ActorStopReason | null;
        readonly problem?: ProblemDetails;
    }) => void;
    readonly reject: (err: unknown) => void;
}

interface TrackedOpenMessage {
    readonly id?: string;
    readonly path?: string;
    readonly source?: string;
    readonly actor?: string;
    readonly actorProfile?: ExteriorActorProfile;
    readonly loopId?: number;
    readonly lifecycle?: string;
}

interface ProvisionalWakingMessage {
    readonly item: TrackedOpenMessage;
    readonly expectsOpenObligation: boolean;
}

interface InFlightPromptObserver {
    sawOpen: boolean;
    dischargedFromOpen: boolean;
    sawTerminalReply: boolean;
}

interface CachedSettledSend {
    readonly result: ActorSendResult;
    readonly settledAt: number;
}

const resolveActorProfileInput = (actor: ExteriorActorInput): ExteriorActorProfile => {
    const parsed = parseExteriorActor(actor, "acp");
    if (parsed !== null) {
        return {
            id: parsed.id,
            handle: parsed.handle,
            ...(parsed.name !== undefined ? { name: parsed.name } : {}),
        };
    }
    if (typeof actor === "string") {
        const trimmed = actor.trim();
        if (trimmed.length === 0) {
            throw new TypeError("Actor identifier must not be empty.");
        }
        return { id: trimmed, handle: trimmed };
    }
    const id = actor.id.trim();
    if (id.length === 0) {
        throw new TypeError("Actor object id must not be empty.");
    }
    const handle = typeof actor.handle === "string" && actor.handle.trim().length > 0 ? actor.handle.trim() : id;
    const name = typeof actor.name === "string" && actor.name.trim().length > 0 ? actor.name.trim() : undefined;
    return {
        id,
        handle,
        ...(name !== undefined ? { name } : {}),
    };
};

const extractPlurnkRecord = (meta: unknown): Readonly<Record<string, unknown>> | null =>
    isRecord(meta) && isRecord(meta.plurnk) ? meta.plurnk : null;

const parseActorProfileValue = (raw: unknown): ExteriorActorProfile | undefined => {
    if (!isRecord(raw) || typeof raw.id !== "string" || raw.id.trim().length === 0) {
        return undefined;
    }
    const id = raw.id.trim();
    const handle = typeof raw.handle === "string" && raw.handle.trim().length > 0 ? raw.handle.trim() : id;
    const name = typeof raw.name === "string" && raw.name.trim().length > 0 ? raw.name.trim() : undefined;
    return {
        id,
        handle,
        ...(name !== undefined ? { name } : {}),
    };
};

const parseAttachmentsMeta = (raw: unknown): ActorMessageAttachment[] => {
    if (!Array.isArray(raw)) return [];
    const out: ActorMessageAttachment[] = [];
    for (const item of raw) {
        if (!isRecord(item)) continue;
        const uri = typeof item.uri === "string" ? item.uri : undefined;
        const url = typeof item.url === "string" ? item.url : uri;
        if (uri === undefined || url === undefined) continue;
        out.push({
            uri,
            url,
            ...(typeof item.name === "string" && item.name.length > 0 ? { name: item.name } : {}),
            ...(typeof item.mimeType === "string" && item.mimeType.length > 0 ? { mimeType: item.mimeType } : {}),
        });
    }
    return out;
};

const freezeMutableMessage = (msg: MutableThreadMessage): ActorThreadMessage => ({
    messageId: msg.messageId,
    role: msg.role,
    text: msg.textParts.join(""),
    contentBlocks: [...msg.contentBlocks],
    attachments: [...msg.attachments],
    ...(msg.coordinate !== undefined ? { coordinate: msg.coordinate } : {}),
    ...(msg.op !== undefined ? { op: msg.op } : {}),
    ...(msg.status !== undefined ? { status: msg.status } : {}),
    ...(msg.loopId !== undefined ? { loopId: msg.loopId } : {}),
    ...(msg.loopSeq !== undefined ? { loopSeq: msg.loopSeq } : {}),
    ...(msg.source !== undefined ? { source: msg.source } : {}),
    ...(msg.actor !== undefined ? { actor: msg.actor } : {}),
    ...(msg.actorProfile !== undefined ? { actorProfile: msg.actorProfile } : {}),
    ...(msg.actorProfiles !== undefined ? { actorProfiles: [...msg.actorProfiles] } : {}),
    ...(msg.inReplyTo !== undefined ? { inReplyTo: msg.inReplyTo } : {}),
    ...(msg.repliedToMessageIds !== undefined ? { repliedToMessageIds: [...msg.repliedToMessageIds] } : {}),
    ...(msg.hasData ? { data: msg.data } : {}),
});

const applyChunkToMutable = (
    existing: MutableThreadMessage | undefined,
    role: "user" | "agent",
    fallbackId: string,
    content: AcpContentBlock,
    plurnk: Readonly<Record<string, unknown>> | null,
): MutableThreadMessage => {
    const coordinate = typeof plurnk?.coordinate === "string" ? plurnk.coordinate : undefined;
    const msg: MutableThreadMessage = existing ?? {
        messageId: fallbackId,
        role,
        textParts: [],
        contentBlocks: [],
        attachments: [],
        seenAttachmentUrls: new Set<string>(),
        hasData: false,
    };
    msg.contentBlocks.push(content);
    if (ContentBlock.isText(content)) {
        msg.textParts.push(content.text);
    } else if (ContentBlock.isResourceLink(content)) {
        if (!msg.seenAttachmentUrls.has(content.uri)) {
            msg.seenAttachmentUrls.add(content.uri);
            msg.attachments.push({
                uri: content.uri,
                url: content.uri,
                name: content.name,
                ...(typeof content.mimeType === "string" ? { mimeType: content.mimeType } : {}),
            });
        }
    }
    if (coordinate !== undefined) msg.coordinate = coordinate;
    if (typeof plurnk?.op === "string") msg.op = plurnk.op;
    if (typeof plurnk?.status === "number") msg.status = plurnk.status;
    if (typeof plurnk?.loopId === "number") msg.loopId = plurnk.loopId;
    if (typeof plurnk?.loopSeq === "number") msg.loopSeq = plurnk.loopSeq;
    if (typeof plurnk?.source === "string") msg.source = plurnk.source;
    if (typeof plurnk?.actor === "string") msg.actor = plurnk.actor;
    const profile = parseActorProfileValue(plurnk?.actorProfile);
    if (profile !== undefined) msg.actorProfile = profile;
    if (Array.isArray(plurnk?.actorProfiles)) {
        const profiles = plurnk.actorProfiles
            .map(parseActorProfileValue)
            .filter((p): p is ExteriorActorProfile => p !== undefined);
        if (profiles.length > 0) msg.actorProfiles = profiles;
    }
    if (typeof plurnk?.inReplyTo === "string") msg.inReplyTo = plurnk.inReplyTo;
    if (Array.isArray(plurnk?.repliedToMessageIds)) {
        const ids = plurnk.repliedToMessageIds.filter((id): id is string => typeof id === "string");
        if (ids.length > 0) msg.repliedToMessageIds = ids;
    }
    if (plurnk !== null && Object.hasOwn(plurnk, "data") && plurnk.data !== undefined) {
        msg.hasData = true;
        msg.data = plurnk.data;
    }
    for (const att of parseAttachmentsMeta(plurnk?.attachments)) {
        if (!msg.seenAttachmentUrls.has(att.url)) {
            msg.seenAttachmentUrls.add(att.url);
            // Replace any bare resource_link placeholder that used url as uri when richer meta arrived first
            msg.attachments.push(att);
        } else {
            const idx = msg.attachments.findIndex((existingAtt) => existingAtt.url === att.url);
            if (idx >= 0 && msg.attachments[idx]?.uri === att.url && att.uri !== att.url) {
                msg.attachments[idx] = att;
            }
        }
    }
    return msg;
};

/**
 * {§acp-actor-session} Reduce raw ACP v2 `SessionUpdate` frames into assembled `ActorThreadMessage` items,
 * merging multi-chunk text and attachment blocks (`resource_link`, `image`, `audio`) that share a `messageId`.
 */
export const reduceActorThreadMessages = (
    updates: readonly UpdateSessionNotification["update"][],
): ActorThreadMessage[] => {
    const order: string[] = [];
    const byKey = new Map<string, MutableThreadMessage>();
    let seq = 0;

    for (const update of updates) {
        if (!SessionUpdate.isUserMessageChunk(update) && !SessionUpdate.isAgentMessageChunk(update)) {
            continue;
        }
        const role: "user" | "agent" = SessionUpdate.isUserMessageChunk(update) ? "user" : "agent";
        const plurnk = extractPlurnkRecord(update._meta);
        const rawId =
            typeof update.messageId === "string" && update.messageId.length > 0
                ? update.messageId
                : typeof plurnk?.coordinate === "string" && plurnk.coordinate.length > 0
                  ? plurnk.coordinate
                  : `msg-${++seq}`;
        const mapKey = `${role}:${rawId}`;
        const existing = byKey.get(mapKey);
        const updated = applyChunkToMutable(existing, role, rawId, update.content, plurnk);
        if (existing === undefined) {
            order.push(mapKey);
            byKey.set(mapKey, updated);
        }
    }

    return order.map((k) => freezeMutableMessage(byKey.get(k)!));
};

const POSITIVE_INT_QUERY_RE = /^[1-9]\d*$/u;

const parsePositiveIntParam = (raw: string | null): number | undefined => {
    if (raw === null || !POSITIVE_INT_QUERY_RE.test(raw)) return undefined;
    const num = Number(raw);
    return Number.isSafeInteger(num) && num > 0 ? num : undefined;
};

const parseHistoryCursorUrl = (rawUrl: string | undefined): ActorHistoryPageOptions | undefined => {
    if (typeof rawUrl !== "string" || rawUrl.trim().length === 0) return undefined;
    let parsed: URL;
    try {
        parsed = new URL(rawUrl, "http://plurnk.local");
    } catch {
        return undefined;
    }
    const before = parsePositiveIntParam(parsed.searchParams.get("before"));
    const after = parsePositiveIntParam(parsed.searchParams.get("after"));
    const loop = parsePositiveIntParam(parsed.searchParams.get("loop"));
    const limit = parsePositiveIntParam(parsed.searchParams.get("limit"));
    const rawAfterCursor = parsed.searchParams.get("afterCursor");
    const afterCursor =
        rawAfterCursor !== null && rawAfterCursor.trim().length > 0 ? rawAfterCursor.trim() : undefined;
    if (before === undefined && after === undefined && loop === undefined && afterCursor === undefined) {
        return undefined;
    }
    return {
        ...(before !== undefined ? { before } : {}),
        ...(after !== undefined ? { after } : {}),
        ...(afterCursor !== undefined ? { afterCursor } : {}),
        ...(loop !== undefined ? { loop } : {}),
        ...(limit !== undefined ? { limit } : {}),
    };
};

const extractTrimmedPromptText = (prompt: string | PromptRequest["prompt"]): string | null => {
    if (typeof prompt === "string") {
        const trimmed = prompt.trim();
        return trimmed.length > 0 ? trimmed : null;
    }
    if (!Array.isArray(prompt) || prompt.length === 0) return null;
    if (!prompt.every((block) => ContentBlock.isText(block))) return null;
    const joined = prompt.map((block) => block.text).join("\n").trim();
    return joined.length > 0 ? joined : null;
};

const isActiveOpenMessageLifecycle = (lifecycle: string | undefined): boolean =>
    lifecycle === "queued" || lifecycle === "running" || lifecycle === "parked";

const parseOpenMessagesList = (raw: unknown): TrackedOpenMessage[] => {
    if (!Array.isArray(raw)) return [];
    const out: TrackedOpenMessage[] = [];
    for (const item of raw) {
        if (!isRecord(item)) continue;
        const actorProfile = parseActorProfileValue(item.actorProfile);
        out.push({
            ...(typeof item.id === "string" && item.id.length > 0 ? { id: item.id } : {}),
            ...(typeof item.path === "string" && item.path.length > 0 ? { path: item.path } : {}),
            ...(typeof item.source === "string" && item.source.length > 0 ? { source: item.source } : {}),
            ...(typeof item.actor === "string" && item.actor.length > 0 ? { actor: item.actor } : {}),
            ...(actorProfile !== undefined ? { actorProfile } : {}),
            ...(typeof item.loopId === "number" ? { loopId: item.loopId } : {}),
            ...(typeof item.lifecycle === "string" ? { lifecycle: item.lifecycle } : {}),
        });
    }
    return out;
};

const openMessageMatchesActor = (
    item: TrackedOpenMessage,
    actorId: string,
    knownActorMessageIds: ReadonlySet<string>,
): boolean => {
    if (item.id !== undefined && knownActorMessageIds.has(item.id)) {
        return true;
    }
    if (item.actorProfile !== undefined) {
        return actorsMatch(item.actorProfile, actorId);
    }
    const sourceActorId = item.source !== undefined ? extractExteriorActorId(item.source) : undefined;
    if (sourceActorId !== undefined) {
        return sourceActorId === actorId;
    }
    const pathActorId = item.path !== undefined ? extractExteriorActorId(item.path) : undefined;
    if (pathActorId !== undefined) {
        return pathActorId === actorId;
    }
    const hasStructuredSource =
        item.actorProfile !== undefined || item.source !== undefined;
    if (!hasStructuredSource && item.actor !== undefined && actorsMatch(item.actor, actorId)) {
        return true;
    }
    return false;
};

const messageMatchesActor = (
    msg: ActorThreadMessage,
    actorId: string,
    knownActorMessageIds: ReadonlySet<string>,
): boolean => {
    if (msg.role === "user" && knownActorMessageIds.has(msg.messageId)) {
        return true;
    }
    if (msg.inReplyTo !== undefined && knownActorMessageIds.has(msg.inReplyTo)) {
        return true;
    }
    if (msg.repliedToMessageIds?.some((id) => knownActorMessageIds.has(id)) === true) {
        return true;
    }
    if (
        (Array.isArray(msg.actorProfiles) && msg.actorProfiles.some((p) => actorsMatch(p, actorId))) ||
        (msg.actorProfile !== undefined && actorsMatch(msg.actorProfile, actorId))
    ) {
        return true;
    }
    if (msg.source !== undefined && extractExteriorActorId(msg.source) === actorId) {
        return true;
    }
    const hasStructuredActor =
        msg.actorProfile !== undefined ||
        (Array.isArray(msg.actorProfiles) && msg.actorProfiles.length > 0) ||
        msg.source !== undefined;
    if (!hasStructuredActor && msg.actor !== undefined && actorsMatch(msg.actor, actorId)) {
        return true;
    }
    return false;
};

const plurnkMetaMatchesActor = (
    plurnk: Readonly<Record<string, unknown>> | null,
    actorId: string,
    knownActorMessageIds: ReadonlySet<string>,
): boolean => {
    if (plurnk === null) return false;
    if (typeof plurnk.inReplyTo === "string" && knownActorMessageIds.has(plurnk.inReplyTo)) {
        return true;
    }
    if (
        Array.isArray(plurnk.repliedToMessageIds) &&
        plurnk.repliedToMessageIds.some((id) => typeof id === "string" && knownActorMessageIds.has(id))
    ) {
        return true;
    }
    const profiles = Array.isArray(plurnk.actorProfiles)
        ? plurnk.actorProfiles
              .map(parseActorProfileValue)
              .filter((p): p is ExteriorActorProfile => p !== undefined)
        : [];
    const profile = parseActorProfileValue(plurnk.actorProfile);
    if (
        profiles.some((p) => actorsMatch(p, actorId)) ||
        (profile !== undefined && actorsMatch(profile, actorId))
    ) {
        return true;
    }
    if (
        isRecord(plurnk.receipt) &&
        Array.isArray(plurnk.receipt.repliedToSources) &&
        plurnk.receipt.repliedToSources.some(
            (src) => typeof src === "string" && extractExteriorActorId(src) === actorId,
        )
    ) {
        return true;
    }
    let hasExteriorUri = false;
    for (const key of ["target", "address", "source"] as const) {
        const uri = plurnk[key];
        if (typeof uri === "string") {
            const uriActorId = extractExteriorActorId(uri);
            if (uriActorId !== undefined) {
                hasExteriorUri = true;
                if (uriActorId === actorId) {
                    return true;
                }
            }
        }
    }
    const hasStructuredActor =
        profile !== undefined ||
        profiles.length > 0 ||
        typeof plurnk.source === "string" ||
        hasExteriorUri;
    if (!hasStructuredActor && typeof plurnk.actor === "string" && actorsMatch(plurnk.actor, actorId)) {
        return true;
    }
    return false;
};

const extractGateTargetActorId = (gate: ElicitationGateController): string | undefined => {
    if (gate.interaction?.targetActor !== undefined) {
        return gate.interaction.targetActor.id;
    }
    const plurnk = extractPlurnkRecord(gate.request._meta);
    const profile = parseActorProfileValue(plurnk?.actorProfile);
    if (profile !== undefined) return profile.id;
    if (typeof plurnk?.actor === "string" && plurnk.actor.trim().length > 0) {
        return parseExteriorActor(plurnk.actor, "acp")?.id ?? plurnk.actor.trim();
    }
    return undefined;
};

const isStopReason = (value: unknown): value is ActorStopReason =>
    value === "end_turn" ||
    value === "max_tokens" ||
    value === "max_turn_requests" ||
    value === "refusal" ||
    value === "cancelled" ||
    value === "error";

const extractTerminalProblem = (meta: unknown): ProblemDetails | undefined => {
    const plurnk = extractPlurnkRecord(meta);
    if (plurnk === null) return undefined;
    if (isRecord(plurnk.problem)) {
        const direct = Problems.fromError({ problem: plurnk.problem });
        if (direct !== null) return direct;
    }
    if (isRecord(plurnk.terminal) && isRecord(plurnk.terminal.problem)) {
        const term = Problems.fromError({ problem: plurnk.terminal.problem });
        if (term !== null) return term;
    }
    return undefined;
};

export class PlurnkActorSession {
    readonly #client: PlurnkAcpClient;
    readonly #options: PlurnkActorSessionOptions;
    readonly #subscriptions = new Map<string, Set<ActorSubscriptionHandlers>>();
    readonly #actorProfiles = new Map<string, ExteriorActorProfile>();
    readonly #knownActorMessageIds = new Map<string, Set<string>>();
    readonly #inFlightSends = new Map<string, PendingSendTurn>();
    readonly #recentSettledSends = new Map<string, CachedSettledSend>();
    readonly #pendingChunks = new Map<string, MutableThreadMessage>();
    readonly #deliveredMessageRevisions = new Map<string, string>();
    readonly #actorLastProblem = new Map<string, ProblemDetails>();
    readonly #actorLastError = new Map<string, string>();
    readonly #actorLastStopReason = new Map<string, ActorStopReason>();
    readonly #lastNotifiedStateSignature = new Map<string, string>();
    readonly #provisionalWakingMessages = new Map<string, ProvisionalWakingMessage>();
    readonly #inFlightPromptObservers = new Map<string, InFlightPromptObserver>();
    readonly #unsubscribers: Array<() => void> = [];

    #openMessages: TrackedOpenMessage[] = [];
    #inboxMessages: TrackedOpenMessage[] = [];
    #boundSessionId: string | null = null;
    #openPromise: Promise<string> | null = null;
    #closed = false;
    #sessionLifecycle: ActorLifecycleState = "idle";
    #lastStopReason: ActorStopReason | null = null;
    #lastProblem: ProblemDetails | null = null;
    #lastTerminalLoopId: number | null = null;

    constructor(client: PlurnkAcpClient, options: PlurnkActorSessionOptions = {}) {
        this.#client = client;
        this.#options = options;

        this.#unsubscribers.push(
            client.onSessionUpdate((notification) => this.#handleSessionUpdate(notification)),
            client.onElicitationGate((gate) => this.#handleElicitationGate(gate)),
            client.onHibernating((hib) => {
                this.#sessionLifecycle = "hibernating";
                this.#openMessages = [];
                this.#inboxMessages = [];
                this.#provisionalWakingMessages.clear();
                this.#broadcastAllActorStates({ hibernating: hib });
            }),
            client.onDisconnect(({ hibernating }) => {
                this.#sessionLifecycle = hibernating !== null ? "hibernating" : "disconnected";
                this.#openMessages = [];
                this.#inboxMessages = [];
                this.#provisionalWakingMessages.clear();
                this.#pendingChunks.clear();
                if (this.#inFlightSends.size > 0) {
                    const disconnectProblem = Problems.create(
                        "acp",
                        "connection-disconnected",
                        503,
                        "ACP connection disconnected before turn completed.",
                        { retryable: true },
                    );
                    const disconnectError = Object.assign(new Error(disconnectProblem.detail), {
                        problem: disconnectProblem,
                    });
                    for (const pending of [...this.#inFlightSends.values()]) {
                        pending.reject(disconnectError);
                    }
                    this.#inFlightSends.clear();
                }
                this.#broadcastAllActorStates({ hibernating });
            }),
        );
    }

    get client(): PlurnkAcpClient {
        return this.#client;
    }

    get sessionId(): string | null {
        return this.#boundSessionId ?? this.#options.sessionId ?? null;
    }

    get closed(): boolean {
        return this.#closed;
    }

    async open(): Promise<string> {
        if (this.#closed) {
            throw new Error("PlurnkActorSession is closed.");
        }
        if (this.#boundSessionId !== null && this.#client.connected) {
            return this.#boundSessionId;
        }
        if (this.#openPromise !== null) {
            return await this.#openPromise;
        }
        this.#openPromise = (async () => {
            if (
                this.#boundSessionId !== null &&
                !this.#client.connected &&
                this.#client.trackedSessionIds.includes(this.#boundSessionId)
            ) {
                await this.#client.wake();
                if (this.#sessionLifecycle === "disconnected" || this.#sessionLifecycle === "hibernating") {
                    this.#sessionLifecycle = "idle";
                }
                this.#broadcastAllActorStates({ hibernating: null });
                return this.#boundSessionId;
            }
            const cwd = this.#options.cwd ?? "/";
            const projection = this.#options.projection ?? "messages";
            const effectiveVisibility =
                this.#options.visibility ?? (this.#options.delegateActor === true ? "actor" : undefined);
            const assertDelegateActorAttenuated = (
                canonicalId: string,
                plurnk: Readonly<Record<string, unknown>> | null,
            ): void => {
                if (this.#options.delegateActor !== true) return;
                const explicitlyAllowedAcp =
                    Array.isArray(this.#options.scopes) && this.#options.scopes.includes("acp");
                if (explicitlyAllowedAcp) return;
                const sessObj = isRecord(plurnk?.session) ? plurnk.session : null;
                if (sessObj === null || !Array.isArray(sessObj.capabilityScope)) {
                    this.#client.untrackSession(canonicalId);
                    throw new Error(
                        `PlurnkActorSession with delegateActor: true refused unattenuated session '${canonicalId}' (capabilityScope: "acp"). Declare 'scopes' on the session's PERSONA.md, pass 'scopes' on PlurnkActorSessionOptions, attenuate the client with Plurnk-Assume-Scope, or pass scopes: ["acp"] to opt in explicitly.`,
                    );
                }
            };
            if (
                this.#options.sessionId !== undefined &&
                this.#options.create !== true &&
                this.#options.reference === undefined
            ) {
                const resumed = await this.#client.resumeSession({
                    cwd,
                    sessionId: this.#options.sessionId,
                    _meta: {
                        plurnk: {
                            projection,
                            ...(this.#options.workspaceId !== undefined
                                ? { workspaceId: this.#options.workspaceId }
                                : {}),
                            ...(this.#options.workspaceName !== undefined
                                ? { workspaceName: this.#options.workspaceName }
                                : {}),
                            ...(this.#options.persona !== undefined ? { persona: this.#options.persona } : {}),
                            ...(this.#options.scopes !== undefined ? { scopes: [...this.#options.scopes] } : {}),
                            ...(effectiveVisibility !== undefined ? { visibility: effectiveVisibility } : {}),
                            ...(this.#options.attenuate !== undefined ? { attenuate: this.#options.attenuate } : {}),
                            ...(this.#options.control !== undefined ? { control: this.#options.control } : {}),
                            ...(this.#options.interactive !== undefined ? { interactive: this.#options.interactive } : {}),
                            ...(this.#options.tools !== undefined ? { tools: [...this.#options.tools] } : {}),
                        },
                    },
                });
                const plurnk = extractPlurnkRecord(resumed._meta);
                const wsObj = isRecord(plurnk?.workspace) ? plurnk.workspace : null;
                const sessObj = isRecord(plurnk?.session) ? plurnk.session : null;
                const canonical =
                    typeof wsObj?.id === "number" && typeof sessObj?.name === "string"
                        ? `${wsObj.id}#${sessObj.name}`
                        : this.#options.sessionId;
                assertDelegateActorAttenuated(canonical, plurnk);
                this.#syncOpenMessagesFromPlurnk(plurnk);
                this.#boundSessionId = canonical;
                if (this.#sessionLifecycle === "disconnected" || this.#sessionLifecycle === "hibernating") {
                    this.#sessionLifecycle = "idle";
                }
                this.#broadcastAllActorStates({ hibernating: null });
                return canonical;
            }
            const ensured = await this.#client.ensureSession({
                cwd,
                ...(this.#options.sessionId !== undefined ? { sessionId: this.#options.sessionId } : {}),
                ...(this.#options.workspaceId !== undefined ? { workspaceId: this.#options.workspaceId } : {}),
                ...(this.#options.workspaceName !== undefined ? { workspaceName: this.#options.workspaceName } : {}),
                ...(this.#options.sessionName !== undefined ? { sessionName: this.#options.sessionName } : {}),
                ...(this.#options.projectRoot !== undefined ? { projectRoot: this.#options.projectRoot } : {}),
                ...(this.#options.reference !== undefined ? { reference: this.#options.reference } : {}),
                ...(this.#options.persona !== undefined ? { persona: this.#options.persona } : {}),
                ...(this.#options.scopes !== undefined ? { scopes: this.#options.scopes } : {}),
                ...(effectiveVisibility !== undefined ? { visibility: effectiveVisibility } : {}),
                ...(this.#options.attenuate !== undefined ? { attenuate: this.#options.attenuate } : {}),
                ...(this.#options.control !== undefined ? { control: this.#options.control } : {}),
                ...(this.#options.interactive !== undefined ? { interactive: this.#options.interactive } : {}),
                ...(this.#options.tools !== undefined ? { tools: this.#options.tools } : {}),
                projection,
            });
            const ensuredPlurnk = extractPlurnkRecord(ensured._meta);
            assertDelegateActorAttenuated(ensured.sessionId, ensuredPlurnk);
            this.#syncOpenMessagesFromPlurnk(ensuredPlurnk);
            this.#boundSessionId = ensured.sessionId;
            if (this.#sessionLifecycle === "disconnected" || this.#sessionLifecycle === "hibernating") {
                this.#sessionLifecycle = "idle";
            }
            this.#broadcastAllActorStates({ hibernating: null });
            return ensured.sessionId;
        })();
        try {
            return await this.#openPromise;
        } finally {
            this.#openPromise = null;
        }
    }

    getState(actor: ExteriorActorInput): ActorThreadState {
        const profile = this.#rememberActor(actor);
        return this.#computeActorState(profile.id);
    }

    hasPendingTurn(actor: ExteriorActorInput): boolean {
        const profile = this.#rememberActor(actor);
        return this.#pendingCountForActor(profile.id) > 0 || this.#hasActiveOpenMessageForActor(profile.id);
    }

    subscribe(actor: ExteriorActorInput, handlers: ActorSubscriptionHandlers): () => void {
        if (this.#closed) {
            throw new Error("PlurnkActorSession is closed.");
        }
        const profile = this.#rememberActor(actor);
        let set = this.#subscriptions.get(profile.id);
        if (set === undefined) {
            set = new Set();
            this.#subscriptions.set(profile.id, set);
        }
        set.add(handlers);

        if (handlers.onState !== undefined) {
            const snapshot = this.#computeActorState(profile.id);
            this.#lastNotifiedStateSignature.set(profile.id, JSON.stringify(snapshot));
            try {
                const outcome = handlers.onState(snapshot);
                if (outcome instanceof Promise) {
                    void outcome.catch(() => undefined);
                }
            } catch {
                // Subscriber callback errors never break subscription registration
            }
        }

        if (handlers.onElicitation !== undefined) {
            for (const gate of this.#client.activeElicitationGates) {
                if (!gate.settled && this.#gateMatchesActor(gate, profile.id)) {
                    this.#watchGateSettlement(gate);
                    void Promise.resolve(handlers.onElicitation(gate)).catch(() => undefined);
                }
            }
        }

        return () => {
            const current = this.#subscriptions.get(profile.id);
            if (current !== undefined) {
                current.delete(handlers);
                if (current.size === 0) {
                    this.#subscriptions.delete(profile.id);
                    this.#lastNotifiedStateSignature.delete(profile.id);
                }
            }
        };
    }

    async history(actor: ExteriorActorInput, page: ActorHistoryPageOptions = {}): Promise<ActorHistoryPage> {
        const profile = this.#rememberActor(actor);
        const targetSessionId = await this.open();
        const query: ReadMessagesOptions = {
            sessionId: targetSessionId,
            actor: profile.id,
            projection: "messages",
            ...(page.before !== undefined ? { before: page.before } : {}),
            ...(page.after !== undefined ? { after: page.after } : {}),
            ...(page.afterCursor !== undefined ? { afterCursor: page.afterCursor } : {}),
            ...(page.loop !== undefined ? { loop: page.loop } : {}),
            ...(page.limit !== undefined ? { limit: page.limit } : {}),
            ...(page.signal !== undefined ? { signal: page.signal } : {}),
        };
        const res = await this.#client.readMessages(query);
        const messages = reduceActorThreadMessages(res.updates);
        const knownSet = this.#ensureKnownMessageIdSet(profile.id);
        for (const msg of messages) {
            if (msg.role === "user") {
                knownSet.add(msg.messageId);
            }
        }
        const olderUrl = res.history.older;
        const newerUrl = res.history.newer;
        const older = parseHistoryCursorUrl(olderUrl);
        const newer = parseHistoryCursorUrl(newerUrl);
        return {
            sessionId: res.session,
            actor: profile,
            messages,
            updates: res.updates,
            history: res.history,
            ...(older !== undefined ? { older } : {}),
            ...(newer !== undefined ? { newer } : {}),
            ...(olderUrl !== undefined ? { olderUrl } : {}),
            ...(newerUrl !== undefined ? { newerUrl } : {}),
        };
    }

    async sendEvent(
        actor: ExteriorActorInput,
        prompt: string | PromptRequest["prompt"],
        options: ActorSendEventOptions,
    ): Promise<ActorSendResult> {
        return await this.send(actor, prompt, { ...options, kind: "event" });
    }

    async send(
        actor: ExteriorActorInput,
        prompt: string | PromptRequest["prompt"],
        options: ActorSendOptions = {},
    ): Promise<ActorSendResult> {
        if (this.#closed) {
            throw new Error("PlurnkActorSession is closed.");
        }
        const profile = this.#rememberActor(actor);
        const deliveryKind = options.kind ?? "message";
        const eventSource = options.source?.trim();
        const hasExplicitMessageId =
            options.messageId !== undefined || options.idempotencyKey !== undefined;
        const trimmedText = extractTrimmedPromptText(prompt);
        const effectiveDedupeWindowMs =
            options.dedupeWindowMs ?? this.#options.dedupeWindowMs ?? 0;
        const textDedupeKey =
            trimmedText !== null
                ? `${profile.id}\0${deliveryKind}\0${eventSource ?? ""}\0${trimmedText}`
                : null;

        if (effectiveDedupeWindowMs > 0 && textDedupeKey !== null) {
            const now = Date.now();
            for (const [k, entry] of this.#recentSettledSends) {
                if (now > entry.settledAt + Math.max(effectiveDedupeWindowMs, 60_000)) {
                    this.#recentSettledSends.delete(k);
                }
            }
            if (!hasExplicitMessageId) {
                for (const inFlight of this.#inFlightSends.values()) {
                    if (
                        inFlight.actor.id === profile.id &&
                        inFlight.deliveryKind === deliveryKind &&
                        inFlight.eventSource === eventSource &&
                        !inFlight.hasExplicitMessageId &&
                        inFlight.trimmedText === trimmedText
                    ) {
                        return await inFlight.promise;
                    }
                }
            }
            const cached = this.#recentSettledSends.get(textDedupeKey);
            if (
                cached !== undefined &&
                now <= cached.settledAt + effectiveDedupeWindowMs &&
                (!hasExplicitMessageId ||
                    cached.result.messageId === (options.messageId ?? options.idempotencyKey))
            ) {
                return cached.result;
            }
        }

        const messageId =
            options.messageId ??
            options.idempotencyKey ??
            crypto.randomUUID();
        const dedupKey = `${profile.id}\0${messageId}`;
        const existingInFlight = this.#inFlightSends.get(dedupKey);
        if (existingInFlight !== undefined) {
            return await existingInFlight.promise;
        }

        const blocks: PromptRequest["prompt"] =
            typeof prompt === "string" ? [{ type: "text", text: prompt }] : prompt;
        const effectiveReply = options.reply ?? true;
        const effectiveWake = options.wake ?? effectiveReply;
        const waitForReply = options.waitForReply ?? effectiveReply;
        const shouldDelegateActor = options.delegateActor ?? this.#options.delegateActor ?? true;

        this.#ensureKnownMessageIdSet(profile.id).add(messageId);
        this.#actorLastProblem.delete(profile.id);
        this.#actorLastError.delete(profile.id);

        const deferred = Promise.withResolvers<ActorSendResult>();
        deferred.promise.catch(() => {});
        let settled = false;
        let abortCleanup: (() => void) | undefined;

        const finishPending = (): void => {
            abortCleanup?.();
            if (this.#inFlightSends.get(dedupKey) === pending) {
                this.#inFlightSends.delete(dedupKey);
                this.#notifyActorState(profile.id);
            }
        };

        const pending: PendingSendTurn = {
            key: dedupKey,
            actor: profile,
            messageId,
            deliveryKind,
            eventSource,
            trimmedText,
            hasExplicitMessageId,
            promise: deferred.promise,
            admittedLoopId: null,
            seenInOpenMessages: false,
            lastNoticeProblem: null,
            replyIds: [],
            repliesById: new Map(),
            settle: ({ stopReason, problem }) => {
                if (settled) return;
                settled = true;
                if (stopReason !== null) {
                    this.#actorLastStopReason.set(profile.id, stopReason);
                }
                const effectiveProblem = problem ?? pending.lastNoticeProblem ?? undefined;
                if (effectiveProblem !== undefined) {
                    this.#actorLastProblem.set(profile.id, effectiveProblem);
                    this.#actorLastError.set(profile.id, effectiveProblem.detail);
                }
                finishPending();
                const replies = pending.replyIds
                    .map((id) => pending.repliesById.get(id))
                    .filter((m): m is ActorThreadMessage => m !== undefined);
                const lastReply = replies.at(-1);
                const sendResult: ActorSendResult = {
                    sessionId: this.#boundSessionId ?? this.#options.sessionId ?? "",
                    actor: profile,
                    messageId,
                    loopId: pending.admittedLoopId,
                    ...(pending.resource !== undefined ? { resource: pending.resource } : {}),
                    stopReason,
                    replies,
                    ...(lastReply !== undefined && Object.hasOwn(lastReply, "data") ? { data: lastReply.data } : {}),
                    ...(lastReply?.status !== undefined ? { status: lastReply.status } : {}),
                    ...(effectiveProblem !== undefined ? { problem: effectiveProblem } : {}),
                };
                if (
                    effectiveDedupeWindowMs > 0 &&
                    textDedupeKey !== null &&
                    effectiveProblem === undefined &&
                    stopReason !== "error" &&
                    stopReason !== "cancelled" &&
                    stopReason !== "refusal"
                ) {
                    this.#recentSettledSends.set(textDedupeKey, {
                        result: sendResult,
                        settledAt: Date.now(),
                    });
                }
                deferred.resolve(sendResult);
            },
            reject: (err) => {
                if (settled) return;
                settled = true;
                finishPending();
                deferred.reject(err);
            },
        };

        if (options.signal !== undefined) {
            if (options.signal.aborted) {
                throw options.signal.reason ?? new DOMException("The operation was aborted.", "AbortError");
            }
            const onAbort = (): void => {
                pending.reject(
                    options.signal?.reason ?? new DOMException("The operation was aborted.", "AbortError"),
                );
            };
            options.signal.addEventListener("abort", onAbort, { once: true });
            abortCleanup = () => options.signal?.removeEventListener("abort", onAbort);
        }

        if (waitForReply) {
            this.#inFlightSends.set(dedupKey, pending);
            this.#notifyActorState(profile.id);
        }

        let sessionOpenedForTurn = false;
        try {
            if (this.#client.hibernating !== null) {
                await this.#client.wake();
            }
            const targetSessionId = await this.open();
            sessionOpenedForTurn = true;
            const plurnkMeta: Record<string, unknown> = {
                messageId,
                ...(options.kind !== undefined ? { kind: options.kind } : {}),
                ...(options.source !== undefined ? { source: options.source } : {}),
                ...(shouldDelegateActor
                    ? {
                          actor: {
                              id: profile.id,
                              handle: profile.handle,
                              ...(profile.name !== undefined ? { name: profile.name } : {}),
                          },
                      }
                    : {}),
                ...(options.outputSchema !== undefined ? { outputSchema: options.outputSchema } : {}),
                ...(options.reply !== undefined ? { reply: options.reply } : {}),
                ...(options.wake !== undefined ? { wake: options.wake } : {}),
            };
            let promptObserver: InFlightPromptObserver | undefined;
            if (!waitForReply) {
                promptObserver = {
                    sawOpen: false,
                    dischargedFromOpen: false,
                    sawTerminalReply: false,
                };
                this.#inFlightPromptObservers.set(messageId, promptObserver);
            }
            let promptRes: PromptResponse;
            try {
                promptRes = await this.#client.prompt(
                    {
                        sessionId: targetSessionId,
                        idempotencyKey: options.idempotencyKey ?? messageId,
                        prompt: blocks,
                        _meta: { plurnk: plurnkMeta },
                    },
                    { retryOnMidFlightAbort: false },
                );
            } finally {
                if (!waitForReply) {
                    this.#inFlightPromptObservers.delete(messageId);
                }
            }
            const resPlurnk = extractPlurnkRecord(promptRes._meta);
            const isPublishedPassive = resPlurnk?.action === "published_passive";
            pending.admittedLoopId = typeof resPlurnk?.loopId === "number" ? resPlurnk.loopId : null;
            if (typeof resPlurnk?.resource === "string") {
                pending.resource = resPlurnk.resource;
            }
            if (!waitForReply) {
                const admittedMessageId = promptRes.messageId ?? messageId;
                this.#ensureKnownMessageIdSet(profile.id).add(admittedMessageId);
                const loopAlreadySettled =
                    this.#lastTerminalLoopId !== null &&
                    pending.admittedLoopId !== null &&
                    this.#lastTerminalLoopId >= pending.admittedLoopId &&
                    this.#sessionLifecycle === "idle";
                const dischargedDuringPrompt =
                    promptObserver?.dischargedFromOpen === true ||
                    promptObserver?.sawTerminalReply === true;
                const alreadyInOpen = this.#openMessages.some((m) => m.id === admittedMessageId);
                if (
                    effectiveWake &&
                    !isPublishedPassive &&
                    !loopAlreadySettled &&
                    !dischargedDuringPrompt &&
                    !(effectiveReply && alreadyInOpen)
                ) {
                    this.#provisionalWakingMessages.set(admittedMessageId, {
                        item: {
                            id: admittedMessageId,
                            actor: profile.handle,
                            actorProfile: profile,
                            ...(pending.admittedLoopId !== null ? { loopId: pending.admittedLoopId } : {}),
                            lifecycle: "queued",
                        },
                        expectsOpenObligation: effectiveReply,
                    });
                    this.#notifyActorState(profile.id);
                }
                const immediateResult: ActorSendResult = {
                    sessionId: targetSessionId,
                    actor: profile,
                    messageId: admittedMessageId,
                    loopId: pending.admittedLoopId,
                    ...(pending.resource !== undefined ? { resource: pending.resource } : {}),
                    stopReason: null,
                    replies: [],
                };
                if (effectiveDedupeWindowMs > 0 && textDedupeKey !== null) {
                    this.#recentSettledSends.set(textDedupeKey, {
                        result: immediateResult,
                        settledAt: Date.now(),
                    });
                }
                return immediateResult;
            }
            if (isPublishedPassive) {
                pending.settle({ stopReason: "end_turn" });
                return await pending.promise;
            }
            const hasTerminalReplyOp = pending.replyIds.some((id) => {
                const op = pending.repliesById.get(id)?.op;
                return op === "done" || op === "fail";
            });
            const admittedLoopSettled =
                this.#lastTerminalLoopId !== null &&
                pending.admittedLoopId !== null &&
                this.#lastTerminalLoopId >= pending.admittedLoopId;
            if (
                this.#sessionLifecycle === "idle" &&
                !this.#isPendingStillOpen(pending) &&
                (admittedLoopSettled ||
                    (hasTerminalReplyOp &&
                        (this.#lastTerminalLoopId === null || pending.admittedLoopId === null)))
            ) {
                const effectiveProblem = this.#lastProblem ?? pending.lastNoticeProblem;
                pending.settle({
                    stopReason: this.#lastStopReason ?? "end_turn",
                    ...(effectiveProblem !== null ? { problem: effectiveProblem } : {}),
                });
            }
            return await pending.promise;
        } catch (err) {
            if (sessionOpenedForTurn && !this.#client.connected) {
                this.#sessionLifecycle = this.#client.hibernating !== null ? "hibernating" : "disconnected";
                this.#openMessages = [];
                this.#inboxMessages = [];
                this.#provisionalWakingMessages.clear();
                this.#pendingChunks.clear();
                if (!settled) {
                    const disconnectProblem = Problems.create(
                        "acp",
                        "connection-disconnected",
                        503,
                        "ACP connection disconnected before turn completed.",
                        { retryable: true },
                    );
                    const disconnectError = Object.assign(new Error(disconnectProblem.detail), {
                        problem: disconnectProblem,
                    });
                    pending.reject(disconnectError);
                    this.#broadcastAllActorStates();
                    throw disconnectError;
                }
                this.#broadcastAllActorStates();
                return await pending.promise;
            }
            pending.reject(err);
            throw err;
        }
    }

    close(): void {
        if (this.#closed) return;
        this.#closed = true;
        for (const off of this.#unsubscribers.splice(0)) {
            off();
        }
        for (const pending of [...this.#inFlightSends.values()]) {
            pending.reject(new Error("PlurnkActorSession closed before turn settled."));
        }
        this.#inFlightSends.clear();
        this.#inFlightPromptObservers.clear();
        this.#recentSettledSends.clear();
        this.#openMessages = [];
        this.#inboxMessages = [];
        this.#provisionalWakingMessages.clear();
        this.#pendingChunks.clear();
        this.#subscriptions.clear();
        this.#lastNotifiedStateSignature.clear();
        if (this.#options.closeClientOnDispose === true) {
            this.#client.close();
        }
    }

    readonly #watchedGates = new WeakSet<ElicitationGateController>();

    #watchGateSettlement(gate: ElicitationGateController): void {
        if (this.#watchedGates.has(gate)) return;
        this.#watchedGates.add(gate);
        void gate.responsePromise.then(
            () => this.#broadcastAllActorStates(),
            () => this.#broadcastAllActorStates(),
        );
    }

    #rememberActor(actor: ExteriorActorInput): ExteriorActorProfile {
        const profile = resolveActorProfileInput(actor);
        this.#actorProfiles.set(profile.id, profile);
        this.#ensureKnownMessageIdSet(profile.id);
        return profile;
    }

    #ensureKnownMessageIdSet(actorId: string): Set<string> {
        let set = this.#knownActorMessageIds.get(actorId);
        if (set === undefined) {
            set = new Set();
            this.#knownActorMessageIds.set(actorId, set);
        }
        return set;
    }

    #pendingCountForActor(actorId: string): number {
        let count = 0;
        for (const pending of this.#inFlightSends.values()) {
            if (pending.actor.id === actorId) count += 1;
        }
        return count;
    }

    #hasActiveOpenMessageForActor(actorId: string): boolean {
        const knownIds = this.#ensureKnownMessageIdSet(actorId);
        for (const item of this.#openMessages) {
            if (!isActiveOpenMessageLifecycle(item.lifecycle)) continue;
            if (openMessageMatchesActor(item, actorId, knownIds)) return true;
        }
        for (const item of this.#inboxMessages) {
            if (!isActiveOpenMessageLifecycle(item.lifecycle)) continue;
            if (openMessageMatchesActor(item, actorId, knownIds)) return true;
        }
        for (const prov of this.#provisionalWakingMessages.values()) {
            if (!isActiveOpenMessageLifecycle(prov.item.lifecycle)) continue;
            if (openMessageMatchesActor(prov.item, actorId, knownIds)) return true;
        }
        return false;
    }

    #hasOpenGateForActor(actorId: string): boolean {
        for (const gate of this.#client.activeElicitationGates) {
            if (!gate.settled && this.#gateMatchesActor(gate, actorId)) {
                return true;
            }
        }
        return false;
    }

    #isPendingStillOpen(pending: PendingSendTurn): boolean {
        const knownIds = this.#ensureKnownMessageIdSet(pending.actor.id);
        for (const item of this.#openMessages) {
            if (!isActiveOpenMessageLifecycle(item.lifecycle)) continue;
            if (item.id === pending.messageId) return true;
            if (
                pending.admittedLoopId !== null &&
                item.loopId === pending.admittedLoopId &&
                item.id === undefined &&
                openMessageMatchesActor(item, pending.actor.id, knownIds)
            ) {
                return true;
            }
        }
        for (const item of this.#inboxMessages) {
            if (!isActiveOpenMessageLifecycle(item.lifecycle)) continue;
            if (item.id === pending.messageId) return true;
        }
        return false;
    }

    #syncOpenMessagesFromPlurnk(plurnk: Readonly<Record<string, unknown>> | null): boolean {
        const statusRec = isRecord(plurnk?.status) ? plurnk.status : null;
        if (statusRec === null) {
            return false;
        }
        let changed = false;
        if (Array.isArray(statusRec.inbox)) {
            this.#inboxMessages = parseOpenMessagesList(statusRec.inbox);
            changed = true;
        }
        if (Array.isArray(statusRec.openMessages)) {
            this.#openMessages = parseOpenMessagesList(statusRec.openMessages);
            const activeOpenIds = new Set(
                this.#openMessages
                    .filter((item) => isActiveOpenMessageLifecycle(item.lifecycle))
                    .map((item) => item.id)
                    .filter((id): id is string => typeof id === "string"),
            );
            for (const [msgId, observer] of this.#inFlightPromptObservers) {
                if (activeOpenIds.has(msgId)) {
                    observer.sawOpen = true;
                } else if (observer.sawOpen) {
                    observer.dischargedFromOpen = true;
                }
            }
            for (const [provId, prov] of [...this.#provisionalWakingMessages.entries()]) {
                if (prov.expectsOpenObligation && activeOpenIds.has(provId)) {
                    this.#provisionalWakingMessages.delete(provId);
                }
            }
            changed = true;
        }
        return changed;
    }

    #computeActorState(
        actorId: string,
        extra?: { readonly hibernating?: ServiceHibernatingNotification | null },
    ): ActorThreadState {
        const effectiveHib =
            extra?.hibernating !== undefined ? extra.hibernating : this.#client.hibernating;
        const isHibernating = this.#sessionLifecycle === "hibernating" || effectiveHib !== null;
        const pendingSends = this.#pendingCountForActor(actorId);
        const isDisconnected =
            !isHibernating &&
            pendingSends === 0 &&
            (this.#sessionLifecycle === "disconnected" || !this.#client.connected);
        const thinking =
            !isHibernating &&
            !isDisconnected &&
            (pendingSends > 0 || this.#hasActiveOpenMessageForActor(actorId));
        const hasOpenGate = !isHibernating && !isDisconnected && this.#hasOpenGateForActor(actorId);
        const phase: ActorLifecycleState = isHibernating
            ? "hibernating"
            : isDisconnected
              ? "disconnected"
              : hasOpenGate
                ? "requires_action"
                : thinking
                  ? "running"
                  : "idle";
        const actorStopReason = this.#actorLastStopReason.get(actorId);
        const actorProblem = this.#actorLastProblem.get(actorId);
        const actorError = this.#actorLastError.get(actorId);
        return {
            state: phase,
            phase,
            thinking,
            pendingSends,
            ...(actorStopReason !== undefined ? { stopReason: actorStopReason } : {}),
            ...(effectiveHib !== null && effectiveHib !== undefined ? { hibernating: effectiveHib } : {}),
            ...(actorProblem !== undefined ? { problem: actorProblem } : {}),
            ...(actorError !== undefined ? { lastError: actorError } : {}),
        };
    }

    #notifyActorState(actorId: string, extra?: { readonly hibernating?: ServiceHibernatingNotification | null }): void {
        const subs = this.#subscriptions.get(actorId);
        if (subs === undefined || subs.size === 0) return;
        const stateSnapshot = this.#computeActorState(actorId, extra);
        const sig = JSON.stringify(stateSnapshot);
        if (this.#lastNotifiedStateSignature.get(actorId) === sig) {
            return;
        }
        this.#lastNotifiedStateSignature.set(actorId, sig);
        for (const sub of subs) {
            if (sub.onState !== undefined) {
                void Promise.resolve(sub.onState(stateSnapshot)).catch(() => undefined);
            }
        }
    }

    #broadcastAllActorStates(extra?: { readonly hibernating?: ServiceHibernatingNotification | null }): void {
        for (const actorId of this.#subscriptions.keys()) {
            this.#notifyActorState(actorId, extra);
        }
    }

    #matchesBoundSession(incomingSessionId: string | undefined): boolean {
        if (incomingSessionId === undefined) return true;
        if (this.#boundSessionId === null) {
            return this.#options.sessionId === undefined || incomingSessionId === this.#options.sessionId;
        }
        if (incomingSessionId === this.#boundSessionId || incomingSessionId === this.#options.sessionId) {
            return true;
        }
        const boundSuffix = this.#boundSessionId.includes("#")
            ? this.#boundSessionId.slice(this.#boundSessionId.indexOf("#") + 1)
            : this.#boundSessionId;
        const incomingSuffix = incomingSessionId.includes("#")
            ? incomingSessionId.slice(incomingSessionId.indexOf("#") + 1)
            : incomingSessionId;
        return boundSuffix === incomingSuffix;
    }

    #gateMatchesActor(gate: ElicitationGateController, actorId: string): boolean {
        if (!this.#matchesBoundSession(gate.sessionId)) return false;
        const targetId = extractGateTargetActorId(gate);
        if (targetId !== undefined) {
            return actorsMatch(targetId, actorId);
        }
        // Untargeted elicitations route only when a single direct actor is subscribed on this controller.
        return this.#subscriptions.size === 1 && this.#subscriptions.has(actorId);
    }

    async #handleElicitationGate(gate: ElicitationGateController): Promise<void> {
        if (!this.#matchesBoundSession(gate.sessionId)) return;
        this.#watchGateSettlement(gate);
        for (const [actorId, subs] of this.#subscriptions) {
            if (!this.#gateMatchesActor(gate, actorId)) continue;
            this.#notifyActorState(actorId);
            for (const sub of subs) {
                if (sub.onElicitation !== undefined) {
                    await sub.onElicitation(gate);
                }
            }
            this.#notifyActorState(actorId);
        }
    }

    async #handleSessionUpdate(notification: UpdateSessionNotification): Promise<void> {
        if (!this.#matchesBoundSession(notification.sessionId)) return;
        const { update } = notification;
        const plurnk = extractPlurnkRecord(update._meta);

        if (SessionUpdate.isUserMessageChunk(update) || SessionUpdate.isAgentMessageChunk(update)) {
            const role: "user" | "agent" = SessionUpdate.isUserMessageChunk(update) ? "user" : "agent";
            const rawId =
                typeof update.messageId === "string" && update.messageId.length > 0
                    ? update.messageId
                    : typeof plurnk?.coordinate === "string" && plurnk.coordinate.length > 0
                      ? plurnk.coordinate
                      : null;
            if (rawId !== null) {
                if (role === "user") {
                    const userProfile = parseActorProfileValue(plurnk?.actorProfile);
                    if (userProfile !== undefined) {
                        this.#ensureKnownMessageIdSet(userProfile.id).add(rawId);
                    }
                }
                const chunkKey = `${role}:${rawId}`;
                const updated = applyChunkToMutable(
                    this.#pendingChunks.get(chunkKey),
                    role,
                    rawId,
                    update.content,
                    plurnk,
                );
                this.#pendingChunks.set(chunkKey, updated);
                this.#recordReplyForPendingSends(freezeMutableMessage(updated));
            }

            for (const [actorId, subs] of this.#subscriptions) {
                const knownIds = this.#ensureKnownMessageIdSet(actorId);
                const matchesUser = role === "user" && rawId !== null && knownIds.has(rawId);
                if (!matchesUser && !plurnkMetaMatchesActor(plurnk, actorId, knownIds)) {
                    continue;
                }
                for (const sub of subs) {
                    if (sub.onChunk !== undefined) {
                        await sub.onChunk(update);
                    }
                }
            }
            return;
        }

        if (update.sessionUpdate === "cursor_update") {
            const anchor = isRecord(update.anchor) ? update.anchor : null;
            if (
                anchor !== null &&
                (anchor.type === "user_message" || anchor.type === "agent_message") &&
                typeof anchor.messageId === "string"
            ) {
                const role: "user" | "agent" = anchor.type === "user_message" ? "user" : "agent";
                const chunkKey = `${role}:${anchor.messageId}`;
                const assembled = this.#pendingChunks.get(chunkKey);
                if (assembled !== undefined) {
                    this.#pendingChunks.delete(chunkKey);
                    const message = freezeMutableMessage(assembled);
                    this.#recordReplyForPendingSends(message);
                    await this.#deliverAssembledMessage(message);
                }
            }
            return;
        }

        if (update.sessionUpdate === "replay_complete") {
            for (const [chunkKey, assembled] of [...this.#pendingChunks.entries()]) {
                this.#pendingChunks.delete(chunkKey);
                const message = freezeMutableMessage(assembled);
                this.#recordReplyForPendingSends(message);
                await this.#deliverAssembledMessage(message);
            }
            return;
        }

        if (update.sessionUpdate === "notice") {
            const rawNotice = isRecord(plurnk?.notice) ? plurnk.notice : null;
            const rawUpdate: unknown = update;
            const updateRec = isRecord(rawUpdate) ? rawUpdate : {};
            const severity = typeof updateRec.severity === "string" ? updateRec.severity : undefined;
            const level =
                typeof updateRec.level === "string"
                    ? updateRec.level
                    : typeof rawNotice?.level === "string"
                      ? rawNotice.level
                      : undefined;
            if (severity === "error" || level === "error") {
                const existingProblem = extractTerminalProblem(update._meta);
                const detail =
                    existingProblem?.detail ??
                    (typeof updateRec.description === "string" && updateRec.description.trim().length > 0
                        ? updateRec.description.trim()
                        : typeof rawNotice?.message === "string" && rawNotice.message.trim().length > 0
                          ? rawNotice.message.trim()
                          : typeof updateRec.title === "string" && updateRec.title.trim().length > 0
                            ? updateRec.title.trim()
                            : "Session error notice.");
                const noticeProblem =
                    existingProblem ?? Problems.create("acp", "session-error-notice", 500, detail);
                const noticeLoopId = typeof plurnk?.loopId === "number" ? plurnk.loopId : null;
                const hasNoticeActorAttribution =
                    plurnk !== null &&
                    (plurnk.actorProfile !== undefined ||
                        (Array.isArray(plurnk.actorProfiles) && plurnk.actorProfiles.length > 0) ||
                        typeof plurnk.inReplyTo === "string" ||
                        (Array.isArray(plurnk.repliedToMessageIds) && plurnk.repliedToMessageIds.length > 0) ||
                        typeof plurnk.actor === "string");

                const affectedActorIds = new Set<string>();
                for (const pending of this.#inFlightSends.values()) {
                    const knownIds = this.#ensureKnownMessageIdSet(pending.actor.id);
                    const matchesPending =
                        plurnkMetaMatchesActor(plurnk, pending.actor.id, knownIds) ||
                        (noticeLoopId !== null && pending.admittedLoopId === noticeLoopId) ||
                        (!hasNoticeActorAttribution && noticeLoopId === null);
                    if (matchesPending) {
                        pending.lastNoticeProblem = noticeProblem;
                        affectedActorIds.add(pending.actor.id);
                    }
                }
                for (const actorId of this.#subscriptions.keys()) {
                    const knownIds = this.#ensureKnownMessageIdSet(actorId);
                    if (
                        plurnkMetaMatchesActor(plurnk, actorId, knownIds) ||
                        (!hasNoticeActorAttribution &&
                            (this.#hasActiveOpenMessageForActor(actorId) ||
                                (this.#inFlightSends.size === 0 && this.#subscriptions.size === 1)))
                    ) {
                        affectedActorIds.add(actorId);
                    }
                }
                for (const actorId of affectedActorIds) {
                    this.#actorLastProblem.set(actorId, noticeProblem);
                    this.#actorLastError.set(actorId, noticeProblem.detail);
                    this.#notifyActorState(actorId);
                }
            }
            return;
        }

        if (update.sessionUpdate === "_plurnk_telemetry") {
            if (this.#syncOpenMessagesFromPlurnk(plurnk)) {
                const activeIds = new Set(
                    this.#openMessages
                        .filter((item) => isActiveOpenMessageLifecycle(item.lifecycle))
                        .map((item) => item.id)
                        .filter((id): id is string => typeof id === "string"),
                );
                for (const pending of [...this.#inFlightSends.values()]) {
                    if (activeIds.has(pending.messageId)) {
                        pending.seenInOpenMessages = true;
                    } else if (
                        (pending.seenInOpenMessages || pending.replyIds.length > 0) &&
                        !this.#hasUnflushedReplyChunk(pending) &&
                        !this.#isPendingStillOpen(pending)
                    ) {
                        pending.settle({ stopReason: "end_turn" });
                    }
                }
                this.#broadcastAllActorStates();
            }
            return;
        }

        if (update.sessionUpdate === "state_update") {
            const stateObj = isRecord(update.state) ? update.state : null;
            const rawState = typeof update.state === "string" ? update.state : stateObj?.state;
            const statePlurnk = plurnk ?? (stateObj !== null ? extractPlurnkRecord(stateObj._meta) : null);
            this.#syncOpenMessagesFromPlurnk(statePlurnk);

            if (rawState === "running" || rawState === "requires_action" || rawState === "idle") {
                this.#sessionLifecycle = rawState;
                if (rawState === "idle") {
                    const candidateStop =
                        "stopReason" in update && isStopReason(update.stopReason)
                            ? update.stopReason
                            : stateObj !== null && isStopReason(stateObj.stopReason)
                              ? stateObj.stopReason
                              : null;
                    const stopReason = candidateStop;
                    const termProblem =
                        extractTerminalProblem(update._meta) ??
                        (stateObj !== null ? extractTerminalProblem(stateObj._meta) : undefined) ??
                        null;
                    const terminalRec = isRecord(statePlurnk?.terminal) ? statePlurnk.terminal : null;
                    const terminalLoopId =
                        typeof terminalRec?.loopId === "number"
                            ? terminalRec.loopId
                            : typeof statePlurnk?.loopId === "number"
                              ? statePlurnk.loopId
                              : null;
                    const stateActorProfile = parseActorProfileValue(statePlurnk?.actorProfile);
                    this.#lastStopReason = stopReason;
                    this.#lastProblem = termProblem;
                    if (terminalLoopId !== null) {
                        this.#lastTerminalLoopId = terminalLoopId;
                    }
                    for (const [provId, prov] of [...this.#provisionalWakingMessages.entries()]) {
                        if (
                            terminalLoopId === null ||
                            prov.item.loopId === undefined ||
                            terminalLoopId >= prov.item.loopId
                        ) {
                            this.#provisionalWakingMessages.delete(provId);
                        }
                    }

                    if (stopReason !== null) {
                        // Flush any buffered chunks before settling waiting sends
                        for (const [chunkKey, assembled] of [...this.#pendingChunks.entries()]) {
                            this.#pendingChunks.delete(chunkKey);
                            const message = freezeMutableMessage(assembled);
                            this.#recordReplyForPendingSends(message);
                            await this.#deliverAssembledMessage(message);
                        }
                        for (const pending of [...this.#inFlightSends.values()]) {
                            if (this.#isPendingStillOpen(pending)) {
                                continue;
                            }
                            if (
                                terminalLoopId !== null &&
                                pending.admittedLoopId !== null &&
                                terminalLoopId < pending.admittedLoopId
                            ) {
                                continue;
                            }
                            if (
                                stateActorProfile !== undefined &&
                                !actorsMatch(stateActorProfile, pending.actor.id) &&
                                terminalLoopId === null
                            ) {
                                continue;
                            }
                            if (
                                pending.replyIds.length > 0 ||
                                stopReason === "cancelled" ||
                                stopReason === "error" ||
                                stopReason === "refusal" ||
                                stopReason === "max_turn_requests" ||
                                pending.admittedLoopId !== null
                            ) {
                                pending.settle({
                                    stopReason,
                                    ...(termProblem !== null ? { problem: termProblem } : {}),
                                });
                            }
                        }
                    }
                }
                this.#broadcastAllActorStates();
            }
        }
    }

    #hasUnflushedReplyChunk(pending: PendingSendTurn): boolean {
        for (const id of pending.replyIds) {
            if (this.#pendingChunks.has(`agent:${id}`)) {
                return true;
            }
        }
        return false;
    }

    #recordReplyForPendingSends(message: ActorThreadMessage): void {
        if (message.role !== "agent") return;
        if (message.op === "done" || message.op === "fail") {
            for (const [msgId, observer] of this.#inFlightPromptObservers) {
                if (
                    message.inReplyTo === msgId ||
                    message.repliedToMessageIds?.includes(msgId) === true
                ) {
                    observer.sawTerminalReply = true;
                }
            }
            for (const [provId] of [...this.#provisionalWakingMessages.entries()]) {
                if (
                    message.inReplyTo === provId ||
                    message.repliedToMessageIds?.includes(provId) === true
                ) {
                    this.#provisionalWakingMessages.delete(provId);
                }
            }
        }
        for (const pending of this.#inFlightSends.values()) {
            const matchesByMessageId =
                message.inReplyTo === pending.messageId ||
                message.repliedToMessageIds?.includes(pending.messageId) === true;
            const matchesByLoopAndActor =
                pending.admittedLoopId !== null &&
                message.loopId === pending.admittedLoopId &&
                ((Array.isArray(message.actorProfiles) &&
                    message.actorProfiles.some((p) => actorsMatch(p, pending.actor.id))) ||
                    (message.actorProfile !== undefined &&
                        actorsMatch(message.actorProfile, pending.actor.id)));
            if (!matchesByMessageId && !matchesByLoopAndActor) {
                continue;
            }
            if (!pending.repliesById.has(message.messageId)) {
                pending.replyIds.push(message.messageId);
            }
            pending.repliesById.set(message.messageId, message);
        }
    }

    async #deliverAssembledMessage(message: ActorThreadMessage): Promise<void> {
        const revisionSig = `${message.role}:${message.messageId}:${message.contentBlocks.length}:${message.text.length}`;
        if (this.#deliveredMessageRevisions.get(`${message.role}:${message.messageId}`) === revisionSig) {
            return;
        }
        this.#deliveredMessageRevisions.set(`${message.role}:${message.messageId}`, revisionSig);

        for (const [actorId, subs] of this.#subscriptions) {
            const knownIds = this.#ensureKnownMessageIdSet(actorId);
            if (!messageMatchesActor(message, actorId, knownIds)) continue;
            for (const sub of subs) {
                if (sub.onMessage !== undefined) {
                    await sub.onMessage(message);
                }
            }
        }
    }
}

export const createActorSession = (
    client: PlurnkAcpClient,
    options?: PlurnkActorSessionOptions,
): PlurnkActorSession => new PlurnkActorSession(client, options);
