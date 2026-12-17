import assert from "node:assert/strict";
import test from "node:test";
import {
    assertEditBatchReceipt,
    assertEditReceipt,
    assertResourceEffects,
    editedSpan,
    editReceipt,
    projectEditReceipt,
    reviewerReplacementReceipt,
    withEditReceiptParseIssues,
} from "./edit-receipt.ts";

test("{§edit-result-receipt-projection} editReceipt correlates disjoint edits to one bounded resulting revision", () => {
    // The correlation is the subject; pin the window so the shipped default (4) cannot widen it.
    const prior = process.env.PLURNK_SERVICE_EDIT_RECEIPT_CONTEXT_LINES;
    process.env.PLURNK_SERVICE_EDIT_RECEIPT_CONTEXT_LINES = "2";
    try {
    const receipt = editReceipt(
        "one\ntwo\nthree\nfour\nfive\nsix\nseven\neight\n",
        "one\nTWO\n2.5\nthree\nfour\nfive\nsix\nseven\nEIGHT\n",
        [
            { marker: { marks: [2] }, body: "TWO\n2.5" },
            { marker: { marks: [8] }, body: "EIGHT" },
        ],
    );
    assert.match(receipt.revision, /^[a-f0-9]{64}$/);
    assert.deepEqual({ unit: receipt.unit, before: receipt.before, after: receipt.after }, { unit: "lines", before: 8, after: 9 });
    assert.deepEqual(receipt.effects.map(({ requested, source, result, removed, inserted }) => ({ requested, source, result, removed, inserted })), [
        { requested: "<2>", source: "<2>", result: "<2,3>", removed: 1, inserted: 2 },
        { requested: "<8>", source: "<8>", result: "<9>", removed: 1, inserted: 1 },
    ]);
    assert.match(receipt.effects[0]?.context ?? "", /1:one\n2:TWO\n3:2\.5\n4:three/);
    assert.match(receipt.effects[1]?.context ?? "", /7:six\n8:seven\n9:EIGHT/);
    assert.doesNotMatch(receipt.effects[0]?.context ?? "", /6:five/);
    } finally {
        if (prior === undefined) delete process.env.PLURNK_SERVICE_EDIT_RECEIPT_CONTEXT_LINES;
        else process.env.PLURNK_SERVICE_EDIT_RECEIPT_CONTEXT_LINES = prior;
    }
});

test("{§edit-result-receipt-projection} editReceipt shows symmetric boundary evidence without echoing a large landed middle", () => {
    const prior = process.env.PLURNK_SERVICE_EDIT_RECEIPT_CONTEXT_LINES;
    try {
        process.env.PLURNK_SERVICE_EDIT_RECEIPT_CONTEXT_LINES = "2";
        const original = "before 1\nbefore 2\nold\nafter 1\nafter 2";
        const replacement = Array.from({ length: 8 }, (_, index) => `change ${index + 1}`).join("\n");
        const updated = `before 1\nbefore 2\n${replacement}\nafter 1\nafter 2`;

        const changed = editReceipt(
            original,
            updated,
            [{ marker: { marks: [3] }, body: replacement }],
        );
        assert.equal(
            changed.effects[0]?.context,
            [
                "1:before 1",
                "2:before 2",
                "3:change 1",
                "4:change 2",
                "9:change 7",
                "10:change 8",
                "11:after 1",
                "12:after 2",
            ].join("\n"),
            "the configured count bounds surrounding and landed evidence at both joins",
        );

        const deleted = editReceipt(
            original,
            "before 1\nbefore 2\nafter 1\nafter 2",
            [{ marker: { marks: [3] }, body: "" }],
        );
        assert.equal(
            deleted.effects[0]?.context,
            "1:before 1\n2:before 2\n3:after 1\n4:after 2",
            "a deletion shows the configured context on both sides of its landed join",
        );
    } finally {
        if (prior === undefined) delete process.env.PLURNK_SERVICE_EDIT_RECEIPT_CONTEXT_LINES;
        else process.env.PLURNK_SERVICE_EDIT_RECEIPT_CONTEXT_LINES = prior;
    }
});

