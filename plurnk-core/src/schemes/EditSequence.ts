import { TextCoordinates } from "@plurnk/plurnk-mimetypes/runtime";
import type { LineMarker } from "@plurnk/plurnk-contracts";
import { Slicer, type ResolvedEditStatement, type SchemeResult } from "@plurnk/plurnk-schemes";
import LineAnchors from "../content/line-anchors.ts";
import { assertEditReceipt } from "../content/edit-receipt.ts";

export interface EditSnapshot {
    readonly identity: string;
    readonly content: string;
    readonly anchors: ReadonlyMap<string, readonly number[]>;
    readonly initialLineCount: number;
    readonly turnStartToCurrent: ReadonlyMap<number, number>;
    readonly hasPriorMutation: boolean;
    readonly touchedStart: boolean;
    readonly touchedEnd: boolean;
}

export type NumericMarkerRemap =
    | { readonly ok: true; readonly marker: LineMarker }
    | { readonly ok: false; readonly conflict: true };

const resolveTurnStartLine = (mark: number, initialLineCount: number): number | null => {
    if (!Number.isInteger(mark)) return null;
    if (mark > 0) return mark <= initialLineCount ? mark : null;
    if (mark < 0) {
        const resolved = initialLineCount + 1 + mark;
        return resolved >= 1 && resolved <= initialLineCount ? resolved : null;
    }
    return null;
};

// {§op-methods-op-dispatch} — scoped to one admitted program, never persisted or shared.
export default class EditSequence {
    readonly #snapshots = new Map<string, EditSnapshot>();

    forget(identity: string): void {
        this.#snapshots.delete(identity);
    }

