// {§acp-action-binding} Interactive ACP slash command execution over `_plurnk/action`.

import { RequestError } from "@agentclientprotocol/sdk/experimental/v2/unstable";
import {
    Problems,
    SCHEDULE_USAGE,
    formatFamilyResult,
    formatScheduleInspect,
    formatServiceUpdateReport,
    isRecord,
    parseFamilyCommand,
    tokenizeSlashArgs,
    type ParsedFamilyCommand,
} from "@plurnk/plurnk-contracts";
import type { BoundSession } from "../sessions.ts";

export const runSlashCommand = async (
    invoke: (action: Record<string, unknown>) => Promise<unknown>,
    bound: BoundSession,
    cmd: string,
    rest: string,
): Promise<string> => {
    const envelope = {
        sessionId: bound.acpSessionId,
        workspaceId: bound.workspaceId,
        workspace: bound.workspaceName,
        session: bound.sessionName,
    };

    if (cmd === "rollback") {
        const res = await invoke({ ...envelope, kind: "session.rollback", params: { to: rest } });
        return typeof res === "string" ? res : JSON.stringify(res);
    }
    if (cmd === "share") {
        const res = await invoke({ ...envelope, kind: "workspace.share", params: { folder: rest } });
        return typeof res === "string" ? res : JSON.stringify(res);
    }
    if (cmd === "update") {
        const res = await invoke({ ...envelope, kind: "service.update", params: {} });
        if (isRecord(res) && isRecord(res.catalog) && isRecord(res.service)) {
            return formatServiceUpdateReport(res);
        }
        return typeof res === "string" ? res : JSON.stringify(res);
    }
    if (cmd === "storage") {
        const formatBytes = (bytes: number): string => {
            if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GiB`;
            if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
            if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
            return `${bytes} B`;
        };
        const sub = rest.trim().toLowerCase();
        if (sub === "reclaim") {
            const res = await invoke({ ...envelope, kind: "service.storage.reclaim", params: {} });
            if (isRecord(res) && typeof res.reclaimedBytes === "number" && typeof res.bytesAfter === "number") {
                const statusObj = isRecord(res.status) ? res.status : null;
                const state = typeof statusObj?.state === "string" ? statusObj.state : "unknown";
                return `Reclaimed ${formatBytes(res.reclaimedBytes)} (${formatBytes(res.bytesAfter)} used, state: ${state}).`;
            }
            return JSON.stringify(res);
        }
        if (sub === "" || sub === "status") {
            const res = await invoke({
                ...envelope,
                kind: "service.storage.status",
                params: { workspaceId: bound.workspaceId, refresh: true },
            });
            if (isRecord(res) && typeof res.usedBytes === "number" && typeof res.state === "string") {
                const quotaStr = typeof res.quotaBytes === "number"
                    ? `${formatBytes(res.usedBytes)} / ${formatBytes(res.quotaBytes)}${typeof res.percent === "number" ? ` (${res.percent}%)` : ""}`
                    : `${formatBytes(res.usedBytes)} (unlimited)`;
                const breakdown = isRecord(res.breakdown) ? res.breakdown : null;
                const parts: string[] = [`Storage: ${quotaStr} [${res.state}]`];
                if (breakdown !== null) {
                    const filesB = typeof breakdown.filesBytes === "number" ? breakdown.filesBytes : 0;
                    const extendedB = typeof breakdown.extendedBytes === "number" ? breakdown.extendedBytes : 0;
                    const sessionsB = typeof breakdown.sessionsBytes === "number" ? breakdown.sessionsBytes : 0;
                    const otherB = typeof breakdown.otherBytes === "number" ? breakdown.otherBytes : 0;
                    parts.push(
                        `Files ${formatBytes(filesB)} · Extended ${formatBytes(extendedB)} · Sessions ${formatBytes(sessionsB)} · Other ${formatBytes(otherB)}`,
                    );
                }
                if (typeof res.reclaimableBytes === "number" && res.reclaimableBytes > 0) {
                    parts.push(`Reclaimable: ${formatBytes(res.reclaimableBytes)} (run /storage reclaim)`);
                }
                return parts.join("\n");
            }
            return JSON.stringify(res);
        }
        throw RequestError.invalidParams({ detail: "Usage: /storage [status|reclaim]" });
    }
    let tokens: string[];
    try {
        tokens = rest.length > 0 ? tokenizeSlashArgs(rest) : [];
    } catch (err) {
        const problem = Problems.fromError(err)
            ?? Problems.create("client", "usage", 400, err instanceof Error ? err.message : String(err));
        throw new RequestError(-32602, problem.detail, { ...problem, problem });
    }
    if (cmd === "schedule") {
        const firstTok = tokens[0]?.toLowerCase();
        if (firstTok === "help" || firstTok === "--help" || firstTok === "-h") {
            return SCHEDULE_USAGE.trimEnd();
        }
    }
    let parsed: ParsedFamilyCommand;
    try {
        parsed = parseFamilyCommand(cmd, tokens);
    } catch (err) {
        const problem = Problems.fromError(err)
            ?? Problems.create("client", "usage", 400, err instanceof Error ? err.message : String(err));
        throw new RequestError(-32602, problem.detail, { ...problem, problem });
    }
    if (cmd === "schedule" && parsed.sub === "inspect") {
        const alias = parsed.rest[0] ?? "";
        const listed = await invoke({ ...envelope, kind: "workspace.schedule.list", params: {} });
        const defs = isRecord(listed) && Array.isArray(listed.definitions) ? listed.definitions : [];
        const found = defs.find(
            (item): item is Record<string, unknown> => isRecord(item) && item.alias === alias,
        );
        if (found === undefined) {
            const problem = Problems.create("schedule", "not-found", 404, `Schedule '${alias}' not found.`);
            throw new RequestError(-32000, problem.detail, { ...problem, problem });
        }
        return formatScheduleInspect(found).trimEnd();
    }
    let params = parsed.params;
    if (parsed.actionName === "workspace.mcp.oauth.begin" || parsed.actionName === "service.mcp.oauth.begin") {
        const alias = typeof params.alias === "string" ? params.alias : "";
        const listKind = parsed.actionName === "service.mcp.oauth.begin" ? "service.mcp.list" : "workspace.mcp.list";
        const listed = await invoke({ ...envelope, kind: listKind, params: {} }).catch(() => null);
        if (isRecord(listed)) {
            const defs = Array.isArray(listed.definitions) ? listed.definitions : [];
            const entry = defs.find((d): d is Record<string, unknown> => isRecord(d) && d.alias === alias);
            const def = isRecord(entry?.definition) ? entry.definition : null;
            const auth = def?.type === "streamable-http" && isRecord(def.authorization) ? def.authorization : null;
            if (auth?.type === "oauth" && typeof auth.redirectUrl === "string" && auth.redirectUrl.length > 0) {
                params = { ...params, redirectUrl: auth.redirectUrl };
            }
        }
    }
    const res = await invoke({ ...envelope, kind: parsed.actionName, params });
    return formatFamilyResult(cmd, parsed.actionName, params, res);
};
