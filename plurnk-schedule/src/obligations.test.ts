import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as nextTick } from "node:timers/promises";
import {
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
import { ScheduleDeliveryError, hashDefinition, type SchedulerTimers } from "./Scheduler.ts";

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
        identity: { workspaceId: number; isAdmin?: boolean; actor?: ExteriorActorProfile } = { workspaceId: 1 },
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
                .filter((n) => n.event === "schedule/changed")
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

    // Removing the obligation deletes its workspace_module_entries row and emits schedule/changed removed.
    await h.removeAlias("legacy-once");
    assert.equal(h.entryStore.has("1:@plurnk/plurnk-schedule:occurrence:legacy-once"), false);
    assert.ok(h.scheduleNotifications().some((n) => n.alias === "legacy-once" && n.event === "removed"));
});

test("{§schedule-ledger} (canonicalRule, sticky) continuity preserves status, occurrence, and streak across metadata/payload/extension edits and resets on rule or sticky change", async (t) => {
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
    )) as { status: string; occurrence: string; streak: number; reviewAt: string | null; doneAt: string | null };
    assert.equal(doneRes.status, "done");
    assert.equal(doneRes.occurrence, "2026-12-21");
    assert.equal(doneRes.streak, 1);
    assert.ok(doneRes.reviewAt !== null && doneRes.doneAt !== null);

    // Edit title, description, owner, assignee, on, and vendor extension -> preserves status, occurrence, reviewAt, doneAt, and streak!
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
    assert.equal(detailAfterEdit.streak, 1);
    assert.equal(detailAfterEdit.title, "Read 30 pages");
    assert.equal(detailAfterEdit.owner, "acp://dad");
    assert.equal(detailAfterEdit.assignee, "acp://kid2");
    assert.equal(detailAfterEdit.reviewAt, doneRes.reviewAt);
    assert.equal(detailAfterEdit.doneAt, doneRes.doneAt);

    // Flipping `sticky: false -> true` resets temporal continuity!
    const { prepared: afterStickyChange } = await h.upsert("daily-read", {
        rule: "DTSTART;VALUE=DATE:20261221\nRRULE:FREQ=DAILY",
        title: "Read 30 pages",
        sticky: true,
        "funishments:points": 25,
    });
    const detailAfterSticky = (afterStickyChange.outcomes.get("daily-read") as { detail: Record<string, unknown> }).detail;
    assert.equal(detailAfterSticky.status, "open");
    assert.equal(detailAfterSticky.streak, 0);
    assert.equal(detailAfterSticky.doneAt, null);

    // Settle again (`streak: 1`), then change `rule` -> resets continuity!
    await h.invokeAction("workspace.schedule.status", { alias: "daily-read", status: "done" }, { scope: "workspace", workspaceId: 1 });
    assert.equal(h.mod.functionality.scheduler.ledgerEntry(1, "daily-read")?.streak, 1);

    const { prepared: afterRuleChange } = await h.upsert("daily-read", {
        rule: "DTSTART;VALUE=DATE:20261221\nRRULE:FREQ=WEEKLY",
        title: "Read 30 pages",
        sticky: true,
    });
    const detailAfterRule = (afterRuleChange.outcomes.get("daily-read") as { detail: Record<string, unknown> }).detail;
    assert.equal(detailAfterRule.status, "open");
    assert.equal(detailAfterRule.streak, 0);
});

