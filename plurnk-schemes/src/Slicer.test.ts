import assert from "node:assert/strict";
import test from "node:test";
import Slicer from "./Slicer.ts";

const TEXT = "alpha\nbeta\ngamma\ndelta\n";

test("{§slicer-text-algebra} window resolves a positional marker against a total with the algebra of lines()", () => {
    assert.deepEqual(Slicer.window({ marks: [1, 16] }, 40, "byte"), { status: 200, start: 1, end: 16, range: { unit: "byte", total: 40, requested: [1, 16], returned: [1, 16] } });
    assert.deepEqual(Slicer.window({ marks: [17, -1] }, 40, "byte"), { status: 200, start: 17, end: 40, range: { unit: "byte", total: 40, requested: [17, -1], returned: [17, 40] } });
    assert.deepEqual(Slicer.window({ marks: [7] }, 40, "byte").start, 7);
    assert.equal(Slicer.window({ marks: [-1] }, 40, "byte").start, null, "a sentinel selects nothing");
    const beyond = Slicer.window({ marks: [41, 50] }, 40, "byte");
    assert.equal(beyond.status, 416);
    assert.deepEqual(beyond.range, { unit: "byte", total: 40, requested: [41, 50] });
    assert.equal(Slicer.window({ marks: [1, 2, 3, 4] }, 40, "byte").status, 416, "regions have no meaning over a window");
});

const withoutRange = (result: ReturnType<typeof Slicer.lines>): Omit<ReturnType<typeof Slicer.lines>, "range"> => {
    const { range: _range, ...selection } = result;
    return selection;
};

test("{§slicer-text-algebra} lines selects line shorthand with stable source numbering", () => {
    assert.deepEqual(
        withoutRange(Slicer.lines(TEXT, { marks: [2] })),
        {
            status: 200,
            text: "beta",
            startLine: 2,
            region: {
                startLine: 2,
                startColumn: 1,
                endLine: 2,
                endColumn: 5,
            },
        },
    );
    assert.deepEqual(
        withoutRange(Slicer.lines(TEXT, { marks: [2, 3] })),
        {
            status: 200,
            text: "beta\ngamma",
            startLine: 2,
            region: {
                startLine: 2,
                startColumn: 1,
                endLine: 3,
                endColumn: 6,
            },
        },
    );
    assert.deepEqual(
        withoutRange(Slicer.lines(TEXT, { marks: [1, -1] })),
        {
            status: 200,
            text: "alpha\nbeta\ngamma\ndelta",
            startLine: 1,
            region: {
                startLine: 1,
                startColumn: 1,
                endLine: 4,
                endColumn: 6,
            },
        },
    );
    assert.deepEqual(
        Slicer.lines(TEXT, { marks: [1, 1_000] }).range,
        {
            unit: "line",
            total: 4,
            requested: [1, 1_000],
            returned: [1, 4],
        },
    );
    assert.deepEqual(
        withoutRange(Slicer.lines("", { marks: [1, -1] })),
        {
            status: 200,
            text: "",
            startLine: 1,
            region: {
                startLine: 1,
                startColumn: 1,
                endLine: 1,
                endColumn: 1,
            },
        },
    );
});

test("{§slicer-text-algebra} lines treats insertion sentinels as empty selections", () => {
    assert.deepEqual(
        withoutRange(Slicer.lines(TEXT, { marks: [0] })),
        { status: 200, text: "", startLine: undefined },
    );
    assert.deepEqual(
        withoutRange(Slicer.lines(TEXT, { marks: [-1] })),
        { status: 200, text: "", startLine: undefined },
    );
});

test("{§slicer-text-algebra} lines reports the requested and available extent on failure", () => {
    const result = Slicer.lines(TEXT, { marks: [99] });
    assert.equal(result.status, 416);
    assert.deepEqual(result.range, {
        unit: "line",
        total: 4,
        requested: [99, 99],
    });
    assert.deepEqual(result.problem?.range, result.range);
    assert.equal(result.problem?.retryable, false);
});

test("{§slicer-text-algebra} a first-page line range selects an empty text resource completely", () => {
    const result = Slicer.lines("", { marks: [1, 16] });
    assert.equal(result.status, 200);
    assert.equal(result.text, "");
    assert.deepEqual(result.range, {
        unit: "line",
        total: 0,
        requested: [1, 16],
    });
    assert.equal(Slicer.lines("", { marks: [1] }).status, 416);
    assert.equal(Slicer.lines("", { marks: [2, 16] }).status, 416);
});

test("{§slicer-text-algebra} lines addresses exact regions in Unicode code points", () => {
    assert.deepEqual(
        Slicer.lines("a😀b\nnext", { marks: [1, 2, 1, 3] }),
        {
            status: 200,
            text: "😀",
            startLine: 1,
            region: {
                startLine: 1,
                startColumn: 2,
                endLine: 1,
                endColumn: 3,
            },
        },
    );
    assert.deepEqual(
        Slicer.lines("ab\r\ncd\r\n", { marks: [1, 2, 2, 2] }),
        {
            status: 200,
            text: "b\r\nc",
            startLine: 1,
            region: {
                startLine: 1,
                startColumn: 2,
                endLine: 2,
                endColumn: 2,
            },
        },
    );
});

