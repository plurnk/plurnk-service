import test from "node:test";
import assert from "node:assert/strict";
import SessionPressureReadout from "./SessionPressureReadout.ts";

test("{§child-orientation}: uncapped and below-threshold turn limits project nothing", () => {
    assert.deepEqual(
        SessionPressureReadout.project({
            pressure: 0.8,
            turns: null,
        }),
        {},
    );
    assert.deepEqual(
        SessionPressureReadout.project({
            pressure: 0.8,
            turns: { used: 1, max: -1 },
        }),
        {},
    );
    assert.deepEqual(
        SessionPressureReadout.project({
            pressure: 0.8,
            turns: { used: 7, max: 10 },
        }),
        {},
    );
});

test("{§child-orientation}: discrete turns counter emits used, max, and remaining at pressure fraction or 1 remaining across cap sizes", () => {
    const cases: ReadonlyArray<{
        readonly used: number;
        readonly max: number;
        readonly expected: { readonly used: number; readonly max: number; readonly remaining: number } | undefined;
    }> = [
        { used: 1, max: 1, expected: { used: 1, max: 1, remaining: 0 } },
        { used: 1, max: 2, expected: { used: 1, max: 2, remaining: 1 } },
        { used: 2, max: 2, expected: { used: 2, max: 2, remaining: 0 } },
        { used: 1, max: 3, expected: undefined },
        { used: 2, max: 3, expected: { used: 2, max: 3, remaining: 1 } },
        { used: 2, max: 4, expected: undefined },
        { used: 3, max: 4, expected: { used: 3, max: 4, remaining: 1 } },
        { used: 3, max: 5, expected: undefined },
        { used: 4, max: 5, expected: { used: 4, max: 5, remaining: 1 } },
        { used: 7, max: 10, expected: undefined },
        { used: 8, max: 10, expected: { used: 8, max: 10, remaining: 2 } },
        { used: 10, max: 10, expected: { used: 10, max: 10, remaining: 0 } },
    ];

    for (const c of cases) {
        const projected = SessionPressureReadout.project({
            pressure: 0.8,
            turns: { used: c.used, max: c.max },
        });
        assert.deepEqual(projected.turns, c.expected, `turns ${c.used}/${c.max}`);
        assert.deepEqual(Object.keys(projected), c.expected === undefined ? [] : ["turns"]);
    }
});