test("{§edit-result-receipt-projection} editReceipt preserves authored statement correlation while computing snapshot offsets", () => {
    const receipt = editReceipt(
        "one\ntwo\nthree\nfour\n",
        "one\nTWO\n2.5\nthree\nFOUR\n",
        [
            { marker: { marks: [4] }, body: "FOUR" },
            { marker: { marks: [2] }, body: "TWO\n2.5" },
        ],
    );
    assert.deepEqual(receipt.effects.map(({ requested, source, result }) => ({ requested, source, result })), [
        { requested: "<4>", source: "<4>", result: "<5>" },
        { requested: "<2>", source: "<2>", result: "<2,3>" },
    ]);
});

test("{§edit-result-receipt-projection} reviewerReplacementReceipt separates one landed replacement from superseded authored EDITs", () => {
    const authored = editReceipt(
        "one\ntwo\nthree\nfour\n",
        "one\nTWO\nthree\nFOUR\n",
        [
            { marker: { marks: [2] }, body: "TWO" },
            { marker: { marks: [4] }, body: "FOUR" },
        ],
    );
    const reviewed = reviewerReplacementReceipt(
        "one\ntwo\nthree\nfour\n",
        "reviewer\nreplacement\n",
        authored,
    );
    assert.deepEqual(reviewed.superseded, ["<2>", "<4>"]);
    assert.deepEqual(reviewed.replacement, {
        requested: "<1,-1>",
        source: "<1,4>",
        result: "<1,2>",
        removed: 4,
        inserted: 2,
        context: "1:reviewer\n2:replacement",
    });
    assert.deepEqual(projectEditReceipt(reviewed, 0), {
        revision: reviewed.revision,
        unit: "lines",
        before: 4,
        after: 2,
        disposition: "superseded",
        requested: "<2>",
        replacement: reviewed.replacement,
    });
    assert.deepEqual(projectEditReceipt(reviewed, 1), {
        revision: reviewed.revision,
        unit: "lines",
        before: 4,
        after: 2,
        disposition: "superseded",
        requested: "<4>",
    });
    assert.throws(
        () => reviewerReplacementReceipt("before", "after", reviewed),
        /already replaced/,
    );
});

test("{§edit-result-receipt-projection} editReceipt reports creation, prepend, append, and deletion boundaries explicitly", () => {
    const cases = [
        { original: "", updated: "a\nb", marker: { marks: [1, -1] as [number, number] }, body: "a\nb", expected: { source: "<1,1,1,1>", result: "<1,2>", removed: 0, inserted: 2 } },
        { original: "b", updated: "a\nb", marker: { marks: [0] as [number] }, body: "a", expected: { source: "<1,1,1,1>", result: "<1>", removed: 0, inserted: 1 } },
        { original: "a", updated: "a\nb", marker: { marks: [-1] as [number] }, body: "b", expected: { source: "<1,2,1,2>", result: "<2>", removed: 0, inserted: 1 } },
        { original: "a\nb", updated: "a", marker: { marks: [2] as [number] }, body: "", expected: { source: "<2>", result: "<1,2,1,2>", removed: 1, inserted: 0 } },
        { original: "A😀", updated: "A😀\nb", marker: { marks: [-1] as [number] }, body: "b", expected: { source: "<1,3,1,3>", result: "<2>", removed: 0, inserted: 1 } },
        { original: "A😀\r\n", updated: "A😀\r\nb\r\n", marker: { marks: [-1] as [number] }, body: "b", expected: { source: "<2,1,2,1>", result: "<2>", removed: 0, inserted: 1 } },
        { original: "a\r\nb\r\n", updated: "a\r\n", marker: { marks: [2] as [number] }, body: "", expected: { source: "<2>", result: "<2,1,2,1>", removed: 1, inserted: 0 } },
        { original: "a", updated: "", marker: { marks: [1] as [number] }, body: "", expected: { source: "<1>", result: "<1,1,1,1>", removed: 1, inserted: 0 } },
    ];
    for (const { original, updated, marker, body, expected } of cases) {
        const effect = editReceipt(original, updated, [{ marker, body }]).effects[0];
        assert.deepEqual(
            effect === undefined ? undefined : { source: effect.source, result: effect.result, removed: effect.removed, inserted: effect.inserted },
            expected,
        );
    }
});

