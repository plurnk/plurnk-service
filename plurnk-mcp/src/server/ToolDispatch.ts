// {§mcp-http-server} — Singular `/mcp` `send` delegation, durable message-completion evaluation, and cancellation isolation.

import type { AsyncLocalStorage } from "node:async_hooks";
import type { CallToolResult, ServerContext } from "@modelcontextprotocol/server";
import {
    Problems,
    SESSION_NAME,
    Validator,
    extractW3cTraceContext,
    formatExteriorActorInput,
    formatProblemSummary,
    isActiveLoopLifecycle,
    isDefaultExteriorActor,
    isRecord,
    isSessionCapabilitySubset,
    parseExteriorActor,
    sanitizeActorHandle,
    sessionAllowsFiles,
    type ApplicationLoopProjection,
    type ApplicationMessage,
    type ExteriorActorProfile,
    type JsonSchema,
    type LogEntryWire,
    type MessageResource,
    type SessionCapabilityScope,
} from "@plurnk/plurnk-contracts";
import type { ApplicationPort } from "@plurnk/plurnk-contracts/port";
import {
    logCoordinateOf,
    type McpCallerClaims,
    type McpRequestContext,
    type McpRouteTarget,
} from "./EventBus.ts";
import { BEARER_TOKEN_EXPIRED_REASON } from "./HttpExchange.ts";

const TASK_ID_PREFIX = "plurnk_";

export interface EncodedMcpTaskPayload {
    readonly v: 1;
    readonly w: number;
    readonly s: number;
    readonly sn: string;
    readonly p: 0 | 1;
    readonly l: number;
    readonly k: string;
    readonly m: string;
    readonly o: string;
    readonly own: 0 | 1;
    readonly t: number;
}

export interface ActiveDelegationHandle {
    readonly workspaceId: number;
    readonly sessionId: number;
    readonly sessionName: string;
    readonly isPinnedSession: boolean;
    readonly isFullWorkspaceAuthority: boolean;
    readonly loopId: number;
    readonly keyPath: string;
    readonly messageAddress: string;
    readonly openerSubject: string;
    readonly callerOwnsLoop: boolean;
    readonly createdAtMs: number;
}

export type PreparedMcpSend =
    | { readonly kind: "error"; readonly result: CallToolResult }
    | { readonly kind: "immediate"; readonly result: CallToolResult }
    | { readonly kind: "running"; readonly delegation: ActiveDelegationHandle };

export type DelegationSnapshot =
    | {
          readonly state: "working";
          readonly activeLoopId: number;
          readonly activeLoop: ApplicationLoopProjection;
          readonly createdAt: string;
          readonly lastUpdatedAt: string;
      }
    | {
          readonly state: "completed";
          readonly activeLoopId: number;
          readonly result: CallToolResult;
          readonly createdAt: string;
          readonly lastUpdatedAt: string;
      }
    | {
          readonly state: "cancelled";
          readonly activeLoopId: number;
          readonly statusMessage: string;
          readonly createdAt: string;
          readonly lastUpdatedAt: string;
      };

const toolError = (text: string, meta?: Record<string, unknown>): CallToolResult => ({
    isError: true,
    content: [{ type: "text", text }],
    ...(meta !== undefined ? { structuredContent: meta, _meta: meta } : {}),
});

export const encodeMcpTaskId = (handle: ActiveDelegationHandle): string => {
    const payload: EncodedMcpTaskPayload = {
        v: 1,
        w: handle.workspaceId,
        s: handle.sessionId,
        sn: handle.sessionName,
        p: handle.isPinnedSession ? 1 : 0,
        l: handle.loopId,
        k: handle.keyPath,
        m: handle.messageAddress,
        o: handle.openerSubject,
        own: handle.callerOwnsLoop ? 1 : 0,
        t: handle.createdAtMs,
    };
    return `${TASK_ID_PREFIX}${Buffer.from(JSON.stringify(payload), "utf8").toString("base64url")}`;
};

export const decodeMcpTaskId = (taskId: string): EncodedMcpTaskPayload | null => {
    if (!taskId.startsWith(TASK_ID_PREFIX) || taskId.length <= TASK_ID_PREFIX.length) {
        return null;
    }
    try {
        const raw = Buffer.from(taskId.slice(TASK_ID_PREFIX.length), "base64url").toString("utf8");
        const parsed: unknown = JSON.parse(raw);
        if (
            !isRecord(parsed) ||
            parsed.v !== 1 ||
            typeof parsed.w !== "number" ||
            !Number.isSafeInteger(parsed.w) ||
            parsed.w < 1 ||
            typeof parsed.s !== "number" ||
            !Number.isSafeInteger(parsed.s) ||
            parsed.s < 1 ||
            typeof parsed.sn !== "string" ||
            !SESSION_NAME.test(parsed.sn) ||
            (parsed.p !== 0 && parsed.p !== 1) ||
            typeof parsed.l !== "number" ||
            !Number.isSafeInteger(parsed.l) ||
            parsed.l < 1 ||
            typeof parsed.k !== "string" ||
            parsed.k.length === 0 ||
            typeof parsed.m !== "string" ||
            parsed.m.length === 0 ||
            typeof parsed.o !== "string" ||
            (parsed.own !== 0 && parsed.own !== 1) ||
            typeof parsed.t !== "number" ||
            !Number.isSafeInteger(parsed.t) ||
            parsed.t < 0
        ) {
            return null;
        }
        return {
            v: 1,
            w: parsed.w,
            s: parsed.s,
            sn: parsed.sn,
            p: parsed.p,
            l: parsed.l,
            k: parsed.k,
            m: parsed.m,
            o: parsed.o,
            own: parsed.own,
            t: parsed.t,
        };
    } catch {
        return null;
    }
};

