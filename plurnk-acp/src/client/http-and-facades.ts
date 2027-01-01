import {
    NotificationsClient,
    type NotificationsClientOptions,
    type NotificationsConnectionState,
    type WatchState,
} from "@plurnk/plurnk-client-kit";
// {§acp-daemon-client} {§acp-workspace-entries} {§acp-history-window} Sub-client facades and HTTP entry/messages helpers for PlurnkAcpClient.
import type { UpdateSessionNotification } from "@agentclientprotocol/sdk/experimental/v2/unstable";
import {
    Validator,
    isRecord,
    type ClientEntryDeleteResult,
    type ClientEntryWriteResult,

    type ServiceHibernatingNotification,
} from "@plurnk/plurnk-contracts";
import type {
    AcpActionCallOptions,
    AcpActionDelegationOptions,
    PlurnkActionName,
    PlurnkActionParams,
    PlurnkActionResult,
} from "../client.ts";
import {
    formatEtagHeader,
    parseWorkspaceAndSession,
    readHttpProblemFromResponse,
    toAcpHttpUrl,
    unquoteEtagHeader,
} from "./helpers.ts";
import {
    PlurnkClientHttpError,
    type DeleteEntryOptions,
    type PlurnkAcpClientOptions,
    type EntryUrlOptions,
    type PlurnkActorsClient,
    type PlurnkPersonasClient,
    type PlurnkScheduleClient,
    type PlurnkWatchOptions,
    type PlurnkWatchSubscription,
    type ReadEntryOptions,
    type ReadEntryResponse,
    type ReadMessagesOptions,
    type ReadMessagesResult,
    type WriteEntryOptions,
} from "./types.ts";

export interface PlurnkClientFacadeHost {
    readonly action: <K extends PlurnkActionName>(
        kind: K,
        params: PlurnkActionParams<K>,
        options?: AcpActionCallOptions,
    ) => Promise<PlurnkActionResult<K>>;
    readonly sendAction: <T>(
        kind: string,
        params: Record<string, unknown>,
        options?: AcpActionCallOptions,
    ) => Promise<T>;
    readonly watch: (options?: PlurnkWatchOptions) => PlurnkWatchSubscription;
}

export interface PlurnkClientHttpHost {
    readonly url: string;
    readonly fetchWithAuth: (url: string, init: RequestInit) => Promise<Response>;
    readonly resolveTrackedSessionId: (sessionId: string) => string;
}