test("{§edit-result-receipt-projection} editReceipt reports exact regions in Unicode code points and line-column coordinates", () => {
    const receipt = editReceipt(
        "A😀B\nsecond\n",
        "AXB\nsecond\n",
        [{ marker: { marks: [1, 2, 1, 3] }, body: "X" }],
    );
    assert.equal(receipt.unit, "codePoints");
    assert.equal(receipt.before, 11);
    assert.equal(receipt.after, 11);
    assert.deepEqual(
        receipt.effects.map(({ requested, source, result, removed, inserted }) => ({
            requested,
            source,
            result,
            removed,
            inserted,
        })),
        [{
            requested: "<1,2,1,3>",
            source: "<1,2,1,3>",
            result: "<1,2,1,3>",
            removed: 1,
            inserted: 1,
        }],
    );
});

test("{§edit-result-receipt-projection} editReceipt maps multiline exact insertion endpoints in the resulting revision", () => {
    const receipt = editReceipt(
        "ab\ncd",
        "aX\nYb\ncd",
        [{ marker: { marks: [1, 2, 1, 2] }, body: "X\nY" }],
    );
    assert.deepEqual(
        receipt.effects.map(({ source, result, removed, inserted }) => ({
            source,
            result,
            removed,
            inserted,
        })),
        [{
            source: "<1,2,1,2>",
            result: "<1,2,2,2>",
            removed: 0,
            inserted: 3,
        }],
    );
});

test("{§edit-result-receipt-projection} editReceipt reports mixed line and exact edits in one code-point coordinate system", () => {
    const receipt = editReceipt(
        "one\ntwo\nthree\n",
        "oNe\ntwo\nTHREE\n",
        [
            { marker: { marks: [1, 2, 1, 3] }, body: "N" },
            { marker: { marks: [3] }, body: "THREE" },
        ],
    );
    assert.equal(receipt.unit, "codePoints");
    assert.deepEqual(
        receipt.effects.map(({ source, result, removed, inserted }) => ({
            source,
            result,
            removed,
            inserted,
        })),
        [
            { source: "<1,2,1,3>", result: "<1,2,1,3>", removed: 1, inserted: 1 },
            { source: "<3,1,4,1>", result: "<3,1,4,1>", removed: 6, inserted: 6 },
        ],
    );
});

test("{§operator-config-precedence} editReceipt fails hard when its context tuning is missing or malformed", () => {
    const prior = process.env.PLURNK_SERVICE_EDIT_RECEIPT_CONTEXT_LINES;
    try {
        delete process.env.PLURNK_SERVICE_EDIT_RECEIPT_CONTEXT_LINES;
        assert.throws(() => editReceipt("a", "b", [{ marker: { marks: [1] }, body: "b" }]), /EDIT_RECEIPT_CONTEXT_LINES/);
        process.env.PLURNK_SERVICE_EDIT_RECEIPT_CONTEXT_LINES = "-1";
        assert.throws(() => editReceipt("a", "b", [{ marker: { marks: [1] }, body: "b" }]), /EDIT_RECEIPT_CONTEXT_LINES/);
    } finally {
        if (prior === undefined) delete process.env.PLURNK_SERVICE_EDIT_RECEIPT_CONTEXT_LINES;
        else process.env.PLURNK_SERVICE_EDIT_RECEIPT_CONTEXT_LINES = prior;
    }
});

