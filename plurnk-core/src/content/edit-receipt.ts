import { createHash } from "node:crypto";
import LineAnchors from "./line-anchors.ts";
import { InvalidOperationResultError, isRecord, isSafeInteger } from "@plurnk/plurnk-contracts";
import type { LineMarker } from "@plurnk/plurnk-contracts";
import {
    Slicer,
    type AppliedEditBatchReceipt,
    type EditBatchReceipt,
    type EditEffectReceipt,
    type EditReceipt,
    type EditReceiptUnit,
    type ParseIssueTransition,
    type ReviewerReplacementEditBatchReceipt,
    type SchemeResult,
} from "@plurnk/plurnk-schemes";
import ScopeFormat from "./scope-format.ts";
import { TextCoordinates } from "@plurnk/plurnk-mimetypes/runtime";
import { Knob } from "@plurnk/plurnk-meta";
import Results from "../core/results.ts";

const rawLineSegments = (text: string): string[] => {
    if (text.length === 0) return [];
    const lines: string[] = [];
    let start = 0;
    for (let i = 0; i < text.length; i += 1) {
        if (text.charCodeAt(i) === 10) {
            lines.push(text.slice(start, i + 1));
            start = i + 1;
        }
    }
    if (start < text.length) lines.push(text.slice(start));
    return lines;
};

// {§env-delta} — render the net changed region in the
// materialized body, with one-based line numbers and bounded surrounding lines.
// O(N) common-prefix/common-suffix scan avoids quadratic Myers diff stalls on large files (#668).
export const editedSpan = (original: string, updated: string, context = 2): string => {
    const updatedLines = rawLineSegments(updated);
    if (updatedLines.length === 0) return "";
    const originalLines = rawLineSegments(original);
    let prefix = 0;
    const minLen = Math.min(originalLines.length, updatedLines.length);
    while (prefix < minLen && originalLines[prefix] === updatedLines[prefix]) {
        prefix += 1;
    }
    let suffix = 0;
    const maxSuffix = minLen - prefix;
    while (
        suffix < maxSuffix
        && originalLines[originalLines.length - 1 - suffix] === updatedLines[updatedLines.length - 1 - suffix]
    ) {
        suffix += 1;
    }
    let lo = prefix;
    let hi = updatedLines.length - 1 - suffix;
    if (lo > hi) { lo = 0; hi = updatedLines.length - 1; }  // pure deletion or identical → whole
    const start = Math.max(0, lo - context);
    const end = Math.min(updatedLines.length - 1, hi + context);
    const out: string[] = [];
    for (let i = start; i <= end; i += 1) {
        const segment = updatedLines[i];
        const line = segment.endsWith("\n") ? segment.slice(0, -1) : segment;
        out.push(`${i + 1}:${line}`);
    }
    return out.join("\n");
};

// {§edit} — current-state failure, without inferring earlier validity,
// another writer, or fault from a failed precondition.
export class EditCollision {
    static result(target: string): SchemeResult;
    static result<F extends Readonly<Record<string, unknown>>>(
        target: string,
        fields: F,
        extensions?: Readonly<Record<string, unknown>>,
    ): SchemeResult & F;
    static result(
        target: string,
        fields: Readonly<Record<string, unknown>> = {},
        extensions: Readonly<Record<string, unknown>> = {},
    ): SchemeResult {
        return Results.failure(
            "engine:edit",
            "edit-collision",
            409,
            "edit collided with the current resource state.",
            fields,
            {
                target,
                retryable: false,
                ...extensions,
            },
        );
    }
}

export interface ReceiptEdit {
    readonly marker: LineMarker;
    readonly body: string;
}

export type {
    AppliedEditBatchReceipt,
    EditBatchReceipt,
    EditReceipt,
    ParseIssueTransition,
    ReviewerReplacementEditBatchReceipt,
} from "@plurnk/plurnk-schemes";

export type ResourceEffectAction = "create" | "update" | "delete";

export interface ResourceEffect {
    readonly target: string;
    readonly action: ResourceEffectAction;
    readonly receipt?: EditReceipt;
}

interface EffectWithContextRange extends EditEffectReceipt {
    readonly resultStartLine: number;
    readonly resultEndLine: number;
}

const receiptRecord = (value: unknown, label: string): Record<string, unknown> => {
    if (!isRecord(value)) throw new InvalidOperationResultError(`${label} must be an object.`);
    return value;
};