test("{§slicer-text-algebra} lines tolerates three coordinates and reports the exact canonical region", () => {
    const oneLine = Slicer.lines("abc", { marks: [1, 2, 1] });
    assert.equal(oneLine.status, 200);
    assert.equal(oneLine.text, "bc");
    assert.deepEqual(oneLine.region, {
        startLine: 1,
        startColumn: 2,
        endLine: 1,
        endColumn: 4,
    });
    assert.deepEqual(oneLine.scopeNormalizations, [{
        requested: [1, 2, 1],
        canonical: [1, 2, 1, 4],
    }]);

    const multiLine = Slicer.lines("one\ntwo\nthree\nfour", { marks: [2, 2, 3] });
    assert.equal(multiLine.status, 200);
    assert.equal(multiLine.text, "wo\nthree");
    assert.deepEqual(multiLine.scopeNormalizations, [{
        requested: [2, 2, 3],
        canonical: [2, 2, 3, 6],
    }]);

    const clampedEnd = Slicer.lines("abc", { marks: [1, 2, 9] });
    assert.equal(clampedEnd.status, 200);
    assert.equal(clampedEnd.text, "bc");
    assert.deepEqual(clampedEnd.scopeNormalizations, [{
        requested: [1, 2, 9],
        canonical: [1, 2, 1, 4],
    }]);

    const badStart = Slicer.lines("abc", { marks: [1, 9, 1] });
    assert.equal(badStart.status, 416);
    assert.deepEqual(badStart.problem?.requestedCoordinates, [1, 9, 1]);
});

test("{§op-shapes} -1 as a region line is the final endpoint: <1,1,-1,1> is the whole text, <-1,1,-1,1> appends", () => {
    assert.equal(Slicer.lineMarkerEdit(TEXT, { marks: [1, 1, -1, 1] }, "ALL\n").result, "ALL\n", "the whole text, end column moot at the end");
    assert.equal(Slicer.lineMarkerEdit(TEXT, { marks: [-1, 1, -1, 1] }, "OMEGA\n").result, `${TEXT}OMEGA\n`, "a zero-width region at the end appends");
    assert.equal(Slicer.lines(TEXT, { marks: [2, 1, -1, 7] }).text, "beta\ngamma\ndelta\n", "from line 2 to the end, whatever the end column says");
    assert.equal(Slicer.lines(TEXT, { marks: [2, 1, -1] }).text, "beta\ngamma\ndelta\n", "the tolerated three-coordinate form takes -1 the same way");
    assert.equal(Slicer.lines(TEXT, { marks: [1, 1, -2, 1] }).status, 416, "other negatives stay unspecified");
    assert.equal(Slicer.lines(TEXT, { marks: [3, 1, 3, -1] }).text, "gamma", "-1 as a column is the end of its line");
    assert.equal(Slicer.lineMarkerEdit(TEXT, { marks: [3, -1, 3, -1] }, "!").result, "alpha\nbeta\ngamma!\ndelta\n", "a zero-width region at a line's end appends to that line");
    assert.equal(Slicer.lines(TEXT, { marks: [2, -1, 3, 1] }).text, "\n", "from the end of line 2 to the start of line 3 is the separator");
});

test("{§slicer-text-algebra} lines rejects unaddressable exact regions", () => {
    // Line out of range — no clamp applies.
    const noLine = Slicer.lines("a😀b", { marks: [99, 1, 99, 2] });
    assert.equal(noLine.status, 416);
    assert.deepEqual(noLine.problem?.requestedCoordinates, [99, 1, 99, 2]);

    // Start-column overshoot stays an error — the intent is ambiguous.
    const badStart = Slicer.lines("a😀b", { marks: [1, 5, 1, 6] });
    assert.equal(badStart.status, 416);
    assert.deepEqual(badStart.problem?.requestedCoordinates, [1, 5, 1, 6]);
});

test("{§slicer-text-algebra} harmless exact end-bound overshoots clamp to available content", () => {
    // {§slicer-text-algebra} — <4,1,4,50> on a 30-char line serves the whole line.
    const clamped = Slicer.lines("one\ntwo\nthree\nfour", { marks: [4, 1, 4, 50] });
    assert.equal(clamped.status, 200);
    assert.equal(clamped.text, "four");
    assert.deepEqual(clamped.region, { startLine: 4, startColumn: 1, endLine: 4, endColumn: 5 });

    const pastEof = Slicer.lines("one\ntwo", { marks: [1, 1, 1_000, 1_000] });
    assert.equal(pastEof.status, 200);
    assert.equal(pastEof.text, "one\ntwo");
    assert.deepEqual(pastEof.region, { startLine: 1, startColumn: 1, endLine: 2, endColumn: 4 });

    // Start-column overshoot stays an error — the intent is ambiguous.
    const badStart = Slicer.lines("one\ntwo", { marks: [1, 50, 1, 60] });
    assert.equal(badStart.status, 416);
});

