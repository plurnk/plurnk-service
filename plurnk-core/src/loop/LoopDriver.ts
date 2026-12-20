// Driving one loop to its terminal: turn after turn under the workspace turn lock, strikes, and cancellation. Split out of Engine, which keeps the delegating entry point.
import type SchemeRegistry from "../schemes/SchemeRegistry.ts";
import type { Db } from "../sql/Db.ts";
import type LoopLifecycle from "../session/LoopLifecycle.ts";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import type { Notice } from "@plurnk/plurnk-contracts";
import Results, { type SchemeResult } from "../sql/results.ts";
import type NoticeChannel from "../packet/NoticeChannel.ts";
import type StrikeRail from "./StrikeRail.ts";
import { Knob } from "@plurnk/plurnk-meta";
import SessionOwners from "../session/SessionOwners.ts";
import { type ChatMessage } from "../packet/PacketBuilder.ts";
import type TurnRunner from "./TurnRunner.ts";
import { LOOP_TIMEOUT_REASON } from "./TurnRunner.ts";
import GracefulGateSuspendError from "../session/GracefulGateSuspendError.ts";
import { outputAllowance } from "./turn-signals.ts";
import { unconcludedEmission } from "../packet/unconcluded-emission.ts";
import { observed } from "../observe/spans.ts";
import type { InferenceLaneHandoff, InferenceLaneLease, InferenceLaneQueueState, Provider } from "@plurnk/plurnk-providers";
import type { WithWorkspaceTurn, WorkspaceTurnStarting } from "./Engine.ts";

// {§operator-config-precedence} — the rails' values live on the panel.
// {§operator-config-workspace-settings}
const readLoopTimeoutMs = (): number => Knob.integer("PLURNK_SERVICE_LOOP_TIMEOUT_MS", 1);

type TerminalReason = "max_turns" | "strike_threshold" | "token_budget" | "provider_capacity" | "loop_timeout" | "provider_unavailable";
type LoopResult = {
    turnIds: number[];
    result: SchemeResult;
    hitMaxTurns: boolean;
    reason: TerminalReason | "provider_unavailable" | "external" | null;
};

// How often a held turn looks again for its hold spawns; the hold itself is the panel's.
const HOLD_POLL_MS = 150;

// {§exec-lifetime} The exec scheme's hold probe: its own hook, read where a loop holds.
const holdsSpawns = (handler: object | undefined): handler is { hasActiveHoldSpawns(sessionId: number, holdSet: ReadonlySet<string>): boolean } =>
    handler !== undefined && "hasActiveHoldSpawns" in handler && typeof handler.hasActiveHoldSpawns === "function";

export default class LoopDriver {
    readonly #loopSignals: Map<number, AbortSignal>;
    readonly #db: Db;
    readonly #lifecycle: LoopLifecycle;
    readonly #schemes: SchemeRegistry;
    readonly #notices: NoticeChannel;
    readonly #strikes: StrikeRail;
    readonly #withWorkspaceTurn: WithWorkspaceTurn;
    readonly #workspaceTurnStarting: WorkspaceTurnStarting | undefined;
    readonly #workspaceNotices = new Map<number, readonly Notice[]>();
    readonly #runTurn: (args: Parameters<TurnRunner["runTurn"]>[0]) => ReturnType<TurnRunner["runTurn"]>;
    readonly #resolveSessionProviderIdentity: (sessionId: number) => Promise<{ sessionId: string }>;
    readonly #loopHandoffYields = new Map<number, () => void>();

    constructor({ loopSignals, db, lifecycle, schemes, notices, strikes, withWorkspaceTurn, workspaceTurnStarting, runTurn, resolveSessionProviderIdentity }: {
        loopSignals: Map<number, AbortSignal>;
        db: Db;
        lifecycle: LoopLifecycle;
        schemes: SchemeRegistry;
        notices: NoticeChannel;
        strikes: StrikeRail;
        withWorkspaceTurn: WithWorkspaceTurn;
        workspaceTurnStarting: WorkspaceTurnStarting | undefined;
        runTurn: (args: Parameters<TurnRunner["runTurn"]>[0]) => ReturnType<TurnRunner["runTurn"]>;
        resolveSessionProviderIdentity: (sessionId: number) => Promise<{ sessionId: string }>;
    }) {
        this.#loopSignals = loopSignals;
        this.#db = db;
        this.#lifecycle = lifecycle;
        this.#schemes = schemes;
        this.#notices = notices;
        this.#strikes = strikes;
        this.#withWorkspaceTurn = withWorkspaceTurn;
        this.#workspaceTurnStarting = workspaceTurnStarting;
        this.#runTurn = runTurn;
        this.#resolveSessionProviderIdentity = resolveSessionProviderIdentity;
    }