test("{§schedule-ledger} sticky vs non-sticky VALUE=DATE calendar rollover, zero-inference declarative midnight advance, and streak single-count/reset", async (t) => {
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

    // Day 1 (2026-12-21): settle both `done`, and verify toggling `done -> review -> done` on the same occurrence never double-counts streak!
    await h.invokeAction("workspace.schedule.status", { alias: "non-sticky-chore", status: "done" }, { scope: "workspace", workspaceId: 1 });
    await h.invokeAction("workspace.schedule.status", { alias: "non-sticky-chore", status: "review" }, { scope: "workspace", workspaceId: 1 });
    const retoggled = (await h.invokeAction(
        "workspace.schedule.status",
        { alias: "non-sticky-chore", status: "done" },
        { scope: "workspace", workspaceId: 1 },
    )) as { streak: number; occurrence: string };
    assert.equal(retoggled.occurrence, "2026-12-21");
    assert.equal(retoggled.streak, 1, "toggling done -> review -> done on the same occurrence increments streak only once");

    await h.invokeAction("workspace.schedule.status", { alias: "sticky-homework", status: "done" }, { scope: "workspace", workspaceId: 1 });
    assert.equal(h.mod.functionality.scheduler.ledgerEntry(1, "sticky-homework")?.streak, 1);

    // Advance across midnight to Day 2 (2026-12-22T00:00:00Z): both advance cleanly from `done` to `open` with `streak: 1` at 0 model loops!
    await h.time.advance(Date.UTC(2026, 11, 22, 0, 5, 0));
    assert.equal(h.loopRuns.length, 0, "declarative midnight rollover consumes 0 model tokens");
    const day2NonSticky = h.mod.functionality.scheduler.ledgerEntry(1, "non-sticky-chore");
    const day2Sticky = h.mod.functionality.scheduler.ledgerEntry(1, "sticky-homework");
    assert.equal(day2NonSticky?.status, "open");
    assert.equal(day2NonSticky?.occurrence, "2026-12-22");
    assert.equal(day2NonSticky?.streak, 1);
    assert.equal(day2Sticky?.status, "open");
    assert.equal(day2Sticky?.occurrence, "2026-12-22");
    assert.equal(day2Sticky?.streak, 1);

    // On Day 2: leave `non-sticky-chore` open (missed!) and put `sticky-homework` in `review` (unsettled!).
    await h.invokeAction("workspace.schedule.status", { alias: "sticky-homework", status: "review" }, { scope: "workspace", workspaceId: 1 });

    // Advance across midnight to Day 3 (2026-12-23T09:00:00Z):
    // - `non-sticky-chore` missed Day 2 -> advances to `2026-12-23` (`status: "open"`) and resets `streak` to `0`!
    // - `sticky-homework` carries overdue `2026-12-22` forward in `status: "review"` with `streak: 1` preserved!
    await h.time.advance(Date.UTC(2026, 11, 23, 9, 0, 0));
    const day3NonSticky = h.mod.functionality.scheduler.ledgerEntry(1, "non-sticky-chore");
    const day3Sticky = h.mod.functionality.scheduler.ledgerEntry(1, "sticky-homework");
    assert.equal(day3NonSticky?.status, "open");
    assert.equal(day3NonSticky?.occurrence, "2026-12-23");
    assert.equal(day3NonSticky?.streak, 0, "missed non-sticky window resets streak to 0");
    assert.equal(day3Sticky?.status, "review");
    assert.equal(day3Sticky?.occurrence, "2026-12-22", "sticky obligation retains overdue occurrence key");
    assert.equal(day3Sticky?.streak, 1);

    // Settling overdue `sticky-homework` to `done` on Day 3 increments streak to 2!
    const settledSticky = (await h.invokeAction(
        "workspace.schedule.status",
        { alias: "sticky-homework", status: "done" },
        { scope: "workspace", workspaceId: 1 },
    )) as { status: string; occurrence: string; streak: number };
    assert.equal(settledSticky.status, "done");
    assert.equal(settledSticky.occurrence, "2026-12-22");
    assert.equal(settledSticky.streak, 2);

    // Day 4 (2026-12-24): `sticky-homework` advances cleanly to `2026-12-24` (`open`, `streak: 2`); marking `fail` resets `streak` to `0`.
    await h.time.advance(Date.UTC(2026, 11, 24, 9, 0, 0));
    assert.equal(h.mod.functionality.scheduler.ledgerEntry(1, "sticky-homework")?.status, "open");
    assert.equal(h.mod.functionality.scheduler.ledgerEntry(1, "sticky-homework")?.occurrence, "2026-12-24");
    assert.equal(h.mod.functionality.scheduler.ledgerEntry(1, "sticky-homework")?.streak, 2);

    const failedSticky = (await h.invokeAction(
        "workspace.schedule.status",
        { alias: "sticky-homework", status: "fail" },
        { scope: "workspace", workspaceId: 1 },
    )) as { status: string; streak: number };
    assert.equal(failedSticky.status, "fail");
    assert.equal(failedSticky.streak, 0);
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
    )) as { status: string; streak: number };
    assert.equal(momDone.status, "done");
    assert.equal(momDone.streak, 1);
    assert.equal(h.loopRuns.length, 0, "human-owned bilateral lifecycle runs 0 model turns");
});

test("{§schedule-principals} automatic session://<owner> review wakeup auto-creates owner session with causal actor and preserves status across loop/terminated", async (t) => {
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
    assert.equal(h.loopRuns[0].source, "acp://kid1");
    assert.deepEqual(h.loopRuns[0].actor, kid1);
    assert.match(h.loopRuns[0].prompt, /essay-draft/u);
    assert.match(h.loopRuns[0].prompt, /History Essay Draft/u);
    assert.match(h.loopRuns[0].prompt, /acp:\/\/kid1/u);
    assert.match(h.loopRuns[0].prompt, /"status": "done"/u);

    // If `loop/terminated` fires after `coach` left it in `"review"` (e.g. asked a question), status stays `"review"`!
    h.emitEvent(1, "loop/terminated", {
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

    // 1. `<server>:///events/<topic>?branch=main` arms `workspace.mcp.events.watch`, filters query pairs, and re-arms on `functionality/changed` (`family: "mcp"`).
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

    h.emitEvent(1, "functionality/changed", { workspaceId: 1, sessionId: null, family: "mcp" });
    await flush();
    assert.equal(h.externalActionCalls.length, 2, "MCP functionality/changed re-arms active event watch");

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
    h.emitEvent(1, "loop/terminated", {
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

    h.emitEvent(1, "workspace/entry-changed", {
        workspaceId: 1,
        target: "workspace:///notes/ignore.md",
        source: "client",
        event: "write",
        revision: "r1",
    });
    h.emitEvent(1, "workspace/file-changed", {
        workspaceId: 1,
        paths: ["docs/readme.md"],
        source: "client",
        event: "write",
    });
    await flush();
    assert.equal(h.loopRuns.length, 2);

    h.emitEvent(1, "workspace/entry-changed", {
        workspaceId: 1,
        target: "workspace:///submissions/kid1/ch4.jpg",
        source: "client",
        event: "create",
        revision: "r2",
    });
    h.emitEvent(1, "workspace/file-changed", {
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
