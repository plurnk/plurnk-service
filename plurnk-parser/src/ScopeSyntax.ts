import { PlurnkParseError, type LineMarker, type Position, type TextLineMarker } from "@plurnk/plurnk-contracts";

const VALID_NUMERIC_SCOPE = /^<-?[0-9]+(?:\.[0-9]+)?(?:(?:,\s?|-)-?[0-9]+(?:\.[0-9]+)?)*>$/u;
const VALID_RELATIVE_SCOPE = /^<([0-9]+), ?\+([0-9]+)>$/u;
const VALID_TEXT_SCOPE = /^(?:[1-9][0-9]*)?<(?:-?[0-9]+(?:\.[0-9]+)?|@[0-9A-Za-z]{5}(?:[+-][0-9]+)?|@[0-9]{1,4})(?:(?:,\s?|-)(?:-?[0-9]+(?:\.[0-9]+)?|\+[0-9]+|@[0-9A-Za-z]{5}(?:[+-][0-9]+)?|@[0-9]{1,4}))*>$/u;

const OFFSET_RECOVERY = 'range: "1,50"';
const COLON_OFFSET_RECOVERY = 'range: "1,1,1,10"';

const scopeRecovery = (raw: string): string =>
    raw.includes(":") ? COLON_OFFSET_RECOVERY : OFFSET_RECOVERY;

const atLeastOne = <T>(values: T[]): values is [T, ...T[]] => values.length > 0;
const isDigit = (c: string | undefined): boolean => c !== undefined && c >= "0" && c <= "9";

const stripBoundaryCommas = (s: string): string =>
    s.replace(/^,+|,+$/gu, "").trim();

// {§parse-recovery} (#1723): model-tier JSON closing-brace transposition inside range strings (`"200,250}"`).
const stripTrailingModelBraces = (raw: string, modelTier: boolean): string => {
    if (!modelTier) return raw;
    const trimmed = raw.trim();
    if (trimmed.includes("{") || !/\}+$/u.test(trimmed)) return raw;
    return trimmed.replace(/\}+$/u, "").trim();
};

const wrapScope = (raw: string, modelTier = false, mutatingTarget = false): string => {
    const trimmed = raw.trim();
    if (modelTier && !mutatingTarget && /^(?:\*|all)$/iu.test(trimmed)) {
        return "<1,-1>";
    }
    const pythonTailSlice = /^\[?\s*(-[1-9][0-9]*)\s*:\s*\]?$/u.exec(trimmed);
    if (pythonTailSlice !== null) {
        return `<${pythonTailSlice[1]},-1>`;
    }
    const pythonHeadSlice = /^\[?\s*:\s*([1-9][0-9]*)\s*\]?$/u.exec(trimmed);
    if (pythonHeadSlice !== null) {
        return `<1,${pythonHeadSlice[1]}>`;
    }
    const linesCount = /^([1-9][0-9]*)\s+lines?$/iu.exec(trimmed);
    if (linesCount !== null) {
        return `<1,${linesCount[1]}>`;
    }
    const literalLInsert = /^<?L,?\s*([1-9][0-9]*),\s*L,?\s*\1>?$/iu.exec(trimmed);
    if (literalLInsert !== null) {
        return `<${literalLInsert[1]},1,${literalLInsert[1]},1>`;
    }
    const singleL = /^<?L([1-9][0-9]*)>?$/iu.exec(trimmed);
    if (singleL !== null) {
        return `<${singleL[1]}>`;
    }
    const rangeL = /^<?L([1-9][0-9]*)\s*(?:,|-)\s*L?([1-9][0-9]*)>?$/iu.exec(trimmed);
    if (rangeL !== null) {
        return `<${rangeL[1]},${rangeL[2]}>`;
    }
    const hashLineRange = /^#([1-9][0-9]*(?:\s*(?:,|-)\s*[1-9][0-9]*)?)$/u.exec(trimmed);
    if (hashLineRange !== null) {
        return `<${stripBoundaryCommas(hashLineRange[1])}>`;
    }
    const trailingAtNumeric = /^<?(-?[0-9]+(?:\s*(?:,|-)\s*-?[0-9]+)*)@>?$/u.exec(trimmed);
    if (trailingAtNumeric !== null) {
        return `<${stripBoundaryCommas(trailingAtNumeric[1])}>`;
    }
    const missingSecondAt = /^<?(@[0-9A-Za-z]{5}(?:[+-][0-9]+)?)\s*(,|-)\s*((?=[0-9A-Za-z]*[A-Za-z])[0-9A-Za-z]{5}(?:[+-][0-9]+)?)>?$/u.exec(trimmed);
    if (missingSecondAt !== null) {
        return `<${missingSecondAt[1]}${missingSecondAt[2]}@${missingSecondAt[3]}>`;
    }
    if (trimmed.startsWith("<") && trimmed.endsWith(">")) {
        return `<${stripBoundaryCommas(trimmed.slice(1, -1))}>`;
    }
    const prefixed = /^([1-9][0-9]*)<([\s\S]*)>$/u.exec(trimmed);
    if (prefixed !== null) {
        return `${prefixed[1]}<${stripBoundaryCommas(prefixed[2])}>`;
    }
    return `<${stripBoundaryCommas(trimmed)}>`;
};

