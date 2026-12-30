import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
    ACTORS_SET_FLAGS,
    ARCHIVED_FILTER_VALUES,
    COMMAND_USAGE_TOPICS,
    EXTENSIONLESS_ROOT_FILENAMES,
    FAMILY_DISCOVER_FLAGS_BY_FAMILY,
    FAMILY_LIST_FLAGS,
    FAMILY_SUBCOMMANDS_BY_FAMILY,
    INTERACTIVE_COMMANDS,
    INTERACTIVE_COMMAND_CATEGORIES,
    LIST_ORIGINS,
    LIST_STATES,
    MCP_ADD_FLAGS,
    MODELS_LIST_FLAGS,
    MODELS_SORT_VALUES,
    PERSONAS_ADD_FLAGS,
    SCHEDULE_ADD_FLAGS,
    SESSION_LIFECYCLE_SUBCOMMANDS,
    SHARE_FORMAT_VALUES,
    USAGE_FLAGS,
    WORKSPACE_LIFECYCLE_SUBCOMMANDS,
    coerceElicitationAnswer,
    extractCopyTarget,
    extractEnabledMcpCatalog,
    extractFencedCodeBlocks,
    extractOpenPaths,
    formatDiscoverPageFooter,
    formatListPageFooter,
    formatUsageCost,
    formatUsageStatusReport,
    formatUsageTokens,
    parseCopyArgs,
    parseFamilyDiscoverArgs,
    parseFamilyListArgs,
    parseModelsArgs,
    parseUsageArgs,
    renderCommandUsage,
    selectPendingGate,
} from "./index.ts";

test("{§client-interactive-commands} INTERACTIVE_COMMANDS categorizes every verb and exposes per-verb slash and CLI usage blocks", () => {
    const validCategories = new Set(INTERACTIVE_COMMAND_CATEGORIES.map((c) => c.id));
    assert.equal(validCategories.size, 7);
    assert.ok(ARCHIVED_FILTER_VALUES.includes("include"));
    assert.ok(SHARE_FORMAT_VALUES.includes("digest-tar"));
    assert.equal(SESSION_LIFECYCLE_SUBCOMMANDS.length, 3);
    assert.equal(WORKSPACE_LIFECYCLE_SUBCOMMANDS.length, 3);

    for (const cmd of INTERACTIVE_COMMANDS) {
        assert.ok(validCategories.has(cmd.category), `invalid category for /${cmd.name}`);
        const slashUsage = renderCommandUsage(cmd.name, { surface: "slash" });
        assert.ok(
            typeof slashUsage === "string" && slashUsage.startsWith(`usage: /${cmd.name}`),
            `missing slash usage for /${cmd.name}`,
        );
    }

    assert.ok(COMMAND_USAGE_TOPICS.includes("daemon"));
    assert.ok(COMMAND_USAGE_TOPICS.includes("render"));
    const cliMcp = renderCommandUsage("mcp", { surface: "cli" });
    assert.ok(cliMcp?.startsWith("usage: plurnk mcp"));
    assert.match(cliMcp ?? "", /--oauth/u);
    assert.match(cliMcp ?? "", /--secret <KEY=VALUE>/u);
    const cliSchedule = renderCommandUsage("/schedule", { surface: "cli" });
    assert.ok(cliSchedule?.startsWith("usage: plurnk schedule"));
    const slashActors = renderCommandUsage("actors", { surface: "slash" });
    assert.ok(slashActors?.startsWith("usage: /actors"));
    assert.equal(renderCommandUsage("unknown-nonexistent-verb"), null);
});

