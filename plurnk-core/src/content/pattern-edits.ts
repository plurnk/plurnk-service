import { isRecord, type MatcherBody, type TextRegion } from "@plurnk/plurnk-contracts";
import { Slicer, type MatchEvidence } from "@plurnk/plurnk-schemes";
import { TextCoordinates } from "@plurnk/plurnk-mimetypes/runtime";
import { assertEditBatchReceipt, projectEditReceipt } from "./edit-receipt.ts";
import type { DispatchResult } from "../schemes/mutation-types.ts";

// {§edit-pattern} {§op-invariants} — a matcher's evidence over one resource becomes a batch of
// ordinary coordinate edits, all relative to the same original content, so the existing batch
// machinery (merges, compare-and-swap on touched lines, receipts) does the work.
export type PatternEdit = { readonly marker: { readonly marks: [number] | [number, number, number, number] }; readonly body: string };

export default class PatternEdits {
    // {§edit-pattern} — a regex that matches the empty string at unanchored interior character
    // positions (`/a||b/`, `/(?:)/`, `/x*/`) splices every code-point boundary in the resource;
    // line-boundary and lookaround assertions (`/^/`, `/$/`, `/^$/`, `/(?<=a)/`, `/(?=b)/`) stay valid.
    static hasUnanchoredEmptyRegexMatch(matcher: MatcherBody): boolean {
        if (matcher.dialect !== "regex") return false;
        const baseFlags = matcher.flags.replaceAll(/[gy]/gu, "");
        const flags = baseFlags.includes("m") ? baseFlags : `${baseFlags}m`;
        let emptyCheck: RegExp;
        try {
            emptyCheck = new RegExp(matcher.pattern, flags);
        } catch {
            return false;
        }
        if (!emptyCheck.test("")) return false;
        for (const probe of ["\uF8FE\uF8FE", "\uF8FD\uF8FD"]) {
            const globalRe = new RegExp(matcher.pattern, `${flags}g`);
            let match: RegExpExecArray | null;
            while ((match = globalRe.exec(probe)) !== null) {
                if (match[0].length === 0 && match.index === 1) return true;
                if (match[0].length === 0) globalRe.lastIndex += 1;
            }
        }
        return false;
    }

    // {§read} Anchors refer to source lines; matches may still span lines.
    static lineAnchored(matcher: MatcherBody): MatcherBody {
        if (matcher.dialect !== "regex" || matcher.flags.includes("m")) return matcher;
        return { ...matcher, flags: `${matcher.flags}m` };
    }

    // The whole lines a matcher's evidence touches, in source order, within an inclusive line bound.
    static lines(evidence: ReadonlyArray<MatchEvidence>, bounds: { from: number; to: number } | null): number[] {
        const lines = new Set<number>();
        for (const item of evidence) {
            const region = item.region ?? item.enclosingRegion;
            if (region === undefined) continue;
            const last = region.endLine - (region.endLine > region.startLine && region.endColumn === 1 ? 1 : 0);
            for (let line = region.startLine; line <= last; line += 1) {
                if (bounds !== null && (line < bounds.from || line > bounds.to)) continue;
                lines.add(line);
            }
        }
        return [...lines].toSorted((a, b) => a - b);
    }

    // {§read} — presentation may clip a match, but cannot redefine it.
    static visible(evidence: readonly MatchEvidence[], lines: readonly number[], window?: TextRegion): MatchEvidence[] {
        const shown = new Set(lines);
        const compare = (line: number, column: number, otherLine: number, otherColumn: number): number => line - otherLine || column - otherColumn;
        return evidence.filter((item) => {
            const region = item.region ?? item.enclosingRegion;
            if (region === undefined || !PatternEdits.lines([item], null).some((line) => shown.has(line))) return false;
            if (window === undefined) return true;
            const startsBeforeEnd = compare(region.startLine, region.startColumn, window.endLine, window.endColumn) < 0;
            const endsAfterStart = compare(region.endLine, region.endColumn, window.startLine, window.startColumn) > 0;
            const point = region.startLine === region.endLine && region.startColumn === region.endColumn;
            return point
                ? compare(region.startLine, region.startColumn, window.startLine, window.startColumn) >= 0
                    && compare(region.startLine, region.startColumn, window.endLine, window.endColumn) <= 0
                : startsBeforeEnd && endsAfterStart;
        });
    }

