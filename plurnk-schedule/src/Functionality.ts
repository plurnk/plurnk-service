// {§schedule-family} {§schedule-ledger} {§schedule-principals} — scheduled obligations and actions
// as one workspace Functionality family named `schedule`.
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import {
    Problems,
    isRecord,
    type ApplicationSchedulePolicy,
    type FunctionalityAdmission,
    type FunctionalityCandidate,
    type FunctionalityDefinitionState,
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
    type ScheduleOutcomeDetail,
    type WorkspaceCapabilityIdentity,
} from "@plurnk/plurnk-contracts";
import { ConfigurationError } from "@plurnk/plurnk-meta";
import {
    intervalForbiddenProblem,
    previewOccurrences,
    scheduleEnvDefaults,
    scheduleLimitProblem,
    schedulePolicy,
    validateConfiguration,
} from "./config.ts";
import {
    DEFINITION_SCHEMA,
    DefinitionError,
    extractHookToolCalls,
    isDeclarativeDefinition,
    isPromptDefinition,
    isPureDeclarativeDefinition,
    isScriptDefinition,
    isTriggerMap,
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
    ScheduleFunctionalityError,
    assertStatusTransitionAllowed,
    principalMatches,
    resolveParticipantPrincipalUri,
    resolveScheduleAccess,
    type ScheduleAccess,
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
export const SCHEDULE_OCCURRENCE_KIND = "occurrence";
const SCHEDULE_LEDGER_OWNER = "@plurnk/plurnk-schedule/ledger";

// {§module-seam-slices} — the environment, call-lowering, action, and entry-persistence slices this family resolves under.
export type EnvironmentSeam = Pick<ModuleSetupSeam, "readWorkspaceEnvironment" | "readSessionEnvironment">
    & Partial<Pick<
        ModuleSetupSeam,
        | "lowerClientCalls"
        | "readWorkspaceModuleState"
        | "writeWorkspaceModuleState"
        | "readWorkspaceModuleEntry"
        | "listWorkspaceModuleEntries"
        | "writeWorkspaceModuleEntry"
        | "deleteWorkspaceModuleEntry"
        | "clearWorkspaceModuleEntries"
        | "registerModuleAction"
        | "invokeModuleAction"
    >>;

interface Snapshot {
    readonly rules: ReadonlyMap<string, ScheduledRule>;
    readonly unavailable: ReadonlyMap<string, string>;
}

export interface ScheduleFunctionalityOptions extends Omit<SchedulerOptions, "settled" | "retire"> {}

export {
    ScheduleFunctionalityError,
    assertStatusTransitionAllowed,
    principalMatches,
    resolveParticipantPrincipalUri,
    resolveScheduleAccess,
    type ScheduleAccess,
};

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

const requireParticipantPrincipalUri = (
    alias: string,
    identity: { readonly actor?: { readonly id?: string }; readonly sessionName?: string },
): string => {
    const uri = resolveParticipantPrincipalUri(identity);
    if (uri === undefined) {
        throw failure(
            "schedule-forbidden",
            403,
            "Participant actors require an authenticated actor identity.",
            { alias, retryable: false },
        );
    }
    return uri;
};

export default class ScheduleFunctionality implements FunctionalityAdapter<never, RuntimeSchemeFacet, ScheduleDefinition, Snapshot> {
    readonly scheme: ScheduleResources;
    readonly family = SCHEDULE_FAMILY;
    readonly namespaceOwner = SCHEDULE_OWNER;
    readonly scopes = ["workspace"] as const;
    readonly workspaceGate = "none" as const;
    readonly summary = 'List or manage scheduled and unscheduled obligations and actions (`rule`: "+30s", "0 9 * * *", ISO/RFC 5545, "once", "manual"; `discover: true` tells current time).';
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
    readonly listProperties: Readonly<Record<string, JsonSchema>> = Object.freeze({
        status: Object.freeze({
            type: "string",
            enum: ["open", "review", "done", "fail"],
            description: "Filter listed schedules and obligations by lifecycle status.",
        }),
        exhausted: Object.freeze({
            type: "boolean",
            description: "Filter listed schedules and obligations by whether future and active occurrences are exhausted.",
        }),
    });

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
            settled: (workspaceId) => this.#settled(workspaceId),
            retire: (workspaceId, alias) => this.#retire(workspaceId, alias),
            policy: () => schedulePolicy(this.#env),
        });
        this.scheme = new ScheduleResources(() => this.#handle);
        this.#readAt = this.#scheduler.now();
    }

    static withDefaults(
        overrides?: NodeJS.ProcessEnv,
        options: ScheduleFunctionalityOptions = {},
    ): ScheduleFunctionality {
        return new ScheduleFunctionality(scheduleEnvDefaults(overrides), options);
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
        const hasEntries = environment.listWorkspaceModuleEntries !== undefined
            && environment.writeWorkspaceModuleEntry !== undefined
            && environment.deleteWorkspaceModuleEntry !== undefined;
        this.#scheduler.bindHost({
            ...(hasStore
                ? {
                    store: {
                        read: (workspaceId) => environment.readWorkspaceModuleState!(workspaceId, SCHEDULE_LEDGER_OWNER),
                        write: (workspaceId, state) => environment.writeWorkspaceModuleState!(workspaceId, SCHEDULE_LEDGER_OWNER, state),
                    },
                }
                : {}),
            ...(hasEntries
                ? {
                    entries: {
                        list: (workspaceId) =>
                            environment.listWorkspaceModuleEntries!(workspaceId, SCHEDULE_OWNER, SCHEDULE_OCCURRENCE_KIND),
                        ...(environment.readWorkspaceModuleEntry === undefined
                            ? {}
                            : {
                                read: (workspaceId, alias) =>
                                    environment.readWorkspaceModuleEntry!(workspaceId, SCHEDULE_OWNER, SCHEDULE_OCCURRENCE_KIND, alias),
                            }),
                        write: (workspaceId, alias, value) =>
                            environment.writeWorkspaceModuleEntry!(workspaceId, SCHEDULE_OWNER, SCHEDULE_OCCURRENCE_KIND, alias, value),
                        delete: (workspaceId, alias) =>
                            environment.deleteWorkspaceModuleEntry!(workspaceId, SCHEDULE_OWNER, SCHEDULE_OCCURRENCE_KIND, alias),
                        ...(environment.clearWorkspaceModuleEntries === undefined
                            ? {}
                            : {
                                clear: (workspaceId) =>
                                    environment.clearWorkspaceModuleEntries!(workspaceId, SCHEDULE_OWNER, SCHEDULE_OCCURRENCE_KIND),
                            }),
                    },
                }
                : {}),
            ...(environment.lowerClientCalls === undefined
                ? {}
                : { lowerCalls: (calls, workspaceId) => environment.lowerClientCalls!(calls, workspaceId) }),
            ...(environment.invokeModuleAction === undefined
                ? {}
                : { invokeAction: (name, params, context) => environment.invokeModuleAction!(name, params, context) }),
        });
    }

    get scheduler(): Scheduler {
        return this.#scheduler;
    }

    matchesListFilter(
        item: FunctionalityDefinitionState,
        query: Readonly<Record<string, unknown>>,
    ): boolean {
        if (typeof query.status === "string") {
            if (item.state === "disabled") return false;
            const itemStatus = isRecord(item.detail) && typeof item.detail.status === "string"
                ? item.detail.status
                : "fail";
            if (itemStatus !== query.status) return false;
        }
        if (typeof query.exhausted === "boolean") {
            const itemExhausted = isRecord(item.detail) && item.detail.exhausted === true;
            if (itemExhausted !== query.exhausted) return false;
        }
        return true;
    }

    // {§schedule-principals} — non-admin participant actors and attenuated sessions view pure declarative obligations under `schedule:read`/`schedule:write`, or obligations they own or are assigned to.
    canViewDefinition(_alias: string, definition: ScheduleDefinition, identity: FunctionalityIdentity): boolean {
        if (identity.isAdmin !== false) return true;
        const access = resolveScheduleAccess(identity);
        if ((access === "read" || access === "write") && isPureDeclarativeDefinition(definition)) {
            return true;
        }
        const principalUri = resolveParticipantPrincipalUri(identity);
        if (principalUri === undefined) return false;
        return principalMatches(definition.owner, principalUri) || principalMatches(definition.assignee, principalUri);
    }

    // {§schedule-principals} — confine non-admin participant actors and attenuated sessions to pure declarative obligations under `schedule:write` or self-ownership.
    assertActionAllowed(
        verb: "add" | "replace" | "enable" | "disable" | "remove",
        alias: string,
        current: { readonly origin: FunctionalityOrigin; readonly definition: ScheduleDefinition; readonly enabled: boolean } | undefined,
        identity: FunctionalityIdentity,
        nextDefinition?: ScheduleDefinition,
    ): void {
        if (identity.isAdmin !== false) return;
        const access = resolveScheduleAccess(identity);
        if (nextDefinition !== undefined && !isPureDeclarativeDefinition(nextDefinition)) {
            throw failure(
                "schedule-execution-forbidden",
                403,
                "Participant actors may only author declarative obligations without prompt, run, or event-trigger payloads.",
                { alias, retryable: false },
            );
        }
        if (current !== undefined && !isPureDeclarativeDefinition(current.definition)) {
            throw failure(
                "schedule-execution-forbidden",
                403,
                "Participant actors cannot modify executable or trigger-bearing schedules.",
                { alias, retryable: false },
            );
        }
        if (access === "write") return;
        const principalUri = requireParticipantPrincipalUri(alias, identity);
        if (verb === "add" || verb === "replace") {
            if (nextDefinition?.owner !== undefined && !principalMatches(nextDefinition.owner, principalUri)) {
                throw failure(
                    "schedule-owner-forbidden",
                    403,
                    `Participant actors may only author obligations owned by their own ${principalUri.startsWith("session://") ? "session://<name>" : "acp://<id>"} identity.`,
                    { alias, retryable: false },
                );
            }
            if (current !== undefined && !principalMatches(current.definition.owner, principalUri)) {
                throw failure(
                    "schedule-owner-forbidden",
                    403,
                    `Participant actors may only author obligations owned by their own ${principalUri.startsWith("session://") ? "session://<name>" : "acp://<id>"} identity.`,
                    { alias, retryable: false },
                );
            }
            return;
        }
        if (current === undefined || !principalMatches(current.definition.owner, principalUri)) {
            throw failure(
                "schedule-owner-forbidden",
                403,
                `Participant actors may only modify obligations owned by their own ${principalUri.startsWith("session://") ? "session://<name>" : "acp://<id>"} identity.`,
                { alias, retryable: false },
            );
        }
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
        if (identity.isAdmin === false) {
            if (!isPureDeclarativeDefinition(definition)) {
                throw failure(
                    "schedule-execution-forbidden",
                    403,
                    "Participant actors may only author declarative obligations without prompt, run, or event-trigger payloads.",
                    { alias, retryable: false },
                );
            }
            const access = resolveScheduleAccess(identity);
            const principalUri = resolveParticipantPrincipalUri(identity);
            if (access === "write") {
                if (definition.owner === undefined && principalUri !== undefined) {
                    definition = { ...definition, owner: principalUri };
                }
            } else {
                const requiredUri = requireParticipantPrincipalUri(alias, identity);
                if (definition.owner !== undefined && !principalMatches(definition.owner, requiredUri)) {
                    throw failure(
                        "schedule-owner-forbidden",
                        403,
                        `Participant actors may only author obligations owned by their own ${requiredUri.startsWith("session://") ? "session://<name>" : "acp://<id>"} identity.`,
                        { alias, retryable: false },
                    );
                }
                if (definition.owner === undefined) {
                    definition = { ...definition, owner: requiredUri };
                }
            }
        }
        if (this.#environment?.lowerClientCalls !== undefined) {
            if (isScriptDefinition(definition)) {
                await this.#environment.lowerClientCalls(definition.run, identity.workspaceId);
            }
            for (const hookCalls of extractHookToolCalls(definition.on)) {
                await this.#environment.lowerClientCalls(hookCalls, identity.workspaceId);
            }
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
        const cursorAt = typeof identity.initiatedAt === "number"
            && Number.isFinite(identity.initiatedAt)
            && identity.initiatedAt < now
            ? identity.initiatedAt
            : now;
        return { alias, definition: { ...definition, rule: parsed.text }, preparation: cursorAt };
    }

    async assertOperationAllowed(
        verb: "add" | "replace" | "enable" | "disable" | "remove",
        alias: string,
        current: { readonly origin: FunctionalityOrigin; readonly definition: ScheduleDefinition; readonly enabled: boolean } | undefined,
        identity: FunctionalityIdentity,
    ): Promise<void> {
        this.assertActionAllowed(verb, alias, current, identity);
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
                const projected = this.#scheduler.projectedLedgerEntry(workspaceId, alias, { definition: read, parsed }, now);
                const status: ScheduleStatus = projected?.status ?? "open";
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

    async coldOutcomes(
        enabled: ReadonlyMap<string, { readonly definition: unknown; readonly origin?: FunctionalityOrigin }>,
        identity: FunctionalityIdentity,
    ): Promise<ReadonlyMap<string, FunctionalityOutcome>> {
        if (identity.workspaceId === undefined || enabled.size === 0) {
            return new Map();
        }
        const projected = await this.#projectOutcomes({
            workspaceId: identity.workspaceId,
            enabled,
            previous: null,
            failure: "publish-unavailable",
            reportFailures: false,
            tolerateInvalidPolicy: true,
        });
        return projected.outcomes;
    }

    async #projectOutcomes(options: {
        readonly workspaceId: number;
        readonly enabled: ReadonlyMap<string, { readonly definition: unknown; readonly origin?: FunctionalityOrigin }>;
        readonly previous: Snapshot | null;
        readonly failure: "publish-unavailable" | "reject";
        readonly force?: string;
        readonly admission?: { readonly alias: string; readonly at: number };
        readonly reportFailures: boolean;
        readonly tolerateInvalidPolicy: boolean;
    }): Promise<{
        readonly rules: Map<string, ScheduledRule>;
        readonly unavailable: Map<string, string>;
        readonly outcomes: Map<string, FunctionalityOutcome>;
    }> {
        const { workspaceId, previous } = options;
        let activePolicy: ApplicationSchedulePolicy | null = null;
        let policyProblem: ProblemDetails | null = null;
        try {
            activePolicy = this.#readPolicy();
        } catch (cause) {
            if (!options.tolerateInvalidPolicy || !(cause instanceof ScheduleFunctionalityError)) {
                throw cause;
            }
            policyProblem = cause.problem;
        }
        await this.#scheduler.ensureLedger(workspaceId);
        const defaultZone = await this.#zone({ workspaceId }).catch(() => "UTC");
        const rules = new Map<string, ScheduledRule>();
        const unavailable = new Map<string, string>();
        const stagedOutcomes = new Map<string, FunctionalityOutcome>();
        const now = this.#scheduler.now();
        const otherTotal = this.#scheduler.activeTimedCounts(workspaceId, { excludeWorkspace: true }).total;
        let workspaceOpenTimed = 0;

        // Preserve slots held by unchanged resident schedules before newly admitted or force-enabled aliases.
        const orderedEntries = [...options.enabled].toSorted(([leftAlias], [rightAlias]) => {
            const leftResident = previous !== null && previous.rules.has(leftAlias) && options.force !== leftAlias ? 0 : 1;
            const rightResident = previous !== null && previous.rules.has(rightAlias) && options.force !== rightAlias ? 0 : 1;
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
                if (options.failure === "reject" && fresh) throw new ScheduleFunctionalityError(unreadable, cause);
                if (options.reportFailures && fresh) this.#report(`schedule '${alias}' unavailable in workspace ${workspaceId}`, cause);
                unavailable.set(alias, text);
                stagedOutcomes.set(alias, { state: "unavailable", problem: unreadable });
                continue;
            }
            const effectiveOrigin: FunctionalityOrigin = this.#isHostOrigin(alias, definition, origin)
                ? "host"
                : (origin ?? "workspace");
            const catchup = definition.catchup ?? defaultCatchup(parsed);

            const ledger = options.force === alias
                ? undefined
                : this.#scheduler.projectedLedgerEntry(workspaceId, alias, { definition, parsed }, now);

            if (ledger?.status === "fail" && ledger.problem !== undefined) {
                rules.set(alias, { alias, definition, parsed, catchup, origin: effectiveOrigin });
                unavailable.set(alias, parsed?.text ?? definition.rule);
                stagedOutcomes.set(alias, { state: "unavailable", problem: structuredClone(ledger.problem) });
                continue;
            }

            const status: ScheduleStatus = ledger?.status ?? "open";
            if (effectiveOrigin !== "host" && parsed !== null) {
                if (policyProblem !== null) {
                    unavailable.set(alias, `policy:${parsed.text}`);
                    stagedOutcomes.set(alias, { state: "unavailable", problem: policyProblem });
                    continue;
                }
                if (activePolicy !== null && activePolicy.minIntervalSeconds > 0) {
                    const spacingMs = minimumRecurrenceSpacingMs(parsed, now);
                    if (spacingMs !== null && spacingMs < activePolicy.minIntervalSeconds * 1000) {
                        const marker = `interval:${activePolicy.minIntervalSeconds}:${parsed.text}`;
                        const fresh = previous?.unavailable.get(alias) !== marker || options.force === alias;
                        const forbidden = intervalForbiddenProblem(alias, spacingMs, activePolicy.minIntervalSeconds);
                        if (options.failure === "reject" && fresh) throw new ScheduleFunctionalityError(forbidden);
                        if (options.reportFailures && fresh) this.#report(`schedule '${alias}' unavailable in workspace ${workspaceId}: ${forbidden.detail}`, forbidden);
                        unavailable.set(alias, marker);
                        stagedOutcomes.set(alias, { state: "unavailable", problem: forbidden });
                        continue;
                    }
                }
                if (status === "open" && activePolicy !== null && (activePolicy.maxPerWorkspace > 0 || activePolicy.maxTotal > 0)) {
                    const exceedsWorkspace = activePolicy.maxPerWorkspace > 0 && workspaceOpenTimed + 1 > activePolicy.maxPerWorkspace;
                    const exceedsTotal = !exceedsWorkspace && activePolicy.maxTotal > 0 && otherTotal + workspaceOpenTimed + 1 > activePolicy.maxTotal;
                    if (exceedsWorkspace || exceedsTotal) {
                        const scope = exceedsWorkspace ? "workspace" : "service";
                        const marker = `limit:${scope}:${exceedsWorkspace ? activePolicy.maxPerWorkspace : "total"}:${parsed.text}`;
                        const fresh = previous?.unavailable.get(alias) !== marker || options.force === alias;
                        const exceeded = scheduleLimitProblem(alias, scope, exceedsWorkspace ? activePolicy.maxPerWorkspace : undefined);
                        if (options.failure === "reject" && fresh) throw new ScheduleFunctionalityError(exceeded);
                        if (options.reportFailures && fresh) this.#report(`schedule '${alias}' unavailable in workspace ${workspaceId}: ${exceeded.detail}`, exceeded);
                        unavailable.set(alias, marker);
                        stagedOutcomes.set(alias, { state: "unavailable", problem: exceeded });
                        continue;
                    }
                    workspaceOpenTimed += 1;
                }
            }

            rules.set(alias, { alias, definition, parsed, catchup, origin: effectiveOrigin });
            const zone = parsed?.zone ?? defaultZone;
            const pureDeclarative = isDeclarativeDefinition(definition) && !(isTriggerMap(definition.on) && definition.on.due !== undefined);
            const cursor = options.admission?.alias === alias && ledger === undefined
                ? options.admission.at
                : !pureDeclarative && catchup && ledger !== undefined
                    ? (ledger.lastFiredAt ?? ledger.createdAt)
                    : now;
            const terminalDone = status === "done" && (parsed === null || isOneShotRule(parsed));
            const next = parsed === null || terminalDone
                ? null
                : nextOccurrence(parsed, status === "done" ? Math.max(cursor, now) : cursor);
            const occurrence = ledger !== undefined
                ? ledger.occurrence
                : this.#scheduler.initialOccurrence({ definition, parsed }, now);
            const activeAllDayObligation =
                parsed !== null
                && parsed.allDay
                && occurrence !== null
                && (status === "open" || status === "review");
            const exhausted =
                (parsed !== null && next === null && !activeAllDayObligation)
                || (definition.rule === "once" && status === "done");
            const text = parsed === null
                ? (definition.rule === "manual" ? "manual trigger" : "unscheduled single-shot obligation")
                : `${describeRule(parsed)}${next === null ? "; no future occurrences" : ""}`;
            const kind = isScriptDefinition(definition)
                ? "run"
                : isPromptDefinition(definition)
                    ? "prompt"
                    : "task";
            const target = "target" in definition ? definition.target : undefined;

            const detail: ScheduleOutcomeDetail = {
                path: `schedule:///rules/${encodeURIComponent(alias)}`,
                kind,
                status,
                occurrence,
                rule: parsed === null ? definition.rule : parsed.text,
                zone,
                text,
                next: next === null ? null : isoString(next),
                exhausted,
                catchup,
                sticky: Boolean(definition.sticky),
                ...(definition.ephemeral === undefined ? {} : { ephemeral: definition.ephemeral }),
                lastFiredAt: ledger?.lastFiredAt != null ? isoString(zoned(ledger.lastFiredAt, zone)) : null,
                reviewAt: ledger?.reviewAt != null ? isoString(zoned(ledger.reviewAt, zone)) : null,
                doneAt: ledger?.doneAt != null ? isoString(zoned(ledger.doneAt, zone)) : null,
                lastDoneAt: ledger?.lastDoneAt != null ? isoString(zoned(ledger.lastDoneAt, zone)) : null,
                loopId: ledger?.loopId ?? null,
                ...(definition.title === undefined ? {} : { title: definition.title }),
                ...(definition.description === undefined ? {} : { description: definition.description }),
                ...(definition.owner === undefined ? {} : { owner: definition.owner }),
                ...(definition.assignee === undefined ? {} : { assignee: definition.assignee }),
                ...(target === undefined ? {} : { target }),
                ...(!isScriptDefinition(definition) && definition.persona !== undefined ? { persona: definition.persona } : {}),
            };
            stagedOutcomes.set(alias, {
                state: "active",
                detail,
            });
        }

        const outcomes = new Map<string, FunctionalityOutcome>();
        for (const alias of options.enabled.keys()) {
            const outcome = stagedOutcomes.get(alias);
            if (outcome !== undefined) outcomes.set(alias, outcome);
        }

        return { rules, unavailable, outcomes };
    }

    async prepare(preparation: FunctionalityPreparation<ScheduleDefinition, Snapshot>): Promise<FunctionalityPrepared<never, Snapshot>> {
        preparation.signal.throwIfAborted();
        const { workspaceId, previous } = preparation;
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
        const { rules, unavailable, outcomes } = await this.#projectOutcomes({
            workspaceId,
            enabled: preparation.enabled,
            previous,
            failure: preparation.failure,
            ...(preparation.force === undefined ? {} : { force: preparation.force }),
            ...(admission === undefined ? {} : { admission }),
            reportFailures: true,
            tolerateInvalidPolicy: false,
        });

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

    async resolveZone(identity: FunctionalityIdentity): Promise<string> {
        return this.#zone(identity);
    }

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

    async #settled(workspaceId: number): Promise<void> {
        const handle = this.#handle;
        if (handle === null) return;
        try {
            await handle.refresh({ workspaceId }, { gate: "none" });
        } catch (cause) {
            if (cause instanceof Error && cause.name === "AbortError") return;
            this.#report(`schedule outcomes did not refresh for workspace ${workspaceId}`, cause);
        }
    }

    async #retire(workspaceId: number, alias: string): Promise<void> {
        try {
            if (this.#environment?.invokeModuleAction !== undefined) {
                await this.#environment.invokeModuleAction(
                    "workspace.schedule.remove",
                    { alias },
                    { scope: "workspace", workspaceId },
                );
                return;
            }
            if (this.#handle !== null) {
                await this.#handle.invoke("remove", { alias }, { workspaceId }, "action");
            }
        } catch (cause) {
            if (cause instanceof Error && cause.name === "AbortError") return;
            const extracted = Problems.fromError(cause);
            if (extracted !== null && extracted.status === 404) return;
            this.#report(`ephemeral schedule '${alias}' could not retire in workspace ${workspaceId}`, cause);
        }
    }
}
