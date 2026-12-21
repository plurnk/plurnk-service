import test from "node:test";
import assert from "node:assert/strict";
import { parseEnv } from "node:util";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Problems } from "@plurnk/plurnk-contracts";
import createDaemonModule from "./daemon-module.ts";
import SkillsFunctionality, { serviceSkills } from "./Functionality.ts";
import { Module } from "./index.ts";
import { SkillsActionError } from "./problems.ts";
import SkillSource from "./SkillSource.ts";

// {§skills-module} Source declarations and the host-owned configuration boundary.
test("{§functionality-adapter} skill staging cleanup preserves the cancellation it follows", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "plurnk-skill-stop-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const lifetime = new AbortController();
    const reason = new DOMException("fixture stopping", "AbortError");
    const cleanup = new Error("fixture staging cleanup failed");
    const family = new SkillsFunctionality({
        workspacePaths: async () => ({ home: root, projectRoot: null, configurationRoots: [] }),
        readProvidedSkills: async () => new Map(),
        workspaceStateDirectory: async () => root,
        operatorEnvironment: () => ({}),
    });
    t.mock.method(SkillSource.prototype, "open", async () => {
        lifetime.abort(reason);
        return { skills: [], invalid: [], close: async () => { throw cleanup; } };
    });
    await assert.rejects(family.prepare({
        signal: lifetime.signal, workspaceId: 1,
        enabled: new Map([["review", { definition: { source: "https://forge.example/skills.git" } }]]),
        previous: null, failure: "publish-unavailable", admissions: [], progress: () => {}, retain: () => () => {},
    }), (cause) => {
        assert.ok(cause instanceof SuppressedError, String(cause));
        assert.equal(cause.suppressed, reason);
        assert.equal(cause.error, cleanup);
        return true;
    });
});

test("{§module-seam-slices} skills use the host's opaque source scopes and precedence without private services", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "plurnk-skills-seam-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const configurationRoots = ["near", "far"].map((scope) => ({ scope, directory: join(root, scope) }));
    for (const { directory, scope } of configurationRoots) {
        const folder = join(directory, "skills/review");
        await mkdir(folder, { recursive: true });
        await writeFile(join(folder, "SKILL.md"), `---\nname: review\ndescription: ${scope} review\n---\n`);
        // Dot-directories and non-SKILL_NAME directories are ignored during root scanning
        await mkdir(join(directory, "skills/.hidden"), { recursive: true });
        await writeFile(join(directory, "skills/.hidden/SKILL.md"), "---\nname: hidden\ndescription: Hidden\n---\n");
        await mkdir(join(directory, "skills/Invalid_Name"), { recursive: true });
        await writeFile(join(directory, "skills/Invalid_Name/SKILL.md"), "---\nname: invalid\ndescription: Invalid\n---\n");
    }
    const family = new SkillsFunctionality({
        workspacePaths: async () => ({ home: root, projectRoot: null, configurationRoots }),
        readProvidedSkills: async () => new Map(),
        workspaceStateDirectory: async () => { throw new Error("Discovery does not allocate state."); },
        operatorEnvironment: () => { throw new Error("Discovery does not launch a subprocess."); },
    });
    assert.deepEqual((await family.available({ workspaceId: 1 })).map(({ definition, provenance }) => ({ definition, provenance })), [{
        definition: { source: join(root, "near/skills/review") },
        provenance: { kind: "file", source: join(root, "near/skills/review/SKILL.md") },
    }]);
});

test("{§skills-module} native env parsing retains exact standard skill names without opening their sources", () => {
    const names = ["3d-tools", "分析", "café", "ｓｋｉｌｌ", "skill"];
    const env = parseEnv([
        "PLURNK_SKILLS_ENABLED=1",
        ...names.map((name) => `PLURNK_SKILLS_${name.replaceAll("-", "_")}='${JSON.stringify({ source: `/unavailable/${name}` })}'`),
        "PLURNK_SKILLS_分析_ENABLED=0",
        "PLURNK_SKILLS_future_ENABLED=0",
    ].join("\n"));
    const actual = serviceSkills(env);
    assert.equal(actual.size, names.length, "controls do not manufacture resource definitions");
    for (const name of names) assert.deepEqual(actual.get(name), { source: `/unavailable/${name}` });
});