test("{§edit-result-receipt-projection} receipt and resource-effect validators reject malformed extension results", () => {
    const batch = editReceipt("a", "b", [{
        marker: { marks: [1] },
        body: "b",
    }]);
    assert.equal(assertEditBatchReceipt(batch), batch);
    const receipt = projectEditReceipt(batch, 0);
    assert.equal(assertEditReceipt(receipt), receipt);
    const effects = [{ target: "workspace:///notes", action: "update", receipt }] as const;
    assert.equal(assertResourceEffects(effects), effects);
    const creation = projectEditReceipt(editReceipt("", "b", [{
        marker: { marks: [1, -1] },
        body: "b",
    }]), 0);
    const creationEffects = [{ target: "workspace:///created", action: "create", receipt: creation }] as const;
    assert.equal(assertResourceEffects(creationEffects), creationEffects);

    assert.throws(
        () => assertEditReceipt({ ...receipt, revision: "short" }),
        /lowercase SHA-256/,
    );
    assert.throws(
        () => assertEditReceipt({ ...receipt, parseIssues: { before: -1, after: 0 } }),
        /parseIssues before must be a non-negative safe integer/,
    );
    assert.throws(
        () => assertEditBatchReceipt({ ...batch, effects: [] }),
        /non-empty array/,
    );
    assert.throws(
        () => assertResourceEffects([{ target: "", action: "update" }]),
        /non-empty string/,
    );
    assert.throws(
        () => assertResourceEffects([]),
        /non-empty array/,
    );
    assert.throws(
        () => assertResourceEffects([{ target: "workspace:///notes", action: "replace" }]),
        /create.*update.*delete/,
    );
    assert.throws(
        () => assertResourceEffects([{
            target: "workspace:///notes",
            action: "delete",
            receipt,
        }]),
        /Only a created or updated resource effect/,
    );
    assert.throws(
        () => assertResourceEffects([{
            target: "workspace:///notes",
            action: "create",
            receipt,
        }]),
        /created resource effect receipt.*before extent of zero/,
    );
});

test("{§edit-result-receipt-projection} parser-recovery evidence follows the complete landed revision through row projection", () => {
    const batch = editReceipt(
        "one\ntwo",
        "one\nbroken(",
        [{ marker: { marks: [2] }, body: "broken(" }],
        { before: 0, after: 3 },
    );
    assert.deepEqual(batch.parseIssues, { before: 0, after: 3 });
    assert.deepEqual(projectEditReceipt(batch, 0).parseIssues, { before: 0, after: 3 });

    const clean = withEditReceiptParseIssues(batch, undefined);
    assert.equal("parseIssues" in clean, false);
    assert.deepEqual(
        withEditReceiptParseIssues(clean, { before: 3, after: 2 }).parseIssues,
        { before: 3, after: 2 },
    );

    const replaced = reviewerReplacementReceipt(
        "one\ntwo",
        "func broken(",
        batch,
        { before: 0, after: 1 },
    );
    assert.deepEqual(replaced.parseIssues, { before: 0, after: 1 });
    assert.deepEqual(projectEditReceipt(replaced, 0).parseIssues, { before: 0, after: 1 });
});

import LineAnchors from "./line-anchors.ts";

test("{§edit-result-receipt-projection} with an identity the resulting context is anchored exactly as a READ renders it", () => {
    const original = "one\ntwo\nthree\nfour\nfive\nsix\nseven\n";
    const updated = "one\nTWO\nthree\nfour\nfive\nsix\nseven\n";
    const receipt = editReceipt(original, updated, [{ marker: { marks: [2] }, body: "TWO" }], undefined, "workspace:///notes.md");
    const anchors = LineAnchors.tokens("workspace:///notes.md", updated);
    const context = receipt.effects[0]?.context ?? "";
    for (const line of context.split("\n")) {
        const match = /^ *([1-9]\d*)<(@[0-9A-Za-z]{5})>(.*)$/.exec(line);
        assert.ok(match, `anchored render: ${JSON.stringify(line)}`);
        assert.equal(match[2], anchors[Number(match[1]) - 1], "the anchor is the READ projector's anchor for that line");
    }
    assert.match(context, /2<@[0-9A-Za-z]{5}>TWO/);
    const plain = editReceipt(original, updated, [{ marker: { marks: [2] }, body: "TWO" }]);
    assert.match(plain.effects[0]?.context ?? "", /^1:one\n2:TWO/, "no identity keeps the line-numbered form");
});