    // {§zero-width-column-one-insert} Selection consumes evidence; it never matches again.
    static spans(evidence: readonly MatchEvidence[], bounds: TextRegion | null): TextRegion[] {
        const compare = (line: number, column: number, otherLine: number, otherColumn: number): number => line - otherLine || column - otherColumn;
        return evidence.flatMap(({ region }) => region === undefined ? [] : [region])
            .filter((region) => bounds === null || (
                compare(region.startLine, region.startColumn, bounds.startLine, bounds.startColumn) >= 0
                && compare(region.endLine, region.endColumn, bounds.endLine, bounds.endColumn) <= 0
            ))
            .toSorted((left, right) => compare(left.startLine, left.startColumn, right.startLine, right.startColumn)
                || compare(left.endLine, left.endColumn, right.endLine, right.endColumn));
    }

    static #isValidJsonValue(raw: string): boolean {
        try {
            JSON.parse(raw);
            return true;
        } catch {
            return false;
        }
    }

    static replacements(
        spans: readonly TextRegion[],
        body: string,
        context?: { readonly content: string; readonly mimetype: string; readonly dialect: MatcherBody["dialect"] },
    ): PatternEdit[] {
        const quoteJsonStrings = context !== undefined
            && context.mimetype === "application/json"
            && (context.dialect === "jsonpath" || context.dialect === "xpath")
            && body.length > 0
            && !PatternEdits.#isValidJsonValue(body);
        const coordinates = quoteJsonStrings ? new TextCoordinates(context.content) : null;
        return spans.map(({ startLine, startColumn, endLine, endColumn }) => {
            let effectiveBody = body;
            if (coordinates !== null && context !== undefined) {
                const slice = context.content.slice(
                    coordinates.offsetAtPosition(startLine, startColumn),
                    coordinates.offsetAtPosition(endLine, endColumn),
                );
                if (slice.length >= 2 && slice.startsWith('"') && slice.endsWith('"')) {
                    effectiveBody = JSON.stringify(body);
                }
            }
            return {
                marker: { marks: [startLine, startColumn, endLine, endColumn] as [number, number, number, number] },
                body: effectiveBody,
            };
        });
    }

    static text(content: string, spans: readonly TextRegion[]): string {
        const coordinates = new TextCoordinates(content);
        return spans.map(({ startLine, startColumn, endLine, endColumn }) => content.slice(
            coordinates.offsetAtPosition(startLine, startColumn),
            coordinates.offsetAtPosition(endLine, endColumn),
        )).join("");
    }

    // Every line an edit's marker covers: the one line of a line deletion, or a region's span.
    static touchedLines(edits: readonly PatternEdit[]): number[] {
        return PatternEdits.lines(edits.map(({ marker: { marks } }) => ({ region: {
            startLine: marks[0], startColumn: marks[1] ?? 1,
            endLine: marks[2] ?? marks[0], endColumn: marks[3] ?? 1,
        } })), null);
    }

    // {§zero-width-column-one-insert} Resolve scopes through the existing text algebra.
    static bounds(marks: readonly number[] | undefined, content: string): TextRegion | null | { readonly error: string } {
        if (marks === undefined || marks.length === 0) return null;
        if (marks.length === 1 && marks[0] <= 0) return { error: "A pattern range selects source text, not a prepend or append position." };
        const selected = Slicer.textReplacement(content, { marks: [marks[0], ...marks.slice(1)] }, "");
        if ("error" in selected) return selected;
        const region = TextCoordinates.regionFromOffsets(content, selected.start, selected.end);
        if (region === null) throw new Error("A resolved text scope has no source coordinates.");
        return region;
    }

    // The landed batch as one operation result: `matched` spans, the first span's receipt, and
    // the last span's effect as `last` when there is more than one.
    static compactReceipt(result: DispatchResult, matched: number): DispatchResult {
        const { editReceipt, merges: _merges, applied: _applied, ...fields } = result as DispatchResult & { merges?: unknown; applied?: unknown };
        if (editReceipt === undefined || editReceipt === null) return { ...fields, matched };
        const receipt = assertEditBatchReceipt(editReceipt);
        const count = "disposition" in receipt ? receipt.superseded.length : receipt.effects.length;
        if (count === 0) return { ...fields, matched };
        const compactedBatch = !("disposition" in receipt) && receipt.effects.length > 2
            ? { ...receipt, effects: [receipt.effects[0], receipt.effects[receipt.effects.length - 1]] }
            : receipt;
        const first = projectEditReceipt(compactedBatch, 0);
        const last = matched > 1 && !("disposition" in compactedBatch) && compactedBatch.effects.length > 1
            ? compactedBatch.effects[compactedBatch.effects.length - 1]
            : undefined;
        const attrs = isRecord(fields.attrs)
            ? {
                ...fields.attrs,
                ...(Object.hasOwn(fields.attrs, "editReceipt") ? { editReceipt: compactedBatch } : {}),
                patternMatched: matched,
            }
            : fields.attrs;
        return {
            ...fields,
            ...(attrs === undefined ? {} : { attrs }),
            matched,
            receipt: first,
            ...(last === undefined ? {} : { last }),
        };
    }
}
