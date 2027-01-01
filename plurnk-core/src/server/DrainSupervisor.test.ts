import assert from "node:assert/strict";
import test from "node:test";
import type { Db } from "../sql/Db.ts";
import type { WakeSessionPayload } from "../schemes/ChannelWrite.ts";
import Results, { OperationFailureError } from "../sql/results.ts";
import DrainSupervisor, { type DrainEngine } from "./DrainSupervisor.ts";

const payload: WakeSessionPayload = {
    workspaceId: 1,
    sessionId: 2,
    entryId: 3,
    target: "sh:///1/1/1/sh",
    subscriptionId: 4,
    result: { status: 200 },
    scheme: "sh",
    summary: "sh:///1/1/1/sh completed",
};

const defaultEngine: DrainEngine = {
    injectIntoLoop: async () => null,
    loopUsage: async () => ({} as never),
    loopAttributions: async () => [],
    discardLoopNotices: () => {},
    cancelSubscription: async () => false,
    subscriptionConcluded: async () => {},
    reapLoopStreams: async () => [],
};

const supervisor = (
    readSystemPrompt: () => Promise<string>,
    emit: (workspaceId: number, method: string, params: unknown) => void = () => {},
    overrides: Partial<Omit<ConstructorParameters<typeof DrainSupervisor>[0], "engine">> & {
        engine?: Partial<DrainEngine>;
        injectPrompt?: DrainEngine["injectIntoLoop"];
    } = {},
): DrainSupervisor => {
    const { engine, injectPrompt, db, ...rest } = overrides;
    return new DrainSupervisor({
        db: {
            drain_find_slept_loop: { get: async () => undefined },
            drain_ready_loop: { get: async () => undefined },
            drain_loop_trace_metadata: { get: async () => undefined },
            drain_loop_unpublished_evidences: { all: async () => [] },
            loop_termination_wake_recipients: { all: async () => [] },
            session_parent_id: { get: async () => undefined },
            ...(db as Record<string, unknown> | undefined),
        } as unknown as Db,
        engine: {
            ...defaultEngine,
            ...engine,
            ...(injectPrompt === undefined ? {} : { injectIntoLoop: injectPrompt }),
        },
        lifecycle: {} as never,
        runLoop: async () => { throw new Error("unused runLoop"); },
        hasActiveStreams: () => false,
        readSystemPrompt,
        emitLogEntry: async () => {},
        emit,
        ...rest,
    });
};

test("{§session-wait-timing} a new supervisor restores the durable deadline without extending or duplicating it", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 10_000 });
    const events: unknown[] = [];
    let parked = true;
    let starts = 0;
    const lifecycle = {
        parked: async () => parked ? [{ id: 7, wait_revision: 2, wait_poll_at: 11_000 }] : [],
        wake: async (id: number, { revision, dueAt }: { revision: number; dueAt: number }) => {
            assert.equal(id, 7);
            if (!parked || revision !== 2 || dueAt < 11_000) return false;
            parked = false;
            return true;
        },
        observation: async (id: number) => {
            assert.equal(id, 7);
            return { loopSeq: 3, prompt: "hello", claimedAt: 9_000, terminatedAt: null, packetCount: 4 };
        },
    };
    const create = () => {
        const drains = supervisor(async () => "system", (_workspaceId, _method, params) => events.push(params), { lifecycle: lifecycle as never });
        t.mock.method(drains, "ensureDrain", async () => { starts++; return null; });
        drains.start();
        return drains;
    };
    const first = create();
    await first.scheduleWakes(1, 2, "system");
    t.mock.timers.tick(500);
    first.beginStop("daemon_stopping");
    await first.idle();
    const resumed = create();
    t.after(() => resumed.beginStop("daemon_stopping"));
    await resumed.scheduleWakes(1, 2, "system");
    await resumed.scheduleWakes(1, 2, "system");
    t.mock.timers.tick(499);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(starts, 0);
    t.mock.timers.tick(1);
    await new Promise<void>((resolve) => setImmediate(resolve));
    await resumed.idle();
    assert.equal(starts, 1, "one expiry queues one drain at the original deadline");
    assert.deepEqual(events, [{ sessionId: 2, loopId: 7, notice: {
        source: "engine:lifecycle", kind: "loop_status", level: "info", status: 100, loopSeq: 3, waitUntil: null, packetCount: 4, claimedAt: 9_000,
    } }], "the wake clears the public countdown before waiting for inference, beside the woken loop's own number and observation");
    t.mock.timers.tick(10_000);
    await resumed.idle();
    assert.equal(starts, 1);
});