const exactFields = (
    record: Record<string, unknown>,
    fields: readonly string[],
    label: string,
): void => {
    const allowed = new Set(fields);
    const unexpected = Object.keys(record).find((field) => !allowed.has(field));
    if (unexpected !== undefined) {
        throw new InvalidOperationResultError(
            `${label} contains unexpected field ${JSON.stringify(unexpected)}.`,
        );
    }
    const missing = fields.find((field) => !Object.hasOwn(record, field));
    if (missing !== undefined) {
        throw new InvalidOperationResultError(
            `${label} is missing field ${JSON.stringify(missing)}.`,
        );
    }
};

const assertExtent = (value: unknown, field: string): void => {
    if (!isSafeInteger(value) || value < 0) {
        throw new InvalidOperationResultError(
            `EDIT receipt ${field} must be a non-negative safe integer.`,
        );
    }
};

const assertParseIssueCount = (value: unknown, field: "before" | "after"): void => {
    if (!isSafeInteger(value) || value < 0) {
        throw new InvalidOperationResultError(
            `EDIT receipt parseIssues ${field} must be a non-negative safe integer.`,
        );
    }
};

// Each check below is an assertion function: after it returns, the value is the receipt it names, because the function
// checked every field the shape has ({§edit-result-receipt-projection}).
function assertParseIssues(value: unknown): asserts value is ParseIssueTransition {
    const transition = receiptRecord(value, "EDIT receipt parseIssues");
    exactFields(transition, ["before", "after"], "EDIT receipt parseIssues");
    assertParseIssueCount(transition.before, "before");
    assertParseIssueCount(transition.after, "after");
    if (transition.before === 0 && transition.after === 0) {
        throw new InvalidOperationResultError(
            "EDIT receipt parseIssues must be omitted when both counts are zero.",
        );
    }
}

export const EDIT_NOOP_DETAIL = "No change: edit body matches the selected content.";

const receiptFields = (
    receipt: Record<string, unknown>,
    tail: readonly string[],
): string[] => [
    "revision",
    "unit",
    "before",
    "after",
    ...(Object.hasOwn(receipt, "parseIssues") ? ["parseIssues"] : []),
    ...tail,
];

function assertEffectReceipt(value: unknown): asserts value is EditEffectReceipt {
    const effect = receiptRecord(value, "EDIT effect receipt");
    // {§edit-result-receipt-projection} — optional: present only on a pure deletion.
    const { removedText, ...exact } = effect;
    exactFields(
        exact,
        ["requested", "source", "result", "removed", "inserted", "context"],
        "EDIT effect receipt",
    );
    if (removedText !== undefined && typeof removedText !== "string") {
        throw new InvalidOperationResultError("EDIT effect receipt removedText must be a string.");
    }
    for (const field of ["requested", "source", "result", "context"] as const) {
        if (typeof effect[field] !== "string") {
            throw new InvalidOperationResultError(
                `EDIT effect receipt ${field} must be a string.`,
            );
        }
    }
    assertExtent(effect.removed, "removed");
    assertExtent(effect.inserted, "inserted");
}

const assertReceiptHead = (
    receipt: Record<string, unknown>,
    label: string,
): void => {
    if (typeof receipt.revision !== "string" || !/^[a-f0-9]{64}$/.test(receipt.revision)) {
        throw new InvalidOperationResultError(`${label} revision must be a lowercase SHA-256 digest.`);
    }
    if (receipt.unit !== "lines" && receipt.unit !== "codePoints") {
        throw new InvalidOperationResultError(`${label} unit must be 'lines' or 'codePoints'.`);
    }
    assertExtent(receipt.before, "before");
    assertExtent(receipt.after, "after");
    if (Object.hasOwn(receipt, "parseIssues")) assertParseIssues(receipt.parseIssues);
};

function checkEditReceipt(value: unknown): asserts value is EditReceipt {
    const receipt = receiptRecord(value, "EDIT receipt");
    if (receipt.disposition === "superseded") {
        exactFields(
            receipt,
            Object.hasOwn(receipt, "replacement")
                ? receiptFields(receipt, ["disposition", "requested", "replacement"])
                : receiptFields(receipt, ["disposition", "requested"]),
            "EDIT receipt",
        );
        assertReceiptHead(receipt, "EDIT receipt");
        if (typeof receipt.requested !== "string" || receipt.requested.length === 0) {
            throw new InvalidOperationResultError(
                "A superseded EDIT receipt requested marker must be a non-empty string.",
            );
        }
        if (Object.hasOwn(receipt, "replacement")) assertEffectReceipt(receipt.replacement);
        return;
    }
    exactFields(receipt, receiptFields(receipt, ["effect"]), "EDIT receipt");
    assertReceiptHead(receipt, "EDIT receipt");
    assertEffectReceipt(receipt.effect);
}

