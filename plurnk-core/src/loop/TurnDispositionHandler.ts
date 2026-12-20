import type { Db } from "../sql/Db.ts";
import type { WriterTier } from "../schemes/scheme-types.ts";
import type LoopLifecycle from "../session/LoopLifecycle.ts";
import TerminalResult from "../session/TerminalResult.ts";
import Results from "../sql/results.ts";
import type { DispatchResult } from "./Dispatcher.ts";
import type { DispositionStatement } from "@plurnk/plurnk-contracts";
import { Knob } from "@plurnk/plurnk-meta";

export interface PacketBoundaries {
    operations: Array<{ op: string; tx: string | null; stream?: string | null }>;
    streamTerminations: Array<{ closeStatus: number; uri?: string }>;
    childTerminations: boolean;
    childTerminationCount: number;
}

export interface CompletionEvidence {
    pending: Array<"streams" | "sessions" | "messages" | "receipts" | "failed-stream-results" | "session-results">;
    receipts: string[];
    unreadReceipts: number;
}

export interface WaitDeadlockEvidence {
    readonly cycle: readonly string[];
    readonly openMessage?: string;
}

export type TurnDispositionSettlement = DispatchResult & { readonly directive?: string };

type TurnContext = { sessionId: number; loopId: number; turnId: number; origin: WriterTier };

export default class TurnDispositionHandler {
    static configuredWaitSeconds(): number {
        return Knob.integer("PLURNK_SERVICE_WAIT_SEC", 1);
    }

    readonly #db: Db;
    readonly #lifecycle: LoopLifecycle;
    readonly #unobservedFailureCount: (turnId: number) => Promise<number>;
    readonly #pendingSet: (sessionId: number, turnId: number, loopId: number) => Promise<CompletionEvidence>;
    readonly #hasLiveWork: (loopId: number) => Promise<boolean>;
    readonly #hasPendingCompletions: (sessionId: number) => Promise<boolean>;
    readonly #detectWaitDeadlock: ((sessionId: number, loopId: number, turnId: number) => Promise<WaitDeadlockEvidence | null>) | undefined;

    constructor({ db, lifecycle, unobservedFailureCount, pendingSet, hasLiveWork, hasPendingCompletions, detectWaitDeadlock }: {
        db: Db;
        lifecycle: LoopLifecycle;
        unobservedFailureCount: (turnId: number) => Promise<number>;
        pendingSet: (sessionId: number, turnId: number, loopId: number) => Promise<CompletionEvidence>;
        hasLiveWork: (loopId: number) => Promise<boolean>;
        hasPendingCompletions: (sessionId: number) => Promise<boolean>;
        detectWaitDeadlock?: (sessionId: number, loopId: number, turnId: number) => Promise<WaitDeadlockEvidence | null>;
    }) {
        this.#db = db;
        this.#lifecycle = lifecycle;
        this.#unobservedFailureCount = unobservedFailureCount;
        this.#pendingSet = pendingSet;
        this.#hasLiveWork = hasLiveWork;
        this.#hasPendingCompletions = hasPendingCompletions;
        this.#detectWaitDeadlock = detectWaitDeadlock;
    }

