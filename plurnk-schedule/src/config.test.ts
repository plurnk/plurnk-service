import assert from "node:assert/strict";
import test from "node:test";
import {
    maxSchedulesPerWorkspace,
    maxSchedulesTotal,
    minIntervalSeconds,
    previewOccurrences,
    schedulePolicy,
    serviceDefinitions,
    validateConfiguration,
} from "./config.ts";

const HEARTBEAT = '{"rule":"FREQ=HOURLY","target":"session://bot","prompt":"Check in."}';
const FLOOR = {
    TZ: "UTC",
    PLURNK_SCHEDULE_ENABLED: "1",
    PLURNK_SCHEDULE_PREVIEW_OCCURRENCES: "3",
    PLURNK_SCHEDULE_MIN_INTERVAL_SEC: "0",
    PLURNK_SCHEDULE_MAX_PER_WORKSPACE: "0",
    PLURNK_SCHEDULE_MAX_TOTAL: "0",
};

test("{§operator-config-precedence} schedule validation normalizes rules at the supplied instant without arming them", () => {
    const env = { ...FLOOR, PLURNK_SCHEDULE_heartbeat: HEARTBEAT };
    const checked = validateConfiguration(env, Date.UTC(2026, 0, 1));
    assert.equal(checked.get("heartbeat")?.definition.rule, "DTSTART;TZID=UTC:20260101T000001\nRRULE:FREQ=HOURLY");
    assert.equal(checked.get("heartbeat")?.enabled, true);
    assert.deepEqual(checked.get("heartbeat")?.provenance, { kind: "environment", source: "PLURNK_SCHEDULE_heartbeat" });
    for (const [key, value] of Object.entries({
        TZ: "Not/A_Zone",
        PLURNK_SCHEDULE_PREVIEW_OCCURRENCES: "0",
        PLURNK_SCHEDULE_MIN_INTERVAL_SEC: "-1",
        PLURNK_SCHEDULE_MAX_PER_WORKSPACE: "-1",
        PLURNK_SCHEDULE_MAX_TOTAL: "abc",
        PLURNK_SCHEDULE_future_ENABLED: "bad",
        PLURNK_SCHEDULE_heartbeat: '{"rule":"FREQ=NEVER","target":"session://bot","prompt":"hello"}',
    })) {
        assert.throws(() => validateConfiguration({ ...env, [key]: value, PLURNK_SCHEDULE_heartbeat_ENABLED: "0" }, 0), (error: Error) => error.message.includes(key));
    }
});

test("{§schedule-residency} complete declarations sort by canonical alias and default enabled", () => {
    const definitions = serviceDefinitions({
        PLURNK_SCHEDULE_heart_beat: HEARTBEAT,
        PLURNK_SCHEDULE_nightly: '{"rule":"FREQ=DAILY;BYHOUR=2;BYMINUTE=0;BYSECOND=0","target":"session://janitor","prompt":"Tidy."}',
        PLURNK_SCHEDULE_ENABLED: "1",
        PLURNK_SCHEDULE_nightly_ENABLED: "0",
        UNRELATED: "1",
    });
    assert.deepEqual([...definitions.keys()], ["heart-beat", "nightly"]);
    assert.deepEqual(definitions.get("heart-beat"), { definition: { rule: "FREQ=HOURLY", target: "session://bot", prompt: "Check in." }, enabled: true, provenance: { kind: "environment", source: "PLURNK_SCHEDULE_heart_beat" } });
    assert.equal(definitions.get("nightly")?.enabled, false, "disabling retains the complete definition");
    assert.deepEqual([...serviceDefinitions({ PLURNK_SCHEDULE_ENABLED: "1" })], []);
    assert.throws(() => serviceDefinitions({}), /PLURNK_SCHEDULE_ENABLED is missing from the assembled environment floor\./u);
});

test("{§schedule-residency} per-alias enablement overrides the family default without hiding definitions", () => {
    const env = { PLURNK_SCHEDULE_heartbeat: HEARTBEAT, PLURNK_SCHEDULE_ENABLED: "0" };
    assert.equal(serviceDefinitions(env).get("heartbeat")?.enabled, false);
    assert.equal(serviceDefinitions(env).get("heartbeat")?.posture, undefined);
    assert.equal(serviceDefinitions({ ...env, PLURNK_SCHEDULE_heartbeat_ENABLED: "1" }).get("heartbeat")?.enabled, true);
    assert.deepEqual(
        {
            enabled: serviceDefinitions({ ...env, PLURNK_SCHEDULE_heartbeat_ENABLED: "opt-in" }).get("heartbeat")?.enabled,
            posture: serviceDefinitions({ ...env, PLURNK_SCHEDULE_heartbeat_ENABLED: "opt-in" }).get("heartbeat")?.posture,
        },
        { enabled: false, posture: "opt-in" },
    );
    for (const value of ["", " \t"]) {
        assert.throws(() => serviceDefinitions({ ...env, PLURNK_SCHEDULE_heartbeat: value }), /PLURNK_SCHEDULE_heartbeat must contain a definition/u);
    }
    assert.deepEqual(serviceDefinitions({ ...env, PLURNK_SCHEDULE_missing_ENABLED: "0" }), serviceDefinitions(env), "controls for future definitions do not manufacture schedules");
    assert.throws(() => serviceDefinitions({ ...env, PLURNK_SCHEDULE_missing_ENABLED: "true" }), /PLURNK_SCHEDULE_missing_ENABLED must be one of 0, 1, opt-in/u);
});