test("{§module-shutdown-order}: supervisor idle owns an accepted conclusion wake", async () => {
    const prompt = Promise.withResolvers<string>();
    const events: Array<{ method: string; params: unknown }> = [];
    const drains = supervisor(
        () => prompt.promise,
        (_workspaceId, method, params) => { events.push({ method, params }); },
    );
    drains.start();
    drains.notifyWakeSession(payload);

    let settled = false;
    const idle = drains.idle().then(() => { settled = true; });
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(settled, false, "idle cannot outrun an accepted wake task");

    prompt.resolve("system prompt");
    await idle;
    assert.deepEqual(events, [{
        method: "xyz.plurnk.stream.concluded",
        params: {
            entryId: 3,
            target: "sh:///1/1/1/sh",
            subscriptionId: 4,
            result: { status: 200 },
            scheme: "sh",
            summary: "sh:///1/1/1/sh completed",
            sessionId: 2,
            wakeAction: "no-loop",
        },
    }]);
});

test("{§module-shutdown-order}: supervisor idle preserves a wake failure", async (t) => {
    const cause = new Error("wake fixture failed");
    const diagnostics: unknown[][] = [];
    t.mock.method(console, "error", (...args: unknown[]) => { diagnostics.push(args); });
    const drains = supervisor(async () => { throw cause; });
    drains.start();
    drains.notifyWakeSession(payload);

    await assert.rejects(
        drains.idle(),
        (error: unknown) => error instanceof AggregateError
            && error.errors.length === 1
            && error.errors[0] === cause,
    );
    assert.equal(diagnostics.length, 1, "the runtime diagnostic remains visible");
    assert.match(String(diagnostics[0]?.[0]), /wake-on-completion/);
    await drains.idle();
});

for (const sameSession of [true, false]) {
    test(`{§notifications}: a terminal ${sameSession ? "waits for its session's" : "does not wait for another session's"} pending stream announcement`, async () => {
        const prompt = Promise.withResolvers<string>();
        const events: string[] = [];
        const drains = supervisor(() => prompt.promise, (_workspaceId, method) => events.push(method), {
            db: {
                drain_find_slept_loop: { get: async () => undefined },
                drain_get_session_workspace: { get: async () => ({ workspace_id: 1 }) },
                find_open_subscriptions_for_session: { all: async () => [] },
                session_parent_id: { get: async () => undefined },
            } as unknown as Db,
            lifecycle: {
                cancelTree: async () => ({ sessionIds: [2], loops: [{
                    loopId: 7, sessionId: 2,
                    result: Results.failure("lifecycle:cancel", "scope-cancelled", 499, "The session scope was cancelled."),
                }] }),
                turnIds: async () => [],
                observation: async () => ({ loopSeq: 1, prompt: "hello", terminatedAt: 1 }),
            } as never,
        });
        drains.start();
        drains.notifyWakeSession({ ...payload, sessionId: sameSession ? 2 : 5 });
        const cancelled = drains.cancelSessionTree(2, "operator cancelled");
        try {
            await new Promise<void>((resolve) => setImmediate(resolve));
            assert.deepEqual(events, sameSession ? [] : ["xyz.plurnk.loop.terminated"],
                "durable closure does not prove delivery; another session's delivery does not hold this terminal");
        } finally {
            prompt.resolve("system");
            await cancelled;
            await drains.idle();
        }
        assert.deepEqual(events, sameSession
            ? ["xyz.plurnk.stream.concluded", "xyz.plurnk.loop.terminated"]
            : ["xyz.plurnk.loop.terminated", "xyz.plurnk.stream.concluded"]);
    });
}