test("{§slicer-text-algebra} lineMarkerEdit applies and reports the tolerated three-coordinate region", () => {
    const applied = Slicer.lineMarkerEdit("one\ntwo\nthree", { marks: [2, 2, 2] }, "X");
    assert.equal(applied.status, 200);
    assert.equal(applied.result, "one\ntX\nthree");
    assert.deepEqual(applied.scopeNormalizations, [{
        requested: [2, 2, 2],
        canonical: [2, 2, 2, 4],
    }]);
});

test("{§slicer-text-algebra} linesRaw preserves selected source separators", () => {
    assert.deepEqual(
        Slicer.linesRaw("alpha\r\nbeta\r\n", { marks: [1] }),
        { status: 200, text: "alpha\r\n", startLine: 1 },
    );
    assert.deepEqual(
        Slicer.linesRaw("alpha\r\nbeta\r\n", { marks: [1, -1] }),
        { status: 200, text: "alpha\r\nbeta\r\n", startLine: 1 },
    );
});

test("{§slicer-text-algebra} lineMarkerEdit implements line replacement, deletion, prepend, and append", () => {
    assert.equal(
        Slicer.lineMarkerEdit(TEXT, { marks: [2] }, "BETA").result,
        "alpha\nBETA\ngamma\ndelta\n",
    );
    assert.equal(
        Slicer.lineMarkerEdit(TEXT, { marks: [2, 3] }, "").result,
        "alpha\ndelta\n",
    );
    assert.equal(
        Slicer.lineMarkerEdit(TEXT, { marks: [0] }, "ZERO").result,
        "ZERO\nalpha\nbeta\ngamma\ndelta\n",
    );
    assert.equal(
        Slicer.lineMarkerEdit(TEXT, { marks: [-1] }, "OMEGA").result,
        "alpha\nbeta\ngamma\ndelta\nOMEGA\n",
    );
    assert.equal(
        Slicer.lineMarkerEdit("alpha\nbeta\ngamma\ndelta", { marks: [-1] }, "omega\n").result,
        "alpha\nbeta\ngamma\ndelta\nomega",
    );
    assert.equal(
        Slicer.lineMarkerEdit("alpha\nbeta\ngamma\ndelta", { marks: [-1] }, "\nomega").result,
        "alpha\nbeta\ngamma\ndelta\nomega",
    );
});

test("{§slicer-text-algebra} lineMarkerEdit preserves the source newline convention across single-line and multi-line bodies", () => {
    assert.equal(
        Slicer.lineMarkerEdit("one\r\ntwo\r\n", { marks: [1] }, "ONE").result,
        "ONE\r\ntwo\r\n",
    );
    assert.equal(
        Slicer.lineMarkerEdit("one\r\ntwo\r\n", { marks: [1] }, "ONE_A\nONE_B").result,
        "ONE_A\r\nONE_B\r\ntwo\r\n",
    );
    assert.equal(
        Slicer.lineMarkerEdit("one\r\ntwo\r\nthree\r\n", { marks: [1, 2] }, "A\nB\n").result,
        "A\r\nB\r\nthree\r\n",
    );
    assert.equal(
        Slicer.lineMarkerEdit("one\r\ntwo\r\n", { marks: [0] }, "H1\nH2").result,
        "H1\r\nH2\r\none\r\ntwo\r\n",
    );
    assert.equal(
        Slicer.lineMarkerEdit("one\r\ntwo\r\n", { marks: [-1] }, "T1\nT2").result,
        "one\r\ntwo\r\nT1\r\nT2\r\n",
    );
    assert.equal(
        Slicer.lineMarkerEdit("one\r\ntwo\n", { marks: [1] }, "A\nB").result,
        "A\nB\r\ntwo\n",
        "mixed-newline targets do not rewrite internal body newlines",
    );
    assert.equal(
        Slicer.lineMarkerEdit("one\rtwo\r", { marks: [-1] }, "three").result,
        "one\rtwo\rthree\r",
    );
});

test("{§slicer-text-algebra} lineMarkerEdit handles empty content and rejects fractional line scopes", () => {
    for (const marks of [[0], [1], [-1], [1, -1]] as const) {
        assert.equal(
            Slicer.lineMarkerEdit("", { marks: [...marks] }, "first").result,
            "first",
            `<${marks.join(",")}> mutates the empty text value`,
        );
    }
    const beyondEmpty = Slicer.lineMarkerEdit("", { marks: [2] }, "first");
    assert.equal(beyondEmpty.status, 416);
    assert.equal(beyondEmpty.problem?.type, "https://problems.plurnk.xyz/schemes/slicer/range-not-satisfiable");
    assert.equal(Slicer.lines("", { marks: [1] }).status, 416, "a writable position does not invent a readable logical line");
    const fractional = Slicer.lineMarkerEdit("one\ntwo\n", { marks: [1.5] }, "middle");
    assert.equal(fractional.status, 416);
    assert.match(fractional.problem?.detail ?? "", /integer coordinates/);
});

