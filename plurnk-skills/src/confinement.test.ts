// {§skills-module} {§skills-sources} — workspace skill source allowlist, public-only git isolation,
// operator exemption without alias shadowing, and project-root symlink containment.
import test from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseEnv } from "node:util";
import { ConfigurationError } from "@plurnk/plurnk-meta";
import type { SkillTree } from "@plurnk/plurnk-agent-skills";
import SkillsFunctionality, { publicOnly, skillsPolicy, workspaceSources } from "./Functionality.ts";
import Module from "./Module.ts";
import { SkillsActionError } from "./problems.ts";

const floor = {
    PLURNK_SKILLS_ENABLED: "1",
    PLURNK_SKILLS_FETCH_TIMEOUT_MS: "120000",
    PLURNK_SKILLS_WORKSPACE_SOURCES: "mcp,git,local",
    PLURNK_SKILLS_PUBLIC_ONLY: "0",
    PLURNK_SKILLS_HTTPS_ONLY: "0",
    PLURNK_SKILLS_HOSTS: "",
};

const skillMd = (name: string, description = `Use ${name}.`): string =>
    `---\nname: ${name}\ndescription: ${description}\n---\nBody of ${name}.\n`;

const rejectsProblem = async (run: () => Promise<unknown>, code: string, status: number): Promise<void> => {
    await assert.rejects(run, (error: unknown) => {
        assert.ok(error instanceof SkillsActionError, `expected SkillsActionError, got ${String(error)}`);
        assert.equal(error.problem.type, `https://problems.plurnk.xyz/skills/functionality/${code}`);
        assert.equal(error.problem.status, status);
        return true;
    });
};

test("{§skills-module} workspaceSources, publicOnly, and skillsPolicy parse and validate confinement controls", () => {
    const shipped = parseEnv(readFileSync(new URL("../.env.defaults", import.meta.url), "utf8"));
    assert.deepEqual(skillsPolicy(shipped), {
        workspaceSources: ["mcp", "git", "local"],
        publicOnly: false,
    });
    assert.deepEqual(workspaceSources({ ...floor, PLURNK_SKILLS_WORKSPACE_SOURCES: "" }), []);
    assert.deepEqual(workspaceSources({ ...floor, PLURNK_SKILLS_WORKSPACE_SOURCES: "mcp" }), ["mcp"]);
    assert.deepEqual(workspaceSources({ ...floor, PLURNK_SKILLS_WORKSPACE_SOURCES: "mcp, git, mcp" }), ["mcp", "git"]);
    assert.equal(publicOnly({ ...floor, PLURNK_SKILLS_PUBLIC_ONLY: "1" }), true);
    assert.equal(publicOnly({ ...floor, PLURNK_SKILLS_PUBLIC_ONLY: "0" }), false);

    assert.throws(
        () => workspaceSources({ ...floor, PLURNK_SKILLS_WORKSPACE_SOURCES: "archive" }),
        (error: unknown) => error instanceof ConfigurationError && error.key === "PLURNK_SKILLS_WORKSPACE_SOURCES",
    );
    assert.throws(
        () => publicOnly({ ...floor, PLURNK_SKILLS_PUBLIC_ONLY: "yes" }),
        (error: unknown) => error instanceof ConfigurationError && error.key === "PLURNK_SKILLS_PUBLIC_ONLY",
    );
    assert.throws(
        () => SkillsFunctionality.validateConfiguration({ ...floor, PLURNK_SKILLS_WORKSPACE_SOURCES: "bogus" }),
        (error: unknown) => error instanceof ConfigurationError && error.key === "PLURNK_SKILLS_WORKSPACE_SOURCES",
    );
    assert.throws(
        () => SkillsFunctionality.validateConfiguration({ ...floor, PLURNK_SKILLS_PUBLIC_ONLY: "maybe" }),
        (error: unknown) => error instanceof ConfigurationError && error.key === "PLURNK_SKILLS_PUBLIC_ONLY",
    );
});