const cancellationCases = [
    { name: "immediate", includeRoot: true, cancel: (drains: DrainSupervisor) => drains.cancel(2, "operator cancelled") },
    { name: "awaited", includeRoot: true, cancel: (drains: DrainSupervisor) => drains.cancelSessionTree(2, "operator cancelled") },
    { name: "descendant", includeRoot: false, cancel: (drains: DrainSupervisor) => drains.cancelDescendants(2, "operator cancelled") },
] as const;

for (const { name, includeRoot, cancel } of cancellationCases) {
    test(`{§module-shutdown-order}: supervisor idle joins ${name} cancellation`, async () => {
        const entered = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const calls: unknown[][] = [];
        const drains = supervisor(async () => "system", undefined, {
            db: { drain_get_session_workspace: { get: async () => ({ workspace_id: 1 }) } } as unknown as Db,
            lifecycle: {
                cancelTree: async (...args: unknown[]) => {
                    calls.push(args);
                    entered.resolve();
                    await release.promise;
                    return { sessionIds: [], loops: [] };
                },
            } as never,
        });
        drains.start();
        const cancellation = cancel(drains);
        await entered.promise;
        drains.beginStop("daemon_stopping");
        let settled = false;
        const idle = drains.idle().then(() => { settled = true; });
        try {
            await new Promise<void>((resolve) => setImmediate(resolve));
            assert.equal(settled, false, "accepted cancellation belongs to the shutdown barrier");
        } finally {
            release.resolve();
            await cancellation;
            await idle;
        }
        assert.deepEqual(calls, [[2, "operator cancelled", includeRoot]]);
    });

    test(`{§module-shutdown-order}: supervisor preserves ${name} cancellation failure`, async (t) => {
        const cause = new Error("cancellation fixture failed");
        const diagnostics: unknown[][] = [];
        t.mock.method(console, "error", (...args: unknown[]) => { diagnostics.push(args); });
        const drains = supervisor(async () => "system", undefined, {
            db: { drain_get_session_workspace: { get: async () => ({ workspace_id: 1 }) } } as unknown as Db,
            lifecycle: { cancelTree: async () => { throw cause; } } as never,
        });
        drains.start();
        const cancellation = cancel(drains);
        const caller = typeof cancellation === "boolean"
            ? Promise.resolve(assert.equal(cancellation, false))
            : assert.rejects(cancellation, (error: unknown) => error === cause);
        await caller;
        await assert.rejects(drains.idle(), (error: unknown) => error instanceof AggregateError
            && error.errors.length === 1
            && error.errors[0] === cause);
        assert.equal(diagnostics.length, 1, "each failure is reported once, including immediate acknowledgement");
        assert.equal(diagnostics[0]?.[1], cause, "the original failure remains inspectable");
        await drains.idle();
    });
}

test("{§session-causal-admission}: stopping during wait selection preserves the parked loop", async (t) => {
    const selecting = Promise.withResolvers<void>();
    const selected = Promise.withResolvers<Array<{ id: number; wait_revision: number }>>();
    let wakes = 0;
    let starts = 0;
    const drains = supervisor(async () => "system", undefined, {
        lifecycle: {
            parked: async () => { selecting.resolve(); return selected.promise; },
            wake: async () => { wakes++; return true; },
        } as never,
    });
    t.mock.method(drains, "ensureDrain", async () => { starts++; return null; });
    drains.start();
    const settlement = drains.settleCompletionWake(1, 2, "system");
    await selecting.promise;
    drains.beginStop("daemon_stopping");
    selected.resolve([{ id: 7, wait_revision: 1 }]);
    await settlement;
    assert.equal(wakes, 0, "a pre-stop selection must not enqueue parked work after stopping");
    assert.equal(starts, 0, "no provider drain can start from the stale selection");
});

const delivery = {
    workspaceId: 1, sessionId: 2, sourceLoopId: 10, prompt: "message",
    providerSpec: { alias: "mocktest", provider: "openai", model: "mocktest" },
    effort: "adaptive", systemPrompt: "system",
} as const;

