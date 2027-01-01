// {§schedule-delivery} {§schedule-ledger} {§schedule-principals} {§schedule-triggers} — armed timers,
// `(canonicalRule, sticky)` keyed occurrence ledger (`open` | `review` | `done` | `fail`), calendar
// window rollover, bilateral `session://<owner>` review wakeups, durable `on` URI event triggers,
// `xyz.plurnk.schedule.changed` Watch notifications, and deterministic `_plurnk` step execution.
import {
    MAX_TIMER_MS,
    Problems,
    extractExteriorActorId,
    isRecord,
    normalizeSessionCapabilityScope,
    resolveExecutionStreamTarget,
    sessionScheduleAccess,
    summarizeExecutionChannels,
    type ApplicationActionContext,
    type ApplicationSchedulePolicy,
    type DaemonNotificationEvent,
    type DaemonNotificationPayloadMap,
    type EntryReadResult,
    type ExteriorActorProfile,
    type FunctionalityOrigin,
    type LogEntryWire,
    type PlurnkStatement,
    type ProblemDetails,
    type ScheduleChangeEvent,
    type ScheduleChangedNotification,
    type ScheduleStatus,
    type ScheduledStepReceipt,
} from "@plurnk/plurnk-contracts";
import { ConfigurationError } from "@plurnk/plurnk-meta";
import { createHash } from "node:crypto";
import { posix as posixPath } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { SchemeResult } from "@plurnk/plurnk-schemes";
import { intervalForbiddenProblem, scheduleLimitProblem } from "./config.ts";
import {
    extractTriggerEvents,
    isDeclarativeDefinition,
    isHookScriptAction,
    isPromptDefinition,
    isPureDeclarativeDefinition,
    isScriptDefinition,
    isTriggerMap,
    targetSessionName,
    type ScheduleDefinition,
    type ScheduleHookAction,
    type ScheduledToolCall,
} from "./definition.ts";
import {
    endOfCalendarDayMs,
    formatCalendarDate,
    isOneShotRule,
    latestOnOrBefore,
    minimumRecurrenceSpacingMs,
    nextOccurrence,
    occurrenceKey,
    zoned,
    type ParsedRule,
} from "./rules.ts";

export type { ScheduleStatus, ScheduledStepReceipt };

export class ScheduleFunctionalityError extends Error {
    readonly problem: ProblemDetails;

    constructor(problem: ProblemDetails, cause?: unknown) {
        super(problem.detail, cause === undefined ? undefined : { cause });
        this.name = "ScheduleFunctionalityError";
        this.problem = problem;
    }
}

const functionalityProblem = (
    code: string,
    status: number,
    detail: string,
    extensions: Readonly<Record<string, unknown>> = {},
): ProblemDetails => Problems.create("schedule:functionality", code, status, detail, {
    stage: "schedule-functionality",
    ...extensions,
});

const functionalityFailure = (
    code: string,
    status: number,
    detail: string,
    extensions: Readonly<Record<string, unknown>> = {},
    cause?: unknown,
): ScheduleFunctionalityError =>
    new ScheduleFunctionalityError(functionalityProblem(code, status, detail, extensions), cause);

export type ScheduleAccess = "none" | "read" | "write";

export const resolveScheduleAccess = (identity: {
    readonly scheduleAccess?: ScheduleAccess;
    readonly scopes?: readonly string[];
}): ScheduleAccess => {
    if (identity.scheduleAccess !== undefined) {
        return identity.scheduleAccess;
    }
    if (identity.scopes !== undefined) {
        const normalized = normalizeSessionCapabilityScope(identity.scopes);
        if (normalized.ok) {
            return sessionScheduleAccess(normalized.scope);
        }
    }
    return "none";
};

export const resolveParticipantPrincipalUri = (identity: {
    readonly actor?: { readonly id?: string };
    readonly sessionName?: string;
}): string | undefined => {
    const actorId = identity.actor?.id;
    if (typeof actorId === "string" && actorId.length > 0) {
        return `acp://${encodeURIComponent(actorId)}`;
    }
    const sessionName = identity.sessionName;
    if (typeof sessionName === "string" && sessionName.length > 0) {
        return `session://${sessionName}`;
    }
    return undefined;
};

export const principalMatches = (
    candidateUri: string | undefined,
    callerUri: string,
): boolean => {
    if (candidateUri === undefined) return false;
    if (candidateUri === callerUri) return true;
    const candidateActor = extractExteriorActorId(candidateUri);
    const callerActor = extractExteriorActorId(callerUri);
    return typeof candidateActor === "string" && candidateActor.length > 0 && candidateActor === callerActor;
};

export const assertStatusTransitionAllowed = (
    alias: string,
    rule: ScheduledRule | undefined,
    priorStatus: ScheduleStatus,
    targetStatus: ScheduleStatus,
    caller?: ScheduleCallerContext,
): void => {
    if (caller?.isAdmin !== false) return;
    const access = resolveScheduleAccess(caller);
    const callerUri = resolveParticipantPrincipalUri(caller);
    if (access !== "write" && callerUri === undefined) {
        throw functionalityFailure(
            "schedule-forbidden",
            403,
            "Participant actors require an authenticated actor identity.",
            { alias, retryable: false },
        );
    }
    if (rule === undefined) {
        throw functionalityFailure(
            "not-found",
            404,
            `Schedule '${alias}' does not exist or is disabled in this workspace.`,
            { alias, retryable: false },
        );
    }
    if (access === "write") {
        if (!isPureDeclarativeDefinition(rule.definition)) {
            throw functionalityFailure(
                "schedule-execution-forbidden",
                403,
                "Participant actors cannot transition executable or trigger-bearing schedules.",
                { alias, retryable: false },
            );
        }
        return;
    }
    const isOwner = callerUri !== undefined && principalMatches(rule.definition.owner, callerUri);
    const isAssignee = callerUri !== undefined && principalMatches(rule.definition.assignee, callerUri);
    if (!isOwner && !isAssignee) {
        if (access === "read" && isPureDeclarativeDefinition(rule.definition)) {
            throw functionalityFailure(
                "schedule-transition-forbidden",
                403,
                `Read-only schedule capability cannot transition '${alias}'.`,
                { alias, retryable: false },
            );
        }
        throw functionalityFailure(
            "not-found",
            404,
            `Schedule '${alias}' does not exist or is disabled in this workspace.`,
            { alias, retryable: false },
        );
    }
    if (!isPureDeclarativeDefinition(rule.definition)) {
        throw functionalityFailure(
            "schedule-execution-forbidden",
            403,
            "Participant actors cannot transition executable or trigger-bearing schedules.",
            { alias, retryable: false },
        );
    }
    if (isAssignee && !isOwner) {
        if (targetStatus !== "open" && targetStatus !== "review") {
            throw functionalityFailure(
                "schedule-transition-forbidden",
                403,
                `Assignee '${callerUri}' may only transition '${alias}' to 'open' or 'review'.`,
                { alias, retryable: false },
            );
        }
        if (priorStatus !== "open" && priorStatus !== "review") {
            throw functionalityFailure(
                "schedule-transition-forbidden",
                403,
                `Assignee '${callerUri}' cannot reopen settled '${priorStatus}' obligation '${alias}'.`,
                { alias, retryable: false },
            );
        }
    }
};

export interface ScheduledRule {
    readonly alias: string;
    readonly definition: ScheduleDefinition;
    readonly parsed: ParsedRule | null;
    readonly catchup: boolean;
    readonly origin?: FunctionalityOrigin;
}

export interface ScheduleLedgerEntry {
    readonly definitionHash: string;
    readonly executionHash?: string;
    readonly createdAt: number;
    readonly status: ScheduleStatus;
    readonly occurrence: string | null;
    readonly lastFiredAt: number | null;
    readonly reviewAt: number | null;
    readonly doneAt: number | null;
    readonly lastDoneAt: number | null;
    readonly loopId: number | null;
    readonly problem?: ProblemDetails;
}

export interface ScheduleStateStore {
    read(workspaceId: number): Promise<unknown>;
    write(workspaceId: number, state: unknown): Promise<void>;
}

export interface ScheduleEntryStore {
    list(workspaceId: number): Promise<readonly { readonly key: string; readonly value: unknown }[]>;
    read?(workspaceId: number, alias: string): Promise<{ readonly key: string; readonly value: unknown } | null>;
    write(workspaceId: number, alias: string, value: unknown): Promise<unknown>;
    delete(workspaceId: number, alias: string): Promise<boolean>;
    clear?(workspaceId: number): Promise<number>;
}

export type ModuleActionInvoker = (
    name: string,
    params: Readonly<Record<string, unknown>>,
    context: ApplicationActionContext,
) => Promise<unknown>;

export type ClientCallLowerer = (
    calls: readonly ScheduledToolCall[],
    workspaceId?: number,
) => Promise<readonly PlurnkStatement[]>;

export interface ScheduleCallerContext {
    readonly actor?: ExteriorActorProfile;
    readonly sessionName?: string;
    readonly isAdmin?: boolean;
    readonly scheduleAccess?: ScheduleAccess;
    readonly scopes?: readonly string[];
}