test("{§slicer-text-algebra} lineMarkerEdit inserts and replaces exact regions without line coercion", () => {
    assert.equal(
        Slicer.lineMarkerEdit("alpha", { marks: [1, 3, 1, 3] }, "X").result,
        "alXpha",
    );
    assert.equal(
        Slicer.lineMarkerEdit("a😀b", { marks: [1, 2, 1, 3] }, "X").result,
        "aXb",
    );
    assert.equal(
        Slicer.lineMarkerEdit("ab\r\ncd\r\n", { marks: [1, 2, 2, 2] }, "X").result,
        "aXd\r\n",
    );
    assert.equal(
        Slicer.lineMarkerEdit("one\n", { marks: [2, 1, 2, 1] }, "two").result,
        "one\ntwo",
    );
    assert.equal(Slicer.lines("one\n", { marks: [2] }).status, 416);
});

test("{§slicer-text-algebra} page keeps ordered-result pagination distinct from text coordinates", () => {
    const bounded = Slicer.page(["a", "b", "c", "d"], { marks: [1, 2] });
    assert.deepEqual(bounded.items, ["a", "b"]);
    assert.deepEqual(bounded.range, {
        unit: "result",
        total: 4,
        requested: [1, 2],
        returned: [1, 2],
    });
    const allEmpty = Slicer.page([], { marks: [1, -1] });
    assert.deepEqual(allEmpty.items, []);
    assert.deepEqual(allEmpty.range, {
        unit: "result",
        total: 0,
        requested: [1, -1],
    });
    const allowedEmpty = Slicer.page([], { marks: [30, 100] }, {});
    assert.deepEqual(allowedEmpty.items, []);
    assert.deepEqual(allowedEmpty.range, {
        unit: "result",
        total: 0,
        requested: [30, 100],
    });

    const failure = Slicer.page(["a", "b", "c"], { marks: [4, -1] });
    assert.equal(failure.status, 416);
    assert.deepEqual(failure.range, {
        unit: "result",
        total: 3,
        requested: [4, -1],
    });
});

test("{§slicer-text-algebra} page rejects fractional result positions instead of rounding", () => {
    const result = Slicer.page(["a", "b"], { marks: [0.5] });
    assert.equal(result.status, 416);
    assert.equal(result.range?.requested[0], 0.5);
});

for (const marks of [[2, 1, 4], [1620, 1, 1660, 1]] as Array<[number, ...number[]]>) {
    test(`{§slicer-text-algebra} {§text-region} page rejects ${marks.length} positions, naming them as written and no extent`, () => {
        const result = Slicer.page(["a", "b"], { marks });
        assert.equal(result.status, 416);
        assert.match(result.problem?.detail ?? "", /requires one position or an inclusive two-position range/); // {§slicer-text-algebra}
        assert.deepEqual(result.problem?.requestedPositions, marks);
        assert.equal(result.range, undefined, "an extent holds one or two positions");
        assert.equal(result.problem?.range, undefined);
    });
}

test("{§slicer-text-algebra} lineMarkerEditBatch applies disjoint edits against one snapshot", () => {
    const edits = [
        { marker: { marks: [2] as [number] }, body: "TWO\n2.5" },
        { marker: { marks: [4] as [number] }, body: "FOUR" },
    ];
    const forward = Slicer.lineMarkerEditBatch(TEXT, edits);
    const reverse = Slicer.lineMarkerEditBatch(TEXT, edits.toReversed());
    assert.equal(forward.status, 200);
    assert.equal(forward.result, "alpha\nTWO\n2.5\ngamma\nFOUR\n");
    assert.equal(reverse.result, forward.result);
});

test("{§slicer-text-algebra} lineMarkerEditBatch preserves every tolerated normalization in authored order", () => {
    const result = Slicer.lineMarkerEditBatch("alpha\nbeta\ngamma\ndelta", [
        { marker: { marks: [1, 2, 1] }, body: "A" },
        { marker: { marks: [3, 2, 3] }, body: "G" },
    ]);
    assert.equal(result.status, 200);
    assert.equal(result.result, "aA\nbeta\ngG\ndelta");
    assert.deepEqual(result.scopeNormalizations, [
        { requested: [1, 2, 1], canonical: [1, 2, 1, 6] },
        { requested: [3, 2, 3], canonical: [3, 2, 3, 6] },
    ]);
});

test("{§slicer-text-algebra} lineMarkerEditBatch composes disjoint line and exact regions", () => {
    const result = Slicer.lineMarkerEditBatch("abcde\nsecond\nthird\n", [
        { marker: { marks: [1, 2, 1, 3] }, body: "B" },
        { marker: { marks: [3] }, body: "THIRD" },
    ]);
    assert.equal(result.status, 200);
    assert.equal(result.result, "aBcde\nsecond\nTHIRD\n");
});

