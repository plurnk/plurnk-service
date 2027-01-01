// {§reno} {§parse-recovery} Option-key validation, whitespace trimming, and model-tier key coercion (#1901).
import {
    PlurnkParseError,
    isRecord,
    type Position,
} from "@plurnk/plurnk-contracts";
import {
    IGNORED_OPTION_KEYS,
    MODEL_IGNORED_OPTION_KEYS,
    isCommentaryAsideKey,
    isMultilineSlashRegexText,
} from "./KeySets.ts";

const isBlankOption = (value: unknown): boolean =>
    value === undefined || value === null || (typeof value === "string" && value.trim().length === 0);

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