    // {§op-methods-op-dispatch} (#1715): an intervening READ observes current line numbers,
    // resetting the numeric-range coordinate baseline while preserving carried `@hash` anchors.
    resetNumericBaseline(identity: string): void {
        const prior = this.#snapshots.get(identity);
        if (prior === undefined) return;
        const lineCount = TextCoordinates.logicalLines(prior.content).length;
        this.#snapshots.set(identity, {
            ...prior,
            initialLineCount: lineCount,
            turnStartToCurrent: new Map(Array.from({ length: lineCount }, (_, i) => [i + 1, i + 1] as const)),
            hasPriorMutation: false,
            touchedStart: false,
            touchedEnd: false,
        });
    }

    observe(identity: string, content: string): EditSnapshot {
        content = EditSequence.#lines(content);
        const prior = this.#snapshots.get(identity);
        const matchedPrior = prior?.content === content ? prior : undefined;
        const anchors = new Map(matchedPrior?.anchors ?? []);
        const current = new Map<string, number[]>();
        const tokens = LineAnchors.tokens(identity, content);
        for (const [index, anchor] of tokens.entries()) {
            const lines = current.get(anchor) ?? [];
            lines.push(index + 1);
            current.set(anchor, lines);
        }
        for (const [anchor, lines] of current) {
            if (!anchors.has(anchor)) anchors.set(anchor, lines);
        }
        const initialLineCount = matchedPrior?.initialLineCount ?? tokens.length;
        const turnStartToCurrent = matchedPrior?.turnStartToCurrent
            ?? new Map(Array.from({ length: tokens.length }, (_, i) => [i + 1, i + 1] as const));
        const snapshot: EditSnapshot = {
            identity,
            content,
            anchors,
            initialLineCount,
            turnStartToCurrent,
            hasPriorMutation: matchedPrior?.hasPriorMutation ?? false,
            touchedStart: matchedPrior?.touchedStart ?? false,
            touchedEnd: matchedPrior?.touchedEnd ?? false,
        };
        this.#snapshots.set(identity, snapshot);
        return snapshot;
    }

    // {§op-methods-op-dispatch} (#1715): remap a numeric-range marker authored against the turn-start
    // snapshot to current line coordinates after an earlier same-turn edit, or report a conflict when
    // any addressed line (or interior gap) was already mutated in this turn.
    static remapNumericMarker(snapshot: EditSnapshot, marker: LineMarker): NumericMarkerRemap {
        if (!snapshot.hasPriorMutation) return { ok: true, marker };
        const { marks } = marker;
        const { initialLineCount, turnStartToCurrent } = snapshot;
        const mapSpan = (rawStart: number, rawEnd: number): [number, number] | null | "oob" => {
            const origStart = resolveTurnStartLine(rawStart, initialLineCount);
            const origEnd = resolveTurnStartLine(rawEnd, initialLineCount);
            if (origStart === null || origEnd === null || origStart > origEnd) return "oob";
            const curStart = turnStartToCurrent.get(origStart);
            if (curStart === undefined) return null;
            for (let line = origStart; line <= origEnd; line += 1) {
                const mapped = turnStartToCurrent.get(line);
                if (mapped !== curStart + (line - origStart)) return null;
            }
            return [curStart, curStart + (origEnd - origStart)];
        };
        if (marks.length === 1) {
            const [line] = marks;
            if (line === 0) return snapshot.touchedStart ? { ok: false, conflict: true } : { ok: true, marker };
            if (line === -1) return snapshot.touchedEnd ? { ok: false, conflict: true } : { ok: true, marker };
            const orig = resolveTurnStartLine(line, initialLineCount);
            if (orig === null) return { ok: true, marker };
            const mapped = turnStartToCurrent.get(orig);
            return mapped === undefined ? { ok: false, conflict: true } : { ok: true, marker: { marks: [mapped] } };
        }
        if (marks.length === 2) {
            const [start, end] = marks;
            if (start === 1 && end === -1) return { ok: false, conflict: true };
            const mapped = mapSpan(start, end);
            if (mapped === "oob") return { ok: true, marker };
            if (mapped === null) return { ok: false, conflict: true };
            return { ok: true, marker: { marks: mapped } };
        }
        if (marks.length === 3) {
            const [line, startCol, endCol] = marks;
            const orig = resolveTurnStartLine(line, initialLineCount);
            if (orig === null) return { ok: true, marker };
            const mapped = turnStartToCurrent.get(orig);
            return mapped === undefined
                ? { ok: false, conflict: true }
                : { ok: true, marker: { marks: [mapped, startCol, endCol] } };
        }
        const [startLine, startCol, endLine, endCol] = marks;
        if (startLine === endLine && startCol === 1 && endCol === 1) {
            const orig = resolveTurnStartLine(startLine, initialLineCount);
            if (orig === null) return { ok: true, marker };
            const mapped = turnStartToCurrent.get(orig);
            return mapped === undefined
                ? { ok: false, conflict: true }
                : { ok: true, marker: { marks: [mapped, 1, mapped, 1] } };
        }
        const mapped = mapSpan(startLine, endLine);
        if (mapped === "oob") return { ok: true, marker };
        if (mapped === null) return { ok: false, conflict: true };
        return { ok: true, marker: { marks: [mapped[0], startCol, mapped[1], endCol] } };
    }

    settle(snapshot: EditSnapshot, statement: ResolvedEditStatement, result: SchemeResult): void {
        this.settleBatch(snapshot, [statement], result);
    }

    settleBatch(snapshot: EditSnapshot, statements: readonly ResolvedEditStatement[], result: SchemeResult): void {
        if (result.status >= 300) return;
        const receipt = result.receipt === undefined ? undefined : assertEditReceipt(result.receipt);
        if (receipt === undefined || "disposition" in receipt || statements.length === 0 || statements.some((s) => s.lineMarker === null)) {
            this.forget(snapshot.identity);
            return;
        }
        const replacements: Array<{ readonly start: number; readonly end: number; readonly body: string; readonly index: number }> = [];
        for (const [index, statement] of statements.entries()) {
            // This expectation uses the snapshot's line-normal form, not the literal body sent to storage.
            const replacement = Slicer.textReplacement(snapshot.content, statement.lineMarker!, (statement.body ?? "").replace(/\r\n?/g, "\n"));
            if ("error" in replacement) {
                throw new Error("A successful EDIT has no valid text replacement.");
            }
            replacements.push({ start: replacement.start, end: replacement.end, body: replacement.body, index });
        }
        // Apply bottom-up, matching Slicer.lineMarkerEditBatch.
        const sortedBottomUp = replacements.toSorted((a, b) => b.start - a.start || b.end - a.end || b.index - a.index);
        let patched = snapshot.content;
        for (const rep of sortedBottomUp) {
            patched = patched.slice(0, rep.start) + rep.body + patched.slice(rep.end);
        }
        // This is an expectation, not a snapshot of disk. observe() must confirm the
        // complete resulting line content before any carried binding can be used.
        const updated = EditSequence.#lines(patched);
        const lines = TextCoordinates.logicalLines(snapshot.content);
        const nextLines = TextCoordinates.logicalLines(updated);
        const nextOrdinals = new Map(nextLines.map((line, index) => [line.start, index + 1]));
        const shifted = new Map<number, number>();
        for (const [index, line] of lines.entries()) {
            let touched = false;
            let delta = 0;
            for (const rep of replacements) {
                if (rep.start < line.end && rep.end > line.start) { touched = true; break; }
                if (rep.start === rep.end && rep.start > line.start && rep.start < line.end) { touched = true; break; }
                if (rep.end <= line.start) delta += rep.body.length - (rep.end - rep.start);
            }
            if (touched) continue;
            const offset = line.start + delta;
            const ordinal = nextOrdinals.get(offset);
            if (ordinal === undefined) continue;
            const next = nextLines[ordinal - 1];
            if (snapshot.content.slice(line.start, line.contentEnd) !== updated.slice(next.start, next.contentEnd)) continue;
            shifted.set(index + 1, ordinal);
        }
        const anchors = new Map([...snapshot.anchors].map(([anchor, ordinals]) => [
            anchor, ordinals.flatMap((line) => shifted.has(line) ? [shifted.get(line)!] : []),
        ]));
        const turnStartToCurrent = new Map<number, number>();
        for (const [origLine, prevLine] of snapshot.turnStartToCurrent) {
            const nextLine = shifted.get(prevLine);
            if (nextLine !== undefined) turnStartToCurrent.set(origLine, nextLine);
        }
        const touchedStart = snapshot.touchedStart || replacements.some((rep) => rep.start === 0);
        const touchedEnd = snapshot.touchedEnd || replacements.some((rep) => rep.end === snapshot.content.length);
        this.#snapshots.set(snapshot.identity, {
            identity: snapshot.identity,
            content: updated,
            anchors,
            initialLineCount: snapshot.initialLineCount,
            turnStartToCurrent,
            hasPriorMutation: true,
            touchedStart,
            touchedEnd,
        });
    }

    static #lines(content: string): string {
        return TextCoordinates.logicalLines(content).map(({ start, contentEnd }) => content.slice(start, contentEnd)).join("\n");
    }
}
