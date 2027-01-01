// {§schedule-delivery} {§schedule-ledger} {§schedule-principals} {§schedule-triggers} — armed timers,
// `(canonicalRule, sticky)` keyed occurrence ledger (`open` | `review` | `done` | `fail`), calendar
// window rollover, bilateral `session://<owner>` review wakeups, durable `on` URI event triggers,
// `xyz.plurnk.schedule.changed` Watch notifications, and deterministic `_plurnk` step execution.
import {
    MAX_TIMER_MS,
    isRecord,
    type ApplicationSchedulePolicy,
    type ProblemDetails,
    type ScheduleChangeEvent,
    type ScheduleChangedNotification,
    type ScheduleStatus,
} from "@plurnk/plurnk-contracts";
import {
    extractTriggerEvents,
    type ScheduleDefinition,
} from "./definition.ts";
import {
    endOfCalendarDayMs,
    nextOccurrence,
    type ParsedRule,
} from "./rules.ts";
import type {
    Armed,
    ClientCallLowerer,
    DeliveryOutcome,
    DeliveryPort,
    InFlightLoopRecord,
    ModuleActionInvoker,
    ScheduleCallerContext,
    ScheduleEntryStore,
    ScheduleFailure,
    ScheduleLedgerEntry,
    ScheduleStateStore,
    ScheduledRule,
    SchedulerOptions,
    SchedulerTimers,
    TriggerEventContext,
} from "./scheduler/types.ts";
import {
    LEDGER_VERSION,
    advanceWindowEntry,
    continuityHashOfRule,
    currentWindowOccurrence,
    executionPayloadHash,
    hasExecutionPayload,
    isRetryableStatus,
    isShutdownCancellation,
    isTerminalObligation,
    key,
    matchesContinuity,
    matchesGlobSafe,
    parseEventTrigger,
    parseStoredLedgerEntry,
    pendingEphemeralAllDayRetirementMs,
    problem,
    problemOf,
    shouldRetireEphemeral,
} from "./scheduler/ledger.ts";
import { ScheduleDeliveryEngine } from "./scheduler/delivery.ts";
import { ScheduleTriggerHub } from "./scheduler/triggers.ts";
import { executeRunNow, executeSetStatus, type ScheduleObligationHost } from "./scheduler/obligations.ts";
import { executeSync, executeTimedFire, type ScheduleSyncHost } from "./scheduler/sync.ts";

export * from "./scheduler/types.ts";
export {
    advanceWindowEntry,
    currentWindowOccurrence,
    executionPayloadHash,
    hashDefinition,
    isScheduleExhausted,
    matchesContinuity,
    temporalContinuityHash,
} from "./scheduler/ledger.ts";

const isTimeout = (handle: unknown): handle is ReturnType<typeof setTimeout> =>
    typeof handle === "number" || (typeof handle === "object" && handle !== null);

const SYSTEM_TIMERS: SchedulerTimers = {
    set(fn, ms) {
        const handle = setTimeout(fn, ms);
        handle.unref();
        return handle;
    },
    clear(handle) {
        if (isTimeout(handle)) clearTimeout(handle);
    },
};
export default class Scheduler {
    readonly #clock: () => number;
    readonly #timers: SchedulerTimers;
    readonly #report: (message: string, cause: unknown) => void;
    readonly #settled: (workspaceId: number, alias: string) => Promise<void> | void;
    readonly #retire: ((workspaceId: number, alias: string) => Promise<void> | void) | null;
    readonly #policy: (() => ApplicationSchedulePolicy) | null;
    readonly #armed = new Map<string, Armed>();
    readonly #rules = new Map<number, Map<string, ScheduledRule>>();
    readonly #knownRules = new Map<number, Map<string, ScheduledRule>>();
    readonly #ledgers = new Map<number, Map<string, ScheduleLedgerEntry>>();
    readonly #loadedWorkspaces = new Set<number>();
    readonly #inFlightLoops = new Map<string, InFlightLoopRecord>();
    readonly #runningAliases = new Set<string>();
    readonly #activeCausalChains = new Map<string, ReadonlySet<string>>();
    readonly #pending = new Set<Promise<void>>();
    #store: ScheduleStateStore | null = null;
    #entries: ScheduleEntryStore | null = null;
    #lowerCalls: ClientCallLowerer | null = null;
    #invokeAction: ModuleActionInvoker | null = null;
    #port: DeliveryPort | null = null;
    #emittingScheduleNotification = false;
    #serial: Promise<void> = Promise.resolve();
    #closing = false;
    readonly #settlementErrors: unknown[] = [];
    readonly #delivery: ScheduleDeliveryEngine;
    readonly #triggers: ScheduleTriggerHub;

