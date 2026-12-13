// {§schedule-family} — scheduled obligations and actions as one workspace Functionality family named `schedule`.
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import {
    Problems,
    isRecord,
    type ApplicationSchedulePolicy,
    type FunctionalityAdmission,
    type FunctionalityCandidate,
    type FunctionalityDiscoverQuery,
    type FunctionalityFamilyHandle,
    type FunctionalityIdentity,
    type FunctionalityOrigin,
    type FunctionalityOutcome,
    type FunctionalityPreparation,
    type FunctionalityPrepared,
    type FunctionalityServiceDefinition,
    type JsonSchema,
    type ProblemDetails,
    type WorkspaceCapabilityIdentity,
} from "@plurnk/plurnk-contracts";
import { ConfigurationError } from "@plurnk/plurnk-meta";
import {
    intervalForbiddenProblem,
    previewOccurrences,
    scheduleLimitProblem,
    schedulePolicy,
    validateConfiguration,
} from "./config.ts";
import {
    DEFINITION_SCHEMA,
    DefinitionError,
    isScriptDefinition,
    isUntimedRule,
    readDefinition,
    type ScheduleDefinition,
} from "./definition.ts";
import {
    assertZone,
    defaultCatchup,
    describeRule,
    isOneShotRule,
    minimumRecurrenceSpacingMs,
    nextOccurrence,
    normalizeRule,
    parseRule,
    ScheduleRuleError,
    upcoming,
    type ParsedRule,
} from "./rules.ts";
import Scheduler, {
    hashDefinition,
    type ScheduleStatus,
    type ScheduledRule,
    type SchedulerOptions,
} from "./Scheduler.ts";
import { isoString, zoned } from "./temporal.ts";
import ScheduleResources from "./ScheduleResources.ts";
import type { FunctionalityAdapter, FunctionalityDiscovery, ModuleSetupSeam } from "@plurnk/plurnk-modules";
import type { RuntimeSchemeFacet } from "@plurnk/plurnk-schemes";

export const SCHEDULE_FAMILY = "schedule";
export const SCHEDULE_OWNER = "@plurnk/plurnk-schedule";
const SCHEDULE_LEDGER_OWNER = "@plurnk/plurnk-schedule/ledger";

// {§module-seam-slices} — the environment, call-lowering, and state slices this family resolves under.
export type EnvironmentSeam = Pick<ModuleSetupSeam, "readWorkspaceEnvironment" | "readSessionEnvironment">
    & Partial<Pick<ModuleSetupSeam, "lowerClientCalls" | "readWorkspaceModuleState" | "writeWorkspaceModuleState" | "registerModuleAction">>;

interface Snapshot {
    readonly rules: ReadonlyMap<string, ScheduledRule>;
    readonly unavailable: ReadonlyMap<string, string>;
}

export interface ScheduleFunctionalityOptions extends Omit<SchedulerOptions, "settled"> {}

export class ScheduleFunctionalityError extends Error {
    readonly problem: ProblemDetails;

    constructor(problem: ProblemDetails, cause?: unknown) {
        super(problem.detail, cause === undefined ? undefined : { cause });
        this.name = "ScheduleFunctionalityError";
        this.problem = problem;
    }
}

const problem = (
    code: string,
    status: number,
    detail: string,
    extensions: Readonly<Record<string, unknown>> = {},
): ProblemDetails => Problems.create("schedule:functionality", code, status, detail, {
    stage: "schedule-functionality",
    ...extensions,
});

const failure = (
    code: string,
    status: number,
    detail: string,
    extensions: Readonly<Record<string, unknown>> = {},
    cause?: unknown,
): ScheduleFunctionalityError => new ScheduleFunctionalityError(problem(code, status, detail, extensions), cause);

const messageOf = (cause: unknown): string => cause instanceof Error ? cause.message : String(cause);

export default class ScheduleFunctionality implements FunctionalityAdapter<never, RuntimeSchemeFacet, ScheduleDefinition, Snapshot> {
    readonly scheme: ScheduleResources;
    readonly family = SCHEDULE_FAMILY;
    readonly namespaceOwner = SCHEDULE_OWNER;
    readonly scopes = ["workspace"] as const;
    readonly summary = "List or manage scheduled and unscheduled obligations and actions.";
    readonly definitionSchema: JsonSchema = DEFINITION_SCHEMA;
    readonly example = {
        alias: "daily",
        rule: "0 9 * * *",
        target: "session://exampleSessionName",
        prompt: "Text delivered at each occurrence.",
    };
    readonly docsDir = fileURLToPath(new URL("..", import.meta.url));
    readonly discovery: FunctionalityDiscovery = {
        inputs: ["rule"],
        emptyListsAll: true,
        details: "`{\"discover\": true}` tells the current time in the effective zone; `{\"discover\": \"<rule>\"}` previews a cron, RRULE, or one-shot timestamp/duration rule alongside the current time without persisting.",
    };