    async handle(ctx: TurnContext, statement: DispositionStatement): Promise<DispatchResult> {
        // {§loop-completion}: record intent now; settle the complete program before parking.
        const liveWork = await this.#hasLiveWork(ctx.loopId);
        const explicitSeconds = statement.seconds !== null;
        const seconds = statement.seconds ?? TurnDispositionHandler.configuredWaitSeconds();
        if (liveWork && seconds === 0) return { status: 102, attrs: { waiting: 0 } };
        if (!liveWork && await this.#hasPendingCompletions(ctx.sessionId)) {
            // {§session-wait-timing}: closed streams or concluded children/replies waiting to materialize
            // at the next turn boundary continue immediately rather than reporting an idle wait (#1584).
            return { status: 102, detail: "Pending results are ready. Continuing." };
        }
        if (seconds > 0 && ctx.origin === "model" && this.#detectWaitDeadlock !== undefined) {
            const deadlock = await this.#detectWaitDeadlock(ctx.sessionId, ctx.loopId, ctx.turnId);
            if (deadlock !== null) {
                const recovery = deadlock.openMessage === undefined
                    ? undefined
                    : `mcp({ server: "plurnk", tool: "done", aside: "...", arguments: { target: "${deadlock.openMessage}", text: "..." } })`;
                return Results.failure(
                    "engine:dispatcher",
                    "deadlock-detected",
                    409,
                    `wait would close an obligation cycle with no active work (${deadlock.cycle.join(" -> ")}); every session in the cycle is parked waiting on another.`,
                    {},
                    {
                        cycle: deadlock.cycle,
                        ...(recovery === undefined ? {} : { recovery }),
                        retryable: false,
                    },
                );
            }
        }
        if (liveWork) return { status: 202, attrs: { waiting: seconds } };
        if (explicitSeconds && seconds > 0) {
            const unresolved = ((await this.#db.message_unanswered_count.get<{ count: number }>({ loop_id: ctx.loopId }))?.count ?? 0) > 0;
            if (unresolved && await this.#unobservedFailureCount(ctx.turnId) === 0) {
                const [{ pending }, hasReply] = await Promise.all([
                    this.#pendingSet(ctx.sessionId, ctx.turnId, ctx.loopId),
                    this.#db.message_turn_has_reply.get<{ ok: 1 }>({ turn_id: ctx.turnId }),
                ]);
                if (pending.length === 0 && hasReply === undefined) {
                    return { status: 202, attrs: { waiting: seconds } };
                }
            }
        }
        return { status: 102, detail: "Nothing is in flight. Continuing." };
    }

    async settle(
        ctx: TurnContext,
        waits: readonly DispositionStatement[],
        completionAllowed: boolean,
        flushPassive?: () => Promise<void>,
    ): Promise<TurnDispositionSettlement> {
        const status = await this.#lifecycle.status(ctx.loopId);
        if (![100, 102, 202].includes(status)) return { status };
        const decision = await this.#assess(ctx, waits, completionAllowed);
        if (decision.status === 202) {
            const configured = TurnDispositionHandler.configuredWaitSeconds();
            const seconds = waits.length === 0 ? configured
                : Math.min(...waits.map((statement) => statement.seconds ?? configured));
            if (seconds === 0) return { status: 102 };
            await flushPassive?.();
            const explicitSeconds = waits.some((statement) => statement.seconds != null);
            const questionOnly = !explicitSeconds
                && (await this.#db.lifecycle_loop_question_only_hold.get<{ only_question: number }>({ loop_id: ctx.loopId }))?.only_question === 1;
            const pollAt = questionOnly ? undefined : Math.ceil(Date.now() + seconds * 1000);
            return { status: await this.#lifecycle.park(ctx.loopId, { wakenBy: "obligations", pollAt }) ? 202 : await this.#lifecycle.status(ctx.loopId) };
        }
        if (decision.status !== 200 || ctx.origin !== "model") return decision;
        await flushPassive?.();
        const outcome = await this.#db.message_completion_outcome.get<{ status: 200 | 499 }>({ loop_id: ctx.loopId });
        const result = outcome!.status === 200 ? TerminalResult.success(null)
            : Results.failure("engine:messages", "cancelled", 499, "All messages were cancelled.", {}, { retryable: false });
        // {§message-arrival}: recheck arrivals atomically with conclusion.
        const finished = await this.#lifecycle.finish(ctx.loopId, result, { requireObserved: true });
        return { status: finished === null ? await this.#lifecycle.status(ctx.loopId) : result.status };
    }

    async #assess(ctx: TurnContext, waits: readonly DispositionStatement[], completionAllowed: boolean): Promise<TurnDispositionSettlement> {
        const wait = waits.length > 0;
        const timedWait = waits.some((statement) => statement.seconds != null && statement.seconds > 0);
        const { sessionId, loopId, turnId, origin } = ctx;
        const status = await this.#lifecycle.status(loopId);
        if (![100, 102, 202].includes(status)) return { status: 102, detail: "This loop is already concluded." };
        // Administrative programs do not conclude the session's model loop (including turn0).
        if (origin !== "model") return { status: 200 };
        const arrival = await this.#db.drain_has_unpublished_waking_messages.get({ loop_id: loopId });
        if (arrival !== undefined) return { status: 102 };
        const recovery = await this.#unobservedFailureCount(turnId) > 0;
        if ((recovery || !completionAllowed) && !wait) return { status: 102 };
        const { pending, unreadReceipts } = await this.#pendingSet(sessionId, turnId, loopId);
        // {§loop-completion} — supervised children and streams always join on exit; outbound sent messages
        // hold an authored WAIT (and keep unresolved turns open) while unawaited terminal exit relinquishes them.
        const held = (kind: string): boolean => kind === "streams" || kind === "sessions" || kind === "messages";
        const supervised = (kind: string): boolean => kind === "streams" || kind === "sessions";
        const live = pending.some(held);
        if (live && wait) {
            // The obligation itself is the waker: a concluding stream or child, or a completed message, requeues this loop.
            return { status: 202 };
        }
        if (recovery || !completionAllowed) return { status: 102 };
        const unresolved = await this.#db.message_unanswered_count.get<{ count: number }>({ loop_id: loopId });
        if (unresolved!.count > 0) {
            if (!wait || pending.some((kind) => !held(kind))) return { status: 102 };
            const completed = await this.#db.message_complete_turn_on_wait.run({ loop_id: loopId, turn_id: turnId });
            if (completed.changes === 0) return timedWait ? { status: 202 } : { status: 102 };
        }
        if (pending.some((kind) => !held(kind))) {
            const count = Math.max(1, unreadReceipts);
            return {
                status: 102,
                detail: `All Open Work resolved; ${count} unread log ${count === 1 ? "receipt" : "receipts"} delivered above.`,
                directive: "Respond with no tool calls (or only a note) to conclude.",
            };
        }
        if (pending.some(supervised)) return { status: 202 };
        return { status: 200 };
    }
}
