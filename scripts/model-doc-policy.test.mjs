import assert from "node:assert/strict";
import test from "node:test";
import {
    collectRepositoryModelDocInputs,
    inspectModelDocPolicy,
} from "./model-doc-policy.mjs";

test("{§teaching-corpus} {§lint-gate} repository model-facing corpus and tool projections satisfy MODEL_DOC_STYLE.md", async () => {
    const inputs = await collectRepositoryModelDocInputs();
    assert.equal(inputs.modelDocs.length, 18);
    assert.deepEqual(inspectModelDocPolicy(inputs), []);
});

test("{§teaching-corpus} {§lint-gate} inspectModelDocPolicy detects orphaned docs, missing projected docs, undeclared PLURNK_* identifiers, provenance leaks, soft advice, and placeholder JSON values", () => {
    const cite = (tag) => `{§${tag}}`;
    const envDefaultsTexts = [
        [
            "PLURNK_SERVICE_READ_MAX_TOKENS=4096",
            "# PLURNK_MODEL_<alias>=<provider>/<model>",
            "PLURNK_AUTH_AUDIENCE=",
        ].join("\n"),
    ];
    const projectedDocs = new Set([
        "plurnk-core/docs/clean.md",
        "plurnk-core/docs/missing.md",
    ]);
    const modelDocs = [
        {
            name: "plurnk-core/docs/clean.md",
            content: [
                "# Clean doc",
                "",
                "- Runtime var `$PLURNK_ENV` and `$PLURNK_WORKSPACE`.",
                "- Declared knob `PLURNK_SERVICE_READ_MAX_TOKENS`, prefix `PLURNK_AUTH_*`, and `PLURNK_MODEL_<alias>` (`PLURNK_MODEL_fast`).",
                '- Universal idiom example: `{"alias": "example-skill", "text": "<label>C</label>"}`.',
            ].join("\n"),
        },
        {
            name: "plurnk-core/docs/orphan.md",
            content: [
                "# Orphaned doc",
                "",
                `See ${cite("some-spec-tag")} and (#1234). We recommend \`PLURNK_RETIRED_KNOB\` and \`PLURNK_BOGUS_*\`.`,
                'Example: `{"alias": "...", "source": "<url>"}`.',
            ].join("\n"),
        },
    ];
    const toolProjectionSources = [
        {
            name: "plurnk-core/src/teaching/CoreOperationTools.ts",
            content: [
                "// {§tools-resource-materialization} code comment is allowed",
                'const workingForm = \'mcp({ server: "plurnk", tool: "read", aside: "...", arguments: { path: "example.ts" } })\';',
                `const badSummary = "Prefer @hash anchors (#999) ${cite("bad-leak")}.";`,
                'const badExample = { text: "placeholder" };',
            ].join("\n"),
        },
    ];

    const violations = inspectModelDocPolicy({
        modelDocs,
        projectedDocs,
        envDefaultsTexts,
        toolProjectionSources,
    });

    assert.ok(violations.some((v) => v.includes("plurnk-core/docs/orphan.md: orphaned model-facing doc")));
    assert.ok(violations.some((v) => v.includes("plurnk-core/docs/missing.md: projected model-facing doc does not exist")));
    assert.ok(violations.some((v) => v.includes(`plurnk-core/docs/orphan.md: leaks specification tag '${cite("some-spec-tag")}'`)));
    assert.ok(violations.some((v) => v.includes("plurnk-core/docs/orphan.md: leaks issue provenance '(#1234)'")));
    assert.equal(violations.some((v) => v.includes("plurnk-core/docs/orphan.md: uses banned soft-advice phrase")), false);
    assert.ok(violations.some((v) => v.includes('plurnk-core/docs/orphan.md: uses banned placeholder JSON value \'"alias": "..."\'')));
    assert.ok(violations.some((v) => v.includes('plurnk-core/docs/orphan.md: uses banned placeholder JSON value \'"source": "<url>"\'')));
    assert.ok(violations.some((v) => v.includes("plurnk-core/docs/orphan.md: references undeclared or retired identifier 'PLURNK_RETIRED_KNOB'")));
    assert.ok(violations.some((v) => v.includes("plurnk-core/docs/orphan.md: references undeclared or retired identifier 'PLURNK_BOGUS_'")));
    assert.ok(violations.some((v) => v.includes(`CoreOperationTools.ts: leaks specification tag '${cite("bad-leak")}'`)));
    assert.ok(violations.some((v) => v.includes("CoreOperationTools.ts: leaks issue provenance '(#999)'")));
    assert.ok(violations.some((v) => v.includes("CoreOperationTools.ts: uses banned soft-advice phrase 'Prefer'")));
    assert.ok(violations.some((v) => v.includes('CoreOperationTools.ts: uses banned placeholder value \'text: "placeholder"\'')));
    assert.equal(violations.some((v) => v.startsWith("plurnk-core/docs/clean.md:")), false);
    assert.equal(violations.some((v) => v.includes("tools-resource-materialization")), false);
});
