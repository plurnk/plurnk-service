import assert from "node:assert/strict";
import test from "node:test";
import { compareSpecClauseParity, extractSpecNormativeProfile } from "./spec-clause-parity.mjs";

const S = "\u00a7";

test("{§lint-gate} spec-clause-parity preserves every tag, knob, status code, RFC, code token, and numeric bound across lossless structural conversion (#1902)", () => {
    const before = [
        `## ${S}example-contract Example Contract`,
        "",
        `- Endpoint \`GET /example\` enforces \`PLURNK_EXAMPLE_LIMIT\` (default \`500 ms\`, RFC 9457 \`403 forbidden-item\`, \`-32602\`) and cites {${S}other-tag}.`,
    ].join("\n");

    const losslessAfter = [
        `## ${S}example-contract Example Contract`,
        "",
        "| Aspect | Rule |",
        "| --- | --- |",
        "| Route | `GET /example` |",
        "| Knob & bound | `PLURNK_EXAMPLE_LIMIT` (`500 ms`) |",
        `| Errors | RFC 9457 \`403\` \`forbidden-item\`, JSON-RPC \`-32602\` ({${S}other-tag}) |`,
    ].join("\n");

    const okResult = compareSpecClauseParity(before, losslessAfter);
    assert.equal(okResult.ok, true, JSON.stringify(okResult.missing));

    const lossyAfter = [
        `## ${S}example-contract Example Contract`,
        "",
        "- Endpoint `GET /example` enforces limits and returns errors.",
    ].join("\n");

    const failResult = compareSpecClauseParity(before, lossyAfter);
    assert.equal(failResult.ok, false);
    assert.deepEqual(failResult.missing.citedTags, [`${S}other-tag`]);
    assert.deepEqual(failResult.missing.envKnobs, ["PLURNK_EXAMPLE_LIMIT"]);
    assert.deepEqual(failResult.missing.standards, ["RFC 9457"]);
    assert.deepEqual(failResult.missing.statusCodes, ["-32602", "403"]);
    assert.deepEqual(failResult.missing.numericBounds, ["500 ms"]);
});

test("{§lint-gate} extractSpecNormativeProfile ignores fenced code blocks and tracks declared tags (#1902)", () => {
    const doc = [
        `### ${S}alpha Alpha`,
        "```ts",
        "const PLURNK_FAKE_IN_CODE = 500;",
        "```",
        "Live knob `PLURNK_REAL_KNOB` returns `200`.",
    ].join("\n");
    const profile = extractSpecNormativeProfile(doc);
    assert.deepEqual(profile.declaredTags, [`${S}alpha`]);
    assert.deepEqual(profile.envKnobs, ["PLURNK_REAL_KNOB"]);
    assert.deepEqual(profile.statusCodes, ["200"]);
});