test("{§skills-module} {§skills-sources} PLURNK_SKILLS_WORKSPACE_SOURCES confines discover, admit, and prepare without local stat oracles while exempting exact operator and built-in skills", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "plurnk-skills-confinement-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const stateDir = join(root, "state");
    const operatorSkillDir = join(root, "ops-skill");
    const localSkillDir = join(root, "local-skill");
    const projectDir = join(root, "project");
    const outsideDir = join(root, "outside-tenant");
    await mkdir(operatorSkillDir, { recursive: true });
    await mkdir(localSkillDir, { recursive: true });
    await mkdir(join(projectDir, ".agents", "skills", "in-project"), { recursive: true });
    await mkdir(join(outsideDir, "stolen"), { recursive: true });
    await writeFile(join(operatorSkillDir, "SKILL.md"), skillMd("ops-skill", "Operator skill."));
    await writeFile(join(localSkillDir, "SKILL.md"), skillMd("local-skill", "Local skill."));
    await writeFile(join(projectDir, ".agents", "skills", "in-project", "SKILL.md"), skillMd("in-project", "Project skill."));
    await writeFile(join(outsideDir, "stolen", "SKILL.md"), skillMd("stolen", "Other tenant skill."));
    await symlink(join(outsideDir, "stolen"), join(projectDir, ".agents", "skills", "stolen"));

    const providedTree = {
        document: { name: "plurnk", description: "Built-in.", source: "provided:plurnk" },
    } as unknown as SkillTree;

    const env = {
        ...floor,
        PLURNK_SKILLS_WORKSPACE_SOURCES: "mcp",
        PLURNK_SKILLS_ops_skill: JSON.stringify({ source: operatorSkillDir }),
    };

    const family = new SkillsFunctionality({
        workspacePaths: async () => ({
            home: root,
            projectRoot: projectDir,
            configurationRoots: [{ scope: "project", directory: join(projectDir, ".agents") }],
        }),
        readProvidedSkills: async () => new Map([["plurnk", providedTree]]),
        workspaceStateDirectory: async () => stateDir,
        operatorEnvironment: () => ({}),
        invokeModuleAction: async (name) => {
            assert.equal(name, "workspace.mcp.skills");
            return {
                found: true,
                skill: { name: "remote-skill", description: "From MCP.", commit: "a".repeat(64) },
                skills: [{ name: "remote-skill", description: "From MCP." }],
            };
        },
    }, { env });

    assert.deepEqual(family.policy(), { workspaceSources: ["mcp"], publicOnly: false });

    // available() lists built-in, in-project, and operator skills, while skipping the escaping project symlink.
    const available = await family.available({ workspaceId: 1 });
    assert.deepEqual(available.map(({ alias }) => alias).toSorted(), ["in-project", "ops-skill", "plurnk"]);

    // MCP discover and admit succeed under workspaceSources=mcp.
    const discovered = await family.discover({ source: "forge:///skills" }, { workspaceId: 1 });
    assert.equal(discovered.length, 1);
    assert.equal(discovered[0]?.alias, "remote-skill");
    const admittedMcp = await family.admit({ alias: "remote-skill", source: "forge:///skills/remote-skill" }, { workspaceId: 1 });
    assert.equal(admittedMcp.definition.source, "forge:///skills/remote-skill");

    // Both existing and nonexistent local paths refuse identically with 403 (zero stat existence oracle).
    for (const blockedSource of [localSkillDir, "/nonexistent/secret-probe", "https://93.184.216.34/skills.git"]) {
        await rejectsProblem(() => family.discover({ source: blockedSource }, { workspaceId: 1 }), "skill-source-forbidden", 403);
        await rejectsProblem(() => family.admit({ alias: "local-skill", source: blockedSource }, { workspaceId: 1 }), "skill-source-forbidden", 403);
    }

    // Exact built-in, in-project, and operator skills prepare cleanly, while persisted non-operator local skill
    // AND a workspace override shadowing an operator alias with a DIFFERENT source are refused with 403!
    const prepared = await family.prepare({
        signal: new AbortController().signal,
        workspaceId: 1,
        enabled: new Map([
            ["plurnk", { definition: {} }],
            ["in-project", { definition: { source: join(projectDir, ".agents", "skills", "in-project") } }],
            ["ops-skill", { definition: { source: operatorSkillDir } }],
            ["persisted-local", { definition: { source: localSkillDir } }],
        ]),
        previous: null,
        failure: "publish-unavailable",
        admissions: [],
        progress: () => {},
        retain: () => () => {},
    });
    assert.equal(prepared.outcomes.get("plurnk")?.state, "active");
    assert.equal(prepared.outcomes.get("in-project")?.state, "active");
    assert.equal(prepared.outcomes.get("ops-skill")?.state, "active");
    const persistedOutcome = prepared.outcomes.get("persisted-local");
    assert.equal(persistedOutcome?.state, "unavailable");
    if (persistedOutcome?.state === "unavailable") {
        assert.equal(persistedOutcome.problem.status, 403);
        assert.equal(persistedOutcome.problem.type, "https://problems.plurnk.xyz/skills/functionality/skill-source-forbidden");
    }

    // Shadowing an operator alias with a different source does NOT inherit operator exemption.
    await rejectsProblem(
        () => family.prepare({
            signal: new AbortController().signal,
            workspaceId: 1,
            enabled: new Map([["ops-skill", { definition: { source: localSkillDir } }]]),
            previous: null,
            failure: "reject",
            admissions: [],
            progress: () => {},
            retain: () => () => {},
        }),
        "skill-source-forbidden",
        403,
    );

    // Empty allowlist blocks MCP as well.
    const emptyFamily = new SkillsFunctionality({
        workspacePaths: async () => ({ home: root, projectRoot: null, configurationRoots: [] }),
        readProvidedSkills: async () => new Map(),
        workspaceStateDirectory: async () => stateDir,
        operatorEnvironment: () => ({}),
    }, { env: { ...floor, PLURNK_SKILLS_WORKSPACE_SOURCES: "" } });
    await rejectsProblem(() => emptyFamily.discover({ source: "forge:///skills" }, { workspaceId: 1 }), "skill-source-forbidden", 403);
    await rejectsProblem(() => emptyFamily.admit({ alias: "a", source: "forge:///skills/a" }, { workspaceId: 1 }), "skill-source-forbidden", 403);
});