    constructor(options: SchedulerOptions = {}) {
        this.#clock = options.clock ?? Date.now;
        this.#timers = options.timers ?? SYSTEM_TIMERS;
        this.#report = options.report ?? ((message, cause) => { console.error(`${message}:`, cause); });
        this.#settled = options.settled ?? (() => {});
        this.#retire = options.retire ?? null;
        this.#policy = options.policy ?? null;
        this.#delivery = new ScheduleDeliveryEngine({
            port: () => this.#port,
            lowerCalls: () => this.#lowerCalls,
            isClosing: () => this.#closing,
            report: this.#report,
            trackInFlightLoop: (workspaceId, loopId, record) => {
                this.#inFlightLoops.set(`${workspaceId}:${loopId}`, record);
            },
        });
        this.#triggers = new ScheduleTriggerHub({
            clock: this.#clock,
            timers: this.#timers,
            isClosing: () => this.#closing,
            invokeAction: () => this.#invokeAction,
            port: () => this.#port,
            rulesForWorkspace: (wsId) => this.#rules.get(wsId),
            ledgerEntry: (wsId, alias) => this.#ledgers.get(wsId)?.get(alias),
            minIntervalMs: () => this.#minIntervalMs(),
            isAliasInFlight: (wsId, alias) => this.#isAliasInFlight(wsId, alias),
            trackPending: (work) => {
                this.#pending.add(work);
                void work.finally(() => { this.#pending.delete(work); });
            },
            fireEventTrigger: (wsId, alias, ctx) => { this.#fireEventTrigger(wsId, alias, ctx); },
            report: this.#report,
        });
    }

    async #retireOne(workspaceId: number, alias: string): Promise<void> {
        if (this.#closing || this.#retire === null) return;
        const work = Promise.resolve(this.#retire(workspaceId, alias))
            .catch((cause: unknown) => {
                this.#report(`ephemeral schedule '${alias}' could not retire in workspace ${workspaceId}`, cause);
            })
            .finally(() => {
                this.#pending.delete(work);
            });
        this.#pending.add(work);
        await work;
    }

    now(): number {
        return this.#clock();
    }

    bindHost(options: {
        readonly store?: ScheduleStateStore;
        readonly entries?: ScheduleEntryStore;
        readonly lowerCalls?: ClientCallLowerer;
        readonly invokeAction?: ModuleActionInvoker;
    }): void {
        if (options.store !== undefined) this.#store = options.store;
        if (options.entries !== undefined) this.#entries = options.entries;
        if (options.lowerCalls !== undefined) this.#lowerCalls = options.lowerCalls;
        if (options.invokeAction !== undefined) this.#invokeAction = options.invokeAction;
    }

    start(port: DeliveryPort): void {
        if (this.#port !== null) throw new Error("schedule Scheduler already started");
        this.#port = port;
        if (port.invokeModuleAction !== undefined && this.#invokeAction === null) {
            this.#invokeAction = (name, params, ctx) => port.invokeModuleAction!(name, params, ctx);
        }
        this.#closing = false;
        if (this.#triggers.hasMcpWatches()) {
            this.rearmMcpWatches(null);
        }
    }

    rule(workspaceId: number, alias: string): ScheduledRule | undefined {
        return this.#rules.get(workspaceId)?.get(alias);
    }

    initialOccurrence(
        rule: { readonly definition: ScheduleDefinition; readonly parsed: ParsedRule | null },
        nowMs = this.#clock(),
    ): string | null {
        return currentWindowOccurrence(rule, nowMs).key;
    }

    projectedLedgerEntry(
        workspaceId: number,
        alias: string,
        rule: { readonly definition: ScheduleDefinition; readonly parsed: ParsedRule | null },
        nowMs = this.#clock(),
    ): ScheduleLedgerEntry | undefined {
        const raw = this.ledgerEntry(workspaceId, alias);
        if (raw === undefined || !matchesContinuity(raw, rule)) return undefined;
        const execHash = executionPayloadHash(rule.definition);
        if (
            raw.status === "fail"
            && raw.problem !== undefined
            && raw.executionHash !== undefined
            && raw.executionHash !== execHash
        ) {
            const recovered: ScheduleLedgerEntry = {
                ...raw,
                executionHash: execHash,
                status: "open",
                doneAt: null,
                problem: undefined,
            };
            return advanceWindowEntry(recovered, rule, nowMs).entry;
        }
        return advanceWindowEntry(raw, rule, nowMs).entry;
    }

    onStreamConcluded(
        workspaceId: number,
        sessionId: number,
        target: string,
        result: Readonly<Record<string, unknown>> | null,
    ): void {
        this.#delivery.onStreamConcluded(workspaceId, sessionId, target, result ?? undefined);
    }

    async close(): Promise<void> {
        this.#closing = true;
        this.#delivery.close();
        for (const { handle } of this.#armed.values()) if (handle !== null) this.#timers.clear(handle);
        this.#armed.clear();
        await this.#triggers.unwatchAll();
        await Promise.allSettled([...this.#pending]);
        this.#pending.clear();
        await this.#serial.catch(() => undefined);
        this.#rules.clear();
        this.#knownRules.clear();
        this.#ledgers.clear();
        this.#loadedWorkspaces.clear();
        this.#inFlightLoops.clear();
        this.#runningAliases.clear();
        this.#activeCausalChains.clear();
        this.#delivery.close();
        this.#port = null;
        this.#inFlightLoops.clear();
        this.#runningAliases.clear();
        this.#activeCausalChains.clear();
        await Promise.all(this.#pending);
        this.#port = null;
        if (this.#settlementErrors.length > 0) {
            throw new AggregateError(this.#settlementErrors, "Scheduled occurrence settlement failed.");
        }
    }

    async ensureLedger(workspaceId: number): Promise<ReadonlyMap<string, ScheduleLedgerEntry>> {
        if (this.#loadedWorkspaces.has(workspaceId)) {
            return this.#ledgers.get(workspaceId) ?? new Map();
        }
        const map = new Map<string, ScheduleLedgerEntry>();
        if (this.#entries !== null) {
            const rows = await this.#entries.list(workspaceId);
            for (const row of rows) {
                const parsed = parseStoredLedgerEntry(row.value);
                if (parsed !== null) map.set(row.key, parsed);
            }
        }
        if (this.#store !== null) {
            const raw = await this.#store.read(workspaceId);
            if (isRecord(raw) && raw.version === LEDGER_VERSION && isRecord(raw.entries)) {
                let migratedAny = false;
                for (const [alias, item] of Object.entries(raw.entries)) {
                    if (map.has(alias)) continue;
                    const parsed = parseStoredLedgerEntry(item);
                    if (parsed === null) continue;
                    map.set(alias, parsed);
                    if (this.#entries !== null) {
                        await this.#entries.write(workspaceId, alias, parsed);
                        migratedAny = true;
                    }
                }
                if (this.#entries !== null && (migratedAny || Object.keys(raw.entries).length > 0)) {
                    await this.#store.write(workspaceId, null);
                }
            }
        }
        this.#ledgers.set(workspaceId, map);
        this.#loadedWorkspaces.add(workspaceId);
        return map;
    }

    async #persistEntry(workspaceId: number, alias: string, entry: ScheduleLedgerEntry): Promise<void> {
        if (this.#entries !== null) {
            await this.#entries.write(workspaceId, alias, entry);
            return;
        }
        await this.#persistLegacyLedger(workspaceId);
    }

    async #deletePersistedEntry(workspaceId: number, alias: string): Promise<void> {
        if (this.#entries !== null) {
            await this.#entries.delete(workspaceId, alias);
            return;
        }
        await this.#persistLegacyLedger(workspaceId);
    }

    async #persistLegacyLedger(workspaceId: number): Promise<void> {
        if (this.#store === null) return;
        const map = this.#ledgers.get(workspaceId);
        if (map === undefined || map.size === 0) {
            await this.#store.write(workspaceId, null);
            return;
        }
        await this.#store.write(workspaceId, {
            version: LEDGER_VERSION,
            entries: Object.fromEntries(map),
        });
    }

    ledgerEntry(workspaceId: number, alias: string): ScheduleLedgerEntry | undefined {
        return this.#ledgers.get(workspaceId)?.get(alias);
    }

    failure(workspaceId: number, alias: string): ScheduleFailure | undefined {
        const entry = this.ledgerEntry(workspaceId, alias);
        const rule = this.#rules.get(workspaceId)?.get(alias);
        if (entry?.status !== "fail" || entry.problem === undefined || rule === undefined) return undefined;
        return { definition: rule.definition, problem: entry.problem };
    }

    armed(workspaceId: number): readonly string[] {
        return [...this.#armed.values()]
            .filter((armed) => armed.workspaceId === workspaceId)
            .map((armed) => armed.rule.alias)
            .toSorted((a, b) => a.localeCompare(b));
    }

    // {§schedule-residency} — count enabled timed (`parsed !== null`) `open` non-host schedules
    // in `workspaceId` and across all unarchived workspaces currently tracked by the scheduler.
    activeTimedCounts(
        workspaceId: number,
        options: { readonly excludeAlias?: string; readonly excludeWorkspace?: boolean } = {},
    ): { readonly workspace: number; readonly total: number } {
        let workspace = 0;
        let total = 0;
        const now = this.#clock();
        for (const [wsId, wsRules] of this.#rules) {
            if (options.excludeWorkspace === true && wsId === workspaceId) continue;
            for (const [alias, rule] of wsRules) {
                if (wsId === workspaceId && alias === options.excludeAlias) continue;
                if (rule.origin === "host" || rule.parsed === null) continue;
                const projected = this.projectedLedgerEntry(wsId, alias, rule, now);
                const status: ScheduleStatus = projected?.status ?? "open";
                if (status !== "open") continue;
                total += 1;
                if (wsId === workspaceId) workspace += 1;
            }
        }
        return { workspace, total };
    }

    #requiresUnattendedWake(armed: Armed): boolean {
        if (armed.kind === "due" && hasExecutionPayload(armed.rule.definition)) {
            return true;
        }
        const state = this.#ledgers.get(armed.workspaceId)?.get(armed.rule.alias);
        if (armed.kind === "expiry" && state?.status === "done") {
            return false;
        }
        const wsRules = this.#rules.get(armed.workspaceId);
        if (wsRules === undefined || wsRules.size === 0) return false;
        for (const [otherAlias, otherRule] of wsRules) {
            if (otherAlias === armed.rule.alias) continue;
            if (!hasExecutionPayload(otherRule.definition)) continue;
            for (const raw of extractTriggerEvents(otherRule.definition.on)) {
                const parsed = parseEventTrigger(raw);
                if (
                    parsed?.kind === "schedule-status"
                    && parsed.state === "open"
                    && matchesGlobSafe(armed.rule.alias, parsed.aliasGlob)
                ) {
                    return true;
                }
            }
        }
        return false;
    }

    // {§schedule-residency} — active schedule deliveries and earliest armed unattended execution wake instant.
    quiescence(): { readonly blockers: readonly string[]; readonly nextWakeAt: string | null } {
        const delivering =
            this.#runningAliases.size > 0
            || this.#inFlightLoops.size > 0
            || this.#pending.size > 0
            || this.#delivery.hasWaiters();
        let earliestDueMs: number | null = null;
        for (const armed of this.#armed.values()) {
            if (armed.delivering || !this.#requiresUnattendedWake(armed)) continue;
            if (earliestDueMs === null || armed.dueMs < earliestDueMs) {
                earliestDueMs = armed.dueMs;
            }
        }
        for (const dueMs of this.#triggers.coalescedDueMs()) {
            if (earliestDueMs === null || dueMs < earliestDueMs) {
                earliestDueMs = dueMs;
            }
        }
        return {
            blockers: delivering ? ["schedule:delivering"] : [],
            nextWakeAt: earliestDueMs === null ? null : new Date(earliestDueMs).toISOString(),
        };
    }

    #emitScheduleChanged(
        workspaceId: number,
        alias: string,
        event: ScheduleChangeEvent,
        entry: Pick<ScheduleLedgerEntry, "status" | "occurrence"> | undefined,
        definition: ScheduleDefinition | undefined,
        actorId?: string,
        parentChain?: ReadonlySet<string>,
    ): void {
        const payload: ScheduleChangedNotification = {
            workspaceId,
            alias,
            event,
            status: entry?.status ?? "open",
            ...(definition?.owner !== undefined ? { owner: definition.owner } : {}),
            ...(definition?.assignee !== undefined ? { assignee: definition.assignee } : {}),
            ...(entry?.occurrence !== undefined && entry.occurrence !== null ? { occurrence: entry.occurrence } : {}),
            ...(actorId !== undefined && actorId.length > 0 ? { actor: actorId } : {}),
        };
        if (this.#port?.emitNotification !== undefined) {
            this.#emittingScheduleNotification = true;
            try {
                this.#port.emitNotification(workspaceId, "xyz.plurnk.schedule.changed", payload);
            } finally {
                this.#emittingScheduleNotification = false;
            }
        }
        if (event === "status") {
            const chain = parentChain ?? this.#activeCausalChains.get(key(workspaceId, alias)) ?? new Set<string>();
            this.#triggers.matchScheduleStatusTriggers(workspaceId, payload, chain);
        }
    }

    // {§schedule-triggers} — forward external `xyz.plurnk.schedule.changed` events not emitted by this instance.
    onExternalScheduleChanged(
        workspaceId: number,
        payload: { readonly alias: string; readonly event: string; readonly status: string; readonly occurrence?: string },
    ): void {
        if (this.#closing || this.#emittingScheduleNotification) return;
        if (payload.event !== "status") return;
        if (
            payload.status !== "open"
            && payload.status !== "review"
            && payload.status !== "done"
            && payload.status !== "fail"
        ) {
            return;
        }
        this.#triggers.matchScheduleStatusTriggers(
            workspaceId,
            {
                alias: payload.alias,
                event: "status",
                status: payload.status,
                ...(payload.occurrence !== undefined ? { occurrence: payload.occurrence } : {}),
            },
            new Set<string>(),
        );
    }

    rearmMcpWatches(workspaceId: number | null): void {
        this.#triggers.rearmMcpWatches(workspaceId);
    }

    onWorkspaceFileChanged(workspaceId: number, paths: readonly string[], changeEvent = "write"): void {
        this.#triggers.onWorkspaceFileChanged(workspaceId, paths, changeEvent);
    }

    onWorkspaceEntryChanged(workspaceId: number, target: string, changeEvent = "write"): void {
        this.#triggers.onWorkspaceEntryChanged(workspaceId, target, changeEvent);
    }

    onRuntimeStreamEvent(
        workspaceId: number,
        params: { readonly sessionId?: number; readonly target: string; readonly channel: string; readonly contentLength?: number; readonly content?: string },
    ): void {
        this.#triggers.onRuntimeStreamEvent(workspaceId, params);
    }

    #exclusive<T>(fn: () => Promise<T>): Promise<T> {
        const previous = this.#serial;
        let release = (): void => {};
        this.#serial = new Promise<void>((resolve) => {
            release = resolve;
        });
        return previous
            .catch(() => undefined)
            .then(fn)
            .finally(() => {
                release();
            });
    }

    #minIntervalMs(): number {
        if (this.#policy === null) return 0;
        try {
            return Math.max(0, this.#policy().minIntervalSeconds * 1000);
        } catch {
            return 0;
        }
    }

    #hasInFlightSettlingLoop(workspaceId: number, alias: string): boolean {
        const prefix = `${workspaceId}:`;
        for (const [loopKey, info] of this.#inFlightLoops) {
            if (loopKey.startsWith(prefix) && info.alias === alias && info.settleStatus) {
                return true;
            }
        }
        return false;
    }

    #hasAnyInFlightLoop(workspaceId: number, alias: string): boolean {
        const prefix = `${workspaceId}:`;
        for (const [loopKey, info] of this.#inFlightLoops) {
            if (loopKey.startsWith(prefix) && info.alias === alias) {
                return true;
            }
        }
        return false;
    }

    #isAliasInFlight(workspaceId: number, alias: string): boolean {
        if (this.#runningAliases.has(key(workspaceId, alias))) return true;
        return this.#hasInFlightSettlingLoop(workspaceId, alias);
    }

    #canRetireNow(workspaceId: number, alias: string): boolean {
        if (this.#runningAliases.has(key(workspaceId, alias))) return false;
        return !this.#hasAnyInFlightLoop(workspaceId, alias);
    }

    #fireEventTrigger(workspaceId: number, alias: string, context: TriggerEventContext): void {
        const entryKey = key(workspaceId, alias);
        const delivery = (async () => {
            const rule = await this.#exclusive(async () => {
                if (this.#closing) return null;
                await this.ensureLedger(workspaceId);
                const candidate = this.#rules.get(workspaceId)?.get(alias);
                if (candidate === undefined || !hasExecutionPayload(candidate.definition)) return null;
                if (this.#isAliasInFlight(workspaceId, alias)) return null;
                const existing = this.#ledgers.get(workspaceId)?.get(alias);
                if (candidate.definition.rule === "once" && existing?.status === "done") return null;
                const minIntervalMs = this.#minIntervalMs();
                const now = this.#clock();
                if (minIntervalMs > 0 && existing?.lastFiredAt !== null && existing?.lastFiredAt !== undefined && now < existing.lastFiredAt + minIntervalMs) {
                    this.#triggers.scheduleEventTrigger(workspaceId, alias, context);
                    return null;
                }
                this.#runningAliases.add(entryKey);
                this.#activeCausalChains.set(entryKey, context.causalChain);
                return candidate;
            });
            if (rule === null) return;

            const firedAt = this.#clock();
            let outcome: DeliveryOutcome | null = null;
            let deliveryProblem: ProblemDetails | undefined;
            try {
                let cancelledByShutdown = false;
                try {
                    outcome = await this.#delivery.deliver(workspaceId, rule, context);
                } catch (cause) {
                    if (isShutdownCancellation(cause, this.#closing)) {
                        cancelledByShutdown = true;
                    } else {
                        deliveryProblem = problemOf(alias, cause);
                        this.#report(`event-triggered schedule '${alias}' failed in workspace ${workspaceId}`, cause);
                    }
                }
                if (cancelledByShutdown) return;

                const settled = await this.#exclusive(async () => {
                    try {
                        const ledger = this.#ledgers.get(workspaceId);
                        if (ledger === undefined) return null;
                        const prev = ledger.get(alias);
                        const hash = continuityHashOfRule(rule);
                        const execHash = executionPayloadHash(rule.definition);
                        const createdAt = prev?.createdAt ?? firedAt;
                        const occ = prev?.occurrence ?? currentWindowOccurrence(rule, firedAt).key;
                        let nextEntry: ScheduleLedgerEntry;
                        if (deliveryProblem !== undefined) {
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
                            if (terminalDone) {
                                const armed = this.#armed.get(entryKey);
                                if (armed !== undefined) {
                                    if (armed.handle !== null) this.#timers.clear(armed.handle);
                                    this.#armed.delete(entryKey);
                                }
                            }
                            nextEntry = {
                                definitionHash: hash,
                                executionHash: execHash,
                                createdAt,
                                status: terminalDone ? "done" : (prev?.status === "review" ? "review" : "open"),
                                occurrence: occ,
                                lastFiredAt: firedAt,
                                reviewAt: prev?.reviewAt ?? null,
                                doneAt: terminalDone ? firedAt : (prev?.doneAt ?? null),
                                lastDoneAt: outcome!.settled ? firedAt : (prev?.lastDoneAt ?? null),
                                loopId: outcome!.loopId,
                            };
                        }
                        ledger.set(alias, nextEntry);
                        await this.#persistEntry(workspaceId, alias, nextEntry);
                        const retire = !this.#hasAnyInFlightLoop(workspaceId, alias)
                            && shouldRetireEphemeral(rule, nextEntry, firedAt);
                        if (!retire && pendingEphemeralAllDayRetirementMs(rule, nextEntry, firedAt) !== null) {
                            this.#arm(workspaceId, rule, firedAt);
                        }
                        return { nextEntry, statusChanged: prev?.status !== nextEntry.status, retire };
                    } finally {
                        this.#runningAliases.delete(entryKey);
                        this.#activeCausalChains.delete(entryKey);
                    }
                });
                if (settled !== null) {
                    if (!this.#closing) await this.#settled(workspaceId, alias);
                    this.#emitScheduleChanged(workspaceId, alias, "triggered", settled.nextEntry, rule.definition, undefined, context.causalChain);
                    if (settled.statusChanged) {
                        this.#emitScheduleChanged(workspaceId, alias, "status", settled.nextEntry, rule.definition, undefined, context.causalChain);
                    }
                    if (settled.retire && !this.#closing) {
                        await this.#retireOne(workspaceId, alias);
                    }
                }
            } finally {
                this.#runningAliases.delete(entryKey);
                this.#activeCausalChains.delete(entryKey);
            }
        })()
            .catch((cause: unknown) => {
                this.#settlementErrors.push(cause);
                this.#report(`event-triggered schedule '${alias}' could not settle in workspace ${workspaceId}`, cause);
            })
            .finally(() => {
                this.#pending.delete(delivery);
            });
        this.#pending.add(delivery);
    }

    // {§schedule-residency} {§schedule-ledger} — reconcile published workspace rules, durable ledger entries,
    // MCP event watches, Watch notifications, and armed timers.
    #syncHost(): ScheduleSyncHost {
        return {
            clock: this.#clock,
            timers: this.#timers,
            isClosing: () => this.#closing,
            hasRetireCallback: () => this.#retire !== null,
            hasLegacyOnlyStore: () => this.#entries === null,
            exclusive: (fn) => this.#exclusive(fn),
            ensureLedger: (wsId) => this.ensureLedger(wsId),
            ledgerMap: (wsId) => this.#ledgers.get(wsId)!,
            deleteLedgerMap: (wsId) => { this.#ledgers.delete(wsId); },
            rulesMap: () => this.#rules,
            knownRulesMap: () => this.#knownRules,
            loadedWorkspaces: () => this.#loadedWorkspaces,
            armedMap: () => this.#armed,
            runningAliases: () => this.#runningAliases,
            pendingSet: () => this.#pending,
            settlementErrors: () => this.#settlementErrors,
            persistEntry: (wsId, alias, entry) => this.#persistEntry(wsId, alias, entry),
            deletePersistedEntry: (wsId, alias) => this.#deletePersistedEntry(wsId, alias),
            persistLegacyLedger: (wsId) => this.#persistLegacyLedger(wsId),
            clearCoalescedForAlias: (wsId, alias) => { this.#triggers.clearCoalescedForAlias(wsId, alias); },
            clearCoalescedForWorkspace: (wsId) => { this.#triggers.clearCoalescedForWorkspace(wsId); },
            reconcileMcpWatches: (wsId, wsRules) => { this.#triggers.reconcileMcpWatches(wsId, wsRules); },
            hasAnyInFlightLoop: (wsId, alias) => this.#hasAnyInFlightLoop(wsId, alias),
            canRetireNow: (wsId, alias) => this.#canRetireNow(wsId, alias),
            arm: (wsId, rule, after) => { this.#arm(wsId, rule, after); },
            setTimer: (armed) => { this.#setTimer(armed); },
            deliver: (wsId, rule) => this.#delivery.deliver(wsId, rule),
            onSettled: (wsId, alias) => this.#settled(wsId, alias),
            retireOne: (wsId, alias) => this.#retireOne(wsId, alias),
            emitScheduleChanged: (wsId, alias, event, entry, def) => {
                this.#emitScheduleChanged(wsId, alias, event, entry, def);
            },
            report: this.#report,
        };
    }

    sync(
        workspaceId: number,
        rules: ReadonlyMap<string, ScheduledRule>,
        options: {
            readonly admission?: { readonly alias: string; readonly at: number };
            readonly force?: string;
            readonly preserveLedger?: boolean;
            readonly silentSync?: boolean;
        } = {},
    ): Promise<void> {
        return executeSync(this.#syncHost(), workspaceId, rules, options);
    }

    // Trigger `<alias>` immediately on demand (`/schedule run <alias>` / `{ alias, trigger: true }`).
    #obligationHost(): ScheduleObligationHost {
        return {
            clock: this.#clock,
            isClosing: () => this.#closing,
            port: () => this.#port,
            policy: this.#policy,
            exclusive: (run) => this.#exclusive(run),
            ensureLedger: (wsId) => this.ensureLedger(wsId),
            rule: (wsId, alias) => this.#rules.get(wsId)?.get(alias),
            ledgerMap: (wsId) => this.#ledgers.get(wsId),
            isRunning: (entryKey) => this.#runningAliases.has(entryKey),
            markRunning: (entryKey) => { this.#runningAliases.add(entryKey); },
            unmarkRunning: (entryKey) => { this.#runningAliases.delete(entryKey); },
            hasArmed: (entryKey) => this.#armed.has(entryKey),
            disarm: (entryKey) => {
                const armed = this.#armed.get(entryKey);
                if (armed !== undefined) {
                    if (armed.handle !== null) this.#timers.clear(armed.handle);
                    this.#armed.delete(entryKey);
                }
            },
            arm: (wsId, rule, after) => { this.#arm(wsId, rule, after); },
            persistEntry: (wsId, alias, entry) => this.#persistEntry(wsId, alias, entry),
            hasAnyInFlightLoop: (wsId, alias) => this.#hasAnyInFlightLoop(wsId, alias),
            canRetireNow: (wsId, alias) => this.#canRetireNow(wsId, alias),
            activeTimedCounts: (wsId, opts) => this.activeTimedCounts(wsId, opts),
            deliver: (wsId, rule) => this.#delivery.deliver(wsId, rule),
            runTransitionHookOrReviewWakeup: (wsId, rule, entry, enteredStatus, callerContext) =>
                this.#delivery.runTransitionHookOrReviewWakeup(wsId, rule, entry, enteredStatus, callerContext),
            settled: (wsId, alias) => this.#settled(wsId, alias),
            emitScheduleChanged: (wsId, alias, event, entry, def, actorId) => {
                this.#emitScheduleChanged(wsId, alias, event, entry, def, actorId);
            },
            retireOne: (wsId, alias) => this.#retireOne(wsId, alias),
            report: this.#report,
        };
    }

    runNow(workspaceId: number, alias: string): ReturnType<typeof executeRunNow> {
        return executeRunNow(this.#obligationHost(), workspaceId, alias);
    }

    setStatus(
        workspaceId: number,
        alias: string,
        status: ScheduleStatus,
        callerContext?: ScheduleCallerContext,
    ): ReturnType<typeof executeSetStatus> {
        return executeSetStatus(this.#obligationHost(), workspaceId, alias, status, callerContext);
    }

    onLoopTerminated(
        workspaceId: number,
        loopId: number,
        result: { readonly status: number; readonly problem?: ProblemDetails },
    ): void {
        if (this.#closing) return;
        const loopKey = `${workspaceId}:${loopId}`;
        const record = this.#inFlightLoops.get(loopKey);
        if (record === undefined) return;
        this.#inFlightLoops.delete(loopKey);
        if (!record.settleStatus) {
            const hookAlias = record.alias;
            const hookWork = (async () => {
                const shouldRetire = await this.#exclusive(async () => {
                    await this.ensureLedger(workspaceId);
                    const rule = this.#rules.get(workspaceId)?.get(hookAlias);
                    const current = this.#ledgers.get(workspaceId)?.get(hookAlias);
                    if (rule === undefined || current === undefined) return false;
                    return this.#canRetireNow(workspaceId, hookAlias)
                        && shouldRetireEphemeral(rule, current, this.#clock());
                });
                if (shouldRetire && !this.#closing) {
                    await this.#retireOne(workspaceId, hookAlias);
                }
            })()
                .catch((cause: unknown) => {
                    this.#report(`scheduled hook retirement failed for '${hookAlias}' in workspace ${workspaceId}`, cause);
                })
                .finally(() => {
                    this.#pending.delete(hookWork);
                });
            this.#pending.add(hookWork);
            return;
        }
        const { alias, causalChain } = record;
        const work = (async () => {
            const settled = await this.#exclusive(async () => {
                await this.ensureLedger(workspaceId);
                const ledger = this.#ledgers.get(workspaceId);
                const rule = this.#rules.get(workspaceId)?.get(alias);
                const prev = ledger?.get(alias);
                if (ledger === undefined || rule === undefined || prev === undefined) return null;
                const now = this.#clock();
                const entryKey = key(workspaceId, alias);
                let nextEntry: ScheduleLedgerEntry;
                if (result.status >= 400) {
                    const armed = this.#armed.get(entryKey);
                    if (armed !== undefined) {
                        if (armed.handle !== null) this.#timers.clear(armed.handle);
                        this.#armed.delete(entryKey);
                    }
                    const failureProblem = result.problem ?? problem(
                        "loop-failed",
                        result.status,
                        `Scheduled session loop ${loopId} for '${alias}' failed with status ${result.status}.`,
                        { alias, loopId, retryable: isRetryableStatus(result.status) },
                    );
                    nextEntry = {
                        ...prev,
                        status: "fail",
                        loopId,
                        problem: failureProblem,
                    };
                } else {
                    const terminalDone = isTerminalObligation(rule, now);
                    if (terminalDone) {
                        const armed = this.#armed.get(entryKey);
                        if (armed !== undefined) {
                            if (armed.handle !== null) this.#timers.clear(armed.handle);
                            this.#armed.delete(entryKey);
                        }
                    }
                    const occ = prev.occurrence ?? currentWindowOccurrence(rule, now).key;
                    nextEntry = {
                        ...prev,
                        status: terminalDone ? "done" : "open",
                        occurrence: occ,
                        doneAt: terminalDone ? now : prev.doneAt,
                        lastDoneAt: now,
                        loopId,
                        problem: undefined,
                    };
                }
                ledger.set(alias, nextEntry);
                const retire = this.#canRetireNow(workspaceId, alias)
                    && shouldRetireEphemeral(rule, nextEntry, now);
                if (!retire && pendingEphemeralAllDayRetirementMs(rule, nextEntry, now) !== null) {
                    this.#arm(workspaceId, rule, now);
                }
                await this.#persistEntry(workspaceId, alias, nextEntry);
                return { nextEntry, rule, statusChanged: prev.status !== nextEntry.status, retire };
            });
            if (settled === null) return;
            if (!this.#closing) await this.#settled(workspaceId, alias);
            if (settled.statusChanged) {
                this.#emitScheduleChanged(workspaceId, alias, "status", settled.nextEntry, settled.rule.definition, undefined, causalChain);
            }
            if (settled.retire && !this.#closing) {
                await this.#retireOne(workspaceId, alias);
            }
        })()
            .catch((cause: unknown) => {
                this.#report(`scheduled loop settlement failed for '${alias}' in workspace ${workspaceId}`, cause);
            })
            .finally(() => {
                this.#pending.delete(work);
            });
        this.#pending.add(work);
    }

    #arm(workspaceId: number, rule: ScheduledRule, after = this.#clock()): void {
        if (this.#closing || rule.parsed === null) return;
        const entryKey = key(workspaceId, rule.alias);
        const existing = this.#armed.get(entryKey);
        if (existing !== undefined) {
            if (existing.handle !== null) this.#timers.clear(existing.handle);
            this.#armed.delete(entryKey);
        }
        const state = this.#ledgers.get(workspaceId)?.get(rule.alias);
        const terminalDone = state?.status === "done" && isTerminalObligation(rule, after);
        const nextDue = terminalDone ? null : nextOccurrence(rule.parsed, after);
        const nextDueMs = nextDue?.epochMilliseconds ?? null;

        let expiryMs: number | null = pendingEphemeralAllDayRetirementMs(rule, state, after);
        if (
            expiryMs === null
            && rule.parsed.allDay
            && rule.definition.sticky !== true
            && state !== undefined
            && state.occurrence !== null
            && (state.status === "open" || state.status === "review")
        ) {
            expiryMs = endOfCalendarDayMs(state.occurrence, rule.parsed.zone);
        }

        let dueMs: number | null;
        let kind: "due" | "expiry";
        if (expiryMs !== null && (nextDueMs === null || expiryMs < nextDueMs)) {
            dueMs = expiryMs;
            kind = "expiry";
        } else if (nextDueMs !== null) {
            dueMs = nextDueMs;
            kind = "due";
        } else {
            return;
        }

        const fingerprint = continuityHashOfRule(rule);
        const armed: Armed = {
            workspaceId,
            rule,
            dueMs,
            kind,
            event: `${rule.alias}/${fingerprint}/${kind}/${dueMs}`,
            handle: null,
            delivering: false,
        };
        this.#armed.set(entryKey, armed);
        this.#setTimer(armed);
    }

    #setTimer(armed: Armed): void {
        armed.handle = this.#timers.set(
            () => { this.#fire(armed); },
            Math.max(0, Math.min(armed.dueMs - this.#clock(), MAX_TIMER_MS)),
        );
    }

    #fire(armed: Armed): void {
        executeTimedFire(this.#syncHost(), armed);
    }
}
