import { JSDOM, VirtualConsole } from "jsdom";
import { Readability } from "@mozilla/readability";
import { domToMarkdown } from "./domToMarkdown.ts";
import { wrapMarkdown } from "./wrapMarkdown.ts";

// {§mimetype-content} — one HTML-to-Markdown projection backs content(),
// regex/glob matching. Readability extracts an article; otherwise
// the noise-stripped body supplies best-effort text. Empty/noise-only input is
// absent, and raw HTML is never a readable fallback.

export function htmlToMarkdown(html: string): string | undefined {
    if (html.trim().length === 0) return undefined;

    // {§html-readable-text}: inert window (no scripts, no resource loads) whose
    // console is discarded, so a fetched page's malformed CSS never reaches the
    // daemon's stderr.
    const dom = new JSDOM(html, { virtualConsole: new VirtualConsole() });
    try {
        const { document } = dom.window;

        // Readability mutates the document it walks; hand it a clone so the
        // original stays intact for the body fallback below. Its heuristics are
        // third-party code over hostile input: a throw means "no article here",
        // never a failed projection.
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

        // Parse the chosen HTML as a body fragment in the same window.
        const articleRoot = document.createElement("body");
        articleRoot.innerHTML = articleHtml;
        let text = domToMarkdown(articleRoot).trim();
        // Strip any residual HTML comments and tags to ensure zero raw markup leaks into the body
        text = text.replace(/<!--[\s\S]*?-->/g, "").replace(/<[^>]+>/g, "");
        const markdown = wrapMarkdown(text.trim());
        return markdown.length === 0 ? undefined : markdown;
    } finally {
        dom.window.close();
    }
}

// The readable body with noise removed: script/style/noscript/template carry no
// reading content but dominate app-shell byte weight — dropping them is what
// keeps serialization proportional to real text, not raw page size. Head-only
// content (a lone <title>) is not reading content.
function readableBody(document: Document): string {
    for (const node of document.querySelectorAll("script, style, noscript, template")) node.remove();
    return document.body?.innerHTML ?? "";
}
