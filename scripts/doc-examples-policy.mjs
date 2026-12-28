// {§teaching-corpus} {§lint-gate} {§reno} — Executable AST and canonical key-order check for
// universal `mcp` wire-tool JSON examples across root docs, plurnk.md, docs/*.md, and skills/**/*.md.
import { glob, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { PlurnkParser } from "@plurnk/plurnk-parser";
import { usage } from "./lib/usage.mjs";

usage(import.meta, `
usage: node scripts/doc-examples-policy.mjs   (a step of npm run root:lint)
Parses universal mcp wire-tool JSON examples across ARCHITECTURE.md, README.md, plurnk-contracts/plurnk.md, plurnk-*/docs/**/*.md, and plurnk-*/skills/**/*.md through PlurnkParser.lowerMcpCall on the strict "statements" tier and enforces canonical { server, tool, aside, arguments } key order ({§teaching-corpus}, {§reno}, {§lint-gate}).
Reads: ARCHITECTURE.md, README.md, plurnk-contracts/plurnk.md, plurnk-*/docs/**/*.md, plurnk-*/skills/**/*.md.
Writes: violations to stderr; exit 1 on any.
`);

const ALLOWED_TOP_KEYS = new Set(["server", "tool", "aside", "arguments"]);
const TEMPLATE_SLOT = /^<[^<>]+>$/u;

const isPlainObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

const extractJsonCandidates = (markdown) => {
    const candidates = [];
    const lines = markdown.split("\n");
    let fence = null;
    let lang = "";
    let fenceLine = 0;
    let buffer = [];

    const pushParsed = (raw, lineNumber) => {
        try {
            candidates.push({ value: JSON.parse(raw), line: lineNumber });
        } catch {
            // Not standalone strict JSON (e.g. schematic ellipsis prose); model-doc-policy owns placeholder bans.
        }
    };

    for (let index = 0; index < lines.length; index += 1) {
        const line = lines[index];
        const trimmed = line.trim();
        const openMatch = /^(`{3,}|~{3,})([^\s`~]*)$/u.exec(trimmed);
        if (fence === null && openMatch !== null) {
            fence = openMatch[1];
            lang = openMatch[2].toLowerCase();
            fenceLine = index + 1;
            buffer = [];
            continue;
        }
        if (fence !== null) {
            if (trimmed === fence) {
                const block = buffer.join("\n").trim();
                if (lang === "json" || lang === "jsonc" || lang === "") {
                    try {
                        candidates.push({ value: JSON.parse(block), line: fenceLine });
                    } catch {
                        for (const chunk of block.split(/\n\s*\n/u)) {
                            pushParsed(chunk.trim(), fenceLine);
                        }
                        for (let offset = 0; offset < buffer.length; offset += 1) {
                            const row = buffer[offset].trim();
                            if (row.startsWith("{") && row.endsWith("}")) {
                                pushParsed(row, fenceLine + offset + 1);
                            }
                        }
                    }
                }
                for (const callMatch of block.matchAll(/\bmcp\(\s*(\{[\s\S]*?\})\s*\)/gu)) {
                    pushParsed(callMatch[1], fenceLine);
                }
                fence = null;
            } else {
                buffer.push(line);
            }
            continue;
        }

        // Inline backtick code spans (e.g. Markdown tables in schedule.md / mcp.md).
        for (const spanMatch of line.matchAll(/`([^`\n]+)`/gu)) {
            const span = spanMatch[1].trim();
            if ((span.startsWith("{") && span.endsWith("}")) || (span.startsWith("[") && span.endsWith("]"))) {
                pushParsed(span, index + 1);
            }
        }
    }
    return candidates;
};

const canonicalKeyOrder = (keys) => {
    const order = ["server", "tool"];
    if (keys.includes("aside")) order.push("aside");
    if (keys.includes("arguments")) order.push("arguments");
    return order;
};

export const inspectDocExamples = (sources) => {
    const violations = [];
    let checked = 0;

    const visit = (node, sourceName, line) => {
        if (Array.isArray(node)) {
            for (const item of node) visit(item, sourceName, line);
            return;
        }
        if (!isPlainObject(node)) return;

        if (typeof node.server === "string" && typeof node.tool === "string") {
            // Skip ScheduledStepReceipt output records (`{ index, server, tool, status, ... }`)
            // and schematic meta-syntax rows (`{ "server": "<mcp>", "tool": "<tool>" }`).
            const isStepReceipt = "index" in node && "status" in node;
            const isMetaTemplate = TEMPLATE_SLOT.test(node.server.trim()) || TEMPLATE_SLOT.test(node.tool.trim());
            if (!isStepReceipt && !isMetaTemplate) {
                checked += 1;
                const keys = Object.keys(node);
                const unknownKeys = keys.filter((key) => !ALLOWED_TOP_KEYS.has(key));
                if (unknownKeys.length > 0) {
                    violations.push(
                        `${sourceName}:${line}: unknown top-level mcp call key(s) ${unknownKeys.map((k) => `'${k}'`).join(", ")}`,
                    );
                } else {
                    const expected = canonicalKeyOrder(keys);
                    if (keys.join(",") !== expected.join(",")) {
                        violations.push(
                            `${sourceName}:${line}: non-canonical mcp key order [${keys.join(", ")}] (expected [${expected.join(", ")}])`,
                        );
                    }

                    // External non-`plurnk` MCP server examples pass `mcpServers` so strict lowering validates them as external MCP calls.
                    const options = node.server === "plurnk"
                        ? { tier: "statements" }
                        : { tier: "statements", mcpServers: new Set([node.server]) };
                    const lowered = PlurnkParser.lowerMcpCall({ name: "mcp", arguments: node }, options);
                    const errors = lowered.items.filter((item) => item.kind === "error");
                    if (errors.length > 0) {
                        violations.push(
                            `${sourceName}:${line}: mcp doc example failed strict statement lowering: ${errors.map((e) => e.error.message).join("; ")}`,
                        );
                    } else if (lowered.items.length === 0) {
                        violations.push(`${sourceName}:${line}: mcp doc example produced zero lowered statements`);
                    }
                }
            }
        }

        for (const child of Object.values(node)) {
            visit(child, sourceName, line);
        }
    };

    for (const { name, content } of sources) {
        for (const { value, line } of extractJsonCandidates(content)) {
            visit(value, name, line);
        }
    }

    return { checked, violations };
};

export const loadDocExampleSources = async (root) => {
    const relPaths = [
        "ARCHITECTURE.md",
        "README.md",
        "plurnk-contracts/plurnk.md",
        ...(await Array.fromAsync(glob(["plurnk-*/docs/**/*.md", "plurnk-*/skills/**/*.md"], { cwd: root }))),
    ];
    const unique = [...new Set(relPaths)].toSorted();
    return Promise.all(
        unique.map(async (name) => ({
            name,
            content: await readFile(join(root, name), "utf8"),
        })),
    );
};

if (import.meta.main) {
    const root = resolve(import.meta.dirname, "..");
    const sources = await loadDocExampleSources(root);
    const { checked, violations } = inspectDocExamples(sources);
    if (violations.length > 0) {
        process.stderr.write(`Doc mcp example policy violations:\n  ${violations.join("\n  ")}\n`);
        process.exit(1);
    }
    process.stdout.write(`doc examples policy OK (${checked} mcp example(s) across ${sources.length} docs)\n`);
}
