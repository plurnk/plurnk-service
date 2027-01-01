// {§schedule-delivery} {§schedule-ledger} {§schedule-principals} {§schedule-triggers}
// Public & internal scheduler contracts, error types, and principal authorization helpers (#1900).
import {
    Problems,
    extractExteriorActorId,
    normalizeSessionCapabilityScope,
    sessionScheduleAccess,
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
    type ScheduleStatus,
    type ScheduledStepReceipt,
} from "@plurnk/plurnk-contracts";
import { isPureDeclarativeDefinition, type ScheduleDefinition, type ScheduledToolCall } from "../definition.ts";
import type { ParsedRule } from "../rules.ts";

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

export interface Armed {
    readonly workspaceId: number;
    readonly rule: ScheduledRule;
    readonly dueMs: number;
    readonly kind: "due" | "expiry";
    readonly event: string;
    handle: unknown;
    delivering: boolean;
}

export interface DeliveryOutcome {
    readonly settled: boolean;
    readonly loopId: number | null;
    readonly results?: readonly ScheduledStepReceipt[];
}

export interface TriggerEventContext {
    readonly triggerUri: string;
    readonly summary: string;
    readonly causalChain: ReadonlySet<string>;
}

export interface CoalescedTrigger {
    readonly workspaceId: number;
    readonly alias: string;
    readonly dueMs: number;
    handle: unknown;
    context: TriggerEventContext;
}

export interface InFlightLoopRecord {
    readonly alias: string;
    readonly settleStatus: boolean;
    readonly causalChain?: ReadonlySet<string>;
}

export interface McpEventWatchSpec {
    readonly server: string;
    readonly event: string;
    readonly query: Readonly<Record<string, string>>;
    readonly canonicalTarget: string;
}

export type ParsedEventTrigger =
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

export interface StreamConcludedWaiter {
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