const unwrapScope = (text: string): string =>
    text.startsWith("<") && text.endsWith(">") ? text.slice(1, -1) : text;

// Scans range coordinates into ordered numeric components. Separators are `,`
// (with an optional space) or `-`; a `-` immediately starting a component is its
// sign, not a separator. The operation owner assigns roles. {§matcher-prefix-claims}
export const parseLineMarker = (raw: string, position: Position = { line: 0, column: 0 }, modelTier = false): LineMarker => {
    const candidate = stripTrailingModelBraces(raw, modelTier);
    const text = wrapScope(candidate, modelTier, false);
    if (!VALID_NUMERIC_SCOPE.test(text)) {
        throw new PlurnkParseError(position.line, position.column, "visitor",
            `Invalid range ${JSON.stringify(raw)}.`, "error", scopeRecovery(raw));
    }
    const inner = text.slice(1, -1);
    const marks: number[] = [];
    let i = 0;
    while (i < inner.length) {
        let j = i;
        if (inner[j] === "-") j++;
        while (isDigit(inner[j])) j++;
        if (inner[j] === "." && isDigit(inner[j + 1])) {
            j++;
            while (isDigit(inner[j])) j++;
        }
        marks.push(Number.parseFloat(inner.slice(i, j)));
        i = j;
        if (inner[i] === ",") {
            i++;
            if (inner[i] === " ") i++;
        } else if (inner[i] === "-") {
            i++;
        } else {
            break;
        }
    }
    if (!atLeastOne(marks)) throw new Error("a line marker names at least one mark");
    return { marks };
};

