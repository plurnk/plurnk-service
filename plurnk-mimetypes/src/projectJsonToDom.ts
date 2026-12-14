// Direct read-only XPath 1.0 DOM projection congruent with `projectJsonToXml`
// ({§mimetype-channel-architecture}, {§mimetype-query}). Avoids intermediate
// multi-megabyte XML string serialization, @xmldom/xmldom SAX parsing, and eager
// `Attr` allocation across large ASTs (#1763).

import { isRecord } from "@plurnk/plurnk-contracts";
import ParserCoordinates from "./ParserCoordinates.ts";
import type { TreeSitterNode } from "./TreeSitterExtractor.ts";
import {
    ATTRIBUTE_FIELDS,
    PK_NS,
    PK_PREFIX,
    RESERVED_FIELDS,
    escapeAttr,
    escapeText,
    isRegionList,
    ptrKey,
    sanitizeElementName,
    type ProjectLineFor,
    type ProjectionKind,
} from "./projectJsonToXml.ts";

const XMLNS_NS = "http://www.w3.org/2000/xmlns/";
const XML_IMPLEMENTATION = Object.freeze({
    hasFeature: (): boolean => false,
});

interface NodeListLike<T> extends ReadonlyArray<T> {
    item(index: number): T | null;
}

function toNodeList<T>(items: T[]): NodeListLike<T> {
    return Object.assign(items, {
        item: (index: number): T | null => items[index] ?? null,
    });
}

type ProjectedChildNode = ProjectedElement | ProjectedText;

class ProjectedAttr {
    readonly nodeType = 2;
    readonly firstChild = null;
    readonly nextSibling = null;
    readonly previousSibling = null;
    readonly parentNode = null;
    readonly ownerDocument: ProjectedDocument;
    readonly ownerElement: ProjectedElement;
    readonly namespaceURI: string | null;
    readonly prefix: string | null;
    readonly localName: string;
    readonly nodeName: string;
    readonly name: string;
    readonly value: string;

    constructor(
        ownerElement: ProjectedElement,
        namespaceURI: string | null,
        prefix: string | null,
        localName: string,
        value: string,
    ) {
        this.ownerDocument = ownerElement.ownerDocument;
        this.ownerElement = ownerElement;
        this.namespaceURI = namespaceURI;
        this.prefix = prefix;
        this.localName = localName;
        const qname = prefix === null ? localName : `${prefix}:${localName}`;
        this.nodeName = qname;
        this.name = qname;
        this.value = value;
    }

    get nodeValue(): string {
        return this.value;
    }

    toString(): string {
        return `${this.nodeName}="${escapeAttr(this.value)}"`;
    }
}

class ProjectedText {
    readonly nodeType = 3;
    readonly nodeName = "#text";
    readonly localName = null;
    readonly prefix = null;
    readonly namespaceURI = null;
    readonly firstChild = null;
    readonly ownerDocument: ProjectedDocument;
    readonly parentNode: ProjectedElement;
    nextSibling: ProjectedChildNode | null = null;
    previousSibling: ProjectedChildNode | null = null;
    data: string;

    constructor(ownerDocument: ProjectedDocument, parentNode: ProjectedElement, data: string) {
        this.ownerDocument = ownerDocument;
        this.parentNode = parentNode;
        this.data = data;
    }

    get nodeValue(): string {
        return this.data;
    }

    set nodeValue(value: string) {
        this.data = value;
    }

    toString(): string {
        return escapeText(this.data);
    }
}

class ProjectedElement {
    readonly nodeType = 1;
    readonly namespaceURI = null;
    readonly prefix = null;
    readonly nodeValue = null;
    readonly ownerDocument: ProjectedDocument;
    readonly parentNode: ProjectedDocument | ProjectedElement;
    readonly localName: string;
    readonly nodeName: string;
    readonly tagName: string;
    firstChild: ProjectedChildNode | null = null;
    #lastChild: ProjectedChildNode | null = null;
    nextSibling: ProjectedChildNode | null = null;
    previousSibling: ProjectedChildNode | null = null;

