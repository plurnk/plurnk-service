import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as nextTick } from "node:timers/promises";
import {
    MAX_TIMER_MS,
    toDaemonNotification,
    type ApplicationEventHandler,
    type FunctionalityFamilyHandle,
    type PlurnkStatement,
} from "@plurnk/plurnk-contracts";
import ScheduleFunctionality, { ScheduleFunctionalityError } from "./Functionality.ts";
import Module from "./Module.ts";
import type { ScheduleDefinition } from "./definition.ts";
import type { DeliveryPort, SchedulerTimers } from "./Scheduler.ts";

// {§schedule-family} — the adapter's truth against fake time: the environment's rules, discovery
// that tells the time ({§schedule-rule}), admission that canonicalizes and bounds a rule,
// preparation outcomes, timers that deliver through the port ({§schedule-delivery}), failures that
// hold until enable, and residency across teardown ({§schedule-residency}).

// 2026-09-16 12:30:15.250 UTC.
const NOW = Date.UTC(2026, 8, 16, 12, 30, 15, 250);
const SECOND = 1000;
const HOUR = 3_600_000;
const FIRST = Date.UTC(2026, 8, 16, 12, 30, 16);

interface Timer {
    readonly id: number;
    readonly callback: () => void;
    readonly delayMs: number;
    readonly at: number;
}

class FakeTime {
    now = NOW;
    readonly timers = new Map<number, Timer>();
    #next = 1;
    readonly clock = (): number => this.now;
    readonly api: SchedulerTimers = {
        set: (callback, delayMs) => {
            const id = this.#next++;
            this.timers.set(id, { id, callback, delayMs, at: this.now + delayMs });
            return id;
        },
        clear: (handle) => { this.timers.delete(handle as number); },
    };

    // Move to an instant and run every timer due by then, oldest first, letting deliveries settle.
    async advance(to: number): Promise<void> {
        this.now = to;
        for (const timer of [...this.timers.values()].toSorted((left, right) => left.at - right.at)) {
            if (timer.at > to) continue;
            this.timers.delete(timer.id);
            timer.callback();
            await flush();
        }
    }

    delays(): number[] {
        return [...this.timers.values()].map(({ delayMs }) => delayMs);
    }
}

const flush = async (): Promise<void> => {
    for (let round = 0; round < 8; round += 1) await nextTick();
};

class FakePort implements DeliveryPort {
    sessions: { id: number; name: string }[] = [{ id: 7, name: "bot" }];
    readonly deliveries: object[] = [];
    refusal: Error | null = null;

    async listSessions(): Promise<readonly { id: number; name: string }[]> {
        return this.sessions;
    }

    async runLoop(args: object): Promise<unknown> {
        if (this.refusal !== null) throw this.refusal;
        this.deliveries.push(args);
        return { status: 200, action: "enqueued_new_loop", loopId: this.deliveries.length };
    }
}

type Preparation = Parameters<ScheduleFunctionality["prepare"]>[0];
const preparation = (
    workspaceId: number,
    enabled: Readonly<Record<string, ScheduleDefinition>>,
    options: { previous?: Preparation["previous"]; failure?: "publish-unavailable" | "reject"; force?: string; admissions?: Preparation["admissions"] } = {},
): Preparation => ({
    workspaceId,
    signal: new AbortController().signal,
    enabled: new Map(Object.entries(enabled).map(([alias, definition]) => [alias, { definition }])),
    previous: options.previous ?? null,
    failure: options.failure ?? "publish-unavailable",
    progress: () => undefined,
    ...(options.force === undefined ? {} : { force: options.force }),
    admissions: options.admissions ?? [],
    retain: () => () => {},
});

const problemOf = async (run: () => Promise<unknown>): Promise<{ type: string; status: number; detail: string; errors?: unknown }> => {
    try {
        await run();
    } catch (error) {
        assert.ok(error instanceof ScheduleFunctionalityError, `expected a ScheduleFunctionalityError, got ${String(error)}`);
        return error.problem;
    }
    assert.fail("expected a Problem");
};

const HEARTBEAT = { rule: "FREQ=HOURLY", target: "session://bot", prompt: "Check in." };
const BEAT = { rule: "DTSTART;TZID=UTC:20260916T123016\nRRULE:FREQ=HOURLY;COUNT=2", target: "session://bot", prompt: "Beat." };
const BASE_ENV = {
    TZ: "UTC",
    PLURNK_SCHEDULE_ENABLED: "1",
    PLURNK_SCHEDULE_PREVIEW_OCCURRENCES: "3",
    PLURNK_SCHEDULE_MIN_INTERVAL_SEC: "0",
    PLURNK_SCHEDULE_MAX_PER_WORKSPACE: "0",
    PLURNK_SCHEDULE_MAX_TOTAL: "0",
};

const family = (time: FakeTime, env: Record<string, string> = {}, reports: string[] = []): ScheduleFunctionality =>
    new ScheduleFunctionality({ ...BASE_ENV, ...env }, { clock: time.clock, timers: time.api, report: (message) => { reports.push(message); } });

const attached = (adapter: ScheduleFunctionality, zone = "UTC"): number[] => {
    const refreshed: number[] = [];
    const handle: FunctionalityFamilyHandle = {
        invoke: async () => { throw new Error("not invoked in this test"); },
        refresh: async ({ workspaceId }) => { refreshed.push(workspaceId); },
    };
    adapter.attach(handle, {
        readWorkspaceEnvironment: async () => (ambient) => ({ ...ambient, TZ: zone }),
        // The invoking Session's own override sits above the workspace layer.
        readSessionEnvironment: async () => (ambient) => ({ ...ambient, TZ: "Asia/Tokyo" }),
    });
    return refreshed;
};

for (const settlement of ["commit", "abort"] as const) {
    test(`{§functionality-replacement} ${settlement} of an identical schedule never replays its next occurrence`, async (t) => {
        const time = new FakeTime();
        const adapter = family(time);
        const port = new FakePort();
        adapter.scheduler.start(port);
        t.after(() => adapter.scheduler.close());
        const original = await adapter.prepare(preparation(1, { beat: BEAT }));
        original.publish(); await original.commit();
        time.now += 100;
        const admission = await adapter.admit({ alias: "beat", ...BEAT }, { workspaceId: 1 });
        const candidate = await adapter.prepare(preparation(1, { beat: admission.definition }, { previous: original.snapshot, admissions: [admission] }));
        await candidate[settlement]();
        await time.advance(FIRST);
        assert.equal(port.deliveries.length, 1);
        assert.deepEqual(time.delays(), [HOUR], "the next occurrence is an hour later, not an immediate repeat");
        await time.advance(FIRST + HOUR);
        assert.equal(port.deliveries.length, 2);
        assert.deepEqual(adapter.scheduler.armed(1), []);
    });
}

test("{§functionality-replacement} a new schedule target cannot inherit the old target's delivery failure", async (t) => {
    const time = new FakeTime();
    const adapter = family(time);
    const port = new FakePort();
    port.sessions = [];
    adapter.scheduler.start(port);
    t.after(() => adapter.scheduler.close());
    await (await adapter.prepare(preparation(1, { beat: BEAT }))).commit();
    await time.advance(FIRST);
    const held = await adapter.prepare(preparation(1, { beat: BEAT }));
    assert.equal(held.outcomes.get("beat")?.state, "unavailable");
    held.publish(); await held.commit();
    port.sessions = [{ id: 8, name: "repaired" }];
    const changed = { ...BEAT, target: "session://repaired" };
    const candidate = await adapter.prepare(preparation(1, { beat: changed }, { previous: held.snapshot }));
    assert.equal(candidate.outcomes.get("beat")?.state, "active");
    await candidate.abort();
    assert.equal((await adapter.prepare(preparation(1, { beat: BEAT }))).outcomes.get("beat")?.state, "unavailable",
        "an aborted replacement leaves the preceding failure intact");
    await (await adapter.prepare(preparation(1, { beat: changed }))).commit();
    await time.advance(FIRST + HOUR);
    assert.deepEqual(port.deliveries, [{ workspaceId: 1, sessionId: 8, prompt: "Beat.", source: "schedule://beat" }]);
});

test("{§functionality-coordinator} aborting an enable retry preserves the schedule's delivery failure", async (t) => {
    const time = new FakeTime();
    const adapter = family(time);
    const port = new FakePort();
    port.sessions = [];
    adapter.scheduler.start(port);
    t.after(() => adapter.scheduler.close());
    await (await adapter.prepare(preparation(1, { beat: BEAT }))).commit();
    await time.advance(FIRST);
    const held = await adapter.prepare(preparation(1, { beat: BEAT }));
    assert.equal(held.outcomes.get("beat")?.state, "unavailable");
    held.publish(); await held.commit();
    port.sessions = [{ id: 7, name: "bot" }];
    const retry = await adapter.prepare(preparation(1, { beat: BEAT }, { previous: held.snapshot, force: "beat" }));
    assert.equal(retry.outcomes.get("beat")?.state, "active");
    await retry.abort();
    const unchanged = await adapter.prepare(preparation(1, { beat: BEAT }, { previous: held.snapshot }));
    assert.deepEqual(unchanged.outcomes.get("beat"), held.outcomes.get("beat"));
    unchanged.publish(); await unchanged.commit();
    assert.deepEqual(adapter.scheduler.armed(1), []);
    await (await adapter.prepare(preparation(1, { beat: BEAT }, { force: "beat" }))).commit();
    await time.advance(FIRST + HOUR);
    assert.deepEqual(port.deliveries, [{ workspaceId: 1, sessionId: 7, prompt: "Beat.", source: "schedule://beat" }]);
});

