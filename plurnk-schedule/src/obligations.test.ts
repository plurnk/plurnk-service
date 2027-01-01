import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as nextTick } from "node:timers/promises";
import {
    isRecord,
    toDaemonNotification,
    type ApplicationActionContext,
    type ApplicationEventHandler,
    type ApplicationRuntimeStreamHandler,
    type DaemonNotificationEvent,
    type DaemonNotificationPayloadMap,
    type ExteriorActorProfile,
    type FunctionalityFamilyHandle,
    type PlurnkStatement,
    type ProblemDetails,
    type ScheduleChangedNotification,
} from "@plurnk/plurnk-contracts";
import type { WorkspaceModuleEntryRecord } from "@plurnk/plurnk-modules";
import { ScheduleFunctionalityError } from "./Functionality.ts";
import Module from "./Module.ts";
import type { ScheduleDefinition } from "./definition.ts";
import {
    ScheduleDeliveryError,
    advanceWindowEntry,
    hashDefinition,
    temporalContinuityHash,
    type SchedulerTimers,
} from "./Scheduler.ts";
import { parseRule } from "./rules.ts";

// 2026-12-21T08:00:00.000Z (Day 1)
const DAY1_08 = Date.UTC(2026, 11, 21, 8, 0, 0);
const SECOND = 1_000;

const BASE_ENV: Record<string, string> = {
    TZ: "UTC",
    PLURNK_SCHEDULE_ENABLED: "1",
    PLURNK_SCHEDULE_PREVIEW_OCCURRENCES: "3",
    PLURNK_SCHEDULE_MIN_INTERVAL_SEC: "0",
    PLURNK_SCHEDULE_MAX_PER_WORKSPACE: "0",
    PLURNK_SCHEDULE_MAX_TOTAL: "0",
};

interface Timer {
    readonly id: number;
    readonly callback: () => void;
    readonly delayMs: number;
    readonly at: number;
}

class FakeTime {
    now = DAY1_08;
    readonly timers = new Map<number, Timer>();
    #next = 1;
    readonly clock = (): number => this.now;
    readonly api: SchedulerTimers = {
        set: (callback, delayMs) => {
            const id = this.#next++;
            this.timers.set(id, { id, callback, delayMs, at: this.now + delayMs });
            return id;
        },
        clear: (handle) => {
            this.timers.delete(handle as number);
        },
    };

    async advance(to: number): Promise<void> {
        this.now = to;
        for (const timer of [...this.timers.values()].toSorted((a, b) => a.at - b.at)) {
            if (timer.at > to) continue;
            this.timers.delete(timer.id);
            timer.callback();
            await flush();
        }
    }
}

const flush = async (): Promise<void> => {
    for (let i = 0; i < 10; i += 1) await nextTick();
};

const catchProblem = async (fn: () => unknown): Promise<ProblemDetails> => {
    try {
        await fn();
    } catch (err) {
        if (err instanceof ScheduleFunctionalityError || err instanceof ScheduleDeliveryError) {
            return err.problem;
        }
        throw err;
    }
    assert.fail("expected schedule Problem");
};

const createHarness = async (envOverrides: Record<string, string> = {}) => {
    const time = new FakeTime();
    const defs = new Map<string, ScheduleDefinition>();
    let legacyState: unknown = null;
    const entryStore = new Map<string, WorkspaceModuleEntryRecord>();
    const actions = new Map<string, (params: Readonly<Record<string, unknown>>, context: ApplicationActionContext) => Promise<unknown>>();
    const externalActionCalls: Array<{ name: string; params: Readonly<Record<string, unknown>>; workspaceId?: number }> = [];
    const notifications: Array<{ workspaceId: number | null; event: DaemonNotificationEvent; data: unknown }> = [];
    const createdSessions: Array<{ name: string; persona?: string }> = [];
    const loopRuns: Array<{
        sessionId: number;
        prompt: string;
        source: string;
        kind?: "message" | "event";
        actor?: ExteriorActorProfile;
        loopId: number;
    }> = [];
    const dispatches: Array<{ actor: string; statements: readonly PlurnkStatement[] }> = [];
    const streamContents = new Map<string, string>();
    let eventListener: ApplicationEventHandler | null = null;
    let runtimeStreamListener: ApplicationRuntimeStreamHandler | null = null;
    let nextSessionId = 100;
    let nextLoopId = 1;
    const sessions = new Map<string, { id: number; name: string }>([["ops", { id: 1, name: "ops" }]]);

    const mod = Module.init({
        env: { ...BASE_ENV, ...envOverrides },
        clock: time.clock,
        timers: time.api,
        report: () => {},
    });

    const handle: FunctionalityFamilyHandle = {
        refresh: async () => {},
        invoke: async () => ({
            status: 200,
            body: {
                family: "schedule",
                definitions: [...defs.entries()].map(([alias, definition]) => ({
                    alias,
                    definition,
                    state: "active",
                    origin: "workspace",
                })),
                offset: 0,
                total: defs.size,
            },
        }),
    };

    const invokeModuleAction = async (
        name: string,
        params: Readonly<Record<string, unknown>>,
        context: ApplicationActionContext,
    ): Promise<unknown> => {
        const registered = actions.get(name);
        if (registered !== undefined) {
            return registered(params, context);
        }
        externalActionCalls.push({
            name,
            params,
            ...(context.scope === "daemon" ? {} : { workspaceId: context.workspaceId }),
        });
        return { status: 200 };
    };

    mod.setup({
        registerFunctionalityAdapter: () => handle,
        readWorkspaceEnvironment: async () => () => ({ TZ: "UTC" }),
        readSessionEnvironment: async () => () => ({ TZ: "UTC" }),
        readWorkspaceModuleState: async () => legacyState,
        writeWorkspaceModuleState: async (_ws, _owner, state) => {
            legacyState = structuredClone(state);
        },
        readWorkspaceModuleEntry: async (ws, owner, kind, k) => entryStore.get(`${ws}:${owner}:${kind}:${k}`) ?? null,
        listWorkspaceModuleEntries: async (ws, owner, kind) => {
            const prefix = `${ws}:${owner}:${kind}:`;
            return [...entryStore.entries()]
                .filter(([fullKey]) => fullKey.startsWith(prefix))
                .map(([, record]) => structuredClone(record));
        },
        writeWorkspaceModuleEntry: async (ws, owner, kind, k, value) => {
            const rec: WorkspaceModuleEntryRecord = {
                key: k,
                value: structuredClone(value),
                updatedAt: new Date(time.now).toISOString(),
            };
            entryStore.set(`${ws}:${owner}:${kind}:${k}`, rec);
            return structuredClone(rec);
        },
        deleteWorkspaceModuleEntry: async (ws, owner, kind, k) => entryStore.delete(`${ws}:${owner}:${kind}:${k}`),
        clearWorkspaceModuleEntries: async (ws, owner, kind) => {
            const prefix = `${ws}:${owner}:${kind}:`;
            let deleted = 0;
            for (const fullKey of [...entryStore.keys()]) {
                if (fullKey.startsWith(prefix)) {
                    entryStore.delete(fullKey);
                    deleted += 1;
                }
            }
            return deleted;
        },
        lowerClientCalls: async (calls) =>
            calls.map((call) => ({
                op: "note",
                aside: call.aside ?? null,
                target: null,
                headers: null,
                lineMarker: null,
                matcher: null,
                body: JSON.stringify(call),
                position: { line: 0, column: 0 },
            })),
        registerModuleAction: (reg) => {
            actions.set(reg.name, (p, ctx) => Promise.resolve(reg.handler(p, ctx)));
        },
        invokeModuleAction,
    });

    await mod.start({
        listWorkspaces: async () => [
            { id: 1, name: "ws1", projectRoot: null, projectLabel: null, createdAt: "", archivedAt: null },
        ],
        listSessions: async () => [...sessions.values()] as never,
        createSession: async ({ name, persona }) => {
            const resolvedName = name ?? `auto_${nextSessionId}`;
            const sessionId = ++nextSessionId;
            sessions.set(resolvedName, { id: sessionId, name: resolvedName });
            createdSessions.push({ name: resolvedName, ...(persona == null ? {} : { persona }) });
            return { sessionId, sessionName: resolvedName };
        },
        runLoop: async (args) => {
            const loopId = nextLoopId++;
            loopRuns.push({
                sessionId: args.sessionId,
                prompt: args.prompt,
                source: args.source ?? "",
                ...(args.kind === undefined ? {} : { kind: args.kind }),
                ...(args.actor === undefined ? {} : { actor: args.actor }),
                loopId,
            });
            return { status: 200, action: "enqueued_new_loop", loopId } as never;
        },
        dispatchClientAction: async ({ actor, statements, onLoop }) => {
            const loopId = nextLoopId++;
            onLoop?.({ sessionId: 1, loopId });
            dispatches.push({ actor, statements });
            for (const stmt of statements) {
                if (stmt.op === "note" && typeof stmt.body === "string") {
                    const call = JSON.parse(stmt.body) as {
                        server?: string;
                        tool?: string;
                        arguments?: { alias?: string; status?: string };
                    };
                    if (
                        call.server === "plurnk"
                        && call.tool === "schedule"
                        && typeof call.arguments?.alias === "string"
                        && typeof call.arguments.status === "string"
                    ) {
                        await invokeModuleAction(
                            "workspace.schedule.status",
                            { alias: call.arguments.alias, status: call.arguments.status },
                            { scope: "workspace", workspaceId: 1 },
                        );
                    }
                }
            }
            return [{ status: 200, resource: `note://_plurnk/${loopId}/1/1`, detail: "ok" }];
        },
        readEntry: async ({ target, channel = "body", offset = 0 }) => {
            const full = streamContents.get(target);
            if (full === undefined) {
                return {
                    status: 404,
                    problem: {
                        type: "https://problems.plurnk.xyz/daemon/entry/entry-not-found",
                        title: "Not found",
                        status: 404,
                        detail: "Entry not found.",
                    },
                    entry: null,
                };
            }
            const chars = Array.from(full);
            const sliced = chars.slice(offset).join("");
            return {
                status: 200,
                entry: {
                    entryId: 1,
                    target,
                    channels: {
                        [channel]: {
                            content: sliced,
                            contentOffset: offset,
                            contentLength: chars.length,
                            mimetype: "application/x-ndjson",
                            weight: 1,
                            state: "passive",
                        },
                    },
                },
            };
        },
        subscribeToEvents: (cb) => {
            eventListener = cb;
            return () => {
                eventListener = null;
            };
        },
        subscribeToRuntimeStream: (cb) => {
            runtimeStreamListener = cb;
            return () => {
                runtimeStreamListener = null;
            };
        },
        emitNotification: <E extends DaemonNotificationEvent>(
            workspaceId: number | null,
            event: E,
            data: DaemonNotificationPayloadMap[E],
        ) => {
            notifications.push({ workspaceId, event, data });
            if (eventListener !== null) {
                eventListener(
                    workspaceId,
                    event,
                    data,
                    toDaemonNotification(notifications.length, workspaceId, event, data, time.now),
                );
            }
        },
        invokeModuleAction,
    });

    const upsert = async (
        alias: string,
        rawDef: Record<string, unknown>,
        identity: {
            workspaceId: number;
            isAdmin?: boolean;
            actor?: ExteriorActorProfile;
            sessionName?: string;
            scheduleAccess?: "none" | "read" | "write";
            scopes?: readonly string[];
        } = { workspaceId: 1 },
    ) => {
        const admitted = await mod.functionality.admit({ alias, ...rawDef }, identity);
        defs.set(alias, admitted.definition);
        const prepared = await mod.functionality.prepare({
            workspaceId: 1,
            signal: new AbortController().signal,
            enabled: new Map([...defs.entries()].map(([k, v]) => [k, { definition: v }])),
            previous: null,
            failure: "reject",
            progress: () => undefined,
            admissions: [admitted],
            retain: () => () => {},
        });
        prepared.publish();
        await prepared.commit();
        return { admitted, prepared };
    };

    const removeAlias = async (alias: string) => {
        defs.delete(alias);
        const prepared = await mod.functionality.prepare({
            workspaceId: 1,
            signal: new AbortController().signal,
            enabled: new Map([...defs.entries()].map(([k, v]) => [k, { definition: v }])),
            previous: null,
            failure: "reject",
            progress: () => undefined,
            admissions: [],
            retain: () => () => {},
        });
        prepared.publish();
        await prepared.commit();
    };
    actions.set("workspace.schedule.remove", async (params) => {
        if (typeof params.alias === "string") {
            await removeAlias(params.alias);
        }
        return { status: 200 };
    });

    const appendStreamLine = (target: string, lineObj: Record<string, unknown>) => {
        const prev = streamContents.get(target) ?? "";
        const nextContent = `${prev}${JSON.stringify(lineObj)}\n`;
        streamContents.set(target, nextContent);
        runtimeStreamListener?.(1, "stream/event", {
            entryId: 1,
            sessionId: 1,
            target,
            channel: "body",
            state: "passive",
            contentLength: Array.from(nextContent).length,
            mimetype: "application/x-ndjson",
        });
    };

    return {
        time,
        mod,
        defs,
        getLegacyState: () => legacyState,
        setLegacyState: (v: unknown) => {
            legacyState = v;
        },
        entryStore,
        actions,
        externalActionCalls,
        notifications,
        scheduleNotifications: (): ScheduleChangedNotification[] =>
            notifications
                .filter((n) => n.event === "xyz.plurnk.schedule.changed")
                .map((n) => n.data as ScheduleChangedNotification),
        createdSessions,
        loopRuns,
        dispatches,
        emitEvent: <E extends DaemonNotificationEvent>(
            workspaceId: number | null,
            event: E,
            data: DaemonNotificationPayloadMap[E],
        ) => {
            eventListener?.(workspaceId, event, data, toDaemonNotification(999, workspaceId, event, data, time.now));
        },
        appendStreamLine,
        upsert,
        removeAlias,
        invokeAction: invokeModuleAction,
    };
};

