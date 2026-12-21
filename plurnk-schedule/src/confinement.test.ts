import assert from "node:assert/strict";
import { test } from "node:test";
import type { FunctionalityFamilyHandle, ProblemDetails } from "@plurnk/plurnk-contracts";
import ScheduleFunctionality, { ScheduleFunctionalityError } from "./Functionality.ts";
import Module from "./Module.ts";
import type { ScheduleDefinition } from "./definition.ts";
import { minimumRecurrenceSpacingMs, normalizeRule } from "./rules.ts";
import { ScheduleDeliveryError, type SchedulerTimers } from "./Scheduler.ts";

const NOW = Date.UTC(2026, 8, 16, 12, 30, 15, 250);

const BASE_ENV: Record<string, string> = {
    TZ: "UTC",
    PLURNK_SCHEDULE_ENABLED: "1",
    PLURNK_SCHEDULE_PREVIEW_OCCURRENCES: "3",
    PLURNK_SCHEDULE_MIN_INTERVAL_SEC: "0",
    PLURNK_SCHEDULE_MAX_PER_WORKSPACE: "0",
    PLURNK_SCHEDULE_MAX_TOTAL: "0",
};

const NOOP_TIMERS: SchedulerTimers = {
    set: () => Symbol("timer"),
    clear: () => {},
};

const makeFamily = (env: Record<string, string> = {}, reports: string[] = []): ScheduleFunctionality =>
    new ScheduleFunctionality(
        { ...BASE_ENV, ...env },
        { clock: () => NOW, timers: NOOP_TIMERS, report: (msg) => { reports.push(msg); } },
    );

type Preparation = Parameters<ScheduleFunctionality["prepare"]>[0];
const makePreparation = (
    workspaceId: number,
    enabled: ReadonlyArray<{ alias: string; definition: ScheduleDefinition; origin?: "host" | "workspace" }>,
    options: { previous?: Preparation["previous"]; failure?: "publish-unavailable" | "reject"; force?: string } = {},
): Preparation => ({
    workspaceId,
    signal: new AbortController().signal,
    enabled: new Map(enabled.map(({ alias, definition, origin }) => [
        alias,
        { definition, ...(origin === undefined ? {} : { origin }) },
    ])),
    previous: options.previous ?? null,
    failure: options.failure ?? "publish-unavailable",
    progress: () => undefined,
    ...(options.force === undefined ? {} : { force: options.force }),
    admissions: [],
    retain: () => () => {},
});

const catchProblem = async (fn: () => Promise<unknown>): Promise<ProblemDetails> => {
    try {
        await fn();
    } catch (error) {
        if (error instanceof ScheduleFunctionalityError || error instanceof ScheduleDeliveryError) {
            return error.problem;
        }
        throw error;
    }
    assert.fail("expected schedule confinement Problem");
};

test("{§schedule-residency} minimumRecurrenceSpacingMs measures consecutive future spacing across cron, wraparound BYMINUTE, RRULE, and one-shot exemptions", () => {
    assert.equal(minimumRecurrenceSpacingMs(normalizeRule("+15m", "UTC", NOW), NOW), null);
    assert.equal(minimumRecurrenceSpacingMs(normalizeRule("2026-09-16T13:00:00Z", "UTC", NOW), NOW), null);
    assert.equal(minimumRecurrenceSpacingMs(normalizeRule("FREQ=SECONDLY;COUNT=1", "UTC", NOW), NOW), null);
    assert.equal(minimumRecurrenceSpacingMs(normalizeRule("FREQ=SECONDLY", "UTC", NOW), NOW), 1_000);
    assert.equal(minimumRecurrenceSpacingMs(normalizeRule("* * * * *", "UTC", NOW), NOW), 60_000);
    assert.equal(minimumRecurrenceSpacingMs(normalizeRule("*/5 * * * *", "UTC", NOW), NOW), 300_000);
    // Hour-boundary wraparound: :58 -> :02 next hour is 4 minutes (240_000 ms), not 56 minutes.
    assert.equal(minimumRecurrenceSpacingMs(normalizeRule("58,2 * * * *", "UTC", NOW), NOW), 240_000);
    // Calendar-month skip: Jan 31 00:00,00:01 has 60_000 ms spacing on pair 2 despite a 59-day gap before Mar 31.
    const janEnd = Date.UTC(2026, 0, 31, 0, 0, 30);
    assert.equal(minimumRecurrenceSpacingMs(normalizeRule("0,1 0 31 * *", "UTC", janEnd), janEnd), 60_000);
});

