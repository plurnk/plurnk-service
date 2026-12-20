// Segmented SQLite stream storage and head-segment rotation ({§stream}, {§channels}, {§content-store}).
import type { LineMarker, RangeExtent, TextRegion } from "@plurnk/plurnk-contracts";
import { ConfigurationError, Knob } from "@plurnk/plurnk-meta";
import { Results, Slicer, TEXT_PRIMITIVE_MIMETYPE } from "@plurnk/plurnk-schemes";
import BodyPreview from "../content/body-preview.ts";
import type { ReadSliceResult } from "../content/read-resolve.ts";
import ReadResolve from "../content/read-resolve.ts";
import { contentWeight } from "../sql/content-weight.ts";
import type { Db } from "../sql/Db.ts";

const SEGMENT_BYTES_KEY = "PLURNK_SERVICE_STREAM_SEGMENT_BYTES";
const RETAIN_BYTES_KEY = "PLURNK_SERVICE_RETAIN_STREAM_BYTES";

interface SegmentRow {
    readonly seq: number;
    readonly start_line: number;
    readonly lines: number;
    readonly bytes: number;
    readonly content: string;
}

interface ChannelSegmentStateRow {
    readonly segmented: 0 | 1;
    readonly first_line: number;
    readonly lines: number;
    readonly retained_bytes: number;
    readonly weight: number;
    readonly state: string;
    readonly mimetype: string;
}

interface BuiltSegment {
    readonly lines: number;
    readonly bytes: number;
    readonly content: string;
    readonly terminated: boolean;
}

const endsWithLineBreak = (text: string): boolean =>
    text.endsWith("\n") || text.endsWith("\r");

const splitIntoLineSegments = (text: string, maxSegmentBytes: number): BuiltSegment[] => {
    if (text.length === 0) return [];
    const pieces = text.match(/[^\r\n]*(?:\r\n|\r|\n)|[^\r\n]+/gu) ?? [text];
    const segments: BuiltSegment[] = [];
    let currentContent = "";
    let currentBytes = 0;
    let currentLines = 0;

    for (const piece of pieces) {
        const pieceBytes = Buffer.byteLength(piece, "utf8");
        if (currentLines > 0 && currentBytes + pieceBytes > maxSegmentBytes) {
            segments.push({
                lines: currentLines,
                bytes: currentBytes,
                content: currentContent,
                terminated: endsWithLineBreak(currentContent),
            });
            currentContent = piece;
            currentBytes = pieceBytes;
            currentLines = 1;
        } else {
            currentContent += piece;
            currentBytes += pieceBytes;
            currentLines += 1;
        }
    }
    if (currentLines > 0) {
        segments.push({
            lines: currentLines,
            bytes: currentBytes,
            content: currentContent,
            terminated: endsWithLineBreak(currentContent),
        });
    }
    return segments;
};

export interface SegmentMutationOutcome {
    readonly firstLine: number;
    readonly lines: number;
    readonly beforeExtent: number;
    readonly afterExtent: number;
    readonly retainedBytes: number;
    readonly evictedSegments: number;
}

export default class ChannelSegments {
    static segmentBytes(env: NodeJS.ProcessEnv = process.env): number {
        return Knob.integer(SEGMENT_BYTES_KEY, 1, env);
    }

    static retainBytes(env: NodeJS.ProcessEnv = process.env): number {
        const value = Knob.integer(RETAIN_BYTES_KEY, -1, env);
        if (value === 0) {
            throw new ConfigurationError(
                RETAIN_BYTES_KEY,
                `${RETAIN_BYTES_KEY} must be -1 or a positive safe integer byte count, got 0.`,
            );
        }
        return value;
    }

    static monotonicExtent(firstLine: number, lines: number): number {
        return lines === 0 && firstLine === 1 ? 0 : firstLine + lines - 1;
    }

