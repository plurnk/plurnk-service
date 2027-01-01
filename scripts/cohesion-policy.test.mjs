import assert from "node:assert/strict";
import test from "node:test";
import {
    cohesionViolations,
    countLines,
    isCheckedSourcePath,
    ratchetAllowance,
} from "./cohesion-policy.mjs";

test("{§lint-gate} cohesion-policy filters shipped non-test workspace source files accurately", () => {
    assert.equal(isCheckedSourcePath("plurnk-core/src/server/Daemon.ts"), true);
    assert.equal(isCheckedSourcePath("plurnk-acp/src/Module.ts"), true);
    assert.equal(isCheckedSourcePath("plurnk-core/src/server/Daemon.test.ts"), false);
    assert.equal(isCheckedSourcePath("plurnk-contracts/src/types.generated.ts"), false);
    assert.equal(isCheckedSourcePath("plurnk-core/src/SqlRite.d.ts"), false);
    assert.equal(isCheckedSourcePath("plurnk-core/test/intg/Daemon.test.ts"), false);
    assert.equal(isCheckedSourcePath("scripts/drill.mjs"), false);
    assert.equal(countLines(""), 0);
    assert.equal(countLines("a\nb\n"), 2);
    assert.equal(countLines("a\nb"), 2);
});

test("{§lint-gate} cohesion-policy enforces ceiling and strictly shrinking allowance ratchet", () => {
    const ceiling = 1000;
    assert.deepEqual(
        cohesionViolations({
            ceiling,
            files: [
                { path: "plurnk-a/src/small.ts", lines: 400 },
                { path: "plurnk-a/src/at-ceiling.ts", lines: 1000 },
                { path: "plurnk-a/src/legacy.ts", lines: 1500 },
            ],
            allowance: { "plurnk-a/src/legacy.ts": 1500 },
        }),
        [],
    );

    assert.deepEqual(
        cohesionViolations({
            ceiling,
            files: [
                { path: "plurnk-a/src/new-monolith.ts", lines: 1001 },
                { path: "plurnk-a/src/grew.ts", lines: 1505 },
                { path: "plurnk-a/src/shrunk.ts", lines: 1200 },
                { path: "plurnk-a/src/fixed.ts", lines: 900 },
            ],
            allowance: {
                "plurnk-a/src/grew.ts": 1500,
                "plurnk-a/src/shrunk.ts": 1400,
                "plurnk-a/src/fixed.ts": 1100,
                "plurnk-a/src/deleted.ts": 1300,
                "plurnk-a/src/bad.ts": 999,
            },
        }),
        [
            "invalid-allowance: plurnk-a/src/bad.ts — cap 999 must be an integer > 1000",
            "stale-allowance: plurnk-a/src/deleted.ts — file no longer exists; remove from scripts/cohesion-allowance.json",
            "stale-allowance: plurnk-a/src/fixed.ts — now 900 lines (<= ceiling 1000); remove from scripts/cohesion-allowance.json",
            "ratchet-down: plurnk-a/src/shrunk.ts — shrunk to 1200 lines (allowance 1400); tighten scripts/cohesion-allowance.json (--ratchet)",
            "exceeds-ceiling: plurnk-a/src/new-monolith.ts — 1001 lines exceeds ceiling 1000; decompose into cohesive modules",
            "grew-past-allowance: plurnk-a/src/grew.ts — 1505 lines exceeds allowance 1500; decompose instead of growing",
        ],
    );

    assert.deepEqual(
        ratchetAllowance({
            ceiling,
            files: [
                { path: "plurnk-a/src/grew.ts", lines: 1505 },
                { path: "plurnk-a/src/shrunk.ts", lines: 1200 },
                { path: "plurnk-a/src/fixed.ts", lines: 900 },
            ],
            allowance: {
                "plurnk-a/src/grew.ts": 1500,
                "plurnk-a/src/shrunk.ts": 1400,
                "plurnk-a/src/fixed.ts": 1100,
                "plurnk-a/src/deleted.ts": 1300,
            },
        }),
        {
            "plurnk-a/src/grew.ts": 1500,
            "plurnk-a/src/shrunk.ts": 1200,
        },
    );
});
