#!/usr/bin/env node
// {§lint-gate} {§scripts-layout} Mechanical lossless clause-parity auditor for SPEC.md structural refactors (#1902).

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const USAGE = `Usage: node scripts/spec-clause-parity.mjs --before <file|git:ref:path> --after <file> [--json]

Audits lossless structural conversion of a SPEC.md file by verifying 1:1 preservation of:
  - Declared section-glyph tags and braced citations
  - Documented environment knobs (PLURNK_*, OTEL_*, *_API_KEY, *_BASE_URL, etc.)
  - RFC / SEP / standards identifiers (RFC NNNN, SEP-NNNN, W3C, CloudEvents, ACPv2, MCP, etc.)
  - HTTP / JSON-RPC status codes (100..599, -32xxx)
  - Inline backticked normative tokens (methods, routes, Problem slugs, fields, schemas, types)
  - Numeric bounds & units (ms, s, sec, min, bytes, KiB, MiB, GiB, chars, lines, tokens, %)

Exit code 0 when every normative item present in --before is preserved in --after; exit code 1 otherwise.
`;

const stripFencedCode = (markdown) => markdown.replace(/^```[\s\S]*?^```/gm, "");

const extractMatches = (text, re, transform = (m) => m[0]) => {
    const out = new Set();
    for (const match of text.matchAll(re)) {
        const value = transform(match);
        if (typeof value === "string" && value.length > 0) out.add(value);
    }
    return [...out].toSorted();
};

const normalizeCodeToken = (raw) => {
    const trimmed = raw.trim().replace(/\\\|/g, "|");
    // Ignore pure prose punctuation or single-char formatting tokens
    if (trimmed.length < 2) return "";
    return trimmed;
};

/**
 * Extracts every mechanically checkable normative token category from a SPEC.md document.
 */
export const extractSpecNormativeProfile = (markdown) => {
    const body = stripFencedCode(markdown);
    const declaredTags = extractMatches(body, /^#{2,4}\s+(§[a-z0-9-]+)\b/gm, (m) => m[1]);
    const citedTags = extractMatches(body, /\{(§[a-z0-9-]+)\}/gu, (m) => m[1]);
    const envKnobs = extractMatches(
        body,
        /\b(?:PLURNK_[A-Z0-9_<>]+|OTEL_[A-Z0-9_]+|LISTEN_FDS|XDG_[A-Z0-9_]+|[A-Z][A-Z0-9_]*_(?:API_KEY|BASE_URL|TOKEN|HOST))\b/gu,
    );
    const standards = extractMatches(
        body,
        /\b(?:RFC\s+\d{3,5}(?:\s*§[\d.]+)?|SEP-\d{3,5}|CloudEvents\s+1\.0|OAuth\s+2\.1|SCIM\s+2\.0|OpenTelemetry|ACPv2|MCPv2|JSON\s+Schema\s+2020-12)\b/gu,
    );
    const statusCodes = extractMatches(
        body,
        /(?:`|\b)(?:-32\d{3}|[1-5]\d{2})(?:`|\b)(?!\s*(?:ms|s|sec|seconds?|min|minutes?|hours?|days?|bytes?|KiB|MiB|GiB|chars?|lines?|tokens?|%)\b)/giu,
        (m) => m[0].replaceAll("`", ""),
    ).filter((code) => {
        if (code.startsWith("-32")) return true;
        const n = Number(code);
        return n >= 100 && n <= 599;
    });
    const backtickTokens = extractMatches(
        body,
        /`([^`\n]+)`/gu,
        (m) => normalizeCodeToken(m[1] ?? ""),
    );
    const numericBounds = extractMatches(
        body,
        /\b\d+(?:_\d+)*(?:\.\d+)?\s*(?:ms|sec|seconds?|min|minutes?|hours?|days?|bytes?|KiB|MiB|GiB|chars?|lines?|tokens?|%)\b/giu,
        (m) => m[0].replace(/\s+/gu, " ").toLowerCase(),
    );

    return {
        declaredTags,
        citedTags,
        envKnobs,
        standards,
        statusCodes,
        backtickTokens,
        numericBounds,
    };
};

const tokenPresentInTarget = (token, targetSet, targetRaw) => {
    if (targetSet.has(token)) return true;
    // Allow lossless splitting of composite inline code spans (e.g. `GET`/`HEAD /foo?a=1&b=2` or `a` / `b`)
    // if every constituent identifier (>= 3 chars) still appears in the after document's code/text.
    if (token.includes(" ") || token.includes("|") || token.includes("&") || token.includes(",")) {
        const parts = token
            .split(/[\s|,&()[\]{}=:]+/u)
            .map((p) => p.replace(/^["'`]+|["'`]+$/gu, ""))
            .filter((p) => p.length >= 3);
        if (parts.length >= 2 && parts.every((part) => targetRaw.includes(part))) {
            return true;
        }
    }
    return false;
};

