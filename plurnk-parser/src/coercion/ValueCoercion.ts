// {§reno} {§parse-recovery} Value, coordinate, header, actor, matcher, and selection coercions (#1901).
import {
    PlurnkParseError,
    isRecord,
    type LineMarker,
    type MatcherBody,
    type Position,
    type ResourceSelection,
    type SendBody,
    type TextLineMarker,
} from "@plurnk/plurnk-contracts";
import { workingCall } from "../ExpressionSerializer.ts";
import { foldRegexModifierFlags, isSlashLiteralCandidate, parseMatcher } from "../MatcherSyntax.ts";
import { parseLineMarker, parseRangeMarker, parseTextLineMarker } from "../ScopeSyntax.ts";
import { parsePath } from "../TargetSyntax.ts";
import { CORE_OP_MAP, PLURNK_RUNTIME_TOOLS, SELECTION_KEYS, isMultilineSlashRegexText } from "./KeySets.ts";
import { assertAllowedKeys } from "./KeyValidation.ts";

export const toStringValue = (value: unknown): string => {
    if (typeof value === "string") return value;
    if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") return String(value);
    if (value === null || value === undefined) return "";
    return JSON.stringify(value);
};

export const toSendBody = (raw: string): SendBody => {
    let json: unknown = null;
    try { json = JSON.parse(raw); } catch { /* best-effort */ }
    return { raw, json };
};

export const toHeaders = (value: unknown, pos: Position, modelTier = false): Record<string, string> | null => {
    if (value === undefined || value === null) return null;
    let candidate: unknown = value;
    if (modelTier) {
        if (candidate === false || (Array.isArray(candidate) && candidate.length === 0)) return null;
        if (typeof candidate === "string") {
            const trimmed = candidate.trim();
            if (trimmed === "") return null;
            if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
                try {
                    const parsed: unknown = JSON.parse(trimmed);
                    if (isRecord(parsed)) candidate = parsed;
                } catch {
                    // fall through to diagnostic
                }
            }
        }
    }
    if (!isRecord(candidate)) {
        throw new PlurnkParseError(pos.line, pos.column, "visitor", "`headers` must be an object mapping header names to string values.", "error",
            'headers: { "Authorization": "Bearer ..." }');
    }
    const entries = Object.entries(candidate);
    if (entries.length === 0) return null;
    const out: Record<string, string> = {};
    for (const [k, v] of entries) {
        if (typeof v !== "string") {
            throw new PlurnkParseError(pos.line, pos.column, "visitor", `Header \`${k}\` value must be a string.`, "error",
                'headers: { "Authorization": "Bearer ..." }');
        }
        out[k] = v;
    }
    return out;
};

export const toAttachments = (value: unknown, pos: Position): string[] | null => {
    if (value === undefined || value === null) return null;
    if (typeof value === "string") {
        const trimmed = value.trim();
        if (trimmed.length === 0) {
            throw new PlurnkParseError(pos.line, pos.column, "visitor", "`attachments` cannot contain an empty address.", "error",
                'attachments: ["path/to/file"]');
        }
        return [trimmed];
    }
    if (!Array.isArray(value)) {
        throw new PlurnkParseError(pos.line, pos.column, "visitor", "`attachments` must be an array of non-empty resource address strings.", "error",
            'attachments: ["path/to/file"]');
    }
    if (value.length === 0) return null;
    const out: string[] = [];
    for (const item of value) {
        if (typeof item !== "string" || item.trim().length === 0) {
            throw new PlurnkParseError(pos.line, pos.column, "visitor", "`attachments` must be an array of non-empty resource address strings.", "error",
                'attachments: ["path/to/file"]');
        }
        out.push(item.trim());
    }
    return out;
};

export const toRemote = (value: unknown, pos: Position, modelTier = false): boolean | null => {
    if (value === undefined || value === null) return null;
    if (typeof value !== "boolean") {
        throw new PlurnkParseError(pos.line, pos.column, "visitor", "`remote` must be a boolean.", "error",
            "remote: true");
    }
    if (modelTier && !value) return null;
    return value;
};

