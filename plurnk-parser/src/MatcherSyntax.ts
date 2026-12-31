import xpath from "xpath";
import { JSONPathEnvironment } from "json-p3";
import type { MatcherBody, Position } from "@plurnk/plurnk-contracts";

const JSONPATH = new JSONPathEnvironment();

// {§matcher-prefix-claims}: `&symbol`, `&<symbol` (references to), `&>symbol` (definitions of dependencies).
const GRAPH_MATCHER = /^&[<>]?[^&\s]+$/;
const REGEX_FORM = 'pattern: "/needle/i"';

// The index of the slash that closes a `/pattern/` regex, or -1: escapes and character classes hold slashes.
const regexClose = (raw: string): number => {
    let inClass = false;
    for (let i = 1; i < raw.length; i++) {
        if (raw[i] === "\\") { i++; continue; }
        if (raw[i] === "[") inClass = true;
        else if (raw[i] === "]" && inClass) inClass = false;
        else if (raw[i] === "/" && !inClass) return i;
    }
    return -1;
};

// {§matcher-prefix-claims} — a matcher the parser cannot read is the operation's own refusal, never a parse
// error: the statement is admitted with the diagnostic and its working form, and the operation lands
// as a 400 row carrying that recovery, soft on the rail.
const unreadable = (raw: string, message: string, recovery: string): MatcherBody => ({
    dialect: "unreadable",
    raw,
    message,
    recovery,
});

const detail = (e: unknown): string => e instanceof Error ? e.message : String(e);