test("{§schedule-residency} malformed service configuration fails at once, naming the variable", () => {
    const env = { PLURNK_SCHEDULE_ENABLED: "1" };
    for (const key of ["PLURNK_SCHEDULE_HEARTBEAT", "PLURNK_SCHEDULE_HeartBeat", "PLURNK_SCHEDULE_heart-beat"]) {
        assert.throws(() => serviceDefinitions({ ...env, [key]: HEARTBEAT }), new RegExp(`${key} .*lowercase`, "u"));
    }
    assert.throws(() => serviceDefinitions({ ...env, PLURNK_SCHEDULE_heartbeat: "not json" }), /PLURNK_SCHEDULE_heartbeat is not JSON/u);
    assert.throws(() => serviceDefinitions({ ...env, PLURNK_SCHEDULE_heartbeat: '{"rule":"FREQ=HOURLY","prompt":"orphan"}' }), /PLURNK_SCHEDULE_heartbeat must be a schedule definition/u);
    assert.throws(() => serviceDefinitions({ ...env, PLURNK_SCHEDULE_heartbeat: '{"rule":"FREQ=HOURLY","target":"agent://bot","prompt":"x"}' }), /must be a schedule definition/u);
    assert.throws(() => serviceDefinitions({ PLURNK_SCHEDULE_ENABLED: '["heartbeat"]' }), /PLURNK_SCHEDULE_ENABLED must be one of 0, 1, opt-in/u);
    assert.throws(() => serviceDefinitions({ ...env, PLURNK_SCHEDULE_heartbeat: HEARTBEAT, PLURNK_SCHEDULE_heartbeat_ENABLED: "true" }), /PLURNK_SCHEDULE_heartbeat_ENABLED must be one of 0, 1, opt-in/u);
    assert.throws(() => serviceDefinitions({ ...env, PLURNK_SCHEDULE_heartbeat: '{"rule":"FREQ=HOURLY","unknown":1}', PLURNK_SCHEDULE_heartbeat_ENABLED: "0" }), /PLURNK_SCHEDULE_heartbeat must be a schedule definition/u);
    assert.equal(serviceDefinitions({ ...env, PLURNK_SCHEDULE_chore: '{"rule":"FREQ=DAILY","title":"Check"}' }).get("chore")?.definition.title, "Check");
});

test("{§schedule-rule} preview count and {§schedule-residency} confinement controls use the assembled environment and shared integer validation", () => {
    assert.equal(previewOccurrences({ PLURNK_SCHEDULE_PREVIEW_OCCURRENCES: "3" }), 3);
    assert.throws(() => previewOccurrences({}), /PLURNK_SCHEDULE_PREVIEW_OCCURRENCES is missing from the assembled environment floor/u);
    for (const value of ["", "0", "2.5", "9007199254740992"]) {
        assert.throws(() => previewOccurrences({ PLURNK_SCHEDULE_PREVIEW_OCCURRENCES: value }), /PLURNK_SCHEDULE_PREVIEW_OCCURRENCES must be a safe integer of at least 1/u);
    }

    assert.deepEqual(schedulePolicy(FLOOR), { minIntervalSeconds: 0, maxPerWorkspace: 0, maxTotal: 0 });
    assert.deepEqual(schedulePolicy({
        ...FLOOR,
        PLURNK_SCHEDULE_MIN_INTERVAL_SEC: "300",
        PLURNK_SCHEDULE_MAX_PER_WORKSPACE: "5",
        PLURNK_SCHEDULE_MAX_TOTAL: "25",
    }), { minIntervalSeconds: 300, maxPerWorkspace: 5, maxTotal: 25 });
    assert.deepEqual([...serviceDefinitions(FLOOR)], [], "confinement controls are never treated as schedule definitions");
    assert.throws(() => minIntervalSeconds({}), /PLURNK_SCHEDULE_MIN_INTERVAL_SEC is missing/u);
    assert.throws(() => maxSchedulesPerWorkspace({}), /PLURNK_SCHEDULE_MAX_PER_WORKSPACE is missing/u);
    assert.throws(() => maxSchedulesTotal({}), /PLURNK_SCHEDULE_MAX_TOTAL is missing/u);
    for (const value of ["", "-1", "1.5", "NaN"]) {
        assert.throws(() => minIntervalSeconds({ PLURNK_SCHEDULE_MIN_INTERVAL_SEC: value }), /must be a safe integer of at least 0/u);
        assert.throws(() => maxSchedulesPerWorkspace({ PLURNK_SCHEDULE_MAX_PER_WORKSPACE: value }), /must be a safe integer of at least 0/u);
        assert.throws(() => maxSchedulesTotal({ PLURNK_SCHEDULE_MAX_TOTAL: value }), /must be a safe integer of at least 0/u);
    }
});
