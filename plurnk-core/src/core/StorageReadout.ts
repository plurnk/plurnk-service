// {§storage-quota} {§workspace-horizon} Pure model-facing packet gauge formatter for `## Storage Quota`,
// isomorphic to BudgetReadout ({§tokenomics}): omitted completely below pressure for zero
// token/cache cost, and emitting one compact JSON object confined to the active workspace when pressured or exceeded.

import type { ServiceStorageStatus, StorageConsumerItem } from "@plurnk/plurnk-contracts";

interface PacketStorageConsumer {
    readonly kind: "dir" | "file" | "entry" | "session";
    readonly workspace: string;
    readonly bytes: number;
    readonly path?: string;
    readonly session?: string;
    readonly archived?: boolean;
    readonly modifiedAt?: string;
    readonly updatedAt?: string;
}

const projectConsumer = (
    item: StorageConsumerItem & { readonly kind: PacketStorageConsumer["kind"] },
): PacketStorageConsumer => ({
    kind: item.kind,
    workspace: item.workspace,
    ...(item.path === undefined ? {} : { path: item.path }),
    ...(item.session === undefined ? {} : { session: item.session }),
    ...(item.archived === undefined ? {} : { archived: item.archived }),
    bytes: item.bytes,
    ...(item.modifiedAt === undefined ? {} : { modifiedAt: item.modifiedAt }),
    ...(item.updatedAt === undefined ? {} : { updatedAt: item.updatedAt }),
});

const isActiveWorkspaceConsumer = (
    item: StorageConsumerItem,
    activeWorkspaceId: number,
): item is StorageConsumerItem & { readonly kind: PacketStorageConsumer["kind"] } =>
    item.workspaceId === activeWorkspaceId && item.kind !== "workspace";

export default class StorageReadout {
    static render(
        status: ServiceStorageStatus | null | undefined,
        activeWorkspaceId: number,
        largestLimit?: number,
        deletableSessionIds?: ReadonlySet<number>,
    ): string {
        if (status === null || status === undefined) return "";
        const daemonPressured = status.state === "pressure" || status.state === "exceeded";
        const activeWs = status.workspace?.id === activeWorkspaceId
            ? status.workspace
            : status.workspaces.find((w) => w.id === activeWorkspaceId);
        const workspacePressured = activeWs !== undefined && (activeWs.state === "pressure" || activeWs.state === "exceeded");
        if (!daemonPressured && !workspacePressured) return "";

        const activeSessionIds = new Set<number>();
        const activeSessionNames = new Set<string>();
        if (status.workspace?.id === activeWorkspaceId) {
            for (const sess of status.workspace.sessions) {
                if (sess.active) {
                    activeSessionIds.add(sess.id);
                    activeSessionNames.add(sess.name);
                }
            }
        }
        const limit = largestLimit ?? status.largest.length;
        const wsLargest = status.largest
            .filter((item): item is StorageConsumerItem & { readonly kind: PacketStorageConsumer["kind"] } => {
                if (!isActiveWorkspaceConsumer(item, activeWorkspaceId)) return false;
                if (item.kind !== "session") return true;
                if (item.sessionId !== undefined && activeSessionIds.has(item.sessionId)) return false;
                if (item.session !== undefined && activeSessionNames.has(item.session)) return false;
                if (deletableSessionIds !== undefined) {
                    return item.sessionId !== undefined && deletableSessionIds.has(item.sessionId);
                }
                return true;
            })
            .slice(0, Math.max(0, limit))
            .map(projectConsumer);
        if (!daemonPressured && workspacePressured && activeWs !== undefined) {
            return JSON.stringify({
                state: activeWs.state,
                scope: "workspace",
                workspace: activeWs.name,
                usedBytes: activeWs.totalBytes,
                quotaBytes: activeWs.quotaBytes,
                percent: activeWs.percent,
                breakdown: {
                    files: activeWs.filesInScope ? activeWs.filesBytes : 0,
                    extended: activeWs.extendedBytes,
                    sessions: activeWs.sessionsBytes,
                    other: activeWs.otherBytes,
                },
                ...(wsLargest.length > 0 ? { largest: wsLargest } : {}),
            });
        }

        // Daemon-wide quota is pressured/exceeded: preserve host/daemon aggregate posture while keeping consumers inside {§workspace-horizon}.
        return JSON.stringify({
            state: status.state,
            usedBytes: status.usedBytes,
            quotaBytes: status.quotaBytes,
            percent: status.percent,
            breakdown: {
                files: status.breakdown.filesBytes,
                extended: status.breakdown.extendedBytes,
                sessions: status.breakdown.sessionsBytes,
                other: status.breakdown.otherBytes,
            },
            ...(workspacePressured && activeWs !== undefined
                ? {
                    workspace: {
                        name: activeWs.name,
                        state: activeWs.state,
                        usedBytes: activeWs.totalBytes,
                        quotaBytes: activeWs.quotaBytes,
                        percent: activeWs.percent,
                    },
                }
                : {}),
            ...(wsLargest.length > 0 ? { largest: wsLargest } : {}),
        });
    }
}
