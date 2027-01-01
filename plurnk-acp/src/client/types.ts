// {§acp-daemon-client} {§acp-proposal-resolve} {§acp-history-window} Public types and error classes for PlurnkAcpClient.
import type {
    NotificationsClientOptions,
    NotificationsConnectionState,
    WatchState,
} from "@plurnk/plurnk-client-kit";
import type { AcpCookieStore, createHttpStream } from "@agentclientprotocol/sdk/experimental/http-client";
import type {
    AuthStatusUpdateNotification,
    ClientCapabilities,
    CreateElicitationRequest,
    CreateElicitationResponse,
    NewSessionRequest,
    NewSessionResponse,
    RequestPermissionRequest,
    RequestPermissionResponse,
    ResumeSessionRequest,
    ResumeSessionResponse,
    UpdateSessionNotification,
} from "@agentclientprotocol/sdk/experimental/v2/unstable";
import type { WebSocketConstructor } from "@agentclientprotocol/sdk/experimental/ws-client";
import type {
    ApplicationSessionOverview,
    DaemonNotification,
    ProblemDetails,
    ScheduleChangedNotification,
    ServiceHibernatingNotification,
} from "@plurnk/plurnk-contracts";
import type {
    AcpActionDelegationOptions,
    PlurnkActionParams,
    PlurnkActionResult,
} from "../client.ts";
import type {
    ElicitationGateController,
    PermissionGateController,
    PlurnkGateController,
} from "../client-gates.ts";

export type AcpTransportPreference = "auto" | "http" | "websocket";
export type ReconnectReplayMode = "cursor" | "start" | "none";
export type AcpClientStream = ReturnType<typeof createHttpStream>;

export interface PlurnkAcpClientOptions {
    readonly url: string;
    readonly transport?: AcpTransportPreference;
    readonly passive?: boolean;
    readonly replayOnReconnect?: ReconnectReplayMode;
    readonly startupRetryBaseMs?: number;
    readonly startupTimeoutMs?: number;
    readonly token?: string;
    readonly getToken?: () => string | null | undefined | Promise<string | null | undefined>;
    readonly headers?: Readonly<Record<string, string>>;
    readonly getHeaders?: () => Readonly<Record<string, string>> | Promise<Readonly<Record<string, string>>>;
    readonly onUnauthorized?: (error: unknown) => boolean | Promise<boolean>;
    readonly fetch?: typeof globalThis.fetch;
    readonly WebSocket?: WebSocketConstructor;
    readonly cookieStore?: AcpCookieStore;
    readonly streamWrapper?: (stream: AcpClientStream) => AcpClientStream;
    readonly clientInfo?: {
        readonly name: string;
        readonly title?: string;
        readonly version: string;
    };
    readonly capabilities?: ClientCapabilities;
    readonly onSessionUpdate?: (notification: UpdateSessionNotification) => void | Promise<void>;
    readonly onAuthStatusUpdate?: (notification: AuthStatusUpdateNotification) => void | Promise<void>;
    readonly onDisconnect?: (info: { readonly hibernating: ServiceHibernatingNotification | null }) => void | Promise<void>;
    readonly onHibernating?: (payload: ServiceHibernatingNotification) => void | Promise<void>;
    readonly onGate?: (gate: PlurnkGateController) => void | Promise<void>;
    readonly onPermissionGate?: (gate: PermissionGateController) => void | Promise<void>;
    readonly onElicitationGate?: (gate: ElicitationGateController) => void | Promise<void>;
    readonly onPermissionRequest?: (
        request: RequestPermissionRequest,
        signal: AbortSignal,
    ) => Promise<RequestPermissionResponse>;
    readonly onElicitationRequest?: (
        request: CreateElicitationRequest,
        signal: AbortSignal,
    ) => Promise<CreateElicitationResponse>;
}