test("{§schedule-ledger} workspace_module_entries occurrence persistence migrates legacy ledger entries forward without cadence reset", async (t) => {
    const h = await createHarness();
    t.after(() => h.mod.stop());

    // Archive workspace 1 so in-RAM ledger is evicted, then seed a legacy v1 @plurnk/plurnk-schedule/ledger state blob.
    await h.mod.functionality.scheduler.sync(1, new Map(), { preserveLedger: true });
    const legacyDef: ScheduleDefinition = {
        rule: "once",
        target: "session://ops",
        prompt: "Legacy task.",
    };
    h.setLegacyState({
        version: 1,
        entries: {
            "legacy-once": {
                definitionHash: hashDefinition(legacyDef),
                createdAt: DAY1_08 - 5_000,
                status: "done",
                lastFiredAt: DAY1_08 - 1_000,
                doneAt: DAY1_08 - 1_000,
                lastDoneAt: DAY1_08 - 1_000,
                loopId: 77,
            },
        },
    });
    h.defs.set("legacy-once", legacyDef);

    // Reloading ledger migrates the legacy entry into workspace_module_entries and clears the legacy blob!
    await h.mod.functionality.scheduler.sync(
        1,
        await h.mod.functionality.filterSyncableRules(1, [{ alias: "legacy-once", definition: legacyDef, origin: "workspace" }]),
    );
    assert.equal(h.getLegacyState(), null, "legacy monolithic state cleared after forward migration");
    const migratedRecord = h.entryStore.get("1:@plurnk/plurnk-schedule:occurrence:legacy-once");
    assert.ok(migratedRecord !== undefined, "migrated into workspace_module_entries");
    assert.equal(h.mod.functionality.scheduler.ledgerEntry(1, "legacy-once")?.status, "done");
    assert.equal(h.mod.functionality.scheduler.ledgerEntry(1, "legacy-once")?.loopId, 77);

    // Removing the obligation deletes its workspace_module_entries row and emits xyz.plurnk.schedule.changed removed.
    await h.removeAlias("legacy-once");
    assert.equal(h.entryStore.has("1:@plurnk/plurnk-schedule:occurrence:legacy-once"), false);
    assert.ok(h.scheduleNotifications().some((n) => n.alias === "legacy-once" && n.event === "removed"));
});

test("{§schedule-ledger} (canonicalRule, sticky) continuity preserves status, occurrence, and lastDoneAt across metadata/payload/extension edits and resets on rule or sticky change", async (t) => {
    const h = await createHarness();
    t.after(() => h.mod.stop());

    await h.upsert("daily-read", {
        rule: "DTSTART;VALUE=DATE:20261221\nRRULE:FREQ=DAILY",
        title: "Read 20 pages",
        description: "Chapter 1",
        owner: "acp://mom",
        assignee: "acp://kid1",
        sticky: false,
        "funishments:points": 10,
    });

    await h.invokeAction("workspace.schedule.status", { alias: "daily-read", status: "review" }, { scope: "workspace", workspaceId: 1 });
    const doneRes = (await h.invokeAction(
        "workspace.schedule.status",
        { alias: "daily-read", status: "done" },
        { scope: "workspace", workspaceId: 1 },
    )) as { status: string; occurrence: string; reviewAt: string | null; doneAt: string | null; lastDoneAt: string | null };
    assert.equal(doneRes.status, "done");
    assert.equal(doneRes.occurrence, "2026-12-21");
    assert.ok(doneRes.reviewAt !== null && doneRes.doneAt !== null && doneRes.lastDoneAt !== null);

    // Edit title, description, owner, assignee, on, and vendor extension -> preserves status, occurrence, reviewAt, doneAt, and lastDoneAt!
    const { prepared: afterMetaEdit } = await h.upsert("daily-read", {
        rule: "DTSTART;VALUE=DATE:20261221\nRRULE:FREQ=DAILY",
        title: "Read 30 pages",
        description: "Chapters 1-2",
        owner: "acp://dad",
        assignee: "acp://kid2",
        sticky: false,
        on: "workspace:///reading/**",
        "funishments:points": 25,
    });
    const detailAfterEdit = (afterMetaEdit.outcomes.get("daily-read") as { detail: Record<string, unknown> }).detail;
    assert.equal(detailAfterEdit.status, "done");
    assert.equal(detailAfterEdit.occurrence, "2026-12-21");
    assert.equal(detailAfterEdit.title, "Read 30 pages");
    assert.equal(detailAfterEdit.owner, "acp://dad");
    assert.equal(detailAfterEdit.assignee, "acp://kid2");
    assert.equal(detailAfterEdit.reviewAt, doneRes.reviewAt);
    assert.equal(detailAfterEdit.doneAt, doneRes.doneAt);
    assert.equal(detailAfterEdit.lastDoneAt, doneRes.lastDoneAt);

    // Flipping `sticky: false -> true` resets temporal continuity!
    const { prepared: afterStickyChange } = await h.upsert("daily-read", {
        rule: "DTSTART;VALUE=DATE:20261221\nRRULE:FREQ=DAILY",
        title: "Read 30 pages",
        sticky: true,
        "funishments:points": 25,
    });
    const detailAfterSticky = (afterStickyChange.outcomes.get("daily-read") as { detail: Record<string, unknown> }).detail;
    assert.equal(detailAfterSticky.status, "open");
    assert.equal(detailAfterSticky.doneAt, null);
    assert.equal(detailAfterSticky.lastDoneAt, null);

    // Settle again, then change `rule` -> resets continuity!
    await h.invokeAction("workspace.schedule.status", { alias: "daily-read", status: "done" }, { scope: "workspace", workspaceId: 1 });
    assert.notEqual(h.mod.functionality.scheduler.ledgerEntry(1, "daily-read")?.lastDoneAt, null);

    const { prepared: afterRuleChange } = await h.upsert("daily-read", {
        rule: "DTSTART;VALUE=DATE:20261221\nRRULE:FREQ=WEEKLY",
        title: "Read 30 pages",
        sticky: true,
    });
    const detailAfterRule = (afterRuleChange.outcomes.get("daily-read") as { detail: Record<string, unknown> }).detail;
    assert.equal(detailAfterRule.status, "open");
    assert.equal(detailAfterRule.lastDoneAt, null);
});

