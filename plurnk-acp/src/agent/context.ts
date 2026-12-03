// {§acp-session-owner} {§acp-topology-scope} {§acp-http-authorization}
// Shared per-connection agent context, subtree teardown helpers, and prompt segment utilities.

import type { McpOverAcpHttpBridge } from "@agentclientprotocol/sdk/experimental/mcp-http";
import type { McpOverAcpCaller, SessionUpdate } from "@agentclientprotocol/sdk/experimental/v2/unstable";
import type { ApplicationPort } from "@plurnk/plurnk-contracts/port";
import type { PlurnkActionCallbacks } from "../actions.ts";
import type { ResolvedModuleOptions } from "../config.ts";
import type { OptionSyncTracker } from "../events.ts";
import type { GateTracker } from "../gates.ts";
import { OWNER_ADDRESS, type AcpPeer, type BoundSession } from "../sessions.ts";

export interface ConnectionAgentContext {
    readonly seam: ApplicationPort;
    readonly opts: ResolvedModuleOptions;
    readonly peers: Set<AcpPeer>;
    readonly gates: GateTracker;
    readonly optionSync: OptionSyncTracker;
    readonly httpOrigin: () => string;
    readonly requestSubject?: () => string | null;
    readonly requestHandle?: () => string | undefined;
    readonly requestName?: () => string | undefined;
    readonly requestCanDelegateActor?: () => boolean | undefined;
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

const KNOWN_MEDIA_EXTENSIONS: Readonly<Record<string, string>> = {
    "image/jpeg": ".jpg",
    "image/jpg": ".jpg",
    "image/svg+xml": ".svg",
    "image/vnd.microsoft.icon": ".ico",
    "image/x-icon": ".ico",
    "audio/mpeg": ".mp3",
    "audio/mp3": ".mp3",
    "audio/mp4": ".m4a",
    "audio/x-m4a": ".m4a",
    "audio/ogg": ".ogg",
    "audio/opus": ".opus",
    "audio/wav": ".wav",
    "audio/wave": ".wav",
    "audio/x-wav": ".wav",
    "audio/webm": ".webm",
    "audio/aac": ".aac",
    "audio/flac": ".flac",
    "audio/x-flac": ".flac",
};

const mediaExtensionForMimeType = (mimeType: string): string => {
    const essence = mimeType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
    const known = KNOWN_MEDIA_EXTENSIONS[essence];
    if (known !== undefined) return known;
    const slash = essence.indexOf("/");
    if (slash < 0) return "";
    let subtype = essence.slice(slash + 1);
    if (subtype.startsWith("x-")) subtype = subtype.slice(2);
    const plus = subtype.indexOf("+");
    if (plus > 0) subtype = subtype.slice(0, plus);
    return /^[a-z0-9]{1,8}$/u.test(subtype) ? `.${subtype}` : "";
};

export const resolveMediaAttachmentIdentity = (
    rawBlock: unknown,
    blockType: "image" | "audio",
    mimeType: string,
): { readonly name: string; readonly target?: string } => {
    const record = typeof rawBlock === "object" && rawBlock !== null ? (rawBlock as Record<string, unknown>) : null;
    const meta = record !== null && typeof record._meta === "object" && record._meta !== null
        ? (record._meta as Record<string, unknown>)
        : null;
    const plurnk = meta !== null && typeof meta.plurnk === "object" && meta.plurnk !== null
        ? (meta.plurnk as Record<string, unknown>)
        : null;
    const rawUri =
        typeof record?.uri === "string" && record.uri.length > 0
            ? record.uri
            : typeof plurnk?.uri === "string" && plurnk.uri.length > 0
              ? plurnk.uri
              : undefined;
    const metaName = typeof plurnk?.name === "string" && plurnk.name.trim().length > 0 ? uriLeaf(plurnk.name.trim()) : null;
    const baseName = metaName ?? (rawUri !== undefined ? uriLeaf(rawUri) : null) ?? blockType;
    const hasExtension = /\.[A-Za-z0-9]{1,10}$/u.test(baseName);
    const name = hasExtension ? baseName : `${baseName}${mediaExtensionForMimeType(mimeType)}`;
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
            await seam
                .resolveProposal(p.logEntryId, { decision: "cancel" }, { workspaceId, address: OWNER_ADDRESS })
                .catch(() => undefined);
        }
    }
    for (const i of interactions) {
        if (subtreeIds.has(i.sessionId)) {
            await seam
                .resolveClientInteraction(
                    i.interactionId,
                    { action: "cancel" },
                    { workspaceId, address: OWNER_ADDRESS },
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
