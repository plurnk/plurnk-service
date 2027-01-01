// {§schedule-delivery} {§schedule-ledger} {§schedule-principals}
// Explicit immediate invocation (`runNow`) and obligation status transitions (`setStatus`) (#1900).
import type {
    ApplicationSchedulePolicy,
    ProblemDetails,
    ScheduleChangeEvent,
    ScheduleStatus,
    ScheduledStepReceipt,
} from "@plurnk/plurnk-contracts";
import { ConfigurationError } from "@plurnk/plurnk-meta";
import { intervalForbiddenProblem, scheduleLimitProblem } from "../config.ts";
import type { ScheduleDefinition } from "../definition.ts";
import { latestOnOrBefore, minimumRecurrenceSpacingMs } from "../rules.ts";
import {
    ScheduleDeliveryError,
    assertStatusTransitionAllowed,
    type DeliveryOutcome,
    type DeliveryPort,
    type ScheduleCallerContext,
    type ScheduleLedgerEntry,
    type ScheduledRule,
} from "./types.ts";
import {
    advanceWindowEntry,
    continuityHashOfRule,
    currentWindowOccurrence,
    executionPayloadHash,
    isTerminalObligation,
    key,
    pendingEphemeralAllDayRetirementMs,
    problem,
    problemOf,
    shouldRetireEphemeral,
} from "./ledger.ts";

export interface ScheduleObligationHost {
    readonly clock: () => number;
    readonly isClosing: () => boolean;
    readonly port: () => DeliveryPort | null;
    readonly policy: (() => ApplicationSchedulePolicy) | null;
    readonly exclusive: <T>(run: () => Promise<T>) => Promise<T>;
    readonly ensureLedger: (workspaceId: number) => Promise<ReadonlyMap<string, ScheduleLedgerEntry>>;
    readonly rule: (workspaceId: number, alias: string) => ScheduledRule | undefined;
    readonly ledgerMap: (workspaceId: number) => Map<string, ScheduleLedgerEntry> | undefined;
    readonly isRunning: (entryKey: string) => boolean;
    readonly markRunning: (entryKey: string) => void;
    readonly unmarkRunning: (entryKey: string) => void;
    readonly hasArmed: (entryKey: string) => boolean;
    readonly disarm: (entryKey: string) => void;
    readonly arm: (workspaceId: number, rule: ScheduledRule, after?: number) => void;
    readonly persistEntry: (workspaceId: number, alias: string, entry: ScheduleLedgerEntry) => Promise<void>;
    readonly hasAnyInFlightLoop: (workspaceId: number, alias: string) => boolean;
    readonly canRetireNow: (workspaceId: number, alias: string) => boolean;
    readonly activeTimedCounts: (workspaceId: number, options?: { readonly excludeAlias?: string }) => { readonly workspace: number; readonly total: number };
    readonly deliver: (workspaceId: number, rule: ScheduledRule) => Promise<DeliveryOutcome>;
    readonly runTransitionHookOrReviewWakeup: (
        workspaceId: number,
        rule: ScheduledRule,
        entry: ScheduleLedgerEntry,
        enteredStatus: ScheduleStatus,
        callerContext?: ScheduleCallerContext,
    ) => Promise<number | null>;
    readonly settled: (workspaceId: number, alias: string) => Promise<void> | void;
    readonly emitScheduleChanged: (
        workspaceId: number,
        alias: string,
        event: ScheduleChangeEvent,
        entry: Pick<ScheduleLedgerEntry, "status" | "occurrence"> | undefined,
        definition: ScheduleDefinition | undefined,
        actorId?: string,
    ) => void;
    readonly retireOne: (workspaceId: number, alias: string) => Promise<void>;
    readonly report: (message: string, cause: unknown) => void;
}

