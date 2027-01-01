import type { ExteriorActorProfile } from "./ActorIdentity.ts";
import type {
    ApplicationLoopPacket,
    ApplicationOverviewSession,
    ApplicationOverviewWorkspace,
    ApplicationSessionArchiving,
    ApplicationSessionDeletion,
    ApplicationSessionKind,
    ApplicationSessionOrigin,
    ApplicationSessionReply,
    ApplicationSessionTitling,
    ApplicationWorkspaceArchiving,
    ApplicationWorkspaceDeletion,
    LogEntryWire,
    ProposalDecision,
    SessionVisibility,
} from "./Application.ts";
import { isRecord, isSafeInteger } from "./guards.ts";
import type { LoopLifecycle } from "./LoopLifecycle.ts";
import type {
    ClientEntryChannel,
    ClientInteractionProjection,
    FunctionalityPreparationActivity,
    ModelRoute,
    Notice,
    OperationResult,
    ProposalProjection,
} from "./types.ts";
import type { DaemonNotificationEnvelope, ProviderAccounting } from "./types.generated.ts";

/**
 * {§application-session-observation} {§notifications} The closed alphabet of 25 discrete Watch transition events
 * emitted across `ApplicationPort.subscribeToEvents`, retained in the Watch replay buffer, and streamed over `GET /notifications`.
 */
export const DAEMON_NOTIFICATION_EVENTS = Object.freeze([
    "xyz.plurnk.workspace.created",
    "xyz.plurnk.workspace.renamed",
    "xyz.plurnk.workspace.archived",
    "xyz.plurnk.workspace.deleted",
    "xyz.plurnk.workspace.file-changed",
    "xyz.plurnk.workspace.entry-changed",
    "xyz.plurnk.schedule.changed",
    "xyz.plurnk.storage.changed",
    "xyz.plurnk.service.hibernating",
    "xyz.plurnk.config.changed",
    "xyz.plurnk.functionality.changed",
    "xyz.plurnk.session.created",
    "xyz.plurnk.session.archived",
    "xyz.plurnk.session.deleted",
    "xyz.plurnk.session.titled",
    "xyz.plurnk.session.policy",
    "xyz.plurnk.session.replied",
    "xyz.plurnk.loop.started",
    "xyz.plurnk.loop.parked",
    "xyz.plurnk.loop.proposal",
    "xyz.plurnk.loop.interaction",
    "xyz.plurnk.loop.gate-settled",
    "xyz.plurnk.loop.terminated",
    "xyz.plurnk.stream.concluded",
    "xyz.plurnk.notice.event",
] as const);

export type DaemonNotificationEvent = (typeof DAEMON_NOTIFICATION_EVENTS)[number];

const DAEMON_NOTIFICATION_EVENT_SET: ReadonlySet<string> = new Set(DAEMON_NOTIFICATION_EVENTS);

export const isDaemonNotificationEvent = (value: unknown): value is DaemonNotificationEvent =>
    typeof value === "string" && DAEMON_NOTIFICATION_EVENT_SET.has(value);

/**
 * {§application-session-observation} {§notifications} Watch transport control events emitted by `GET /notifications`
 * (`xyz.plurnk.notifications.snapshot` in Watch mode; `xyz.plurnk.notifications.resync` in `?since=now` tail mode).
 */
export const DAEMON_NOTIFICATION_CONTROL_EVENTS = Object.freeze([
    "xyz.plurnk.notifications.snapshot",
    "xyz.plurnk.notifications.resync",
] as const);

export type DaemonNotificationControlEvent = (typeof DAEMON_NOTIFICATION_CONTROL_EVENTS)[number];

/**
 * {§application-session-observation} {§notifications} Every `event:` frame name valid on `GET /notifications`.
 */
export const DAEMON_NOTIFICATION_STREAM_EVENTS = Object.freeze([
    ...DAEMON_NOTIFICATION_EVENTS,
    ...DAEMON_NOTIFICATION_CONTROL_EVENTS,
] as const);

export type DaemonNotificationStreamEvent = (typeof DAEMON_NOTIFICATION_STREAM_EVENTS)[number];

const DAEMON_NOTIFICATION_STREAM_EVENT_SET: ReadonlySet<string> = new Set(DAEMON_NOTIFICATION_STREAM_EVENTS);

