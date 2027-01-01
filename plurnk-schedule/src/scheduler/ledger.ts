// {§schedule-delivery} {§schedule-ledger} {§schedule-triggers}
// Pure occurrence-window math, continuity hashing, exhaustion, ephemeral retirement, and trigger parsing (#1900).
import {
    Problems,
    isRecord,
    type LogEntryWire,
    type ProblemDetails,
    type ScheduleStatus,
} from "@plurnk/plurnk-contracts";
import { createHash } from "node:crypto";
import { posix as posixPath } from "node:path";
import {
    isPromptDefinition,
    isScriptDefinition,
    isTriggerMap,
    type ScheduleDefinition,
} from "../definition.ts";
import {
    endOfCalendarDayMs,
    formatCalendarDate,
    isOneShotRule,
    latestOnOrBefore,
    nextOccurrence,
    occurrenceKey,
    zoned,
    type ParsedRule,
} from "../rules.ts";
import type {
    ParsedEventTrigger,
    ScheduleLedgerEntry,
    ScheduledRule,
} from "./types.ts";

export const LEDGER_VERSION = 1;
const DIAGNOSTIC_LIMIT = 1000;
const PREVIEW_LIMIT = 500;
const RESERVED_INTERNAL_SCHEMES: ReadonlySet<string> = new Set([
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

export const key = (workspaceId: number, alias: string): string => `${workspaceId}:${alias}`;
export const streamKey = (workspaceId: number, sessionId: number, target: string): string => `${workspaceId}:${sessionId}:${target}`;

export const boundedPreview = (raw: string): string | undefined => {
    const trimmed = raw.trim();
    if (trimmed.length === 0) return undefined;
    return trimmed.length <= PREVIEW_LIMIT ? trimmed : `${trimmed.slice(0, PREVIEW_LIMIT - 1)}…`;
};

export const previewOfResult = (result: Readonly<Record<string, unknown>>): string | undefined => {
    if (typeof result.content === "string") return boundedPreview(result.content);
    if (typeof result.body === "string") return boundedPreview(result.body);
    if (typeof result.detail === "string") return boundedPreview(result.detail);
    if (result.results !== undefined) return boundedPreview(JSON.stringify(result.results));
    return undefined;
};

export const logUriOf = (row: LogEntryWire | undefined): string | undefined => {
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

export const continuityHashOfRule = (rule: { readonly definition: ScheduleDefinition; readonly parsed: ParsedRule | null }): string =>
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

export const parseEventTrigger = (raw: string): ParsedEventTrigger | null => {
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

export const matchesGlobSafe = (candidate: string, pattern: string): boolean => {
    try {
        return posixPath.matchesGlob(candidate, pattern);
    } catch {
        return candidate === pattern;
    }
};

export const parseStoredLedgerEntry = (item: unknown): ScheduleLedgerEntry | null => {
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

export const hasExecutionPayload = (definition: ScheduleDefinition): boolean =>
    isPromptDefinition(definition)
    || isScriptDefinition(definition)
    || (isTriggerMap(definition.on) && definition.on.due !== undefined);

export const problem = (
    code: string,
    status: number,
    detail: string,
    extensions: Readonly<Record<string, unknown>> = {},
): ProblemDetails =>
    Problems.create("schedule:delivery", code, status, detail, { stage: "schedule-delivery", ...extensions });

export const isRetryableStatus = (status: number): boolean =>
    status === 408 || status === 425 || status === 429 || (status >= 500 && status !== 501 && status !== 505 && status !== 510 && status !== 511);

export const isShutdownCancellation = (cause: unknown, closing: boolean): boolean => {
    if (closing) return true;
    const extracted = Problems.fromError(cause);
    return extracted !== null && extracted.status === 499 && extracted.reason === "daemon_stopping";
};

export const problemOf = (alias: string, cause: unknown): ProblemDetails => {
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

export const isTerminalObligation = (rule: ScheduledRule, nowMs: number): boolean => {
    if (rule.definition.rule === "manual") return false;
    if (rule.definition.rule === "once") return true;
    if (rule.parsed === null) return true;
    if (isOneShotRule(rule.parsed)) return true;
    return nextOccurrence(rule.parsed, nowMs) === null;
};

export const pendingEphemeralAllDayRetirementMs = (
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

export const shouldRetireEphemeral = (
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

