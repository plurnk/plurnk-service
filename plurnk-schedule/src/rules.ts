// {§schedule-rule} — a rule is RFC 5545 text, a 5-field cron expression, or a one-shot duration /
// ISO-8601 timestamp or calendar date: an optional DTSTART line (wall-clock `THHMMSS` or calendar-date
// `VALUE=DATE:YYYYMMDD`) and one RRULE or 5-field cron line (bare `FREQ=…` parts are the RRULE line),
// with EXDATE/RDATE lines admitted. The recurrence library owns the grammar and the expansion; this
// module normalizes shorthands and 5-field cron to RRULE and refuses what the library is lenient about —
// unknown RRULE parts, extra lines, sub-daily `VALUE=DATE` combinations, and a DTSTART the effective
// zone must stamp ({§schedule-rule}).
import { RRuleTemporal, type TemporalPlainDate, type TemporalZonedDateTime } from "rrule-temporal";
import { toText } from "rrule-temporal/totext";
import {
    formatIcalDate,
    formatIcalLocal,
    formatIsoDate,
    isoString,
    parseDurationTarget,
    parseInstantTarget,
    parsePlainDate,
    zoned,
} from "./temporal.ts";

export { isoString, zoned, type TemporalZonedDateTime };

const RRULE_PARTS = new Set([
    "FREQ", "UNTIL", "COUNT", "INTERVAL", "BYSECOND", "BYMINUTE", "BYHOUR", "BYDAY",
    "BYMONTHDAY", "BYYEARDAY", "BYWEEKNO", "BYMONTH", "BYSETPOS", "WKST",
]);
const SUB_DAILY_FREQS = new Set(["SECONDLY", "MINUTELY", "HOURLY"]);
const DTSTART_LINE = /^DTSTART((?:;[^:]*)?):(.*)$/u;
const DATE_LIST_LINE = /^(EXDATE|RDATE)((?:;[^:]*)?):(.*)$/u;
const RRULE = /^(?:RRULE:)?([A-Z]+=[^;=]+(?:;[A-Z]+=[^;=]+)*)$/u;
const ISO_DATE_SHORTHAND = /^(\d{4}-\d{2}-\d{2})(?:\[([^\]]+)\])?$/u;
const ICAL_DATE_DIGITS = /^\d{8}$/u;
const ICAL_DATETIME_VALUE = /^(\d{8})T(\d{6})(Z?)$/u;
const FIXED_OFFSET_ONLY = /^(\d{4}-\d{2}-\d{2})[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?[+-]\d{2}:?\d{2}$/u;

const MONTH_NAMES: Readonly<Record<string, number>> = {
    JAN: 1, FEB: 2, MAR: 3, APR: 4, MAY: 5, JUN: 6,
    JUL: 7, AUG: 8, SEP: 9, OCT: 10, NOV: 11, DEC: 12,
};
const DOW_NAMES: Readonly<Record<string, number>> = {
    SUN: 0, MON: 1, TUE: 2, WED: 3, THU: 4, FRI: 5, SAT: 6,
    SU: 0, MO: 1, TU: 2, WE: 3, TH: 4, FR: 5, SA: 6,
};
const ICAL_DAYS = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"] as const;
const CRON_MACROS: Readonly<Record<string, string>> = {
    "@hourly": "0 * * * *",
    "@daily": "0 0 * * *",
    "@midnight": "0 0 * * *",
    "@weekly": "0 0 * * 0",
    "@monthly": "0 0 1 * *",
    "@yearly": "0 0 1 1 *",
    "@annually": "0 0 1 1 *",
};
const MAX_DAYS_BY_MONTH = [0, 31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const;

export type ScheduleRuleCode = "rule-invalid" | "zone-unknown";

export class ScheduleRuleError extends Error {
    readonly code: ScheduleRuleCode;

    constructor(code: ScheduleRuleCode, detail: string, cause?: unknown) {
        super(detail, cause === undefined ? undefined : { cause });
        this.name = "ScheduleRuleError";
        this.code = code;
    }
}

export interface ParsedRule {
    // The canonical text as stored: `DTSTART;TZID=<zone>:<local>` or `DTSTART[;TZID=<zone>];VALUE=DATE:<ymd>`, `RRULE:<parts>` (or canonical 5-field cron when DOM ∪ DOW union applies), any date lists.
    readonly text: string;
    readonly zone: string;
    readonly allDay: boolean;
    readonly rule: RRuleTemporal;
}

const UNION_RULES = new WeakMap<ParsedRule, readonly [RRuleTemporal, RRuleTemporal]>();

type DtstartSpec =
    | { readonly kind: "date"; readonly tzid: string | undefined; readonly date: string }
    | { readonly kind: "date-time"; readonly tzid: string | undefined; readonly local: string; readonly utc: boolean };

interface PropertyParameters {
    readonly tzid: string | undefined;
    readonly valueType: "DATE" | "DATE-TIME" | undefined;
}

type RecurrenceSpec =
    | { readonly kind: "rrule"; readonly rrule: string }
    | {
        readonly kind: "cron-union";
        readonly canonicalCron: string;
        readonly domRrule: string;
        readonly dowRrule: string;
    };

interface RuleLines {
    readonly dtstart: DtstartSpec | null;
    readonly recurrence: RecurrenceSpec | null;
    readonly dateLists: readonly string[];
}

const messageOf = (cause: unknown): string => cause instanceof Error ? cause.message : String(cause);

const invalid = (detail: string, cause?: unknown): ScheduleRuleError =>
    new ScheduleRuleError("rule-invalid", `The rule is not a readable RFC 5545 recurrence: ${detail}.`, cause);

export const assertZone = (zone: string): void => {
    try {
        zoned(0, zone);
    } catch (cause) {
        throw new ScheduleRuleError("zone-unknown", `'${zone}' is not a time zone the runtime knows; use an IANA name.`, cause);
    }
};

const assertValidCalendarDate = (raw: string): TemporalPlainDate => {
    try {
        return parsePlainDate(raw);
    } catch (cause) {
        throw invalid(messageOf(cause), cause);
    }
};

const parsePropertyParameters = (property: string, rawParams: string): PropertyParameters => {
    let tzid: string | undefined;
    let valueType: "DATE" | "DATE-TIME" | undefined;
    if (rawParams.length === 0) return { tzid, valueType };
    for (const token of rawParams.slice(1).split(";")) {
        const eq = token.indexOf("=");
        if (eq <= 0 || eq === token.length - 1) {
            throw invalid(`malformed ${property} parameter '${token}'`);
        }
        const key = token.slice(0, eq);
        const val = token.slice(eq + 1);
        if (key === "TZID") {
            if (tzid !== undefined) throw invalid(`${property} carries duplicate TZID parameters`);
            assertZone(val);
            tzid = val;
        } else if (key === "VALUE") {
            if (valueType !== undefined) throw invalid(`${property} carries duplicate VALUE parameters`);
            if (val !== "DATE" && val !== "DATE-TIME") {
                throw invalid(`${property} has unsupported VALUE '${val}'`);
            }
            valueType = val;
        } else {
            throw invalid(`${property} has unsupported parameter '${key}'`);
        }
    }
    return { tzid, valueType };
};

const parseDtstartLine = (paramsPart: string, body: string): DtstartSpec => {
    const { tzid, valueType } = parsePropertyParameters("DTSTART", paramsPart);
    if (valueType === "DATE") {
        if (!ICAL_DATE_DIGITS.test(body)) {
            throw invalid(`DTSTART;VALUE=DATE requires YYYYMMDD, got '${body}'`);
        }
        assertValidCalendarDate(body);
        return { kind: "date", tzid, date: body };
    }
    const dtMatch = ICAL_DATETIME_VALUE.exec(body);
    if (dtMatch === null) {
        throw invalid(`DTSTART requires YYYYMMDDTHHMMSS[Z], got '${body}'`);
    }
    const [, dateDigits, timeDigits, utcFlag] = dtMatch;
    if (tzid !== undefined && utcFlag === "Z") {
        throw invalid("DTSTART cannot combine TZID with UTC 'Z'");
    }
    assertValidCalendarDate(dateDigits);
    return {
        kind: "date-time",
        tzid,
        local: `${dateDigits}T${timeDigits}`,
        utc: utcFlag === "Z",
    };
};

const validateDateListLine = (line: string, property: string, paramsPart: string, body: string): string => {
    const { tzid, valueType } = parsePropertyParameters(property, paramsPart);
    if (body.length === 0) throw invalid(`${property} has no values`);
    for (const item of body.split(",")) {
        if (valueType === "DATE") {
            if (!ICAL_DATE_DIGITS.test(item)) {
                throw invalid(`${property};VALUE=DATE requires YYYYMMDD values, got '${item}'`);
            }
            assertValidCalendarDate(item);
            continue;
        }
        const dtMatch = ICAL_DATETIME_VALUE.exec(item);
        if (dtMatch !== null) {
            if (tzid !== undefined && dtMatch[3] === "Z") {
                throw invalid(`${property} cannot combine TZID with UTC 'Z'`);
            }
            assertValidCalendarDate(dtMatch[1]);
            continue;
        }
        if (valueType === undefined && ICAL_DATE_DIGITS.test(item)) {
            assertValidCalendarDate(item);
            continue;
        }
        throw invalid(`malformed ${property} value '${item}'`);
    }
    return line;
};

const parseCronAtom = (
    raw: string,
    min: number,
    max: number,
    names?: Readonly<Record<string, number>>,
): number => {
    const upper = raw.toUpperCase();
    if (names !== undefined && Object.hasOwn(names, upper)) return names[upper];
    if (!/^\d+$/u.test(raw)) throw invalid(`invalid cron field value '${raw}'`);
    const n = Number(raw);
    if (!Number.isSafeInteger(n) || n < min || n > max) {
        throw invalid(`cron field value '${raw}' is outside ${min}..${max}`);
    }
    return n;
};

const parseCronField = (
    field: string,
    min: number,
    max: number,
    names?: Readonly<Record<string, number>>,
    wrapSevenToZero = false,
): number[] | null => {
    if (field === "*") return null;
    const values = new Set<number>();
    for (const part of field.split(",")) {
        if (part.length === 0) throw invalid(`empty item in cron field '${field}'`);
        const slashParts = part.split("/");
        if (slashParts.length > 2) throw invalid(`malformed step in cron field '${field}'`);
        const rangePart = slashParts[0];
        const stepPart = slashParts.length === 2 ? slashParts[1] : undefined;
        let step = 1;
        if (stepPart !== undefined) {
            if (!/^[1-9]\d*$/u.test(stepPart)) throw invalid(`invalid step '${stepPart}' in cron field '${field}'`);
            step = Number(stepPart);
        }
        let start: number;
        let end: number;
        if (rangePart === "*") {
            start = min;
            end = wrapSevenToZero ? 6 : max;
        } else if (rangePart.includes("-")) {
            const bounds = rangePart.split("-");
            if (bounds.length !== 2 || bounds[0].length === 0 || bounds[1].length === 0) {
                throw invalid(`malformed range '${rangePart}' in cron field '${field}'`);
            }
            start = parseCronAtom(bounds[0], min, max, names);
            end = parseCronAtom(bounds[1], min, max, names);
            if (start > end) throw invalid(`cron range '${rangePart}' has start > end`);
        } else {
            const atom = parseCronAtom(rangePart, min, max, names);
            start = atom;
            end = stepPart !== undefined ? (wrapSevenToZero ? 6 : max) : atom;
        }
        for (let v = start; v <= end; v += step) {
            values.add(wrapSevenToZero && v === 7 ? 0 : v);
        }
    }
    const distinctMax = wrapSevenToZero ? 7 : max - min + 1;
    if (values.size === distinctMax) return null;
    return [...values].toSorted((a, b) => a - b);
};

const hasSatisfiableMonthDay = (
    months: readonly number[] | null,
    doms: readonly number[] | null,
): boolean =>
    months === null || doms === null || doms.some((d) => months.some((m) => d <= MAX_DAYS_BY_MONTH[m]));

const buildSingleCronRrule = (
    minutes: readonly number[] | null,
    hours: readonly number[] | null,
    doms: readonly number[] | null,
    months: readonly number[] | null,
    dows: readonly number[] | null,
): string => {
    const freq =
        minutes === null
            ? "MINUTELY"
            : hours === null
              ? "HOURLY"
              : doms === null && dows === null && months === null
                ? "DAILY"
                : dows !== null && doms === null && months === null
                  ? "WEEKLY"
                  : doms !== null && dows === null && months === null
                    ? "MONTHLY"
                    : months !== null && doms !== null && dows === null
                      ? "YEARLY"
                      : "DAILY";

    const parts: string[] = [`FREQ=${freq}`];
    if (months !== null) parts.push(`BYMONTH=${months.join(",")}`);
    if (doms !== null) parts.push(`BYMONTHDAY=${doms.join(",")}`);
    if (dows !== null) parts.push(`BYDAY=${dows.map((d) => ICAL_DAYS[d]).join(",")}`);
    if (hours !== null) parts.push(`BYHOUR=${hours.join(",")}`);
    if (minutes !== null) parts.push(`BYMINUTE=${minutes.join(",")}`);
    parts.push("BYSECOND=0");
    return parts.join(";");
};

const lowerCronLine = (line: string): RecurrenceSpec | null => {
    const expanded = CRON_MACROS[line.toLowerCase()] ?? line;
    const fields = expanded.split(/\s+/u);
    if (fields.length !== 5) return null;
    const minField = fields[0];
    const hourField = fields[1];
    const domField = fields[2];
    const monthField = fields[3];
    const dowField = fields[4];
    const minutes = parseCronField(minField, 0, 59);
    const hours = parseCronField(hourField, 0, 23);
    const doms = parseCronField(domField, 1, 31);
    const months = parseCronField(monthField, 1, 12, MONTH_NAMES);
    const dows = parseCronField(dowField, 0, 7, DOW_NAMES, true);

    // {§schedule-rule} — POSIX IEEE Std 1003.1 crontab(5): when both Day-of-Month (field 3) and
    // Day-of-Week (field 5) are restricted (neither is `*`), match when EITHER field matches (`DOM ∪ DOW`).
    if (domField !== "*" && dowField !== "*") {
        if (doms === null || dows === null) {
            return { kind: "rrule", rrule: buildSingleCronRrule(minutes, hours, null, months, null) };
        }
        if (!hasSatisfiableMonthDay(months, doms)) {
            return { kind: "rrule", rrule: buildSingleCronRrule(minutes, hours, null, months, dows) };
        }
        const canonicalCron = [
            minutes !== null ? minutes.join(",") : "*",
            hours !== null ? hours.join(",") : "*",
            doms.join(","),
            months !== null ? months.join(",") : "*",
            dows.join(","),
        ].join(" ");
        return {
            kind: "cron-union",
            canonicalCron,
            domRrule: buildSingleCronRrule(minutes, hours, doms, months, null),
            dowRrule: buildSingleCronRrule(minutes, hours, null, months, dows),
        };
    }

    if (!hasSatisfiableMonthDay(months, doms)) {
        throw invalid("cron month and day-of-month combination can never occur");
    }
    return { kind: "rrule", rrule: buildSingleCronRrule(minutes, hours, doms, months, dows) };
};

// The rule's lines, checked by name: the library drops unknown RRULE parts and extra RRULE lines
// silently, and the DTSTART form decides how the zone applies.
const readLines = (text: string): RuleLines => {
    let dtstart: DtstartSpec | null = null;
    let recurrence: RecurrenceSpec | null = null;
    const dateLists: string[] = [];
    for (const line of text.split(/\r?\n/u).map((raw) => raw.trim()).filter((raw) => raw.length > 0)) {
        const start = DTSTART_LINE.exec(line);
        if (start !== null) {
            if (dtstart !== null) throw invalid("it carries more than one DTSTART");
            dtstart = parseDtstartLine(start[1], start[2]);
            continue;
        }
        const dateList = DATE_LIST_LINE.exec(line);
        if (dateList !== null) {
            dateLists.push(validateDateListLine(line, dateList[1], dateList[2], dateList[3]));
            continue;
        }
        const match = RRULE.exec(line);
        if (match !== null) {
            if (recurrence !== null) throw invalid("it carries more than one RRULE");
            const unknown = match[1].split(";").map((part) => part.split("=")[0]).filter((name) => !RRULE_PARTS.has(name));
            if (unknown.length > 0) throw invalid(`RRULE has no part named ${unknown.join(", ")}`);
            recurrence = { kind: "rrule", rrule: match[1] };
            continue;
        }
        const cronRecurrence = lowerCronLine(line);
        if (cronRecurrence === null) {
            throw invalid(`the line '${line}' is neither DTSTART, RRULE, a 5-field cron expression, EXDATE nor RDATE`);
        }
        if (recurrence !== null) throw invalid("it carries more than one RRULE");
        recurrence = cronRecurrence;
    }
    if (recurrence === null && dtstart === null) throw invalid("it has no RRULE line");
    return { dtstart, recurrence, dateLists };
};

const formatDtstartLine = (dtstart: DtstartSpec, fallbackZone: string): string => {
    if (dtstart.kind === "date") {
        return `DTSTART;VALUE=DATE:${dtstart.date}`;
    }
    if (dtstart.utc) return `DTSTART:${dtstart.local}Z`;
    const resolvedZone = dtstart.tzid ?? fallbackZone;
    return `DTSTART;TZID=${resolvedZone}:${dtstart.local}`;
};

const stripTzidParameter = (line: string): string => {
    const colon = line.indexOf(":");
    if (colon < 0) return line;
    const head = line.slice(0, colon)
        .split(";")
        .filter((part, idx) => idx === 0 || !part.startsWith("TZID="))
        .join(";");
    return `${head}${line.slice(colon)}`;
};

const assertValidAllDayRule = (rule: RRuleTemporal): void => {
    const options = rule.options();
    if (!options.allDay) return;
    if (SUB_DAILY_FREQS.has(options.freq)) {
        throw invalid(`VALUE=DATE DTSTART cannot recur at sub-daily frequency '${options.freq}'`);
    }
    if (
        (options.byHour !== undefined && options.byHour.length > 0)
        || (options.byMinute !== undefined && options.byMinute.length > 0)
        || (options.bySecond !== undefined && options.bySecond.length > 0)
    ) {
        throw invalid("VALUE=DATE DTSTART cannot specify BYHOUR, BYMINUTE or BYSECOND");
    }
};

const fromRule = (
    rule: RRuleTemporal,
    zoneOverride?: string,
    preservedDateLists?: readonly string[],
    omitSyntheticRrule = false,
): ParsedRule => {
    assertValidAllDayRule(rule);
    const options = rule.options();
    const resolvedZone = zoneOverride ?? options.tzid;
    if (resolvedZone === undefined) throw new Error("the recurrence library resolved a rule without a zone");
    const allDay = Boolean(options.allDay);
    let raw = rule.toString();
    if (omitSyntheticRrule) {
        raw = raw.split(/\r?\n/u).filter((line) => !line.startsWith("RRULE:")).join("\n");
    }
    if (allDay && preservedDateLists !== undefined && preservedDateLists.length > 0) {
        const baseLines = raw.split(/\r?\n/u).filter((line) => !DATE_LIST_LINE.test(line));
        raw = [...baseLines, ...preservedDateLists].join("\n");
    }
    let text = raw;
    if (allDay && resolvedZone !== "UTC") {
        if (!raw.startsWith("DTSTART;VALUE=DATE:")) {
            throw new Error("the recurrence library did not emit DTSTART;VALUE=DATE for an all-day rule");
        }
        text = raw.replace(/^DTSTART;VALUE=DATE:/u, `DTSTART;TZID=${resolvedZone};VALUE=DATE:`);
    }
    return {
        text,
        zone: resolvedZone,
        allDay,
        rule,
    };
};

const fromUnionRules = (
    domRule: RRuleTemporal,
    dowRule: RRuleTemporal,
    canonicalCron: string,
): ParsedRule => {
    assertValidAllDayRule(domRule);
    assertValidAllDayRule(dowRule);
    const options = domRule.options();
    const resolvedZone = options.tzid;
    if (resolvedZone === undefined) throw new Error("the recurrence library resolved a rule without a zone");
    const text = domRule
        .toString()
        .split(/\r?\n/u)
        .map((line) => (line.startsWith("RRULE:") ? canonicalCron : line))
        .join("\n");
    const parsed: ParsedRule = {
        text,
        zone: resolvedZone,
        allDay: false,
        rule: domRule,
    };
    UNION_RULES.set(parsed, [domRule, dowRule]);
    return parsed;
};

// Canonical text back into a rule; an un-zoned `DTSTART;VALUE=DATE:YYYYMMDD` (or floating `DTSTART`)
// resolves in `defaultZone` (defaulting to `"UTC"`). Bare `DTSTART` without `RRULE` is a single-occurrence
// RFC 5545 §3.6.1 rule. `VALUE=DATE` recurrences evaluate in pure UTC calendar space so midnight-DST
// transitions never skip calendar dates, then project onto `zone`.
export const parseRule = (text: string, defaultZone = "UTC"): ParsedRule => {
    assertZone(defaultZone);
    const { dtstart, recurrence, dateLists } = readLines(text);
    if (dtstart === null) throw invalid("it has no DTSTART line");
    const dtstartLine = formatDtstartLine(dtstart, defaultZone);
    const isDateRule = dtstart.kind === "date";
    const resolvedDateZone = isDateRule ? (dtstart.tzid ?? defaultZone) : undefined;
    const engineDateLists = isDateRule ? dateLists.map(stripTzidParameter) : dateLists;
    try {
        if (recurrence?.kind === "cron-union") {
            const domRule = new RRuleTemporal({
                rruleString: [dtstartLine, `RRULE:${recurrence.domRrule}`, ...engineDateLists].join("\n"),
                strict: true,
            });
            const dowRule = new RRuleTemporal({
                rruleString: [dtstartLine, `RRULE:${recurrence.dowRrule}`, ...engineDateLists].join("\n"),
                strict: true,
            });
            return fromUnionRules(domRule, dowRule, recurrence.canonicalCron);
        }
        const rrule = recurrence?.rrule ?? null;
        const effectiveRrule = rrule ?? (isDateRule ? "FREQ=DAILY;COUNT=1" : "FREQ=SECONDLY;COUNT=1");
        return fromRule(
            new RRuleTemporal({
                rruleString: [dtstartLine, `RRULE:${effectiveRrule}`, ...engineDateLists].join("\n"),
                strict: true,
            }),
            resolvedDateZone,
            isDateRule ? dateLists : undefined,
            rrule === null,
        );
    } catch (cause) {
        if (cause instanceof ScheduleRuleError) throw cause;
        throw invalid(messageOf(cause), cause);
    }
};

// Authored text into a canonical rule. Supports ergonomic one-shot durations (`+15m`, `PT15M`),
// one-shot ISO-8601 / RFC 9557 timestamps, single-day ISO calendar dates (`YYYY-MM-DD`),
// 5-field cron expressions (including `@hourly`, `@daily`, etc.), and RFC 5545 RRULE text (including `DTSTART;VALUE=DATE:YYYYMMDD`).
export const normalizeRule = (text: string, zone: string, nowMs: number): ParsedRule => {
    assertZone(zone);
    const trimmed = text.trim();
    if (trimmed.length === 0) throw invalid("it has no RRULE line");

    if (!trimmed.includes("\n")) {
        try {
            const durationMoment = parseDurationTarget(trimmed, zone, nowMs);
            if (durationMoment !== null) {
                return parseRule(`DTSTART;TZID=${durationMoment.timeZoneId}:${formatIcalLocal(durationMoment)}\nRRULE:FREQ=SECONDLY;COUNT=1`);
            }
        } catch (cause) {
            throw invalid(messageOf(cause), cause);
        }
        const dateShorthand = ISO_DATE_SHORTHAND.exec(trimmed);
        if (dateShorthand !== null) {
            if (dateShorthand[2] !== undefined) assertZone(dateShorthand[2]);
            const targetZone = dateShorthand[2] ?? zone;
            const plainDate = assertValidCalendarDate(dateShorthand[1]);
            const ymd = formatIcalDate(plainDate);
            const dtstartLine = targetZone === "UTC"
                ? `DTSTART;VALUE=DATE:${ymd}`
                : `DTSTART;TZID=${targetZone};VALUE=DATE:${ymd}`;
            return parseRule(`${dtstartLine}\nRRULE:FREQ=DAILY;COUNT=1`);
        }
        const bracketMatch = /\[([^\]]+)\]$/u.exec(trimmed);
        if (bracketMatch !== null && /^\d{4}-\d{2}-\d{2}[T ]/u.test(trimmed)) {
            assertZone(bracketMatch[1]);
        }
        try {
            const instantTarget = parseInstantTarget(trimmed, zone);
            if (instantTarget.kind === "matched") {
                const { moment } = instantTarget;
                return parseRule(`DTSTART;TZID=${moment.timeZoneId}:${formatIcalLocal(moment)}\nRRULE:FREQ=SECONDLY;COUNT=1`);
            }
        } catch (cause) {
            throw invalid(messageOf(cause), cause);
        }
    }

    const { dtstart, recurrence, dateLists } = readLines(text);
    let initial: ParsedRule;
    try {
        if (recurrence?.kind === "cron-union") {
            if (dtstart === null) {
                const start = zoned(nowMs, zone).round({ smallestUnit: "second", roundingMode: "floor" }).add({ seconds: 1 });
                const domRule = new RRuleTemporal({
                    rruleString: [`RRULE:${recurrence.domRrule}`, ...dateLists].join("\n"),
                    dtstart: start,
                    strict: true,
                });
                const dowRule = new RRuleTemporal({
                    rruleString: [`RRULE:${recurrence.dowRrule}`, ...dateLists].join("\n"),
                    dtstart: start,
                    strict: true,
                });
                initial = fromUnionRules(domRule, dowRule, recurrence.canonicalCron);
            } else {
                const dtstartLine = formatDtstartLine(dtstart, zone);
                const engineDateLists = dtstart.kind === "date" ? dateLists.map(stripTzidParameter) : dateLists;
                const domRule = new RRuleTemporal({
                    rruleString: [dtstartLine, `RRULE:${recurrence.domRrule}`, ...engineDateLists].join("\n"),
                    strict: true,
                });
                const dowRule = new RRuleTemporal({
                    rruleString: [dtstartLine, `RRULE:${recurrence.dowRrule}`, ...engineDateLists].join("\n"),
                    strict: true,
                });
                initial = fromUnionRules(domRule, dowRule, recurrence.canonicalCron);
            }
        } else {
            const rrule = recurrence?.rrule ?? null;
            if (dtstart === null) {
                const start = zoned(nowMs, zone).round({ smallestUnit: "second", roundingMode: "floor" }).add({ seconds: 1 });
                initial = fromRule(new RRuleTemporal({
                    rruleString: [`RRULE:${rrule!}`, ...dateLists].join("\n"),
                    dtstart: start,
                    strict: true,
                }));
            } else {
                const dtstartLine = formatDtstartLine(dtstart, zone);
                const isDateRule = dtstart.kind === "date";
                const resolvedDateZone = isDateRule ? (dtstart.tzid ?? zone) : undefined;
                const engineDateLists = isDateRule ? dateLists.map(stripTzidParameter) : dateLists;
                const effectiveRrule = rrule ?? (isDateRule ? "FREQ=DAILY;COUNT=1" : "FREQ=SECONDLY;COUNT=1");
                initial = fromRule(
                    new RRuleTemporal({
                        rruleString: [dtstartLine, `RRULE:${effectiveRrule}`, ...engineDateLists].join("\n"),
                        strict: true,
                    }),
                    resolvedDateZone,
                    isDateRule ? dateLists : undefined,
                    rrule === null,
                );
            }
        }
    } catch (cause) {
        if (cause instanceof ScheduleRuleError) throw cause;
        throw invalid(messageOf(cause), cause);
    }
    return parseRule(initial.text);
};

export const isOneShotRule = (parsed: ParsedRule): boolean =>
    parsed.rule.options().count === 1 && !/^RDATE\b/mu.test(parsed.text);

export const defaultCatchup = (parsed: ParsedRule | null): boolean =>
    parsed !== null && (isOneShotRule(parsed) || ["DAILY", "WEEKLY", "MONTHLY", "YEARLY"].includes(parsed.rule.options().freq));

const allDayMomentInZone = (utcOccurrence: TemporalZonedDateTime, zone: string): TemporalZonedDateTime =>
    parsePlainDate(formatIsoDate(utcOccurrence)).toZonedDateTime(zone);

const localCalendarAnchorUtc = (epochMs: number, zone: string): {
    readonly plainDate: TemporalPlainDate;
    readonly utcMidnight: TemporalZonedDateTime;
    readonly localDayStartMs: number;
} => {
    const local = zoned(epochMs, zone);
    const plainDate = parsePlainDate(formatIsoDate(local));
    return {
        plainDate,
        utcMidnight: plainDate.toZonedDateTime("UTC"),
        localDayStartMs: plainDate.toZonedDateTime(zone).epochMilliseconds,
    };
};

// Exclusive end-of-day instant (`startOfDay(D + 1, zone)`) for a calendar date (`YYYY-MM-DD` or `YYYYMMDD`).
export const endOfCalendarDayMs = (date: string, zone: string): number => {
    assertZone(zone);
    return assertValidCalendarDate(date).add({ days: 1 }).toZonedDateTime(zone).epochMilliseconds;
};

// True iff `nowMs` falls within `[startOfDay(date, parsed.zone), startOfDay(date + 1, parsed.zone))`.
export const isAllDayOccurrenceActive = (parsed: ParsedRule, date: string, nowMs: number): boolean => {
    const plainDate = assertValidCalendarDate(date);
    const startMs = plainDate.toZonedDateTime(parsed.zone).epochMilliseconds;
    const endMs = plainDate.add({ days: 1 }).toZonedDateTime(parsed.zone).epochMilliseconds;
    return nowMs >= startMs && nowMs < endMs;
};

// The first occurrence strictly after an instant; null once the rule is exhausted.
export const nextOccurrence = (parsed: ParsedRule, afterMs: number): TemporalZonedDateTime | null => {
    if (parsed.allDay) {
        const { utcMidnight } = localCalendarAnchorUtc(afterMs, parsed.zone);
        const nextUtc = parsed.rule.next(utcMidnight, false);
        return nextUtc === null || nextUtc === undefined ? null : allDayMomentInZone(nextUtc, parsed.zone);
    }
    const branches = UNION_RULES.get(parsed);
    if (branches !== undefined) {
        const anchor = zoned(afterMs, parsed.zone);
        const a = branches[0].next(anchor) ?? null;
        const b = branches[1].next(anchor) ?? null;
        if (a === null) return b;
        if (b === null) return a;
        return a.epochMilliseconds <= b.epochMilliseconds ? a : b;
    }
    return parsed.rule.next(zoned(afterMs, parsed.zone)) ?? null;
};

// The most recent occurrence at or before an instant (`epochMilliseconds <= atMs`), or null before the first.
export const latestOnOrBefore = (parsed: ParsedRule, atMs: number): TemporalZonedDateTime | null => {
    if (parsed.allDay) {
        const { utcMidnight } = localCalendarAnchorUtc(atMs, parsed.zone);
        const prevUtc = parsed.rule.previous(utcMidnight, true);
        return prevUtc === null || prevUtc === undefined ? null : allDayMomentInZone(prevUtc, parsed.zone);
    }
    const branches = UNION_RULES.get(parsed);
    if (branches !== undefined) {
        const anchor = zoned(atMs, parsed.zone);
        const a = branches[0].previous(anchor, true) ?? null;
        const b = branches[1].previous(anchor, true) ?? null;
        if (a === null) return b;
        if (b === null) return a;
        return a.epochMilliseconds >= b.epochMilliseconds ? a : b;
    }
    return parsed.rule.previous(zoned(atMs, parsed.zone), true) ?? null;
};

// The most recent occurrence strictly before an instant (`epochMilliseconds < beforeMs`), or null if none exists.
export const previousBefore = (parsed: ParsedRule, beforeMs: number): TemporalZonedDateTime | null => {
    if (parsed.allDay) {
        const { utcMidnight, localDayStartMs } = localCalendarAnchorUtc(beforeMs, parsed.zone);
        const prevUtc = parsed.rule.previous(utcMidnight, beforeMs > localDayStartMs);
        return prevUtc === null || prevUtc === undefined ? null : allDayMomentInZone(prevUtc, parsed.zone);
    }
    const branches = UNION_RULES.get(parsed);
    if (branches !== undefined) {
        const anchor = zoned(beforeMs, parsed.zone);
        const a = branches[0].previous(anchor, false) ?? null;
        const b = branches[1].previous(anchor, false) ?? null;
        if (a === null) return b;
        if (b === null) return a;
        return a.epochMilliseconds >= b.epochMilliseconds ? a : b;
    }
    return parsed.rule.previous(zoned(beforeMs, parsed.zone), false) ?? null;
};

// Canonical `"YYYY-MM-DD"` calendar date in `zone` (or the moment's own zone when omitted).
export const formatCalendarDate = (
    momentOrDate: TemporalZonedDateTime | string,
    zone?: string,
): string => {
    if (zone !== undefined) assertZone(zone);
    if (typeof momentOrDate !== "string") {
        const aligned = zone === undefined || zone === momentOrDate.timeZoneId
            ? momentOrDate
            : zoned(momentOrDate.epochMilliseconds, zone);
        return formatIsoDate(aligned);
    }
    const trimmed = momentOrDate.trim();
    if (/^(?:\d{4}-\d{2}-\d{2}|\d{8})$/u.test(trimmed)) {
        return formatIsoDate(assertValidCalendarDate(trimmed));
    }
    const bracketMatch = /\[([^\]]+)\]$/u.exec(trimmed);
    if (bracketMatch !== null && /^\d{4}-\d{2}-\d{2}[T ]/u.test(trimmed)) {
        assertZone(bracketMatch[1]);
    }
    if (zone === undefined) {
        const fixedOffset = FIXED_OFFSET_ONLY.exec(trimmed);
        if (fixedOffset !== null) {
            try {
                const parsed = parseInstantTarget(trimmed, "UTC");
                if (parsed.kind === "matched") {
                    return formatIsoDate(assertValidCalendarDate(fixedOffset[1]));
                }
            } catch (cause) {
                throw invalid(messageOf(cause), cause);
            }
        }
    }
    try {
        const target = parseInstantTarget(trimmed, zone ?? "UTC");
        if (target.kind === "matched") {
            const aligned = zone === undefined || zone === target.moment.timeZoneId
                ? target.moment
                : zoned(target.moment.epochMilliseconds, zone);
            return formatIsoDate(aligned);
        }
    } catch (cause) {
        throw invalid(messageOf(cause), cause);
    }
    throw invalid(`'${momentOrDate}' is not a valid calendar date or timestamp`);
};

