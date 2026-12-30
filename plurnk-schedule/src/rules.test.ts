import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
    assertZone,
    defaultCatchup,
    describeRule,
    endOfCalendarDayMs,
    formatCalendarDate,
    isAllDayOccurrenceActive,
    isOneShotRule,
    latestOnOrBefore,
    minimumRecurrenceSpacingMs,
    nextOccurrence,
    normalizeRule,
    occurrenceKey,
    occursOnDate,
    parseRule,
    previousBefore,
    ScheduleRuleError,
    upcoming,
    zoned,
} from "./rules.ts";
import { isoString } from "./temporal.ts";

// 2026-09-16 12:30:15.250 UTC — 08:30:15.250 in New York.
const NOW = Date.UTC(2026, 8, 16, 12, 30, 15, 250);

const codeOf = (run: () => unknown): string => {
    try {
        run();
    } catch (error) {
        assert.ok(error instanceof ScheduleRuleError, `expected a ScheduleRuleError, got ${String(error)}`);
        return error.code;
    }
    assert.fail("expected a ScheduleRuleError");
};

test("{§schedule-rule} bare parts become a canonical DTSTART and RRULE, starting at the next whole second in the effective zone", () => {
    const parsed = normalizeRule("FREQ=HOURLY;COUNT=3", "America/New_York", NOW);
    assert.equal(parsed.text, "DTSTART;TZID=America/New_York:20260916T083016\nRRULE:FREQ=HOURLY;COUNT=3");
    assert.equal(parsed.zone, "America/New_York");
    assert.equal(parsed.allDay, false);
    assert.deepEqual(upcoming(parsed, NOW, 5).map(isoString), [
        "2026-09-16T08:30:16-04:00[America/New_York]",
        "2026-09-16T09:30:16-04:00[America/New_York]",
        "2026-09-16T10:30:16-04:00[America/New_York]",
    ]);
    assert.equal(parseRule(parsed.text).text, parsed.text, "the canonical text round-trips");
    assert.equal(parseRule(parsed.text).allDay, false);
    assert.equal(normalizeRule("RRULE:FREQ=HOURLY;COUNT=3", "America/New_York", NOW).text, parsed.text, "the RRULE: prefix is the same rule");
    assert.equal(describeRule(parsed), "every hour for 3 times");
});

test("{§schedule-rule} 5-field cron expressions normalize to canonical RRULE with BYSECOND=0", () => {
    const daily = normalizeRule("0 9 * * *", "America/New_York", NOW);
    assert.equal(daily.text, "DTSTART;TZID=America/New_York:20260916T083016\nRRULE:FREQ=DAILY;BYHOUR=9;BYMINUTE=0;BYSECOND=0");
    assert.equal(daily.allDay, false);
    assert.deepEqual(upcoming(daily, NOW, 2).map(isoString), [
        "2026-09-16T09:00:00-04:00[America/New_York]",
        "2026-09-17T09:00:00-04:00[America/New_York]",
    ]);
    assert.equal(
        normalizeRule("* * * * *", "UTC", NOW).text,
        "DTSTART;TZID=UTC:20260916T123016\nRRULE:FREQ=MINUTELY;BYSECOND=0",
    );
    assert.equal(
        normalizeRule("*/15 * * * *", "UTC", NOW).text,
        "DTSTART;TZID=UTC:20260916T123016\nRRULE:FREQ=HOURLY;BYMINUTE=0,15,30,45;BYSECOND=0",
    );
    assert.equal(
        normalizeRule("0 9 * * 1-5", "UTC", NOW).text,
        "DTSTART;TZID=UTC:20260916T123016\nRRULE:FREQ=WEEKLY;BYHOUR=9;BYMINUTE=0;BYSECOND=0;BYDAY=MO,TU,WE,TH,FR",
    );
    assert.equal(
        normalizeRule("0 9 1 * *", "UTC", NOW).text,
        "DTSTART;TZID=UTC:20260916T123016\nRRULE:FREQ=MONTHLY;BYHOUR=9;BYMINUTE=0;BYSECOND=0;BYMONTHDAY=1",
    );
    assert.equal(
        normalizeRule("0 9 1 JAN *", "UTC", NOW).text,
        "DTSTART;TZID=UTC:20260916T123016\nRRULE:FREQ=YEARLY;BYHOUR=9;BYMINUTE=0;BYSECOND=0;BYMONTH=1;BYMONTHDAY=1",
    );
    assert.equal(
        normalizeRule("DTSTART:20261101T080000Z\n0 9 * * *", "UTC", NOW).text,
        "DTSTART;TZID=UTC:20261101T080000\nRRULE:FREQ=DAILY;BYHOUR=9;BYMINUTE=0;BYSECOND=0",
    );
    assert.equal(codeOf(() => normalizeRule("60 9 * * *", "UTC", NOW)), "rule-invalid");
    assert.equal(codeOf(() => normalizeRule("0 24 * * *", "UTC", NOW)), "rule-invalid");
    assert.equal(codeOf(() => normalizeRule("0 9 32 * *", "UTC", NOW)), "rule-invalid");
    assert.equal(codeOf(() => normalizeRule("0 9 * 13 *", "UTC", NOW)), "rule-invalid");
    assert.equal(codeOf(() => normalizeRule("0 9 * * 8", "UTC", NOW)), "rule-invalid");
    assert.equal(codeOf(() => normalizeRule("0 9 30 FEB *", "UTC", NOW)), "rule-invalid");
});

test("{§schedule-rule} Vixie @ cron shorthand macros normalize identically to their canonical 5-field cron forms (#1867)", () => {
    const macroMatrix: ReadonlyArray<readonly [string, string, boolean]> = [
        ["@hourly", "0 * * * *", false],
        ["@HOURLY", "0 * * * *", false],
        ["@daily", "0 0 * * *", true],
        ["@midnight", "0 0 * * *", true],
        ["@weekly", "0 0 * * 0", true],
        ["@monthly", "0 0 1 * *", true],
        ["@yearly", "0 0 1 1 *", true],
        ["@annually", "0 0 1 1 *", true],
    ];
    for (const [macro, equivalentCron, expectedCatchup] of macroMatrix) {
        const parsedMacro = normalizeRule(macro, "America/New_York", NOW);
        const parsedCron = normalizeRule(equivalentCron, "America/New_York", NOW);
        assert.equal(parsedMacro.text, parsedCron.text, `${macro} matches ${equivalentCron}`);
        assert.equal(defaultCatchup(parsedMacro), expectedCatchup, `defaultCatchup(${macro})`);
        assert.deepEqual(
            upcoming(parsedMacro, NOW, 4).map(isoString),
            upcoming(parsedCron, NOW, 4).map(isoString),
            `upcoming(${macro})`,
        );
    }
    assert.equal(
        normalizeRule("DTSTART:20261101T080000Z\n@weekly", "UTC", NOW).text,
        normalizeRule("DTSTART:20261101T080000Z\n0 0 * * 0", "UTC", NOW).text,
    );
    assert.equal(codeOf(() => normalizeRule("@reboot", "UTC", NOW)), "rule-invalid");
    assert.equal(codeOf(() => normalizeRule("@unknown", "UTC", NOW)), "rule-invalid");
});

