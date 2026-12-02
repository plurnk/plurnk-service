// {§storage-quota} Pure model-facing packet gauge formatter for `## Storage Quota`,
// isomorphic to BudgetReadout ({§tokenomics}): omitted completely below pressure for zero
// token/cache cost, and emitting one compact, cross-workspace-safe JSON object when pressured or exceeded.

import type { ServiceStorageStatus, StorageConsumerItem } from "@plurnk/plurnk-contracts";

interface PacketStorageConsumer {
    readonly kind: "dir" | "file" | "session" | "workspace";
    readonly workspace: string;
    readonly bytes: number;
    readonly path?: string;
    readonly session?: string;
    readonly archived?: boolean;
    readonly modifiedAt?: string;
    readonly updatedAt?: string;
}

const projectConsumer = (item: StorageConsumerItem): PacketStorageConsumer => ({
    kind: item.kind,
    workspace: item.workspace,
    ...(item.path === undefined ? {} : { path: item.path }),
    ...(item.session === undefined ? {} : { session: item.session }),
    ...(item.archived === undefined ? {} : { archived: item.archived }),
    bytes: item.bytes,
    ...(item.modifiedAt === undefined ? {} : { modifiedAt: item.modifiedAt }),
    ...(item.updatedAt === undefined ? {} : { updatedAt: item.updatedAt }),
});

export default class StorageReadout {
    static render(
        status: ServiceStorageStatus | null | undefined,
        activeWorkspaceId: number,
        largestLimit?: number,
    ): string {
        if (status === null || status === undefined) return "";
        const daemonPressured = status.state === "pressure" || status.state === "exceeded";
        const activeWs = status.workspace?.id === activeWorkspaceId
            ? status.workspace
            : status.workspaces.find((w) => w.id === activeWorkspaceId);
        const workspacePressured = activeWs !== undefined && (activeWs.state === "pressure" || activeWs.state === "exceeded");
        if (!daemonPressured && !workspacePressured) return "";

        const limit = largestLimit ?? status.largest.length;
        if (!daemonPressured && workspacePressured && activeWs !== undefined) {
            // Only the active workspace quota is pressured/exceeded: show strictly workspace-scoped consumers.
            const wsLargest = status.largest
                .filter((item) => item.workspaceId === activeWorkspaceId && item.kind !== "workspace")
                .slice(0, Math.max(0, limit))
                .map(projectConsumer);
            return JSON.stringify({
                state: activeWs.state,
                scope: "workspace",
                workspace: activeWs.name,
                usedBytes: activeWs.totalBytes,
                quotaBytes: activeWs.quotaBytes,
                percent: activeWs.percent,
                breakdown: {
                    files: activeWs.filesInScope ? activeWs.filesBytes : 0,
                    database: activeWs.databaseBytes,
                    state: activeWs.stateBytes,
                },
                reclaimableBytes: status.reclaimableBytes,
                ...(wsLargest.length > 0 ? { largest: wsLargest } : {}),
            });
        }

        // Daemon-wide quota is pressured/exceeded.
        // Cross-workspace privacy invariant: never emit file paths or session names belonging to other workspaces.
        const safeLargest = status.largest
            .filter((item) => item.workspaceId === activeWorkspaceId || item.kind === "workspace")
            .slice(0, Math.max(0, limit))
            .map(projectConsumer);
        return JSON.stringify({
            state: status.state,
            usedBytes: status.usedBytes,
            quotaBytes: status.quotaBytes,
            percent: status.percent,
            breakdown: {
                files: status.breakdown.filesBytes,
                database: status.breakdown.databaseBytes + status.breakdown.freelistBytes,
                wal: status.breakdown.walBytes,
                state: status.breakdown.stateBytes,
            },
            reclaimableBytes: status.reclaimableBytes,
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
            ...(safeLargest.length > 0 ? { largest: safeLargest } : {}),
        });
    }
}