export const isDaemonNotificationStreamEvent = (value: unknown): value is DaemonNotificationStreamEvent =>
    typeof value === "string" && DAEMON_NOTIFICATION_STREAM_EVENT_SET.has(value);

/**
 * {§application-session-observation} In-process journal, sub-turn streaming, and telemetry callbacks
 * consumed by exterior protocol adapters (`plurnk-acp`, `plurnk-mcp`), never buffered or streamed on `GET /notifications`.
 */
export const APPLICATION_RUNTIME_STREAM_EVENTS = Object.freeze([
    "log/entry",
    "workspace/preparation",
    "loop/packet",
    "stream/event",
    "reasoning/event",
    "runtime/telemetry",
] as const);

export type ApplicationRuntimeStreamEvent = (typeof APPLICATION_RUNTIME_STREAM_EVENTS)[number];

const APPLICATION_RUNTIME_STREAM_EVENT_SET: ReadonlySet<string> = new Set(APPLICATION_RUNTIME_STREAM_EVENTS);

export const isApplicationRuntimeStreamEvent = (value: unknown): value is ApplicationRuntimeStreamEvent =>
    typeof value === "string" && APPLICATION_RUNTIME_STREAM_EVENT_SET.has(value);

/**
 * {§notifications} Classifies internal turn/lifecycle/derivation/progress telemetry notices that belong
 * on `ApplicationPort.subscribeToRuntimeStream` (`runtime/telemetry`) rather than public `notice/event`.
 */
export const isRuntimeTelemetryNotice = (notice: Notice): boolean => {
    if (
        notice.source === "engine:lifecycle" ||
        notice.source === "engine:derivation" ||
        notice.source === "engine:emission"
    ) {
        return true;
    }
    if (
        notice.source === "engine:turn" &&
        (notice.kind === "turn_queued" ||
            notice.kind === "turn_awaiting_model" ||
            notice.kind === "turn_generated" ||
            notice.kind === "results_pending")
    ) {
        return true;
    }
    if (notice.source.startsWith("exec:") && typeof (notice as Record<string, unknown>).percent === "number") {
        return true;
    }
    return typeof notice.message !== "string" || notice.message.trim().length === 0;
};

export interface WorkspaceCreatedNotification {
    readonly id: number;
    readonly name: string;
    readonly projectRoot: string | null;
    readonly projectLabel: string | null;
}

export interface WorkspaceRenamedNotification {
    readonly id: number;
    readonly name: string;
}

export type WorkspaceArchivedNotification = ApplicationWorkspaceArchiving;

export type WorkspaceDeletedNotification = ApplicationWorkspaceDeletion;

export type WorkspaceFileChangedNotification = Extract<DaemonNotificationEnvelope, { readonly type: "xyz.plurnk.workspace.file-changed" }>["data"];
export type WorkspaceFileChangeSource = WorkspaceFileChangedNotification["source"];
export type WorkspaceFileChangeEvent = WorkspaceFileChangedNotification["event"];

export type WorkspaceEntryChangedNotification = Extract<DaemonNotificationEnvelope, { readonly type: "xyz.plurnk.workspace.entry-changed" }>["data"];
export type WorkspaceEntryChangeSource = WorkspaceEntryChangedNotification["source"];
export type WorkspaceEntryChangeEvent = WorkspaceEntryChangedNotification["event"];

export type ScheduleChangedNotification = Extract<DaemonNotificationEnvelope, { readonly type: "xyz.plurnk.schedule.changed" }>["data"];
export type ScheduleChangeEvent = ScheduleChangedNotification["event"];

export type StorageChangedNotification = Extract<DaemonNotificationEnvelope, { readonly type: "xyz.plurnk.storage.changed" }>["data"];

export type ServiceHibernatingNotification = Extract<DaemonNotificationEnvelope, { readonly type: "xyz.plurnk.service.hibernating" }>["data"];
export interface WorkspacePreparationNotification {
    readonly workspaceId: number;
    readonly preparation: readonly FunctionalityPreparationActivity[];
}

export interface ConfigChangedNotification {
    readonly workspaceId: number | null;
    readonly scope: "service" | "workspace";
    readonly key: string;
}