test("{§schedule-ledger} sticky vs non-sticky VALUE=DATE rollover, midnight day-end expiry, pre-DTSTART 409 guard, and sticky reopen occurrence preservation", async (t) => {
    const h = await createHarness();
    t.after(() => h.mod.stop());

    await h.upsert("non-sticky-chore", {
        rule: "DTSTART;VALUE=DATE:20261221\nRRULE:FREQ=DAILY",
        title: "Brush teeth",
        sticky: false,
    });
    await h.upsert("sticky-homework", {
        rule: "DTSTART;VALUE=DATE:20261221\nRRULE:FREQ=DAILY",
        title: "Math worksheet",
        sticky: true,
    });
    await h.upsert("weekly-trash", {
        rule: "DTSTART;VALUE=DATE:20261221\nRRULE:FREQ=WEEKLY;BYDAY=MO",
        title: "Take out trash",
        sticky: false,
    });
    await h.upsert("single-day-form", {
        rule: "2026-12-21",
        title: "Sign permission slip",
        sticky: false,
    });
    await h.upsert("future-task", {
        rule: "2026-12-25",
        title: "Holiday check-in",
        sticky: true,
    });

    // B6.2: Pre-DTSTART transitions to `review` or `done` refuse with 409 `schedule-not-active`!
    for (const prematureStatus of ["review", "done"] as const) {
        const prob = await catchProblem(() =>
            h.invokeAction("workspace.schedule.status", { alias: "future-task", status: prematureStatus }, { scope: "workspace", workspaceId: 1 }),
        );
        assert.equal(prob.status, 409);
        assert.match(prob.type, /\/schedule-not-active$/u);
        assert.match(prob.detail, /has not reached its first scheduled occurrence yet/u);
    }

    // B6.2: `advanceWindowEntry` resets any pre-DTSTART `"done"` (`occurrence: null`) record to `"open"` once DTSTART arrives.
    const futureDef = h.defs.get("future-task")!;
    const futureParsed = parseRule(futureDef.rule);
    const resetPreStart = advanceWindowEntry(
        {
            definitionHash: temporalContinuityHash(futureParsed.text, true),
            createdAt: DAY1_08,
            status: "done",
            occurrence: null,
            lastFiredAt: null,
            reviewAt: null,
            doneAt: DAY1_08,
            lastDoneAt: DAY1_08,
            loopId: null,
        },
        { definition: futureDef, parsed: futureParsed },
        Date.UTC(2026, 11, 25, 1, 0, 0),
    );
    assert.equal(resetPreStart.changed, true);
    assert.equal(resetPreStart.entry.status, "open");
    assert.equal(resetPreStart.entry.occurrence, "2026-12-25");
    assert.equal(resetPreStart.entry.doneAt, null);

    // Day 1 (Monday 2026-12-21):
    // - Settle `non-sticky-chore` and `sticky-homework` to `done`.
    // - Put `weekly-trash` in `review` (left unsettled across midnight!).
    // - Leave `single-day-form` in `open` (left unsettled across midnight!).
    await h.invokeAction("workspace.schedule.status", { alias: "non-sticky-chore", status: "done" }, { scope: "workspace", workspaceId: 1 });
    await h.invokeAction("workspace.schedule.status", { alias: "sticky-homework", status: "done" }, { scope: "workspace", workspaceId: 1 });
    await h.invokeAction("workspace.schedule.status", { alias: "weekly-trash", status: "review" }, { scope: "workspace", workspaceId: 1 });
    assert.equal(h.mod.functionality.scheduler.ledgerEntry(1, "weekly-trash")?.occurrence, "2026-12-21");
    assert.equal(h.mod.functionality.scheduler.ledgerEntry(1, "single-day-form")?.occurrence, "2026-12-21");

    // Advance across midnight to Day 2 (Tuesday 2026-12-22T00:05:00Z):
    // - `non-sticky-chore` & `sticky-homework` advance from `done` to `open` (`2026-12-22`) at 0 model loops, preserving `lastDoneAt`!
    // - `weekly-trash` (unsettled `review`) and `single-day-form` (unsettled `open`) expire at midnight to `{ status: "open", occurrence: null, reviewAt: null }`, emitting `xyz.plurnk.schedule.changed`!
    const notifsBeforeMidnight = h.scheduleNotifications().length;
    await h.time.advance(Date.UTC(2026, 11, 22, 0, 5, 0));
    assert.equal(h.loopRuns.length, 0, "declarative midnight rollover and expiry consume 0 model tokens");

    const day2NonSticky = h.mod.functionality.scheduler.ledgerEntry(1, "non-sticky-chore");
    const day2Sticky = h.mod.functionality.scheduler.ledgerEntry(1, "sticky-homework");
    assert.equal(day2NonSticky?.status, "open");
    assert.equal(day2NonSticky?.occurrence, "2026-12-22");
    assert.notEqual(day2NonSticky?.lastDoneAt, null);
    assert.equal(day2Sticky?.status, "open");
    assert.equal(day2Sticky?.occurrence, "2026-12-22");
    assert.notEqual(day2Sticky?.lastDoneAt, null);

    const expiredWeekly = h.mod.functionality.scheduler.ledgerEntry(1, "weekly-trash");
    assert.equal(expiredWeekly?.status, "open");
    assert.equal(expiredWeekly?.occurrence, null, "missed non-sticky weekly occurrence expires to null after midnight");
    assert.equal(expiredWeekly?.reviewAt, null);

    const expiredSingle = h.mod.functionality.scheduler.ledgerEntry(1, "single-day-form");
    assert.equal(expiredSingle?.status, "open");
    assert.equal(expiredSingle?.occurrence, null, "missed non-sticky single-day occurrence expires to null after midnight");

    const midnightNotifs = h.scheduleNotifications().slice(notifsBeforeMidnight);
    assert.ok(midnightNotifs.some((n) => n.alias === "weekly-trash" && n.event === "status" && n.status === "open" && n.occurrence === undefined));
    assert.ok(midnightNotifs.some((n) => n.alias === "single-day-form" && n.event === "status" && n.status === "open" && n.occurrence === undefined));

    // Trying to submit `weekly-trash` or `single-day-form` to `review` or `done` on Tuesday refuses with 409 `schedule-not-active`!
    for (const inactiveAlias of ["weekly-trash", "single-day-form"]) {
        const inactiveProb = await catchProblem(() =>
            h.invokeAction("workspace.schedule.status", { alias: inactiveAlias, status: "done" }, { scope: "workspace", workspaceId: 1 }),
        );
        assert.equal(inactiveProb.status, 409);
        assert.match(inactiveProb.type, /\/schedule-not-active$/u);
    }

    // On Day 2 (`2026-12-22`), leave `sticky-homework` in `review` across midnight into Day 3 (`2026-12-23`)!
    await h.invokeAction("workspace.schedule.status", { alias: "sticky-homework", status: "review" }, { scope: "workspace", workspaceId: 1 });
    await h.time.advance(Date.UTC(2026, 11, 23, 9, 0, 0));

    const day3NonSticky = h.mod.functionality.scheduler.ledgerEntry(1, "non-sticky-chore");
    const day3Sticky = h.mod.functionality.scheduler.ledgerEntry(1, "sticky-homework");
    assert.equal(day3NonSticky?.status, "open");
    assert.equal(day3NonSticky?.occurrence, "2026-12-23");
    assert.equal(day3Sticky?.status, "review");
    assert.equal(day3Sticky?.occurrence, "2026-12-22", "sticky obligation retains overdue occurrence key");

    // B6.1: Settle overdue `sticky-homework` (`2026-12-22`) to `done` on `2026-12-23`, then reopen (`done -> open` and `done -> review`)!
    const settledSticky = (await h.invokeAction(
        "workspace.schedule.status",
        { alias: "sticky-homework", status: "done" },
        { scope: "workspace", workspaceId: 1 },
    )) as { status: string; occurrence: string; doneAt: string | null };
    assert.equal(settledSticky.status, "done");
    assert.equal(settledSticky.occurrence, "2026-12-22");
    assert.notEqual(settledSticky.doneAt, null);

    const reopenedOpen = (await h.invokeAction(
        "workspace.schedule.status",
        { alias: "sticky-homework", status: "open" },
        { scope: "workspace", workspaceId: 1 },
    )) as { status: string; occurrence: string; doneAt: string | null; reviewAt: string | null; lastDoneAt: string | null };
    assert.equal(reopenedOpen.status, "open");
    assert.equal(reopenedOpen.occurrence, "2026-12-22", "reopening sticky overdue obligation preserves 2026-12-22 occurrence");
    assert.equal(reopenedOpen.doneAt, null);
    assert.equal(reopenedOpen.reviewAt, null);
    assert.notEqual(reopenedOpen.lastDoneAt, null);

    await h.invokeAction("workspace.schedule.status", { alias: "sticky-homework", status: "done" }, { scope: "workspace", workspaceId: 1 });
    const reopenedReview = (await h.invokeAction(
        "workspace.schedule.status",
        { alias: "sticky-homework", status: "review" },
        { scope: "workspace", workspaceId: 1 },
    )) as { status: string; occurrence: string; doneAt: string | null; reviewAt: string | null };
    assert.equal(reopenedReview.status, "review");
    assert.equal(reopenedReview.occurrence, "2026-12-22", "done -> review on sticky overdue obligation preserves 2026-12-22 occurrence");
    assert.equal(reopenedReview.doneAt, null);
    assert.notEqual(reopenedReview.reviewAt, null);

    // Advance to next Monday (2026-12-28T00:05:00Z): `weekly-trash` becomes active again with `occurrence: "2026-12-28"`!
    await h.time.advance(Date.UTC(2026, 11, 28, 0, 5, 0));
    const nextMondayTrash = h.mod.functionality.scheduler.ledgerEntry(1, "weekly-trash");
    assert.equal(nextMondayTrash?.status, "open");
    assert.equal(nextMondayTrash?.occurrence, "2026-12-28");
    const doneMondayTrash = (await h.invokeAction(
        "workspace.schedule.status",
        { alias: "weekly-trash", status: "done" },
        { scope: "workspace", workspaceId: 1 },
    )) as { status: string; occurrence: string };
    assert.equal(doneMondayTrash.status, "done");
    assert.equal(doneMondayTrash.occurrence, "2026-12-28");
});

