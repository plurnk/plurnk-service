// {§client-diagnostics} Zero-dependency, browser-safe storage quota formatting and summary normalization.
import { isRecord } from "./guards.ts";
import type { StorageQuotaState } from "./types.generated.ts";

export interface StorageSummary {
    readonly state: StorageQuotaState;
    readonly usedBytes: number;
    readonly quotaBytes: number | null;
    readonly percent: number | null;
    readonly reclaimableBytes: number;
    readonly workspaceId: number | null;
}

export interface FormatStorageStatusOptions {
    readonly indent?: string;
    readonly reclaimCommand?: string | null;
    readonly includeWorkspace?: boolean;
    readonly includeWorkspacesList?: boolean;
    readonly includeLargest?: boolean;
}

export const isStorageQuotaState = (value: unknown): value is StorageQuotaState =>
    value === "unlimited" || value === "normal" || value === "pressure" || value === "exceeded";

export const formatBytes = (bytes: number): string => {
    const safe = Number.isFinite(bytes) && bytes > 0 ? bytes : 0;
    const gib = 1024 * 1024 * 1024;
    const mib = 1024 * 1024;
    const kib = 1024;
    if (safe >= gib) return `${(safe / gib).toFixed(1)} GiB`;
    if (safe >= mib) return `${(safe / mib).toFixed(1)} MiB`;
    if (safe >= kib) return `${(safe / kib).toFixed(1)} KiB`;
    return `${Math.round(safe)} B`;
};

export const parseStorageSummary = (raw: unknown): StorageSummary | null => {
    if (!isRecord(raw) || !isStorageQuotaState(raw.state) || typeof raw.usedBytes !== "number") {
        return null;
    }
    const quotaBytes = typeof raw.quotaBytes === "number" ? raw.quotaBytes : null;
    const percent = typeof raw.percent === "number" ? raw.percent : null;
    const reclaimableBytes = typeof raw.reclaimableBytes === "number" ? raw.reclaimableBytes : 0;
    const workspaceId = typeof raw.workspaceId === "number" ? raw.workspaceId : null;
    return Object.freeze({
        state: raw.state,
        usedBytes: raw.usedBytes,
        quotaBytes,
        percent,
        reclaimableBytes,
        workspaceId,
    });
};

export const formatStorageUsageLine = (summary: Pick<StorageSummary, "usedBytes" | "quotaBytes" | "percent">): string => {
    if (summary.quotaBytes === null) {
        return `${formatBytes(summary.usedBytes)} (unlimited)`;
    }
    const pct = summary.percent !== null ? ` (${summary.percent}%)` : "";
    return `${formatBytes(summary.usedBytes)} / ${formatBytes(summary.quotaBytes)}${pct}`;
};

export const formatStorageBreakdownLine = (
    raw: unknown,
    options: { readonly includeReclaimable?: boolean } = {},
): string => {
    if (!isRecord(raw)) return "";
    const breakdown = isRecord(raw.breakdown) ? raw.breakdown : null;
    const parts: string[] = [];
    if (breakdown !== null) {
        const filesB = typeof breakdown.filesBytes === "number" ? breakdown.filesBytes : 0;
        const extendedB = typeof breakdown.extendedBytes === "number" ? breakdown.extendedBytes : 0;
        const sessionsB = typeof breakdown.sessionsBytes === "number" ? breakdown.sessionsBytes : 0;
        const otherB = typeof breakdown.otherBytes === "number" ? breakdown.otherBytes : 0;
        parts.push(`Files ${formatBytes(filesB)}`);
        parts.push(`Extended ${formatBytes(extendedB)}`);
        parts.push(`Sessions ${formatBytes(sessionsB)}`);
        parts.push(`Other ${formatBytes(otherB)}`);
    }
    if (options.includeReclaimable === true) {
        const reclaimable = typeof raw.reclaimableBytes === "number" ? raw.reclaimableBytes : 0;
        if (reclaimable > 0) {
            parts.push(`Reclaimable ${formatBytes(reclaimable)}`);
        }
    }
    return parts.join(" · ");
};