export const toSendDeliveryOptions = (
    record: Readonly<Record<string, unknown>>,
    pos: Position,
): { readonly reply?: boolean; readonly wake?: boolean; readonly outputSchema?: Record<string, unknown> } => {
    let reply: boolean | undefined;
    if (record.reply !== undefined && record.reply !== null) {
        if (typeof record.reply !== "boolean") {
            throw new PlurnkParseError(
                pos.line,
                pos.column,
                "visitor",
                "`reply` must be a boolean.",
                "error",
                "reply: false",
            );
        }
        reply = record.reply;
    }
    let wake: boolean | undefined;
    if (record.wake !== undefined && record.wake !== null) {
        if (typeof record.wake !== "boolean") {
            throw new PlurnkParseError(
                pos.line,
                pos.column,
                "visitor",
                "`wake` must be a boolean.",
                "error",
                "wake: false",
            );
        }
        wake = record.wake;
    }
    let outputSchema: Record<string, unknown> | undefined;
    if (record.outputSchema !== undefined && record.outputSchema !== null) {
        if (!isRecord(record.outputSchema)) {
            throw new PlurnkParseError(
                pos.line,
                pos.column,
                "visitor",
                "`outputSchema` must be a JSON Schema object.",
                "error",
                'outputSchema: { type: "object" }',
            );
        }
        outputSchema = structuredClone(record.outputSchema);
    }
    return {
        ...(reply === undefined ? {} : { reply }),
        ...(wake === undefined ? {} : { wake }),
        ...(outputSchema === undefined ? {} : { outputSchema }),
    };
};

const ACTOR_RECOVERY = 'actor: { id: "u_1", handle: "alice" }';

export const toActor = (
    value: unknown,
    pos: Position,
): string | { id: string; handle?: string | null; name?: string | null } | undefined => {
    if (value === undefined || value === null) return undefined;
    if (typeof value === "string") {
        const trimmed = value.trim();
        if (trimmed.length === 0) {
            throw new PlurnkParseError(
                pos.line,
                pos.column,
                "visitor",
                "`actor` must be a non-empty string or `{ id, handle?, name? }` object.",
                "error",
                ACTOR_RECOVERY,
            );
        }
        return trimmed;
    }
    if (isRecord(value)) {
        for (const key of Object.keys(value)) {
            if (key !== "id" && key !== "handle" && key !== "name") {
                throw new PlurnkParseError(
                    pos.line,
                    pos.column,
                    "visitor",
                    `Unknown \`actor\` field '${key}'.`,
                    "error",
                    ACTOR_RECOVERY,
                );
            }
        }
        if (typeof value.id !== "string" || value.id.trim().length === 0) {
            throw new PlurnkParseError(
                pos.line,
                pos.column,
                "visitor",
                "`actor.id` must be a non-empty string.",
                "error",
                ACTOR_RECOVERY,
            );
        }
        const out: { id: string; handle?: string | null; name?: string | null } = {
            id: value.id.trim(),
        };
        if (value.handle !== undefined && value.handle !== null) {
            if (typeof value.handle !== "string" || value.handle.trim().length === 0) {
                throw new PlurnkParseError(
                    pos.line,
                    pos.column,
                    "visitor",
                    "`actor.handle` must be a non-empty string when provided.",
                    "error",
                    ACTOR_RECOVERY,
                );
            }
            out.handle = value.handle.trim();
        }
        if (value.name !== undefined && value.name !== null) {
            if (typeof value.name !== "string" || value.name.trim().length === 0) {
                throw new PlurnkParseError(
                    pos.line,
                    pos.column,
                    "visitor",
                    "`actor.name` must be a non-empty string when provided.",
                    "error",
                    ACTOR_RECOVERY,
                );
            }
            out.name = value.name.trim();
        }
        return out;
    }
    throw new PlurnkParseError(
        pos.line,
        pos.column,
        "visitor",
        "`actor` must be a non-empty string or `{ id, handle?, name? }` object.",
        "error",
        ACTOR_RECOVERY,
    );
};

const toRangeString = (value: unknown, pos: Position): string | null => {
    if (value === undefined || value === null) return null;
    if (typeof value === "string") {
        const trimmed = value.trim();
        const unquoted = (
            trimmed.length >= 2
            && ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'")))
        )
            ? trimmed.slice(1, -1).trim()
            : trimmed;
        if (unquoted === "" || /^\d+\s+resources?$/iu.test(unquoted)) return null;
        return unquoted;
    }
    if (typeof value === "number") return String(value);
    if (Array.isArray(value)) {
        if (value.length === 0) {
            throw new PlurnkParseError(pos.line, pos.column, "visitor", "range array cannot be empty", "error",
                'range: "1,50"');
        }
        return value.map((item) => toStringValue(item)).join(",");
    }
    if (isRecord(value)) {
        const start = value.start ?? value.from ?? value.line;
        const end = value.end ?? value.to ?? value.endLine;
        if (start !== undefined && end !== undefined) return `${toStringValue(start)},${toStringValue(end)}`;
        if (start !== undefined) return toStringValue(start);
    }
    throw new PlurnkParseError(pos.line, pos.column, "visitor", `invalid range ${JSON.stringify(value)}`, "error",
        'range: "1,50"');
};

export const toLineMarker = (value: unknown, pos: Position, rangeMode = false, modelTier = false): LineMarker | null => {
    const raw = toRangeString(value, pos);
    if (raw === null) return null;
    return rangeMode ? parseRangeMarker(raw, pos, modelTier) : parseLineMarker(raw, pos, modelTier);
};

