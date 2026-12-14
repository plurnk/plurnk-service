import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { assertQueryEvidenceConformance } from "@plurnk/plurnk-mimetypes/conformance";
import Sarif from "./Sarif.ts";

const META = {
    mimetype: "application/sarif+json",
    glyph: "🛡️",
    extensions: [".sarif", ".sarif.json"] as const,
};
const createHandler = () => new Sarif(META);

const SAMPLE_SARIF = JSON.stringify(
    {
        $schema: "https://json.schemastore.org/sarif-2.1.0.json",
        version: "2.1.0",
        runs: [
            {
                tool: {
                    driver: {
                        name: "CodeQL",
                        semanticVersion: "2.19.0",
                        rules: [
                            {
                                id: "js/sql-injection",
                                defaultConfiguration: { level: "error" },
                            },
                            {
                                id: "js/unused-local",
                                defaultConfiguration: { level: "note" },
                            },
                        ],
                    },
                },
                artifacts: [
                    { location: { uri: "src/db/query.ts" } },
                ],
                results: [
                    {
                        ruleId: "js/sql-injection",
                        message: {
                            text: "Query built from untrusted parameter {0} flows into {1}.",
                            arguments: ["userId", "db.exec"],
                        },
                        locations: [
                            {
                                physicalLocation: {
                                    artifactLocation: { index: 0 },
                                    region: { startLine: 42, startColumn: 9, endLine: 42, endColumn: 31 },
                                },
                            },
                        ],
                        fixes: [
                            { description: { text: "Bind $userId as a prepared parameter" } },
                        ],
                    },
                    {
                        ruleIndex: 1,
                        message: { markdown: "Unused local `tmp`." },
                        locations: [
                            {
                                physicalLocation: {
                                    artifactLocation: { uri: "./src/util.ts" },
                                    region: { startLine: 10 },
                                },
                            },
                        ],
                    },
                    {
                        ruleId: "js/sql-injection",
                        level: "error",
                        message: { text: "Suppressed baseline finding." },
                        suppressions: [{ kind: "inSource", status: "accepted" }],
                    },
                    {
                        ruleId: "js/under-review-finding",
                        kind: "pass",
                        message: { text: "Rejected suppression remains active." },
                        suppressions: [{ kind: "external", status: "rejected" }],
                    },
                ],
            },
            {
                tool: { driver: { name: "Trivy", version: "0.58.0" } },
                results: [],
            },
        ],
    },
    null,
    2,
);

describe("{§sarif-reading} SARIF 2.1.0 reading Markdown, summary, symbols, and validation", () => {
    it("{§sarif-reading} projects runs, interpolates {0} arguments, resolves rule levels and artifact indices, and filters accepted suppressions", () => {
        const h = createHandler();
        const md = h.content(SAMPLE_SARIF);
        assert.ok(typeof md === "string");
        assert.match(md, /^## Run 1: CodeQL 2\.19\.0 \(3 results, 1 suppressed\)/mu);
        assert.match(
            md,
            /- \[error\] js\/sql-injection — src\/db\/query\.ts:42:9-42:31 — Query built from untrusted parameter userId flows into db\.exec\. \(fix: Bind \$userId as a prepared parameter\)/u,
        );
        assert.match(md, /- \[note\] js\/unused-local — src\/util\.ts:10 — Unused local `tmp`\./u);
        assert.match(md, /- \[none\] js\/under-review-finding — Rejected suppression remains active\./u);
        assert.doesNotMatch(md, /Suppressed baseline finding/u);
        assert.match(md, /## Run 2: Trivy 0\.58\.0 \(0 results\)\n_No active findings\._/u);

        assert.equal(
            h.summary(SAMPLE_SARIF),
            "SARIF 2.1.0 report: 2 runs (CodeQL 2.19.0, Trivy 0.58.0), 3 findings, 1 suppressed",
        );

        const utf8Bytes = new TextEncoder().encode(SAMPLE_SARIF);
        assert.equal(h.content(utf8Bytes), md);
    });

    it("{§sarif-reading} symbols index run headings and nested finding fields into the Markdown projection", () => {
        const h = createHandler();
        const md = h.content(SAMPLE_SARIF)!;
        const lines = md.split("\n");
        const syms = h.extractRaw(SAMPLE_SARIF);

        const run1 = syms.find((s) => s.kind === "heading" && s.name === "Run 1: CodeQL 2.19.0");
        const run2 = syms.find((s) => s.kind === "heading" && s.name === "Run 2: Trivy 0.58.0");
        assert.ok(run1 && run2);
        assert.equal(run1.level, 2);
        assert.match(lines[run1.line - 1] ?? "", /^## Run 1: CodeQL 2\.19\.0/u);
        assert.match(lines[run2.line - 1] ?? "", /^## Run 2: Trivy 0\.58\.0/u);

        const fields = syms.filter((s) => s.kind === "field");
        assert.equal(fields.length, 3);
        assert.equal(fields[0]?.name, "js/sql-injection @ src/db/query.ts:42:9-42:31");
        assert.equal(fields[0]?.container, "Run 1: CodeQL 2.19.0");
        assert.match(lines[(fields[0]?.line ?? 1) - 1] ?? "", /js\/sql-injection/u);
    });

    it("{§sarif-reading} validate rejects malformed JSON and non-SARIF-2.1.0 documents while channels degrade cleanly", () => {
        const h = createHandler();
        assert.doesNotThrow(() => h.validate(SAMPLE_SARIF));
        assert.throws(() => h.validate("{ malformed"));
        assert.throws(() => h.validate(JSON.stringify({ version: "1.0.0", runs: [] })), /SARIF 2\.1\.0/u);
        assert.throws(() => h.validate(JSON.stringify({ name: "ordinary-package" })), /SARIF 2\.1\.0/u);

        assert.equal(h.content("{ malformed"), undefined);
        assert.equal(h.content(JSON.stringify({ name: "not-sarif" })), undefined);
        assert.deepEqual(h.extractRaw(JSON.stringify({ name: "not-sarif" })), []);
        assert.equal(h.deepJson(JSON.stringify({ name: "not-sarif" })), null);
    });
});

describe("{§sarif-reading} query evidence carries raw SARIF JSON source regions on JSONPath and XPath", () => {
    const compact = JSON.stringify(
        {
            version: "2.1.0",
            runs: [
                {
                    tool: { driver: { name: "Semgrep" } },
                    results: [{ ruleId: "ts.no-eval", level: "error", message: { text: "Avoid eval" } }],
                },
            ],
        },
        null,
        2,
    );

    it("{§sarif-reading} jsonpath and xpath locate exact spans in the SARIF JSON source", async () => {
        const h = createHandler();
        const jpMatches = await h.query(compact, "jsonpath", "$.runs[0].results[0].ruleId");
        assert.equal(jpMatches.length, 1);
        assert.equal(jpMatches[0]?.matched, "ts.no-eval");
        const expectedRegions = jpMatches[0]?.regions;
        assert.ok(Array.isArray(expectedRegions) && expectedRegions.length === 1);

        await assertQueryEvidenceConformance(h, [
            {
                source: compact,
                dialect: "jsonpath",
                pattern: "$.runs[0].results[0].ruleId",
                verdict: "exact",
                expectRegions: [expectedRegions],
            },
            {
                source: compact,
                dialect: "xpath",
                pattern: "//ruleId",
                verdict: "exact",
                expectRegions: [expectedRegions],
            },
        ]);
    });
});