test("{§session-causal-admission}: stopping during prompt delivery preserves admission without waking", async () => {
    const writing = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let wakes = 0;
    const drains = supervisor(async () => "system", undefined, {
        db: {
            drain_message_recipient: { get: async () => ({ id: 7 }) },
        } as unknown as Db,
        lifecycle: { wake: async () => { wakes++; return true; } } as never,
        injectPrompt: async (loopId) => {
            writing.resolve();
            await release.promise;
            return { loopId, turnSeq: 2, messageId: 1 };
        },
    });
    drains.start();
    const { sourceLoopId: _source, ...independent } = delivery;
    const admitted = drains.inject(independent);
    await writing.promise;
    drains.beginStop("daemon_stopping");
    release.resolve();
    assert.deepEqual(await admitted, { action: "injected_next_turn", loopId: 7, messageId: 1, turnSeq: 2 });
    assert.equal(wakes, 0, "accepted prompt content survives for restart without reopening its parked loop");
    await drains.idle();
});

test("{§module-shutdown-order}: stopping during ready-queue selection cannot start a new drain", async () => {
    const selecting = Promise.withResolvers<void>();
    const selected = Promise.withResolvers<{ id: number }>();
    let claims = 0;
    const drains = supervisor(async () => "system", undefined, {
        db: {
            drain_ready_loop: { get: async () => { selecting.resolve(); return selected.promise; } },
            drain_claim_next_loop: { get: async () => { claims++; return undefined; } },
        } as unknown as Db,
    });
    drains.start();
    const started = drains.ensureDrain({ workspaceId: 1, sessionId: 2, systemPrompt: "system" });
    await selecting.promise;
    drains.beginStop("daemon_stopping");
    selected.resolve({ id: 7 });
    assert.equal(await started, null, "a stale readiness result cannot create a fresh cancellation scope after stop");
    await drains.idle();
    assert.equal(claims, 0, "accepted queued work remains unclaimed for restart");
});

test("{§module-shutdown-order}: stopping during wait selection cannot install a timer", async (t) => {
    const selecting = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const drains = supervisor(async () => "system", undefined, {
        db: {} as unknown as Db,
        lifecycle: { parked: async () => {
            selecting.resolve();
            await release.promise;
            return [{ id: 7, wait_revision: 1, wait_poll_at: Date.now() + 60_000 }];
        } } as never,
    });
    drains.start();
    const scheduled = drains.scheduleWakes(1, 2, "system");
    await selecting.promise;
    drains.beginStop("daemon_stopping");
    const timers = t.mock.method(globalThis, "setTimeout");
    release.resolve();
    try {
        await scheduled;
        assert.equal(timers.mock.callCount(), 0, "the scheduler must not recreate timers after shutdown cleared them");
    } finally { drains.beginStop("fixture_cleanup"); }
});

test("{§session-wait-timing}: a recovery park without a deadline receives no observation timer", async (t) => {
    const drains = supervisor(async () => "system", undefined, {
        db: {} as unknown as Db,
        lifecycle: {
            parked: async () => [{
                id: 7, wait_revision: 1, wait_poll_at: null,
            }],
        } as never,
    });
    drains.start();
    const timers = t.mock.method(globalThis, "setTimeout");
    try {
        await drains.scheduleWakes(1, 2, "system");
        assert.equal(timers.mock.callCount(), 0, "observation timing cannot restart provider recovery or human review");
    } finally { drains.beginStop("fixture_cleanup"); }
});