// {§matcher-prefix-claims} — PCRE `\A` and `\z`/`\Z` anchors normalize to `^` and `$`,
// Python `(?P<name>...)` and `(?P=name)` named groups/backrefs translate to `(?<name>...)` and `\k<name>`,
// and ECMAScript `\|` remains a literal pipe `|`.
const normalizeRegexAnchors = (pattern: string): string => {
    let out = "";
    let convertedEndAnchor = false;
    let inClass = false;
    for (let i = 0; i < pattern.length; i += 1) {
        const ch = pattern[i];
        if (ch === "\\" && i + 1 < pattern.length) {
            const next = pattern[i + 1];
            if (!inClass && next === "A") { out += "^"; i += 1; continue; }
            if (!inClass && (next === "z" || next === "Z")) { out += "$"; convertedEndAnchor = true; i += 1; continue; }
            out += ch + next; i += 1; continue;
        }
        if (ch === "[" && !inClass) {
            if (pattern[i + 1] === "]") {
                out += "\\[\\]";
                i += 1;
                continue;
            }
            inClass = true;
            out += ch;
            continue;
        }
        if (ch === "]" && inClass) {
            inClass = false;
            out += ch;
            continue;
        }
        if (!inClass && ch === "(" && pattern.startsWith("(?P<", i)) {
            const nameMatch = /^\(\?P<([A-Za-z_][A-Za-z0-9_]*)>/u.exec(pattern.slice(i));
            if (nameMatch !== null) {
                out += `(?<${nameMatch[1]}>`;
                i += nameMatch[0].length - 1;
                continue;
            }
        }
        if (!inClass && ch === "(" && pattern.startsWith("(?P=", i)) {
            const refMatch = /^\(\?P=([A-Za-z_][A-Za-z0-9_]*)\)/u.exec(pattern.slice(i));
            if (refMatch !== null) {
                out += `\\k<${refMatch[1]}>`;
                i += refMatch[0].length - 1;
                continue;
            }
        }
        out += ch;
    }
    if (convertedEndAnchor) {
        out = out.replace(/(?<!\\)\\b([A-Za-z0-9_])(?=\$)/gu, "$1");
    }
    return out;
};

// {§matcher-prefix-claims} — a `/pattern/` that fails to compile on a leading or doubled `*` or `?` and
// is otherwise glob-shaped is read as that glob over each line: `*` is `.*`, `?` is `.`.
const readGlobRegex = (inner: string, flags: string): { pattern: string; flags: string } | null => {
    if (!/^[\w*?./ -]+$/u.test(inner) || !/[*?]/u.test(inner)) return null;
    const pattern = inner.replace(/[.]/gu, "\\.").replace(/\*+/gu, ".*").replace(/\?/gu, ".");
    try { new RegExp(pattern, flags); } catch { return null; }
    return { pattern, flags };
};

// {§parse-recovery} — PCRE inline modifiers such as `(?i)` are the pretrained spelling of flags:
// leading groups lift into `flags`, redundant groups already covered by `flags` are stripped, and
// remaining bare mid-pattern `(?[ims]+)` directives translate to ECMAScript scoped `(?flags:...)` groups.
const liftInlineFlags = (pattern: string, flags: string): { pattern: string; flags: string } => {
    let rest = pattern;
    let lifted = flags;
    while (true) {
        const leading = /^\(\?([ims]+)\)/u.exec(rest);
        if (leading === null) break;
        lifted = Array.from(new Set(lifted + leading[1])).join("");
        rest = rest.slice(leading[0].length);
    }
    if (!rest.includes("(?")) return { pattern: rest, flags: lifted };

    const transformSegment = (seg: string, activeFlags: string): string => {
        let out = "";
        let inClass = false;
        for (let i = 0; i < seg.length; i += 1) {
            const ch = seg[i];
            if (ch === "\\") {
                out += i + 1 < seg.length ? ch + seg[i + 1] : ch;
                i += 1;
                continue;
            }
            if (ch === "[" && !inClass) {
                inClass = true;
                out += ch;
                continue;
            }
            if (ch === "]" && inClass) {
                inClass = false;
                out += ch;
                continue;
            }
            if (!inClass && ch === "(" && seg[i + 1] === "?") {
                const mod = /^\(\?([ims]+)\)/u.exec(seg.slice(i));
                if (mod !== null) {
                    const missing = [...new Set(mod[1])].filter((f) => !activeFlags.includes(f)).join("");
                    const afterMod = i + mod[0].length;
                    if (missing.length === 0) {
                        i = afterMod - 1;
                        continue;
                    }
                    let j = afterMod;
                    let subClass = false;
                    let depth = 0;
                    while (j < seg.length) {
                        const c = seg[j];
                        if (c === "\\") { j += 2; continue; }
                        if (c === "[" && !subClass) { subClass = true; j += 1; continue; }
                        if (c === "]" && subClass) { subClass = false; j += 1; continue; }
                        if (!subClass) {
                            if (c === "(") depth += 1;
                            else if (c === ")") {
                                if (depth === 0) break;
                                depth -= 1;
                            } else if (c === "|" && depth === 0) {
                                break;
                            }
                        }
                        j += 1;
                    }
                    const inner = transformSegment(seg.slice(afterMod, j), activeFlags + missing);
                    out += `(?${missing}:${inner})`;
                    i = j - 1;
                    continue;
                }
            }
            out += ch;
        }
        return out;
    };

    return { pattern: transformSegment(rest, lifted), flags: lifted };
};

const stripLeadingTilde = (pattern: string): string => {
    if (!/^~(?=[A-Za-z0-9_"'])/u.test(pattern)) return pattern;
    return pattern.slice(1);
};

const normalizeXPathCandidate = (candidate: string): string =>
    candidate
        .replace(/^\/{3,}/u, "//")
        .replace(/\/+$/u, "")
        .replace(/(?<=\/@[A-Za-z_*][\w.:-]*)\/text\(\)/gu, "");

const tryParseEscapedSlashXPath = (raw: string): string | null => {
    if (!/^\/(?:\\\/)+[A-Za-z_*].*\/$/u.test(raw)) return null;
    if (!/(?:\\?\[@[A-Za-z_*][\w.:-]*\s*=|\\\/@[A-Za-z_*]|\\\/(?:text|node|comment|processing-instruction)\\?\(\\?\))/u.test(raw)) {
        return null;
    }
    const unescaped = raw
        .slice(1, -1)
        .replace(/\\\//gu, "/")
        .replace(/\\([[\]()])/gu, "$1");
    const normalized = normalizeXPathCandidate(unescaped.startsWith("//") ? unescaped : `//${unescaped.replace(/^\/+/u, "")}`);
    try {
        xpath.parse(normalized);
        return normalized;
    } catch {
        return null;
    }
};

const repairUnbalancedRegexDelimiters = (pattern: string): string | null => {
    if (!/[A-Za-z0-9_]/u.test(pattern)) return null;
    const toEscape = new Set<number>();
    let classOpen: number | null = null;
    for (let i = 0; i < pattern.length; i += 1) {
        const ch = pattern[i];
        if (ch === "\\") {
            i += 1;
            continue;
        }
        if (ch === "[" && classOpen === null) {
            classOpen = i;
        } else if (ch === "]" && classOpen !== null) {
            classOpen = null;
        }
    }
    if (classOpen !== null) {
        toEscape.add(classOpen);
    }
    let inClass = false;
    const openParens: number[] = [];
    for (let i = 0; i < pattern.length; i += 1) {
        const ch = pattern[i];
        if (ch === "\\") {
            i += 1;
            continue;
        }
        if (ch === "[" && !toEscape.has(i) && !inClass) {
            inClass = true;
            continue;
        }
        if (ch === "]" && inClass) {
            inClass = false;
            continue;
        }
        if (inClass) continue;
        if (ch === "(") {
            openParens.push(i);
        } else if (ch === ")") {
            if (openParens.length > 0) {
                openParens.pop();
            } else {
                toEscape.add(i);
            }
        }
    }
    for (const idx of openParens) {
        toEscape.add(idx);
    }
    if (toEscape.size === 0) return null;
    let out = "";
    for (let i = 0; i < pattern.length; i += 1) {
        if (toEscape.has(i)) out += "\\";
        out += pattern[i];
    }
    return out;
};

// {§parse-recovery}
const isSedRange = (raw: string): boolean =>
    /^\/(?:\\.|[^\\/])+\/[a-z]*(?:\s*,\s*(?:\/(?:\\.|[^\\/])+\/[a-z]*|[+-]?\d+)?)+$/iu.test(raw);

// {§parse-recovery} — on `edit`, a single-line `/...` snippet whose interior `/` is followed by
// non-flag literal text (such as `"/contact-us/'}index.md)"` or `"/api/v1/users"`) is literal code,
// whereas `/pattern/` with empty or letter flags stays in the regex dialect so invalid flags refuse cleanly.
export const isSlashLiteralCandidate = (raw: string): boolean => {
    if (!raw.startsWith("/") || raw.startsWith("//") || raw.length <= 1 || isSedRange(raw)) return false;
    const close = regexClose(raw);
    if (close <= 0) return false;
    const tail = raw.slice(close + 1);
    return tail.length > 0 && !/^[ \t]*-?[A-Za-z]*[ \t]*$/u.test(tail);
};

const tryParseSlashRegex = (raw: string, modelTier = false):
    { ok: true; pattern: string; flags: string }
    | { ok: false; reason: "empty" }
    | { ok: false; reason: "trailing" }
    | { ok: false; reason: "invalid"; detail: string; flags: string; pattern: string } => {
    let i = 1;
    let inClass = false;
    while (i < raw.length) {
        if (raw[i] === "\\") { i += 2; continue; }
        if (raw[i] === "[") {
            inClass = true;
            i++;
            continue;
        }
        if (raw[i] === "]" && inClass) {
            inClass = false;
            i++;
            continue;
        }
        if (raw[i] === "/" && !inClass) break;
        i++;
    }
    if (i >= raw.length && inClass) {
        const closeMatch = /(?<!\\)\/([dgimsuvy]*)$/u.exec(raw);
        if (closeMatch !== null && closeMatch.index > 0) {
            i = closeMatch.index;
            inClass = false;
        }
    }
    if (i >= raw.length) {
        if (raw.length === 1) return { ok: false, reason: "empty" };
        const inline = liftInlineFlags(stripLeadingTilde(normalizeRegexAnchors(raw.slice(1))), "");
        try { new RegExp(inline.pattern, inline.flags); }
        catch (e) { return { ok: false, reason: "invalid", detail: detail(e), flags: inline.flags, pattern: inline.pattern }; }
        return { ok: true, pattern: inline.pattern, flags: inline.flags };
    }
    const rawAuthored = raw.slice(i + 1);
    const authored = modelTier && /^[A-Za-z]*[\t ]+$/u.test(rawAuthored)
        ? rawAuthored.replace(/[\t ]+$/u, "")
        : rawAuthored;
    // {§matcher-prefix-claims} — `-i` after the closing slash is the flag `i`, as a shell would take it.
    const shell = /^[\t ]*-([A-Za-z]+)[\t ]*$/u.exec(authored);
    const trailing = shell === null ? /^([A-Za-z]*)[\t ]/u.exec(authored) : null;
    const inline = liftInlineFlags(stripLeadingTilde(normalizeRegexAnchors(raw.slice(1, i))), shell?.[1] ?? trailing?.[1] ?? authored);
    let { pattern } = inline;
    const { flags } = inline;
    try { new RegExp(pattern, flags); }
    catch (e) {
        const repaired = /^[dgimsuvy]*$/u.test(flags) ? repairUnbalancedRegexDelimiters(pattern) : null;
        if (repaired === null) return { ok: false, reason: "invalid", detail: detail(e), flags, pattern };
        try { new RegExp(repaired, flags); }
        catch { return { ok: false, reason: "invalid", detail: detail(e), flags, pattern }; }
        pattern = repaired;
    }
    if (trailing !== null) return { ok: false, reason: "trailing" };
    return { ok: true, pattern, flags };
};

// {§parse-recovery} — on `find` and `read`, comma- or pipe-separated `/pattern/flags` literals
// (including `/branch1|/branch2/` where each top-level alternation prefixes `/`) fold into alternation.
const readBranchSlashList = (raw: string): { pattern: string; flags: string } | null => {
    if (!raw.startsWith("/") || raw.startsWith("//")) return null;
    const body = raw.slice(1);
    const segments: string[] = [];
    let inClass = false;
    let parenDepth = 0;
    let segStart = 0;
    for (let i = 0; i < body.length; i += 1) {
        const ch = body[i];
        if (ch === "\\") {
            i += 1;
            continue;
        }
        if (ch === "[" && !inClass) {
            inClass = true;
            continue;
        }
        if (ch === "]" && inClass) {
            inClass = false;
            continue;
        }
        if (inClass) continue;
        if (ch === "(") {
            parenDepth += 1;
            continue;
        }
        if (ch === ")" && parenDepth > 0) {
            parenDepth -= 1;
            continue;
        }
        if (ch === "|" && parenDepth === 0) {
            if (body[i + 1] !== "/") return null;
            segments.push(body.slice(segStart, i));
            segStart = i + 2;
            i += 1;
        }
    }
    if (segments.length === 0) return null;
    segments.push(body.slice(segStart));
    const last = segments.at(-1) ?? "";
    const closeMatch = /(?<!\\)\/([dgimsuvy]*)$/u.exec(last);
    let trailingFlags = "";
    if (closeMatch !== null) {
        segments[segments.length - 1] = last.slice(0, closeMatch.index);
        trailingFlags = closeMatch[1];
    } else if (!/(?<!\\)\$$/u.test(last)) {
        return null;
    }
    if (segments.some((seg) => seg.length === 0 || !/^[A-Za-z0-9_^\\.([\]]/u.test(seg))) {
        return null;
    }
    const parsed: Array<{ pattern: string; flags: string }> = [];
    for (const seg of segments) {
        const result = tryParseSlashRegex(`/${seg}/${trailingFlags}`);
        if (!result.ok) return null;
        parsed.push({ pattern: result.pattern, flags: result.flags });
    }
    const pattern = parsed.map((item) => `(?:${item.pattern})`).join("|");
    const flags = Array.from(new Set(parsed.map((item) => item.flags).join(""))).join("");
    try { new RegExp(pattern, flags); } catch { return null; }
    return { pattern, flags };
};

const splitTopLevelPipes = (input: string): string[] => {
    const parts: string[] = [];
    let inClass = false;
    let parenDepth = 0;
    let start = 0;
    for (let i = 0; i < input.length; i += 1) {
        const ch = input[i];
        if (ch === "\\") { i += 1; continue; }
        if (ch === "[" && !inClass) { inClass = true; continue; }
        if (ch === "]" && inClass) { inClass = false; continue; }
        if (inClass) continue;
        if (ch === "(") { parenDepth += 1; continue; }
        if (ch === ")" && parenDepth > 0) { parenDepth -= 1; continue; }
        if (ch === "|" && parenDepth === 0) {
            parts.push(input.slice(start, i));
            start = i + 1;
        }
    }
    parts.push(input.slice(start));
    return parts;
};

const readMixedPipeRegexList = (raw: string): { pattern: string; flags: string } | null => {
    if (!raw.startsWith("/") || raw.startsWith("//")) return null;
    const rawParts = splitTopLevelPipes(raw);
    if (rawParts.length < 2 || rawParts.some((part) => part.length === 0)) return null;
    const branches: Array<{ kind: "closed" | "unclosed-slash" | "unslashed"; pattern: string; flags: string }> = [];
    for (let idx = 0; idx < rawParts.length; idx += 1) {
        const prevClosed = idx > 0 && branches[idx - 1]?.kind === "closed";
        const candidate = prevClosed ? rawParts[idx].replace(/^[\t ]+/u, "") : rawParts[idx];
        if (candidate.length === 0) return null;
        if (candidate.startsWith("/")) {
            if (candidate.startsWith("//")) return null;
            const closeIdx = regexClose(candidate);
            if (closeIdx > 1) {
                const tail = candidate.slice(closeIdx + 1).replace(/[\t ]+$/u, "");
                if (!/^[dgimsuvy]*$/u.test(tail)) return null;
                const parsed = tryParseSlashRegex(`${candidate.slice(0, closeIdx + 1)}${tail}`, true);
                if (!parsed.ok) return null;
                branches.push({ kind: "closed", pattern: parsed.pattern, flags: parsed.flags });
                continue;
            }
            if (closeIdx !== -1) return null;
            const inner = candidate.slice(1);
            if (inner.length === 0 || !/^[A-Za-z0-9_^\\.([\t '<"-]/u.test(inner)) return null;
            const parsed = tryParseSlashRegex(candidate, true);
            if (!parsed.ok) return null;
            branches.push({ kind: "unclosed-slash", pattern: parsed.pattern, flags: parsed.flags });
            continue;
        }
        if (idx === rawParts.length - 1 && /(?<!\/)\/[dgimsuvy]*[\t ]*$/u.test(candidate)) {
            return null;
        }
        const inline = liftInlineFlags(normalizeRegexAnchors(candidate), "");
        let branchPattern = inline.pattern;
        try {
            new RegExp(branchPattern, inline.flags);
        } catch {
            const repaired = repairUnbalancedRegexDelimiters(branchPattern);
            if (repaired === null) return null;
            try { new RegExp(repaired, inline.flags); } catch { return null; }
            branchPattern = repaired;
        }
        branches.push({ kind: "unslashed", pattern: branchPattern, flags: inline.flags });
    }
    const hasClosed = branches.some((b) => b.kind === "closed");
    const slashCount = branches.filter((b) => b.kind !== "unslashed").length;
    if (!hasClosed && slashCount < 2) return null;
    const pattern = branches.map((b) => `(?:${b.pattern})`).join("|");
    const flags = Array.from(new Set(branches.map((b) => b.flags).join(""))).join("");
    try { new RegExp(pattern, flags); } catch { return null; }
    return { pattern, flags };
};

const readRegexList = (raw: string, modelTier = false): { pattern: string; flags: string } | null => {
    const items: string[] = [];
    let rest = raw;
    let closedListOk = true;
    while (rest.length > 0) {
        if (!rest.startsWith("/") || rest.startsWith("//")) { closedListOk = false; break; }
        const close = regexClose(rest);
        if (close <= 1) { closedListOk = false; break; }
        const after = /^([A-Za-z]*)(.*)$/su.exec(rest.slice(close + 1));
        if (after === null) { closedListOk = false; break; }
        items.push(rest.slice(0, close + 1 + after[1].length));
        const tail = after[2];
        if (tail === "" || (modelTier && /^[\t ]+$/u.test(tail))) break;
        const sep = /^\s*(?:,|\|)\s*(?=\/)/u.exec(tail);
        if (sep === null) { closedListOk = false; break; }
        rest = tail.slice(sep[0].length);
    }
    if (closedListOk && items.length >= 2) {
        const parsed: Array<{ pattern: string; flags: string }> = [];
        let allOk = true;
        for (const item of items) {
            const result = tryParseSlashRegex(item, modelTier);
            if (!result.ok) { allOk = false; break; }
            parsed.push({ pattern: result.pattern, flags: result.flags });
        }
        if (allOk) {
            const pattern = parsed.map((item) => `(?:${item.pattern})`).join("|");
            const flags = Array.from(new Set(parsed.map((item) => item.flags).join(""))).join("");
            try {
                new RegExp(pattern, flags);
                return { pattern, flags };
            } catch { /* fall through */ }
        }
    }
    const branchList = readBranchSlashList(raw);
    if (branchList !== null) return branchList;
    return modelTier ? readMixedPipeRegexList(raw) : null;
};

const repairUnescapedInteriorSlashes = (raw: string): { pattern: string; flags: string } | null => {
    const outer = /^\/(.+)\/([dgimsuvy]*)$/u.exec(raw);
    if (outer === null) return null;
    const [, inner, flags] = outer;
    let inClass = false;
    let escaped = "";
    let changed = false;
    for (let i = 0; i < inner.length; i += 1) {
        const ch = inner[i];
        if (ch === "\\") {
            escaped += i + 1 < inner.length ? ch + inner[i + 1] : ch;
            i += 1;
            continue;
        }
        if (ch === "[" && !inClass) {
            inClass = true;
            escaped += ch;
            continue;
        }
        if (ch === "]" && inClass) {
            inClass = false;
            escaped += ch;
            continue;
        }
        if (ch === "/" && !inClass) {
            escaped += "\\/";
            changed = true;
            continue;
        }
        escaped += ch;
    }
    if (!changed) return null;
    const parsed = tryParseSlashRegex(`/${escaped}/${flags}`);
    return parsed.ok ? { pattern: parsed.pattern, flags: parsed.flags } : null;
};

const normalizeJsonPathFilterEquals = (raw: string): string => {
    if (!raw.includes("?(") && !raw.includes("?@") && !raw.includes("? ")) return raw;
    let out = "";
    let quote: "'" | '"' | null = null;
    let filterDepth = 0;
    for (let i = 0; i < raw.length; i += 1) {
        const ch = raw[i];
        if (quote !== null) {
            out += ch;
            if (ch === "\\" && i + 1 < raw.length) {
                i += 1;
                out += raw[i];
            } else if (ch === quote) {
                quote = null;
            }
            continue;
        }
        if (ch === "'" || ch === '"') {
            quote = ch;
            out += ch;
            continue;
        }
        if (ch === "[" && raw[i + 1] === "?") {
            filterDepth += 1;
            out += ch;
            continue;
        }
        if (ch === "]" && filterDepth > 0) {
            filterDepth -= 1;
            out += ch;
            continue;
        }
        if (filterDepth > 0 && ch === "=") {
            const prev = raw[i - 1] ?? "";
            const next = raw[i + 1] ?? "";
            if (prev !== "!" && prev !== "<" && prev !== ">" && prev !== "=" && prev !== "~" && next !== "=" && next !== "~") {
                out += "==";
                continue;
            }
        }
        out += ch;
    }
    return out;
};

const normalizeJsonPathBraceUnions = (raw: string): string => {
    if (!raw.includes(".{")) return raw;
    let out = "";
    let quote: "'" | '"' | null = null;
    let bracketDepth = 0;
    for (let i = 0; i < raw.length; i += 1) {
        const ch = raw[i];
        if (quote !== null) {
            out += ch;
            if (ch === "\\" && i + 1 < raw.length) {
                i += 1;
                out += raw[i];
            } else if (ch === quote) {
                quote = null;
            }
            continue;
        }
        if (ch === "'" || ch === '"') {
            quote = ch;
            out += ch;
            continue;
        }
        if (ch === "[") {
            bracketDepth += 1;
            out += ch;
            continue;
        }
        if (ch === "]" && bracketDepth > 0) {
            bracketDepth -= 1;
            out += ch;
            continue;
        }
        if (bracketDepth === 0 && ch === "." && raw[i + 1] === "{") {
            const closeIdx = raw.indexOf("}", i + 2);
            if (closeIdx !== -1) {
                const inner = raw.slice(i + 2, closeIdx).trim();
                const parts = inner.split(",").map((part) => part.trim());
                if (
                    parts.length >= 1
                    && parts.every((part) => /^[A-Za-z_$][A-Za-z0-9_$-]*$/u.test(part))
                ) {
                    const isDescendant = out.endsWith(".");
                    const selector = `[${parts.map((part) => `'${part}'`).join(",")}]`;
                    out += isDescendant ? `.${selector}` : selector;
                    i = closeIdx;
                    continue;
                }
            }
        }
        out += ch;
    }
    return out;
};

export const foldRegexModifierFlags = (matcher: MatcherBody, extraFlags: string): MatcherBody => {
    if (extraFlags.length === 0) return matcher;
    if (matcher.dialect === "regex") {
        const flags = Array.from(new Set(matcher.flags + extraFlags)).join("");
        try {
            new RegExp(matcher.pattern, flags);
            return { ...matcher, flags };
        } catch {
            return matcher;
        }
    }
    if (matcher.dialect === "glob") {
        const inline = liftInlineFlags(normalizeRegexAnchors(matcher.raw), extraFlags);
        try {
            new RegExp(inline.pattern, inline.flags);
            return { dialect: "regex", raw: matcher.raw, pattern: inline.pattern, flags: inline.flags };
        } catch {
            const repaired = repairUnbalancedRegexDelimiters(inline.pattern);
            if (repaired !== null) {
                try {
                    new RegExp(repaired, inline.flags);
                    return { dialect: "regex", raw: matcher.raw, pattern: repaired, flags: inline.flags };
                } catch { /* fall through */ }
            }
        }
    }
    return matcher;
};

// {§matcher-prefix-claims}
export const parseMatcher = (body: string, op = "read", _pos: Position = { line: 0, column: 0 }, modelTier = false): MatcherBody => {
    const raw = body.replace(/(?:\r\n|\r|\n)$/u, "");
    if (/[\r\n]/u.test(raw)) {
        const multiCandidate = modelTier ? raw.replace(/(?<=(?<!\\)\/[dgimsuvy]*)[\t ]+$/u, "") : raw;
        if (multiCandidate.startsWith("/") && !multiCandidate.startsWith("//") && /(?<!\\)\/[dgimsuvy]*$/u.test(multiCandidate)) {
            const regex = tryParseSlashRegex(multiCandidate, modelTier);
            if (regex.ok) return { dialect: "regex", raw, pattern: regex.pattern, flags: regex.flags };
        }
        return { dialect: "glob", raw };
    }
    if (raw.startsWith("//")) {
        const candidate = (!raw.startsWith("///") || /^\/{3,}[^/\s].*\/$/u.test(raw))
            ? normalizeXPathCandidate(raw)
            : raw;
        try { xpath.parse(candidate); }
        catch (e) {
            const repaired = candidate.replace(/(?<=[A-Za-z0-9_*\]])@(?=[A-Za-z_*])/gu, "/@");
            if (repaired !== raw) {
                try {
                    xpath.parse(repaired);
                    return { dialect: "xpath", raw: repaired };
                } catch { /* fall through */ }
            }
            if (
                (op === "find" || op === "read")
                && !raw.startsWith("///")
                && /^\/\/[A-Za-z_]/u.test(raw)
                && !/[@[\]:]{2}|[@[\]]/u.test(raw)
                && /(?:[|\s]|\.\*)/u.test(raw)
            ) {
                const singleSlash = `/${raw.slice(2).replaceAll(/\|\/\/+/gu, "|")}`;
                const asRegex = tryParseSlashRegex(singleSlash, modelTier);
                if (asRegex.ok) return { dialect: "regex", raw, pattern: asRegex.pattern, flags: asRegex.flags };
            }
            if (modelTier && (op === "find" || op === "read")) {
                const inline = liftInlineFlags(normalizeRegexAnchors(raw), "");
                try {
                    new RegExp(inline.pattern, inline.flags);
                    return { dialect: "regex", raw, pattern: inline.pattern, flags: inline.flags };
                } catch { /* fall through */ }
            }
            return unreadable(raw, `pattern leads with \`//\` but is not a valid xpath selector - ${detail(e)}`,
                "Write an XPath 1.0 selector after `//`, such as `//dependencies/*`.");
        }
        return { dialect: "xpath", raw: candidate };
    }
    // {§parse-recovery} — a matcher opening with `^` or closing with `$` is a regex written without slashes or flags.
    if (raw.startsWith("^") || (raw.length > 1 && !/^[/$~&]/u.test(raw) && /(?<!\\)\$$/u.test(raw))) {
        const inline = liftInlineFlags(normalizeRegexAnchors(raw.startsWith("^") ? raw.slice(1) : raw), "");
        const pattern = raw.startsWith("^") ? `^${inline.pattern}` : inline.pattern;
        try { new RegExp(pattern, inline.flags); }
        catch (e) {
            const repaired = repairUnbalancedRegexDelimiters(pattern);
            if (repaired !== null) {
                try {
                    new RegExp(repaired, inline.flags);
                    return { dialect: "regex", raw, pattern: repaired, flags: inline.flags };
                } catch { /* fall through */ }
            }
            if (!raw.startsWith("^")) return { dialect: "glob", raw };
            return unreadable(raw, `pattern leads with \`^\` but is not a valid regex - ${detail(e)}`,
                REGEX_FORM);
        }
        return { dialect: "regex", raw, pattern, flags: inline.flags };
    }
    if (raw.startsWith("/")) {
        const escapedXPath = tryParseEscapedSlashXPath(raw);
        if (escapedXPath !== null) return { dialect: "xpath", raw: escapedXPath };
        const regex = tryParseSlashRegex(raw, modelTier);
        if (regex.ok) return { dialect: "regex", raw, pattern: regex.pattern, flags: regex.flags };
        if (op === "find" || op === "read") {
            const list = readRegexList(raw, modelTier);
            if (list !== null) return { dialect: "regex", raw, pattern: list.pattern, flags: list.flags };
        }
        if (isSedRange(raw)) return unreadable(raw,
            "Regex matcher contains a range suffix after its closing `/`.", REGEX_FORM);
        if (regex.reason === "trailing") {
            return unreadable(raw, "Regex matcher has trailing text after `/pattern/flags`.", REGEX_FORM);
        }
        if (regex.reason === "invalid") {
            const glob = readGlobRegex(regex.pattern, regex.flags);
            if (glob !== null) return { dialect: "regex", raw, pattern: glob.pattern, flags: glob.flags };
            if (
                regex.detail.includes("Invalid flags supplied")
                && !/(?<!\\)\/[dgimsuvy]*$/u.test(raw)
                && /^\/[A-Za-z_*]/u.test(raw)
                && /\/(?:@[A-Za-z_*]|[A-Za-z_*][\w.-]*\[|(?:text|node|comment|processing-instruction)\(\)|[A-Za-z_*][\w.-]*\/[A-Za-z_*@])/u.test(raw)
            ) {
                const normalized = normalizeXPathCandidate(raw);
                try {
                    xpath.parse(normalized);
                    return { dialect: "xpath", raw: normalized };
                } catch { /* fall through */ }
            }
            if ((op === "find" || op === "read") && !isSedRange(raw)) {
                const interiorCandidate = modelTier ? raw.replace(/(?<=(?<!\\)\/[dgimsuvy]*)[\t ]+$/u, "") : raw;
                const interiorSlash = repairUnescapedInteriorSlashes(interiorCandidate);
                if (interiorSlash !== null) {
                    return { dialect: "regex", raw, pattern: interiorSlash.pattern, flags: interiorSlash.flags };
                }
            }
        }
        const excerpt = raw.length > 80 ? `${raw.slice(0, 80)}…` : raw;
        return unreadable(raw,
            regex.reason === "empty"
                ? "`/` opens a regex matcher with no pattern."
                : `Invalid regex matcher (${regex.detail}): \`${excerpt}\`.`,
            REGEX_FORM);
    }
    if (raw.startsWith("$")) {
        // {§reno}: on the model tier, `$identifier` (`$find`, `$or`, `$schema`, `$ref`, `$PATH`)
        // is never RFC 9535 JSONPath (`$` must be alone or followed by `.`, `[`, or whitespace);
        // lower to a canonical escaped regex (or glob-regex when wildcards are present) so replay
        // never re-claims JSONPath.
        if (modelTier && /^\$[A-Za-z0-9_][A-Za-z0-9_$*?-]*$/u.test(raw)) {
            const asGlob = /(?<!\\)[*?]/u.test(raw) ? readGlobRegex(raw, "") : null;
            if (asGlob !== null) {
                return { dialect: "regex", raw, pattern: asGlob.pattern, flags: asGlob.flags };
            }
            const escaped = raw.replaceAll(/[.*+?^${}()|[\]\\/]/gu, "\\$&");
            return { dialect: "regex", raw, pattern: escaped, flags: "" };
        }
        try {
            JSONPATH.compile(raw);
            return { dialect: "jsonpath", raw };
        } catch (e) {
            // {§reno}: normalize single-`=` comparisons inside RFC 9535 `[?...]` filters (`[?(@.id = 'x')]` -> `==`)
            // and model-tier `.{k1,k2}` / `..{k1,k2}` brace projections (`$.detail.{a,b}` -> `$.detail['a','b']`).
            let normalized = normalizeJsonPathFilterEquals(raw);
            if (modelTier) {
                normalized = normalizeJsonPathBraceUnions(normalized);
            }
            if (normalized !== raw) {
                try {
                    JSONPATH.compile(normalized);
                    return { dialect: "jsonpath", raw: normalized };
                } catch {
                    // report original diagnostic below
                }
            }
            return unreadable(raw, `pattern leads with \`$\` but is not a valid jsonpath - ${detail(e)}`,
                "Write an RFC 9535 JSONPath after `$`, such as `$.items[?(@.price>500)]`.");
        }
    }
    if (raw.startsWith("~")) {
        if (raw.startsWith("~^") || (raw.startsWith("~/") && raw.length > 2 && !raw.startsWith("~//"))) {
            const inner = parseMatcher(raw.slice(1), op, { line: 0, column: 0 }, modelTier);
            if (inner.dialect === "regex") return { ...inner, raw };
        }
        return { dialect: "fts", raw };
    }
    if (raw.startsWith("&")) {
        const declNormalized = raw.replace(
            /^(&[<>]?)(?:async\s+def|def|class|function|fn|func|struct|interface|type|const|let|var)\s+(?=[^\s(&]+$)/u,
            "$1",
        );
        if (!GRAPH_MATCHER.test(declNormalized)) {
            const trimmed = raw.trim();
            return unreadable(raw, `Malformed graph matcher ${JSON.stringify(trimmed)}.`, 'pattern: "&symbol"');
        }
        return { dialect: "graph", raw: declNormalized };
    }
    // {§parse-recovery} — on `find` and `read`, a matcher opening with a PCRE inline
    // modifier group (`(?i)agy`, `(?i)gitea|forge`) is a regex written without slashes:
    // no glob begins with `(?`, so the group lifts into flags and the regex reflects as
    // canonical `/pattern/flags`.
    if ((op === "find" || op === "read") && /^\(\?[ims]+\)./u.test(raw)) {
        const inline = liftInlineFlags(normalizeRegexAnchors(raw), "");
        try {
            new RegExp(inline.pattern, inline.flags);
            return { dialect: "regex", raw, pattern: inline.pattern, flags: inline.flags };
        } catch {
            const repaired = repairUnbalancedRegexDelimiters(inline.pattern);
            if (repaired !== null) {
                try {
                    new RegExp(repaired, inline.flags);
                    return { dialect: "regex", raw, pattern: repaired, flags: inline.flags };
                } catch { /* fall through */ }
            }
        }
    }
    if (
        (op === "find" || op === "read")
        && !/[*+?@!]\(/u.test(raw)
        && !raw.includes("||")
        && /(?<=[A-Za-z0-9_.)\]\\])\|(?=[A-Za-z0-9_.([\\^])/u.test(raw)
    ) {
        const inline = liftInlineFlags(normalizeRegexAnchors(raw), "");
        try {
            new RegExp(inline.pattern, inline.flags);
            return { dialect: "regex", raw, pattern: inline.pattern, flags: inline.flags };
        } catch {
            const repaired = repairUnbalancedRegexDelimiters(inline.pattern);
            if (repaired !== null) {
                try {
                    new RegExp(repaired, inline.flags);
                    return { dialect: "regex", raw, pattern: repaired, flags: inline.flags };
                } catch { /* fall through */ }
            }
        }
    }
    return { dialect: "glob", raw };
};
