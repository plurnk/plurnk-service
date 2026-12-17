// {§mcp-events} — SEP-3415 `io.modelcontextprotocol/events` types, Standard Webhooks crypto, and outbound client driver.

import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { ProtocolError, type DiscoverResult } from "@modelcontextprotocol/client";
import { isRecord } from "@plurnk/plurnk-contracts";
import type ExtensionChannel from "./extensionChannel.ts";
import { retryDelayMs, type RetryPacing } from "./config.ts";
import {
    MCP_ERROR_HEADER_MISMATCH,
    MCP_EVENTS_EXTENSION_ID,
} from "./protocol.ts";
import {
    HeaderDeclarationError,
    assertHeaderDeclarations,
    mcpParamHeaders,
    mcpRoutingHeaderValue,
} from "./protocolHeaders.ts";

type EventDeliveryMode = "poll" | "push" | "webhook";

export type WebhookLastError =
    | "connection_refused"
    | "timeout"
    | "tls_error"
    | "http_4xx"
    | "http_5xx"
    | "challenge_failed";

export interface EventsCapability {
    readonly listChanged?: boolean;
}

export interface EventTypeDescriptor {
    readonly name: string;
    readonly title?: string;
    readonly description?: string;
    readonly inputSchema?: Readonly<Record<string, unknown>>;
    readonly payloadSchema?: Readonly<Record<string, unknown>>;
    readonly delivery: readonly EventDeliveryMode[];
    readonly _meta?: Readonly<Record<string, unknown>>;
}

export interface EventOccurrence {
    readonly eventId: string;
    readonly name: string;
    readonly timestamp: string;
    readonly data: Readonly<Record<string, unknown>>;
    readonly cursor?: string | null;
    readonly _meta?: Readonly<Record<string, unknown>>;
}

export interface PollEventsParams {
    readonly name: string;
    readonly arguments?: Readonly<Record<string, unknown>>;
    readonly cursor?: string | null;
    readonly maxAgeMs?: number;
    readonly maxEvents?: number;
    readonly _meta?: Readonly<Record<string, unknown>>;
}

export interface PollEventsResult {
    readonly events: readonly EventOccurrence[];
    readonly cursor: string | null;
    readonly truncated: boolean;
    readonly hasMore: boolean;
    readonly nextPollMs: number;
}

export interface StreamEventsParams {
    readonly name: string;
    readonly arguments?: Readonly<Record<string, unknown>>;
    readonly cursor?: string | null;
    readonly maxAgeMs?: number;
    readonly heartbeatMs?: number;
    readonly _meta?: Readonly<Record<string, unknown>>;
}

interface StreamEventsActive {
    readonly cursor: string | null;
    readonly truncated: boolean;
    readonly heartbeatMs: number;
}

interface StreamEventsHeartbeat {
    readonly cursor: string | null;
}

export interface StreamEventsErrorPayload {
    readonly code: number;
    readonly message: string;
    readonly data?: unknown;
}

export interface WebhookDeliveryStatus {
    readonly active: boolean;
    readonly lastDeliveryAt: string | null;
    readonly lastError: WebhookLastError | null;
    readonly failedSince?: string;
    readonly throttled?: boolean;
    readonly retryAfterMs?: number;
}

export interface SubscribeWebhookParams {
    readonly name: string;
    readonly arguments?: Readonly<Record<string, unknown>>;
    readonly delivery: {
        readonly mode: "webhook";
        readonly url: string;
        readonly secret: string;
    };
    readonly cursor?: string | null;
    readonly maxAgeMs?: number;
    readonly ttlMs?: number | null;
    readonly _meta?: Readonly<Record<string, unknown>>;
}

export interface SubscribeWebhookResult {
    readonly id: string;
    readonly refreshBefore: string | null;
    readonly cursor: string | null;
    readonly truncated: boolean;
    readonly deliveryStatus?: WebhookDeliveryStatus;
}

export interface UnsubscribeWebhookParams {
    readonly name: string;
    readonly arguments?: Readonly<Record<string, unknown>>;
    readonly delivery: {
        readonly url: string;
    };
    readonly _meta?: Readonly<Record<string, unknown>>;
}