test("{§schedule-principals} non-admin participant authorization matrix across canViewDefinition, admit, assertActionAllowed, run, and bilateral status transitions", async (t) => {
    const h = await createHarness();
    t.after(() => h.mod.stop());

    const mom: ExteriorActorProfile = { id: "mom", handle: "mom" };
    const kid1: ExteriorActorProfile = { id: "kid1", handle: "kid1" };
    const eve: ExteriorActorProfile = { id: "eve", handle: "eve" };
    const adapter = h.mod.functionality;

    // 1. Unauthenticated non-admin (`isAdmin: false`, `actor: undefined`) is refused across all surfaces.
    assert.equal(adapter.canViewDefinition("x", { rule: "manual", title: "X", owner: "acp://mom" }, { workspaceId: 1, isAdmin: false }), false);
    assert.equal(
        (await catchProblem(() => adapter.admit({ alias: "x", title: "X" }, { workspaceId: 1, isAdmin: false }))).type,
        "https://problems.plurnk.xyz/schedule/functionality/schedule-forbidden",
    );
    assert.equal(
        (await catchProblem(() =>
            h.invokeAction("workspace.schedule.status", { alias: "x", status: "review" }, { scope: "workspace", workspaceId: 1, isAdmin: false }),
        )).type,
        "https://problems.plurnk.xyz/schedule/functionality/schedule-forbidden",
    );

    // 2. Participant `mom` authors a declarative obligation without `owner` -> stamps `owner: "acp://mom"`.
    const { admitted: momTask } = await h.upsert(
        "clean-room",
        { rule: "2026-12-21", title: "Clean room", assignee: "acp://kid1" },
        { workspaceId: 1, isAdmin: false, actor: mom },
    );
    assert.equal(momTask.definition.owner, "acp://mom");

    // 3. Visibility scoping (`canViewDefinition`): mom (owner) and kid1 (assignee) see `clean-room`; eve does not; admin sees all.
    assert.equal(adapter.canViewDefinition("clean-room", momTask.definition, { workspaceId: 1, isAdmin: false, actor: mom }), true);
    assert.equal(adapter.canViewDefinition("clean-room", momTask.definition, { workspaceId: 1, isAdmin: false, actor: kid1 }), true);
    assert.equal(adapter.canViewDefinition("clean-room", momTask.definition, { workspaceId: 1, isAdmin: false, actor: eve }), false);
    assert.equal(adapter.canViewDefinition("clean-room", momTask.definition, { workspaceId: 1, isAdmin: true, actor: eve }), true);

    // 4. Participant `kid1` is refused `403 schedule-execution-forbidden` on `prompt`, `run`, or `on` payloads, and `403 schedule-owner-forbidden` on foreign `owner`.
    for (const forbiddenPayload of [
        { alias: "p1", target: "session://ops", prompt: "Run loop" },
        { alias: "p2", run: [{ server: "plurnk", tool: "note", arguments: { text: "hi" } }] },
        { alias: "p3", title: "Trigger", on: "src/**/*.ts" },
    ]) {
        const prob = await catchProblem(() =>
            adapter.admit(forbiddenPayload, { workspaceId: 1, isAdmin: false, actor: kid1 }),
        );
        assert.equal(prob.status, 403);
        assert.equal(prob.type, "https://problems.plurnk.xyz/schedule/functionality/schedule-execution-forbidden");
    }

    const foreignOwnerProb = await catchProblem(() =>
        adapter.admit({ alias: "spoof", title: "Spoof", owner: "acp://mom" }, { workspaceId: 1, isAdmin: false, actor: kid1 }),
    );
    assert.equal(foreignOwnerProb.status, 403);
    assert.equal(foreignOwnerProb.type, "https://problems.plurnk.xyz/schedule/functionality/schedule-owner-forbidden");

    // 5. Assignee `kid1` cannot replace, enable, disable, or remove `mom`'s obligation (`403 schedule-owner-forbidden`), while `mom` can!
    for (const verb of ["replace", "enable", "disable", "remove"] as const) {
        const prob = await catchProblem(() =>
            adapter.assertActionAllowed(
                verb,
                "clean-room",
                { origin: "workspace", definition: momTask.definition, enabled: true },
                { workspaceId: 1, isAdmin: false, actor: kid1 },
                { rule: "manual", title: "Hijack", owner: "acp://kid1" },
            ),
        );
        assert.equal(prob.status, 403);
        assert.equal(prob.type, "https://problems.plurnk.xyz/schedule/functionality/schedule-owner-forbidden");
    }
    adapter.assertActionAllowed(
        "remove",
        "clean-room",
        { origin: "workspace", definition: momTask.definition, enabled: true },
        { workspaceId: 1, isAdmin: false, actor: mom },
    );

    // 6. `workspace.schedule.run` refuses any non-admin actor (`403 schedule-execution-forbidden`).
    const runProb = await catchProblem(() =>
        h.invokeAction("workspace.schedule.run", { alias: "clean-room" }, { scope: "workspace", workspaceId: 1, isAdmin: false, actor: mom }),
    );
    assert.equal(runProb.status, 403);
    assert.equal(runProb.type, "https://problems.plurnk.xyz/schedule/functionality/schedule-execution-forbidden");

    // 7. Bilateral `workspace.schedule.status`:
    // - Unrelated actor `eve` gets `404 not-found`.
    const eveProb = await catchProblem(() =>
        h.invokeAction("workspace.schedule.status", { alias: "clean-room", status: "review" }, { scope: "workspace", workspaceId: 1, isAdmin: false, actor: eve }),
    );
    assert.equal(eveProb.status, 404);

    // - Assignee `kid1` (`assignee !== owner`) can transition `open <-> review`, but is refused `403 schedule-transition-forbidden` on `done` and `fail`!
    const kidReview = (await h.invokeAction(
        "workspace.schedule.status",
        { alias: "clean-room", status: "review" },
        { scope: "workspace", workspaceId: 1, isAdmin: false, actor: kid1 },
    )) as { status: string };
    assert.equal(kidReview.status, "review");

    for (const forbiddenStatus of ["done", "fail"] as const) {
        const transProb = await catchProblem(() =>
            h.invokeAction(
                "workspace.schedule.status",
                { alias: "clean-room", status: forbiddenStatus },
                { scope: "workspace", workspaceId: 1, isAdmin: false, actor: kid1 },
            ),
        );
        assert.equal(transProb.status, 403);
        assert.equal(transProb.type, "https://problems.plurnk.xyz/schedule/functionality/schedule-transition-forbidden");
    }

    const kidReopen = (await h.invokeAction(
        "workspace.schedule.status",
        { alias: "clean-room", status: "open" },
        { scope: "workspace", workspaceId: 1, isAdmin: false, actor: kid1 },
    )) as { status: string };
    assert.equal(kidReopen.status, "open");
    await h.invokeAction("workspace.schedule.status", { alias: "clean-room", status: "review" }, { scope: "workspace", workspaceId: 1, isAdmin: false, actor: kid1 });

    // - Owner `mom` settles `review -> done` cleanly at 0 model tokens!
    const momDone = (await h.invokeAction(
        "workspace.schedule.status",
        { alias: "clean-room", status: "done" },
        { scope: "workspace", workspaceId: 1, isAdmin: false, actor: mom },
    )) as { status: string; doneAt: string | null };
    assert.equal(momDone.status, "done");
    assert.notEqual(momDone.doneAt, null);
    assert.equal(h.loopRuns.length, 0, "human-owned bilateral lifecycle runs 0 model turns");

    // B3: Non-owner assignee `kid1` CANNOT reopen or return a settled `done` (or `fail`) obligation to `open` or `review`!
    for (const reopenAttempt of ["open", "review"] as const) {
        const reopenProb = await catchProblem(() =>
            h.invokeAction(
                "workspace.schedule.status",
                { alias: "clean-room", status: reopenAttempt },
                { scope: "workspace", workspaceId: 1, isAdmin: false, actor: kid1 },
            ),
        );
        assert.equal(reopenProb.status, 403);
        assert.equal(reopenProb.type, "https://problems.plurnk.xyz/schedule/functionality/schedule-transition-forbidden");
    }

    // Owner `mom` marks `fail` -> assignee `kid1` still cannot reopen `fail -> open` or `fail -> review`, while owner `mom` CAN reopen to `open`!
    await h.invokeAction(
        "workspace.schedule.status",
        { alias: "clean-room", status: "fail" },
        { scope: "workspace", workspaceId: 1, isAdmin: false, actor: mom },
    );
    const failReopenProb = await catchProblem(() =>
        h.invokeAction(
            "workspace.schedule.status",
            { alias: "clean-room", status: "open" },
            { scope: "workspace", workspaceId: 1, isAdmin: false, actor: kid1 },
        ),
    );
    assert.equal(failReopenProb.status, 403);
    assert.equal(failReopenProb.type, "https://problems.plurnk.xyz/schedule/functionality/schedule-transition-forbidden");

    const momReopened = (await h.invokeAction(
        "workspace.schedule.status",
        { alias: "clean-room", status: "open" },
        { scope: "workspace", workspaceId: 1, isAdmin: false, actor: mom },
    )) as { status: string };
    assert.equal(momReopened.status, "open");
});