export interface EnsureSessionOptions {
    readonly cwd: string;
    readonly sessionId?: string;
    readonly workspaceId?: number;
    readonly workspaceName?: string;
    readonly sessionName?: string;
    readonly projectRoot?: string | null;
    readonly reference?: string | { readonly namespace?: string; readonly reference: string };
    readonly persona?: string | null;
    readonly scopes?: readonly string[];
    readonly visibility?: "workspace" | "actor";
    readonly attenuate?: boolean;
    readonly control?: boolean;
    readonly interactive?: boolean;
    readonly tools?: readonly string[];
    readonly activate?: boolean;
    readonly bodies?: "inline" | "link";
    readonly reasoning?: "inline" | "link";
    readonly projection?: "all" | "messages";
    readonly window?: boolean;
    readonly historyLoops?: number;
    readonly historyPageChars?: number;
    readonly replayFrom?: ResumeSessionRequest["replayFrom"];
    readonly configOptions?: NewSessionRequest["configOptions"];
    readonly systemPrompt?: NewSessionRequest["systemPrompt"];
    readonly additionalDirectories?: NewSessionRequest["additionalDirectories"];
    readonly mcpServers?: NewSessionRequest["mcpServers"];
}

export type EnsureSessionResponse = (NewSessionResponse | ResumeSessionResponse) & {
    readonly sessionId: string;
};

export class PlurnkClientHttpError extends Error {
    readonly status: number;
    readonly problem: ProblemDetails;

    constructor(status: number, problem: ProblemDetails) {
        super(problem.detail);
        this.name = "PlurnkClientHttpError";
        this.status = status;
        this.problem = problem;
    }
}

export interface ReadMessagesOptions {
    readonly sessionId: string;
    readonly workspace?: string | number;
    readonly actor?: string;
    readonly projection?: "all" | "messages";
    readonly before?: number;
    readonly after?: number;
    readonly afterCursor?: string;
    readonly loop?: number;
    readonly limit?: number;
    readonly bodies?: "inline" | "link";
    readonly reasoning?: "inline" | "link";
    readonly signal?: AbortSignal;
}

export interface ReadMessagesResult {
    readonly session: string;
    readonly updates: readonly UpdateSessionNotification["update"][];
    readonly history: {
        readonly older?: string;
        readonly newer?: string;
    };
}

export interface EntryUrlOptions {
    readonly workspace?: string | number;
    readonly sessionId?: string | number;
    readonly target: string;
    readonly channel?: string;
    readonly download?: boolean;
}

export interface ReadEntryOptions extends EntryUrlOptions {
    readonly ifNoneMatch?: string;
    readonly signal?: AbortSignal;
}

export type ReadEntryResponse =
    | {
          readonly status: 200;
          readonly notModified: false;
          readonly bytes: Uint8Array;
          readonly text: string;
          readonly contentType: string;
          readonly etag: string | null;
          readonly revision: string | null;
      }
    | {
          readonly status: 304;
          readonly notModified: true;
          readonly etag: string | null;
          readonly revision: string | null;
      };

export interface WriteEntryOptions {
    readonly workspace?: string | number;
    readonly sessionId?: string | number;
    readonly target: string;
    readonly channel?: string;
    readonly body: string | Uint8Array | ArrayBuffer | Blob;
    readonly contentType?: string;
    readonly ifMatch?: string;
    readonly createOnly?: boolean;
    readonly signal?: AbortSignal;
}

export interface DeleteEntryOptions {
    readonly workspace?: string | number;
    readonly sessionId?: string | number;
    readonly target: string;
    readonly channel?: string;
    readonly ifMatch?: string;
    readonly signal?: AbortSignal;
}

export interface PlurnkActorsClient {
    list(params?: PlurnkActionParams<"workspace.actors.list">): Promise<PlurnkActionResult<"workspace.actors.list">>;
    set(params: PlurnkActionParams<"workspace.actors.set">): Promise<PlurnkActionResult<"workspace.actors.set">>;
    patch(params: Omit<PlurnkActionParams<"workspace.actors.set">, "merge">): Promise<PlurnkActionResult<"workspace.actors.set">>;
    remove(params: PlurnkActionParams<"workspace.actors.remove">): Promise<PlurnkActionResult<"workspace.actors.remove">>;
    setPolicy(
        policy: "open" | "closed",
        options?: { readonly workspace?: string; readonly workspaceId?: number; readonly cwd?: string },
    ): Promise<PlurnkActionResult<"workspace.config.set">>;
}

