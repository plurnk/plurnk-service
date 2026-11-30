import type { ExteriorActorProfile } from "./ActorIdentity.ts";
import type { LoopLifecycle } from "./LoopLifecycle.ts";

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

export interface MessageEvidence {
    readonly envelope?: Readonly<Record<string, unknown>>;
    readonly attachments?: readonly MessageResourceReceipt[];
    readonly actor?: ExteriorActorProfile;
    readonly actorPrefix?: string;
    readonly reply?: boolean;
    readonly wake?: boolean;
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
    readonly body: string;
    readonly loopId: number;
    /** The lifecycle of the loop holding it ({§application-session-observation}): a terminal one will never observe it. */
    readonly lifecycle: LoopLifecycle;
}