test("{§schedule-principals} narrow schedule:read and schedule:write capability scopes govern pure declarative obligations while refusing executable schedules, and slash-namespaced actor IDs (roblox/1003) encode as acp://roblox%2F1003", async (t) => {
    const h = await createHarness();
    t.after(() => h.mod.stop());
    const adapter = h.mod.functionality;

    // Seed one admin executable prompt schedule and one admin pure declarative obligation.
    const { admitted: execSched } = await h.upsert("admin-cron", {
        rule: "0 * * * *",
        target: "session://ops",
        prompt: "System check.",
    });
    const { admitted: teamTask } = await h.upsert("team-task", {
        rule: "2026-12-21",
        title: "Review PR queue",
        owner: "acp://alice",
        assignee: "acp://bob",
    });

    const readerIdentity = { workspaceId: 1, isAdmin: false, sessionName: "reader", scopes: ["schedule:read"] as const };
    const writerIdentity = { workspaceId: 1, isAdmin: false, sessionName: "coordinator", scopes: ["schedule:write"] as const };

    // 1. `schedule:read` sees pure declarative obligations (`team-task`), never sees executable schedules (`admin-cron`), and cannot mutate or transition foreign obligations (nor do distinct session:// principals ever collide).
    assert.equal(adapter.canViewDefinition("team-task", teamTask.definition, readerIdentity), true);
    assert.equal(adapter.canViewDefinition("admin-cron", execSched.definition, readerIdentity), false);
    assert.equal(
        adapter.canViewDefinition(
            "coach-only",
            { rule: "manual", title: "Coach Private", owner: "session://coach" },
            { workspaceId: 1, isAdmin: false, sessionName: "reader" },
        ),
        false,
        "distinct attenuated session:// principals never match each other",
    );
    assert.equal(
        (await catchProblem(() =>
            adapter.admit({ alias: "illegal", title: "Foreign", owner: "acp://alice" }, readerIdentity),
        )).type,
        "https://problems.plurnk.xyz/schedule/functionality/schedule-owner-forbidden",
    );
    assert.equal(
        (await catchProblem(() =>
            h.invokeAction(
                "workspace.schedule.status",
                { alias: "team-task", status: "done" },
                { scope: "workspace", workspaceId: 1, isAdmin: false, sessionName: "reader", scopes: ["schedule:read"] },
            ),
        )).type,
        "https://problems.plurnk.xyz/schedule/functionality/schedule-transition-forbidden",
    );

    // 2. `schedule:write` still fails `403 schedule-execution-forbidden` on `prompt`, `run`, `on`, mutating `admin-cron`, or calling `workspace.schedule.run`!
    for (const badDef of [
        { alias: "w-prompt", target: "session://ops", prompt: "No." },
        { alias: "w-run", run: [{ server: "plurnk", tool: "note", arguments: { text: "No." } }] },
        { alias: "w-on", title: "Trigger", on: "src/**/*.ts" },
    ]) {
        const prob = await catchProblem(() => adapter.admit(badDef, writerIdentity));
        assert.equal(prob.status, 403);
        assert.equal(prob.type, "https://problems.plurnk.xyz/schedule/functionality/schedule-execution-forbidden");
    }
    for (const verb of ["replace", "enable", "disable", "remove"] as const) {
        const prob = await catchProblem(() =>
            adapter.assertOperationAllowed(
                verb,
                "admin-cron",
                { origin: "workspace", definition: execSched.definition, enabled: true },
                writerIdentity,
            ),
        );
        assert.equal(prob.status, 403);
        assert.equal(prob.type, "https://problems.plurnk.xyz/schedule/functionality/schedule-execution-forbidden");
    }
    assert.equal(
        (await catchProblem(() =>
            h.invokeAction(
                "workspace.schedule.run",
                { alias: "team-task" },
                { scope: "workspace", workspaceId: 1, isAdmin: false, sessionName: "coordinator", scheduleAccess: "write" },
            ),
        )).type,
        "https://problems.plurnk.xyz/schedule/functionality/schedule-execution-forbidden",
    );
    assert.equal(
        (await catchProblem(() =>
            h.invokeAction(
                "workspace.schedule.status",
                { alias: "admin-cron", status: "done" },
                { scope: "workspace", workspaceId: 1, isAdmin: false, sessionName: "coordinator", scheduleAccess: "write" },
            ),
        )).type,
        "https://problems.plurnk.xyz/schedule/functionality/schedule-execution-forbidden",
    );

    // 3. `schedule:write` allows authoring pure declarative tasks with explicit foreign `owner`/`assignee` (or defaulting omitted `owner` to `callerUri`), modifying/removing them, and transitioning any pure declarative task across `open | review | done | fail`!
    const { admitted: delegatedTask } = await h.upsert(
        "roblox-quest",
        {
            rule: "2026-12-21",
            title: "Complete obby stage 3",
            owner: "session://coach",
            assignee: "acp://roblox%2F1003",
        },
        writerIdentity,
    );
    assert.equal(delegatedTask.definition.owner, "session://coach", "schedule:write preserves explicit owner");
    assert.equal(delegatedTask.definition.assignee, "acp://roblox%2F1003");

    const { admitted: defaultedOwnerTask } = await h.upsert(
        "coord-note",
        { rule: "2026-12-21", title: "Triage backlog" },
        writerIdentity,
    );
    assert.equal(defaultedOwnerTask.definition.owner, "session://coordinator", "omitted owner defaults to callerUri");
    await adapter.assertOperationAllowed(
        "remove",
        "team-task",
        { origin: "workspace", definition: teamTask.definition, enabled: true },
        writerIdentity,
    );

    const writerDone = (await h.invokeAction(
        "workspace.schedule.status",
        { alias: "team-task", status: "done" },
        { scope: "workspace", workspaceId: 1, isAdmin: false, sessionName: "coordinator", scopes: ["schedule:write"] },
    )) as { status: string };
    assert.equal(writerDone.status, "done");

    // 4. B7 + B2: Slash-namespaced exterior actor `roblox/1003` authors self-owned obligation (`acp://roblox%2F1003`), views assigned `roblox-quest`, submits `open -> review` waking `session://coach` with `kind: "event"`, `source: "schedule:///rules/roblox-quest#review"`, and `submittedBy: acp://roblox%2F1003 (builder_1003)`!
    const robloxPlayer: ExteriorActorProfile = { id: "roblox/1003", handle: "builder_1003", name: "Builder 1003" };
    const { admitted: playerSelfTask } = await h.upsert(
        "player-goal",
        { rule: "2026-12-21", title: "Collect 50 coins" },
        { workspaceId: 1, isAdmin: false, actor: robloxPlayer },
    );
    assert.equal(playerSelfTask.definition.owner, "acp://roblox%2F1003");
    assert.equal(adapter.canViewDefinition("player-goal", playerSelfTask.definition, { workspaceId: 1, isAdmin: false, actor: robloxPlayer }), true);
    assert.equal(adapter.canViewDefinition("roblox-quest", delegatedTask.definition, { workspaceId: 1, isAdmin: false, actor: robloxPlayer }), true);

    const questReview = (await h.invokeAction(
        "workspace.schedule.status",
        { alias: "roblox-quest", status: "review" },
        { scope: "workspace", workspaceId: 1, isAdmin: false, actor: robloxPlayer },
    )) as { status: string; loopId: number | null };
    assert.equal(questReview.status, "review");
    assert.equal(typeof questReview.loopId, "number");
    assert.equal(h.loopRuns.length, 1);
    assert.equal(h.loopRuns[0].source, "schedule:///rules/roblox-quest#review");
    assert.equal(h.loopRuns[0].kind, "event");
    assert.deepEqual(h.loopRuns[0].actor, robloxPlayer);
    assert.match(h.loopRuns[0].prompt, /submittedBy: acp:\/\/roblox%2F1003 \(builder_1003\)/u);

    const playerSelfDone = (await h.invokeAction(
        "workspace.schedule.status",
        { alias: "player-goal", status: "done" },
        { scope: "workspace", workspaceId: 1, isAdmin: false, actor: robloxPlayer },
    )) as { status: string };
    assert.equal(playerSelfDone.status, "done");
});

test("{§schedule-principals} automatic session://<owner> review wakeup auto-creates owner session with causal actor and preserves status across xyz.plurnk.loop.terminated", async (t) => {
    const h = await createHarness();
    t.after(() => h.mod.stop());

    const kid1: ExteriorActorProfile = { id: "kid1", handle: "kid1", name: "Kid One" };
    await h.upsert("essay-draft", {
        rule: "2026-12-21",
        title: "History Essay Draft",
        description: "Write 500 words in workspace:///essays/history.md",
        owner: "session://coach",
        persona: "writing-coach",
        assignee: "acp://kid1",
        sticky: true,
    });

    const reviewRes = (await h.invokeAction(
        "workspace.schedule.status",
        { alias: "essay-draft", status: "review" },
        { scope: "workspace", workspaceId: 1, isAdmin: false, actor: kid1 },
    )) as { status: string; loopId: number | null; occurrence: string };

    assert.equal(reviewRes.status, "review");
    assert.equal(reviewRes.occurrence, "2026-12-21");
    assert.equal(typeof reviewRes.loopId, "number");
    assert.deepEqual(h.createdSessions, [{ name: "coach", persona: "writing-coach" }]);
    assert.equal(h.loopRuns.length, 1);
    assert.equal(h.loopRuns[0].source, "schedule:///rules/essay-draft#review");
    assert.equal(h.loopRuns[0].kind, "event");
    assert.deepEqual(h.loopRuns[0].actor, kid1);
    assert.match(h.loopRuns[0].prompt, /essay-draft/u);
    assert.match(h.loopRuns[0].prompt, /History Essay Draft/u);
    assert.match(h.loopRuns[0].prompt, /submittedBy: acp:\/\/kid1 \(kid1\)/u);
    assert.match(h.loopRuns[0].prompt, /"status": "done"/u);

    // If `xyz.plurnk.loop.terminated` fires after `coach` left it in `"review"` (e.g. asked a question), status stays `"review"`!
    h.emitEvent(1, "xyz.plurnk.loop.terminated", {
        sessionId: h.loopRuns[0].sessionId,
        loopId: h.loopRuns[0].loopId,
        loopSeq: 1,
        result: { status: 200 },
        hitMaxTurns: false,
        turnIds: [1],
        attributions: [],
        terminatedAt: h.time.now,
        usage: {
            accounting: { requests: [], usage: null, knownUsage: null, costUsd: null, knownCostUsd: null },
            curationWeight: null,
            curationBudget: null,
            contextTokens: null,
            contextCapacity: null,
            meta: {},
        },
    });
    await flush();
    assert.equal(h.mod.functionality.scheduler.ledgerEntry(1, "essay-draft")?.status, "review");

    // Explicit `on.done` script hook fires deterministically when settled `done`!
    await h.upsert("hooked-task", {
        title: "Hooked Task",
        owner: "acp://mom",
        on: {
            done: { run: [{ server: "plurnk", tool: "note", arguments: { text: "celebrate" } }] },
        },
    });
    await h.invokeAction("workspace.schedule.status", { alias: "hooked-task", status: "done" }, { scope: "workspace", workspaceId: 1 });
    assert.equal(h.dispatches.length, 1);
    assert.equal(h.dispatches[0].actor, "schedule://hooked-task");
});

