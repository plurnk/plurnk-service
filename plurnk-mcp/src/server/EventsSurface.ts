// {§mcp-http-server} {§mcp-events} — SEP-3415 `io.modelcontextprotocol/events` ServerExtension and EventsCoordinator for `/mcp`.

import type { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes, timingSafeEqual } from "node:crypto";
import {
    ProtocolError,
    ProtocolErrorCode,
    fromJsonSchema,
    type JsonSchemaType,
    type Result,
    type ServerContext,
    type ServerExtension,
} from "@modelcontextprotocol/server";
import {
    Validator,
    isRecord,
    isSessionCapabilitySubset,
    type SessionCapabilityScope,
} from "@plurnk/plurnk-contracts";
import type { ApplicationPort } from "@plurnk/plurnk-contracts/port";
import { GuardBlockedError, outboundFetch } from "@plurnk/plurnk-meta";
import {
    canonicalJson,
    decodeWebhookSecret,
    deriveSubscriptionId,
    signWebhookPayload,
    type EventOccurrence,
    type EventTypeDescriptor,
    type WebhookDeliveryStatus,
    type WebhookLastError,
} from "../events.ts";
import {
    MCP_ERROR_CALLBACK_ENDPOINT,
    MCP_ERROR_FORBIDDEN,
    MCP_ERROR_NOT_FOUND,
    MCP_ERROR_RESOURCE_EXHAUSTED,
    MCP_ERROR_UNSUPPORTED,
    MCP_EVENTS_EXTENSION_ID,
} from "../protocol.ts";
import type { McpCallerClaims, McpRequestContext, McpRouteTarget } from "./EventBus.ts";
import { plurnkJsonSchemaValidator } from "./ToolCatalog.ts";

export type WebhookFetchFn = (url: string, init: RequestInit) => Promise<Response>;

export interface EventsCoordinatorOptions {
    readonly bufferSize: number;
    readonly heartbeatMs: number;
    readonly maxSubscriptions: number;
    readonly webhookTtlMs: number;
    readonly webhookFetch?: WebhookFetchFn;
    readonly webhookMinTtlMs?: number;
    readonly webhookRotationGraceMs?: number;
    readonly webhookRetryBaseMs?: number;
}

const SUBSCRIPTION_ID_META_KEY = "io.modelcontextprotocol/subscriptionId";
const WEBHOOK_WELL_KNOWN_PATH = "/.well-known/mcp-webhook-receiver.json";
const WEBHOOK_RETRY_ATTEMPTS = 4;
const WEBHOOK_MAX_BODY_BYTES = 262_144;
const WEBHOOK_DEFAULT_MIN_TTL_MS = 60_000;
const WEBHOOK_DEFAULT_ROTATION_GRACE_MS = 60_000;
const WEBHOOK_DEFAULT_RETRY_BASE_MS = 250;
const POLL_BATCH_CAP = 50;
const MIN_HEARTBEAT_CLAMP_MS = 100;

const SERVER_EVENT_TYPES: readonly EventTypeDescriptor[] = Object.freeze([
    {
        name: "workspace.file.changed",
        title: "Workspace File Changed",
        description: "Emitted when a workspace file is created, edited, moved, copied, or deleted.",
        delivery: ["poll", "push", "webhook"],
        inputSchema: {
            type: "object",
            additionalProperties: false,
            properties: {
                prefix: {
                    type: "string",
                    description: "Optional workspace:/// URI prefix filter.",
                    "x-mcp-header": "Prefix",
                },
            },
        },
        payloadSchema: {
            type: "object",
            additionalProperties: false,
            required: ["uri", "op"],
            properties: {
                uri: { type: "string" },
                op: { type: "string" },
                coordinate: { type: "string" },
            },
        },
    },
    {
        name: "session.status.changed",
        title: "Session Status Changed",
        description: "Emitted when a model session transitions between running, parked, and idle states.",
        delivery: ["poll", "push", "webhook"],
        inputSchema: {
            type: "object",
            additionalProperties: false,
            properties: {
                session: {
                    type: "string",
                    description: "Optional session name filter.",
                    "x-mcp-header": "Session",
                },
            },
        },
        payloadSchema: {
            type: "object",
            additionalProperties: false,
            required: ["session", "status"],
            properties: {
                session: { type: "string" },
                status: { type: "string" },
                loopId: { type: "integer" },
                reason: { type: "string" },
            },
        },
    },
    {
        name: "session.message.created",
        title: "Session Message Created",
        description: "Emitted when an inbound or outbound message is recorded in a session.",
        delivery: ["poll", "push", "webhook"],
        inputSchema: {
            type: "object",
            additionalProperties: false,
            properties: {
                session: {
                    type: "string",
                    description: "Optional session name filter.",
                    "x-mcp-header": "Session",
                },
            },
        },
        payloadSchema: {
            type: "object",
            additionalProperties: false,
            required: ["session", "direction"],
            properties: {
                session: { type: "string" },
                direction: { type: "string", enum: ["inbound", "outbound"] },
                actor: { type: "string" },
                coordinate: { type: "string" },
                preview: { type: "string" },
            },
        },
    },
    {
        name: "session.gate.opened",
        title: "Session Gate Opened",
        description: "Emitted when a session pauses on an approval proposal or client interaction gate.",
        delivery: ["poll", "push", "webhook"],
        inputSchema: {
            type: "object",
            additionalProperties: false,
            properties: {
                session: {
                    type: "string",
                    description: "Optional session name filter.",
                    "x-mcp-header": "Session",
                },
            },
        },
        payloadSchema: {
            type: "object",
            additionalProperties: false,
            required: ["session", "kind", "gateId"],
            properties: {
                session: { type: "string" },
                kind: { type: "string", enum: ["proposal", "interaction"] },
                gateId: { type: "integer" },
                summary: { type: "string" },
            },
        },
    },
]);

const EVENT_TYPE_BY_NAME = new Map<string, EventTypeDescriptor>(
    SERVER_EVENT_TYPES.map((descriptor) => [descriptor.name, descriptor]),
);

export const serverEventDescriptor = (name: string): EventTypeDescriptor | undefined =>
    EVENT_TYPE_BY_NAME.get(name);

interface BufferedServerEvent {
    readonly seq: number;
    readonly cursor: string;
    readonly eventId: string;
    readonly name: string;
    readonly timestamp: string;
    readonly timestampMs: number;
    readonly workspaceId: number;
    readonly sessionId: number | null;
    readonly sessionName: string | null;
    readonly data: Readonly<Record<string, unknown>>;
}