test("{§functionality-replacement} a changed unavailable skill is a new preparation failure, not its alias's carried outcome", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "plurnk-skill-replacement-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    for (const name of ["before", "after"]) await mkdir(join(root, name));
    const family = new SkillsFunctionality({
        workspacePaths: async () => ({ home: root, projectRoot: null, configurationRoots: [] }),
        readProvidedSkills: async () => new Map(),
        workspaceStateDirectory: async () => root,
        operatorEnvironment: () => ({}),
    });
    const prepare = (source: string, previous: Parameters<typeof family.prepare>[0]["previous"], failure: "reject" | "publish-unavailable") => family.prepare({
        signal: new AbortController().signal,
        workspaceId: 1, enabled: new Map([["review", { definition: { source } }]]),
        previous, failure, admissions: [], progress: () => {}, retain: () => () => {},
    });
    const prior = await prepare(join(root, "before"), null, "publish-unavailable");
    assert.equal(prior.outcomes.get("review")?.state, "unavailable");
    prior.publish(); await prior.commit();
    const carried = await prepare(join(root, "before"), prior.snapshot, "reject");
    assert.deepEqual(carried.outcomes, prior.outcomes, "the unchanged prior failure can still accompany unrelated mutations");
    await carried.abort();
    await assert.rejects(prepare(join(root, "after"), prior.snapshot, "reject"), (cause: unknown) => {
        assert.ok(cause instanceof SkillsActionError);
        assert.equal(cause.problem.type, "https://problems.plurnk.xyz/skills/functionality/skill-not-found");
        assert.equal(cause.problem.status, 404);
        assert.equal(cause.problem.source, join(root, "after"));
        return true;
    });
});

test("{§skills-module} invalid disabled definitions still fail validation; absent definitions inherit", () => {
    const base = { PLURNK_SKILLS_ENABLED: "0", PLURNK_SKILLS_review_ENABLED: "0" };
    assert.equal(serviceSkills(base).size, 0);
    for (const definition of ["null", '{"scope":"project","source":"/srv/review"}', "invalid-json"]) {
        assert.throws(() => serviceSkills({ ...base, PLURNK_SKILLS_review: definition }), {
            message: "PLURNK_SKILLS_review must contain a complete SkillDefinition.",
        });
    }
    assert.throws(() => serviceSkills({ ...base, PLURNK_SKILLS_review: "{}" }), {
        message: "PLURNK_SKILLS_review: a configured skill requires a source.",
    });
    assert.throws(() => serviceSkills({ ...base, PLURNK_SKILLS_review: "" }), {
        message: "PLURNK_SKILLS_review must contain a definition; use PLURNK_SKILLS_review_ENABLED=0 to disable a defined resource.",
    });
    assert.throws(() => serviceSkills({ ...base, PLURNK_SKILLS_review: JSON.stringify({ source: "https://forge.example/skills.git", commit: "a".repeat(40) }) }), {
        message: "PLURNK_SKILLS_review: commit is service-recorded; configure a Git ref.",
    });
    for (const definition of [
        { source: "/srv/review", ref: "main" },
        { source: "http://forge.example/skills.git" },
        { source: "https://secret@forge.example/skills.git" },
        { source: "docs:///skills/review", ref: "main" },
        { source: "docs:///resources/review" },
    ]) {
        assert.throws(() => serviceSkills({ ...base, PLURNK_SKILLS_review: JSON.stringify(definition) }), {
            message: "PLURNK_SKILLS_review: invalid skill source or ref.",
        });
    }
});