test("{§skills-module} {§skills-sources} PLURNK_SKILLS_PUBLIC_ONLY=1 enforces public https git URLs and credential-free git fetches while exempting exact operator git skills", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "plurnk-skills-public-git-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const binDir = join(root, "bin");
    const logFile = join(root, "git-invocations.ndjson");
    await mkdir(binDir, { recursive: true });

    // Fake `git` records argv and env on every call and materializes a valid skill on clone.
    const fakeGit = join(binDir, "git");
    await writeFile(fakeGit, `#!${process.execPath}
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({
    args,
    env: {
        GIT_CONFIG_NOSYSTEM: process.env.GIT_CONFIG_NOSYSTEM ?? null,
        GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL ?? null,
        GIT_TERMINAL_PROMPT: process.env.GIT_TERMINAL_PROMPT ?? null,
        GIT_ASKPASS: process.env.GIT_ASKPASS ?? null,
        GIT_ALLOW_PROTOCOL: process.env.GIT_ALLOW_PROTOCOL ?? null,
        SSH_AUTH_SOCK: process.env.SSH_AUTH_SOCK ?? null,
        GITHUB_TOKEN: process.env.GITHUB_TOKEN ?? null,
        HOME: process.env.HOME ?? null,
    },
}) + "\\n");
if (args.includes("ls-remote")) {
    process.stdout.write("${"1".repeat(40)}\\tHEAD\\n");
} else if (args.includes("clone")) {
    const dest = args.at(-1);
    mkdirSync(dest, { recursive: true });
    writeFileSync(join(dest, "SKILL.md"), "---\\nname: pub-skill\\ndescription: Public skill.\\n---\\nBody.\\n");
} else if (args.includes("rev-parse")) {
    process.stdout.write("${"1".repeat(40)}\\n");
}
`);
    await chmod(fakeGit, 0o700);

    const operatorGitUrl = "ssh://git@internal.corp/acme/skills.git";
    const env = {
        ...floor,
        PLURNK_SKILLS_WORKSPACE_SOURCES: "mcp,git",
        PLURNK_SKILLS_PUBLIC_ONLY: "1",
        PLURNK_SKILLS_pub_skill: JSON.stringify({ source: operatorGitUrl }),
    };

    const family = new SkillsFunctionality({
        workspacePaths: async () => ({ home: root, projectRoot: null, configurationRoots: [] }),
        readProvidedSkills: async () => new Map(),
        workspaceStateDirectory: async () => join(root, "state"),
        operatorEnvironment: () => ({
            PATH: `${binDir}:${process.env.PATH ?? ""}`,
            HOME: "/home/operator",
            SSH_AUTH_SOCK: "/tmp/operator-ssh.sock",
            GITHUB_TOKEN: "ghp_operator_secret",
        }),
    }, { env });

    assert.deepEqual(family.policy(), { workspaceSources: ["mcp", "git"], publicOnly: true });

    // Private, loopback, IMDS, and SSH git sources are refused BEFORE spawning git.
    for (const blocked of [
        "ssh://git@93.184.216.34/org/skills.git",
        "git@93.184.216.34:org/skills.git",
        "https://localhost/org/skills.git",
        "https://127.0.0.1/org/skills.git",
        "https://169.254.169.254/latest/meta-data/",
        "https://[::1]/org/skills.git",
    ]) {
        await rejectsProblem(() => family.discover({ source: blocked }, { workspaceId: 1 }), "skill-url-forbidden", 403);
        await rejectsProblem(() => family.admit({ alias: "pub-skill", source: blocked }, { workspaceId: 1 }), "skill-url-forbidden", 403);
    }
    await assert.rejects(() => readFile(logFile, "utf8"), { code: "ENOENT" }, "refused git URLs must never spawn git");

    // Public https:// IP literal succeeds with isolated, credential-free, redirect-disabled git invocation.
    const admitted = await family.admit({ alias: "pub-skill", source: "https://93.184.216.34/org/skills.git" }, { workspaceId: 1 });
    assert.equal(admitted.definition.commit, "1".repeat(40));

    const discovered = await family.discover({ source: "https://93.184.216.34/org/skills.git" }, { workspaceId: 1 });
    assert.equal(discovered.length, 1);
    assert.equal(discovered[0]?.alias, "pub-skill");

    const lines = (await readFile(logFile, "utf8")).trim().split("\n").map((line) => JSON.parse(line) as {
        args: string[];
        env: Record<string, string | null>;
    });
    assert.equal(lines.length, 3, "ls-remote + clone + rev-parse");
    for (const call of lines) {
        assert.equal(call.env.GIT_CONFIG_NOSYSTEM, "1");
        assert.equal(call.env.GIT_CONFIG_GLOBAL, "/dev/null");
        assert.equal(call.env.GIT_TERMINAL_PROMPT, "0");
        assert.equal(call.env.GIT_ASKPASS, "/bin/false");
        assert.equal(call.env.GIT_ALLOW_PROTOCOL, "https");
        assert.equal(call.env.SSH_AUTH_SOCK, null);
        assert.equal(call.env.GITHUB_TOKEN, null);
        assert.equal(call.env.HOME, null);
    }
    assert.ok(lines[0].args.includes("http.followRedirects=false"));
    assert.ok(lines[0].args.includes("credential.helper="));
    assert.ok(lines[1].args.includes("http.followRedirects=false"));
    assert.ok(lines[1].args.includes("credential.helper="));

    // Exact operator SSH git definition remains exempt and still receives operator SSH/git env.
    await family.available({ workspaceId: 1 });
    const prepared = await family.prepare({
        signal: new AbortController().signal,
        workspaceId: 1,
        enabled: new Map([["pub-skill", { definition: { source: operatorGitUrl } }]]),
        previous: null,
        failure: "reject",
        admissions: [],
        progress: () => {},
        retain: () => () => {},
    });
    assert.equal(prepared.outcomes.get("pub-skill")?.state, "active");
    const afterOp = (await readFile(logFile, "utf8")).trim().split("\n").map((line) => JSON.parse(line) as {
        args: string[];
        env: Record<string, string | null>;
    });
    const opClone = afterOp.find((entry) => entry.args.includes(operatorGitUrl));
    assert.ok(opClone !== undefined, "operator ssh git definition cloned");
    assert.equal(opClone.env.SSH_AUTH_SOCK, "/tmp/operator-ssh.sock");
    assert.equal(opClone.env.GIT_ALLOW_PROTOCOL, null);
});