    // {§provider-inference-admission} Explicitly yield an inter-turn lane reservation in 0ms
    // when a loop enters an external wait (HITL proposal, client interaction, BARE, park, terminal).
    yieldLane(loopId: number): void {
        this.#loopHandoffYields.get(loopId)?.();
    }

    async runLoop({
        provider, fallbackProviders = [], childProvider = provider, resolveProviders, messages, workspaceId, sessionId, loopId,
        maxTurns = Knob.integer("PLURNK_SERVICE_MAX_TURNS", -1),
        maxStrikes = Knob.integer("PLURNK_SERVICE_MAX_STRIKES", 0),
        minCycles = Knob.integer("PLURNK_SERVICE_MIN_CYCLES", 1),
        maxCyclePeriod = Knob.integer("PLURNK_SERVICE_MAX_CYCLE_PERIOD", 1),
        signal, onDispatch, onSettled }: {
        provider: Provider;
        fallbackProviders?: readonly Provider[];
        childProvider?: Provider;
        resolveProviders?: () => Promise<{ provider: Provider; fallbackProviders?: readonly Provider[]; childProvider: Provider }>;
        messages: ChatMessage[];
        workspaceId: number; sessionId: number; loopId: number;
        maxTurns?: number;
        maxStrikes?: number;
        minCycles?: number;
        maxCyclePeriod?: number;
        signal?: AbortSignal;
        onDispatch?: (logEntryId: number) => void;
        onSettled?: (logEntryId: number) => void | Promise<void>;
    }): Promise<LoopResult> {
        // A 202 park suspends this durable loop and a later wake re-enters runLoop.
        // Its ceiling therefore counts every prior turn, not merely this process-local
        // execution segment.
        const turnIds = await this.#lifecycle.turnIds(loopId);
        let modelTurnCount = await this.#lifecycle.modelTurnCount(loopId);
        let invalidEmissionRecoveryEntryId: number | null = null;
        const loopAbort = new AbortController();
        // Native composition retains session cancellation for streams surviving a wait
        // without leaving one caller-signal listener per execution segment.
        const executionSignal = signal === undefined ? loopAbort.signal : AbortSignal.any([signal, loopAbort.signal]);
        this.#loopSignals.set(loopId, executionSignal);
        const timedOut = (): boolean => executionSignal.aborted && executionSignal.reason === LOOP_TIMEOUT_REASON;
        const ruleTerminal = async (failure: SchemeResult, reason: TerminalReason): Promise<LoopResult> => {
            // {§outside-text} — the ruling is the engine's and the status never softens, but
            // the last thing the model said is not the engine's to destroy. Cited, never embedded
            // ({§log-history-projection}): the reader READs it, and a long emission never rides into a
            // parent's packet. Attached here, so no terminal can be added that forgets.
            const unconcluded = await unconcludedEmission(this.#db, loopId);
            const ruled = unconcluded === null ? failure : Results.extend(failure, { unconcluded: unconcluded.resource });
            const finished = await this.#lifecycle.finish(loopId, ruled);
            const result = finished ?? await this.#lifecycle.result(loopId);
            if (result === null) throw new Error(`loop ${loopId} has no result after ${reason} settlement`);
            cleanup("forceful", reason);
            return { turnIds, result, hitMaxTurns: finished !== null && reason === "max_turns", reason: finished === null ? "external" : reason };
        };
        const ruleTimeout = (): Promise<LoopResult> => ruleTerminal(
            Results.failure(
                "engine:rails",
                "loop-timeout",
                504,
                `The loop exhausted its active execution allowance after ${modelTurnCount} model turns.`,
                {},
                {
                    turns: modelTurnCount,
                    stage: "loop",
                    retryable: false },
            ),
            "loop_timeout",
        );

        // A wait preserves asynchronous work for this same task's continuation.
        // Actual termination and exceptional exits reap the execution scope.
        const handoffState: { current: InferenceLaneHandoff | null } = { current: null };
        const yieldHandoff = (): void => {
            const handoff = handoffState.current;
            handoffState.current = null;
            handoff?.yield();
        };
        this.#loopHandoffYields.set(loopId, yieldHandoff);
        let providerSessionId: string | undefined;
        const emitLaneQueued = (state: InferenceLaneQueueState): void => {
            this.#lifecycle.pauseExecution(loopId);
            if (!executionSignal.aborted) {
                this.#notices.notify(workspaceId, sessionId, loopId, {
                    source: "engine:turn",
                    kind: "turn_queued",
                    level: "info",
                    message: `queued for model lane (${state.queuePosition}/${state.queueDepth})`,
                    queuePosition: state.queuePosition,
                    queueDepth: state.queueDepth,
                });
            }
        };
        let cleaned = false;
        const cleanup = (kind: "graceful" | "forceful", reason?: string): void => {
            yieldHandoff();
            if (cleaned) return;
            cleaned = true;
            if (kind === "forceful" && !loopAbort.signal.aborted) {
                loopAbort.abort(reason ?? "loop_forceful_termination");
            }
            this.#loopSignals.delete(loopId);
            this.#loopHandoffYields.delete(loopId);
            if (kind === "forceful") this.#notices.delete(loopId);
        };

