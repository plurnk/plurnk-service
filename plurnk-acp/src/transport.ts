// {§acp-http-authorization} {§acp-body-reference} {§acp-workspace-entries} {§acp-history-window} {§acp-actor-isolation} HTTP/WebSocket transport admission, CORS, and resource routes.

import { createHash } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { basename } from "node:path";
import { pipeline } from "node:stream/promises";
import {
    Problems,
    addressOf,
    admitBearerRequest,
    admitBrowserOrigin,
    buildCorsHeaders,
    createInsufficientScopeRefusal,
    effectiveWorkspaceEntryAccess,
    effectiveWorkspaceFileAccess,
    extractExteriorActorId,
    isRecord,
    type BearerAdmission,
    type BrowserOriginAdmission,
    type CredentialAuthority,
    type PrincipalCapabilities,
    type ProblemDetails,
    type WorkspaceScopeTarget,
} from "@plurnk/plurnk-contracts";
import {
    readIncomingMessageBody,
    writeHttpProblem,
    writeUpgradeProblem as writeSocketProblem,
    type ApplicationPort,
} from "@plurnk/plurnk-contracts/port";
import { MimetypeClassifier } from "@plurnk/plurnk-schemes";
import type { ResolvedModuleOptions } from "./config.ts";
import {
    attrRecord,
    normalizeActorTarget,
    parseJsonOrValue,
    readActorLogEntries,
    readAllLogEntries,
} from "./log-entry-projection.ts";
import { parseReplayCursorId, type ReplayProjectionMode } from "./replay.ts";
import SessionTranslator from "./SessionTranslator.ts";

export const HEADER_CONNECTION_ID = "Acp-Connection-Id";

export const httpProblem = (
    slug: string,
    status: number,
    detail: string,
    fields: Readonly<Record<string, unknown>> = {},
): ProblemDetails => Problems.create("acp:http", slug, status, detail, { code: `acp/http/${slug}`, ...fields });

export const serviceStoppingProblem = (): ProblemDetails =>
    httpProblem("service-stopping", 503, "The PLURNK service is shutting down.", {
        stage: "shutdown",
        retryable: true,
    });

export { writeHttpProblem, writeSocketProblem };

export const applyCorsHeaders = (res: ServerResponse, allowOrigin: string): void => {
    const headers = buildCorsHeaders(allowOrigin, {
        methods: "GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS",
        allowHeaders:
            "authorization, content-type, acp-connection-id, acp-session-id, accept, if-match, if-none-match, last-event-id, mcp-protocol-version, plurnk-assume-scope, traceparent, tracestate",
        exposeHeaders:
            "acp-connection-id, acp-session-id, etag, x-plurnk-revision, content-disposition, location",
    });
    for (const [key, value] of Object.entries(headers)) {
        res.setHeader(key, value);
    }
};

export const admitAcpBrowserOrigin = (
    req: IncomingMessage,
    allowOrigin: string,
    listener: { readonly host: string; readonly port: number },
): BrowserOriginAdmission =>
    admitBrowserOrigin(req, {
        allowOrigin,
        listener,
        domain: "acp:http",
        codePrefix: "acp/http",
    });

export const admitRequest = (
    credentials: CredentialAuthority,
    req: IncomingMessage,
    options: { readonly allowWebSocketBearer?: boolean; readonly allowQueryAssumeScope?: boolean } = {},
): Promise<BearerAdmission> =>
    admitBearerRequest(credentials, req, {
        domain: "acp:http",
        codePrefix: "acp/http",
        ...options,
    });

