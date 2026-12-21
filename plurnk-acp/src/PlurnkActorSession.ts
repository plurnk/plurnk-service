// {§acp-daemon-client} {§acp-actor-session} {§acp-actor-isolation}
// Runtime-neutral multiplexed actor-thread controller for browser SPAs, BFFs, and messaging bridges.
import {
    ContentBlock,
    SessionUpdate,
    type ContentBlock as AcpContentBlock,
    type PromptRequest,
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
    readonly pendingSends: number;
    readonly stopReason?: ActorStopReason | null;
    readonly hibernating?: ServiceHibernatingNotification | null;
    readonly problem?: ProblemDetails | null;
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
    readonly outputSchema?: Readonly<Record<string, unknown>>;
    readonly reply?: boolean;
    readonly wake?: boolean;
    readonly waitForReply?: boolean;
    readonly delegateActor?: boolean;
    readonly signal?: AbortSignal;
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
    readonly create?: boolean;
    readonly delegateActor?: boolean;
    readonly projection?: "all" | "messages";
    readonly closeClientOnDispose?: boolean;
}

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
    readonly promise: Promise<ActorSendResult>;
    admittedLoopId: number | null;
    resource?: string;
    seenInOpenMessages: boolean;
    readonly replyIds: string[];
    readonly repliesById: Map<string, ActorThreadMessage>;
    readonly settle: (outcome: {
        readonly stopReason: ActorStopReason | null;
        readonly problem?: ProblemDetails;
    }) => void;
    readonly reject: (err: unknown) => void;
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
    if (msg.actorProfile !== undefined && actorsMatch(msg.actorProfile, actorId)) {
        return true;
    }
    if (msg.actorProfiles?.some((p) => actorsMatch(p, actorId)) === true) {
        return true;
    }
    if (msg.actor !== undefined && actorsMatch(msg.actor, actorId)) {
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
    const profile = parseActorProfileValue(plurnk.actorProfile);
    if (profile !== undefined && actorsMatch(profile, actorId)) {
        return true;
    }
    if (
        Array.isArray(plurnk.actorProfiles) &&
        plurnk.actorProfiles.some((raw) => {
            const p = parseActorProfileValue(raw);
            return p !== undefined && actorsMatch(p, actorId);
        })
    ) {
        return true;
    }
    for (const key of ["target", "address", "source"] as const) {
        const uri = plurnk[key];
        if (typeof uri === "string" && extractExteriorActorId(uri) === actorId) {
            return true;
        }
    }
    if (typeof plurnk.actor === "string" && actorsMatch(plurnk.actor, actorId)) {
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
    readonly #pendingChunks = new Map<string, MutableThreadMessage>();
    readonly #deliveredMessageRevisions = new Map<string, string>();
    readonly #unsubscribers: Array<() => void> = [];

    #boundSessionId: string | null = null;
    #openPromise: Promise<string> | null = null;
    #closed = false;
    #sessionLifecycle: ActorLifecycleState = "idle";
    #lastStopReason: ActorStopReason | null = null;
    #lastProblem: ProblemDetails | null = null;

    constructor(client: PlurnkAcpClient, options: PlurnkActorSessionOptions = {}) {
        this.#client = client;
        this.#options = options;

        this.#unsubscribers.push(
            client.onSessionUpdate((notification) => this.#handleSessionUpdate(notification)),
            client.onElicitationGate((gate) => this.#handleElicitationGate(gate)),
            client.onHibernating((hib) => {
                this.#sessionLifecycle = "hibernating";
                this.#broadcastAllActorStates({ hibernating: hib });
            }),
            client.onDisconnect(({ hibernating }) => {
                this.#sessionLifecycle = hibernating !== null ? "hibernating" : "disconnected";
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
            const cwd = this.#options.cwd ?? "/";
            const projection = this.#options.projection ?? "messages";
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
                this.#boundSessionId = canonical;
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
                projection,
            });
            this.#boundSessionId = ensured.sessionId;
            return ensured.sessionId;
        })();
        try {
            return await this.#openPromise;
        } finally {
            this.#openPromise = null;
        }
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

        if (handlers.onElicitation !== undefined) {
            for (const gate of this.#client.activeElicitationGates) {
                if (!gate.settled && this.#gateMatchesActor(gate, profile.id)) {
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
        return {
            sessionId: res.session,
            actor: profile,
            messages,
            updates: res.updates,
            history: res.history,
        };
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
        const waitForReply = options.waitForReply ?? effectiveReply;
        const shouldDelegateActor = options.delegateActor ?? this.#options.delegateActor ?? true;

        this.#ensureKnownMessageIdSet(profile.id).add(messageId);

        const deferred = Promise.withResolvers<ActorSendResult>();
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
            promise: deferred.promise,
            admittedLoopId: null,
            seenInOpenMessages: false,
            replyIds: [],
            repliesById: new Map(),
            settle: ({ stopReason, problem }) => {
                if (settled) return;
                settled = true;
                finishPending();
                const replies = pending.replyIds
                    .map((id) => pending.repliesById.get(id))
                    .filter((m): m is ActorThreadMessage => m !== undefined);
                const lastReply = replies.at(-1);
                deferred.resolve({
                    sessionId: this.#boundSessionId ?? this.#options.sessionId ?? "",
                    actor: profile,
                    messageId,
                    loopId: pending.admittedLoopId,
                    ...(pending.resource !== undefined ? { resource: pending.resource } : {}),
                    stopReason,
                    replies,
                    ...(lastReply !== undefined && Object.hasOwn(lastReply, "data") ? { data: lastReply.data } : {}),
                    ...(lastReply?.status !== undefined ? { status: lastReply.status } : {}),
                    ...(problem !== undefined ? { problem } : {}),
                });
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

        try {
            if (this.#client.hibernating !== null) {
                await this.#client.wake();
            }
            const targetSessionId = await this.open();
            const plurnkMeta: Record<string, unknown> = {
                messageId,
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
            const promptRes = await this.#client.prompt({
                sessionId: targetSessionId,
                ...(options.idempotencyKey !== undefined ? { idempotencyKey: options.idempotencyKey } : {}),
                prompt: blocks,
                _meta: { plurnk: plurnkMeta },
            });
            const resPlurnk = extractPlurnkRecord(promptRes._meta);
            pending.admittedLoopId = typeof resPlurnk?.loopId === "number" ? resPlurnk.loopId : null;
            if (typeof resPlurnk?.resource === "string") {
                pending.resource = resPlurnk.resource;
            }
            if (!waitForReply) {
                return {
                    sessionId: targetSessionId,
                    actor: profile,
                    messageId: promptRes.messageId ?? messageId,
                    loopId: pending.admittedLoopId,
                    ...(pending.resource !== undefined ? { resource: pending.resource } : {}),
                    stopReason: null,
                    replies: [],
                };
            }
            if (
                pending.replyIds.some((id) => {
                    const op = pending.repliesById.get(id)?.op;
                    return op === "done" || op === "fail";
                }) &&
                this.#sessionLifecycle === "idle"
            ) {
                pending.settle({
                    stopReason: this.#lastStopReason ?? "end_turn",
                    ...(this.#lastProblem !== null ? { problem: this.#lastProblem } : {}),
                });
            }
            return await pending.promise;
        } catch (err) {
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
        this.#pendingChunks.clear();
        this.#subscriptions.clear();
        if (this.#options.closeClientOnDispose === true) {
            this.#client.close();
        }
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

    #notifyActorState(actorId: string, extra?: { readonly hibernating?: ServiceHibernatingNotification | null }): void {
        const subs = this.#subscriptions.get(actorId);
        if (subs === undefined || subs.size === 0) return;
        const pendingSends = this.#pendingCountForActor(actorId);
        const stateSnapshot: ActorThreadState = {
            state: this.#sessionLifecycle,
            pendingSends,
            ...(this.#lastStopReason !== null ? { stopReason: this.#lastStopReason } : {}),
            ...(extra?.hibernating !== undefined
                ? { hibernating: extra.hibernating }
                : this.#client.hibernating !== null
                  ? { hibernating: this.#client.hibernating }
                  : {}),
            ...(this.#lastProblem !== null ? { problem: this.#lastProblem } : {}),
        };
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
        for (const [actorId, subs] of this.#subscriptions) {
            if (!this.#gateMatchesActor(gate, actorId)) continue;
            for (const sub of subs) {
                if (sub.onElicitation !== undefined) {
                    await sub.onElicitation(gate);
                }
            }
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

        if (update.sessionUpdate === "_plurnk_telemetry") {
            const statusRec = isRecord(plurnk?.status) ? plurnk.status : null;
            if (statusRec !== null && Array.isArray(statusRec.openMessages)) {
                const openIds = new Set(
                    statusRec.openMessages
                        .map((item) => (isRecord(item) && typeof item.id === "string" ? item.id : null))
                        .filter((id): id is string => id !== null),
                );
                for (const pending of [...this.#inFlightSends.values()]) {
                    if (openIds.has(pending.messageId)) {
                        pending.seenInOpenMessages = true;
                    } else if (
                        (pending.seenInOpenMessages || pending.replyIds.length > 0) &&
                        pending.replyIds.length > 0 &&
                        !this.#hasUnflushedReplyChunk(pending)
                    ) {
                        pending.settle({ stopReason: "end_turn" });
                    }
                }
            }
            return;
        }

        if (update.sessionUpdate === "state_update") {
            const stateObj = isRecord(update.state) ? update.state : null;
            const rawState = typeof update.state === "string" ? update.state : stateObj?.state;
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
                    this.#lastStopReason = stopReason;
                    this.#lastProblem = termProblem;

                    if (stopReason !== null) {
                        // Flush any buffered chunks before settling waiting sends
                        for (const [chunkKey, assembled] of [...this.#pendingChunks.entries()]) {
                            this.#pendingChunks.delete(chunkKey);
                            const message = freezeMutableMessage(assembled);
                            this.#recordReplyForPendingSends(message);
                            await this.#deliverAssembledMessage(message);
                        }
                        for (const pending of [...this.#inFlightSends.values()]) {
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
        for (const pending of this.#inFlightSends.values()) {
            const matchesByMessageId =
                message.inReplyTo === pending.messageId ||
                message.repliedToMessageIds?.includes(pending.messageId) === true;
            const matchesByLoopAndActor =
                pending.admittedLoopId !== null &&
                message.loopId === pending.admittedLoopId &&
                (message.actorProfile !== undefined
                    ? actorsMatch(message.actorProfile, pending.actor.id)
                    : message.actorProfiles?.some((p) => actorsMatch(p, pending.actor.id)) === true);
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