test("{§schedule-delivery} identical replacement cannot replay an occurrence delivered during preparation", async (t) => {
    const time = new FakeTime();
    const adapter = family(time);
    const port = new FakePort();
    adapter.scheduler.start(port);
    t.after(() => adapter.scheduler.close());
    const once = { ...BEAT, rule: BEAT.rule.replace("COUNT=2", "COUNT=1") };
    const original = await adapter.prepare(preparation(1, { once }));
    original.publish(); await original.commit();
    const admission = await adapter.admit({ alias: "once", ...once }, { workspaceId: 1 });
    const candidate = await adapter.prepare(preparation(1, { once: admission.definition }, { previous: original.snapshot, admissions: [admission] }));
    await time.advance(FIRST);
    assert.equal(port.deliveries.length, 1);
    candidate.publish(); await candidate.commit();
    await time.advance(FIRST + HOUR);
    assert.equal(port.deliveries.length, 1);
    assert.deepEqual(adapter.scheduler.armed(1), []);
});

test("{§functionality-replacement} schedule replacement publishes the new target and timing only on commit", async (t) => {
    const time = new FakeTime();
    const adapter = family(time);
    const port = new FakePort();
    port.sessions.push({ id: 8, name: "other" });
    adapter.scheduler.start(port);
    t.after(() => adapter.scheduler.close());
    const original = await adapter.prepare(preparation(1, { beat: BEAT }));
    original.publish(); await original.commit();
    const replacement = { rule: "DTSTART;TZID=UTC:20260916T123017\nRRULE:FREQ=HOURLY;COUNT=2", target: "session://other", prompt: "Changed." };
    const prepare = async () => {
        const admission = await adapter.admit({ alias: "beat", ...replacement }, { workspaceId: 1 });
        return adapter.prepare(preparation(1, { beat: admission.definition }, { previous: original.snapshot, admissions: [admission] }));
    };
    const aborted = await prepare();
    await aborted.abort();
    await time.advance(FIRST);
    assert.deepEqual(port.deliveries, [{ workspaceId: 1, sessionId: 7, prompt: "Beat.", source: "schedule://beat" }]);
    const accepted = await prepare();
    time.now = FIRST + 2 * SECOND;
    accepted.publish(); await accepted.commit();
    assert.deepEqual(time.delays(), [0], "a newly admitted occurrence crossed during publication fires immediately");
    await time.advance(time.now);
    assert.deepEqual(port.deliveries[1], { workspaceId: 1, sessionId: 8, prompt: "Changed.", source: "schedule://beat" });
    await time.advance(FIRST + HOUR);
    assert.equal(port.deliveries.length, 2, "the old rule's next occurrence was withdrawn");
    await time.advance(FIRST + HOUR + SECOND);
    assert.equal(port.deliveries.length, 3);
    assert.deepEqual(port.deliveries[2], port.deliveries[1]);
});

test("{§schedule-residency} environment definitions are the service baseline with PLURNK_SCHEDULE_ENABLED as the newborn default", async () => {
    const adapter = family(new FakeTime(), {
        PLURNK_SCHEDULE_heartbeat: JSON.stringify(HEARTBEAT),
        PLURNK_SCHEDULE_nightly: JSON.stringify({ rule: "FREQ=DAILY", target: "session://janitor", prompt: "Tidy." }),
        PLURNK_SCHEDULE_nightly_ENABLED: "0",
    });
    assert.deepEqual(await adapter.available(), [
        { alias: "heartbeat", definition: { ...HEARTBEAT, rule: "DTSTART;TZID=UTC:20260916T123016\nRRULE:FREQ=HOURLY" }, enabled: true, provenance: { kind: "environment", source: "PLURNK_SCHEDULE_heartbeat" } },
        { alias: "nightly", definition: { rule: "DTSTART;TZID=UTC:20260916T123016\nRRULE:FREQ=DAILY", target: "session://janitor", prompt: "Tidy." }, enabled: false, provenance: { kind: "environment", source: "PLURNK_SCHEDULE_nightly" } },
    ]);
    await assert.rejects(family(new FakeTime(), { PLURNK_SCHEDULE_broken: JSON.stringify({ ...HEARTBEAT, rule: "FREQ=DAILY;BOGUS=1" }), PLURNK_SCHEDULE_broken_ENABLED: "0" }).available(), /PLURNK_SCHEDULE_broken: The rule is not a readable RFC 5545 recurrence: RRULE has no part named BOGUS/u);
    await assert.rejects(new ScheduleFunctionality({}).available(), /TZ is unset/u);
});

test("{§schedule-rule} the panel says how many occurrences a reading previews, and it is never a rule", async () => {
    const one = family(new FakeTime(), { PLURNK_SCHEDULE_PREVIEW_OCCURRENCES: "1" });
    const [daily] = await one.discover({ rule: "FREQ=DAILY" }, { workspaceId: 1 });
    assert.match(String(daily.summary), /; next 2026-09-16T12:30:16\+00:00\[UTC\]$/u, "one occurrence, not three");
    assert.deepEqual(await one.available(), [], "the control key declares no rule");
    const time = new FakeTime();
    await assert.rejects(
        new ScheduleFunctionality({ TZ: "UTC", PLURNK_SCHEDULE_ENABLED: "1" }, { clock: time.clock, timers: time.api }).available(),
        /PLURNK_SCHEDULE_PREVIEW_OCCURRENCES is missing from the assembled environment floor/u,
        "resolution rejects a missing floor without preventing the manager's construction",
    );
    const embedded = ScheduleFunctionality.withDefaults(
        { TZ: "America/New_York" },
        { clock: time.clock, timers: time.api },
    );
    assert.deepEqual(await embedded.available(), []);
    const [nyClock] = await embedded.discover({}, { workspaceId: 1 });
    assert.equal(nyClock.summary, "now 2026-09-16T08:30:15-04:00[America/New_York]");
});

test("{§schedule-rule} discovery tells the time beside the rule it reads, in the effective zone, and persists nothing", async () => {
    const adapter = family(new FakeTime());
    assert.deepEqual(await adapter.discover({}, { workspaceId: 1 }), [{
        summary: "now 2026-09-16T12:30:15+00:00[UTC]",
        definition: {},
        provenance: { kind: "rule", source: "UTC" },
    }]);
    assert.deepEqual(await adapter.discover({ rule: "FREQ=HOURLY;COUNT=2" }, { workspaceId: 1 }), [{
        alias: "hourly",
        summary: "now 2026-09-16T12:30:15+00:00[UTC]; every hour for 2 times; next 2026-09-16T12:30:16+00:00[UTC], 2026-09-16T13:30:16+00:00[UTC]",
        definition: { rule: "DTSTART;TZID=UTC:20260916T123016\nRRULE:FREQ=HOURLY;COUNT=2" },
        provenance: { kind: "rule", source: "FREQ=HOURLY;COUNT=2" },
    }]);
    const [tokyo] = await family(new FakeTime(), { TZ: "Asia/Tokyo" }).discover({ rule: "FREQ=DAILY" }, { workspaceId: 1 });
    assert.equal(
        tokyo.summary,
        "now 2026-09-16T21:30:15+09:00[Asia/Tokyo]; every day at 9:30:16 PM; next 2026-09-16T21:30:16+09:00[Asia/Tokyo], 2026-09-17T21:30:16+09:00[Asia/Tokyo], 2026-09-18T21:30:16+09:00[Asia/Tokyo]",
    );
    assert.equal((await problemOf(() => family(new FakeTime(), { TZ: "Mars/Olympus" }).discover({ rule: "FREQ=DAILY" }, { workspaceId: 1 }))).type, "https://problems.plurnk.xyz/schedule/functionality/zone-unknown");
    assert.equal((await problemOf(() => adapter.discover({ rule: "FREQ=DAILY;BOGUS=1" }, { workspaceId: 1 }))).type, "https://problems.plurnk.xyz/schedule/functionality/rule-invalid");
});