interface PushSubscriber {
    readonly workspaceId: number;
    readonly pinnedSessionId: number | null;
    readonly pinnedSessionName: string | undefined;
    readonly capabilityScope: SessionCapabilityScope;
    readonly eventName: string;
    readonly args: Readonly<Record<string, unknown>>;
    readonly deliver: (record: BufferedServerEvent) => void;
    readonly terminate: (code: number, message: string, data?: Record<string, unknown>) => void;
}

interface WebhookSubscription {
    readonly key: string;
    readonly id: string;
    readonly principal: string;
    readonly workspaceId: number;
    readonly pinnedSessionId: number | null;
    readonly pinnedSessionName: string | undefined;
    readonly capabilityScope: SessionCapabilityScope;
    readonly url: string;
    readonly eventName: string;
    readonly args: Readonly<Record<string, unknown>>;
    secret: Buffer;
    previousSecret: Buffer | null;
    previousSecretExpiresAt: number;
    expiresAtMs: number;
    watermarkSeq: number;
    inFlightSeqs: Set<number>;
    active: boolean;
    lastDeliveryAt: string | null;
    lastError: WebhookLastError | null;
    failedSince: string | null;
    consecutiveFailures: number;
    expiryTimer: NodeJS.Timeout | null;
    closed: boolean;
}

const formatCursor = (workspaceId: number, seq: number): string => `ev:${workspaceId}:${seq}`;

const parseCursor = (
    raw: string | null | undefined,
    workspaceId: number,
): { readonly kind: "now" } | { readonly kind: "seq"; readonly seq: number } | { readonly kind: "stale" } => {
    if (raw === undefined || raw === null) return { kind: "now" };
    const match = /^ev:([1-9]\d*):(\d+)$/u.exec(raw);
    if (match === null) return { kind: "stale" };
    const ws = Number(match[1]);
    const seq = Number(match[2]);
    if (ws !== workspaceId || !Number.isSafeInteger(seq) || seq < 0) return { kind: "stale" };
    return { kind: "seq", seq };
};

const eventMatchesFilter = (
    record: BufferedServerEvent,
    eventName: string,
    args: Readonly<Record<string, unknown>>,
    pinnedSessionId: number | null,
    pinnedSessionName: string | undefined,
): boolean => {
    if (record.name !== eventName) return false;
    if (pinnedSessionId !== null && record.sessionId !== null && record.sessionId !== pinnedSessionId) {
        return false;
    }
    if (pinnedSessionName !== undefined && record.sessionName !== null && record.sessionName !== pinnedSessionName) {
        return false;
    }
    if (eventName === "workspace.file.changed") {
        const prefix = typeof args.prefix === "string" ? args.prefix : undefined;
        if (prefix !== undefined && typeof record.data.uri === "string" && !record.data.uri.startsWith(prefix)) {
            return false;
        }
        return true;
    }
    const requestedSession = typeof args.session === "string" ? args.session : undefined;
    if (requestedSession !== undefined) {
        if (record.sessionName !== requestedSession && record.data.session !== requestedSession) {
            return false;
        }
    }
    return true;
};

const classifyDeliveryFailure = (cause: unknown): WebhookLastError => {
    if (cause instanceof GuardBlockedError) return "connection_refused";
    if (cause instanceof Error) {
        if (cause.name === "AbortError" || cause.name === "TimeoutError") return "timeout";
        const msg = `${cause.name} ${cause.message}`.toLowerCase();
        if (msg.includes("tls") || msg.includes("ssl") || msg.includes("cert")) return "tls_error";
        if (msg.includes("timeout") || msg.includes("timed out")) return "timeout";
    }
    return "connection_refused";
};

const defaultWebhookFetch: WebhookFetchFn = (url, init) =>
    outboundFetch(url, {
        ...init,
        publicOnly: true,
        redirect: "manual",
    });

/** {§mcp-events} — daemon-scoped ring buffer, push fan-out, and webhook delivery coordinator for `/mcp`. */
export class EventsCoordinator {
    readonly #opts: EventsCoordinatorOptions;
    readonly #fetch: WebhookFetchFn;
    readonly #buffers = new Map<number, { nextSeq: number; events: BufferedServerEvent[] }>();
    readonly #pushSubscribers = new Set<PushSubscriber>();
    readonly #webhooks = new Map<string, WebhookSubscription>();
    readonly #verifiedEndpoints = new Map<string, number>();
    #closed = false;

    constructor(opts: EventsCoordinatorOptions) {
        this.#opts = opts;
        this.#fetch = opts.webhookFetch ?? defaultWebhookFetch;
    }

    get heartbeatMs(): number {
        return this.#opts.heartbeatMs;
    }