test("{§slicer-text-algebra} lineMarkerEditBatch rejects every kind of overlap atomically", () => {
    const rangeOverlap = Slicer.lineMarkerEditBatch(TEXT, [
        { marker: { marks: [2, 3] }, body: "middle" },
        { marker: { marks: [3, 4] }, body: "tail" },
    ]);
    assert.equal(rangeOverlap.status, 409);
    assert.equal(rangeOverlap.result, undefined);
    assert.equal(rangeOverlap.problem?.detail, "1 edit region pair overlap (shared endpoint); 0 of 2 applied."); // {§slicer-text-algebra}
    assert.equal(rangeOverlap.problem?.recovery, undefined);
    assert.deepEqual(rangeOverlap.problem?.conflictingRegions, [[2, 3], [3, 4]]);
    assert.equal(rangeOverlap.problem?.conflictingRanges, undefined, "one coordinate representation owns the conflict");

    // {§op-methods-op-dispatch} — two insertions at one point are a resolution, not a conflict:
    // they land in authored order and the second row says so.
    const insertions = Slicer.lineMarkerEditBatch("abc", [
        { marker: { marks: [1, 2, 1, 2] }, body: "X" },
        { marker: { marks: [1, 2, 1, 2] }, body: "Y" },
    ]);
    assert.equal(insertions.status, 200);
    assert.equal(insertions.result, "aXYbc");
    assert.deepEqual(insertions.merges, [{ index: 1, rule: "same-insertion-point", after: 0 }]);
});

test("{§slicer-text-algebra} lineMarkerEditBatch rejects a whole-resource replacement mixed with another edit", () => {
    const result = Slicer.lineMarkerEditBatch("one\ntwo\n", [
        { marker: { marks: [1, -1] }, body: "all" },
        { marker: { marks: [-1] }, body: "tail" },
    ]);
    assert.equal(result.status, 409);
    assert.equal(result.problem?.editCount, 2);
});

test("{§slicer-text-algebra} an empty result set satisfies any well-formed page — zero matches is a 200, not a 416", () => {
    for (const marks of [[1, 100], [1, 16], [1, -1], [17, 29], [5]] as const) {
        const page = Slicer.page([], { marks: [...marks] as [number, ...number[]] }, { unit: "resource" });
        assert.equal(page.status, 200, `<${marks.join(",")}>`);
        assert.deepEqual(page.items, []);
        assert.equal(page.range?.total, 0);
    }
    const inverted = Slicer.page([], { marks: [5, 3] }, { unit: "resource" });
    assert.equal(inverted.status, 416, "an inverted range is the one unsatisfiable page");
});

test("{§slicer-text-algebra} an overlap receipt carries the whole conflict graph, the clean regions, and the applied count (#428)", () => {
    const six = "a\nb\nc\nd\ne\nf\n";
    const result = Slicer.lineMarkerEditBatch(six, [
        { marker: { marks: [1, 4] }, body: "outer" },
        { marker: { marks: [2, 2] }, body: "inner-1" },
        { marker: { marks: [3, 3] }, body: "inner-2" },
        { marker: { marks: [6, 6] }, body: "clean" },
    ]);
    assert.equal(result.status, 409);
    assert.equal(result.problem?.detail, "2 edit region pairs overlap (one contains the other); 0 of 4 applied."); // {§slicer-text-algebra}
    assert.deepEqual(result.problem?.conflictingRegions, [[1, 4], [2, 2]], "conflictingRegions names the first pair");
    assert.deepEqual(result.problem?.conflicts, [
        { regions: [[1, 4], [2, 2]], relation: "one contains the other" },
        { regions: [[1, 4], [3, 3]], relation: "one contains the other" },
    ]);
    assert.deepEqual(result.problem?.cleanRegions, [[6, 6]]);
    assert.equal(result.problem?.editCount, 4);
    assert.equal(result.problem?.applied, 0);
    assert.equal(result.problem?.recovery, undefined);
});


// {§op-methods-op-dispatch} — evidence-gated resolutions, each reported; everything else refused.
const six = "a\nb\nc\nd\ne\nf\n";

test("{§op-methods-op-dispatch} an identical twin is applied once and the twin's row says so", () => {
    const result = Slicer.lineMarkerEditBatch(six, [
        { marker: { marks: [2] }, body: "B" },
        { marker: { marks: [2] }, body: "B" },
        { marker: { marks: [5] }, body: "E" },
    ]);
    assert.equal(result.status, 200);
    assert.equal(result.result, "a\nB\nc\nd\nE\nf\n");
    assert.deepEqual(result.merges, [{ index: 1, rule: "duplicate-of", of: 0 }]);
    assert.deepEqual(result.applied?.map(({ marker }) => marker.marks), [[2], [5]], "receipts are built from what was applied");
});

test("{§op-methods-op-dispatch} a twin that differs only by trailing whitespace or newlines is still the same edit, and says so", () => {
    const result = Slicer.lineMarkerEditBatch(six, [
        { marker: { marks: [2] }, body: "B" },
        { marker: { marks: [2] }, body: "B  \n\n" },
    ]);
    assert.equal(result.status, 200);
    assert.equal(result.result, "a\nB\nc\nd\ne\nf\n", "the first authored body lands");
    assert.deepEqual(result.merges, [{ index: 1, rule: "duplicate-of", of: 0, whitespaceOnly: true }]);
});

