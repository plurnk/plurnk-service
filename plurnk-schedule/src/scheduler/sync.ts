// {§schedule-residency} {§schedule-ledger} {§schedule-delivery}
// Workspace rule reconciliation (`executeSync`) and armed timer/expiry firing (`executeTimedFire`) (#1900).
import { isDeepStrictEqual } from "node:util";
import type {
    ProblemDetails,
    ScheduleChangeEvent,
} from "@plurnk/plurnk-contracts";
import type { SchemeResult } from "@plurnk/plurnk-schemes";
import { isDeclarativeDefinition, type ScheduleDefinition } from "../definition.ts";
import {
    type Armed,
    type DeliveryOutcome,
    type ScheduleLedgerEntry,
    type ScheduledRule,
    type SchedulerTimers,
} from "./types.ts";
import {
    advanceWindowEntry,
    continuityHashOfRule,
    currentWindowOccurrence,
    executionPayloadHash,
    hasExecutionPayload,
    isShutdownCancellation,
    isTerminalObligation,
    key,
    matchesContinuity,
    pendingEphemeralAllDayRetirementMs,
    problemOf,
    shouldRetireEphemeral,
} from "./ledger.ts";

export interface ScheduleSyncHost {
    readonly clock: () => number;
    readonly timers: SchedulerTimers;
    readonly isClosing: () => boolean;
    readonly hasRetireCallback: () => boolean;
    readonly hasLegacyOnlyStore: () => boolean;
    readonly exclusive: <T>(fn: () => Promise<T>) => Promise<T>;
    readonly ensureLedger: (workspaceId: number) => Promise<ReadonlyMap<string, ScheduleLedgerEntry>>;
    readonly ledgerMap: (workspaceId: number) => Map<string, ScheduleLedgerEntry>;
    readonly deleteLedgerMap: (workspaceId: number) => void;
    readonly rulesMap: () => Map<number, Map<string, ScheduledRule>>;
    readonly knownRulesMap: () => Map<number, Map<string, ScheduledRule>>;
    readonly loadedWorkspaces: () => Set<number>;
    readonly armedMap: () => Map<string, Armed>;
    readonly runningAliases: () => Set<string>;
    readonly pendingSet: () => Set<Promise<void>>;
    readonly settlementErrors: () => unknown[];
    readonly persistEntry: (workspaceId: number, alias: string, entry: ScheduleLedgerEntry) => Promise<void>;
    readonly deletePersistedEntry: (workspaceId: number, alias: string) => Promise<void>;
    readonly persistLegacyLedger: (workspaceId: number) => Promise<void>;
    readonly clearCoalescedForAlias: (workspaceId: number, alias: string) => void;
    readonly clearCoalescedForWorkspace: (workspaceId: number) => void;
    readonly reconcileMcpWatches: (workspaceId: number, rules: ReadonlyMap<string, ScheduledRule>) => void;
    readonly hasAnyInFlightLoop: (workspaceId: number, alias: string) => boolean;
    readonly canRetireNow: (workspaceId: number, alias: string) => boolean;
    readonly arm: (workspaceId: number, rule: ScheduledRule, after?: number) => void;
    readonly setTimer: (armed: Armed) => void;
    readonly deliver: (workspaceId: number, rule: ScheduledRule) => Promise<DeliveryOutcome>;
    readonly onSettled: (workspaceId: number, alias: string) => Promise<void> | void;
    readonly retireOne: (workspaceId: number, alias: string) => Promise<void>;
    readonly emitScheduleChanged: (
        workspaceId: number,
        alias: string,
        event: ScheduleChangeEvent,
        entry: ScheduleLedgerEntry | undefined,
        definition: ScheduleDefinition | undefined,
    ) => void;
    readonly report: (message: string, cause: unknown) => void;
}