// {§matcher-prefix-claims} {§reno}: normalize authored numeric ranges before anchors resolve.
export const parseRangeMarker = (
    raw: string,
    position: Position = { line: 0, column: 0 },
    modelTier = false,
    mutatingTarget = false,
): LineMarker => {
    const candidate = stripTrailingModelBraces(raw, modelTier);
    const text = wrapScope(candidate, modelTier, mutatingTarget);
    const inner = unwrapScope(text);
    const relative = VALID_RELATIVE_SCOPE.exec(text);
    if (relative === null && (text.includes("+") || !VALID_NUMERIC_SCOPE.test(text))) {
        throw new PlurnkParseError(position.line, position.column, "visitor",
            `Invalid range ${JSON.stringify(raw)}.`, "error", scopeRecovery(raw));
    }
    const marker = relative === null ? parseLineMarker(text, position)
        : { marks: [Number(relative[1]), Number(relative[2])] as [number, number] };
    if (
        relative === null
        && marker.marks.length === 2
        && Number.isSafeInteger(marker.marks[0])
        && marker.marks[0] > 0
        && marker.marks[1] === 0
    ) {
        return { marks: [marker.marks[0], 1, marker.marks[0], 1] };
    }
    if (
        relative === null
        && marker.marks.length === 4
        && Number.isSafeInteger(marker.marks[0])
        && marker.marks[0] > 0
        && marker.marks[1] === 0
        && marker.marks[2] === marker.marks[0]
        && marker.marks[3] === 0
    ) {
        return { marks: [marker.marks[0], 1, marker.marks[0], 1] };
    }
    if (
        modelTier
        && relative === null
        && marker.marks.length === 2
        && marker.marks[0] === 0
        && (
            marker.marks[1] === -1
            || (!mutatingTarget && Number.isSafeInteger(marker.marks[1]) && marker.marks[1] >= 1)
        )
    ) {
        return { marks: [1, marker.marks[1]] };
    }
    if (
        modelTier
        && mutatingTarget
        && relative === null
        && marker.marks.length === 2
        && marker.marks[0] === -1
        && marker.marks[1] === 0
    ) {
        return { marks: [-1] };
    }
    if (
        modelTier
        && mutatingTarget
        && relative === null
        && marker.marks.length === 2
        && Number.isSafeInteger(marker.marks[0])
        && marker.marks[0] > 1
        && marker.marks[1] === 1
    ) {
        return { marks: [marker.marks[0], 1, marker.marks[0], 1] };
    }
    if (
        modelTier
        && mutatingTarget
        && relative === null
        && marker.marks.length === 2
        && Number.isSafeInteger(marker.marks[0])
        && marker.marks[0] > 1
        && marker.marks[1] === -marker.marks[0]
    ) {
        return { marks: [marker.marks[0]] };
    }
    if (
        modelTier
        && mutatingTarget
        && relative === null
        && marker.marks.length === 3
        && Number.isSafeInteger(marker.marks[0])
        && marker.marks[0] > 0
        && (marker.marks[1] === 1 || marker.marks[1] === 0)
        && marker.marks[2] === marker.marks[0]
    ) {
        return { marks: [marker.marks[0], 1, marker.marks[0], 1] };
    }
    const [start, end] = marker.marks;
    const count = marker.marks.length === 2 && Number.isInteger(start) && end !== undefined
        && Number.isInteger(end) && start > 0 && end > 0 && end < start;
    if (relative === null && !count) return marker;
    if (start <= 0 || !Number.isSafeInteger(start) || !Number.isSafeInteger(end)) {
        throw new PlurnkParseError(position.line, position.column, "visitor",
            `Range ${JSON.stringify(inner)} requires a positive start and safe integer coordinates.`, "error", OFFSET_RECOVERY);
    }
    const last = start + (relative === null ? end - 1 : end);
    if (!Number.isSafeInteger(last)) {
        throw new PlurnkParseError(position.line, position.column, "visitor",
            `Range ${JSON.stringify(inner)} exceeds safe integer coordinates.`, "error", OFFSET_RECOVERY);
    }
    return { marks: [start, last] };
};