test("{§client-interactive-commands} parseCopyArgs, extractFencedCodeBlocks, and extractCopyTarget extract latest replies and nested CommonMark code blocks", () => {
    assert.deepEqual(parseCopyArgs([]), { mode: "reply", index: 1 });
    assert.deepEqual(parseCopyArgs(["code"]), { mode: "code", index: 1 });
    assert.deepEqual(parseCopyArgs(["CODE", "2"]), { mode: "code", index: 2 });
    assert.throws(() => parseCopyArgs(["other"]), /Usage: \/copy/u);
    assert.throws(() => parseCopyArgs(["code", "0"]), /positive integer/u);
    assert.throws(() => parseCopyArgs(["code", "1", "extra"]), /Usage: \/copy/u);

    const md = [
        "First paragraph.",
        "```ts",
        "const x = 1;",
        "```",
        "````markdown",
        "```js",
        "nested();",
        "```",
        "````",
        "~~~sh",
        "npm test",
        "~~~",
    ].join("\n");

    const blocks = extractFencedCodeBlocks(md);
    assert.deepEqual(blocks, [
        { language: "ts", code: "const x = 1;" },
        { language: "markdown", code: "```js\nnested();\n```" },
        { language: "sh", code: "npm test" },
    ]);

    const replies = ["Initial reply\n```py\nprint(1)\n```", "   ", `${md}\n`];
    assert.deepEqual(extractCopyTarget(replies), { kind: "reply", text: md });
    assert.deepEqual(extractCopyTarget(replies, { mode: "reply", index: 2 }), {
        kind: "reply",
        text: "Initial reply\n```py\nprint(1)\n```",
    });
    assert.equal(extractCopyTarget(replies, { mode: "reply", index: 3 }), null);

    assert.deepEqual(extractCopyTarget(replies, { mode: "code", index: 1 }), {
        kind: "code",
        language: "sh",
        text: "npm test",
    });
    assert.deepEqual(extractCopyTarget(replies, { mode: "code", index: 2 }), {
        kind: "code",
        language: "markdown",
        text: "```js\nnested();\n```",
    });
    assert.deepEqual(extractCopyTarget(replies, { mode: "code", index: 4 }), {
        kind: "code",
        language: "py",
        text: "print(1)",
    });
    assert.equal(extractCopyTarget(replies, { mode: "code", index: 5 }), null);
});

test("{§client-composer-sigils} extractOpenPaths handles subpaths, dotfiles, extensionless root artifacts, custom fileExists, and rejects emails, traversal, URIs, and bare actor mentions", () => {
    assert.ok(EXTENSIONLESS_ROOT_FILENAMES.has("Makefile"));
    assert.ok(EXTENSIONLESS_ROOT_FILENAMES.has("Dockerfile"));

    assert.deepEqual(
        extractOpenPaths(
            "Inspect @src/module.js, @Makefile, @Dockerfile, @LICENSE, @.gitignore, and (@docs/guide.md)! Duplicate: @Makefile.",
            "/repo",
        ),
        ["src/module.js", "Makefile", "Dockerfile", "LICENSE", ".gitignore", "docs/guide.md"],
    );
    assert.deepEqual(
        extractOpenPaths(
            "Ignore user@example.com @/etc/passwd @../secret.txt @./local.js @workspace:///foo.md @alice",
            "/repo",
        ),
        [],
    );
    assert.deepEqual(extractOpenPaths("Inspect @Makefile and @src/a.ts", null), []);
    assert.deepEqual(
        extractOpenPaths("Run @configure and ignore @missing.ts", "/repo", {
            fileExists: (rel) => rel === "configure",
        }),
        ["configure"],
    );
});