export const assertEditReceipt = (value: unknown): EditReceipt => {
    checkEditReceipt(value);
    return value;
};

function checkEditBatchReceipt(value: unknown): asserts value is EditBatchReceipt {
    const receipt = receiptRecord(value, "EDIT batch receipt");
    if (receipt.disposition === "reviewer-replaced") {
        exactFields(
            receipt,
            receiptFields(receipt, ["disposition", "superseded", "replacement"]),
            "EDIT batch receipt",
        );
        assertReceiptHead(receipt, "EDIT batch receipt");
        if (
            !Array.isArray(receipt.superseded)
            || receipt.superseded.length === 0
            || receipt.superseded.some((requested) => typeof requested !== "string" || requested.length === 0)
        ) {
            throw new InvalidOperationResultError(
                "A reviewer-replaced EDIT batch receipt superseded list must contain non-empty requested markers.",
            );
        }
        assertEffectReceipt(receipt.replacement);
        return;
    }
    exactFields(receipt, receiptFields(receipt, ["effects"]), "EDIT batch receipt");
    assertReceiptHead(receipt, "EDIT batch receipt");
    if (!Array.isArray(receipt.effects) || receipt.effects.length === 0) {
        throw new InvalidOperationResultError("EDIT batch receipt effects must be a non-empty array.");
    }
    for (const effect of receipt.effects) assertEffectReceipt(effect);
}

export const assertEditBatchReceipt = (value: unknown): EditBatchReceipt => {
    checkEditBatchReceipt(value);
    return value;
};

export const assertResourceEffects = (value: unknown): readonly ResourceEffect[] => {
    if (!Array.isArray(value) || value.length === 0) {
        throw new InvalidOperationResultError("Resource effects must be a non-empty array.");
    }
    for (const candidate of value) {
        const effect = receiptRecord(candidate, "Resource effect");
        const fields = Object.hasOwn(effect, "receipt")
            ? ["target", "action", "receipt"]
            : ["target", "action"];
        exactFields(effect, fields, "Resource effect");
        if (typeof effect.target !== "string" || effect.target.length === 0) {
            throw new InvalidOperationResultError("Resource effect target must be a non-empty string.");
        }
        if (
            effect.action !== "create"
            && effect.action !== "update"
            && effect.action !== "delete"
        ) {
            throw new InvalidOperationResultError(
                "Resource effect action must be 'create', 'update', or 'delete'.",
            );
        }
        if (Object.hasOwn(effect, "receipt")) {
            if (effect.action === "delete") {
                throw new InvalidOperationResultError(
                    "Only a created or updated resource effect may carry a text receipt.",
                );
            }
            const receipt = assertEditReceipt(effect.receipt);
            if (effect.action === "create" && receipt.before !== 0) {
                throw new InvalidOperationResultError(
                    "A created resource effect receipt must have a before extent of zero.",
                );
            }
        }
    }
    return value as readonly ResourceEffect[];
};

export const projectEditReceipt = (receipt: EditBatchReceipt, index: number): EditReceipt => {
    const exact = assertEditBatchReceipt(receipt);
    if ("disposition" in exact) {
        const requested = exact.superseded[index];
        if (requested === undefined) throw new Error(`EDIT receipt has no superseded request at index ${index}`);
        return {
            revision: exact.revision,
            unit: exact.unit,
            before: exact.before,
            after: exact.after,
            ...(exact.parseIssues === undefined ? {} : { parseIssues: exact.parseIssues }),
            disposition: "superseded",
            requested,
            ...(index === 0 ? { replacement: exact.replacement } : {}),
        };
    }
    const effect = exact.effects[index];
    if (effect === undefined) throw new Error(`EDIT receipt has no effect at index ${index}`);
    return {
        revision: exact.revision,
        unit: exact.unit,
        before: exact.before,
        after: exact.after,
        ...(exact.parseIssues === undefined ? {} : { parseIssues: exact.parseIssues }),
        effect,
    };
};