test("{§op-methods-op-dispatch} a one-line shared endpoint goes to the body that reproduces the line; the other region shrinks", () => {
    const source = "var x int\n\nfunc requireFn(a int) int {\n\treturn a\n}\n\nfunc other() {}\n";
    // <2,3> carries a new function (meant to end at the blank line 2); <3,5> rewrites requireFn and
    // reproduces its signature line 3 - gemma's shape.
    const result = Slicer.lineMarkerEditBatch(source, [
        { marker: { marks: [2, 3] }, body: "func resolve() string {\n\treturn \"\"\n}\n" },
        { marker: { marks: [3, 5] }, body: "func requireFn(a int) int {\n\treturn a + 1\n}" },
    ]);
    assert.equal(result.status, 200, JSON.stringify(result.problem ?? null));
    assert.equal(result.result, "var x int\nfunc resolve() string {\n\treturn \"\"\n}\nfunc requireFn(a int) int {\n\treturn a + 1\n}\n\nfunc other() {}\n");
    assert.deepEqual(result.merges, [{ index: 0, rule: "shared-endpoint", line: 3, text: "func requireFn(a int) int {", authored: [2, 3], applied: [2, 2], claimedBy: 1 }]);
});

test("{§slicer-text-algebra} a shared endpoint no body reproduces stays refused, naming the line and relation in conflicts", () => {
    const result = Slicer.lineMarkerEditBatch(six, [
        { marker: { marks: [2, 3] }, body: "X" },
        { marker: { marks: [3, 5] }, body: "Y" },
    ]);
    assert.equal(result.status, 409);
    const shared = result.problem as { conflicts?: Array<{ relation: string; line?: number }>; detail?: string; recovery?: string } | undefined;
    assert.equal(shared?.conflicts?.[0]?.relation, "shared endpoint");
    assert.equal(shared?.conflicts?.[0]?.line, 3);
    assert.equal(result.problem?.detail, "1 edit region pair overlap (shared endpoint); 0 of 2 applied.");
    assert.equal(result.problem?.recovery, undefined);
});

test("{§diagnostic-observation} containment stays refused and the receipt names the relation, advising no resubmission (#428)", () => {
    const result = Slicer.lineMarkerEditBatch(six, [
        { marker: { marks: [2, 5] }, body: "outer" },
        { marker: { marks: [3] }, body: "inner" },
    ]);
    assert.equal(result.status, 409);
    const contained = result.problem as { conflicts?: Array<{ relation: string }>; detail?: string; recovery?: string } | undefined;
    assert.equal(contained?.conflicts?.[0]?.relation, "one contains the other");
    assert.equal(result.problem?.detail, "1 edit region pair overlap (one contains the other); 0 of 2 applied.");
    assert.equal(result.problem?.recovery, undefined);
});


test("{§op-methods-op-dispatch} containment relocates the inner change into the outer body when its original lines occur there once", () => {
    const result = Slicer.lineMarkerEditBatch(six, [
        { marker: { marks: [2, 5] }, body: "B\nc\nd\nE" },
        { marker: { marks: [3] }, body: "C!" },
    ]);
    assert.equal(result.status, 200, JSON.stringify(result.problem ?? null));
    assert.equal(result.result, "a\nB\nC!\nd\nE\nf\n");
    assert.deepEqual(result.merges, [{ index: 1, rule: "contained-relocated", outer: 0, at: 2, authored: [3], originalLines: 1 }]);
    assert.deepEqual(result.applied?.map(({ marker }) => marker.marks), [[2, 5]], "one applied edit: the composed outer");
});

test("{§op-methods-op-dispatch} containment drops an inner edit the outer body already carries, and says so", () => {
    const result = Slicer.lineMarkerEditBatch(six, [
        { marker: { marks: [2, 5] }, body: "B\nC!\nd\nE" },
        { marker: { marks: [3] }, body: "C!" },
    ]);
    assert.equal(result.status, 200);
    assert.equal(result.result, "a\nB\nC!\nd\nE\nf\n");
    assert.deepEqual(result.merges, [{ index: 1, rule: "contained-already-applied", outer: 0 }]);
});

test("{§op-methods-op-dispatch} containment whose inner lines occur twice in the outer body stays refused", () => {
    const result = Slicer.lineMarkerEditBatch(six, [
        { marker: { marks: [2, 5] }, body: "c\nc\nd" },
        { marker: { marks: [3] }, body: "C!" },
    ]);
    assert.equal(result.status, 409);
    assert.match(String(result.problem?.detail), /one contains the other/);
    assert.equal(result.problem?.recovery, undefined);
});
test("{§slicer-text-algebra} an empty byte source returns no coordinates, never the invalid [1,0] range", () => {
    for (const marks of [[1, 16], [1, -1], [0], [-1]] satisfies [number, ...number[]][]) {
        assert.deepEqual(Slicer.window({ marks }, 0, "byte"), {
            status: 200, start: null, end: null, range: { unit: "byte", total: 0, requested: marks.length === 1 ? [marks[0], marks[0]] : marks },
        });
    }
});