    static async append(
        db: Db,
        args: {
            readonly entryId: number;
            readonly channel: string;
            readonly chunk: string;
            readonly weigh?: (text: string) => number;
            readonly maxSegmentBytes?: number;
            readonly maxRetainBytes?: number;
        },
    ): Promise<SegmentMutationOutcome | "unsegmented" | null> {
        const { entryId, channel, chunk, weigh = contentWeight } = args;
        const state = await db.channel_segment_state.get<ChannelSegmentStateRow>({
            entry_id: entryId,
            channel,
        });
        if (state === undefined) return null;
        if (state.segmented !== 1) return "unsegmented";

        const beforeExtent = ChannelSegments.monotonicExtent(state.first_line, state.lines);
        if (chunk.length === 0) {
            return {
                firstLine: state.first_line,
                lines: state.lines,
                beforeExtent,
                afterExtent: beforeExtent,
                retainedBytes: state.retained_bytes,
                evictedSegments: 0,
            };
        }

        const maxSegmentBytes = args.maxSegmentBytes ?? ChannelSegments.segmentBytes();
        const maxRetainBytes = args.maxRetainBytes ?? ChannelSegments.retainBytes();
        const tail = await db.channel_tail_segment.get<SegmentRow>({ entry_id: entryId, channel });

        let nextFirstLine = state.first_line;
        let nextLines = state.lines;
        let nextRetainedBytes = state.retained_bytes;
        let nextWeight = state.weight;
        let maxSeq: number;

        const mergeWithTail = tail !== undefined && (!endsWithLineBreak(tail.content) || tail.bytes < maxSegmentBytes);
        if (mergeWithTail) {
            const combined = tail.content + chunk;
            const built = splitIntoLineSegments(combined, maxSegmentBytes);
            const oldTailWeight = weigh(tail.content);
            nextLines -= tail.lines;
            nextRetainedBytes -= tail.bytes;
            nextWeight = Math.max(0, nextWeight - oldTailWeight);

            let lineCursor = tail.start_line;
            let seqCursor = tail.seq;
            for (const [idx, seg] of built.entries()) {
                if (idx === 0) {
                    await db.channel_update_segment.run({
                        entry_id: entryId,
                        channel,
                        seq: seqCursor,
                        lines: seg.lines,
                        bytes: seg.bytes,
                        content: seg.content,
                    });
                } else {
                    seqCursor += 1;
                    await db.channel_insert_segment.run({
                        entry_id: entryId,
                        channel,
                        seq: seqCursor,
                        start_line: lineCursor,
                        lines: seg.lines,
                        bytes: seg.bytes,
                        content: seg.content,
                    });
                }
                lineCursor += seg.lines;
                nextLines += seg.lines;
                nextRetainedBytes += seg.bytes;
                nextWeight += weigh(seg.content);
            }
            maxSeq = seqCursor;
        } else {
            const built = splitIntoLineSegments(chunk, maxSegmentBytes);
            let lineCursor = tail === undefined
                ? state.first_line + state.lines
                : tail.start_line + tail.lines;
            let seqCursor = tail === undefined ? 0 : tail.seq;
            for (const seg of built) {
                seqCursor += 1;
                await db.channel_insert_segment.run({
                    entry_id: entryId,
                    channel,
                    seq: seqCursor,
                    start_line: lineCursor,
                    lines: seg.lines,
                    bytes: seg.bytes,
                    content: seg.content,
                });
                lineCursor += seg.lines;
                nextLines += seg.lines;
                nextRetainedBytes += seg.bytes;
                nextWeight += weigh(seg.content);
            }
            maxSeq = seqCursor;
        }

        let evictedSegments = 0;
        if (maxRetainBytes > 0 && nextRetainedBytes > maxRetainBytes && maxSeq > 1) {
            const heads = await db.channel_head_segments.all<SegmentRow>({
                entry_id: entryId,
                channel,
                max_seq: maxSeq,
            });
            let cutoffSeq: number | null = null;
            for (const head of heads) {
                if (nextRetainedBytes <= maxRetainBytes) break;
                if (!endsWithLineBreak(head.content)) break;
                cutoffSeq = head.seq;
                nextFirstLine = head.start_line + head.lines;
                nextLines = Math.max(0, nextLines - head.lines);
                nextRetainedBytes = Math.max(0, nextRetainedBytes - head.bytes);
                nextWeight = Math.max(0, nextWeight - weigh(head.content));
                evictedSegments += 1;
            }
            if (cutoffSeq !== null) {
                await db.channel_delete_segments_through.run({
                    entry_id: entryId,
                    channel,
                    cutoff_seq: cutoffSeq,
                });
            }
        }

        await db.channel_update_segmented_totals.get({
            entry_id: entryId,
            channel,
            first_line: nextFirstLine,
            lines: nextLines,
            retained_bytes: nextRetainedBytes,
            weight: nextWeight,
        });

        const afterExtent = ChannelSegments.monotonicExtent(nextFirstLine, nextLines);
        return {
            firstLine: nextFirstLine,
            lines: nextLines,
            beforeExtent,
            afterExtent,
            retainedBytes: nextRetainedBytes,
            evictedSegments,
        };
    }