const splitLines = (content: string): string[] => {
    if (content.length === 0) return [];
    const lines = content.split(/\r\n|\r|\n/);
    if (/[\r\n]$/.test(content)) lines.pop();
    return lines;
};

const emptyLineScope = (content: string, line: number): string => {
    const coordinates = new TextCoordinates(content);
    const offset = coordinates.logicalLines()[line - 1]?.start ?? content.length;
    const region = coordinates.regionFromOffsets(offset, offset);
    if (region === null) throw new Error("An EDIT join must have an exact text coordinate.");
    return ScopeFormat.region(region);
};

const sourceLineRange = (
    marker: LineMarker,
    total: number,
): { start: number; end: number; removed: number } => {
    const first = marker.marks[0];
    const last = marker.marks[1];
    if (last !== undefined) {
        if (first < 1) throw new Error(`EDIT receipt range <${first},${last}> reached settlement; the slicer refuses a range starting below 1 ({§slicer-text-algebra}).`);
        const end = last === -1 ? total : last;
        return { start: first, end, removed: Math.max(0, end - first + 1) };
    }
    if (first === 0) return { start: 1, end: 0, removed: 0 };
    if (first === -1) return { start: total + 1, end: total, removed: 0 };
    if (!Number.isInteger(first)) throw new Error("Whole-line EDIT receipts require integer coordinates.");
    return { start: first, end: first, removed: 1 };
};

const lineEffects = (
    original: string,
    updated: string,
    edits: readonly ReceiptEdit[],
): EffectWithContextRange[] => {
    const before = splitLines(original);
    let offset = 0;
    const effects = Array.from({ length: edits.length }, (): EffectWithContextRange | undefined => undefined);
    edits
        .map((edit, index) => ({
            edit,
            index,
            source: sourceLineRange(edit.marker, before.length),
        }))
        .toSorted((left, right) => left.source.start - right.source.start)
        .forEach(({ edit, index, source }) => {
            const inserted = splitLines(edit.body).length;
            const resultStart = source.start + offset;
            const resultEnd = inserted === 0
                ? resultStart - 1
                : resultStart + inserted - 1;
            offset += inserted - source.removed;
            effects[index] = {
                requested: ScopeFormat.marker(edit.marker),
                source: source.removed === 0
                    ? emptyLineScope(original, source.start)
                    : ScopeFormat.lines(source.start, source.end),
                result: resultEnd < resultStart
                    ? emptyLineScope(updated, resultStart)
                    : ScopeFormat.lines(resultStart, resultEnd),
                removed: source.removed,
                inserted,
                context: "",
                ...(inserted === 0 && source.removed > 0 ? { removedText: removedTextOf(before.slice(source.start - 1, source.end)) } : {}),
                resultStartLine: resultStart,
                resultEndLine: Math.max(resultStart, resultEnd),
            };
        });
    return effects.map((effect, index) => {
        if (effect === undefined) throw new Error(`EDIT receipt calculation omitted effect ${index}`);
        return effect;
    });
};

// {§edit-result-receipt-projection} — a pure deletion's removed lines ride its receipt so it can be
// undone from what the model already sees; long spans are cut, not dropped.
const removedTextOf = (lines: readonly string[]): string => {
    const shown = Knob.integer("PLURNK_SERVICE_EDIT_RECEIPT_REMOVED_LINES", 0);
    return lines.length <= shown ? lines.join("\n") : `${lines.slice(0, shown).join("\n")}\n… ${lines.length - shown} more lines`;
};
interface CodePointTable {
    readonly coords: TextCoordinates;
    readonly lines: readonly ReturnType<typeof TextCoordinates.lines>[number][];
    readonly logicalLines: readonly ReturnType<typeof TextCoordinates.logicalLines>[number][];
    readonly codePointCount: number;
    readonly cpByJs: Int32Array;
    readonly jsByCp: Int32Array;
}