// {§slicer-text-algebra} (#853)
const HEAD = Array.from({ length: 800 }, (_, i) => `line ${i + 1}`).join("\n") + "\n";
test("{§slicer-text-algebra} {§diagnostic-observation} EDIT <0,795> is refused 416 with factual detail and no recovery; the file is untouched", () => {
    const result = Slicer.lineMarkerEdit(HEAD, { marks: [0, 795] }, "def test_new():\n    pass");
    assert.equal(result.status, 416);
    assert.equal(result.result, undefined, "no content is produced");
    assert.equal(result.problem?.detail, 'Range "0,795" starts at 0; line positions start at 1.'); // {§slicer-text-algebra}
    assert.equal(result.problem?.recovery, undefined); // {§slicer-text-algebra}
    assert.deepEqual(result.problem?.range, { unit: "line", total: 800, requested: [0, 795] });
});

test("{§zero-width-column-one-insert} wholeLineBody appends the content's separator only for a non-empty body at a zero-width column-1 region; the Slicer itself stays verbatim", () => {
    assert.equal(Slicer.wholeLineBody("a\nb", { marks: [2, 1, 2, 1] }, "X"), "X\n");
    assert.equal(Slicer.wholeLineBody("a\r\nb", { marks: [2, 1, 2, 1] }, "X"), "X\r\n", "the content's own separator");
    assert.equal(Slicer.wholeLineBody("a\r\nb\r\n", { marks: [2, 1, 2, 1] }, "X\nY"), "X\r\nY\r\n", "multi-line LF body adopts uniform CRLF");
    assert.equal(Slicer.wholeLineBody("a\r\nb\r\n", { marks: [2, 1, 2, 1] }, "X\n"), "X\r\n", "trailing LF adopts uniform CRLF");
    assert.equal(Slicer.wholeLineBody("a\nb", { marks: [2, 1, 2, 1] }, "X\n"), "X\n", "a trailing newline gains nothing");
    assert.equal(Slicer.wholeLineBody("a\nb", { marks: [2, 1, 2, 1] }, ""), "", "an empty body inserts nothing");
    assert.equal(Slicer.wholeLineBody("a\nb", { marks: [2, 2, 2, 2] }, "X"), "X", "off column 1 is byte-exact");
    assert.equal(Slicer.wholeLineBody("a\nb", { marks: [2, 1, 2, 2] }, "X"), "X", "a non-empty region is a replacement");
    assert.equal(Slicer.wholeLineBody("a\nb", { marks: [2] }, "X"), "X", "line shorthand is the Slicer's own newline-aware algebra");
    assert.equal(Slicer.lineMarkerEdit("a\nb", { marks: [2, 1, 2, 1] }, "X").result, "a\nXb", "verbatim: the Slicer appends nothing itself");
    assert.equal(Slicer.lineMarkerEdit("a\nb", { marks: [2, 1, 2, 1] }, Slicer.wholeLineBody("a\nb", { marks: [2, 1, 2, 1] }, "X")).result, "a\nX\nb");
});

test("{§slicer-text-algebra} the strict slicing and mutation algebra rejects <0,-1>, including on empty content", () => {
    for (const content of [HEAD, ""]) {
        const edit = Slicer.lineMarkerEdit(content, { marks: [0, -1] }, "replacement");
        assert.equal(edit.status, 416, `EDIT on ${content.length} chars`);
        assert.equal(edit.problem?.detail, 'Range "0,-1" starts at 0; line positions start at 1.'); // {§slicer-text-algebra}
        assert.equal(edit.problem?.recovery, undefined);
        assert.equal(Slicer.lines(content, { marks: [0, -1] }).problem?.recovery, undefined);
        assert.equal(Slicer.linesRaw(content, { marks: [0, -1] }).problem?.recovery, undefined);
    }
    assert.equal(Slicer.lineMarkerEdit("", { marks: [1, -1] }, "all").result, "all", "the documented whole-content form still writes empty content");
});

test("{§slicer-text-algebra} lines() requires the READ projection to normalize a zero start before slicing", () => {
    const result = Slicer.lines(HEAD, { marks: [0, 30] });
    assert.equal(result.status, 416);
    assert.equal(result.text, undefined);
    assert.equal(result.problem?.detail, 'Range "0,30" starts at 0; line positions start at 1.');
    assert.equal(result.problem?.recovery, undefined);
});

test("{§slicer-text-algebra} pages and byte windows refuse a zero start in their own unit", () => {
    const page = Slicer.page(["a", "b"], { marks: [0, -1] }, { unit: "resource" });
    assert.equal(page.status, 416);
    assert.equal(page.problem?.detail, 'Range "0,-1" starts at 0; resource positions start at 1.'); // {§slicer-text-algebra}
    assert.equal(page.problem?.recovery, undefined); // {§slicer-text-algebra}
    assert.equal(Slicer.page([], { marks: [0, 5] }, { unit: "resource" }).status, 416, "an empty result set does not excuse a zero start");
    const window = Slicer.window({ marks: [0, 16] }, 40, "byte");
    assert.equal(window.status, 416);
    assert.equal(window.problem?.detail, 'Range "0,16" starts at 0; byte positions start at 1.'); // {§slicer-text-algebra}
    assert.equal(window.problem?.recovery, undefined); // {§slicer-text-algebra}
    assert.equal(Slicer.window({ marks: [0] }, 40, "byte").start, null, "the single <0> position stays a sentinel");
});