export interface FunctionalityChangedNotification {
    readonly workspaceId: number | null;
    readonly sessionId: number | null;
    readonly family: string;
}

export interface SessionCreatedNotification {
    readonly id: number;
    readonly workspaceId: number;
    readonly workspaceName: string;
    readonly projectRoot: string | null;
    readonly projectLabel: string | null;
    readonly name: string;
    readonly parentSessionId: number | null;
    readonly origin: ApplicationSessionOrigin;
    readonly kind: ApplicationSessionKind;
    readonly lifecycle: LoopLifecycle;
    readonly persona?: string | null;
    readonly visibility?: SessionVisibility;
    readonly capabilityScope?: readonly string[] | null;
}

export type SessionArchivedNotification = ApplicationSessionArchiving;

export type SessionDeletedNotification = ApplicationSessionDeletion;

export type SessionTitledNotification = ApplicationSessionTitling;

export interface SessionPolicyNotification {
    readonly sessionId: number;
    readonly model: ModelRoute | null;
    readonly childModel: ModelRoute | null;
    readonly persona?: string | null;
    readonly visibility?: SessionVisibility;
    readonly capabilityScope?: readonly string[] | null;
}

export interface SessionRepliedAttachment {
    readonly uri: string;
    readonly name: string;
    readonly mimeType: string;
    readonly contentHash: string;
    readonly target?: string;
}

export interface SessionRepliedNotification {
    readonly workspaceId?: number;
    readonly sessionId: number;
    readonly workspaceName: string;
    readonly sessionName: string;
    readonly loopId: number;
    readonly loopSeq: number;
    readonly op: "send" | "done" | "fail";
    readonly origin?: ApplicationSessionOrigin;
    readonly target?: string;
    readonly uri: string;
    readonly reply: ApplicationSessionReply;
    readonly hasData?: boolean;
    readonly attachments?: readonly SessionRepliedAttachment[];
    readonly repliedToActors?: readonly ExteriorActorProfile[];
    readonly repliedToMessageIds?: readonly string[];
    readonly originMessageId?: string;
}

export type LoopPacketNotification = ApplicationLoopPacket;

// {§methods-invocation} The row exactly as core sends it over the in-process runtime stream.
export interface LogEntryNotification {
    readonly entry: LogEntryWire;
}

export interface LoopStartedNotification {
    readonly sessionId: number;
    readonly loopId: number;
    readonly loopSeq: number;
    readonly opening?: string;
    readonly session?: ApplicationOverviewSession;
    readonly actor?: ExteriorActorProfile;
    readonly actors?: readonly ExteriorActorProfile[];
}

export interface LoopParkedNotification {
    readonly sessionId: number;
    readonly loopId: number;
    readonly loopSeq: number;
    readonly status: 202;
}

export type ProposalNotification = ProposalProjection;

export type LoopInteractionNotification = ClientInteractionProjection;

export type LoopGateSettledNotification =
    | {
          readonly kind: "proposal";
          readonly sessionId: number;
          readonly loopId: number;
          readonly logEntryId: number;
          readonly decision: ProposalDecision;
          readonly outcome: string;
          readonly resolvedBy?: ExteriorActorProfile;
      }
    | {
          readonly kind: "interaction";
          readonly sessionId: number;
          readonly loopId: number;
          readonly interactionId: number;
          readonly action: "accept" | "decline" | "cancel";
      };

export interface StreamEventNotification {
    readonly entryId: number;
    readonly sessionId: number;
    readonly target: string;
    readonly channel: string;
    readonly state: ClientEntryChannel["state"];
    readonly contentLength: number;
    readonly loopSeq?: number;
    readonly turnSeq?: number;
    readonly sequence?: number;
    readonly mimetype?: string;
}

export interface StreamConcludedNotification {
    readonly sessionId: number;
    readonly entryId: number;
    readonly target: string;
    readonly subscriptionId: number;
    readonly result: OperationResult;
    readonly scheme: string;
    readonly summary: string;
    readonly wakeAction: string;
    readonly loopSeq?: number;
    readonly turnSeq?: number;
    readonly sequence?: number;
}

export type ReasoningEventNotification = {
    readonly sessionId: number;
    readonly loopId: number;
    readonly turnId: number;
    readonly loopSeq: number;
    readonly turnSeq: number;
    readonly modelCallId: number;
    readonly requestSequence: number;
} & (
    | { readonly phase: "start" | "end" }
    | { readonly phase: "content"; readonly delta: string }
);