test("{§client-interactive-commands} {§client-diagnostics} parseUsageArgs and formatUsageStatusReport validate options and render deterministic accounting reports", () => {
    assert.equal(USAGE_FLAGS.length, 3);
    assert.deepEqual(parseUsageArgs([]), {});
    assert.deepEqual(parseUsageArgs(["--days", "14", "--tz=America/New_York", "--workspace", "core"]), {
        days: 14,
        timeZone: "America/New_York",
        workspace: "core",
    });
    assert.throws(() => parseUsageArgs(["--days", "0"]), /between 1 and 366/u);
    assert.throws(() => parseUsageArgs(["--days", "400"]), /between 1 and 366/u);
    assert.throws(() => parseUsageArgs(["--tz", "Mars/Olympus_Mons"]), /Invalid IANA time zone/u);
    assert.throws(() => parseUsageArgs(["--unknown"]), /Unexpected usage argument/u);

    assert.equal(formatUsageTokens({ totalTokens: 150, inputTokens: 100, outputTokens: 50 }), "150 (↓100 ↑50)");
    assert.equal(formatUsageTokens(null, { totalTokens: 80 }), "80+ ?");
    assert.equal(formatUsageCost("1.25"), "$1.25");
    assert.equal(formatUsageCost(null, "0.40"), "$0.40+ ?");

    const report = formatUsageStatusReport({
        workspace: { name: "demo" },
        from: "2026-12-01",
        through: "2026-12-28",
        windowDays: 28,
        timeZone: "UTC",
        window: {
            requests: 4,
            prompts: 2,
            sessions: 1,
            activeDays: 1,
            usage: { totalTokens: 1200, inputTokens: 1000, outputTokens: 200 },
            costUsd: "0.0500",
        },
        lifetime: {
            requests: 10,
            prompts: 5,
            sessions: 2,
            activeDays: 3,
            usage: { totalTokens: 3000, inputTokens: 2500, outputTokens: 500 },
            costUsd: "0.1200",
        },
        models: [
            {
                provider: "anthropic",
                model: "claude-sonnet-4-6",
                requests: 4,
                prompts: 2,
                todayTokens: 1200,
                usage: { totalTokens: 1200, inputTokens: 1000, outputTokens: 200 },
                costUsd: "0.0500",
            },
        ],
        days: [
            { date: "2026-12-27", requests: 0, prompts: 0, sessions: 0 },
            {
                date: "2026-12-28",
                requests: 4,
                prompts: 2,
                sessions: 1,
                usage: { totalTokens: 1200, inputTokens: 1000, outputTokens: 200 },
                costUsd: "0.0500",
            },
        ],
    });
    assert.match(report, /^Usage: workspace demo \(2026-12-01\.\.2026-12-28, 28d, UTC\)/u);
    assert.match(report, /anthropic\/claude-sonnet-4-6/u);
    assert.doesNotMatch(report, /2026-12-27/u);
    assert.match(report, /2026-12-28 {2}4 requests/u);
});

test("{§client-collection-browsing} parseModelsArgs and collection browsing helpers enforce sort, cost bounds, and pagination", () => {
    assert.equal(MODELS_SORT_VALUES.length, 4);
    assert.equal(MODELS_LIST_FLAGS.length, 7);
    assert.equal(FAMILY_LIST_FLAGS.length, 6);
    assert.ok(LIST_STATES.includes("active"));
    assert.ok(LIST_ORIGINS.includes("workspace"));
    assert.ok(Array.isArray(FAMILY_DISCOVER_FLAGS_BY_FAMILY.mcp));

    assert.deepEqual(
        parseModelsArgs(
            ["claude", "sonnet", "--provider=anthropic", "--sort", "cost-asc", "--min-cost=0.5", "--max-cost", "15", "--all", "--offset", "10"],
            { defaultLimit: 25 },
        ),
        {
            search: "claude sonnet",
            provider: "anthropic",
            sort: "cost-asc",
            minInputPer1M: 0.5,
            maxInputPer1M: 15,
            all: true,
            offset: 10,
            limit: 25,
        },
    );
    assert.throws(() => parseModelsArgs(["--sort", "random"]), /--sort must be one of/u);
    assert.throws(() => parseModelsArgs(["--min-cost", "20", "--max-cost", "5"]), /cannot exceed --max-cost/u);
    assert.throws(() => parseModelsArgs(["--bogus"]), /Unknown models option/u);

    assert.deepEqual(parseFamilyListArgs(["alpha", "--state=active", "--limit", "5"]), {
        query: "alpha",
        state: "active",
        limit: 5,
    });
    assert.deepEqual(parseFamilyDiscoverArgs("skills", ["./skills", "git", "--limit=10"]), {
        source: "./skills",
        query: "git",
        limit: 10,
    });
    assert.equal(
        formatListPageFooter({ definitions: [{ alias: "a" }], offset: 0, total: 3, nextOffset: 1 }),
        "Showing 1–1 of 3 (next: --offset 1)",
    );
    assert.equal(
        formatDiscoverPageFooter({ candidates: [{ alias: "a" }], total: 4, nextCursor: "c2" }),
        "Showing 1 of 4 (next: --cursor c2)",
    );
});