export const parseTextLineMarker = (
    raw: string,
    position: Position = { line: 0, column: 0 },
    modelTier = false,
    mutatingTarget = false,
): TextLineMarker => {
    const candidate = stripTrailingModelBraces(raw, modelTier);
    let marker = wrapScope(candidate, modelTier, mutatingTarget);
    if (!VALID_TEXT_SCOPE.test(marker) && /(?:<@[0-9A-Za-z]{5}(?:[+-][0-9]+)?>?|@[0-9A-Za-z]{5}(?:[+-][0-9]+)?>)/u.test(candidate)) {
        const stripped = candidate.trim().replace(/(?:[1-9][0-9]*)?<?(@[0-9A-Za-z]{5}(?:[+-][0-9]+)?)>?/gu, "$1");
        marker = wrapScope(stripped);
    }
    if (!VALID_TEXT_SCOPE.test(marker)) {
        throw new PlurnkParseError(position.line, position.column, "visitor",
            `Invalid range ${JSON.stringify(raw)}.`, "error", scopeRecovery(raw));
    }
    // {§parse-recovery} — `42<@abcde>` is the displayed row prefix copied whole: the
    // range is the anchor and the digits are dropped.
    const prefixed = /^([1-9][0-9]*)(<[\s\S]*)$/u.exec(marker);
    const text = prefixed === null ? marker : prefixed[2];
    if (!text.includes("@")) {
        return parseRangeMarker(unwrapScope(text), position, modelTier, mutatingTarget);
    }
    const inner = text.slice(1, -1);
    const components: string[] = [];
    let cursor = 0;
    while (cursor < inner.length) {
        const match = /^(@[0-9A-Za-z]{5}(?:[+-][0-9]+)?|@[0-9]{1,4}|\+[0-9]+|-?[0-9]+(?:\.[0-9]+)?)/u.exec(inner.slice(cursor));
        if (match === null) break;
        components.push(match[1]);
        cursor += match[1].length;
        if (inner[cursor] === ",") {
            cursor += 1;
            if (inner[cursor] === " ") cursor += 1;
        } else if (inner[cursor] === "-") {
            cursor += 1;
        } else {
            break;
        }
    }
    const marks = components.map((component) => {
        // {§expression-boundaries} — `@210` is the line number 210 with the anchor's sigil, not a hash.
        if (/^@[0-9]{1,4}$/u.test(component)) {
            return Number.parseInt(component.slice(1), 10);
        }
        return component.startsWith("@") ? component : Number.parseFloat(component);
    });
    // {§op-methods-op-dispatch} — anchor-bearing ranges retain their offsets, never count recovery.
    for (const [index, component] of components.entries()) {
        if (!component.startsWith("+")) continue;
        const base = /^(@[0-9A-Za-z]{5})([+-][0-9]+)?$/u.exec(String(marks[index - 1] ?? ""));
        if (base === null) {
            throw new PlurnkParseError(position.line, position.column, "visitor",
                `Invalid range ${JSON.stringify(unwrapScope(text))}.`, "error", OFFSET_RECOVERY);
        }
        const offset = Number(base[2] ?? 0) + Number(component.slice(1));
        marks[index] = offset === 0 ? base[1] : `${base[1]}${offset > 0 ? "+" : ""}${offset}`;
    }
    if (marks.length === 2 && typeof marks[0] === "string" && marks[0].startsWith("@") && marks[1] === 0) {
        return { marks: [marks[0], 1, marks[0], 1] };
    }
    if (
        marks.length === 4
        && typeof marks[0] === "string" && marks[0].startsWith("@")
        && marks[1] === 0
        && marks[2] === marks[0]
        && marks[3] === 0
    ) {
        return { marks: [marks[0], 1, marks[0], 1] };
    }
    if (marks.length === 2 && typeof marks[0] === "string" && marks[0].startsWith("@") && marks[1] === 1) {
        if (modelTier) {
            return { marks: [marks[0], 1, marks[0], 1] };
        }
        throw new PlurnkParseError(
            position.line,
            position.column,
            "visitor",
            `Invalid range ${JSON.stringify(raw)}.`,
            "error",
            `range: "${marks[0]},1,${marks[0]},1"`,
        );
    }
    if (
        marks.length === 3
        && typeof marks[0] === "string" && marks[0].startsWith("@")
        && typeof marks[1] === "string" && marks[1].startsWith("@")
        && typeof marks[2] === "number"
    ) {
        if (
            modelTier
            && mutatingTarget
            && marks[0] === marks[1]
            && (marks[2] === 1 || marks[2] === 0)
        ) {
            return { marks: [marks[0], 1, marks[0], 1] };
        }
        const reordered: [string, number, string] = [marks[0], marks[2], marks[1]];
        return { marks: reordered };
    }
    if (
        modelTier
        && mutatingTarget
        && marks.length === 3
        && typeof marks[0] === "string" && marks[0].startsWith("@")
        && (marks[1] === 1 || marks[1] === 0)
        && marks[2] === marks[0]
    ) {
        return { marks: [marks[0], 1, marks[0], 1] };
    }
    if (
        marks.length === 4
        && typeof marks[0] === "string" && marks[0].startsWith("@")
        && typeof marks[1] === "string" && marks[1].startsWith("@")
        && typeof marks[2] === "number"
        && typeof marks[3] === "number"
    ) {
        const reordered: [string, number, string, number] = [marks[0], marks[2], marks[1], marks[3]];
        return { marks: reordered };
    }
    if (!atLeastOne(marks)) throw new Error("an anchor marker names at least one mark");
    return { marks };
};