test("{§schedule-triggers} URI event triggers (MCP stream/event ?k=v, workspace:///, file globs, schedule:///rules/#state cycle guard) and PLURNK_SCHEDULE_MIN_INTERVAL_SEC cooldown coalescing", async (t) => {
    const h = await createHarness({ PLURNK_SCHEDULE_MIN_INTERVAL_SEC: "10" });
    t.after(() => h.mod.stop());

    // 1. `<server>:///events/<topic>?branch=main` arms `workspace.mcp.events.watch`, filters query pairs, and re-arms on `xyz.plurnk.functionality.changed` (`family: "mcp"`).
    await h.upsert("ci-main", {
        on: "github:///events/push?branch=main",
        target: "session://ops",
        prompt: "Inspect main push.",
    });
    await flush();
    assert.deepEqual(h.externalActionCalls, [
        {
            name: "workspace.mcp.events.watch",
            params: { server: "github", event: "push", query: { branch: "main" } },
            workspaceId: 1,
        },
    ]);

    h.emitEvent(1, "xyz.plurnk.functionality.changed", { workspaceId: 1, sessionId: null, family: "mcp" });
    await flush();
    assert.equal(h.externalActionCalls.length, 2, "MCP xyz.plurnk.functionality.changed re-arms active event watch");

    // Non-matching branch (`dev`) does NOT trigger `ci-main`.
    h.appendStreamLine("github:///events/push", { branch: "dev", sha: "aaa111" });
    await flush();
    assert.equal(h.loopRuns.length, 0);

    // Matching branch (`data.branch === "main"`) fires `ci-main` immediately with Trigger & Event metadata!
    h.appendStreamLine("github:///events/push", { data: { branch: "main", sha: "bbb222" } });
    await flush();
    assert.equal(h.loopRuns.length, 1);
    assert.match(h.loopRuns[0].prompt, /Trigger: github:\/\/\/events\/push\?branch=main/u);
    assert.match(h.loopRuns[0].prompt, /bbb222/u);

    // Complete first loop so it's no longer in-flight, then emit a burst of 3 matching events within the 10s cooldown window!
    h.emitEvent(1, "xyz.plurnk.loop.terminated", {
        sessionId: h.loopRuns[0].sessionId,
        loopId: h.loopRuns[0].loopId,
        loopSeq: 1,
        result: { status: 200 },
        hitMaxTurns: false,
        turnIds: [1],
        attributions: [],
        terminatedAt: h.time.now,
        usage: {
            accounting: { requests: [], usage: null, knownUsage: null, costUsd: null, knownCostUsd: null },
            curationWeight: null,
            curationBudget: null,
            contextTokens: null,
            contextCapacity: null,
            meta: {},
        },
    });
    await flush();

    await h.time.advance(DAY1_08 + 2 * SECOND);
    h.appendStreamLine("github:///events/push", { branch: "main", sha: "burst-1" });
    await flush();
    await h.time.advance(DAY1_08 + 4 * SECOND);
    h.appendStreamLine("github:///events/push", { branch: "main", sha: "burst-2" });
    await flush();
    await h.time.advance(DAY1_08 + 6 * SECOND);
    h.appendStreamLine("github:///events/push", { branch: "main", sha: "burst-3" });
    await flush();

    assert.equal(h.loopRuns.length, 1, "burst within PLURNK_SCHEDULE_MIN_INTERVAL_SEC is held until cooldown expires");
    await h.time.advance(DAY1_08 + 10 * SECOND);
    await flush();
    assert.equal(h.loopRuns.length, 2, "burst coalesced into exactly ONE trailing delivery at lastFiredAt + 10s");
    assert.match(h.loopRuns[1].prompt, /burst-3/u, "coalesced delivery carries latest event context");

    // Removing `ci-main` disarms the watch with `unwatch: true`.
    await h.removeAlias("ci-main");
    await flush();
    assert.deepEqual(h.externalActionCalls.at(-1), {
        name: "workspace.mcp.events.watch",
        params: { server: "github", event: "push", query: { branch: "main" }, unwatch: true },
        workspaceId: 1,
    });

    // 2. `workspace:///<glob>` and relative file path globs (`src/**/*.ts`).
    await h.upsert("on-submission", {
        on: "workspace:///submissions/**",
        target: "session://ops",
        prompt: "Review submission.",
    });
    await h.upsert("on-ts-edit", {
        on: "src/**/*.ts",
        target: "session://ops",
        prompt: "Check TypeScript change.",
    });

    h.emitEvent(1, "xyz.plurnk.workspace.entry-changed", {
        workspaceId: 1,
        target: "workspace:///notes/ignore.md",
        source: "client",
        event: "write",
        revision: "r1",
    });
    h.emitEvent(1, "xyz.plurnk.workspace.file-changed", {
        workspaceId: 1,
        paths: ["docs/readme.md"],
        source: "client",
        event: "write",
    });
    await flush();
    assert.equal(h.loopRuns.length, 2);

    h.emitEvent(1, "xyz.plurnk.workspace.entry-changed", {
        workspaceId: 1,
        target: "workspace:///submissions/kid1/ch4.jpg",
        source: "client",
        event: "create",
        revision: "r2",
    });
    h.emitEvent(1, "xyz.plurnk.workspace.file-changed", {
        workspaceId: 1,
        paths: ["src/engine/core.ts"],
        source: "client",
        event: "write",
    });
    await flush();
    assert.equal(h.loopRuns.length, 4);
    assert.match(h.loopRuns[2].prompt, /Trigger: workspace:\/\/\/submissions\/\*\*/u);
    assert.match(h.loopRuns[3].prompt, /Trigger: src\/\*\*\/\*\.ts/u);

    // 3. `schedule:///rules/<glob>#<state>` chain & cycle suppression (`cycle-a <-> cycle-b`).
    await h.upsert("cycle-a", {
        on: "schedule:///rules/cycle-b#done",
        run: [{ server: "plurnk", tool: "schedule", arguments: { alias: "cycle-b", status: "done" } }],
    });
    await h.upsert("cycle-b", {
        on: "schedule:///rules/cycle-a#done",
        run: [{ server: "plurnk", tool: "schedule", arguments: { alias: "cycle-a", status: "done" } }],
    });

    // Transitioning `cycle-a` to `done` triggers `cycle-b` once, whose transition of `cycle-a` to `done` is suppressed by the causal chain guard!
    await h.invokeAction("workspace.schedule.status", { alias: "cycle-a", status: "done" }, { scope: "workspace", workspaceId: 1 });
    await flush();
    assert.equal(
        h.dispatches.filter((d) => d.actor === "schedule://cycle-b").length,
        1,
        "cycle-b fired once on cycle-a#done",
    );
    assert.equal(
        h.dispatches.filter((d) => d.actor === "schedule://cycle-a").length,
        0,
        "cyclic re-trigger back into cycle-a was suppressed",
    );
});