export const executeSync = (
    host: ScheduleSyncHost,
    workspaceId: number,
    rules: ReadonlyMap<string, ScheduledRule>,
    options: {
        readonly admission?: { readonly alias: string; readonly at: number };
        readonly force?: string;
        readonly preserveLedger?: boolean;
        readonly silentSync?: boolean;
    } = {},
): Promise<void> =>
    host.exclusive(async () => {
        await host.ensureLedger(workspaceId);
        const ledger = host.ledgerMap(workspaceId);
        const knownRules = host.knownRulesMap();
        const prevKnown = knownRules.get(workspaceId);
        host.rulesMap().set(workspaceId, new Map(rules));
        if (options.preserveLedger === true) {
            knownRules.delete(workspaceId);
        } else {
            knownRules.set(workspaceId, new Map(rules));
        }

        const pendingNotifications: Array<{
            readonly alias: string;
            readonly event: ScheduleChangeEvent;
            readonly entry: ScheduleLedgerEntry | undefined;
            readonly definition: ScheduleDefinition | undefined;
        }> = [];

        let dirtyLegacy = false;
        if (options.preserveLedger !== true) {
            for (const alias of [...ledger.keys()]) {
                if (!rules.has(alias)) {
                    const removedEntry = ledger.get(alias);
                    const removedDef = prevKnown?.get(alias)?.definition;
                    ledger.delete(alias);
                    await host.deletePersistedEntry(workspaceId, alias);
                    dirtyLegacy = true;
                    host.clearCoalescedForAlias(workspaceId, alias);
                    if (options.silentSync !== true) {
                        pendingNotifications.push({
                            alias,
                            event: "removed",
                            entry: removedEntry,
                            definition: removedDef,
                        });
                    }
                }
            }
        } else {
            host.clearCoalescedForWorkspace(workspaceId);
        }

        const now = host.clock();
        const newlyResetAliases = new Set<string>();
        const rolledAliases = new Set<string>();
        for (const [alias, rule] of rules) {
            const hash = continuityHashOfRule(rule);
            const execHash = executionPayloadHash(rule.definition);
            const existing = ledger.get(alias);
            const hadPriorKnown = prevKnown?.has(alias) === true;
            const priorDef = prevKnown?.get(alias)?.definition;

            if (existing === undefined || !matchesContinuity(existing, rule)) {
                newlyResetAliases.add(alias);
                const createdAt = options.admission?.alias === alias ? options.admission.at : now;
                const freshEntry: ScheduleLedgerEntry = {
                    definitionHash: hash,
                    executionHash: execHash,
                    createdAt,
                    status: "open",
                    occurrence: currentWindowOccurrence(rule, now).key,
                    lastFiredAt: null,
                    reviewAt: null,
                    doneAt: null,
                    lastDoneAt: null,
                    loopId: null,
                };
                ledger.set(alias, freshEntry);
                await host.persistEntry(workspaceId, alias, freshEntry);
                dirtyLegacy = true;
                if (options.silentSync !== true) {
                    pendingNotifications.push({
                        alias,
                        event: existing === undefined && !hadPriorKnown ? "created" : "updated",
                        entry: freshEntry,
                        definition: rule.definition,
                    });
                }
            } else {
                let current: ScheduleLedgerEntry = existing;
                let mutated = false;
                if (current.definitionHash !== hash || current.executionHash !== execHash) {
                    const recoverDeliveryFailure =
                        current.status === "fail"
                        && current.problem !== undefined
                        && current.executionHash !== undefined
                        && current.executionHash !== execHash;
                    current = {
                        ...current,
                        definitionHash: hash,
                        executionHash: execHash,
                        ...(recoverDeliveryFailure
                            ? { status: "open", doneAt: null, problem: undefined }
                            : {}),
                    };
                    mutated = true;
                }
                if (options.force === alias && current.status !== "open") {
                    current = {
                        ...current,
                        status: "open",
                        reviewAt: null,
                        doneAt: null,
                        problem: undefined,
                    };
                    mutated = true;
                }
                const rolled = advanceWindowEntry(current, rule, now);
                if (rolled.changed) {
                    current = rolled.entry;
                    mutated = true;
                    rolledAliases.add(alias);
                }
                if (mutated) {
                    ledger.set(alias, current);
                    await host.persistEntry(workspaceId, alias, current);
                    dirtyLegacy = true;
                }
                if (options.silentSync !== true) {
                    if (!hadPriorKnown && prevKnown !== undefined) {
                        pendingNotifications.push({
                            alias,
                            event: "created",
                            entry: current,
                            definition: rule.definition,
                        });
                    } else if (priorDef !== undefined && !isDeepStrictEqual(priorDef, rule.definition)) {
                        pendingNotifications.push({
                            alias,
                            event: "updated",
                            entry: current,
                            definition: rule.definition,
                        });
                    } else if (rolled.changed) {
                        pendingNotifications.push({
                            alias,
                            event: "status",
                            entry: current,
                            definition: rule.definition,
                        });
                    }
                } else if (rolled.changed) {
                    pendingNotifications.push({
                        alias,
                        event: "status",
                        entry: current,
                        definition: rule.definition,
                    });
                }
            }
        }
        if (dirtyLegacy && host.hasLegacyOnlyStore()) {
            await host.persistLegacyLedger(workspaceId);
        }

        host.reconcileMcpWatches(workspaceId, rules);

        const armedMap = host.armedMap();
        for (const [entryKey, armed] of armedMap) {
            if (armed.workspaceId !== workspaceId) continue;
            const replacement = rules.get(armed.rule.alias);
            const state = ledger.get(armed.rule.alias);
            const pendingAllDayRetireMs = replacement !== undefined && state !== undefined
                ? pendingEphemeralAllDayRetirementMs(replacement, state, now)
                : null;
            const keepArmed =
                replacement !== undefined
                && state !== undefined
                && state.status !== "fail"
                && (
                    !(state.status === "done" && isTerminalObligation(replacement, now))
                    || (pendingAllDayRetireMs !== null && now < pendingAllDayRetireMs && armed.kind === "expiry")
                )
                && (armed.delivering || !rolledAliases.has(armed.rule.alias))
                && isDeepStrictEqual(replacement.definition, armed.rule.definition);
            if (keepArmed) continue;
            if (armed.handle !== null) host.timers.clear(armed.handle);
            armedMap.delete(entryKey);
        }

        const dueEphemeralRetirements: string[] = [];
        for (const rule of rules.values()) {
            const entryKey = key(workspaceId, rule.alias);
            const state = ledger.get(rule.alias);
            if (state === undefined || state.status === "fail") continue;
            if (
                options.preserveLedger !== true
                && options.admission?.alias !== rule.alias
                && host.canRetireNow(workspaceId, rule.alias)
                && shouldRetireEphemeral(rule, state, now)
            ) {
                dueEphemeralRetirements.push(rule.alias);
                continue;
            }
            const pendingAllDayRetireMs = pendingEphemeralAllDayRetirementMs(rule, state, now);
            if (
                state.status === "done"
                && isTerminalObligation(rule, now)
                && (pendingAllDayRetireMs === null || now >= pendingAllDayRetireMs)
            ) {
                continue;
            }
            if (armedMap.has(entryKey)) continue;
            const pureDeclarative = isDeclarativeDefinition(rule.definition) && !hasExecutionPayload(rule.definition);
            const cursor = options.admission?.alias === rule.alias && newlyResetAliases.has(rule.alias)
                ? options.admission.at
                : !pureDeclarative && rule.catchup
                    ? (state.lastFiredAt ?? state.createdAt)
                    : state.lastFiredAt !== null
                        ? Math.max(now, state.lastFiredAt)
                        : now;
            host.arm(workspaceId, rule, cursor);
        }

        // Evict disarmed archived or empty workspaces from RAM once persisted in SQLite (#1579).
        if (rules.size === 0 && (options.preserveLedger === true || ledger.size === 0)) {
            host.rulesMap().delete(workspaceId);
            host.deleteLedgerMap(workspaceId);
            host.loadedWorkspaces().delete(workspaceId);
        }

        for (const item of pendingNotifications) {
            host.emitScheduleChanged(workspaceId, item.alias, item.event, item.entry, item.definition);
        }
        if (dueEphemeralRetirements.length > 0 && !host.isClosing() && host.hasRetireCallback()) {
            for (const alias of dueEphemeralRetirements) {
                void host.retireOne(workspaceId, alias);
            }
        }
    });