export const assertIsolatedEntryAccess = async (args: {
    readonly seam: ApplicationPort;
    readonly res: ServerResponse;
    readonly resourceOrigin?: string;
    readonly workspaceId: number;
    readonly wsTarget: WorkspaceScopeTarget;
    readonly sessionId?: number;
    readonly target: string;
    readonly channelParam: string | null;
    readonly isolatedActorId: string;
    readonly capabilities: PrincipalCapabilities;
}): Promise<boolean> => {
    const {
        seam,
        res,
        resourceOrigin,
        workspaceId,
        wsTarget,
        target,
        channelParam,
        isolatedActorId,
        capabilities,
    } = args;
    const rejectForbiddenActor = (detail: string): false => {
        writeHttpProblem(
            res,
            httpProblem("actor-not-authorized", 403, detail, {
                actor: isolatedActorId,
                target,
                stage: "authorization",
                retryable: false,
            }),
        );
        return false;
    };

    if (channelParam === "reasoning") {
        return rejectForbiddenActor(
            `Actor '${isolatedActorId}' is not authorized to read reasoning channel on '${target}'.`,
        );
    }

    const strippedTarget = target.split("#", 1)[0]?.trim() ?? "";
    if (strippedTarget.startsWith("skill://")) {
        return true;
    }

    if (strippedTarget.startsWith("workspace://")) {
        if (effectiveWorkspaceEntryAccess(capabilities, wsTarget) !== "none") {
            return true;
        }
        const refusal = createInsufficientScopeRefusal({
            domain: "acp:http",
            codePrefix: "acp/http",
            resourceOrigin,
            requiredScopes: [`entries:read:${workspaceId}`],
        });
        if (refusal.challenge.length > 0) {
            res.setHeader("www-authenticate", refusal.challenge);
        }
        writeHttpProblem(res, refusal.problem);
        return false;
    }

    if (strippedTarget.startsWith("file://")) {
        if (effectiveWorkspaceFileAccess(capabilities, wsTarget) !== "none") {
            return true;
        }
        const refusal = createInsufficientScopeRefusal({
            domain: "acp:http",
            codePrefix: "acp/http",
            resourceOrigin,
            requiredScopes: [`files:read:${workspaceId}`],
        });
        if (refusal.challenge.length > 0) {
            res.setHeader("www-authenticate", refusal.challenge);
        }
        writeHttpProblem(res, refusal.problem);
        return false;
    }

    if (strippedTarget.startsWith("acp://")) {
        if (/^acp:\/\/([^/?#]+)\/?$/iu.test(strippedTarget)) {
            return true;
        }
        const uriActorId = extractExteriorActorId(strippedTarget);
        if (uriActorId === isolatedActorId) {
            return true;
        }
        return rejectForbiddenActor(
            `Actor '${isolatedActorId}' is not authorized to read resource '${target}'.`,
        );
    }

    const resolveSessionIdByName = async (rawName: string): Promise<number | undefined> => {
        if (args.sessionId !== undefined) return args.sessionId;
        let decoded: string;
        try {
            decoded = decodeURIComponent(rawName).trim();
        } catch {
            return undefined;
        }
        if (decoded.length === 0) return undefined;
        const found = await seam
            .readSession({ workspaceId, identity: { name: decoded } })
            .catch(() => null);
        return found?.id;
    };

    const replyAttachmentMatch =
        /^plurnk:\/\/\/messages\/([^/]+)\/(\d+)\/(\d+)\/(\d+)\/(.+)$/u.exec(strippedTarget);
    if (replyAttachmentMatch !== null) {
        const effectiveSessionId = await resolveSessionIdByName(replyAttachmentMatch[1] ?? "");
        const loopId = Number(replyAttachmentMatch[2]);
        const replyId = Number(replyAttachmentMatch[3]);
        if (
            effectiveSessionId === undefined ||
            !Number.isSafeInteger(loopId) ||
            !Number.isSafeInteger(replyId)
        ) {
            return rejectForbiddenActor(
                `Actor '${isolatedActorId}' is not authorized to read attachment '${target}'.`,
            );
        }
        const [logRows, messages] = await Promise.all([
            seam
                .readLog({
                    workspaceId,
                    sessionId: effectiveSessionId,
                    loopId,
                    sinceId: Math.max(0, replyId - 1),
                    beforeId: replyId + 1,
                    limit: 1,
                })
                .catch(() => []),
            seam
                .readMessages({ workspaceId, sessionId: effectiveSessionId, loopId })
                .catch(() => []),
        ]);
        const matchedRow = logRows.find((r) => r.id === replyId && r.loopId === loopId);
        if (matchedRow !== undefined) {
            const parsedRx = parseJsonOrValue(matchedRow.rx);
            const ownsReply =
                (Array.isArray(matchedRow.repliedToActors) &&
                    matchedRow.repliedToActors.some((p) => p.id === isolatedActorId)) ||
                (Array.isArray(matchedRow.repliedToSources) &&
                    matchedRow.repliedToSources.some(
                        (src) => extractExteriorActorId(src) === isolatedActorId,
                    )) ||
                extractExteriorActorId(addressOf(matchedRow)) === isolatedActorId ||
                (isRecord(parsedRx) &&
                    Array.isArray(parsedRx.repliedToActors) &&
                    parsedRx.repliedToActors.some(
                        (p) => isRecord(p) && p.id === isolatedActorId,
                    )) ||
                (isRecord(parsedRx) &&
                    Array.isArray(parsedRx.repliedTo) &&
                    parsedRx.repliedTo.some(
                        (src) => typeof src === "string" && extractExteriorActorId(src) === isolatedActorId,
                    ));
            if (ownsReply) {
                return true;
            }
        }
        const matchedMsg = messages.find((m) => m.direction === "outbound" && m.id === replyId);
        if (matchedMsg !== undefined) {
            const inboundBySource = new Map(
                messages
                    .filter((m) => m.direction === "inbound" && typeof m.source === "string")
                    .map((m) => [m.source!, m]),
            );
            const ownsOutbound = matchedMsg.repliedTo.some((src) => {
                if (extractExteriorActorId(src) === isolatedActorId) return true;
                const inbound = inboundBySource.get(src);
                return (
                    inbound !== undefined &&
                    (inbound.actor?.id === isolatedActorId ||
                        extractExteriorActorId(inbound.source ?? "") === isolatedActorId)
                );
            });
            if (ownsOutbound) {
                return true;
            }
        }
        return rejectForbiddenActor(
            `Actor '${isolatedActorId}' is not authorized to read attachment '${target}'.`,
        );
    }

    if (strippedTarget.startsWith("message://")) {
        const msgAuthorityMatch = /^message:\/\/([^/?#]+)\//u.exec(strippedTarget);
        const effectiveSessionId =
            args.sessionId ??
            (msgAuthorityMatch !== null
                ? await resolveSessionIdByName(msgAuthorityMatch[1] ?? "")
                : undefined);
        if (effectiveSessionId === undefined) {
            return rejectForbiddenActor(
                `Actor '${isolatedActorId}' is not authorized to read message '${target}'.`,
            );
        }
        const [messages, inbox, openMessages, logRows] = await Promise.all([
            seam.readMessages({ workspaceId, sessionId: effectiveSessionId }).catch(() => []),
            seam.readInbox({ workspaceId, sessionId: effectiveSessionId }).catch(() => []),
            seam.readOpenMessages({ workspaceId, sessionId: effectiveSessionId }).catch(() => []),
            readAllLogEntries(seam, { workspaceId, sessionId: effectiveSessionId }).catch(() => []),
        ]);
        const matchedInbox = [...inbox, ...openMessages].find((m) => m.path === strippedTarget);
        if (matchedInbox !== undefined) {
            if (
                matchedInbox.actor?.id === isolatedActorId ||
                extractExteriorActorId(matchedInbox.source ?? "") === isolatedActorId
            ) {
                return true;
            }
            return rejectForbiddenActor(
                `Actor '${isolatedActorId}' is not authorized to read message '${target}'.`,
            );
        }
        for (const r of logRows) {
            const parsedRx = parseJsonOrValue(r.rx);
            if (!isRecord(parsedRx) || !Array.isArray(parsedRx.repliedTo)) continue;
            const replyIdx = parsedRx.repliedTo.indexOf(strippedTarget);
            if (replyIdx < 0) continue;
            const actorAtIdx = Array.isArray(r.repliedToActors) ? r.repliedToActors[replyIdx] : undefined;
            const sourceAtIdx = Array.isArray(r.repliedToSources) ? r.repliedToSources[replyIdx] : undefined;
            if (
                actorAtIdx?.id === isolatedActorId ||
                extractExteriorActorId(sourceAtIdx) === isolatedActorId ||
                (parsedRx.repliedTo.length === 1 &&
                    ((Array.isArray(r.repliedToActors) &&
                        r.repliedToActors.some((p) => p.id === isolatedActorId)) ||
                        (Array.isArray(r.repliedToSources) &&
                            r.repliedToSources.some(
                                (src) => extractExteriorActorId(src) === isolatedActorId,
                            ))))
            ) {
                return true;
            }
            return rejectForbiddenActor(
                `Actor '${isolatedActorId}' is not authorized to read message '${target}'.`,
            );
        }
        const matchedRow = logRows.find((r) => addressOf(r) === strippedTarget);
        if (matchedRow !== undefined) {
            const attrs = attrRecord(matchedRow.attrs);
            if (
                (isRecord(attrs.actor) && attrs.actor.id === isolatedActorId) ||
                extractExteriorActorId(matchedRow.source) === isolatedActorId
            ) {
                return true;
            }
            const publishedMsgReads = logRows
                .filter(
                    (r) =>
                        r.loopId === matchedRow.loopId &&
                        r.origin === "_plurnk" &&
                        r.op === "read" &&
                        (addressOf(r) ?? "").startsWith("message://"),
                )
                .toSorted((a, b) => a.id - b.id);
            const inboundInLoop = messages.filter(
                (m) => m.loopId === matchedRow.loopId && m.direction === "inbound",
            );
            const ordIdx = publishedMsgReads.findIndex((r) => r.id === matchedRow.id);
            const inboundMatch = ordIdx >= 0 ? inboundInLoop[ordIdx] : undefined;
            if (
                inboundMatch !== undefined &&
                (inboundMatch.actor?.id === isolatedActorId ||
                    extractExteriorActorId(inboundMatch.source ?? "") === isolatedActorId)
            ) {
                return true;
            }
            return rejectForbiddenActor(
                `Actor '${isolatedActorId}' is not authorized to read message '${target}'.`,
            );
        }
        const matchedMsg = messages.find((m) => m.source === strippedTarget);
        if (matchedMsg !== undefined) {
            if (
                matchedMsg.actor?.id === isolatedActorId ||
                extractExteriorActorId(matchedMsg.source ?? "") === isolatedActorId
            ) {
                return true;
            }
        }
        return rejectForbiddenActor(
            `Actor '${isolatedActorId}' is not authorized to read message '${target}'.`,
        );
    }

    const logMatch = /^log:\/\/\/([1-9]\d*)\/([1-9]\d*)\/([1-9]\d*)(?:\/(send|done|fail))?$/u.exec(strippedTarget);
    if (logMatch !== null) {
        if (args.sessionId === undefined) {
            return rejectForbiddenActor(
                `Actor '${isolatedActorId}' is not authorized to read log resource '${target}'.`,
            );
        }
        const sessionId = args.sessionId;
        const loopSeq = Number(logMatch[1]);
        const turnSeq = Number(logMatch[2]);
        const sequence = Number(logMatch[3]);
        const opLeaf = logMatch[4];
        const rows = await seam
            .readLog({ workspaceId, sessionId, loopSeq, turnSeq, sequence })
            .catch(() => []);
        const matchedRow = rows.find(
            (r) =>
                r.loopSeq === loopSeq &&
                r.turnSeq === turnSeq &&
                r.sequence === sequence &&
                (r.op === "send" || r.op === "done" || r.op === "fail") &&
                (opLeaf === undefined || r.op === opLeaf),
        );
        if (matchedRow !== undefined) {
            const attrs = attrRecord(matchedRow.attrs);
            const parsedRx = parseJsonOrValue(matchedRow.rx);
            const ownsInbound =
                matchedRow.origin === "_plurnk" &&
                matchedRow.op === "send" &&
                ((isRecord(attrs.actor) && attrs.actor.id === isolatedActorId) ||
                    extractExteriorActorId(matchedRow.source) === isolatedActorId);
            const ownsReply =
                (Array.isArray(matchedRow.repliedToActors) &&
                    matchedRow.repliedToActors.some((p) => p.id === isolatedActorId)) ||
                (Array.isArray(matchedRow.repliedToSources) &&
                    matchedRow.repliedToSources.some(
                        (src) => extractExteriorActorId(src) === isolatedActorId,
                    )) ||
                extractExteriorActorId(addressOf(matchedRow)) === isolatedActorId ||
                (isRecord(parsedRx) &&
                    Array.isArray(parsedRx.repliedToActors) &&
                    parsedRx.repliedToActors.some(
                        (p) => isRecord(p) && p.id === isolatedActorId,
                    )) ||
                (isRecord(parsedRx) &&
                    Array.isArray(parsedRx.repliedTo) &&
                    parsedRx.repliedTo.some(
                        (src) => typeof src === "string" && extractExteriorActorId(src) === isolatedActorId,
                    ));
            if (ownsInbound || ownsReply) {
                return true;
            }
        }
        return rejectForbiddenActor(
            `Actor '${isolatedActorId}' is not authorized to read log resource '${target}'.`,
        );
    }

    return rejectForbiddenActor(
        `Actor '${isolatedActorId}' is not authorized to read internal resource '${target}'.`,
    );
};

export const handleEntryRoute = async (
    seam: ApplicationPort,
    res: ServerResponse,
    workspaceId: number,
    sessionId: number,
    url: URL,
    method: "GET" | "HEAD" = "GET",
    isolation?: {
        readonly isolatedActorId: string;
        readonly capabilities: PrincipalCapabilities;
        readonly wsTarget: WorkspaceScopeTarget;
        readonly resourceOrigin?: string;
    },
    req?: IncomingMessage,
): Promise<void> => {
    for (const key of url.searchParams.keys()) {
        if (
            key !== "target" &&
            key !== "channel" &&
            key !== "offset" &&
            key !== "download" &&
            key !== "assume_scope"
        ) {
            writeHttpProblem(
                res,
                httpProblem("entry-query-invalid", 400, `Unsupported query parameter '${key}'.`, {
                    stage: "validation",
                    retryable: false,
                }),
            );
            return;
        }
    }
    const target = url.searchParams.get("target");
    if (!target || target.trim().length === 0) {
        writeHttpProblem(
            res,
            httpProblem("entry-target-required", 400, "Query parameter 'target' is required.", {
                stage: "validation",
                retryable: false,
            }),
        );
        return;
    }
    const channelParam = url.searchParams.get("channel");
    if (channelParam !== null && channelParam.trim().length === 0) {
        writeHttpProblem(
            res,
            httpProblem("entry-query-invalid", 400, "Query parameter 'channel' must not be empty.", {
                stage: "validation",
                retryable: false,
            }),
        );
        return;
    }
    const offsetParam = url.searchParams.get("offset");
    if (offsetParam !== null && !/^\d+$/.test(offsetParam)) {
        writeHttpProblem(
            res,
            httpProblem("entry-query-invalid", 400, "Query parameter 'offset' must be a non-negative integer.", {
                stage: "validation",
                retryable: false,
            }),
        );
        return;
    }
    const offset = offsetParam !== null ? Number(offsetParam) : undefined;
    const forceDownload = url.searchParams.get("download") === "1";
    if (isolation !== undefined) {
        const permitted = await assertIsolatedEntryAccess({
            seam,
            res,
            resourceOrigin: isolation.resourceOrigin,
            workspaceId,
            wsTarget: isolation.wsTarget,
            sessionId,
            target,
            channelParam,
            isolatedActorId: isolation.isolatedActorId,
            capabilities: isolation.capabilities,
        });
        if (!permitted) {
            return;
        }
    }
    const readResult =
        channelParam === null && offset === undefined
            ? await seam.readEntryChannel({ workspaceId, sessionId, target })
            : await seam.readEntry({
                  workspaceId,
                  sessionId,
                  target,
                  ...(channelParam !== null ? { channel: channelParam } : {}),
                  ...(offset !== undefined ? { offset } : {}),
              });
    if (readResult.entry === null) {
        writeHttpProblem(res, readResult.problem);
        return;
    }
    const entryChannel =
        channelParam !== null
            ? readResult.entry.channels[channelParam]
            : Object.values(readResult.entry.channels)[0];
    const content = entryChannel?.content ?? "";
    const rawMimetype = entryChannel?.mimetype ?? "text/plain";
    const essence = (rawMimetype.split(";", 1)[0] ?? "").trim().toLowerCase();
    const isBinary = MimetypeClassifier.isBinary(essence);
    const bodyBytes = isBinary ? Buffer.from(content, "base64") : Buffer.from(content, "utf8");
    const revision = createHash("sha256").update(bodyBytes).digest("hex");
    const etag = `"${revision}"`;
    const activeContent = isActiveContentMime(essence);
    const dispositionHeaders: Record<string, string> = activeContent
        ? {
              "content-disposition": attachmentDisposition(entryDownloadFilename(readResult.entry.target)),
              "content-security-policy": "sandbox",
          }
        : forceDownload
          ? {
                "content-disposition": attachmentDisposition(entryDownloadFilename(readResult.entry.target)),
            }
          : {};

    if (matchesIfNoneMatch(req?.headers["if-none-match"], revision)) {
        res.writeHead(304, {
            "cache-control": "no-store",
            "x-content-type-options": "nosniff",
            "x-plurnk-revision": revision,
            etag,
            ...dispositionHeaders,
        });
        res.end();
        return;
    }

    const contentType = isBinary
        ? essence || "application/octet-stream"
        : rawMimetype.toLowerCase().includes("charset=")
          ? rawMimetype
          : `${rawMimetype}; charset=utf-8`;
    res.writeHead(200, {
        "content-type": contentType,
        "content-length": String(bodyBytes.byteLength),
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
        "x-plurnk-revision": revision,
        etag,
        ...dispositionHeaders,
    });
    if (method === "HEAD") {
        res.end();
        return;
    }
    res.end(bodyBytes);
};

// {§workspace-files} Active-content MIME types forced to download + sandbox CSP so uploaded files never execute on the Plurnk origin.
const ACTIVE_CONTENT_MIMES = new Set([
    "text/html",
    "application/xhtml+xml",
    "image/svg+xml",
    "text/xml",
    "application/xml",
    "text/javascript",
    "application/javascript",
    "application/ecmascript",
    "application/x-javascript",
]);

const isActiveContentMime = (essence: string): boolean =>
    ACTIVE_CONTENT_MIMES.has(essence) || essence.endsWith("+xml");

const attachmentDisposition = (filePath: string): string => {
    const name = basename(filePath) || "download";
    const ascii = name.replace(/["\\\r\n]/gu, "_").replace(/[^\x20-\x7e]/gu, "_");
    const encoded = encodeURIComponent(name).replace(/[!'()*]/gu, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
    return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
};

const entryDownloadFilename = (target: string): string => {
    const stripped = target.split(/[?#]/u, 1)[0] ?? "";
    const withoutScheme = stripped.replace(/^[a-z][a-z0-9+.-]*:\/*/iu, "");
    const tail = basename(withoutScheme);
    if (tail.length === 0) return "entry";
    try {
        const decoded = decodeURIComponent(tail).trim();
        return decoded.length > 0 ? decoded : "entry";
    } catch {
        return tail;
    }
};

const matchesIfNoneMatch = (
    rawHeader: string | readonly string[] | undefined,
    revision: string,
): boolean => {
    const combined = Array.isArray(rawHeader)
        ? rawHeader.join(",")
        : typeof rawHeader === "string"
          ? rawHeader
          : "";
    const trimmed = combined.trim();
    if (trimmed.length === 0) return false;
    if (trimmed === "*") return true;
    const expected = revision.toLowerCase();
    for (const token of trimmed.split(",")) {
        const part = token.trim();
        if (part === "*") return true;
        const stripped = part.startsWith("W/") ? part.slice(2).trim() : part;
        const match = /^"([^"]+)"$/u.exec(stripped);
        if (match !== null && (match[1] ?? "").toLowerCase() === expected) {
            return true;
        }
    }
    return false;
};

const parseIfMatchHash = (raw: string): string | null => {
    const trimmed = raw.trim();
    if (trimmed.length === 0 || trimmed === "*") return null;
    const stripped = trimmed.startsWith("W/") ? trimmed.slice(2).trim() : trimmed;
    const match = /^"([^"]+)"$/u.exec(stripped);
    return match !== null && match[1].length > 0 ? match[1] : null;
};

export const handleWorkspaceFileDownloadRoute = async (
    seam: ApplicationPort,
    req: IncomingMessage,
    res: ServerResponse,
    workspaceId: number,
    url: URL,
    method: "GET" | "HEAD" = "GET",
): Promise<void> => {
    if (typeof seam.openWorkspaceFileDownload !== "function") {
        writeHttpProblem(res, httpProblem("route-not-found", 404, "Workspace file download is not supported by this daemon."));
        return;
    }
    for (const key of url.searchParams.keys()) {
        if (key !== "path" && key !== "download" && key !== "assume_scope") {
            writeHttpProblem(
                res,
                httpProblem("files-query-invalid", 400, `Unsupported query parameter '${key}'.`, {
                    stage: "validation",
                    retryable: false,
                }),
            );
            return;
        }
    }
    const filePath = url.searchParams.get("path");
    if (!filePath || filePath.trim().length === 0) {
        writeHttpProblem(
            res,
            httpProblem("files-path-required", 400, "Query parameter 'path' is required.", {
                stage: "validation",
                retryable: false,
            }),
        );
        return;
    }
    const forceDownload = url.searchParams.get("download") === "1";

    let download;
    try {
        download = await seam.openWorkspaceFileDownload({ workspaceId, path: filePath });
    } catch (cause) {
        const problem = Problems.fromError(cause);
        if (problem === null) {
            console.error("ACP workspace file download failed unexpectedly:", cause);
        }
        writeHttpProblem(res, problem ?? httpProblem("request-failed", 500, "Internal server error."));
        return;
    }

    const essence = (download.mimetype.split(";", 1)[0] ?? "").trim().toLowerCase() || "application/octet-stream";
    const binary = MimetypeClassifier.isBinary(essence);
    const contentType = binary
        ? essence
        : download.mimetype.toLowerCase().includes("charset=")
            ? download.mimetype
            : `${download.mimetype}; charset=utf-8`;
    const sandboxed = forceDownload || isActiveContentMime(essence);

    const headers: Record<string, string> = {
        "content-type": contentType,
        "content-length": String(download.sizeBytes),
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
        "x-plurnk-revision": download.revision.fingerprint,
        ...(download.revision.hash !== null ? { etag: `"${download.revision.hash}"` } : {}),
        ...(sandboxed
            ? {
                "content-disposition": attachmentDisposition(download.path),
                "content-security-policy": "sandbox",
            }
            : {}),
    };

    res.writeHead(200, headers);
    if (method === "HEAD") {
        res.end();
        return;
    }

    const stream = download.openStream();
    const onClose = (): void => {
        if (!stream.destroyed) stream.destroy();
    };
    req.once("close", onClose);
    try {
        await pipeline(stream, res);
    } catch {
        if (!res.writableEnded && !res.destroyed) res.destroy();
    } finally {
        req.off("close", onClose);
    }
};

export const handleWorkspaceFileUploadRoute = async (
    seam: ApplicationPort,
    req: IncomingMessage,
    res: ServerResponse,
    workspaceId: number,
    url: URL,
    actor?: string,
    isFullWorkspaceAuthority?: boolean,
    resourceOrigin?: string,
): Promise<void> => {
    if (typeof seam.uploadWorkspaceFile !== "function") {
        writeHttpProblem(res, httpProblem("route-not-found", 404, "Workspace file upload is not supported by this daemon."));
        return;
    }
    for (const key of url.searchParams.keys()) {
        if (key !== "path") {
            writeHttpProblem(
                res,
                httpProblem("files-query-invalid", 400, `Unsupported query parameter '${key}'.`, {
                    stage: "validation",
                    retryable: false,
                }),
            );
            return;
        }
    }
    const filePath = url.searchParams.get("path");
    if (!filePath || filePath.trim().length === 0) {
        writeHttpProblem(
            res,
            httpProblem("files-path-required", 400, "Query parameter 'path' is required.", {
                stage: "validation",
                retryable: false,
            }),
        );
        return;
    }

    const ifNoneMatch = typeof req.headers["if-none-match"] === "string" ? req.headers["if-none-match"].trim() : "";
    const createOnly = ifNoneMatch === "*";
    if (ifNoneMatch.length > 0 && !createOnly) {
        writeHttpProblem(
            res,
            httpProblem("files-header-invalid", 400, "If-None-Match only supports '*'.", {
                stage: "validation",
                retryable: false,
            }),
        );
        return;
    }

    const rawIfMatch = typeof req.headers["if-match"] === "string" ? req.headers["if-match"].trim() : "";
    let expectedHash: string | undefined;
    if (rawIfMatch.length > 0) {
        const parsed = parseIfMatchHash(rawIfMatch);
        if (parsed === null) {
            writeHttpProblem(
                res,
                httpProblem("files-header-invalid", 400, "If-Match must carry a quoted entity tag.", {
                    stage: "validation",
                    retryable: false,
                }),
            );
            return;
        }
        expectedHash = parsed;
    }

    const ac = new AbortController();
    const onAborted = (): void => {
        ac.abort();
    };
    req.once("aborted", onAborted);
    try {
        const result = await seam.uploadWorkspaceFile({
            workspaceId,
            path: filePath,
            stream: req,
            ...(expectedHash === undefined ? {} : { expectedHash }),
            ...(createOnly ? { createOnly: true } : {}),
            ...(actor !== undefined && actor.length > 0 ? { actor } : {}),
            ...(isFullWorkspaceAuthority === undefined ? {} : { isFullWorkspaceAuthority }),
            signal: ac.signal,
        });
        const body = Buffer.from(JSON.stringify(result), "utf8");
        res.writeHead(result.created ? 201 : 200, {
            "content-type": "application/json",
            "content-length": String(body.byteLength),
            "cache-control": "no-store",
            "x-content-type-options": "nosniff",
            "x-plurnk-revision": result.revision.fingerprint,
            ...(result.revision.hash !== null ? { etag: `"${result.revision.hash}"` } : {}),
        });
        res.end(body);
    } catch (cause) {
        if (res.writableEnded || res.destroyed) return;
        const problem = Problems.fromError(cause);
        if (problem === null) {
            console.error("ACP workspace file upload failed unexpectedly:", cause);
        }
        if (problem !== null && problem.status === 403 && problem.type.endsWith("/insufficient-scope")) {
            const reqScope = typeof problem.requiredScope === "string" ? problem.requiredScope : `acp:${workspaceId}`;
            const refusal = createInsufficientScopeRefusal({
                domain: "acp:http",
                codePrefix: "acp/http",
                resourceOrigin,
                requiredScopes: [reqScope],
                detail: problem.detail,
            });
            if (refusal.challenge.length > 0) {
                res.setHeader("www-authenticate", refusal.challenge);
            }
        }
        writeHttpProblem(res, problem ?? httpProblem("request-failed", 500, "Internal server error."));
    } finally {
        req.off("aborted", onAborted);
    }
};

export const handleMessagesRoute = async (
    seam: ApplicationPort,
    opts: ResolvedModuleOptions,
    origin: string,
    res: ServerResponse,
    workspaceId: number,
    sessionId: number,
    canonicalSessionName: string,
    url: URL,
    isolatedActorId?: string,
): Promise<void> => {
    const explicitSessionParam = url.searchParams.get("session");
    const acpSessionId =
        explicitSessionParam !== null && explicitSessionParam.trim().length > 0
            ? explicitSessionParam.trim()
            : `${workspaceId}#${canonicalSessionName}`;
    const projectionParam = url.searchParams.get("projection");
    if (projectionParam !== null && projectionParam !== "all" && projectionParam !== "messages") {
        writeHttpProblem(
            res,
            httpProblem(
                "messages-query-invalid",
                400,
                "Query parameter 'projection' must be 'all' or 'messages'.",
                { parameter: "projection", stage: "validation", retryable: false },
            ),
        );
        return;
    }
    const projection: ReplayProjectionMode | undefined =
        projectionParam === "messages" ? "messages" : projectionParam === "all" ? "all" : undefined;

    const afterCursorParam = url.searchParams.get("afterCursor");
    const parsedCursor = afterCursorParam !== null ? parseReplayCursorId(afterCursorParam) : null;
    if (afterCursorParam !== null && parsedCursor === null) {
        writeHttpProblem(
            res,
            httpProblem(
                "messages-query-invalid",
                400,
                "Query parameter 'afterCursor' must be '<before|after>:<L>/<T>/<S>'.",
                { parameter: "afterCursor", stage: "validation", retryable: false },
            ),
        );
        return;
    }

    const actorParam = url.searchParams.get("actor");
    if (actorParam !== null && actorParam.trim().length === 0) {
        writeHttpProblem(
            res,
            httpProblem("messages-query-invalid", 400, "Query parameter 'actor' must not be empty.", {
                parameter: "actor",
                stage: "validation",
                retryable: false,
            }),
        );
        return;
    }
    const rawActorFilter = actorParam !== null ? actorParam.trim() : undefined;
    if (
        isolatedActorId !== undefined &&
        rawActorFilter !== undefined &&
        normalizeActorTarget(rawActorFilter) !== isolatedActorId
    ) {
        writeHttpProblem(
            res,
            httpProblem(
                "actor-not-authorized",
                403,
                `Actor '${isolatedActorId}' is not authorized to read messages for '${rawActorFilter}'.`,
                {
                    actor: isolatedActorId,
                    requestedActor: rawActorFilter,
                    stage: "authorization",
                    retryable: false,
                },
            ),
        );
        return;
    }
    const actorFilter = isolatedActorId ?? rawActorFilter;
    const effectiveProjection: ReplayProjectionMode | undefined =
        isolatedActorId !== undefined ? "messages" : projection;

    const parseStrictPositiveQueryInt = (
        paramName: "before" | "after" | "loop" | "limit",
        max?: number,
    ): { readonly ok: true; readonly value: number | undefined } | { readonly ok: false } => {
        const values = url.searchParams.getAll(paramName);
        if (values.length === 0) {
            return { ok: true, value: undefined };
        }
        if (values.length > 1) {
            writeHttpProblem(
                res,
                httpProblem(
                    "messages-query-invalid",
                    400,
                    `Query parameter '${paramName}' must not be repeated.`,
                    { parameter: paramName, stage: "validation", retryable: false },
                ),
            );
            return { ok: false };
        }
        const raw = values[0] ?? "";
        const num = /^[1-9]\d*$/u.test(raw) ? Number(raw) : NaN;
        if (!Number.isSafeInteger(num) || num < 1 || (max !== undefined && num > max)) {
            const detail =
                max !== undefined
                    ? `Query parameter '${paramName}' must be an integer between 1 and ${max}.`
                    : `Query parameter '${paramName}' must be a positive safe integer.`;
            writeHttpProblem(
                res,
                httpProblem("messages-query-invalid", 400, detail, {
                    parameter: paramName,
                    stage: "validation",
                    retryable: false,
                }),
            );
            return { ok: false };
        }
        return { ok: true, value: num };
    };

    const limitParsed = parseStrictPositiveQueryInt("limit", 1000);
    if (!limitParsed.ok) return;
    const beforeParsed = parseStrictPositiveQueryInt("before");
    if (!beforeParsed.ok) return;
    const afterParsed = parseStrictPositiveQueryInt("after");
    if (!afterParsed.ok) return;
    const loopParsed = parseStrictPositiveQueryInt("loop");
    if (!loopParsed.ok) return;

    const explicitLimit = limitParsed.value;
    const targetLoop = loopParsed.value;
    const beforeLoop = beforeParsed.value;
    const afterLoop = afterParsed.value;

    if (beforeLoop !== undefined && afterLoop !== undefined) {
        writeHttpProblem(
            res,
            httpProblem(
                "messages-query-invalid",
                400,
                "Query parameters 'before' and 'after' cannot be combined.",
                { parameter: "after", stage: "validation", retryable: false },
            ),
        );
        return;
    }
    if (
        targetLoop !== undefined &&
        (beforeLoop !== undefined || afterLoop !== undefined || parsedCursor !== null)
    ) {
        writeHttpProblem(
            res,
            httpProblem(
                "messages-query-invalid",
                400,
                "Query parameter 'loop' cannot be combined with 'before', 'after', or 'afterCursor'.",
                { parameter: "loop", stage: "validation", retryable: false },
            ),
        );
        return;
    }
    if ((beforeLoop !== undefined || afterLoop !== undefined) && parsedCursor !== null) {
        writeHttpProblem(
            res,
            httpProblem(
                "messages-query-invalid",
                400,
                "Query parameter 'afterCursor' cannot be combined with 'before' or 'after'.",
                { parameter: "afterCursor", stage: "validation", retryable: false },
            ),
        );
        return;
    }

    const effectiveLoops = explicitLimit ?? opts.historyLoops;

    const reasoningMode = url.searchParams.get("reasoning") === "link" ? "link" : undefined;
    const bodiesMode = url.searchParams.get("bodies") === "link" ? "link" : undefined;

    const [allEntries, olderProbe, newerProbe, inbox, streams] = await Promise.all([
        targetLoop !== undefined
            ? readAllLogEntries(seam, { workspaceId, sessionId, loopSeq: targetLoop })
            : parsedCursor !== null
              ? readAllLogEntries(seam, {
                    workspaceId,
                    sessionId,
                    afterLoopSeq: parsedCursor.loopSeq - 1,
                    ...(beforeLoop !== undefined ? { beforeLoopSeq: beforeLoop } : {}),
                })
              : actorFilter !== undefined
                ? readActorLogEntries(seam, {
                      workspaceId,
                      sessionId,
                      actor: actorFilter,
                      ...(beforeLoop !== undefined ? { beforeLoopSeq: beforeLoop } : {}),
                      ...(afterLoop !== undefined ? { afterLoopSeq: afterLoop } : {}),
                      targetLoops: effectiveLoops + 1,
                  })
                : beforeLoop !== undefined
                  ? readAllLogEntries(seam, {
                        workspaceId,
                        sessionId,
                        beforeLoopSeq: beforeLoop,
                        lastLoops: effectiveLoops + 1,
                    })
                  : afterLoop !== undefined
                    ? readAllLogEntries(seam, {
                          workspaceId,
                          sessionId,
                          afterLoopSeq: afterLoop,
                          lastLoops: effectiveLoops + 1,
                      })
                    : readAllLogEntries(seam, {
                          workspaceId,
                          sessionId,
                          lastLoops: effectiveLoops + 1,
                      }),
        actorFilter === undefined && (targetLoop !== undefined || afterLoop !== undefined)
            ? seam.readLog({
                  workspaceId,
                  sessionId,
                  beforeLoopSeq: targetLoop ?? (afterLoop! + 1),
                  lastLoops: 1,
                  limit: 1,
              })
            : actorFilter !== undefined && afterLoop !== undefined
              ? readActorLogEntries(seam, {
                    workspaceId,
                    sessionId,
                    actor: actorFilter,
                    beforeLoopSeq: afterLoop + 1,
                    targetLoops: 1,
                })
              : Promise.resolve([]),
        actorFilter === undefined && (targetLoop !== undefined || beforeLoop !== undefined)
            ? seam.readLog({
                  workspaceId,
                  sessionId,
                  afterLoopSeq: targetLoop ?? Math.max(0, beforeLoop! - 1),
                  lastLoops: 1,
                  limit: 1,
              })
            : actorFilter !== undefined && beforeLoop !== undefined
              ? readActorLogEntries(seam, {
                    workspaceId,
                    sessionId,
                    actor: actorFilter,
                    afterLoopSeq: Math.max(0, beforeLoop - 1),
                    targetLoops: 1,
                })
              : Promise.resolve([]),
        seam.readInbox({ workspaceId, sessionId }),
        seam.readStreams({ workspaceId, sessionId }),
    ]);

    const translator = new SessionTranslator({
        acpSessionId,
        workspaceId,
        sessionId,
        sessionName: canonicalSessionName,
        origin,
        supportsRewind: true,
        ...(reasoningMode !== undefined ? { reasoningMode } : {}),
        ...(bodiesMode !== undefined ? { bodiesMode } : {}),
        ...(targetLoop === undefined && parsedCursor === null ? { historyPageChars: opts.historyPageChars } : {}),
    });
    const replayed = SessionTranslator.replay(translator, allEntries, inbox, {
        ...(parsedCursor === null || explicitLimit !== undefined ? { historyLoops: effectiveLoops } : {}),
        ...(targetLoop === undefined && parsedCursor === null ? { historyPageChars: opts.historyPageChars } : {}),
        openStreamTargets: new Set(streams.map((s) => s.target)),
        ...(olderProbe.length > 0 ? { hasOlderHint: true } : {}),
        ...(newerProbe.length > 0 ? { hasNewerHint: true } : {}),
        ...(targetLoop !== undefined ? { exactLoopSeq: targetLoop } : {}),
        ...(beforeLoop !== undefined ? { beforeLoopSeq: beforeLoop } : {}),
        ...(afterLoop !== undefined ? { afterLoopSeq: afterLoop } : {}),
        ...(parsedCursor !== null ? { fromCursor: parsedCursor } : {}),
        ...(effectiveProjection !== undefined ? { projection: effectiveProjection } : {}),
        ...(actorFilter !== undefined ? { actor: actorFilter } : {}),
        ...(isolatedActorId !== undefined ? { strictActorId: true } : {}),
        ...(explicitLimit !== undefined ? { limitParam: explicitLimit } : {}),
    });
    res.writeHead(200, {
        "content-type": "application/json",
        "cache-control": "no-store",
    });
    res.end(
        JSON.stringify({
            session: acpSessionId,
            updates: replayed.map((r) => r.update),
            history: replayed.history,
        }),
    );
};

export const handleWorkspaceEntriesDownloadRoute = async (args: {
    readonly seam: ApplicationPort;
    readonly req: IncomingMessage;
    readonly res: ServerResponse;
    readonly workspaceId: number;
    readonly sessionId?: number;
    readonly target: string;
    readonly channelParam: string | null;
    readonly forceDownload: boolean;
    readonly method: "GET" | "HEAD";
}): Promise<void> => {
    const { seam, req, res, workspaceId, sessionId, target, channelParam, forceDownload, method } = args;
    if (typeof seam.openWorkspaceEntryDownload !== "function") {
        writeHttpProblem(
            res,
            httpProblem("route-not-found", 404, "Workspace entry download is not supported by this daemon."),
        );
        return;
    }

    let download;
    try {
        await seam.activateWorkspace?.({ workspaceId });
        download = await seam.openWorkspaceEntryDownload({
            workspaceId,
            ...(sessionId !== undefined ? { sessionId } : {}),
            target,
            ...(channelParam !== null ? { channel: channelParam } : {}),
        });
    } catch (cause) {
        const problem = Problems.fromError(cause);
        if (problem === null) {
            console.error("ACP workspace entry download failed unexpectedly:", cause);
        }
        writeHttpProblem(res, problem ?? httpProblem("request-failed", 500, "Internal server error."));
        return;
    }

    const essence = (download.mimetype.split(";", 1)[0] ?? "").trim().toLowerCase() || "application/octet-stream";
    const activeContent = isActiveContentMime(essence);
    const etag = `"${download.revision}"`;
    const dispositionHeaders: Record<string, string> = activeContent
        ? {
              "content-disposition": attachmentDisposition(entryDownloadFilename(download.target)),
              "content-security-policy": "sandbox",
          }
        : forceDownload
          ? {
                "content-disposition": attachmentDisposition(entryDownloadFilename(download.target)),
            }
          : {};

    if (matchesIfNoneMatch(req.headers["if-none-match"], download.revision)) {
        res.writeHead(304, {
            "cache-control": "no-store",
            "x-content-type-options": "nosniff",
            "x-plurnk-revision": download.revision,
            etag,
            ...dispositionHeaders,
        });
        res.end();
        return;
    }

    const contentType = download.binary
        ? essence
        : download.mimetype.toLowerCase().includes("charset=")
          ? download.mimetype
          : `${download.mimetype}; charset=utf-8`;

    res.writeHead(200, {
        "content-type": contentType,
        "content-length": String(download.sizeBytes),
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
        "x-plurnk-revision": download.revision,
        etag,
        ...dispositionHeaders,
    });
    if (method === "HEAD") {
        res.end();
        return;
    }

    const stream = download.openStream();
    const onClose = (): void => {
        if (!stream.destroyed) stream.destroy();
    };
    req.once("close", onClose);
    try {
        await pipeline(stream, res);
    } catch {
        if (!res.writableEnded && !res.destroyed) res.destroy();
    } finally {
        req.off("close", onClose);
    }
};

export const handleWorkspaceEntriesMutationRoute = async (args: {
    readonly seam: ApplicationPort;
    readonly req: IncomingMessage;
    readonly res: ServerResponse;
    readonly workspaceId: number;
    readonly sessionId?: number;
    readonly target: string;
    readonly channelParam: string | null;
    readonly method: "PUT" | "DELETE";
    readonly actor?: string;
}): Promise<void> => {
    const { seam, req, res, workspaceId, sessionId, target, channelParam, method, actor } = args;
    const rawIfNoneMatch =
        typeof req.headers["if-none-match"] === "string" ? req.headers["if-none-match"].trim() : "";
    const createOnly = method === "PUT" && rawIfNoneMatch === "*";
    if (rawIfNoneMatch.length > 0 && !createOnly) {
        writeHttpProblem(
            res,
            httpProblem(
                "entries-header-invalid",
                400,
                method === "PUT"
                    ? "If-None-Match only supports '*' on PUT /entries."
                    : "If-None-Match is not supported on DELETE /entries.",
                { stage: "validation", retryable: false },
            ),
        );
        return;
    }

    const rawIfMatch = typeof req.headers["if-match"] === "string" ? req.headers["if-match"].trim() : "";
    let expectedRevision: string | undefined;
    if (rawIfMatch.length > 0) {
        const parsed = parseIfMatchHash(rawIfMatch);
        if (parsed === null) {
            writeHttpProblem(
                res,
                httpProblem("entries-header-invalid", 400, "If-Match must carry a quoted entity tag.", {
                    stage: "validation",
                    retryable: false,
                }),
            );
            return;
        }
        expectedRevision = parsed;
    }

    if (method === "PUT") {
        if (typeof seam.writeEntry !== "function") {
            writeHttpProblem(
                res,
                httpProblem("route-not-found", 404, "Workspace entry write is not supported by this daemon."),
            );
            return;
        }
        const hashIdx = target.indexOf("#");
        if (hashIdx >= 0 && channelParam !== null && target.slice(hashIdx + 1) !== channelParam) {
            writeHttpProblem(
                res,
                httpProblem(
                    "entries-query-invalid",
                    400,
                    "Query parameter 'channel' conflicts with the fragment in 'target'.",
                    { stage: "validation", retryable: false },
                ),
            );
            return;
        }
        const writeTarget = hashIdx < 0 && channelParam !== null ? `${target}#${channelParam}` : target;
        const rawContentType =
            typeof req.headers["content-type"] === "string" ? req.headers["content-type"].trim() : "";
        const contentTypeEssence =
            rawContentType.length > 0 ? (rawContentType.split(";", 1)[0]?.trim().toLowerCase() ?? "") : "";

        try {
            const bodyBytes = await readIncomingMessageBody(req);
            await seam.activateWorkspace?.({ workspaceId });
            const result = await seam.writeEntry({
                workspaceId,
                ...(sessionId !== undefined ? { sessionId } : {}),
                ...(actor !== undefined && actor.length > 0 ? { actor } : {}),
                target: writeTarget,
                bytes: bodyBytes,
                ...(contentTypeEssence.length > 0 ? { mimetype: contentTypeEssence } : {}),
                ...(expectedRevision !== undefined ? { expectedRevision } : {}),
                ...(createOnly ? { createOnly: true } : {}),
            });
            const body = Buffer.from(JSON.stringify(result), "utf8");
            res.writeHead(200, {
                "content-type": "application/json",
                "content-length": String(body.byteLength),
                "cache-control": "no-store",
                "x-content-type-options": "nosniff",
                ...(typeof result.revision === "string"
                    ? {
                          "x-plurnk-revision": result.revision,
                          etag: `"${result.revision}"`,
                      }
                    : {}),
            });
            res.end(body);
        } catch (cause) {
            if (res.writableEnded || res.destroyed) return;
            const problem = Problems.fromError(cause);
            if (problem === null) {
                console.error("ACP workspace entry PUT failed unexpectedly:", cause);
            }
            writeHttpProblem(res, problem ?? httpProblem("request-failed", 500, "Internal server error."));
        }
        return;
    }

    if (typeof seam.deleteEntry !== "function") {
        writeHttpProblem(
            res,
            httpProblem("route-not-found", 404, "Workspace entry delete is not supported by this daemon."),
        );
        return;
    }
    try {
        await seam.activateWorkspace?.({ workspaceId });
        const result = await seam.deleteEntry({
            workspaceId,
            ...(sessionId !== undefined ? { sessionId } : {}),
            ...(actor !== undefined && actor.length > 0 ? { actor } : {}),
            target,
            ...(channelParam !== null ? { channel: channelParam } : {}),
            ...(expectedRevision !== undefined ? { expectedRevision } : {}),
        });
        const body = Buffer.from(JSON.stringify(result), "utf8");
        res.writeHead(200, {
            "content-type": "application/json",
            "content-length": String(body.byteLength),
            "cache-control": "no-store",
            "x-content-type-options": "nosniff",
            ...(typeof result.previousRevision === "string"
                ? { "x-plurnk-revision": result.previousRevision }
                : {}),
        });
        res.end(body);
    } catch (cause) {
        if (res.writableEnded || res.destroyed) return;
        const problem = Problems.fromError(cause);
        if (problem === null) {
            console.error("ACP workspace entry DELETE failed unexpectedly:", cause);
        }
        writeHttpProblem(res, problem ?? httpProblem("request-failed", 500, "Internal server error."));
    }
};
