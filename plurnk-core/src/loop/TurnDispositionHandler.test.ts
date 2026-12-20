import test from "node:test";
import assert from "node:assert/strict";
import { ConfigurationError } from "@plurnk/plurnk-meta";
import type { Db } from "../sql/Db.ts";
import type LoopLifecycle from "../session/LoopLifecycle.ts";
import TurnDispositionHandler from "./TurnDispositionHandler.ts";

test("{§session-wait-timing} the maximum park has one positive configured duration", (t) => {
    const previous = process.env.PLURNK_SERVICE_WAIT_SEC;
    t.after(() => {
        if (previous === undefined) delete process.env.PLURNK_SERVICE_WAIT_SEC;
        else process.env.PLURNK_SERVICE_WAIT_SEC = previous;
    });
    for (const seconds of [1, 300, 600]) {
        process.env.PLURNK_SERVICE_WAIT_SEC = String(seconds);
        assert.equal(TurnDispositionHandler.configuredWaitSeconds(), seconds);
    }
    for (const invalid of ["0", "-1", "0.5", "later", ""]) {
        process.env.PLURNK_SERVICE_WAIT_SEC = invalid;
        assert.throws(() => TurnDispositionHandler.configuredWaitSeconds(), ConfigurationError);
    }
});

test("{§session-wait-timing} {§loop-completion} WAIT distinguishes live work, pending completions, and truly idle turns (#1584)", async () => {
    const stmt = (seconds: number | null = null) => ({
        op: "wait" as const,
        aside: null,
        target: null,
        lineMarker: null,
        body: null,
        seconds,
        position: { line: 1, column: 1 },
    });
    const ctx = { sessionId: 1, loopId: 2, turnId: 3, origin: "model" as const };
    const make = (
        hasLiveWork: boolean,
        hasPendingCompletions: boolean,
        { unanswered = 1, failures = 0, hasReply = false, pending = [] as Array<"receipts"> } = {},
    ) => new TurnDispositionHandler({
        db: {
            message_unanswered_count: { get: async () => ({ count: unanswered }) },
            message_turn_has_reply: { get: async () => (hasReply ? { ok: 1 } : undefined) },
        } as unknown as Db,
        lifecycle: {} as LoopLifecycle,
        unobservedFailureCount: async () => failures,
        pendingSet: async () => ({ pending, receipts: [], unreadReceipts: pending.length }),
        hasLiveWork: async () => hasLiveWork,
        hasPendingCompletions: async () => hasPendingCompletions,
    });

    assert.deepEqual(
        await make(true, false).handle(ctx, stmt(30)),
        { status: 202, attrs: { waiting: 30 } },
        "live work with positive wait duration requests parking",
    );
    assert.deepEqual(
        await make(true, false).handle(ctx, stmt(0)),
        { status: 102, attrs: { waiting: 0 } },
        "live work with seconds=0 explicitly declines parking",
    );
    assert.deepEqual(
        await make(false, false).handle(ctx, stmt(30)),
        { status: 202, attrs: { waiting: 30 } },
        "explicit positive seconds with unresolved messages, observed results, no reply send, and no failure requests timed parking (#1766)",
    );
    assert.deepEqual(
        await make(false, false, { unanswered: 0 }).handle(ctx, stmt(30)),
        { status: 102, detail: "Nothing is in flight. Continuing." },
        "explicit positive seconds after all messages are resolved does not park",
    );
    assert.deepEqual(
        await make(false, false, { failures: 1 }).handle(ctx, stmt(30)),
        { status: 102, detail: "Nothing is in flight. Continuing." },
        "explicit positive seconds alongside an unobserved turn failure does not park",
    );
    assert.deepEqual(
        await make(false, false, { hasReply: true }).handle(ctx, stmt(30)),
        { status: 102, detail: "Nothing is in flight. Continuing." },
        "explicit positive seconds alongside a same-turn reply send lets message completion conclude rather than park",
    );
    assert.deepEqual(
        await make(false, false, { pending: ["receipts"] }).handle(ctx, stmt(30)),
        { status: 102, detail: "Nothing is in flight. Continuing." },
        "explicit positive seconds alongside unobserved same-turn receipts delivers receipts before parking",
    );
    assert.deepEqual(
        await make(false, true).handle(ctx, stmt(null)),
        { status: 102, detail: "Pending results are ready. Continuing." },
        "completed work with undelivered results never claims nothing is in flight",
    );
    assert.deepEqual(
        await make(false, false).handle(ctx, stmt(null)),
        { status: 102, detail: "Nothing is in flight. Continuing." },
        "truly idle untimed wait reports nothing in flight",
    );
    assert.deepEqual(
        await make(false, false).handle(ctx, stmt(0)),
        { status: 102, detail: "Nothing is in flight. Continuing." },
        "idle seconds=0 wait reports nothing in flight",
    );

    const deadlocked = (openMessage?: string, hasLiveWork = true, hasPendingCompletions = false) => new TurnDispositionHandler({
        db: {} as Db,
        lifecycle: {} as LoopLifecycle,
        unobservedFailureCount: async () => 0,
        pendingSet: async () => ({ pending: [], receipts: [], unreadReceipts: 0 }),
        hasLiveWork: async () => hasLiveWork,
        hasPendingCompletions: async () => hasPendingCompletions,
        detectWaitDeadlock: async () => ({
            cycle: ["session://main", "session://audit-base", "session://audit-branch", "session://main"],
            openMessage,
        }),
    });

    const withOpen = await deadlocked("message://main/01").handle(ctx, stmt(null));
    assert.equal(withOpen.status, 409);
    assert.equal(withOpen.problem?.type, "https://problems.plurnk.xyz/engine/dispatcher/deadlock-detected");
    assert.equal(withOpen.problem?.retryable, false);
    assert.match(withOpen.problem?.detail ?? "", /session:\/\/main -> session:\/\/audit-base -> session:\/\/audit-branch -> session:\/\/main/u);
    assert.equal(
        withOpen.problem?.recovery,
        'mcp({ server: "plurnk", tool: "done", aside: "...", arguments: { target: "message://main/01", text: "..." } })',
    );

    const idleChildDeadlock = await deadlocked("message://pong/00", false, false).handle(ctx, stmt(30));
    assert.equal(idleChildDeadlock.status, 409, "idle child/peer wait holding an open message from a 202 waiter refuses 409");
    assert.equal(
        idleChildDeadlock.problem?.recovery,
        'mcp({ server: "plurnk", tool: "done", aside: "...", arguments: { target: "message://pong/00", text: "..." } })',
    );

    assert.deepEqual(
        await deadlocked("message://pong/00", false, true).handle(ctx, stmt(30)),
        { status: 102, detail: "Pending results are ready. Continuing." },
        "pending completions take precedence over idle wait deadlock check",
    );
    assert.deepEqual(
        await deadlocked("message://pong/00", false, false).handle(ctx, stmt(0)),
        { status: 102, detail: "Nothing is in flight. Continuing." },
        "idle seconds=0 never parks and never triggers deadlock refusal",
    );

    const withoutOpen = await deadlocked(undefined).handle(ctx, stmt(30));
    assert.equal(withoutOpen.status, 409);
    assert.equal(withoutOpen.problem?.recovery, undefined);

    assert.deepEqual(
        await deadlocked("message://main/01").handle(ctx, stmt(0)),
        { status: 102, attrs: { waiting: 0 } },
        "seconds=0 never parks and therefore never triggers deadlock refusal",
    );
});
