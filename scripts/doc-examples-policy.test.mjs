import assert from "node:assert/strict";
import { resolve } from "node:path";
import test from "node:test";
import { inspectDocExamples, loadDocExampleSources } from "./doc-examples-policy.mjs";

const root = resolve(import.meta.dirname, "..");

test("{§teaching-corpus} {§reno} {§lint-gate} repository Markdown mcp JSON examples lower cleanly on statements tier in canonical key order", async () => {
    const sources = await loadDocExampleSources(root);
    const { checked, violations } = inspectDocExamples(sources);
    assert.ok(checked >= 3, `expected at least 3 mcp JSON doc examples, found ${checked}`);
    assert.deepEqual(violations, []);
});

test("{§teaching-corpus} {§reno} {§lint-gate} inspectDocExamples rejects non-canonical key order, unknown top-level keys, and invalid strict-tier payloads", () => {
    const { checked, violations } = inspectDocExamples([
        {
            name: "ARCHITECTURE.md",
            content: [
                "```json",
                JSON.stringify({
                    server: "plurnk",
                    tool: "read",
                    arguments: { path: "src/index.ts", range: "1,40" },
                    aside: "aside placed after arguments",
                }),
                "```",
                "",
                "```json",
                JSON.stringify({
                    server: "plurnk",
                    tool: "read",
                    extra: true,
                    arguments: { path: "src/index.ts" },
                }),
                "```",
                "",
                "| Example | Meaning |",
                "| --- | --- |",
                '| `{"alias": "bad", "run": [{"server": "plurnk", "tool": "read", "arguments": {}}]}` | Missing required path |',
            ].join("\n"),
        },
    ]);
    assert.equal(checked, 3);
    assert.equal(violations.length, 3);
    assert.match(violations[0], /non-canonical mcp key order \[server, tool, arguments, aside\]/u);
    assert.match(violations[1], /unknown top-level mcp call key\(s\) 'extra'/u);
    assert.match(violations[2], /failed strict statement lowering/u);
});