export interface DeliveryPort {
    listSessions(
        workspaceId: number,
        query?: { readonly archived?: boolean },
    ): Promise<readonly { readonly id: number; readonly name: string; readonly archivedAt?: string | null }[]>;
    createSession?(args: {
        readonly workspaceId: number;
        readonly name: string;
        readonly persona?: string;
    }): Promise<{ readonly sessionId: number; readonly sessionName: string }>;
    runLoop(args: {
        readonly workspaceId: number;
        readonly sessionId: number;
        readonly prompt: string;
        readonly source: string;
        readonly kind?: "message" | "event";
        readonly actor?: ExteriorActorProfile;
        readonly outputSchema?: Readonly<Record<string, unknown>>;
    }): Promise<unknown>;
    dispatchClientAction?(args: {
        readonly workspaceId: number;
        readonly actor: string;
        readonly statements: PlurnkStatement[];
        readonly onLoop?: (loop: { readonly sessionId: number; readonly loopId: number }) => void;
    }): Promise<readonly { readonly status: number; readonly loopId?: number; readonly problem?: ProblemDetails; readonly [key: string]: unknown }[]>;
    readLog?(args: {
        readonly workspaceId: number;
        readonly sessionId: number;
        readonly loopId?: number;
        readonly limit?: number;
    }): Promise<readonly LogEntryWire[]>;
    readEntry?(args: {
        readonly workspaceId: number;
        readonly sessionId?: number;
        readonly target: string;
        readonly channel?: string;
        readonly offset?: number;
    }): Promise<EntryReadResult>;
    readStreams?(args: {
        readonly workspaceId: number;
        readonly sessionId: number;
    }): Promise<readonly { readonly target: string; readonly channels: readonly { readonly state: string }[] }[]>;
    emitNotification?<E extends DaemonNotificationEvent>(
        workspaceId: number | null,
        event: E,
        data: DaemonNotificationPayloadMap[E],
    ): void;
    invokeModuleAction?: ModuleActionInvoker;
}

export interface SchedulerTimers {
    set(callback: () => void, delayMs: number): unknown;
    clear(handle: unknown): void;
}

export interface SchedulerOptions {
    readonly clock?: () => number;
    readonly timers?: SchedulerTimers;
    readonly report?: (message: string, cause: unknown) => void;
    // Called after every delivery attempt or status transition settles, so the family can republish its outcomes.
    readonly settled?: (workspaceId: number, alias: string) => Promise<void> | void;
    // Called when a non-host `ephemeral: true` schedule reaches permanent terminal retirement.
    readonly retire?: (workspaceId: number, alias: string) => Promise<void> | void;
    // Optional confinement policy reader enforced when reopening timed non-host schedules and pacing event triggers.
    readonly policy?: () => ApplicationSchedulePolicy;
}

export interface ScheduleFailure {
    readonly definition: ScheduleDefinition;
    readonly problem: ProblemDetails;
}

interface Armed {
    readonly workspaceId: number;
    readonly rule: ScheduledRule;
    readonly dueMs: number;
    readonly kind: "due" | "expiry";
    readonly event: string;
    handle: unknown;
    delivering: boolean;
}

interface DeliveryOutcome {
    readonly settled: boolean;
    readonly loopId: number | null;
    readonly results?: readonly ScheduledStepReceipt[];
}

interface TriggerEventContext {
    readonly triggerUri: string;
    readonly summary: string;
    readonly causalChain: ReadonlySet<string>;
}

interface CoalescedTrigger {
    readonly workspaceId: number;
    readonly alias: string;
    readonly dueMs: number;
    handle: unknown;
    context: TriggerEventContext;
}

interface InFlightLoopRecord {
    readonly alias: string;
    readonly settleStatus: boolean;
    readonly causalChain?: ReadonlySet<string>;
}

interface McpEventWatchSpec {
    readonly server: string;
    readonly event: string;
    readonly query: Readonly<Record<string, string>>;
    readonly canonicalTarget: string;
}

type ParsedEventTrigger =
    | {
        readonly kind: "mcp-event";
        readonly raw: string;
        readonly server: string;
        readonly event: string;
        readonly canonicalTarget: string;
        readonly rawTarget: string;
        readonly query: Readonly<Record<string, string>>;
    }
    | {
        readonly kind: "workspace-entry";
        readonly raw: string;
        readonly glob: string;
    }
    | {
        readonly kind: "schedule-status";
        readonly raw: string;
        readonly aliasGlob: string;
        readonly state: ScheduleStatus;
    }
    | {
        readonly kind: "file";
        readonly raw: string;
        readonly glob: string;
    };

interface StreamConcludedWaiter {
    readonly workspaceId: number;
    readonly sessionId: number;
    readonly target: string;
    readonly resolve: (result: Readonly<Record<string, unknown>> | null) => void;
}

export class ScheduleDeliveryError extends Error {
    readonly problem: ProblemDetails;

    constructor(problem: ProblemDetails, cause?: unknown) {
        super(problem.detail, cause === undefined ? undefined : { cause });
        this.name = "ScheduleDeliveryError";
        this.problem = problem;
    }
}

const DIAGNOSTIC_LIMIT = 512;
const PREVIEW_LIMIT = 512;
const RECENT_CONCLUDED_LIMIT = 256;
const LEDGER_VERSION = 1;
const RESERVED_INTERNAL_SCHEMES = new Set([
    "workspace",
    "schedule",
    "file",
    "session",
    "message",
    "log",
    "exec",
    "ops",
    "plurnk",
    "skill",
    "persona",
    "acp",
]);

const key = (workspaceId: number, alias: string): string => `${workspaceId}:${alias}`;
const streamKey = (workspaceId: number, sessionId: number, target: string): string => `${workspaceId}:${sessionId}:${target}`;

const boundedPreview = (raw: string): string | undefined => {
    const trimmed = raw.trim();
    if (trimmed.length === 0) return undefined;
    return trimmed.length <= PREVIEW_LIMIT ? trimmed : `${trimmed.slice(0, PREVIEW_LIMIT - 1)}…`;
};

const previewOfResult = (result: Readonly<Record<string, unknown>>): string | undefined => {
    if (typeof result.content === "string") return boundedPreview(result.content);
    if (typeof result.body === "string") return boundedPreview(result.body);
    if (typeof result.detail === "string") return boundedPreview(result.detail);
    if (result.results !== undefined) return boundedPreview(JSON.stringify(result.results));
    return undefined;
};

const logUriOf = (row: LogEntryWire | undefined): string | undefined => {
    if (row === undefined) return undefined;
    const loopSeq = row.loopSeq;
    const turnSeq = row.turnSeq;
    const sequence = row.sequence;
    const op = typeof row.op === "string" && row.op.length > 0 ? `/${row.op.toLowerCase()}` : "";
    if (typeof loopSeq === "number" && typeof turnSeq === "number" && typeof sequence === "number") {
        return `log:///${loopSeq}/${turnSeq}/${sequence}${op}`;
    }
    return undefined;
};

export const hashDefinition = (definition: ScheduleDefinition): string =>
    createHash("sha256").update(JSON.stringify(definition)).digest("hex");

// {§schedule-ledger} — continuity identity keyed strictly by `(canonicalRule, sticky)`.
export const temporalContinuityHash = (canonicalRule: string, sticky = false): string =>
    createHash("sha256").update(JSON.stringify([canonicalRule, sticky])).digest("hex");

export const executionPayloadHash = (definition: ScheduleDefinition): string =>
    createHash("sha256")
        .update(JSON.stringify(
            isScriptDefinition(definition)
                ? ["run", definition.run, definition.target ?? null]
                : isPromptDefinition(definition)
                    ? ["prompt", definition.target, definition.prompt, definition.persona ?? null, definition.outputSchema ?? null]
                    : ["task", isTriggerMap(definition.on) ? definition.on.due ?? null : null],
        ))
        .digest("hex");

const canonicalRuleText = (rule: { readonly definition: ScheduleDefinition; readonly parsed: ParsedRule | null }): string =>
    rule.parsed === null ? rule.definition.rule : rule.parsed.text;

const continuityHashOfRule = (rule: { readonly definition: ScheduleDefinition; readonly parsed: ParsedRule | null }): string =>
    temporalContinuityHash(canonicalRuleText(rule), Boolean(rule.definition.sticky));

export const matchesContinuity = (
    entry: ScheduleLedgerEntry,
    rule: { readonly definition: ScheduleDefinition; readonly parsed: ParsedRule | null },
): boolean => {
    const expected = continuityHashOfRule(rule);
    return entry.definitionHash === expected || entry.definitionHash === hashDefinition(rule.definition);
};

export const currentWindowOccurrence = (
    rule: { readonly definition: ScheduleDefinition; readonly parsed: ParsedRule | null },
    nowMs: number,
): { readonly key: string | null; readonly windowMs: number | null } => {
    if (rule.parsed === null) {
        return {
            key: rule.definition.rule === "once" ? "once" : "manual",
            windowMs: null,
        };
    }
    const latest = latestOnOrBefore(rule.parsed, nowMs);
    if (latest === null) return { key: null, windowMs: null };
    const currentKey = occurrenceKey(rule.parsed, latest);
    if (rule.parsed.allDay && rule.definition.sticky !== true) {
        if (nowMs >= endOfCalendarDayMs(currentKey, rule.parsed.zone)) {
            return { key: null, windowMs: null };
        }
    }
    return {
        key: currentKey,
        windowMs: latest.epochMilliseconds,
    };
};

