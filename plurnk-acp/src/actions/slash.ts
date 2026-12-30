// {§acp-action-binding} Interactive ACP slash command execution over `_plurnk/action`.

import { RequestError } from "@agentclientprotocol/sdk/experimental/v2/unstable";
import {
    ACTORS_USAGE,
    SCHEDULE_USAGE,
    formatActorsResult,
    formatEntryFindResult,
    formatEntryReadResult,
    formatFamilyResult,
    formatScheduleInspect,
    formatServiceUpdateReport,
    formatStage2ConfigResult,
    formatStorageReclaimReport,
    formatStorageStatusReport,
    parseActorsCommand,
    parseFamilyCommand,
    parseFindCommand,
    parseReadCommand,
    parseStage2ConfigCommand,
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
    const rethrowSlashUsage = (err: unknown): never => {
        const problem = Problems.fromError(err)
            ?? Problems.create("client", "usage", 400, err instanceof Error ? err.message : String(err), {
                retryable: false,
            });
        throw new RequestError(-32602, problem.detail, { ...problem, problem });
    };
    if (cmd === "share") {
        const shareUsage = "Usage: /share [<dest>] [--format sqlite|digest-tar|digest|atif]";
        let dest: string | undefined;
        let format: "sqlite" | "digest-tar" | "atif" | undefined;
        for (let i = 0; i < tokens.length; i += 1) {
            const tok = tokens[i];
            if (tok === undefined) continue;
            if (tok === "--format" || tok.startsWith("--format=")) {
                if (format !== undefined) {
                    return rethrowSlashUsage(new Error(shareUsage));
                }
                const rawVal = tok === "--format" ? tokens[++i] : tok.slice("--format=".length);
                const normalized = rawVal?.trim().toLowerCase();
                if (normalized === "sqlite") {
                    format = "sqlite";
                } else if (normalized === "digest" || normalized === "digest-tar") {
                    format = "digest-tar";
                } else if (normalized === "atif") {
                    format = "atif";
                } else {
                    return rethrowSlashUsage(new Error(shareUsage));
                }
                continue;
            }
            if (tok.startsWith("-")) {
                return rethrowSlashUsage(new Error(shareUsage));
            }
            if (dest !== undefined) {
                return rethrowSlashUsage(new Error(shareUsage));
            }
            dest = tok;
        }
        const shareParams: Record<string, unknown> = {
            ...(dest !== undefined ? { folder: dest } : {}),
            ...(format !== undefined ? { format } : {}),
        };
        const res = await invoke({ ...envelope, kind: "workspace.share", params: shareParams });
        return typeof res === "string" ? res : JSON.stringify(res);
    }
    if (cmd === "actors") {
        const firstTok = tokens[0]?.toLowerCase();
        if (firstTok === "help" || firstTok === "--help" || firstTok === "-h") {
            return ACTORS_USAGE.trimEnd();
        }
        let parsedActors: ReturnType<typeof parseActorsCommand>;
        try {
            parsedActors = parseActorsCommand(tokens);
        } catch (err) {
            return rethrowSlashUsage(err);
        }
        const res = await invoke({ ...envelope, kind: parsedActors.actionName, params: parsedActors.params });
        return formatActorsResult(parsedActors.sub, parsedActors.params, res);
    }
    if (cmd === "config") {
        let parsedCfg: ReturnType<typeof parseStage2ConfigCommand>;
        try {
            parsedCfg = parseStage2ConfigCommand(tokens, { defaultScope: "workspace" });
        } catch (err) {
            return rethrowSlashUsage(err);
        }
        const targetEnvelope = parsedCfg.scope === "service" ? {} : envelope;
        const res = await invoke({ ...targetEnvelope, kind: parsedCfg.actionName, params: parsedCfg.params });
        return formatStage2ConfigResult(parsedCfg, res);
    }
    if (cmd === "read") {
        let parsedRead: ReturnType<typeof parseReadCommand>;
        try {
            parsedRead = parseReadCommand(tokens);
        } catch (err) {
            return rethrowSlashUsage(err);
        }
        const res = await invoke({ ...envelope, kind: parsedRead.actionName, params: parsedRead.params });
        return formatEntryReadResult(res, parsedRead.channel);
    }
    if (cmd === "find") {
        let parsedFind: ReturnType<typeof parseFindCommand>;
        try {
            parsedFind = parseFindCommand(tokens);
        } catch (err) {
            return rethrowSlashUsage(err);
        }
        const res = await invoke({ ...envelope, kind: parsedFind.actionName, params: parsedFind.params });
        return formatEntryFindResult(res);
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
        return rethrowSlashUsage(err);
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
