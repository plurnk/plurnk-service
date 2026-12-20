import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Problems, Validator } from "@plurnk/plurnk-contracts";
import { ConfigurationError } from "@plurnk/plurnk-meta";
import ConfigPolicy from "../config/ConfigPolicy.ts";
import Paths from "../Paths.ts";
import {
    computeServiceUsageStatus,
    defaultUsageWindowDays,
    formatServiceUsageReport,
    readOfflineUsageStatus,
    resolveUsageTimeZone,
    resolveUsageWindowDays,
    type UsageSettledRequestRow,
    type UsageUserPromptLoopRow,
} from "./ServiceUsage.ts";

test("{§provider-request-accounting} {§application-session-observation} PLURNK_SERVICE_USAGE_DAYS, window bounds, and IANA time zones validate at boundaries", () => {
    assert.equal(defaultUsageWindowDays({ ...process.env, PLURNK_SERVICE_USAGE_DAYS: "30" }), 30);
    assert.equal(ConfigPolicy.validateValue("PLURNK_SERVICE_USAGE_DAYS", "1"), "1");
    assert.equal(ConfigPolicy.validateValue("PLURNK_SERVICE_USAGE_DAYS", "366"), "366");
    for (const invalid of ["0", "-1", "367", "abc"]) {
        assert.throws(() => defaultUsageWindowDays({ ...process.env, PLURNK_SERVICE_USAGE_DAYS: invalid }), ConfigurationError);
        assert.throws(() => ConfigPolicy.validateValue("PLURNK_SERVICE_USAGE_DAYS", invalid));
    }

    assert.equal(resolveUsageWindowDays(undefined, { ...process.env, PLURNK_SERVICE_USAGE_DAYS: "14" }), 14);
    assert.equal(resolveUsageWindowDays(7), 7);
    assert.equal(resolveUsageWindowDays(366), 366);
    for (const badDays of [0, -5, 367, 1.5]) {
        assert.throws(
            () => resolveUsageWindowDays(badDays),
            (err) => Problems.fromError(err)?.status === 400,
        );
    }

    assert.equal(resolveUsageTimeZone("UTC").timeZone, "UTC");
    assert.equal(resolveUsageTimeZone("America/New_York").timeZone, "America/New_York");
    assert.throws(
        () => resolveUsageTimeZone("Mars/Olympus_Mons"),
        (err) => Problems.fromError(err)?.status === 400,
    );
});