test("{§schedule-rule} admission canonicalizes RRULE and cron rules in the workspace's or session's zone", async () => {
    const adapter = family(new FakeTime());
    attached(adapter, "Europe/Paris");
    assert.deepEqual(await adapter.admit({ alias: "beat", rule: "FREQ=HOURLY;COUNT=2", target: "session://bot", prompt: "Beat." }, { workspaceId: 1 }), {
        alias: "beat",
        definition: { rule: "DTSTART;TZID=Europe/Paris:20260916T143016\nRRULE:FREQ=HOURLY;COUNT=2", target: "session://bot", prompt: "Beat." },
        preparation: NOW,
    });
    const bySession = await adapter.admit({ alias: "beat", rule: "FREQ=HOURLY;COUNT=2", target: "session://bot", prompt: "Beat." }, { workspaceId: 1, sessionId: 7 });
    assert.equal((bySession.definition as { rule: string }).rule, "DTSTART;TZID=Asia/Tokyo:20260916T213016\nRRULE:FREQ=HOURLY;COUNT=2", "the invoking Session's own TZ override wins over the workspace layer");
    const [preview] = await adapter.discover({ rule: "FREQ=DAILY;COUNT=1" }, { workspaceId: 1, sessionId: 7 });
    assert.match(preview.summary ?? "", /^now 2026-09-16T21:30:15\+09:00\[Asia\/Tokyo\]/u, "the Session reads the time in its own zone");
    const unbounded = await adapter.admit({ alias: "beat", rule: "FREQ=HOURLY", target: "session://bot", prompt: "Beat." }, { workspaceId: 1 });
    assert.equal((unbounded.definition as { rule: string }).rule, "DTSTART;TZID=Europe/Paris:20260916T143016\nRRULE:FREQ=HOURLY");
    const cron = await adapter.admit({ alias: "beat", rule: "0 9 * * *", target: "session://bot", prompt: "Beat." }, { workspaceId: 1 });
    assert.equal((cron.definition as { rule: string }).rule, "DTSTART;TZID=Europe/Paris:20260916T143016\nRRULE:FREQ=DAILY;BYHOUR=9;BYMINUTE=0;BYSECOND=0");
    assert.equal((await problemOf(() => adapter.admit(HEARTBEAT, { workspaceId: 1 }))).type, "https://problems.plurnk.xyz/schedule/functionality/alias-required");
    const invalid = await problemOf(() => adapter.admit({ alias: "beat", rule: "FREQ=HOURLY;COUNT=1", target: "agent://bot", prompt: "Beat." }, { workspaceId: 1 }));
    assert.equal(invalid.type, "https://problems.plurnk.xyz/schedule/functionality/definition-invalid");
    assert.ok(Array.isArray(invalid.errors) && invalid.errors.length > 0, "the schema errors ride along");
    assert.equal((await problemOf(() => adapter.admit({ alias: "beat", rule: "FREQ=HOURLY;COUNT=1", target: "session://bot", prompt: "Beat.", extra: true }, { workspaceId: 1 }))).status, 400);
});

test("{§schedule-residency} preparation publishes one outcome per rule, commit arms, teardown leaves the timers armed", async () => {
    const time = new FakeTime();
    const adapter = family(time);
    const exhausted = { rule: "DTSTART;TZID=UTC:20260101T090000\nRRULE:FREQ=DAILY;COUNT=1", target: "session://bot", prompt: "Once." };
    const heartbeat = { ...HEARTBEAT, rule: "DTSTART;TZID=UTC:20260916T123016\nRRULE:FREQ=HOURLY" };
    const prepared = await adapter.prepare(preparation(1, { heartbeat, beat: BEAT, once: exhausted }));
    assert.deepEqual(prepared.documents, []);
    assert.deepEqual(prepared.outcomes.get("beat"), {
        state: "active",
        detail: {
            path: "schedule:///rules/beat",
            kind: "prompt",
            status: "open",
            occurrence: null,
            rule: BEAT.rule,
            zone: "UTC",
            text: "every hour for 2 times",
            next: "2026-09-16T12:30:16+00:00[UTC]",
            exhausted: false,
            catchup: false,
            sticky: false,
            lastFiredAt: null,
            reviewAt: null,
            doneAt: null,
            lastDoneAt: null,
            loopId: null,
            target: "session://bot",
        },
    });
    assert.deepEqual(prepared.outcomes.get("heartbeat"), {
        state: "active",
        detail: {
            path: "schedule:///rules/heartbeat",
            kind: "prompt",
            status: "open",
            occurrence: null,
            rule: "DTSTART;TZID=UTC:20260916T123016\nRRULE:FREQ=HOURLY",
            zone: "UTC",
            text: "every hour",
            next: "2026-09-16T12:30:16+00:00[UTC]",
            exhausted: false,
            catchup: false,
            sticky: false,
            lastFiredAt: null,
            reviewAt: null,
            doneAt: null,
            lastDoneAt: null,
            loopId: null,
            target: "session://bot",
        },
    });
    assert.deepEqual(prepared.outcomes.get("once"), {
        state: "active",
        detail: {
            path: "schedule:///rules/once",
            kind: "prompt",
            status: "open",
            occurrence: "2026-01-01T09:00:00+00:00[UTC]",
            rule: exhausted.rule,
            zone: "UTC",
            text: "once on 2026-01-01 at 09:00:00; no future occurrences",
            next: null,
            exhausted: true,
            catchup: true,
            sticky: false,
            lastFiredAt: null,
            reviewAt: null,
            doneAt: null,
            lastDoneAt: null,
            loopId: null,
            target: "session://bot",
        },
    });
    assert.deepEqual(adapter.scheduler.armed(1), [], "nothing arms before commit");
    prepared.publish(); await prepared.commit();
    assert.deepEqual(adapter.scheduler.armed(1), ["beat", "heartbeat"], "an exhausted rule arms nothing");
    assert.deepEqual(time.delays(), [FIRST - NOW, FIRST - NOW]);
    await adapter.teardown(prepared.snapshot, { workspaceId: 1 });
    assert.deepEqual(adapter.scheduler.armed(1), ["beat", "heartbeat"], "cooling keeps the obligation");
    const narrowed = await adapter.prepare(preparation(1, { beat: BEAT }, { previous: prepared.snapshot }));
    narrowed.publish(); await narrowed.commit();
    assert.deepEqual(adapter.scheduler.armed(1), ["beat"], "disable and remove disarm through the published set");
    const emptied = await adapter.prepare(preparation(1, {}, { previous: narrowed.snapshot }));
    emptied.publish(); await emptied.commit();
    assert.deepEqual(adapter.scheduler.armed(1), []);
    assert.deepEqual(time.delays(), []);
});

test("{§schedule-family} an unreadable enabled definition is unavailable with its Problem, and rejects only an add that introduces it", async () => {
    const reports: string[] = [];
    const adapter = family(new FakeTime(), {}, reports);
    const broken = { rule: "FREQ=DAILY;BOGUS=1", target: "session://bot", prompt: "x" };
    const published = await adapter.prepare(preparation(1, { broken, beat: BEAT }));
    const outcome = published.outcomes.get("broken");
    assert.equal(outcome?.state, "unavailable");
    assert.equal((outcome as { problem: { type: string } }).problem.type, "https://problems.plurnk.xyz/schedule/functionality/rule-invalid");
    assert.equal(published.outcomes.get("beat")?.state, "active");
    assert.deepEqual(reports, ["schedule 'broken' unavailable in workspace 1"]);
    await assert.rejects(adapter.prepare(preparation(1, { broken }, { failure: "reject" })), (error: unknown) =>
        error instanceof ScheduleFunctionalityError && error.problem.status === 400);
    const carried = await adapter.prepare(preparation(1, { broken }, { failure: "reject", previous: published.snapshot }));
    assert.equal(carried.outcomes.get("broken")?.state, "unavailable", "a carried failure never rejects a later mutation");
    assert.equal(reports.length, 1, "a carried failure is not reported again");
});

test("{§schedule-delivery} an occurrence delivers the message to the target session as an arrival from schedule://<alias>, then the next one arms", async () => {
    const time = new FakeTime();
    const adapter = family(time);
    const refreshed = attached(adapter);
    const port = new FakePort();
    adapter.scheduler.start(port);
    await (await adapter.prepare(preparation(3, { beat: BEAT }))).commit();
    await time.advance(FIRST);
    assert.deepEqual(port.deliveries, [{ workspaceId: 3, sessionId: 7, prompt: "Beat.", source: "schedule://beat" }]);
    assert.deepEqual(refreshed, [3], "a settled delivery republishes the outcomes");
    assert.deepEqual(time.delays(), [HOUR], "the next occurrence armed from the fire");
    const republished = await adapter.prepare(preparation(3, { beat: BEAT }));
    assert.equal((republished.outcomes.get("beat") as { detail: { next: string } }).detail.next, "2026-09-16T13:30:16+00:00[UTC]");
    republished.publish(); await republished.commit();
    await time.advance(FIRST + HOUR);
    assert.equal(port.deliveries.length, 2);
    assert.deepEqual(adapter.scheduler.armed(3), [], "the rule is exhausted");
    const done = await adapter.prepare(preparation(3, { beat: BEAT }));
    assert.deepEqual((done.outcomes.get("beat") as { detail: Record<string, unknown> }).detail, {
        path: "schedule:///rules/beat",
        kind: "prompt",
        status: "open",
        occurrence: "2026-09-16T13:30:16+00:00[UTC]",
        rule: BEAT.rule,
        zone: "UTC",
        text: "every hour for 2 times; no future occurrences",
        next: null,
        exhausted: true,
        catchup: false,
        sticky: false,
        lastFiredAt: "2026-09-16T13:30:16+00:00[UTC]",
        reviewAt: null,
        doneAt: null,
        lastDoneAt: null,
        loopId: 2,
        target: "session://bot",
    });
    await adapter.scheduler.close();
});