const buildCodePointTable = (content: string): CodePointTable => {
    const cpByJs = new Int32Array(content.length + 1);
    let cp = 0;
    for (let js = 0; js < content.length; ) {
        cpByJs[js] = cp;
        const code = content.codePointAt(js)!;
        const step = code > 0xffff ? 2 : 1;
        if (step === 2) cpByJs[js + 1] = cp;
        js += step;
        cp += 1;
    }
    cpByJs[content.length] = cp;
    const jsByCp = new Int32Array(cp + 1);
    let idx = 0;
    for (let js = 0; js < content.length; ) {
        jsByCp[idx] = js;
        const code = content.codePointAt(js)!;
        js += code > 0xffff ? 2 : 1;
        idx += 1;
    }
    jsByCp[cp] = content.length;
    const coords = new TextCoordinates(content);
    return {
        coords,
        lines: TextCoordinates.lines(content),
        logicalLines: coords.logicalLines(),
        codePointCount: cp,
        cpByJs,
        jsByCp,
    };
};

const codePointCount = (content: string): number => {
    let cp = 0;
    for (let js = 0; js < content.length; ) {
        js += content.codePointAt(js)! > 0xffff ? 2 : 1;
        cp += 1;
    }
    return cp;
};

const coordinateAt = (
    table: CodePointTable,
    codePoints: number,
): { line: number; column: number } => {
    const jsOffset = table.jsByCp[codePoints];
    const position = jsOffset === undefined ? null : table.coords.positionAtOffset(jsOffset);
    if (position === null) throw new Error("An EDIT boundary must have an exact text coordinate.");
    return position;
};

const codePointEffects = (
    original: string,
    updated: string,
    edits: readonly ReceiptEdit[],
    origTable = buildCodePointTable(original),
    updatedTable = buildCodePointTable(updated),
): EffectWithContextRange[] => {
    const effects = Array.from({ length: edits.length }, (): EffectWithContextRange | undefined => undefined);
    const slicerCache = { coords: origTable.coords, lines: origTable.lines, logicalLines: origTable.logicalLines };
    let offset = 0;
    edits
        .map((edit, index) => {
            const replacement = Slicer.textReplacement(
                original,
                edit.marker,
                edit.body,
                slicerCache,
            );
            if ("error" in replacement) {
                throw new Error(`EDIT receipt could not resolve ${ScopeFormat.marker(edit.marker)}: ${replacement.error}`);
            }
            return {
                edit,
                index,
                replacement,
                sourceStart: origTable.cpByJs[replacement.start],
                sourceEnd: origTable.cpByJs[replacement.end],
                inserted: codePointCount(replacement.body),
            };
        })
        .toSorted((left, right) => left.sourceStart - right.sourceStart)
        .forEach((effect) => {
            const removed = effect.sourceEnd - effect.sourceStart;
            const resultStart = effect.sourceStart + offset;
            const resultEnd = resultStart + effect.inserted;
            offset += effect.inserted - removed;
            const sourceStart = coordinateAt(origTable, effect.sourceStart);
            const sourceEnd = coordinateAt(origTable, effect.sourceEnd);
            const updatedStart = coordinateAt(updatedTable, resultStart);
            const updatedEnd = coordinateAt(updatedTable, resultEnd);
            effects[effect.index] = {
                requested: ScopeFormat.marker(effect.edit.marker),
                source: ScopeFormat.region({ startLine: sourceStart.line, startColumn: sourceStart.column, endLine: sourceEnd.line, endColumn: sourceEnd.column }),
                result: ScopeFormat.region({ startLine: updatedStart.line, startColumn: updatedStart.column, endLine: updatedEnd.line, endColumn: updatedEnd.column }),
                removed,
                inserted: effect.inserted,
                context: "",
                ...(effect.inserted === 0 && removed > 0
                    ? { removedText: removedTextOf(original.slice(origTable.jsByCp[effect.sourceStart], origTable.jsByCp[effect.sourceEnd]).split("\n")) }
                    : {}),
                resultStartLine: updatedStart.line,
                resultEndLine: updatedEnd.line,
            };
        });
    return effects.map((effect, index) => {
        if (effect === undefined) throw new Error(`EDIT receipt calculation omitted effect ${index}`);
        return effect;
    });
};

const contextRadius = (): number => Knob.integer("PLURNK_SERVICE_EDIT_RECEIPT_CONTEXT_LINES", 0);

