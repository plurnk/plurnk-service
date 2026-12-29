// {§schedule-residency}
import { readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { ConfigurationError, Knob, ResourceEnvironment } from "@plurnk/plurnk-meta";
import {
    Problems,
    type ApplicationSchedulePolicy,
    type FunctionalityProvenance,
    type ProblemDetails,
} from "@plurnk/plurnk-contracts";
import { readDefinition, isUntimedRule, DefinitionError, type ScheduleDefinition } from "./definition.ts";
import { assertZone, normalizeRule } from "./rules.ts";

const PREFIX = "PLURNK_SCHEDULE_";
const PREVIEW_OCCURRENCES = `${PREFIX}PREVIEW_OCCURRENCES`;
const MIN_INTERVAL_SEC = `${PREFIX}MIN_INTERVAL_SEC`;
const MAX_PER_WORKSPACE = `${PREFIX}MAX_PER_WORKSPACE`;
const MAX_TOTAL = `${PREFIX}MAX_TOTAL`;
const CONTROLS = ["PREVIEW_OCCURRENCES", "MIN_INTERVAL_SEC", "MAX_PER_WORKSPACE", "MAX_TOTAL"] as const;

let cachedEnvDefaults: Readonly<NodeJS.ProcessEnv> | null = null;

// {§schedule-residency} — reads this package's shipped `.env.defaults` panel directly (zero duplicated
// literals in TypeScript) and layers optional caller overrides for standalone / virtual-clock embedding.
export const scheduleEnvDefaults = (overrides?: NodeJS.ProcessEnv): NodeJS.ProcessEnv => {
    cachedEnvDefaults ??= Object.freeze({
        ...parseEnv(readFileSync(new URL("../.env.defaults", import.meta.url), "utf8")),
    });
    return overrides === undefined ? { ...cachedEnvDefaults } : { ...cachedEnvDefaults, ...overrides };
};

const parseJson = (key: string, value: string): unknown => {
    try {
        return JSON.parse(value);
    } catch (cause) {
        throw new ConfigurationError(key, `${key} is not JSON.`, { cause });
    }
};

// {§schedule-rule} — how many upcoming occurrences a reading of rule text shows.
export const previewOccurrences = (env: NodeJS.ProcessEnv): number => Knob.integer(PREVIEW_OCCURRENCES, 1, env);

// {§schedule-residency} — minimum consecutive spacing in seconds for non-host recurring rules (0 = unrestricted).
export const minIntervalSeconds = (env: NodeJS.ProcessEnv = process.env): number =>
    Knob.integer(MIN_INTERVAL_SEC, 0, env);

// {§schedule-residency} — maximum open timed non-host schedules per workspace (0 = unlimited).
export const maxSchedulesPerWorkspace = (env: NodeJS.ProcessEnv = process.env): number =>
    Knob.integer(MAX_PER_WORKSPACE, 0, env);

// {§schedule-residency} — maximum open timed non-host schedules across all unarchived workspaces (0 = unlimited).
export const maxSchedulesTotal = (env: NodeJS.ProcessEnv = process.env): number =>
    Knob.integer(MAX_TOTAL, 0, env);

// {§schedule-residency} — operator-enforced schedule confinement policy advertised to clients.
export const schedulePolicy = (env: NodeJS.ProcessEnv = process.env): ApplicationSchedulePolicy => ({
    minIntervalSeconds: minIntervalSeconds(env),
    maxPerWorkspace: maxSchedulesPerWorkspace(env),
    maxTotal: maxSchedulesTotal(env),
});

export const intervalForbiddenProblem = (
    alias: string,
    observedSpacingMs: number,
    requiredSeconds: number,
): ProblemDetails => {
    const observedIntervalSeconds = Math.floor(observedSpacingMs / 1000);
    return Problems.create(
        "schedule:functionality",
        "interval-forbidden",
        403,
        `Schedule '${alias}' recurs every ${observedIntervalSeconds}s, below the minimum interval of ${requiredSeconds}s.`,
        {
            stage: "schedule-functionality",
            alias,
            observedIntervalSeconds,
            minIntervalSeconds: requiredSeconds,
            retryable: false,
        },
    );
};

export const scheduleLimitProblem = (
    alias: string,
    scope: "workspace" | "service",
    workspaceLimit?: number,
): ProblemDetails => (scope === "workspace" && workspaceLimit !== undefined
    ? Problems.create(
        "schedule:functionality",
        "schedule-limit-exceeded",
        409,
        `Workspace active timed schedule limit (${workspaceLimit}) reached.`,
        {
            stage: "schedule-functionality",
            alias,
            scope: "workspace",
            limit: workspaceLimit,
            recovery: `Disable, complete, or remove an existing timed schedule before arming '${alias}'.`,
            retryable: false,
        },
    )
    : Problems.create(
        "schedule:functionality",
        "schedule-limit-exceeded",
        409,
        "Active timed schedule capacity is full.",
        {
            stage: "schedule-functionality",
            alias,
            scope: "service",
            recovery: `Disable, complete, or remove an existing timed schedule before arming '${alias}'.`,
            retryable: false,
        },
    ));

export interface ConfiguredScheduleEntry {
    readonly definition: ScheduleDefinition;
    readonly enabled: boolean;
    readonly posture?: "opt-in";
    readonly provenance: FunctionalityProvenance;
}

export const serviceDefinitions = (env: NodeJS.ProcessEnv): ReadonlyMap<string, ConfiguredScheduleEntry> => {
    const environment = new ResourceEnvironment(PREFIX, { controls: CONTROLS, settings: [] }, env);
    const definitions = new Map<string, ConfiguredScheduleEntry>();
    for (const [alias, { key, value }] of environment.definitions) {
        let definition: ScheduleDefinition;
        try {
            definition = readDefinition(parseJson(key, value));
        } catch (cause) {
            if (!(cause instanceof DefinitionError)) throw cause;
            throw new ConfigurationError(
                key,
                `${key} must be a schedule definition: {"target", "prompt", "rule"?}, {"run": [...], "rule"?}, or a declarative task definition.`,
                { cause },
            );
        }
        const posture = environment.posture(alias);
        definitions.set(alias, {
            definition,
            enabled: posture === "active",
            ...(posture === "opt-in" ? { posture: "opt-in" as const } : {}),
            provenance: { kind: "environment", source: key },
        });
    }
    return definitions;
};

export const validateConfiguration = (env: NodeJS.ProcessEnv = process.env, nowMs = Date.now()): ReturnType<typeof serviceDefinitions> => {
    const zone = env.TZ;
    if (zone === undefined || zone.length === 0) throw new Error("TZ is unset; @plurnk/plurnk-schedule declares its default in .env.defaults.");
    try {
        assertZone(zone);
    } catch (cause) {
        throw new ConfigurationError("TZ", "TZ must name a supported time zone.", { cause });
    }
    previewOccurrences(env);
    schedulePolicy(env);
    return new Map([...serviceDefinitions(env)].map(([alias, { definition, enabled, posture, provenance }]) => {
        const optIn = posture === "opt-in" ? { posture: "opt-in" as const } : {};
        if (isUntimedRule(definition.rule)) {
            return [alias, { definition, enabled, ...optIn, provenance }];
        }
        try {
            const parsed = normalizeRule(definition.rule, zone, nowMs);
            return [alias, { definition: { ...definition, rule: parsed.text }, enabled, ...optIn, provenance }];
        } catch (cause) {
            const key = `PLURNK_SCHEDULE_${alias.replaceAll("-", "_")}`;
            throw new ConfigurationError(key, `${key}: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
        }
    }));
};