export interface NoticeEventNotification {
    readonly sessionId: number | null;
    readonly loopId: number;
    readonly notice: Notice;
}

export interface TerminatedNotification {
    readonly sessionId: number;
    readonly loopId: number;
    // {§notifications} — the loop's number among its session's loops.
    readonly loopSeq: number;
    readonly result: OperationResult;
    readonly hitMaxTurns: boolean;
    readonly turnIds: number[];
    readonly attributions: string[];
    // {§notifications} — when the loop concluded, Unix milliseconds.
    readonly terminatedAt: number;
    readonly usage: {
        readonly accounting: ProviderAccounting;
        readonly curationWeight: number | null;
        readonly curationBudget: number | null;
        readonly contextTokens: number | null;
        readonly contextCapacity: number | null;
        readonly meta: Record<string, unknown>;
    };
}

export interface NotificationsSnapshotPayload {
    readonly reason: "initial" | "restarted" | "evicted" | "malformed";
    readonly epoch: string;
    readonly latestId: number;
    readonly workspaces: readonly ApplicationOverviewWorkspace[];
    readonly sessions: readonly ApplicationOverviewSession[];
    readonly proposals: readonly ProposalProjection[];
    readonly interactions: readonly ClientInteractionProjection[];
    readonly omitted: number;
}

export interface NotificationsResyncPayload {
    readonly reason: "restarted" | "evicted" | "malformed";
    readonly epoch: string;
    readonly latestId: number;
}

export type NotificationReplayResult =
    | {
          readonly status: "ok";
          readonly epoch: string;
          readonly latestId: number;
          readonly events: readonly DaemonNotification[];
      }
    | {
          readonly status: "resync";
          readonly resync: NotificationsResyncPayload;
      };

export interface DaemonNotificationPayloadMap {
    readonly "xyz.plurnk.workspace.created": WorkspaceCreatedNotification;
    readonly "xyz.plurnk.workspace.renamed": WorkspaceRenamedNotification;
    readonly "xyz.plurnk.workspace.archived": WorkspaceArchivedNotification;
    readonly "xyz.plurnk.workspace.deleted": WorkspaceDeletedNotification;
    readonly "xyz.plurnk.workspace.file-changed": WorkspaceFileChangedNotification;
    readonly "xyz.plurnk.workspace.entry-changed": WorkspaceEntryChangedNotification;
    readonly "xyz.plurnk.schedule.changed": ScheduleChangedNotification;
    readonly "xyz.plurnk.storage.changed": StorageChangedNotification;
    readonly "xyz.plurnk.service.hibernating": ServiceHibernatingNotification;
    readonly "xyz.plurnk.config.changed": ConfigChangedNotification;
    readonly "xyz.plurnk.functionality.changed": FunctionalityChangedNotification;
    readonly "xyz.plurnk.session.created": SessionCreatedNotification;
    readonly "xyz.plurnk.session.archived": SessionArchivedNotification;
    readonly "xyz.plurnk.session.deleted": SessionDeletedNotification;
    readonly "xyz.plurnk.session.titled": SessionTitledNotification;
    readonly "xyz.plurnk.session.policy": SessionPolicyNotification;
    readonly "xyz.plurnk.session.replied": SessionRepliedNotification;
    readonly "xyz.plurnk.loop.started": LoopStartedNotification;
    readonly "xyz.plurnk.loop.parked": LoopParkedNotification;
    readonly "xyz.plurnk.loop.proposal": ProposalNotification;
    readonly "xyz.plurnk.loop.interaction": LoopInteractionNotification;
    readonly "xyz.plurnk.loop.gate-settled": LoopGateSettledNotification;
    readonly "xyz.plurnk.loop.terminated": TerminatedNotification;
    readonly "xyz.plurnk.stream.concluded": StreamConcludedNotification;
    readonly "xyz.plurnk.notice.event": NoticeEventNotification;
}

export interface DaemonNotificationControlPayloadMap {
    readonly "xyz.plurnk.notifications.snapshot": NotificationsSnapshotPayload;
    readonly "xyz.plurnk.notifications.resync": NotificationsResyncPayload;
}

