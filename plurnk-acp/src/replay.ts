// {§acp-history-window} Inference-free session history replay and pagination links for ACP v2.

import type { SessionUpdate } from "@agentclientprotocol/sdk/experimental/v2/unstable";
import {
    addressOf,
    extractActor,
    extractExteriorActorId,
    isRecord,
    isSafeInteger,
    type ApplicationInboxMessage,
    type LogEntryWire,
} from "@plurnk/plurnk-contracts";
import { attrRecord, extractMessageId, normalizeActorTarget, statusOf } from "./log-entry-projection.ts";
import type SessionTranslator from "./SessionTranslator.ts";
import type { AcpSessionUpdate } from "./SessionTranslator.ts";

const REPLAY_CURSOR_PATTERN = /^(before|after):([1-9]\d*)\/([1-9]\d*)\/([1-9]\d*)$/u;

export interface ReplayCursor {
    readonly raw: string;
    readonly position: "before" | "after";
    readonly loopSeq: number;
    readonly turnSeq: number;
    readonly sequence: number;
}

export const parseReplayCursorId = (cursorId: string): ReplayCursor | null => {
    const match = REPLAY_CURSOR_PATTERN.exec(cursorId);
    if (match === null) return null;
    return {
        raw: cursorId,
        position: match[1] === "before" ? "before" : "after",
        loopSeq: Number(match[2]),
        turnSeq: Number(match[3]),
        sequence: Number(match[4]),
    };
};

const rowMatchesCursor = (row: LogEntryWire, cursor: ReplayCursor): boolean => {
    const cmp =
        (row.loopSeq - cursor.loopSeq) ||
        (row.turnSeq - cursor.turnSeq) ||
        (row.sequence - cursor.sequence);
    return cursor.position === "before" ? cmp >= 0 : cmp > 0;
};

export const updateMatchesActor = (
    update: SessionUpdate,
    targetActor: string,
    strictActorId = false,
): boolean => {
    const meta = isRecord(update._meta) && isRecord(update._meta.plurnk)
        ? update._meta.plurnk
        : undefined;
    if (meta === undefined) return false;
    if (strictActorId) {
        if (isRecord(meta.actorProfile) && typeof meta.actorProfile.id === "string") {
            if (meta.actorProfile.id === targetActor) return true;
        }
        if (Array.isArray(meta.actorProfiles) && meta.actorProfiles.length > 0) {
            if (meta.actorProfiles.some((p) => isRecord(p) && p.id === targetActor)) return true;
        }
        if (typeof meta.source === "string" && extractExteriorActorId(meta.source) === targetActor) {
            return true;
        }
        if (
            isRecord(meta.receipt) &&
            Array.isArray(meta.receipt.repliedToSources) &&
            meta.receipt.repliedToSources.some(
                (src) => typeof src === "string" && extractExteriorActorId(src) === targetActor,
            )
        ) {
            return true;
        }
        if (typeof meta.address === "string" && extractExteriorActorId(meta.address) === targetActor) {
            return true;
        }
        const hasStructuredActor =
            isRecord(meta.actorProfile) ||
            (Array.isArray(meta.actorProfiles) && meta.actorProfiles.length > 0) ||
            typeof meta.source === "string";
        if (!hasStructuredActor && typeof meta.actor === "string" && meta.actor === targetActor) {
            return true;
        }
        return false;
    }
    if (typeof meta.actor === "string" && meta.actor === targetActor) return true;
    if (Array.isArray(meta.actors) && meta.actors.includes(targetActor)) return true;
    if (
        isRecord(meta.actorProfile) &&
        (meta.actorProfile.id === targetActor || meta.actorProfile.handle === targetActor)
    ) {
        return true;
    }
    if (
        Array.isArray(meta.actorProfiles) &&
        meta.actorProfiles.some(
            (p) => isRecord(p) && (p.id === targetActor || p.handle === targetActor),
        )
    ) {
        return true;
    }
    if (
        typeof meta.source === "string" &&
        (extractExteriorActorId(meta.source) === targetActor || extractActor(meta.source) === targetActor)
    ) {
        return true;
    }
    return false;
};

interface ReplayHistoryLinks {
    readonly older?: string;
    readonly newer?: string;
}

export type ReplayProjectionMode = "all" | "messages";

export type ReplayResult = AcpSessionUpdate[] & {
    readonly updates: AcpSessionUpdate[];
    readonly history: ReplayHistoryLinks;
};

