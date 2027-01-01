import {
    PLURNK_OPS,
    PlurnkParseError,
    isExecutionOp,
    isRecord,
    type LineMarker,
    type MatcherBody,
    type PlurnkOp,
    type Position,
    type ResourceSelection,
    type RuntimeTag,
    type SendBody,
    type TextLineMarker,
} from "@plurnk/plurnk-contracts";
import { BUILTIN_STANDALONE_EXECUTORS, workingCall } from "./ExpressionSerializer.ts";
import { foldRegexModifierFlags, isSlashLiteralCandidate, parseMatcher } from "./MatcherSyntax.ts";
import { parseLineMarker, parseRangeMarker, parseTextLineMarker } from "./ScopeSyntax.ts";
import { parsePath } from "./TargetSyntax.ts";

export const toStringValue = (value: unknown): string => {
    if (typeof value === "string") return value;
    if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") return String(value);
    if (value === null || value === undefined) return "";
    return JSON.stringify(value);
};

export interface ParseOptions {
    readonly executors?: readonly string[];
    readonly executorTargets?: Readonly<Record<string, readonly string[]>>;
}

export interface ParsedCall {
    readonly chain: readonly string[];
    readonly args: readonly unknown[];
    readonly position: Position;
    readonly aside?: string | null;
}

export const PLURNK_RUNTIME_TOOLS: ReadonlySet<string> = new Set([
    "environment",
    "env",
    "mcp",
    "members",
    "personas",
    "schedule",
    "skills",
    "question",
    "storage",
]);

const JS_ALIAS_SPELLINGS: ReadonlySet<string> = new Set([
    "ts",
    "javascript",
    "typescript",
    "node",
]);

const SH_ALIAS_SPELLINGS: ReadonlySet<string> = new Set([
    "bash",
    "shell",
]);

const PYTHON3_ALIAS_SPELLINGS: ReadonlySet<string> = new Set([
    "python",
    "py",
]);

const MODEL_ASIDE_TYPO_RE = /^(?:asid[a-z]?|aside[a-z]|asice|asstr)$/iu;

const COMMENTARY_ASIDE_KEYS: ReadonlySet<string> = new Set([
    "description",
    "explanation",
    "comment",
    "reason",
    "what",
    "why",
    "intent",
    "asid",
    "asice",
    "asstr",
    "about",
]);

export const isModelAsideKey = (key: string): boolean =>
    key.toLowerCase() === "aside" || MODEL_ASIDE_TYPO_RE.test(key);

export const isCommentaryAsideKey = (key: string): boolean =>
    COMMENTARY_ASIDE_KEYS.has(key) || (key.toLowerCase() !== "aside" && MODEL_ASIDE_TYPO_RE.test(key));

export const findCommentaryAside = (obj: Readonly<Record<string, unknown>>): string | null => {
    for (const key of COMMENTARY_ASIDE_KEYS) {
        const val = obj[key];
        if (typeof val === "string" && val.trim().length > 0) {
            return val.trim();
        }
    }
    for (const [key, val] of Object.entries(obj)) {
        if (key.toLowerCase() !== "aside" && MODEL_ASIDE_TYPO_RE.test(key) && typeof val === "string" && val.trim().length > 0) {
            return val.trim();
        }
    }
    return null;
};

export const MODEL_PLURNK_INTROSPECTION_TOOLS: ReadonlySet<string> = new Set([
    "describe",
    "help",
    "tools",
]);

export const MODEL_PLURNK_SEARCH_TOOLS: ReadonlySet<string> = new Set([
    "glob",
    "ls",
    "list_dir",
    "grep",
    "search",
    "list",
]);

export const MODEL_PLURNK_WRITE_TOOLS: ReadonlySet<string> = new Set([
    "write",
    "write_file",
    "create_file",
]);

export const MODEL_PLURNK_EDIT_TOOLS: ReadonlySet<string> = new Set([
    "multi_edit",
    "multiedit",
    "edit_file",
    "edit_files",
    "replace",
    "str_replace",
    "str_replace_editor",
    "apply_edits",
]);

export const resolveModelExternalExecutor = (
    rawServer: string,
    executors?: readonly string[],
): string | null => {
    if (executors === undefined || executors.length === 0) return null;
    const compact = rawServer.trim().toLowerCase().replaceAll(/[-_]/gu, "");
    if (compact.length === 0) return null;
    const matches = new Set<string>();
    for (const exec of executors) {
        const lower = exec.toLowerCase();
        if (lower === "plurnk" || BUILTIN_STANDALONE_EXECUTORS.has(lower) || !isExecutionOp(lower)) continue;
        if (lower.replaceAll(/[-_]/gu, "") === compact) {
            matches.add(lower);
        }
    }
    return matches.size === 1 ? ([...matches][0] ?? null) : null;
};