test("{§skills-module} {§module-contract} invalid confinement knobs are contained on startup and fail closed", async () => {
    for (const [override, key] of [
        [{ PLURNK_SKILLS_WORKSPACE_SOURCES: "archive" }, "PLURNK_SKILLS_WORKSPACE_SOURCES"],
        [{ PLURNK_SKILLS_PUBLIC_ONLY: "maybe" }, "PLURNK_SKILLS_PUBLIC_ONLY"],
        [{ PLURNK_SKILLS_HTTPS_ONLY: "maybe" }, "PLURNK_SKILLS_HTTPS_ONLY"],
        [{ PLURNK_SKILLS_HOSTS: "not-json" }, "PLURNK_SKILLS_HOSTS"],
    ] as const) {
        const env = { ...floor, ...override };
        const mod = Module.init({ env });
        assert.deepEqual(mod.contained.map((item) => item.key), [key]);
        const family = new SkillsFunctionality({
            workspacePaths: async () => ({ home: "/tmp", projectRoot: null, configurationRoots: [] }),
            readProvidedSkills: async () => new Map(),
            workspaceStateDirectory: async () => "/tmp",
            operatorEnvironment: () => ({}),
        }, { env });
        assert.deepEqual(family.policy(), {
            workspaceSources: [],
            publicOnly: true,
            httpsOnly: true,
            hosts: [],
        });
        await rejectsProblem(() => family.discover({ source: "forge:///skills" }, { workspaceId: 1 }), "configuration-invalid", 503);
        await rejectsProblem(() => family.admit({ alias: "a", source: "forge:///skills/a" }, { workspaceId: 1 }), "configuration-invalid", 503);
    }
});

