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

test("{§client-family-commands} parseFamilyCommand and formatFamilyRows handle streamable-http MCP flags/secrets/skills and persona scopes/visibility/outputSchema", () => {
    // Streamable HTTP with literal bearer auto-promoted into encrypted secrets
    assert.deepEqual(
        ClientKit.parseFamilyCommand("mcp", [
            "add",
            "api",
            "--url",
            "https://mcp.example.com/v1",
            "--header",
            "X-Tenant: possum",
            "--bearer",
            "sk-live-secret",
            "--skill",
            "triage",
        ]).params,
        {
            alias: "api",
            type: "streamable-http",
            url: "https://mcp.example.com/v1",
            headers: { "X-Tenant": "possum" },
            authorization: { type: "bearer", token: "${MCP_BEARER_TOKEN}" },
            plurnkSkills: ["triage"],
            secrets: { MCP_BEARER_TOKEN: "sk-live-secret" },
        },
    );

    // Streamable HTTP with ${ENV_VAR} bearer + explicit --secret + sha256-pinned --skill
    const digest = "a".repeat(64);
    assert.deepEqual(
        ClientKit.parseFamilyCommand("mcp", [
            "replace",
            "api",
            "https://mcp.example.com/v1",
            "--bearer",
            "${API_TOK}",
            "--secret",
            "API_TOK=tok-2",
            "--skill",
            `triage@${digest}`,
        ]).params,
        {
            alias: "api",
            type: "streamable-http",
            url: "https://mcp.example.com/v1",
            authorization: { type: "bearer", token: "${API_TOK}" },
            plurnkSkills: { triage: { sha256: digest } },
            secrets: { API_TOK: "tok-2" },
        },
    );

    // API-key auth with custom header & --no-skills
    assert.deepEqual(
        ClientKit.parseFamilyCommand("mcp", [
            "add",
            "search",
            "https://search.example.com/mcp",
            "--api-key",
            "k-123",
            "--api-key-header",
            "X-Search-Key",
            "--no-skills",
        ]).params,
        {
            alias: "search",
            type: "streamable-http",
            url: "https://search.example.com/mcp",
            headers: { "X-Search-Key": "${MCP_API_KEY}" },
            plurnkSkills: [],
            secrets: { MCP_API_KEY: "k-123" },
        },
    );

    // WAG and OAuth and client-credentials modes
    assert.deepEqual(
        ClientKit.parseFamilyCommand("mcp", [
            "add",
            "corp",
            "--url=https://corp.example.com/mcp",
            "--wag",
            "--issuer=https://id.example.com",
            "--audience=https://corp.example.com",
            "--oauth-scope=mcp:tools",
        ]).params,
        {
            alias: "corp",
            type: "streamable-http",
            url: "https://corp.example.com/mcp",
            authorization: {
                type: "wag",
                issuer: "https://id.example.com",
                audience: "https://corp.example.com",
                scope: "mcp:tools",
            },
        },
    );
    assert.deepEqual(
        ClientKit.parseFamilyCommand("mcp", [
            "add",
            "m2m",
            "https://m2m.example.com/mcp",
            "--auth",
            "client-credentials",
            "--client-id",
            "cid-1",
            "--client-secret",
            "csec-1",
        ]).params,
        {
            alias: "m2m",
            type: "streamable-http",
            url: "https://m2m.example.com/mcp",
            authorization: {
                type: "client-credentials",
                clientId: "cid-1",
                clientSecret: "${MCP_CLIENT_SECRET}",
            },
            secrets: { MCP_CLIENT_SECRET: "csec-1" },
        },
    );

    // Stdio --cwd and HTTP flag rejection on stdio
    assert.equal(
        ClientKit.parseFamilyCommand("mcp", ["add", "local", "--command", "node", "--cwd", "/srv/app"]).params.cwd,
        "/srv/app",
    );
    assert.throws(
        () => ClientKit.parseFamilyCommand("mcp", ["add", "local", "--command", "node", "--bearer", "tok"]),
        /Streamable HTTP/u,
    );

    // Personas --scopes, --visibility, --output-schema
    assert.deepEqual(
        ClientKit.parseFamilyCommand("personas", [
            "add",
            "tutor",
            "--description",
            "Math tutor",
            "--body",
            "Guide step by step.",
            "--visibility",
            "actor",
            "--scopes",
            "files:read,mcp:search",
            "--output-schema",
            '{"type":"object","required":["hint"]}',
        ]).params,
        {
            alias: "tutor",
            description: "Math tutor",
            body: "Guide step by step.",
            visibility: "actor",
            scopes: ["files:read", "mcp:search"],
            outputSchema: { type: "object", required: ["hint"] },
        },
    );
    // Zero-I/O scopes via "" or "[]"
    assert.deepEqual(
        ClientKit.parseFamilyCommand("personas", ["add", "pure", "--description", "Pure", "--body", "No IO", "--scopes", ""]).params.scopes,
        [],
    );
    assert.deepEqual(
        ClientKit.parseFamilyCommand("personas", ["replace", "pure", "--scopes", "none", "--visibility", "none", "--output-schema", "none"]).params,
        { alias: "pure" },
    );
    assert.throws(
        () => ClientKit.parseFamilyCommand("personas", ["add", "bad", "--scopes", "bogus:token"]),
        /Invalid --scopes capability token/u,
    );
    assert.throws(
        () => ClientKit.parseFamilyCommand("personas", ["add", "bad", "--visibility", "public"]),
        /expected 'workspace' or 'actor'/u,
    );
    assert.throws(
        () => ClientKit.parseFamilyCommand("personas", ["add", "bad", "--output-schema", "@schema.json"]),
        /local file reference/u,
    );

    // formatFamilyRows projects visibility, scopes, and outputSchema
    assert.equal(
        ClientKit.formatFamilyRows("personas", {
            definitions: [
                {
                    alias: "tutor",
                    state: "active",
                    definition: {
                        description: "Math tutor",
                        model: "fast",
                        effort: "medium",
                        visibility: "actor",
                        scopes: ["files:read"],
                        outputSchema: { type: "object" },
                    },
                },
                {
                    alias: "isolated",
                    state: "active",
                    detail: {
                        description: "Zero IO",
                        scopes: [],
                    },
                },
            ],
        }),
        "tutor  active  Math tutor  model=fast  effort=medium  visibility=actor  scopes=files:read  outputSchema\nisolated  active  Zero IO  scopes=[]\n",
    );
});