    static async replace(
        db: Db,
        args: {
            readonly entryId: number;
            readonly channel: string;
            readonly content: string;
            readonly weigh?: (text: string) => number;
            readonly maxSegmentBytes?: number;
            readonly maxRetainBytes?: number;
        },
    ): Promise<SegmentMutationOutcome | "unsegmented" | null> {
        const { entryId, channel, content, weigh = contentWeight } = args;
        const state = await db.channel_segment_state.get<ChannelSegmentStateRow>({
            entry_id: entryId,
            channel,
        });
        if (state === undefined) return null;
        if (state.segmented !== 1) return "unsegmented";

        const beforeExtent = ChannelSegments.monotonicExtent(state.first_line, state.lines);
        const nextBytes = Buffer.byteLength(content, "utf8");
        if (state.retained_bytes === nextBytes) {
            const currentContent = state.retained_bytes === 0
                ? ""
                : await ChannelSegments.readRetainedContent(db, entryId, channel);
            if (currentContent === content) {
                return {
                    firstLine: state.first_line,
                    lines: state.lines,
                    beforeExtent,
                    afterExtent: beforeExtent,
                    retainedBytes: state.retained_bytes,
                    evictedSegments: 0,
                };
            }
        }
        await db.channel_clear_segments.run({ entry_id: entryId, channel });

        if (content.length === 0) {
            await db.channel_update_segmented_totals.get({
                entry_id: entryId,
                channel,
                first_line: 1,
                lines: 0,
                retained_bytes: 0,
                weight: 0,
            });
            return {
                firstLine: 1,
                lines: 0,
                beforeExtent,
                afterExtent: 0,
                retainedBytes: 0,
                evictedSegments: 0,
            };
        }

        const maxSegmentBytes = args.maxSegmentBytes ?? ChannelSegments.segmentBytes();
        const maxRetainBytes = args.maxRetainBytes ?? ChannelSegments.retainBytes();
        const built = splitIntoLineSegments(content, maxSegmentBytes);

        let keepFrom = 0;
        let totalBytes = built.reduce((sum, seg) => sum + seg.bytes, 0);
        let firstLine = 1;
        let evictedSegments = 0;
        if (maxRetainBytes > 0 && totalBytes > maxRetainBytes) {
            while (keepFrom < built.length - 1 && totalBytes > maxRetainBytes && built[keepFrom].terminated) {
                totalBytes -= built[keepFrom].bytes;
                firstLine += built[keepFrom].lines;
                keepFrom += 1;
                evictedSegments += 1;
            }
        }

        let lineCursor = firstLine;
        let retainedLines = 0;
        let retainedWeight = 0;
        let seq = 0;
        for (const seg of built.slice(keepFrom)) {
            seq += 1;
            await db.channel_insert_segment.run({
                entry_id: entryId,
                channel,
                seq,
                start_line: lineCursor,
                lines: seg.lines,
                bytes: seg.bytes,
                content: seg.content,
            });
            lineCursor += seg.lines;
            retainedLines += seg.lines;
            retainedWeight += weigh(seg.content);
        }

        await db.channel_update_segmented_totals.get({
            entry_id: entryId,
            channel,
            first_line: firstLine,
            lines: retainedLines,
            retained_bytes: totalBytes,
            weight: retainedWeight,
        });

        const afterExtent = ChannelSegments.monotonicExtent(firstLine, retainedLines);
        return {
            firstLine,
            lines: retainedLines,
            beforeExtent,
            afterExtent,
            retainedBytes: totalBytes,
            evictedSegments,
        };
    }