// {§edit-result-receipt-projection} — with the resource's anchor identity, the resulting context
// renders exactly as a READ does (`@xxxxx L:text`), so the next batch can cite the landed
// lines by anchor without a READ. Without an identity it stays line-numbered.
const addContext = (
    effects: readonly EffectWithContextRange[],
    updated: string,
    identity?: string,
): EditEffectReceipt[] => {
    const lines = splitLines(updated);
    const radius = contextRadius();
    const anchors = identity === undefined ? null : LineAnchors.tokens(identity, updated);
    const width = LineAnchors.lineNumberWidth(updated);
    const prefix = (line: number): string => anchors === null
        ? `${line}:`
        : `${String(line).padStart(width)}<${anchors[line - 1]}>`;
    return effects.map((effect) => {
        const selected = new Set<number>();
        const addRange = (first: number, last: number): void => {
            for (
                let line = Math.max(1, first);
                line <= Math.min(lines.length, last);
                line += 1
            ) {
                selected.add(line);
            }
        };
        const firstChanged = effect.resultStartLine;
        const lastChanged = Math.max(firstChanged, effect.resultEndLine);
        addRange(firstChanged - radius, firstChanged - 1);
        if (effect.inserted > 0) {
            addRange(firstChanged, firstChanged + radius - 1);
            addRange(lastChanged - radius + 1, lastChanged);
            addRange(lastChanged + 1, lastChanged + radius);
        } else {
            addRange(firstChanged, firstChanged + radius - 1);
        }
        const context = [...selected]
            .toSorted((left, right) => left - right)
            .map((line) => `${prefix(line)}${lines[line - 1]}`);
        const {
            resultStartLine: _resultStartLine,
            resultEndLine: _resultEndLine,
            ...receipt
        } = effect;
        return {
            ...receipt,
            context: context.join("\n"),
        };
    });
};

export const editReceipt = (
    original: string,
    updated: string,
    edits: readonly ReceiptEdit[],
    parseIssues?: ParseIssueTransition,
    identity?: string,
    options?: { readonly boundaryOnly?: boolean },
): AppliedEditBatchReceipt => {
    if (parseIssues !== undefined) assertParseIssues(parseIssues);
    const unit: EditReceiptUnit = edits.some(({ marker }) => marker.marks.length === 4)
        ? "codePoints"
        : "lines";
    const origTable = unit === "codePoints" ? buildCodePointTable(original) : null;
    const updatedTable = unit === "codePoints" ? buildCodePointTable(updated) : null;
    const effects = origTable !== null && updatedTable !== null
        ? codePointEffects(original, updated, edits, origTable, updatedTable)
        : lineEffects(original, updated, edits);
    const retained = options?.boundaryOnly === true && effects.length > 2
        ? [effects[0], effects[effects.length - 1]]
        : effects;
    return {
        revision: createHash("sha256").update(updated).digest("hex"),
        unit,
        before: origTable !== null
            ? origTable.codePointCount
            : splitLines(original).length,
        after: updatedTable !== null
            ? updatedTable.codePointCount
            : splitLines(updated).length,
        ...(parseIssues === undefined ? {} : { parseIssues }),
        effects: addContext(retained, updated, identity),
    };
};

export const withEditReceiptParseIssues = (
    receipt: EditBatchReceipt,
    parseIssues: ParseIssueTransition | undefined,
): EditBatchReceipt => {
    if (parseIssues !== undefined) assertParseIssues(parseIssues);
    const exact = assertEditBatchReceipt(receipt);
    const { parseIssues: _prior, ...withoutPrior } = exact;
    return assertEditBatchReceipt({
        ...withoutPrior,
        ...(parseIssues === undefined ? {} : { parseIssues }),
    });
};

export const reviewerReplacementReceipt = (
    original: string,
    updated: string,
    authored: EditBatchReceipt,
    parseIssues?: ParseIssueTransition,
    identity?: string,
): ReviewerReplacementEditBatchReceipt => {
    const exact = assertEditBatchReceipt(authored);
    if ("disposition" in exact) {
        throw new InvalidOperationResultError(
            "A reviewer replacement cannot supersede an already replaced EDIT batch receipt.",
        );
    }
    const landed = editReceipt(
        original,
        updated,
        [{ marker: { marks: [1, -1] }, body: updated }],
        parseIssues,
        identity,
    );
    const replacement = landed.effects[0];
    if (replacement === undefined) {
        throw new Error("Reviewer replacement receipt omitted its landed effect.");
    }
    return {
        revision: landed.revision,
        unit: landed.unit,
        before: landed.before,
        after: landed.after,
        ...(landed.parseIssues === undefined ? {} : { parseIssues: landed.parseIssues }),
        disposition: "reviewer-replaced",
        superseded: exact.effects.map(({ requested }) => requested),
        replacement,
    };
};