export const formatStorageStatusReport = (
    raw: unknown,
    options: FormatStorageStatusOptions = {},
): string => {
    if (!isRecord(raw)) return JSON.stringify(raw);
    const state = typeof raw.state === "string" ? raw.state : "unknown";
    const usedBytes = typeof raw.usedBytes === "number" ? raw.usedBytes : 0;
    const quotaBytes = typeof raw.quotaBytes === "number" ? raw.quotaBytes : null;
    const percent = typeof raw.percent === "number" ? raw.percent : null;
    const reclaimableBytes = typeof raw.reclaimableBytes === "number" ? raw.reclaimableBytes : 0;
    const indent = options.indent ?? "";
    const lines: string[] = [`Storage: ${formatStorageUsageLine({ usedBytes, quotaBytes, percent })} [${state}]`];

    const breakdownLine = formatStorageBreakdownLine(raw);
    if (breakdownLine.length > 0) {
        lines.push(`${indent}${breakdownLine}`);
    }
    if (reclaimableBytes > 0 && options.reclaimCommand !== null) {
        const cmd = options.reclaimCommand ?? "/storage reclaim";
        lines.push(`${indent}Reclaimable: ${formatBytes(reclaimableBytes)} (run ${cmd})`);
    }
    if (options.includeWorkspace !== false) {
        const workspace = isRecord(raw.workspace) ? raw.workspace : null;
        if (workspace !== null && typeof workspace.name === "string") {
            const wsTotal = typeof workspace.totalBytes === "number" ? workspace.totalBytes : 0;
            const wsQuota = typeof workspace.quotaBytes === "number" ? workspace.quotaBytes : null;
            const wsPct = typeof workspace.percent === "number" ? workspace.percent : null;
            const wsLabel = wsQuota === null
                ? formatBytes(wsTotal)
                : `${formatBytes(wsTotal)} / ${formatBytes(wsQuota)}${wsPct === null ? "" : ` (${wsPct}%)`}`;
            lines.push(`${indent}Workspace ${workspace.name}: ${wsLabel}`);
        }
    }
    if (options.includeWorkspacesList === true && Array.isArray(raw.workspaces) && raw.workspaces.length > 0) {
        lines.push("", "Workspaces:");
        for (const ws of raw.workspaces) {
            if (!isRecord(ws) || typeof ws.name !== "string" || typeof ws.totalBytes !== "number") continue;
            const quotaPart = typeof ws.quotaBytes === "number"
                ? ` / ${formatBytes(ws.quotaBytes)}${typeof ws.percent === "number" ? ` (${ws.percent}%)` : ""}`
                : "";
            const archivedPart = ws.archived === true ? " [archived]" : "";
            lines.push(`  ${ws.name}${archivedPart}: ${formatBytes(ws.totalBytes)}${quotaPart}`);
        }
    }
    if (options.includeLargest !== false && Array.isArray(raw.largest) && raw.largest.length > 0) {
        lines.push(`${indent}Largest:`);
        for (const item of raw.largest) {
            if (!isRecord(item)) continue;
            const bytes = typeof item.bytes === "number" ? formatBytes(item.bytes) : "?";
            const kind = typeof item.kind === "string" ? item.kind : "item";
            const name = typeof item.path === "string"
                ? item.path
                : typeof item.session === "string"
                    ? `session:${item.session}`
                    : typeof item.workspace === "string"
                        ? item.workspace
                        : "";
            lines.push(`${indent}  ${bytes.padStart(9, " ")}  [${kind}] ${name}`);
        }
    }
    return lines.join("\n");
};

export const formatStorageReclaimReport = (raw: unknown): string => {
    if (!isRecord(raw)) return JSON.stringify(raw);
    const reclaimedBytes = typeof raw.reclaimedBytes === "number" ? raw.reclaimedBytes : 0;
    const bytesAfter = typeof raw.bytesAfter === "number" ? raw.bytesAfter : 0;
    const statusObj = isRecord(raw.status) ? raw.status : null;
    const state = typeof statusObj?.state === "string" ? statusObj.state : "unknown";
    return `Reclaimed ${formatBytes(reclaimedBytes)} (${formatBytes(bytesAfter)} used, state: ${state}).`;
};