export interface PlurnkPersonasClient {
    profiles(
        params?: PlurnkActionParams<"workspace.personas.profiles"> & AcpActionDelegationOptions,
        options?: AcpActionDelegationOptions,
    ): Promise<PlurnkActionResult<"workspace.personas.profiles">>;
    list(params?: PlurnkActionParams<"workspace.personas.list">): Promise<PlurnkActionResult<"workspace.personas.list">>;
    discover(params: PlurnkActionParams<"workspace.personas.discover">): Promise<PlurnkActionResult<"workspace.personas.discover">>;
    add(params: PlurnkActionParams<"workspace.personas.add">): Promise<PlurnkActionResult<"workspace.personas.add">>;
    replace(params: PlurnkActionParams<"workspace.personas.replace">): Promise<PlurnkActionResult<"workspace.personas.replace">>;
    enable(params: PlurnkActionParams<"workspace.personas.enable">): Promise<PlurnkActionResult<"workspace.personas.enable">>;
    disable(params: PlurnkActionParams<"workspace.personas.disable">): Promise<PlurnkActionResult<"workspace.personas.disable">>;
    remove(params: PlurnkActionParams<"workspace.personas.remove">): Promise<PlurnkActionResult<"workspace.personas.remove">>;
}

export interface PlurnkWatchOptions
    extends Omit<
        NotificationsClientOptions,
        "url" | "headers" | "getHeaders" | "token" | "getToken" | "onUnauthorized" | "fetch"
    > {
    readonly signal?: AbortSignal;
}

export interface PlurnkWatchSubscription {
    readonly url: string;
    readonly state: NotificationsConnectionState;
    readonly lastEventId: string | null;
    readonly watchState: WatchState;
    readonly hibernating: ServiceHibernatingNotification | null;
    overview(options?: { readonly limit?: number }): ApplicationSessionOverview;
    wake(): void;
    close(): void;
    unsubscribe(): void;
    [Symbol.dispose](): void;
}

export type ScheduleWatchListener = (
    event: ScheduleChangedNotification,
    envelope: Extract<DaemonNotification, { readonly type: "xyz.plurnk.schedule.changed" }>,
) => void | Promise<void>;

export interface PlurnkScheduleWatchOptions
    extends Omit<PlurnkWatchOptions, "session" | "events" | "onEnvelope" | "onNotification" | "onSnapshot"> {
    readonly workspaceId?: number;
}

export interface PlurnkScheduleClient {
    list(
        params?: PlurnkActionParams<"workspace.schedule.list"> & AcpActionDelegationOptions,
        options?: AcpActionDelegationOptions,
    ): Promise<PlurnkActionResult<"workspace.schedule.list">>;
    discover(
        params: PlurnkActionParams<"workspace.schedule.discover"> & AcpActionDelegationOptions,
        options?: AcpActionDelegationOptions,
    ): Promise<PlurnkActionResult<"workspace.schedule.discover">>;
    add(
        params: PlurnkActionParams<"workspace.schedule.add"> & AcpActionDelegationOptions,
        options?: AcpActionDelegationOptions,
    ): Promise<PlurnkActionResult<"workspace.schedule.add">>;
    replace(
        params: PlurnkActionParams<"workspace.schedule.replace"> & AcpActionDelegationOptions,
        options?: AcpActionDelegationOptions,
    ): Promise<PlurnkActionResult<"workspace.schedule.replace">>;
    run(
        params: PlurnkActionParams<"workspace.schedule.run"> & AcpActionDelegationOptions,
        options?: AcpActionDelegationOptions,
    ): Promise<PlurnkActionResult<"workspace.schedule.run">>;
    status(
        params: PlurnkActionParams<"workspace.schedule.status"> & AcpActionDelegationOptions,
        options?: AcpActionDelegationOptions,
    ): Promise<PlurnkActionResult<"workspace.schedule.status">>;
    enable(
        params: PlurnkActionParams<"workspace.schedule.enable"> & AcpActionDelegationOptions,
        options?: AcpActionDelegationOptions,
    ): Promise<PlurnkActionResult<"workspace.schedule.enable">>;
    disable(
        params: PlurnkActionParams<"workspace.schedule.disable"> & AcpActionDelegationOptions,
        options?: AcpActionDelegationOptions,
    ): Promise<PlurnkActionResult<"workspace.schedule.disable">>;
    remove(
        params: PlurnkActionParams<"workspace.schedule.remove"> & AcpActionDelegationOptions,
        options?: AcpActionDelegationOptions,
    ): Promise<PlurnkActionResult<"workspace.schedule.remove">>;
    watch(
        listener: ScheduleWatchListener,
        options?: PlurnkScheduleWatchOptions,
    ): PlurnkWatchSubscription;
}


export interface TrackedSessionRecord {
    readonly sessionId: string;
    readonly cwd: string;
    readonly plurnkMeta: Record<string, unknown>;
    latestCursorId: string | null;
}