    recordEvent(args: {
        readonly workspaceId: number;
        readonly name: string;
        readonly data: Readonly<Record<string, unknown>>;
        readonly sessionId?: number | null;
        readonly sessionName?: string | null;
        readonly eventId?: string;
        readonly timestampMs?: number;
    }): BufferedServerEvent | null {
        if (this.#closed) return null;
        let ring = this.#buffers.get(args.workspaceId);
        if (ring === undefined) {
            ring = { nextSeq: 0, events: [] };
            this.#buffers.set(args.workspaceId, ring);
        }
        ring.nextSeq += 1;
        const seq = ring.nextSeq;
        const timestampMs = args.timestampMs ?? Date.now();
        const record: BufferedServerEvent = {
            seq,
            cursor: formatCursor(args.workspaceId, seq),
            eventId: args.eventId ?? `evt_${args.workspaceId}_${seq}_${randomBytes(4).toString("hex")}`,
            name: args.name,
            timestamp: new Date(timestampMs).toISOString(),
            timestampMs,
            workspaceId: args.workspaceId,
            sessionId: args.sessionId ?? null,
            sessionName: args.sessionName ?? null,
            data: args.data,
        };
        ring.events.push(record);
        if (ring.events.length > this.#opts.bufferSize) {
            ring.events.splice(0, ring.events.length - this.#opts.bufferSize);
        }

        for (const sub of this.#pushSubscribers) {
            if (sub.workspaceId !== args.workspaceId) continue;
            if (
                eventMatchesFilter(
                    record,
                    sub.eventName,
                    sub.args,
                    sub.pinnedSessionId,
                    sub.pinnedSessionName,
                )
            ) {
                try {
                    sub.deliver(record);
                } catch {
                    // Isolate failing subscriber streams.
                }
            }
        }

        for (const sub of this.#webhooks.values()) {
            if (sub.closed || !sub.active || sub.workspaceId !== args.workspaceId) continue;
            if (
                eventMatchesFilter(
                    record,
                    sub.eventName,
                    sub.args,
                    sub.pinnedSessionId,
                    sub.pinnedSessionName,
                )
            ) {
                void this.#deliverWebhookOccurrence(sub, record);
            }
        }

        return record;
    }

    headCursor(workspaceId: number): string {
        const ring = this.#buffers.get(workspaceId);
        return formatCursor(workspaceId, ring?.nextSeq ?? 0);
    }

    readSince(args: {
        readonly workspaceId: number;
        readonly eventName: string;
        readonly filterArgs: Readonly<Record<string, unknown>>;
        readonly pinnedSessionId: number | null;
        readonly pinnedSessionName: string | undefined;
        readonly cursor: string | null | undefined;
        readonly maxAgeMs?: number;
        readonly maxEvents?: number;
    }): {
        readonly events: BufferedServerEvent[];
        readonly cursor: string;
        readonly truncated: boolean;
        readonly hasMore: boolean;
    } {
        const ring = this.#buffers.get(args.workspaceId);
        const headSeq = ring?.nextSeq ?? 0;
        const parsed = parseCursor(args.cursor, args.workspaceId);
        if (parsed.kind === "now") {
            return {
                events: [],
                cursor: formatCursor(args.workspaceId, headSeq),
                truncated: false,
                hasMore: false,
            };
        }
        if (parsed.kind === "stale") {
            return {
                events: [],
                cursor: formatCursor(args.workspaceId, headSeq),
                truncated: true,
                hasMore: false,
            };
        }
        const rows = ring?.events ?? [];
        const oldestSeq = rows.length > 0 ? rows[0].seq : headSeq + 1;
        let truncated = false;
        let startSeq = parsed.seq;
        if (parsed.seq > headSeq || (rows.length > 0 && parsed.seq < oldestSeq - 1)) {
            truncated = true;
            startSeq = rows.length > 0 ? oldestSeq - 1 : headSeq;
        }
        const ageFloorMs =
            typeof args.maxAgeMs === "number" && Number.isFinite(args.maxAgeMs) && args.maxAgeMs >= 0
                ? Date.now() - args.maxAgeMs
                : null;
        const matched: BufferedServerEvent[] = [];
        for (const row of rows) {
            if (row.seq <= startSeq) continue;
            if (ageFloorMs !== null && row.timestampMs < ageFloorMs) {
                truncated = true;
                continue;
            }
            if (
                eventMatchesFilter(
                    row,
                    args.eventName,
                    args.filterArgs,
                    args.pinnedSessionId,
                    args.pinnedSessionName,
                )
            ) {
                matched.push(row);
            }
        }
        const cap =
            typeof args.maxEvents === "number" && Number.isSafeInteger(args.maxEvents) && args.maxEvents > 0
                ? args.maxEvents
                : POLL_BATCH_CAP;
        const hasMore = matched.length > cap;
        const batch = hasMore ? matched.slice(0, cap) : matched;
        const nextCursor = hasMore && batch.length > 0
            ? batch[batch.length - 1].cursor
            : formatCursor(args.workspaceId, headSeq);
        return {
            events: batch,
            cursor: nextCursor,
            truncated,
            hasMore,
        };
    }

    addPushSubscriber(sub: PushSubscriber): () => void {
        this.#pushSubscribers.add(sub);
        return () => this.#pushSubscribers.delete(sub);
    }

    async subscribeWebhook(args: {
        readonly principal: string;
        readonly workspaceId: number;
        readonly pinnedSessionId: number | null;
        readonly pinnedSessionName: string | undefined;
        readonly capabilityScope: SessionCapabilityScope;
        readonly eventName: string;
        readonly filterArgs: Readonly<Record<string, unknown>>;
        readonly url: string;
        readonly secret: Buffer;
        readonly cursor: string | null | undefined;
        readonly maxAgeMs?: number;
        readonly ttlMs?: number | null;
    }): Promise<{
        readonly id: string;
        readonly refreshBefore: string;
        readonly cursor: string;
        readonly truncated: boolean;
        readonly deliveryStatus?: WebhookDeliveryStatus;
    }> {
        const key = canonicalJson([args.principal, args.url, args.eventName, args.filterArgs]);
        const id = deriveSubscriptionId(args.principal, args.url, args.eventName, args.filterArgs);
        const nowMs = Date.now();
        const existing = this.#webhooks.get(key);

        if (existing === undefined && this.#webhooks.size >= this.#opts.maxSubscriptions) {
            throw new ProtocolError(
                MCP_ERROR_RESOURCE_EXHAUSTED,
                "Maximum webhook subscription limit reached.",
                { limit: "subscriptions", max: this.#opts.maxSubscriptions },
            );
        }

        const verificationKey = `${args.principal}\0${args.url}`;
        const verifiedUntil = this.#verifiedEndpoints.get(verificationKey) ?? 0;
        if (verifiedUntil <= nowMs) {
            await this.#verifyWebhookEndpoint(args.url, id, args.secret);
            this.#verifiedEndpoints.set(verificationKey, nowMs + this.#opts.webhookTtlMs);
        }

        const minTtl = Math.min(this.#opts.webhookMinTtlMs ?? WEBHOOK_DEFAULT_MIN_TTL_MS, this.#opts.webhookTtlMs);
        const requestedTtl =
            args.ttlMs === undefined || args.ttlMs === null
                ? this.#opts.webhookTtlMs
                : Math.min(Math.max(args.ttlMs, minTtl), this.#opts.webhookTtlMs);
        const expiresAtMs = nowMs + requestedTtl;
        const refreshBefore = new Date(expiresAtMs).toISOString();

        if (existing !== undefined) {
            const statusSnapshot: WebhookDeliveryStatus = {
                active: existing.active,
                lastDeliveryAt: existing.lastDeliveryAt,
                lastError: existing.lastError,
                ...(existing.failedSince !== null ? { failedSince: existing.failedSince } : {}),
            };
            if (!existing.secret.equals(args.secret)) {
                existing.previousSecret = existing.secret;
                existing.previousSecretExpiresAt =
                    nowMs + (this.#opts.webhookRotationGraceMs ?? WEBHOOK_DEFAULT_ROTATION_GRACE_MS);
                existing.secret = args.secret;
            }
            existing.expiresAtMs = expiresAtMs;
            existing.active = true;
            existing.consecutiveFailures = 0;
            this.#armWebhookExpiry(existing);
            const watermark = this.#currentWatermarkCursor(existing);
            return {
                id: existing.id,
                refreshBefore,
                cursor: watermark,
                truncated: false,
                deliveryStatus: statusSnapshot,
            };
        }

        const replay = this.readSince({
            workspaceId: args.workspaceId,
            eventName: args.eventName,
            filterArgs: args.filterArgs,
            pinnedSessionId: args.pinnedSessionId,
            pinnedSessionName: args.pinnedSessionName,
            cursor: args.cursor,
            maxAgeMs: args.maxAgeMs,
            maxEvents: this.#opts.bufferSize,
        });
        const headSeq = this.#buffers.get(args.workspaceId)?.nextSeq ?? 0;
        const sub: WebhookSubscription = {
            key,
            id,
            principal: args.principal,
            workspaceId: args.workspaceId,
            pinnedSessionId: args.pinnedSessionId,
            pinnedSessionName: args.pinnedSessionName,
            capabilityScope: args.capabilityScope,
            url: args.url,
            eventName: args.eventName,
            args: args.filterArgs,
            secret: args.secret,
            previousSecret: null,
            previousSecretExpiresAt: 0,
            expiresAtMs,
            watermarkSeq: replay.events.length > 0 ? replay.events[0].seq - 1 : headSeq,
            inFlightSeqs: new Set(),
            active: true,
            lastDeliveryAt: null,
            lastError: null,
            failedSince: null,
            consecutiveFailures: 0,
            expiryTimer: null,
            closed: false,
        };
        this.#webhooks.set(key, sub);
        this.#armWebhookExpiry(sub);

        for (const event of replay.events) {
            void this.#deliverWebhookOccurrence(sub, event);
        }

        return {
            id: sub.id,
            refreshBefore,
            cursor: this.#currentWatermarkCursor(sub),
            truncated: replay.truncated,
        };
    }

    unsubscribeWebhook(args: {
        readonly principal: string;
        readonly url: string;
        readonly eventName: string;
        readonly filterArgs: Readonly<Record<string, unknown>>;
    }): boolean {
        const key = canonicalJson([args.principal, args.url, args.eventName, args.filterArgs]);
        const sub = this.#webhooks.get(key);
        if (sub === undefined) return false;
        this.#disposeWebhook(sub);
        return true;
    }

    workspaceDeleted(workspaceId: number): void {
        this.#buffers.delete(workspaceId);
        for (const sub of [...this.#pushSubscribers]) {
            if (sub.workspaceId === workspaceId) {
                sub.terminate(MCP_ERROR_NOT_FOUND, "Workspace deleted.", { kind: "event" });
            }
        }
        for (const sub of [...this.#webhooks.values()]) {
            if (sub.workspaceId === workspaceId) {
                void this.#sendWebhookControlEnvelope(sub, "terminated", {
                    type: "terminated",
                    error: {
                        code: MCP_ERROR_NOT_FOUND,
                        message: "NotFound",
                        data: { reason: "Workspace deleted" },
                    },
                });
                this.#disposeWebhook(sub);
            }
        }
    }

    close(): void {
        if (this.#closed) return;
        this.#closed = true;
        for (const sub of [...this.#pushSubscribers]) {
            sub.terminate(MCP_ERROR_FORBIDDEN, "Server shutting down.", { reason: "Server shutting down" });
        }
        this.#pushSubscribers.clear();
        for (const sub of [...this.#webhooks.values()]) {
            this.#disposeWebhook(sub);
        }
        this.#webhooks.clear();
        this.#verifiedEndpoints.clear();
        this.#buffers.clear();
    }

    #currentWatermarkCursor(sub: WebhookSubscription): string {
        if (sub.inFlightSeqs.size === 0) {
            const headSeq = this.#buffers.get(sub.workspaceId)?.nextSeq ?? sub.watermarkSeq;
            sub.watermarkSeq = Math.max(sub.watermarkSeq, headSeq);
            return formatCursor(sub.workspaceId, sub.watermarkSeq);
        }
        let minInFlight = Number.POSITIVE_INFINITY;
        for (const seq of sub.inFlightSeqs) {
            if (seq < minInFlight) minInFlight = seq;
        }
        const safeSeq = Math.max(sub.watermarkSeq, minInFlight - 1);
        return formatCursor(sub.workspaceId, safeSeq);
    }

    #activeSecrets(sub: WebhookSubscription): Buffer[] {
        if (sub.previousSecret !== null && Date.now() < sub.previousSecretExpiresAt) {
            return [sub.secret, sub.previousSecret];
        }
        sub.previousSecret = null;
        return [sub.secret];
    }

    #armWebhookExpiry(sub: WebhookSubscription): void {
        if (sub.expiryTimer !== null) clearTimeout(sub.expiryTimer);
        const delayMs = Math.max(1, sub.expiresAtMs - Date.now());
        sub.expiryTimer = setTimeout(() => {
            if (!sub.closed && Date.now() >= sub.expiresAtMs) {
                this.#disposeWebhook(sub);
            }
        }, delayMs);
        sub.expiryTimer.unref();
    }

    #disposeWebhook(sub: WebhookSubscription): void {
        if (sub.closed) return;
        sub.closed = true;
        sub.active = false;
        if (sub.expiryTimer !== null) {
            clearTimeout(sub.expiryTimer);
            sub.expiryTimer = null;
        }
        this.#webhooks.delete(sub.key);
    }

    async #verifyWebhookEndpoint(url: string, subscriptionId: string, secret: Buffer): Promise<void> {
        const parsedUrl = new URL(url);
        const wellKnownUrl = `${parsedUrl.origin}${WEBHOOK_WELL_KNOWN_PATH}`;
        try {
            const wkRes = await this.#fetch(wellKnownUrl, {
                method: "GET",
                headers: { accept: "application/json" },
            });
            if (wkRes.status >= 200 && wkRes.status < 300) {
                const body = (await wkRes.json().catch(() => null)) as unknown;
                if (isRecord(body) && Array.isArray(body.receivers)) {
                    const matched = body.receivers.some(
                        (prefix) => typeof prefix === "string" && prefix.startsWith("/") && parsedUrl.pathname.startsWith(prefix),
                    );
                    if (matched) return;
                }
            }
        } catch (cause) {
            if (cause instanceof GuardBlockedError) {
                throw new ProtocolError(
                    MCP_ERROR_CALLBACK_ENDPOINT,
                    "Webhook callback endpoint blocked by SSRF policy.",
                    { reason: "connection_refused" },
                );
            }
            // Fall through to challenge handshake when .well-known is absent or unreachable.
        }

        const challenge = randomBytes(24).toString("base64url");
        const webhookId = `msg_verification_${randomBytes(12).toString("hex")}`;
        const timestampSec = Math.floor(Date.now() / 1000);
        const rawBody = JSON.stringify({ type: "verification", challenge });
        const signature = signWebhookPayload([secret], webhookId, timestampSec, rawBody);

        let response: Response;
        try {
            response = await this.#fetch(url, {
                method: "POST",
                headers: {
                    "content-type": "application/json",
                    "webhook-id": webhookId,
                    "webhook-timestamp": String(timestampSec),
                    "webhook-signature": signature,
                    "x-mcp-subscription-id": subscriptionId,
                },
                body: rawBody,
            });
        } catch (cause) {
            throw new ProtocolError(
                MCP_ERROR_CALLBACK_ENDPOINT,
                "Webhook callback endpoint verification failed.",
                { reason: classifyDeliveryFailure(cause) },
            );
        }

        if (response.status >= 400 && response.status < 500) {
            throw new ProtocolError(
                MCP_ERROR_CALLBACK_ENDPOINT,
                "Webhook callback endpoint rejected verification.",
                { reason: "http_4xx" },
            );
        }
        if (response.status >= 500 || response.status < 200 || response.status >= 300) {
            throw new ProtocolError(
                MCP_ERROR_CALLBACK_ENDPOINT,
                "Webhook callback endpoint verification failed.",
                { reason: response.status >= 500 ? "http_5xx" : "challenge_failed" },
            );
        }
        const payload = (await response.json().catch(() => null)) as unknown;
        const echoed = isRecord(payload) && typeof payload.challenge === "string" ? payload.challenge : null;
        if (echoed === null) {
            throw new ProtocolError(
                MCP_ERROR_CALLBACK_ENDPOINT,
                "Webhook callback endpoint did not echo verification challenge.",
                { reason: "challenge_failed" },
            );
        }
        const expectedBuf = Buffer.from(challenge, "utf8");
        const echoedBuf = Buffer.from(echoed, "utf8");
        if (expectedBuf.byteLength !== echoedBuf.byteLength || !timingSafeEqual(expectedBuf, echoedBuf)) {
            throw new ProtocolError(
                MCP_ERROR_CALLBACK_ENDPOINT,
                "Webhook callback endpoint echoed mismatched verification challenge.",
                { reason: "challenge_failed" },
            );
        }
    }

