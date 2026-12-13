import assert from "node:assert/strict";
import test from "node:test";
import * as Y from "yjs";
import { applyMinimalYTextDiff, mergeConcurrentRoomAndDisk } from "./WorkspaceFileRooms.ts";

test("{§workspace-files} applyMinimalYTextDiff preserves relative Yjs cursor anchors across single-hunk, multi-hunk, and surrogate-pair edits", () => {
    const doc = new Y.Doc();
    const ytext = doc.getText("content");
    const initial = [
        "# Bylaws",
        "",
        "Section 1: Alpha rule.",
        "Section 2: Middle anchor stays put 🚀 here.",
        "Section 3: Omega rule.",
        "",
    ].join("\n");
    ytext.insert(0, initial);

    const anchorIndex = initial.indexOf("anchor stays put");
    const relPos = Y.createRelativePositionFromTypeIndex(ytext, anchorIndex);

    const updated = [
        "# Bylaws v2",
        "",
        "Section 1: Alpha revised rule.",
        "Section 2: Middle anchor stays put 🚀 here.",
        "Section 3: Omega updated rule with 🌟 emoji.",
        "",
    ].join("\n");

    applyMinimalYTextDiff(ytext, updated);
    assert.equal(ytext.toJSON(), updated);

    const resolved = Y.createAbsolutePositionFromRelativePosition(relPos, doc);
    assert.ok(resolved !== null);
    assert.equal(
        updated.slice(resolved.index, resolved.index + "anchor stays put".length),
        "anchor stays put",
    );

    // Emoji surrogate boundary edit right beside a multi-unit code point
    const emojiReplaced = updated.replace("🚀 here", "🛰️ there");
    applyMinimalYTextDiff(ytext, emojiReplaced);
    assert.equal(ytext.toJSON(), emojiReplaced);
});

test("{§workspace-files} mergeConcurrentRoomAndDisk merges non-overlapping hunks and preserves live room keystrokes on same-line collisions", () => {
    const base = ["Line 1", "Line 2", "Line 3", "Line 4", ""].join("\n");
    const room = ["Line 1 edited in room", "Line 2", "Line 3", "Line 4", ""].join("\n");
    const disk = ["Line 1", "Line 2", "Line 3", "Line 4 edited on disk", ""].join("\n");

    assert.equal(
        mergeConcurrentRoomAndDisk(base, room, disk),
        ["Line 1 edited in room", "Line 2", "Line 3", "Line 4 edited on disk", ""].join("\n"),
    );

    // Same-line collision keeps in-progress live room keystrokes rather than clobbering mid-word typing
    const diskConflict = ["Line 1 edited externally", "Line 2", "Line 3", "Line 4 edited on disk", ""].join("\n");
    assert.equal(
        mergeConcurrentRoomAndDisk(base, room, diskConflict),
        ["Line 1 edited in room", "Line 2", "Line 3", "Line 4 edited on disk", ""].join("\n"),
    );

    // Clean room fast path adopts disk verbatim
    assert.equal(mergeConcurrentRoomAndDisk(base, base, disk), disk);
});
