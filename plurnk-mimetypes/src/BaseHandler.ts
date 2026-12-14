import { buildJsonOutline } from "./buildJsonOutline.ts";
import { format } from "./format.ts";
import { projectDeepXml } from "./projectDeepXml.ts";
import { queryGlob, queryRegex } from "./query-text.ts";
import { UnsupportedDialectError } from "./QueryError.ts";
import type {
    HandlerMetadata,
    MimeRef,
    MimeSymbol,
    QueryDialect,
    QueryMatch,
} from "./types.ts";

// Handler content union; file decoding follows the package declaration while
// inline callers supply either member directly ({§mimetype-handler-contract}).
export type HandlerContent = string | Uint8Array;

// Default handler projections ({§mimetype-handler-contract}).
export default class BaseHandler {
    readonly mimetype: string;
    readonly glyph: string;
    readonly extensions: readonly string[];

    constructor(metadata: HandlerMetadata) {
        this.mimetype = metadata.mimetype;
        this.glyph = metadata.glyph;
        this.extensions = Object.freeze([...metadata.extensions]);
    }

    // The union permits synchronous extractors and lazy asynchronous parsers;
    // framework consumers await both forms.
    extractRaw(_content: HandlerContent): MimeSymbol[] | Promise<MimeSymbol[]> {
        return [];
    }

    // Faithful JSONPath target, or null when the algebra has none
    // ({§mimetype-channel-architecture}).
    deepJson(_content: HandlerContent): unknown {
        return null;
    }

    // Default XPath target: project deep JSON, then the symbol outline
    // ({§mimetype-handler-contract}).
    async deepXml(content: HandlerContent): Promise<string> {
        return projectDeepXml(
            await this.deepJson(content),
            () => this.extractRaw(content),
        );
    }

    // Derived readable text is absent when the raw body is already readable
    // ({§mimetype-content}).
    content(_content: HandlerContent): string | undefined | Promise<string | undefined> {
        return undefined;
    }

    // {§mimetype-binary-input} — small structured facts about the source (an image's
    // dimensions) that ride its readable projection; absent by default.
    facts(_content: HandlerContent): unknown {
        return undefined;
    }

    // Sync and async validators share the same awaited boundary.
    validate(_content: HandlerContent): void | Promise<void> {
        // Default: anything is valid.
    }

    // Positive parser-recovery sites are advisory metadata; the default
    // handler has no parser evidence ({§mimetype-channel-selection}).
    parseIssues(_content: HandlerContent): number | Promise<number> {
        return 0;
    }

    // Optional semantic document summary. The orchestrator requests and
    // normalizes it independently of structural projections
    // ({§mimetype-channel-selection}).
    summary(_content: HandlerContent): string | undefined | Promise<string | undefined> {
        return undefined;
    }

    // Canonical effective settings that can change projection output
    // ({§mimetype-lifecycle}).
    projectionConfiguration(): string | Promise<string> {
        return "";
    }

    // Release resources retained by this handler ({§mimetype-lifecycle}).
    dispose(): void | Promise<void> {
        // Default handlers retain nothing.
    }

    // Unbudgeted human/diagnostic rendering ({§mimetype-symbol}).
    async symbolsRaw(content: HandlerContent): Promise<string> {
        return format(await this.extractRaw(content));
    }

    // Classified symbol uses, never definitions ({§mimetype-references}).
    references(_content: HandlerContent): MimeRef[] | Promise<MimeRef[]> {
        return [];
    }

    // Default text/structural dialect dispatch ({§mimetype-query}).
    async query(
        content: HandlerContent,
        dialect: QueryDialect,
        pattern: string,
        flags?: string,
    ): Promise<QueryMatch[]> {
        switch (dialect) {
            case "regex": {
                const text = await this.toText(content);
                return queryRegex(text, pattern, flags);
            }
            case "glob": {
                const text = await this.toText(content);
                return queryGlob(text, pattern);
            }
            case "jsonpath": {
                const { queryJsonpathObject } = await import("./query-structural.ts");
                // A symbol outline is the default structural fallback.
                const tree = await this.deepJson(content);
                const readableText = typeof content === "string" ? content : undefined;
                if (tree !== null && tree !== undefined) {
                    return queryJsonpathObject(tree, pattern, undefined, readableText);
                }
                const outline = buildJsonOutline(await this.extractRaw(content));
                return queryJsonpathObject(outline, pattern, undefined, readableText);
            }
            case "xpath": {
                const readableText = typeof content === "string" ? content : undefined;
                if (this.deepXml === BaseHandler.prototype.deepXml) {
                    const { queryXpathJson } = await import("./query-structural.ts");
                    const tree = await this.deepJson(content);
                    if (tree !== null && tree !== undefined) {
                        return queryXpathJson(tree, pattern, { readableText });
                    }
                    const outline = buildJsonOutline(await this.extractRaw(content));
                    if (Object.keys(outline).length === 0) {
                        throw new UnsupportedDialectError({
                            mimetype: this.mimetype,
                            dialect: "xpath",
                            reason: "no deep tree available for xpath projection",
                        });
                    }
                    const { outlineLineFor } = await import("./outline-lines.ts");
                    return queryXpathJson(outline, pattern, {
                        rootName: "root",
                        lineFor: outlineLineFor(outline),
                        kind: "value",
                        readableText,
                    });
                }
                // Handler-overridden deepXml() remains authoritative.
                const xml = await this.deepXml(content);
                if (xml.length === 0) {
                    throw new UnsupportedDialectError({
                        mimetype: this.mimetype,
                        dialect: "xpath",
                        reason: "no deep tree available for xpath projection",
                    });
                }
                const { queryXpathString } = await import("./query-structural.ts");
                return queryXpathString(
                    xml,
                    pattern,
                    this.mimetype,
                    readableText,
                );
            }
        }
    }

    // String passthrough for regex/glob; binary handlers must project explicitly.
    protected toText(content: HandlerContent): string | Promise<string> {
        if (typeof content === "string") return content;
        throw new UnsupportedDialectError({
            mimetype: this.mimetype,
            dialect: "regex",
            reason: "binary content has no text projection for this mimetype",
        });
    }
}