    readonly #env: NodeJS.ProcessEnv;
    readonly #scheduler: Scheduler;
    readonly #report: (message: string, cause: unknown) => void;
    #service: ReturnType<typeof validateConfiguration> | null = null;
    readonly #readAt: number;
    #handle: FunctionalityFamilyHandle | null = null;
    #environment: EnvironmentSeam | null = null;

    constructor(env: NodeJS.ProcessEnv = process.env, options: ScheduleFunctionalityOptions = {}) {
        this.#env = env;
        this.#report = options.report ?? ((message, cause) => { console.error(`${message}:`, cause); });
        this.#scheduler = new Scheduler({
            ...options,
            report: this.#report,
            settled: (workspaceId) => { this.#settled(workspaceId); },
            policy: () => schedulePolicy(this.#env),
        });
        this.scheme = new ScheduleResources(() => this.#handle);
        this.#readAt = this.#scheduler.now();
    }

    // {§schedule-residency} {§operator-config-workspace-settings} — operator-enforced workspace schedule policy.
    policy(): ApplicationSchedulePolicy | undefined {
        try {
            return schedulePolicy(this.#env);
        } catch {
            return undefined;
        }
    }

    #readPolicy(): ApplicationSchedulePolicy {
        try {
            return schedulePolicy(this.#env);
        } catch (cause) {
            if (!(cause instanceof ConfigurationError)) throw cause;
            throw failure(
                "configuration-invalid",
                503,
                `Schedule confinement policy is invalid: ${cause.message}`,
                { key: cause.key, retryable: false },
                cause,
            );
        }
    }

    #isHostOrigin(alias: string, definition: ScheduleDefinition, origin?: FunctionalityOrigin): boolean {
        if (origin !== undefined) return origin === "host";
        const entry = this.#service?.get(alias);
        return entry !== undefined && isDeepStrictEqual(entry.definition, definition);
    }

    async #assertMutationConfinement(
        alias: string,
        parsed: ParsedRule,
        workspaceId: number | undefined,
        nowMs: number,
    ): Promise<void> {
        const activePolicy = this.#readPolicy();
        if (activePolicy.minIntervalSeconds > 0) {
            const spacingMs = minimumRecurrenceSpacingMs(parsed, nowMs);
            if (spacingMs !== null && spacingMs < activePolicy.minIntervalSeconds * 1000) {
                throw new ScheduleFunctionalityError(
                    intervalForbiddenProblem(alias, spacingMs, activePolicy.minIntervalSeconds),
                );
            }
        }
        if (workspaceId !== undefined && (activePolicy.maxPerWorkspace > 0 || activePolicy.maxTotal > 0)) {
            await this.#scheduler.ensureLedger(workspaceId);
            const counts = this.#scheduler.activeTimedCounts(workspaceId, { excludeAlias: alias });
            if (activePolicy.maxPerWorkspace > 0 && counts.workspace + 1 > activePolicy.maxPerWorkspace) {
                throw new ScheduleFunctionalityError(
                    scheduleLimitProblem(alias, "workspace", activePolicy.maxPerWorkspace),
                );
            }
            if (activePolicy.maxTotal > 0 && counts.total + 1 > activePolicy.maxTotal) {
                throw new ScheduleFunctionalityError(scheduleLimitProblem(alias, "service"));
            }
        }
    }