test("{§client-actors-command} parseActorsCommand and formatActorsResult translate SCIM 2.0 workspace actor roster and admission policy commands", () => {
    assert.deepEqual(ClientKit.parseActorsCommand([]), {
        sub: "list",
        actionName: "workspace.actors.list",
        params: {},
    });
    assert.deepEqual(ClientKit.parseActorsCommand(["--all"]), {
        sub: "list",
        actionName: "workspace.actors.list",
        params: { includeInactive: true },
    });
    assert.deepEqual(
        ClientKit.parseActorsCommand([
            "set",
            "kid-1",
            "--handle",
            "maya",
            "--name",
            "Maya",
            "--email",
            "maya@example.com",
            "--role",
            "student",
            "--tz",
            "America/Indiana/Indianapolis",
            "--active",
        ]),
        {
            sub: "set",
            actionName: "workspace.actors.set",
            params: {
                actor: {
                    id: "kid-1",
                    userName: "maya",
                    displayName: "Maya",
                    emails: [{ value: "maya@example.com", primary: true }],
                    roles: [{ value: "student" }],
                    timezone: "America/Indiana/Indianapolis",
                    active: true,
                },
                merge: true,
            },
        },
    );
    assert.deepEqual(ClientKit.parseActorsCommand(["remove", "kid-1"]), {
        sub: "remove",
        actionName: "workspace.actors.remove",
        params: { id: "kid-1" },
    });
    assert.deepEqual(ClientKit.parseActorsCommand(["policy"]), {
        sub: "policy.get",
        actionName: "workspace.actors.list",
        params: {},
    });
    assert.deepEqual(ClientKit.parseActorsCommand(["policy", "closed"]), {
        sub: "policy.set",
        actionName: "workspace.config.set",
        params: { key: "PLURNK_ACTORS_POLICY", value: "closed" },
    });
    assert.deepEqual(ClientKit.parseActorsCommand(["policy", "default"]), {
        sub: "policy.unset",
        actionName: "workspace.config.unset",
        params: { key: "PLURNK_ACTORS_POLICY" },
    });
    assert.equal(
        ClientKit.formatActorsResult("list", {}, {
            policy: "closed",
            actors: [
                {
                    id: "kid-1",
                    userName: "maya",
                    displayName: "Maya",
                    active: true,
                    roles: [{ value: "student" }],
                    timezone: "America/Indiana/Indianapolis",
                },
            ],
        }),
        "policy: closed\nkid-1  @maya  active  Maya  roles=student  tz=America/Indiana/Indianapolis",
    );
    assert.equal(ClientKit.formatActorsResult("remove", { id: "kid-1" }, { id: "kid-1", removed: true }), "kid-1  removed");
});