export const createPlurnkClientFacades = (
    host: PlurnkClientFacadeHost,
): {
    readonly actors: PlurnkActorsClient;
    readonly personas: PlurnkPersonasClient;
    readonly schedule: PlurnkScheduleClient;
} => {
    const actors: PlurnkActorsClient = {
        list: (params = {}) => host.action("workspace.actors.list", params),
        set: (params) => host.action("workspace.actors.set", params),
        patch: (params) => host.action("workspace.actors.set", { ...params, merge: true }),
        remove: (params) => host.action("workspace.actors.remove", params),
        setPolicy: (policy, targetOptions) =>
            host.action(
                "workspace.config.set",
                {
                    ...(targetOptions !== undefined ? targetOptions : {}),
                    key: "PLURNK_ACTORS_POLICY",
                    value: policy,
                },
                targetOptions,
            ),
    };
    const invokeDelegatedAction = <K extends PlurnkActionName>(
        kind: K,
        raw: (PlurnkActionParams<K> & AcpActionDelegationOptions) | undefined,
        callOpts?: AcpActionDelegationOptions,
    ): Promise<PlurnkActionResult<K>> => {
        const inlineActor = raw?.actor ?? raw?.asActor;
        const delegatedActor = callOpts?.actor ?? callOpts?.asActor ?? inlineActor;
        const cleaned: Record<string, unknown> = {};
        if (isRecord(raw)) {
            for (const [k, v] of Object.entries(raw)) {
                if (k !== "actor" && k !== "asActor") {
                    cleaned[k] = v;
                }
            }
        }
        return host.sendAction<PlurnkActionResult<K>>(
            kind,
            cleaned,
            delegatedActor !== undefined ? { actor: delegatedActor } : undefined,
        );
    };
    const personas: PlurnkPersonasClient = {
        profiles: (params = {}, callOpts) =>
            invokeDelegatedAction("workspace.personas.profiles", params, callOpts),
        list: (params = {}) => host.action("workspace.personas.list", params),
        discover: (params) => host.action("workspace.personas.discover", params),
        add: (params) => host.action("workspace.personas.add", params),
        replace: (params) => host.action("workspace.personas.replace", params),
        enable: (params) => host.action("workspace.personas.enable", params),
        disable: (params) => host.action("workspace.personas.disable", params),
        remove: (params) => host.action("workspace.personas.remove", params),
    };
    const schedule: PlurnkScheduleClient = {
        list: (params = {}, callOpts) => invokeDelegatedAction("workspace.schedule.list", params, callOpts),
        discover: (params, callOpts) => invokeDelegatedAction("workspace.schedule.discover", params, callOpts),
        add: (params, callOpts) => invokeDelegatedAction("workspace.schedule.add", params, callOpts),
        replace: (params, callOpts) => invokeDelegatedAction("workspace.schedule.replace", params, callOpts),
        run: (params, callOpts) => invokeDelegatedAction("workspace.schedule.run", params, callOpts),
        status: (params, callOpts) => invokeDelegatedAction("workspace.schedule.status", params, callOpts),
        enable: (params, callOpts) => invokeDelegatedAction("workspace.schedule.enable", params, callOpts),
        disable: (params, callOpts) => invokeDelegatedAction("workspace.schedule.disable", params, callOpts),
        remove: (params, callOpts) => invokeDelegatedAction("workspace.schedule.remove", params, callOpts),
        watch: (listener, watchOptions = {}) => {
            const targetWorkspace = watchOptions.workspace ?? watchOptions.workspaceId;
            return host.watch({
                ...(targetWorkspace !== undefined ? { workspace: targetWorkspace } : {}),
                ...(watchOptions.cwd !== undefined ? { cwd: watchOptions.cwd } : {}),
                events: ["xyz.plurnk.schedule.changed"],
                sinceNow: watchOptions.sinceNow ?? true,
                ...(watchOptions.passive !== undefined ? { passive: watchOptions.passive } : {}),
                ...(watchOptions.initialLastEventId !== undefined
                    ? { initialLastEventId: watchOptions.initialLastEventId }
                    : {}),
                ...(watchOptions.reconnect !== undefined ? { reconnect: watchOptions.reconnect } : {}),
                ...(watchOptions.reconnectBaseMs !== undefined
                    ? { reconnectBaseMs: watchOptions.reconnectBaseMs }
                    : {}),
                ...(watchOptions.reconnectMaxMs !== undefined
                    ? { reconnectMaxMs: watchOptions.reconnectMaxMs }
                    : {}),
                ...(watchOptions.signal !== undefined ? { signal: watchOptions.signal } : {}),
                ...(watchOptions.onResync !== undefined ? { onResync: watchOptions.onResync } : {}),
                ...(watchOptions.onHibernating !== undefined
                    ? { onHibernating: watchOptions.onHibernating }
                    : {}),
                ...(watchOptions.onStateChange !== undefined
                    ? { onStateChange: watchOptions.onStateChange }
                    : {}),
                ...(watchOptions.onError !== undefined ? { onError: watchOptions.onError } : {}),
                onNotification: (notification) => {
                    if (notification.type !== "xyz.plurnk.schedule.changed") return;
                    void Promise.resolve(listener(notification.data, notification)).catch((err) => {
                        watchOptions.onError?.(err);
                    });
                },
            });
        },
    };
    return { actors, personas, schedule };
};

const acpBaseUrl = (rawUrl: string): URL => {
    const base = new URL(toAcpHttpUrl(rawUrl));
    base.search = "";
    base.hash = "";
    base.pathname = base.pathname.replace(/\/+$/u, "") || "/acp";
    return base;
};

export const buildEntryUrl = (rawUrl: string, options: EntryUrlOptions): string => {
    if (options.target.trim().length === 0) {
        throw new TypeError("Entry target URI must not be empty.");
    }
    const { workspace, session } = parseWorkspaceAndSession({
        ...(options.workspace !== undefined ? { workspace: options.workspace } : {}),
        ...(options.sessionId !== undefined ? { sessionId: options.sessionId } : {}),
    });
    const base = acpBaseUrl(rawUrl);
    base.pathname = `${base.pathname}/${encodeURIComponent(workspace)}/entries`;
    base.searchParams.set("target", options.target);
    if (options.channel !== undefined && options.channel.length > 0) {
        base.searchParams.set("channel", options.channel);
    }
    if (session !== undefined) {
        base.searchParams.set("session", session);
    }
    if (options.download === true) {
        base.searchParams.set("download", "1");
    }
    return base.toString();
};