test("{§schedule-rule} {§schedule-delivery} an occurrence past before add is exhausted; a bare rule starts from add", async () => {
    const time = new FakeTime();
    const adapter = family(time);
    const port = new FakePort();
    adapter.scheduler.start(port);
    try {
        const identity = { workspaceId: 5 };
        const [candidate] = await adapter.discover({ rule: "FREQ=SECONDLY;COUNT=1" }, identity);
        assert.ok(candidate);
        time.now = NOW + 5 * SECOND;
        const { definition: expired } = await adapter.admit({
            alias: "expired", ...candidate.definition, target: "session://bot", prompt: "Expired.",
        }, identity);
        const { definition: fresh } = await adapter.admit({
            alias: "fresh", rule: "FREQ=SECONDLY;COUNT=1", target: "session://bot", prompt: "Fresh.",
        }, identity);
        const prepared = await adapter.prepare(preparation(5, { expired, fresh }));
        const expiredOutcome = prepared.outcomes.get("expired");
        assert.ok(expiredOutcome?.state === "active");
        const expiredDetail = expiredOutcome.detail as { next: string | null; exhausted: boolean; text: string };
        assert.deepEqual([expiredDetail.next, expiredDetail.exhausted], [null, true], "an expired candidate has no occurrence left to deliver");
        assert.match(expiredDetail.text, /; no future occurrences$/u, "the rule description states what exhaustion means, without implying delivery");
        const freshOutcome = prepared.outcomes.get("fresh");
        assert.ok(freshOutcome?.state === "active");
        const freshDetail = freshOutcome.detail as { next: string | null; exhausted: boolean };
        assert.deepEqual([freshDetail.next, freshDetail.exhausted], ["2026-09-16T12:30:21+00:00[UTC]", false]);
        prepared.publish(); await prepared.commit();
        assert.deepEqual(adapter.scheduler.armed(5), ["fresh"], "no implicit replay or re-dating of the expired occurrence");
        await time.advance(FIRST + 5 * SECOND);
        assert.deepEqual(port.deliveries, [{ workspaceId: 5, sessionId: 7, prompt: "Fresh.", source: "schedule://fresh" }]);
    } finally { await adapter.scheduler.close(); }
});

test("{§schedule-delivery} a single occurrence that passes between add and its arming still arms, fires at once, and delivers once", async () => {
    const time = new FakeTime();
    const adapter = family(time);
    const port = new FakePort();
    adapter.scheduler.start(port);
    // The model asks for a reminder four seconds ahead; preparation and arming run five seconds later.
    const soon = { rule: "DTSTART;TZID=UTC:20260916T123019\nRRULE:FREQ=MINUTELY;COUNT=1", target: "session://bot", prompt: "Soon." };
    const admission = await adapter.admit({ alias: "soon", ...soon }, { workspaceId: 5 });
    const { definition } = admission;
    time.now = NOW + 5 * SECOND;
    const prepared = await adapter.prepare(preparation(5, { soon: definition }, { admissions: [admission] }));
    const detail = (outcome: unknown): { next: string | null; exhausted: boolean } => (outcome as { detail: { next: string | null; exhausted: boolean } }).detail;
    assert.deepEqual([detail(prepared.outcomes.get("soon")).next, detail(prepared.outcomes.get("soon")).exhausted],
        ["2026-09-16T12:30:19+00:00[UTC]", false], "the receipt names the occurrence the add was judged against, not exhaustion");
    prepared.publish(); await prepared.commit();
    assert.deepEqual(adapter.scheduler.armed(5), ["soon"], "the occurrence armed although it has passed");
    assert.deepEqual(time.delays(), [0], "and fires at once");
    await time.advance(time.now);
    assert.equal(port.deliveries.length, 1, "delivered once");
    assert.equal((port.deliveries[0] as { source: string }).source, "schedule://soon");
    assert.deepEqual(adapter.scheduler.armed(5), [], "nothing more to arm");
    const after = await adapter.prepare(preparation(5, { soon: definition }, { previous: prepared.snapshot }));
    assert.deepEqual([detail(after.outcomes.get("soon")).next, detail(after.outcomes.get("soon")).exhausted], [null, true], "the present is the cursor once the admission is consumed");
    await adapter.scheduler.close();

    // A daemon that starts later has no admission memory: the stored rule arms from the present.
    const later = new FakeTime();
    later.now = NOW + 5 * SECOND;
    const restarted = family(later);
    restarted.scheduler.start(new FakePort());
    const stored = await restarted.prepare(preparation(5, { soon: definition }));
    assert.deepEqual([detail(stored.outcomes.get("soon")).next, detail(stored.outcomes.get("soon")).exhausted], [null, true]);
    stored.publish(); await stored.commit();
    assert.deepEqual(restarted.scheduler.armed(5), [], "a start arms from the present, never a backlog");
    await restarted.scheduler.close();
});

test("{§schedule-delivery} a late fire delivers once and skips what it missed; a far occurrence arms in hops", async () => {
    const time = new FakeTime();
    const adapter = family(time);
    attached(adapter);
    const port = new FakePort();
    adapter.scheduler.start(port);
    const hourly = { rule: "DTSTART;TZID=UTC:20260916T123016\nRRULE:FREQ=HOURLY;COUNT=10", target: "session://bot", prompt: "Tick." };
    await (await adapter.prepare(preparation(1, { hourly }))).commit();
    await time.advance(FIRST + 3 * HOUR + SECOND);
    assert.equal(port.deliveries.length, 1, "no backlog");
    assert.deepEqual(time.delays(), [HOUR - SECOND], "armed for the first occurrence after now");
    const far = { rule: "DTSTART;TZID=UTC:20270101T000000\nRRULE:FREQ=YEARLY;COUNT=1", target: "session://bot", prompt: "Happy new year." };
    await (await adapter.prepare(preparation(2, { far }))).commit();
    assert.deepEqual(time.delays().filter((delay) => delay === MAX_TIMER_MS), [MAX_TIMER_MS], "setTimeout's ceiling is one hop");
    await time.advance(time.now + MAX_TIMER_MS);
    assert.equal(port.deliveries.length, 2, "the hourly rule fired again in the hop; the far one did not");
    assert.deepEqual(adapter.scheduler.armed(2), ["far"], "the far rule re-armed without delivering");
    await adapter.scheduler.close();
});

test("{§schedule-delivery} a failed delivery holds the rule unavailable with its Problem until enable, a changed rule, or removal", async () => {
    const time = new FakeTime();
    const reports: string[] = [];
    const adapter = family(time, {}, reports);
    const refreshed = attached(adapter);
    const port = new FakePort();
    port.sessions = [];
    adapter.scheduler.start(port);
    await (await adapter.prepare(preparation(1, { beat: BEAT }))).commit();
    await time.advance(FIRST);
    assert.deepEqual(port.deliveries, []);
    assert.deepEqual(reports, ["scheduled message 'beat' was not delivered in workspace 1"]);
    assert.deepEqual(refreshed, [1]);
    assert.deepEqual(adapter.scheduler.armed(1), [], "a failed rule disarms");
    const held = await adapter.prepare(preparation(1, { beat: BEAT }));
    const outcome = held.outcomes.get("beat") as { state: string; problem: { type: string; status: number; detail: string } };
    assert.equal(outcome.state, "unavailable");
    assert.equal(outcome.problem.type, "https://problems.plurnk.xyz/schedule/delivery/target-missing");
    assert.equal(outcome.problem.status, 404);
    assert.equal(outcome.problem.detail, "No session named 'bot' exists in this workspace."); // {§schedule-residency}
    held.publish(); await held.commit();
    assert.deepEqual(adapter.scheduler.armed(1), [], "republishing does not retry on its own");

    port.sessions = [{ id: 7, name: "bot" }];
    const forced = await adapter.prepare(preparation(1, { beat: BEAT }, { previous: held.snapshot, force: "beat" }));
    assert.equal(forced.outcomes.get("beat")?.state, "active", "enable retries");
    forced.publish(); await forced.commit();
    assert.deepEqual(adapter.scheduler.armed(1), ["beat"]);

    port.refusal = new Error("the loop lane is closed");
    await time.advance(time.now + 2 * HOUR);
    const refused = (await adapter.prepare(preparation(1, { beat: BEAT }))).outcomes.get("beat") as unknown as { problem: { type: string; diagnostic: string } };
    assert.equal(refused.problem.type, "https://problems.plurnk.xyz/schedule/delivery/delivery-failed");
    assert.equal(refused.problem.diagnostic, "the loop lane is closed");

    port.refusal = null;
    const changed = { ...BEAT, rule: "DTSTART;TZID=UTC:20260916T160000\nRRULE:FREQ=HOURLY;COUNT=1" };
    const replaced = await adapter.prepare(preparation(1, { beat: changed }));
    assert.equal(replaced.outcomes.get("beat")?.state, "active", "a changed rule is fresh");
    replaced.publish(); await replaced.commit();
    assert.deepEqual(adapter.scheduler.armed(1), ["beat"]);
    await adapter.scheduler.close();
});

