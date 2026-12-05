// {§message-completion} {§loop-completion}
// Message response recipient/attachment resolution and post-program observation boundary evidence.
import { targetMembers } from "@plurnk/plurnk-parser";
import type { DoneStatement, FailStatement, SendStatement } from "@plurnk/plurnk-contracts";
import { MessageAttachments, type SchemeResult } from "@plurnk/plurnk-schemes";
import type { Db } from "./Db.ts";
import LogEntryProjection from "./LogEntryProjection.ts";
import { renderAddress } from "./plurnk-uri.ts";
import type { PlurnkSchemeContext } from "./scheme-types.ts";
import type { CompletionEvidence, PacketBoundaries } from "./TurnDispositionHandler.ts";

export type DispatcherFailureFactory = (
    code: string,
    status: number,
    detail: string,
    fields?: Readonly<Record<string, unknown>>,
    extensions?: Readonly<Record<string, unknown>>,
) => SchemeResult;

export const respondToMessage = async (
    db: Db,
    failure: DispatcherFailureFactory,
    statement: SendStatement | DoneStatement | FailStatement,
    schemeCtx: PlurnkSchemeContext,
    loopId: number,
): Promise<SchemeResult> => {
    if (statement.op === "send" && typeof statement.actor === "string" && statement.actor.length > 0) {
        if (schemeCtx.writer === "model") {
            return failure(
                "actor-not-allowed",
                403,
                "Model sessions speak only as their own session; actor is not permitted.",
                {},
                { operation: "send", retryable: false },
            );
        }
        return failure(
            "actor-unsupported",
            400,
            "send with actor requires a pathless session://<name> target.",
            {},
            { operation: "send", retryable: false },
        );
    }
    if (statement.op === "send" && (typeof statement.reply === "boolean" || typeof statement.wake === "boolean")) {
        return failure(
            "reply-options-unsupported",
            400,
            "send with reply or wake requires a pathless session://<name> target.",
            {},
            { operation: "send", retryable: false },
        );
    }
    if (statement.op === "send" && statement.headers !== null) {
        return failure(
            "headers-unsupported",
            400,
            "send without an http(s):// target does not accept headers.",
            {},
            { operation: "send", retryable: false },
        );
    }
    const completion = statement.op === "done" ? 200 : statement.op === "fail" ? 499 : null;
    const target = statement.target;
    let repliedTo: string[];
    let speechOnly = false;
    if (target === null) {
        const openRows = await db.engine_open_messages.all<{ key_path: string }>({ loop_id: loopId });
        if (openRows.length > 1) {
            const addresses = openRows.map((row) => row.key_path);
            return failure(
                "send-target-required",
                400,
                `${statement.op} has no target and ${addresses.length} messages are open (${addresses.join(", ")}).`,
                {},
                {
                    recovery: `Name the target message: mcp({ server: "plurnk", tool: "${statement.op}", arguments: { target: "${addresses[0]}", text: "..." } }).`,
                    retryable: true,
                },
            );
        }
        const open = openRows[0];
        if (open !== undefined) {
            repliedTo = [open.key_path];
        } else {
            const publishedRows = await db.message_latest_published.all<{
                key_path: string;
                source: string | null;
                completion_status: number | null;
            }>({ loop_id: loopId });
            const hasPayload = (statement.body !== null && statement.body.raw.trim().length > 0)
                || (statement.attachments !== null && statement.attachments.length > 0);
            if (publishedRows.length === 0) {
                if (!hasPayload && statement.op === "done") {
                    repliedTo = [];
                    speechOnly = true;
                } else {
                    return failure(
                        "send-target-required",
                        400,
                        `${statement.op} has no recipient and its loop has no published message.`,
                        {},
                        { recovery: "Name a recipient address.", retryable: false },
                    );
                }
            } else {
                const senderPrincipal = (source: string | null): string =>
                    source === null ? "" : source.replace(/\/messages\/[^/?#]+$/u, "");
                const principals = new Set(publishedRows.map((row) => senderPrincipal(row.source)));
                if (publishedRows.length > 1 && principals.size > 1) {
                    if (!hasPayload) {
                        repliedTo = [];
                        speechOnly = true;
                    } else {
                        const addresses = publishedRows.toReversed().map((row) => row.key_path);
                        return failure(
                            "send-target-required",
                            400,
                            `${statement.op} has no target and its loop has ${addresses.length} published messages from multiple senders (${addresses.join(", ")}).`,
                            {},
                            {
                                recovery: `Name the target message: mcp({ server: "plurnk", tool: "${statement.op}", arguments: { target: "${publishedRows[0].key_path}", text: "..." } }).`,
                                retryable: true,
                            },
                        );
                    }
                } else {
                    const latest = publishedRows[0];
                    repliedTo = [latest.key_path];
                    speechOnly = !(statement.op === "done" && latest.completion_status === 499);
                }
            }
        }
    } else {
        const members = targetMembers(target);
        const resolvedKeys: string[] = [];
        for (const member of members) {
            const message = await db.message_source_by_address.get<{ key_path: string }>({
                workspace_id: schemeCtx.workspaceId,
                path: member.raw,
            });
            if (message === undefined) {
                return failure(
                    "message-not-found",
                    404,
                    `No accepted message exists at ${member.raw}.`,
                    {},
                    { retryable: false },
                );
            }
            resolvedKeys.push(message.key_path);
        }
        repliedTo = [...new Set(resolvedKeys)];
    }
    const captured = await MessageAttachments.capture(statement.attachments, schemeCtx.resources!, "message:reply");
    if ("failure" in captured) return captured.failure;
    return {
        status: 200,
        repliedTo,
        ...(completion === null || speechOnly ? {} : { completion }),
        ...(captured.attachments.length === 0 ? {} : { attachments: MessageAttachments.receipts(captured.attachments) }),
    };
};

const readNextPacketBoundaries = async (
    db: Db,
    sessionId: number,
    turnId: number,
): Promise<PacketBoundaries> => {
    const [turnBoundaries, streamTerminations, childTerminationCount] = await Promise.all([
        db.engine_turn_packet_boundaries.all<{ op: string; tx: string | null; stream: string | null }>({ turn_id: turnId }),
        db.engine_session_undelivered_stream_terms
            .all<{ subscriptionId: number; closeStatus: number; scheme: string; authority: string; pathname: string }>({ session_id: sessionId }),
        db.engine_session_undelivered_child_count
            .get<{ count: number }>({ session_id: sessionId }),
    ]);
    const childCount = childTerminationCount?.count ?? 0;
    return {
        operations: turnBoundaries,
        streamTerminations: streamTerminations.map(({ closeStatus, scheme, authority, pathname }) => ({
            closeStatus,
            uri: renderAddress({ scheme, authority, pathname }),
        })),
        childTerminations: childCount > 0,
        childTerminationCount: childCount,
    };
};

export const pendingCompletionEvidence = async (
    db: Db,
    sessionId: number,
    turnId: number,
    loopId: number,
): Promise<CompletionEvidence> => {
    const pending: CompletionEvidence["pending"] = [];
    const held = await db.loop_live_obligations.get<{ streams: 0 | 1; sessions: 0 | 1; messages: 0 | 1 }>({ loop_id: loopId });
    if (held === undefined) throw new Error(`loop ${loopId} does not exist`);
    if (held.streams === 1) pending.push("streams");
    if (held.sessions === 1) pending.push("sessions");
    if (held.messages === 1) pending.push("messages");
    const boundaries = await readNextPacketBoundaries(db, sessionId, turnId);
    const nonKillOps = boundaries.operations.filter(({ op }) => op !== "kill");
    const turnStreams = new Set(
        nonKillOps.map(({ stream }) => stream).filter((stream): stream is string => typeof stream === "string"),
    );
    const priorStreamCompletions = boundaries.streamTerminations.filter(
        ({ uri }) => uri === undefined || !turnStreams.has(uri),
    ).length;
    const unreadReceipts = nonKillOps.length + priorStreamCompletions + boundaries.childTerminationCount;
    const receipts = [...new Set(nonKillOps.map((row) => LogEntryProjection.leaf(row)))];
    if (boundaries.streamTerminations.length > 0) receipts.push("stream completion");
    if (receipts.length > 0) pending.push("receipts");
    if (boundaries.streamTerminations.some(({ closeStatus }) => closeStatus >= 400)) pending.push("failed-stream-results");
    if (boundaries.childTerminations) pending.push("session-results");
    return { pending, receipts, unreadReceipts };
};
