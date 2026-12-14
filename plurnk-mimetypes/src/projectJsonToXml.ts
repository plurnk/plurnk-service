// Project a deep-json structural tree to a deep-xml string per the framework's
// fixed convention. The two views must stay congruent — same conceptual tree,
// different syntax — so the model can write either jsonpath or xpath against
// the same entry and get matching reach ({§mimetype-channel-architecture}).

import { isRecord } from "@plurnk/plurnk-contracts";
import type { TextRegion } from "@plurnk/plurnk-contracts";

export const ATTRIBUTE_FIELDS = new Set([
    "line", "endLine", "column", "endColumn", "level",
]);

export const RESERVED_FIELDS = new Set([
    "type", "text", "attrs", ...ATTRIBUTE_FIELDS,
]);

// Namespace prefix and URI for framework-emitted bookkeeping attributes.
// Declared on the root element only; scopes the whole document.
export const PK_PREFIX = "pk";
export const PK_NS = "https://plurnk.xyz/deep-xml/1";

// Optional source-line resolver ({§mimetype-query}): for deepJson whose nodes carry no
// `line` of their own (raw parsed JSON/INI/etc.), the handler supplies a
// resolver keyed by JSON pointer. When present, it owns source coordinates;
// data fields cannot impersonate parser provenance.
type ProjectSpan = { line: number; endLine: number; column?: number; endColumn?: number };
export const isRegionList = (span: ProjectSpan | readonly TextRegion[]): span is readonly TextRegion[] => Array.isArray(span);
export type ProjectLineFor = (pointer: string) => ProjectSpan | readonly TextRegion[] | undefined;
export type ProjectionKind = "tree" | "value";

