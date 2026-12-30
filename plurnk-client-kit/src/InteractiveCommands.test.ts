import test from "node:test";
import assert from "node:assert/strict";
import {
    FAMILY_SUBCOMMANDS_BY_FAMILY,
    INTERACTIVE_COMMANDS,
    buildPromptBlocks,
    classifyComposerInput,
    completeInteractiveCommand,
    formatShellTurnPrompt,
    formatVersionReport,
    longestCommonPrefix,
} from "./InteractiveCommands.ts";

test("{§contract-representations} {§client-interactive-commands} completeInteractiveCommand enforces 1:1 Term/Web slash-command, model-effort, family-alias, and folder-scoped completion", () => {
    const snapshot = {
        projectRoot: null,
        models: ["fast", "anthropic/claude-opus-4-6"],
        efforts: ["low", "medium"],
        effortsForModel: (selector: string) =>
            selector === "anthropic/claude-opus-4-6" ? ["adaptive", "high", "max"] : null,
        personas: ["none", "reviewer"],
        familyAliases: { mcp: ["github", "gitea"], env: ["API_URL"], schedule: ["nightly", "deploy-macro"], members: ["src/a.ts"] },
        sessionNames: ["session1", "audit"],
        workspaceNames: ["workspace1", "main"],
        pendingGateIds: ["a1b2c3d4"],
        loopSequences: ["1", "2"],
        skills: [{ name: "triage", description: "Triage bug reports" }],
        mcpTools: { gitea: ["list_issues", "issue_write"], github: ["search_repos"] },
        actorIds: ["alice", "bob"],
        advertisedCommands: [{ name: "github:triage", description: "MCP prompt" }],
        promptSuggestions: ["Run the test suite"],
    };

    assert.deepEqual(completeInteractiveCommand("", snapshot).suggestions.map((s) => s.value), [
        "Run the test suite",
    ]);

    // Web omits term-only commands (/quit, /editor, /import, /script, /login) while keeping /logout and /model
    const webRoot = completeInteractiveCommand("/", { ...snapshot, surface: "web" });
    assert.ok(!webRoot.suggestions.some((s) => s.value === "/quit"));
    assert.ok(!webRoot.suggestions.some((s) => s.value === "/script"));
    assert.ok(webRoot.suggestions.some((s) => s.value === "/logout"));
    assert.ok(webRoot.suggestions.some((s) => s.value === "/version"));
    assert.equal(
        completeInteractiveCommand("/ver", snapshot).suggestions[0]?.trailingSpace,
        false,
    );
    assert.equal(
        formatVersionReport({ clientName: "@plurnk/plurnk", clientVersion: "14.3.0", daemonVersion: "14.6.0" }),
        "@plurnk/plurnk 14.3.0 · @plurnk/plurnk-service 14.6.0",
    );
    assert.equal(
        formatVersionReport({ clientName: "@plurnk/plurnk-web", clientVersion: "14.3.0", daemonVersion: null }),
        "@plurnk/plurnk-web 14.3.0 · @plurnk/plurnk-service disconnected",
    );
    assert.ok(webRoot.suggestions.some((s) => s.value === "/model"));
    assert.ok(webRoot.suggestions.some((s) => s.value === "/github:triage"));

    const termRoot = completeInteractiveCommand("/qu", { ...snapshot, surface: "term" });
    assert.deepEqual(termRoot.suggestions.map((s) => s.value), ["/quit"]);

    // Selector-scoped /model <selector> <effort>
    assert.deepEqual(
        completeInteractiveCommand("/model anthropic/claude-opus-4-6 ", snapshot).suggestions.map((s) => s.value),
        ["adaptive", "high", "max"],
    );
    assert.deepEqual(
        completeInteractiveCommand("/model fast ", snapshot).suggestions.map((s) => s.value),
        ["low", "medium"],
    );

    // /child prepends inherit
    assert.deepEqual(
        completeInteractiveCommand("/child ", snapshot).suggestions.map((s) => s.value),
        ["inherit", "fast", "anthropic/claude-opus-4-6"],
    );

    // /mode completes PROPOSAL_POLICIES
    assert.deepEqual(
        completeInteractiveCommand("/mode ", snapshot).suggestions.map((s) => s.value),
        ["review", "accept", "reject"],
    );

    // Headless workspace (/learn --scope) suggests only plurnk; project-backed suggests project & plurnk
    assert.deepEqual(
        completeInteractiveCommand("/learn --scope ", snapshot).suggestions.map((s) => s.value),
        ["plurnk"],
    );
    assert.deepEqual(
        completeInteractiveCommand("/learn --scope ", { ...snapshot, projectRoot: "/repo" }).suggestions.map((s) => s.value),
        ["project", "plurnk"],
    );

    // Family subcommands & aliases (members omits replace; web env omits import)
    assert.ok(!FAMILY_SUBCOMMANDS_BY_FAMILY.members.some((s) => s.value === "replace"));
    assert.ok(
        !completeInteractiveCommand("/env ", { ...snapshot, surface: "web" }).suggestions.some(
            (s) => s.value === "import",
        ),
    );
    assert.deepEqual(
        completeInteractiveCommand("/mcp oauth g", snapshot).suggestions.map((s) => s.value),
        ["github", "gitea"],
    );
    assert.deepEqual(
        completeInteractiveCommand("/mcp --scope ", snapshot).suggestions.map((s) => s.value),
        ["session", "workspace", "service"],
    );
    assert.deepEqual(
        completeInteractiveCommand("/skills --scope ", snapshot).suggestions.map((s) => s.value),
        ["session", "workspace", "service"],
    );
    assert.deepEqual(
        completeInteractiveCommand("/mcp --scope session ", snapshot).suggestions.map((s) => s.value),
        ["list", "enable", "disable", "remove"],
    );
    assert.deepEqual(
        completeInteractiveCommand("/skills --scope session ", snapshot).suggestions.map((s) => s.value),
        ["list", "enable", "disable", "remove"],
    );
    assert.deepEqual(
        completeInteractiveCommand("/mcp opt-in g", snapshot).suggestions.map((s) => s.value),
        ["github", "gitea"],
    );
    assert.deepEqual(
        completeInteractiveCommand("/mcp secrets ", snapshot).suggestions.map((s) => s.value),
        ["list", "set", "unset"],
    );
    assert.deepEqual(
        completeInteractiveCommand("/mcp --scope service secrets set g", snapshot).suggestions.map((s) => s.value),
        ["github", "gitea"],
    );
    assert.deepEqual(
        completeInteractiveCommand("/env --scope workspace unset ", snapshot).suggestions.map((s) => s.value),
        ["API_URL"],
    );
    assert.ok(FAMILY_SUBCOMMANDS_BY_FAMILY.schedule.some((s) => s.value === "show"));
    assert.ok(FAMILY_SUBCOMMANDS_BY_FAMILY.schedule.some((s) => s.value === "inspect"));
    assert.deepEqual(
        completeInteractiveCommand("/schedule show ", snapshot).suggestions.map((s) => s.value),
        ["nightly", "deploy-macro"],
    );
    assert.deepEqual(
        completeInteractiveCommand("/schedule inspect d", snapshot).suggestions.map((s) => s.value),
        ["deploy-macro"],
    );
    assert.deepEqual(
        completeInteractiveCommand("/schedule replace n", snapshot).suggestions.map((s) => s.value),
        ["nightly"],
    );
    assert.equal(
        completeInteractiveCommand("/schedule replace n", snapshot).suggestions[0]?.trailingSpace,
        true,
    );
    assert.deepEqual(
        completeInteractiveCommand("/mcp show ", snapshot).suggestions,
        [],
    );
    assert.deepEqual(
        completeInteractiveCommand("/members replace ", snapshot).suggestions,
        [],
    );
    assert.deepEqual(
        completeInteractiveCommand("/schedule add deploy --m", snapshot).suggestions.map((s) => s.value),
        ["--manual"],
    );
    assert.deepEqual(
        completeInteractiveCommand("/schedule replace deploy --manual --st", snapshot).suggestions.map((s) => s.value),
        ["--sticky", "--step"],
    );
    assert.deepEqual(
        completeInteractiveCommand("/schedule replace deploy --manual --st", snapshot).suggestions.map((s) => s.trailingSpace),
        [false, true],
    );

    // {§client-collection-browsing} List, discover, and /models option completion
    assert.deepEqual(
        completeInteractiveCommand("/mcp list --s", snapshot).suggestions.map((s) => s.value),
        ["--state"],
    );
    assert.deepEqual(
        completeInteractiveCommand("/mcp list --state a", snapshot).suggestions.map((s) => s.value),
        ["active", "authorization-required"],
    );
    assert.deepEqual(
        completeInteractiveCommand("/env --scope workspace list --origin ", snapshot).suggestions.map((s) => s.value),
        ["host", "service", "workspace", "session"],
    );
    assert.deepEqual(
        completeInteractiveCommand("/mcp list --posture ", snapshot).suggestions.map((s) => s.value),
        ["opt-in"],
    );
    assert.deepEqual(
        completeInteractiveCommand("/mcp add srv --posture ", snapshot).suggestions.map((s) => s.value),
        ["active", "opt-in"],
    );
    assert.deepEqual(
        completeInteractiveCommand("/mcp disable github --posture ", snapshot).suggestions.map((s) => s.value),
        ["disabled", "opt-in"],
    );
    assert.deepEqual(
        completeInteractiveCommand("/mcp --scope ", snapshot).suggestions.map((s) => s.value),
        ["session", "workspace", "service"],
    );
    assert.deepEqual(
        completeInteractiveCommand("/env --scope ", snapshot).suggestions.map((s) => s.value),
        ["session", "workspace", "service"],
    );
    assert.deepEqual(
        completeInteractiveCommand("/skills discover --", snapshot).suggestions.map((s) => s.value),
        ["--source", "--query", "--cursor", "--limit"],
    );
    assert.deepEqual(
        completeInteractiveCommand("/models --", snapshot).suggestions.map((s) => s.value),
        ["--provider", "--sort", "--min-cost", "--max-cost", "--all", "--offset", "--limit"],
    );
    assert.deepEqual(
        completeInteractiveCommand("/models --sort ", snapshot).suggestions.map((s) => s.value),
        ["selector", "cost-asc", "cost-desc", "context-desc"],
    );

    // Gates, loops, sessions, workspaces, personas, skills, DSL ops
    assert.deepEqual(
        completeInteractiveCommand("/approve ", snapshot).suggestions.map((s) => s.value),
        ["@a1b2c3d4"],
    );
    assert.deepEqual(
        completeInteractiveCommand("/loop ", snapshot).suggestions.map((s) => s.value),
        ["1", "2"],
    );
    assert.deepEqual(
        completeInteractiveCommand("/session a", snapshot).suggestions.map((s) => s.value),
        ["archive", "audit"],
    );
    assert.deepEqual(
        completeInteractiveCommand("/session unarchive ", { ...snapshot, archivedSessionNames: ["old-sess"] }).suggestions.map((s) => s.value),
        ["old-sess"],
    );
    assert.deepEqual(
        completeInteractiveCommand("/sessions --", snapshot).suggestions.map((s) => s.value),
        ["--archived"],
    );
    assert.deepEqual(
        completeInteractiveCommand("/workspace m", snapshot).suggestions.map((s) => s.value),
        ["main"],
    );
    assert.deepEqual(
        completeInteractiveCommand("/workspace c", snapshot).suggestions.map((s) => s.value),
        ["create"],
    );
    assert.deepEqual(
        completeInteractiveCommand("/workspaces --", snapshot).suggestions.map((s) => s.value),
        ["--archived"],
    );
    assert.deepEqual(
        completeInteractiveCommand("/copy ", snapshot).suggestions.map((s) => s.value),
        ["code"],
    );
    assert.deepEqual(
        completeInteractiveCommand("/usage --", snapshot).suggestions.map((s) => s.value),
        ["--days", "--tz", "--workspace"],
    );
    assert.deepEqual(
        completeInteractiveCommand("/share --format ", snapshot).suggestions.map((s) => s.value),
        ["sqlite", "digest-tar", "atif"],
    );
    assert.deepEqual(
        completeInteractiveCommand("/persona ", snapshot).suggestions.map((s) => s.value),
        ["none", "reviewer"],
    );
    assert.deepEqual(
        completeInteractiveCommand("/storage ", snapshot).suggestions.map((s) => s.value),
        ["status", "reclaim"],
    );
    assert.deepEqual(
        completeInteractiveCommand("/theme ", snapshot).suggestions.map((s) => s.value),
        ["auto", "dark", "light"],
    );
    assert.deepEqual(
        completeInteractiveCommand("/theme ", { ...snapshot, surface: "web" }).suggestions,
        [],
    );
    assert.deepEqual(
        completeInteractiveCommand("Check $tr", snapshot).suggestions.map((s) => s.value),
        ["$triage"],
    );
    assert.ok(
        completeInteractiveCommand("plurnk.re", snapshot).suggestions.some((s) => s.value === "plurnk.read"),
    );
    assert.ok(
        completeInteractiveCommand("plurnk.sc", snapshot).suggestions.some((s) => s.value === "plurnk.schedule"),
    );
    assert.ok(
        completeInteractiveCommand("plurnk.py", snapshot).suggestions.some((s) => s.value === "plurnk.python3"),
    );
    assert.deepEqual(
        completeInteractiveCommand("gitea.li", snapshot).suggestions.map((s) => s.value),
        ["gitea.list_issues"],
    );
    assert.deepEqual(
        completeInteractiveCommand("await gitea.is", snapshot).suggestions.map((s) => s.value),
        ["await gitea.issue_write"],
    );
    assert.deepEqual(
        completeInteractiveCommand("await gi", snapshot).suggestions.map((s) => s.value),
        ["await gitea.", "await github."],
    );
    assert.deepEqual(
        completeInteractiveCommand(": plurnk.re", snapshot).suggestions,
        [],
    );
    // /actors, /config, /read, /find, /mcp HTTP, and /personas flag completions
    assert.deepEqual(
        completeInteractiveCommand("/actors ", snapshot).suggestions.map((s) => s.value),
        ["list", "set", "remove", "policy"],
    );
    assert.deepEqual(
        completeInteractiveCommand("/actors policy ", snapshot).suggestions.map((s) => s.value),
        ["open", "closed", "default"],
    );
    assert.deepEqual(
        completeInteractiveCommand("/actors set a", snapshot).suggestions.map((s) => s.value),
        ["alice"],
    );
    assert.ok(
        completeInteractiveCommand("/actors set alice --h", snapshot).suggestions.some((s) => s.value === "--handle"),
    );
    assert.deepEqual(
        completeInteractiveCommand("/config --scope ", snapshot).suggestions.map((s) => s.value),
        ["session", "workspace", "service"],
    );
    assert.deepEqual(
        completeInteractiveCommand("/config set --s", snapshot).suggestions.map((s) => s.value),
        ["--secret"],
    );
    assert.ok(
        completeInteractiveCommand("/read op", snapshot).suggestions.some((s) => s.value === "ops://"),
    );
    assert.deepEqual(
        completeInteractiveCommand("/read ops://1 --c", snapshot).suggestions.map((s) => s.value),
        ["--channel"],
    );
    assert.ok(
        completeInteractiveCommand("/find sc", snapshot).suggestions.some((s) => s.value === "schedule:///"),
    );
    assert.deepEqual(
        completeInteractiveCommand("/find ops://* --p", snapshot).suggestions.map((s) => s.value),
        ["--pattern"],
    );
    assert.deepEqual(
        completeInteractiveCommand("/mcp add srv --url https://mcp.example.com --auth ", snapshot).suggestions.map((s) => s.value),
        ["none", "bearer", "api-key", "oauth", "wag", "client-credentials"],
    );
    assert.ok(
        completeInteractiveCommand("/mcp add srv --b", snapshot).suggestions.some((s) => s.value === "--bearer"),
    );
    assert.deepEqual(
        completeInteractiveCommand("/personas add kid --visibility ", snapshot).suggestions.map((s) => s.value),
        ["workspace", "actor"],
    );
    assert.ok(
        completeInteractiveCommand("/personas add kid --sc", snapshot).suggestions.some((s) => s.value === "--scopes"),
    );
    assert.ok(INTERACTIVE_COMMANDS.length >= 44);
});

