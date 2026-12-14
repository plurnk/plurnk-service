import test from "node:test";
import assert from "node:assert/strict";
import SessionPressureReadout from "./SessionPressureReadout.ts";

test("{§child-orientation}: uncapped and below-threshold session limits project nothing", () => {
    assert.deepEqual(
        SessionPressureReadout.project({
            pressure: 0.8,
            turns: { used: 1, max: -1 },
            execution: { elapsedMs: 47_999, budgetMs: 60_000 },
            activeSessions: { used: 1, max: -1 },
        }),
        {},
    );
    assert.deepEqual(
        SessionPressureReadout.project({
            pressure: 0.8,
            turns: { used: 7, max: 10 },
            execution: { elapsedMs: 1_199, budgetMs: 1_500 },
            activeSessions: { used: 3, max: 5 },
        }),
        {},
    );
});

test("{§child-orientation}: discrete turns and activeSessions counters emit at pressure fraction or 1 remaining across cap sizes", () => {
    const cases: ReadonlyArray<{
        readonly used: number;
        readonly max: number;
        readonly expected: { readonly used: number; readonly max: number } | undefined;
    }> = [
        { used: 1, max: 1, expected: { used: 1, max: 1 } },
        { used: 1, max: 2, expected: { used: 1, max: 2 } },
        { used: 2, max: 2, expected: { used: 2, max: 2 } },
        { used: 1, max: 3, expected: undefined },
        { used: 2, max: 3, expected: { used: 2, max: 3 } },
        { used: 2, max: 4, expected: undefined },
        { used: 3, max: 4, expected: { used: 3, max: 4 } },
        { used: 3, max: 5, expected: undefined },
        { used: 4, max: 5, expected: { used: 4, max: 5 } },
        { used: 7, max: 10, expected: undefined },
        { used: 8, max: 10, expected: { used: 8, max: 10 } },
        { used: 10, max: 10, expected: { used: 10, max: 10 } },
    ];

    for (const c of cases) {
        const turnProjected = SessionPressureReadout.project({
            pressure: 0.8,
            turns: { used: c.used, max: c.max },
        });
        assert.deepEqual(turnProjected.turns, c.expected, `turns ${c.used}/${c.max}`);

        const sessionProjected = SessionPressureReadout.project({
            pressure: 0.8,
            activeSessions: { used: c.used, max: c.max },
        });
        assert.deepEqual(sessionProjected.activeSessions, c.expected, `activeSessions ${c.used}/${c.max}`);
    }
});

test("{§child-orientation}: activeSeconds floors sub-second elapsed time once pressure threshold is crossed", () => {
    assert.deepEqual(
        SessionPressureReadout.project({
            pressure: 0.8,
            execution: { elapsedMs: 48_000, budgetMs: 60_000 },
        }),
        { activeSeconds: { used: 48, max: 60 } },
    );
    assert.deepEqual(
        SessionPressureReadout.project({
            pressure: 0.8,
            execution: { elapsedMs: 48_950, budgetMs: 60_000 },
        }),
        { activeSeconds: { used: 48, max: 60 } },
    );
    assert.deepEqual(
        SessionPressureReadout.project({
            pressure: 0.8,
            execution: { elapsedMs: 850, budgetMs: 1_000 },
        }),
        { activeSeconds: { used: 0, max: 1 } },
    );
});