test("{§session-causal-admission}: cancellation follows accepted delivery without blocking another workspace", async (t) => {
    const writing = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const order: string[] = [];
    const drains = supervisor(async () => "system", undefined, {
        db: {
            drain_message_source: { get: async ({ loop_id }: { loop_id: number }) => ({ workspace_id: loop_id === 10 ? 1 : 2, status: 102 }) },
            drain_message_recipient: { get: async ({ session_id }: { session_id: number }) => ({ id: session_id }) },
            drain_get_session_workspace: { get: async () => ({ workspace_id: 1 }) },
        } as unknown as Db,
        lifecycle: {
            wake: async () => false,
            cancelTree: async () => { order.push("cancel"); return { sessionIds: [], loops: [] }; },
        } as never,
        injectPrompt: async (loopId) => {
            if (loopId === 2) { writing.resolve(); await release.promise; }
            order.push(`deliver:${loopId}`);
            return { loopId, turnSeq: 2, messageId: 1 };
        },
    });
    t.mock.method(drains, "ensureDrain", async () => null);
    drains.start();
    const admitted = drains.inject(delivery);
    await writing.promise;
    const cancelled = drains.cancelSessionTree(1, "cancel source");
    try {
        const independent = await drains.inject({ ...delivery, workspaceId: 2, sessionId: 3, sourceLoopId: 11 });
        assert.equal(independent.action, "injected_next_turn");
        assert.deepEqual(order, ["deliver:3"], "cancellation cannot cross an unfinished admission; another workspace can proceed");
    } finally { release.resolve(); }
    await Promise.all([admitted, cancelled]);
    assert.deepEqual(order, ["deliver:3", "deliver:2", "cancel"]);
});

test("{§session-causal-admission}: cancellation wins before a queued causal delivery; independent arrivals remain legal", async (t) => {
    const cancelling = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let sourceStatus = 102;
    const messages: string[] = [];
    const drains = supervisor(async () => "system", undefined, {
        db: {
            drain_message_source: { get: async () => ({ workspace_id: 1, status: sourceStatus }) },
            drain_message_recipient: { get: async () => ({ id: 20 }) },
            drain_get_session_workspace: { get: async () => ({ workspace_id: 1 }) },
        } as unknown as Db,
        lifecycle: {
            wake: async () => false,
            cancelTree: async () => {
                cancelling.resolve();
                await release.promise;
                sourceStatus = 499;
                return { sessionIds: [], loops: [] };
            },
        } as never,
        injectPrompt: async (loopId, prompt) => { messages.push(prompt); return { loopId, turnSeq: 2, messageId: messages.length }; },
    });
    t.mock.method(drains, "ensureDrain", async () => null);
    drains.start();
    const cancelled = drains.cancelSessionTree(1, "cancel source");
    await cancelling.promise;
    const rejected = assert.rejects(drains.inject(delivery), (error: unknown) => error instanceof OperationFailureError
        && error.result.status === 409
        && error.result.problem?.type === "https://problems.plurnk.xyz/daemon/admission/source-not-running"
        && error.result.problem?.sourceStatus === 499);
    // All fake boundary calls resolve in-process; one event-loop turn drains their microtasks.
    await new Promise<void>((resolve) => setImmediate(resolve));
    release.resolve();
    await Promise.all([cancelled, rejected]);
    assert.deepEqual(messages, []);
    const { sourceLoopId: _source, ...independent } = delivery;
    const accepted = await drains.inject({ ...independent, prompt: "new independent message" });
    assert.equal(accepted.action, "injected_next_turn");
    assert.deepEqual(messages, ["new independent message"]);
});

test("{§packet-inject} every wake reads the card afresh and hands that reading to the settlement", async () => {
    let reads = 0;
    const handed: string[] = [];
    const drains = supervisor(async () => `card ${++reads}`, () => {}, {
        db: {
            drain_find_slept_loop: { get: async () => ({ id: 7 }) },
            message_reply_recipients: { all: async () => [{ session_id: 2 }] },
        } as unknown as Db,
    });
    const settle = async (_workspaceId: number, _sessionId: number, systemPrompt: string): Promise<void> => { handed.push(systemPrompt); };
    (drains as unknown as { settleCompletionWake: typeof settle }).settleCompletionWake = settle;
    await drains.operationSettled(1, 9);
    drains.notifyWakeSession(payload);
    await drains.idle();
    await drains.operationSettled(1, 10);
    await drains.idle();
    assert.equal(reads, 3, "three wakes, three readings; none is held");
    assert.deepEqual(handed, ["card 1", "card 2", "card 3"]);
});