test("{§edit-result-receipt-projection} the panel says how much of a deletion its receipt quotes", () => {
    const prior = process.env.PLURNK_SERVICE_EDIT_RECEIPT_REMOVED_LINES;
    const deleted = (): string | undefined => editReceipt("a\nb\nc\nd\ne", "a\ne", [{ marker: { marks: [2, 4] }, body: "" }]).effects[0]?.removedText;
    try {
        assert.equal(deleted(), "b\nc\nd", "the shipped panel quotes a short deletion whole");
        process.env.PLURNK_SERVICE_EDIT_RECEIPT_REMOVED_LINES = "1";
        assert.equal(deleted(), "b\n… 2 more lines", "a longer span is cut and counted, never dropped");
        process.env.PLURNK_SERVICE_EDIT_RECEIPT_REMOVED_LINES = "many";
        assert.throws(deleted, /PLURNK_SERVICE_EDIT_RECEIPT_REMOVED_LINES must be a safe integer of at least 0/u);
    } finally {
        if (prior === undefined) delete process.env.PLURNK_SERVICE_EDIT_RECEIPT_REMOVED_LINES;
        else process.env.PLURNK_SERVICE_EDIT_RECEIPT_REMOVED_LINES = prior;
    }
});

test("{§edit-result-receipt-projection} {§edit-pattern} editReceipt scales linearly across 1,500 code-point insertions and boundaryOnly retains first and last effects", () => {
    const count = 1500;
    const original = "😀" + "x".repeat(count) + "\nsecond\n";
    const replacement = "[INS]";
    const updated = "😀" + ("x" + replacement).repeat(count) + "\nsecond\n";
    const edits = Array.from({ length: count }, (_, index) => ({
        marker: { marks: [1, index + 3, 1, index + 3] as [number, number, number, number] },
        body: replacement,
    }));

    const start = performance.now();
    const full = editReceipt(original, updated, edits, undefined, "workspace:///dense.txt");
    const boundary = editReceipt(original, updated, edits, undefined, "workspace:///dense.txt", { boundaryOnly: true });
    const elapsedMs = performance.now() - start;

    assert.ok(elapsedMs < 1500, `expected linear-time editReceipt under 1500ms, got ${elapsedMs.toFixed(1)}ms`);
    assert.equal(full.unit, "codePoints");
    assert.equal(full.effects.length, count);
    assert.equal(boundary.effects.length, 2);
    assert.deepEqual(boundary.effects[0], full.effects[0]);
    assert.deepEqual(boundary.effects[1], full.effects[count - 1]);
});

test("{§env-delta} editedSpan locates net changed span with linear-time prefix/suffix scan across edge cases and large files (#668)", () => {
    assert.equal(editedSpan("", ""), "");
    assert.equal(editedSpan("", "a\nb\n"), "1:a\n2:b");
    assert.equal(editedSpan("a\nb\nc\nd\ne\nf\ng\n", "a\nb\nc\nX\ne\nf\ng\n", 1), "3:c\n4:X\n5:e");
    assert.equal(editedSpan("a\nb\nc\nd\ne\n", "a\nX\nc\nY\ne\n", 0), "2:X\n3:c\n4:Y");
    assert.equal(editedSpan("a\nb\nc\n", "a\nc\n", 1), "1:a\n2:c", "pure deletion falls back to full updated content");
    assert.equal(editedSpan("a\nb\nc\n", "a\nb\nc\n", 1), "1:a\n2:b\n3:c", "identical content falls back to full updated content");
    assert.equal(editedSpan("a\nb", "a\nb\n", 0), "2:b", "trailing newline change marks final line");

    const lines = 60_000;
    const before = Array.from({ length: lines }, (_, i) => `  "r_${i}": ${i},`).join("\n") + "\n";
    const after = Array.from({ length: lines }, (_, i) => `  "r_${i}": ${i + 1},`).join("\n") + "\n";
    const start = performance.now();
    const span = editedSpan(before, after, 2);
    const elapsedMs = performance.now() - start;
    assert.ok(elapsedMs < 1500, `expected linear-time editedSpan on ${lines} changed lines under 1500ms, got ${elapsedMs.toFixed(1)}ms`);
    assert.ok(span.startsWith('1:  "r_0": 1,\n'));
    assert.ok(span.endsWith(`${lines}:  "r_${lines - 1}": ${lines},`));
});