const VALID_DELIVERY_MODES: ReadonlySet<string> = new Set(["poll", "push", "webhook"]);
const WEBHOOK_SECRET_PREFIX = "whsec_";
const WEBHOOK_SECRET_MIN_BYTES = 24;
const WEBHOOK_SECRET_MAX_BYTES = 64;
const WEBHOOK_SIGNATURE_VERSION = "v1,";
const WEBHOOK_REPLAY_WINDOW_SEC = 300;
const STREAM_LIVENESS_MULTIPLIER = 3;
const DEDUP_RING_BOUND = 4096;

export const eventsCapabilityOf = (
    capabilities: DiscoverResult["capabilities"] | undefined,
): EventsCapability | undefined => {
    const ext = isRecord(capabilities?.extensions)
        ? capabilities.extensions[MCP_EVENTS_EXTENSION_ID]
        : undefined;
    if (!isRecord(ext)) return undefined;
    return {
        ...(typeof ext.listChanged === "boolean" ? { listChanged: ext.listChanged } : {}),
    };
};

/** {§mcp-events} — CSPRNG Standard Webhooks secret (`whsec_` + base64 of 24..64 bytes). */
export const generateWebhookSecret = (byteLength = 32): string => {
    if (
        !Number.isInteger(byteLength) ||
        byteLength < WEBHOOK_SECRET_MIN_BYTES ||
        byteLength > WEBHOOK_SECRET_MAX_BYTES
    ) {
        throw new RangeError(
            `Webhook secret byteLength must be an integer from ${WEBHOOK_SECRET_MIN_BYTES} through ${WEBHOOK_SECRET_MAX_BYTES}.`,
        );
    }
    return `${WEBHOOK_SECRET_PREFIX}${randomBytes(byteLength).toString("base64")}`;
};

/** {§mcp-events} — validates and decodes a `whsec_` secret into 24..64 raw key bytes, or null if invalid. */
export const decodeWebhookSecret = (secret: unknown): Buffer | null => {
    if (typeof secret !== "string" || !secret.startsWith(WEBHOOK_SECRET_PREFIX)) return null;
    const encoded = secret.slice(WEBHOOK_SECRET_PREFIX.length);
    if (encoded.length === 0 || !/^[A-Za-z0-9+/]+={0,2}$/u.test(encoded) || encoded.length % 4 !== 0) {
        return null;
    }
    const raw = Buffer.from(encoded, "base64");
    if (raw.toString("base64") !== encoded) return null;
    if (raw.byteLength < WEBHOOK_SECRET_MIN_BYTES || raw.byteLength > WEBHOOK_SECRET_MAX_BYTES) {
        return null;
    }
    return raw;
};

/** {§mcp-events} — Standard Webhooks HMAC-SHA256 signature header (supports dual-signing during rotation). */
export const signWebhookPayload = (
    secrets: readonly Buffer[],
    webhookId: string,
    timestampSec: number,
    rawBody: string | Buffer,
): string => {
    const bodyBuf = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(rawBody, "utf8");
    const prefixBuf = Buffer.from(`${webhookId}.${timestampSec}.`, "utf8");
    const signed = Buffer.concat([prefixBuf, bodyBuf]);
    return secrets
        .map((key) => `${WEBHOOK_SIGNATURE_VERSION}${createHmac("sha256", key).update(signed).digest("base64")}`)
        .join(" ");
};

/** {§mcp-events} — constant-time Standard Webhooks signature & replay freshness verification. */
export const verifyWebhookSignature = (
    secrets: readonly Buffer[],
    webhookId: string,
    timestampSec: number,
    rawBody: string | Buffer,
    signatureHeader: string,
    options?: { readonly maxAgeSec?: number; readonly nowSec?: number },
): boolean => {
    if (!Number.isFinite(timestampSec) || webhookId.length === 0 || signatureHeader.length === 0) {
        return false;
    }
    const maxAgeSec = options?.maxAgeSec ?? WEBHOOK_REPLAY_WINDOW_SEC;
    const nowSec = options?.nowSec ?? Math.floor(Date.now() / 1000);
    if (Math.abs(nowSec - timestampSec) > maxAgeSec) {
        return false;
    }
    const bodyBuf = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(rawBody, "utf8");
    const prefixBuf = Buffer.from(`${webhookId}.${timestampSec}.`, "utf8");
    const signed = Buffer.concat([prefixBuf, bodyBuf]);
    const candidates = signatureHeader.trim().split(/\s+/u);
    for (const token of candidates) {
        if (!token.startsWith(WEBHOOK_SIGNATURE_VERSION)) continue;
        const suppliedB64 = token.slice(WEBHOOK_SIGNATURE_VERSION.length);
        const supplied = Buffer.from(suppliedB64, "base64");
        for (const key of secrets) {
            const expected = createHmac("sha256", key).update(signed).digest();
            if (supplied.byteLength === expected.byteLength && timingSafeEqual(supplied, expected)) {
                return true;
            }
        }
    }
    return false;
};