export const readEntryHttp = async (
    host: PlurnkClientHttpHost,
    options: ReadEntryOptions,
): Promise<ReadEntryResponse> => {
    const url = buildEntryUrl(host.url, options);
    const headers: Record<string, string> = {};
    if (options.ifNoneMatch !== undefined && options.ifNoneMatch.trim().length > 0) {
        headers["if-none-match"] = formatEtagHeader(options.ifNoneMatch);
    }
    const res = await host.fetchWithAuth(url, {
        method: "GET",
        headers,
        ...(options.signal !== undefined ? { signal: options.signal } : {}),
    });
    const etag = res.headers.get("etag");
    const revision = res.headers.get("x-plurnk-revision") ?? unquoteEtagHeader(etag);
    if (res.status === 304) {
        return { status: 304, notModified: true, etag, revision };
    }
    if (!res.ok) {
        throw new PlurnkClientHttpError(res.status, await readHttpProblemFromResponse(res));
    }
    const bytes = new Uint8Array(await res.arrayBuffer());
    const contentType = res.headers.get("content-type") ?? "application/octet-stream";
    const decoder = new TextDecoder("utf-8", { fatal: false });
    return {
        status: 200,
        notModified: false,
        bytes,
        get text(): string {
            return decoder.decode(bytes);
        },
        contentType,
        etag,
        revision,
    };
};

export const writeEntryHttp = async (
    host: PlurnkClientHttpHost,
    options: WriteEntryOptions,
): Promise<ClientEntryWriteResult> => {
    const url = buildEntryUrl(host.url, options);
    const headers: Record<string, string> = {};
    if (options.contentType !== undefined && options.contentType.trim().length > 0) {
        headers["content-type"] = options.contentType.trim();
    } else if (typeof options.body === "string") {
        headers["content-type"] = "text/plain; charset=utf-8";
    } else if (options.body instanceof Blob && options.body.type.length > 0) {
        headers["content-type"] = options.body.type;
    } else {
        headers["content-type"] = "application/octet-stream";
    }
    if (options.ifMatch !== undefined && options.ifMatch.trim().length > 0) {
        headers["if-match"] = formatEtagHeader(options.ifMatch);
    }
    if (options.createOnly === true) {
        headers["if-none-match"] = "*";
    }
    const fetchBody: BodyInit =
        options.body instanceof Uint8Array
            ? new Uint8Array(options.body).buffer
            : options.body;
    const res = await host.fetchWithAuth(url, {
        method: "PUT",
        headers,
        body: fetchBody,
        ...(options.signal !== undefined ? { signal: options.signal } : {}),
    });
    if (!res.ok) {
        throw new PlurnkClientHttpError(res.status, await readHttpProblemFromResponse(res));
    }
    return Validator.assertClientEntryWriteResult(await res.json());
};

export const deleteEntryHttp = async (
    host: PlurnkClientHttpHost,
    options: DeleteEntryOptions,
): Promise<ClientEntryDeleteResult> => {
    const url = buildEntryUrl(host.url, options);
    const headers: Record<string, string> = {};
    if (options.ifMatch !== undefined && options.ifMatch.trim().length > 0) {
        headers["if-match"] = formatEtagHeader(options.ifMatch);
    }
    const res = await host.fetchWithAuth(url, {
        method: "DELETE",
        headers,
        ...(options.signal !== undefined ? { signal: options.signal } : {}),
    });
    if (!res.ok) {
        throw new PlurnkClientHttpError(res.status, await readHttpProblemFromResponse(res));
    }
    return Validator.assertClientEntryDeleteResult(await res.json());
};