test("{§client-interactive-commands} {§client-config-options} selectPendingGate, coerceElicitationAnswer, and extractEnabledMcpCatalog handle single-gate resolution and schema-keyed coercion", () => {
    const permGate = { id: "a1b2c3d4", kind: "permission" as const };
    const elicGate = { id: "e5f6a7b8", method: "elicitation/create" };

    assert.equal(selectPendingGate([permGate], undefined, "accept"), permGate);
    assert.equal(
        selectPendingGate([permGate, elicGate], undefined, "answer", { expectedKind: "elicitation" }),
        elicGate,
    );
    assert.equal(
        selectPendingGate([permGate, elicGate], "@e5f6a7b8", "answer", { expectedKind: "elicitation" }),
        elicGate,
    );
    assert.throws(() => selectPendingGate([], undefined, "accept"), /No pending gates/u);
    assert.throws(() => selectPendingGate([permGate, elicGate], undefined, "accept"), /Specify @<id> for \/accept/u);
    assert.throws(
        () => selectPendingGate([permGate], "@a1b2c3d4", "answer", { expectedKind: "elicitation" }),
        /not an elicitation gate/u,
    );

    // Schema-keyed plain-text, numeric-string-as-string, boolean, integer, single-select, multi-select, and JSON object coercion
    assert.deepEqual(
        coerceElicitationAnswer("postgres", {
            type: "object",
            required: ["engine"],
            properties: { engine: { type: "string" } },
        }),
        { engine: "postgres" },
    );
    assert.deepEqual(
        coerceElicitationAnswer("1234", {
            type: "object",
            properties: { pinCode: { type: "string" } },
        }),
        { pinCode: "1234" },
    );
    assert.deepEqual(
        coerceElicitationAnswer("5432", {
            type: "object",
            properties: { port: { type: "integer" } },
        }),
        { port: 5432 },
    );
    assert.deepEqual(
        coerceElicitationAnswer("yes", {
            type: "object",
            properties: { confirmDeploy: { type: "boolean" } },
        }),
        { confirmDeploy: true },
    );
    assert.deepEqual(
        coerceElicitationAnswer("2", {
            type: "object",
            properties: {
                tier: {
                    type: "string",
                    oneOf: [
                        { const: "starter", title: "Starter" },
                        { const: "pro", title: "Pro" },
                    ],
                },
            },
        }),
        { tier: "pro" },
    );
    assert.deepEqual(
        coerceElicitationAnswer("read, write", {
            type: "object",
            properties: {
                scopes: {
                    type: "array",
                    items: { type: "string", enum: ["read", "write", "admin"] },
                },
            },
        }),
        { scopes: ["read", "write"] },
    );
    assert.deepEqual(
        coerceElicitationAnswer('{"host":"db.local","port":5432}', {
            type: "object",
            properties: { host: { type: "string" }, port: { type: "integer" } },
        }),
        { host: "db.local", port: 5432 },
    );

    const catalog = extractEnabledMcpCatalog([
        { configId: "mcp:gitea", currentValue: true, _meta: { plurnk: { tools: ["issue_read", "issue_write"] } } },
        { configId: "mcp:disabled_srv", currentValue: false, _meta: { plurnk: { tools: ["noop"] } } },
    ]);
    assert.deepEqual(catalog, {
        mcpServers: ["gitea"],
        mcpToolsByServer: { gitea: ["issue_read", "issue_write"] },
    });
});

