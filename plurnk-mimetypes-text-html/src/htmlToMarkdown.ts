import { JSDOM } from "jsdom";
import { Readability } from "@mozilla/readability";
import { domToMarkdown } from "./domToMarkdown.ts";
import { wrapMarkdown } from "./wrapMarkdown.ts";

// {§mimetype-content} — one HTML-to-Markdown projection backs content(),
// regex/glob matching. Readability extracts an article; otherwise
// the noise-stripped body supplies best-effort text. Empty/noise-only input is
// absent, and raw HTML is never a readable fallback.

export function htmlToMarkdown(html: string): string | undefined {
    if (html.trim().length === 0) return undefined;

    const dom = new JSDOM(html);
    try {
        const { document } = dom.window;
        if (document.documentElement === null) return undefined;

        // Readability mutates the document it walks; hand it a clone so the
        // original stays intact for the body fallback below. Real-world fragments
        // (unbalanced template partials — #449) can crash its heuristics mid-walk;
        // a crash means "no article here", never a failed projection.
        let articleHtml: string | null | undefined;
        try {
            // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a cloned document is a document; Readability types its input by the browser's Document
            articleHtml = new Readability(document.cloneNode(true) as Document).parse()?.content;
        } catch {
            articleHtml = undefined;
        }

        // No article: remove non-reading elements before rendering the body. This is
        // content-based, not a size cap; long readable prose remains whole.
        if (articleHtml === null || articleHtml === undefined || articleHtml.trim().length === 0) {
            articleHtml = readableBody(document);
        }

        const articleDom = new JSDOM(`<html><body>${articleHtml}</body></html>`);
        try {
            const articleDocument = articleDom.window.document;
            const articleRoot = articleDocument.body ?? articleDocument.documentElement;
            let text = (articleRoot === null ? "" : domToMarkdown(articleRoot)).trim();
            // Strip any residual HTML comments and tags to ensure zero raw markup leaks into the body
            text = text.replace(/<!--[\s\S]*?-->/g, "").replace(/<[^>]+>/g, "");
            const markdown = wrapMarkdown(text.trim());
            return markdown.length === 0 ? undefined : markdown;
        } finally {
            articleDom.window.close();
        }
    } finally {
        dom.window.close();
    }
}

// The readable body with noise removed: script/style/noscript/template carry no
// reading content but dominate app-shell byte weight — dropping them is what
// keeps serialization proportional to real text, not
// raw page size. Falls to the document element for unwrapped fragments.
function readableBody(document: Document): string {
    const el = document.documentElement;
    if (el === null) return "";
    for (const node of el.querySelectorAll("script, style, noscript, template")) node.remove();
    const bodyHtml = document.body?.innerHTML ?? "";
    return bodyHtml.trim().length > 0 ? bodyHtml : el.innerHTML;
}
