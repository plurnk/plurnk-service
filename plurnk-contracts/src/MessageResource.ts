import type { ExteriorActorProfile } from "./ActorIdentity.ts";
import type { LoopLifecycle } from "./LoopLifecycle.ts";
import type { TraceContextCarrier } from "./TraceContext.ts";
import type { JsonSchema } from "./types.generated.ts";

/** Transport-neutral bytes selected for explicit message delivery. */
export interface MessageResource {
    readonly name: string;
    readonly mediaType: string;
    readonly bytes: Uint8Array;
    readonly target?: string;
}

/** Durable receipt descriptor; payloads remain in the immutable content store. */
export interface MessageResourceReceipt {
    readonly name: string;
    readonly mediaType: string;
    readonly contentHash: string;
    readonly target?: string;
}

export type MessageDeliveryKind = "message" | "event";

export interface MessageEvidence {
    readonly kind?: MessageDeliveryKind;
    readonly envelope?: Readonly<Record<string, unknown>>;
    readonly attachments?: readonly MessageResourceReceipt[];
    readonly actor?: ExteriorActorProfile;
    readonly actorPrefix?: string;
    readonly reply?: boolean;
    readonly wake?: boolean;
    readonly outputSchema?: JsonSchema;
    readonly traceContext?: TraceContextCarrier;
}

export interface ApplicationMessage {
    readonly id: number;
    readonly loopId: number;
    readonly direction: "inbound" | "outbound";
    readonly source: string | null;
    readonly actor?: ExteriorActorProfile;
    /** Message addresses answered by an outbound reply; empty for incoming messages. */
    readonly repliedTo: readonly string[];
    readonly body: string;
    readonly data?: unknown;
    readonly envelope?: Readonly<Record<string, unknown>>;
    readonly attachments: readonly MessageResource[];
}

/** {§methods} An accepted message its recipient has not yet observed at a turn boundary ({§message-arrival}). */
export interface ApplicationInboxMessage {
    /** The immutable source address Open Work lists the message by. */
    readonly path: string;
    /** The causal actor's canonical address; null for the operator's own. */
    readonly source: string | null;
    readonly actor?: ExteriorActorProfile;
    readonly kind?: MessageDeliveryKind;
    readonly body: string;
    readonly outputSchema?: JsonSchema;
    readonly loopId: number;
    /** The lifecycle of the loop holding it ({§application-session-observation}): a terminal one will never observe it. */
    readonly lifecycle: LoopLifecycle;
}

/**
 * {§message-source-scheme} Extract the client-supplied message identifier from a canonical
 * `acp://<actor>/sessions/<session>/messages/<messageId>` source address when it matches `sessionId`
 * (or unconditionally when `sessionId` is omitted).
 */
export const extractMessageId = (source: string | null | undefined, sessionId?: string): string | null => {
    if (typeof source !== "string" || source.length === 0) return null;
    try {
        const url = new URL(source);
        if (url.protocol !== "acp:") return null;
        const segments = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
        if (segments.length === 4 && segments[0] === "sessions" && segments[2] === "messages") {
            if (sessionId === undefined) {
                return segments[3] ?? null;
            }
            const sourceSession = segments[1] ?? "";
            const sourceUnqualified = sourceSession.includes("#")
                ? sourceSession.slice(sourceSession.indexOf("#") + 1)
                : sourceSession;
            const targetUnqualified = sessionId.includes("#")
                ? sessionId.slice(sessionId.indexOf("#") + 1)
                : sessionId;
            return sourceSession === sessionId || sourceUnqualified === targetUnqualified
                ? (segments[3] ?? null)
                : null;
        }
        return null;
    } catch {
        return null;
    }
};

/**
 * {§message-source-scheme} Construct the canonical `plurnk:///messages/<session>/<loopId>/<replyId>/<index>/<name>`
 * attachment URI for an outbound reply attachment.
 */
export const buildMessageAttachmentResourceUri = (
    sessionName: string,
    loopId: number,
    replyId: number,
    index: number,
    name: string,
): string => {
    const cleanName = name.trim().length > 0 ? name.trim() : `attachment-${index}`;
    const encodedName = cleanName
        .split("/")
        .filter((part) => part.length > 0 && part !== "." && part !== "..")
        .map((part) => encodeURIComponent(part))
        .join("/");
    return `plurnk:///messages/${encodeURIComponent(sessionName)}/${loopId}/${replyId}/${index}/${encodedName || `attachment-${index}`}`;
};