test("{§client-interactive-commands} {§client-family-commands} {§client-schedule-command} CommandUsage templates stay aligned with FamilyCommands, ScheduleCommand, InteractiveCommands, and ServiceHelp (#1853)", async () => {
    // 1. Scope headers, list --posture opt-in, add/replace/disable posture flags, and family subcommand parity.
    for (const family of ["mcp", "skills"] as const) {
        const usage = renderCommandUsage(family, { surface: "slash" }) ?? "";
        assert.match(usage, new RegExp(`^usage: /${family} \\[--scope session\\|workspace\\|service\\]`, "u"));
    }
    for (const family of ["mcp", "skills", "personas", "env", "schedule"] as const) {
        const usage = renderCommandUsage(family, { surface: "cli" }) ?? "";
        assert.match(usage, /--posture opt-in/u, `${family} list documents --posture opt-in`);
        assert.match(usage, /--opt-in/u, `${family} documents --opt-in`);
        assert.match(usage, /--active/u, `${family} documents --active`);
        assert.match(usage, /--posture <active\|opt-in>/u, `${family} documents --posture <active|opt-in>`);
        assert.match(usage, /--posture <disabled\|opt-in>/u, `${family} documents --posture <disabled|opt-in>`);
        assert.match(usage, /\bopt-in </u, `${family} documents opt-in <alias>`);
    }
    for (const [family, subcommands] of Object.entries(FAMILY_SUBCOMMANDS_BY_FAMILY)) {
        const usage = renderCommandUsage(family, { surface: "cli" }) ?? "";
        for (const sub of subcommands) {
            if (sub.value === "--scope") {
                assert.match(usage, /--scope\b/u, `${family} usage documents --scope`);
                continue;
            }
            assert.match(usage, new RegExp(`\\b${sub.value}\\b`, "u"), `${family} usage documents '${sub.value}'`);
        }
    }

    // 2. Flag table parity for mcp, personas, schedule, models, usage, and actors.
    const mcpUsage = renderCommandUsage("mcp", { surface: "cli" }) ?? "";
    for (const flag of MCP_ADD_FLAGS) {
        assert.ok(mcpUsage.includes(flag.value), `mcp usage includes ${flag.value}`);
    }
    const personasUsage = renderCommandUsage("personas", { surface: "cli" }) ?? "";
    for (const flag of PERSONAS_ADD_FLAGS) {
        assert.ok(personasUsage.includes(flag.value), `personas usage includes ${flag.value}`);
    }
    assert.match(personasUsage, /--skills <csv\|json>/u);
    assert.match(personasUsage, /--mcp <csv\|json>/u);

    const scheduleUsage = renderCommandUsage("schedule", { surface: "cli" }) ?? "";
    for (const flag of SCHEDULE_ADD_FLAGS) {
        assert.ok(scheduleUsage.includes(flag.value), `schedule usage includes ${flag.value}`);
    }
    const modelsUsage = renderCommandUsage("models", { surface: "cli" }) ?? "";
    for (const flag of MODELS_LIST_FLAGS) {
        assert.ok(modelsUsage.includes(flag.value), `models usage includes ${flag.value}`);
    }
    const usageUsage = renderCommandUsage("usage", { surface: "cli" }) ?? "";
    for (const flag of USAGE_FLAGS) {
        assert.ok(usageUsage.includes(flag.value), `usage template includes ${flag.value}`);
    }
    const actorsUsage = renderCommandUsage("actors", { surface: "cli" }) ?? "";
    for (const flag of ACTORS_SET_FLAGS) {
        assert.ok(actorsUsage.includes(flag.value), `actors usage includes ${flag.value}`);
    }

    // 3. CLI-only topics: daemon (aligned with ServiceHelp + restart/status, zero phantom verbs), web, and render.
    const daemonUsage = renderCommandUsage("daemon", { surface: "cli" }) ?? "";
    const synopsisMatch = /^usage: plurnk daemon <([^>]+)>/mu.exec(daemonUsage);
    assert.ok(synopsisMatch !== null, "daemon usage carries <subcommands> synopsis");
    const synopsisVerbs = (synopsisMatch?.[1] ?? "").split("|");

    const serviceHelpSource = await readFile(
        new URL("../../plurnk-core/src/server/ServiceHelp.ts", import.meta.url),
        "utf8",
    );
    const serviceVerbs = new Set<string>();
    for (const m of serviceHelpSource.matchAll(/plurnk-service \[options\] (?:\[([a-z|-]+)\]|([a-z-]+))/gu)) {
        for (const v of (m[1] ?? m[2] ?? "").split("|")) {
            if (v.length > 0) serviceVerbs.add(v);
        }
    }
    const expectedDaemonVerbs = new Set([...serviceVerbs, "restart", "status"]);
    assert.deepEqual(new Set(synopsisVerbs), expectedDaemonVerbs);
    for (const phantom of ["logs", "enable", "disable"]) {
        assert.ok(!synopsisVerbs.includes(phantom), `daemon synopsis excludes phantom '${phantom}'`);
        assert.doesNotMatch(daemonUsage, new RegExp(`^\\s+${phantom}\\b`, "mu"), `daemon body excludes phantom '${phantom}'`);
    }
    for (const verb of expectedDaemonVerbs) {
        assert.match(daemonUsage, new RegExp(`\\b${verb}\\b`, "u"), `daemon usage documents '${verb}'`);
    }

    const webUsage = renderCommandUsage("web", { surface: "cli" }) ?? "";
    assert.doesNotMatch(webUsage, /--open\b/u);
    assert.match(webUsage, /\[--app\] \[--app-id <id>\] \[--print-url\]/u);

    const renderUsage = renderCommandUsage("render", { surface: "cli" }) ?? "";
    assert.match(renderUsage, /\[--mermaid-timeout-ms <n>\]/u);
});
