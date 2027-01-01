// {§schedule-family} {§schedule-principals} {§schedule-triggers} — daemon module wiring for `schedule`.
import {
    Problems,
    Validator,
    isRecord,
    type FunctionalityFamilyHandle,
    type JsonSchema,
} from "@plurnk/plurnk-contracts";
import type { ApplicationPort } from "@plurnk/plurnk-contracts/port";
import { ConfigurationError } from "@plurnk/plurnk-meta";
import type { DaemonModule, FunctionalitySeam, ModuleQuiescence } from "@plurnk/plurnk-modules";
import type { RuntimeSchemeFacet } from "@plurnk/plurnk-schemes";
import {
    isDeclarativeDefinition,
    isTriggerMap,
    isUntimedRule,
} from "./definition.ts";
import ScheduleFunctionality, {
    ScheduleFunctionalityError,
    assertStatusTransitionAllowed,
    type EnvironmentSeam,
    type ScheduleFunctionalityOptions,
} from "./Functionality.ts";
import { defaultCatchup, parseRule } from "./rules.ts";
import { isScheduleExhausted, type ScheduleStatus } from "./Scheduler.ts";
import { isoString, zoned } from "./temporal.ts";

type SetupSeam = EnvironmentSeam & FunctionalitySeam<never, RuntimeSchemeFacet>;

type StartSeam = Pick<ApplicationPort, "listWorkspaces" | "listSessions" | "runLoop">
    & Partial<Pick<
        ApplicationPort,
        | "createSession"
        | "dispatchClientAction"
        | "readLog"
        | "readEntry"
        | "readStreams"
        | "subscribeToEvents"
        | "emitNotification"
        | "subscribeToRuntimeStream"
        | "invokeModuleAction"
    >>;

export interface ModuleOptions extends ScheduleFunctionalityOptions {
    readonly env?: NodeJS.ProcessEnv;
}

const RUN_INPUT: JsonSchema = Object.freeze({
    type: "object",
    additionalProperties: false,
    required: ["alias"],
    properties: {
        alias: { type: "string", minLength: 1 },
    },
});

const STATUS_INPUT: JsonSchema = Object.freeze({
    type: "object",
    additionalProperties: false,
    required: ["alias", "status"],
    properties: {
        alias: { type: "string", minLength: 1 },
        status: { type: "string", enum: ["open", "review", "done", "fail"] },
    },
});

const STEP_RECEIPT_SCHEMA: JsonSchema = Object.freeze({
    type: "object",
    additionalProperties: false,
    required: ["index", "server", "tool", "status"],
    properties: {
        index: { type: "integer", minimum: 0 },
        server: { type: "string", minLength: 1 },
        tool: { type: "string", minLength: 1 },
        status: { type: "integer", minimum: 100, maximum: 599 },
        uri: { type: "string", minLength: 1 },
        preview: { type: "string" },
        problem: { $ref: "https://schemas.plurnk.xyz/v0/ProblemDetails.json" },
    },
});

const ACTION_OUTPUT: JsonSchema = Object.freeze({
    type: "object",
    additionalProperties: false,
    required: ["alias", "status"],
    properties: {
        alias: { type: "string", minLength: 1 },
        status: { type: "string", enum: ["open", "review", "done", "fail"] },
        occurrence: { type: ["string", "null"] },
        exhausted: { type: "boolean" },
        title: { type: ["string", "null"] },
        description: { type: ["string", "null"] },
        owner: { type: ["string", "null"] },
        assignee: { type: ["string", "null"] },
        sticky: { type: "boolean" },
        ephemeral: { type: "boolean" },
        loopId: { type: ["integer", "null"] },
        lastFiredAt: { type: ["string", "null"] },
        reviewAt: { type: ["string", "null"] },
        doneAt: { type: ["string", "null"] },
        lastDoneAt: { type: ["string", "null"] },
        results: { type: "array", items: STEP_RECEIPT_SCHEMA },
    },
});

const actionError = (
    code: string,
    status: number,
    detail: string,
    alias: string,
): ScheduleFunctionalityError =>
    new ScheduleFunctionalityError(
        Problems.create("schedule:functionality", code, status, detail, {
            stage: "schedule-functionality",
            alias,
            retryable: false,
        }),
    );

export default class Module implements DaemonModule<SetupSeam, StartSeam> {
    readonly #functionality: ScheduleFunctionality;
    readonly #report: (message: string, cause: unknown) => void;
    #handle: FunctionalityFamilyHandle | null = null;
    #unsubscribe: (() => void) | null = null;
    #unsubscribeRuntimeStream: (() => void) | null = null;
    #started = false;
    #stopping: Promise<void> | null = null;