test("{§skills-module} {§skills-sources} {§operator-config-workspace-settings} confined mode admits project-local skill folders while blocking escapes, symlinks, archives, folderless, and none-mode local sources", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "plurnk-skills-project-confine-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const project = join(root, "project");
    const outside = join(root, "outside");
    const stateDir = join(root, "state");
    await mkdir(join(project, "my-skills", "local-ok"), { recursive: true });
    await mkdir(join(outside, "stolen"), { recursive: true });
    await writeFile(join(project, "my-skills", "local-ok", "SKILL.md"), skillMd("local-ok", "In-project skill."));
    await writeFile(join(project, "my-skills", "bundle.zip"), "not-even-unpacked");
    await writeFile(join(outside, "stolen", "SKILL.md"), skillMd("stolen", "Outside tenant skill."));
    await symlink(join(outside, "stolen"), join(project, "my-skills", "escaped-link"));
    await symlink(join(outside, "does-not-exist"), join(project, "my-skills", "dangling-link"));

    const opSkillDir = join(outside, "op-skill");
    await mkdir(opSkillDir, { recursive: true });
    await writeFile(join(opSkillDir, "SKILL.md"), skillMd("op-skill", "Operator skill."));

    const confined = new SkillsFunctionality({
        workspacePaths: async () => ({
            home: root,
            projectRoot: project,
            projectRootConfinement: "confined",
            configurationRoots: [],
        }),
        readProvidedSkills: async () => new Map(),
        workspaceStateDirectory: async () => stateDir,
        operatorEnvironment: () => ({}),
    }, {
        env: {
            ...floor,
            PLURNK_SKILLS_WORKSPACE_SOURCES: "mcp,git,local",
            PLURNK_SKILLS_op_skill: JSON.stringify({ source: opSkillDir }),
        },
    });

    // 1. In-project local folder and SKILL.md succeed cleanly; escaping sub-symlinks are skipped during discover.
    const discovered = await confined.discover({ source: "my-skills" }, { workspaceId: 1 });
    assert.deepEqual(discovered.map((c) => c.alias), ["local-ok"]);

    const admitted = await confined.admit({ alias: "local-ok", source: "my-skills/local-ok" }, { workspaceId: 1 });
    assert.equal(admitted.definition.source, join(project, "my-skills", "local-ok"));

    // 2. Outside paths (existing & missing), traversal, tilde, live symlink, dangling symlink, and local archive all refuse with 403.
    const blockedSources = [
        join(outside, "stolen"),
        join(outside, "nonexistent"),
        "../outside/stolen",
        "~/outside/stolen",
        "my-skills/escaped-link",
        "my-skills/dangling-link",
        "my-skills/bundle.zip",
    ];
    for (const src of blockedSources) {
        await rejectsProblem(() => confined.discover({ source: src }, { workspaceId: 1 }), "skill-source-forbidden", 403);
        await rejectsProblem(() => confined.admit({ alias: "local-ok", source: src }, { workspaceId: 1 }), "skill-source-forbidden", 403);
    }

    // 3. prepare() admits exact operator out-of-root skill + in-project workspace skill while refusing persisted out-of-root workspace skill.
    await confined.available({ workspaceId: 1 });
    const prepared = await confined.prepare({
        signal: new AbortController().signal,
        workspaceId: 1,
        enabled: new Map([
            ["op-skill", { definition: { source: opSkillDir } }],
            ["local-ok", { definition: admitted.definition }],
            ["stolen", { definition: { source: join(outside, "stolen") } }],
        ]),
        previous: null,
        failure: "publish-unavailable",
        admissions: [],
        progress: () => {},
        retain: () => () => {},
    });
    assert.equal(prepared.outcomes.get("op-skill")?.state, "active");
    assert.equal(prepared.outcomes.get("local-ok")?.state, "active");
    const stolenOutcome = prepared.outcomes.get("stolen");
    assert.equal(stolenOutcome?.state, "unavailable");
    if (stolenOutcome?.state === "unavailable") {
        assert.equal(stolenOutcome.problem.status, 403);
        assert.equal(stolenOutcome.problem.type, "https://problems.plurnk.xyz/skills/functionality/skill-source-forbidden");
    }

    // 4. Folderless workspace under confined mode and any workspace under none mode refuse local sources.
    for (const paths of [
        { home: root, projectRoot: null, projectRootConfinement: "confined" as const, configurationRoots: [] },
        { home: root, projectRoot: null, projectRootConfinement: "none" as const, configurationRoots: [] },
    ]) {
        const restricted = new SkillsFunctionality({
            workspacePaths: async () => paths,
            readProvidedSkills: async () => new Map(),
            workspaceStateDirectory: async () => stateDir,
            operatorEnvironment: () => ({}),
        }, { env: floor });
        await rejectsProblem(() => restricted.discover({ source: join(project, "my-skills") }, { workspaceId: 2 }), "skill-source-forbidden", 403);
        await rejectsProblem(() => restricted.admit({ alias: "local-ok", source: join(project, "my-skills", "local-ok") }, { workspaceId: 2 }), "skill-source-forbidden", 403);
    }

    // 5. Service-scope confinement messages: 403 under confined, 400 on relative path under unrestricted.
    const svcConfined = new SkillsFunctionality({
        workspacePaths: async () => ({ home: root, projectRoot: project, projectRootConfinement: "confined", configurationRoots: [] }),
        servicePaths: () => ({ home: root, projectRoot: null, projectRootConfinement: "confined", configurationRoots: [] }),
        readProvidedSkills: async () => new Map(),
        workspaceStateDirectory: async () => stateDir,
        operatorEnvironment: () => ({}),
    }, { env: floor });
    await assert.rejects(
        () => svcConfined.admit({ alias: "local-ok", source: join(project, "my-skills", "local-ok") }, { scope: "service" }),
        (err: unknown) =>
            err instanceof SkillsActionError
            && err.problem.status === 403
            && err.problem.detail === "Local filesystem skill sources are unavailable at service scope under confined project-root policy.",
    );

    const svcUnrestricted = new SkillsFunctionality({
        workspacePaths: async () => ({ home: root, projectRoot: project, projectRootConfinement: "unrestricted", configurationRoots: [] }),
        servicePaths: () => ({ home: root, projectRoot: null, projectRootConfinement: "unrestricted", configurationRoots: [] }),
        readProvidedSkills: async () => new Map(),
        workspaceStateDirectory: async () => stateDir,
        operatorEnvironment: () => ({}),
    }, { env: floor });
    await assert.rejects(
        () => svcUnrestricted.admit({ alias: "local-ok", source: "relative/skill" }, { scope: "service" }),
        (err: unknown) =>
            err instanceof SkillsActionError
            && err.problem.status === 400
            && err.problem.detail === "Relative skill source 'relative/skill' requires a workspace project root.",
    );
});