    async #deliverWebhookOccurrence(sub: WebhookSubscription, record: BufferedServerEvent): Promise<void> {
        if (sub.closed || !sub.active) return;
        sub.inFlightSeqs.add(record.seq);
        const webhookId = `msg_${randomBytes(12).toString("hex")}`;
        const bodyObj: EventOccurrence = {
            eventId: record.eventId,
            name: record.name,
            timestamp: record.timestamp,
            data: record.data,
            cursor: record.cursor,
        };
        const rawBody = JSON.stringify(bodyObj);
        if (Buffer.byteLength(rawBody, "utf8") > WEBHOOK_MAX_BODY_BYTES) {
            sub.inFlightSeqs.delete(record.seq);
            return;
        }
        try {
            const retryBase = this.#opts.webhookRetryBaseMs ?? WEBHOOK_DEFAULT_RETRY_BASE_MS;
            for (let attempt = 0; attempt < WEBHOOK_RETRY_ATTEMPTS; attempt += 1) {
                if (sub.closed || !sub.active) return;
                const timestampSec = Math.floor(Date.now() / 1000);
                const signature = signWebhookPayload(this.#activeSecrets(sub), webhookId, timestampSec, rawBody);
                try {
                    const res = await this.#fetch(sub.url, {
                        method: "POST",
                        headers: {
                            "content-type": "application/json",
                            "webhook-id": webhookId,
                            "webhook-timestamp": String(timestampSec),
                            "webhook-signature": signature,
                            "x-mcp-subscription-id": sub.id,
                        },
                        body: rawBody,
                    });
                    if (res.status >= 200 && res.status < 300) {
                        sub.lastDeliveryAt = new Date().toISOString();
                        sub.lastError = null;
                        sub.failedSince = null;
                        sub.consecutiveFailures = 0;
                        return;
                    }
                    if (res.status === 410 || res.status === 413) {
                        // SEP-3415 §524, §646: 410 Gone and 413 Payload Too Large are non-retryable without disabling the subscription.
                        return;
                    }
                    const category: WebhookLastError = res.status >= 500 ? "http_5xx" : "http_4xx";
                    sub.lastError = category;
                    sub.failedSince ??= new Date().toISOString();
                } catch (cause) {
                    sub.lastError = classifyDeliveryFailure(cause);
                    sub.failedSince ??= new Date().toISOString();
                }
                if (attempt + 1 < WEBHOOK_RETRY_ATTEMPTS) {
                    await new Promise<void>((resolve) => {
                        const timer = setTimeout(resolve, retryBase * (2 ** attempt));
                        timer.unref();
                    });
                }
            }
            sub.consecutiveFailures += 1;
            if (sub.consecutiveFailures >= WEBHOOK_RETRY_ATTEMPTS) {
                sub.active = false;
            }
        } finally {
            sub.inFlightSeqs.delete(record.seq);
            if (sub.inFlightSeqs.size === 0) {
                sub.watermarkSeq = Math.max(sub.watermarkSeq, record.seq);
            }
        }
    }

    async #sendWebhookControlEnvelope(
        sub: WebhookSubscription,
        envelopeType: "gap" | "terminated",
        payload: Readonly<Record<string, unknown>>,
    ): Promise<void> {
        const webhookId = `msg_${envelopeType}_${randomBytes(12).toString("hex")}`;
        const timestampSec = Math.floor(Date.now() / 1000);
        const rawBody = JSON.stringify(payload);
        const signature = signWebhookPayload(this.#activeSecrets(sub), webhookId, timestampSec, rawBody);
        try {
            await this.#fetch(sub.url, {
                method: "POST",
                headers: {
                    "content-type": "application/json",
                    "webhook-id": webhookId,
                    "webhook-timestamp": String(timestampSec),
                    "webhook-signature": signature,
                    "x-mcp-subscription-id": sub.id,
                },
                body: rawBody,
            });
        } catch {
            // Best-effort control notification on teardown.
        }
    }
}