test("{§provider-request-accounting} {§application-session-observation} computeServiceUsageStatus rolls up multi-day time-zone windows, per-route models, and partial unknown usage/cost", () => {
    const now = new Date("2026-12-06T15:00:00.000Z"); // 2026-12-06 in both UTC and America/New_York (10:00 EST)
    // 2026-12-06T03:30:00.000Z is 2026-12-06 in UTC, but 2026-12-05 (22:30 EST) in America/New_York!
    const settledRequests: UsageSettledRequestRow[] = [
        {
            request_id: 1,
            loop_id: 10,
            session_id: 1,
            provider: "deepseek",
            model: "deepseek-chat",
            outcome: "response",
            status: 200,
            usage_input: 1000,
            usage_output: 200,
            usage_total: 1200,
            usage_input_no_cache: 1000,
            usage_input_cache_read: 0,
            usage_input_cache_write: 0,
            usage_output_text: 200,
            usage_output_reasoning: 0,
            cost_kind: "charged",
            cost_amount: "0.015",
            cost_currency: "USD",
            cost_usd_equivalent: null,
            cost_source: "provider",
            cost_reason: null,
            completed_at: "2026-11-01T12:00:00.000Z", // Outside 3-day window, inside lifetime
        },
        {
            request_id: 2,
            loop_id: 11,
            session_id: 2,
            provider: "deepseek",
            model: "deepseek-reasoner",
            outcome: "response",
            status: 200,
            usage_input: 500,
            usage_output: 100,
            usage_total: 600,
            usage_input_no_cache: null,
            usage_input_cache_read: null,
            usage_input_cache_write: null,
            usage_output_text: null,
            usage_output_reasoning: null,
            cost_kind: "estimated",
            cost_amount: "0.005",
            cost_currency: "USD",
            cost_usd_equivalent: null,
            cost_source: "catalog",
            cost_reason: null,
            completed_at: "2026-12-06T03:30:00.000Z",
        },
        {
            request_id: 3,
            loop_id: 11,
            session_id: 2,
            provider: "llama-server",
            model: "qwen3-coder",
            outcome: "response",
            status: 200,
            usage_input: 300,
            usage_output: 50,
            usage_total: 350,
            usage_input_no_cache: null,
            usage_input_cache_read: null,
            usage_input_cache_write: null,
            usage_output_text: null,
            usage_output_reasoning: null,
            cost_kind: "unknown",
            cost_amount: null,
            cost_currency: null,
            cost_usd_equivalent: null,
            cost_source: null,
            cost_reason: "local route has no configured rates",
            completed_at: "2026-12-06T14:00:00.000Z",
        },
    ];
    const promptLoops: UsageUserPromptLoopRow[] = [
        { loop_id: 10, session_id: 1, started_at: "2026-11-01T11:59:00.000Z" },
        { loop_id: 11, session_id: 2, started_at: "2026-12-06T03:29:00.000Z" },
    ];

    const ny = computeServiceUsageStatus({
        workspace: { id: 3, name: "alpha" },
        windowDays: 3,
        timeZone: "America/New_York",
        now,
        settledRequests,
        promptLoops,
    });
    Validator.assertServiceUsageStatus(ny);
    assert.equal(ny.from, "2026-12-04");
    assert.equal(ny.through, "2026-12-06");
    assert.equal(ny.lifetime.requests, 3);
    assert.equal(ny.lifetime.prompts, 2);
    assert.equal(ny.lifetime.sessions, 2);
    assert.equal(ny.lifetime.activeDays, 3); // 2026-11-01, 2026-12-05, 2026-12-06 in NY
    assert.equal(ny.lifetime.costUsd, null, "one unknown-cost request makes exact costUsd null");
    assert.equal(ny.lifetime.knownCostUsd, "0.02");
    assert.equal(ny.lifetime.usage?.totalTokens, 2150);

    assert.equal(ny.window.requests, 2);
    assert.equal(ny.window.prompts, 1);
    assert.equal(ny.window.sessions, 1);
    assert.equal(ny.window.activeDays, 2); // 2026-12-05 (22:30 EST) and 2026-12-06 (09:00 EST)
    assert.equal(ny.window.costUsd, null);
    assert.equal(ny.window.knownCostUsd, "0.005");
    assert.deepEqual(
        ny.days.map((d) => [d.date, d.requests, d.prompts]),
        [
            ["2026-12-04", 0, 0],
            ["2026-12-05", 1, 1],
            ["2026-12-06", 1, 0],
        ],
    );
    assert.deepEqual(
        ny.models.map((m) => [m.provider, m.model, m.requests, m.prompts, m.todayTokens, m.costUsd, m.knownCostUsd]),
        [
            ["deepseek", "deepseek-reasoner", 1, 1, 0, "0.005", "0.005"],
            ["llama-server", "qwen3-coder", 1, 1, 350, null, null],
        ],
    );

    const report = formatServiceUsageReport(ny);
    assert.match(report, /usage: workspace alpha \(#3\) \(2026-12-04\.\.2026-12-06, 3d, America\/New_York\)/u);
    assert.match(report, /\$0\.005\+ \(partial\)/u);
    assert.match(report, /llama-server\/qwen3-coder\s+requests=1 prompts=1 todayTokens=350/u);
});

test("{§provider-request-accounting} {§db-migrations} readOfflineUsageStatus preserves absent DB zero state without file creation and rejects pre-floor or future schemas", async (t) => {
    const sandbox = await mkdtemp(join(tmpdir(), "plurnk-usage-offline-"));
    t.after(async () => {
        await rm(sandbox, { recursive: true, force: true });
    });

    const codeDir = resolve(Paths.packageRoot, "src");
    const projectRoot = Paths.packageRoot;

    // 1. Non-existent DB path -> zeroed summary, zero files created on disk
    const missingDb = join(sandbox, "never-created", "plurnk.db");
    const emptyStatus = await readOfflineUsageStatus({
        dbPath: missingDb,
        codeDir,
        projectRoot,
        days: 5,
        timeZone: "UTC",
        now: new Date("2026-12-06T12:00:00.000Z"),
    });
    assert.equal(existsSync(missingDb), false, "offline usage must never create plurnk.db");
    assert.equal(emptyStatus.windowDays, 5);
    assert.equal(emptyStatus.lifetime.requests, 0);
    assert.equal(emptyStatus.lifetime.prompts, 0);
    assert.equal(emptyStatus.lifetime.costUsd, "0");
    assert.equal(emptyStatus.models.length, 0);

    await assert.rejects(
        () => readOfflineUsageStatus({
            dbPath: missingDb,
            codeDir,
            projectRoot,
            workspace: "nonexistent",
            timeZone: "UTC",
        }),
        /workspace "nonexistent" does not exist/u,
    );

    // 2. Empty uninitialized file (0 tables, user_version = 0) -> zeroed summary
    const uninitDb = join(sandbox, "uninit.db");
    await writeFile(uninitDb, "");
    const uninitStatus = await readOfflineUsageStatus({
        dbPath: uninitDb,
        codeDir,
        projectRoot,
        days: 1,
        timeZone: "UTC",
    });
    assert.equal(uninitStatus.lifetime.requests, 0);
});