export const executeTimedFire = (host: ScheduleSyncHost, armed: Armed): void => {
    const { workspaceId, rule } = armed;
    const entryKey = key(workspaceId, rule.alias);
    const armedMap = host.armedMap();
    const runningAliases = host.runningAliases();
    const pendingSet = host.pendingSet();

    const delivery = (async () => {
        const admission = await host.exclusive(async () => {
            if (host.isClosing() || armedMap.get(entryKey) !== armed || armed.delivering) {
                return { proceed: false as const, rolledEntry: null, skipRefresh: true, retire: false };
            }
            if (host.clock() < armed.dueMs) {
                host.setTimer(armed);
                return { proceed: false as const, rolledEntry: null, skipRefresh: true, retire: false };
            }
            if (runningAliases.has(entryKey)) {
                armed.handle = null;
                armedMap.delete(entryKey);
                host.arm(workspaceId, rule, host.clock());
                return { proceed: false as const, rolledEntry: null, skipRefresh: true, retire: false };
            }

            // Pure declarative obligations or calendar-day midnight expiry wakes advance at 0 model tokens!
            const firedNow = host.clock();
            await host.ensureLedger(workspaceId);
            const ledger = host.ledgerMap(workspaceId);
            const prev = ledger.get(rule.alias);
            if (armed.kind === "expiry" || (isDeclarativeDefinition(rule.definition) && !hasExecutionPayload(rule.definition))) {
                armed.handle = null;
                armedMap.delete(entryKey);
                const base: ScheduleLedgerEntry = prev ?? {
                    definitionHash: continuityHashOfRule(rule),
                    executionHash: executionPayloadHash(rule.definition),
                    createdAt: firedNow,
                    status: "open",
                    occurrence: currentWindowOccurrence(rule, firedNow).key,
                    lastFiredAt: null,
                    reviewAt: null,
                    doneAt: null,
                    lastDoneAt: null,
                    loopId: null,
                };
                const rolled = advanceWindowEntry(base, rule, firedNow);
                const nextEntry = rolled.entry;
                let statusChanged = false;
                if (prev === undefined || rolled.changed) {
                    ledger.set(rule.alias, nextEntry);
                    await host.persistEntry(workspaceId, rule.alias, nextEntry);
                    statusChanged = true;
                }
                const retire = host.canRetireNow(workspaceId, rule.alias)
                    && shouldRetireEphemeral(rule, nextEntry, firedNow);
                if (!retire && (!(nextEntry.status === "done" && isTerminalObligation(rule, firedNow)) || pendingEphemeralAllDayRetirementMs(rule, nextEntry, firedNow) !== null)) {
                    host.arm(workspaceId, rule, firedNow);
                }
                return {
                    proceed: false as const,
                    rolledEntry: statusChanged ? nextEntry : null,
                    skipRefresh: !statusChanged,
                    retire,
                };
            }

            // For recurring obligations with an `on.due` hook or execution payload, roll the window first;
            // if `sticky` holds an overdue `"review"` state, skip firing a duplicate due hook and arm the next window.
            let preRolledStatusChange = false;
            if (prev !== undefined) {
                const rolled = advanceWindowEntry(prev, rule, firedNow);
                if (rolled.changed) {
                    preRolledStatusChange = prev.status !== rolled.entry.status || prev.occurrence !== rolled.entry.occurrence;
                    ledger.set(rule.alias, rolled.entry);
                    await host.persistEntry(workspaceId, rule.alias, rolled.entry);
                } else if (rule.definition.sticky === true && prev.status === "review") {
                    armed.handle = null;
                    armedMap.delete(entryKey);
                    host.arm(workspaceId, rule, firedNow);
                    return { proceed: false as const, rolledEntry: null, skipRefresh: true, retire: false };
                }
            }

            armed.handle = null;
            armed.delivering = true;
            runningAliases.add(entryKey);
            return { proceed: true as const, preRolledStatusChange };
        });
        if (!admission.proceed) {
            if (!admission.skipRefresh && !host.isClosing()) {
                await host.onSettled(workspaceId, rule.alias);
            }
            if (admission.rolledEntry !== null) {
                host.emitScheduleChanged(workspaceId, rule.alias, "status", admission.rolledEntry, rule.definition);
            }
            if (admission.retire && !host.isClosing()) {
                await host.retireOne(workspaceId, rule.alias);
            }
            return;
        }

        try {
            const firedAt = host.clock();
            let outcome: DeliveryOutcome | null = null;
            let result: SchemeResult;
            let cancelledByShutdown = false;
            try {
                outcome = await host.deliver(workspaceId, rule);
                result = { status: 200 };
            } catch (cause) {
                if (isShutdownCancellation(cause, host.isClosing())) {
                    cancelledByShutdown = true;
                    result = { status: 499 };
                } else {
                    const failed: ProblemDetails = problemOf(rule.alias, cause);
                    result = { status: failed.status, problem: failed };
                    host.report(`scheduled message '${rule.alias}' was not delivered in workspace ${workspaceId}`, cause);
                }
            }
            if (cancelledByShutdown) return;

            const settled = await host.exclusive(async () => {
                try {
                    if (armedMap.get(entryKey) !== armed) return null;
                    armedMap.delete(entryKey);
                    await host.ensureLedger(workspaceId);
                    const ledger = host.ledgerMap(workspaceId);
                    const prev = ledger.get(rule.alias);
                    const hash = continuityHashOfRule(rule);
                    const execHash = executionPayloadHash(rule.definition);
                    const createdAt = prev?.createdAt ?? firedAt;
                    const occ = currentWindowOccurrence(rule, firedAt).key ?? prev?.occurrence ?? null;
                    let nextEntry: ScheduleLedgerEntry;
                    let retire = false;
                    if (result.status >= 400) {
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
                            problem: result.problem!,
                        };
                    } else {
                        const nowAfter = host.clock();
                        const terminalDone = outcome!.settled && isTerminalObligation(rule, nowAfter);
                        nextEntry = {
                            definitionHash: hash,
                            executionHash: execHash,
                            createdAt,
                            status: terminalDone ? "done" : "open",
                            occurrence: occ,
                            lastFiredAt: firedAt,
                            reviewAt: null,
                            doneAt: terminalDone ? nowAfter : null,
                            lastDoneAt: outcome!.settled ? nowAfter : (prev?.lastDoneAt ?? null),
                            loopId: outcome!.loopId,
                        };
                        ledger.set(rule.alias, nextEntry);
                        retire = !host.hasAnyInFlightLoop(workspaceId, rule.alias)
                            && shouldRetireEphemeral(rule, nextEntry, nowAfter);
                        if (!retire && (!terminalDone || pendingEphemeralAllDayRetirementMs(rule, nextEntry, nowAfter) !== null)) {
                            host.arm(workspaceId, rule, nowAfter);
                        }
                    }
                    ledger.set(rule.alias, nextEntry);
                    await host.persistEntry(workspaceId, rule.alias, nextEntry);
                    return {
                        nextEntry,
                        statusChanged: admission.preRolledStatusChange || prev?.status !== nextEntry.status,
                        retire,
                    };
                } finally {
                    runningAliases.delete(entryKey);
                }
            });
            if (settled !== null) {
                if (!host.isClosing()) await host.onSettled(workspaceId, rule.alias);
                host.emitScheduleChanged(workspaceId, rule.alias, "triggered", settled.nextEntry, rule.definition);
                if (settled.statusChanged) {
                    host.emitScheduleChanged(workspaceId, rule.alias, "status", settled.nextEntry, rule.definition);
                }
                if (settled.retire && !host.isClosing()) {
                    await host.retireOne(workspaceId, rule.alias);
                }
            }
        } finally {
            runningAliases.delete(entryKey);
        }
    })()
        .catch((cause: unknown) => {
            host.settlementErrors().push(cause);
            host.report(`scheduled occurrence '${rule.alias}' could not settle in workspace ${workspaceId}`, cause);
        })
        .finally(() => {
            pendingSet.delete(delivery);
        });
    pendingSet.add(delivery);
};