test("{§schedule-residency} {§schedule-delivery} archiving a workspace disarms its schedules until unarchived, and an archived session is not delivered to", async () => {
    const time = new FakeTime();
    const mod = Module.init({ clock: time.clock, timers: time.api, report: () => {} });
    let listener: ApplicationEventHandler | null = null;
    const handle: FunctionalityFamilyHandle = {
        refresh: async () => {},
        invoke: async () => ({
            status: 200,
            body: {
                family: "schedule",
                definitions: [{ alias: "beat", definition: BEAT, state: "active", origin: "workspace" }],
                offset: 0,
                total: 1,
            },
        }),
    };
    mod.setup({
        registerFunctionalityAdapter: () => handle,
        readWorkspaceEnvironment: async () => () => ({ TZ: "UTC" }),
        readSessionEnvironment: async () => () => ({ TZ: "UTC" }),
    });
    const deliveries: object[] = [];
    await mod.start({
        listWorkspaces: async () => [
            { id: 1, name: "active", projectRoot: null, projectLabel: null, settings: "{}", createdAt: "", archivedAt: null },
            { id: 2, name: "archived", projectRoot: null, projectLabel: null, settings: "{}", createdAt: "", archivedAt: "2026-09-16T00:00:00Z" },
        ],
        listSessions: async () => [{ id: 7, name: "bot", archivedAt: "2026-09-16T00:00:00Z" }] as never,
        runLoop: async (args) => {
            deliveries.push(args);
            return { status: 200, action: "enqueued_new_loop", loopId: 1 } as never;
        },
        subscribeToEvents: (cb) => {
            listener = cb;
            return () => { listener = null; };
        },
    });
    assert.deepEqual(mod.functionality.scheduler.armed(1), ["beat"]);
    assert.deepEqual(mod.functionality.scheduler.armed(2), [], "archived workspace is not armed at start");

    const archivedPayload = { id: 1, archivedAt: "2026-09-16T12:00:00Z" };
    listener!(
        1,
        "xyz.plurnk.workspace.archived",
        archivedPayload,
        toDaemonNotification(1, 1, "xyz.plurnk.workspace.archived", archivedPayload),
    );
    await flush();
    assert.deepEqual(mod.functionality.scheduler.armed(1), [], "archiving disarms workspace timers");

    const unarchivedPayload = { id: 1, archivedAt: null };
    listener!(
        1,
        "xyz.plurnk.workspace.archived",
        unarchivedPayload,
        toDaemonNotification(2, 1, "xyz.plurnk.workspace.archived", unarchivedPayload),
    );
    await flush();
    assert.deepEqual(mod.functionality.scheduler.armed(1), ["beat"], "unarchiving re-arms workspace timers");

    await time.advance(FIRST);
    assert.deepEqual(deliveries, [], "archived target session is not delivered to");
    assert.deepEqual(mod.functionality.scheduler.armed(1), [], "archived target session disarms the rule");
    await mod.stop();
});

test("{§schedule-delivery} {§schedule-rule} scripted run arrays, manual vs once obligations, 409 already-done, receipts, catchup across restart, and open/done/fail lifecycle", async () => {
    const time = new FakeTime();
    let storedState: unknown = null;
    const mod = Module.init({
        env: BASE_ENV,
        clock: time.clock,
        timers: time.api,
        report: () => {},
    });
    const actions = new Map<string, (params: Readonly<Record<string, unknown>>) => Promise<unknown>>();
    const defs = new Map<string, ScheduleDefinition>();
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
    mod.setup({
        registerFunctionalityAdapter: () => handle,
        readWorkspaceEnvironment: async () => () => ({ TZ: "UTC" }),
        readSessionEnvironment: async () => () => ({ TZ: "UTC" }),
        readWorkspaceModuleState: async () => storedState,
        writeWorkspaceModuleState: async (_ws, _owner, state) => { storedState = structuredClone(state); },
        lowerClientCalls: async (calls) => calls.map((call) => ({
            op: "note",
            aside: call.aside ?? null,
            target: null,
            headers: null,
            lineMarker: null,
            matcher: null,
            body: JSON.stringify(call),
            position: { line: 0, column: 0 },
        })),
        registerModuleAction: (reg) => { actions.set(reg.name, (p) => Promise.resolve(reg.handler(p, { scope: "workspace", workspaceId: 1 }))); },
    });

    const createdSessions: Array<{ name: string; persona?: string }> = [];
    const clientDispatches: Array<{ actor: string; count: number }> = [];
    let listener: ApplicationEventHandler | null = null;

    // 1. Single-shot obligation (`rule: "once"`) transitions `open` -> `done`, refuses repeat run with `409 already-done`, and reopens cleanly!
    const admittedOnce = await mod.functionality.admit({
        alias: "cleanup",
        rule: "once",
        run: [{ server: "plurnk", tool: "note", arguments: { text: "clean" } }],
    }, { workspaceId: 1 });
    defs.set("cleanup", admittedOnce.definition);

    // 2. Reusable manual macro (omitted `rule` defaults to `"manual"`) stays `open`, stamps `lastDoneAt` (`doneAt: null`), and runs repeatedly!
    const admittedManual = await mod.functionality.admit({
        alias: "macro",
        run: [
            { server: "plurnk", tool: "note", arguments: { text: "step-1" } },
            { server: "plurnk", tool: "note", arguments: { text: "step-2" } },
        ],
    }, { workspaceId: 1 });
    assert.equal(admittedManual.definition.rule, "manual");
    defs.set("macro", admittedManual.definition);

    // 3. Daily prompt obligation with `catchup: true` (default) auto-creates session on missed occurrence!
    const admittedDaily = await mod.functionality.admit({
        alias: "standup",
        rule: "0 13 * * *",
        target: "session://triage",
        prompt: "Summarize queue.",
        persona: "lead",
    }, { workspaceId: 1 });
    defs.set("standup", admittedDaily.definition);

    let nextLoopId = 10;
    await mod.start({
        listWorkspaces: async () => [{ id: 1, name: "main", projectRoot: null, projectLabel: null, settings: "{}", createdAt: "", archivedAt: null }],
        listSessions: async () => [],
        createSession: async ({ name, persona }) => {
            createdSessions.push({ name: name ?? "unnamed", ...(persona == null ? {} : { persona }) });
            return { sessionId: 99, sessionName: name ?? "unnamed" };
        },
        runLoop: async () => ({ status: 200, action: "enqueued_new_loop", loopId: 42 }) as never,
        dispatchClientAction: async ({ actor, statements, onLoop }) => {
            const loopId = ++nextLoopId;
            onLoop?.({ sessionId: 1, loopId });
            clientDispatches.push({ actor, count: statements.length });
            return [{ status: 200, resource: `note://_plurnk/${loopId}/1/1`, detail: "ok" }];
        },
        subscribeToEvents: (cb) => { listener = cb; return () => { listener = null; }; },
    });

    // Neither `"once"` nor `"manual"` arms a timer.
    assert.deepEqual(mod.functionality.scheduler.armed(1), ["standup"]);

    // Run `"once"` obligation -> `done`, returns step receipt, refuses repeat trigger with `409 already-done`.
    const onceRes = await actions.get("workspace.schedule.run")!({ alias: "cleanup" }) as {
        status: string;
        loopId: number;
        doneAt: string | null;
        results?: Array<{ index: number; server: string; tool: string; status: number; uri?: string; preview?: string }>;
    };
    assert.equal(onceRes.status, "done");
    assert.equal(onceRes.loopId, 11);
    assert.notEqual(onceRes.doneAt, null);
    assert.deepEqual(onceRes.results, [{ index: 0, server: "plurnk", tool: "note", status: 200, uri: "note://_plurnk/11/1/1", preview: "ok" }]);
    await assert.rejects(
        () => actions.get("workspace.schedule.run")!({ alias: "cleanup" }),
        (err: unknown) => {
            const problem = (err as { problem?: { status?: number; type?: string } })?.problem;
            return problem?.status === 409 && Boolean(problem.type?.endsWith("/already-done"));
        },
        "completed once obligation refuses repeat execution with 409 already-done",
    );

    // Run `"manual"` 2-step macro twice -> stays `open` with `doneAt: null` and returns 2 step receipts each time!
    const macroFirst = await actions.get("workspace.schedule.run")!({ alias: "macro" }) as {
        status: string;
        doneAt: string | null;
        results?: Array<{ index: number; status: number }>;
    };
    assert.equal(macroFirst.status, "open");
    assert.equal(macroFirst.doneAt, null);
    assert.equal(macroFirst.results?.length, 2);
    const macroSecond = await actions.get("workspace.schedule.run")!({ alias: "macro" }) as {
        status: string;
        doneAt: string | null;
        results?: Array<{ index: number; status: number }>;
    };
    assert.equal(macroSecond.status, "open");
    assert.equal(macroSecond.doneAt, null);
    assert.equal(macroSecond.results?.length, 2);
    assert.equal(clientDispatches.filter((d) => d.actor === "schedule://macro").length, 4);

    const afterRun = await mod.functionality.prepare(preparation(1, Object.fromEntries(defs)));
    assert.equal((afterRun.outcomes.get("cleanup") as { detail: { status: string; rule: string } }).detail.status, "done");
    assert.equal((afterRun.outcomes.get("cleanup") as { detail: { rule: string } }).detail.rule, "once");
    assert.equal((afterRun.outcomes.get("macro") as { detail: { status: string; rule: string; text: string } }).detail.status, "open");
    assert.equal((afterRun.outcomes.get("macro") as { detail: { rule: string } }).detail.rule, "manual");
    assert.equal((afterRun.outcomes.get("macro") as { detail: { text: string } }).detail.text, "manual trigger");

    // Reopen `cleanup` via `workspace.schedule.status`, then re-run succeeds and transitions back to `done`!
    await actions.get("workspace.schedule.status")!({ alias: "cleanup", status: "open" });
    assert.equal(mod.functionality.scheduler.ledgerEntry(1, "cleanup")?.status, "open");
    const rerunOnce = await actions.get("workspace.schedule.run")!({ alias: "cleanup" }) as { status: string };
    assert.equal(rerunOnce.status, "done");
    await actions.get("workspace.schedule.status")!({ alias: "cleanup", status: "done" });
    assert.equal(mod.functionality.scheduler.ledgerEntry(1, "cleanup")?.status, "done");

    await mod.stop();

    // Simulate daemon offline across 13:00 UTC (`standup`'s occurrence): waking at 14:00 UTC catches up once immediately and auto-creates `triage` with `persona: "lead"`!
    const wakeTime = new FakeTime();
    wakeTime.now = Date.UTC(2026, 8, 16, 14, 0, 0);
    const restarted = Module.init({
        env: BASE_ENV,
        clock: wakeTime.clock,
        timers: wakeTime.api,
        report: () => {},
    });
    restarted.setup({
        registerFunctionalityAdapter: () => handle,
        readWorkspaceEnvironment: async () => () => ({ TZ: "UTC" }),
        readSessionEnvironment: async () => () => ({ TZ: "UTC" }),
        readWorkspaceModuleState: async () => storedState,
        writeWorkspaceModuleState: async (_ws, _owner, state) => { storedState = structuredClone(state); },
    });
    await restarted.start({
        listWorkspaces: async () => [{ id: 1, name: "main", projectRoot: null, projectLabel: null, settings: "{}", createdAt: "", archivedAt: null }],
        listSessions: async () => [],
        createSession: async ({ name, persona }) => {
            createdSessions.push({ name: name ?? "unnamed", ...(persona == null ? {} : { persona }) });
            return { sessionId: 99, sessionName: name ?? "unnamed" };
        },
        runLoop: async () => ({ status: 200, action: "enqueued_new_loop", loopId: 42 }) as never,
        subscribeToEvents: (cb) => { listener = cb; return () => { listener = null; }; },
    });
    assert.deepEqual(wakeTime.delays(), [0], "missed daily occurrence arms with 0ms catchup delay on wake");
    await wakeTime.advance(wakeTime.now);
    assert.deepEqual(createdSessions, [{ name: "triage", persona: "lead" }]);

    // Emit `xyz.plurnk.loop.terminated` for loop 42 -> stamps `lastDoneAt` and keeps recurring `standup` `open` for tomorrow!
    const terminatedPayload = {
        sessionId: 99,
        loopId: 42,
        loopSeq: 1,
        turnIds: [1],
        attributions: [],
        terminatedAt: wakeTime.now,
        usage: {
            accounting: { requests: [], usage: null, knownUsage: null, costUsd: null, knownCostUsd: null },
            curationWeight: null,
            curationBudget: null,
            contextTokens: null,
            contextCapacity: null,
            meta: {},
        },
        result: { status: 200 },
        hitMaxTurns: false,
    };
    listener!(1, "xyz.plurnk.loop.terminated", terminatedPayload, toDaemonNotification(1, 1, "xyz.plurnk.loop.terminated", terminatedPayload));
    await flush();
    const standupLedger = restarted.functionality.scheduler.ledgerEntry(1, "standup");
    assert.equal(standupLedger?.status, "open");
    assert.equal(standupLedger?.lastDoneAt, wakeTime.now);
    assert.equal(standupLedger?.loopId, 42);
    await restarted.stop();
});

