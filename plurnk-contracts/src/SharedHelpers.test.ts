import assert from "node:assert/strict";
import test from "node:test";
import {
    WorkspaceNameError,
    assertWorkspaceName,
    isValidWorkspaceName,
    validateWorkspaceName,
} from "./index.ts";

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