export interface ApplicationRuntimeStreamPayloadMap {
    readonly "log/entry": LogEntryNotification;
    readonly "workspace/preparation": WorkspacePreparationNotification;
    readonly "loop/packet": LoopPacketNotification;
    readonly "stream/event": StreamEventNotification;
    readonly "reasoning/event": ReasoningEventNotification;
    readonly "runtime/telemetry": NoticeEventNotification;
}

export type ApplicationRuntimeStreamHandler = <
    E extends ApplicationRuntimeStreamEvent = ApplicationRuntimeStreamEvent,
>(
    workspaceId: number,
    method: E,
    params: ApplicationRuntimeStreamPayloadMap[E],
) => void;

export type DaemonNotification<E extends DaemonNotificationEvent = DaemonNotificationEvent> = {
    [K in E]: {
        readonly specversion: "1.0";
        readonly id: string;
        readonly source: string;
        readonly type: K;
        readonly time: string;
        readonly datacontenttype: "application/json";
        readonly workspaceid?: number;
        readonly sessionid?: number;
        readonly data: DaemonNotificationPayloadMap[K];
    };
}[E];

export type DaemonNotificationControlEnvelope<
    E extends DaemonNotificationControlEvent = DaemonNotificationControlEvent,
> = {
    [K in E]: {
        readonly specversion: "1.0";
        readonly id: string;
        readonly source: string;
        readonly type: K;
        readonly time: string;
        readonly datacontenttype: "application/json";
        readonly workspaceid?: number;
        readonly sessionid?: number;
        readonly data: DaemonNotificationControlPayloadMap[K];
    };
}[E];

export type DaemonNotificationStreamEnvelope = DaemonNotification | DaemonNotificationControlEnvelope;

// Compile-time witness that generated DaemonNotificationEnvelope covers and conforms to DaemonNotificationStreamEnvelope.
const assertEnvelopeAligned = (
    value: DaemonNotificationEnvelope extends DaemonNotificationStreamEnvelope
        ? [DaemonNotificationStreamEvent] extends [DaemonNotificationEnvelope["type"]]
            ? true
            : never
        : never,
): boolean => value;
assertEnvelopeAligned(true);

export interface NotificationFilter {
    readonly events?: readonly DaemonNotificationEvent[];
    readonly workspaceId?: number;
    readonly sessionId?: number;
}

/**
 * {§application-session-observation} {§notifications} Formats a CloudEvents 1.0 event `id` (`"<epoch>:<seq>"` or `"<seq>"`).
 */
export const formatNotificationId = (seq: number, epoch?: string): string =>
    typeof epoch === "string" && epoch.length > 0 ? `${epoch}:${seq}` : String(seq);

/**
 * {§application-session-observation} {§notifications} Extracts the trailing non-negative integer sequence from a CloudEvents `id`.
 */
export const notificationSeqOf = (envelopeOrId: string | { readonly id: string }): number => {
    const raw = typeof envelopeOrId === "string" ? envelopeOrId : envelopeOrId.id;
    const colon = raw.lastIndexOf(":");
    const tail = colon >= 0 ? raw.slice(colon + 1) : raw;
    if (!/^\d+$/u.test(tail)) return 0;
    const parsed = Number(tail);
    return isSafeInteger(parsed) && parsed >= 0 ? parsed : 0;
};

/**
 * {§application-session-observation} {§notifications} Formats the canonical RFC 3986 CloudEvents `source` URI for a notification scope.
 */
export const formatNotificationSource = (
    workspaceId: number | null | undefined,
    sessionId: number | null | undefined,
): string => {
    if (typeof workspaceId === "number") {
        if (typeof sessionId === "number") {
            return `plurnk:///workspaces/${workspaceId}/sessions/${sessionId}`;
        }
        return `plurnk:///workspaces/${workspaceId}`;
    }
    return "plurnk:///";
};

const formatNotificationTime = (time: string | number): string =>
    typeof time === "string" ? time : new Date(time).toISOString();

const extractSessionId = (event: DaemonNotificationEvent, data: unknown): number | null => {
    if (!isRecord(data)) return null;
    if (isSafeInteger(data.sessionId)) return data.sessionId;
    if (
        (event === "xyz.plurnk.session.created" ||
            event === "xyz.plurnk.session.archived" ||
            event === "xyz.plurnk.session.deleted" ||
            event === "xyz.plurnk.session.titled") &&
        isSafeInteger(data.id)
    ) {
        return data.id;
    }
    return null;
};