/** {§mcp-events} — canonical JSON serialization with recursively sorted object keys for subscription identity. */
export const canonicalJson = (value: unknown): string => {
    if (value === null || typeof value !== "object") {
        return JSON.stringify(value);
    }
    if (Array.isArray(value)) {
        return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
    }
    if (!isRecord(value)) {
        return JSON.stringify(value);
    }
    const entries = Object.entries(value)
        .filter(([, v]) => v !== undefined)
        .toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
};

/** {§mcp-events} — deterministic subscription routing handle over `(principal, url, name, arguments)`. */
export const deriveSubscriptionId = (
    principal: string,
    url: string,
    name: string,
    args: Readonly<Record<string, unknown>> = {},
): string => {
    const hash = createHash("sha256")
        .update(canonicalJson([principal, url, name, args]))
        .digest("hex")
        .slice(0, 16);
    return `sub_${hash}`;
};

const parseEventOccurrence = (raw: unknown): EventOccurrence | null => {
    if (!isRecord(raw)) return null;
    if (
        typeof raw.eventId !== "string" ||
        raw.eventId.length === 0 ||
        typeof raw.name !== "string" ||
        raw.name.length === 0 ||
        typeof raw.timestamp !== "string" ||
        !isRecord(raw.data)
    ) {
        return null;
    }
    const cursor = raw.cursor === undefined ? undefined : raw.cursor === null ? null : typeof raw.cursor === "string" ? raw.cursor : undefined;
    return {
        eventId: raw.eventId,
        name: raw.name,
        timestamp: raw.timestamp,
        data: raw.data,
        ...(cursor !== undefined ? { cursor } : {}),
        ...(isRecord(raw._meta) ? { _meta: raw._meta } : {}),
    };
};

const parseEventDescriptor = (
    raw: unknown,
    onWarning?: (message: string) => void,
): EventTypeDescriptor | null => {
    if (!isRecord(raw) || typeof raw.name !== "string" || raw.name.length === 0) return null;
    if (!Array.isArray(raw.delivery)) return null;
    const delivery = raw.delivery.filter(
        (mode): mode is EventDeliveryMode => typeof mode === "string" && VALID_DELIVERY_MODES.has(mode),
    );
    if (delivery.length === 0) return null;
    const descriptor: EventTypeDescriptor = {
        name: raw.name,
        ...(typeof raw.title === "string" ? { title: raw.title } : {}),
        ...(typeof raw.description === "string" ? { description: raw.description } : {}),
        ...(isRecord(raw.inputSchema) ? { inputSchema: raw.inputSchema } : {}),
        ...(isRecord(raw.payloadSchema) ? { payloadSchema: raw.payloadSchema } : {}),
        delivery,
        ...(isRecord(raw._meta) ? { _meta: raw._meta } : {}),
    };
    try {
        assertHeaderDeclarations(descriptor);
    } catch (cause) {
        if (cause instanceof HeaderDeclarationError) {
            onWarning?.(`Excluding MCP event '${descriptor.name}' with invalid x-mcp-header declaration: ${cause.message}`);
            return null;
        }
        throw cause;
    }
    return descriptor;
};

const parseWebhookLastError = (value: unknown): WebhookLastError | null => {
    switch (value) {
        case "connection_refused":
        case "timeout":
        case "tls_error":
        case "http_4xx":
        case "http_5xx":
        case "challenge_failed":
            return value;
        default:
            return null;
    }
};