// {§schedule-ledger} — advance an obligation's active window at `nowMs` according to `sticky` and day-end expiry.
export const advanceWindowEntry = (
    entry: ScheduleLedgerEntry,
    rule: { readonly definition: ScheduleDefinition; readonly parsed: ParsedRule | null },
    nowMs: number,
): { readonly entry: ScheduleLedgerEntry; readonly changed: boolean } => {
    const { key: currentKey, windowMs } = currentWindowOccurrence(rule, nowMs);
    if (rule.parsed === null) {
        if (entry.occurrence === null && currentKey !== null) {
            return { entry: { ...entry, occurrence: currentKey }, changed: true };
        }
        return { entry, changed: false };
    }
    if (entry.status === "fail") return { entry, changed: false };

    if (
        rule.parsed.allDay
        && rule.definition.sticky !== true
        && currentKey === null
        && entry.occurrence !== null
        && (entry.status === "open" || entry.status === "review")
        && nowMs >= endOfCalendarDayMs(entry.occurrence, rule.parsed.zone)
    ) {
        return {
            entry: {
                ...entry,
                status: "open",
                occurrence: null,
                reviewAt: null,
                doneAt: null,
                problem: undefined,
            },
            changed: true,
        };
    }

    if (isOneShotRule(rule.parsed)) {
        if (entry.occurrence === null && currentKey !== null) {
            if (entry.status === "done") {
                return {
                    entry: {
                        ...entry,
                        status: "open",
                        occurrence: currentKey,
                        reviewAt: null,
                        doneAt: null,
                        problem: undefined,
                    },
                    changed: true,
                };
            }
            return { entry: { ...entry, occurrence: currentKey }, changed: true };
        }
        return { entry, changed: false };
    }
    if (currentKey === null) return { entry, changed: false };
    if (entry.occurrence === null) {
        if (entry.status === "done") {
            return {
                entry: {
                    ...entry,
                    status: "open",
                    occurrence: currentKey,
                    reviewAt: null,
                    doneAt: null,
                    problem: undefined,
                },
                changed: true,
            };
        }
        return { entry: { ...entry, occurrence: currentKey }, changed: true };
    }
    if (currentKey === entry.occurrence) return { entry, changed: false };

    if (entry.status === "done") {
        if (entry.doneAt !== null && windowMs !== null && windowMs <= entry.doneAt) {
            return { entry, changed: false };
        }
        return {
            entry: {
                ...entry,
                status: "open",
                occurrence: currentKey,
                reviewAt: null,
                doneAt: null,
                problem: undefined,
            },
            changed: true,
        };
    }

    // `entry.status` is `"open"` or `"review"` across a window boundary.
    if (rule.definition.sticky === true) {
        return { entry, changed: false };
    }
    return {
        entry: {
            ...entry,
            status: "open",
            occurrence: currentKey,
            reviewAt: null,
            doneAt: null,
            problem: undefined,
        },
        changed: true,
    };
};

const isScheduleStatus = (value: string): value is ScheduleStatus =>
    value === "open" || value === "review" || value === "done" || value === "fail";