    static init(options: ModuleOptions = {}): Module {
        return new Module(options);
    }

    private constructor(options: ModuleOptions) {
        const { env, ...functionality } = options;
        this.#report = options.report ?? ((message, cause) => { console.error(`${message}:`, cause); });
        this.#functionality = new ScheduleFunctionality(env, functionality);
    }

    get functionality(): ScheduleFunctionality {
        return this.#functionality;
    }

    setup(seam: SetupSeam): void {
        if (this.#handle !== null) throw new Error("schedule module already set up");
        this.#handle = seam.registerFunctionalityAdapter(this.#functionality);
        this.#functionality.attach(this.#handle, seam);
        if (seam.registerModuleAction !== undefined) {
            seam.registerModuleAction({
                name: "workspace.schedule.run",
                scope: "workspace",
                residency: "none",
                inputSchema: RUN_INPUT,
                outputSchema: ACTION_OUTPUT,
                handler: async (params, context) => {
                    if (context.scope === "daemon") throw new Error("workspace.schedule.run requires a workspace context");
                    const alias = typeof params.alias === "string" ? params.alias : "";
                    if (context.isAdmin === false) {
                        throw actionError(
                            "schedule-execution-forbidden",
                            403,
                            "Participant actors cannot trigger schedule execution.",
                            alias,
                        );
                    }
                    await this.#syncWorkspace(context.workspaceId);
                    const outcome = await this.#functionality.scheduler.runNow(context.workspaceId, alias);
                    const activeRule = this.#functionality.scheduler.rule(context.workspaceId, alias);
                    const zone = outcome.zone
                        ?? activeRule?.parsed?.zone
                        ?? await this.#functionality.resolveZone({ workspaceId: context.workspaceId }).catch(() => "UTC");
                    const parsed = activeRule?.parsed
                        ?? (isUntimedRule(outcome.definition.rule) ? null : parseRule(outcome.definition.rule));
                    const nowMs = this.#functionality.scheduler.now();
                    const exhausted = isScheduleExhausted({
                        definition: outcome.definition,
                        parsed,
                        status: outcome.status,
                        occurrence: outcome.occurrence,
                        cursorMs: outcome.lastFiredAt,
                        nowMs,
                    });
                    return {
                        alias: outcome.alias,
                        status: outcome.status,
                        occurrence: outcome.occurrence,
                        exhausted,
                        loopId: outcome.loopId,
                        lastFiredAt: isoString(zoned(outcome.lastFiredAt, zone)),
                        reviewAt: outcome.reviewAt === null ? null : isoString(zoned(outcome.reviewAt, zone)),
                        doneAt: outcome.doneAt === null ? null : isoString(zoned(outcome.doneAt, zone)),
                        lastDoneAt: outcome.lastDoneAt === null ? null : isoString(zoned(outcome.lastDoneAt, zone)),
                        ...(outcome.definition.title === undefined ? {} : { title: outcome.definition.title }),
                        ...(outcome.definition.description === undefined ? {} : { description: outcome.definition.description }),
                        ...(outcome.definition.owner === undefined ? {} : { owner: outcome.definition.owner }),
                        ...(outcome.definition.assignee === undefined ? {} : { assignee: outcome.definition.assignee }),
                        ...(outcome.definition.sticky === undefined ? {} : { sticky: outcome.definition.sticky }),
                        ...(outcome.definition.ephemeral === undefined ? {} : { ephemeral: outcome.definition.ephemeral }),
                        ...(outcome.results === undefined ? {} : { results: outcome.results }),
                    };
                },
            });
            seam.registerModuleAction({
                name: "workspace.schedule.status",
                scope: "workspace",
                residency: "none",
                inputSchema: STATUS_INPUT,
                outputSchema: ACTION_OUTPUT,
                handler: async (params, context) => {
                    if (context.scope === "daemon") throw new Error("workspace.schedule.status requires a workspace context");
                    const alias = typeof params.alias === "string" ? params.alias : "";
                    const status: ScheduleStatus =
                        params.status === "review" || params.status === "done" || params.status === "fail"
                            ? params.status
                            : "open";
                    await this.#syncWorkspace(context.workspaceId);
                    if (context.isAdmin === false) {
                        const activeRule = this.#functionality.scheduler.rule(context.workspaceId, alias);
                        const projected = activeRule === undefined
                            ? undefined
                            : this.#functionality.scheduler.projectedLedgerEntry(context.workspaceId, alias, activeRule);
                        const priorStatus: ScheduleStatus = projected?.status ?? "open";
                        assertStatusTransitionAllowed(alias, activeRule, priorStatus, status, context);
                    }
                    const entry = await this.#functionality.scheduler.setStatus(
                        context.workspaceId,
                        alias,
                        status,
                        context,
                    );
                    const activeRule = this.#functionality.scheduler.rule(context.workspaceId, alias);
                    const zone = entry.zone
                        ?? activeRule?.parsed?.zone
                        ?? await this.#functionality.resolveZone({ workspaceId: context.workspaceId }).catch(() => "UTC");
                    const parsed = activeRule?.parsed
                        ?? (isUntimedRule(entry.definition.rule) ? null : parseRule(entry.definition.rule));
                    const nowMs = this.#functionality.scheduler.now();
                    const pureDeclarative = isDeclarativeDefinition(entry.definition)
                        && !(isTriggerMap(entry.definition.on) && entry.definition.on.due !== undefined);
                    const catchup = entry.definition.catchup ?? defaultCatchup(parsed);
                    const cursorMs = !pureDeclarative && catchup
                        ? (entry.lastFiredAt ?? entry.createdAt)
                        : nowMs;
                    const exhausted = isScheduleExhausted({
                        definition: entry.definition,
                        parsed,
                        status: entry.status,
                        occurrence: entry.occurrence,
                        cursorMs,
                        nowMs,
                    });
                    return {
                        alias,
                        status: entry.status,
                        occurrence: entry.occurrence,
                        exhausted,
                        loopId: entry.loopId,
                        lastFiredAt: entry.lastFiredAt === null ? null : isoString(zoned(entry.lastFiredAt, zone)),
                        reviewAt: entry.reviewAt === null ? null : isoString(zoned(entry.reviewAt, zone)),
                        doneAt: entry.doneAt === null ? null : isoString(zoned(entry.doneAt, zone)),
                        lastDoneAt: entry.lastDoneAt === null ? null : isoString(zoned(entry.lastDoneAt, zone)),
                        ...(entry.definition.title === undefined ? {} : { title: entry.definition.title }),
                        ...(entry.definition.description === undefined ? {} : { description: entry.definition.description }),
                        ...(entry.definition.owner === undefined ? {} : { owner: entry.definition.owner }),
                        ...(entry.definition.assignee === undefined ? {} : { assignee: entry.definition.assignee }),
                        ...(entry.definition.sticky === undefined ? {} : { sticky: entry.definition.sticky }),
                        ...(entry.definition.ephemeral === undefined ? {} : { ephemeral: entry.definition.ephemeral }),
                    };
                },
            });
        }
    }