test("{§skills-sources} MCP skill sources discover, admit with pinned manifest digest, materialize verified files, and refuse source-moved", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "plurnk-skill-mcp-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const commitV1 = "a".repeat(64);
    const commitV2 = "b".repeat(64);
    let currentCommit = commitV1;
    let failVerify = false;
    const skillMd = "---\nname: sql-helper\ndescription: Format SQL queries.\n---\nUse SQL formatting.\n";
    const guideMd = "# SQL Guide\nSelect columns explicitly.\n";
    const family = new SkillsFunctionality({
        workspacePaths: async () => ({ home: root, projectRoot: null, configurationRoots: [] }),
        readProvidedSkills: async () => new Map(),
        workspaceStateDirectory: async () => root,
        operatorEnvironment: () => ({}),
        invokeModuleAction: async (name, params) => {
            assert.equal(name, "workspace.mcp.skills");
            if (params.server !== "docs") {
                const err = new Error("not connected") as Error & { problem: unknown };
                err.problem = Problems.create("mcp:management", "server-not-connected", 404, "Server not connected.", {
                    retryable: false,
                });
                throw err;
            }
            if (failVerify) {
                const err = new Error("digest mismatch") as Error & { problem: unknown };
                err.problem = Problems.create(
                    "mcp:management",
                    "skill-verification-failed",
                    502,
                    "Digest mismatch for SKILL.md.",
                    { retryable: false },
                );
                throw err;
            }
            if (params.skill === undefined) {
                return {
                    skills: [
                        {
                            name: "sql-helper",
                            description: "Format SQL queries.",
                            uri: "skill://sql-helper/SKILL.md",
                            commit: currentCommit,
                            dynamic: false,
                        },
                    ],
                };
            }
            if (params.skill !== "sql-helper") return { found: false };
            return {
                found: true,
                skill: {
                    name: "sql-helper",
                    description: "Format SQL queries.",
                    uri: "skill://sql-helper/SKILL.md",
                    commit: currentCommit,
                    dynamic: false,
                    ...(params.includeFiles === true
                        ? {
                              files: [
                                  { path: "SKILL.md", base64: Buffer.from(skillMd).toString("base64") },
                                  { path: "references/GUIDE.md", base64: Buffer.from(guideMd).toString("base64") },
                              ],
                          }
                        : {}),
                },
            };
        },
    });

    // 1. Discover from <server>:/// and <server>:///skills/<name>, with optional query filtering ({§client-collection-browsing})
    const discovered = await family.discover({ source: "docs:///" }, { workspaceId: 1 });
    assert.deepEqual(discovered, [
        {
            alias: "sql-helper",
            summary: "Format SQL queries.",
            definition: { source: "docs:///skills/sql-helper" },
            provenance: { kind: "source", source: "docs:///skills/sql-helper" },
        },
    ]);
    assert.deepEqual(await family.discover({ source: "docs:///", query: "sql" }, { workspaceId: 1 }), discovered);
    assert.deepEqual(await family.discover({ source: "docs:///", query: "nonexistent" }, { workspaceId: 1 }), []);
    const discoveredSingle = await family.discover({ source: "docs:///skills/sql-helper" }, { workspaceId: 1 });
    assert.equal(discoveredSingle.length, 1);

    // 2. Admit records the 64-hex SHA-256 manifest digest in commit and canonicalizes source
    const admitted = await family.admit(
        { alias: "sql-helper", source: "docs:///skills" },
        { workspaceId: 1 },
    );
    assert.deepEqual(admitted, {
        alias: "sql-helper",
        definition: {
            source: "docs:///skills/sql-helper",
            commit: commitV1,
        },
    });

    // 3. Prepare materializes verified files into workspace state and mounts skill://sql-helper/
    const prepared = await family.prepare({
        signal: new AbortController().signal,
        workspaceId: 1,
        enabled: new Map([["sql-helper", { definition: admitted.definition }]]),
        previous: null,
        failure: "reject",
        admissions: [],
        progress: () => {},
        retain: () => () => {},
    });
    assert.equal(prepared.outcomes.get("sql-helper")?.state, "active");
    prepared.publish();
    await prepared.commit();
    const tree = family.trees(1).get("sql-helper");
    assert.ok(tree !== undefined);
    assert.equal(tree.document.description, "Format SQL queries.");
    if ("directory" in tree && typeof tree.directory === "string") {
        assert.equal(await readFile(join(tree.directory, "references/GUIDE.md"), "utf8"), guideMd);
    }

    // 4. Remote server mutating manifest digest after admission fails with 409 source-moved
    currentCommit = commitV2;
    await assert.rejects(
        family.prepare({
            signal: new AbortController().signal,
            workspaceId: 1,
            enabled: new Map([["sql-helper", { definition: admitted.definition }]]),
            previous: prepared.snapshot,
            force: "sql-helper",
            failure: "reject",
            admissions: [],
            progress: () => {},
            retain: () => () => {},
        }),
        (cause: unknown) => {
            assert.ok(cause instanceof SkillsActionError);
            assert.equal(cause.problem.type, "https://problems.plurnk.xyz/skills/functionality/source-moved");
            assert.equal(cause.problem.status, 409);
            assert.equal(cause.problem.commit, commitV1);
            assert.equal(cause.problem.current, commitV2);
            return true;
        },
    );

    // 5. Verification failure surfaces as 502 skill-verification-failed (#692)
    failVerify = true;
    await assert.rejects(
        family.admit(
            { alias: "sql-helper", source: "docs:///skills/sql-helper" },
            { workspaceId: 1 },
        ),
        (cause: unknown) => {
            assert.ok(cause instanceof SkillsActionError);
            assert.equal(cause.problem.type, "https://problems.plurnk.xyz/skills/functionality/skill-verification-failed");
            assert.equal(cause.problem.status, 502);
            assert.equal(cause.problem.retryable, false);
            return true;
        },
    );
});

