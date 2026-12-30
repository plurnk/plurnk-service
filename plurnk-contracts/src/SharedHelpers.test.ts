import assert from "node:assert/strict";
import test from "node:test";
import {
    MCP_SERVER_ALIAS,
    WorkspaceNameError,
    assertWorkspaceName,
    isValidWorkspaceName,
    normalizeFunctionalitySelectors,
    validateWorkspaceName,
} from "./index.ts";

test("{§functionality-coordinator} normalizeFunctionalitySelectors validates, deduplicates, and guards built-in plurnk across skills and mcp selector masks", () => {
    assert.equal(MCP_SERVER_ALIAS.test("github-v2_alpha"), true);
    assert.equal(MCP_SERVER_ALIAS.test("BadCaps"), false);

    assert.deepEqual(normalizeFunctionalitySelectors("skills", ["*", "plurnk", "!draft", "plurnk", "coach-1"]), {
        ok: true,
        selectors: ["*", "plurnk", "!draft", "coach-1"],
    });
    assert.deepEqual(normalizeFunctionalitySelectors("skills", ["!plurnk"]), {
        ok: false,
        reason: "builtin-plurnk",
        token: "!plurnk",
    });
    assert.deepEqual(normalizeFunctionalitySelectors("skills", ["!"]), {
        ok: false,
        reason: "invalid-selector",
        token: "!",
    });
    assert.deepEqual(normalizeFunctionalitySelectors("skills", ["Bad_Caps"]), {
        ok: false,
        reason: "invalid-selector",
        token: "Bad_Caps",
    });

    assert.deepEqual(normalizeFunctionalitySelectors("mcp", ["*", "github", "!slack_1", "github"]), {
        ok: true,
        selectors: ["*", "github", "!slack_1"],
    });
    assert.deepEqual(normalizeFunctionalitySelectors("mcp", ["plurnk"]), {
        ok: false,
        reason: "builtin-plurnk",
        token: "plurnk",
    });
    assert.deepEqual(normalizeFunctionalitySelectors("mcp", ["!plurnk"]), {
        ok: false,
        reason: "builtin-plurnk",
        token: "!plurnk",
    });
    assert.deepEqual(normalizeFunctionalitySelectors("mcp", ["!"]), {
        ok: false,
        reason: "invalid-selector",
        token: "!",
    });
    assert.deepEqual(normalizeFunctionalitySelectors("mcp", ["9bad"]), {
        ok: false,
        reason: "invalid-selector",
        token: "9bad",
    });
});

test("{§contract-representations} {§execution-output-identity} workspace name helpers accept slash-bearing paths and reject empty, digit-only, ill-formed, and dot-segment names", () => {
    for (const valid of ["alpha", "~/ptl/plurnk-service", "org/repo.v2", "room-42", "cafe-☕"]) {
        assert.equal(isValidWorkspaceName(valid), true);
        assert.equal(assertWorkspaceName(valid), valid);
        assert.deepEqual(validateWorkspaceName(valid), { ok: true, value: valid });
    }

    assert.equal(isValidWorkspaceName(""), false);
    assert.equal(isValidWorkspaceName(42), false);
    assert.equal(isValidWorkspaceName("12345"), false);
    assert.equal(isValidWorkspaceName("a/./b"), false);
    assert.equal(isValidWorkspaceName("a/../b"), false);
    assert.equal(isValidWorkspaceName("bad\uD800surrogate"), false);

    assert.throws(
        () => assertWorkspaceName("12345", "workspace"),
        (err) => err instanceof WorkspaceNameError && err.reason === "digits-only" && err.recovery === undefined,
    );
    assert.throws(
        () => assertWorkspaceName("foo/../bar", "workspace"),
        (err) => err instanceof WorkspaceNameError && err.reason === "dot-segment" && err.segment === ".." && err.recovery === undefined,
    );
});