    #line: string | number | undefined;
    #endLine: string | number | undefined;
    #column: string | number | undefined;
    #endColumn: string | number | undefined;
    #level: string | number | undefined;
    #regions: string | undefined;
    #contentAttrs: Array<readonly [string, string]> | null = null;
    #attrsCache: NodeListLike<ProjectedAttr> | null = null;
    #childrenCache: NodeListLike<ProjectedChildNode> | null = null;

    constructor(
        ownerDocument: ProjectedDocument,
        parentNode: ProjectedDocument | ProjectedElement,
        tag: string,
    ) {
        this.ownerDocument = ownerDocument;
        this.parentNode = parentNode;
        this.localName = tag;
        this.nodeName = tag;
        this.tagName = tag;
    }

    appendProjectedChild(child: ProjectedChildNode): void {
        if (this.#lastChild === null) {
            this.firstChild = child;
            this.#lastChild = child;
        } else {
            child.previousSibling = this.#lastChild;
            this.#lastChild.nextSibling = child;
            this.#lastChild = child;
        }
    }

    setPkField(key: string, value: string | number): void {
        switch (key) {
            case "line":
                this.#line = value;
                break;
            case "endLine":
                this.#endLine = value;
                break;
            case "column":
                this.#column = value;
                break;
            case "endColumn":
                this.#endColumn = value;
                break;
            case "level":
                this.#level = value;
                break;
            case "regions":
                this.#regions = String(value);
                break;
        }
    }

    addContentAttr(name: string, value: string): void {
        if (this.#contentAttrs === null) {
            this.#contentAttrs = [[name, value]];
            return;
        }
        for (let i = 0; i < this.#contentAttrs.length; i += 1) {
            if (this.#contentAttrs[i][0] === name) {
                this.#contentAttrs[i] = [name, value];
                return;
            }
        }
        this.#contentAttrs.push([name, value]);
    }

