// {§acp-session-owner} {§acp-topology-scope} {§acp-http-authorization}
// Shared per-connection agent context, subtree teardown helpers, and prompt segment utilities.

import type { McpOverAcpHttpBridge } from "@agentclientprotocol/sdk/experimental/mcp-http";
import type { McpOverAcpCaller, PromptResponse, SessionUpdate } from "@agentclientprotocol/sdk/experimental/v2/unstable";
import { extensionForMimetype, isRecord, type TraceContextCarrier } from "@plurnk/plurnk-contracts";
import type { ApplicationPort } from "@plurnk/plurnk-contracts/port";
import type { PlurnkActionCallbacks } from "../actions.ts";
import type { ActorDirectory } from "../actors.ts";
import type { ResolvedModuleOptions } from "../config.ts";
import type { OptionSyncTracker } from "../events.ts";
import type { GateTracker } from "../gates.ts";
import { OWNER_ADDRESS, isAcpOwnerAddress, type AcpPeer, type BoundSession } from "../sessions.ts";

export interface PromptIdempotencyEntry {
    readonly promptHash: string;
    readonly promise: Promise<PromptResponse>;
}

export const recordPromptIdempotency = (
    store: Map<string, PromptIdempotencyEntry>,
    key: string,
    entry: PromptIdempotencyEntry,
): void => {
    store.set(key, entry);
};

export const evictSessionPromptIdempotency = (
    store: Map<string, PromptIdempotencyEntry>,
    workspaceId: number,
    subtreeIds: ReadonlySet<number>,
): void => {
    for (const key of [...store.keys()]) {
        const firstSep = key.indexOf(":");
        if (firstSep <= 0) continue;
        const secondSep = key.indexOf(":", firstSep + 1);
        if (secondSep <= firstSep + 1) continue;
        const ws = Number(key.slice(0, firstSep));
        const sid = Number(key.slice(firstSep + 1, secondSep));
        if (ws === workspaceId && subtreeIds.has(sid)) {
            store.delete(key);
        }
    }
};

export interface ConnectionAgentContext {
    readonly seam: ApplicationPort;
    readonly opts: ResolvedModuleOptions;
    readonly actorDirectory?: ActorDirectory;
    readonly peers: Set<AcpPeer>;
    readonly gates: GateTracker;
    readonly optionSync: OptionSyncTracker;
    readonly promptIdempotency: Map<string, PromptIdempotencyEntry>;
    readonly httpOrigin: () => string;
    readonly requestSubject?: (fallback?: string | null) => string | null;
    readonly requestHandle?: (fallback?: string) => string | undefined;
    readonly requestName?: (fallback?: string) => string | undefined;
    readonly requestPicture?: (fallback?: string) => string | undefined;
    readonly requestLocale?: (fallback?: string) => string | undefined;
    readonly requestZoneinfo?: (fallback?: string) => string | undefined;
    readonly requestScopes?: (fallback?: readonly string[]) => readonly string[] | undefined;
    readonly requestCanDelegateActor?: (fallback?: boolean) => boolean | undefined;
    readonly requestIdentityAssertion?: (fallback?: string) => string | undefined;
    readonly requestExpiresAt?: (fallback?: number) => number | undefined;
    readonly requestTraceContext?: (fallback?: TraceContextCarrier) => TraceContextCarrier | undefined;
    readonly requestPassive?: () => boolean | undefined;
    readonly withQuiescenceProbe?: <T>(run: () => Promise<T>) => Promise<T>;
    readonly notifyPeerSession: (peer: AcpPeer, sessionId: string, update: SessionUpdate) => void;
    readonly broadcastSessionUpdate: (
        workspaceId: number,
        sessionId: number,
        buildUpdates: (session: BoundSession) => readonly { readonly sessionId: string; readonly update: SessionUpdate }[],
    ) => void;
}

export interface AgentPeerRuntime {
    readonly host: ConnectionAgentContext;
    readonly peer: AcpPeer;
    readonly serviceVersion: string;
    readonly mcpCaller: McpOverAcpCaller;
    readonly mcpBridge: McpOverAcpHttpBridge;
    readonly actionCallbacks: PlurnkActionCallbacks;
    readonly notifyWorkspaceCommandsChanged: (workspaceId: number, excludePeer?: AcpPeer) => Promise<void>;
    readonly activeScopes: () => readonly string[] | undefined;
    readonly activeTraceContext?: () => TraceContextCarrier | undefined;
}

export const toEpochMs = (ts: string | number | null | undefined): number | null => {
    if (typeof ts === "number" && Number.isFinite(ts)) return ts;
    if (typeof ts === "string") {
        const parsed = Date.parse(ts);
        return Number.isFinite(parsed) ? parsed : null;
    }
    return null;
};

