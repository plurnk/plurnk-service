import test from "node:test";
import assert from "node:assert/strict";
import type { Db } from "../sql/Db.ts";
import WorkspaceSettings from "./workspace-settings.ts";

test("{§operator-config-workspace-settings}: workspace client and standing permissions default cleanly and reject invalid persisted values", async () => {
    const read = (settings: string) => WorkspaceSettings.read({
        workspace_get_settings: { get: async () => ({ settings }) },
    } as unknown as Db, 17);
    const defaults = await read("{}");
    assert.equal(defaults.client, null);
    assert.deepEqual(defaults.permissions, {});
    assert.equal(defaults.hostBurstTrippedUntil, null);

    const configured = await read(JSON.stringify({
        client: "plurnk.test/1",
        permissions: { "runtime:sh": "allow_always", "op:edit:none": "reject_always" },
        hostBurstTrippedUntil: "2027-01-02T03:04:05.000Z",
    }));
    assert.equal(configured.client, "plurnk.test/1");
    assert.deepEqual(configured.permissions, {
        "runtime:sh": "allow_always",
        "op:edit:none": "reject_always",
    });
    assert.equal(configured.hostBurstTrippedUntil, "2027-01-02T03:04:05.000Z");

    for (const hostBurstTrippedUntil of [false, 42, "", "not-a-timestamp"]) {
        await assert.rejects(read(JSON.stringify({ hostBurstTrippedUntil })), {
            message: "Workspace 17 has invalid persisted hostBurstTrippedUntil.",
        });
    }

    for (const permissions of [null, false, [], { "runtime:sh": "maybe" }, { "": "allow_always" }]) {
        await assert.rejects(read(JSON.stringify({ permissions })), {
            message: "Workspace 17 has invalid persisted permissions.",
        });
    }
    for (const settings of ["null", "[]", "{"]) {
        await assert.rejects(read(settings), (error) => {
            assert.ok(error instanceof Error);
            assert.equal(error.message, "Workspace 17 has invalid persisted settings.");
            assert.ok(error.cause instanceof Error);
            return true;
        });
    }
});