    #pkValue(name: string): string | number | undefined {
        switch (name) {
            case "line":
                return this.#line;
            case "endLine":
                return this.#endLine;
            case "column":
                return this.#column;
            case "endColumn":
                return this.#endColumn;
            case "level":
                return this.#level;
            case "regions":
                return this.#regions;
            default:
                return undefined;
        }
    }

    hasPkAttributes(): boolean {
        return this.#line !== undefined
            || this.#endLine !== undefined
            || this.#column !== undefined
            || this.#endColumn !== undefined
            || this.#level !== undefined
            || this.#regions !== undefined;
    }

    hasAttributeNS(ns: string | null, localName: string): boolean {
        if (ns === PK_NS) return this.#pkValue(localName) !== undefined;
        if (!ns && this.#contentAttrs !== null) {
            return this.#contentAttrs.some(([k]) => k === localName);
        }
        if (ns === XMLNS_NS && localName === PK_PREFIX && this.parentNode === this.ownerDocument) {
            return true;
        }
        return false;
    }

    getAttributeNS(ns: string | null, localName: string): string | null {
        if (ns === PK_NS) {
            const v = this.#pkValue(localName);
            return v === undefined ? null : String(v);
        }
        if (!ns && this.#contentAttrs !== null) {
            for (const [k, v] of this.#contentAttrs) {
                if (k === localName) return v;
            }
            return null;
        }
        if (ns === XMLNS_NS && localName === PK_PREFIX && this.parentNode === this.ownerDocument) {
            return PK_NS;
        }
        return null;
    }

    getAttribute(name: string): string | null {
        if (name === `xmlns:${PK_PREFIX}` && this.parentNode === this.ownerDocument) {
            return PK_NS;
        }
        if (name.startsWith(`${PK_PREFIX}:`)) {
            return this.getAttributeNS(PK_NS, name.slice(PK_PREFIX.length + 1));
        }
        return this.getAttributeNS(null, name);
    }

    getAttributeNodeNS(ns: string | null, localName: string): ProjectedAttr | null {
        const normalizedNs = ns === "" ? null : ns;
        for (const attr of this.attributes) {
            if (attr.namespaceURI === normalizedNs && attr.localName === localName) {
                return attr;
            }
        }
        return null;
    }

    get attributes(): NodeListLike<ProjectedAttr> {
        if (this.#attrsCache !== null) return this.#attrsCache;
        const attrs: ProjectedAttr[] = [];
        if (this.parentNode === this.ownerDocument) {
            attrs.push(new ProjectedAttr(this, XMLNS_NS, "xmlns", PK_PREFIX, PK_NS));
        }
        for (const key of ["line", "endLine", "column", "endColumn", "level", "regions"] as const) {
            const v = this.#pkValue(key);
            if (v !== undefined) {
                attrs.push(new ProjectedAttr(this, PK_NS, PK_PREFIX, key, String(v)));
            }
        }
        if (this.#contentAttrs !== null) {
            for (const [k, v] of this.#contentAttrs) {
                attrs.push(new ProjectedAttr(this, null, null, k, v));
            }
        }
        this.#attrsCache = toNodeList(attrs);
        return this.#attrsCache;
    }

    get childNodes(): NodeListLike<ProjectedChildNode> {
        if (this.#childrenCache !== null) return this.#childrenCache;
        const list: ProjectedChildNode[] = [];
        for (let cur = this.firstChild; cur !== null; cur = cur.nextSibling) {
            list.push(cur);
        }
        this.#childrenCache = toNodeList(list);
        return this.#childrenCache;
    }

    writeXml(chunks: string[], pkDeclaredInScope: boolean): void {
        chunks.push("<", this.localName);
        const declarePk = this.parentNode === this.ownerDocument
            || (!pkDeclaredInScope && this.hasPkAttributes());
        if (declarePk) {
            chunks.push(` xmlns:${PK_PREFIX}="${PK_NS}"`);
        }
        const nextPkScope = pkDeclaredInScope || declarePk;

        for (const key of ["line", "endLine", "column", "endColumn", "level", "regions"] as const) {
            const v = this.#pkValue(key);
            if (v === undefined) continue;
            if (typeof v === "number") {
                chunks.push(` ${PK_PREFIX}:${key}="${v}"`);
            } else {
                chunks.push(` ${PK_PREFIX}:${key}="`, escapeAttr(v), `"`);
            }
        }
        if (this.#contentAttrs !== null) {
            for (const [k, v] of this.#contentAttrs) {
                chunks.push(" ", k, `="`, escapeAttr(v), `"`);
            }
        }
        if (this.firstChild === null) {
            chunks.push("/>");
            return;
        }
        chunks.push(">");
        for (let cur: ProjectedChildNode | null = this.firstChild; cur !== null; cur = cur.nextSibling) {
            if (cur instanceof ProjectedText) {
                chunks.push(escapeText(cur.data));
            } else {
                cur.writeXml(chunks, nextPkScope);
            }
        }
        chunks.push("</", this.localName, ">");
    }

    toString(): string {
        const chunks: string[] = [];
        this.writeXml(chunks, false);
        return chunks.join("");
    }
}

export class ProjectedDocument {
    readonly nodeType = 9;
    readonly nodeName = "#document";
    readonly localName = null;
    readonly prefix = null;
    readonly namespaceURI = null;
    readonly nodeValue = null;
    readonly ownerDocument = null;
    readonly parentNode = null;
    readonly nextSibling = null;
    readonly previousSibling = null;
    readonly implementation = XML_IMPLEMENTATION;
    documentElement: ProjectedElement | null = null;
    #childrenCache: NodeListLike<ProjectedElement> | null = null;

    get firstChild(): ProjectedElement | null {
        return this.documentElement;
    }

    get childNodes(): NodeListLike<ProjectedElement> {
        if (this.#childrenCache !== null) return this.#childrenCache;
        this.#childrenCache = toNodeList(this.documentElement === null ? [] : [this.documentElement]);
        return this.#childrenCache;
    }

    getElementsByTagName(tagName: string): NodeListLike<ProjectedElement> {
        const out: ProjectedElement[] = [];
        if (this.documentElement === null) return toNodeList(out);
        const matchAll = tagName === "*";
        const stack: ProjectedElement[] = [this.documentElement];
        while (stack.length > 0) {
            const el = stack.pop()!;
            if (matchAll || el.localName === tagName) out.push(el);
            const elementChildren: ProjectedElement[] = [];
            for (let cur = el.firstChild; cur !== null; cur = cur.nextSibling) {
                if (cur instanceof ProjectedElement) elementChildren.push(cur);
            }
            for (let i = elementChildren.length - 1; i >= 0; i -= 1) {
                stack.push(elementChildren[i]);
            }
        }
        return toNodeList(out);
    }

    toString(): string {
        return this.documentElement === null ? "" : this.documentElement.toString();
    }
}

function applyResolvedLineAttrs(
    el: ProjectedElement,
    lineFor: ProjectLineFor | undefined,
    pointer: string,
): void {
    const span = lineFor?.(pointer);
    if (!span) return;
    if (isRegionList(span)) {
        if (span.length > 0) el.setPkField("regions", JSON.stringify(span));
        return;
    }
    el.setPkField("line", span.line);
    el.setPkField("endLine", span.endLine);
    if (span.column !== undefined && span.endColumn !== undefined) {
        el.setPkField("column", span.column);
        el.setPkField("endColumn", span.endColumn);
    }
}

function buildValueNode(
    doc: ProjectedDocument,
    parent: ProjectedDocument | ProjectedElement,
    value: unknown,
    elementName: string,
    pointer: string,
    lineFor: ProjectLineFor | undefined,
    kind: ProjectionKind,
): ProjectedElement {
    if (value !== null && typeof value === "object" && !Array.isArray(value)) {
        return buildObjectNode(doc, parent, isRecord(value) ? value : {}, elementName, pointer, lineFor, kind);
    }
    const el = new ProjectedElement(doc, parent, sanitizeElementName(elementName));
    if (lineFor !== undefined) applyResolvedLineAttrs(el, lineFor, pointer);

    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
        const text = String(value);
        if (text.length > 0) {
            el.appendProjectedChild(new ProjectedText(doc, el, text));
        }
    } else if (Array.isArray(value)) {
        for (let i = 0; i < value.length; i += 1) {
            const childPtr = lineFor === undefined ? "" : `${pointer}/${i}`;
            el.appendProjectedChild(buildValueNode(doc, el, value[i], "item", childPtr, lineFor, kind));
        }
    }
    return el;
}

function buildObjectNode(
    doc: ProjectedDocument,
    parent: ProjectedDocument | ProjectedElement,
    obj: Record<string, unknown>,
    fallbackName: string,
    pointer: string,
    lineFor: ProjectLineFor | undefined,
    kind: ProjectionKind,
): ProjectedElement {
    const tree = kind === "tree";
    const tag = tree && typeof obj.type === "string" && obj.type.length > 0
        ? sanitizeElementName(obj.type)
        : sanitizeElementName(fallbackName);
    const el = new ProjectedElement(doc, parent, tag);

    let hasOwnLine = false;
    if (tree) {
        for (const key of ATTRIBUTE_FIELDS) {
            if (lineFor !== undefined && key !== "level") continue;
            if (!(key in obj)) continue;
            const v = obj[key];
            if (v === null || v === undefined) continue;
            if (typeof v === "number" || (typeof v === "string" && v.length > 0)) {
                el.setPkField(key, v);
                if (key === "line") hasOwnLine = true;
            }
        }
    }
    if (!hasOwnLine && lineFor !== undefined) {
        applyResolvedLineAttrs(el, lineFor, pointer);
    }

    const extraAttrs = tree ? obj.attrs : undefined;
    if (isRecord(extraAttrs)) {
        for (const [k, v] of Object.entries(extraAttrs)) {
            if (v === null || v === undefined) continue;
            if (typeof v === "number" || typeof v === "boolean" || (typeof v === "string" && v.length > 0)) {
                el.addContentAttr(sanitizeElementName(k), String(v));
            }
        }
    }

    if (tree && typeof obj.text === "string" && obj.text.length > 0) {
        el.appendProjectedChild(new ProjectedText(doc, el, obj.text));
    }

    for (const [key, value] of Object.entries(obj)) {
        if (tree && RESERVED_FIELDS.has(key)) continue;
        if (value === undefined || (tree && value === null)) continue;
        const childPtr = lineFor === undefined ? "" : `${pointer}/${ptrKey(key)}`;
        if (Array.isArray(value)) {
            for (let i = 0; i < value.length; i += 1) {
                const itemPtr = lineFor === undefined ? "" : `${childPtr}/${i}`;
                el.appendProjectedChild(buildValueNode(doc, el, value[i], key, itemPtr, lineFor, kind));
            }
        } else {
            el.appendProjectedChild(buildValueNode(doc, el, value, key, childPtr, lineFor, kind));
        }
    }

    return el;
}

export function projectJsonToDom(
    json: unknown,
    rootName = "root",
    lineFor?: ProjectLineFor,
    kind: ProjectionKind = "tree",
): ProjectedDocument {
    const doc = new ProjectedDocument();
    doc.documentElement = buildValueNode(doc, doc, json, rootName, "", lineFor, kind);
    return doc;
}

// Direct iterative Tree-sitter named-node projection into `ProjectedDocument`
// without materializing an intermediate `DeepTreeNode` JS object graph (#1763).
export function projectTreeSitterToDom(root: TreeSitterNode, content?: string): ProjectedDocument {
    const coordinates = content === undefined ? undefined : new ParserCoordinates(content);
    const doc = new ProjectedDocument();

    const createElement = (
        node: TreeSitterNode,
        parent: ProjectedDocument | ProjectedElement,
    ): ProjectedElement => {
        const el = new ProjectedElement(doc, parent, sanitizeElementName(node.type));
        const region = coordinates === undefined ? null : coordinates.treeSitterNode(node);
        el.setPkField("line", region?.startLine ?? node.startPosition.row + 1);
        el.setPkField("endLine", region?.endLine ?? node.endPosition.row + 1);
        if (region !== null) {
            el.setPkField("column", region.startColumn);
            el.setPkField("endColumn", region.endColumn);
        }
        return el;
    };

    const rootEl = createElement(root, doc);
    doc.documentElement = rootEl;

    const stack: Array<{ tsNode: TreeSitterNode; domEl: ProjectedElement }> = [
        { tsNode: root, domEl: rootEl },
    ];
    while (stack.length > 0) {
        const { tsNode, domEl } = stack.pop()!;
        const count = tsNode.namedChildCount;
        if (count === 0) {
            const text = tsNode.text;
            if (text.length > 0) {
                domEl.appendProjectedChild(new ProjectedText(doc, domEl, text));
            }
            continue;
        }
        const children: Array<{ tsNode: TreeSitterNode; domEl: ProjectedElement }> = [];
        for (let i = 0; i < count; i += 1) {
            const child = tsNode.namedChild(i);
            if (child !== null) {
                const childEl = createElement(child, domEl);
                domEl.appendProjectedChild(childEl);
                children.push({ tsNode: child, domEl: childEl });
            }
        }
        for (let i = children.length - 1; i >= 0; i -= 1) {
            stack.push(children[i]);
        }
    }
    return doc;
}