// {§op-shapes} {§diagnostic-observation} — a refused scope states what it read, never a vacuous recovery.
test("{§diagnostic-observation} a refused scope states its factual detail without vacuous recovery: result pages, zero coordinates, inverted regions, negative starts", () => {
    const recovery = (result: { problem?: { recovery?: string } }) => result.problem?.recovery;
    const range = Slicer.page(["a"], { marks: [84, 180] }, { unit: "matchLocation" });
    assert.equal(range.problem?.detail, "matchLocation position 84 is out of range (1..1).");
    assert.equal(recovery(range), undefined);
    const position = Slicer.page(["a", "b", "c"], { marks: [77] }, { unit: "matchLocation" });
    assert.equal(position.problem?.detail, "matchLocation position 77 is out of range (1..3).");
    assert.equal(recovery(position), undefined);
    assert.equal(recovery(Slicer.lineMarkerEdit(TEXT, { marks: [3, 0, 3, 0] }, "x\n")), undefined);
    assert.equal(recovery(Slicer.lines(TEXT, { marks: [1, 2, 3, 0] })), undefined);
    assert.equal(recovery(Slicer.lineMarkerEdit(TEXT, { marks: [3, 1, 2, 1] }, "x")), undefined);
    const negEditStart = Slicer.lineMarkerEdit(TEXT, { marks: [-2, -1] }, "x");
    assert.equal(negEditStart.problem?.detail, "Start line -2 is invalid on edit (valid: 1..4).");
    assert.equal(recovery(negEditStart), undefined);
    const negEditEnd = Slicer.lineMarkerEdit(TEXT, { marks: [1, -2] }, "x");
    assert.equal(negEditEnd.problem?.detail, "End line -2 is invalid on edit (valid: 1..4 or -1).");
    assert.equal(recovery(negEditEnd), undefined);
    assert.deepEqual(Slicer.lines(TEXT, { marks: [-2, -1] }), {
        status: 200,
        text: "gamma\ndelta",
        startLine: 3,
        region: { startLine: 3, startColumn: 1, endLine: 4, endColumn: 6 },
        range: { unit: "line", total: 4, requested: [-2, -1], returned: [3, 4] },
    });
    assert.deepEqual(Slicer.lines(TEXT, { marks: [-10, -1] }), {
        status: 200,
        text: "alpha\nbeta\ngamma\ndelta",
        startLine: 1,
        region: { startLine: 1, startColumn: 1, endLine: 4, endColumn: 6 },
        range: { unit: "line", total: 4, requested: [-10, -1], returned: [1, 4] },
    });
    assert.deepEqual(Slicer.lines(TEXT, { marks: [-3, -2] }), {
        status: 200,
        text: "beta\ngamma",
        startLine: 2,
        region: { startLine: 2, startColumn: 1, endLine: 3, endColumn: 6 },
        range: { unit: "line", total: 4, requested: [-3, -2], returned: [2, 3] },
    });
    assert.equal(Slicer.lines(TEXT, { marks: [-1, -3] }).status, 416);
    assert.equal(Slicer.lines(TEXT, { marks: [-10, -5] }).status, 416);
    assert.deepEqual(Slicer.window({ marks: [-10, -1] }, 40, "byte"), {
        status: 200,
        start: 31,
        end: 40,
        range: { unit: "byte", total: 40, requested: [-10, -1], returned: [31, 40] },
    });
    assert.deepEqual(Slicer.page(["a", "b", "c", "d"], { marks: [-2, -1] }), {
        status: 200,
        items: ["c", "d"],
        range: { unit: "result", total: 4, requested: [-2, -1], returned: [3, 4] },
    });
    const mixedLines = Slicer.lines(HEAD, { marks: [1, -40] });
    assert.equal(mixedLines.status, 416);
    assert.equal(mixedLines.problem?.detail, 'Range "1,-40" mixes positive start 1 with negative end -40 (only -1 is valid with a positive start).');
    assert.equal(recovery(mixedLines), undefined);
    const mixedPage = Slicer.page(["a", "b", "c", "d"], { marks: [1, -2] });
    assert.equal(mixedPage.status, 416);
    assert.equal(mixedPage.problem?.detail, 'Range "1,-2" mixes positive start 1 with negative end -2 (only -1 is valid with a positive start).');
    assert.equal(recovery(mixedPage), undefined);
    const singleNegLines = Slicer.lines(HEAD, { marks: [-30] });
    assert.equal(singleNegLines.status, 416);
    assert.equal(singleNegLines.problem?.detail, 'Negative single position "-30" is invalid; use "-30,-1" or "-30,-30".');
    assert.equal(recovery(singleNegLines), undefined);
    const singleNegPage = Slicer.page(["a", "b", "c", "d"], { marks: [-2] });
    assert.equal(singleNegPage.status, 416);
    assert.equal(singleNegPage.problem?.detail, 'Negative single position "-2" is invalid; use "-2,-1" or "-2,-2".');
    assert.equal(recovery(singleNegPage), undefined);
});