test("{§schedule-rule} POSIX 5-field cron evaluates DOM ∪ DOW union when both fields are restricted while explicit RFC 5545 RRULE retains BYMONTHDAY ∩ BYDAY intersection (#1867)", () => {
    // Anchor at 2026-05-01T00:00:00Z (Friday). May 2026 Fridays: 1, 8, 15, 22, 29.
    // Note 2026-05-15 is BOTH the 15th AND Friday (must deduplicate and fire once);
    // 2026-06-15 is Monday (fires via DOM); 2026-06-05 is Friday (fires via DOW).
    const mayAnchor = Date.UTC(2026, 4, 1, 0, 0, 0);

    // 1. Restricted DOM × restricted DOW (`0 9 15 * 5` = 15th OR Friday at 09:00)
    const cronUnion = normalizeRule("0 9 15 * 5", "UTC", mayAnchor);
    assert.equal(cronUnion.text, "DTSTART;TZID=UTC:20260501T000001\n0 9 15 * 5");
    assert.equal(parseRule(cronUnion.text).text, cronUnion.text, "canonical cron-union round-trips through parseRule");
    assert.equal(normalizeRule("0 9 15 * FRI", "UTC", mayAnchor).text, cronUnion.text, "weekday names canonicalize identically");
    assert.equal(isOneShotRule(cronUnion), false);
    assert.equal(defaultCatchup(cronUnion), true);
    assert.match(describeRule(cronUnion), /\bor\b/u);

    const unionOccs = upcoming(cronUnion, mayAnchor, 8).map(isoString);
    assert.deepEqual(unionOccs, [
        "2026-05-01T09:00:00+00:00[UTC]", // Fri May 1 (DOW)
        "2026-05-08T09:00:00+00:00[UTC]", // Fri May 8 (DOW)
        "2026-05-15T09:00:00+00:00[UTC]", // Fri May 15 (DOM ∩ DOW overlap — emitted once!)
        "2026-05-22T09:00:00+00:00[UTC]", // Fri May 22 (DOW)
        "2026-05-29T09:00:00+00:00[UTC]", // Fri May 29 (DOW)
        "2026-06-05T09:00:00+00:00[UTC]", // Fri Jun 5 (DOW)
        "2026-06-12T09:00:00+00:00[UTC]", // Fri Jun 12 (DOW)
        "2026-06-15T09:00:00+00:00[UTC]", // Mon Jun 15 (DOM!)
    ]);

    // Backward queries (latestOnOrBefore, previousBefore) and occursOnDate across DOM-only, DOW-only, and overlap dates
    const jun15Ms = Date.UTC(2026, 5, 15, 9, 0, 0);
    const jun12Ms = Date.UTC(2026, 5, 12, 9, 0, 0);
    assert.equal(latestOnOrBefore(cronUnion, jun15Ms)?.epochMilliseconds, jun15Ms);
    assert.equal(latestOnOrBefore(cronUnion, jun15Ms - 1)?.epochMilliseconds, jun12Ms);
    assert.equal(previousBefore(cronUnion, jun15Ms)?.epochMilliseconds, jun12Ms);
    assert.equal(occursOnDate(cronUnion, "2026-06-15"), true);
    assert.equal(occursOnDate(cronUnion, "2026-06-12"), true);
    assert.equal(occursOnDate(cronUnion, "2026-06-14"), false);

    // 2. Contrast with explicit RFC 5545 RRULE: BYMONTHDAY=15;BYDAY=FR retains strict AND-intersection (only Friday the 15th!)
    const rfcIntersection = normalizeRule(
        "DTSTART:20260501T000001Z\nRRULE:FREQ=MONTHLY;BYMONTHDAY=15;BYDAY=FR;BYHOUR=9;BYMINUTE=0;BYSECOND=0",
        "UTC",
        mayAnchor,
    );
    assert.deepEqual(upcoming(rfcIntersection, mayAnchor, 2).map(isoString), [
        "2026-05-15T09:00:00+00:00[UTC]", // Fri May 15, 2026
        "2027-01-15T09:00:00+00:00[UTC]", // Fri Jan 15, 2027
    ]);

    // 3. Matrix across ranges, lists, steps, month filters, EXDATE, sub-daily catchup, and full-domain collapse
    const rangeStepUnion = normalizeRule("*/30 9-10 1-3/2 MAY MON,WED", "UTC", mayAnchor);
    assert.equal(defaultCatchup(rangeStepUnion), true);
    assert.deepEqual(upcoming(rangeStepUnion, mayAnchor, 6).map(isoString), [
        "2026-05-01T09:00:00+00:00[UTC]", // Fri May 1 (DOM 1)
        "2026-05-01T09:30:00+00:00[UTC]",
        "2026-05-01T10:00:00+00:00[UTC]",
        "2026-05-01T10:30:00+00:00[UTC]",
        "2026-05-03T09:00:00+00:00[UTC]", // Sun May 3 (DOM 3)
        "2026-05-03T09:30:00+00:00[UTC]",
    ]);
    assert.equal(occursOnDate(rangeStepUnion, "2026-05-04"), true, "Mon May 4 matches via DOW");
    assert.equal(occursOnDate(rangeStepUnion, "2026-06-01"), false, "June excluded by MAY month filter");

    const subDailyUnion = normalizeRule("0 * 15 * 7", "UTC", mayAnchor);
    assert.equal(subDailyUnion.text, "DTSTART;TZID=UTC:20260501T000001\n0 * 15 * 0", "7 canonicalizes to 0 (Sunday)");
    assert.equal(defaultCatchup(subDailyUnion), false);

    // Full-domain restricted field (`1-31` ∪ `5` = every day; `15` ∪ `0-6` = every day)
    assert.equal(
        normalizeRule("0 9 1-31 * 5", "UTC", mayAnchor).text,
        "DTSTART;TZID=UTC:20260501T000001\nRRULE:FREQ=DAILY;BYHOUR=9;BYMINUTE=0;BYSECOND=0",
    );
    assert.equal(
        normalizeRule("0 9 15 * 0-6", "UTC", mayAnchor).text,
        "DTSTART;TZID=UTC:20260501T000001\nRRULE:FREQ=DAILY;BYHOUR=9;BYMINUTE=0;BYSECOND=0",
    );

    // Impossible DOM branch (`30 FEB`) in union collapses cleanly to satisfiable DOW branch (`Fridays in Feb`)
    const febUnion = normalizeRule("0 9 30 FEB 5", "UTC", Date.UTC(2026, 1, 1, 0, 0, 0));
    assert.deepEqual(upcoming(febUnion, Date.UTC(2026, 1, 1, 0, 0, 0), 2).map(isoString), [
        "2026-02-06T09:00:00+00:00[UTC]",
        "2026-02-13T09:00:00+00:00[UTC]",
    ]);

    // EXDATE applies across both branches of a cron union
    const unionWithExdate = normalizeRule(
        "DTSTART:20260501T000001Z\n0 9 15 * 5\nEXDATE:20260508T090000Z,20260515T090000Z",
        "UTC",
        mayAnchor,
    );
    assert.deepEqual(upcoming(unionWithExdate, mayAnchor, 3).map(isoString), [
        "2026-05-01T09:00:00+00:00[UTC]",
        "2026-05-22T09:00:00+00:00[UTC]",
        "2026-05-29T09:00:00+00:00[UTC]",
    ]);
    assert.equal(codeOf(() => normalizeRule("DTSTART;VALUE=DATE:20260501\n0 9 15 * 5", "UTC", mayAnchor)), "rule-invalid");
});