    attach(handle: FunctionalityFamilyHandle, environment: EnvironmentSeam): void {
        this.#handle = handle;
        this.#environment = environment;
        const hasStore = environment.readWorkspaceModuleState !== undefined
            && environment.writeWorkspaceModuleState !== undefined;
        this.#scheduler.bindHost({
            ...(hasStore
                ? {
                    store: {
                        read: (workspaceId) => environment.readWorkspaceModuleState!(workspaceId, SCHEDULE_LEDGER_OWNER),
                        write: (workspaceId, state) => environment.writeWorkspaceModuleState!(workspaceId, SCHEDULE_LEDGER_OWNER, state),
                    },
                }
                : {}),
            ...(environment.lowerClientCalls === undefined
                ? {}
                : { lowerCalls: (calls, workspaceId) => environment.lowerClientCalls!(calls, workspaceId) }),
        });
    }

    get scheduler(): Scheduler {
        return this.#scheduler;
    }

    async available(): Promise<readonly FunctionalityServiceDefinition<ScheduleDefinition>[]> {
        this.#service ??= validateConfiguration(this.#env, this.#readAt);
        return [...this.#service].map(([alias, entry]) => ({ alias, ...entry }));
    }

    // {§schedule-rule} — the one place the time is told: on demand, alone or beside the rule it reads.
    async discover(query: FunctionalityDiscoverQuery, identity: FunctionalityIdentity): Promise<readonly FunctionalityCandidate[]> {
        const zone = await this.#zone(identity);
        assertZone(zone);
        const now = this.#scheduler.now();
        if (query.rule === undefined) {
            return [{
                summary: `now ${isoString(zoned(now, zone))}`,
                definition: {},
                provenance: { kind: "rule", source: zone },
            }];
        }
        const rule = query.rule;
        const parsed = this.#read(rule, zone, now);
        const preview = upcoming(parsed, now, previewOccurrences(this.#env)).map(isoString);
        const alias = isOneShotRule(parsed) ? "once" : parsed.rule.options().freq.toLowerCase();
        return [{
            alias,
            summary: [
                `now ${isoString(zoned(now, zone))}`,
                describeRule(parsed),
                preview.length === 0 ? "no occurrence ahead" : `next ${preview.join(", ")}`,
            ].join("; "),
            definition: { rule: parsed.text },
            provenance: { kind: "rule", source: rule },
        }];
    }

    async admit(input: unknown, identity: FunctionalityIdentity): Promise<FunctionalityAdmission<ScheduleDefinition>> {
        const params = isRecord(input) ? input : {};
        if (typeof params.alias !== "string") {
            throw failure("alias-required", 400, "schedule definition needs an alias.", { retryable: false });
        }
        const { alias, ...rest } = params;
        let definition: ScheduleDefinition;
        try {
            definition = readDefinition(rest);
        } catch (cause) {
            if (!(cause instanceof DefinitionError)) throw cause;
            const diag = cause.message.trim();
            throw failure(
                "definition-invalid",
                400,
                "The schedule definition is invalid.",
                {
                    ...(diag.length > 0 && diag !== "The schedule definition is invalid." ? { diagnostic: diag } : {}),
                    errors: cause.errors,
                    retryable: false,
                },
                cause,
            );
        }
        if (isScriptDefinition(definition) && this.#environment?.lowerClientCalls !== undefined) {
            await this.#environment.lowerClientCalls(
                definition.run,
                identity.workspaceId,
            );
        }
        const now = this.#scheduler.now();
        const zone = await this.#zone(identity);
        try {
            assertZone(zone);
        } catch (cause) {
            if (!(cause instanceof ScheduleRuleError)) throw cause;
            throw failure(cause.code, 400, cause.message, { retryable: false }, cause);
        }
        if (isUntimedRule(definition.rule)) {
            return { alias, definition, preparation: now };
        }
        const parsed = this.#read(definition.rule, zone, now);
        await this.#assertMutationConfinement(alias, parsed, identity.workspaceId, now);
        return { alias, definition: { ...definition, rule: parsed.text }, preparation: now };
    }

    async assertOperationAllowed(
        verb: "add" | "replace" | "enable" | "disable" | "remove",
        alias: string,
        current: { readonly origin: FunctionalityOrigin; readonly definition: ScheduleDefinition; readonly enabled: boolean } | undefined,
        identity: FunctionalityIdentity,
    ): Promise<void> {
        if (verb !== "enable" || current === undefined || current.origin === "host") return;
        if (isUntimedRule(current.definition.rule)) return;
        let parsed: ParsedRule;
        try {
            parsed = parseRule(current.definition.rule);
        } catch {
            return;
        }
        await this.#assertMutationConfinement(alias, parsed, identity.workspaceId, this.#scheduler.now());
    }

    async filterSyncableRules(
        workspaceId: number,
        candidates: ReadonlyArray<{ readonly alias: string; readonly definition?: unknown; readonly origin?: FunctionalityOrigin }>,
    ): Promise<Map<string, ScheduledRule>> {
        await this.#scheduler.ensureLedger(workspaceId);
        let activePolicy: ApplicationSchedulePolicy | null = null;
        let policyError: ConfigurationError | null = null;
        try {
            activePolicy = schedulePolicy(this.#env);
        } catch (cause) {
            if (!(cause instanceof ConfigurationError)) throw cause;
            policyError = cause;
            this.#report(`schedules in workspace ${workspaceId} with non-host origins remain disarmed`, cause.message);
        }
        const now = this.#scheduler.now();
        const otherTotal = this.#scheduler.activeTimedCounts(workspaceId, { excludeWorkspace: true }).total;
        let workspaceOpenTimed = 0;
        const rules = new Map<string, ScheduledRule>();
        for (const { alias, definition: raw, origin } of candidates) {
            let read: ScheduleDefinition;
            let parsed: ParsedRule | null;
            try {
                read = readDefinition(raw);
                parsed = isUntimedRule(read.rule) ? null : parseRule(read.rule);
            } catch (cause) {
                this.#report(`schedule '${alias}' in workspace ${workspaceId} is unreadable and stays disarmed`, cause);
                continue;
            }
            const effectiveOrigin: FunctionalityOrigin = this.#isHostOrigin(alias, read, origin)
                ? "host"
                : (origin ?? "workspace");
            if (effectiveOrigin !== "host" && parsed !== null) {
                if (policyError !== null) continue;
                if (activePolicy !== null && activePolicy.minIntervalSeconds > 0) {
                    const spacingMs = minimumRecurrenceSpacingMs(parsed, now);
                    if (spacingMs !== null && spacingMs < activePolicy.minIntervalSeconds * 1000) {
                        const forbidden = intervalForbiddenProblem(alias, spacingMs, activePolicy.minIntervalSeconds);
                        this.#report(`schedule '${alias}' in workspace ${workspaceId} stays disarmed: ${forbidden.detail}`, forbidden);
                        continue;
                    }
                }
                const rawLedger = this.#scheduler.ledgerEntry(workspaceId, alias);
                const status: ScheduleStatus = rawLedger !== undefined && rawLedger.definitionHash === hashDefinition(read)
                    ? rawLedger.status
                    : "open";
                if (status === "open" && activePolicy !== null && (activePolicy.maxPerWorkspace > 0 || activePolicy.maxTotal > 0)) {
                    const exceedsWorkspace = activePolicy.maxPerWorkspace > 0 && workspaceOpenTimed + 1 > activePolicy.maxPerWorkspace;
                    const exceedsTotal = !exceedsWorkspace && activePolicy.maxTotal > 0 && otherTotal + workspaceOpenTimed + 1 > activePolicy.maxTotal;
                    if (exceedsWorkspace || exceedsTotal) {
                        const exceeded = scheduleLimitProblem(alias, exceedsWorkspace ? "workspace" : "service", exceedsWorkspace ? activePolicy.maxPerWorkspace : undefined);
                        this.#report(`schedule '${alias}' in workspace ${workspaceId} stays disarmed: ${exceeded.detail}`, exceeded);
                        continue;
                    }
                    workspaceOpenTimed += 1;
                }
            }
            const catchup = read.catchup ?? defaultCatchup(parsed);
            rules.set(alias, { alias, definition: read, parsed, catchup, origin: effectiveOrigin });
        }
        return rules;
    }

    async prepare(preparation: FunctionalityPreparation<ScheduleDefinition, Snapshot>): Promise<FunctionalityPrepared<never, Snapshot>> {
        preparation.signal.throwIfAborted();
        const { workspaceId, previous } = preparation;
        const activePolicy = this.#readPolicy();
        await this.#scheduler.ensureLedger(workspaceId);
        let admission: { alias: string; at: number } | undefined;
        const [current] = preparation.admissions;
        if (current !== undefined) {
            const { alias, definition, preparation: at } = current;
            if (typeof at !== "number" || !Number.isFinite(at)) {
                throw new Error("Schedule admission has no valid preparation timestamp.");
            }
            if (!isDeepStrictEqual(previous?.rules.get(alias)?.definition, definition)) {
                admission = { alias, at };
            }
        }
        const defaultZone = await this.#zone({ workspaceId }).catch(() => "UTC");
        const rules = new Map<string, ScheduledRule>();
        const unavailable = new Map<string, string>();
        const stagedOutcomes = new Map<string, FunctionalityOutcome>();
        const now = this.#scheduler.now();
        const otherTotal = this.#scheduler.activeTimedCounts(workspaceId, { excludeWorkspace: true }).total;
        let workspaceOpenTimed = 0;

        // Preserve slots held by unchanged resident schedules before newly admitted or force-enabled aliases.
        const orderedEntries = [...preparation.enabled].toSorted(([leftAlias], [rightAlias]) => {
            const leftResident = previous !== null && previous.rules.has(leftAlias) && preparation.force !== leftAlias ? 0 : 1;
            const rightResident = previous !== null && previous.rules.has(rightAlias) && preparation.force !== rightAlias ? 0 : 1;
            if (leftResident !== rightResident) return leftResident - rightResident;
            return leftAlias.localeCompare(rightAlias);
        });

        for (const [alias, { definition: raw, origin }] of orderedEntries) {
            let definition: ScheduleDefinition;
            let parsed: ParsedRule | null = null;
            try {
                definition = readDefinition(raw);
                if (!isUntimedRule(definition.rule)) {
                    parsed = parseRule(definition.rule);
                }
            } catch (cause) {
                const text = JSON.stringify(raw);
                const fresh = previous?.unavailable.get(alias) !== text;
                const unreadable = problem("rule-invalid", 400, `The rule of '${alias}' is unreadable: ${messageOf(cause)}`, { alias, retryable: false });
                if (preparation.failure === "reject" && fresh) throw new ScheduleFunctionalityError(unreadable, cause);
                if (fresh) this.#report(`schedule '${alias}' unavailable in workspace ${workspaceId}`, cause);
                unavailable.set(alias, text);
                stagedOutcomes.set(alias, { state: "unavailable", problem: unreadable });
                continue;
            }
            const effectiveOrigin: FunctionalityOrigin = this.#isHostOrigin(alias, definition, origin)
                ? "host"
                : (origin ?? "workspace");
            const catchup = definition.catchup ?? defaultCatchup(parsed);

            const defHash = hashDefinition(definition);
            const rawLedger = this.#scheduler.ledgerEntry(workspaceId, alias);
            const ledger = rawLedger !== undefined && rawLedger.definitionHash === defHash && preparation.force !== alias
                ? rawLedger
                : undefined;

            if (ledger?.status === "fail" && ledger.problem !== undefined) {
                rules.set(alias, { alias, definition, parsed, catchup, origin: effectiveOrigin });
                unavailable.set(alias, parsed?.text ?? definition.rule);
                stagedOutcomes.set(alias, { state: "unavailable", problem: structuredClone(ledger.problem) });
                continue;
            }

            const status: ScheduleStatus = ledger?.status ?? "open";
            if (effectiveOrigin !== "host" && parsed !== null) {
                if (activePolicy.minIntervalSeconds > 0) {
                    const spacingMs = minimumRecurrenceSpacingMs(parsed, now);
                    if (spacingMs !== null && spacingMs < activePolicy.minIntervalSeconds * 1000) {
                        const marker = `interval:${activePolicy.minIntervalSeconds}:${parsed.text}`;
                        const fresh = previous?.unavailable.get(alias) !== marker || preparation.force === alias;
                        const forbidden = intervalForbiddenProblem(alias, spacingMs, activePolicy.minIntervalSeconds);
                        if (preparation.failure === "reject" && fresh) throw new ScheduleFunctionalityError(forbidden);
                        if (fresh) this.#report(`schedule '${alias}' unavailable in workspace ${workspaceId}: ${forbidden.detail}`, forbidden);
                        unavailable.set(alias, marker);
                        stagedOutcomes.set(alias, { state: "unavailable", problem: forbidden });
                        continue;
                    }
                }
                if (status === "open" && (activePolicy.maxPerWorkspace > 0 || activePolicy.maxTotal > 0)) {
                    const exceedsWorkspace = activePolicy.maxPerWorkspace > 0 && workspaceOpenTimed + 1 > activePolicy.maxPerWorkspace;
                    const exceedsTotal = !exceedsWorkspace && activePolicy.maxTotal > 0 && otherTotal + workspaceOpenTimed + 1 > activePolicy.maxTotal;
                    if (exceedsWorkspace || exceedsTotal) {
                        const scope = exceedsWorkspace ? "workspace" : "service";
                        const marker = `limit:${scope}:${exceedsWorkspace ? activePolicy.maxPerWorkspace : "total"}:${parsed.text}`;
                        const fresh = previous?.unavailable.get(alias) !== marker || preparation.force === alias;
                        const exceeded = scheduleLimitProblem(alias, scope, exceedsWorkspace ? activePolicy.maxPerWorkspace : undefined);
                        if (preparation.failure === "reject" && fresh) throw new ScheduleFunctionalityError(exceeded);
                        if (fresh) this.#report(`schedule '${alias}' unavailable in workspace ${workspaceId}: ${exceeded.detail}`, exceeded);
                        unavailable.set(alias, marker);
                        stagedOutcomes.set(alias, { state: "unavailable", problem: exceeded });
                        continue;
                    }
                    workspaceOpenTimed += 1;
                }
            }

            rules.set(alias, { alias, definition, parsed, catchup, origin: effectiveOrigin });
            const zone = parsed?.zone ?? defaultZone;
            const cursor = admission?.alias === alias
                ? admission.at
                : catchup && ledger !== undefined
                    ? (ledger.lastFiredAt ?? ledger.createdAt)
                    : now;
            const next = parsed === null || status === "done" ? null : nextOccurrence(parsed, cursor);
            const exhausted = parsed !== null && next === null;
            const text = parsed === null
                ? (definition.rule === "manual" ? "manual trigger" : "unscheduled single-shot obligation")
                : `${describeRule(parsed)}${next === null ? "; no future occurrences" : ""}`;

            stagedOutcomes.set(alias, {
                state: "active",
                detail: {
                    path: `schedule:///rules/${encodeURIComponent(alias)}`,
                    kind: isScriptDefinition(definition) ? "run" : "prompt",
                    status,
                    rule: parsed === null ? definition.rule : parsed.text,
                    zone,
                    text,
                    next: next === null ? null : isoString(next),
                    exhausted,
                    catchup,
                    lastFiredAt: ledger?.lastFiredAt != null ? isoString(zoned(ledger.lastFiredAt, zone)) : null,
                    doneAt: ledger?.doneAt != null ? isoString(zoned(ledger.doneAt, zone)) : null,
                    lastDoneAt: ledger?.lastDoneAt != null ? isoString(zoned(ledger.lastDoneAt, zone)) : null,
                    loopId: ledger?.loopId ?? null,
                    ...(definition.target === undefined ? {} : { target: definition.target }),
                    ...(!isScriptDefinition(definition) && definition.persona !== undefined ? { persona: definition.persona } : {}),
                },
            });
        }

        const outcomes = new Map<string, FunctionalityOutcome>();
        for (const alias of preparation.enabled.keys()) {
            const outcome = stagedOutcomes.get(alias);
            if (outcome !== undefined) outcomes.set(alias, outcome);
        }

        const snapshot: Snapshot = { rules, unavailable };
        return {
            documents: [],
            outcomes,
            snapshot,
            publish: () => undefined,
            commit: async () => {
                await this.#scheduler.sync(workspaceId, rules, { admission, force: preparation.force });
            },
            abort: async () => {},
        };
    }

    async teardown(_snapshot: Snapshot, _identity: WorkspaceCapabilityIdentity): Promise<void> {}

    async #zone(identity: FunctionalityIdentity): Promise<string> {
        const environment = this.#environment === null || identity.workspaceId === undefined
            ? this.#env
            : identity.sessionId === undefined
                ? (await this.#environment.readWorkspaceEnvironment(identity.workspaceId))(this.#env)
                : (await this.#environment.readSessionEnvironment(identity.workspaceId, identity.sessionId))(this.#env);
        const zone = environment.TZ;
        if (zone === undefined || zone.length === 0) {
            throw new Error("TZ is unset; @plurnk/plurnk-schedule declares its default in .env.defaults.");
        }
        try {
            assertZone(zone);
        } catch (cause) {
            if (!(cause instanceof ScheduleRuleError)) throw cause;
            throw failure(cause.code, 400, cause.message, { retryable: false }, cause);
        }
        return zone;
    }

    #read(text: string, zone: string, now: number): ParsedRule {
        try {
            return normalizeRule(text, zone, now);
        } catch (cause) {
            if (!(cause instanceof ScheduleRuleError)) throw cause;
            throw failure(cause.code, 400, cause.message, { retryable: false }, cause);
        }
    }

    #settled(workspaceId: number): void {
        const handle = this.#handle;
        if (handle === null) return;
        void handle.refresh({ workspaceId }, { gate: "none" }).catch((cause: unknown) => {
            if (cause instanceof Error && cause.name === "AbortError") return;
            this.#report(`schedule outcomes did not refresh for workspace ${workspaceId}`, cause);
        });
    }
}