test("{§client-config-and-entry-commands} Stage-2 remote config and zero-token /read and /find parsers and formatters", () => {
    assert.equal(ClientKit.isStage2ConfigInvocation([]), false);
    assert.equal(ClientKit.isStage2ConfigInvocation(["model"]), false);
    assert.equal(ClientKit.isStage2ConfigInvocation(["model", "fast"]), false);
    assert.equal(ClientKit.isStage2ConfigInvocation(["--scope", "service", "list"]), true);
    assert.equal(ClientKit.isStage2ConfigInvocation(["PLURNK_ACTORS_POLICY=closed"]), true);
    assert.equal(ClientKit.isStage2ConfigInvocation(["set", "--secret", "OPENAI_API_KEY", "sk-1"]), true);

    const setSecret = ClientKit.parseStage2ConfigCommand(["--scope", "service", "set", "--secret", "OPENAI_API_KEY=sk-1"]);
    assert.deepEqual(setSecret, {
        scope: "service",
        sub: "set",
        actionName: "service.config.set",
        params: { key: "OPENAI_API_KEY", value: "sk-1", secret: true },
    });
    assert.equal(ClientKit.formatStage2ConfigResult(setSecret, { entry: { secret: true } }), "OPENAI_API_KEY = <secret>  (service)");
    assert.throws(
        () => ClientKit.parseStage2ConfigCommand(["--scope", "session", "set", "--secret", "FOO=bar"]),
        /does not store secrets/u,
    );

    const listCmd = ClientKit.parseStage2ConfigCommand(["list"]);
    assert.equal(
        ClientKit.formatStage2ConfigResult(listCmd, {
            entries: [
                { key: "PLURNK_MODEL", value: "fast", origin: "default", secret: false },
                { key: "PLURNK_ACTORS_POLICY", value: "closed", origin: "workspace", secret: false },
                { key: "API_TOKEN", value: "", configured: true, origin: "service", secret: true },
            ],
        }),
        "PLURNK_ACTORS_POLICY = closed  [workspace]\nAPI_TOKEN = <secret>  [service]",
    );

    // /read normalization across L/T/S coordinates, relative files, fragments, and virtual schemes
    assert.deepEqual(ClientKit.parseReadCommand(["1/2/3#stdout"]), {
        actionName: "entry.read",
        target: "log:///1/2/3",
        channel: "stdout",
        params: { target: "log:///1/2/3", channel: "stdout" },
    });
    assert.deepEqual(ClientKit.parseReadCommand(["src/index.ts", "--offset", "10"]), {
        actionName: "entry.read",
        target: "file:///src/index.ts",
        channel: "body",
        offset: 10,
        params: { target: "file:///src/index.ts", channel: "body", offset: 10 },
    });
    assert.equal(
        ClientKit.formatEntryReadResult({
            entry: { channels: { body: { content: "hello world" } } },
        }),
        "hello world",
    );

    // /find routes virtual schemes to entry.find and relative paths to op.exec plurnk.find(...)
    assert.deepEqual(ClientKit.parseFindCommand(["ops://*", "timeout", "--limit", "5"]), {
        actionName: "entry.find",
        path: "ops://*",
        pattern: "timeout",
        limit: 5,
        params: { path: "ops://*", pattern: "timeout", limit: 5 },
    });
    assert.deepEqual(ClientKit.parseFindCommand(["src/**/*.ts", "TODO", "--limit", "20"]), {
        actionName: "op.exec",
        path: "src/**/*.ts",
        pattern: "TODO",
        limit: 20,
        params: {
            text: 'plurnk.find({"path":"src/**/*.ts","pattern":"TODO","range":"1,20"})',
        },
    });
    assert.equal(
        ClientKit.formatEntryFindResult({
            items: [{ uri: "ops://session1/1/1/1", channels: ["body"], matchCount: 2, aside: "find" }],
            total: 3,
            truncated: true,
        }),
        "ops://session1/1/1/1  #body  matches=2  — find\n(showing 1 of 3)",
    );
});