test("{§schedule-family} {§schedule-ledger} {§schedule-delivery} exhausted truth, list filtering, and ephemeral retirement matrix (#1805)", async (t) => {
    const h = await createHarness({
        PLURNK_SCHEDULE_hostonce: JSON.stringify({
            rule: "+5s",
            ephemeral: true,
            run: [{ server: "plurnk", tool: "note", arguments: { text: "host" } }],
        }),
    });
    t.after(() => h.mod.stop());

    // 1. `ephemeral: true` is forbidden with reusable `rule: "manual"` (explicit or default).
    const manualProb = await catchProblem(() =>
        h.mod.functionality.admit(
            { alias: "bad-manual", ephemeral: true, title: "Cannot retire reusable manual" },
            { workspaceId: 1 },
        ),
    );
    assert.equal(manualProb.status, 400);
    assert.match(manualProb.type, /definition-invalid$/u);

    // 2. `exhausted` truth across `"once"` and active/sticky/expired `VALUE=DATE` rules + `matchesListFilter` partition.
    const { prepared: pOnceOpen } = await h.upsert("once-task", { rule: "once", title: "Do once" });
    assert.equal((pOnceOpen.outcomes.get("once-task") as { detail: { exhausted: boolean } }).detail.exhausted, false);

    await h.invokeAction("workspace.schedule.status", { alias: "once-task", status: "done" }, { scope: "workspace", workspaceId: 1 });
    const pOnceDone = await h.mod.functionality.coldOutcomes(
        new Map([["once-task", { definition: h.defs.get("once-task")! }]]),
        { workspaceId: 1 },
    );
    assert.equal((pOnceDone.get("once-task") as { detail: { exhausted: boolean } }).detail.exhausted, true);

    await h.invokeAction("workspace.schedule.status", { alias: "once-task", status: "open" }, { scope: "workspace", workspaceId: 1 });
    const pOnceReopened = await h.mod.functionality.coldOutcomes(
        new Map([["once-task", { definition: h.defs.get("once-task")! }]]),
        { workspaceId: 1 },
    );
    assert.equal((pOnceReopened.get("once-task") as { detail: { exhausted: boolean } }).detail.exhausted, false);

    await h.upsert("today-assignment", { rule: "2026-12-21", title: "Today Chapter 4" });
    await h.upsert("sticky-assignment", { rule: "2026-12-21", title: "Sticky Chapter 5", sticky: true });
    const day1Outcomes = await h.mod.functionality.coldOutcomes(
        new Map([
            ["today-assignment", { definition: h.defs.get("today-assignment")! }],
            ["sticky-assignment", { definition: h.defs.get("sticky-assignment")! }],
        ]),
        { workspaceId: 1 },
    );
    assert.equal(
        (day1Outcomes.get("today-assignment") as { detail: { exhausted: boolean } }).detail.exhausted,
        false,
        "active same-day VALUE=DATE obligation is not exhausted while open on its scheduled day",
    );

    // Filter matrix on `matchesListFilter` (`status` and `exhausted` partition).
    const sampleItems = [
        { alias: "open-item", origin: "workspace" as const, state: "active" as const, detail: { status: "open", exhausted: false } },
        { alias: "done-item", origin: "workspace" as const, state: "active" as const, detail: { status: "done", exhausted: true } },
        { alias: "failed-item", origin: "workspace" as const, state: "unavailable" as const, problem: manualProb },
        { alias: "disabled-item", origin: "workspace" as const, state: "disabled" as const },
    ];
    assert.deepEqual(
        sampleItems.filter((item) => h.mod.functionality.matchesListFilter(item, { status: "fail" })).map((i) => i.alias),
        ["failed-item"],
    );
    assert.deepEqual(
        sampleItems.filter((item) => h.mod.functionality.matchesListFilter(item, { status: "open" })).map((i) => i.alias),
        ["open-item"],
    );
    const exTrue = sampleItems.filter((item) => h.mod.functionality.matchesListFilter(item, { exhausted: true }));
    const exFalse = sampleItems.filter((item) => h.mod.functionality.matchesListFilter(item, { exhausted: false }));
    assert.equal(exTrue.length + exFalse.length, sampleItems.length, "boolean exhausted filter partitions all definitions");
    assert.deepEqual(exTrue.map((i) => i.alias), ["done-item"]);

    // 3. Ephemeral scripted `+5s` retires immediately on 200 completion, while `origin === "host"` never auto-retires.
    const hostEntries = await h.mod.functionality.available();
    const hostOnce = hostEntries.find((e) => e.alias === "hostonce")!;
    assert.ok(hostOnce);
    h.defs.set("hostonce", hostOnce.definition);
    await h.upsert("ephemeral-script", {
        rule: "+5s",
        ephemeral: true,
        run: [{ server: "plurnk", tool: "note", arguments: { text: "one-shot" } }],
    });
    // Sync with `hostonce` marked as host origin.
    const prepWithHost = await h.mod.functionality.prepare({
        workspaceId: 1,
        signal: new AbortController().signal,
        enabled: new Map(
            [...h.defs.entries()].map(([k, v]) => [k, { definition: v, ...(k === "hostonce" ? { origin: "host" as const } : {}) }]),
        ),
        previous: null,
        failure: "reject",
        progress: () => undefined,
        admissions: [],
        retain: () => () => {},
    });
    prepWithHost.publish();
    await prepWithHost.commit();

    h.notifications.length = 0;
    await h.time.advance(DAY1_08 + 5 * SECOND);
    await flush();

    assert.equal(h.defs.has("ephemeral-script"), false, "ephemeral one-shot script removed after 200 fire");
    assert.equal(h.entryStore.has("1:@plurnk/plurnk-schedule:occurrence:ephemeral-script"), false, "occurrence ledger row deleted");
    assert.equal(h.defs.has("hostonce"), true, "host-origin ephemeral schedule is exempt from auto-removal");
    const scriptEvents = h.notifications
        .filter((n) => n.event === "xyz.plurnk.schedule.changed" && (n.data as ScheduleChangedNotification).alias === "ephemeral-script")
        .map((n) => (n.data as ScheduleChangedNotification).event);
    assert.deepEqual(scriptEvents, ["triggered", "status", "removed"]);

    // 4. Ephemeral agentic `prompt` waits for `xyz.plurnk.loop.terminated`: preserves `status === "fail"` on loop error, retires on loop 200.
    await h.upsert("ephemeral-fail-prompt", {
        rule: "+10s",
        ephemeral: true,
        target: "session://ops",
        prompt: "Will fail.",
    });
    await h.upsert("ephemeral-ok-prompt", {
        rule: "+10s",
        ephemeral: true,
        target: "session://ops",
        prompt: "Will succeed.",
    });
    const loopsBefore = h.loopRuns.length;
    await h.time.advance(DAY1_08 + 15 * SECOND);
    await flush();
    assert.equal(h.loopRuns.length, loopsBefore + 2);
    assert.equal(h.defs.has("ephemeral-fail-prompt"), true, "still present while loop is in flight");
    assert.equal(h.defs.has("ephemeral-ok-prompt"), true, "still present while loop is in flight");

    const emptyUsage = {
        accounting: { requests: [], usage: null, knownUsage: null, costUsd: null, knownCostUsd: null },
        curationWeight: null,
        curationBudget: null,
        contextTokens: null,
        contextCapacity: null,
        meta: {},
    };
    const failLoop = h.loopRuns.find((l) => l.source === "schedule://ephemeral-fail-prompt")!;
    const okLoop = h.loopRuns.find((l) => l.source === "schedule://ephemeral-ok-prompt")!;
    h.emitEvent(1, "xyz.plurnk.loop.terminated", {
        sessionId: 1,
        loopId: failLoop.loopId,
        loopSeq: 1,
        turnIds: [1],
        attributions: [],
        terminatedAt: h.time.now,
        usage: emptyUsage,
        hitMaxTurns: false,
        result: {
            status: 500,
            problem: {
                type: "https://problems.plurnk.xyz/engine/loop-failed",
                title: "Loop failed",
                status: 500,
                detail: "Loop failed.",
            },
        },
    });
    await flush();
    assert.equal(h.defs.has("ephemeral-fail-prompt"), true, "failed ephemeral schedule is retained for diagnostics");
    assert.equal(h.mod.functionality.scheduler.ledgerEntry(1, "ephemeral-fail-prompt")?.status, "fail");

    h.emitEvent(1, "xyz.plurnk.loop.terminated", {
        sessionId: 1,
        loopId: okLoop.loopId,
        loopSeq: 2,
        turnIds: [2],
        attributions: [],
        terminatedAt: h.time.now,
        usage: emptyUsage,
        hitMaxTurns: false,
        result: { status: 200 },
    });
    await flush();
    assert.equal(h.defs.has("ephemeral-ok-prompt"), false, "200 loop termination retires exhausted ephemeral prompt schedule");

    // 5. Ephemeral `COUNT=2` recurring rule survives occurrence 1 and retires after occurrence 2 settles.
    await h.upsert("ephemeral-twice", {
        rule: "DTSTART;TZID=UTC:20261221T080100\nRRULE:FREQ=MINUTELY;COUNT=2",
        ephemeral: true,
        run: [{ server: "plurnk", tool: "note", arguments: { text: "count2" } }],
    });
    await h.time.advance(Date.UTC(2026, 11, 21, 8, 1, 0));
    await flush();
    assert.equal(h.defs.has("ephemeral-twice"), true, "retained after 1st of 2 occurrences");
    await h.time.advance(Date.UTC(2026, 11, 21, 8, 2, 0));
    await flush();
    assert.equal(h.defs.has("ephemeral-twice"), false, "retired after final 2nd occurrence settles");

    // 6. Ephemeral `rule: "once"` runs `on.done` hook before retiring, and `VALUE=DATE` retains completed checkmark until midnight!
    await h.upsert("ephemeral-once-hook", {
        rule: "once",
        title: "One-off chore",
        ephemeral: true,
        on: {
            done: {
                run: [{ server: "plurnk", tool: "note", arguments: { text: "celebrate" } }],
            },
        },
    });
    const dispatchesBeforeHook = h.dispatches.length;
    await h.invokeAction("workspace.schedule.status", { alias: "ephemeral-once-hook", status: "done" }, { scope: "workspace", workspaceId: 1 });
    await flush();
    assert.equal(h.dispatches.length, dispatchesBeforeHook + 1, "on.done hook executed before retirement");
    assert.equal(h.defs.has("ephemeral-once-hook"), false, "ephemeral once task retired after on.done hook");

    await h.upsert("ephemeral-today-done", {
        rule: "2026-12-21",
        title: "Math Quiz",
        ephemeral: true,
    });
    await h.upsert("ephemeral-today-uncompleted", {
        rule: "2026-12-21",
        title: "Optional Bonus",
        ephemeral: true,
    });
    await h.invokeAction("workspace.schedule.status", { alias: "ephemeral-today-done", status: "done" }, { scope: "workspace", workspaceId: 1 });
    await flush();
    assert.equal(h.defs.has("ephemeral-today-done"), true, "completed VALUE=DATE task stays on Today's board until midnight");
    const sameDayDetail = (
        (await h.mod.functionality.coldOutcomes(
            new Map([["ephemeral-today-done", { definition: h.defs.get("ephemeral-today-done")! }]]),
            { workspaceId: 1 },
        )).get("ephemeral-today-done") as { detail: { status: string; exhausted: boolean; ephemeral?: boolean } }
    ).detail;
    assert.deepEqual(
        { status: sameDayDetail.status, exhausted: sameDayDetail.exhausted, ephemeral: sameDayDetail.ephemeral },
        { status: "done", exhausted: true, ephemeral: true },
    );

    // Advance to 2026-12-22T00:00:00Z (midnight!): both completed and uncompleted non-sticky ephemeral single-day items retire,
    // while non-ephemeral `today-assignment` expires to `exhausted: true` and `sticky-assignment` remains `exhausted: false`!
    await h.time.advance(Date.UTC(2026, 11, 22, 0, 0, 0));
    await flush();
    assert.equal(h.defs.has("ephemeral-today-done"), false, "completed ephemeral VALUE=DATE task retired at midnight");
    assert.equal(h.defs.has("ephemeral-today-uncompleted"), false, "expired non-sticky ephemeral VALUE=DATE task retired at midnight");

    const day2Outcomes = await h.mod.functionality.coldOutcomes(
        new Map([
            ["today-assignment", { definition: h.defs.get("today-assignment")! }],
            ["sticky-assignment", { definition: h.defs.get("sticky-assignment")! }],
        ]),
        { workspaceId: 1 },
    );
    assert.equal((day2Outcomes.get("today-assignment") as { detail: { exhausted: boolean } }).detail.exhausted, true);
    assert.equal((day2Outcomes.get("sticky-assignment") as { detail: { exhausted: boolean } }).detail.exhausted, false);
});