const routingHeadersForEvent = (
    name: string,
    descriptor: EventTypeDescriptor | undefined,
    args: Readonly<Record<string, unknown>> | undefined,
): Readonly<Record<string, string>> => ({
    "Mcp-Name": mcpRoutingHeaderValue(name),
    ...(descriptor !== undefined && args !== undefined
        ? mcpParamHeaders(descriptor, args)
        : {}),
});

export const listServerEvents = async (
    channel: ExtensionChannel,
    options: {
        readonly timeout: number;
        readonly signal?: AbortSignal;
        readonly onWarning?: (message: string) => void;
    },
): Promise<EventTypeDescriptor[]> => {
    const events: EventTypeDescriptor[] = [];
    let cursor: string | undefined;
    const seenCursors = new Set<string>();
    while (true) {
        const raw = await channel.requestExtension(
            "events/list",
            cursor === undefined ? {} : { cursor },
            { timeout: options.timeout, signal: options.signal },
        );
        if (!isRecord(raw) || !Array.isArray(raw.events)) {
            throw new ProtocolError(-32603, "MCP events/list response omitted its events array.");
        }
        for (const item of raw.events) {
            const parsed = parseEventDescriptor(item, options.onWarning);
            if (parsed !== null) events.push(parsed);
        }
        const nextCursor = typeof raw.nextCursor === "string" && raw.nextCursor.length > 0 ? raw.nextCursor : undefined;
        if (nextCursor === undefined || seenCursors.has(nextCursor)) {
            break;
        }
        seenCursors.add(nextCursor);
        cursor = nextCursor;
    }
    return events;
};

export const pollServerEvents = async (
    channel: ExtensionChannel,
    descriptor: EventTypeDescriptor | undefined,
    params: PollEventsParams,
    options: {
        readonly timeout: number;
        readonly pollFloorMs: number;
        readonly signal?: AbortSignal;
    },
): Promise<PollEventsResult> => {
    const raw = await channel.requestExtension(
        "events/poll",
        {
            name: params.name,
            ...(params.arguments !== undefined ? { arguments: params.arguments } : {}),
            cursor: params.cursor ?? null,
            ...(params.maxAgeMs !== undefined ? { maxAgeMs: params.maxAgeMs } : {}),
            ...(params.maxEvents !== undefined ? { maxEvents: params.maxEvents } : {}),
            ...(params._meta !== undefined ? { _meta: params._meta } : {}),
        },
        {
            timeout: options.timeout,
            signal: options.signal,
            headers: routingHeadersForEvent(params.name, descriptor, params.arguments),
        },
    );
    if (!isRecord(raw) || !Array.isArray(raw.events)) {
        throw new ProtocolError(-32603, "MCP events/poll response omitted its events array.");
    }
    const events: EventOccurrence[] = [];
    for (const item of raw.events) {
        const parsed = parseEventOccurrence(item);
        if (parsed !== null) events.push(parsed);
    }
    const cursor = typeof raw.cursor === "string" ? raw.cursor : null;
    const rawNextPoll = typeof raw.nextPollMs === "number" && Number.isFinite(raw.nextPollMs)
        ? Math.trunc(raw.nextPollMs)
        : options.pollFloorMs;
    return {
        events,
        cursor,
        truncated: raw.truncated === true,
        hasMore: raw.hasMore === true,
        nextPollMs: Math.max(options.pollFloorMs, rawNextPoll),
    };
};