test("{§schedule-delivery} concurrent workspace.schedule.run refuses with 409 already-running without disturbing the in-flight run, and overlapping timers skip and re-arm", async () => {
    const time = new FakeTime();
    const mod = Module.init({
        env: BASE_ENV,
        clock: time.clock,
        timers: time.api,
        report: () => {},
    });
    const actions = new Map<string, (params: Readonly<Record<string, unknown>>) => Promise<unknown>>();
    const defs = new Map<string, ScheduleDefinition>();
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
    mod.setup({
        registerFunctionalityAdapter: () => handle,
        readWorkspaceEnvironment: async () => () => ({ TZ: "UTC" }),
        readSessionEnvironment: async () => () => ({ TZ: "UTC" }),
        lowerClientCalls: async (calls) => calls.map((call) => ({
            op: "note",
            aside: call.aside ?? null,
            target: null,
            headers: null,
            lineMarker: null,
            matcher: null,
            body: JSON.stringify(call),
            position: { line: 0, column: 0 },
        })),
        registerModuleAction: (reg) => { actions.set(reg.name, (p) => Promise.resolve(reg.handler(p, { scope: "workspace", workspaceId: 1 }))); },
    });

    const slowManual = await mod.functionality.admit({
        alias: "slow-macro",
        run: [{ server: "plurnk", tool: "note", arguments: { text: "slow" } }],
    }, { workspaceId: 1 });
    defs.set("slow-macro", slowManual.definition);

    const hourlyScript = await mod.functionality.admit({
        alias: "hourly-script",
        rule: "DTSTART;TZID=UTC:20260916T123016\nRRULE:FREQ=HOURLY;COUNT=3",
        run: [{ server: "plurnk", tool: "note", arguments: { text: "tick" } }],
    }, { workspaceId: 1 });
    defs.set("hourly-script", hourlyScript.definition);

    const gates = new Map<string, { readonly entered: Promise<void>; readonly release: () => void }>();
    let dispatchCount = 0;
    const armGate = (actor: string): { readonly entered: Promise<void>; readonly release: () => void } => {
        let markEntered!: () => void;
        let release!: () => void;
        const entered = new Promise<void>((resolve) => { markEntered = resolve; });
        const blocker = new Promise<void>((resolve) => { release = resolve; });
        const gate = {
            entered,
            release,
            wait: async (): Promise<void> => {
                markEntered();
                await blocker;
            },
        };
        gates.set(actor, gate);
        return { entered, release };
    };

    await mod.start({
        listWorkspaces: async () => [{ id: 1, name: "main", projectRoot: null, projectLabel: null, settings: "{}", createdAt: "", archivedAt: null }],
        listSessions: async () => [],
        runLoop: async () => ({ status: 200, action: "enqueued_new_loop", loopId: 1 }) as never,
        dispatchClientAction: async ({ actor, onLoop }) => {
            dispatchCount += 1;
            const id = dispatchCount;
            onLoop?.({ sessionId: 1, loopId: id });
            const activeGate = gates.get(actor) as ({ wait?: () => Promise<void> }) | undefined;
            if (activeGate?.wait !== undefined) {
                gates.delete(actor);
                await activeGate.wait();
            }
            return [{ status: 200, resource: `note://_plurnk/${id}/1/1`, detail: "ok" }];
        },
    });

    // 1. Concurrent overlapping `workspace.schedule.run` rejects the second caller with `409 already-running`
    // while leaving the first run and its ledger status `"open"` intact; a subsequent run succeeds.
    const manualGate = armGate("schedule://slow-macro");
    const firstRun = actions.get("workspace.schedule.run")!({ alias: "slow-macro" });
    await manualGate.entered;

    await assert.rejects(
        () => actions.get("workspace.schedule.run")!({ alias: "slow-macro" }),
        (err: unknown) => {
            const p = (err as { problem?: { status?: number; type?: string; retryable?: boolean } })?.problem;
            return p?.status === 409 && Boolean(p.type?.endsWith("/already-running")) && p.retryable === true;
        },
        "concurrent trigger on an already-running alias refuses with 409 already-running",
    );
    assert.equal(dispatchCount, 1, "overlapping trigger never entered delivery");

    manualGate.release();
    const firstOutcome = await firstRun as { status: string; loopId: number };
    assert.equal(firstOutcome.status, "open");
    assert.equal(mod.functionality.scheduler.ledgerEntry(1, "slow-macro")?.status, "open", "rejected overlap did not corrupt ledger to fail");
    assert.equal(mod.functionality.scheduler.ledgerEntry(1, "slow-macro")?.problem, undefined);

    const afterComplete = await actions.get("workspace.schedule.run")!({ alias: "slow-macro" }) as { status: string };
    assert.equal(afterComplete.status, "open", "subsequent trigger after completion succeeds");
    assert.equal(dispatchCount, 2);

    // 2. Overlapping timer `#fire` during an in-flight `runNow` skips concurrent delivery and re-arms the next occurrence.
    const timerGate = armGate("schedule://hourly-script");
    const inFlightTimed = actions.get("workspace.schedule.run")!({ alias: "hourly-script" });
    await timerGate.entered;
    assert.equal(dispatchCount, 3);

    await time.advance(FIRST);
    assert.equal(dispatchCount, 3, "timer fire skipped overlapping delivery while runNow was in flight");
    assert.deepEqual(mod.functionality.scheduler.armed(1), ["hourly-script"], "timer re-armed for the next occurrence");
    assert.deepEqual(time.delays(), [HOUR], "re-armed timer waits for the following hour");

    timerGate.release();
    const timedOutcome = await inFlightTimed as { status: string };
    assert.equal(timedOutcome.status, "open");
    assert.equal(mod.functionality.scheduler.ledgerEntry(1, "hourly-script")?.status, "open");

    await time.advance(FIRST + HOUR);
    assert.equal(dispatchCount, 4, "following scheduled occurrence delivers normally once prior run completed");

    await mod.stop();
});