test("{§client-interactive-commands} {§client-composer-sigils} longestCommonPrefix, classifyComposerInput, and buildPromptBlocks handle code-point prefixes, sigils, direct MCP calls/fences, and inline skills", () => {
    assert.equal(longestCommonPrefix([]), "");
    assert.equal(longestCommonPrefix(["/schedule", "/s", "/session"]), "/s");
    assert.equal(longestCommonPrefix(["🚀alpha", "🚀beta"]), "🚀");

    assert.deepEqual(classifyComposerInput("   "), { kind: "empty" });
    assert.deepEqual(classifyComposerInput("?"), { kind: "help" });
    assert.deepEqual(classifyComposerInput("? check invariants"), { kind: "review", text: "check invariants" });
    assert.deepEqual(classifyComposerInput("..."), { kind: "prompt", text: "..." });
    assert.deepEqual(classifyComposerInput("... keep going"), { kind: "prompt", text: "... keep going" });
    assert.deepEqual(classifyComposerInput(":"), { kind: "literal-empty" });
    assert.deepEqual(classifyComposerInput(":   "), { kind: "literal-empty" });
    assert.deepEqual(classifyComposerInput(": plurnk.find({ path: 'src/**' })"), {
        kind: "literal",
        text: "plurnk.find({ path: 'src/**' })",
    });
    assert.deepEqual(classifyComposerInput(": /schedule run nightly"), {
        kind: "literal",
        text: "/schedule run nightly",
    });
    assert.deepEqual(classifyComposerInput(":)"), {
        kind: "prompt",
        text: ":)",
    });
    assert.deepEqual(classifyComposerInput("plurnk.find({ path: 'src/**' })"), {
        kind: "statement",
        text: "plurnk.find({ path: 'src/**' })",
    });
    assert.deepEqual(classifyComposerInput("await plurnk.read({ path: 'README.md' })"), {
        kind: "statement",
        text: "await plurnk.read({ path: 'README.md' })",
    });
    assert.deepEqual(
        classifyComposerInput("gitea.list_issues({ owner: 'plurnk' })", { mcpServers: ["gitea"] }),
        {
            kind: "statement",
            text: "gitea.list_issues({ owner: 'plurnk' })",
        },
    );
    assert.deepEqual(
        classifyComposerInput('await gitea["issue-read"]({ id: 1 })', { mcpServers: new Set(["gitea"]) }),
        {
            kind: "statement",
            text: 'await gitea["issue-read"]({ id: 1 })',
        },
    );
    // Unknown server alias stays an ordinary prompt so English prose like `app.listen(3000)` never misfires
    assert.deepEqual(
        classifyComposerInput("gitea.list_issues({ owner: 'plurnk' })", { mcpServers: [] }),
        {
            kind: "prompt",
            text: "gitea.list_issues({ owner: 'plurnk' })",
        },
    );
    // Standalone ```mcp and ~~~mcp fences unwrap to statement / statement-empty
    assert.deepEqual(
        classifyComposerInput("```mcp\nplurnk.find({ path: 'src/**' })\n```"),
        {
            kind: "statement",
            text: "plurnk.find({ path: 'src/**' })",
        },
    );
    assert.deepEqual(
        classifyComposerInput("~~~mcp\n   \n~~~"),
        { kind: "statement-empty" },
    );
    // Non-mcp Markdown code fences and multi-paragraph prose containing fences remain prompts
    assert.deepEqual(
        classifyComposerInput("```ts\nplurnk.find({ path: 'src/**' })\n```"),
        {
            kind: "prompt",
            text: "```ts\nplurnk.find({ path: 'src/**' })\n```",
        },
    );
    assert.deepEqual(
        classifyComposerInput("```mcp\na()\n```\nand prose\n```mcp\nb()\n```"),
        {
            kind: "prompt",
            text: "```mcp\na()\n```\nand prose\n```mcp\nb()\n```",
        },
    );
    assert.deepEqual(classifyComposerInput("!"), { kind: "shell-empty" });
    assert.deepEqual(classifyComposerInput("!   "), { kind: "shell-empty" });
    assert.deepEqual(classifyComposerInput("! git status"), { kind: "shell", command: "git status" });
    assert.deepEqual(classifyComposerInput("! ! test -f a"), { kind: "shell", command: "! test -f a" });
    assert.deepEqual(classifyComposerInput("!!"), { kind: "shell-turn-empty" });
    assert.deepEqual(classifyComposerInput("!!   "), { kind: "shell-turn-empty" });
    assert.deepEqual(classifyComposerInput("!! npm test"), { kind: "shell-turn", command: "npm test" });
    assert.deepEqual(classifyComposerInput("!! ! test -f a"), { kind: "shell-turn", command: "! test -f a" });

    assert.equal(
        formatShellTurnPrompt("tsc --noEmit", { exitCode: 0, content: "" }),
        "$ tsc --noEmit (exit 0)\n(no output)",
    );
    assert.equal(
        formatShellTurnPrompt("echo cobalt", { exitCode: 0, content: "cobalt\n" }),
        "$ echo cobalt (exit 0)\n```\ncobalt\n```",
    );
    assert.equal(
        formatShellTurnPrompt("npm test", { exitCode: 1, stdout: "1 failing\n", stderr: "ERR!\n" }),
        "$ npm test (exit 1)\n```\n1 failing\n\nERR!\n```",
    );
    assert.equal(
        formatShellTurnPrompt("cat doc.md", { exitCode: 0, content: "```js\nconsole.log(1);\n```\n" }),
        "$ cat doc.md (exit 0)\n````\n```js\nconsole.log(1);\n```\n````",
    );
    assert.deepEqual(classifyComposerInput("/schedule run nightly"), {
        kind: "slash",
        name: "schedule",
        argsText: "run nightly",
    });
    assert.deepEqual(classifyComposerInput("Explain line 1\nand line 2"), {
        kind: "prompt",
        text: "Explain line 1\nand line 2",
    });

    const skills = new Set(["triage", "release-check", "release.audit"]);
    assert.deepEqual(buildPromptBlocks(""), []);
    assert.deepEqual(buildPromptBlocks("$triage", skills), [{ type: "skill", name: "triage" }]);
    assert.deepEqual(buildPromptBlocks("Run $triage on $100 budget ($release-check, $release.audit.)", skills), [
        { type: "text", text: "Run " },
        { type: "skill", name: "triage" },
        { type: "text", text: " on $100 budget (" },
        { type: "skill", name: "release-check" },
        { type: "text", text: ", " },
        { type: "skill", name: "release.audit" },
        { type: "text", text: ".)" },
    ]);
});