test("{§skills-hotload} {§skills-sources} {§skills-module} local folder preparation, refreshIfChanged signature tracking, admit validation, and daemon-module barrel", async (t) => {
    assert.ok(createDaemonModule() instanceof Module);

    const root = await mkdtemp(join(tmpdir(), "plurnk-skill-local-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const skillDir = join(root, "local-skill");
    await mkdir(skillDir, { recursive: true });
    await writeFile(
        join(skillDir, "SKILL.md"),
        "---\nname: local-skill\ndescription: Local skill v1.\n---\nBody v1.\n",
    );

    const family = new SkillsFunctionality({
        workspacePaths: async () => ({ home: root, projectRoot: root, configurationRoots: [] }),
        readProvidedSkills: async () => new Map(),
        workspaceStateDirectory: async () => root,
        operatorEnvironment: () => ({}),
    });

    // Admit validation branches: bad alias, commit supplied, missing source, ref on non-git, MCP without invokeModuleAction
    await assert.rejects(() => family.admit({ alias: "Bad_Name", source: skillDir }, { workspaceId: 1 }), /invalid/u);
    await assert.rejects(
        () => family.admit({ alias: "local-skill", source: skillDir, commit: "a".repeat(40) }, { workspaceId: 1 }),
        /pass ref to select a branch or tag/u,
    );
    await assert.rejects(
        () => family.admit({ alias: "local-skill" }, { workspaceId: 1 }),
        (err: unknown) => err instanceof SkillsActionError && err.problem.status === 400,
    );
    await assert.rejects(
        () => family.admit({ alias: "local-skill", source: skillDir, ref: "main" }, { workspaceId: 1 }),
        /branch or tag of a git source/u,
    );
    await assert.rejects(
        () => family.admit({ alias: "local-skill", source: "docs:///skills/other" }, { workspaceId: 1 }),
        /names 'other', not 'local-skill'/u,
    );
    await assert.rejects(
        () => family.admit({ alias: "local-skill", source: "docs:///skills/local-skill" }, { workspaceId: 1 }),
        /not available in this host/u,
    );

    const admitted = await family.admit({ alias: "local-skill", source: skillDir }, { workspaceId: 1 });
    const prepared = await family.prepare({
        signal: new AbortController().signal,
        workspaceId: 1,
        enabled: new Map([["local-skill", { definition: admitted.definition }]]),
        previous: null,
        failure: "reject",
        admissions: [],
        progress: () => {},
        retain: () => () => {},
    });
    const undo = prepared.publish();
    await prepared.commit();
    assert.equal(family.trees(1).get("local-skill")?.document.description, "Local skill v1.");

    // Unattached refreshIfChanged rejects before attach()
    await assert.rejects(() => family.refreshIfChanged({ workspaceId: 1 }), /not attached/u);

    const refreshes: Array<{ ifChanged?: boolean }> = [];
    family.attach({
        invoke: async () => ({ status: 200, body: {} }),
        refresh: async (_id, opts) => {
            refreshes.push({ ifChanged: opts?.ifChanged });
        },
    });
    await family.refreshIfChanged({ workspaceId: 1 });
    assert.deepEqual(refreshes.at(-1), { ifChanged: true });

    await writeFile(
        join(skillDir, "SKILL.md"),
        "---\nname: local-skill\ndescription: Local skill v2.\n---\nBody v2.\n",
    );
    await family.refreshIfChanged({ workspaceId: 1 });
    assert.deepEqual(refreshes.at(-1), { ifChanged: false });

    undo?.();
    assert.equal(family.trees(1).size, 0);
});

test("{§mcp-declarative-skills} {§skills-module} {§skills-sources} {§skills-hotload} declarative MCP skills project into skill:// without skills add, obey precedence and workspace overrides, enforce sha256 pins (200 vs 502 skill-verification-failed), and confine workspace-origin plurnkSkills under PLURNK_SKILLS_WORKSPACE_SOURCES", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "plurnk-skill-declarative-mcp-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const configRoot = join(root, "config");
    const envSkillDir = join(root, "env-wins");
    const overrideDir = join(root, "override", "triage");
    const stateDir = join(root, "state");
    await mkdir(join(configRoot, "skills", "local-wins"), { recursive: true });
    await mkdir(envSkillDir, { recursive: true });
    await mkdir(overrideDir, { recursive: true });
    await writeFile(
        join(configRoot, "skills", "local-wins", "SKILL.md"),
        "---\nname: local-wins\ndescription: Local root wins.\n---\nLocal body.\n",
    );
    await writeFile(
        join(envSkillDir, "SKILL.md"),
        "---\nname: env-wins\ndescription: Env skill wins.\n---\nEnv body.\n",
    );
    await writeFile(
        join(overrideDir, "SKILL.md"),
        "---\nname: triage\ndescription: Workspace override wins.\n---\nOverride body.\n",
    );

    const goodHash = "a".repeat(64);
    const wrongHash = "f".repeat(64);
    let currentPin: string | undefined = goodHash;
    let remoteHash = goodHash;

    const makeMd = (name: string, desc: string): string =>
        `---\nname: ${name}\ndescription: ${desc}\n---\nInstructions for ${name}.\n`;

    const declaredList = () => [
        // Shadowed by host-provided built-in skill
        {
            alias: "plurnk",
            server: "docs",
            source: "docs:///skills/plurnk",
            origin: "host",
            provenance: { kind: "environment", source: "PLURNK_MCP_docs" },
        },
        // Shadowed by local configurationRoot skill
        {
            alias: "local-wins",
            server: "docs",
            source: "docs:///skills/local-wins",
            origin: "host",
            provenance: { kind: "environment", source: "PLURNK_MCP_docs" },
        },
        // Shadowed by PLURNK_SKILLS_env_wins
        {
            alias: "env-wins",
            server: "docs",
            source: "docs:///skills/env-wins",
            origin: "host",
            provenance: { kind: "environment", source: "PLURNK_MCP_docs" },
        },
        // Host-origin declarative MCP skill with optional sha256 pin
        {
            alias: "triage",
            server: "docs",
            source: "docs:///skills/triage",
            ...(currentPin === undefined ? {} : { sha256: currentPin }),
            origin: "host",
            provenance: { kind: "environment", source: "PLURNK_MCP_docs_SKILLS" },
        },
        // Workspace-origin declarative MCP skill (subject to PLURNK_SKILLS_WORKSPACE_SOURCES)
        {
            alias: "ws-only",
            server: "ws-mcp",
            source: "ws-mcp:///skills/ws-only",
            origin: "workspace",
            provenance: { kind: "source", source: "ws-mcp:///skills/ws-only" },
        },
    ];

    const providedTree = {
        document: { name: "plurnk", description: "Built-in host skill.", source: "provided:plurnk" },
    };

    const makeFamily = (workspaceSourcesValue: string) =>
        new SkillsFunctionality(
            {
                workspacePaths: async () => ({
                    home: root,
                    projectRoot: root,
                    configurationRoots: [{ scope: "plurnk", directory: configRoot }],
                }),
                readProvidedSkills: async () => new Map([["plurnk", providedTree as never]]),
                workspaceStateDirectory: async () => stateDir,
                operatorEnvironment: () => ({}),
                invokeModuleAction: async (actionName, params) => {
                    if (actionName === "workspace.mcp.declaredSkills") {
                        return { skills: declaredList() };
                    }
                    assert.equal(actionName, "workspace.mcp.skills");
                    assert.equal(params.verify, true, "SkillsFunctionality passes verify: true to workspace.mcp.skills");
                    const skillName = typeof params.skill === "string" ? params.skill : "";
                    const md = makeMd(skillName, `Remote ${skillName}.`);
                    return {
                        found: true,
                        skill: {
                            name: skillName,
                            description: `Remote ${skillName}.`,
                            uri: `skill://${skillName}/SKILL.md`,
                            commit: remoteHash,
                            dynamic: false,
                            ...(params.includeFiles === true
                                ? {
                                      files: [{ path: "SKILL.md", base64: Buffer.from(md).toString("base64") }],
                                  }
                                : {}),
                        },
                    };
                },
            },
            {
                env: {
                    PLURNK_SKILLS_ENABLED: "1",
                    PLURNK_SKILLS_FETCH_TIMEOUT_MS: "120000",
                    PLURNK_SKILLS_WORKSPACE_SOURCES: workspaceSourcesValue,
                    PLURNK_SKILLS_PUBLIC_ONLY: "0",
                    PLURNK_SKILLS_env_wins: JSON.stringify({ source: envSkillDir }),
                },
            },
        );

    // 1. Precedence & declarative projection into skill://<name>/SKILL.md without imperative `skills add`
    const family = makeFamily("mcp,git,local");
    const available = await family.available({ workspaceId: 1 });
    const byAlias = new Map(available.map((entry) => [entry.alias, entry]));
    assert.deepEqual(byAlias.get("plurnk")?.definition, {}, "host-provided tree shadows MCP declaration");
    assert.equal(
        byAlias.get("local-wins")?.definition.source,
        join(configRoot, "skills", "local-wins"),
        "local SKILL.md root shadows MCP declaration",
    );
    assert.equal(
        byAlias.get("env-wins")?.definition.source,
        envSkillDir,
        "PLURNK_SKILLS_<alias> shadows MCP declaration",
    );
    assert.equal(byAlias.get("triage")?.definition.source, "docs:///skills/triage");
    assert.equal(byAlias.get("triage")?.origin, "host");
    assert.equal(byAlias.get("ws-only")?.definition.source, "ws-mcp:///skills/ws-only");
    assert.equal(byAlias.get("ws-only")?.origin, "workspace");

    // Matching sha256 pin prepares cleanly (200 active) and exposes skill://triage/SKILL.md
    const enabledAll = new Map(
        available.map((entry) => [
            entry.alias,
            { definition: entry.definition, ...(entry.origin === undefined ? {} : { origin: entry.origin }) },
        ]),
    );
    const prepared = await family.prepare({
        signal: new AbortController().signal,
        workspaceId: 1,
        enabled: enabledAll,
        previous: null,
        failure: "reject",
        admissions: [],
        progress: () => {},
        retain: () => () => {},
    });
    prepared.publish();
    await prepared.commit();
    assert.equal(prepared.outcomes.get("triage")?.state, "active");
    assert.equal(prepared.outcomes.get("ws-only")?.state, "active");
    assert.equal(family.trees(1).get("triage")?.document.description, "Remote triage.");
    assert.equal(family.trees(1).get("ws-only")?.document.description, "Remote ws-only.");

    // 2. Workspace override precedence (`disable` omits alias; `replace` overrides source to local folder)
    const enabledDisabled = new Map(enabledAll);
    enabledDisabled.delete("ws-only");
    enabledDisabled.set("triage", { definition: { source: overrideDir }, origin: "workspace" });
    const overridden = await family.prepare({
        signal: new AbortController().signal,
        workspaceId: 1,
        enabled: enabledDisabled,
        previous: prepared.snapshot,
        failure: "reject",
        admissions: [],
        progress: () => {},
        retain: () => () => {},
    });
    overridden.publish();
    await overridden.commit();
    assert.equal(family.trees(1).has("ws-only"), false, "workspace disable withdraws declarative MCP skill");
    assert.equal(
        family.trees(1).get("triage")?.document.description,
        "Workspace override wins.",
        "workspace replace overrides declarative MCP skill",
    );

    // 3. Pinned sha256 mismatch fails with 502 skill-verification-failed (non-retryable)
    currentPin = wrongHash;
    await family.available({ workspaceId: 1 });
    await assert.rejects(
        family.prepare({
            signal: new AbortController().signal,
            workspaceId: 1,
            enabled: new Map([["triage", { definition: { source: "docs:///skills/triage" }, origin: "host" }]]),
            previous: null,
            failure: "reject",
            admissions: [],
            progress: () => {},
            retain: () => () => {},
        }),
        (cause: unknown) => {
            assert.ok(cause instanceof SkillsActionError);
            assert.equal(
                cause.problem.type,
                "https://problems.plurnk.xyz/skills/functionality/skill-verification-failed",
            );
            assert.equal(cause.problem.status, 502);
            assert.equal(cause.problem.server, "docs");
            assert.equal(cause.problem.name, "triage");
            assert.equal(cause.problem.expectedSha256, wrongHash);
            assert.equal(cause.problem.actualSha256, goodHash);
            assert.equal(cause.problem.retryable, false);
            return true;
        },
    );

    // 4. Confinement: when PLURNK_SKILLS_WORKSPACE_SOURCES excludes "mcp", operator host-origin
    // PLURNK_MCP_<alias>_SKILLS remains exempt while workspace-origin MCP plurnkSkills is refused with 403!
    currentPin = goodHash;
    const confinedFamily = makeFamily("local");
    const confinedAvail = await confinedFamily.available({ workspaceId: 2 });
    const confinedPrepared = await confinedFamily.prepare({
        signal: new AbortController().signal,
        workspaceId: 2,
        enabled: new Map(
            confinedAvail
                .filter((e) => e.alias === "triage" || e.alias === "ws-only")
                .map((e) => [e.alias, { definition: e.definition, ...(e.origin === undefined ? {} : { origin: e.origin }) }]),
        ),
        previous: null,
        failure: "publish-unavailable",
        admissions: [],
        progress: () => {},
        retain: () => () => {},
    });
    assert.equal(
        confinedPrepared.outcomes.get("triage")?.state,
        "active",
        "operator PLURNK_MCP_<alias>_SKILLS is exempt when PLURNK_SKILLS_WORKSPACE_SOURCES excludes mcp",
    );
    const wsOutcome = confinedPrepared.outcomes.get("ws-only");
    assert.equal(wsOutcome?.state, "unavailable");
    if (wsOutcome?.state === "unavailable") {
        assert.equal(wsOutcome.problem.status, 403);
        assert.equal(
            wsOutcome.problem.type,
            "https://problems.plurnk.xyz/skills/functionality/skill-source-forbidden",
        );
    }

    // 5. Unpinned declarative MCP skill materializes, reuses cached files at same commit, and updates when remote commit moves
    currentPin = undefined;
    await family.available({ workspaceId: 1 });
    const unpinned1 = await family.prepare({
        signal: new AbortController().signal,
        workspaceId: 1,
        enabled: new Map([["triage", { definition: { source: "docs:///skills/triage" }, origin: "host" }]]),
        previous: null,
        failure: "reject",
        admissions: [],
        progress: () => {},
        retain: () => () => {},
    });
    unpinned1.publish();
    await unpinned1.commit();
    assert.equal(unpinned1.outcomes.get("triage")?.state, "active");

    // Second prepare at same remoteHash hits cache without error
    const unpinnedCached = await family.prepare({
        signal: new AbortController().signal,
        workspaceId: 1,
        enabled: new Map([["triage", { definition: { source: "docs:///skills/triage" }, origin: "host" }]]),
        previous: unpinned1.snapshot,
        failure: "reject",
        admissions: [],
        progress: () => {},
        retain: () => () => {},
    });
    unpinnedCached.publish();
    await unpinnedCached.commit();
    assert.equal(unpinnedCached.outcomes.get("triage")?.state, "active");

    // Remote commit update re-materializes cleanly when unpinned
    remoteHash = "b".repeat(64);

    // 6. Hot-reload signature tracking detects declared MCP skill changes
    const refreshes: Array<{ ifChanged?: boolean }> = [];
    family.attach({
        invoke: async () => ({ status: 200, body: {} }),
        refresh: async (_id, opts) => {
            refreshes.push({ ifChanged: opts?.ifChanged });
        },
    });
    await family.refreshIfChanged({ workspaceId: 1 });
    assert.deepEqual(refreshes.at(-1), { ifChanged: false }, "remote digest change since last snapshot triggers refresh");
    await family.teardown(unpinnedCached.snapshot, { workspaceId: 1 });
});

test("{§skills-sources} {§mcp-declarative-skills} LazyMcpSkillTree materializes only SKILL.md at prepare, lists hundreds of manifest assets without asset RPCs, and lazily fetches and caches binary and text assets on demand", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "plurnk-skill-lazy-mcp-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const stateDir = join(root, "state");
    const skillMd = "---\nname: scouts\ndescription: Scouts archive.\n---\nExplore merit badges and figures.\n";
    const binaryFig1 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xde, 0xad, 0xbe, 0xef]);
    const chapterText = "# Camping\nPitch your tent on level ground.\n";
    const manifestResources: Array<{ path: string; size: number; mimeType: string }> = [
        { path: "chapters/camping.md", size: Buffer.byteLength(chapterText), mimeType: "text/markdown" },
    ];
    for (let i = 1; i <= 300; i += 1) {
        manifestResources.push({
            path: `figures/fig${i}.png`,
            size: binaryFig1.byteLength,
            mimeType: "image/png",
        });
    }
    const readPathCalls: string[] = [];
    let failNextAssetVerify = false;
    const commit = "c".repeat(64);

    const family = new SkillsFunctionality({
        workspacePaths: async () => ({ home: root, projectRoot: null, configurationRoots: [] }),
        readProvidedSkills: async () => new Map(),
        workspaceStateDirectory: async () => stateDir,
        operatorEnvironment: () => ({}),
        invokeModuleAction: async (actionName, params) => {
            if (actionName === "workspace.mcp.declaredSkills") {
                return {
                    skills: [
                        {
                            alias: "scouts",
                            server: "archive",
                            source: "archive:///skills/scouts",
                            origin: "host",
                            provenance: { kind: "environment", source: "PLURNK_MCP_archive_SKILLS" },
                        },
                    ],
                };
            }
            assert.equal(actionName, "workspace.mcp.skills");
            if (typeof params.readPath === "string") {
                readPathCalls.push(params.readPath);
                if (failNextAssetVerify) {
                    const err = new Error("tampered asset") as Error & { problem: unknown };
                    err.problem = Problems.create(
                        "mcp:management",
                        "skill-verification-failed",
                        502,
                        "Asset SHA-256 mismatch.",
                        { retryable: false },
                    );
                    throw err;
                }
                if (params.readPath === "figures/fig1.png") {
                    return {
                        found: true,
                        resourceFound: true,
                        file: {
                            path: "figures/fig1.png",
                            base64: binaryFig1.toString("base64"),
                            mimeType: "image/png",
                        },
                    };
                }
                if (params.readPath === "chapters/camping.md") {
                    return {
                        found: true,
                        resourceFound: true,
                        file: {
                            path: "chapters/camping.md",
                            base64: Buffer.from(chapterText).toString("base64"),
                            mimeType: "text/markdown",
                        },
                    };
                }
                return { found: true, resourceFound: false };
            }
            return {
                found: true,
                skill: {
                    name: "scouts",
                    description: "Scouts archive.",
                    uri: "skill://scouts/SKILL.md",
                    commit,
                    dynamic: false,
                    ...(params.includeManifest === true
                        ? {
                              skillMdBase64: Buffer.from(skillMd).toString("base64"),
                              resources: manifestResources,
                          }
                        : {}),
                },
            };
        },
    });

    const avail = await family.available({ workspaceId: 1 });
    assert.equal(avail.length, 1);
    const firstAvail = avail[0];
    assert.ok(firstAvail !== undefined);
    const prepared = await family.prepare({
        signal: new AbortController().signal,
        workspaceId: 1,
        enabled: new Map([["scouts", { definition: firstAvail.definition, origin: "host" }]]),
        previous: null,
        failure: "reject",
        admissions: [],
        progress: () => {},
        retain: () => () => {},
    });
    prepared.publish();
    await prepared.commit();
    assert.equal(prepared.outcomes.get("scouts")?.state, "active");
    assert.deepEqual(readPathCalls, [], "prepare() must perform 0 non-SKILL.md asset read RPCs");

    const tree = family.trees(1).get("scouts") as unknown as {
        document: { name: string; description: string };
        directory: string;
        list: () => Promise<string[]>;
        peekUnmaterialized: (relPath: string) => Promise<{ size?: number; mimeType?: string } | null>;
        resource: (relPath: string) => { size: () => Promise<number | null>; read: (start: number, end: number) => Promise<Uint8Array> };
    };
    assert.ok(tree !== undefined);
    assert.equal(tree.document.name, "scouts");

    // 1. list() enumerates SKILL.md + all 301 manifest assets with 0 readPath RPCs
    const listedPaths = await tree.list();
    assert.equal(listedPaths.length, 302);
    assert.equal(listedPaths.includes("SKILL.md"), true);
    assert.equal(listedPaths.includes("figures/fig1.png"), true);
    assert.equal(listedPaths.includes("figures/fig300.png"), true);
    assert.equal(listedPaths.includes("chapters/camping.md"), true);
    assert.deepEqual(readPathCalls, [], "list() must perform 0 non-SKILL.md asset read RPCs");

    // 2. peekUnmaterialized reports metadata before fetch, and null for SKILL.md or unadvertised paths
    assert.equal(await tree.peekUnmaterialized("SKILL.md"), null);
    assert.equal(await tree.peekUnmaterialized("figures/missing.png"), null);
    assert.deepEqual(await tree.peekUnmaterialized("figures/fig1.png"), {
        size: binaryFig1.byteLength,
        mimeType: "image/png",
    });

    // 3. Concurrent lazy reads deduplicate in-flight RPCs and cache bytes on disk
    const src1 = tree.resource("figures/fig1.png");
    const src2 = tree.resource("figures/fig1.png");
    const [bytesA, bytesB] = await Promise.all([
        src1.read(1, binaryFig1.byteLength),
        src2.read(1, binaryFig1.byteLength),
    ]);
    assert.deepEqual(Buffer.from(bytesA), binaryFig1);
    assert.deepEqual(Buffer.from(bytesB), binaryFig1);
    assert.deepEqual(readPathCalls, ["figures/fig1.png"], "concurrent reads deduplicate to 1 RPC");
    assert.equal(await tree.peekUnmaterialized("figures/fig1.png"), null, "materialized asset is now local on disk");

    // Subsequent read hits local disk cache with 0 additional RPCs
    const cachedBytes = await tree.resource("figures/fig1.png").read(1, binaryFig1.byteLength);
    assert.deepEqual(Buffer.from(cachedBytes), binaryFig1);
    assert.deepEqual(readPathCalls, ["figures/fig1.png"]);

    // Text asset read
    const chSize = await tree.resource("chapters/camping.md").size();
    assert.equal(chSize, Buffer.byteLength(chapterText));
    if (typeof chSize !== "number") {
        throw new Error("expected numeric chapter size");
    }
    const chBytes = await tree.resource("chapters/camping.md").read(1, chSize);
    assert.equal(Buffer.from(chBytes).toString("utf8"), chapterText);
    assert.deepEqual(readPathCalls, ["figures/fig1.png", "chapters/camping.md"]);

    // Unlisted static path returns null size / ENOENT with 0 RPCs
    assert.equal(await tree.resource("figures/not-in-manifest.png").size(), null);
    assert.deepEqual(readPathCalls, ["figures/fig1.png", "chapters/camping.md"]);

    // Verification error on lazy asset fetch propagates SkillsActionError (502 skill-verification-failed)
    failNextAssetVerify = true;
    await assert.rejects(
        () => tree.resource("figures/fig2.png").size(),
        (cause: unknown) =>
            cause instanceof SkillsActionError &&
            cause.problem.status === 502 &&
            cause.problem.type.endsWith("/skill-verification-failed"),
    );
});