test("{§schedule-residency} PLURNK_SCHEDULE_MIN_INTERVAL_SEC refuses sub-interval workspace recurring rules with 403 interval-forbidden while exempting host, manual, once, and one-shot rules", async (t) => {
    const hostFast = { rule: "FREQ=SECONDLY", target: "session://ops", prompt: "Host fast." };
    const reports: string[] = [];
    const adapter = makeFamily({
        PLURNK_SCHEDULE_MIN_INTERVAL_SEC: "300",
        PLURNK_SCHEDULE_fast_host: JSON.stringify(hostFast),
    }, reports);
    t.after(() => adapter.scheduler.close());

    assert.deepEqual(adapter.policy(), { minIntervalSeconds: 300, maxPerWorkspace: 0, maxTotal: 0 });
    const serviceEntries = await adapter.available();
    assert.equal(serviceEntries.length, 1);

    // Exempt: manual, once, +duration, ISO timestamp, COUNT=1, and >= 300s recurring rules.
    for (const [alias, rule] of [
        ["m", "manual"],
        ["o", "once"],
        ["dur", "+5s"],
        ["iso", "2026-09-16T12:30:20Z"],
        ["c1", "FREQ=SECONDLY;COUNT=1"],
        ["five", "*/5 * * * *"],
    ] as const) {
        const admitted = await adapter.admit(
            { alias, rule, target: "session://ops", prompt: "Allowed." },
            { workspaceId: 1 },
        );
        assert.equal(admitted.alias, alias);
    }

    // Refused on admit (add / replace): FREQ=SECONDLY, * * * * *, wraparound 58,2 * * * *.
    for (const [rule, expectedSec] of [
        ["FREQ=SECONDLY", 1],
        ["* * * * *", 60],
        ["58,2 * * * *", 240],
    ] as const) {
        const problem = await catchProblem(() =>
            adapter.admit({ alias: "too-fast", rule, target: "session://ops", prompt: "Spam." }, { workspaceId: 1 }),
        );
        assert.equal(problem.status, 403);
        assert.equal(problem.type, "https://problems.plurnk.xyz/schedule/functionality/interval-forbidden");
        assert.equal(problem.retryable, false);
        assert.equal(problem.observedIntervalSeconds, expectedSec);
        assert.equal(problem.minIntervalSeconds, 300);
    }

    // Refused on model operation enable (assertOperationAllowed), while host-origin enable stays exempt.
    const fastCanonical = normalizeRule("* * * * *", "UTC", NOW).text;
    const enableProblem = await catchProblem(() =>
        adapter.assertOperationAllowed(
            "enable",
            "legacy-fast",
            { origin: "workspace", definition: { rule: fastCanonical, target: "session://ops", prompt: "Fast." }, enabled: false },
            { workspaceId: 1 },
        ),
    );
    assert.equal(enableProblem.status, 403);
    assert.equal(enableProblem.type, "https://problems.plurnk.xyz/schedule/functionality/interval-forbidden");

    await adapter.assertOperationAllowed(
        "enable",
        "fast-host",
        { origin: "host", definition: serviceEntries[0].definition, enabled: false },
        { workspaceId: 1 },
    );

    // Cold activation (publish-unavailable) keeps host-origin active and marks persisted sub-interval workspace rule unavailable without arming it; client force-enable (reject) throws 403.
    const cold = await adapter.prepare(makePreparation(1, [
        { alias: "fast-host", definition: serviceEntries[0].definition, origin: "host" },
        { alias: "legacy-fast", definition: { rule: fastCanonical, target: "session://ops", prompt: "Fast." }, origin: "workspace" },
    ]));
    cold.publish();
    await cold.commit();
    assert.equal(cold.outcomes.get("fast-host")?.state, "active");
    assert.equal(cold.outcomes.get("legacy-fast")?.state, "unavailable");
    assert.deepEqual(adapter.scheduler.armed(1), ["fast-host"]);

    const clientEnableProblem = await catchProblem(() =>
        adapter.prepare(makePreparation(1, [
            { alias: "fast-host", definition: serviceEntries[0].definition, origin: "host" },
            { alias: "legacy-fast", definition: { rule: fastCanonical, target: "session://ops", prompt: "Fast." }, origin: "workspace" },
        ], { previous: cold.snapshot, failure: "reject", force: "legacy-fast" })),
    );
    assert.equal(clientEnableProblem.status, 403);
    assert.equal(clientEnableProblem.type, "https://problems.plurnk.xyz/schedule/functionality/interval-forbidden");
});