test("{§schedule-rule} a floating DTSTART is read in the effective zone; a zoned or UTC one keeps its own", () => {
    assert.equal(
        normalizeRule("DTSTART:20261101T090000\nRRULE:FREQ=DAILY;COUNT=2", "Europe/Paris", NOW).text,
        "DTSTART;TZID=Europe/Paris:20261101T090000\nRRULE:FREQ=DAILY;COUNT=2",
    );
    assert.equal(
        normalizeRule("DTSTART:20261101T090000Z\nRRULE:FREQ=DAILY;COUNT=2", "Europe/Paris", NOW).text,
        "DTSTART;TZID=UTC:20261101T090000\nRRULE:FREQ=DAILY;COUNT=2",
    );
    const tokyo = normalizeRule("DTSTART;TZID=Asia/Tokyo:20261101T090000\nRRULE:FREQ=DAILY;COUNT=2", "Europe/Paris", NOW);
    assert.equal(tokyo.text, "DTSTART;TZID=Asia/Tokyo:20261101T090000\nRRULE:FREQ=DAILY;COUNT=2");
    assert.equal(tokyo.zone, "Asia/Tokyo");
    assert.equal(codeOf(() => normalizeRule("FREQ=DAILY;COUNT=1", "Mars/Olympus", NOW)), "zone-unknown");
    assert.equal(codeOf(() => normalizeRule("DTSTART;TZID=Mars/Olympus:20261101T090000\nRRULE:FREQ=DAILY;COUNT=1", "UTC", NOW)), "zone-unknown");
    assert.throws(() => { assertZone("Nowhere/Land"); }, (error: unknown) => error instanceof ScheduleRuleError && error.code === "zone-unknown");
    assertZone("UTC");
});

test("{§schedule-rule} what the library would drop silently is refused by name", () => {
    assert.equal(codeOf(() => normalizeRule("FREQ=DAILY;BOGUS=1;COUNT=1", "UTC", NOW)), "rule-invalid");
    assert.equal(codeOf(() => normalizeRule("RRULE:FREQ=DAILY;COUNT=1\nRRULE:FREQ=WEEKLY", "UTC", NOW)), "rule-invalid");
    assert.equal(codeOf(() => normalizeRule("DTSTART:20261101T090000Z\nDTSTART:20261102T090000Z\nRRULE:FREQ=DAILY;COUNT=1", "UTC", NOW)), "rule-invalid");
    assert.equal(codeOf(() => normalizeRule("every day at nine", "UTC", NOW)), "rule-invalid");
    assert.equal(codeOf(() => normalizeRule("COUNT=3", "UTC", NOW)), "rule-invalid");
    assert.equal(codeOf(() => normalizeRule("", "UTC", NOW)), "rule-invalid");
    assert.equal(codeOf(() => parseRule("not a rule")), "rule-invalid");
    assert.equal(codeOf(() => parseRule("FREQ=DAILY;COUNT=1")), "rule-invalid");
    assert.match(
        (() => { try { normalizeRule("FREQ=DAILY;BOGUS=1", "UTC", NOW); } catch (error) { return (error as Error).message; } return ""; })(),
        /RRULE has no part named BOGUS/u,
    );
});

test("{§schedule-rule} UNTIL and EXDATE lines constrain upcoming occurrences", () => {
    const until = normalizeRule("FREQ=HOURLY;UNTIL=20260916T150000Z", "UTC", NOW);
    assert.deepEqual(upcoming(until, NOW, 10).map(isoString), [
        "2026-09-16T12:30:16+00:00[UTC]",
        "2026-09-16T13:30:16+00:00[UTC]",
        "2026-09-16T14:30:16+00:00[UTC]",
    ]);
    const excluded = normalizeRule("DTSTART:20261101T090000Z\nRRULE:FREQ=DAILY;COUNT=3\nEXDATE:20261102T090000Z", "UTC", NOW);
    assert.equal(excluded.text, "DTSTART;TZID=UTC:20261101T090000\nRRULE:FREQ=DAILY;COUNT=3\nEXDATE:20261102T090000Z");
    assert.deepEqual(upcoming(excluded, NOW, 10).map(isoString), ["2026-11-01T09:00:00+00:00[UTC]", "2026-11-03T09:00:00+00:00[UTC]"]);
});

test("{§schedule-rule} {§schedule-delivery} the next occurrence is strictly after the instant asked, and null once exhausted", () => {
    const parsed = normalizeRule("FREQ=HOURLY;COUNT=2", "UTC", NOW);
    const first = nextOccurrence(parsed, NOW);
    assert.equal(first === null ? null : isoString(first), "2026-09-16T12:30:16+00:00[UTC]");
    const second = nextOccurrence(parsed, first!.epochMilliseconds);
    assert.equal(second === null ? null : isoString(second), "2026-09-16T13:30:16+00:00[UTC]");
    assert.equal(nextOccurrence(parsed, second!.epochMilliseconds), null);
    assert.deepEqual(upcoming(parsed, second!.epochMilliseconds, 3), []);
});