test("{§session-loop-lifecycle} {§operation-results}: an uncaught loop failure includes its bounded cause in loop-threw detail", async (t) => {
    t.mock.method(console, "error", () => {});
    let claimed = false;
    let settledFailure: unknown = null;
    const drains = supervisor(async () => "system", () => {}, {
        db: {
            drain_ready_loop: { get: async () => (claimed ? undefined : { id: 7 }) },
            drain_claim_next_loop: {
                get: async () => {
                    if (claimed) return undefined;
                    claimed = true;
                    return { id: 7, max_turns: 4, prompt: "hello" };
                },
            },
            drain_find_slept_loop: { get: async () => undefined },
            session_parent_id: { get: async () => undefined },
        } as unknown as Db,
        lifecycle: {
            observation: async () => ({ loopSeq: 1, prompt: "hello", claimedAt: 1_000, terminatedAt: 2_000, packetCount: 0 }),
            finish: async (loopId: number, result: unknown) => {
                assert.equal(loopId, 7);
                settledFailure = result;
                return result;
            },
            cancelled: async () => false,
            turnIds: async () => [],
            parked: async () => [],
        } as never,
        runLoop: async () => {
            throw new TypeError("Cannot read properties of null (reading 'length')");
        },
    });
    drains.start();
    const handle = await drains.ensureDrain({ workspaceId: 1, sessionId: 2, systemPrompt: "system" });
    assert.notEqual(handle, null);
    await assert.rejects(handle!.firstLoopPromise, /Cannot read properties of null/);
    await assert.rejects(handle!.drainPromise, /Cannot read properties of null/);
    await drains.idle();
    assert.deepEqual(settledFailure, {
        status: 500,
        problem: {
            type: "https://problems.plurnk.xyz/daemon/drain/loop-threw",
            title: "Loop threw",
            status: 500,
            detail: "The loop failed outside its operation result contract: Cannot read properties of null (reading 'length')",
            stage: "loop",
            retryable: false,
        },
    });
});

test("{§session-causal-admission}: loop termination wakes only the direct parent and callers linked to that exact loop", async () => {
    let claimed = false;
    const wokeSessions: number[] = [];
    const queriedRecipients: Array<{ session_id: number; loop_id: number }> = [];
    const drains = supervisor(async () => "system", () => {}, {
        db: {
            drain_ready_loop: { get: async ({ session_id }: { session_id: number }) => (session_id === 2 && !claimed ? { id: 17 } : undefined) },
            drain_claim_next_loop: {
                get: async ({ session_id }: { session_id: number }) => {
                    if (session_id !== 2 || claimed) return undefined;
                    claimed = true;
                    return { id: 17, max_turns: 4, prompt: "hello" };
                },
            },
            drain_find_slept_loop: { get: async () => undefined },
            session_parent_id: { get: async ({ session_id }: { session_id: number }) => (session_id === 2 ? { parent_session_id: 10 } : { parent_session_id: null }) },
            loop_termination_wake_recipients: {
                all: async (args: { session_id: number; loop_id: number }) => {
                    queriedRecipients.push(args);
                    return [{ session_id: 10 }, { session_id: 25 }];
                },
            },
        } as unknown as Db,
        lifecycle: {
            observation: async () => ({ loopSeq: 3, prompt: "hello", claimedAt: 1_000, terminatedAt: 2_000, packetCount: 1 }),
            cancelled: async () => false,
            turnIds: async () => [1],
            parked: async (sessionId: number) => {
                wokeSessions.push(sessionId);
                return [];
            },
        } as never,
        runLoop: async () => ({
            result: { status: 200 },
            hitMaxTurns: false,
        }),
    });
    drains.start();
    const handle = await drains.ensureDrain({ workspaceId: 1, sessionId: 2, systemPrompt: "system" });
    assert.notEqual(handle, null);
    await handle!.drainPromise;
    await drains.idle();
    assert.deepEqual(queriedRecipients, [{ session_id: 2, loop_id: 17 }]);
    assert.deepEqual(
        wokeSessions.filter((id) => id !== 2).toSorted((a, b) => a - b),
        [10, 25],
        "deduplicated wake targets include only parent 10 and linked caller 25",
    );
});