const parseEventTrigger = (raw: string): ParsedEventTrigger | null => {
    const trimmed = raw.trim();
    if (trimmed.length === 0) return null;
    if (!trimmed.includes("://")) {
        return {
            kind: "file",
            raw: trimmed,
            glob: trimmed.replace(/^\.\/+/u, ""),
        };
    }
    const wsMatch = /^workspace:\/\/\/([^?#]+)$/u.exec(trimmed);
    if (wsMatch !== null) {
        return {
            kind: "workspace-entry",
            raw: trimmed,
            glob: wsMatch[1],
        };
    }
    const schedMatch = /^schedule:\/\/\/(?:rules\/)?([^?#]+)#(open|review|done|fail)$/u.exec(trimmed);
    if (schedMatch !== null && isScheduleStatus(schedMatch[2])) {
        let aliasGlob = schedMatch[1];
        try {
            aliasGlob = decodeURIComponent(aliasGlob);
        } catch {
            // Retain raw glob if percent sequence is literal.
        }
        return {
            kind: "schedule-status",
            raw: trimmed,
            aliasGlob,
            state: schedMatch[2],
        };
    }
    const mcpMatch = /^([a-z][a-z0-9-]*):\/\/\/events\/([^?#]+)(?:\?([^#]*))?$/u.exec(trimmed);
    if (mcpMatch !== null && !RESERVED_INTERNAL_SCHEMES.has(mcpMatch[1])) {
        const server = mcpMatch[1];
        const rawTopic = mcpMatch[2];
        let eventName = rawTopic;
        try {
            eventName = decodeURIComponent(rawTopic);
        } catch {
            // Retain raw topic on malformed escape.
        }
        const query: Record<string, string> = {};
        if (mcpMatch[3] !== undefined && mcpMatch[3].length > 0) {
            for (const [k, v] of new URLSearchParams(mcpMatch[3])) {
                query[k] = v;
            }
        }
        return {
            kind: "mcp-event",
            raw: trimmed,
            server,
            event: eventName,
            canonicalTarget: `${server}:///events/${encodeURIComponent(eventName)}`,
            rawTarget: `${server}:///events/${rawTopic}`,
            query,
        };
    }
    return null;
};

const matchesGlobSafe = (candidate: string, pattern: string): boolean => {
    try {
        return posixPath.matchesGlob(candidate, pattern);
    } catch {
        return candidate === pattern;
    }
};

const parseStoredLedgerEntry = (item: unknown): ScheduleLedgerEntry | null => {
    if (!isRecord(item) || typeof item.definitionHash !== "string" || typeof item.createdAt !== "number") {
        return null;
    }
    const status: ScheduleStatus =
        item.status === "review" || item.status === "done" || item.status === "fail"
            ? item.status
            : "open";
    const itemProblem = Problems.fromError({ problem: item.problem });
    return {
        definitionHash: item.definitionHash,
        ...(typeof item.executionHash === "string" ? { executionHash: item.executionHash } : {}),
        createdAt: item.createdAt,
        status,
        occurrence: typeof item.occurrence === "string" ? item.occurrence : null,
        lastFiredAt: typeof item.lastFiredAt === "number" ? item.lastFiredAt : null,
        reviewAt: typeof item.reviewAt === "number" ? item.reviewAt : null,
        doneAt: typeof item.doneAt === "number" ? item.doneAt : null,
        lastDoneAt: typeof item.lastDoneAt === "number" ? item.lastDoneAt : null,
        loopId: typeof item.loopId === "number" ? item.loopId : null,
        ...(itemProblem === null ? {} : { problem: itemProblem }),
    };
};

const hasExecutionPayload = (definition: ScheduleDefinition): boolean =>
    isPromptDefinition(definition)
    || isScriptDefinition(definition)
    || (isTriggerMap(definition.on) && definition.on.due !== undefined);

const isTimeout = (handle: unknown): handle is NodeJS.Timeout =>
    typeof handle === "object" && handle !== null && "refresh" in handle;

const SYSTEM_TIMERS: SchedulerTimers = Object.freeze({
    set: (callback: () => void, delayMs: number): unknown => setTimeout(callback, delayMs).unref(),
    clear: (handle: unknown): void => { if (isTimeout(handle)) clearTimeout(handle); },
});

const problem = (
    code: string,
    status: number,
    detail: string,
    extensions: Readonly<Record<string, unknown>> = {},
): ProblemDetails =>
    Problems.create("schedule:delivery", code, status, detail, { stage: "schedule-delivery", ...extensions });

const isRetryableStatus = (status: number): boolean =>
    status === 408 || status === 425 || status === 429 || (status >= 500 && status !== 501 && status !== 505 && status !== 510 && status !== 511);

const isShutdownCancellation = (cause: unknown, closing: boolean): boolean => {
    if (closing) return true;
    const extracted = Problems.fromError(cause);
    return extracted !== null && extracted.status === 499 && extracted.reason === "daemon_stopping";
};

const problemOf = (alias: string, cause: unknown): ProblemDetails => {
    const existing = Problems.fromError(cause);
    if (existing !== null) return existing;
    const status = isRecord(cause) && typeof cause.status === "number" ? cause.status : undefined;
    return problem(
        "delivery-failed",
        502,
        `Delivering the scheduled item '${alias}' failed.`,
        {
            alias,
            diagnostic: (cause instanceof Error ? cause.message : String(cause)).slice(0, DIAGNOSTIC_LIMIT),
            retryable: status === undefined ? !(cause instanceof TypeError || cause instanceof RangeError || cause instanceof SyntaxError) : isRetryableStatus(status),
        },
    );
};

export const isScheduleExhausted = (args: {
    readonly definition: ScheduleDefinition;
    readonly parsed: ParsedRule | null;
    readonly status: ScheduleStatus;
    readonly occurrence: string | null;
    readonly cursorMs: number;
    readonly nowMs: number;
}): boolean => {
    const { definition, parsed, status, occurrence, cursorMs, nowMs } = args;
    if (definition.rule === "manual") return false;
    if (definition.rule === "once") return status === "done";
    if (parsed === null) return false;
    const terminalDone = status === "done" && isOneShotRule(parsed);
    const next = terminalDone
        ? null
        : nextOccurrence(parsed, status === "done" ? Math.max(cursorMs, nowMs) : cursorMs);
    if (next !== null) return false;
    if (status === "review") return false;
    if (status === "open" && occurrence !== null && (parsed.allDay || definition.sticky === true)) {
        return false;
    }
    return true;
};

const isTerminalObligation = (rule: ScheduledRule, nowMs: number): boolean => {
    if (rule.definition.rule === "manual") return false;
    if (rule.definition.rule === "once") return true;
    if (rule.parsed === null) return true;
    if (isOneShotRule(rule.parsed)) return true;
    return nextOccurrence(rule.parsed, nowMs) === null;
};

const pendingEphemeralAllDayRetirementMs = (
    rule: ScheduledRule,
    entry: ScheduleLedgerEntry | undefined,
    nowMs: number,
): number | null => {
    if (
        rule.definition.ephemeral !== true
        || rule.origin === "host"
        || rule.parsed === null
        || !rule.parsed.allDay
        || entry?.status !== "done"
        || !isTerminalObligation(rule, nowMs)
    ) {
        return null;
    }
    const doneAtDay = entry.doneAt !== null
        ? formatCalendarDate(zoned(entry.doneAt, rule.parsed.zone))
        : null;
    const doneDay = doneAtDay !== null && entry.occurrence !== null
        ? (doneAtDay >= entry.occurrence ? doneAtDay : entry.occurrence)
        : (doneAtDay ?? entry.occurrence);
    if (doneDay === null) return nowMs;
    return endOfCalendarDayMs(doneDay, rule.parsed.zone);
};

const shouldRetireEphemeral = (
    rule: ScheduledRule,
    entry: ScheduleLedgerEntry | undefined,
    nowMs: number,
): boolean => {
    if (rule.definition.ephemeral !== true || rule.origin === "host" || rule.definition.rule === "manual") {
        return false;
    }
    const status: ScheduleStatus = entry?.status ?? "open";
    if (status === "fail" || status === "review") return false;
    if (status === "done") {
        if (!isTerminalObligation(rule, nowMs)) return false;
        const allDayExpiryMs = pendingEphemeralAllDayRetirementMs(rule, entry, nowMs);
        if (allDayExpiryMs !== null && nowMs < allDayExpiryMs) return false;
        return true;
    }
    if (rule.parsed === null || rule.definition.sticky === true) return false;
    if (nextOccurrence(rule.parsed, nowMs) !== null) return false;
    if (rule.parsed.allDay) {
        return currentWindowOccurrence(rule, nowMs).key === null;
    }
    if (hasExecutionPayload(rule.definition) && rule.catchup) {
        const catchupCursor = entry?.lastFiredAt ?? entry?.createdAt;
        if (catchupCursor !== undefined && nextOccurrence(rule.parsed, catchupCursor) !== null) {
            return false;
        }
    }
    return true;
};

export default class Scheduler {
    readonly #clock: () => number;
    readonly #timers: SchedulerTimers;
    readonly #report: (message: string, cause: unknown) => void;
    readonly #settled: (workspaceId: number, alias: string) => Promise<void> | void;
    readonly #retire: ((workspaceId: number, alias: string) => Promise<void> | void) | null;
    readonly #policy: (() => ApplicationSchedulePolicy) | null;
    readonly #armed = new Map<string, Armed>();
    readonly #coalescedTriggers = new Map<string, CoalescedTrigger>();
    readonly #rules = new Map<number, Map<string, ScheduledRule>>();
    readonly #knownRules = new Map<number, Map<string, ScheduledRule>>();
    readonly #ledgers = new Map<number, Map<string, ScheduleLedgerEntry>>();
    readonly #loadedWorkspaces = new Set<number>();
    readonly #inFlightLoops = new Map<string, InFlightLoopRecord>();
    readonly #runningAliases = new Set<string>();
    readonly #activeCausalChains = new Map<string, ReadonlySet<string>>();
    readonly #mcpWatches = new Map<number, Map<string, McpEventWatchSpec>>();
    readonly #streamOffsets = new Map<string, number>();
    readonly #pending = new Set<Promise<void>>();
    readonly #recentConcluded = new Map<string, Readonly<Record<string, unknown>> | null>();
    readonly #streamWaiters = new Set<StreamConcludedWaiter>();
    #store: ScheduleStateStore | null = null;
    #entries: ScheduleEntryStore | null = null;
    #lowerCalls: ClientCallLowerer | null = null;
    #invokeAction: ModuleActionInvoker | null = null;
    #port: DeliveryPort | null = null;
    #emittingScheduleNotification = false;
    #serial: Promise<void> = Promise.resolve();
    #closing = false;
    readonly #settlementErrors: unknown[] = [];

    constructor(options: SchedulerOptions = {}) {
        this.#clock = options.clock ?? Date.now;
        this.#timers = options.timers ?? SYSTEM_TIMERS;
        this.#report = options.report ?? ((message, cause) => { console.error(`${message}:`, cause); });
        this.#settled = options.settled ?? (() => {});
        this.#retire = options.retire ?? null;
        this.#policy = options.policy ?? null;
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
        if (this.#mcpWatches.size > 0) {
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
        const entryKey = streamKey(workspaceId, sessionId, target);
        this.#recentConcluded.set(entryKey, result);
        if (this.#recentConcluded.size > RECENT_CONCLUDED_LIMIT) {
            const oldest = this.#recentConcluded.keys().next().value;
            if (oldest !== undefined) this.#recentConcluded.delete(oldest);
        }
        for (const waiter of [...this.#streamWaiters]) {
            if (waiter.workspaceId === workspaceId && waiter.sessionId === sessionId && waiter.target === target) {
                this.#streamWaiters.delete(waiter);
                waiter.resolve(result);
            }
        }
    }

    #exclusive<T>(run: () => Promise<T>): Promise<T> {
        const result = this.#serial.then(run);
        this.#serial = result.then(() => {}, () => {});
        return result;
    }

    async close(): Promise<void> {
        this.#closing = true;
        for (const waiter of [...this.#streamWaiters]) {
            this.#streamWaiters.delete(waiter);
            waiter.resolve(null);
        }
        await this.#serial;
        for (const { handle } of this.#armed.values()) if (handle !== null) this.#timers.clear(handle);
        this.#armed.clear();
        for (const { handle } of this.#coalescedTriggers.values()) if (handle !== null) this.#timers.clear(handle);
        this.#coalescedTriggers.clear();

        if (this.#invokeAction !== null && this.#mcpWatches.size > 0) {
            const unwatches: Promise<unknown>[] = [];
            for (const [workspaceId, watches] of this.#mcpWatches) {
                for (const spec of watches.values()) {
                    unwatches.push(
                        this.#invokeAction(
                            "workspace.mcp.events.watch",
                            {
                                server: spec.server,
                                event: spec.event,
                                ...(Object.keys(spec.query).length > 0 ? { query: spec.query } : {}),
                                unwatch: true,
                            },
                            { scope: "workspace", workspaceId },
                        ).catch(() => undefined),
                    );
                }
            }
            await Promise.allSettled(unwatches);
        }
        this.#mcpWatches.clear();
        this.#streamOffsets.clear();
        this.#rules.clear();
        this.#knownRules.clear();
        this.#ledgers.clear();
        this.#loadedWorkspaces.clear();
        this.#recentConcluded.clear();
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
            .toSorted();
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
            || this.#streamWaiters.size > 0;
        let earliestDueMs: number | null = null;
        for (const armed of this.#armed.values()) {
            if (armed.delivering || !this.#requiresUnattendedWake(armed)) continue;
            if (earliestDueMs === null || armed.dueMs < earliestDueMs) {
                earliestDueMs = armed.dueMs;
            }
        }
        for (const coalesced of this.#coalescedTriggers.values()) {
            if (earliestDueMs === null || coalesced.dueMs < earliestDueMs) {
                earliestDueMs = coalesced.dueMs;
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
            this.#matchScheduleStatusTriggers(workspaceId, payload, chain);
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
        this.#matchScheduleStatusTriggers(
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

    // {§schedule-triggers} — re-arm MCP event watches when `xyz.plurnk.functionality.changed` fires for `family === "mcp"`.
    rearmMcpWatches(workspaceId: number | null): void {
        if (this.#closing || this.#invokeAction === null) return;
        const invoker = this.#invokeAction;
        const work = (async () => {
            for (const [wsId, watches] of this.#mcpWatches) {
                if (workspaceId !== null && wsId !== workspaceId) continue;
                for (const spec of watches.values()) {
                    await invoker(
                        "workspace.mcp.events.watch",
                        {
                            server: spec.server,
                            event: spec.event,
                            ...(Object.keys(spec.query).length > 0 ? { query: spec.query } : {}),
                        },
                        { scope: "workspace", workspaceId: wsId },
                    ).catch(() => undefined);
                }
            }
        })().finally(() => {
            this.#pending.delete(work);
        });
        this.#pending.add(work);
    }

    #reconcileMcpWatches(workspaceId: number, rules: ReadonlyMap<string, ScheduledRule>): void {
        const desired = new Map<string, McpEventWatchSpec>();
        for (const rule of rules.values()) {
            for (const raw of extractTriggerEvents(rule.definition.on)) {
                const parsed = parseEventTrigger(raw);
                if (parsed?.kind !== "mcp-event") continue;
                const sortedQuery = Object.fromEntries(
                    Object.entries(parsed.query).toSorted(([a], [b]) => a.localeCompare(b)),
                );
                const watchKey = JSON.stringify([parsed.server, parsed.event, sortedQuery]);
                if (!desired.has(watchKey)) {
                    desired.set(watchKey, {
                        server: parsed.server,
                        event: parsed.event,
                        query: sortedQuery,
                        canonicalTarget: parsed.canonicalTarget,
                    });
                }
            }
        }
        const previous = this.#mcpWatches.get(workspaceId) ?? new Map<string, McpEventWatchSpec>();
        if (desired.size === 0) {
            this.#mcpWatches.delete(workspaceId);
        } else {
            this.#mcpWatches.set(workspaceId, desired);
        }
        if (this.#invokeAction === null) return;
        const toUnwatch: McpEventWatchSpec[] = [];
        for (const [watchKey, spec] of previous) {
            if (!desired.has(watchKey)) toUnwatch.push(spec);
        }
        const toWatch: McpEventWatchSpec[] = [];
        for (const [watchKey, spec] of desired) {
            if (!previous.has(watchKey)) toWatch.push(spec);
        }
        if (toUnwatch.length === 0 && toWatch.length === 0) return;

        // Run outside `sync()` so `invokeModuleAction` never contends with the coordinator's exclusive workspace gate.
        const work = (async () => {
            await Promise.resolve();
            if (this.#closing) return;
            const invoker = this.#invokeAction;
            if (invoker === null) return;
            for (const spec of toUnwatch) {
                await invoker(
                    "workspace.mcp.events.watch",
                    {
                        server: spec.server,
                        event: spec.event,
                        ...(Object.keys(spec.query).length > 0 ? { query: spec.query } : {}),
                        unwatch: true,
                    },
                    { scope: "workspace", workspaceId },
                ).catch(() => undefined);
            }
            for (const spec of toWatch) {
                if (this.#closing) return;
                await invoker(
                    "workspace.mcp.events.watch",
                    {
                        server: spec.server,
                        event: spec.event,
                        ...(Object.keys(spec.query).length > 0 ? { query: spec.query } : {}),
                    },
                    { scope: "workspace", workspaceId },
                ).catch(() => undefined);
            }
        })().finally(() => {
            this.#pending.delete(work);
        });
        this.#pending.add(work);
    }

    // {§schedule-triggers} — match `xyz.plurnk.workspace.file-changed` against relative file glob triggers.
    onWorkspaceFileChanged(workspaceId: number, paths: readonly string[], changeEvent = "write"): void {
        if (this.#closing || paths.length === 0) return;
        const wsRules = this.#rules.get(workspaceId);
        if (wsRules === undefined || wsRules.size === 0) return;
        const normalizedPaths = paths.map((p) => p.replace(/^\.\/+/u, ""));
        for (const [alias, rule] of wsRules) {
            if (!hasExecutionPayload(rule.definition)) continue;
            for (const raw of extractTriggerEvents(rule.definition.on)) {
                const parsed = parseEventTrigger(raw);
                if (parsed?.kind !== "file") continue;
                const matchedPath = normalizedPaths.find((candidate) => matchesGlobSafe(candidate, parsed.glob));
                if (matchedPath !== undefined) {
                    this.#scheduleEventTrigger(workspaceId, alias, {
                        triggerUri: parsed.raw,
                        summary: `file=${matchedPath} event=${changeEvent}`,
                        causalChain: new Set([alias]),
                    });
                    break;
                }
            }
        }
    }

    // {§schedule-triggers} — match `xyz.plurnk.workspace.entry-changed` against `workspace:///<glob>` triggers.
    onWorkspaceEntryChanged(workspaceId: number, target: string, changeEvent = "write"): void {
        if (this.#closing || !target.startsWith("workspace:///")) return;
        const wsRules = this.#rules.get(workspaceId);
        if (wsRules === undefined || wsRules.size === 0) return;
        const entryPath = target.slice("workspace:///".length).split(/[?#]/u, 1)[0] ?? "";
        if (entryPath.length === 0) return;
        for (const [alias, rule] of wsRules) {
            if (!hasExecutionPayload(rule.definition)) continue;
            for (const raw of extractTriggerEvents(rule.definition.on)) {
                const parsed = parseEventTrigger(raw);
                if (parsed?.kind !== "workspace-entry") continue;
                if (matchesGlobSafe(entryPath, parsed.glob)) {
                    this.#scheduleEventTrigger(workspaceId, alias, {
                        triggerUri: parsed.raw,
                        summary: `target=${target} event=${changeEvent}`,
                        causalChain: new Set([alias]),
                    });
                    break;
                }
            }
        }
    }

    // {§schedule-triggers} — match `xyz.plurnk.schedule.changed` (`event === "status"`) against `schedule:///rules/<glob>#<state>`.
    #matchScheduleStatusTriggers(
        workspaceId: number,
        payload: Pick<ScheduleChangedNotification, "alias" | "event" | "status" | "occurrence">,
        parentChain: ReadonlySet<string>,
    ): void {
        if (this.#closing || payload.event !== "status") return;
        const wsRules = this.#rules.get(workspaceId);
        if (wsRules === undefined || wsRules.size === 0) return;
        for (const [alias, rule] of wsRules) {
            if (alias === payload.alias) continue;
            if (parentChain.has(alias)) continue;
            if (!hasExecutionPayload(rule.definition)) continue;
            for (const raw of extractTriggerEvents(rule.definition.on)) {
                const parsed = parseEventTrigger(raw);
                if (parsed?.kind !== "schedule-status") continue;
                if (parsed.state !== payload.status) continue;
                if (matchesGlobSafe(payload.alias, parsed.aliasGlob)) {
                    const nextChain = new Set(parentChain);
                    nextChain.add(payload.alias);
                    nextChain.add(alias);
                    this.#scheduleEventTrigger(workspaceId, alias, {
                        triggerUri: parsed.raw,
                        summary: `schedule=${payload.alias} status=${payload.status}${payload.occurrence ? ` occurrence=${payload.occurrence}` : ""}`,
                        causalChain: nextChain,
                    });
                    break;
                }
            }
        }
    }

    // {§schedule-triggers} — match `<server>:///events/<topic>[?k=v]` passive NDJSON appends on `stream/event`.
    onRuntimeStreamEvent(
        workspaceId: number,
        params: {
            readonly target: string;
            readonly channel: string;
            readonly sessionId?: number;
            readonly contentLength?: number;
            readonly content?: string;
        },
    ): void {
        if (this.#closing) return;
        const wsRules = this.#rules.get(workspaceId);
        if (wsRules === undefined || wsRules.size === 0) return;

        // Fast pre-check: only read the passive stream when at least one schedule watches `params.target`.
        const matchingCandidates: Array<{
            readonly alias: string;
            readonly trigger: Extract<ParsedEventTrigger, { readonly kind: "mcp-event" }>;
        }> = [];
        for (const [alias, rule] of wsRules) {
            if (!hasExecutionPayload(rule.definition)) continue;
            for (const raw of extractTriggerEvents(rule.definition.on)) {
                const parsed = parseEventTrigger(raw);
                if (parsed?.kind !== "mcp-event") continue;
                if (params.target === parsed.canonicalTarget || params.target === parsed.rawTarget) {
                    matchingCandidates.push({ alias, trigger: parsed });
                }
            }
        }
        if (matchingCandidates.length === 0) return;

        const work = (async () => {
            const offsetKey = `${workspaceId}:${params.target}:${params.channel}`;
            let chunk = "";
            if (this.#port?.readEntry !== undefined) {
                let prevOffset = this.#streamOffsets.get(offsetKey) ?? 0;
                if (params.contentLength !== undefined && params.contentLength < prevOffset) {
                    prevOffset = 0;
                }
                const res = await this.#port.readEntry({
                    workspaceId,
                    ...(params.sessionId !== undefined ? { sessionId: params.sessionId } : {}),
                    target: params.target,
                    channel: params.channel,
                    offset: prevOffset,
                });
                if (res.status === 200 && res.entry !== null) {
                    const ch = res.entry.channels[params.channel] ?? Object.values(res.entry.channels)[0];
                    if (ch !== undefined) {
                        if (ch.contentOffset === prevOffset) {
                            chunk = ch.content;
                        } else if ((ch.contentOffset ?? 0) < prevOffset) {
                            chunk = Array.from(ch.content).slice(prevOffset - (ch.contentOffset ?? 0)).join("");
                        } else {
                            chunk = ch.content;
                        }
                        this.#streamOffsets.set(offsetKey, ch.contentLength);
                    }
                }
            } else if (params.content !== undefined) {
                chunk = params.content;
            }

            if (chunk.trim().length === 0) return;
            const payloads: Record<string, unknown>[] = [];
            for (const rawLine of chunk.split(/\r?\n/u)) {
                const trimmed = rawLine.trim();
                if (trimmed.length === 0) continue;
                try {
                    const parsedLine: unknown = JSON.parse(trimmed);
                    if (isRecord(parsedLine)) payloads.push(parsedLine);
                } catch {
                    // Ignore malformed non-JSON line on stream.
                }
            }
            if (payloads.length === 0) return;

            const triggeredAliases = new Set<string>();
            for (const { alias, trigger } of matchingCandidates) {
                if (triggeredAliases.has(alias)) continue;
                const queryEntries = Object.entries(trigger.query);
                const matchedPayload = payloads.findLast((payload) =>
                    queryEntries.every(([k, expectedVal]) => {
                        const direct = payload[k];
                        const nested = isRecord(payload.data) ? payload.data[k] : undefined;
                        const actual = direct !== undefined ? direct : nested;
                        return (typeof actual === "string" || typeof actual === "number" || typeof actual === "boolean")
                            && String(actual) === expectedVal;
                    }),
                );
                if (matchedPayload !== undefined) {
                    triggeredAliases.add(alias);
                    const preview = boundedPreview(JSON.stringify(matchedPayload)) ?? "{}";
                    this.#scheduleEventTrigger(workspaceId, alias, {
                        triggerUri: trigger.raw,
                        summary: `target=${params.target} payload=${preview}`,
                        causalChain: new Set([alias]),
                    });
                }
            }
        })()
            .catch((cause: unknown) => {
                this.#report(`MCP event trigger read failed for '${params.target}' in workspace ${workspaceId}`, cause);
            })
            .finally(() => {
                this.#pending.delete(work);
            });
        this.#pending.add(work);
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

    #scheduleEventTrigger(workspaceId: number, alias: string, context: TriggerEventContext): void {
        if (this.#closing) return;
        const entryKey = key(workspaceId, alias);
        const now = this.#clock();
        const minIntervalMs = this.#minIntervalMs();
        const lastFiredAt = this.#ledgers.get(workspaceId)?.get(alias)?.lastFiredAt ?? null;
        const nextAllowedAt = minIntervalMs > 0 && lastFiredAt !== null ? lastFiredAt + minIntervalMs : now;
        const inFlight = this.#isAliasInFlight(workspaceId, alias);

        if (now < nextAllowedAt || (inFlight && minIntervalMs > 0)) {
            const existing = this.#coalescedTriggers.get(entryKey);
            if (existing !== undefined) {
                existing.context = context;
                return;
            }
            const dueMs = Math.max(nextAllowedAt, now + (inFlight ? minIntervalMs : 0));
            const coalesced: CoalescedTrigger = {
                workspaceId,
                alias,
                dueMs,
                handle: null,
                context,
            };
            this.#coalescedTriggers.set(entryKey, coalesced);
            coalesced.handle = this.#timers.set(
                () => {
                    const current = this.#coalescedTriggers.get(entryKey);
                    if (current !== coalesced) return;
                    this.#coalescedTriggers.delete(entryKey);
                    this.#fireEventTrigger(workspaceId, alias, coalesced.context);
                },
                Math.max(0, Math.min(dueMs - now, MAX_TIMER_MS)),
            );
            return;
        }

        if (inFlight) {
            // 409 already-running recursion/concurrency rail: coalesce/skip overlapping event delivery.
            return;
        }
        this.#fireEventTrigger(workspaceId, alias, context);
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
                    this.#scheduleEventTrigger(workspaceId, alias, context);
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
                    outcome = await this.#deliver(workspaceId, rule, context);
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
        return this.#exclusive(async () => {
            await this.ensureLedger(workspaceId);
            const ledger = this.#ledgers.get(workspaceId)!;
            const prevKnown = this.#knownRules.get(workspaceId);
            this.#rules.set(workspaceId, new Map(rules));
            if (options.preserveLedger === true) {
                this.#knownRules.delete(workspaceId);
            } else {
                this.#knownRules.set(workspaceId, new Map(rules));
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
                        await this.#deletePersistedEntry(workspaceId, alias);
                        dirtyLegacy = true;
                        const coalesced = this.#coalescedTriggers.get(key(workspaceId, alias));
                        if (coalesced !== undefined) {
                            if (coalesced.handle !== null) this.#timers.clear(coalesced.handle);
                            this.#coalescedTriggers.delete(key(workspaceId, alias));
                        }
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
                for (const [cKey, coalesced] of [...this.#coalescedTriggers]) {
                    if (coalesced.workspaceId === workspaceId) {
                        if (coalesced.handle !== null) this.#timers.clear(coalesced.handle);
                        this.#coalescedTriggers.delete(cKey);
                    }
                }
            }

            const now = this.#clock();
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
                    await this.#persistEntry(workspaceId, alias, freshEntry);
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
                        await this.#persistEntry(workspaceId, alias, current);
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
            if (dirtyLegacy && this.#entries === null) {
                await this.#persistLegacyLedger(workspaceId);
            }

            this.#reconcileMcpWatches(workspaceId, rules);

            for (const [entryKey, armed] of this.#armed) {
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
                if (keepArmed) {
                    continue;
                }
                if (armed.handle !== null) this.#timers.clear(armed.handle);
                this.#armed.delete(entryKey);
            }

            const dueEphemeralRetirements: string[] = [];
            for (const rule of rules.values()) {
                const entryKey = key(workspaceId, rule.alias);
                const state = ledger.get(rule.alias);
                if (state === undefined || state.status === "fail") continue;
                if (
                    options.preserveLedger !== true
                    && options.admission?.alias !== rule.alias
                    && this.#canRetireNow(workspaceId, rule.alias)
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
                if (this.#armed.has(entryKey)) continue;
                const pureDeclarative = isDeclarativeDefinition(rule.definition) && !hasExecutionPayload(rule.definition);
                const cursor = options.admission?.alias === rule.alias && newlyResetAliases.has(rule.alias)
                    ? options.admission.at
                    : !pureDeclarative && rule.catchup
                        ? (state.lastFiredAt ?? state.createdAt)
                        : state.lastFiredAt !== null
                            ? Math.max(now, state.lastFiredAt)
                            : now;
                this.#arm(workspaceId, rule, cursor);
            }

            // Evict disarmed archived or empty workspaces from RAM once persisted in SQLite (#1579).
            if (rules.size === 0 && (options.preserveLedger === true || ledger.size === 0)) {
                this.#rules.delete(workspaceId);
                this.#ledgers.delete(workspaceId);
                this.#loadedWorkspaces.delete(workspaceId);
            }

            for (const item of pendingNotifications) {
                this.#emitScheduleChanged(workspaceId, item.alias, item.event, item.entry, item.definition);
            }
            if (dueEphemeralRetirements.length > 0 && !this.#closing && this.#retire !== null) {
                for (const alias of dueEphemeralRetirements) {
                    void this.#retireOne(workspaceId, alias);
                }
            }
        });
    }

    // Trigger `<alias>` immediately on demand (`/schedule run <alias>` / `{ alias, trigger: true }`).
    async runNow(workspaceId: number, alias: string): Promise<{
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
    }> {
        const entryKey = key(workspaceId, alias);
        const rule = await this.#exclusive(async () => {
            await this.ensureLedger(workspaceId);
            const candidate = this.#rules.get(workspaceId)?.get(alias);
            if (candidate === undefined) {
                throw new ScheduleDeliveryError(problem(
                    "not-found",
                    404,
                    `Schedule '${alias}' does not exist or is disabled in this workspace.`,
                    { alias, retryable: false },
                ));
            }
            if (this.#runningAliases.has(entryKey)) {
                throw new ScheduleDeliveryError(problem(
                    "already-running",
                    409,
                    `Schedule '${alias}' is already running in this workspace.`,
                    { alias, retryable: true },
                ));
            }
            const existingStatus = this.#ledgers.get(workspaceId)?.get(alias)?.status;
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
            this.#runningAliases.add(entryKey);
            return candidate;
        });

        const firedAt = this.#clock();
        let outcome: DeliveryOutcome | null = null;
        let deliveryProblem: ProblemDetails | undefined;
        let updated: ScheduleLedgerEntry;
        let statusChanged = false;
        let retireAfterRun = false;
        try {
            try {
                outcome = await this.#deliver(workspaceId, rule);
            } catch (cause) {
                deliveryProblem = problemOf(alias, cause);
                this.#report(`scheduled item '${alias}' failed in workspace ${workspaceId}`, cause);
            }

            updated = await this.#exclusive(async () => {
                try {
                    const ledger = this.#ledgers.get(workspaceId)!;
                    const prev = ledger.get(alias);
                    const hash = continuityHashOfRule(rule);
                    const execHash = executionPayloadHash(rule.definition);
                    const createdAt = prev?.createdAt ?? firedAt;
                    const occ = prev?.occurrence ?? currentWindowOccurrence(rule, firedAt).key;
                    let nextEntry: ScheduleLedgerEntry;
                    if (deliveryProblem !== undefined) {
                        const armed = this.#armed.get(entryKey);
                        if (armed !== undefined) {
                            if (armed.handle !== null) this.#timers.clear(armed.handle);
                            this.#armed.delete(entryKey);
                        }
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
                            const armed = this.#armed.get(entryKey);
                            if (armed !== undefined) {
                                if (armed.handle !== null) this.#timers.clear(armed.handle);
                                this.#armed.delete(entryKey);
                            }
                        } else if (!this.#armed.has(entryKey)) {
                            this.#arm(workspaceId, rule, firedAt);
                        }
                    }
                    ledger.set(alias, nextEntry);
                    await this.#persistEntry(workspaceId, alias, nextEntry);
                    statusChanged = prev?.status !== nextEntry.status;
                    retireAfterRun = !this.#hasAnyInFlightLoop(workspaceId, alias)
                        && shouldRetireEphemeral(rule, nextEntry, firedAt);
                    if (!retireAfterRun && pendingEphemeralAllDayRetirementMs(rule, nextEntry, firedAt) !== null) {
                        this.#arm(workspaceId, rule, firedAt);
                    }
                    return nextEntry;
                } finally {
                    this.#runningAliases.delete(entryKey);
                }
            });
        } finally {
            this.#runningAliases.delete(entryKey);
        }

        if (!this.#closing) await this.#settled(workspaceId, alias);
        this.#emitScheduleChanged(workspaceId, alias, "triggered", updated, rule.definition);
        if (statusChanged) {
            this.#emitScheduleChanged(workspaceId, alias, "status", updated, rule.definition);
        }
        if (retireAfterRun && !this.#closing) {
            await this.#retireOne(workspaceId, alias);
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
    }

    // {§schedule-principals} {§schedule-ledger} — explicitly transition an obligation's status
    // (`open` | `review` | `done` | `fail`) with silence-by-default or `session://<owner>` review wakeup.
    async setStatus(
        workspaceId: number,
        alias: string,
        status: ScheduleStatus,
        callerContext?: ScheduleCallerContext,
    ): Promise<ScheduleLedgerEntry & { readonly definition: ScheduleDefinition; readonly zone?: string }> {
        const { rule, prevStatus, nextEntry } = await this.#exclusive(async () => {
            await this.ensureLedger(workspaceId);
            const candidate = this.#rules.get(workspaceId)?.get(alias);
            const ledger = this.#ledgers.get(workspaceId)!;
            const now = this.#clock();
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

            if (status === "open" && candidate.origin !== "host" && candidate.parsed !== null && this.#policy !== null) {
                let activePolicy: ApplicationSchedulePolicy;
                try {
                    activePolicy = this.#policy();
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
                    const counts = this.activeTimedCounts(workspaceId, { excludeAlias: alias });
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
            const armed = this.#armed.get(entryKey);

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
            if (shouldDisarm && armed !== undefined) {
                if (armed.handle !== null) this.#timers.clear(armed.handle);
                this.#armed.delete(entryKey);
            }
            ledger.set(alias, committed);
            if (!shouldDisarm) {
                this.#arm(workspaceId, candidate, now);
            }
            await this.#persistEntry(workspaceId, alias, committed);
            return { rule: candidate, prevStatus: priorStatus, nextEntry: committed };
        });

        let finalEntry = nextEntry;
        if (prevStatus !== status && this.#port !== null && !this.#closing) {
            const hookLoopId = await this.#runTransitionHookOrReviewWakeup(
                workspaceId,
                rule,
                finalEntry,
                status,
                callerContext,
            );
            if (hookLoopId !== null) {
                finalEntry = await this.#exclusive(async () => {
                    const ledger = this.#ledgers.get(workspaceId);
                    const cur = ledger?.get(alias);
                    if (ledger === undefined || cur === undefined) return { ...finalEntry, loopId: hookLoopId };
                    const withLoop: ScheduleLedgerEntry = { ...cur, loopId: hookLoopId };
                    ledger.set(alias, withLoop);
                    await this.#persistEntry(workspaceId, alias, withLoop);
                    return withLoop;
                });
            }
        }

        if (!this.#closing) await this.#settled(workspaceId, alias);
        this.#emitScheduleChanged(
            workspaceId,
            alias,
            "status",
            finalEntry,
            rule.definition,
            callerContext?.actor?.id,
        );
        if (
            !this.#closing
            && this.#canRetireNow(workspaceId, alias)
            && shouldRetireEphemeral(rule, finalEntry, this.#clock())
        ) {
            await this.#retireOne(workspaceId, alias);
        }
        return {
            ...finalEntry,
            definition: rule.definition,
            ...(rule.parsed === null ? {} : { zone: rule.parsed.zone }),
        };
    }

    async #runTransitionHookOrReviewWakeup(
        workspaceId: number,
        rule: ScheduledRule,
        entry: ScheduleLedgerEntry,
        enteredStatus: ScheduleStatus,
        callerContext?: ScheduleCallerContext,
    ): Promise<number | null> {
        const port = this.#port;
        if (port === null) return null;
        const { alias, definition } = rule;
        const explicitHook: ScheduleHookAction | undefined =
            isTriggerMap(definition.on)
            && (enteredStatus === "review" || enteredStatus === "done" || enteredStatus === "fail")
                ? definition.on[enteredStatus]
                : undefined;

        const source = `schedule:///rules/${encodeURIComponent(alias)}#${enteredStatus}`;

        if (explicitHook !== undefined) {
            try {
                if (isHookScriptAction(explicitHook)) {
                    const outcome = await this.#deliverScriptSteps(
                        workspaceId,
                        alias,
                        explicitHook.run,
                        `schedule://${encodeURIComponent(alias)}`,
                    );
                    return outcome.loopId;
                }
                const sessionId = await this.#resolveOrCreateSession(
                    port,
                    workspaceId,
                    alias,
                    explicitHook.target,
                    explicitHook.persona,
                );
                const loopResponse = await port.runLoop({
                    workspaceId,
                    sessionId,
                    prompt: explicitHook.prompt,
                    source,
                    kind: "event",
                    ...(callerContext?.actor !== undefined ? { actor: callerContext.actor } : {}),
                });
                const loopId = isRecord(loopResponse) && typeof loopResponse.loopId === "number"
                    ? loopResponse.loopId
                    : null;
                if (loopId !== null) {
                    this.#inFlightLoops.set(`${workspaceId}:${loopId}`, { alias, settleStatus: false });
                }
                return loopId;
            } catch (cause) {
                this.#report(`transition hook '${enteredStatus}' for '${alias}' failed in workspace ${workspaceId}`, cause);
                return null;
            }
        }

        if (enteredStatus === "review" && definition.owner !== undefined && definition.owner.startsWith("session://")) {
            try {
                const persona = !isScriptDefinition(definition) ? definition.persona : undefined;
                const sessionId = await this.#resolveOrCreateSession(
                    port,
                    workspaceId,
                    alias,
                    definition.owner,
                    persona,
                );
                const lines: string[] = [
                    `Schedule obligation '${alias}' entered status 'review'.`,
                    ...(entry.occurrence !== null ? [`occurrence: ${entry.occurrence}`] : []),
                    ...(definition.title !== undefined ? [`title: ${definition.title}`] : []),
                    ...(definition.description !== undefined ? [`description: ${definition.description}`] : []),
                    ...(definition.assignee !== undefined ? [`assignee: ${definition.assignee}`] : []),
                    ...(callerContext?.actor !== undefined
                        ? [`submittedBy: acp://${encodeURIComponent(callerContext.actor.id)} (${callerContext.actor.handle})`]
                        : []),
                    `Settle via plurnk.schedule with {"alias": ${JSON.stringify(alias)}, "status": "done"} or {"alias": ${JSON.stringify(alias)}, "status": "open"}.`,
                ];
                const loopResponse = await port.runLoop({
                    workspaceId,
                    sessionId,
                    prompt: lines.join("\n"),
                    source,
                    kind: "event",
                    ...(callerContext?.actor !== undefined ? { actor: callerContext.actor } : {}),
                });
                const loopId = isRecord(loopResponse) && typeof loopResponse.loopId === "number"
                    ? loopResponse.loopId
                    : null;
                if (loopId !== null) {
                    this.#inFlightLoops.set(`${workspaceId}:${loopId}`, { alias, settleStatus: false });
                }
                return loopId;
            } catch (cause) {
                this.#report(`review wakeup for '${alias}' failed in workspace ${workspaceId}`, cause);
                return null;
            }
        }

        return null;
    }

    // Settle tracked agentic loops when `xyz.plurnk.loop.terminated` fires.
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
        const { workspaceId, rule } = armed;
        const entryKey = key(workspaceId, rule.alias);
        const delivery = (async () => {
            const admission = await this.#exclusive(async () => {
                if (this.#closing || this.#armed.get(entryKey) !== armed || armed.delivering) {
                    return { proceed: false as const, rolledEntry: null, skipRefresh: true, retire: false };
                }
                if (this.#clock() < armed.dueMs) {
                    this.#setTimer(armed);
                    return { proceed: false as const, rolledEntry: null, skipRefresh: true, retire: false };
                }
                if (this.#runningAliases.has(entryKey)) {
                    armed.handle = null;
                    this.#armed.delete(entryKey);
                    this.#arm(workspaceId, rule, this.#clock());
                    return { proceed: false as const, rolledEntry: null, skipRefresh: true, retire: false };
                }

                // Pure declarative obligations or calendar-day midnight expiry wakes advance at 0 model tokens!
                const firedNow = this.#clock();
                await this.ensureLedger(workspaceId);
                const ledger = this.#ledgers.get(workspaceId)!;
                const prev = ledger.get(rule.alias);
                if (armed.kind === "expiry" || (isDeclarativeDefinition(rule.definition) && !hasExecutionPayload(rule.definition))) {
                    armed.handle = null;
                    this.#armed.delete(entryKey);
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
                        await this.#persistEntry(workspaceId, rule.alias, nextEntry);
                        statusChanged = true;
                    }
                    const retire = this.#canRetireNow(workspaceId, rule.alias)
                        && shouldRetireEphemeral(rule, nextEntry, firedNow);
                    if (!retire && (!(nextEntry.status === "done" && isTerminalObligation(rule, firedNow)) || pendingEphemeralAllDayRetirementMs(rule, nextEntry, firedNow) !== null)) {
                        this.#arm(workspaceId, rule, firedNow);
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
                        await this.#persistEntry(workspaceId, rule.alias, rolled.entry);
                    } else if (rule.definition.sticky === true && prev.status === "review") {
                        armed.handle = null;
                        this.#armed.delete(entryKey);
                        this.#arm(workspaceId, rule, firedNow);
                        return { proceed: false as const, rolledEntry: null, skipRefresh: true, retire: false };
                    }
                }

                armed.handle = null;
                armed.delivering = true;
                this.#runningAliases.add(entryKey);
                return { proceed: true as const, preRolledStatusChange };
            });
            if (!admission.proceed) {
                if (!admission.skipRefresh && !this.#closing) {
                    await this.#settled(workspaceId, rule.alias);
                }
                if (admission.rolledEntry !== null) {
                    this.#emitScheduleChanged(workspaceId, rule.alias, "status", admission.rolledEntry, rule.definition);
                }
                if (admission.retire && !this.#closing) {
                    await this.#retireOne(workspaceId, rule.alias);
                }
                return;
            }

            try {
                const firedAt = this.#clock();
                let outcome: DeliveryOutcome | null = null;
                let result: SchemeResult;
                let cancelledByShutdown = false;
                try {
                    outcome = await this.#deliver(workspaceId, rule);
                    result = { status: 200 };
                } catch (cause) {
                    if (isShutdownCancellation(cause, this.#closing)) {
                        cancelledByShutdown = true;
                        result = { status: 499 };
                    } else {
                        const failed = problemOf(rule.alias, cause);
                        result = { status: failed.status, problem: failed };
                        this.#report(`scheduled message '${rule.alias}' was not delivered in workspace ${workspaceId}`, cause);
                    }
                }
                if (cancelledByShutdown) return;

                const settled = await this.#exclusive(async () => {
                    try {
                        if (this.#armed.get(entryKey) !== armed) return null;
                        this.#armed.delete(entryKey);
                        await this.ensureLedger(workspaceId);
                        const ledger = this.#ledgers.get(workspaceId)!;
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
                            const nowAfter = this.#clock();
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
                            retire = !this.#hasAnyInFlightLoop(workspaceId, rule.alias)
                                && shouldRetireEphemeral(rule, nextEntry, nowAfter);
                            if (!retire && (!terminalDone || pendingEphemeralAllDayRetirementMs(rule, nextEntry, nowAfter) !== null)) {
                                this.#arm(workspaceId, rule, nowAfter);
                            }
                        }
                        ledger.set(rule.alias, nextEntry);
                        await this.#persistEntry(workspaceId, rule.alias, nextEntry);
                        return {
                            nextEntry,
                            statusChanged: admission.preRolledStatusChange || prev?.status !== nextEntry.status,
                            retire,
                        };
                    } finally {
                        this.#runningAliases.delete(entryKey);
                    }
                });
                if (settled !== null) {
                    if (!this.#closing) await this.#settled(workspaceId, rule.alias);
                    this.#emitScheduleChanged(workspaceId, rule.alias, "triggered", settled.nextEntry, rule.definition);
                    if (settled.statusChanged) {
                        this.#emitScheduleChanged(workspaceId, rule.alias, "status", settled.nextEntry, rule.definition);
                    }
                    if (settled.retire && !this.#closing) {
                        await this.#retireOne(workspaceId, rule.alias);
                    }
                }
            } finally {
                this.#runningAliases.delete(entryKey);
            }
        })()
            .catch((cause: unknown) => {
                this.#settlementErrors.push(cause);
                this.#report(`scheduled occurrence '${rule.alias}' could not settle in workspace ${workspaceId}`, cause);
            })
            .finally(() => {
                this.#pending.delete(delivery);
            });
        this.#pending.add(delivery);
    }

    async #waitForStreamConclusion(
        port: DeliveryPort,
        workspaceId: number,
        sessionId: number,
        target: string,
    ): Promise<Readonly<Record<string, unknown>> | null> {
        const entryKey = streamKey(workspaceId, sessionId, target);
        if (this.#recentConcluded.has(entryKey)) {
            const cached = this.#recentConcluded.get(entryKey) ?? null;
            this.#recentConcluded.delete(entryKey);
            return cached;
        }
        if (port.readStreams === undefined || this.#closing) return null;

        let settled = false;
        const pending = Promise.withResolvers<Readonly<Record<string, unknown>> | null>();
        const finish = (res: Readonly<Record<string, unknown>> | null): void => {
            if (settled) return;
            settled = true;
            this.#streamWaiters.delete(waiter);
            this.#recentConcluded.delete(entryKey);
            pending.resolve(res);
        };
        const waiter: StreamConcludedWaiter = {
            workspaceId,
            sessionId,
            target,
            resolve: finish,
        };
        this.#streamWaiters.add(waiter);
        try {
            const openStreams = await port.readStreams({ workspaceId, sessionId });
            if (settled) return await pending.promise;
            const stillOpen = openStreams.some((stream) => stream.target === target);
            if (!stillOpen || this.#closing) {
                finish(this.#recentConcluded.get(entryKey) ?? null);
            }
        } catch (cause) {
            this.#streamWaiters.delete(waiter);
            throw cause;
        }
        return await pending.promise;
    }

    async #resolveOrCreateSession(
        port: DeliveryPort,
        workspaceId: number,
        alias: string,
        targetUri: string,
        persona?: string,
    ): Promise<number> {
        const name = targetSessionName(targetUri);
        const sessions = await port.listSessions(workspaceId);
        const existing = sessions.find((candidate) => candidate.name === name);
        if (existing !== undefined && existing.archivedAt !== undefined && existing.archivedAt !== null) {
            throw new ScheduleDeliveryError(problem(
                "target-archived",
                409,
                `Session '${name}' is archived.`,
                { alias, target: targetUri, retryable: false },
            ));
        }
        if (existing !== undefined) return existing.id;
        if (port.createSession !== undefined) {
            const created = await port.createSession({
                workspaceId,
                name,
                ...(persona === undefined ? {} : { persona }),
            });
            return created.sessionId;
        }
        throw new ScheduleDeliveryError(problem(
            "target-missing",
            404,
            `No session named '${name}' exists in this workspace.`,
            { alias, target: targetUri, retryable: false },
        ));
    }

    async #deliverScriptSteps(
        workspaceId: number,
        alias: string,
        calls: readonly ScheduledToolCall[],
        source: string,
    ): Promise<DeliveryOutcome> {
        const port = this.#port;
        if (port === null) throw new Error("schedule Scheduler is not started");
        if (this.#lowerCalls === null || port.dispatchClientAction === undefined) {
            throw new ScheduleDeliveryError(problem(
                "run-unsupported",
                501,
                "Scripted schedule execution is unavailable on this port.",
                { alias, retryable: false },
            ));
        }
        const statements = await this.#lowerCalls(calls, workspaceId);
        const results: ScheduledStepReceipt[] = [];
        let lastLoopId: number | null = null;
        for (let index = 0; index < statements.length; index += 1) {
            const statement = statements[index];
            const step = calls[index] ?? calls[calls.length - 1];
            let capturedLoop: { readonly sessionId: number; readonly loopId: number } | null = null;
            const dispatched = await port.dispatchClientAction({
                workspaceId,
                actor: source,
                statements: [statement],
                onLoop: (loop) => { capturedLoop = loop; },
            });
            const opResult = dispatched[0] ?? { status: 500 };
            const stepLoopId = capturedLoop !== null
                ? (capturedLoop as { readonly sessionId: number; readonly loopId: number }).loopId
                : (typeof opResult.loopId === "number" ? opResult.loopId : null);
            if (stepLoopId !== null) lastLoopId = stepLoopId;

            let logRow: LogEntryWire | undefined;
            const activeLoop = capturedLoop as { readonly sessionId: number; readonly loopId: number } | null;
            if (activeLoop !== null && port.readLog !== undefined) {
                const rows = await port.readLog({
                    workspaceId,
                    sessionId: activeLoop.sessionId,
                    loopId: activeLoop.loopId,
                    limit: 1,
                });
                logRow = rows[0];
            }
            const streamTarget = resolveExecutionStreamTarget(statement, opResult, logRow);

            let stepStatus = opResult.status;
            let stepProblem = opResult.problem;
            let uri: string | undefined = typeof opResult.resource === "string"
                ? opResult.resource
                : logUriOf(logRow);
            let preview: string | undefined = previewOfResult(opResult);

            if (streamTarget !== null && activeLoop !== null) {
                uri = streamTarget;
                const concluded = stepStatus < 400
                    ? await this.#waitForStreamConclusion(port, workspaceId, activeLoop.sessionId, streamTarget)
                    : null;
                if (concluded !== null) {
                    if (typeof concluded.status === "number") stepStatus = concluded.status;
                    const concludedProblem = Problems.fromError({ problem: concluded.problem });
                    if (concludedProblem !== null) stepProblem = concludedProblem;
                }
                if (port.readEntry !== undefined) {
                    const entryRead = await port.readEntry({
                        workspaceId,
                        sessionId: activeLoop.sessionId,
                        target: streamTarget,
                    });
                    const channelSummary = summarizeExecutionChannels(entryRead.entry?.channels);
                    if (channelSummary.errored && stepStatus < 400) stepStatus = 500;
                    if (channelSummary.content !== undefined) {
                        preview = boundedPreview(channelSummary.content) ?? preview;
                    }
                }
            }

            const receipt: ScheduledStepReceipt = {
                index,
                server: step.server,
                tool: step.tool,
                status: stepStatus,
                ...(uri === undefined ? {} : { uri }),
                ...(preview === undefined ? {} : { preview }),
                ...(stepProblem === undefined ? {} : { problem: stepProblem }),
            };
            results.push(receipt);

            if (stepStatus >= 400) {
                const failedProblem: ProblemDetails = stepProblem !== undefined
                    ? { ...stepProblem, alias, step: index, results }
                    : problem(
                        "run-failed",
                        stepStatus,
                        `Scheduled script '${alias}' step ${index} (${step.server}.${step.tool}) failed with status ${stepStatus}.`,
                        { alias, step: index, results, retryable: false },
                    );
                throw new ScheduleDeliveryError(failedProblem);
            }
        }
        return {
            settled: true,
            loopId: lastLoopId,
            results,
        };
    }

    async #deliver(
        workspaceId: number,
        rule: ScheduledRule,
        triggerContext?: TriggerEventContext,
    ): Promise<DeliveryOutcome> {
        const port = this.#port;
        if (port === null) throw new Error("schedule Scheduler is not started");
        const source = `schedule://${encodeURIComponent(rule.alias)}`;

        if (isScriptDefinition(rule.definition)) {
            return this.#deliverScriptSteps(workspaceId, rule.alias, rule.definition.run, source);
        }

        if (isDeclarativeDefinition(rule.definition)) {
            const dueHook = isTriggerMap(rule.definition.on) ? rule.definition.on.due : undefined;
            if (dueHook === undefined) {
                return { settled: false, loopId: null };
            }
            if (isHookScriptAction(dueHook)) {
                return this.#deliverScriptSteps(workspaceId, rule.alias, dueHook.run, source);
            }
            const sessionId = await this.#resolveOrCreateSession(
                port,
                workspaceId,
                rule.alias,
                dueHook.target,
                dueHook.persona,
            );
            const prompt = triggerContext === undefined
                ? dueHook.prompt
                : `${dueHook.prompt}\n\nTrigger: ${triggerContext.triggerUri}\nEvent: ${triggerContext.summary}`;
            const loopResponse = await port.runLoop({
                workspaceId,
                sessionId,
                prompt,
                source,
            });
            const loopId = isRecord(loopResponse) && typeof loopResponse.loopId === "number"
                ? loopResponse.loopId
                : null;
            if (loopId !== null) {
                this.#inFlightLoops.set(`${workspaceId}:${loopId}`, {
                    alias: rule.alias,
                    settleStatus: true,
                    ...(triggerContext === undefined ? {} : { causalChain: triggerContext.causalChain }),
                });
            }
            return { settled: false, loopId };
        }

        const sessionId = await this.#resolveOrCreateSession(
            port,
            workspaceId,
            rule.alias,
            rule.definition.target,
            rule.definition.persona,
        );
        const prompt = triggerContext === undefined
            ? rule.definition.prompt
            : `${rule.definition.prompt}\n\nTrigger: ${triggerContext.triggerUri}\nEvent: ${triggerContext.summary}`;

        const loopResponse = await port.runLoop({
            workspaceId,
            sessionId,
            prompt,
            source,
            ...(rule.definition.outputSchema === undefined ? {} : { outputSchema: rule.definition.outputSchema }),
        });
        const loopId = isRecord(loopResponse) && typeof loopResponse.loopId === "number"
            ? loopResponse.loopId
            : null;
        if (loopId !== null) {
            this.#inFlightLoops.set(`${workspaceId}:${loopId}`, {
                alias: rule.alias,
                settleStatus: true,
                ...(triggerContext === undefined ? {} : { causalChain: triggerContext.causalChain }),
            });
        }
        return { settled: false, loopId };
    }
}