const EVENTS_LIST_PARAMS_SCHEMA: JsonSchemaType = {
    type: "object",
    additionalProperties: true,
    properties: {
        cursor: { type: "string" },
    },
};

const EVENTS_POLL_PARAMS_SCHEMA: JsonSchemaType = {
    type: "object",
    additionalProperties: true,
    required: ["name"],
    properties: {
        name: { type: "string", minLength: 1 },
        arguments: { type: "object" },
        cursor: { type: ["string", "null"] },
        maxAgeMs: { type: "integer", minimum: 0 },
        maxEvents: { type: "integer", minimum: 1 },
    },
};

const EVENTS_STREAM_PARAMS_SCHEMA: JsonSchemaType = {
    type: "object",
    additionalProperties: true,
    required: ["name"],
    properties: {
        name: { type: "string", minLength: 1 },
        arguments: { type: "object" },
        cursor: { type: ["string", "null"] },
        maxAgeMs: { type: "integer", minimum: 0 },
        heartbeatMs: { type: "integer", minimum: 1 },
    },
};

const EVENTS_SUBSCRIBE_PARAMS_SCHEMA: JsonSchemaType = {
    type: "object",
    additionalProperties: true,
    required: ["name", "delivery"],
    properties: {
        name: { type: "string", minLength: 1 },
        arguments: { type: "object" },
        delivery: {
            type: "object",
            required: ["mode", "url", "secret"],
            properties: {
                mode: { type: "string" },
                url: { type: "string", minLength: 1 },
                secret: { type: "string", minLength: 1 },
            },
        },
        cursor: { type: ["string", "null"] },
        maxAgeMs: { type: "integer", minimum: 0 },
        ttlMs: { type: ["integer", "null"], minimum: 1 },
    },
};