export const toFindLineMarker = (value: unknown, pos: Position, modelTier = false): LineMarker | null => {
    const marker = toLineMarker(value, pos, true, modelTier);
    if (
        modelTier
        && marker !== null
        && marker.marks.length === 1
        && Number.isSafeInteger(marker.marks[0])
        && marker.marks[0] >= 2
    ) {
        return { marks: [1, marker.marks[0]] };
    }
    return marker;
};

export const toTextLineMarker = (
    value: unknown,
    pos: Position,
    modelTier = false,
    mutatingTarget = false,
): TextLineMarker | null => {
    const raw = toRangeString(value, pos);
    if (raw === null) return null;
    return parseTextLineMarker(raw, pos, modelTier, mutatingTarget);
};

const escapeRegexLiteral = (literal: string): string =>
    literal.replaceAll(/[.*+?^${}()|[\]\\/]/gu, "\\$&").replaceAll("\r", "\\r").replaceAll("\n", "\\n");


export const oldTextToMatcher = (oldText: string, pos: Position): MatcherBody => {
    if (oldText.length === 0) {
        throw new PlurnkParseError(pos.line, pos.column, "visitor", "oldText cannot be empty", "error",
            'range: "@a1b2c,@d3e4f"');
    }
    const isMultilineSlashRegexLike = isMultilineSlashRegexText(oldText);
    if ((/[\r\n]/u.test(oldText) && !isMultilineSlashRegexLike) || !/^(?:\/|\$|~|&|\^)/u.test(oldText)) {
        return { dialect: "glob", raw: oldText };
    }
    const pattern = escapeRegexLiteral(oldText);
    return { dialect: "regex", raw: `/${pattern}/`, pattern, flags: "" };
};

const extractModelRegexModifiers = (
    obj: Readonly<Record<string, unknown>>,
    pos: Position,
): string => {
    let flags = "";
    if (obj.pattern_mods !== undefined && obj.pattern_mods !== null) {
        if (typeof obj.pattern_mods !== "string" || !/^-?[ims]*$/iu.test(obj.pattern_mods.trim())) {
            throw new PlurnkParseError(
                pos.line,
                pos.column,
                "visitor",
                "`pattern_mods` must be a string of regex flags (`i`, `m`, `s`).",
                "error",
                'pattern: "/needle/i"',
            );
        }
        flags += obj.pattern_mods.trim().replace(/^-/u, "").toLowerCase();
    }
    if (typeof obj.flags === "string" && /^[ims]+$/u.test(obj.flags.trim())) {
        flags += obj.flags.trim();
    }
    return Array.from(new Set(flags)).join("");
};

export const applyModelRegexModifiers = (
    matcher: MatcherBody | null,
    obj: Readonly<Record<string, unknown>> | null,
    pos: Position,
): MatcherBody | null => {
    if (obj === null) return matcher;
    const extraFlags = extractModelRegexModifiers(obj, pos);
    if (matcher === null || extraFlags.length === 0) return matcher;
    return foldRegexModifierFlags(matcher, extraFlags);
};

