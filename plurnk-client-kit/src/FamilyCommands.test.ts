import assert from "node:assert/strict";
import test from "node:test";
import * as ClientKit from "./index.ts";

test("{§startup-admission} {§acp-action-binding} {§client-family-commands} {§client-composer-sigils} formatServiceUpdateReport and parseFamilyCommand project canonical reports and family actions", () => {
    assert.equal(
        ClientKit.formatServiceUpdateReport({
            catalog: {
                status: "updated",
                providers: 12,
                models: 450,
                addedModels: 3,
                updatedAt: "2026-10-26T00:00:00.000Z",
                path: "/tmp/models.db",
            },
            service: {
                package: "@plurnk/plurnk-service",
                version: "4.4.0",
                artifact: "source",
                upgradeCommand: "npm install -g --ignore-scripts @plurnk/plurnk-service@latest @plurnk/plurnk@latest",
            },
        }),
        "catalog: updated (450 models across 12 providers, +3 new)\nversion: @plurnk/plurnk-service@4.4.0 (source checkout) — to update packages, stop the daemon and run: npm install -g --ignore-scripts @plurnk/plurnk-service@latest @plurnk/plurnk@latest",
    );
    assert.deepEqual(ClientKit.parseFamilyCommand("env", ["add", "FOO", "bar"]), {
        scopePrefix: "session",
        sub: "add",
        rest: ["FOO", "bar"],
        actionName: "session.env.add",
        params: { alias: "FOO", value: "bar" },
    });
    assert.deepEqual(ClientKit.parseFamilyCommand("skills", ["discover", "https://example.com/skills"]), {
        scopePrefix: "workspace",
        sub: "discover",
        rest: ["https://example.com/skills"],
        actionName: "workspace.skills.discover",
        params: { source: "https://example.com/skills" },
    });
    assert.deepEqual(ClientKit.parseFamilyCommand("schedule", ["discover", "FREQ=DAILY"]), {
        scopePrefix: "workspace",
        sub: "discover",
        rest: ["FREQ=DAILY"],
        actionName: "workspace.schedule.discover",
        params: { rule: "FREQ=DAILY" },
    });
    assert.deepEqual(ClientKit.parseFamilyCommand("mcp", ["discover", "github"]), {
        scopePrefix: "workspace",
        sub: "discover",
        rest: ["github"],
        actionName: "workspace.mcp.discover",
        params: { query: "github" },
    });
    assert.deepEqual(ClientKit.parseFamilyCommand("env", ["--scope", "workspace", "list"]), {
        scopePrefix: "workspace",
        sub: "list",
        rest: [],
        actionName: "workspace.env.list",
        params: {},
    });
    assert.deepEqual(ClientKit.parseFamilyCommand("env", ["--scope", "service", "set", "API=1"]), {
        scopePrefix: "service",
        sub: "replace",
        rest: ["API=1"],
        actionName: "service.env.replace",
        params: { alias: "API", value: "1" },
    });
    assert.deepEqual(ClientKit.parseFamilyCommand("mcp", ["--scope", "service", "oauth", "github"]), {
        scopePrefix: "service",
        sub: "oauth",
        rest: ["github"],
        actionName: "service.mcp.oauth.begin",
        params: { alias: "github", redirectUrl: "http://127.0.0.1/callback" },
    });
    assert.deepEqual(ClientKit.parseFamilyCommand("mcp", ["--scope", "service", "secrets", "set", "weather", "WEATHER_KEY=sk-1"]), {
        scopePrefix: "service",
        sub: "secrets.set",
        rest: ["set", "weather", "WEATHER_KEY=sk-1"],
        actionName: "service.mcp.secrets.set",
        params: { alias: "weather", secrets: { WEATHER_KEY: "sk-1" } },
    });
    assert.deepEqual(ClientKit.parseFamilyCommand("mcp", ["secrets", "unset", "weather", "WEATHER_KEY"]), {
        scopePrefix: "workspace",
        sub: "secrets.unset",
        rest: ["unset", "weather", "WEATHER_KEY"],
        actionName: "workspace.mcp.secrets.unset",
        params: { alias: "weather", keys: ["WEATHER_KEY"] },
    });
    assert.equal(
        ClientKit.formatFamilyResult(
            "mcp",
            "workspace.mcp.secrets.list",
            { alias: "weather" },
            { alias: "weather", keys: [], inheritedKeys: ["EXTRA_KEY", "WEATHER_KEY"], byServer: {} },
        ),
        "weather  secrets: none · inherited: EXTRA_KEY, WEATHER_KEY",
    );
    assert.deepEqual(ClientKit.parseFamilyCommand("skills", ["--scope", "service", "list"]), {
        scopePrefix: "service",
        sub: "list",
        rest: [],
        actionName: "service.skills.list",
        params: {},
    });
    assert.deepEqual(ClientKit.parseFamilyCommand("schedule", ["--scope", "service", "list"]), {
        scopePrefix: "workspace",
        sub: "list",
        rest: [],
        actionName: "workspace.schedule.list",
        params: {},
    });
    assert.deepEqual(ClientKit.parseFamilyCommand("personas", ["--scope", "service", "list"]), {
        scopePrefix: "service",
        sub: "list",
        rest: [],
        actionName: "service.personas.list",
        params: {},
    });
    assert.deepEqual(ClientKit.parseFamilyCommand("members", ["remove", "src/a.ts"]), {
        scopePrefix: "workspace",
        sub: "remove",
        rest: ["src/a.ts"],
        actionName: "workspace.members.remove",
        params: { file: "src/a.ts" },
    });
    assert.deepEqual(
        ClientKit.parseFamilyCommand("mcp", ["complete", "github:///prompts/review", "repo=plurnk", "org=possum"]),
        {
            scopePrefix: "workspace",
            sub: "complete",
            rest: ["github:///prompts/review", "repo=plurnk", "org=possum"],
            actionName: "workspace.mcp.complete",
            params: {
                server: "github",
                ref: { type: "ref/prompt", name: "review" },
                argument: { name: "repo", value: "plurnk" },
                context: { arguments: { org: "possum" } },
            },
        },
    );
    assert.deepEqual(ClientKit.parseFamilyCommand("mcp", ["oauth", "github"]), {
        scopePrefix: "workspace",
        sub: "oauth",
        rest: ["github"],
        actionName: "workspace.mcp.oauth.begin",
        params: { alias: "github", redirectUrl: "http://127.0.0.1/callback" },
    });
    assert.deepEqual(
        ClientKit.parseFamilyCommand("mcp", ["oauth", "github", "http://127.0.0.1:9999/cb?code=1&state=xyz"]),
        {
            scopePrefix: "workspace",
            sub: "oauth",
            rest: ["github", "http://127.0.0.1:9999/cb?code=1&state=xyz"],
            actionName: "workspace.mcp.oauth.complete",
            params: { alias: "github", callbackUrl: "http://127.0.0.1:9999/cb?code=1&state=xyz" },
        },
    );
    assert.deepEqual(ClientKit.parseFamilyCommand("mcp", ["skills", "github", "triage"]), {
        scopePrefix: "workspace",
        sub: "skills",
        rest: ["github", "triage"],
        actionName: "workspace.mcp.skills",
        params: { server: "github", skill: "triage" },
    });
    assert.deepEqual(ClientKit.parseFamilyCommand("env", ["set", "FOO=bar"]), {
        scopePrefix: "session",
        sub: "replace",
        rest: ["FOO=bar"],
        actionName: "session.env.replace",
        params: { alias: "FOO", value: "bar" },
    });
    assert.deepEqual(ClientKit.parseFamilyCommand("env", ["unset", "FOO"]), {
        scopePrefix: "session",
        sub: "remove",
        rest: ["FOO"],
        actionName: "session.env.remove",
        params: { alias: "FOO" },
    });
    assert.deepEqual(ClientKit.parseFamilyCommand("personas", ["discover", "--source", "./personas"]), {
        scopePrefix: "workspace",
        sub: "discover",
        rest: ["--source", "./personas"],
        actionName: "workspace.personas.discover",
        params: { source: "./personas" },
    });
    assert.deepEqual(
        ClientKit.parseFamilyCommand("personas", ["add", "reviewer", "--model", "fast", "--effort", "high", "Review code", "Check invariants."]),
        {
            scopePrefix: "workspace",
            sub: "add",
            rest: ["reviewer", "--model", "fast", "--effort", "high", "Review code", "Check invariants."],
            actionName: "workspace.personas.add",
            params: {
                alias: "reviewer",
                description: "Review code",
                body: "Check invariants.",
                model: "fast",
                effort: "high",
            },
        },
    );
    assert.deepEqual(ClientKit.parseFamilyCommand("skills", ["add", "--ref", "main", "my-skill", "https://example.com/repo.git"]), {
        scopePrefix: "workspace",
        sub: "add",
        rest: ["--ref", "main", "my-skill", "https://example.com/repo.git"],
        actionName: "workspace.skills.add",
        params: { alias: "my-skill", source: "https://example.com/repo.git", ref: "main" },
    });
    assert.deepEqual(ClientKit.parseFamilyCommand("schedule", ["run", "daily"]), {
        scopePrefix: "workspace",
        sub: "run",
        rest: ["daily"],
        actionName: "workspace.schedule.run",
        params: { alias: "daily" },
    });
    assert.deepEqual(ClientKit.parseFamilyCommand("schedule", ["done", "todo-1"]), {
        scopePrefix: "workspace",
        sub: "status",
        rest: ["todo-1"],
        actionName: "workspace.schedule.status",
        params: { alias: "todo-1", status: "done" },
    });
    assert.deepEqual(
        ClientKit.parseFamilyCommand("schedule", [
            "add",
            "sync",
            "--rule",
            "+15m",
            "--run",
            '[{"server":"plurnk","tool":"sh","arguments":{"text":"echo hi"}}]',
        ]),
        {
            scopePrefix: "workspace",
            sub: "add",
            rest: ["sync", "--rule", "+15m", "--run", '[{"server":"plurnk","tool":"sh","arguments":{"text":"echo hi"}}]'],
            actionName: "workspace.schedule.add",
            params: {
                alias: "sync",
                rule: "+15m",
                run: [{ server: "plurnk", tool: "sh", arguments: { text: "echo hi" } }],
            },
        },
    );
    assert.deepEqual(ClientKit.parseFamilyCommand("mcp", ["add", "local", "--command", "npx", "--arg", "-y", "--arg", "srv", "--env", "API=1"]), {
        scopePrefix: "workspace",
        sub: "add",
        rest: ["local", "--command", "npx", "--arg", "-y", "--arg", "srv", "--env", "API=1"],
        actionName: "workspace.mcp.add",
        params: { alias: "local", type: "stdio", command: "npx", args: ["-y", "srv"], env: { API: "1" } },
    });
    assert.deepEqual(ClientKit.parseFamilyCommand("mcp", ["skills", "gitea", "triage"]), {
        scopePrefix: "workspace",
        sub: "skills",
        rest: ["gitea", "triage"],
        actionName: "workspace.mcp.skills",
        params: { server: "gitea", skill: "triage" },
    });
    assert.deepEqual(ClientKit.parseFamilyCommand("mcp", ["complete", "gitea", "--prompt", "review", "--name", "repo", "--value", "plurnk"]), {
        scopePrefix: "workspace",
        sub: "complete",
        rest: ["gitea", "--prompt", "review", "--name", "repo", "--value", "plurnk"],
        actionName: "workspace.mcp.complete",
        params: { server: "gitea", ref: { type: "ref/prompt", name: "review" }, argument: { name: "repo", value: "plurnk" } },
    });
    assert.deepEqual(ClientKit.parseFamilyCommand("members", ["add", "src/**", "!dist/**"]), {
        scopePrefix: "workspace",
        sub: "add",
        rest: ["src/**", "!dist/**"],
        actionName: "workspace.members.add",
        params: { files: ["src/**", "!dist/**"] },
    });
    assert.deepEqual(ClientKit.parseFamilyCommand("members", ["remove", "src/**"]), {
        scopePrefix: "workspace",
        sub: "remove",
        rest: ["src/**"],
        actionName: "workspace.members.remove",
        params: { file: "src/**" },
    });
    assert.equal(ClientKit.formatFamilyRows("mcp", { definitions: [] }), "mcp: none\n");
    assert.equal(
        ClientKit.formatFamilyRows("mcp", {
            definitions: [{ alias: "sourcecheck", state: "disabled", definition: { type: "stdio", command: "node" }, provenance: { source: "PLURNK_MCP_sourcecheck" } }],
        }),
        "sourcecheck  disabled  stdio  node  source=PLURNK_MCP_sourcecheck\n",
    );
    assert.equal(
        ClientKit.formatFamilyResult("mcp", "workspace.mcp.skills", { server: "gitea" }, { skills: [{ name: "triage", description: "Triage issues" }] }),
        "triage  Triage issues",
    );
    // {§client-collection-browsing} List & discover filter/pagination parsing and footers
    assert.deepEqual(
        ClientKit.parseFamilyCommand("mcp", ["list", "git", "--state", "active", "--origin", "workspace", "--offset", "10", "--limit", "10"]).params,
        { query: "git", state: "active", origin: "workspace", offset: 10, limit: 10 },
    );
    assert.deepEqual(
        ClientKit.parseFamilyCommand("mcp", ["--query=git", "--limit=10"]),
        {
            scopePrefix: "workspace",
            sub: "list",
            rest: ["--query=git", "--limit=10"],
            actionName: "workspace.mcp.list",
            params: { query: "git", limit: 10 },
        },
    );
    assert.deepEqual(
        ClientKit.parseFamilyCommand("schedule", ["list", "nightly", "--state=active", "--offset=5", "--limit=10"]).params,
        { query: "nightly", state: "active", offset: 5, limit: 10 },
    );
    assert.deepEqual(
        ClientKit.parseFamilyCommand("skills", ["discover", "https://example.com/skills", "sql", "--cursor", "offset:10", "--limit", "10"]).params,
        { source: "https://example.com/skills", query: "sql", cursor: "offset:10", limit: 10 },
    );
    assert.deepEqual(
        ClientKit.parseFamilyCommand("mcp", ["discover", "--limit", "10", "--cursor", "abc"]).params,
        { cursor: "abc", limit: 10 },
    );
    assert.throws(() => ClientKit.parseFamilyCommand("mcp", ["list", "--limit", "101"]), /1 and 100/u);
    assert.throws(() => ClientKit.parseFamilyCommand("mcp", ["list", "--state", "bogus"]), /--state must be one of/u);
    assert.throws(() => ClientKit.parseFamilyCommand("mcp", ["list", "--origin", "bogus"]), /--origin must be one of/u);
    assert.equal(
        ClientKit.formatFamilyRows("mcp", {
            definitions: [{ alias: "github", state: "active", definition: { type: "stdio", command: "npx" } }],
            offset: 10,
            total: 25,
            nextOffset: 11,
        }),
        "github  active  stdio  npx\nShowing 11–11 of 25 (next: --offset 11)\n",
    );
    assert.equal(
        ClientKit.formatFamilyResult("mcp", "workspace.mcp.discover", {}, {
            candidates: [{ alias: "github", summary: "GitHub MCP" }],
            nextCursor: "next-tok",
        }),
        "github  GitHub MCP\nShowing 1 (next: --cursor next-tok)",
    );
    assert.equal(
        ClientKit.formatFamilyResult("skills", "workspace.skills.discover", {}, {
            candidates: [{ alias: "sql-lint", summary: "Lint SQL" }],
            total: 12,
            nextCursor: "offset:1",
        }),
        "sql-lint  Lint SQL\nShowing 1 of 12 (next: --cursor offset:1)",
    );
    assert.equal(ClientKit.expandLearnCommand("hello"), null);
    const projectLearn = ClientKit.expandLearnCommand("/learn deploy staging", { projectRoot: "/work/repo" });
    assert.deepEqual(projectLearn?.ok, true);
    if (projectLearn?.ok) {
        assert.equal(projectLearn.scope, "project");
        assert.match(projectLearn.prompt, /\.agents\/skills\/<name>\/SKILL\.md/u);
        assert.match(projectLearn.prompt, /Focus: deploy staging/u);
    }
    const headlessDefaultLearn = ClientKit.expandLearnCommand("/learn", { projectRoot: null });
    assert.deepEqual(headlessDefaultLearn?.ok, true);
    if (headlessDefaultLearn?.ok) {
        assert.equal(headlessDefaultLearn.scope, "plurnk");
        assert.match(headlessDefaultLearn.prompt, /plurnk\/skills\/<name>\/SKILL\.md/u);
    }
    const headlessProjectRefusal = ClientKit.expandLearnCommand("/learn --scope project", { projectRoot: null });
    assert.deepEqual(headlessProjectRefusal?.ok, false);
});
