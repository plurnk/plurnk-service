// Hydrate a log_entries row for the wire. Re-parses JSON-encoded columns
// (signal, lineMarker, tx, rx, attrs) so the client receives
// structured values, not opaque strings.

import { extractMessageId, normalizeExteriorActorProfiles, type LogEntryWire } from "@plurnk/plurnk-contracts";
import type { Db } from "../sql/Db.ts";

// One `log_entries` row as `log_entry_by_id` and `log_entries_recent` select it: the columns the wire carries, the
// JSON ones still encoded, and the hydration columns the statement derives ({§methods-invocation},
// {§methods-invocation}, {§methods-invocation}).
export interface LogEntryRow {
    readonly id: number;
    readonly session_id: number;
    readonly session_name: string;
    readonly loop_id: number;
    readonly loop_seq: number;
    readonly loop_prompt_source?: string | null;
    readonly turn_id: number;
    readonly turn_seq: number;
    readonly sequence: number;
    readonly at: string;
    readonly origin: string;
    readonly source: string | null;
    readonly op: string | null;
    readonly signal: string | null;
    readonly scheme: string | null;
    readonly username: string | null;
    readonly password: string | null;
    readonly hostname: string | null;
    readonly port: number | null;
    readonly pathname: string | null;
    readonly query: string | null;
    readonly fragment: string | null;
    readonly lineMarker: string | null;
    readonly tx: string | null;
    readonly mimetype_tx: string;
    readonly rx: string | null;
    readonly mimetype_rx: string;
    readonly status_rx: number;
    readonly weight: number;
    readonly attrs: string | null;
    readonly state: LogEntryWire["state"];
    readonly reasoning: string | null;
    readonly reasoning_model_call_id: number | null;
    readonly reasoning_request_sequence: number | null;
    readonly invocation: string | null;
    readonly answering: string | null;
    readonly replied_to_sources?: string | null;
    readonly replied_to_actors?: string | null;
    readonly replied_to_message_sources?: string | null;
    readonly arrival_message_source?: string | null;
    readonly open_message_count?: number | null;
    readonly open_message_source?: string | null;
    readonly prior_message_count?: number | null;
}

export const deriveLogOriginMessageId = (
    row: Pick<
        LogEntryRow,
        | "origin"
        | "op"
        | "source"
        | "session_name"
        | "loop_prompt_source"
        | "arrival_message_source"
        | "open_message_count"
        | "open_message_source"
        | "prior_message_count"
    >,
    repliedSources: readonly string[],
    repliedMessageSources: readonly string[] = repliedSources,
): string | null => {
    if (row.origin === "_plurnk" && row.op === "send") {
        return extractMessageId(row.arrival_message_source ?? row.source, row.session_name);
    }
    const effectiveReplied = repliedMessageSources.length > 0 ? repliedMessageSources : repliedSources;
    if (effectiveReplied.length > 0) {
        const uniqueIds = [
            ...new Set(
                effectiveReplied
                    .map((src) => extractMessageId(src, row.session_name))
                    .filter((id): id is string => id !== null),
            ),
        ];
        return uniqueIds.length === 1 ? uniqueIds[0] : null;
    }
    if (typeof row.open_message_count === "number") {
        if (row.open_message_count === 1) {
            return extractMessageId(row.open_message_source ?? null, row.session_name);
        }
        if (row.open_message_count > 1) {
            return null;
        }
        return (row.prior_message_count ?? 0) <= 1
            ? extractMessageId(row.loop_prompt_source ?? null, row.session_name)
            : null;
    }
    return extractMessageId(row.loop_prompt_source ?? null, row.session_name);
};

export default class LogEntry {
    static #parseJsonOrNull(v: string | null): unknown {
        // "" is the actionless-row sentinel for "no statement" (error and
        // actionless source rows store tx="");
        // JSON.parse("") throws, so an empty string is no-value → null, like NULL itself.
        if (v === null || v === "") return null;
        return JSON.parse(v);
    }

    static async fetchLogEntry(db: Db, id: number): Promise<LogEntryWire> {
        const row = await db.log_entry_by_id.get<LogEntryRow>({ id });
        if (row === undefined) throw new Error(`log_entries row ${id} not found`);
        return LogEntry.wire(row);
    }

    // One hydrated row, as log_entry_by_id and log_entries_recent both select it.
    static wire(row: LogEntryRow): LogEntryWire {
        const parsedReplied = LogEntry.#parseJsonOrNull(row.replied_to_sources ?? null);
        const repliedSources = Array.isArray(parsedReplied)
            ? parsedReplied.filter((item): item is string => typeof item === "string" && item.length > 0)
            : [];
        const parsedRepliedMessageSources = LogEntry.#parseJsonOrNull(row.replied_to_message_sources ?? null);
        const repliedMessageSources = Array.isArray(parsedRepliedMessageSources)
            ? parsedRepliedMessageSources.filter((item): item is string => typeof item === "string" && item.length > 0)
            : repliedSources;
        const repliedActors = normalizeExteriorActorProfiles(LogEntry.#parseJsonOrNull(row.replied_to_actors ?? null));
        const originMessageId = deriveLogOriginMessageId(row, repliedSources, repliedMessageSources);
        return {
            id: row.id,
            sessionId: row.session_id,
            sessionName: row.session_name,
            loopId: row.loop_id,
            loopSeq: row.loop_seq,
            turnId: row.turn_id,
            turnSeq: row.turn_seq,
            sequence: row.sequence,
            at: row.at,
            origin: row.origin,
            source: row.source,
            op: row.op,
            signal: LogEntry.#parseJsonOrNull(row.signal),
            scheme: row.scheme,
            username: row.username,
            password: row.password,
            hostname: row.hostname,
            port: row.port,
            pathname: row.pathname,
            query: row.query,
            fragment: row.fragment,
            lineMarker: LogEntry.#parseJsonOrNull(row.lineMarker),
            tx: LogEntry.#parseJsonOrNull(row.tx),
            mimetypeTx: row.mimetype_tx,
            rx: LogEntry.#parseJsonOrNull(row.rx),
            mimetypeRx: row.mimetype_rx,
            statusRx: row.status_rx,
            weight: row.weight,
            attrs: LogEntry.#parseJsonOrNull(row.attrs),
            state: row.state,
            ...(row.reasoning === null ? {} : {
                reasoning: row.reasoning,
                ...(row.reasoning_model_call_id === null ? {} : { reasoningModelCallId: row.reasoning_model_call_id }),
                ...(row.reasoning_request_sequence === null ? {} : { reasoningRequestSequence: row.reasoning_request_sequence }),
            }),
            ...(row.invocation === null ? {} : { invocation: row.invocation }),
            ...(row.answering === null ? {} : { answering: row.answering }),
            ...(repliedSources.length > 0 ? { repliedToSources: repliedSources } : {}),
            ...(repliedActors.length > 0 ? { repliedToActors: repliedActors } : {}),
            ...(originMessageId !== null ? { originMessageId } : {}),
        };
    }
}