test("{§schedule-rule} ergonomic one-shot durations and ISO-8601 timestamps normalize to COUNT=1 with default catchup", () => {
    const plus15m = normalizeRule("+15m", "UTC", NOW);
    assert.equal(plus15m.text, "DTSTART;TZID=UTC:20260916T124515\nRRULE:FREQ=SECONDLY;COUNT=1");
    assert.equal(plus15m.allDay, false);
    assert.equal(isOneShotRule(plus15m), true);
    assert.equal(defaultCatchup(plus15m), true);

    const isoDur = normalizeRule("PT2H", "America/New_York", NOW);
    assert.equal(isoDur.text, "DTSTART;TZID=America/New_York:20260916T103015\nRRULE:FREQ=SECONDLY;COUNT=1");

    const isoUtc = normalizeRule("2026-11-18T09:00:00Z", "America/New_York", NOW);
    assert.equal(isoUtc.text, "DTSTART;TZID=UTC:20261118T090000\nRRULE:FREQ=SECONDLY;COUNT=1");

    const isoLocal = normalizeRule("2026-11-18T09:00", "America/New_York", NOW);
    assert.equal(isoLocal.text, "DTSTART;TZID=America/New_York:20261118T090000\nRRULE:FREQ=SECONDLY;COUNT=1");

    const isoBracket = normalizeRule("2026-11-18T09:00:00+09:00[Asia/Tokyo]", "UTC", NOW);
    assert.equal(isoBracket.text, "DTSTART;TZID=Asia/Tokyo:20261118T090000\nRRULE:FREQ=SECONDLY;COUNT=1");

    assert.equal(defaultCatchup(null), false);
    assert.equal(defaultCatchup(normalizeRule("0 9 * * *", "UTC", NOW)), true);
    assert.equal(defaultCatchup(normalizeRule("*/5 * * * *", "UTC", NOW)), false);

    assert.equal(codeOf(() => normalizeRule("+0s", "UTC", NOW)), "rule-invalid");
    assert.equal(codeOf(() => normalizeRule("-PT5M", "UTC", NOW)), "rule-invalid");
    assert.equal(codeOf(() => normalizeRule("2026-11-18T09:00:00[Mars/Olympus]", "UTC", NOW)), "zone-unknown");
});

test("{§schedule-rule} RFC 5545 VALUE=DATE calendar rules normalize, round-trip zone and allDay, and expand with EXDATE and RDATE", () => {
    // Daily in UTC (un-zoned VALUE=DATE canonical text)
    const dailyUtc = normalizeRule("DTSTART;VALUE=DATE:20261221\nRRULE:FREQ=DAILY;COUNT=3", "UTC", NOW);
    assert.equal(dailyUtc.text, "DTSTART;VALUE=DATE:20261221\nRRULE:FREQ=DAILY;COUNT=3");
    assert.equal(dailyUtc.zone, "UTC");
    assert.equal(dailyUtc.allDay, true);
    assert.equal(defaultCatchup(dailyUtc), true);
    assert.deepEqual(upcoming(dailyUtc, NOW, 5).map(isoString), [
        "2026-12-21T00:00:00+00:00[UTC]",
        "2026-12-22T00:00:00+00:00[UTC]",
        "2026-12-23T00:00:00+00:00[UTC]",
    ]);
    const reparsedUtc = parseRule(dailyUtc.text);
    assert.equal(reparsedUtc.text, dailyUtc.text);
    assert.equal(reparsedUtc.zone, "UTC");
    assert.equal(reparsedUtc.allDay, true);

    // Floating VALUE=DATE in non-UTC workspace stamps TZID and round-trips through 1-arg parseRule
    const weeklyNy = normalizeRule("DTSTART;VALUE=DATE:20261221\nRRULE:FREQ=WEEKLY;BYDAY=MO,WE,FR;COUNT=3", "America/New_York", NOW);
    assert.equal(weeklyNy.text, "DTSTART;TZID=America/New_York;VALUE=DATE:20261221\nRRULE:FREQ=WEEKLY;COUNT=3;BYDAY=MO,WE,FR");
    assert.equal(weeklyNy.zone, "America/New_York");
    assert.equal(weeklyNy.allDay, true);
    assert.deepEqual(upcoming(weeklyNy, NOW, 5).map(isoString), [
        "2026-12-21T00:00:00-05:00[America/New_York]",
        "2026-12-23T00:00:00-05:00[America/New_York]",
        "2026-12-25T00:00:00-05:00[America/New_York]",
    ]);
    const reparsedNy = parseRule(weeklyNy.text);
    assert.equal(reparsedNy.text, weeklyNy.text);
    assert.equal(reparsedNy.zone, "America/New_York");
    assert.equal(reparsedNy.allDay, true);

    // Both parameter orders (`VALUE=DATE;TZID=...` and `TZID=...;VALUE=DATE`) preserve explicit zone
    const monthlyTokyoA = normalizeRule(
        "DTSTART;VALUE=DATE;TZID=Asia/Tokyo:20261201\nRRULE:FREQ=MONTHLY;BYMONTHDAY=1;COUNT=2",
        "America/New_York",
        NOW,
    );
    const monthlyTokyoB = normalizeRule(
        "DTSTART;TZID=Asia/Tokyo;VALUE=DATE:20261201\nRRULE:FREQ=MONTHLY;BYMONTHDAY=1;COUNT=2",
        "America/New_York",
        NOW,
    );
    assert.equal(monthlyTokyoA.text, "DTSTART;TZID=Asia/Tokyo;VALUE=DATE:20261201\nRRULE:FREQ=MONTHLY;COUNT=2;BYMONTHDAY=1");
    assert.equal(monthlyTokyoB.text, monthlyTokyoA.text);
    assert.equal(monthlyTokyoA.zone, "Asia/Tokyo");
    assert.equal(monthlyTokyoA.allDay, true);
    assert.deepEqual(upcoming(monthlyTokyoA, NOW, 5).map(isoString), [
        "2026-12-01T00:00:00+09:00[Asia/Tokyo]",
        "2027-01-01T00:00:00+09:00[Asia/Tokyo]",
    ]);

    // Un-zoned parseRule with explicit defaultZone second parameter
    const withDefaultZone = parseRule("DTSTART;VALUE=DATE:20261221\nRRULE:FREQ=DAILY;COUNT=2", "America/New_York");
    assert.equal(withDefaultZone.zone, "America/New_York");
    assert.equal(withDefaultZone.allDay, true);
    assert.equal(withDefaultZone.text, "DTSTART;TZID=America/New_York;VALUE=DATE:20261221\nRRULE:FREQ=DAILY;COUNT=2");

    // Date-only EXDATE;VALUE=DATE and RDATE;VALUE=DATE (comma-separated) + UNTIL=YYYYMMDD
    const withDateLists = normalizeRule(
        [
            "DTSTART;VALUE=DATE:20261221",
            "RRULE:FREQ=DAILY;UNTIL=20261224",
            "EXDATE;VALUE=DATE:20261222,20261223",
            "RDATE;VALUE=DATE:20261227,20261228",
        ].join("\n"),
        "America/New_York",
        NOW,
    );
    assert.equal(withDateLists.allDay, true);
    assert.equal(withDateLists.zone, "America/New_York");
    assert.deepEqual(upcoming(withDateLists, NOW, 10).map(isoString), [
        "2026-12-21T00:00:00-05:00[America/New_York]",
        "2026-12-24T00:00:00-05:00[America/New_York]",
        "2026-12-27T00:00:00-05:00[America/New_York]",
        "2026-12-28T00:00:00-05:00[America/New_York]",
    ]);
    assert.equal(parseRule(withDateLists.text).text, withDateLists.text);
});