test("{§schedule-ledger} {§schedule-triggers} overdue sticky+ephemeral VALUE=DATE obligations retire at completion-day midnight in rule zone, reopen disarms expiry, agentic on.done hooks hold retirement until xyz.plurnk.loop.terminated, and ACTION_OUTPUT projects exhausted (#1810)", async (t) => {
    const h = await createHarness();
    t.after(() => h.mod.stop());

    // 1. Overdue `sticky: true, ephemeral: true` `VALUE=DATE` in `America/Indiana/Indianapolis` (UTC-5):
    // Scheduled for `2026-12-21`, carried forward uncompleted to `2026-12-22`, and completed at 21:30 EST (`2026-12-23T02:30:00Z`, already next day in UTC!).
    await h.upsert("sticky-ephemeral-indy", {
        rule: "2026-12-21[America/Indiana/Indianapolis]",
        title: "History Essay",
        sticky: true,
        ephemeral: true,
    });

    await h.time.advance(Date.UTC(2026, 11, 23, 2, 30, 0)); // 2026-12-22T21:30:00-05:00
    await flush();

    const overdueDoneOut = await h.invokeAction(
        "workspace.schedule.status",
        { alias: "sticky-ephemeral-indy", status: "done" },
        { scope: "workspace", workspaceId: 1 },
    );
    await flush();
    assert.ok(isRecord(overdueDoneOut));
    assert.equal(overdueDoneOut.status, "done");
    assert.equal(overdueDoneOut.occurrence, "2026-12-21", "sticky preserves the fulfilled overdue scheduled date");
    assert.equal(overdueDoneOut.exhausted, true, "ACTION_OUTPUT projects exhausted=true once settled done");
    assert.equal(
        h.defs.has("sticky-ephemeral-indy"),
        true,
        "overdue sticky+ephemeral VALUE=DATE stays visible on Today's board until local completion-day midnight",
    );

    // Uncompleting (`done -> open`) at 22:00 EST (`03:00Z`) disarms the midnight expiry timer!
    await h.time.advance(Date.UTC(2026, 11, 23, 3, 0, 0));
    const reopenedOut = await h.invokeAction(
        "workspace.schedule.status",
        { alias: "sticky-ephemeral-indy", status: "open" },
        { scope: "workspace", workspaceId: 1 },
    );
    await flush();
    assert.ok(isRecord(reopenedOut));
    assert.equal(reopenedOut.status, "open");
    assert.equal(reopenedOut.exhausted, false, "reopened overdue sticky obligation is active again");

    // Cross local Indianapolis midnight (`2026-12-23T05:00:00Z`): reopened sticky obligation must NOT retire!
    await h.time.advance(Date.UTC(2026, 11, 23, 5, 0, 0));
    await flush();
    assert.equal(h.defs.has("sticky-ephemeral-indy"), true, "reopened sticky+ephemeral obligation survives midnight");

    // Complete again on `2026-12-23` at 14:00 EST (`2026-12-23T19:00:00Z`): stays done through evening, retires at `2026-12-24T05:00:00Z`!
    await h.time.advance(Date.UTC(2026, 11, 23, 19, 0, 0));
    await h.invokeAction(
        "workspace.schedule.status",
        { alias: "sticky-ephemeral-indy", status: "done" },
        { scope: "workspace", workspaceId: 1 },
    );
    await flush();
    assert.equal(h.defs.has("sticky-ephemeral-indy"), true, "retained throughout 2026-12-23 in America/Indiana/Indianapolis");

    await h.time.advance(Date.UTC(2026, 11, 24, 4, 59, 59));
    await flush();
    assert.equal(h.defs.has("sticky-ephemeral-indy"), true, "still retained 1s before local midnight");

    await h.time.advance(Date.UTC(2026, 11, 24, 5, 0, 0)); // 2026-12-24T00:00:00-05:00
    await flush();
    assert.equal(h.defs.has("sticky-ephemeral-indy"), false, "retired cleanly at completion-day local midnight");

    // 2. Overdue `sticky: true` wall-clock obligation (`allDay: false`) remains `exhausted: false` while `open` or `review`, and `true` once `done`.
    await h.upsert("sticky-wallclock", {
        rule: "2026-12-24T09:00:00Z",
        title: "Morning Check-in",
        sticky: true,
    });
    await h.time.advance(Date.UTC(2026, 11, 24, 10, 0, 0));
    await flush();
    const stickyWallDef = h.defs.get("sticky-wallclock");
    assert.ok(stickyWallDef !== undefined);
    const stickyWallOpen = (await h.mod.functionality.coldOutcomes(
        new Map([["sticky-wallclock", { definition: stickyWallDef }]]),
        { workspaceId: 1 },
    )).get("sticky-wallclock");
    assert.ok(stickyWallOpen !== undefined && "detail" in stickyWallOpen && isRecord(stickyWallOpen.detail));
    assert.equal(stickyWallOpen.detail.exhausted, false, "overdue sticky wall-clock obligation is not exhausted while open");

    const stickyWallReview = await h.invokeAction(
        "workspace.schedule.status",
        { alias: "sticky-wallclock", status: "review" },
        { scope: "workspace", workspaceId: 1 },
    );
    assert.ok(isRecord(stickyWallReview));
    assert.equal(stickyWallReview.exhausted, false, "obligation in review is not exhausted");

    const stickyWallDone = await h.invokeAction(
        "workspace.schedule.status",
        { alias: "sticky-wallclock", status: "done" },
        { scope: "workspace", workspaceId: 1 },
    );
    assert.ok(isRecord(stickyWallDone));
    assert.equal(stickyWallDone.exhausted, true, "settled sticky wall-clock obligation is exhausted");

    // 3. Agentic `on.done` prompt hook on `ephemeral: true` defers retirement until the hook loop terminates.
    await h.upsert("ephemeral-agentic-hook", {
        rule: "once",
        title: "Capstone Presentation",
        ephemeral: true,
        on: {
            done: {
                target: "session://coach",
                prompt: "Inspect schedule:///rules/ephemeral-agentic-hook and congratulate the student.",
            },
        },
    });
    const loopsBeforeHook = h.loopRuns.length;
    await h.invokeAction(
        "workspace.schedule.status",
        { alias: "ephemeral-agentic-hook", status: "done" },
        { scope: "workspace", workspaceId: 1 },
    );
    await flush();
    assert.equal(h.loopRuns.length, loopsBeforeHook + 1);
    assert.equal(
        h.defs.has("ephemeral-agentic-hook"),
        true,
        "ephemeral obligation remains readable while its on.done prompt loop is in flight",
    );
    const hookLoop = h.loopRuns.find((l) => l.source === "schedule:///rules/ephemeral-agentic-hook#done");
    assert.ok(hookLoop !== undefined);
    h.emitEvent(1, "xyz.plurnk.loop.terminated", {
        sessionId: 1,
        loopId: hookLoop.loopId,
        loopSeq: 1,
        turnIds: [1],
        attributions: [],
        terminatedAt: h.time.now,
        usage: {
            accounting: { requests: [], usage: null, knownUsage: null, costUsd: null, knownCostUsd: null },
            curationWeight: null,
            curationBudget: null,
            contextTokens: null,
            contextCapacity: null,
            meta: {},
        },
        hitMaxTurns: false,
        result: { status: 200 },
    });
    await flush();
    assert.equal(h.defs.has("ephemeral-agentic-hook"), false, "retired once the on.done prompt loop terminates");

    // 4. Event-triggered `VALUE=DATE` `ephemeral: true` rule arms its midnight `"expiry"` timer upon terminal fire.
    await h.upsert("ephemeral-event-allday", {
        rule: "2026-12-24",
        ephemeral: true,
        on: "workspace:///homework/*",
        run: [{ server: "plurnk", tool: "note", arguments: { text: "graded" } }],
    });
    await h.time.advance(Date.UTC(2026, 11, 24, 12, 0, 0));
    h.emitEvent(1, "xyz.plurnk.workspace.entry-changed", {
        workspaceId: 1,
        target: "workspace:///homework/essay.md",
        source: "client",
        event: "write",
        revision: "r1",
    });
    await flush();
    assert.equal(h.mod.functionality.scheduler.ledgerEntry(1, "ephemeral-event-allday")?.status, "done");
    assert.equal(h.defs.has("ephemeral-event-allday"), true, "event-triggered VALUE=DATE retained until midnight");

    await h.time.advance(Date.UTC(2026, 11, 25, 0, 0, 0));
    await flush();
    assert.equal(h.defs.has("ephemeral-event-allday"), false, "event-triggered VALUE=DATE retired at midnight");
});

test("{§schedule-residency} quiescence().nextWakeAt excludes pure declarative rollover and completed ephemeral expiry timers while retaining executable due schedules and #open triggers (#1818)", async (t) => {
    const h = await createHarness();
    t.after(() => h.mod.stop());

    // 1. Recurring daily pure declarative obligation stays armed in RAM while reporting nextWakeAt === null.
    await h.upsert("daily-chore", {
        rule: "DTSTART;VALUE=DATE:20261221\nRRULE:FREQ=DAILY",
        title: "Practice piano",
        owner: "session://tutor",
        assignee: "acp://kid-leo",
    });
    assert.deepEqual(h.mod.functionality.scheduler.armed(1), ["daily-chore"]);
    assert.deepEqual(h.mod.quiescence(), { blockers: [], nextWakeAt: null });

    // 2. Sibling executable `#review` and `#done` triggers never fire on midnight rollover -> nextWakeAt remains null!
    await h.upsert("celebrate-done", {
        on: ["schedule:///rules/daily-*#review", "schedule:///rules/daily-*#done"],
        run: [{ server: "plurnk", tool: "note", arguments: { text: "celebrate" } }],
    });
    assert.deepEqual(h.mod.quiescence(), { blockers: [], nextWakeAt: null });

    // 3. Settled `done` `ephemeral: true` `VALUE=DATE` item waiting only on midnight cleanup -> nextWakeAt remains null!
    await h.upsert("today-ephemeral", {
        rule: "2026-12-21",
        title: "One-off worksheet",
        ephemeral: true,
    });
    await h.invokeAction(
        "workspace.schedule.status",
        { alias: "today-ephemeral", status: "done" },
        { scope: "workspace", workspaceId: 1 },
    );
    await flush();
    assert.ok(h.mod.functionality.scheduler.armed(1).includes("today-ephemeral"));
    assert.deepEqual(h.mod.quiescence(), { blockers: [], nextWakeAt: null });

    // 4. Sibling executable `#open` trigger matching `daily-*` DOES require an unattended midnight wake!
    await h.upsert("morning-open-hook", {
        on: "schedule:///rules/daily-*#open",
        run: [{ server: "plurnk", tool: "note", arguments: { text: "opened" } }],
    });
    assert.equal(h.mod.quiescence().nextWakeAt, "2026-12-22T00:00:00.000Z");
    await h.removeAlias("morning-open-hook");
    assert.deepEqual(h.mod.quiescence(), { blockers: [], nextWakeAt: null });

    // 5. Declarative obligation with explicit `on.due` hook requires an unattended wake.
    await h.upsert("due-hook-task", {
        rule: "2026-12-21T15:00:00Z",
        title: "Timed checkpoint",
        on: {
            due: {
                run: [{ server: "plurnk", tool: "note", arguments: { text: "due" } }],
            },
        },
    });
    assert.equal(h.mod.quiescence().nextWakeAt, "2026-12-21T15:00:00.000Z");
    await h.removeAlias("due-hook-task");
    assert.deepEqual(h.mod.quiescence(), { blockers: [], nextWakeAt: null });

    // 6. Executable `prompt` schedule reports its nextWakeAt.
    await h.upsert("hourly-digest", {
        rule: "0 * * * *",
        target: "session://tutor",
        prompt: "Summarize progress.",
    });
    assert.equal(h.mod.quiescence().nextWakeAt, "2026-12-21T09:00:00.000Z");
});
