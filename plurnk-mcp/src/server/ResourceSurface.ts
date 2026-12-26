// {§mcp-http-server} — MCP resource projections (`plurnk:///*`, `log:///`, `workspace:///`) and subscriptions.

import type { Readable } from "node:stream";
import {
    ProtocolError,
    ProtocolErrorCode,
    ResourceNotFoundError,
    ResourceTemplate,
    type McpServer,
    type RegisteredTool,
    type WebStandardStreamableHTTPServerTransport,
} from "@modelcontextprotocol/server";
import {
    Problems,
    isRecord,
    isSessionCapabilitySubset,
    sessionAllowsEntries,
    sessionAllowsFiles,
    type ClientEntryChannel,
    type EntryReadResult,
    type SessionCapabilityScope,
} from "@plurnk/plurnk-contracts";
import type { ApplicationPort } from "@plurnk/plurnk-contracts/port";
import { MimetypeClassifier } from "@plurnk/plurnk-schemes";
import {
    logCoordinateOf,
    type McpCallerClaims,
    type McpRouteTarget,
} from "./EventBus.ts";

export interface LegacyMcpSession {
    sessionId: string | null;
    readonly subject: string | null;
    readonly claims: McpCallerClaims;
    target: McpRouteTarget;
    readonly server: McpServer;
    readonly transport: WebStandardStreamableHTTPServerTransport;
    readonly subscribedUris: Set<string>;
    readonly registeredTools: Map<string, RegisteredTool>;
    toolsDirty: boolean;
    unsubscribeBus: (() => void) | null;
    closed: boolean;
    close: () => Promise<void>;
}

const decodeUtf8Lossless = (bytes: Uint8Array): string | undefined => {
    try {
        return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    } catch {
        return undefined;
    }
};

const readStreamBytes = async (stream: Readable): Promise<Uint8Array> => {
    const chunks: Buffer[] = [];
    for await (const chunk of stream) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    return new Uint8Array(Buffer.concat(chunks));
};

const isSubscribableMcpResourceUri = (uri: string, target: McpRouteTarget): boolean => {
    if (target.isPinnedSession && (uri === "plurnk:///status.json" || uri === "plurnk:///recent.json")) {
        return true;
    }
    if (target.isPinnedSession && /^log:\/\/\/\d+\/\d+\/\d+\/[^/]+$/u.test(uri)) {
        return true;
    }
    if (target.hasEntriesReadAccess && uri.startsWith("workspace:///") && uri.length > "workspace:///".length) {
        return true;
    }
    if (uri.startsWith("skill://") && uri.length > "skill://".length) {
        return true;
    }
    if (
        target.hasSessionAccess &&
        /^plurnk:\/\/\/messages\/[^/]+\/\d+\/\d+\/\d+\/.+$/u.test(uri)
    ) {
        return true;
    }
    return false;
};

const resourceReadError = (uri: string, status: number, detail: string): ProtocolError => {
    if (status === 404) {
        return new ResourceNotFoundError(uri, detail);
    }
    if (status >= 500) {
        return new ProtocolError(ProtocolErrorCode.InternalError, detail, { uri, status });
    }
    return new ProtocolError(ProtocolErrorCode.InvalidParams, detail, { uri, status });
};

const requireEntryChannel = (uri: string, read: EntryReadResult, missingMessage?: string): ClientEntryChannel => {
    if (read.entry === null) {
        throw resourceReadError(uri, read.status, read.problem.detail);
    }
    const channel = read.entry.channels.body ?? Object.values(read.entry.channels)[0];
    if (channel === undefined) {
        throw new ResourceNotFoundError(uri, missingMessage);
    }
    return channel;
};