test("{§schedule-rule} single-day YYYY-MM-DD shorthand normalizes to a one-shot all-day rule", () => {
    const xmasUtc = normalizeRule("2026-12-25", "UTC", NOW);
    assert.equal(xmasUtc.text, "DTSTART;VALUE=DATE:20261225\nRRULE:FREQ=DAILY;COUNT=1");
    assert.equal(xmasUtc.zone, "UTC");
    assert.equal(xmasUtc.allDay, true);
    assert.equal(isOneShotRule(xmasUtc), true);
    assert.equal(defaultCatchup(xmasUtc), true);
    assert.equal(minimumRecurrenceSpacingMs(xmasUtc, NOW), null);
    assert.deepEqual(upcoming(xmasUtc, NOW, 5).map(isoString), ["2026-12-25T00:00:00+00:00[UTC]"]);

    const xmasNy = normalizeRule("2026-12-25", "America/New_York", NOW);
    assert.equal(xmasNy.text, "DTSTART;TZID=America/New_York;VALUE=DATE:20261225\nRRULE:FREQ=DAILY;COUNT=1");
    assert.equal(xmasNy.zone, "America/New_York");
    assert.equal(xmasNy.allDay, true);
    assert.equal(isOneShotRule(xmasNy), true);
    assert.deepEqual(upcoming(xmasNy, NOW, 5).map(isoString), ["2026-12-25T00:00:00-05:00[America/New_York]"]);
    assert.equal(parseRule(xmasNy.text).zone, "America/New_York");
    assert.equal(parseRule(xmasNy.text).allDay, true);

    const leapDay = normalizeRule("2028-02-29[Asia/Tokyo]", "UTC", NOW);
    assert.equal(leapDay.text, "DTSTART;TZID=Asia/Tokyo;VALUE=DATE:20280229\nRRULE:FREQ=DAILY;COUNT=1");
    assert.equal(leapDay.zone, "Asia/Tokyo");
    assert.equal(leapDay.allDay, true);
    assert.equal(describeRule(xmasUtc), "once on 2026-12-25");
    assert.equal(describeRule(xmasNy), "once on 2026-12-25");

    // Bare RFC 5545 §3.6.1 DTSTART single-occurrence rules (without RRULE) across VALUE=DATE and DATE-TIME (#700)
    const bareDateUtc = normalizeRule("DTSTART;VALUE=DATE:20261225", "UTC", NOW);
    assert.equal(bareDateUtc.text, "DTSTART;VALUE=DATE:20261225");
    assert.equal(bareDateUtc.zone, "UTC");
    assert.equal(bareDateUtc.allDay, true);
    assert.equal(isOneShotRule(bareDateUtc), true);
    assert.equal(defaultCatchup(bareDateUtc), true);
    assert.equal(describeRule(bareDateUtc), "once on 2026-12-25");
    assert.deepEqual(upcoming(bareDateUtc, NOW, 5).map(isoString), ["2026-12-25T00:00:00+00:00[UTC]"]);
    assert.equal(parseRule(bareDateUtc.text).text, bareDateUtc.text);

    const bareDateNy = normalizeRule("DTSTART;VALUE=DATE:20261225", "America/New_York", NOW);
    assert.equal(bareDateNy.text, "DTSTART;TZID=America/New_York;VALUE=DATE:20261225");
    assert.equal(bareDateNy.zone, "America/New_York");
    assert.equal(bareDateNy.allDay, true);
    assert.equal(isOneShotRule(bareDateNy), true);
    assert.equal(describeRule(bareDateNy), "once on 2026-12-25");
    assert.equal(parseRule(bareDateNy.text).text, bareDateNy.text);
    assert.equal(parseRule("DTSTART;VALUE=DATE:20261225", "America/New_York").text, bareDateNy.text);

    const bareTimedNy = normalizeRule("DTSTART:20261225T093000", "America/New_York", NOW);
    assert.equal(bareTimedNy.text, "DTSTART;TZID=America/New_York:20261225T093000");
    assert.equal(bareTimedNy.zone, "America/New_York");
    assert.equal(bareTimedNy.allDay, false);
    assert.equal(isOneShotRule(bareTimedNy), true);
    assert.equal(describeRule(bareTimedNy), "once on 2026-12-25 at 09:30:00");
    assert.deepEqual(upcoming(bareTimedNy, NOW, 5).map(isoString), ["2026-12-25T09:30:00-05:00[America/New_York]"]);
    assert.equal(parseRule(bareTimedNy.text).text, bareTimedNy.text);

    const bareTimedUtc = parseRule("DTSTART:20261225T093000Z");
    assert.equal(bareTimedUtc.text, "DTSTART;TZID=UTC:20261225T093000");
    assert.equal(bareTimedUtc.zone, "UTC");
    assert.equal(isOneShotRule(bareTimedUtc), true);
    assert.equal(describeRule(bareTimedUtc), "once on 2026-12-25 at 09:30:00");
});