test("{§schedule-residency} archiving a workspace evicts its in-RAM scheduler mirror and re-syncing reloads durable ledger state", async (t) => {
    const time = new FakeTime();
    const persisted = new Map<number, unknown>();
    const mod = Module.init({
        env: BASE_ENV,
        clock: time.clock,
        timers: time.api,
        report: () => {},
    });
    const handle: FunctionalityFamilyHandle = {
        refresh: async () => {},
        invoke: async () => ({ status: 200, body: { family: "schedule", definitions: [], offset: 0, total: 0 } }),
    };
    mod.setup({
        registerFunctionalityAdapter: () => handle,
        readWorkspaceEnvironment: async () => () => ({ TZ: "UTC" }),
        readSessionEnvironment: async () => () => ({ TZ: "UTC" }),
        readWorkspaceModuleState: async (workspaceId) => persisted.get(workspaceId) ?? null,
        writeWorkspaceModuleState: async (workspaceId, _owner, state) => { persisted.set(workspaceId, structuredClone(state)); },
    });
    const port = new FakePort();
    mod.functionality.scheduler.start(port);
    t.after(() => mod.functionality.scheduler.close());

    const prepared = await mod.functionality.prepare(preparation(1, { beat: BEAT }));
    prepared.publish();
    await prepared.commit();
    await time.advance(FIRST);
    assert.equal(port.deliveries.length, 1);
    const beforeArchive = mod.functionality.scheduler.ledgerEntry(1, "beat");
    assert.ok(beforeArchive !== undefined && beforeArchive.lastFiredAt === FIRST);

    // Archiving passes an empty rule map with preserveLedger: true — evicts RAM without erasing durable ledger.
    await mod.functionality.scheduler.sync(1, new Map(), { preserveLedger: true });
    assert.equal(mod.functionality.scheduler.ledgerEntry(1, "beat"), undefined, "in-RAM ledger mirror evicted on archive");
    assert.deepEqual(mod.functionality.scheduler.armed(1), []);

    // Unarchiving / re-syncing reloads the preserved ledger durably from the store.
    const restored = await mod.functionality.prepare(preparation(1, { beat: BEAT }));
    restored.publish();
    await restored.commit();
    const afterRestore = mod.functionality.scheduler.ledgerEntry(1, "beat");
    assert.equal(afterRestore?.lastFiredAt, FIRST, "durable ledger reloaded cleanly on re-sync");
});

test("{§schedule-residency} module quiescence reports earliest armed nextWakeAt and schedule:delivering while in flight", async (t) => {
    const time = new FakeTime();
    const mod = Module.init({
        env: BASE_ENV,
        clock: time.clock,
        timers: time.api,
        report: () => {},
    });
    const actions = new Map<string, (params: Readonly<Record<string, unknown>>) => Promise<unknown>>();
    const defs = new Map<string, ScheduleDefinition>();
    const handle: FunctionalityFamilyHandle = {
        refresh: async () => {},
        invoke: async () => ({
            status: 200,
            body: {
                family: "schedule",
                definitions: [...defs.entries()].map(([alias, definition]) => ({
                    alias,
                    origin: "workspace",
                    state: "active",
                    definition,
                })),
                offset: 0,
                total: defs.size,
            },
        }),
    };
    mod.setup({
        registerFunctionalityAdapter: () => handle,
        readWorkspaceEnvironment: async () => () => ({ TZ: "UTC" }),
        readSessionEnvironment: async () => () => ({ TZ: "UTC" }),
        lowerClientCalls: async (calls): Promise<readonly PlurnkStatement[]> => calls.map(() => ({
            op: "note",
            aside: null,
            target: null,
            lineMarker: null,
            body: "ok",
            position: { line: 1, column: 1 },
        })),
        registerModuleAction: (reg) => {
            actions.set(reg.name, async (params) => reg.handler(params, { scope: "workspace", workspaceId: 1 }));
        },
    });

    let releaseDispatch: (() => void) | null = null;
    const enteredDispatch = new Promise<void>((resolveEntered) => {
        mod.functionality.scheduler.start({
            listSessions: async () => [],
            runLoop: async () => ({}),
            dispatchClientAction: async () => {
                resolveEntered();
                await new Promise<void>((resolveRelease) => { releaseDispatch = resolveRelease; });
                return [{ status: 200, loopId: 7 }];
            },
        });
    });
    t.after(() => mod.functionality.scheduler.close());

    assert.deepEqual(mod.quiescence(), { blockers: [], nextWakeAt: null });

    const hourlyAdmitted = await mod.functionality.admit(
        { alias: "hourly", rule: "0 * * * *", target: "session://ops", prompt: "Hourly." },
        { workspaceId: 1 },
    ) as { alias: string; definition: ScheduleDefinition };
    const soonAdmitted = await mod.functionality.admit(
        { alias: "soon", rule: "+10s", target: "session://ops", prompt: "Soon." },
        { workspaceId: 1 },
    ) as { alias: string; definition: ScheduleDefinition };
    const manualRun: ScheduleDefinition = { rule: "manual", run: [{ server: "sh", tool: "sh", arguments: { command: "echo hi" } }] };
    defs.set("hourly", hourlyAdmitted.definition);
    defs.set("soon", soonAdmitted.definition);
    defs.set("manual-job", manualRun);

    const prepared = await mod.functionality.prepare(preparation(1, {
        hourly: hourlyAdmitted.definition,
        soon: soonAdmitted.definition,
        "manual-job": manualRun,
    }));
    prepared.publish();
    await prepared.commit();

    const armedQuiescence = mod.quiescence();
    assert.deepEqual(armedQuiescence.blockers, []);
    assert.equal(armedQuiescence.nextWakeAt, new Date(Math.floor(NOW / 1000) * 1000 + 10_000).toISOString());

    const running = actions.get("workspace.schedule.run")!({ alias: "manual-job" });
    await enteredDispatch;
    assert.deepEqual(mod.quiescence(), {
        blockers: ["schedule:delivering"],
        nextWakeAt: armedQuiescence.nextWakeAt,
    });

    releaseDispatch!();
    await running;
    assert.deepEqual(mod.quiescence(), {
        blockers: [],
        nextWakeAt: armedQuiescence.nextWakeAt,
    });

    await mod.functionality.scheduler.sync(1, new Map(), { preserveLedger: true });
    assert.deepEqual(mod.quiescence(), { blockers: [], nextWakeAt: null });
});

test("{§schedule-family} {§schedule-delivery} prompt schedule validates outputSchema at admission and forwards it to ApplicationPort.runLoop", async (t) => {
    const time = new FakeTime();
    const port = new FakePort();
    const functionality = family(time);
    attached(functionality);
    functionality.scheduler.start(port);
    t.after(() => functionality.scheduler.close());

    const invalid = await problemOf(() =>
        functionality.admit(
            {
                alias: "bad-schema",
                rule: "manual",
                target: "session://bot",
                prompt: "Report status.",
                outputSchema: { type: "not-a-json-schema-type" },
            },
            { workspaceId: 1 },
        ),
    );
    assert.equal(invalid.status, 400);
    assert.match(invalid.type, /\/definition-invalid$/);

    const outputSchema = {
        type: "object",
        additionalProperties: false,
        required: ["healthy"],
        properties: { healthy: { type: "boolean" } },
    };
    const admitted = await functionality.admit(
        {
            alias: "health-check",
            rule: "+10s",
            target: "session://bot",
            prompt: "Report health.",
            outputSchema,
        },
        { workspaceId: 1 },
    ) as { alias: string; definition: ScheduleDefinition };

    const prepared = await functionality.prepare(preparation(1, { "health-check": admitted.definition }));
    prepared.publish();
    await prepared.commit();

    await time.advance(NOW + 15 * SECOND);
    assert.equal(port.deliveries.length, 1);
    assert.deepEqual((port.deliveries[0] as { outputSchema?: unknown }).outputSchema, outputSchema);
    assert.deepEqual(functionality.scheme?.manifest, {
        channels: { results: "application/json" },
        defaultChannel: "results",
        glyph: "⏰",
        writableBy: ["model", "client", "_plurnk"],
    });
});