export const subscribeServerWebhook = async (
    channel: ExtensionChannel,
    descriptor: EventTypeDescriptor | undefined,
    params: SubscribeWebhookParams,
    options: {
        readonly timeout: number;
        readonly signal?: AbortSignal;
    },
): Promise<SubscribeWebhookResult> => {
    const raw = await channel.requestExtension(
        "events/subscribe",
        {
            name: params.name,
            ...(params.arguments !== undefined ? { arguments: params.arguments } : {}),
            delivery: params.delivery,
            cursor: params.cursor ?? null,
            ...(params.maxAgeMs !== undefined ? { maxAgeMs: params.maxAgeMs } : {}),
            ...(params.ttlMs !== undefined ? { ttlMs: params.ttlMs } : {}),
            ...(params._meta !== undefined ? { _meta: params._meta } : {}),
        },
        {
            timeout: options.timeout,
            signal: options.signal,
            headers: routingHeadersForEvent(params.name, descriptor, params.arguments),
        },
    );
    if (!isRecord(raw) || typeof raw.id !== "string" || raw.id.length === 0) {
        throw new ProtocolError(-32603, "MCP events/subscribe response omitted subscription id.");
    }
    const rawStatus = isRecord(raw.deliveryStatus) ? raw.deliveryStatus : undefined;
    const deliveryStatus: WebhookDeliveryStatus | undefined = rawStatus !== undefined && typeof rawStatus.active === "boolean"
        ? {
              active: rawStatus.active,
              lastDeliveryAt: typeof rawStatus.lastDeliveryAt === "string" ? rawStatus.lastDeliveryAt : null,
              lastError: parseWebhookLastError(rawStatus.lastError),
              ...(typeof rawStatus.failedSince === "string" ? { failedSince: rawStatus.failedSince } : {}),
              ...(typeof rawStatus.throttled === "boolean" ? { throttled: rawStatus.throttled } : {}),
              ...(typeof rawStatus.retryAfterMs === "number" ? { retryAfterMs: rawStatus.retryAfterMs } : {}),
          }
        : undefined;
    return {
        id: raw.id,
        refreshBefore: typeof raw.refreshBefore === "string" ? raw.refreshBefore : null,
        cursor: typeof raw.cursor === "string" ? raw.cursor : null,
        truncated: raw.truncated === true,
        ...(deliveryStatus !== undefined ? { deliveryStatus } : {}),
    };
};

export const unsubscribeServerWebhook = async (
    channel: ExtensionChannel,
    descriptor: EventTypeDescriptor | undefined,
    params: UnsubscribeWebhookParams,
    options: {
        readonly timeout: number;
        readonly signal?: AbortSignal;
    },
): Promise<void> => {
    await channel.requestExtension(
        "events/unsubscribe",
        {
            name: params.name,
            ...(params.arguments !== undefined ? { arguments: params.arguments } : {}),
            delivery: params.delivery,
            ...(params._meta !== undefined ? { _meta: params._meta } : {}),
        },
        {
            timeout: options.timeout,
            signal: options.signal,
            headers: routingHeadersForEvent(params.name, descriptor, params.arguments),
        },
    );
};

export interface StreamEventHandlers {
    readonly onActive?: (active: StreamEventsActive) => void;
    readonly onEvent: (event: EventOccurrence) => void | Promise<void>;
    readonly onHeartbeat?: (heartbeat: StreamEventsHeartbeat) => void;
    readonly onError?: (error: StreamEventsErrorPayload) => void;
    readonly onTerminated?: (error: StreamEventsErrorPayload) => void;
}

const sleepAbortable = (ms: number, signal?: AbortSignal): Promise<void> =>
    new Promise<void>((resolve, reject) => {
        if (signal?.aborted) {
            reject(signal.reason ?? new Error("Aborted"));
            return;
        }
        const timer = setTimeout(() => {
            signal?.removeEventListener("abort", onAbort);
            resolve();
        }, ms);
        timer.unref();
        const onAbort = (): void => {
            clearTimeout(timer);
            reject(signal?.reason ?? new Error("Aborted"));
        };
        signal?.addEventListener("abort", onAbort, { once: true });
    });

/**
 * {§mcp-events} — drives a single `events/stream` subscription with `3 * heartbeatMs` liveness watchdog
 * and jittered cursor-resuming reconnect on transient drops. Stops on `notifications/events/terminated`
 * or caller abort.
 */