    async #syncWorkspace(workspaceId: number, silentSync = false): Promise<void> {
        const handle = this.#handle;
        if (handle === null) return;
        let listing;
        try {
            listing = await handle.invoke("list", {}, { workspaceId });
        } catch (cause) {
            if (!(cause instanceof Error) || !(cause.cause instanceof ConfigurationError)) throw cause;
            this.#report(`schedules in workspace ${workspaceId} remain disarmed`, cause.message);
            return;
        }
        const candidates = Validator.assertFunctionalityListResult(listing.body).definitions
            .filter(({ state }) => state !== "disabled");
        const rules = await this.#functionality.filterSyncableRules(workspaceId, candidates);
        await this.#functionality.scheduler.sync(workspaceId, rules, { silentSync });
    }

    async start(seam: StartSeam): Promise<void> {
        const handle = this.#handle;
        if (handle === null) throw new Error("schedule module started before setup");
        if (this.#started) throw new Error("schedule module already started");
        this.#started = true;
        this.#functionality.scheduler.start(seam);
        if (seam.subscribeToEvents !== undefined) {
            this.#unsubscribe = seam.subscribeToEvents((workspaceId, method, params) => {
                if (method === "xyz.plurnk.workspace.created" && isRecord(params) && typeof params.id === "number") {
                    void this.#syncWorkspace(params.id);
                    return;
                }
                if (method === "xyz.plurnk.workspace.archived" && workspaceId !== null && isRecord(params)) {
                    if (typeof params.archivedAt === "string") {
                        void this.#functionality.scheduler.sync(workspaceId, new Map(), { preserveLedger: true });
                    } else if (params.archivedAt === null) {
                        void this.#syncWorkspace(workspaceId, true);
                    }
                    return;
                }
                if (method === "xyz.plurnk.functionality.changed" && isRecord(params)) {
                    if (params.family === "mcp") {
                        this.#functionality.scheduler.rearmMcpWatches(workspaceId);
                    }
                    return;
                }
                if (method === "xyz.plurnk.workspace.file-changed" && workspaceId !== null && isRecord(params)) {
                    const paths: string[] = [];
                    if (Array.isArray(params.paths)) {
                        for (const p of params.paths) if (typeof p === "string" && p.length > 0) paths.push(p);
                    }
                    if (typeof params.path === "string" && params.path.length > 0 && !paths.includes(params.path)) {
                        paths.push(params.path);
                    }
                    const changeEvent = typeof params.event === "string" ? params.event : "write";
                    this.#functionality.scheduler.onWorkspaceFileChanged(workspaceId, paths, changeEvent);
                    return;
                }
                if (method === "xyz.plurnk.workspace.entry-changed" && workspaceId !== null && isRecord(params)) {
                    if (typeof params.target === "string" && params.target.length > 0) {
                        const changeEvent = typeof params.event === "string" ? params.event : "write";
                        this.#functionality.scheduler.onWorkspaceEntryChanged(
                            workspaceId,
                            params.target,
                            changeEvent,
                        );
                    }
                    return;
                }
                if (method === "xyz.plurnk.schedule.changed" && workspaceId !== null && isRecord(params)) {
                    if (
                        typeof params.alias === "string"
                        && typeof params.event === "string"
                        && typeof params.status === "string"
                    ) {
                        this.#functionality.scheduler.onExternalScheduleChanged(workspaceId, {
                            alias: params.alias,
                            event: params.event,
                            status: params.status,
                            ...(typeof params.occurrence === "string" ? { occurrence: params.occurrence } : {}),
                        });
                    }
                    return;
                }
                if (method === "xyz.plurnk.stream.concluded" && workspaceId !== null && isRecord(params)) {
                    const sessionId = typeof params.sessionId === "number" ? params.sessionId : null;
                    const target = typeof params.target === "string" ? params.target : null;
                    if (sessionId !== null && target !== null) {
                        const result = isRecord(params.result) ? params.result : null;
                        this.#functionality.scheduler.onStreamConcluded(workspaceId, sessionId, target, result);
                    }
                    return;
                }
                if (method === "xyz.plurnk.loop.terminated" && workspaceId !== null && isRecord(params)) {
                    const loopId = typeof params.loopId === "number" ? params.loopId : null;
                    const parsedProblem = isRecord(params.result) ? Problems.fromError({ problem: params.result.problem }) : null;
                    const result = isRecord(params.result) && typeof params.result.status === "number"
                        ? {
                            status: params.result.status,
                            ...(parsedProblem === null ? {} : { problem: parsedProblem }),
                        }
                        : null;
                    if (loopId !== null && result !== null) {
                        this.#functionality.scheduler.onLoopTerminated(workspaceId, loopId, result);
                    }
                }
            }, {
                events: [
                    "xyz.plurnk.workspace.created",
                    "xyz.plurnk.workspace.archived",
                    "xyz.plurnk.functionality.changed",
                    "xyz.plurnk.workspace.file-changed",
                    "xyz.plurnk.workspace.entry-changed",
                    "xyz.plurnk.schedule.changed",
                    "xyz.plurnk.loop.terminated",
                    "xyz.plurnk.stream.concluded",
                ],
            });
        }
        if (seam.subscribeToRuntimeStream !== undefined) {
            this.#unsubscribeRuntimeStream = seam.subscribeToRuntimeStream((workspaceId, method, params) => {
                const raw: unknown = params;
                if (method === "stream/event" && isRecord(raw) && typeof raw.target === "string") {
                    this.#functionality.scheduler.onRuntimeStreamEvent(workspaceId, {
                        target: raw.target,
                        channel: typeof raw.channel === "string" ? raw.channel : "body",
                        ...(typeof raw.sessionId === "number" ? { sessionId: raw.sessionId } : {}),
                        ...(typeof raw.contentLength === "number" ? { contentLength: raw.contentLength } : {}),
                        ...(typeof raw.content === "string" ? { content: raw.content } : {}),
                    });
                }
            });
        }
        for (const workspace of await seam.listWorkspaces({ archived: false })) {
            if ("archivedAt" in workspace && workspace.archivedAt !== null && workspace.archivedAt !== undefined) continue;
            await this.#syncWorkspace(workspace.id, true);
        }
    }

    quiescence(): ModuleQuiescence {
        return this.#functionality.scheduler.quiescence();
    }

    stop(): Promise<void> {
        this.#unsubscribe?.();
        this.#unsubscribe = null;
        this.#unsubscribeRuntimeStream?.();
        this.#unsubscribeRuntimeStream = null;
        this.#stopping ??= this.#functionality.scheduler.close();
        return this.#stopping;
    }
}