export const registerMcpResources = (args: {
    readonly server: McpServer;
    readonly seam: ApplicationPort;
    readonly getTarget: () => McpRouteTarget;
    readonly era: "modern" | "legacy";
    readonly legacySession?: LegacyMcpSession;
    readonly capabilityScope?: SessionCapabilityScope;
}): void => {
    const { server, seam, getTarget, era, legacySession } = args;
    const initialTarget = getTarget();

    const effectiveScopeOf = (target: McpRouteTarget): SessionCapabilityScope =>
        args.capabilityScope ?? legacySession?.claims.capabilityScope ?? target.capabilityScope;

    // Enforce capability-scope 403 refusals on `resources/read` even when templates are omitted from `resources/templates/list`.
    server.server.use("resources/read", async (request, ctx, next) => {
        const target = getTarget();
        const capabilityScope = effectiveScopeOf(target);
        const rawUri = isRecord(request.params) && typeof request.params.uri === "string"
            ? request.params.uri
            : "";
        if (
            rawUri.startsWith("workspace:///") &&
            (!target.hasEntriesReadAccess || !sessionAllowsEntries(capabilityScope, "read"))
        ) {
            throw new ProtocolError(
                ProtocolErrorCode.InvalidParams,
                "Session capability scope does not grant 'entries:read' or 'files:read'.",
                { uri: rawUri, status: 403 },
            );
        }
        if (rawUri.startsWith("plurnk:///messages/") && !target.hasSessionAccess) {
            throw new ProtocolError(
                ProtocolErrorCode.InvalidParams,
                "Session capability scope does not grant 'session' access.",
                { uri: rawUri, status: 403 },
            );
        }
        return next(request, ctx);
    });

    if (era === "legacy") {
        server.server.setRequestHandler("resources/subscribe", async (request) => {
            const target = getTarget();
            const uri = request.params.uri;
            let parsedUri: URL;
            try {
                parsedUri = new URL(uri);
            } catch {
                throw new ProtocolError(ProtocolErrorCode.InvalidParams, `Resource URI ${uri} is invalid`, {
                    uri,
                    reason: "invalid_uri",
                });
            }
            if (
                !isSubscribableMcpResourceUri(parsedUri.href, target) &&
                !isSubscribableMcpResourceUri(uri, target)
            ) {
                throw new ResourceNotFoundError(uri);
            }
            legacySession?.subscribedUris.add(parsedUri.href);
            legacySession?.subscribedUris.add(uri);
            return {};
        });
        server.server.setRequestHandler("resources/unsubscribe", async (request) => {
            const uri = request.params.uri;
            let parsedUri: URL;
            try {
                parsedUri = new URL(uri);
            } catch {
                throw new ProtocolError(ProtocolErrorCode.InvalidParams, `Resource URI ${uri} is invalid`, {
                    uri,
                    reason: "invalid_uri",
                });
            }
            legacySession?.subscribedUris.delete(parsedUri.href);
            legacySession?.subscribedUris.delete(uri);
            return {};
        });
    }

    if (initialTarget.isPinnedSession) {
        const registerPinnedEntryResource = (
            name: string,
            uriSpec: string,
            title: string,
            description: string,
            mimeType: string,
        ): void => {
            server.registerResource(
                name,
                uriSpec,
                { title, description, mimeType },
                async (uri) => {
                    const target = getTarget();
                    if (target.workspaceId === null || target.sessionId === null) {
                        throw new ResourceNotFoundError(
                            uri.href,
                            `Pinned session '${target.pinnedSessionName ?? "session"}' has not been created yet.`,
                        );
                    }
                    const read = await seam.readEntry({
                        workspaceId: target.workspaceId,
                        sessionId: target.sessionId,
                        target: uriSpec,
                    });
                    const channel = requireEntryChannel(uri.href, read);
                    return {
                        contents: [{ uri: uri.href, mimeType, text: channel.content }],
                    };
                },
            );
        };

        registerPinnedEntryResource(
            "plurnk-status",
            "plurnk:///status.json",
            "Plurnk Session Status",
            "Live workspace, session, loops, inbox, open streams, pending proposals, and pending interactions.",
            "application/json",
        );
        registerPinnedEntryResource(
            "plurnk-recent",
            "plurnk:///recent.json",
            "Plurnk Recent Log Entries",
            "Recent durable log entries (with canonical log:/// coordinates) for the pinned session.",
            "application/json",
        );

        server.registerResource(
            "log-entry",
            new ResourceTemplate("log:///{loopSeq}/{turnSeq}/{sequence}/{op}", { list: undefined }),
            {
                title: "Plurnk Durable Log Entry",
                description:
                    "Read a durable log entry by coordinate (`log:///<loopSeq>/<turnSeq>/<sequence>/<op>`) on the pinned session.",
                mimeType: "application/json",
            },
            async (uri, variables) => {
                const target = getTarget();
                if (target.workspaceId === null || target.sessionId === null) {
                    throw new ResourceNotFoundError(
                        uri.href,
                        `Pinned session '${target.pinnedSessionName ?? "session"}' has not been created yet.`,
                    );
                }
                const rawLoopSeq = Array.isArray(variables.loopSeq) ? variables.loopSeq[0] : variables.loopSeq;
                const rawTurnSeq = Array.isArray(variables.turnSeq) ? variables.turnSeq[0] : variables.turnSeq;
                const rawSequence = Array.isArray(variables.sequence) ? variables.sequence[0] : variables.sequence;
                const rawOp = Array.isArray(variables.op) ? variables.op[0] : variables.op;
                if (
                    typeof rawLoopSeq !== "string" ||
                    !/^\d+$/u.test(rawLoopSeq) ||
                    typeof rawTurnSeq !== "string" ||
                    !/^\d+$/u.test(rawTurnSeq) ||
                    typeof rawSequence !== "string" ||
                    !/^\d+$/u.test(rawSequence) ||
                    typeof rawOp !== "string" ||
                    rawOp.length === 0
                ) {
                    throw new ProtocolError(
                        ProtocolErrorCode.InvalidParams,
                        `Log coordinate '${uri.href}' must contain non-negative integer coordinates and an operation name.`,
                        { uri: uri.href, status: 400 },
                    );
                }
                const loopSeq = Number(rawLoopSeq);
                const turnSeq = Number(rawTurnSeq);
                const sequence = Number(rawSequence);
                if (
                    !Number.isSafeInteger(loopSeq) ||
                    !Number.isSafeInteger(turnSeq) ||
                    !Number.isSafeInteger(sequence)
                ) {
                    throw new ProtocolError(
                        ProtocolErrorCode.InvalidParams,
                        `Log coordinate '${uri.href}' exceeds safe integer range.`,
                        { uri: uri.href, status: 400 },
                    );
                }
                let rows: ReadonlyArray<Readonly<Record<string, unknown>>>;
                try {
                    rows = await seam.readLog({
                        workspaceId: target.workspaceId,
                        sessionId: target.sessionId,
                        loopSeq,
                        turnSeq,
                        sequence,
                        limit: 1,
                    });
                } catch (cause) {
                    const problem = Problems.fromError(cause);
                    if (problem !== null) {
                        throw resourceReadError(uri.href, problem.status, problem.detail);
                    }
                    throw cause;
                }
                const row = rows[0];
                if (
                    row === undefined ||
                    (typeof row.op === "string" && row.op.length > 0 && row.op.toLowerCase() !== rawOp.toLowerCase())
                ) {
                    throw new ResourceNotFoundError(uri.href, `Log entry not found at '${uri.href}'.`);
                }
                const payload = { ...row, coordinate: logCoordinateOf(row) ?? uri.href };
                return {
                    contents: [
                        {
                            uri: uri.href,
                            mimeType: "application/json",
                            text: JSON.stringify(payload, null, 2),
                        },
                    ],
                };
            },
        );
    }

    if (initialTarget.hasSessionAccess) {
        server.registerResource(
            "message-attachment",
            new ResourceTemplate("plurnk:///messages/{session}/{loopId}/{replyId}/{index}/{+name}", {
                list: undefined,
            }),
            {
                title: "Plurnk Reply Attachment",
                description:
                    "Read an attachment explicitly published on a session reply (`plurnk:///messages/<session>/<loopId>/<replyId>/<index>/<name>`).",
                mimeType: "application/octet-stream",
            },
            async (uri, variables) => {
                const target = getTarget();
                if (target.workspaceId === null) {
                    throw new ResourceNotFoundError(uri.href);
                }
                const capabilityScope = effectiveScopeOf(target);
                const rawSession = Array.isArray(variables.session) ? variables.session[0] : variables.session;
                const rawLoopId = Array.isArray(variables.loopId) ? variables.loopId[0] : variables.loopId;
                const rawReplyId = Array.isArray(variables.replyId) ? variables.replyId[0] : variables.replyId;
                const rawIndex = Array.isArray(variables.index) ? variables.index[0] : variables.index;

                if (
                    typeof rawSession !== "string" ||
                    rawSession.length === 0 ||
                    typeof rawLoopId !== "string" ||
                    !/^\d+$/u.test(rawLoopId) ||
                    typeof rawReplyId !== "string" ||
                    !/^\d+$/u.test(rawReplyId) ||
                    typeof rawIndex !== "string" ||
                    !/^\d+$/u.test(rawIndex)
                ) {
                    throw new ProtocolError(
                        ProtocolErrorCode.InvalidParams,
                        `Invalid message attachment URI '${uri.href}'.`,
                        { uri: uri.href, status: 400 },
                    );
                }
                let sessionName: string;
                try {
                    sessionName = decodeURIComponent(rawSession);
                } catch {
                    throw new ProtocolError(
                        ProtocolErrorCode.InvalidParams,
                        `Malformed session name in '${uri.href}'.`,
                        { uri: uri.href, status: 400 },
                    );
                }
                if (
                    target.isPinnedSession &&
                    target.pinnedSessionName !== undefined &&
                    sessionName !== target.pinnedSessionName
                ) {
                    throw new ResourceNotFoundError(uri.href);
                }

                const loopId = Number(rawLoopId);
                const replyId = Number(rawReplyId);
                const index = Number(rawIndex);
                if (
                    !Number.isSafeInteger(loopId) ||
                    !Number.isSafeInteger(replyId) ||
                    !Number.isSafeInteger(index)
                ) {
                    throw new ProtocolError(
                        ProtocolErrorCode.InvalidParams,
                        `Attachment coordinate in '${uri.href}' exceeds safe integer range.`,
                        { uri: uri.href, status: 400 },
                    );
                }

                const sessionRow = await seam.readSession({
                    workspaceId: target.workspaceId,
                    identity: { name: sessionName },
                });
                if (sessionRow === null || sessionRow.origin !== "model") {
                    throw new ResourceNotFoundError(uri.href);
                }
                if (!isSessionCapabilitySubset(sessionRow.capabilityScope ?? null, capabilityScope)) {
                    throw new ProtocolError(
                        ProtocolErrorCode.InvalidParams,
                        `Session '${sessionRow.name}' holds capabilities outside the caller's capability scope.`,
                        { uri: uri.href, status: 403 },
                    );
                }

                const messages = await seam.readMessages({
                    workspaceId: target.workspaceId,
                    sessionId: sessionRow.id,
                    loopId,
                });
                const reply = messages.find((m) => m.direction === "outbound" && m.id === replyId);
                const attachment = reply?.attachments[index];
                if (attachment === undefined || attachment.bytes === null) {
                    throw new ResourceNotFoundError(uri.href);
                }

                const mimeType =
                    attachment.mediaType.length > 0 ? attachment.mediaType : "application/octet-stream";
                if (!MimetypeClassifier.isBinary(mimeType)) {
                    const text = decodeUtf8Lossless(attachment.bytes);
                    if (text !== undefined) {
                        return {
                            contents: [{ uri: uri.href, mimeType, text }],
                        };
                    }
                }
                return {
                    contents: [
                        {
                            uri: uri.href,
                            mimeType,
                            blob: Buffer.from(attachment.bytes).toString("base64"),
                        },
                    ],
                };
            },
        );
    }

    if (initialTarget.hasEntriesReadAccess) {
        server.registerResource(
            "workspace-entry",
            new ResourceTemplate("workspace:///{+path}", {
                list: async () => {
                    const target = getTarget();
                    const capabilityScope = effectiveScopeOf(target);
                    if (
                        target.workspaceId === null ||
                        !target.hasEntriesReadAccess ||
                        !sessionAllowsEntries(capabilityScope, "read")
                    ) {
                        return { resources: [] };
                    }
                    const byUri = new Map<
                        string,
                        { uri: string; name: string; mimeType?: string; size?: number }
                    >();
                    if (typeof seam.findEntries === "function") {
                        const found = await seam.findEntries({
                            workspaceId: target.workspaceId,
                            ...(target.sessionId !== null ? { sessionId: target.sessionId } : {}),
                            path: "workspace:///**",
                        });
                        if (Array.isArray(found?.items)) {
                            for (const item of found.items) {
                                if (!item.uri.startsWith("workspace:///") || item.uri === "workspace:///") continue;
                                const rel = item.uri.slice("workspace:///".length);
                                byUri.set(item.uri, {
                                    uri: item.uri,
                                    name: rel,
                                    ...(typeof item.mimetype === "string" && item.mimetype.length > 0
                                        ? { mimeType: item.mimetype }
                                        : {}),
                                });
                            }
                        }
                    }
                    if (
                        target.hasFilesReadAccess &&
                        sessionAllowsFiles(capabilityScope, "read") &&
                        typeof seam.listWorkspaceFiles === "function"
                    ) {
                        let offset = 0;
                        while (true) {
                            const page = await seam.listWorkspaceFiles({
                                workspaceId: target.workspaceId,
                                offset,
                            });
                            if (!Array.isArray(page?.items)) break;
                            for (const item of page.items) {
                                const encodedPath = item.path
                                    .split("/")
                                    .map((segment) => encodeURIComponent(segment))
                                    .join("/");
                                const uri = `workspace:///${encodedPath}`;
                                if (byUri.has(uri)) continue;
                                byUri.set(uri, {
                                    uri,
                                    name: item.path,
                                    mimeType: item.mimetype,
                                    size: item.sizeBytes,
                                });
                            }
                            if (
                                typeof page.nextOffset !== "number" ||
                                !Number.isSafeInteger(page.nextOffset) ||
                                page.nextOffset <= offset
                            ) {
                                break;
                            }
                            offset = page.nextOffset;
                        }
                    }
                    return { resources: [...byUri.values()] };
                },
            }),
            {
                title: "Workspace Entry",
                description: "Read a workspace file or directory entry by path (`workspace:///<path>`).",
                mimeType: "text/plain",
            },
            async (uri, variables) => {
                const target = getTarget();
                const capabilityScope = effectiveScopeOf(target);
                if (!target.hasEntriesReadAccess || !sessionAllowsEntries(capabilityScope, "read")) {
                    throw new ProtocolError(
                        ProtocolErrorCode.InvalidParams,
                        "Session capability scope does not grant 'entries:read' or 'files:read'.",
                        { uri: uri.href, status: 403 },
                    );
                }
                if (target.workspaceId === null) {
                    throw new ResourceNotFoundError(uri.href);
                }
                const rawPath = Array.isArray(variables.path)
                    ? variables.path.join("/")
                    : (variables.path ?? "");
                const read = await seam.readEntry({
                    workspaceId: target.workspaceId,
                    ...(target.sessionId !== null ? { sessionId: target.sessionId } : {}),
                    target: `workspace:///${rawPath}`,
                });
                if (
                    read.entry === null &&
                    read.status === 404 &&
                    rawPath.length > 0 &&
                    target.hasFilesReadAccess &&
                    sessionAllowsFiles(capabilityScope, "read") &&
                    typeof seam.openWorkspaceFileDownload === "function"
                ) {
                    try {
                        const download = await seam.openWorkspaceFileDownload({
                            workspaceId: target.workspaceId,
                            path: rawPath,
                        });
                        const bytes = await readStreamBytes(download.openStream());
                        const mimeType = download.mimetype.length > 0 ? download.mimetype : "text/plain";
                        if (!MimetypeClassifier.isBinary(mimeType)) {
                            const text = decodeUtf8Lossless(bytes);
                            if (text !== undefined) {
                                return {
                                    contents: [{ uri: uri.href, mimeType, text }],
                                };
                            }
                        }
                        return {
                            contents: [
                                {
                                    uri: uri.href,
                                    mimeType,
                                    blob: Buffer.from(bytes).toString("base64"),
                                },
                            ],
                        };
                    } catch (cause) {
                        const problem = Problems.fromError(cause);
                        if (problem !== null) {
                            throw resourceReadError(uri.href, problem.status, problem.detail);
                        }
                        throw cause;
                    }
                }
                const channel = requireEntryChannel(uri.href, read);
                const mimeType = channel.mimetype.length > 0 ? channel.mimetype : "text/plain";
                return {
                    contents: [
                        MimetypeClassifier.isBinary(mimeType)
                            ? { uri: uri.href, mimeType, blob: channel.content }
                            : { uri: uri.href, mimeType, text: channel.content },
                    ],
                };
            },
        );
    }
};