export const replaySessionHistory = (
    translator: SessionTranslator,
    rows: readonly LogEntryWire[],
    inbox: readonly ApplicationInboxMessage[] = [],
    options: {
        readonly historyLoops?: number;
        readonly historyPageChars?: number;
        readonly beforeLoopSeq?: number;
        readonly afterLoopSeq?: number;
        readonly exactLoopSeq?: number;
        readonly fromCursor?: ReplayCursor;
        readonly projection?: ReplayProjectionMode;
        readonly actor?: string;
        readonly strictActorId?: boolean;
        readonly limitParam?: number;
        readonly hasOlderHint?: boolean;
        readonly hasNewerHint?: boolean;
        readonly openStreamTargets?: ReadonlySet<string>;
    } = {},
): ReplayResult => {
    const messagesOnly = options.projection === "messages";
    const targetActor =
        typeof options.actor === "string" && options.actor.trim().length > 0
            ? normalizeActorTarget(options.actor)
            : undefined;

    const activeRows = rows
        .filter((row) => !("inherited_history" in row && row.inherited_history === 1))
        .filter((row) => (options.fromCursor !== undefined ? rowMatchesCursor(row, options.fromCursor) : true))
        .toSorted(
            (a, b) =>
                (a.loopSeq - b.loopSeq) ||
                (a.turnSeq - b.turnSeq) ||
                (a.sequence - b.sequence) ||
                (a.id - b.id),
        );

    const rawLoopSeqs = [...new Set(activeRows.map((r) => r.loopSeq).filter(isSafeInteger))].toSorted(
        (a, b) => a - b,
    );

    let preCandidateSeqs = rawLoopSeqs;
    if (typeof options.exactLoopSeq === "number") {
        preCandidateSeqs = rawLoopSeqs.filter((seq) => seq === options.exactLoopSeq);
    } else if (typeof options.beforeLoopSeq === "number") {
        preCandidateSeqs = rawLoopSeqs.filter((seq) => seq < options.beforeLoopSeq!);
    } else if (typeof options.afterLoopSeq === "number") {
        preCandidateSeqs = rawLoopSeqs.filter((seq) => seq > options.afterLoopSeq!);
    }

    // When filtering by actor, translate matching loops first so empty-for-actor loops never consume historyLoops slots.
    const preSelectedLoops =
        targetActor !== undefined
            ? new Set(preCandidateSeqs)
            : typeof options.exactLoopSeq !== "number" &&
                typeof options.historyLoops === "number" &&
                options.historyLoops > 0 &&
                preCandidateSeqs.length > options.historyLoops
              ? new Set(
                    typeof options.afterLoopSeq === "number"
                        ? preCandidateSeqs.slice(0, options.historyLoops)
                        : preCandidateSeqs.slice(-options.historyLoops),
                )
              : new Set(preCandidateSeqs);

    const updatesByLoop = new Map<number, AcpSessionUpdate[]>();
    for (let i = 0; i < activeRows.length; i += 1) {
        const row = activeRows[i];
        if (!preSelectedLoops.has(row.loopSeq)) continue;
        const bucket = updatesByLoop.get(row.loopSeq) ?? [];
        const emitted = translator.logEntry({ entry: row });
        for (const item of emitted) {
            if (
                messagesOnly &&
                item.update.sessionUpdate !== "user_message_chunk" &&
                item.update.sessionUpdate !== "agent_message_chunk"
            ) {
                continue;
            }
            if (targetActor !== undefined && !updateMatchesActor(item.update, targetActor, options.strictActorId === true)) {
                continue;
            }
            bucket.push(item);
        }
        if (!messagesOnly && targetActor === undefined) {
            const attrs = attrRecord(row.attrs);
            if (typeof attrs.stream === "string") {
                const streamEnded =
                    (options.openStreamTargets !== undefined && !options.openStreamTargets.has(attrs.stream)) ||
                    activeRows
                        .slice(i + 1)
                        .some(
                            (later) =>
                                addressOf(later) === attrs.stream ||
                                later.loopSeq > row.loopSeq ||
                                (later.loopSeq === row.loopSeq && later.turnSeq > row.turnSeq),
                        );
                if (streamEnded) {
                    bucket.push(
                        ...translator.terminalConcluded(row.id, statusOf(row), { target: attrs.stream }),
                    );
                }
            }
        }
        if (targetActor === undefined || bucket.length > 0) {
            updatesByLoop.set(row.loopSeq, bucket);
        }
    }

    const allLoopSeqs =
        targetActor !== undefined
            ? rawLoopSeqs.filter((seq) => {
                  if (!preSelectedLoops.has(seq)) return true;
                  return (updatesByLoop.get(seq)?.length ?? 0) > 0;
              })
            : rawLoopSeqs;

    const candidateSeqs =
        targetActor !== undefined
            ? preCandidateSeqs.filter((seq) => (updatesByLoop.get(seq)?.length ?? 0) > 0)
            : preCandidateSeqs;

    const selectedLoops =
        typeof options.exactLoopSeq !== "number" &&
        typeof options.historyLoops === "number" &&
        options.historyLoops > 0 &&
        candidateSeqs.length > options.historyLoops
            ? new Set(
                  typeof options.afterLoopSeq === "number"
                      ? candidateSeqs.slice(0, options.historyLoops)
                      : candidateSeqs.slice(-options.historyLoops),
              )
            : new Set(candidateSeqs);
    if (targetActor !== undefined) {
        for (const seq of [...updatesByLoop.keys()]) {
            if (!selectedLoops.has(seq)) {
                updatesByLoop.delete(seq);
            }
        }
    }

    let trimmedSingleLoopSeq: number | undefined;
    if (
        typeof options.exactLoopSeq !== "number" &&
        typeof options.historyPageChars === "number" &&
        options.historyPageChars > 0 &&
        selectedLoops.size > 0
    ) {
        const orderedSelected = [...selectedLoops].toSorted((a, b) => a - b);
        const charsByLoop = new Map<number, number>();
        let totalChars = 0;
        for (const seq of orderedSelected) {
            const len = JSON.stringify(updatesByLoop.get(seq) ?? []).length;
            charsByLoop.set(seq, len);
            totalChars += len;
        }
        if (selectedLoops.size > 1) {
            if (typeof options.afterLoopSeq === "number") {
                for (let i = orderedSelected.length - 1; i > 0 && totalChars > options.historyPageChars; i -= 1) {
                    const dropSeq = orderedSelected[i];
                    selectedLoops.delete(dropSeq);
                    updatesByLoop.delete(dropSeq);
                    totalChars -= charsByLoop.get(dropSeq) ?? 0;
                }
            } else {
                for (let i = 0; i < orderedSelected.length - 1 && totalChars > options.historyPageChars; i += 1) {
                    const dropSeq = orderedSelected[i];
                    selectedLoops.delete(dropSeq);
                    updatesByLoop.delete(dropSeq);
                    totalChars -= charsByLoop.get(dropSeq) ?? 0;
                }
            }
        }
        if (selectedLoops.size === 1 && totalChars > options.historyPageChars) {
            const [onlySeq] = selectedLoops;
            const loopUpdates = updatesByLoop.get(onlySeq) ?? [];
            const openingUpdates: AcpSessionUpdate[] = [];
            let idx = 0;
            while (
                idx < loopUpdates.length &&
                (loopUpdates[idx].update.sessionUpdate === "user_message_chunk" ||
                    loopUpdates[idx].update.sessionUpdate === "user_message" ||
                    (idx > 0 && loopUpdates[idx].update.sessionUpdate === "cursor_update"))
            ) {
                openingUpdates.push(loopUpdates[idx]);
                idx += 1;
            }
            const turnBuckets: Array<{ readonly turnSeq: number | null; readonly items: AcpSessionUpdate[]; readonly chars: number }> = [];
            for (; idx < loopUpdates.length; idx += 1) {
                const item = loopUpdates[idx];
                const meta = isRecord(item.update._meta) && isRecord(item.update._meta.plurnk)
                    ? item.update._meta.plurnk
                    : undefined;
                const turnSeq = isSafeInteger(meta?.turnSeq) ? meta.turnSeq : null;
                const prev = turnBuckets.at(-1);
                if (
                    prev !== undefined &&
                    ((prev.turnSeq === turnSeq && turnSeq !== null) ||
                        item.update.sessionUpdate === "cursor_update")
                ) {
                    prev.items.push(item);
                } else {
                    turnBuckets.push({ turnSeq, items: [item], chars: 0 });
                }
            }
            const sizedBuckets = turnBuckets.map((b) => ({
                ...b,
                chars: JSON.stringify(b.items).length,
            }));
            const openingChars = JSON.stringify(openingUpdates).length;
            let remainingChars = openingChars + sizedBuckets.reduce((sum, b) => sum + b.chars, 0);
            let dropCount = 0;
            while (dropCount < sizedBuckets.length - 1 && remainingChars > options.historyPageChars) {
                remainingChars -= sizedBuckets[dropCount].chars;
                dropCount += 1;
            }
            if (dropCount > 0) {
                trimmedSingleLoopSeq = onlySeq;
                updatesByLoop.set(onlySeq, [
                    ...openingUpdates,
                    ...sizedBuckets.slice(dropCount).flatMap((b) => b.items),
                ]);
            }
        }
    }

    const updates: AcpSessionUpdate[] = [];
    for (const seq of [...selectedLoops].toSorted((a, b) => a - b)) {
        updates.push(...(updatesByLoop.get(seq) ?? []));
    }

    const selectedSorted = [...selectedLoops].toSorted((a, b) => a - b);
    const oldestSelected = selectedSorted[0];
    const newestSelected = selectedSorted.at(-1);
    const hasOlder =
        trimmedSingleLoopSeq !== undefined ||
        options.hasOlderHint === true ||
        (oldestSelected !== undefined && allLoopSeqs.some((seq) => seq < oldestSelected));
    const hasNewer =
        options.hasNewerHint === true ||
        (newestSelected !== undefined && allLoopSeqs.some((seq) => seq > newestSelected));

    if (options.beforeLoopSeq === undefined && options.exactLoopSeq === undefined && !hasNewer) {
        const publishedSources = new Set<string>();
        const publishedMessageIds = new Set<string>();
        for (const row of activeRows) {
            if (row.op !== "send") continue;
            if (typeof row.source === "string" && row.source.length > 0) {
                publishedSources.add(row.source);
                const mid = extractMessageId(row.source, translator.acpSessionId);
                if (mid !== null) publishedMessageIds.add(mid);
            }
        }
        for (const msg of inbox) {
            if (msg.kind === "event") {
                continue;
            }
            if (
                msg.lifecycle !== "running" &&
                msg.lifecycle !== "queued" &&
                msg.lifecycle !== "parked" &&
                msg.lifecycle !== "cancelled"
            ) {
                continue;
            }
            const messageId = extractMessageId(msg.source ?? msg.path, translator.acpSessionId) ?? msg.path;
            if (
                (typeof msg.source === "string" && publishedSources.has(msg.source)) ||
                publishedSources.has(msg.path) ||
                publishedMessageIds.has(messageId)
            ) {
                continue;
            }
            const inboxUrl =
                translator.origin !== undefined && translator.origin.length > 0
                    ? `${translator.origin}/acp/${translator.workspaceId}/${translator.sessionId}/entry?target=${encodeURIComponent(msg.path)}`
                    : undefined;
            const inboxActor = extractActor(msg.source ?? msg.path, msg.actor);
            if (targetActor !== undefined) {
                const matchesInboxActor =
                    options.strictActorId === true
                        ? msg.actor?.id === targetActor ||
                          extractExteriorActorId(msg.source ?? msg.path) === targetActor ||
                          (msg.actor === undefined && msg.source === undefined && inboxActor === targetActor)
                        : inboxActor === targetActor ||
                          msg.actor?.id === targetActor ||
                          msg.actor?.handle === targetActor ||
                          extractExteriorActorId(msg.source ?? msg.path) === targetActor;
                if (!matchesInboxActor) continue;
            }
            updates.push({
                sessionId: translator.acpSessionId,
                update: {
                    sessionUpdate: "user_message_chunk",
                    messageId,
                    content: { type: "text", text: msg.body },
                    _meta: {
                        plurnk: {
                            loopId: msg.loopId,
                            lifecycle: msg.lifecycle,
                            published: false,
                            ...(typeof msg.source === "string" ? { source: msg.source } : {}),
                            ...(inboxActor !== undefined ? { actor: inboxActor } : {}),
                            ...(msg.actor !== undefined ? { actorProfile: msg.actor } : {}),
                            ...(inboxUrl !== undefined
                                ? { body: { url: inboxUrl, mimeType: "text/plain" } }
                                : {}),
                        },
                    },
                },
            });
        }
    }

    const baseOrigin = translator.origin ?? "http://127.0.0.1";
    const modeParams = [
        translator.reasoningMode === "link" ? "&reasoning=link" : "",
        translator.bodiesMode === "link" ? "&bodies=link" : "",
        messagesOnly ? "&projection=messages" : "",
        typeof options.actor === "string" && options.actor.trim().length > 0
            ? `&actor=${encodeURIComponent(options.actor.trim())}`
            : "",
        typeof options.limitParam === "number" ? `&limit=${options.limitParam}` : "",
    ].join("");
    const messagesBase = `${baseOrigin}/acp/${translator.workspaceId}/${translator.sessionId}/messages?session=${encodeURIComponent(translator.acpSessionId)}${modeParams}`;
    const history: ReplayHistoryLinks = {
        ...(trimmedSingleLoopSeq !== undefined
            ? { older: `${messagesBase}&loop=${trimmedSingleLoopSeq}` }
            : hasOlder && oldestSelected !== undefined
              ? { older: `${messagesBase}&before=${oldestSelected}` }
              : {}),
        ...(hasNewer && newestSelected !== undefined ? { newer: `${messagesBase}&after=${newestSelected}` } : {}),
    };

    return Object.assign(updates, { updates, history });
};