const EVENTS_UNSUBSCRIBE_PARAMS_SCHEMA: JsonSchemaType = {
    type: "object",
    additionalProperties: true,
    required: ["name", "delivery"],
    properties: {
        name: { type: "string", minLength: 1 },
        arguments: { type: "object" },
        delivery: {
            type: "object",
            required: ["url"],
            properties: {
                url: { type: "string", minLength: 1 },
            },
        },
    },
};

const isEventPermittedForTarget = (descriptor: EventTypeDescriptor, target: McpRouteTarget): boolean => {
    if (descriptor.name === "workspace.file.changed") {
        return target.hasEntriesReadAccess || target.hasFilesReadAccess || target.hasSessionAccess;
    }
    return target.hasSessionAccess;
};

const validateAndAuthorizeEventCall = async (args: {
    readonly seam: ApplicationPort;
    readonly target: McpRouteTarget;
    readonly capabilityScope: SessionCapabilityScope;
    readonly name: string;
    readonly rawArguments: unknown;
    readonly deliveryMode: "poll" | "push" | "webhook";
}): Promise<{
    readonly descriptor: EventTypeDescriptor;
    readonly filterArgs: Readonly<Record<string, unknown>>;
    readonly workspaceId: number;
}> => {
    const descriptor = EVENT_TYPE_BY_NAME.get(args.name);
    if (descriptor === undefined) {
        throw new ProtocolError(MCP_ERROR_NOT_FOUND, `Unknown event type '${args.name}'.`, {
            kind: "event",
            name: args.name,
        });
    }
    if (!descriptor.delivery.includes(args.deliveryMode)) {
        throw new ProtocolError(
            MCP_ERROR_UNSUPPORTED,
            `Event '${args.name}' does not support delivery mode '${args.deliveryMode}'.`,
            { feature: "deliveryMode", value: args.deliveryMode },
        );
    }
    if (!isEventPermittedForTarget(descriptor, args.target)) {
        throw new ProtocolError(
            MCP_ERROR_FORBIDDEN,
            `Caller is not authorized to subscribe to event '${args.name}'.`,
            { name: args.name },
        );
    }
    if (args.target.workspaceId === null) {
        throw new ProtocolError(
            MCP_ERROR_NOT_FOUND,
            "Target workspace is not yet materialized.",
            { kind: "event", name: args.name },
        );
    }
    const filterArgs = isRecord(args.rawArguments) ? args.rawArguments : {};
    if (args.rawArguments !== undefined && !isRecord(args.rawArguments)) {
        throw new ProtocolError(ProtocolErrorCode.InvalidParams, "Event arguments must be an object.");
    }
    if (descriptor.inputSchema !== undefined) {
        const checked = Validator.validateJsonSchemaInstance(descriptor.inputSchema, filterArgs);
        if (!checked.valid) {
            const detail = checked.errors
                .map((err) => `${err.instanceLocation || "/"}: ${err.error}`)
                .join("; ");
            throw new ProtocolError(
                ProtocolErrorCode.InvalidParams,
                `Invalid arguments for event '${args.name}': ${detail || "Invalid arguments"}`,
            );
        }
    }
    if (typeof filterArgs.session === "string") {
        if (args.target.isPinnedSession && args.target.pinnedSessionName !== filterArgs.session) {
            throw new ProtocolError(
                MCP_ERROR_FORBIDDEN,
                `Pinned session route cannot subscribe to session '${filterArgs.session}'.`,
            );
        }
        const sessionRow = await args.seam.readSession({
            workspaceId: args.target.workspaceId,
            identity: { name: filterArgs.session },
        });
        if (sessionRow !== null && !isSessionCapabilitySubset(sessionRow.capabilityScope ?? null, args.capabilityScope)) {
            throw new ProtocolError(
                MCP_ERROR_FORBIDDEN,
                `Session '${filterArgs.session}' is outside the caller's capability scope.`,
            );
        }
    }
    return {
        descriptor,
        filterArgs,
        workspaceId: args.target.workspaceId,
    };
};