test("{§schedule-rule} invalid calendar dates and sub-daily VALUE=DATE recurrences fail with ScheduleRuleError", () => {
    // Impossible calendar dates (`overflow: "reject"`)
    assert.equal(codeOf(() => normalizeRule("2026-02-29", "UTC", NOW)), "rule-invalid");
    assert.equal(codeOf(() => normalizeRule("2026-13-01", "UTC", NOW)), "rule-invalid");
    assert.equal(codeOf(() => normalizeRule("2026-02-29T09:00:00Z", "UTC", NOW)), "rule-invalid");
    assert.equal(codeOf(() => normalizeRule("DTSTART;VALUE=DATE:20260229\nRRULE:FREQ=DAILY;COUNT=1", "UTC", NOW)), "rule-invalid");
    assert.equal(codeOf(() => normalizeRule("DTSTART;VALUE=DATE:20260230\nRRULE:FREQ=DAILY;COUNT=1", "UTC", NOW)), "rule-invalid");
    assert.equal(codeOf(() => normalizeRule("DTSTART;VALUE=DATE:20261301\nRRULE:FREQ=DAILY;COUNT=1", "UTC", NOW)), "rule-invalid");
    assert.equal(codeOf(() => normalizeRule("DTSTART;VALUE=DATE:20261221\nRRULE:FREQ=DAILY;COUNT=2\nEXDATE;VALUE=DATE:20260229", "UTC", NOW)), "rule-invalid");
    assert.equal(codeOf(() => normalizeRule("DTSTART;VALUE=DATE:20261221\nRRULE:FREQ=DAILY;COUNT=2\nRDATE;VALUE=DATE:20261225,20260230", "UTC", NOW)), "rule-invalid");

    // Malformed VALUE=DATE values and parameters
    assert.equal(codeOf(() => normalizeRule("DTSTART;VALUE=DATE:20261221T000000\nRRULE:FREQ=DAILY;COUNT=1", "UTC", NOW)), "rule-invalid");
    assert.equal(codeOf(() => normalizeRule("DTSTART;VALUE=DATE:20261221Z\nRRULE:FREQ=DAILY;COUNT=1", "UTC", NOW)), "rule-invalid");
    assert.equal(codeOf(() => normalizeRule("DTSTART;VALUE=BOGUS:20261221\nRRULE:FREQ=DAILY;COUNT=1", "UTC", NOW)), "rule-invalid");
    assert.equal(codeOf(() => normalizeRule("DTSTART;VALUE=DATE:20261221\nRRULE:FREQ=DAILY;COUNT=2\nEXDATE;VALUE=DATE:20261222T000000", "UTC", NOW)), "rule-invalid");
    assert.equal(codeOf(() => normalizeRule("DTSTART;VALUE=DATE:20261221\nRRULE:FREQ=DAILY;UNTIL=20261225T000000Z", "UTC", NOW)), "rule-invalid");

    // Unknown zones on VALUE=DATE lines
    assert.equal(codeOf(() => normalizeRule("2026-12-25[Mars/Olympus]", "UTC", NOW)), "zone-unknown");
    assert.equal(codeOf(() => normalizeRule("DTSTART;TZID=Mars/Olympus;VALUE=DATE:20261221\nRRULE:FREQ=DAILY;COUNT=1", "UTC", NOW)), "zone-unknown");
    assert.equal(codeOf(() => normalizeRule("DTSTART;VALUE=DATE;TZID=Mars/Olympus:20261221\nRRULE:FREQ=DAILY;COUNT=1", "UTC", NOW)), "zone-unknown");
    assert.equal(codeOf(() => normalizeRule("DTSTART;VALUE=DATE:20261221\nRRULE:FREQ=DAILY;COUNT=2\nEXDATE;TZID=Mars/Olympus;VALUE=DATE:20261222", "UTC", NOW)), "zone-unknown");
    assert.equal(codeOf(() => parseRule("DTSTART;VALUE=DATE:20261221\nRRULE:FREQ=DAILY;COUNT=1", "Mars/Olympus")), "zone-unknown");

    // Forbidden sub-daily frequencies or BYHOUR/BYMINUTE/BYSECOND with VALUE=DATE (RFC 5545 §3.3.10)
    for (const badPart of [
        "FREQ=SECONDLY;COUNT=2",
        "FREQ=MINUTELY;COUNT=2",
        "FREQ=HOURLY;COUNT=2",
        "FREQ=DAILY;BYHOUR=9;COUNT=2",
        "FREQ=DAILY;BYMINUTE=30;COUNT=2",
        "FREQ=DAILY;BYSECOND=0;COUNT=2",
    ]) {
        assert.equal(codeOf(() => normalizeRule(`DTSTART;VALUE=DATE:20261221\nRRULE:${badPart}`, "UTC", NOW)), "rule-invalid", badPart);
        assert.equal(codeOf(() => parseRule(`DTSTART;VALUE=DATE:20261221\nRRULE:${badPart}`)), "rule-invalid", `parseRule ${badPart}`);
    }
    assert.equal(codeOf(() => normalizeRule("DTSTART;VALUE=DATE:20261221\n0 9 * * *", "UTC", NOW)), "rule-invalid");
});