        try {
            while (true) {
                const row = await this.#db.engine_loop_status.get<{ status: number; wait_revision: number }>({ loop_id: loopId });
                if (row === undefined) throw new Error(`Engine.runLoop: loop ${loopId} not found`);
                if (row.status === 100) {
                    // NOT a terminal — a wake re-queued this loop while its own live drain was
                    // between turns (a child concluded in the gap between our 202 write and this
                    // check, {§session-scheme}). The wake's intent is KEEP
                    // RUNNING: re-claim atomically and continue — the injected prompt is already
                    // this loop's next turn. Returning it as "external" broadcast a QUEUED loop
                    // as a terminal result with status 100 — the delegation-policy race.
                    await this.#db.engine_reclaim_queued_loop.run({ loop_id: loopId });
                    continue; // claimed (or a racer flipped it first — the re-read decides)
                }
                if (row.status !== 102) {
                    // Only 202 (Accepted) lets spawns outlive — it IS the async wake
                    // contract (E.4). Every other terminal, 200 included, reaps: "done"
                    // must not leak running execs. Trust the code's declared intent.
                    cleanup(row.status === 202 ? "graceful" : "forceful", `loop_terminal_${row.status}`);
                    if (row.status === 202) {
                        return { turnIds, result: { status: 202 }, hitMaxTurns: false, reason: "external" };
                    }
                    const result = await this.#lifecycle.result(loopId);
                    if (result === null) {
                        throw new Error(`terminal loop ${loopId} status ${row.status} has no operation result`);
                    }
                    return { turnIds, result, hitMaxTurns: false, reason: "external" };
                }

                // Durable disposition outranks a later process-local cancellation observation.
                // WAIT may commit 202 immediately before daemon shutdown aborts this drain; reading
                // the abort first launders that lawful park into 499 under load. Only a still-running
                // 102 loop can be cancelled or time out at this boundary.
                if (timedOut()) return await ruleTimeout();
                executionSignal.throwIfAborted();

                // {§operator-config-workspace-settings} — the ceiling is the session tree's budget of model
                // calls: this loop's turns, its descendants' turns and every BARE spend it.
                // The root loop's ceiling is this driver's own argument (the daemon passes the durable
                // row's value; a direct Engine caller passes its own); a descendant binds the root row's.
                const budget = await this.#lifecycle.treeBudget(loopId);
                const ceiling = budget.rootLoopId === loopId ? maxTurns : budget.maxTurns;
                if (ceiling >= 0 && budget.count >= ceiling) {
                    yieldHandoff();
                    const failure = Results.failure(
                        "engine:rails",
                        "max-turns",
                        429,
                        `The configured turn ceiling (${ceiling}) is exhausted: ${budget.count} model calls across the session tree.`,
                        {},
                        {
                            maximumTurns: ceiling,
                            treeModelCalls: budget.count,
                            stage: "loop",
                            retryable: false },
                    );
                    return await ruleTerminal(failure, "max_turns");
                }

                const execHandler = this.#schemes.get("exec");
                // {§exec-stream} — hold matching runtime/effect
                // streams until conclusion or the fail-open cap, then resume the
                // ordinary cycle without altering stream state.
                const holdSet = new Set(Knob.list("PLURNK_SERVICE_EXEC_HOLD"));
                const holdCapMs = Knob.integer("PLURNK_SERVICE_EXEC_HOLD_MS", 0);
                if (holdSet.size > 0 && holdCapMs > 0 && holdsSpawns(execHandler)) {
                    const holdStart = Date.now();
                    if (
                        execHandler.hasActiveHoldSpawns(sessionId, holdSet)
                        && await this.#db.drain_has_unpublished_messages.get({ loop_id: loopId }) === undefined
                    ) {
                        yieldHandoff();
                        if (!await this.#lifecycle.startExecution(loopId, readLoopTimeoutMs(), () => loopAbort.abort(LOOP_TIMEOUT_REASON))) continue;
                        while (
                            execHandler.hasActiveHoldSpawns(sessionId, holdSet)
                            && Date.now() - holdStart < holdCapMs
                            && await this.#db.drain_has_unpublished_messages.get({ loop_id: loopId }) === undefined
                        ) {
                            await delay(HOLD_POLL_MS, undefined, { signal: executionSignal });
                        }
                    }
                }

                // {§session-model-selection} {§provider-inference-admission} {§session-wait-timing}:
                // Resolve the loop's durable model policy and acquire its endpoint inference lane
                // BEFORE starting/resuming active execution timing, BEFORE acquiring WorkspaceGate,
                // and BEFORE workspace materialization & packet assembly so queued sessions never
                // burn PLURNK_SERVICE_LOOP_TIMEOUT_MS, never block workspace mutations, and assemble
                // fresh packets when their physical lane is granted.
                const activeProviders = resolveProviders === undefined
                    ? { provider, fallbackProviders, childProvider }
                    : await resolveProviders();
                if (handoffState.current !== null && handoffState.current.gate !== activeProviders.provider.laneGate) {
                    yieldHandoff();
                }
                let laneLease: InferenceLaneLease | undefined;
                if (activeProviders.provider.acquireLane !== undefined) {
                    providerSessionId ??= (await this.#resolveSessionProviderIdentity(sessionId)).sessionId;
                    laneLease = await activeProviders.provider.acquireLane({
                        sessionId: providerSessionId,
                        model: activeProviders.provider.model,
                        signal: executionSignal,
                        onQueueChange: emitLaneQueued,
                    });
                    if (handoffState.current !== null && handoffState.current.gate !== laneLease.gate) {
                        yieldHandoff();
                    } else {
                        handoffState.current = null;
                    }
                } else {
                    yieldHandoff();
                }

                let turn: Awaited<ReturnType<TurnRunner["runTurn"]>>;
                try {
                    if (!await this.#lifecycle.startExecution(loopId, readLoopTimeoutMs(), () => loopAbort.abort(LOOP_TIMEOUT_REASON))) {
                        if (laneLease?.active) laneLease.release();
                        continue;
                    }
                    if (timedOut()) {
                        if (laneLease?.active) laneLease.release();
                        return await ruleTimeout();
                    }
                    executionSignal.throwIfAborted();
                    turn = await this.#withWorkspaceTurn(workspaceId, sessionId, async () => {
                        executionSignal.throwIfAborted();
                        const notices = await this.#workspaceTurnStarting?.({ workspaceId, sessionId, loopId }) ?? [];
                        const priorNotices = this.#workspaceNotices.get(workspaceId) ?? [];
                        if (!isDeepStrictEqual(notices, priorNotices)) {
                            for (const notice of notices) {
                                if (!priorNotices.some((prior) => isDeepStrictEqual(prior, notice))) {
                                    this.#notices.push(workspaceId, sessionId, loopId, notice);
                                }
                            }
                            this.#workspaceNotices.set(workspaceId, notices);
                        }
                        return observed( // {§observability-boundary}
                            "loop.turn",
                            { sessionId, "loop.id": loopId },
                            async (span) => {
                                const t = await this.#runTurn({
                                    provider: activeProviders.provider,
                                    fallbackProviders: activeProviders.fallbackProviders,
                                    childProvider: activeProviders.childProvider,
                                    messages, workspaceId, sessionId, loopId, signal: executionSignal, onDispatch, onSettled,
                                    maxTurns,
                                    turnNumber: modelTurnCount + 1,
                                    invalidEmissionRecoveryEntryId,
                                    laneLease,
                                    onLaneHandoff: (handoff) => { handoffState.current = handoff; },
                                    onLaneYield: yieldHandoff,
                                    onLaneWait: emitLaneQueued,
                                    onLaneResumed: () => { this.#lifecycle.resumeExecution(loopId); },
                                });
                                span.setAttribute("turn.id", t.turnId);
                                span.setAttribute("turn.producer", t.producer);
                                span.setAttribute("turn.kind", t.kind);
                                return t;
                            },
                        );
                    }, executionSignal);
                } finally {
                    if (laneLease?.active) laneLease.release();
                }
                turnIds.push(...turn.createdTurnIds);

                if (turn.curationFailure !== undefined) return await ruleTerminal(turn.curationFailure, "token_budget");
                modelTurnCount++;

                // {§engine-rails} Contract Strikes: every emission exhaustion is one
                // frame-contract violation. If the rail permits continuation, the next
                // packet carries the rejected emission; the rail owns termination.
                if (turn.emissionExhausted) {
                    if (turn.rejectedModelEntryId === undefined) {
                        throw new Error("an invalid-emission recovery requires its rejected emissionAttempt identity");
                    }
                    invalidEmissionRecoveryEntryId = turn.rejectedModelEntryId;
                } else {
                    invalidEmissionRecoveryEntryId = null;
                }

                // {§provider-surface}: the provider rejected the changed request for capacity.
                if (turn.capacityHardStop) {
                    if (turn.capacityFailure === undefined) {
                        throw new Error("a provider-capacity stop requires its exact failure");
                    }
                    return await ruleTerminal(turn.capacityFailure, "provider_capacity");
                }
                if (turn.providerParked) {
                    // {§engine-rails} — the provider stayed unavailable past the recovery budget:
                    // the loop parks like a [202] wait, spawns outlive it, and the ordinary wake resumes it.
                    // {§session-ownership} Without an interactive owner, report the provider failure.
                    if (!await SessionOwners.interactive(this.#db, loopId)) {
                        if (turn.providerFailure === undefined) {
                            throw new Error("a provider-recovery stop requires its exact failure to conclude");
                        }
                        return await ruleTerminal(turn.providerFailure, "provider_unavailable");
                    }
                    if (!await this.#lifecycle.park(loopId, { wakenBy: null })) throw new Error(`loop ${loopId} could not park after provider recovery`);
                    cleanup("graceful", "provider_unavailable");
                    return { turnIds, result: { status: 202 }, hitMaxTurns: false, reason: "provider_unavailable" };
                }

                if (turn.status !== 102) yieldHandoff();

                // {§engine-rails} — per-turn strike accounting (cycle detection,
                // steer coupling, hard operation outcomes). StrikeRail owns the
                // bookkeeping; runLoop owns abandonment.
                const verdict = await this.#strikes.assess(loopId, {
                    waitRevision: row.wait_revision,
                    fingerprint: turn.fingerprint,
                    outcomes: turn.outcomes,
                    progressed: turn.progressed,
                    emptyTurn: turn.emptyTurn,
                    cut: turn.outputCut !== null,
                    minCycles, maxCyclePeriod, maxStrikes });
                // {§tokenomics}: accounting cannot replace a settled loop's outcome.
                if (await this.#lifecycle.result(loopId) !== null) continue;
                if (verdict.thresholdCrossed) {
                    // {§engine-rails} — the source on the crossing turn classifies
                    // the engine verdict: cycle-driven is 508; every other strike is 500.
                    const status = verdict.cycleDetected ? 508 : 500;
                    // {§engine-rails} — the terminal names the source that crossed. An emission
                    // that attempted nothing did not "fail": calling it a failed turn misreads a
                    // model that answered in plain prose as one whose operations broke.
                    const providerFailureDetail = turn.providerFailure?.problem?.detail?.trim().replace(/\.+$/u, "");
                    const because = {
                        output_allowance: `its last emission was truncated at ${outputAllowance({ grant: turn.outputCut?.grant ?? null })}`,
                        repetition: turn.emptyTurn
                            ? "its responses repeated without performing an operation"
                            : "its operations and results repeated",
                        operation: providerFailureDetail !== undefined && providerFailureDetail.length > 0
                            ? `consecutive turns failed: ${providerFailureDetail}`
                            : "consecutive turns failed",
                        no_operation: "consecutive turns performed no operation",
                    }[verdict.crossedBy ?? "operation"];
                    const failure = Results.failure(
                        "engine:rails",
                        "strike-threshold",
                        status,
                        `The loop reached its strike threshold after ${modelTurnCount} model turns because ${because}.`,
                        {},
                        {
                            turns: modelTurnCount,
                            stage: "loop",
                            retryable: false },
                    );
                    return await ruleTerminal(failure, "strike_threshold");
                }
            }
        } catch (error) {
            if (error instanceof GracefulGateSuspendError) {
                await this.#lifecycle.park(loopId, { wakenBy: "proposal" });
                cleanup("graceful", "gate_suspended");
                return { turnIds, result: { status: 202 }, hitMaxTurns: false, reason: "external" };
            }
            if (timedOut()) return await ruleTimeout();
            throw error;
        } finally {
            cleanup("forceful", "loop_execution_failed");
            await this.#notices.flush();
            await this.#lifecycle.endExecution(loopId);
        }
    }

}