export const createEventsExtension = (args: {
    readonly seam: ApplicationPort;
    readonly events: EventsCoordinator;
    readonly requestContext: AsyncLocalStorage<McpRequestContext>;
    readonly getTarget: () => McpRouteTarget;
    readonly fallbackClaims: McpCallerClaims;
    readonly pollIntervalMs: number;
}): ServerExtension => {
    const { seam, events, requestContext, getTarget, fallbackClaims, pollIntervalMs } = args;

    const listParamsValidator = fromJsonSchema<{ readonly cursor?: string }>(
        EVENTS_LIST_PARAMS_SCHEMA,
        plurnkJsonSchemaValidator,
    );
    const pollParamsValidator = fromJsonSchema<{
        readonly name: string;
        readonly arguments?: Record<string, unknown>;
        readonly cursor?: string | null;
        readonly maxAgeMs?: number;
        readonly maxEvents?: number;
    }>(EVENTS_POLL_PARAMS_SCHEMA, plurnkJsonSchemaValidator);
    const streamParamsValidator = fromJsonSchema<{
        readonly name: string;
        readonly arguments?: Record<string, unknown>;
        readonly cursor?: string | null;
        readonly maxAgeMs?: number;
        readonly heartbeatMs?: number;
    }>(EVENTS_STREAM_PARAMS_SCHEMA, plurnkJsonSchemaValidator);
    const subscribeParamsValidator = fromJsonSchema<{
        readonly name: string;
        readonly arguments?: Record<string, unknown>;
        readonly delivery: { readonly mode: string; readonly url: string; readonly secret: string };
        readonly cursor?: string | null;
        readonly maxAgeMs?: number;
        readonly ttlMs?: number | null;
    }>(EVENTS_SUBSCRIBE_PARAMS_SCHEMA, plurnkJsonSchemaValidator);
    const unsubscribeParamsValidator = fromJsonSchema<{
        readonly name: string;
        readonly arguments?: Record<string, unknown>;
        readonly delivery: { readonly url: string };
    }>(EVENTS_UNSUBSCRIBE_PARAMS_SCHEMA, plurnkJsonSchemaValidator);

    const resolveCallerScope = (target: McpRouteTarget): SessionCapabilityScope => {
        const reqStore = requestContext.getStore();
        return reqStore?.capabilityScope ?? fallbackClaims.capabilityScope ?? target.capabilityScope;
    };

    const resolveAuthenticatedPrincipal = (): string => {
        const reqStore = requestContext.getStore();
        const subject = reqStore?.subject ?? fallbackClaims.subject ?? null;
        if (subject === null || subject.trim().length === 0) {
            throw new ProtocolError(
                MCP_ERROR_FORBIDDEN,
                "Webhook event subscriptions require an authenticated principal.",
                { reason: "unauthenticated" },
            );
        }
        return subject.trim();
    };

    return {
        id: MCP_EVENTS_EXTENSION_ID,
        setup(extCtx): void {
            extCtx.capability({ listChanged: true });

            extCtx.setRequestHandler(
                "events/list",
                { params: listParamsValidator },
                async (): Promise<Result> => {
                    const target = getTarget();
                    const visible = SERVER_EVENT_TYPES.filter((descriptor) =>
                        isEventPermittedForTarget(descriptor, target),
                    );
                    return {
                        resultType: "complete",
                        events: visible,
                    };
                },
            );

            extCtx.setRequestHandler(
                "events/poll",
                { params: pollParamsValidator },
                async (params): Promise<Result> => {
                    const target = getTarget();
                    const { filterArgs, workspaceId } = await validateAndAuthorizeEventCall({
                        seam,
                        target,
                        capabilityScope: resolveCallerScope(target),
                        name: params.name,
                        rawArguments: params.arguments,
                        deliveryMode: "poll",
                    });
                    const batch = events.readSince({
                        workspaceId,
                        eventName: params.name,
                        filterArgs,
                        pinnedSessionId: target.isPinnedSession ? target.sessionId : null,
                        pinnedSessionName: target.isPinnedSession ? target.pinnedSessionName : undefined,
                        cursor: params.cursor,
                        maxAgeMs: params.maxAgeMs,
                        maxEvents: params.maxEvents,
                    });
                    return {
                        resultType: "complete",
                        events: batch.events.map((row) => ({
                            eventId: row.eventId,
                            name: row.name,
                            timestamp: row.timestamp,
                            data: row.data,
                        })),
                        cursor: batch.cursor,
                        truncated: batch.truncated,
                        hasMore: batch.hasMore,
                        nextPollMs: pollIntervalMs,
                    };
                },
            );

            extCtx.setRequestHandler(
                "events/stream",
                { params: streamParamsValidator },
                async (params, ctx: ServerContext): Promise<Result> => {
                    const target = getTarget();
                    const capabilityScope = resolveCallerScope(target);
                    const { filterArgs, workspaceId } = await validateAndAuthorizeEventCall({
                        seam,
                        target,
                        capabilityScope,
                        name: params.name,
                        rawArguments: params.arguments,
                        deliveryMode: "push",
                    });
                    const subMeta = { [SUBSCRIPTION_ID_META_KEY]: ctx.mcpReq.id };
                    const grantedHeartbeatMs =
                        typeof params.heartbeatMs === "number" && Number.isFinite(params.heartbeatMs)
                            ? Math.min(Math.max(Math.trunc(params.heartbeatMs), MIN_HEARTBEAT_CLAMP_MS), events.heartbeatMs)
                            : events.heartbeatMs;

                    const replay = events.readSince({
                        workspaceId,
                        eventName: params.name,
                        filterArgs,
                        pinnedSessionId: target.isPinnedSession ? target.sessionId : null,
                        pinnedSessionName: target.isPinnedSession ? target.pinnedSessionName : undefined,
                        cursor: params.cursor,
                        maxAgeMs: params.maxAgeMs,
                    });

                    let latestCursor = replay.cursor;
                    let latestSeq = replay.events.at(-1)?.seq ?? 0;

                    await ctx.mcpReq.notify({
                        method: "notifications/events/active",
                        params: {
                            cursor: latestCursor,
                            truncated: replay.truncated,
                            heartbeatMs: grantedHeartbeatMs,
                            _meta: subMeta,
                        },
                    });

                    for (const row of replay.events) {
                        if (ctx.mcpReq.signal.aborted) break;
                        latestCursor = row.cursor;
                        latestSeq = Math.max(latestSeq, row.seq);
                        await ctx.mcpReq.notify({
                            method: "notifications/events/event",
                            params: {
                                eventId: row.eventId,
                                name: row.name,
                                timestamp: row.timestamp,
                                data: row.data,
                                cursor: row.cursor,
                                _meta: subMeta,
                            },
                        });
                    }

                    if (!ctx.mcpReq.signal.aborted) {
                        await new Promise<void>((resolve) => {
                            let ended = false;
                            let sendChain = Promise.resolve();
                            let hbTimer: NodeJS.Timeout | undefined;
                            const finish = (): void => {
                                if (ended) return;
                                ended = true;
                                if (hbTimer !== undefined) clearTimeout(hbTimer);
                                unsubscribe();
                                ctx.mcpReq.signal.removeEventListener("abort", finish);
                                void sendChain.finally(() => resolve());
                            };
                            const enqueue = (task: () => Promise<void>): void => {
                                sendChain = sendChain
                                    .then(() => (ended ? undefined : task()))
                                    .catch(() => finish());
                            };
                            const armHeartbeat = (): void => {
                                if (ended) return;
                                if (hbTimer !== undefined) clearTimeout(hbTimer);
                                hbTimer = setTimeout(() => {
                                    if (ended) return;
                                    latestCursor = events.headCursor(workspaceId);
                                    enqueue(() =>
                                        ctx.mcpReq.notify({
                                            method: "notifications/events/heartbeat",
                                            params: { cursor: latestCursor, _meta: subMeta },
                                        }),
                                    );
                                    armHeartbeat();
                                }, grantedHeartbeatMs);
                                hbTimer.unref();
                            };
                            const unsubscribe = events.addPushSubscriber({
                                workspaceId,
                                pinnedSessionId: target.isPinnedSession ? target.sessionId : null,
                                pinnedSessionName: target.isPinnedSession ? target.pinnedSessionName : undefined,
                                capabilityScope,
                                eventName: params.name,
                                args: filterArgs,
                                deliver: (record) => {
                                    if (ended || record.seq <= latestSeq) return;
                                    latestSeq = record.seq;
                                    latestCursor = record.cursor;
                                    armHeartbeat();
                                    enqueue(() =>
                                        ctx.mcpReq.notify({
                                            method: "notifications/events/event",
                                            params: {
                                                eventId: record.eventId,
                                                name: record.name,
                                                timestamp: record.timestamp,
                                                data: record.data,
                                                cursor: record.cursor,
                                                _meta: subMeta,
                                            },
                                        }),
                                    );
                                },
                                terminate: (code, message, data) => {
                                    if (ended) return;
                                    ended = true;
                                    if (hbTimer !== undefined) clearTimeout(hbTimer);
                                    unsubscribe();
                                    ctx.mcpReq.signal.removeEventListener("abort", finish);
                                    sendChain = sendChain
                                        .then(() =>
                                            ctx.mcpReq.notify({
                                                method: "notifications/events/terminated",
                                                params: {
                                                    error: {
                                                        code,
                                                        message,
                                                        ...(data !== undefined ? { data } : {}),
                                                    },
                                                    _meta: subMeta,
                                                },
                                            }),
                                        )
                                        .catch(() => undefined);
                                    void sendChain.finally(() => resolve());
                                },
                            });
                            ctx.mcpReq.signal.addEventListener("abort", finish, { once: true });
                            armHeartbeat();
                        });
                    }

                    return {
                        resultType: "complete",
                        _meta: subMeta,
                    };
                },
            );

            extCtx.setRequestHandler(
                "events/subscribe",
                { params: subscribeParamsValidator },
                async (params): Promise<Result> => {
                    const principal = resolveAuthenticatedPrincipal();
                    const target = getTarget();
                    const capabilityScope = resolveCallerScope(target);
                    if (params.delivery.mode !== "webhook") {
                        throw new ProtocolError(
                            ProtocolErrorCode.InvalidParams,
                            "events/subscribe delivery.mode must be 'webhook'.",
                        );
                    }
                    let parsedUrl: URL;
                    try {
                        parsedUrl = new URL(params.delivery.url);
                    } catch {
                        throw new ProtocolError(
                            ProtocolErrorCode.InvalidParams,
                            "events/subscribe delivery.url must be a valid https:// URL.",
                        );
                    }
                    if (parsedUrl.protocol !== "https:") {
                        throw new ProtocolError(
                            ProtocolErrorCode.InvalidParams,
                            "events/subscribe delivery.url must use https://.",
                        );
                    }
                    const decodedSecret = decodeWebhookSecret(params.delivery.secret);
                    if (decodedSecret === null) {
                        throw new ProtocolError(
                            ProtocolErrorCode.InvalidParams,
                            "events/subscribe delivery.secret must be 'whsec_' followed by base64 of 24 to 64 bytes.",
                        );
                    }
                    const { filterArgs, workspaceId } = await validateAndAuthorizeEventCall({
                        seam,
                        target,
                        capabilityScope,
                        name: params.name,
                        rawArguments: params.arguments,
                        deliveryMode: "webhook",
                    });
                    const res = await events.subscribeWebhook({
                        principal,
                        workspaceId,
                        pinnedSessionId: target.isPinnedSession ? target.sessionId : null,
                        pinnedSessionName: target.isPinnedSession ? target.pinnedSessionName : undefined,
                        capabilityScope,
                        eventName: params.name,
                        filterArgs,
                        url: parsedUrl.href,
                        secret: decodedSecret,
                        cursor: params.cursor,
                        maxAgeMs: params.maxAgeMs,
                        ttlMs: params.ttlMs,
                    });
                    return {
                        resultType: "complete",
                        ...res,
                    };
                },
            );

            extCtx.setRequestHandler(
                "events/unsubscribe",
                { params: unsubscribeParamsValidator },
                async (params): Promise<Result> => {
                    const principal = resolveAuthenticatedPrincipal();
                    let parsedUrl: URL;
                    try {
                        parsedUrl = new URL(params.delivery.url);
                    } catch {
                        throw new ProtocolError(
                            ProtocolErrorCode.InvalidParams,
                            "events/unsubscribe delivery.url must be a valid https:// URL.",
                        );
                    }
                    if (parsedUrl.protocol !== "https:") {
                        throw new ProtocolError(
                            ProtocolErrorCode.InvalidParams,
                            "events/unsubscribe delivery.url must use https://.",
                        );
                    }
                    const filterArgs = isRecord(params.arguments) ? params.arguments : {};
                    const removed = events.unsubscribeWebhook({
                        principal,
                        url: parsedUrl.href,
                        eventName: params.name,
                        filterArgs,
                    });
                    if (!removed) {
                        throw new ProtocolError(
                            MCP_ERROR_NOT_FOUND,
                            "Matching webhook subscription does not exist.",
                            { kind: "subscription", name: params.name },
                        );
                    }
                    return { resultType: "complete" };
                },
            );
        },
    };
};