export const CORE_OP_MAP: ReadonlyMap<string, PlurnkOp> = new Map(
    PLURNK_OPS.map((op) => [op.toLowerCase(), op]),
);

export const buildExecutorSpellings = (executors?: readonly string[]): Map<string, RuntimeTag> => {
    const map = new Map<string, RuntimeTag>();
    for (const builtin of BUILTIN_STANDALONE_EXECUTORS) {
        if (isExecutionOp(builtin)) {
            map.set(builtin, builtin);
        }
    }
    map.set("plurnk", "plurnk");
    for (const name of executors ?? []) {
        const lower = name.toLowerCase();
        if (isExecutionOp(lower)) {
            map.set(lower, lower);
        }
    }
    if (map.has("js")) {
        for (const alias of JS_ALIAS_SPELLINGS) {
            if (!map.has(alias)) {
                map.set(alias, "js");
            }
        }
    }
    if (map.has("sh")) {
        for (const alias of SH_ALIAS_SPELLINGS) {
            if (!map.has(alias)) {
                map.set(alias, "sh");
            }
        }
    }
    if (map.has("python3")) {
        for (const alias of PYTHON3_ALIAS_SPELLINGS) {
            if (!map.has(alias)) {
                map.set(alias, "python3");
            }
        }
    }
    return map;
};

export const IGNORED_OPTION_KEYS: ReadonlySet<string> = new Set([
    "id",
    "call_id",
    "tool_call_id",
    "timeout",
    "server",
    "dependency_graph",
    "change",
    "effect",
    "extent",
    "tokens",
    "details",
    "mode",
    "patternMode",
]);

export const MODEL_IGNORED_OPTION_KEYS: ReadonlySet<string> = new Set([
    "tool",
    "function",
    "tags",
    "keep",
    "kind",
    "status",
    "budget",
    "maxLines",
    "max_lines",
    "timeoutMs",
    "timeout_ms",
    "yieldTimeMs",
    "yield_time_ms",
]);

const isBlankOption = (value: unknown): boolean =>
    value === undefined || value === null || value === "";

const isIntegerLineValue = (value: unknown): value is number | string =>
    (typeof value === "number" && Number.isInteger(value))
    || (typeof value === "string" && /^-?\d+$/u.test(value.trim()));

const NON_HTTP_HEADER_SELECTION_KEYS = [
    "range", "lines", "line", "scope", "region", "limit", "pattern", "matcher", "query",
] as const;

const HEADER_CAPABLE_SCHEME_RE = /(?:^|[\s,|])(?:https?|wss?):\/\//iu;
const HTTP_SCHEME_RE = /(?:^|[\s,|])https?:\/\//iu;

const mentionsScheme = (value: unknown, pattern: RegExp): boolean => {
    if (typeof value === "string") return pattern.test(value.trim());
    if (Array.isArray(value)) return value.some((entry) => mentionsScheme(entry, pattern));
    if (isRecord(value)) {
        return mentionsScheme([
            value.path, value.paths, value.target, value.targets, value.uri, value.resource,
            value.file_path, value.filePath, value.filepath, value.file,
        ], pattern);
    }
    return false;
};

const mentionsHeaderCapableScheme = (value: unknown): boolean =>
    mentionsScheme(value, HEADER_CAPABLE_SCHEME_RE);

const mentionsHttpScheme = (value: unknown): boolean =>
    mentionsScheme(value, HTTP_SCHEME_RE);

const hoistNonHttpHeaderSelections = (
    obj: Record<string, unknown>,
    hdrs: Readonly<Record<string, unknown>>,
    allowed: ReadonlySet<string>,
    opLabel: string,
): void => {
    for (const selKey of NON_HTTP_HEADER_SELECTION_KEYS) {
        if (allowed.has(selKey) && hdrs[selKey] !== undefined && typeof hdrs[selKey] !== "boolean" && isBlankOption(obj[selKey])) {
            obj[selKey] = hdrs[selKey];
        }
    }
    if (allowed.has("limit") && isBlankOption(obj.limit)) {
        for (const limitAlias of ["max", "maxResults", "max_results", "maxMatches", "max_matches"] as const) {
            if (hdrs[limitAlias] !== undefined && hdrs[limitAlias] !== null && isIntegerLineValue(hdrs[limitAlias])) {
                obj.limit = hdrs[limitAlias];
                break;
            }
        }
    }
    if (
        (opLabel === "plurnk.read" || opLabel === "plurnk.find")
        && hdrs.offset !== undefined
        && hdrs.offset !== null
        && isIntegerLineValue(hdrs.offset)
        && isBlankOption(obj.offset)
    ) {
        obj.offset = hdrs.offset;
    }
};