test("{§schedule-rule} America/New_York DST spring-forward and fall-back transitions preserve allDay midnight vs timed wall-clock rules", () => {
    const beforeSpring = Date.UTC(2026, 2, 6, 12, 0, 0);
    const springAllDay = normalizeRule("DTSTART;VALUE=DATE:20260307\nRRULE:FREQ=DAILY;COUNT=4", "America/New_York", beforeSpring);
    assert.deepEqual(upcoming(springAllDay, beforeSpring, 4).map(isoString), [
        "2026-03-07T00:00:00-05:00[America/New_York]",
        "2026-03-08T00:00:00-05:00[America/New_York]",
        "2026-03-09T00:00:00-04:00[America/New_York]",
        "2026-03-10T00:00:00-04:00[America/New_York]",
    ]);
    assert.equal(minimumRecurrenceSpacingMs(springAllDay, beforeSpring), 23 * 3600 * 1000);

    // Nonexistent 02:30 local wall time on spring-forward Sunday 2026-03-08 is omitted per RFC 5545
    const springGapTimed = normalizeRule("DTSTART:20260307T023000\nRRULE:FREQ=DAILY;COUNT=3", "America/New_York", beforeSpring);
    assert.equal(springGapTimed.allDay, false);
    assert.deepEqual(upcoming(springGapTimed, beforeSpring, 4).map(isoString), [
        "2026-03-07T02:30:00-05:00[America/New_York]",
        "2026-03-09T02:30:00-04:00[America/New_York]",
        "2026-03-10T02:30:00-04:00[America/New_York]",
    ]);

    const beforeFall = Date.UTC(2026, 9, 30, 12, 0, 0);
    const fallAllDay = normalizeRule("DTSTART;VALUE=DATE:20261031\nRRULE:FREQ=DAILY;COUNT=4", "America/New_York", beforeFall);
    const fallAllDayOccs = upcoming(fallAllDay, beforeFall, 4);
    assert.deepEqual(fallAllDayOccs.map(isoString), [
        "2026-10-31T00:00:00-04:00[America/New_York]",
        "2026-11-01T00:00:00-04:00[America/New_York]",
        "2026-11-02T00:00:00-05:00[America/New_York]",
        "2026-11-03T00:00:00-05:00[America/New_York]",
    ]);
    assert.equal(fallAllDayOccs[2].epochMilliseconds - fallAllDayOccs[1].epochMilliseconds, 25 * 3600 * 1000);

    // Repeated 01:30 local wall time on fall-back Sunday 2026-11-01 selects the first (-04:00) fold once
    const fallFoldTimed = normalizeRule("DTSTART:20261031T013000\nRRULE:FREQ=DAILY;COUNT=3", "America/New_York", beforeFall);
    assert.deepEqual(upcoming(fallFoldTimed, beforeFall, 4).map(isoString), [
        "2026-10-31T01:30:00-04:00[America/New_York]",
        "2026-11-01T01:30:00-04:00[America/New_York]",
        "2026-11-02T01:30:00-05:00[America/New_York]",
    ]);
});

test("{§schedule-rule} midnight-DST zones (America/Havana, America/Asuncion) never skip spring-forward calendar dates on VALUE=DATE rules", () => {
    // Cuba springs forward at 00:00 -> 01:00 on Sunday 2026-03-08.
    const beforeHavanaSpring = Date.UTC(2026, 2, 5, 12, 0, 0);
    const havanaDaily = normalizeRule(
        "DTSTART;VALUE=DATE:20260306\nRRULE:FREQ=DAILY;COUNT=4",
        "America/Havana",
        beforeHavanaSpring,
    );
    assert.equal(havanaDaily.allDay, true);
    assert.equal(havanaDaily.zone, "America/Havana");
    const havanaOccs = upcoming(havanaDaily, beforeHavanaSpring, 5);
    assert.deepEqual(havanaOccs.map((m) => occurrenceKey(havanaDaily, m)), [
        "2026-03-06",
        "2026-03-07",
        "2026-03-08",
        "2026-03-09",
    ]);
    assert.deepEqual(havanaOccs.map(isoString), [
        "2026-03-06T00:00:00-05:00[America/Havana]",
        "2026-03-07T00:00:00-05:00[America/Havana]",
        "2026-03-08T01:00:00-04:00[America/Havana]",
        "2026-03-09T00:00:00-04:00[America/Havana]",
    ]);
    for (const day of ["2026-03-06", "2026-03-07", "2026-03-08", "2026-03-09"]) {
        assert.equal(occursOnDate(havanaDaily, day), true, `Havana occursOnDate ${day}`);
    }
    // Check active day interval [startOfDay(2026-03-08), startOfDay(2026-03-09)) in America/Havana
    const mar08Start = havanaOccs[2].epochMilliseconds;
    const mar09Start = havanaOccs[3].epochMilliseconds;
    assert.equal(endOfCalendarDayMs("2026-03-07", "America/Havana"), mar08Start);
    assert.equal(endOfCalendarDayMs("2026-03-08", "America/Havana"), mar09Start);
    assert.equal(isAllDayOccurrenceActive(havanaDaily, "2026-03-08", mar08Start - 1), false);
    assert.equal(isAllDayOccurrenceActive(havanaDaily, "2026-03-08", mar08Start), true);
    assert.equal(isAllDayOccurrenceActive(havanaDaily, "2026-03-08", mar09Start - 1), true);
    assert.equal(isAllDayOccurrenceActive(havanaDaily, "2026-03-08", mar09Start), false);
    assert.equal(occurrenceKey(havanaDaily, latestOnOrBefore(havanaDaily, mar08Start + 60_000)!), "2026-03-08");
    assert.equal(occurrenceKey(havanaDaily, previousBefore(havanaDaily, mar09Start)!), "2026-03-08");

    // America/Asuncion VALUE=DATE consecutive calendar expansion across October dates
    const beforeAsuncion = Date.UTC(2024, 9, 4, 12, 0, 0);
    const asuncionDaily = normalizeRule(
        "DTSTART;VALUE=DATE:20241005\nRRULE:FREQ=DAILY;COUNT=4",
        "America/Asuncion",
        beforeAsuncion,
    );
    assert.deepEqual(
        upcoming(asuncionDaily, beforeAsuncion, 5).map((m) => occurrenceKey(asuncionDaily, m)),
        ["2024-10-05", "2024-10-06", "2024-10-07", "2024-10-08"],
    );
});