    static async readRetainedContent(db: Db, entryId: number, channel: string): Promise<string> {
        const rows = await db.channel_list_segments.all<SegmentRow>({ entry_id: entryId, channel });
        return rows.map((row) => row.content).join("");
    }

    static async rotateByPolicy(
        db: Db,
        args: {
            readonly maxBytes: number;
            readonly maxAgeMs: number;
            readonly nowMs: number;
            readonly weigh?: (text: string) => number;
            readonly onlySettled?: boolean;
            readonly workspaceId?: number;
        },
    ): Promise<{ evictedSegments: number; evictedBytes: number }> {
        const { maxBytes, maxAgeMs, nowMs, weigh = contentWeight, onlySettled = true } = args;
        if (maxBytes < 0 && maxAgeMs < 0) return { evictedSegments: 0, evictedBytes: 0 };

        const rows = await db.retention_collect_stream_segments.all<{
            entry_id: number;
            name: string;
            first_line: number;
            lines: number;
            retained_bytes: number;
            weight: number;
            state: string;
            seq: number;
            start_line: number;
            seg_lines: number;
            seg_bytes: number;
            created_at: string;
            content: string;
            max_seq: number;
        }>({ only_settled: onlySettled ? 1 : 0, workspace_id: args.workspaceId ?? null });

        const byChannel = new Map<string, typeof rows>();
        for (const row of rows) {
            const key = `${row.entry_id}:${row.name}`;
            const list = byChannel.get(key) ?? [];
            list.push(row);
            byChannel.set(key, list);
        }

        let evictedSegments = 0;
        let evictedBytes = 0;

        for (const channelRows of byChannel.values()) {
            const ordered = channelRows.toSorted((a, b) => a.seq - b.seq);
            const first = ordered[0];
            if (first === undefined) continue;
            let nextFirstLine = first.first_line;
            let nextLines = first.lines;
            let nextRetainedBytes = first.retained_bytes;
            let nextWeight = first.weight;
            let cutoffSeq: number | null = null;

            for (const seg of ordered) {
                // Keep at least the tail segment so the stream's tail remains readable.
                if (seg.seq >= seg.max_seq) break;
                if (!endsWithLineBreak(seg.content)) break;
                const overBytes = maxBytes >= 0 && nextRetainedBytes > maxBytes;
                const segAgeMs = nowMs - Date.parse(seg.created_at);
                const overAge = maxAgeMs >= 0 && Number.isFinite(segAgeMs) && segAgeMs > maxAgeMs;
                if (!overBytes && !overAge) break;

                cutoffSeq = seg.seq;
                nextFirstLine = seg.start_line + seg.seg_lines;
                nextLines = Math.max(0, nextLines - seg.seg_lines);
                nextRetainedBytes = Math.max(0, nextRetainedBytes - seg.seg_bytes);
                nextWeight = Math.max(0, nextWeight - weigh(seg.content));
                evictedSegments += 1;
                evictedBytes += seg.seg_bytes;
            }

            if (cutoffSeq !== null) {
                await db.channel_delete_segments_through.run({
                    entry_id: first.entry_id,
                    channel: first.name,
                    cutoff_seq: cutoffSeq,
                });
                await db.channel_update_segmented_totals.get({
                    entry_id: first.entry_id,
                    channel: first.name,
                    first_line: nextFirstLine,
                    lines: nextLines,
                    retained_bytes: nextRetainedBytes,
                    weight: nextWeight,
                });
            }
        }

        return { evictedSegments, evictedBytes };
    }