/**
 * Compares before and after SPEC.md text and reports any lost normative items per category.
 */
export const compareSpecClauseParity = (beforeMarkdown, afterMarkdown) => {
    const before = extractSpecNormativeProfile(beforeMarkdown);
    const after = extractSpecNormativeProfile(afterMarkdown);
    const afterBody = stripFencedCode(afterMarkdown);

    const missing = {};
    const added = {};

    for (const category of Object.keys(before)) {
        const beforeList = before[category];
        const afterSet = new Set(after[category]);
        const beforeSet = new Set(beforeList);

        const missingItems = beforeList.filter((item) =>
            category === "backtickTokens"
                ? !tokenPresentInTarget(item, afterSet, afterBody)
                : !afterSet.has(item),
        );
        const addedItems = after[category].filter((item) => !beforeSet.has(item));

        if (missingItems.length > 0) missing[category] = missingItems;
        if (addedItems.length > 0) added[category] = addedItems;
    }

    const ok = Object.keys(missing).length === 0;
    return {
        ok,
        beforeCounts: Object.fromEntries(Object.entries(before).map(([k, v]) => [k, v.length])),
        afterCounts: Object.fromEntries(Object.entries(after).map(([k, v]) => [k, v.length])),
        missing,
        added,
    };
};

const readSource = (specifier) => {
    if (specifier.startsWith("git:")) {
        const refAndPath = specifier.slice("git:".length);
        return execFileSync("git", ["show", refAndPath], { encoding: "utf8" });
    }
    return fs.readFileSync(path.resolve(specifier), "utf8");
};

const main = () => {
    const args = process.argv.slice(2);
    if (args.includes("--help") || args.includes("-h")) {
        console.log(USAGE);
        process.exit(0);
    }
    let beforeSpec = null;
    let afterSpec = null;
    const asJson = args.includes("--json");
    for (let i = 0; i < args.length; i += 1) {
        if (args[i] === "--before") beforeSpec = args[++i] ?? null;
        else if (args[i] === "--after") afterSpec = args[++i] ?? null;
    }
    if (beforeSpec === null || afterSpec === null) {
        console.error(USAGE);
        process.exit(2);
    }
    const result = compareSpecClauseParity(readSource(beforeSpec), readSource(afterSpec));
    if (asJson) {
        console.log(JSON.stringify(result, null, 2));
    } else if (result.ok) {
        const counts = Object.entries(result.beforeCounts)
            .map(([k, v]) => `${k}=${v}`)
            .join(", ");
        console.log(`spec clause parity OK (${counts})`);
    } else {
        console.error("spec clause parity FAILED — missing normative items:");
        for (const [cat, items] of Object.entries(result.missing)) {
            console.error(`  ${cat} (${items.length}): ${items.join(" | ")}`);
        }
    }
    process.exit(result.ok ? 0 : 1);
};

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    main();
}