export const streamServerEvents = async (
    channel: ExtensionChannel,
    descriptor: EventTypeDescriptor | undefined,
    params: StreamEventsParams,
    handlers: StreamEventHandlers,
    options: {
        readonly retry: RetryPacing;
        readonly signal?: AbortSignal;
        readonly reconnect?: boolean;
        readonly refreshDescriptor?: () => Promise<EventTypeDescriptor | undefined>;
    },
): Promise<void> => {
    let activeDescriptor = descriptor;
    let cursor: string | null = params.cursor ?? null;
    let attempt = 0;
    const allowReconnect = options.reconnect !== false;

    while (!options.signal?.aborted) {
        let terminated = false;
        let watchdog: NodeJS.Timeout | undefined;
        let grantedHeartbeatMs: number | undefined;
        let streamHandle: ReturnType<ExtensionChannel["openExtensionStream"]> | undefined;

        const resetWatchdog = (): void => {
            if (watchdog !== undefined) clearTimeout(watchdog);
            if (grantedHeartbeatMs === undefined || grantedHeartbeatMs <= 0) return;
            watchdog = setTimeout(() => {
                streamHandle?.close(new Error(`MCP events/stream missed heartbeat watchdog (${grantedHeartbeatMs! * STREAM_LIVENESS_MULTIPLIER}ms).`));
            }, grantedHeartbeatMs * STREAM_LIVENESS_MULTIPLIER);
            watchdog.unref();
        };

        streamHandle = channel.openExtensionStream(
            "events/stream",
            {
                name: params.name,
                ...(params.arguments !== undefined ? { arguments: params.arguments } : {}),
                cursor,
                ...(params.maxAgeMs !== undefined ? { maxAgeMs: params.maxAgeMs } : {}),
                ...(params.heartbeatMs !== undefined ? { heartbeatMs: params.heartbeatMs } : {}),
                ...(params._meta !== undefined ? { _meta: params._meta } : {}),
            },
            {
                signal: options.signal,
                headers: routingHeadersForEvent(params.name, activeDescriptor, params.arguments),
                onNotification: (method, rawParams) => {
                    const rec = isRecord(rawParams) ? rawParams : {};
                    if (method === "notifications/events/active") {
                        attempt = 0;
                        if (typeof rec.cursor === "string") cursor = rec.cursor;
                        else if (rec.cursor === null) cursor = null;
                        grantedHeartbeatMs =
                            typeof rec.heartbeatMs === "number" && Number.isFinite(rec.heartbeatMs) && rec.heartbeatMs > 0
                                ? Math.trunc(rec.heartbeatMs)
                                : undefined;
                        resetWatchdog();
                        handlers.onActive?.({
                            cursor,
                            truncated: rec.truncated === true,
                            heartbeatMs: grantedHeartbeatMs ?? 0,
                        });
                        return;
                    }
                    resetWatchdog();
                    if (method === "notifications/events/event") {
                        const occurrence = parseEventOccurrence(rec);
                        if (occurrence === null) return;
                        if (typeof occurrence.cursor === "string") cursor = occurrence.cursor;
                        else if (occurrence.cursor === null) cursor = null;
                        void Promise.resolve(handlers.onEvent(occurrence)).catch(() => undefined);
                        return;
                    }
                    if (method === "notifications/events/heartbeat") {
                        if (typeof rec.cursor === "string") cursor = rec.cursor;
                        else if (rec.cursor === null) cursor = null;
                        handlers.onHeartbeat?.({ cursor });
                        return;
                    }
                    if (method === "notifications/events/error") {
                        const errObj = isRecord(rec.error) ? rec.error : {};
                        handlers.onError?.({
                            code: typeof errObj.code === "number" ? errObj.code : -32603,
                            message: typeof errObj.message === "string" ? errObj.message : "Event stream error",
                            ...("data" in errObj ? { data: errObj.data } : {}),
                        });
                        return;
                    }
                    if (method === "notifications/events/terminated") {
                        terminated = true;
                        const errObj = isRecord(rec.error) ? rec.error : {};
                        handlers.onTerminated?.({
                            code: typeof errObj.code === "number" ? errObj.code : -32024,
                            message: typeof errObj.message === "string" ? errObj.message : "Event stream terminated",
                            ...("data" in errObj ? { data: errObj.data } : {}),
                        });
                        streamHandle?.close(new Error("MCP event stream terminated by server."));
                    }
                },
            },
        );

        try {
            await streamHandle.done;
            if (terminated || !allowReconnect || options.signal?.aborted) {
                return;
            }
        } catch (cause) {
            if (terminated || options.signal?.aborted) {
                return;
            }
            if (cause instanceof ProtocolError) {
                if (cause.code === MCP_ERROR_HEADER_MISMATCH && options.refreshDescriptor !== undefined) {
                    activeDescriptor = await options.refreshDescriptor();
                } else {
                    throw cause;
                }
            } else if (!allowReconnect) {
                throw cause;
            }
        } finally {
            if (watchdog !== undefined) clearTimeout(watchdog);
        }

        const baseDelay = retryDelayMs(options.retry, attempt);
        attempt += 1;
        const jitter = Math.floor(Math.random() * Math.max(1, Math.floor(baseDelay / 2)));
        await sleepAbortable(baseDelay + jitter, options.signal);
    }
};