/** {§acp-http-authorization} A prompt attachment is named by its URI's last path segment; the whole URI stays its target. */
export const uriLeaf = (uri: string): string | null => {
    let pathname: string;
    try {
        pathname = new URL(uri).pathname;
    } catch {
        pathname = uri.split(/[?#]/u)[0] ?? "";
    }
    const segment = pathname.slice(pathname.lastIndexOf("/") + 1);
    let leaf: string;
    try {
        leaf = decodeURIComponent(segment);
    } catch {
        leaf = segment;
    }
    return leaf.length > 0 && !leaf.includes("/") && leaf !== "." && leaf !== ".." ? leaf : null;
};

export const resolveMediaAttachmentIdentity = (
    rawBlock: unknown,
    blockType: "image" | "audio",
    mimeType: string,
): { readonly name: string; readonly target?: string } => {
    const record = isRecord(rawBlock) ? rawBlock : null;
    const meta = record !== null && isRecord(record._meta) ? record._meta : null;
    const plurnk = meta !== null && isRecord(meta.plurnk) ? meta.plurnk : null;
    const rawUri =
        typeof record?.uri === "string" && record.uri.length > 0
            ? record.uri
            : typeof plurnk?.uri === "string" && plurnk.uri.length > 0
              ? plurnk.uri
              : undefined;
    const metaName = typeof plurnk?.name === "string" && plurnk.name.trim().length > 0 ? uriLeaf(plurnk.name.trim()) : null;
    const baseName = metaName ?? (rawUri !== undefined ? uriLeaf(rawUri) : null) ?? blockType;
    const hasExtension = /\.[A-Za-z0-9]{1,10}$/u.test(baseName);
    const name = hasExtension ? baseName : `${baseName}${extensionForMimetype(mimeType)}`;
    return rawUri !== undefined ? { name, target: rawUri } : { name };
};

export type PromptSegment = { readonly kind: "text" | "skill"; readonly value: string };

export const joinPromptSegments = (segments: readonly PromptSegment[]): string => {
    if (!segments.some((s) => s.kind === "text" && s.value.trim().length > 0)) {
        return "";
    }
    let out = "";
    let prevKind: "text" | "skill" | null = null;
    for (const seg of segments) {
        if (seg.value.length === 0) continue;
        if (out.length === 0) {
            out = seg.value;
            prevKind = seg.kind;
            continue;
        }
        if (seg.kind === "skill" || prevKind === "skill") {
            if (/[\s([{]$/u.test(out) || /^[\s.,;:!?)\]}]/u.test(seg.value)) {
                out += seg.value;
            } else {
                out += ` ${seg.value}`;
            }
        } else {
            out += `\n${seg.value}`;
        }
        prevKind = seg.kind;
    }
    return out;
};

export const cancelSubtreeWork = async (
    seam: ApplicationPort,
    gates: GateTracker,
    workspaceId: number,
    subtreeIds: ReadonlySet<number>,
    reason: string,
): Promise<void> => {
    const [proposals, interactions] = await Promise.all([
        seam.pendingProposals(workspaceId).catch(() => []),
        seam.pendingClientInteractions(workspaceId).catch(() => []),
    ]);
    for (const p of proposals) {
        if (subtreeIds.has(p.sessionId) && p.disposition.decision === "review") {
            const ownerAddress = isAcpOwnerAddress(p.owner) ? p.owner : OWNER_ADDRESS;
            await seam
                .resolveProposal(p.logEntryId, { decision: "cancel" }, { workspaceId, address: ownerAddress })
                .catch(() => undefined);
        }
    }
    for (const i of interactions) {
        if (subtreeIds.has(i.sessionId)) {
            const ownerAddress = isAcpOwnerAddress(i.recipient) ? i.recipient : OWNER_ADDRESS;
            await seam
                .resolveClientInteraction(
                    i.interactionId,
                    { action: "cancel" },
                    { workspaceId, address: ownerAddress },
                )
                .catch(() => undefined);
        }
    }
    for (const sId of subtreeIds) {
        const streams = await seam.readStreams({ workspaceId, sessionId: sId }).catch(() => []);
        for (const st of streams) {
            await seam.cancelStream({ workspaceId, sessionId: sId, entryId: st.entryId }).catch(() => undefined);
        }
        await seam.cancelSession({ workspaceId, sessionId: sId, reason }).catch(() => undefined);
        gates.cancelSessionGates(workspaceId, sId);
    }
};

export const emitCancelledIdleBeforeUnbind = (
    workspaceId: number,
    subtreeIds: ReadonlySet<number>,
    targetPeers: Iterable<AcpPeer>,
    notifyPeerSession: (peer: AcpPeer, sessionId: string, update: SessionUpdate) => void,
    activeSessionIds?: ReadonlySet<number>,
): void => {
    for (const p of targetPeers) {
        const visited = new Set<BoundSession>();
        for (const bound of p.sessions.values()) {
            if (visited.has(bound)) continue;
            visited.add(bound);
            if (bound.workspaceId !== workspaceId || !subtreeIds.has(bound.sessionId)) continue;
            if (bound.foregroundState !== "idle" || activeSessionIds?.has(bound.sessionId) === true) {
                notifyPeerSession(p, bound.acpSessionId, {
                    sessionUpdate: "state_update",
                    state: "idle",
                    stopReason: "cancelled",
                    background: [],
                });
            }
        }
    }
};

export const removeBoundSubtree = (
    gates: GateTracker,
    workspaceId: number,
    subtreeIds: ReadonlySet<number>,
    targetPeers: Iterable<AcpPeer>,
): void => {
    for (const p of targetPeers) {
        gates.removePeerSession(p, workspaceId, subtreeIds);
        for (const [key, bound] of [...p.sessions.entries()]) {
            if (bound.workspaceId === workspaceId && subtreeIds.has(bound.sessionId)) {
                bound.translator.clear();
                p.sessions.delete(key);
            }
        }
    }
};