test("{§skills-module} {§skills-sources} PLURNK_SKILLS_HTTPS_ONLY and PLURNK_SKILLS_HOSTS enforce git egress symmetry, share service materializations once, and loadHostLocalSkillTrees resolves active and opt-in local trees", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "plurnk-skills-egress-shared-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const binDir = join(root, "bin");
    const logFile = join(root, "git-shared.ndjson");
    const serviceStateDir = join(root, "service-state");
    const wsStateBase = join(root, "ws-state");
    await mkdir(binDir, { recursive: true });

    const fakeGit = join(binDir, "git");
    await writeFile(fakeGit, `#!${process.execPath}
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({
    args,
    allowProtocol: process.env.GIT_ALLOW_PROTOCOL ?? null,
    globalConfig: process.env.GIT_CONFIG_GLOBAL ?? null,
}) + "\\n");
if (args.includes("ls-remote")) {
    process.stdout.write("${"2".repeat(40)}\\tHEAD\\n${"2".repeat(40)}\\trefs/heads/main\\n");
} else if (args.includes("clone")) {
    await new Promise((r) => setTimeout(r, 25));
    const dest = args.at(-1);
    mkdirSync(dest, { recursive: true });
    writeFileSync(join(dest, "SKILL.md"), "---\\nname: shared-book\\ndescription: Shared service skill.\\n---\\nChapters.\\n");
} else if (args.includes("rev-parse")) {
    process.stdout.write("${"2".repeat(40)}\\n");
}
`);
    await chmod(fakeGit, 0o700);

    const activeLocalDir = join(root, "active-local");
    const optInLocalDir = join(root, "optin-local");
    const disabledLocalDir = join(root, "disabled-local");
    for (const [dir, name] of [
        [activeLocalDir, "active-local"],
        [optInLocalDir, "optin-local"],
        [disabledLocalDir, "disabled-local"],
    ] as const) {
        await mkdir(dir, { recursive: true });
        await writeFile(join(dir, "SKILL.md"), skillMd(name));
    }

    const env = {
        ...floor,
        HOME: root,
        PLURNK_SKILLS_HTTPS_ONLY: "1",
        PLURNK_SKILLS_HOSTS: '["github.com", "*.internal.corp"]',
        PLURNK_SKILLS_active_local: JSON.stringify({ source: activeLocalDir }),
        PLURNK_SKILLS_optin_local: JSON.stringify({ source: optInLocalDir }),
        PLURNK_SKILLS_optin_local_ENABLED: "opt-in",
        PLURNK_SKILLS_disabled_local: JSON.stringify({ source: disabledLocalDir }),
        PLURNK_SKILLS_disabled_local_ENABLED: "0",
        PLURNK_SKILLS_git_book: JSON.stringify({ source: "https://github.com/acme/book.git" }),
        PLURNK_SKILLS_git_book_ENABLED: "opt-in",
    };

    const { loadHostLocalSkillTrees } = await import("./index.ts");
    const hostTrees = await loadHostLocalSkillTrees(env);
    assert.deepEqual([...hostTrees.keys()], ["active-local", "optin-local"]);
    assert.match(await hostTrees.get("optin-local")!.tree.fingerprint(), /^[0-9a-f]{64}$/u);

    const family = new SkillsFunctionality({
        workspacePaths: async (wsId) => ({ home: root, projectRoot: null, workspaceName: `ws-${wsId}`, configurationRoots: [] }),
        servicePaths: () => ({ home: root, projectRoot: null, configurationRoots: [] }),
        readProvidedSkills: async () => new Map(),
        workspaceStateDirectory: async (wsId) => join(wsStateBase, String(wsId)),
        serviceStateDirectory: async () => serviceStateDir,
        operatorEnvironment: () => ({ PATH: `${binDir}:${process.env.PATH ?? ""}` }),
    }, { env });

    assert.deepEqual(family.policy(), {
        workspaceSources: ["mcp", "git", "local"],
        publicOnly: false,
        httpsOnly: true,
        hosts: ["github.com", "*.internal.corp"],
    });

    const avail = await family.available({ workspaceId: 1 });
    assert.equal(avail.find((d) => d.alias === "optin-local")?.posture, "opt-in");
    assert.equal(avail.find((d) => d.alias === "optin-local")?.enabled, false);
    assert.equal(avail.find((d) => d.alias === "disabled-local")?.posture, "disabled");
    assert.equal(avail.find((d) => d.alias === "active-local")?.posture, "active");

    // HTTPS_ONLY blocks ssh:// & git@; HOSTS blocks unlisted https:// hosts even on private/internal names.
    await rejectsProblem(
        () => family.admit({ alias: "shared-book", source: "ssh://git@github.com/acme/book.git" }, { workspaceId: 1 }),
        "skill-url-forbidden",
        403,
    );
    await rejectsProblem(
        () => family.admit({ alias: "shared-book", source: "git@github.com:acme/book.git" }, { workspaceId: 1 }),
        "skill-url-forbidden",
        403,
    );
    await rejectsProblem(
        () => family.admit({ alias: "shared-book", source: "https://gitlab.com/acme/book.git" }, { workspaceId: 1 }),
        "skill-host-forbidden",
        403,
    );

    // Allowed internal host under HTTPS_ONLY=1 (with PUBLIC_ONLY=0) admits and clones ONCE across 3 concurrent workspaces!
    const svcAdmitted = await family.admit(
        { alias: "shared-book", source: "https://git.internal.corp/acme/book.git", ref: "main" },
        { scope: "service" },
    );
    const [p1, p2, p3] = await Promise.all(
        [1, 2, 3].map((workspaceId) =>
            family.prepare({
                signal: new AbortController().signal,
                workspaceId,
                enabled: new Map([["shared-book", { definition: svcAdmitted.definition, origin: "service" as const }]]),
                previous: null,
                failure: "reject",
                admissions: [],
                progress: () => {},
                retain: () => () => {},
            }),
        ),
    );
    for (const prep of [p1, p2, p3]) {
        assert.equal(prep.outcomes.get("shared-book")?.state, "active");
    }
    const calls = (await readFile(logFile, "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { args: string[]; allowProtocol: string | null; globalConfig: string | null });
    const clones = calls.filter((c) => c.args.includes("clone"));
    assert.equal(clones.length, 1, "concurrent workspaces preparing the same service git skill clone exactly once");
    assert.equal(clones[0]?.allowProtocol, "https");
    assert.equal(clones[0]?.globalConfig, "/dev/null");
    assert.ok(clones[0]?.args.includes("http.followRedirects=false"));

    // Subsequent workspace preparation after completion hits on-disk serviceStateDirectory with zero additional git calls.
    const p4 = await family.prepare({
        signal: new AbortController().signal,
        workspaceId: 4,
        enabled: new Map([["shared-book", { definition: svcAdmitted.definition, origin: "service" as const }]]),
        previous: null,
        failure: "reject",
        admissions: [],
        progress: () => {},
        retain: () => () => {},
    });
    assert.equal(p4.outcomes.get("shared-book")?.state, "active");
    const callsAfter = (await readFile(logFile, "utf8")).trim().split("\n");
    assert.equal(callsAfter.length, calls.length);

    // HOSTS-only (without HTTPS_ONLY or PUBLIC_ONLY) permits ssh/SCP to allowed hosts with GIT_ALLOW_PROTOCOL="https:ssh".
    const sshHostsOnly = new SkillsFunctionality({
        workspacePaths: async () => ({ home: root, projectRoot: null, configurationRoots: [] }),
        readProvidedSkills: async () => new Map(),
        workspaceStateDirectory: async () => join(wsStateBase, "ssh"),
        operatorEnvironment: () => ({ PATH: `${binDir}:${process.env.PATH ?? ""}` }),
    }, {
        env: {
            ...floor,
            PLURNK_SKILLS_HOSTS: '["git.internal.corp"]',
        },
    });
    await rejectsProblem(
        () => sshHostsOnly.admit({ alias: "shared-book", source: "git@evil.example:acme/book.git" }, { workspaceId: 1 }),
        "skill-host-forbidden",
        403,
    );
    const sshAdmitted = await sshHostsOnly.admit(
        { alias: "shared-book", source: "git@git.internal.corp:acme/book.git" },
        { workspaceId: 1 },
    );
    assert.equal(sshAdmitted.definition.commit, "2".repeat(40));
    const lastCall = JSON.parse((await readFile(logFile, "utf8")).trim().split("\n").at(-1)!) as {
        allowProtocol: string | null;
        globalConfig: string | null;
    };
    assert.equal(lastCall.allowProtocol, "https:ssh");
    assert.equal(lastCall.globalConfig, "/dev/null");
});
