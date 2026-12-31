// {§message-completion} {§loop-completion}
// Message response recipient/attachment resolution and post-program observation boundary evidence.
import { targetMembers } from "@plurnk/plurnk-parser";
import { Validator, isRecord, type DoneStatement, type FailStatement, type JsonSchema, type SendBody, type SendStatement } from "@plurnk/plurnk-contracts";
import { MessageAttachments, type SchemeResult } from "@plurnk/plurnk-schemes";
import type { Db } from "../sql/Db.ts";
import LogEntryProjection from "../content/LogEntryProjection.ts";
import { renderAddress } from "../sql/plurnk-uri.ts";
import type { PlurnkSchemeContext } from "../schemes/scheme-types.ts";
import type { CompletionEvidence, PacketBoundaries, WaitDeadlockEvidence } from "../loop/TurnDispositionHandler.ts";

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
    if (statement.op === "send" && statement.outputSchema !== undefined) {
        return failure(
            "output-schema-invalid-definition",
            400,
            "send with outputSchema requires a pathless session://<name> target.",
            {},
            { operation: "send", field: "outputSchema", retryable: false },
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
                    recovery: `mcp({ server: "plurnk", tool: ${JSON.stringify(statement.op)}, aside: "...", arguments: { target: ${JSON.stringify(addresses[0])}, text: "..." } })`,
                    retryable: false,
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
                        { retryable: false },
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
                                recovery: `mcp({ server: "plurnk", tool: ${JSON.stringify(statement.op)}, aside: "...", arguments: { target: ${JSON.stringify(publishedRows[0].key_path)}, text: "..." } })`,
                                retryable: false,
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
            const message = await db.message_source_by_address.get<{
                key_path: string;
                session_id: number;
                log_entry_id: number | null;
            }>({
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
            if (schemeCtx.writer !== "client" && message.session_id !== schemeCtx.sessionId) {
                const owner = await db.session_get.get<{ name: string }>({ id: message.session_id });
                const ownerRef = owner !== undefined ? `session://${owner.name}` : `session #${message.session_id}`;
                const openRows = await db.engine_open_messages.all<{ key_path: string }>({ loop_id: loopId });
                const recovery = openRows.length > 0
                    ? `mcp({ server: "plurnk", tool: ${JSON.stringify(statement.op)}, aside: "...", arguments: { target: ${JSON.stringify(openRows[0].key_path)}, text: "..." } })`
                    : undefined;
                return failure(
                    "message-not-owned",
                    403,
                    `${member.raw} belongs to ${ownerRef}; ${statement.op} addresses only this session's messages.`,
                    {},
                    {
                        operation: statement.op,
                        ...(recovery === undefined ? {} : { recovery }),
                        retryable: false,
                    },
                );
            }
            if (schemeCtx.writer !== "client" && message.log_entry_id === null) {
                return failure(
                    "message-not-published",
                    409,
                    `${member.raw} is queued in this session's inbox and has not been published in a turn packet yet.`,
                    {},
                    { operation: statement.op, retryable: true },
                );
            }
            resolvedKeys.push(message.key_path);
        }
        repliedTo = [...new Set(resolvedKeys)];
    }
    const captured = await MessageAttachments.capture(statement.attachments, schemeCtx.resources!, "message:reply");
    if ("failure" in captured) return captured.failure;
    let settledData: unknown;
    let hasSettledData = false;
    if (statement.op === "done" && completion === 200 && !speechOnly) {
        const schemaTargets: Array<{ readonly keyPath: string; readonly schema: JsonSchema }> = [];
        for (const keyPath of repliedTo) {
            const msg = await db.message_source_by_address.get<{ evidence: string }>({
                workspace_id: schemeCtx.workspaceId,
                path: keyPath,
            });
            if (msg === undefined) continue;
            try {
                const parsedEvidence: unknown = JSON.parse(msg.evidence);
                if (isRecord(parsedEvidence) && isRecord(parsedEvidence.outputSchema)) {
                    schemaTargets.push({ keyPath, schema: parsedEvidence.outputSchema });
                }
            } catch {
                // ignore malformed stored evidence
            }
        }
        if (schemaTargets.length > 0) {
            const primaryKey = schemaTargets[0].keyPath;
            const schemaPath = `${primaryKey}#schema`;
            const workingForm = `mcp({ server: "plurnk", tool: "done", aside: "...", arguments: { target: ${JSON.stringify(primaryKey)}, data: {} } })`;
            if (statement.body === null) {
                return failure(
                    "output-schema-invalid",
                    422,
                    `done settling ${primaryKey} requires a JSON value matching ${schemaPath}; body was empty.`,
                    {},
                    {
                        operation: "done",
                        target: primaryKey,
                        schemaPath,
                        recovery: workingForm,
                        retryable: false,
                    },
                );
            }
            let candidate: unknown;
            if (statement.body.structured === true) {
                candidate = statement.body.json;
            } else {
                const rawText = statement.body.raw;
                const rawValidForAll = schemaTargets.every(
                    (targetContract) => Validator.validateOutputSchemaInstance(targetContract.schema, rawText).valid,
                );
                const allDeclareString = schemaTargets.every(
                    (targetContract) =>
                        targetContract.schema.type === "string"
                        || (Array.isArray(targetContract.schema.type) && targetContract.schema.type.includes("string")),
                );
                let parsedOk = false;
                let parsedValue: unknown;
                let parseCause: unknown;
                try {
                    parsedValue = JSON.parse(rawText);
                    parsedOk = true;
                } catch (cause) {
                    parseCause = cause;
                }
                if (
                    parsedOk
                    && schemaTargets.every(
                        (targetContract) => Validator.validateOutputSchemaInstance(targetContract.schema, parsedValue).valid,
                    )
                ) {
                    candidate = parsedValue;
                } else if (rawValidForAll || allDeclareString) {
                    candidate = rawText;
                } else if (parsedOk) {
                    candidate = parsedValue;
                } else {
                    const msg = parseCause instanceof Error ? parseCause.message : "malformed JSON";
                    return failure(
                        "output-schema-invalid",
                        422,
                        `done text settling ${primaryKey} is not valid JSON for ${schemaPath} (${msg}).`,
                        {},
                        {
                            operation: "done",
                            target: primaryKey,
                            schemaPath,
                            recovery: workingForm,
                            retryable: false,
                        },
                    );
                }
            }
            for (const targetContract of schemaTargets) {
                const validation = Validator.validateOutputSchemaInstance(targetContract.schema, candidate);
                if (!validation.valid) {
                    const tSchemaPath = `${targetContract.keyPath}#schema`;
                    const summary = validation.issues
                        .slice(0, 5)
                        .map((issue) => `${issue.path}: ${issue.message}`)
                        .join("; ");
                    return failure(
                        "output-schema-invalid",
                        422,
                        `done payload does not satisfy ${tSchemaPath} (${summary}).`,
                        {},
                        {
                            operation: "done",
                            target: targetContract.keyPath,
                            schemaPath: tSchemaPath,
                            issues: validation.issues,
                            recovery: `mcp({ server: "plurnk", tool: "done", aside: "...", arguments: { target: ${JSON.stringify(targetContract.keyPath)}, data: {} } })`,
                            retryable: false,
                        },
                    );
                }
            }
            const normalizedBody: SendBody = {
                raw: JSON.stringify(candidate, null, 2),
                json: candidate,
                ...(statement.body.structured === true ? { structured: true } : {}),
            };
            statement.body = normalizedBody;
            settledData = candidate;
            hasSettledData = true;
        } else if (statement.body?.structured === true) {
            settledData = statement.body.json;
            hasSettledData = true;
        }
    }
    return {
        status: 200,
        repliedTo,
        ...(completion === null || speechOnly ? {} : { completion }),
        ...(hasSettledData ? { data: settledData } : {}),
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

export const detectWaitDeadlock = async (
    db: Db,
    sessionId: number,
    loopId: number,
    turnId?: number,
): Promise<WaitDeadlockEvidence | null> => {
    const [sessions, edges] = await Promise.all([
        db.lifecycle_wait_graph_sessions.all<{ id: number; name: string; can_progress: 0 | 1 }>({
            session_id: sessionId,
            loop_id: loopId,
        }),
        db.lifecycle_wait_graph_edges.all<{ from_id: number; to_id: number }>({
            session_id: sessionId,
        }),
    ]);
    const byId = new Map(sessions.map((row) => [row.id, row]));
    const self = byId.get(sessionId);
    if (self === undefined || self.can_progress === 1) return null;

    const adj = new Map<number, number[]>();
    const incomingWaiters: number[] = [];
    for (const { from_id, to_id } of edges) {
        if (!byId.has(from_id) || !byId.has(to_id)) continue;
        const list = adj.get(from_id) ?? [];
        list.push(to_id);
        adj.set(from_id, list);
        if (to_id === sessionId && from_id !== sessionId) {
            incomingWaiters.push(from_id);
        }
    }
    let cachedOpenRows: Array<{ key_path: string; source: string | null }> | undefined;
    if ((adj.get(sessionId) ?? []).length === 0 && incomingWaiters.length > 0) {
        if (turnId !== undefined && await db.message_turn_has_reply.get({ turn_id: turnId }) !== undefined) {
            return null;
        }
        cachedOpenRows = await db.engine_open_messages.all<{ key_path: string; source: string | null }>({ loop_id: loopId });
        if (cachedOpenRows.length > 0) {
            adj.set(sessionId, [...new Set(incomingWaiters)]);
        }
    }
    for (const list of adj.values()) {
        list.sort((a, b) => {
            const na = byId.get(a)!.name;
            const nb = byId.get(b)!.name;
            return na < nb ? -1 : na > nb ? 1 : 0;
        });
    }

    // {§loop-completion} Chandy–Misra–Haas OR-model knot check: every reachable session must hold
    // zero independent progress sources and at least one outgoing session wait-for edge.
    const reachable = new Set<number>([sessionId]);
    const queue: number[] = [sessionId];
    while (queue.length > 0) {
        const current = queue.shift()!;
        const info = byId.get(current);
        if (info === undefined || info.can_progress === 1) return null;
        const next = adj.get(current) ?? [];
        if (next.length === 0) return null;
        for (const target of next) {
            if (!reachable.has(target)) {
                reachable.add(target);
                queue.push(target);
            }
        }
    }

    const uriOf = (id: number): string => `session://${byId.get(id)!.name}`;
    const parent = new Map<number, number>();
    const bfs: number[] = [];
    for (const first of adj.get(sessionId) ?? []) {
        if (first === sessionId) {
            const openRows = await db.engine_open_messages.all<{ key_path: string }>({ loop_id: loopId });
            return {
                cycle: [uriOf(sessionId), uriOf(sessionId)],
                ...(openRows[0] === undefined ? {} : { openMessage: openRows[0].key_path }),
            };
        }
        parent.set(first, sessionId);
        bfs.push(first);
    }
    let cycleIds: number[] | null = null;
    outer: while (bfs.length > 0) {
        const u = bfs.shift()!;
        for (const v of adj.get(u) ?? []) {
            if (v === sessionId) {
                const rev = [sessionId, u];
                let cur = u;
                while (parent.get(cur) !== sessionId) {
                    cur = parent.get(cur)!;
                    rev.push(cur);
                }
                rev.push(sessionId);
                cycleIds = rev.toReversed();
                break outer;
            }
            if (!parent.has(v)) {
                parent.set(v, u);
                bfs.push(v);
            }
        }
    }
    if (cycleIds === null) {
        const indexByNode = new Map<number, number>();
        const walk: number[] = [];
        let cur = sessionId;
        while (!indexByNode.has(cur)) {
            indexByNode.set(cur, walk.length);
            walk.push(cur);
            cur = (adj.get(cur) ?? [])[0]!;
        }
        cycleIds = [...walk.slice(indexByNode.get(cur)), cur];
    }
    const cycleUris = cycleIds.map(uriOf);
    const cycleUriSet = new Set(cycleUris);
    const openRows = cachedOpenRows
        ?? await db.engine_open_messages.all<{ key_path: string; source: string | null }>({ loop_id: loopId });
    const cycleOpen = openRows.find((row) => row.source !== null && cycleUriSet.has(row.source)) ?? openRows[0];
    return {
        cycle: cycleUris,
        ...(cycleOpen === undefined ? {} : { openMessage: cycleOpen.key_path }),
    };
};