/**
 * {§mcp-events} — unified subscription driver preferring `push` (`events/stream`) over `poll` (`events/poll`),
 * deduplicating `eventId` within the subscription scope.
 */
export const driveEventSubscription = async (args: {
    readonly channel: ExtensionChannel;
    readonly descriptor: EventTypeDescriptor;
    readonly arguments?: Readonly<Record<string, unknown>>;
    readonly cursor?: string | null;
    readonly maxAgeMs?: number;
    readonly timeout: number;
    readonly pollFloorMs: number;
    readonly retry: RetryPacing;
    readonly signal?: AbortSignal;
    readonly onEvent: (event: EventOccurrence) => void | Promise<void>;
    readonly onError?: (error: StreamEventsErrorPayload) => void;
    readonly onTerminated?: (error: StreamEventsErrorPayload) => void;
    readonly refreshDescriptor?: () => Promise<EventTypeDescriptor | undefined>;
}): Promise<void> => {
    const seenIds = new Set<string>();
    const emitUnique = async (event: EventOccurrence): Promise<void> => {
        if (seenIds.has(event.eventId)) return;
        seenIds.add(event.eventId);
        if (seenIds.size > DEDUP_RING_BOUND) {
            const oldest = seenIds.values().next().value;
            if (oldest !== undefined) seenIds.delete(oldest);
        }
        await args.onEvent(event);
    };

    if (args.descriptor.delivery.includes("push")) {
        await streamServerEvents(
            args.channel,
            args.descriptor,
            {
                name: args.descriptor.name,
                ...(args.arguments !== undefined ? { arguments: args.arguments } : {}),
                ...(args.cursor !== undefined ? { cursor: args.cursor } : {}),
                ...(args.maxAgeMs !== undefined ? { maxAgeMs: args.maxAgeMs } : {}),
            },
            {
                onEvent: emitUnique,
                onError: args.onError,
                onTerminated: args.onTerminated,
            },
            {
                retry: args.retry,
                signal: args.signal,
                refreshDescriptor: args.refreshDescriptor,
            },
        );
        return;
    }

    if (!args.descriptor.delivery.includes("poll")) {
        throw new ProtocolError(
            -32_026,
            `Event '${args.descriptor.name}' supports neither push nor poll delivery.`,
            { feature: "deliveryMode", value: "push|poll" },
        );
    }

    let cursor: string | null = args.cursor ?? null;
    let activeDescriptor: EventTypeDescriptor | undefined = args.descriptor;
    while (!args.signal?.aborted) {
        let batch: PollEventsResult;
        try {
            batch = await pollServerEvents(
                args.channel,
                activeDescriptor,
                {
                    name: args.descriptor.name,
                    ...(args.arguments !== undefined ? { arguments: args.arguments } : {}),
                    cursor,
                    ...(args.maxAgeMs !== undefined ? { maxAgeMs: args.maxAgeMs } : {}),
                },
                {
                    timeout: args.timeout,
                    pollFloorMs: args.pollFloorMs,
                    signal: args.signal,
                },
            );
        } catch (cause) {
            if (args.signal?.aborted) return;
            if (cause instanceof ProtocolError && cause.code === MCP_ERROR_HEADER_MISMATCH && args.refreshDescriptor !== undefined) {
                activeDescriptor = await args.refreshDescriptor();
                continue;
            }
            throw cause;
        }
        cursor = batch.cursor;
        for (const event of batch.events) {
            if (args.signal?.aborted) return;
            await emitUnique(event);
        }
        if (batch.hasMore) continue;
        await sleepAbortable(batch.nextPollMs, args.signal);
    }
};