test("{§schedule-rule} formatCalendarDate, occursOnDate, latestOnOrBefore, previousBefore, and occurrenceKey cover allDay and timed rules", () => {
    const allDayRule = normalizeRule(
        "DTSTART;VALUE=DATE:20261221\nRRULE:FREQ=DAILY;COUNT=3\nEXDATE;VALUE=DATE:20261222\nRDATE;VALUE=DATE:20261225",
        "America/New_York",
        NOW,
    );
    const allDayOccs = upcoming(allDayRule, NOW, 5);
    assert.equal(allDayOccs.length, 3);
    const [d21, d23, d25] = allDayOccs;

    // formatCalendarDate across ZonedDateTime, ISO date, basic 8-digit date, and ISO/RFC 9557 timestamps
    assert.equal(formatCalendarDate(d21), "2026-12-21");
    assert.equal(formatCalendarDate(d21, "UTC"), "2026-12-21");
    assert.equal(formatCalendarDate("20261225"), "2026-12-25");
    assert.equal(formatCalendarDate("2026-12-25"), "2026-12-25");
    assert.equal(formatCalendarDate("2026-12-22T02:00:00Z"), "2026-12-22");
    assert.equal(formatCalendarDate("2026-12-22T02:00:00Z", "America/New_York"), "2026-12-21");
    assert.equal(formatCalendarDate("2026-12-21T23:00:00-05:00"), "2026-12-21");
    assert.equal(formatCalendarDate("2026-12-21T23:00:00-05:00", "UTC"), "2026-12-22");
    assert.equal(formatCalendarDate("2026-12-21T23:00:00-05:00[America/New_York]", "Asia/Tokyo"), "2026-12-22");
    assert.equal(codeOf(() => formatCalendarDate("2026-02-29")), "rule-invalid");
    assert.equal(codeOf(() => formatCalendarDate("not-a-date")), "rule-invalid");
    assert.equal(codeOf(() => formatCalendarDate("2026-12-21", "Mars/Olympus")), "zone-unknown");
    assert.equal(codeOf(() => formatCalendarDate("2026-12-21T09:00:00[Mars/Olympus]")), "zone-unknown");

    // occursOnDate on allDay rule (including EXDATE hole and RDATE addition)
    assert.equal(occursOnDate(allDayRule, "2026-12-20"), false);
    assert.equal(occursOnDate(allDayRule, "2026-12-21"), true);
    assert.equal(occursOnDate(allDayRule, "20261221"), true);
    assert.equal(occursOnDate(allDayRule, "2026-12-22"), false);
    assert.equal(occursOnDate(allDayRule, "2026-12-23"), true);
    assert.equal(occursOnDate(allDayRule, "2026-12-24"), false);
    assert.equal(occursOnDate(allDayRule, "2026-12-25"), true);
    assert.equal(codeOf(() => occursOnDate(allDayRule, "2026-02-29")), "rule-invalid");
    assert.equal(codeOf(() => occursOnDate(allDayRule, "2026-12-21T00:00:00")), "rule-invalid");
    assert.equal(codeOf(() => occursOnDate(allDayRule, "2026-12-21", "Mars/Olympus")), "zone-unknown");

    // Cross-timezone occursOnDate on a timed rule (`2026-12-22T02:00:00Z` is `2026-12-21T21:00:00-05:00` in NY)
    const timedUtc = normalizeRule("DTSTART:20261222T020000Z\nRRULE:FREQ=DAILY;COUNT=2", "UTC", NOW);
    const timedOccs = upcoming(timedUtc, NOW, 2);
    assert.equal(occursOnDate(timedUtc, "2026-12-22"), true);
    assert.equal(occursOnDate(timedUtc, "2026-12-21"), false);
    assert.equal(occursOnDate(timedUtc, "2026-12-21", "America/New_York"), true);
    assert.equal(occursOnDate(timedUtc, "2026-12-22", "America/New_York"), true);
    assert.equal(occursOnDate(timedUtc, "2026-12-23", "America/New_York"), false);

    // latestOnOrBefore (`<= atMs`) and previousBefore (`< beforeMs`) on allDay rule
    const t21 = d21.epochMilliseconds;
    const t23 = d23.epochMilliseconds;
    const t25 = d25.epochMilliseconds;
    assert.equal(latestOnOrBefore(allDayRule, t21 - 1), null);
    assert.equal(latestOnOrBefore(allDayRule, t21)?.epochMilliseconds, t21, "exact midnight boundary returns that occurrence");
    assert.equal(latestOnOrBefore(allDayRule, t21 + 500)?.epochMilliseconds, t21);
    assert.equal(latestOnOrBefore(allDayRule, t23 - 1)?.epochMilliseconds, t21);
    assert.equal(latestOnOrBefore(allDayRule, t23)?.epochMilliseconds, t23);
    assert.equal(latestOnOrBefore(allDayRule, t25 + 86_400_000)?.epochMilliseconds, t25);

    assert.equal(previousBefore(allDayRule, t21), null, "strictly before first occurrence is null");
    assert.equal(previousBefore(allDayRule, t21 + 1)?.epochMilliseconds, t21);
    assert.equal(previousBefore(allDayRule, t23)?.epochMilliseconds, t21, "strictly before exact second occurrence returns first");
    assert.equal(previousBefore(allDayRule, t25)?.epochMilliseconds, t23);
    assert.equal(previousBefore(allDayRule, t25 + 1)?.epochMilliseconds, t25);

    // latestOnOrBefore and previousBefore on timed rule
    const u0 = timedOccs[0].epochMilliseconds;
    const u1 = timedOccs[1].epochMilliseconds;
    assert.equal(latestOnOrBefore(timedUtc, u0 - 1), null);
    assert.equal(latestOnOrBefore(timedUtc, u0)?.epochMilliseconds, u0);
    assert.equal(latestOnOrBefore(timedUtc, u0 + 12_345)?.epochMilliseconds, u0);
    assert.equal(previousBefore(timedUtc, u0), null);
    assert.equal(previousBefore(timedUtc, u1)?.epochMilliseconds, u0);

    // occurrenceKey for allDay (`YYYY-MM-DD` in `parsed.zone`) vs timed (`isoString` in `parsed.zone`)
    assert.equal(occurrenceKey(allDayRule, d21), "2026-12-21");
    assert.equal(occurrenceKey(allDayRule, zoned(t21, "UTC")), "2026-12-21", "normalizes foreign-zone ZonedDateTime into parsed.zone");
    assert.equal(occurrenceKey(timedUtc, timedOccs[0]), "2026-12-22T02:00:00+00:00[UTC]");
    assert.equal(occurrenceKey(timedUtc, zoned(u0, "America/New_York")), "2026-12-22T02:00:00+00:00[UTC]");
});

test("{§schedule-rule} @plurnk/plurnk-schedule/rules resolves as a daemon-free subpath export mirrored by the root entry", async () => {
    const subpath = await import("@plurnk/plurnk-schedule/rules");
    const rootEntry = await import("@plurnk/plurnk-schedule");
    for (const key of [
        "ScheduleRuleError",
        "assertZone",
        "defaultCatchup",
        "describeRule",
        "endOfCalendarDayMs",
        "formatCalendarDate",
        "isAllDayOccurrenceActive",
        "isOneShotRule",
        "latestOnOrBefore",
        "minimumRecurrenceSpacingMs",
        "nextOccurrence",
        "normalizeRule",
        "occurrenceKey",
        "occursOnDate",
        "parseRule",
        "previousBefore",
        "upcoming",
    ] as const) {
        assert.equal(typeof subpath[key], "function", `subpath exports ${key}`);
        assert.equal(rootEntry[key], subpath[key], `root re-exports ${key}`);
    }

    for (const sourceFile of ["./rules.ts", "./temporal.ts"]) {
        const source = await readFile(new URL(sourceFile, import.meta.url), "utf8");
        assert.doesNotMatch(source, /@plurnk\/plurnk-(?:contracts|modules|schemes|meta)/u, `${sourceFile} stays daemon-free`);
    }
});