test("{§client-family-commands} personas add/replace parses --title and --metadata, supports none reset on replace, and formats row badges (#1814)", () => {
    const added = ClientKit.parseFamilyCommand("personas", [
        "add",
        "gookie",
        "--title",
        "  Gookie Hamster  ",
        "--description",
        "Study buddy",
        "--body",
        "Be kind.",
        "--metadata",
        '{"emoji":"🐹","funishments":{"grade":4}}',
    ]);
    assert.deepEqual(added, {
        scopePrefix: "workspace",
        sub: "add",
        rest: [
            "gookie",
            "--title",
            "  Gookie Hamster  ",
            "--description",
            "Study buddy",
            "--body",
            "Be kind.",
            "--metadata",
            '{"emoji":"🐹","funishments":{"grade":4}}',
        ],
        actionName: "workspace.personas.add",
        params: {
            alias: "gookie",
            title: "Gookie Hamster",
            description: "Study buddy",
            body: "Be kind.",
            metadata: { emoji: "🐹", funishments: { grade: 4 } },
        },
    });

    const cleared = ClientKit.parseFamilyCommand("personas", [
        "replace",
        "gookie",
        "--source",
        "./personas/gookie",
        "--title=none",
        "--metadata=none",
    ]);
    assert.deepEqual(cleared.params, {
        alias: "gookie",
        source: "./personas/gookie",
    });

    assert.throws(
        () => ClientKit.parseFamilyCommand("personas", ["add", "gookie", "./gookie.md", "--title", "none"]),
        /--title none is only valid on `personas replace`/u,
    );
    assert.throws(
        () => ClientKit.parseFamilyCommand("personas", ["add", "gookie", "./gookie.md", "--metadata", "none"]),
        /--metadata none is only valid on `personas replace`/u,
    );
    assert.throws(
        () => ClientKit.parseFamilyCommand("personas", ["add", "gookie", "./gookie.md", "--title", ""]),
        /--title must be a non-empty single-line string/u,
    );
    assert.throws(
        () => ClientKit.parseFamilyCommand("personas", ["add", "gookie", "./gookie.md", "--metadata", "[1,2]"]),
        /--metadata must be a JSON object/u,
    );

    const formatted = ClientKit.formatFamilyRows("personas", {
        definitions: [
            {
                alias: "gookie",
                state: "active",
                definition: {
                    title: "Gookie Hamster",
                    description: "Study buddy",
                    visibility: "actor",
                    metadata: { emoji: "🐹" },
                    skills: ["*", "!danger"],
                    mcp: ["rewards"],
                },
                provenance: { source: "/personas/gookie" },
            },
        ],
    });
    assert.equal(
        formatted,
        'gookie  active  Study buddy  title="Gookie Hamster"  visibility=actor  skills=*,!danger  mcp=rewards  metadata  source=/personas/gookie\n',
    );
});