export const toMatcherBody = (
    value: unknown,
    op: string,
    pos: Position,
    modelTier = false,
): MatcherBody | null => {
    if (value === undefined || value === null) return null;
    if (value instanceof RegExp) {
        return {
            dialect: "regex",
            raw: `/${value.source}/${value.flags}`,
            pattern: value.source,
            flags: value.flags,
        };
    }
    if (typeof value === "string") {
        if (value.length === 0) return null;
        const parsed = parseMatcher(value, op, pos, modelTier);
        if (parsed.dialect === "xpath") {
            return parsed;
        }
        if (
            parsed.dialect === "unreadable"
            && op === "edit"
            && (
                /^\/\/(?:\s|\/)/u.test(value)
                || (value.startsWith("$") && !/^\$(?:\.|\[|\.\.)/u.test(value))
                || /^&(?:&|\s)/u.test(value)
                || isSlashLiteralCandidate(value)
                || /[\r\n]/u.test(value)
            )
        ) {
            return oldTextToMatcher(value, pos);
        }
        return parsed;
    }
    if (isRecord(value) && typeof value.dialect === "string" && typeof value.raw === "string") {
        return parseMatcher(value.raw, op, pos, modelTier);
    }
    throw new PlurnkParseError(pos.line, pos.column, "visitor", `invalid pattern ${JSON.stringify(value)}`, "error",
        'pattern: "/needle/i"');
};

const normalizeModelTarget = (rawPath: string): string => {
    const trimmed = rawPath.trim();
    if (/^log:\/\/(?=\d+\/\d+\/\d+\/[A-Za-z0-9_.-])/iu.test(trimmed)) {
        return trimmed.replace(/^log:\/\//iu, "log:///");
    }
    const slashlessFile = /^file:\/\/([A-Za-z0-9_.-]+(?:[#?].*)?)$/iu.exec(trimmed);
    if (
        slashlessFile !== null
        && !/^localhost(?:$|[#?])/iu.test(slashlessFile[1])
        && !/^xn--/iu.test(slashlessFile[1])
    ) {
        return slashlessFile[1];
    }
    const globOrDotFile = /^file:\/\/((?:\.{1,2}(?:\/|$|[#?])|[^/?#]*[*?[{])[\s\S]*)$/iu.exec(trimmed);
    if (globOrDotFile !== null) {
        return globOrDotFile[1];
    }
    const execLogCoord = /^(sh|js|python3):\/\/\/(\d+\/\d+\/\d+\/[A-Za-z0-9_.-]+(?:[#?].*)?)$/iu.exec(trimmed);
    if (execLogCoord !== null) {
        return `log:///${execLogCoord[2]}`;
    }
    const execStreamId = /^(sh|js|python3):\/\/\/([0-9a-f]{8})([/#].*)?$/iu.exec(trimmed);
    if (execStreamId !== null) {
        return `exec:///${execStreamId[1].toLowerCase()}/${execStreamId[2].toLowerCase()}${execStreamId[3] ?? ""}`;
    }
    return rawPath;
};

export const withChannelFragment = (rawPath: string, rawChannel: unknown): string => {
    const normalized = normalizeModelTarget(rawPath);
    if (typeof rawChannel !== "string") return normalized;
    const clean = rawChannel.trim().replace(/^#+/u, "");
    if (clean.length === 0 || normalized.includes("#")) return normalized;
    return `${normalized}#${clean}`;
};

export const parseSelectionInput = (
    input: unknown,
    op: "copy" | "move",
    role: "from" | "to",
    pos: Position,
    allowCommentaryKeys = false,
): ResourceSelection => {
    const recovery = workingCall(
        allowCommentaryKeys ? "model" : "statements",
        "plurnk",
        op,
        '{ from: "source", to: "destination" }',
    );
    if (typeof input === "string") {
        const target = parsePath(allowCommentaryKeys ? normalizeModelTarget(input) : input, pos);
        if (target === null) {
            throw new PlurnkParseError(pos.line, pos.column, "parser", `${op} requires a non-empty '${role}' target.`, "error",
                recovery);
        }
        return { target, lineMarker: null, matcher: null, headers: null };
    }
    if (isRecord(input)) {
        assertAllowedKeys(input, SELECTION_KEYS, `plurnk.${op}.${role}`, recovery, pos, allowCommentaryKeys);
        const rawPath = input.path ?? input.target ?? input.uri ?? input.resource;
        if (typeof rawPath !== "string" || rawPath.length === 0) {
            throw new PlurnkParseError(pos.line, pos.column, "parser", `${op} requires a '${role}.path' target.`, "error",
                recovery);
        }
        const target = parsePath(allowCommentaryKeys ? withChannelFragment(rawPath, input.channel) : rawPath, pos);
        if (target === null) {
            throw new PlurnkParseError(pos.line, pos.column, "parser", `${op} requires a non-empty '${role}' target.`, "error", recovery);
        }
        const lineMarker = toTextLineMarker(input.range ?? input.lines ?? input.line ?? input.scope, pos, allowCommentaryKeys, role === "to");
        const matcher = toMatcherBody(
            input.pattern ?? input.matcher ?? input.query,
            op,
            pos,
            allowCommentaryKeys,
        );
        const headers = toHeaders(input.headers, pos, allowCommentaryKeys);
        return { target, lineMarker, matcher, headers };
    }
    throw new PlurnkParseError(pos.line, pos.column, "parser", `${op} requires both from and to targets.`, "error",
        recovery);
};

export const attemptVerbOf = (code: string): string => {
    const plurnkMatch = /\bplurnk\s*(?:\.\s*([A-Za-z0-9_$-]+)|\[\s*["']([^"']+)["']\s*\])/u.exec(code);
    if (plurnkMatch !== null) {
        const raw = plurnkMatch[1] ?? plurnkMatch[2] ?? "plurnk";
        const core = CORE_OP_MAP.get(raw.toLowerCase());
        if (core !== undefined) return core;
        if (PLURNK_RUNTIME_TOOLS.has(raw.toLowerCase())) return "plurnk";
        return raw;
    }
    const serviceMatch = /(?:await\s+)?([A-Za-z_$][A-Za-z0-9_$-]*)\s*(?:\.\s*[A-Za-z_$][A-Za-z0-9_$-]*|\[\s*["'][^"']+["']\s*\])\s*\(/u.exec(code);
    if (serviceMatch !== null) {
        return serviceMatch[1];
    }
    return "plurnk";
};