export const readMessagesHttp = async (
    host: PlurnkClientHttpHost,
    options: ReadMessagesOptions,
): Promise<ReadMessagesResult> => {
    const resolvedId = host.resolveTrackedSessionId(options.sessionId);
    const { workspace, session } = parseWorkspaceAndSession({
        ...(options.workspace !== undefined ? { workspace: options.workspace } : {}),
        sessionId: resolvedId,
    });
    if (session === undefined || session.length === 0) {
        throw new TypeError("readMessages requires a session name or '<workspace>#<session>' sessionId.");
    }
    const base = acpBaseUrl(host.url);
    base.pathname = `${base.pathname}/${encodeURIComponent(workspace)}/${encodeURIComponent(session)}/messages`;
    if (options.actor !== undefined && options.actor.trim().length > 0) {
        base.searchParams.set("actor", options.actor.trim());
    }
    if (options.projection !== undefined) {
        base.searchParams.set("projection", options.projection);
    }
    if (options.before !== undefined) {
        base.searchParams.set("before", String(options.before));
    }
    if (options.after !== undefined) {
        base.searchParams.set("after", String(options.after));
    }
    if (options.afterCursor !== undefined) {
        base.searchParams.set("afterCursor", options.afterCursor);
    }
    if (options.loop !== undefined) {
        base.searchParams.set("loop", String(options.loop));
    }
    if (options.limit !== undefined) {
        base.searchParams.set("limit", String(options.limit));
    }
    if (options.bodies === "link") {
        base.searchParams.set("bodies", "link");
    }
    if (options.reasoning === "link") {
        base.searchParams.set("reasoning", "link");
    }
    const res = await host.fetchWithAuth(base.toString(), {
        method: "GET",
        ...(options.signal !== undefined ? { signal: options.signal } : {}),
    });
    if (!res.ok) {
        throw new PlurnkClientHttpError(res.status, await readHttpProblemFromResponse(res));
    }
    const payload: unknown = await res.json();
    if (!isRecord(payload) || typeof payload.session !== "string" || !Array.isArray(payload.updates)) {
        throw new Error("Invalid /messages response payload.");
    }
    const histRec = isRecord(payload.history) ? payload.history : {};
    const updates = payload.updates as readonly UpdateSessionNotification["update"][];
    return {
        session: payload.session,
        updates,
        history: {
            ...(typeof histRec.older === "string" ? { older: histRec.older } : {}),
            ...(typeof histRec.newer === "string" ? { newer: histRec.newer } : {}),
        },
    };
};

export interface WatchSubscriptionHost {
    readonly options: PlurnkAcpClientOptions;
    readonly passive: boolean;
    readonly isExplicitlyClosed: () => boolean;
    readonly fetchImpl: typeof fetch;
    readonly recordHibernating: (payload: ServiceHibernatingNotification) => void;
    readonly activeWatchers: Set<PlurnkWatchSubscription>;
}

export const createWatchSubscription = (
    host: WatchSubscriptionHost,
    options: PlurnkWatchOptions = {},
): PlurnkWatchSubscription => {
    if (host.isExplicitlyClosed()) {
        throw new Error("PlurnkAcpClient is closed.");
    }
    let abortCleanup: (() => void) | undefined;
    let handle!: PlurnkWatchSubscription;
    const { signal, onHibernating, onStateChange, passive, ...watchOptions } = options;
    const innerOptions: NotificationsClientOptions = {
        ...watchOptions,
        url: host.options.url,
        passive: passive ?? host.passive,
        ...(host.options.headers !== undefined ? { headers: host.options.headers } : {}),
        ...(host.options.getHeaders !== undefined ? { getHeaders: host.options.getHeaders } : {}),
        ...(host.options.token !== undefined ? { token: host.options.token } : {}),
        ...(host.options.getToken !== undefined ? { getToken: host.options.getToken } : {}),
        ...(host.options.onUnauthorized !== undefined
            ? { onUnauthorized: host.options.onUnauthorized }
            : {}),
        fetch: host.fetchImpl,
        onHibernating: (payload) => {
            host.recordHibernating(payload);
            onHibernating?.(payload);
        },
        onStateChange: (state) => {
            if (state === "closed" && handle !== undefined) {
                abortCleanup?.();
                abortCleanup = undefined;
                host.activeWatchers.delete(handle);
            }
            onStateChange?.(state);
        },
    };
    const notifications = new NotificationsClient(innerOptions);
    const stop = (): void => {
        abortCleanup?.();
        abortCleanup = undefined;
        host.activeWatchers.delete(handle);
        notifications.close();
    };
    handle = {
        get url(): string {
            return notifications.url;
        },
        get state(): NotificationsConnectionState {
            return notifications.state;
        },
        get lastEventId(): string | null {
            return notifications.lastEventId;
        },
        get watchState(): WatchState {
            return notifications.watchState;
        },
        get hibernating(): ServiceHibernatingNotification | null {
            return notifications.hibernating;
        },
        overview: (ovOpts) => notifications.overview(ovOpts),
        wake: () => notifications.wake(),
        close: stop,
        unsubscribe: stop,
        [Symbol.dispose]: stop,
    };
    if (signal !== undefined) {
        if (signal.aborted) {
            notifications.close();
            return handle;
        }
        const onAbort = (): void => {
            stop();
        };
        signal.addEventListener("abort", onAbort, { once: true });
        abortCleanup = () => signal.removeEventListener("abort", onAbort);
    }
    host.activeWatchers.add(handle);
    notifications.start();
    return handle;
};