test("{§client-family-commands} {§client-collection-browsing} session-scoped skills/mcp selection, opt-in posture verbs/filters, and personas --skills/--mcp tokens (#1840)", () => {
    for (const family of ["skills", "mcp"] as const) {
        assert.deepEqual(ClientKit.parseFamilyCommand(family, ["--scope", "session", "list"]), {
            scopePrefix: "session",
            sub: "list",
            rest: [],
            actionName: `session.${family}.list`,
            params: {},
        });
        assert.deepEqual(ClientKit.parseFamilyCommand(family, ["--scope", "session", "enable", "audit-kit"]), {
            scopePrefix: "session",
            sub: "enable",
            rest: ["audit-kit"],
            actionName: `session.${family}.enable`,
            params: { alias: "audit-kit" },
        });
        assert.deepEqual(ClientKit.parseFamilyCommand(family, ["--scope", "session", "disable", "audit-kit"]), {
            scopePrefix: "session",
            sub: "disable",
            rest: ["audit-kit"],
            actionName: `session.${family}.disable`,
            params: { alias: "audit-kit" },
        });
        assert.deepEqual(ClientKit.parseFamilyCommand(family, ["--scope", "session", "remove", "audit-kit"]), {
            scopePrefix: "session",
            sub: "remove",
            rest: ["audit-kit"],
            actionName: `session.${family}.remove`,
            params: { alias: "audit-kit" },
        });
        for (const forbidden of ["add", "replace", "opt-in", "discover"]) {
            assert.throws(
                () => ClientKit.parseFamilyCommand(family, ["--scope", "session", forbidden, "audit-kit"]),
                /supports list, enable, disable, and remove/u,
            );
        }
    }

    assert.deepEqual(ClientKit.parseFamilyCommand("skills", ["opt-in", "audit-kit"]), {
        scopePrefix: "workspace",
        sub: "disable",
        rest: ["audit-kit"],
        actionName: "workspace.skills.disable",
        params: { alias: "audit-kit", posture: "opt-in" },
    });
    assert.deepEqual(ClientKit.parseFamilyCommand("mcp", ["disable", "--opt-in", "github"]), {
        scopePrefix: "workspace",
        sub: "disable",
        rest: ["--opt-in", "github"],
        actionName: "workspace.mcp.disable",
        params: { alias: "github", posture: "opt-in" },
    });
    assert.deepEqual(ClientKit.parseFamilyCommand("schedule", ["opt-in", "nightly"]), {
        scopePrefix: "workspace",
        sub: "disable",
        rest: ["nightly"],
        actionName: "workspace.schedule.disable",
        params: { alias: "nightly", posture: "opt-in" },
    });
    assert.deepEqual(ClientKit.parseFamilyCommand("skills", ["add", "--opt-in", "audit-kit", "./skills/audit-kit"]), {
        scopePrefix: "workspace",
        sub: "add",
        rest: ["--opt-in", "audit-kit", "./skills/audit-kit"],
        actionName: "workspace.skills.add",
        params: { alias: "audit-kit", source: "./skills/audit-kit", posture: "opt-in" },
    });
    assert.deepEqual(ClientKit.parseFamilyCommand("mcp", ["list", "--posture", "opt-in"]), {
        scopePrefix: "workspace",
        sub: "list",
        rest: ["--posture", "opt-in"],
        actionName: "workspace.mcp.list",
        params: { posture: "opt-in" },
    });
    assert.throws(
        () => ClientKit.parseFamilyCommand("skills", ["add", "--opt-in", "--active", "a", "./a"]),
        /Cannot combine --opt-in and --active/u,
    );
    assert.throws(
        () => ClientKit.parseFamilyCommand("skills", ["add", "--opt-in", "--posture", "active", "a", "./a"]),
        /Cannot combine --opt-in and --active/u,
    );
    assert.throws(
        () => ClientKit.parseFamilyCommand("skills", ["add", "--posture", "bogus", "a", "./a"]),
        /Invalid --posture 'bogus'; expected 'active' or 'opt-in'/u,
    );
    assert.throws(
        () => ClientKit.parseFamilyCommand("mcp", ["disable", "--opt-in", "--posture", "disabled", "github"]),
        /Cannot combine --opt-in and --posture disabled/u,
    );
    assert.throws(
        () => ClientKit.parseFamilyCommand("mcp", ["disable", "--posture", "active", "github"]),
        /Invalid --posture 'active' on disable; expected 'disabled' or 'opt-in'/u,
    );

    // Ergonomic --posture aliases across mcp (stdio & http), skills, personas, and env (#1853)
    assert.deepEqual(ClientKit.parseFamilyCommand("mcp", ["add", "local", "node", "srv.js", "--posture", "opt-in"]).params, {
        alias: "local",
        type: "stdio",
        command: "node",
        args: ["srv.js"],
        posture: "opt-in",
    });
    assert.deepEqual(ClientKit.parseFamilyCommand("mcp", ["replace", "api", "https://mcp.example.com", "--posture=active"]).params, {
        alias: "api",
        type: "streamable-http",
        url: "https://mcp.example.com",
        posture: "active",
    });
    assert.deepEqual(ClientKit.parseFamilyCommand("skills", ["replace", "audit-kit", "./skills/audit-kit", "--posture=opt-in"]).params, {
        alias: "audit-kit",
        source: "./skills/audit-kit",
        posture: "opt-in",
    });
    assert.deepEqual(ClientKit.parseFamilyCommand("personas", ["add", "auditor", "./personas/auditor", "--posture", "active"]).params, {
        alias: "auditor",
        source: "./personas/auditor",
        posture: "active",
    });
    assert.deepEqual(ClientKit.parseFamilyCommand("env", ["--scope", "workspace", "set", "--posture", "opt-in", "API_URL=https://x.test"]).params, {
        alias: "API_URL",
        value: "https://x.test",
        posture: "opt-in",
    });
    assert.deepEqual(ClientKit.parseFamilyCommand("mcp", ["disable", "--posture", "opt-in", "github"]).params, {
        alias: "github",
        posture: "opt-in",
    });
    assert.deepEqual(ClientKit.parseFamilyCommand("skills", ["disable", "--posture=disabled", "audit-kit"]).params, {
        alias: "audit-kit",
        posture: "disabled",
    });

    const personaAdded = ClientKit.parseFamilyCommand("personas", [
        "add",
        "--opt-in",
        "auditor",
        "./personas/auditor",
        "--skills",
        "*,!danger",
        "--mcp=gitea,rewards",
    ]);
    assert.deepEqual(personaAdded.params, {
        alias: "auditor",
        source: "./personas/auditor",
        posture: "opt-in",
        skills: ["*", "!danger"],
        mcp: ["gitea", "rewards"],
    });
    const personaCleared = ClientKit.parseFamilyCommand("personas", [
        "replace",
        "auditor",
        "./personas/auditor",
        "--skills=none",
        "--mcp",
        "none",
    ]);
    assert.deepEqual(personaCleared.params, {
        alias: "auditor",
        source: "./personas/auditor",
    });
    assert.throws(
        () => ClientKit.parseFamilyCommand("personas", ["add", "auditor", "./p", "--skills", "none"]),
        /--skills none is only valid on `personas replace`/u,
    );
    assert.throws(
        () => ClientKit.parseFamilyCommand("personas", ["add", "auditor", "./p", "--mcp", "!*"]),
        /Invalid --mcp selector/u,
    );

    assert.equal(
        ClientKit.formatFamilyRows("skills", {
            definitions: [
                {
                    alias: "audit-kit",
                    state: "disabled",
                    posture: "opt-in",
                    origin: "host",
                    definition: { source: "/opt/skills/audit-kit" },
                },
            ],
        }),
        "audit-kit  opt-in  /opt/skills/audit-kit\n",
    );
});