    static #rotatedHeadFailure(
        startLine: number,
        firstLine: number,
        total: number,
        requested: readonly [number, number],
        mimetype: string,
    ): ReadSliceResult {
        const range: RangeExtent = {
            unit: "line",
            total,
            requested: [requested[0], requested[1]],
        };
        const detail = `Line ${startLine} precedes the retained stream window (${firstLine}..${total}).`;
        const failure = Results.failure(
            "schemes:slicer",
            "range-not-satisfiable",
            416,
            detail,
            { range },
            {
                range,
                firstLine,
                stage: "projection",
                recovery: `Retained stream lines start at ${firstLine}; read "${firstLine},${Math.max(firstLine, total)}" or "-100,-1".`,
                retryable: false,
            },
        );
        return {
            status: 416,
            content: null,
            mimetype,
            problem: failure.problem,
            reason: detail,
            range,
        };
    }

    static async readSlice(
        db: Db,
        args: {
            readonly entryId: number;
            readonly channel: string;
            readonly firstLine: number;
            readonly lines: number;
            readonly mimetype: string;
            readonly lineMarker: LineMarker | null;
            readonly previewDirection?: "head" | "tail";
            readonly allowPastEndEmpty?: boolean;
            readonly minLine?: number;
            readonly maxLine?: number;
        },
    ): Promise<ReadSliceResult> {
        const {
            entryId,
            channel,
            firstLine,
            lines,
            mimetype,
            lineMarker,
            previewDirection = "head",
            allowPastEndEmpty = true,
            minLine,
            maxLine,
        } = args;
        const currentTotal = ChannelSegments.monotonicExtent(firstLine, lines);
        const total = maxLine !== undefined ? Math.min(currentTotal, maxLine) : currentTotal;

        if (total === 0 || total < firstLine) {
            return ReadResolve.resolve({ content: "", mimetype, lineMarker, previewDirection });
        }

        if (lineMarker === null) {
            const previewLines = Knob.integer("PLURNK_SERVICE_PREVIEW_LINES", 1);
            const effectiveFloor = Math.max(firstLine, minLine ?? firstLine);
            if (effectiveFloor > total) {
                return {
                    status: 204,
                    content: "",
                    mimetype,
                    startLine: null,
                    range: { unit: "line", total, requested: [effectiveFloor, effectiveFloor] },
                };
            }
            const windowStart = previewDirection === "tail"
                ? Math.max(effectiveFloor, total - previewLines + 1)
                : effectiveFloor;
            const windowEnd = previewDirection === "tail"
                ? total
                : Math.min(total, effectiveFloor + previewLines - 1);

            const segments = await db.channel_read_segments_range.all<SegmentRow>({
                entry_id: entryId,
                channel,
                first_line: windowStart,
                last_line: windowEnd,
            });
            if (segments.length === 0) {
                return {
                    status: 204,
                    content: "",
                    mimetype,
                    startLine: null,
                    range: { unit: "line", total, requested: [windowStart, windowEnd] },
                };
            }
            const baseLine = segments[0].start_line;
            const totalSegLines = segments.reduce((sum, seg) => sum + seg.lines, 0);
            const combined = segments.map((seg) => seg.content).join("");
            const localStart = Math.max(1, windowStart - baseLine + 1);
            const localEnd = Math.max(localStart, windowEnd - baseLine + 1);
            const windowText = localStart === 1 && localEnd >= totalSegLines
                ? combined
                : (Slicer.lines(combined, { marks: [localStart, localEnd] }).text ?? "");
            const preview = previewDirection === "tail"
                ? BodyPreview.tail(windowText)
                : BodyPreview.select(windowText);
            const resolved = Slicer.lines(windowText, preview.marker);
            if (resolved.status !== 200) {
                return ReadResolve.resolve({ content: windowText, mimetype, lineMarker: null, previewDirection });
            }
            const shift = windowStart - 1;
            const returnedStart = (resolved.startLine ?? 1) + shift;
            const region: TextRegion | undefined = resolved.region === undefined
                ? undefined
                : {
                    ...resolved.region,
                    startLine: resolved.region.startLine + shift,
                    endLine: resolved.region.endLine + shift,
                };
            if (preview.marker.marks.length === 4) {
                const text = resolved.text ?? "";
                return {
                    status: text === "" ? 204 : 200,
                    content: text,
                    mimetype,
                    startLine: text === "" ? null : returnedStart,
                    ...(region === undefined || text === "" ? {} : { region }),
                };
            }
            const returnedEnd = region?.endLine ?? returnedStart;
            const bounded = minLine !== undefined || maxLine !== undefined;
            const requestedStart = preview.marker.marks[0];
            const requestedEnd = preview.marker.marks[1];
            const requested: [number, number] = bounded
                ? [windowStart, windowEnd]
                : preview.marker.marks.length === 2 && requestedEnd !== undefined
                    ? [requestedStart + shift, requestedEnd + shift]
                    : [returnedStart, returnedEnd];
            const range: RangeExtent = {
                unit: "line",
                total,
                requested,
                ...(resolved.text === "" ? {} : { returned: [returnedStart, returnedEnd] }),
            };
            const coversWhole = firstLine === 1 && windowStart === 1 && total === currentTotal && Slicer.coversAvailable(range);
            const text = coversWhole ? combined : (resolved.text ?? "");
            return {
                status: text === "" ? 204 : 200,
                content: text,
                mimetype,
                startLine: text === "" ? null : returnedStart,
                ...(region === undefined || text === "" ? {} : { region }),
                range,
            };
        }

        if (lineMarker.marks.length === 1 || lineMarker.marks.length === 2) {
            const window = Slicer.window(lineMarker, total, "line");
            if (window.status === 416) {
                const [first, last] = lineMarker.marks.length === 2 ? lineMarker.marks : [];
                if (
                    allowPastEndEmpty
                    && window.range !== undefined
                    && window.range.unit === "line"
                    && window.range.total > 0
                    && typeof first === "number"
                    && typeof last === "number"
                    && first > window.range.total
                    && (last === -1 || last >= first)
                ) {
                    return {
                        status: 204,
                        content: "",
                        mimetype: TEXT_PRIMITIVE_MIMETYPE,
                        startLine: null,
                        range: window.range,
                    };
                }
                return {
                    status: 416,
                    content: null,
                    mimetype,
                    ...(window.problem === undefined ? {} : { problem: window.problem }),
                    ...(window.problem?.detail === undefined ? {} : { reason: window.problem.detail }),
                    ...(window.range === undefined ? {} : { range: window.range }),
                };
            }
            if (window.start === null || window.start === undefined || window.end === null || window.end === undefined) {
                return {
                    status: 204,
                    content: "",
                    mimetype: TEXT_PRIMITIVE_MIMETYPE,
                    startLine: null,
                    ...(window.range === undefined ? {} : { range: window.range }),
                };
            }
            const negativeTailRequest = typeof lineMarker.marks[0] === "number"
                && lineMarker.marks[0] < 0
                && window.end >= firstLine;
            const effectiveStart = negativeTailRequest
                ? Math.max(firstLine, window.start)
                : window.start;
            const effectiveRange: RangeExtent | undefined = negativeTailRequest && window.range !== undefined
                ? {
                    ...window.range,
                    ...(window.range.returned === undefined ? {} : { returned: [effectiveStart, window.end] }),
                }
                : window.range;
            if (effectiveStart < firstLine) {
                const reqFirst = typeof lineMarker.marks[0] === "number" ? lineMarker.marks[0] : window.start;
                const reqSecond = typeof lineMarker.marks[1] === "number" ? lineMarker.marks[1] : reqFirst;
                return ChannelSegments.#rotatedHeadFailure(
                    window.start,
                    firstLine,
                    total,
                    window.range?.requested ?? [reqFirst, reqSecond],
                    mimetype,
                );
            }
            const segments = await db.channel_read_segments_range.all<SegmentRow>({
                entry_id: entryId,
                channel,
                first_line: effectiveStart,
                last_line: window.end,
            });
            if (segments.length === 0) {
                return ChannelSegments.#rotatedHeadFailure(
                    effectiveStart,
                    firstLine,
                    total,
                    effectiveRange?.requested ?? [effectiveStart, window.end],
                    mimetype,
                );
            }
            const baseLine = segments[0].start_line;
            const combined = segments.map((seg) => seg.content).join("");
            const localStart = effectiveStart - baseLine + 1;
            const localEnd = window.end - baseLine + 1;
            const sliced = Slicer.lines(combined, { marks: [localStart, localEnd] });
            if (sliced.status !== 200) {
                return {
                    status: sliced.status,
                    content: null,
                    mimetype,
                    ...(sliced.problem === undefined ? {} : { problem: sliced.problem }),
                    ...(sliced.problem?.detail === undefined ? {} : { reason: sliced.problem.detail }),
                    ...(effectiveRange === undefined ? {} : { range: effectiveRange }),
                };
            }
            const shift = baseLine - 1;
            const text = sliced.text ?? "";
            const region: TextRegion | undefined = sliced.region === undefined || text === ""
                ? undefined
                : {
                    ...sliced.region,
                    startLine: sliced.region.startLine + shift,
                    endLine: sliced.region.endLine + shift,
                };
            return {
                status: text === "" ? 204 : 200,
                content: text,
                mimetype: TEXT_PRIMITIVE_MIMETYPE,
                startLine: text === "" ? null : effectiveStart,
                ...(region === undefined ? {} : { region }),
                ...(effectiveRange === undefined ? {} : { range: effectiveRange }),
            };
        }

        // 4-mark exact text region (`[startLine, startCol, endLine, endCol]`)
        if (lineMarker.marks.length === 4 && lineMarker.marks.every(Number.isSafeInteger)) {
            const rawStartLine = lineMarker.marks[0];
            const startCol = lineMarker.marks[1];
            const rawEndLine = lineMarker.marks[2];
            const endCol = lineMarker.marks[3];
            if (startCol !== undefined && rawEndLine !== undefined && endCol !== undefined) {
                const resolveLine = (mark: number): number => (mark < 0 ? total + mark + 1 : mark);
                const resolvedStartLine = resolveLine(rawStartLine);
                const resolvedEndLine = resolveLine(rawEndLine);
                if (resolvedStartLine >= 1 && resolvedStartLine < firstLine) {
                    return ChannelSegments.#rotatedHeadFailure(
                        resolvedStartLine,
                        firstLine,
                        total,
                        [rawStartLine, rawEndLine],
                        mimetype,
                    );
                }
                if (resolvedStartLine >= firstLine && resolvedEndLine >= resolvedStartLine && resolvedEndLine <= total) {
                    const segments = await db.channel_read_segments_range.all<SegmentRow>({
                        entry_id: entryId,
                        channel,
                        first_line: resolvedStartLine,
                        last_line: resolvedEndLine,
                    });
                    if (segments.length > 0) {
                        const baseLine = segments[0].start_line;
                        const shift = baseLine - 1;
                        const combined = segments.map((seg) => seg.content).join("");
                        const sliced = Slicer.lines(combined, {
                            marks: [resolvedStartLine - shift, startCol, resolvedEndLine - shift, endCol],
                        });
                        if (sliced.status === 200) {
                            const text = sliced.text ?? "";
                            const region: TextRegion | undefined = sliced.region === undefined || text === ""
                                ? undefined
                                : {
                                    ...sliced.region,
                                    startLine: sliced.region.startLine + shift,
                                    endLine: sliced.region.endLine + shift,
                                };
                            return {
                                status: text === "" ? 204 : 200,
                                content: text,
                                mimetype: TEXT_PRIMITIVE_MIMETYPE,
                                startLine: text === "" ? null : (sliced.startLine ?? 1) + shift,
                                ...(region === undefined ? {} : { region }),
                            };
                        }
                        return {
                            status: sliced.status,
                            content: null,
                            mimetype,
                            ...(sliced.problem === undefined ? {} : { problem: sliced.problem }),
                            ...(sliced.problem?.detail === undefined ? {} : { reason: sliced.problem.detail }),
                        };
                    }
                }
            }
        }

        // Invalid or out-of-bounds 4-mark / malformed coordinates: delegate to Slicer on a minimal synthetic extent or empty string for canonical refusal.
        const fallback = Slicer.lines("\n".repeat(Math.min(total, 4)), lineMarker);
        return {
            status: fallback.status === 200 ? 416 : fallback.status,
            content: null,
            mimetype,
            ...(fallback.problem === undefined ? {} : { problem: fallback.problem }),
            ...(fallback.problem?.detail === undefined ? {} : { reason: fallback.problem.detail }),
        };
    }
}