test("{§schedule-residency} PLURNK_SCHEDULE_MAX_PER_WORKSPACE and PLURNK_SCHEDULE_MAX_TOTAL bound open timed non-host schedules without leaking global ceilings on MAX_TOTAL", async (t) => {
    const hostHourly = { rule: "0 * * * *", target: "session://ops", prompt: "Host hourly." };
    const mod = Module.init({
        env: {
            ...BASE_ENV,
            PLURNK_SCHEDULE_MAX_PER_WORKSPACE: "2",
            PLURNK_SCHEDULE_MAX_TOTAL: "3",
            PLURNK_SCHEDULE_host_hourly: JSON.stringify(hostHourly),
        },
        clock: () => NOW,
        timers: NOOP_TIMERS,
        report: () => {},
    });
    const workspaceDefs = new Map<number, Map<string, { definition: ScheduleDefinition; origin: "host" | "workspace"; state: "active" | "disabled" }>>();
    const actions = new Map<string, (workspaceId: number, params: Readonly<Record<string, unknown>>) => Promise<unknown>>();
    const handle: FunctionalityFamilyHandle = {
        refresh: async () => {},
        invoke: async (_verb, _params, identity) => {
            const wsId = identity.workspaceId ?? 1;
            const entries = workspaceDefs.get(wsId) ?? new Map();
            return {
                status: 200,
                body: {
                    family: "schedule",
                    definitions: [...entries.entries()].map(([alias, item]) => ({
                        alias,
                        origin: item.origin,
                        state: item.state,
                        definition: item.definition,
                    })),
                    offset: 0,
                    total: entries.size,
                },
            };
        },
    };
    mod.setup({
        registerFunctionalityAdapter: () => handle,
        readWorkspaceEnvironment: async () => (ambient = {}) => ambient,
        readSessionEnvironment: async () => (ambient = {}) => ambient,
        registerModuleAction: (reg) => {
            actions.set(reg.name, async (workspaceId, params) =>
                reg.handler(params, { scope: "workspace", workspaceId }));
        },
    });
    mod.functionality.scheduler.start({
        listSessions: async () => [{ id: 1, name: "ops" }],
        runLoop: async () => ({ status: 200, loopId: 1 }),
    });
    t.after(() => mod.stop());

    const adapter = mod.functionality;
    const serviceEntries = await adapter.available();
    const hostDef = serviceEntries[0].definition;

    // Workspace 1: arm host-hourly (exempt), manual-job (untimed, exempt), once-job (untimed, exempt), and 2 timed workspace schedules (zzz, mmm -> 2/2 workspace, 2/3 total).
    const zzz = (await adapter.admit({ alias: "zzz", rule: "0 * * * *", target: "session://ops", prompt: "Z." }, { workspaceId: 1 })).definition;
    const mmm = (await adapter.admit({ alias: "mmm", rule: "DTSTART;TZID=UTC:20260916T120000\nRRULE:FREQ=HOURLY", target: "session://ops", prompt: "M." }, { workspaceId: 1 })).definition;
    const manualDef = (await adapter.admit({ alias: "manual-job", rule: "manual", target: "session://ops", prompt: "Manual." }, { workspaceId: 1 })).definition;
    const onceDef = (await adapter.admit({ alias: "once-job", rule: "once", target: "session://ops", prompt: "Once." }, { workspaceId: 1 })).definition;

    const ws1Prep = await adapter.prepare(makePreparation(1, [
        { alias: "host-hourly", definition: hostDef, origin: "host" },
        { alias: "manual-job", definition: manualDef, origin: "workspace" },
        { alias: "mmm", definition: mmm, origin: "workspace" },
        { alias: "once-job", definition: onceDef, origin: "workspace" },
        { alias: "zzz", definition: zzz, origin: "workspace" },
    ]));
    ws1Prep.publish();
    await ws1Prep.commit();
    workspaceDefs.set(1, new Map([
        ["host-hourly", { definition: hostDef, origin: "host", state: "active" }],
        ["manual-job", { definition: manualDef, origin: "workspace", state: "active" }],
        ["mmm", { definition: mmm, origin: "workspace", state: "active" }],
        ["once-job", { definition: onceDef, origin: "workspace", state: "active" }],
        ["zzz", { definition: zzz, origin: "workspace", state: "active" }],
    ]));

    assert.deepEqual(adapter.scheduler.activeTimedCounts(1), { workspace: 2, total: 2 });

    // Workspace 1 is at 2/2: untimed additions still succeed, in-place replace of 'zzz' still succeeds,
    // while adding a 3rd timed schedule or replacing 'manual-job' with a timed rule refuses 409 (scope: workspace).
    const extraManual = await adapter.admit({ alias: "extra-manual", rule: "manual", target: "session://ops", prompt: "Ok." }, { workspaceId: 1 });
    assert.equal(extraManual.alias, "extra-manual");
    const replacedZzz = await adapter.admit({ alias: "zzz", rule: "0 */2 * * *", target: "session://ops", prompt: "Z2." }, { workspaceId: 1 });
    assert.equal(replacedZzz.alias, "zzz");

    const wsCapProblem = await catchProblem(() =>
        adapter.admit({ alias: "third", rule: "0 * * * *", target: "session://ops", prompt: "3rd." }, { workspaceId: 1 }),
    );
    assert.equal(wsCapProblem.status, 409);
    assert.equal(wsCapProblem.type, "https://problems.plurnk.xyz/schedule/functionality/schedule-limit-exceeded");
    assert.equal(wsCapProblem.scope, "workspace");
    assert.equal(wsCapProblem.limit, 2);
    assert.equal(wsCapProblem.retryable, false);

    const replaceManualProblem = await catchProblem(() =>
        adapter.admit({ alias: "manual-job", rule: "0 * * * *", target: "session://ops", prompt: "Now timed." }, { workspaceId: 1 }),
    );
    assert.equal(replaceManualProblem.status, 409);
    assert.equal(replaceManualProblem.scope, "workspace");

    // Client force-enabling an alphabetically earlier 'aaa' at 2/2 rejects 'aaa' without evicting 'mmm' or 'zzz'.
    const aaaEnableProblem = await catchProblem(() =>
        adapter.prepare(makePreparation(1, [
            { alias: "aaa", definition: zzz, origin: "workspace" },
            { alias: "host-hourly", definition: hostDef, origin: "host" },
            { alias: "mmm", definition: mmm, origin: "workspace" },
            { alias: "zzz", definition: zzz, origin: "workspace" },
        ], { previous: ws1Prep.snapshot, failure: "reject", force: "aaa" })),
    );
    assert.equal(aaaEnableProblem.status, 409);
    assert.equal(aaaEnableProblem.alias, "aaa");

    // Workspace 2: add 1 timed schedule ('w2-one') -> reaches global MAX_TOTAL = 3 (2 in ws1 + 1 in ws2).
    const w2One = (await adapter.admit({ alias: "w2-one", rule: "0 * * * *", target: "session://ops", prompt: "W2-1." }, { workspaceId: 2 })).definition;
    const ws2Prep = await adapter.prepare(makePreparation(2, [
        { alias: "w2-one", definition: w2One, origin: "workspace" },
    ]));
    ws2Prep.publish();
    await ws2Prep.commit();
    assert.deepEqual(adapter.scheduler.activeTimedCounts(2), { workspace: 1, total: 3 });

    // Adding a 2nd timed schedule in Workspace 2 is within MAX_PER_WORKSPACE (2) but exceeds MAX_TOTAL (3):
    // refuses with 409 schedule-limit-exceeded (scope: service) WITHOUT leaking raw global ceiling '3' in detail or extensions!
    const totalCapProblem = await catchProblem(() =>
        adapter.admit({ alias: "w2-two", rule: "0 * * * *", target: "session://ops", prompt: "W2-2." }, { workspaceId: 2 }),
    );
    assert.equal(totalCapProblem.status, 409);
    assert.equal(totalCapProblem.type, "https://problems.plurnk.xyz/schedule/functionality/schedule-limit-exceeded");
    assert.equal(totalCapProblem.scope, "service");
    assert.equal(totalCapProblem.limit, undefined, "global ceiling number is never exposed");
    assert.doesNotMatch(totalCapProblem.detail, /\b3\b/u, "detail must not disclose MAX_TOTAL or cross-workspace count");
    assert.equal(totalCapProblem.retryable, false);

    // Marking 'mmm' done in Workspace 1 frees 1 slot (workspace: 1/2, total: 2/3) so Workspace 2 can arm 'w2-two',
    // and reopening 'mmm' via workspace.schedule.status({ status: "open" }) when total is back at 3/3 refuses with 409!
    await actions.get("workspace.schedule.status")!(1, { alias: "mmm", status: "done" });
    assert.deepEqual(adapter.scheduler.activeTimedCounts(1), { workspace: 1, total: 2 });

    const w2Two = (await adapter.admit({ alias: "w2-two", rule: "0 * * * *", target: "session://ops", prompt: "W2-2." }, { workspaceId: 2 })).definition;
    const ws2Prep2 = await adapter.prepare(makePreparation(2, [
        { alias: "w2-one", definition: w2One, origin: "workspace" },
        { alias: "w2-two", definition: w2Two, origin: "workspace" },
    ], { previous: ws2Prep.snapshot }));
    ws2Prep2.publish();
    await ws2Prep2.commit();
    assert.deepEqual(adapter.scheduler.activeTimedCounts(2), { workspace: 2, total: 3 });

    const reopenProblem = await catchProblem(() =>
        actions.get("workspace.schedule.status")!(1, { alias: "mmm", status: "open" }),
    );
    assert.equal(reopenProblem.status, 409);
    assert.equal(reopenProblem.type, "https://problems.plurnk.xyz/schedule/functionality/schedule-limit-exceeded");
    assert.equal(reopenProblem.scope, "service");
    assert.equal(reopenProblem.limit, undefined);

    // Archiving Workspace 2 evicts its active schedules, freeing global capacity so 'mmm' can reopen cleanly!
    await adapter.scheduler.sync(2, new Map(), { preserveLedger: true });
    const reopened = await actions.get("workspace.schedule.status")!(1, { alias: "mmm", status: "open" }) as { status: string };
    assert.equal(reopened.status, "open");
});

test("{§schedule-residency} malformed confinement knobs fail closed on policy() and return 503 configuration-invalid on mutations", async () => {
    const broken = makeFamily({ PLURNK_SCHEDULE_MIN_INTERVAL_SEC: "not-a-number" });
    assert.equal(broken.policy(), undefined);
    const problem = await catchProblem(() =>
        broken.admit({ alias: "daily", rule: "0 9 * * *", target: "session://ops", prompt: "Hi." }, { workspaceId: 1 }),
    );
    assert.equal(problem.status, 503);
    assert.equal(problem.type, "https://problems.plurnk.xyz/schedule/functionality/configuration-invalid");
    assert.equal(problem.key, "PLURNK_SCHEDULE_MIN_INTERVAL_SEC");
    assert.equal(problem.retryable, false);
});