export const trimShallowRecordKeys = (obj: Readonly<Record<string, unknown>>): Record<string, unknown> => {
    const keys = Object.keys(obj);
    const hasWhitespaceKey = keys.some((k) => {
        const trimmed = k.trim();
        return trimmed.length > 0 && trimmed !== k;
    });
    if (!hasWhitespaceKey) return { ...obj };
    const out: Record<string, unknown> = {};
    for (const k of keys) {
        const trimmed = k.trim();
        const targetKey = trimmed.length > 0 && trimmed !== k && !Object.hasOwn(obj, trimmed) && !Object.hasOwn(out, trimmed)
            ? trimmed
            : k;
        out[targetKey] = obj[k];
    }
    return out;
};

const trimRecordKeysInPlace = (obj: Record<string, unknown>): void => {
    for (const k of Object.keys(obj)) {
        const trimmed = k.trim();
        if (trimmed.length > 0 && trimmed !== k) {
            if (!Object.hasOwn(obj, trimmed)) {
                obj[trimmed] = obj[k];
            }
            delete obj[k];
        }
    }
};

export const assertAllowedKeys = (
    obj: Record<string, unknown>,
    allowed: ReadonlySet<string>,
    opLabel: string,
    recovery: string,
    pos: Position,
    allowCommentaryKeys = false,
    hasDefaultAside = false,
): void => {
    if (allowCommentaryKeys) {
        trimRecordKeysInPlace(obj);
    }
    if (allowCommentaryKeys && allowed.has("cwd")) {
        for (const cwdAlias of ["workdir", "working_directory", "workingDirectory"] as const) {
            if (obj[cwdAlias] !== undefined) {
                if (isBlankOption(obj.cwd)) {
                    obj.cwd = obj[cwdAlias];
                }
                delete obj[cwdAlias];
            }
        }
    }
    for (const wrapperKey of ["text", "params", "parameters", "arguments", "args", "input", "options", "properties"]) {
        if (!allowed.has(wrapperKey) && isRecord(obj[wrapperKey])) {
            const nested = obj[wrapperKey];
            delete obj[wrapperKey];
            for (const [nk, nv] of Object.entries(nested)) {
                if (!(nk in obj)) obj[nk] = nv;
            }
        }
    }
    if (allowCommentaryKeys) {
        trimRecordKeysInPlace(obj);
    }
    if (allowCommentaryKeys && allowed.has("cwd")) {
        for (const cwdAlias of ["workdir", "working_directory", "workingDirectory"] as const) {
            if (obj[cwdAlias] !== undefined) {
                if (isBlankOption(obj.cwd)) {
                    obj.cwd = obj[cwdAlias];
                }
                delete obj[cwdAlias];
            }
        }
    }
    if (allowCommentaryKeys && obj.headers !== undefined) {
        if (
            obj.headers === false
            || (Array.isArray(obj.headers) && obj.headers.length === 0)
            || (typeof obj.headers === "string" && obj.headers.trim() === "")
        ) {
            delete obj.headers;
        } else if (typeof obj.headers === "string") {
            const trimmedHeaders = obj.headers.trim();
            if (trimmedHeaders.startsWith("{") && trimmedHeaders.endsWith("}")) {
                try {
                    const parsedHeaders: unknown = JSON.parse(trimmedHeaders);
                    if (isRecord(parsedHeaders)) {
                        obj.headers = parsedHeaders;
                    }
                } catch {
                    // leave scalar string for toHeaders diagnostic on HTTP/WS targets
                }
            }
        }
    }
    while (isRecord(obj.headers) && Object.keys(obj.headers).length === 1 && isRecord(obj.headers.headers)) {
        obj.headers = obj.headers.headers;
    }
    if (allowCommentaryKeys && typeof obj.method === "string") {
        const hasHttpTarget = mentionsHttpScheme([
            obj.path, obj.paths, obj.target, obj.targets, obj.uri, obj.resource,
            obj.file_path, obj.filePath, obj.filepath, obj.file, obj.to, obj.id, obj.ids, obj.edits,
        ]);
        if (hasHttpTarget) {
            const normalizedMethod = obj.method.trim().toUpperCase();
            if (
                normalizedMethod === "PATCH"
                && (opLabel === "plurnk.edit" || opLabel === "plurnk.edit.edits" || opLabel === "plurnk.send")
                && (obj.headers === undefined || obj.headers === null || isRecord(obj.headers))
            ) {
                const existingHeaders = isRecord(obj.headers) ? obj.headers : {};
                obj.headers = Object.hasOwn(existingHeaders, ":method")
                    ? existingHeaders
                    : { ...existingHeaders, ":method": "PATCH" };
                delete obj.method;
            } else if (
                (normalizedMethod === "PUT" && (opLabel === "plurnk.edit" || opLabel === "plurnk.edit.edits"))
                || (normalizedMethod === "POST" && opLabel === "plurnk.send")
                || (normalizedMethod === "GET" && (opLabel === "plurnk.read" || opLabel === "plurnk.find"))
                || (normalizedMethod === "DELETE" && opLabel === "plurnk.kill" && obj.remote === true)
            ) {
                delete obj.method;
            }
        }
    }
    if (allowCommentaryKeys) {
        if (opLabel === "plurnk.move" || opLabel === "plurnk.copy") {
            const fromCapable = mentionsHeaderCapableScheme([
                obj.from, obj.source, obj.src, obj.oldPath, obj.old_path,
                obj.path, obj.uri, obj.resource, obj.file_path, obj.filePath, obj.filepath, obj.file, obj.target,
            ]);
            const toCapable = mentionsHeaderCapableScheme([
                obj.to, obj.destination, obj.dest, obj.path2, obj.newPath, obj.new_path,
                obj.target, obj.path, obj.uri, obj.resource, obj.file_path, obj.filePath, obj.filepath, obj.file,
            ]);
            if (!fromCapable) {
                if (isRecord(obj.headers)) hoistNonHttpHeaderSelections(obj, obj.headers, allowed, opLabel);
                delete obj.headers;
                delete obj.fromHeaders;
                delete obj.sourceHeaders;
            }
            if (!toCapable) {
                delete obj.toHeaders;
                delete obj.destinationHeaders;
            }
        } else if (obj.headers !== undefined) {
            const hasHeaderCapableTarget = mentionsHeaderCapableScheme([
                obj.path, obj.paths, obj.target, obj.targets, obj.uri, obj.resource,
                obj.file_path, obj.filePath, obj.filepath, obj.file, obj.to, obj.id, obj.ids, obj.edits,
            ]);
            if (!hasHeaderCapableTarget) {
                if (isRecord(obj.headers)) hoistNonHttpHeaderSelections(obj, obj.headers, allowed, opLabel);
                delete obj.headers;
            }
        }
    }
    if (allowCommentaryKeys && (opLabel === "plurnk.move" || opLabel === "plurnk.copy")) {
        if (isBlankOption(obj.from ?? obj.source ?? obj.src) && !isBlankOption(obj.oldPath ?? obj.old_path)) {
            obj.from = obj.oldPath ?? obj.old_path;
            delete obj.oldPath;
            delete obj.old_path;
        }
        if (isBlankOption(obj.to ?? obj.destination ?? obj.dest) && !isBlankOption(obj.path2 ?? obj.newPath ?? obj.new_path)) {
            obj.to = obj.path2 ?? obj.newPath ?? obj.new_path;
            delete obj.path2;
            delete obj.newPath;
            delete obj.new_path;
        }
        const hasFrom = !isBlankOption(obj.from ?? obj.source ?? obj.src);
        const hasTo = !isBlankOption(obj.to ?? obj.destination ?? obj.dest);
        const neutralKey = (["path", "uri", "resource", "file_path", "filePath", "filepath", "file"] as const)
            .find((k) => !isBlankOption(obj[k]));
        if (!hasFrom && hasTo) {
            if (neutralKey !== undefined) {
                obj.from = obj[neutralKey];
                delete obj[neutralKey];
            } else if (!isBlankOption(obj.target)) {
                obj.from = obj.target;
                delete obj.target;
            }
        } else if (hasFrom && !hasTo) {
            if (!isBlankOption(obj.target)) {
                obj.to = obj.target;
                delete obj.target;
            } else if (neutralKey !== undefined) {
                obj.to = obj[neutralKey];
                delete obj[neutralKey];
            }
        } else if (!hasFrom && !hasTo && neutralKey !== undefined) {
            obj.from = obj[neutralKey];
            delete obj[neutralKey];
            if (!isBlankOption(obj.target)) {
                obj.to = obj.target;
                delete obj.target;
            }
        }
    }
    if (
        allowCommentaryKeys
        && (opLabel === "plurnk.read" || opLabel === "plurnk.find")
        && !isBlankOption(obj.pattern ?? obj.matcher ?? obj.query)
    ) {
        for (const rk of ["range", "lines", "line", "scope", "region"] as const) {
            if (typeof obj[rk] === "string" && /^['"]?@@?['"]?$/u.test(obj[rk].trim())) {
                delete obj[rk];
            }
        }
    }
    if (allowCommentaryKeys && allowed.has("range") && !allowed.has("from")) {
        let hasExplicitRange = !isBlankOption(obj.range ?? obj.lines ?? obj.line ?? obj.scope);
        if (!hasExplicitRange) {
            const startEntry = (["startLine", "start_line", "start", "from"] as const)
                .find((k) => isIntegerLineValue(obj[k]));
            const endEntry = (["endLine", "end_line", "end", "to"] as const)
                .find((k) => isIntegerLineValue(obj[k]));
            if (startEntry !== undefined && endEntry !== undefined) {
                obj.range = `${String(obj[startEntry]).trim()},${String(obj[endEntry]).trim()}`;
                delete obj[startEntry];
                delete obj[endEntry];
                hasExplicitRange = true;
            } else if (startEntry !== undefined) {
                const startText = String(obj[startEntry]).trim();
                obj.range = (opLabel === "plurnk.read" || opLabel === "plurnk.find")
                    ? `${startText},-1`
                    : startText;
                delete obj[startEntry];
                hasExplicitRange = true;
            }
        }
        if ((opLabel === "plurnk.read" || opLabel === "plurnk.find") && obj.offset !== undefined) {
            if (obj.offset === null) {
                delete obj.offset;
            } else if (isIntegerLineValue(obj.offset)) {
                const off = Number(String(obj.offset).trim());
                if (off >= 0) {
                    delete obj.offset;
                    if (!hasExplicitRange && isBlankOption(obj.region)) {
                        const lim = isIntegerLineValue(obj.limit) ? Number(String(obj.limit).trim()) : null;
                        if (lim !== null && lim > 0) {
                            const start = off === 0 ? 1 : off;
                            const end = off === 0 ? lim : start + lim - 1;
                            obj.range = `${start},${end}`;
                            delete obj.limit;
                        } else if (off > 0) {
                            obj.range = `${off},-1`;
                        }
                    }
                }
            }
        }
    }
    if (allowCommentaryKeys && opLabel === "plurnk.edit" && obj.edits === undefined) {
        for (const editsAlias of ["Edits", "changes", "replacements", "hunks", "operations"] as const) {
            if (Array.isArray(obj[editsAlias])) {
                obj.edits = obj[editsAlias];
                delete obj[editsAlias];
                break;
            }
        }
    }
    if (allowCommentaryKeys && (opLabel === "plurnk.edit" || opLabel === "plurnk.edit.edits")) {
        if (typeof obj.patternReplace === "string" && isBlankOption(obj.newText)) {
            obj.newText = obj.patternReplace;
            delete obj.patternReplace;
        }
        const hasOldSelector = (): boolean =>
            !isBlankOption(obj.oldText ?? obj.old_string ?? obj.old_text ?? obj.old_str ?? obj.oldStr ?? obj.old ?? obj.find ?? obj.original ?? obj.pattern ?? obj.matcher);
        const hasRangeSelector = (): boolean =>
            !isBlankOption(obj.range ?? obj.lines ?? obj.line ?? obj.scope);
        if (typeof obj.op === "string" && (obj.op === "replace" || obj.op === "edit")) {
            delete obj.op;
        }
        if (typeof obj.match === "string" && !hasOldSelector()) {
            obj.oldText = obj.match;
            delete obj.match;
        }
        const rangeOrAnchorShape = /^<?(?:L?-?\d+|@[0-9A-Za-z]{5}(?:[+-]\d+)?|@\d{1,4})(?:\s*[-,]\s*(?:L?-?\d+|\+\d+|@[0-9A-Za-z]{5}(?:[+-]\d+)?|@\d{1,4}))*>?$/u;
        for (const key of ["span", "marker", "region", "anchor"] as const) {
            const val = obj[key];
            if (typeof val === "string" && val.length > 0) {
                if (!hasRangeSelector() && rangeOrAnchorShape.test(val.trim())) {
                    obj.range = val;
                    delete obj[key];
                } else if (!hasOldSelector()) {
                    obj.oldText = val;
                    delete obj[key];
                }
            }
        }
        const preRep = obj.text ?? obj.newText ?? obj.new_string ?? obj.new_text ?? obj.new_str ?? obj.newStr ?? obj.file_text ?? obj.fileText ?? obj.new ?? obj.replace ?? obj.replacement ?? obj.content ?? obj.body;
        if (typeof obj.before === "string" && typeof obj.after === "string" && isBlankOption(preRep)) {
            obj.oldText = obj.before;
            delete obj.pattern;
            delete obj.matcher;
            obj.newText = obj.after;
            delete obj.before;
            delete obj.after;
        } else if (typeof obj.after === "string" && typeof obj.insert === "string" && obj.before === undefined && !hasOldSelector()) {
            const sep = obj.after.endsWith("\n") || obj.insert.startsWith("\n") ? "" : "\n";
            obj.oldText = obj.after;
            if (isBlankOption(obj.newText)) obj.newText = `${obj.after}${sep}${obj.insert}`;
            delete obj.after;
            delete obj.insert;
        } else if (typeof obj.before === "string" && typeof obj.insert === "string" && obj.after === undefined && !hasOldSelector()) {
            const sep = obj.insert.endsWith("\n") || obj.before.startsWith("\n") ? "" : "\n";
            obj.oldText = obj.before;
            if (isBlankOption(obj.newText)) obj.newText = `${obj.insert}${sep}${obj.before}`;
            delete obj.before;
            delete obj.insert;
        }
        const explicitRep = obj.text ?? obj.newText ?? obj.new_string ?? obj.new_text ?? obj.new_str ?? obj.newStr ?? obj.file_text ?? obj.fileText ?? obj.new ?? obj.replace ?? obj.replacement ?? obj.content ?? obj.body;
        if (
            typeof obj.start === "string"
            && !isIntegerLineValue(obj.start)
            && typeof obj.end === "string"
            && typeof explicitRep === "string"
            && obj.end === explicitRep
            && !hasOldSelector()
        ) {
            obj.oldText = obj.start;
            delete obj.start;
            delete obj.end;
        }
        if (
            typeof obj.context === "string"
            && obj.context.length > 0
            && !isIntegerLineValue(obj.context)
            && typeof explicitRep === "string"
            && !hasOldSelector()
            && !hasRangeSelector()
        ) {
            obj.oldText = obj.context;
            delete obj.context;
        }
        if (typeof explicitRep === "string" && !hasOldSelector()) {
            const rangeKeys = (["range", "lines", "line", "scope"] as const).filter((rk) => !isBlankOption(obj[rk]));
            const rk = rangeKeys[0];
            if (rangeKeys.length === 1 && rk !== undefined) {
                const candidate = obj[rk];
                if (typeof candidate === "string" && /[\r\n]/u.test(candidate) && !isMultilineSlashRegexText(candidate)) {
                    obj.oldText = candidate;
                    delete obj[rk];
                }
            }
        }
        if (hasOldSelector()) {
            for (const rk of ["range", "lines", "line", "scope"] as const) {
                if (typeof obj[rk] === "string" && /^['"]?@@?['"]?$/u.test(obj[rk].trim())) {
                    delete obj[rk];
                }
            }
        }
        if (
            (obj.range === "0" || obj.range === 0)
            && hasOldSelector()
            && typeof explicitRep === "string"
            && explicitRep.length > 0
        ) {
            delete obj.range;
        }
    }
    if (
        allowed.has("pattern")
        && isBlankOption(obj.pattern)
        && isBlankOption(obj.matcher)
        && isBlankOption(obj.query)
        && typeof obj.range === "string"
        && /^(?:\$(?:\.|\[|\.\.)|\/|~|&|\^)/u.test(obj.range.trim())
    ) {
        obj.pattern = obj.range;
        delete obj.range;
    }
    if (
        allowCommentaryKeys
        && (allowed.has("path") || allowed.has("from"))
        && isBlankOption(obj.channel)
        && typeof obj.range === "string"
        && /^#[A-Za-z][A-Za-z0-9_.-]*$/u.test(obj.range.trim())
    ) {
        obj.channel = obj.range.trim();
        delete obj.range;
    }
    for (const [key, value] of Object.entries(obj)) {
        if (
            key === "text" &&
            !allowed.has("text") &&
            typeof value === "string" &&
            (value.trim() === "" || value.trim() === "{}")
        ) {
            delete obj.text;
            continue;
        }
        if (allowCommentaryKeys && isCommentaryAsideKey(key) && (typeof value === "string" || value === null)) {
            continue;
        }
        if (
            allowCommentaryKeys
            && key === "note"
            && !allowed.has("note")
            && opLabel !== "plurnk.note"
            && (typeof value === "string" || value === null)
        ) {
            if (!hasDefaultAside && isBlankOption(obj.aside) && typeof value === "string" && value.trim().length > 0) {
                obj.aside = value.trim();
            }
            delete obj.note;
            continue;
        }
        if (allowCommentaryKeys && MODEL_IGNORED_OPTION_KEYS.has(key)) {
            continue;
        }
        if (allowCommentaryKeys && key === "remote" && !allowed.has("remote") && value === false) {
            continue;
        }
        if (allowCommentaryKeys && key === "recursive" && opLabel === "plurnk.find" && typeof value === "boolean") {
            continue;
        }
        if (
            allowCommentaryKeys
            && key === "context"
            && !allowed.has("context")
            && (
                (
                    (opLabel === "plurnk.read" || opLabel === "plurnk.find")
                    && (isIntegerLineValue(value) || value === null)
                )
                || (
                    (opLabel === "plurnk.edit" || opLabel === "plurnk.edit.edits")
                    && (typeof value === "string" || isIntegerLineValue(value) || value === null)
                )
            )
        ) {
            continue;
        }
        if (
            allowCommentaryKeys
            && (key === "after" || key === "before")
            && (opLabel === "plurnk.read" || opLabel === "plurnk.find")
            && isIntegerLineValue(value)
        ) {
            continue;
        }
        if (
            allowCommentaryKeys
            && (opLabel === "plurnk.read" || opLabel === "plurnk.find")
            && (
                key === "pattern_mods"
                || (key === "flags" && (value === null || (typeof value === "string" && /^[ims]*$/u.test(value.trim()))))
            )
        ) {
            continue;
        }
        if (
            allowCommentaryKeys
            && key === "occurrences"
            && (opLabel === "plurnk.edit" || opLabel === "plurnk.edit.edits")
            && (value === 1 || value === "1")
        ) {
            continue;
        }
        if (
            allowCommentaryKeys
            && (key === "replace_all" || key === "replaceAll")
            && (opLabel === "plurnk.edit" || opLabel === "plurnk.edit.edits")
            && value === true
        ) {
            continue;
        }
        if (allowCommentaryKeys && key === "channel" && (allowed.has("path") || allowed.has("from"))) {
            if (typeof value === "string" || value === null) {
                continue;
            }
            throw new PlurnkParseError(
                pos.line,
                pos.column,
                "visitor",
                "`channel` must be a string.",
                "error",
                recovery,
            );
        }
        if (value !== undefined && !allowed.has(key) && !IGNORED_OPTION_KEYS.has(key)) {
            throw new PlurnkParseError(
                pos.line,
                pos.column,
                "visitor",
                `Unknown option \`${key}\` on \`${opLabel}\`.`,
                "error",
                recovery,
            );
        }
    }
};

export const READ_FIND_KEYS: ReadonlySet<string> = new Set([
    "path", "paths", "target", "targets", "uri", "resource", "resources", "file_path", "filePath", "filepath", "file",
    "range", "lines", "line", "scope", "region", "limit", "pattern", "matcher", "query",
    "headers", "note", "aside",
]);

export const EDIT_KEYS: ReadonlySet<string> = new Set([
    "path", "target", "uri", "resource", "file_path", "filePath", "filepath", "file",
    "range", "lines", "line", "scope", "pattern", "matcher",
    "oldText", "old_string", "old_text", "old_str", "oldStr", "old", "find", "original",
    "newText", "new_string", "new_text", "new_str", "newStr", "file_text", "fileText", "new", "replace", "replacement", "content", "body", "text",
    "edits", "headers", "aside",
]);

export const EDIT_ITEM_KEYS: ReadonlySet<string> = new Set([
    "range", "lines", "line", "scope", "pattern", "matcher",
    "oldText", "old_string", "old_text", "old_str", "oldStr", "old", "find", "original",
    "newText", "new_string", "new_text", "new_str", "newStr", "file_text", "fileText", "new", "replace", "replacement", "content", "body", "text",
]);

export const MODEL_EDIT_ITEM_KEYS: ReadonlySet<string> = new Set([
    ...EDIT_ITEM_KEYS,
    "path", "target", "uri", "resource", "file_path", "filePath", "filepath", "file",
    "headers", "aside",
]);

export const TRANSFER_KEYS: ReadonlySet<string> = new Set([
    "from", "source", "src", "to", "destination", "dest",
    "range", "lines", "line", "scope", "sourceRange", "fromRange",
    "pattern", "matcher", "sourcePattern", "fromPattern",
    "headers", "sourceHeaders", "fromHeaders",
    "toRange", "destinationRange", "destRange",
    "toPattern", "destinationPattern",
    "toHeaders", "destinationHeaders",
    "note", "aside",
]);

const SELECTION_KEYS: ReadonlySet<string> = new Set([
    "path", "target", "uri", "resource", "range", "lines", "line", "scope", "pattern", "matcher", "query", "headers",
]);

export const KILL_KEYS: ReadonlySet<string> = new Set([
    "path", "paths", "target", "targets", "uri", "resource", "resources", "ids",
    "session", "sessionId", "session_id", "stream", "streamId", "stream_id", "streams", "process", "processId", "process_id",
    "file_path", "filePath", "filepath", "file",
    "range", "lines", "line", "scope", "pattern", "matcher",
    "remote", "headers", "aside",
]);

export const NOTE_STRUCTURED_KEYS = [
    "title",
    "discovery",
    "discoveries",
    "derivation",
    "derivations",
    "fact",
    "facts",
    "idea",
    "ideas",
    "plan",
    "plans",
    "decision",
    "decisions",
    "hypothesis",
    "hypotheses",
    "observation",
    "observations",
    "finding",
    "findings",
    "summary",
] as const;

export const NOTE_KEYS: ReadonlySet<string> = new Set([
    "text", "content", "body", "note", "message",
    ...NOTE_STRUCTURED_KEYS,
    "path", "target", "uri", "resource", "range", "lines", "line", "scope", "aside",
]);

export const NOTE_COLLISION_KEYS: ReadonlySet<string> = new Set([
    "command", "cmd", "script", "code", "cwd", "workdir", "working_directory", "workingDirectory", "args", "env",
    "edits", "Edits", "changes", "replacements", "hunks", "operations",
    "oldText", "old_string", "old_text", "old_str", "oldStr", "old",
    "newText", "new_string", "new_text", "new_str", "newStr", "file_text", "fileText", "replace", "replacement", "pattern", "matcher",
    "from", "source", "src", "to", "destination", "dest",
    "recipient", "recipients", "attachments", "headers", "actor", "reply", "wake", "outputSchema", "prompt", "persona", "model", "effort", "scopes",
    "seconds", "duration", "timeoutMs", "timeout_ms", "ms", "remote",
]);

const DELEGATION_KEYS: ReadonlySet<string> = new Set([
    "target", "path", "uri", "resource", "session", "prompt", "body", "content", "text", "message", "aside",
]);

export const BARE_KEYS: ReadonlySet<string> = new Set([
    ...DELEGATION_KEYS, "schema", "outputSchema",
]);

export const SPAWN_DELEGATION_KEYS: ReadonlySet<string> = new Set([
    ...DELEGATION_KEYS, "persona", "model", "effort", "scopes", "outputSchema", "schema",
]);

export const FORK_DELEGATION_KEYS: ReadonlySet<string> = new Set([
    ...SPAWN_DELEGATION_KEYS, "from",
]);

export const SEND_KEYS: ReadonlySet<string> = new Set([
    "target", "targets", "to", "recipient", "recipients", "path", "paths", "uri", "uris", "resource", "resources", "session",
    "actor", "reply", "wake", "outputSchema", "headers", "attachments", "text", "content", "body", "message", "json", "aside",
]);

export const CONCLUSION_KEYS: ReadonlySet<string> = new Set([
    "target", "targets", "to", "recipient", "recipients", "path", "paths", "uri", "uris", "resource", "resources", "attachments",
    "text", "content", "body", "message", "reason", "summary", "note", "json", "aside",
]);

export const DONE_KEYS: ReadonlySet<string> = new Set([
    ...CONCLUSION_KEYS, "data",
]);

const CALLER_TARGET_ALIASES: ReadonlySet<string> = new Set([
    "user",
    "client",
    "human",
    "operator",
    "caller",
    "session://user",
    "session://client",
    "session://human",
    "session://operator",
    "session://caller",
]);

const CONCLUSION_SELF_TARGET_ALIASES: ReadonlySet<string> = new Set([
    "done",
    "fail",
    "reply",
    "response",
    "self",
    "current",
    "default",
    "open",
]);

export const isCallerTargetAlias = (raw: string): boolean =>
    CALLER_TARGET_ALIASES.has(raw.trim().toLowerCase());

export const isConclusionCallerAlias = (raw: string): boolean => {
    const normalized = raw.trim().toLowerCase();
    return (
        CALLER_TARGET_ALIASES.has(normalized)
        || CONCLUSION_SELF_TARGET_ALIASES.has(normalized)
        || /^session:\/\/[^/]+\/?$/iu.test(raw.trim())
    );
};

export const isBareScriptFilename = (runtime: string, value: unknown): value is string => {
    if (typeof value !== "string") return false;
    if (runtime === "js") {
        return /^(?:\.{0,2}\/)?[A-Za-z0-9_./-]+\.(?:m?js|cjs|m?ts|cts)$/u.test(value);
    }
    if (runtime === "python3") {
        return /^(?:\.{0,2}\/)?[A-Za-z0-9_./-]+\.py$/u.test(value);
    }
    return false;
};

export const WAIT_KEYS: ReadonlySet<string> = new Set([
    "target", "for", "path", "uri", "resource", "session", "sessionId", "session_id", "stream", "streamId", "stream_id",
    "seconds", "duration", "timeoutMs", "timeout_ms", "ms",
    "text", "body", "content", "message", "reason", "note", "aside",
]);

export const BUILTIN_EXEC_KEYS: ReadonlySet<string> = new Set([
    "text", "code", "command", "cmd", "body", "source", "prompt",
    "cwd", "script", "target", "path", "file", "args", "env",
    "range", "lines", "line", "scope", "aside",
]);

export const CALL_OPTIONS_KEYS: ReadonlySet<string> = new Set([
    "range", "lines", "line", "scope", "aside",
]);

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

const isMultilineSlashRegexText = (text: string): boolean =>
    /[\r\n]/u.test(text)
    && text.startsWith("/")
    && !text.startsWith("//")
    && /(?<!\\)\/[dgimsuvy]*$/u.test(text);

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