// True iff `parsed` has at least one occurrence falling on calendar date `date` (`YYYY-MM-DD` or `YYYYMMDD`) in `zone ?? parsed.zone`.
export const occursOnDate = (parsed: ParsedRule, date: string, zone?: string): boolean => {
    const targetZone = zone ?? parsed.zone;
    assertZone(targetZone);
    const plainDate = assertValidCalendarDate(date);
    const dayStart = plainDate.toZonedDateTime(targetZone);
    const nextDayStart = plainDate.add({ days: 1 }).toZonedDateTime(targetZone);
    const candidate = nextOccurrence(parsed, dayStart.epochMilliseconds - 1);
    return candidate !== null && candidate.epochMilliseconds < nextDayStart.epochMilliseconds;
};

// Canonical ledger occurrence key: `"YYYY-MM-DD"` in `parsed.zone` for `allDay` rules, `isoString` in `parsed.zone` for timed rules.
export const occurrenceKey = (parsed: ParsedRule, occurrence: TemporalZonedDateTime): string => {
    const aligned = occurrence.timeZoneId === parsed.zone
        ? occurrence
        : zoned(occurrence.epochMilliseconds, parsed.zone);
    return parsed.allDay ? formatIsoDate(aligned) : isoString(aligned);
};

export const upcoming = (parsed: ParsedRule, afterMs: number, limit: number): TemporalZonedDateTime[] => {
    const occurrences: TemporalZonedDateTime[] = [];
    if (parsed.allDay) {
        let cursor = localCalendarAnchorUtc(afterMs, parsed.zone).utcMidnight;
        while (occurrences.length < limit) {
            const nextUtc = parsed.rule.next(cursor, false);
            if (nextUtc === null || nextUtc === undefined) break;
            occurrences.push(allDayMomentInZone(nextUtc, parsed.zone));
            cursor = nextUtc;
        }
        return occurrences;
    }
    if (UNION_RULES.has(parsed)) {
        let cursorMs = afterMs;
        while (occurrences.length < limit) {
            const next = nextOccurrence(parsed, cursorMs);
            if (next === null) break;
            occurrences.push(next);
            cursorMs = next.epochMilliseconds;
        }
        return occurrences;
    }
    let cursor: TemporalZonedDateTime = zoned(afterMs, parsed.zone);
    while (occurrences.length < limit) {
        const next = parsed.rule.next(cursor);
        if (next === null || next === undefined) break;
        occurrences.push(next);
        cursor = next;
    }
    return occurrences;
};