test("{§schedule-ledger} {§schedule-rule} coldOutcomes projects live window-advanced detail on cold workspaces and run/status format timestamps in effective zone", async (t) => {
    const time = new FakeTime();
    time.now = Date.UTC(2026, 11, 21, 14, 0, 0); // 09:00:00-05:00 in America/New_York
    const entryStore = new Map<string, { key: string; value: unknown; updatedAt: string }>();
    const actions = new Map<string, (params: Readonly<Record<string, unknown>>) => Promise<unknown>>();
    const defs = new Map<string, ScheduleDefinition>();
    const mod = Module.init({
        env: { ...BASE_ENV, TZ: "America/New_York" },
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
    mod.setup({
        registerFunctionalityAdapter: () => handle,
        readWorkspaceEnvironment: async () => () => ({ TZ: "America/New_York" }),
        readSessionEnvironment: async () => () => ({ TZ: "America/New_York" }),
        listWorkspaceModuleEntries: async (ws, owner, kind) => {
            const prefix = `${ws}:${owner}:${kind}:`;
            return [...entryStore.entries()].filter(([k]) => k.startsWith(prefix)).map(([, v]) => structuredClone(v));
        },
        writeWorkspaceModuleEntry: async (ws, owner, kind, k, value) => {
            const rec = { key: k, value: structuredClone(value), updatedAt: new Date(time.now).toISOString() };
            entryStore.set(`${ws}:${owner}:${kind}:${k}`, rec);
            return structuredClone(rec);
        },
        deleteWorkspaceModuleEntry: async (ws, owner, kind, k) => entryStore.delete(`${ws}:${owner}:${kind}:${k}`),
        lowerClientCalls: async (calls) => calls.map((call) => ({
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
            actions.set(reg.name, (p) => Promise.resolve(reg.handler(p, { scope: "workspace", workspaceId: 1 })));
        },
    });
    await mod.start({
        listWorkspaces: async () => [{ id: 1, name: "ny", projectRoot: null, projectLabel: null, createdAt: "", archivedAt: null }],
        listSessions: async () => [],
        runLoop: async () => ({ status: 200, action: "enqueued_new_loop", loopId: 1 }),
        dispatchClientAction: async ({ onLoop }) => {
            onLoop?.({ sessionId: 1, loopId: 5 });
            return [{ status: 200, detail: "ok" }];
        },
    });
    t.after(() => mod.stop());

    const dailyAdmitted = await mod.functionality.admit({
        alias: "ny-chore",
        rule: "DTSTART;VALUE=DATE:20261221\nRRULE:FREQ=DAILY",
        title: "NY Morning Check",
    }, { workspaceId: 1 });
    const manualAdmitted = await mod.functionality.admit({
        alias: "ny-script",
        run: [{ server: "plurnk", tool: "note", arguments: { text: "ping" } }],
    }, { workspaceId: 1 });
    defs.set("ny-chore", dailyAdmitted.definition);
    defs.set("ny-script", manualAdmitted.definition);

    const runOut = await actions.get("workspace.schedule.run")!({ alias: "ny-script" }) as {
        lastFiredAt: string;
        lastDoneAt: string | null;
    };
    assert.equal(runOut.lastFiredAt, "2026-12-21T09:00:00-05:00[America/New_York]");
    assert.equal(runOut.lastDoneAt, "2026-12-21T09:00:00-05:00[America/New_York]");

    await actions.get("workspace.schedule.status")!({ alias: "ny-chore", status: "review" });
    const doneOut = await actions.get("workspace.schedule.status")!({ alias: "ny-chore", status: "done" }) as {
        reviewAt: string | null;
        doneAt: string | null;
        lastDoneAt: string | null;
    };
    assert.equal(doneOut.reviewAt, "2026-12-21T09:00:00-05:00[America/New_York]");
    assert.equal(doneOut.doneAt, "2026-12-21T09:00:00-05:00[America/New_York]");
    assert.equal(doneOut.lastDoneAt, "2026-12-21T09:00:00-05:00[America/New_York]");

    // Evict RAM ledger (simulating cold workspace) and advance clock to next NY day (2026-12-22 08:00 NY = 13:00 UTC).
    await mod.functionality.scheduler.sync(1, new Map(), { preserveLedger: true });
    time.now = Date.UTC(2026, 11, 22, 13, 0, 0);
    const cold = await mod.functionality.coldOutcomes(
        new Map([
            ["ny-chore", { definition: dailyAdmitted.definition, origin: "workspace" as const }],
            ["ny-script", { definition: manualAdmitted.definition, origin: "workspace" as const }],
        ]),
        { workspaceId: 1 },
    );
    const coldChore = (cold.get("ny-chore") as { state: string; detail: Record<string, unknown> });
    assert.equal(coldChore.state, "active");
    assert.equal(coldChore.detail.status, "open", "coldOutcomes advances settled daily occurrence in memory");
    assert.equal(coldChore.detail.occurrence, "2026-12-22");
    assert.equal(coldChore.detail.doneAt, null);
    assert.equal(coldChore.detail.lastDoneAt, "2026-12-21T09:00:00-05:00[America/New_York]");
    assert.equal(coldChore.detail.zone, "America/New_York");
});

test("{§schedule-delivery} {§schedule-rule} model-turn initiatedAt cursor fires one-shot timestamps crossed during inference while anchoring relative durations at admit time", async () => {
    const time = new FakeTime();
    const adapter = family(time);
    const port = new FakePort();
    adapter.scheduler.start(port);
    try {
        // Turn opened at NOW (12:30:15.250), model targeted 12:30:20Z, and streaming finished at 12:30:22.250.
        const turnOpenedAt = NOW;
        time.now = NOW + 7 * SECOND;
        const isoAdmission = await adapter.admit(
            {
                alias: "crossed-during-turn",
                rule: "2026-09-16T12:30:20Z",
                target: "session://bot",
                prompt: "schedule-probe-ack",
            },
            { workspaceId: 9, sessionId: 7, writer: "model", initiatedAt: turnOpenedAt },
        );
        const relAdmission = await adapter.admit(
            {
                alias: "relative-from-now",
                rule: "+5s",
                target: "session://bot",
                prompt: "five-seconds-ahead",
            },
            { workspaceId: 9, sessionId: 7, writer: "model", initiatedAt: turnOpenedAt },
        );
        const ancientAdmission = await adapter.admit(
            {
                alias: "already-past-before-turn",
                rule: "2026-09-16T12:30:10Z",
                target: "session://bot",
                prompt: "never-fires",
            },
            { workspaceId: 9, sessionId: 7, writer: "model", initiatedAt: turnOpenedAt },
        );

        const p1 = await adapter.prepare(
            preparation(9, { "crossed-during-turn": isoAdmission.definition }, { admissions: [isoAdmission] }),
        );
        const crossedDetail = (p1.outcomes.get("crossed-during-turn") as { detail: { next: string | null; exhausted: boolean } }).detail;
        assert.deepEqual([crossedDetail.next, crossedDetail.exhausted], ["2026-09-16T12:30:20+00:00[UTC]", false]);
        p1.publish();
        await p1.commit();
        assert.deepEqual(adapter.scheduler.armed(9), ["crossed-during-turn"]);
        assert.deepEqual(time.delays(), [0], "timestamp crossed during turn inference arms at delay 0");
        await time.advance(time.now);
        assert.equal(port.deliveries.length, 1);
        assert.equal((port.deliveries[0] as { prompt: string }).prompt, "schedule-probe-ack");

        const p2 = await adapter.prepare(
            preparation(
                9,
                {
                    "crossed-during-turn": isoAdmission.definition,
                    "relative-from-now": relAdmission.definition,
                },
                { previous: p1.snapshot, admissions: [relAdmission] },
            ),
        );
        const relDetail = (p2.outcomes.get("relative-from-now") as { detail: { next: string | null; exhausted: boolean } }).detail;
        assert.deepEqual([relDetail.next, relDetail.exhausted], ["2026-09-16T12:30:27+00:00[UTC]", false], "relative +5s still anchors DTSTART from now");
        p2.publish();
        await p2.commit();

        const p3 = await adapter.prepare(
            preparation(
                9,
                {
                    "crossed-during-turn": isoAdmission.definition,
                    "relative-from-now": relAdmission.definition,
                    "already-past-before-turn": ancientAdmission.definition,
                },
                { previous: p2.snapshot, admissions: [ancientAdmission] },
            ),
        );
        const ancientDetail = (p3.outcomes.get("already-past-before-turn") as { detail: { next: string | null; exhausted: boolean } }).detail;
        assert.deepEqual([ancientDetail.next, ancientDetail.exhausted], [null, true], "timestamp already past before turn start stays exhausted");
    } finally {
        await adapter.scheduler.close();
    }
});