const buildMessageAttachmentResourceUri = (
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

const normalizeSkillAttachmentTarget = (rawUri: string): string | null => {
    let parsed: URL;
    try {
        parsed = new URL(rawUri);
    } catch {
        return null;
    }
    if (
        parsed.protocol !== "skill:" ||
        parsed.hostname.length === 0 ||
        parsed.username.length > 0 ||
        parsed.password.length > 0 ||
        parsed.port.length > 0 ||
        parsed.search.length > 0 ||
        parsed.hash.length > 0
    ) {
        return null;
    }
    const alias = parsed.hostname.toLowerCase();
    const trimmed = parsed.pathname.replace(/^\/+|\/+$/gu, "");
    if (trimmed.length === 0) {
        return `skill://${alias}/SKILL.md`;
    }
    const segments = trimmed.split("/");
    for (const seg of segments) {
        if (seg.length === 0 || seg === "." || seg === "..") return null;
        try {
            const decoded = decodeURIComponent(seg);
            if (decoded.length === 0 || decoded === "." || decoded === ".." || decoded.includes("/")) {
                return null;
            }
        } catch {
            return null;
        }
    }
    return `skill://${alias}/${segments.join("/")}`;
};

const normalizeWorkspaceUriAttachment = (rawUri: string): string | null => {
    if (!rawUri.startsWith("workspace:///")) return null;
    if (/[?#]/u.test(rawUri)) return null;
    const rel = rawUri.slice("workspace:///".length).replace(/^\/+/u, "");
    if (rel.length === 0) return null;
    const segments = rel.split("/");
    if (segments.some((seg) => seg.length === 0 || seg === "." || seg === "..")) {
        return null;
    }
    return `workspace:///${segments.join("/")}`;
};

const normalizeRelativeWorkspaceMemberPath = (rawPath: string): string | null => {
    if (
        rawPath.length === 0 ||
        rawPath.startsWith("/") ||
        rawPath.includes("\\") ||
        rawPath.includes("://") ||
        /^[A-Za-z]:/u.test(rawPath) ||
        /[?#]/u.test(rawPath)
    ) {
        return null;
    }
    const segments = rawPath.split("/");
    if (segments.some((seg) => seg.length === 0 || seg === "." || seg === "..")) {
        return null;
    }
    return segments.join("/");
};

const STRICT_BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u;

const validateAndPrepareAttachments = async (args: {
    readonly seam: ApplicationPort;
    readonly workspaceId: number;
    readonly capabilityScope: SessionCapabilityScope;
    readonly hasFilesReadAccess: boolean;
    readonly rawAttachments: unknown;
}): Promise<
    | {
          readonly ok: true;
          readonly attachments: readonly MessageResource[];
          readonly openPaths: readonly string[];
      }
    | { readonly ok: false; readonly message: string }
> => {
    const { seam, workspaceId, capabilityScope, hasFilesReadAccess, rawAttachments } = args;
    if (rawAttachments === undefined) {
        return { ok: true, attachments: [], openPaths: [] };
    }
    if (!Array.isArray(rawAttachments)) {
        return { ok: false, message: "Parameter 'attachments' must be an array. (attachment-invalid)" };
    }

    const canReadFiles = hasFilesReadAccess && sessionAllowsFiles(capabilityScope, "read");
    const attachments: MessageResource[] = [];
    const openPaths: string[] = [];

    for (const item of rawAttachments) {
        if (typeof item === "string") {
            if (item.startsWith("skill://")) {
                const skillTarget = normalizeSkillAttachmentTarget(item);
                if (skillTarget === null) {
                    return {
                        ok: false,
                        message: `Invalid skill:// attachment URI '${item}'. (attachment-invalid)`,
                    };
                }
                const slashIdx = skillTarget.indexOf("/", "skill://".length);
                const alias = skillTarget.slice("skill://".length, slashIdx);
                const relPath = skillTarget.slice(slashIdx + 1);
                if (typeof seam.readSkillFileBytes === "function") {
                    const bytes = await seam.readSkillFileBytes({ workspaceId, alias, path: relPath });
                    if (bytes === null) {
                        return {
                            ok: false,
                            message: `Skill attachment '${skillTarget}' was not found in this workspace. (attachment-not-found)`,
                        };
                    }
                } else {
                    const read = await seam.readEntry({ workspaceId, target: skillTarget });
                    if (read.entry === null) {
                        return {
                            ok: false,
                            message: formatProblemSummary(read.problem) || `Skill attachment '${skillTarget}' was not found.`,
                        };
                    }
                }
                openPaths.push(skillTarget);
                continue;
            }

            if (item.startsWith("workspace:///")) {
                const wsTarget = normalizeWorkspaceUriAttachment(item);
                if (wsTarget === null) {
                    return {
                        ok: false,
                        message: `Invalid workspace:/// attachment URI '${item}'. (attachment-invalid)`,
                    };
                }
                if (!canReadFiles) {
                    return {
                        ok: false,
                        message: `Attachment '${item}' requires 'files:read' capability scope. (insufficient-scope)`,
                    };
                }
                const read = await seam.readEntry({ workspaceId, target: wsTarget });
                if (read.entry === null) {
                    const relFallback = wsTarget.slice("workspace:///".length);
                    if (typeof seam.openWorkspaceFileDownload === "function") {
                        try {
                            const dl = await seam.openWorkspaceFileDownload({ workspaceId, path: relFallback });
                            dl.openStream().destroy();
                            openPaths.push(relFallback);
                            continue;
                        } catch (cause) {
                            const problem = Problems.fromError(cause);
                            return {
                                ok: false,
                                message:
                                    (problem !== null ? formatProblemSummary(problem) : "") ||
                                    formatProblemSummary(read.problem) ||
                                    `Workspace attachment '${wsTarget}' was not found.`,
                            };
                        }
                    }
                    return {
                        ok: false,
                        message: formatProblemSummary(read.problem) || `Workspace attachment '${wsTarget}' was not found.`,
                    };
                }
                openPaths.push(wsTarget);
                continue;
            }

            const relPath = normalizeRelativeWorkspaceMemberPath(item);
            if (relPath === null) {
                return {
                    ok: false,
                    message: `Attachment '${item}' must be a skill:// URI, workspace:/// URI, or tracked workspace-relative path. (attachment-invalid)`,
                };
            }
            if (!canReadFiles) {
                return {
                    ok: false,
                    message: `Attachment '${item}' requires 'files:read' capability scope. (insufficient-scope)`,
                };
            }
            if (typeof seam.openWorkspaceFileDownload === "function") {
                try {
                    const dl = await seam.openWorkspaceFileDownload({ workspaceId, path: relPath });
                    dl.openStream().destroy();
                } catch (cause) {
                    const problem = Problems.fromError(cause);
                    return {
                        ok: false,
                        message:
                            (problem !== null ? formatProblemSummary(problem) : "") ||
                            `Tracked workspace file '${relPath}' was not found.`,
                    };
                }
            } else if (typeof seam.readWorkspaceFile === "function") {
                try {
                    await seam.readWorkspaceFile({ workspaceId, path: relPath });
                } catch (cause) {
                    const problem = Problems.fromError(cause);
                    return {
                        ok: false,
                        message:
                            (problem !== null ? formatProblemSummary(problem) : "") ||
                            `Tracked workspace file '${relPath}' was not found.`,
                    };
                }
            } else {
                const read = await seam.readEntry({ workspaceId, target: `workspace:///${relPath}` });
                if (read.entry === null) {
                    return {
                        ok: false,
                        message:
                            formatProblemSummary(read.problem) ||
                            `Tracked workspace file '${relPath}' was not found.`,
                    };
                }
            }
            openPaths.push(relPath);
            continue;
        }

        if (!isRecord(item) || typeof item.name !== "string" || item.name.trim().length === 0) {
            return {
                ok: false,
                message: "Inline attachment object requires a non-empty 'name'. (attachment-invalid)",
            };
        }
        const hasText = item.text !== undefined;
        const hasBlob = item.blob !== undefined;
        if (hasText === hasBlob) {
            return {
                ok: false,
                message: `Inline attachment '${item.name}' must provide exactly one of 'text' or 'blob'. (attachment-invalid)`,
            };
        }
        if (item.mimeType !== undefined && (typeof item.mimeType !== "string" || item.mimeType.trim().length === 0)) {
            return {
                ok: false,
                message: `Inline attachment '${item.name}' has an invalid 'mimeType'. (attachment-invalid)`,
            };
        }
        if (hasText) {
            if (typeof item.text !== "string") {
                return {
                    ok: false,
                    message: `Inline attachment '${item.name}' 'text' must be a string. (attachment-invalid)`,
                };
            }
            attachments.push({
                name: item.name.trim(),
                mediaType: typeof item.mimeType === "string" ? item.mimeType.trim() : "text/plain",
                bytes: new TextEncoder().encode(item.text),
            });
            continue;
        }
        if (typeof item.blob !== "string") {
            return {
                ok: false,
                message: `Inline attachment '${item.name}' 'blob' must be a base64 string. (attachment-invalid)`,
            };
        }
        const compactBlob = item.blob.replace(/\s+/gu, "");
        if (compactBlob.length % 4 !== 0 || !STRICT_BASE64.test(compactBlob)) {
            return {
                ok: false,
                message: `Inline attachment '${item.name}' 'blob' is not valid base64. (attachment-invalid)`,
            };
        }
        attachments.push({
            name: item.name.trim(),
            mediaType: typeof item.mimeType === "string" ? item.mimeType.trim() : "application/octet-stream",
            bytes: new Uint8Array(Buffer.from(compactBlob, "base64")),
        });
    }

    return { ok: true, attachments, openPaths };
};

const extractWaitMessageBody = (row: LogEntryWire | undefined): string => {
    if (row === undefined) return "";
    if (isRecord(row.tx)) {
        if (typeof row.tx.body === "string" && row.tx.body.trim().length > 0) return row.tx.body;
        if (typeof row.tx.aside === "string" && row.tx.aside.trim().length > 0) return row.tx.aside;
    }
    if (isRecord(row.attrs)) {
        if (typeof row.attrs.body === "string" && row.attrs.body.trim().length > 0) return row.attrs.body;
        if (typeof row.attrs.aside === "string" && row.attrs.aside.trim().length > 0) return row.attrs.aside;
    }
    return "";
};

const formatLoopTerminalFailure = (loop: ApplicationLoopProjection): string => {
    const term = loop.terminalResult;
    if (term !== null && isRecord(term)) {
        if (isRecord(term.problem)) {
            const summary = formatProblemSummary(term.problem);
            if (summary.length > 0) return summary;
        }
        if (typeof term.detail === "string" && term.detail.length > 0) {
            return term.detail;
        }
    }
    return `Session loop ended with status ${loop.status} before answering the message.`;
};

const buildCompletedCallResult = (args: {
    readonly sessionName: string;
    readonly loopId: number;
    readonly isPinnedSession: boolean;
    readonly outboundReplies: readonly ApplicationMessage[];
    readonly logRows: readonly LogEntryWire[];
    readonly fallbackBody?: string;
    readonly fallbackRow?: LogEntryWire;
}): CallToolResult => {
    const {
        sessionName,
        loopId,
        isPinnedSession,
        outboundReplies,
        logRows,
        fallbackBody = "",
        fallbackRow,
    } = args;
    const bodies: string[] = [];
    const resourceLinks: Array<{
        readonly type: "resource_link";
        readonly uri: string;
        readonly name: string;
        readonly mimeType?: string;
    }> = [];

    for (const reply of outboundReplies) {
        if (reply.body.length > 0) {
            bodies.push(reply.body);
        }
        for (const [idx, att] of reply.attachments.entries()) {
            const name = att.name && att.name.trim().length > 0 ? att.name.trim() : `attachment-${idx}`;
            resourceLinks.push({
                type: "resource_link",
                uri: buildMessageAttachmentResourceUri(sessionName, reply.loopId, reply.id, idx, name),
                name,
                ...(att.mediaType.length > 0 ? { mimeType: att.mediaType } : {}),
            });
        }
    }

    const combinedBody = bodies.length > 0 ? bodies.join("\n\n") : fallbackBody;
    const latestReply = outboundReplies.at(-1);
    const replyRow =
        latestReply !== undefined
            ? logRows.find((r) => r.id === latestReply.id)
            : fallbackRow;
    const isFailReply = replyRow?.op === "fail";
    const logCoordinate = logCoordinateOf(replyRow);

    const replyRx = isRecord(replyRow?.rx) ? replyRow.rx : undefined;
    const replyTx = isRecord(replyRow?.tx) ? replyRow.tx : undefined;
    const hasReplyData = latestReply !== undefined && Object.hasOwn(latestReply, "data") && latestReply.data !== undefined;
    const hasRowRxData = !hasReplyData && replyRx !== undefined && Object.hasOwn(replyRx, "data") && replyRx.data !== undefined;
    const hasRowTxData = !hasReplyData && !hasRowRxData && replyTx !== undefined && Object.hasOwn(replyTx, "data") && replyTx.data !== undefined;
    const hasStructuredData = hasReplyData || hasRowRxData || hasRowTxData;
    const settledData = hasReplyData
        ? latestReply.data
        : hasRowRxData
          ? replyRx.data
          : hasRowTxData
            ? replyTx.data
            : undefined;
    const metaPayload: Record<string, unknown> = {
        session: sessionName,
        loop: loopId,
        ...(logCoordinate !== null ? { logCoordinate } : {}),
        ...(hasStructuredData ? { data: settledData } : {}),
    };
    const structuredContent: Record<string, unknown> = hasStructuredData
        ? (isRecord(settledData) ? { ...settledData } : { value: settledData })
        : metaPayload;

    const content: CallToolResult["content"] = [];
    if (!isPinnedSession) {
        const header = `[session: ${sessionName}]`;
        const text = combinedBody.length > 0 ? `${header}\n\n${combinedBody}` : header;
        content.push({ type: "text", text });
    } else if (combinedBody.length > 0 || resourceLinks.length === 0) {
        content.push({ type: "text", text: combinedBody });
    }
    content.push(...resourceLinks);

    return {
        ...(isFailReply ? { isError: true } : {}),
        content,
        structuredContent,
        _meta: metaPayload,
    };
};

export const evaluateDelegationSnapshot = async (
    seam: ApplicationPort,
    query: {
        readonly workspaceId: number;
        readonly sessionId: number;
        readonly sessionName: string;
        readonly isPinnedSession: boolean;
        readonly initialLoopId: number;
        readonly keyPath: string;
        readonly messageAddress: string;
        readonly createdAtMs: number;
    },
): Promise<DelegationSnapshot> => {
    const {
        workspaceId,
        sessionId,
        sessionName,
        isPinnedSession,
        initialLoopId,
        keyPath,
        messageAddress,
        createdAtMs,
    } = query;
    const createdAt = new Date(createdAtMs).toISOString();

    const [loops, allMessages, openMessages, inboxMessages] = await Promise.all([
        seam.listSessionLoops({ workspaceId, sessionId }),
        seam.readMessages({ workspaceId, sessionId }),
        seam.readOpenMessages({ workspaceId, sessionId }),
        seam.readInbox({ workspaceId, sessionId }),
    ]);

    const inboundMsg = allMessages.find(
        (msg) => msg.direction === "inbound" && msg.source === messageAddress,
    );
    const activeLoopId = inboundMsg?.loopId ?? initialLoopId;
    const loop = loops.find((item) => item.id === activeLoopId) ?? loops.find((item) => item.id === initialLoopId);
    if (loop === undefined) {
        const now = new Date().toISOString();
        return {
            state: "cancelled",
            activeLoopId,
            statusMessage: "Session loop no longer exists.",
            createdAt,
            lastUpdatedAt: now,
        };
    }

    const lastUpdatedAt = loop.terminatedAt ?? loop.claimedAt ?? createdAt;
    const matchesMessageRef = (repliedTo: readonly string[]): boolean =>
        repliedTo.includes(keyPath) || (messageAddress.length > 0 && repliedTo.includes(messageAddress));
    const outboundReplies = allMessages.filter(
        (msg) =>
            msg.direction === "outbound" &&
            (msg.loopId === loop.id || msg.loopId === initialLoopId) &&
            matchesMessageRef(msg.repliedTo),
    );

    const matchesQueueItem = (item: {
        readonly loopId: number;
        readonly path: string;
        readonly source: string | null;
    }): boolean =>
        (item.loopId === loop.id || item.loopId === initialLoopId) &&
        (item.path === keyPath ||
            item.path === messageAddress ||
            (messageAddress.length > 0 && item.source === messageAddress));

    const isUnpublished = inboxMessages.some(matchesQueueItem);
    const isStillOpen = openMessages.some(matchesQueueItem);
    const hasOpenOutputSchemaObligation =
        openMessages.some(
            (item) =>
                (matchesQueueItem(item) || item.loopId === loop.id || item.loopId === initialLoopId) &&
                item.outputSchema !== undefined,
        ) ||
        inboxMessages.some(
            (item) =>
                (matchesQueueItem(item) || item.loopId === loop.id || item.loopId === initialLoopId) &&
                item.outputSchema !== undefined,
        );
    const hasOtherPeerMessage =
        inboxMessages.some((item) => item.loopId === loop.id && !matchesQueueItem(item)) ||
        openMessages.some((item) => item.loopId === loop.id && !matchesQueueItem(item));

    if (
        loop.terminatedAt === null &&
        outboundReplies.length > 0 &&
        !isUnpublished &&
        !isStillOpen &&
        hasOtherPeerMessage
    ) {
        const logRows = await seam.readLog({ workspaceId, sessionId, loopId: loop.id });
        const latestReply = outboundReplies.at(-1);
        const latestRow = latestReply !== undefined ? logRows.find((r) => r.id === latestReply.id) : undefined;
        if (latestRow?.op === "done" || latestRow?.op === "fail") {
            return {
                state: "completed",
                activeLoopId: loop.id,
                result: buildCompletedCallResult({
                    sessionName,
                    loopId: loop.id,
                    isPinnedSession,
                    outboundReplies,
                    logRows,
                }),
                createdAt,
                lastUpdatedAt,
            };
        }
    }

    if (loop.terminatedAt !== null) {
        const logRows = await seam.readLog({ workspaceId, sessionId, loopId: loop.id });
        const latestReply = outboundReplies.at(-1);
        const latestRow = latestReply !== undefined ? logRows.find((r) => r.id === latestReply.id) : undefined;
        if (
            loop.status === 499 &&
            (outboundReplies.length === 0 || (latestRow?.op !== "done" && latestRow?.op !== "fail"))
        ) {
            return {
                state: "cancelled",
                activeLoopId: loop.id,
                statusMessage:
                    (isRecord(loop.terminalResult) && typeof loop.terminalResult.detail === "string"
                        ? loop.terminalResult.detail
                        : undefined) ?? "Session loop was cancelled.",
                createdAt,
                lastUpdatedAt,
            };
        }
        if (outboundReplies.length > 0) {
            return {
                state: "completed",
                activeLoopId: loop.id,
                result: buildCompletedCallResult({
                    sessionName,
                    loopId: loop.id,
                    isPinnedSession,
                    outboundReplies,
                    logRows,
                }),
                createdAt,
                lastUpdatedAt,
            };
        }
        if (loop.status >= 400) {
            const metaPayload: Record<string, unknown> = {
                session: sessionName,
                loop: loop.id,
            };
            const failureText = formatLoopTerminalFailure(loop);
            return {
                state: "completed",
                activeLoopId: loop.id,
                result: toolError(
                    isPinnedSession ? failureText : `[session: ${sessionName}]\n\n${failureText}`,
                    metaPayload,
                ),
                createdAt,
                lastUpdatedAt,
            };
        }
        return {
            state: "completed",
            activeLoopId: loop.id,
            result: buildCompletedCallResult({
                sessionName,
                loopId: loop.id,
                isPinnedSession,
                outboundReplies: [],
                logRows,
            }),
            createdAt,
            lastUpdatedAt,
        };
    }

    // Check if the loop has parked completely idle (`status === 202`) waiting for external follow-up input.
    // While an unanswered Open Message carries an `outputSchema` obligation, an idle `202` `wait` row must
    // never synthesize `completed` with untyped `metaPayload` in `structuredContent`.
    if (loop.status === 202 && !isUnpublished && !hasOpenOutputSchemaObligation && loop.waitUntil === null) {
        const [streams, allSessions, proposals, interactions] = await Promise.all([
            seam.readStreams({ workspaceId, sessionId }),
            seam.listSessions(workspaceId, { archived: false }),
            seam.pendingProposals(workspaceId),
            seam.pendingClientInteractions(workspaceId),
        ]);
        const hasActiveStream = streams.some(
            (s) => s.channels.length === 0 || s.channels.some((ch) => ch.state === "active"),
        );
        const hasActiveChildSession = allSessions.some(
            (s) =>
                s.parentSessionId === sessionId &&
                s.origin === "model" &&
                isActiveLoopLifecycle(s.lifecycle) &&
                s.lifecycle !== "parked",
        );
        const hasPendingGate =
            proposals.some((p) => p.sessionId === sessionId) ||
            interactions.some((i) => i.sessionId === sessionId);

        if (!hasActiveStream && !hasActiveChildSession && !hasPendingGate) {
            const logRows = await seam.readLog({ workspaceId, sessionId, loopId: loop.id });
            const latestWaitRow = [...logRows]
                .toReversed()
                .find((r) => r.origin === "model" && r.op === "wait");
            return {
                state: "completed",
                activeLoopId: loop.id,
                result: buildCompletedCallResult({
                    sessionName,
                    loopId: loop.id,
                    isPinnedSession,
                    outboundReplies,
                    logRows,
                    fallbackBody: extractWaitMessageBody(latestWaitRow),
                    fallbackRow: latestWaitRow,
                }),
                createdAt,
                lastUpdatedAt,
            };
        }
    }

    return {
        state: "working",
        activeLoopId: loop.id,
        activeLoop: loop,
        createdAt,
        lastUpdatedAt,
    };
};

interface DelegationWaiter {
    readonly workspaceId: number;
    readonly sessionId: number;
    readonly wake: () => void;
    readonly onPacket?: (packetCount: number) => void;
}

export class DelegationCoordinator {
    readonly #waiters = new Set<DelegationWaiter>();
    readonly #detachedTasks = new Map<string, { readonly cancelledAt: string; readonly message: string }>();

    notifyActivity(workspaceId: number, sessionId: number | null): void {
        for (const waiter of [...this.#waiters]) {
            if (waiter.workspaceId !== workspaceId) continue;
            if (sessionId !== null && waiter.sessionId !== sessionId) continue;
            waiter.wake();
        }
    }

    notifyLoopPacket(workspaceId: number, sessionId: number, packetCount: number): void {
        for (const waiter of [...this.#waiters]) {
            if (waiter.workspaceId === workspaceId && waiter.sessionId === sessionId) {
                waiter.onPacket?.(packetCount);
            }
        }
    }

    markDetachedTask(taskId: string, message: string): { readonly cancelledAt: string; readonly message: string } {
        const existing = this.#detachedTasks.get(taskId);
        if (existing !== undefined) return existing;
        const entry = { cancelledAt: new Date().toISOString(), message };
        this.#detachedTasks.set(taskId, entry);
        while (this.#detachedTasks.size > 512) {
            const oldest = this.#detachedTasks.keys().next().value;
            if (oldest === undefined) break;
            this.#detachedTasks.delete(oldest);
        }
        return entry;
    }

    readDetachedTask(taskId: string): { readonly cancelledAt: string; readonly message: string } | undefined {
        return this.#detachedTasks.get(taskId);
    }

    abortAll(): void {
        for (const waiter of [...this.#waiters]) {
            waiter.wake();
        }
        this.#waiters.clear();
        this.#detachedTasks.clear();
    }

    async wait(
        seam: ApplicationPort,
        handle: ActiveDelegationHandle,
        options: {
            readonly signal?: AbortSignal;
            readonly pollIntervalMs: number;
            readonly onPacket?: (packetCount: number) => void;
        },
    ): Promise<CallToolResult> {
        const { signal, pollIntervalMs, onPacket } = options;
        const metaPayload: Record<string, unknown> = {
            session: handle.sessionName,
            loop: handle.loopId,
        };

        const cancelIfAuthorized = (): void => {
            if (signal?.reason === BEARER_TOKEN_EXPIRED_REASON) return;
            if (handle.isFullWorkspaceAuthority || handle.callerOwnsLoop) {
                void seam
                    .cancelSession({
                        workspaceId: handle.workspaceId,
                        sessionId: handle.sessionId,
                        reason: "mcp_client_cancelled",
                    })
                    .catch(() => undefined);
            }
        };

        if (signal?.aborted === true) {
            cancelIfAuthorized();
            return toolError(
                handle.isPinnedSession
                    ? "The /mcp send request was cancelled."
                    : `[session: ${handle.sessionName}]\n\nThe /mcp send request was cancelled.`,
                metaPayload,
            );
        }

        let dirty = false;
        let wakeSleep: (() => void) | null = null;
        const waiter: DelegationWaiter = {
            workspaceId: handle.workspaceId,
            sessionId: handle.sessionId,
            wake: () => {
                dirty = true;
                wakeSleep?.();
            },
            onPacket,
        };
        this.#waiters.add(waiter);

        try {
            while (true) {
                dirty = false;
                const snap = await evaluateDelegationSnapshot(seam, {
                    workspaceId: handle.workspaceId,
                    sessionId: handle.sessionId,
                    sessionName: handle.sessionName,
                    isPinnedSession: handle.isPinnedSession,
                    initialLoopId: handle.loopId,
                    keyPath: handle.keyPath,
                    messageAddress: handle.messageAddress,
                    createdAtMs: handle.createdAtMs,
                });
                if (snap.state === "completed") {
                    return snap.result;
                }
                if (snap.state === "cancelled") {
                    return toolError(
                        handle.isPinnedSession
                            ? snap.statusMessage
                            : `[session: ${handle.sessionName}]\n\n${snap.statusMessage}`,
                        { session: handle.sessionName, loop: snap.activeLoopId },
                    );
                }
                if (dirty) {
                    continue;
                }

                const waitOutcome = await new Promise<"wake" | "aborted">((resolve) => {
                    let settled = false;
                    let timer: ReturnType<typeof setTimeout> | null = null;
                    const finish = (outcome: "wake" | "aborted"): void => {
                        if (settled) return;
                        settled = true;
                        wakeSleep = null;
                        if (timer !== null) {
                            clearTimeout(timer);
                            timer = null;
                        }
                        signal?.removeEventListener("abort", onAbort);
                        resolve(outcome);
                    };
                    wakeSleep = () => finish("wake");
                    const onAbort = (): void => {
                        cancelIfAuthorized();
                        finish("aborted");
                    };
                    signal?.addEventListener("abort", onAbort, { once: true });
                    if (signal?.aborted === true) {
                        onAbort();
                        return;
                    }
                    if (dirty) {
                        finish("wake");
                        return;
                    }
                    timer = setTimeout(() => finish("wake"), Math.max(25, pollIntervalMs));
                    timer.unref?.();
                });

                if (waitOutcome === "aborted") {
                    return toolError(
                        handle.isPinnedSession
                            ? "The /mcp send request was cancelled."
                            : `[session: ${handle.sessionName}]\n\nThe /mcp send request was cancelled.`,
                        metaPayload,
                    );
                }
            }
        } finally {
            this.#waiters.delete(waiter);
        }
    }
}

export const prepareMcpSend = async (args: {
    readonly seam: ApplicationPort;
    readonly requestContext: AsyncLocalStorage<McpRequestContext>;
    readonly target: McpRouteTarget;
    readonly fallbackClaims: McpCallerClaims;
    readonly toolName: string;
    readonly rawArgs: unknown;
    readonly rawMeta?: unknown;
    readonly onTargetMaterialized?: (next: McpRouteTarget) => void;
}): Promise<PreparedMcpSend> => {
    const {
        seam,
        requestContext,
        target,
        fallbackClaims,
        toolName,
        rawArgs,
        rawMeta,
        onTargetMaterialized,
    } = args;

    if (!target.hasSessionAccess) {
        return {
            kind: "error",
            result: toolError("Tool 'send' requires session capability scope. (insufficient-scope)"),
        };
    }
    if (toolName !== "send") {
        return {
            kind: "error",
            result: toolError(`Unknown /mcp tool '${toolName}'. Only 'send' is exposed.`),
        };
    }
    if (!isRecord(rawArgs) || typeof rawArgs.text !== "string") {
        return {
            kind: "error",
            result: toolError("Tool 'send' requires a string 'text' argument. (parameters-invalid)"),
        };
    }

    const reqStore = requestContext.getStore();
    const verifiedSubject = reqStore?.subject ?? fallbackClaims.subject;
    const verifiedHandle = reqStore?.handle ?? fallbackClaims.handle;
    const verifiedName = reqStore?.name ?? fallbackClaims.name;
    const canDelegateActor = (reqStore?.canDelegateActor ?? fallbackClaims.canDelegateActor) === true;
    const capabilityScope =
        reqStore?.capabilityScope ?? fallbackClaims.capabilityScope ?? target.capabilityScope;

    if (rawArgs.reply !== undefined && typeof rawArgs.reply !== "boolean") {
        return {
            kind: "error",
            result: toolError("Parameter 'reply' must be a boolean. (parameters-invalid)"),
        };
    }
    const wantReply = rawArgs.reply !== false;
    let outputSchema: JsonSchema | undefined;
    if (rawArgs.outputSchema !== undefined) {
        if (!wantReply) {
            return {
                kind: "error",
                result: toolError(
                    "Parameter 'outputSchema' cannot be combined with 'reply: false'. (output-schema-invalid-definition)",
                ),
            };
        }
        const checked = Validator.validateOutputSchemaDefinition(rawArgs.outputSchema);
        if (!checked.ok) {
            return {
                kind: "error",
                result: toolError(
                    `Invalid 'outputSchema': ${checked.detail} (output-schema-invalid-definition)`,
                ),
            };
        }
        outputSchema = checked.schema;
    }

    if (target.isPinnedSession && rawArgs.session !== undefined) {
        return {
            kind: "error",
            result: toolError(
                "Parameter 'session' is forbidden on a session-pinned /mcp/<workspace>/<session> route. (session-pinned)",
            ),
        };
    }
    let requestedSessionName: string | undefined;
    if (!target.isPinnedSession && rawArgs.session !== undefined) {
        if (typeof rawArgs.session !== "string") {
            return {
                kind: "error",
                result: toolError("Parameter 'session' must be a string. (session-name-invalid)"),
            };
        }
        if (rawArgs.session === "_plurnk") {
            return {
                kind: "error",
                result: toolError(
                    "Session '_plurnk' is reserved for internal daemon operations. (session-reserved)",
                ),
            };
        }
        if (!SESSION_NAME.test(rawArgs.session)) {
            return {
                kind: "error",
                result: toolError(
                    `Session name '${rawArgs.session}' must match ${SESSION_NAME.source.slice(1, -1)}. (session-name-invalid)`,
                ),
            };
        }
        requestedSessionName = rawArgs.session;
    }

    const authActive = seam.credentials.face() !== null;
    const allowDelegatedActor = authActive && canDelegateActor;
    let principalSegment = "owner";
    let actorProfile: ExteriorActorProfile | undefined;

    if (rawArgs.actor !== undefined) {
        if (!allowDelegatedActor) {
            return {
                kind: "error",
                result: toolError(
                    "Parameter 'actor' requires authenticated actor-delegation authority. (actor-not-authorized)",
                ),
            };
        }
        const parsedActor = parseExteriorActor(rawArgs.actor, "mcp");
        if (parsedActor === null || isDefaultExteriorActor(parsedActor.id)) {
            const formatted = formatExteriorActorInput(rawArgs.actor);
            return {
                kind: "error",
                result: toolError(`Invalid exterior actor '${formatted}'. (actor-invalid)`),
            };
        }
        principalSegment = parsedActor.id;
        actorProfile = {
            id: parsedActor.id,
            handle: parsedActor.handle,
            ...(parsedActor.name !== undefined ? { name: parsedActor.name } : {}),
        };
    } else if (verifiedSubject !== null && verifiedSubject.trim().length > 0) {
        const parsedSub = parseExteriorActor(verifiedSubject, "mcp");
        const fallbackId = verifiedSubject.replace(/^mcp:\/\//u, "").trim();
        principalSegment = parsedSub?.id ?? (fallbackId.length > 0 ? fallbackId : "owner");
        if (!isDefaultExteriorActor(principalSegment)) {
            actorProfile = {
                id: principalSegment,
                handle:
                    verifiedHandle ??
                    parsedSub?.handle ??
                    sanitizeActorHandle(principalSegment) ??
                    "actor",
                ...(verifiedName !== undefined ? { name: verifiedName } : {}),
            };
        }
    }

    try {
        let workspaceId = target.workspaceId;
        let workspaceName = target.workspaceName;
        if (workspaceId === null) {
            const pendingName = target.pendingWorkspaceName ?? target.workspaceName;
            if (!target.hasGlobalCreateAuthority && !target.isFullWorkspaceAuthority && !target.hasSessionAccess) {
                return {
                    kind: "error",
                    result: toolError(
                        `Creating workspace '${pendingName}' requires 'acp' or 'session:${pendingName}' capability scope. (insufficient-scope)`,
                    ),
                };
            }
            try {
                const attached = await seam.attachWorkspace({ name: pendingName });
                workspaceId = attached.workspaceId;
                workspaceName = attached.workspaceName;
            } catch (cause) {
                const problem = Problems.fromError(cause);
                if (problem !== null && problem.status === 404) {
                    const created = await seam.createWorkspace({
                        name: pendingName,
                        projectRoot: null,
                    });
                    workspaceId = created.workspaceId;
                    workspaceName = created.workspaceName;
                } else {
                    throw cause;
                }
            }
            await seam.activateWorkspace({ workspaceId });
        }

        const preparedAttachments = await validateAndPrepareAttachments({
            seam,
            workspaceId,
            capabilityScope,
            hasFilesReadAccess: target.hasFilesReadAccess,
            rawAttachments: rawArgs.attachments,
        });
        if (!preparedAttachments.ok) {
            return { kind: "error", result: toolError(preparedAttachments.message) };
        }
        const { attachments, openPaths } = preparedAttachments;
        const rawText = rawArgs.text;
        if (rawText.trim().length === 0 && attachments.length === 0 && openPaths.length === 0) {
            return {
                kind: "error",
                result: toolError("Tool 'send' requires non-empty 'text' or at least one attachment. (message-empty)"),
            };
        }
        const promptText =
            rawText.trim().length > 0
                ? rawText
                : openPaths.length > 0
                  ? openPaths.map((p) => `<${p}>`).join("\n")
                  : "";

        let sessionId: number;
        let sessionName: string;
        if (target.isPinnedSession) {
            if (target.sessionId !== null) {
                const existing = await seam.readSession({
                    workspaceId,
                    identity: { id: target.sessionId },
                });
                if (existing === null) {
                    return {
                        kind: "error",
                        result: toolError(
                            `Pinned session ${target.sessionId} no longer exists in workspace ${workspaceId}. (session-not-found)`,
                        ),
                    };
                }
                if (!isSessionCapabilitySubset(existing.capabilityScope ?? null, capabilityScope)) {
                    return {
                        kind: "error",
                        result: toolError(
                            `Session '${existing.name}' holds capabilities outside the bearer token's capability scope. (insufficient-scope)`,
                        ),
                    };
                }
                sessionId = existing.id;
                sessionName = existing.name;
            } else {
                const pinnedName = target.pinnedSessionName ?? "user";
                const existing = await seam.readSession({
                    workspaceId,
                    identity: { name: pinnedName },
                });
                if (existing !== null) {
                    if (existing.origin !== "model") {
                        return {
                            kind: "error",
                            result: toolError(
                                `Session '${existing.name}' is reserved for internal daemon operations. (session-reserved)`,
                            ),
                        };
                    }
                    if (!isSessionCapabilitySubset(existing.capabilityScope ?? null, capabilityScope)) {
                        return {
                            kind: "error",
                            result: toolError(
                                `Session '${existing.name}' holds capabilities outside the bearer token's capability scope. (insufficient-scope)`,
                            ),
                        };
                    }
                    sessionId = existing.id;
                    sessionName = existing.name;
                } else {
                    const created = await seam.createSession({
                        workspaceId,
                        name: pinnedName,
                        ...(capabilityScope === null ? {} : { capabilityScope }),
                    });
                    sessionId = created.sessionId;
                    sessionName = created.sessionName;
                }
            }
        } else if (requestedSessionName !== undefined) {
            const existing = await seam.readSession({
                workspaceId,
                identity: { name: requestedSessionName },
            });
            if (existing !== null) {
                if (existing.origin !== "model") {
                    return {
                        kind: "error",
                        result: toolError(
                            `Session '${existing.name}' is reserved for internal daemon operations. (session-reserved)`,
                        ),
                    };
                }
                if (!isSessionCapabilitySubset(existing.capabilityScope ?? null, capabilityScope)) {
                    return {
                        kind: "error",
                        result: toolError(
                            `Session '${existing.name}' holds capabilities outside the bearer token's capability scope. (insufficient-scope)`,
                        ),
                    };
                }
                sessionId = existing.id;
                sessionName = existing.name;
            } else {
                const created = await seam.createSession({
                    workspaceId,
                    name: requestedSessionName,
                    ...(capabilityScope === null ? {} : { capabilityScope }),
                });
                sessionId = created.sessionId;
                sessionName = created.sessionName;
            }
        } else {
            const created = await seam.createSession({
                workspaceId,
                ...(capabilityScope === null ? {} : { capabilityScope }),
            });
            sessionId = created.sessionId;
            sessionName = created.sessionName;
        }

        if (
            onTargetMaterialized !== undefined &&
            (target.workspaceId !== workspaceId ||
                (target.isPinnedSession && target.sessionId !== sessionId))
        ) {
            onTargetMaterialized({
                workspaceId,
                workspaceName,
                sessionId: target.isPinnedSession ? sessionId : null,
                ...(target.isPinnedSession ? { pinnedSessionName: sessionName } : {}),
                isPinnedSession: target.isPinnedSession,
                hasSessionAccess: target.hasSessionAccess,
                hasFilesReadAccess: target.hasFilesReadAccess,
                isFullWorkspaceAuthority: target.isFullWorkspaceAuthority,
                hasGlobalCreateAuthority: target.hasGlobalCreateAuthority,
                capabilityScope,
            });
        }

        seam.noteActivity?.();
        const messageId = crypto.randomUUID();
        const messageAddress = `mcp://${encodeURIComponent(principalSegment)}/sessions/${encodeURIComponent(sessionName)}/messages/${encodeURIComponent(messageId)}`;
        const admissionBody =
            promptText.length > 0 ? promptText : attachments.map((a) => `<${a.name}>`).join("\n");

        await seam.messageAdmission({
            workspaceId,
            address: messageAddress,
            body: admissionBody,
        });

        const traceContext = extractW3cTraceContext(
            isRecord(rawMeta) ? rawMeta : undefined,
            reqStore?.traceContext ?? fallbackClaims.traceContext,
        );
        const rawVerifiedSubject = reqStore?.subject ?? fallbackClaims.subject ?? null;
        const rawIdentityAssertion = reqStore?.identityAssertion ?? fallbackClaims.identityAssertion;
        const rawExpiresAt = reqStore?.expiresAt ?? fallbackClaims.expiresAt;
        const callerPrincipal =
            rawVerifiedSubject !== null && rawVerifiedSubject.trim().length > 0
                ? {
                      subject: rawVerifiedSubject.trim(),
                      ...(rawIdentityAssertion !== undefined ? { idToken: rawIdentityAssertion } : {}),
                      ...(rawExpiresAt !== undefined ? { expiresAt: rawExpiresAt } : {}),
                  }
                : undefined;
        const createdAtMs = Date.now();
        const ack = await seam.runLoop({
            workspaceId,
            sessionId,
            prompt: promptText,
            source: messageAddress,
            messageAddress,
            ...(actorProfile !== undefined ? { actor: actorProfile } : {}),
            ...(attachments.length > 0 ? { attachments } : {}),
            ...(openPaths.length > 0 ? { openPaths: [...openPaths] } : {}),
            reply: wantReply,
            wake: true,
            ...(outputSchema !== undefined ? { outputSchema } : {}),
            ...(traceContext !== undefined ? { traceContext } : {}),
            ...(callerPrincipal !== undefined ? { principal: callerPrincipal } : {}),
        });

        if (!wantReply) {
            const payload: Record<string, unknown> = {
                session: sessionName,
                loop: ack.loopId,
                delivered: true,
            };
            const text = target.isPinnedSession
                ? `Delivered to session '${sessionName}' (loop ${ack.loopId}).`
                : `[session: ${sessionName}]\n\nDelivered to session '${sessionName}' (loop ${ack.loopId}).`;
            return {
                kind: "immediate",
                result: {
                    content: [{ type: "text", text }],
                    structuredContent: payload,
                    _meta: payload,
                },
            };
        }

        const keyPath =
            typeof ack.resource === "string" && ack.resource.length > 0
                ? ack.resource
                : messageAddress;
        return {
            kind: "running",
            delegation: {
                workspaceId,
                sessionId,
                sessionName,
                isPinnedSession: target.isPinnedSession,
                isFullWorkspaceAuthority: target.isFullWorkspaceAuthority,
                loopId: ack.loopId,
                keyPath,
                messageAddress,
                openerSubject: verifiedSubject ?? "",
                callerOwnsLoop: ack.action === "enqueued_new_loop",
                createdAtMs,
            },
        };
    } catch (cause) {
        const problem = Problems.fromError(cause);
        if (problem !== null) {
            return {
                kind: "error",
                result: toolError(formatProblemSummary(problem)),
            };
        }
        console.error("MCP send dispatch failed unexpectedly:", cause);
        return {
            kind: "error",
            result: toolError("The /mcp send call failed unexpectedly."),
        };
    }
};

export const executeMcpSend = async (args: {
    readonly seam: ApplicationPort;
    readonly delegations: DelegationCoordinator;
    readonly requestContext: AsyncLocalStorage<McpRequestContext>;
    readonly target: McpRouteTarget;
    readonly fallbackClaims: McpCallerClaims;
    readonly toolName: string;
    readonly rawArgs: unknown;
    readonly extra: ServerContext;
    readonly pollIntervalMs: number;
    readonly onTargetMaterialized?: (next: McpRouteTarget) => void;
}): Promise<CallToolResult> => {
    const {
        seam,
        delegations,
        requestContext,
        target,
        fallbackClaims,
        toolName,
        rawArgs,
        extra,
        pollIntervalMs,
        onTargetMaterialized,
    } = args;

    const prepared = await prepareMcpSend({
        seam,
        requestContext,
        target,
        fallbackClaims,
        toolName,
        rawArgs,
        rawMeta: extra.mcpReq._meta,
        onTargetMaterialized,
    });
    if (prepared.kind !== "running") {
        return prepared.result;
    }

    const progressToken = extra.mcpReq._meta?.progressToken;
    const onPacket =
        progressToken !== undefined && (typeof progressToken === "string" || typeof progressToken === "number")
            ? (packetCount: number): void => {
                  void extra.mcpReq
                      .notify({
                          method: "notifications/progress",
                          params: {
                              progressToken,
                              progress: packetCount,
                              message: `Session '${prepared.delegation.sessionName}' turn ${packetCount}`,
                          },
                      })
                      .catch(() => undefined);
              }
            : undefined;

    return delegations.wait(seam, prepared.delegation, {
        signal: extra.mcpReq.signal,
        pollIntervalMs,
        onPacket,
    });
};