export const executeRunNow = async (
    host: ScheduleObligationHost,
    workspaceId: number,
    alias: string,
): Promise<{
    readonly alias: string;
    readonly status: ScheduleStatus;
    readonly occurrence: string | null;
    readonly loopId: number | null;
    readonly lastFiredAt: number;
    readonly reviewAt: number | null;
    readonly doneAt: number | null;
    readonly lastDoneAt: number | null;
    readonly definition: ScheduleDefinition;
    readonly zone?: string;
    readonly results?: readonly ScheduledStepReceipt[];
    readonly problem?: ProblemDetails;
}> => {
    const entryKey = key(workspaceId, alias);
    const rule = await host.exclusive(async () => {
        await host.ensureLedger(workspaceId);
        const candidate = host.rule(workspaceId, alias);
        if (candidate === undefined) {
            throw new ScheduleDeliveryError(problem(
                "not-found",
                404,
                `Schedule '${alias}' does not exist or is disabled in this workspace.`,
                { alias, retryable: false },
            ));
        }
        if (host.isRunning(entryKey)) {
            throw new ScheduleDeliveryError(problem(
                "already-running",
                409,
                `Schedule '${alias}' is already running in this workspace.`,
                { alias, retryable: true },
            ));
        }
        const existingStatus = host.ledgerMap(workspaceId)?.get(alias)?.status;
        if (candidate.definition.rule === "once" && existingStatus === "done") {
            throw new ScheduleDeliveryError(problem(
                "already-done",
                409,
                `Schedule '${alias}' is already done.`,
                {
                    alias,
                    recovery: `Reopen '${alias}' or set its rule to "manual" to run it again.`,
                    retryable: false,
                },
            ));
        }
        host.markRunning(entryKey);
        return candidate;
    });

    const firedAt = host.clock();
    let outcome: DeliveryOutcome | null = null;
    let deliveryProblem: ProblemDetails | undefined;
    let updated: ScheduleLedgerEntry;
    let statusChanged = false;
    let retireAfterRun = false;
    try {
        try {
            outcome = await host.deliver(workspaceId, rule);
        } catch (cause) {
            deliveryProblem = problemOf(alias, cause);
            host.report(`scheduled item '${alias}' failed in workspace ${workspaceId}`, cause);
        }

        updated = await host.exclusive(async () => {
            try {
                const ledger = host.ledgerMap(workspaceId)!;
                const prev = ledger.get(alias);
                const hash = continuityHashOfRule(rule);
                const execHash = executionPayloadHash(rule.definition);
                const createdAt = prev?.createdAt ?? firedAt;
                const occ = prev?.occurrence ?? currentWindowOccurrence(rule, firedAt).key;
                let nextEntry: ScheduleLedgerEntry;
                if (deliveryProblem !== undefined) {
                    host.disarm(entryKey);
                    nextEntry = {
                        definitionHash: hash,
                        executionHash: execHash,
                        createdAt,
                        status: "fail",
                        occurrence: occ,
                        lastFiredAt: firedAt,
                        reviewAt: prev?.reviewAt ?? null,
                        doneAt: null,
                        lastDoneAt: prev?.lastDoneAt ?? null,
                        loopId: null,
                        problem: deliveryProblem,
                    };
                } else {
                    const terminalDone = outcome!.settled && isTerminalObligation(rule, firedAt);
                    nextEntry = {
                        definitionHash: hash,
                        executionHash: execHash,
                        createdAt,
                        status: terminalDone ? "done" : "open",
                        occurrence: occ,
                        lastFiredAt: firedAt,
                        reviewAt: terminalDone ? (prev?.reviewAt ?? null) : null,
                        doneAt: terminalDone ? firedAt : null,
                        lastDoneAt: outcome!.settled ? firedAt : (prev?.lastDoneAt ?? null),
                        loopId: outcome!.loopId,
                    };
                    if (terminalDone) {
                        host.disarm(entryKey);
                    } else if (!host.hasArmed(entryKey)) {
                        host.arm(workspaceId, rule, firedAt);
                    }
                }
                ledger.set(alias, nextEntry);
                await host.persistEntry(workspaceId, alias, nextEntry);
                statusChanged = prev?.status !== nextEntry.status;
                retireAfterRun = !host.hasAnyInFlightLoop(workspaceId, alias)
                    && shouldRetireEphemeral(rule, nextEntry, firedAt);
                if (!retireAfterRun && pendingEphemeralAllDayRetirementMs(rule, nextEntry, firedAt) !== null) {
                    host.arm(workspaceId, rule, firedAt);
                }
                return nextEntry;
            } finally {
                host.unmarkRunning(entryKey);
            }
        });
    } finally {
        host.unmarkRunning(entryKey);
    }

    if (!host.isClosing()) await host.settled(workspaceId, alias);
    host.emitScheduleChanged(workspaceId, alias, "triggered", updated, rule.definition);
    if (statusChanged) {
        host.emitScheduleChanged(workspaceId, alias, "status", updated, rule.definition);
    }
    if (retireAfterRun && !host.isClosing()) {
        await host.retireOne(workspaceId, alias);
    }
    if (updated.problem !== undefined) {
        throw new ScheduleDeliveryError(updated.problem);
    }
    return {
        alias,
        status: updated.status,
        occurrence: updated.occurrence,
        loopId: updated.loopId,
        lastFiredAt: firedAt,
        reviewAt: updated.reviewAt,
        doneAt: updated.doneAt,
        lastDoneAt: updated.lastDoneAt,
        definition: rule.definition,
        ...(rule.parsed === null ? {} : { zone: rule.parsed.zone }),
        ...(outcome?.results === undefined ? {} : { results: outcome.results }),
    };
};