const VALID_XML_NAME_RE = /^[A-Za-z_][A-Za-z0-9_.-]*$/;
const ESCAPE_TEXT_RE = /[&<>]/;
const ESCAPE_ATTR_RE = /[&<"]/;

export function projectJsonToXml(
    json: unknown,
    rootName = "root",
    lineFor?: ProjectLineFor,
    kind: ProjectionKind = "tree",
): string {
    const chunks: string[] = [];
    writeValue(chunks, json, rootName, "", lineFor, kind, true);
    return chunks.join("");
}

// JSON Pointer token escape (RFC 6901).
export function ptrKey(k: string): string {
    if (!k.includes("~") && !k.includes("/")) return k;
    return k.replace(/~/g, "~0").replace(/\//g, "~1");
}

function pushResolvedLineAttrs(chunks: string[], lineFor: ProjectLineFor | undefined, pointer: string): void {
    const span = lineFor?.(pointer);
    if (!span) return;
    if (isRegionList(span)) {
        if (span.length > 0) {
            chunks.push(` ${PK_PREFIX}:regions="`, escapeAttr(JSON.stringify(span)), `"`);
        }
        return;
    }
    chunks.push(` ${PK_PREFIX}:line="${span.line}" ${PK_PREFIX}:endLine="${span.endLine}"`);
    if (span.column !== undefined && span.endColumn !== undefined) {
        chunks.push(` ${PK_PREFIX}:column="${span.column}" ${PK_PREFIX}:endColumn="${span.endColumn}"`);
    }
}

function writeValue(
    chunks: string[],
    value: unknown,
    elementName: string,
    pointer: string,
    lineFor: ProjectLineFor | undefined,
    kind: ProjectionKind,
    isRoot = false,
): void {
    if (value !== null && typeof value === "object" && !Array.isArray(value)) {
        writeObject(chunks, isRecord(value) ? value : {}, elementName, pointer, lineFor, kind, isRoot);
        return;
    }
    const tag = sanitizeElementName(elementName);
    chunks.push("<", tag);
    if (isRoot) chunks.push(` xmlns:${PK_PREFIX}="${PK_NS}"`);
    if (lineFor !== undefined) pushResolvedLineAttrs(chunks, lineFor, pointer);

    if (value === null || value === undefined) {
        chunks.push("/>");
        return;
    }
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
        chunks.push(">", escapeText(String(value)), "</", tag, ">");
        return;
    }
    if (Array.isArray(value)) {
        chunks.push(">");
        for (let i = 0; i < value.length; i += 1) {
            const childPtr = lineFor === undefined ? "" : `${pointer}/${i}`;
            writeValue(chunks, value[i], "item", childPtr, lineFor, kind, false);
        }
        chunks.push("</", tag, ">");
        return;
    }
    chunks.push("/>");
}

function writeObject(
    chunks: string[],
    obj: Record<string, unknown>,
    fallbackName: string,
    pointer: string,
    lineFor: ProjectLineFor | undefined,
    kind: ProjectionKind,
    isRoot = false,
): void {
    const tree = kind === "tree";
    const tag = tree && typeof obj.type === "string" && obj.type.length > 0
        ? sanitizeElementName(obj.type)
        : sanitizeElementName(fallbackName);

    chunks.push("<", tag);
    if (isRoot) chunks.push(` xmlns:${PK_PREFIX}="${PK_NS}"`);

    let hasOwnLine = false;
    if (tree) {
        for (const key of ATTRIBUTE_FIELDS) {
            if (lineFor !== undefined && key !== "level") continue;
            if (!(key in obj)) continue;
            const v = obj[key];
            if (v === null || v === undefined) continue;
            if (typeof v === "number") {
                chunks.push(` ${PK_PREFIX}:${key}="${v}"`);
                if (key === "line") hasOwnLine = true;
            } else if (typeof v === "string" && v.length > 0) {
                chunks.push(` ${PK_PREFIX}:${key}="`, escapeAttr(v), `"`);
                if (key === "line") hasOwnLine = true;
            }
        }
    }
    if (!hasOwnLine && lineFor !== undefined) {
        pushResolvedLineAttrs(chunks, lineFor, pointer);
    }

    const extraAttrs = tree ? obj.attrs : undefined;
    if (isRecord(extraAttrs)) {
        for (const [k, v] of Object.entries(extraAttrs)) {
            if (v === null || v === undefined) continue;
            if (typeof v === "number" || typeof v === "boolean") {
                chunks.push(" ", sanitizeElementName(k), `="${v}"`);
            } else if (typeof v === "string" && v.length > 0) {
                chunks.push(" ", sanitizeElementName(k), `="`, escapeAttr(v), `"`);
            }
        }
    }

    const openBracketIdx = chunks.length;
    chunks.push(">");
    const bodyStartIdx = chunks.length;

    if (tree && typeof obj.text === "string" && obj.text.length > 0) {
        chunks.push(escapeText(obj.text));
    }

    for (const [key, value] of Object.entries(obj)) {
        if (tree && RESERVED_FIELDS.has(key)) continue;
        if (value === undefined || (tree && value === null)) continue;
        const childPtr = lineFor === undefined ? "" : `${pointer}/${ptrKey(key)}`;
        if (Array.isArray(value)) {
            for (let i = 0; i < value.length; i += 1) {
                const itemPtr = lineFor === undefined ? "" : `${childPtr}/${i}`;
                writeValue(chunks, value[i], key, itemPtr, lineFor, kind, false);
            }
        } else {
            writeValue(chunks, value, key, childPtr, lineFor, kind, false);
        }
    }

    if (chunks.length === bodyStartIdx) {
        chunks[openBracketIdx] = "/>";
    } else {
        chunks.push("</", tag, ">");
    }
}

// XML element names must start with a letter/underscore and contain only
// letters, digits, hyphens, underscores, periods.
export function sanitizeElementName(name: string): string {
    if (name.length === 0) return "node";
    if (VALID_XML_NAME_RE.test(name)) return name;
    let out = "";
    const first = name.charCodeAt(0);
    out += isNameStart(first) ? name[0] : "_";
    for (let i = 1; i < name.length; i += 1) {
        const c = name.charCodeAt(i);
        out += isNameChar(c) ? name[i] : "_";
    }
    return out;
}

function isNameStart(c: number): boolean {
    return (c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a) || c === 0x5f;
}

function isNameChar(c: number): boolean {
    return isNameStart(c) || (c >= 0x30 && c <= 0x39) || c === 0x2d || c === 0x2e;
}

export function escapeText(text: string): string {
    if (!ESCAPE_TEXT_RE.test(text)) return text;
    return text.replace(/[&<>]/g, (c) => (c === "&" ? "&amp;" : c === "<" ? "&lt;" : "&gt;"));
}

export function escapeAttr(text: string): string {
    if (!ESCAPE_ATTR_RE.test(text)) return text;
    return text.replace(/[&<"]/g, (c) => (c === "&" ? "&amp;" : c === "<" ? "&lt;" : "&quot;"));
}