const OCCURRENCE_HORIZON = 64;

// {§schedule-residency} — minimum spacing in milliseconds between consecutive future occurrences of a
// recurring rule, or null when the rule is one-shot or has fewer than two future occurrences.
export const minimumRecurrenceSpacingMs = (parsed: ParsedRule, afterMs: number): number | null => {
    if (isOneShotRule(parsed)) return null;
    const occurrences = upcoming(parsed, afterMs, OCCURRENCE_HORIZON);
    if (occurrences.length < 2) return null;
    let shortest = Number.POSITIVE_INFINITY;
    for (let i = 1; i < occurrences.length; i += 1) {
        const delta = occurrences[i].epochMilliseconds - occurrences[i - 1].epochMilliseconds;
        if (delta < shortest) shortest = delta;
    }
    return Number.isFinite(shortest) ? shortest : null;
};

// The rule in words; the zone abbreviation is left out because the zone is named beside it.
export const describeRule = (parsed: ParsedRule): string => {
    if (isOneShotRule(parsed)) {
        const first = parsed.rule.all((_, i) => i < 1)[0];
        if (first !== undefined) {
            if (parsed.allDay) {
                return `once on ${formatIsoDate(first)}`;
            }
            const aligned = first.timeZoneId === parsed.zone
                ? first
                : zoned(first.epochMilliseconds, parsed.zone);
            const hh = String(aligned.hour).padStart(2, "0");
            const mm = String(aligned.minute).padStart(2, "0");
            const ss = String(aligned.second).padStart(2, "0");
            return `once on ${formatIsoDate(aligned)} at ${hh}:${mm}:${ss}`;
        }
    }
    const branches = UNION_RULES.get(parsed);
    if (branches !== undefined) {
        return `${toText(branches[0], undefined, { excludeTzAbbreviation: true })} or ${toText(branches[1], undefined, { excludeTzAbbreviation: true })}`;
    }
    return toText(parsed.rule, undefined, { excludeTzAbbreviation: true });
};