const extractWorkspaceId = (
    workspaceId: number | null,
    event: DaemonNotificationEvent,
    data: unknown,
): number | null => {
    if (workspaceId !== null) return workspaceId;
    if (
        (event === "xyz.plurnk.workspace.created" || event === "xyz.plurnk.workspace.deleted")
        && isRecord(data)
        && isSafeInteger(data.id)
    ) {
        return data.id;
    }
    if (
        (event === "xyz.plurnk.workspace.file-changed" ||
            event === "xyz.plurnk.workspace.entry-changed" ||
            event === "xyz.plurnk.schedule.changed")
        && isRecord(data)
        && isSafeInteger(data.workspaceId)
    ) {
        return data.workspaceId;
    }
    return null;
};

/**
 * {§application-session-observation} Wraps a discrete event emission in the canonical CNCF CloudEvents 1.0
 * `DaemonNotification` envelope shared by `ApplicationPort.subscribeToEvents` and `GET /notifications`.
 */
export const toDaemonNotification = <E extends DaemonNotificationEvent>(
    id: number | string,
    workspaceId: number | null,
    type: E,
    data: DaemonNotificationPayloadMap[E],
    time: string | number = Date.now(),
    epoch?: string,
): DaemonNotification => {
    const resolvedWs = extractWorkspaceId(workspaceId, type, data);
    const resolvedSession = extractSessionId(type, data);
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- discriminated CloudEvents 1.0 envelope constructed for type E
    return {
        specversion: "1.0",
        id: typeof id === "string" ? id : formatNotificationId(id, epoch),
        source: formatNotificationSource(resolvedWs, resolvedSession),
        type,
        time: formatNotificationTime(time),
        datacontenttype: "application/json",
        ...(resolvedWs !== null ? { workspaceid: resolvedWs } : {}),
        ...(resolvedSession !== null ? { sessionid: resolvedSession } : {}),
        data,
    } as DaemonNotification;
};

/**
 * {§application-session-observation} Wraps a Watch control frame (`xyz.plurnk.notifications.snapshot` or `xyz.plurnk.notifications.resync`)
 * in the canonical CNCF CloudEvents 1.0 `DaemonNotificationControlEnvelope` validated by `DaemonNotificationEnvelope.json`.
 */
export const toDaemonControlEnvelope = <E extends DaemonNotificationControlEvent>(
    id: number | string,
    workspaceId: number | null,
    sessionId: number | null,
    type: E,
    data: DaemonNotificationControlPayloadMap[E],
    time: string | number = Date.now(),
    epoch?: string,
): DaemonNotificationControlEnvelope<E> => ({
    specversion: "1.0",
    id: typeof id === "string" ? id : formatNotificationId(id, epoch),
    source: formatNotificationSource(workspaceId, sessionId),
    type,
    time: formatNotificationTime(time),
    datacontenttype: "application/json",
    ...(workspaceId !== null ? { workspaceid: workspaceId } : {}),
    ...(sessionId !== null ? { sessionid: sessionId } : {}),
    data,
});

/**
 * {§application-session-observation} Evaluates whether a `DaemonNotification` matches a
 * `NotificationFilter` (event set, workspace scope, and session scope including subtree archive/delete).
 */
export const matchesNotificationFilter = (
    notification: DaemonNotification,
    filter?: NotificationFilter,
): boolean => {
    if (filter === undefined) return true;
    if (filter.events !== undefined && !filter.events.includes(notification.type)) {
        return false;
    }
    if (filter.workspaceId !== undefined && notification.workspaceid !== filter.workspaceId) {
        return false;
    }
    if (filter.sessionId !== undefined) {
        if (notification.sessionid === filter.sessionId) return true;
        if (
            (notification.type === "xyz.plurnk.session.archived" ||
                notification.type === "xyz.plurnk.session.deleted") &&
            isRecord(notification.data) &&
            Array.isArray(notification.data.sessionIds) &&
            notification.data.sessionIds.includes(filter.sessionId)
        ) {
            return true;
        }
        return false;
    }
    return true;
};
