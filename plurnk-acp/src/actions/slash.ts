// {§acp-action-binding} Interactive ACP slash command execution over `_plurnk/action`.

import { RequestError } from "@agentclientprotocol/sdk/experimental/v2/unstable";
import {
    SCHEDULE_USAGE,
    formatFamilyResult,
    formatScheduleInspect,
    formatServiceUpdateReport,
    formatStorageReclaimReport,
    formatStorageStatusReport,
    parseFamilyCommand,
    tokenizeSlashArgs,
    type ParsedFamilyCommand,
} from "@plurnk/plurnk-client-kit";
import {
    Problems,
    isRecord,
    type RewindReport,
} from "@plurnk/plurnk-contracts";
import type { BoundSession } from "../sessions.ts";
import { toRequestError } from "../sessions.ts";

export const runSlashCommand = async (
    invoke: (action: Record<string, unknown>) => Promise<unknown>,
    bound: BoundSession,
    cmd: string,
    rest: string,
    rewind?: (cursorId: string) => Promise<RewindReport>,
): Promise<string> => {
    const envelope = {
        sessionId: bound.acpSessionId,
        workspaceId: bound.workspaceId,
        workspace: bound.workspaceName,
        session: bound.sessionName,
    };

    if (cmd === "rewind") {
        const cursorId = rest.trim();
        if (cursorId.length === 0) {
            const problem = Problems.create("client", "usage", 400, "Usage: /rewind <cursor>", {
                retryable: false,
            });
            throw new RequestError(-32602, problem.detail, { ...problem, problem });
        }
        if (rewind === undefined) {
            const problem = Problems.create("acp", "rewind-unavailable", 501, "Session rewind is unavailable.", {
                retryable: false,
            });
            throw new RequestError(-32000, problem.detail, { ...problem, problem });
        }
        try {
            const report = await rewind(cursorId);
            const parts = [`Rewound to ${report.cursorId}.`];
            if (report.restored.length > 0) {
                parts.push(
                    `Restored ${report.restored.length} file${report.restored.length === 1 ? "" : "s"} (${report.restored.map((item) => item.path).join(", ")}).`,
                );
            }
            if (report.stopped !== null) {
                parts.push(`Stopped file reversal at ${report.stopped.path}: ${report.stopped.detail}`);
            }
            return parts.join(" ");
        } catch (err) {
            throw toRequestError(err);
        }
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
        const sub = rest.trim().toLowerCase();
        if (sub === "reclaim") {
            const res = await invoke({ ...envelope, kind: "service.storage.reclaim", params: {} });
            if (isRecord(res) && typeof res.reclaimedBytes === "number" && typeof res.bytesAfter === "number") {
                return formatStorageReclaimReport(res);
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
                return formatStorageStatusReport(res, {
                    reclaimCommand: "/storage reclaim",
                    includeWorkspace: false,
                    includeLargest: false,
                });
            }
            return JSON.stringify(res);
        }
        const problem = Problems.create("client", "usage", 400, "Usage: /storage [status|reclaim]", {
            retryable: false,
        });
        throw new RequestError(-32602, problem.detail, { ...problem, problem });
    }
    let tokens: string[];
    try {
        tokens = rest.length > 0 ? tokenizeSlashArgs(rest) : [];
    } catch (err) {
        const problem = Problems.fromError(err)
            ?? Problems.create("client", "usage", 400, err instanceof Error ? err.message : String(err), {
                retryable: false,
            });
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
            ?? Problems.create("client", "usage", 400, err instanceof Error ? err.message : String(err), {
                retryable: false,
            });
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
            const problem = Problems.create("schedule", "not-found", 404, `Schedule '${alias}' not found.`, {
                retryable: false,
            });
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