// {§schedule-principals} {§schedule-ledger} — explicitly transition an obligation's status
// (`open` | `review` | `done` | `fail`) with silence-by-default or `session://<owner>` review wakeup.
export const executeSetStatus = async (
    host: ScheduleObligationHost,
    workspaceId: number,
    alias: string,
    status: ScheduleStatus,
    callerContext?: ScheduleCallerContext,
): Promise<ScheduleLedgerEntry & { readonly definition: ScheduleDefinition; readonly zone?: string }> => {
    const { rule, prevStatus, nextEntry } = await host.exclusive(async () => {
        await host.ensureLedger(workspaceId);
        const candidate = host.rule(workspaceId, alias);
        const ledger = host.ledgerMap(workspaceId)!;
        const now = host.clock();
        const rawPrev = candidate === undefined ? undefined : ledger.get(alias);
        const prev = candidate !== undefined && rawPrev !== undefined
            ? advanceWindowEntry(rawPrev, candidate, now).entry
            : undefined;
        const priorStatus: ScheduleStatus = prev?.status ?? "open";
        assertStatusTransitionAllowed(alias, candidate, priorStatus, status, callerContext);
        if (candidate === undefined) {
            throw new ScheduleDeliveryError(problem(
                "not-found",
                404,
                `Schedule '${alias}' does not exist or is disabled in this workspace.`,
                { alias, retryable: false },
            ));
        }
        const currentKey = currentWindowOccurrence(candidate, now).key;
        let occurrence: string | null;
        if (candidate.parsed === null) {
            occurrence = currentKey;
        } else if (candidate.definition.sticky === true) {
            occurrence = prev?.occurrence ?? currentKey;
        } else if (candidate.parsed.allDay) {
            occurrence = currentKey;
        } else {
            occurrence = status === "open"
                ? (currentKey ?? prev?.occurrence ?? null)
                : (prev?.occurrence ?? currentKey ?? null);
        }

        if ((status === "review" || status === "done") && candidate.parsed !== null && occurrence === null) {
            const preStart = latestOnOrBefore(candidate.parsed, now) === null;
            throw new ScheduleDeliveryError(problem(
                "schedule-not-active",
                409,
                preStart
                    ? `Schedule '${alias}' has not reached its first scheduled occurrence yet.`
                    : `Schedule '${alias}' has no active occurrence on the current calendar date.`,
                { alias, retryable: false },
            ));
        }

        if (status === "open" && candidate.origin !== "host" && candidate.parsed !== null && host.policy !== null) {
            let activePolicy: ApplicationSchedulePolicy;
            try {
                activePolicy = host.policy();
            } catch (cause) {
                if (!(cause instanceof ConfigurationError)) throw cause;
                throw new ScheduleDeliveryError(problem(
                    "configuration-invalid",
                    503,
                    `Schedule confinement policy is invalid: ${cause.message}`,
                    { key: cause.key, retryable: false },
                ), cause);
            }
            if (activePolicy.minIntervalSeconds > 0) {
                const spacingMs = minimumRecurrenceSpacingMs(candidate.parsed, now);
                if (spacingMs !== null && spacingMs < activePolicy.minIntervalSeconds * 1000) {
                    throw new ScheduleDeliveryError(intervalForbiddenProblem(alias, spacingMs, activePolicy.minIntervalSeconds));
                }
            }
            if (activePolicy.maxPerWorkspace > 0 || activePolicy.maxTotal > 0) {
                const counts = host.activeTimedCounts(workspaceId, { excludeAlias: alias });
                if (activePolicy.maxPerWorkspace > 0 && counts.workspace + 1 > activePolicy.maxPerWorkspace) {
                    throw new ScheduleDeliveryError(scheduleLimitProblem(alias, "workspace", activePolicy.maxPerWorkspace));
                }
                if (activePolicy.maxTotal > 0 && counts.total + 1 > activePolicy.maxTotal) {
                    throw new ScheduleDeliveryError(scheduleLimitProblem(alias, "service"));
                }
            }
        }
        const hash = continuityHashOfRule(candidate);
        const execHash = executionPayloadHash(candidate.definition);
        const entryKey = key(workspaceId, alias);

        const reviewAt = status === "review"
            ? now
            : status === "open"
                ? null
                : (prev?.reviewAt ?? null);

        const committed: ScheduleLedgerEntry = {
            definitionHash: hash,
            executionHash: execHash,
            createdAt: prev?.createdAt ?? now,
            status,
            occurrence,
            lastFiredAt: prev?.lastFiredAt ?? null,
            reviewAt,
            doneAt: status === "done" ? now : null,
            lastDoneAt: status === "done" ? now : (prev?.lastDoneAt ?? null),
            loopId: prev?.loopId ?? null,
            ...(status === "fail"
                ? {
                    problem: prev?.problem ?? problem(
                        "obligation-failed",
                        400,
                        `Schedule obligation '${alias}' was marked failed.`,
                        { alias, retryable: true },
                    ),
                }
                : {}),
        };
        const pendingAllDayRetireMs = pendingEphemeralAllDayRetirementMs(candidate, committed, now);
        const shouldDisarm =
            status === "fail"
            || (
                status === "done"
                && isTerminalObligation(candidate, now)
                && (pendingAllDayRetireMs === null || now >= pendingAllDayRetireMs)
            );
        if (shouldDisarm) {
            host.disarm(entryKey);
        }
        ledger.set(alias, committed);
        if (!shouldDisarm) {
            host.arm(workspaceId, candidate, now);
        }
        await host.persistEntry(workspaceId, alias, committed);
        return { rule: candidate, prevStatus: priorStatus, nextEntry: committed };
    });

    let finalEntry = nextEntry;
    if (prevStatus !== status && host.port() !== null && !host.isClosing()) {
        const hookLoopId = await host.runTransitionHookOrReviewWakeup(
            workspaceId,
            rule,
            finalEntry,
            status,
            callerContext,
        );
        if (hookLoopId !== null) {
            finalEntry = await host.exclusive(async () => {
                const ledger = host.ledgerMap(workspaceId);
                const cur = ledger?.get(alias);
                if (ledger === undefined || cur === undefined) return { ...finalEntry, loopId: hookLoopId };
                const withLoop: ScheduleLedgerEntry = { ...cur, loopId: hookLoopId };
                ledger.set(alias, withLoop);
                await host.persistEntry(workspaceId, alias, withLoop);
                return withLoop;
            });
        }
    }

    if (!host.isClosing()) await host.settled(workspaceId, alias);
    host.emitScheduleChanged(
        workspaceId,
        alias,
        "status",
        finalEntry,
        rule.definition,
        callerContext?.actor?.id,
    );
    if (
        !host.isClosing()
        && host.canRetireNow(workspaceId, alias)
        && shouldRetireEphemeral(rule, finalEntry, host.clock())
    ) {
        await host.retireOne(workspaceId, alias);
    }
    return {
        ...finalEntry,
        definition: rule.definition,
        ...(rule.parsed === null ? {} : { zone: rule.parsed.zone }),
    };
};
