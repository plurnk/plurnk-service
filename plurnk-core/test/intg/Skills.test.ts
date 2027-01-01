import test, { describe } from "node:test";
import assert from "node:assert/strict";
import Daemon from "../../src/server/Daemon.ts";
import HostPaths from "../../src/config/HostPaths.ts";
import { ownSession, TEST_OWNER } from "./_approval.ts";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { crc32 } from "node:zlib";
import { McpServer, createMcpHandler } from "@modelcontextprotocol/server";
import {
    SkillsExtension,
    memorySkillFiles,
    type SkillReadResult,
    type SkillSource as McpSkillSource,
} from "@modelcontextprotocol/server/ext/skills";
import createMcpModules from "@plurnk/plurnk-mcp/module";
import { parsePath } from "@plurnk/plurnk-parser";
import { z } from "zod/v4";
import { type PlurnkStatement, type ProblemDetails, type FunctionalityListResult, type FunctionalityMutationResult } from "@plurnk/plurnk-contracts";
import { findStmt, readStmt } from "./_dsl.ts";
import { OperationFailureError } from "../../src/sql/results.ts";
import { insertWorkspace, openMigrated } from "./_db.ts";
import { Mock } from "@plurnk/plurnk-providers";
import { makeMockResponse } from "./_mock.ts";
import { viableWindow } from "./_provider.ts";
import { waitFor, waitForDb } from "./_rpc.ts";
import { namedModelSession } from "./_sessions.ts";
import { type Db } from "../../src/sql/Db.ts";

describe("Skills", () => {
// {§skills-module} {§skills-sources} — standard Agent Skills through the shared workspace
// Functionality lifecycle: source roots are inputs, workspace bindings own
// enablement, discovery is inert, and only fetched sources are materialized.
const run = promisify(execFile);

const skill = (name: string, description: string, body = `Use ${name}.`): string =>
    ["---", `name: ${name}`, `description: ${description}`, "---", body, ""].join("\n");

const writeSkill = async (root: string, name: string, description: string, body?: string): Promise<void> => {
    await mkdir(join(root, name), { recursive: true });
    await writeFile(join(root, name, "SKILL.md"), skill(name, description, body));
};

const exists = (path: string): Promise<boolean> => stat(path).then(() => true, () => false);

const rejectedProblem = async (attempt: () => Promise<unknown>): Promise<ProblemDetails> => {
    try { await attempt(); } catch (error) {
        const problem = (error as { problem?: ProblemDetails }).problem ?? (error as OperationFailureError).result?.problem;
        assert.ok(problem !== undefined, `expected a Problem, got ${String(error)}`);
        return problem;
    }
    assert.fail("Expected the action to reject.");
};

// A fixture repository commits outside the operator's global and system git configuration.
const git = async (cwd: string, ...args: string[]): Promise<string> => (await run("git", [
    "-c", "user.name=fixture", "-c", "user.email=fixture@example.test", ...args,
], { cwd, env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } })).stdout.trim();

// Serves a local repository at an https remote for every git the process spawns, through
// git's own url.<base>.insteadOf; the environment is restored when the test ends.
const forge = (t: test.TestContext, remote: string, repository: string): void => {
    const names = ["GIT_CONFIG_COUNT", "GIT_CONFIG_KEY_0", "GIT_CONFIG_VALUE_0"] as const;
    const saved = names.map((name) => process.env[name]);
    process.env.GIT_CONFIG_COUNT = "1";
    process.env.GIT_CONFIG_KEY_0 = `url.${repository}.insteadOf`;
    process.env.GIT_CONFIG_VALUE_0 = remote;
    t.after(() => names.forEach((name, index) => {
        if (saved[index] === undefined) delete process.env[name];
        else process.env[name] = saved[index];
    }));
};

// A stored (uncompressed) zip archive: the format unzip reads, written without a zip binary.
const zip = (entries: ReadonlyArray<readonly [string, string]>): Buffer => {
    const parts: Buffer[] = [];
    const central: Buffer[] = [];
    let offset = 0;
    for (const [name, text] of entries) {
        const file = Buffer.from(name);
        const data = Buffer.from(text);
        const local = Buffer.alloc(30);
        local.writeUInt32LE(0x04034b50, 0);
        local.writeUInt16LE(20, 4);
        local.writeUInt32LE(crc32(data), 14);
        local.writeUInt32LE(data.length, 18);
        local.writeUInt32LE(data.length, 22);
        local.writeUInt16LE(file.length, 26);
        parts.push(local, file, data);
        const record = Buffer.alloc(46);
        record.writeUInt32LE(0x02014b50, 0);
        record.writeUInt16LE(20, 4);
        record.writeUInt16LE(20, 6);
        record.writeUInt32LE(crc32(data), 16);
        record.writeUInt32LE(data.length, 20);
        record.writeUInt32LE(data.length, 24);
        record.writeUInt16LE(file.length, 28);
        record.writeUInt32LE(offset, 42);
        central.push(record, file);
        offset += local.length + file.length + data.length;
    }
    const directory = Buffer.concat(central);
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(entries.length, 8);
    end.writeUInt16LE(entries.length, 10);
    end.writeUInt32LE(directory.length, 12);
    end.writeUInt32LE(offset, 16);
    return Buffer.concat([...parts, directory, end]);
};

test("{§agent-skills-directory} {§skills-sources}: discovery, installation and URI reads preserve skill identities", async (t) => {
    const base = await mkdtemp(join(tmpdir(), "plurnk-skills-names-"));
    const home = join(base, "home");
    const project = join(base, "project");
    const source = join(base, "source");
    const names = ["3d-models", "café", "分析", "ｓｋｉｌｌ", "skill"];
    await mkdir(home);
    await mkdir(project);
    for (const name of names) {
        await writeSkill(source, name, `Guide for ${name}`);
        await writeFile(join(source, name, "guide.md"), `Supporting source for ${name}.\n`);
    }
    const db = await openMigrated();
    const daemon = new Daemon({ db, provider: null, hostPaths: new HostPaths({ home, env: {} }) });
    t.after(async () => { await daemon.stop(); await db.close(); await rm(base, { recursive: true, force: true }); });
    await daemon.start();
    const workspace = await daemon.createWorkspace({ name: "skill-names", projectRoot: project });
    const context = { scope: "workspace" as const, workspaceId: workspace.workspaceId };
    const action = (verb: string, params: Record<string, unknown>) => daemon.invokeModuleAction(`workspace.skills.${verb}`, params, context);
    const operate = async (statement: PlurnkStatement) =>
        (await daemon.dispatchClientAction({ workspaceId: workspace.workspaceId, actor: TEST_OWNER, statements: [statement] }))[0];
    const read = (target: string) => operate(readStmt(parsePath(target), { marks: [1, -1] }));
    const discovered = await action("discover", { source }) as { candidates: Array<{ alias: string; definition: unknown }> };
    assert.deepEqual(new Set(discovered.candidates.map(({ alias }) => alias)), new Set(names));
    for (const candidate of discovered.candidates) {
        const result = await action("add", { alias: candidate.alias, ...(candidate.definition as object) }) as { status: number };
        assert.equal(result.status, 201);
    }
    const catalog = await operate({ ...findStmt(parsePath("skill://*/SKILL.md")), lineMarker: { marks: [1, -1] satisfies [number, number] } });
    assert.equal(catalog.status, 200, JSON.stringify(catalog));
    assert.ok(Array.isArray(catalog.results));
    const paths = (catalog.results.flat() as Array<{ path: string }>).map(({ path }) => path);
    for (const name of names) {
        const target = `skill://${name}/SKILL.md`;
        const canonical = new URL(target).href;
        assert.ok(paths.includes(canonical), `${name} has a discoverable canonical URI in ${JSON.stringify(paths)}`);
        for (const address of [target, canonical]) {
            const result = await read(address);
            assert.equal(result.status, 200, JSON.stringify(result));
            assert.equal(result.content, skill(name, `Guide for ${name}`).slice(0, -1));
        }
        const sibling = new URL("guide.md", canonical).href;
        assert.equal((await read(sibling)).content, `Supporting source for ${name}.`);
        await action("disable", { alias: name });
        assert.equal((await read(target)).status, 404);
        await action("enable", { alias: name });
        assert.equal((await read(sibling)).content, `Supporting source for ${name}.`);
    }
});

test("{§module-workspace-residency}: a busy workspace refuses skill binding changes before external effects", async (t) => {
    const base = await mkdtemp(join(tmpdir(), "plurnk-skills-busy-"));
    const home = join(base, "home");
    const project = join(base, "project");
    const source = join(base, "source");
    await mkdir(home, { recursive: true });
    await mkdir(project, { recursive: true });
    await writeSkill(source, "alpha", "Installed alpha");
    await writeSkill(source, "beta", "Uninstalled beta");
    const hostPaths = new HostPaths({ home, env: {} });
    const db = await openMigrated();
    // A model turn whose execution waits for its owner's review keeps the workspace busy.
    const provider = new Mock({ contextWindow: viableWindow(), responses: [
        makeMockResponse("await plurnk.sh({\"command\":\"printf never\"});"),
        makeMockResponse("await plurnk.done({\"text\":\"The execution was declined.\"});"),
    ] });
    const daemon = new Daemon({ db, provider, hostPaths });
    t.after(async () => { await daemon.stop(); await db.close(); await rm(base, { recursive: true, force: true }); });
    await daemon.start();
    const workspace = await daemon.createWorkspace({ name: "skills-busy", projectRoot: project });
    const model = await namedModelSession(daemon, workspace.workspaceId, "main");
    await ownSession(db, workspace.workspaceId, model);
    const action = (verb: string, params: Record<string, unknown>) => daemon.invokeModuleAction(`workspace.skills.${verb}`, params, {
        scope: "workspace", workspaceId: workspace.workspaceId,
    });
    await action("add", { alias: "alpha", source });
    const proposal = Promise.withResolvers<number>();
    const unsubscribe = daemon.subscribeToEvents((_workspaceId, method, params) => {
        if (method === "xyz.plurnk.loop.proposal") proposal.resolve((params as { logEntryId: number }).logEntryId);
    });
    t.after(unsubscribe);
    const { loopId } = await daemon.runLoop({ workspaceId: workspace.workspaceId, sessionId: model, prompt: "Run the command." });
    const id = await proposal.promise;
    try {
        const removed = await rejectedProblem(() => action("remove", { alias: "alpha" }));
        assert.equal(removed.type, "https://problems.plurnk.xyz/daemon/workspace-functionality/workspace-busy");
        assert.equal(await exists(join(source, "alpha", "SKILL.md")), true, "refused removal preserves the source");
        const current = await action("list", {}) as { definitions: Array<{ alias: string; origin: string }> };
        assert.ok(current.definitions.some(({ alias, origin }) => alias === "alpha" && origin === "workspace"),
            "refused removal preserves the workspace binding");
        const added = await rejectedProblem(() => action("add", { alias: "beta", source }));
        assert.equal(added.type, removed.type);
        assert.equal(await exists(join(hostPaths.projectSkillsDir(project), "beta")), false,
            "refused addition does not install a skill");
        const after = await action("list", {}) as { definitions: Array<{ alias: string }> };
        assert.ok(!after.definitions.some(({ alias }) => alias === "beta"), "refused addition creates no binding");
    } finally {
        await daemon.resolveProposal(id, { decision: "reject" }, { workspaceId: workspace.workspaceId, address: TEST_OWNER });
        await waitForDb(() => db.test_get_loop_status.get<{ status: number }>({ id: loopId }), (row) => row?.status !== 102);
    }
});

test("{§skills-module} {§skills-hotload} discovered roots are inputs, add binds, remove reveals inheritance, discovery stays inert", async () => {
    const base = await mkdtemp(join(tmpdir(), "plurnk-skills-family-"));
    const home = join(base, "home");
    const project = join(base, "project");
    const source = join(base, "source");
    await mkdir(home, { recursive: true });
    await mkdir(project, { recursive: true });
    const hostPaths = new HostPaths({ home, env: {} });
    const projectRoot = hostPaths.projectSkillsDir(project);
    await writeSkill(projectRoot, "grep", "Find text in the project");
    await writeSkill(hostPaths.globalSkillsDir, "grep", "Find text everywhere");
    await writeSkill(hostPaths.globalSkillsDir, "review", "Review a change");
    await writeSkill(hostPaths.globalSkillsDir, "bad", "Broken", "");
    await writeFile(join(hostPaths.globalSkillsDir, "bad", "SKILL.md"), "# no frontmatter\n");
    await writeSkill(source, "alpha", "Alpha from the source");
    await writeSkill(source, "review", "Review, project edition");

    const db: Db = await openMigrated();
    const workspaceId = await insertWorkspace(db, `skills-${crypto.randomUUID()}`);
    await db.test_set_workspace_root.run({ id: workspaceId, project_root: project });
    let daemon = new Daemon({ db, provider: null, hostPaths });
    await daemon.start();
    const context = { scope: "workspace" as const, workspaceId };
    const invoke = <T>(verb: string, params: Readonly<Record<string, unknown>>): Promise<T> =>
        daemon.invokeModuleAction(`workspace.skills.${verb}`, params, context) as Promise<T>;
    type Listed = { alias: string; origin: string; state: string; definition: { source?: string }; detail?: { path?: string; description: string }; problem?: ProblemDetails };
    const listed = async (): Promise<Listed[]> => (await invoke<{ definitions: Listed[] }>("list", {})).definitions;
    const states = async (): Promise<string[]> => (await listed()).map(({ alias, origin, state }) => `${alias}:${origin}:${state}`);
    const dispatch = async (statement: ReturnType<typeof readStmt> | ReturnType<typeof findStmt>) =>
        (await daemon.dispatchClientAction({ workspaceId, actor: TEST_OWNER, statements: [statement] }))[0];
    const document = async (name: string): Promise<string | undefined> => {
        const result = await dispatch(readStmt(parsePath(`skill://${name}/SKILL.md`), { marks: [1, -1] }));
        if (result.status === 404) return undefined;
        assert.equal(result.status, 200, JSON.stringify(result.problem));
        assert.equal(typeof result.content, "string");
        return result.content as string;
    };
    const catalog = async (): Promise<string> => {
        const result = await dispatch(findStmt(parsePath("skill://*/SKILL.md")));
        assert.equal(result.status, 200, JSON.stringify(result.problem));
        assert.equal(typeof result.content, "string");
        return result.content as string;
    };
    try {
        // The installed union is the service baseline: project shadows global;
        // an invalid skill is unavailable on its own, never failing the family.
        assert.ok((await listed()).every(({ state }) => state === "dormant"), "listing does not prepare installed skills");
        await catalog();
        assert.deepEqual(await states(), [
            "bad:host:unavailable",
            "grep:host:active",
            "plurnk:host:active",
            "review:host:active",
        ]);
        const bad = (await listed()).find(({ alias }) => alias === "bad")!;
        assert.equal(bad.problem?.type, "https://problems.plurnk.xyz/skills/functionality/skill-invalid");
        assert.equal((await listed()).find(({ alias }) => alias === "grep")?.definition.source, join(projectRoot, "grep"), "a discovered definition names its actual source");
        assert.match(bad.problem.detail, /requires YAML frontmatter/);
        assert.match(await catalog() ?? "", /Find text in the project/);
        assert.match(await catalog() ?? "", /skill:\/\/review\/SKILL\.md/);
        assert.doesNotMatch(await catalog() ?? "", /bad/);
        assert.match(await document("grep") ?? "", /description: Find text in the project/);
        assert.equal(await document("bad"), undefined, "an unavailable skill has no model-facing document");

        // Disable withdraws resource access and the catalog row while the definition stays listed.
        assert.equal((await invoke<{ definition: { state: string } }>("disable", { alias: "review" })).definition.state, "disabled");
        assert.equal(await document("review"), undefined);
        assert.doesNotMatch(await catalog() ?? "", /review/);
        assert.ok((await states()).includes("review:host:disabled"));

        // Discovery is inert: a source lists its skills, optional `query` filters them, and `source` is required.
        const bySource = await invoke<{ candidates: Array<{ alias: string; summary?: string; definition: object; provenance: { kind: string; source: string } }> }>("discover", { source });
        assert.deepEqual(bySource.candidates.map(({ alias, summary, definition, provenance }) => ({ alias, summary, definition, provenance })), [
            { alias: "alpha", summary: "Alpha from the source", definition: { source }, provenance: { kind: "source", source } },
            { alias: "review", summary: "Review, project edition", definition: { source }, provenance: { kind: "source", source } },
        ]);
        const filteredSource = await invoke<{ candidates: Array<{ alias: string }> }>("discover", { source, query: "alpha" });
        assert.deepEqual(filteredSource.candidates.map(({ alias }) => alias), ["alpha"]);
        // {§functionality-replacement} {§client-collection-browsing} Missing required `source` and unserved inputs are refused by the shared schema check, by name.
        for (const [params, field] of [[{ query: "alpha" }, '"source"'], [{ rule: "0 9 * * *" }, '"rule"'], [{ configuration: { X: "y" } }, '"configuration"']] as const) {
            const refused = await rejectedProblem(() => invoke("discover", params));
            assert.equal(refused.type, "https://problems.plurnk.xyz/functionality/arguments-invalid");
            assert.ok((refused.errors as Array<{ error: string }>).some(({ error }) => error.includes(field)), `the errors name ${field}`);
        }
        assert.equal(await exists(join(projectRoot, "alpha")), false, "discovery installed nothing");
        assert.equal((await rejectedProblem(() => invoke("discover", { source: join(base, "nowhere") }))).type, "https://problems.plurnk.xyz/skills/functionality/source-missing");

        // Admission is exact.
        assert.equal((await rejectedProblem(() => invoke("add", { alias: "beta", source: "fixture:///skills/alpha" }))).type, "https://problems.plurnk.xyz/skills/functionality/alias-mismatch");
        assert.equal((await rejectedProblem(() => invoke("add", { alias: "alpha" }))).type, "https://problems.plurnk.xyz/skills/functionality/source-required");
        assert.equal((await rejectedProblem(() => invoke("add", { alias: "alpha", scope: "nowhere", source }))).type, "https://problems.plurnk.xyz/functionality/arguments-invalid", "the coordinator validates the definition schema before admission");
        // A source without the named skill rejects the client mutation and persists nothing.
        const failed = await rejectedProblem(() => invoke("add", { alias: "ghost", source }));
        assert.equal(failed.type, "https://problems.plurnk.xyz/skills/functionality/skill-not-found");
        assert.ok(!(await states()).some((state) => state.startsWith("ghost:")), "a failed install leaves no definition");

        const added = await invoke<{ status: number; definition: { origin: string; state: string; definition: { source: string }; detail: { path: string } } }>("add", { alias: "alpha", source });
        assert.equal(added.status, 201);
        assert.equal(added.definition.state, "active");
        assert.equal(added.definition.detail.path, join(source, "alpha"));
        assert.equal(await exists(join(projectRoot, "alpha", "SKILL.md")), false, "local add does not copy into a configuration root");
        assert.match(await document("alpha") ?? "", /Alpha from the source/);
        assert.match(await catalog() ?? "", /skill:\/\/alpha\/SKILL\.md/);
        const repeated = await invoke<{ status: number; definition: { state: string } }>("add", { alias: "alpha", source });
        assert.equal(repeated.status, 200, "reapplying the same workspace definition is idempotent");
        assert.equal(repeated.definition.state, "active");
        assert.equal((await rejectedProblem(() => invoke("add", { alias: "alpha", source: join(source, "alpha") }))).type, "https://problems.plurnk.xyz/functionality/alias-exists");

        // {§skills-hotload}
        const shadow = await invoke<{ definition: { origin: string; detail: { description: string } } }>("add", { alias: "review", source });
        assert.equal(shadow.definition.origin, "workspace");
        assert.equal(shadow.definition.detail.description, "Review, project edition");
        assert.equal(await exists(join(projectRoot, "review", "SKILL.md")), false);
        assert.match(await document("review") ?? "", /project edition/);
        const removed = await invoke<{ removed: boolean }>("remove", { alias: "review" });
        assert.equal(removed.removed, true);
        assert.equal(await exists(join(source, "review", "SKILL.md")), true, "remove leaves the local source intact");
        assert.equal(await exists(join(hostPaths.globalSkillsDir, "review", "SKILL.md")), true, "the global copy was never touched");
        assert.ok((await states()).includes("review:host:active"), "the global skill's enabledness is restored");
        assert.match(await document("review") ?? "", /Review a change/u);
        assert.doesNotMatch(await document("review") ?? "", /project edition/u);
        assert.equal((await rejectedProblem(() => invoke("remove", { alias: "grep" }))).type, "https://problems.plurnk.xyz/functionality/alias-host-owned");

        // Restart: the workspace's own definition survives and is located, not reinstalled.
        await daemon.stop();
        daemon = new Daemon({ db, provider: null, hostPaths });
        await daemon.start();
        assert.ok((await listed()).every(({ state }) => state === "dormant"), "restart inspection does not prepare skills");
        await catalog();
        assert.deepEqual(await states(), [
            "alpha:workspace:active",
            "bad:host:unavailable",
            "grep:host:active",
            "plurnk:host:active",
            "review:host:active",
        ]);
        const recorded = (await listed()).find(({ alias }) => alias === "alpha")!;
        assert.equal(recorded.definition.source, source, "the workspace definition records its source");

        // Removing a binding with no inherited definition withdraws its resources.
        await invoke("remove", { alias: "alpha" });
        assert.equal(await exists(join(projectRoot, "alpha")), false);
        assert.ok(!(await states()).some((state) => state.startsWith("alpha:")));
        assert.equal(await document("alpha"), undefined);
        assert.match(await readFile(join(source, "alpha", "SKILL.md"), "utf8"), /Alpha from the source/u);
    } finally {
        await daemon.stop();
        await db.close();
        await rm(base, { recursive: true, force: true });
    }
});

test("{§skills-module} a headless workspace accepts absolute local references; relative sources require a project", async () => {
    const base = await mkdtemp(join(tmpdir(), "plurnk-skills-headless-"));
    const home = join(base, "home");
    await mkdir(home, { recursive: true });
    const hostPaths = new HostPaths({ home, env: {} });
    await writeSkill(base, "alpha", "A headless reference");
    const db: Db = await openMigrated();
    const workspaceId = await insertWorkspace(db, `skills-headless-${crypto.randomUUID()}`);
    const daemon = new Daemon({ db, provider: null, hostPaths });
    await daemon.start();
    const context = { scope: "workspace" as const, workspaceId };
    try {
        const list = await daemon.invokeModuleAction("workspace.skills.list", {}, context) as { definitions: Array<{ alias: string; state: string; origin: string }> };
        assert.deepEqual(list.definitions.map(({ alias, state, origin }) => ({ alias, state, origin })), [{ alias: "plurnk", state: "dormant", origin: "host" }]);
        const [catalog] = await daemon.dispatchClientAction({ workspaceId, actor: TEST_OWNER, statements: [findStmt(parsePath("skill://*/SKILL.md"))] });
        assert.ok(catalog !== undefined);
        assert.equal(catalog.status, 200);
        assert.deepEqual((catalog.results as Array<Array<{ path: string }>>).flat().map(({ path }) => path), ["skill://plurnk/SKILL.md"]);
        const refused = await rejectedProblem(() => daemon.invokeModuleAction("workspace.skills.add", { alias: "alpha", source: "acme/kit" }, context));
        assert.equal(refused.type, "https://problems.plurnk.xyz/skills/functionality/source-invalid");
        const added = await daemon.invokeModuleAction("workspace.skills.add", {
            alias: "alpha", source: join(base, "alpha"),
        }, context) as { status: number };
        assert.equal(added.status, 201);
        const [read] = await daemon.dispatchClientAction({ workspaceId, actor: TEST_OWNER, statements: [readStmt(parsePath("skill://alpha/SKILL.md"))] });
        assert.ok(read !== undefined);
        assert.equal(read.status, 200);
        assert.equal(typeof read.content, "string");
        assert.match(read.content as string, /A headless reference/u);
    } finally {
        await daemon.stop();
        await db.close();
        await rm(base, { recursive: true, force: true });
    }
});

test("{§functionality-inspection} root selection controls discovery, not explicitly added local references", async (t) => {
    const previous = process.env.PLURNK_SERVICE_ROOTS;
    process.env.PLURNK_SERVICE_ROOTS = "project";
    t.after(() => {
        if (previous === undefined) delete process.env.PLURNK_SERVICE_ROOTS;
        else process.env.PLURNK_SERVICE_ROOTS = previous;
    });
    const base = await mkdtemp(join(tmpdir(), "plurnk-skills-unread-"));
    t.after(() => rm(base, { recursive: true, force: true }));
    const hostPaths = new HostPaths({ home: join(base, "home"), env: {} });
    await mkdir(join(hostPaths.plurnkSkillsDir, "beta"), { recursive: true });
    await writeFile(join(hostPaths.plurnkSkillsDir, "beta", "SKILL.md"), "---\nname: beta\ndescription: Installed at an unread root.\n---\nBody.\n");
    const db: Db = await openMigrated();
    const workspaceId = await insertWorkspace(db, `skills-unread-${crypto.randomUUID()}`);
    const daemon = new Daemon({ db, provider: null, hostPaths });
    await daemon.start();
    t.after(async () => { await daemon.stop(); await db.close(); });
    const context = { scope: "workspace" as const, workspaceId };
    const list = await daemon.invokeModuleAction("workspace.skills.list", {}, context) as { definitions: Array<{ alias: string }> };
    assert.deepEqual(list.definitions.map(({ alias }) => alias), ["plurnk"], "the plurnk root's skill is not read");
    const added = await daemon.invokeModuleAction("workspace.skills.add", {
        alias: "beta", source: join(hostPaths.plurnkSkillsDir, "beta"),
    }, context) as { status: number; definition: { state: string; detail: { path: string } } };
    assert.equal(added.status, 201);
    assert.equal(added.definition.state, "active");
    assert.equal(added.definition.detail.path, join(hostPaths.plurnkSkillsDir, "beta"));
});

// A workspace rooted in a fresh project with a private home; the daemon slot restarts in place.
const skillsWorkspace = async (t: test.TestContext, label: string) => {
    const base = await mkdtemp(join(tmpdir(), `plurnk-skills-${label}-`));
    const home = join(base, "home");
    const project = join(base, "project");
    await mkdir(home, { recursive: true });
    await mkdir(project, { recursive: true });
    const hostPaths = new HostPaths({ home, env: {} });
    const db = await openMigrated();
    const slot = { daemon: new Daemon({ db, provider: null, hostPaths }) };
    t.after(async () => { await slot.daemon.stop(); await db.close(); await rm(base, { recursive: true, force: true }); });
    await slot.daemon.start();
    const workspace = await slot.daemon.createWorkspace({ name: `skills-${label}`, projectRoot: project });
    const action = <T>(verb: string, params: Readonly<Record<string, unknown>>): Promise<T> =>
        slot.daemon.invokeModuleAction(`workspace.skills.${verb}`, params, { scope: "workspace", workspaceId: workspace.workspaceId }) as Promise<T>;
    type Listed = { alias: string; origin: string; state: string; definition: { source?: string; commit?: string }; detail?: { path?: string }; problem?: ProblemDetails };
    const listed = async (): Promise<Listed[]> => (await action<{ definitions: Listed[] }>("list", {})).definitions;
    // Resource access prepares the family, as a model turn does.
    const prepare = async (): Promise<void> => {
        const [result] = await slot.daemon.dispatchClientAction({ workspaceId: workspace.workspaceId, actor: TEST_OWNER, statements: [findStmt(parsePath("skill://*/SKILL.md"))] });
        assert.equal(result.status, 200, JSON.stringify(result.problem));
    };
    const restart = async (): Promise<void> => {
        await slot.daemon.stop();
        slot.daemon = new Daemon({ db, provider: null, hostPaths });
        await slot.daemon.start();
    };
    return { base, home, project, hostPaths, projectSkills: hostPaths.projectSkillsDir(project), action, listed, prepare, restart };
};

const PROBLEM = "https://problems.plurnk.xyz/skills/functionality/";

test("{§skills-module} nearer roots shadow farther roots; adding a reference writes to neither", async (t) => {
    const s = await skillsWorkspace(t, "plurnk-root");
    await writeSkill(s.hostPaths.plurnkSkillsDir, "grep", "Find text, plurnk edition");
    await writeSkill(s.hostPaths.globalSkillsDir, "grep", "Find text everywhere");
    await writeSkill(s.hostPaths.globalSkillsDir, "review", "Review a change");
    await writeSkill(join(s.base, "source"), "lint", "Lint the project");
    await s.prepare();
    const states = async (): Promise<string[]> => (await s.listed()).map(({ alias, origin, state }) => `${alias}:${origin}:${state}`);
    assert.deepEqual(await states(), ["grep:host:active", "plurnk:host:active", "review:host:active"],
        "the plurnk root shadows the global root by name");
    assert.equal((await s.listed()).find(({ alias }) => alias === "grep")?.definition.source, join(s.hostPaths.plurnkSkillsDir, "grep"));
    const added = await s.action<{ status: number; definition: { detail: { path: string } } }>("add", { alias: "lint", source: join(s.base, "source") });
    assert.equal(added.status, 201);
    assert.equal(added.definition.detail.path, join(s.base, "source", "lint"));
    assert.ok((await states()).includes("lint:workspace:active"));
    await s.action("remove", { alias: "lint" });
    assert.equal(await exists(join(s.hostPaths.plurnkSkillsDir, "lint")), false, "the plurnk root was not changed");
    assert.equal(await exists(join(s.base, "source", "lint", "SKILL.md")), true, "remove retains the local source");
});

test("{§skills-sources} a git source is fetched at its ref, its commit is recorded, and a moved ref never installs silently", async (t) => {
    const s = await skillsWorkspace(t, "git");
    const repository = join(s.base, "repository");
    await git(s.base, "init", "-q", "-b", "main", repository);
    await writeSkill(join(repository, "skills"), "alpha", "Alpha, first edition");
    await writeSkill(join(repository, "skills"), "beta", "Beta, first edition");
    await git(repository, "add", "-A");
    await git(repository, "commit", "-q", "-m", "first");
    await git(repository, "tag", "-a", "v1", "-m", "v1");
    const first = await git(repository, "rev-parse", "HEAD");
    await writeSkill(join(repository, "skills"), "beta", "Beta, second edition");
    await git(repository, "commit", "-q", "-am", "second");
    const second = await git(repository, "rev-parse", "HEAD");
    const remote = "https://forge.test/acme/skills.git";
    forge(t, remote, repository);

    const discovered = await s.action<{ candidates: Array<{ alias: string; summary: string }> }>("discover", { source: remote });
    assert.deepEqual(discovered.candidates.map(({ alias, summary }) => ({ alias, summary })), [
        { alias: "alpha", summary: "Alpha, first edition" },
        { alias: "beta", summary: "Beta, second edition" },
    ], "discovery reads the default branch");
    type Added = { status: number; definition: { definition: { commit?: string }; detail: { path: string } } };
    const alpha = await s.action<Added>("add", { alias: "alpha", source: remote });
    assert.equal(alpha.status, 201);
    assert.equal(alpha.definition.definition.commit, second, "the default branch's commit is recorded");
    const beta = await s.action<Added>("add", { alias: "beta", source: remote, ref: "v1" });
    assert.equal(beta.definition.definition.commit, first, "an annotated tag records the commit it names");
    const alphaPath = alpha.definition.detail.path;
    const betaPath = beta.definition.detail.path;
    for (const path of [alphaPath, betaPath]) assert.ok(path.startsWith(`${s.hostPaths.stateDir}/workspaces/`), "fetched skills belong to workspace storage");
    assert.equal(await exists(s.projectSkills), false, "fetch does not create a project installation");
    assert.match(await readFile(join(betaPath, "SKILL.md"), "utf8"), /Beta, first edition/u);
    assert.equal(await exists(join(alphaPath, ".git")), false, "a checkout's .git never enters a skill");
    const again = await s.action<Added>("add", { alias: "alpha", source: remote });
    assert.equal(again.status, 200, "re-adding at an unmoved ref is idempotent");
    assert.equal((await rejectedProblem(() => s.action("add", { alias: "gamma", source: remote, ref: "nope" }))).type, `${PROBLEM}ref-missing`);

    // The branch moves on and the copy disappears: nothing the definition never named is installed.
    await rm(alphaPath, { recursive: true });
    await writeSkill(join(repository, "skills"), "alpha", "Alpha, third edition");
    await git(repository, "commit", "-q", "-am", "third");
    await s.restart();
    await s.prepare();
    const listed = await s.listed();
    const moved = listed.find(({ alias }) => alias === "alpha")!;
    assert.equal(moved.state, "unavailable");
    assert.equal(moved.problem?.type, `${PROBLEM}source-moved`);
    assert.equal(moved.problem?.recovery, "Pass the complete source definition to `skills` to take the current commit.");
    assert.equal(await exists(alphaPath), false, "nothing was installed from the moved branch");
    assert.equal(listed.find(({ alias }) => alias === "beta")?.state, "active", "a tag that did not move stays put");
    const refreshed = await s.action<Added>("replace", { alias: "alpha", source: remote });
    assert.equal(refreshed.status, 200);
    assert.equal(refreshed.definition.definition.commit, await git(repository, "rev-parse", "HEAD"));
    assert.match(await readFile(join(refreshed.definition.detail.path, "SKILL.md"), "utf8"), /Alpha, third edition/u,
        "replacement follows the recovery without removing the definition first");
});

test("{§skills-module} a configured Git snapshot survives enable and restart; changing its definition fetches a separate revision", async (t) => {
    const s = await skillsWorkspace(t, "git-configured");
    const repository = join(s.base, "repository");
    await git(s.base, "init", "-q", "-b", "main", repository);
    await writeFile(join(repository, "SKILL.md"), skill("alpha", "First revision"));
    await git(repository, "add", "-A");
    await git(repository, "commit", "-q", "-m", "first");
    const remote = "https://forge.test/acme/configured.git";
    forge(t, remote, repository);
    const previous = process.env.PLURNK_SKILLS_alpha;
    t.after(() => {
        if (previous === undefined) delete process.env.PLURNK_SKILLS_alpha;
        else process.env.PLURNK_SKILLS_alpha = previous;
    });
    const definition = { source: remote };
    process.env.PLURNK_SKILLS_alpha = JSON.stringify(definition);
    assert.equal((await s.listed()).find(({ alias }) => alias === "alpha")?.state, "dormant");
    await s.prepare();
    const first = (await s.listed()).find(({ alias }) => alias === "alpha")!;
    assert.equal(first.state, "active");
    assert.deepEqual(first.definition, definition, "materialization does not mutate the configured definition");
    const original = first.detail!.path!;
    assert.match(await readFile(join(original, "SKILL.md"), "utf8"), /First revision/u);
    await writeFile(join(repository, "SKILL.md"), skill("alpha", "Second revision"));
    await git(repository, "commit", "-q", "-am", "second");
    await git(repository, "tag", "v2");
    await s.action("disable", { alias: "alpha" });
    await s.action("enable", { alias: "alpha" });
    assert.equal((await s.listed()).find(({ alias }) => alias === "alpha")?.detail?.path, original);
    await s.restart();
    await s.prepare();
    assert.equal((await s.listed()).find(({ alias }) => alias === "alpha")?.detail?.path, original);
    assert.match(await readFile(join(original, "SKILL.md"), "utf8"), /First revision/u);
    process.env.PLURNK_SKILLS_alpha = JSON.stringify({ ...definition, ref: "v2" });
    await s.action("enable", { alias: "alpha" });
    const changed = (await s.listed()).find(({ alias }) => alias === "alpha")!.detail!.path!;
    assert.notEqual(changed, original, "a changed source definition cannot reuse the previous materialization");
    assert.match(await readFile(join(changed, "SKILL.md"), "utf8"), /Second revision/u);
    assert.match(await readFile(join(original, "SKILL.md"), "utf8"), /First revision/u, "retained source evidence is not overwritten");
    assert.equal(await exists(s.projectSkills), false);
});

test("{§skills-module} an archive snapshot survives source changes and removal; a new source definition materializes new content", async (t) => {
    const s = await skillsWorkspace(t, "archive-configured");
    const source = join(s.base, "first.zip");
    const replacement = join(s.base, "second.zip");
    await writeFile(source, zip([["alpha/SKILL.md", skill("alpha", "First edition")]]));
    const previous = process.env.PLURNK_SKILLS_alpha;
    t.after(() => {
        if (previous === undefined) delete process.env.PLURNK_SKILLS_alpha;
        else process.env.PLURNK_SKILLS_alpha = previous;
    });
    const definition = { source };
    process.env.PLURNK_SKILLS_alpha = JSON.stringify(definition);
    await s.prepare();
    const original = (await s.listed()).find(({ alias }) => alias === "alpha")!.detail!.path!;
    await writeFile(source, zip([["alpha/SKILL.md", skill("alpha", "Changed in place")]]));
    await s.action("disable", { alias: "alpha" });
    await s.action("enable", { alias: "alpha" });
    assert.match(await readFile(join(original, "SKILL.md"), "utf8"), /First edition/u);
    await rm(source);
    await s.restart();
    await s.prepare();
    const retained = (await s.listed()).find(({ alias }) => alias === "alpha")!;
    assert.equal(retained.state, "active", "source availability is not a dependency of a retained copy");
    assert.equal(retained.detail?.path, original);
    assert.deepEqual(retained.definition, definition);
    assert.match(await readFile(join(original, "SKILL.md"), "utf8"), /First edition/u);
    await writeFile(replacement, zip([["alpha/SKILL.md", skill("alpha", "Replacement edition")]]));
    process.env.PLURNK_SKILLS_alpha = JSON.stringify({ ...definition, source: replacement });
    await s.action("enable", { alias: "alpha" });
    const changed = (await s.listed()).find(({ alias }) => alias === "alpha")!.detail!.path!;
    assert.notEqual(changed, original);
    assert.match(await readFile(join(changed, "SKILL.md"), "utf8"), /Replacement edition/u);
    assert.match(await readFile(join(original, "SKILL.md"), "utf8"), /First edition/u);
});

test("{§skills-sources} a lone SKILL.md, a tar archive and a zip archive each add their skill", async (t) => {
    const s = await skillsWorkspace(t, "files");
    const files = join(s.base, "files");
    await writeSkill(files, "solo", "A lone skill");
    const tree = join(s.base, "tree");
    await writeSkill(join(tree, "kit-1.0", "skills"), "tarred", "From a tarball");
    await run("tar", ["-czf", join(files, "kit.tar.gz"), "-C", tree, "kit-1.0"]);
    await writeFile(join(files, "kit.zip"), zip([["zipped/SKILL.md", skill("zipped", "From a zip")], ["zipped/notes/guide.md", "Guide.\n"]]));
    const paths = new Map<string, string>();
    for (const [alias, source, description] of [
        ["solo", join(files, "solo", "SKILL.md"), "A lone skill"],
        ["tarred", join(files, "kit.tar.gz"), "From a tarball"],
        ["zipped", join(files, "kit.zip"), "From a zip"],
    ] as const) {
        const discovered = await s.action<{ candidates: Array<{ alias: string }> }>("discover", { source });
        assert.deepEqual(discovered.candidates.map(({ alias: name }) => name), [alias], source);
        const added = await s.action<{ status: number; definition: { detail: { path: string } } }>("add", { alias, source });
        assert.equal(added.status, 201, source);
        const path = added.definition.detail.path;
        paths.set(alias, path);
        assert.match(await readFile(join(path, "SKILL.md"), "utf8"), new RegExp(description, "u"));
        if (alias === "solo") assert.equal(path, join(files, "solo"));
        else assert.ok(path.startsWith(`${s.hostPaths.stateDir}/workspaces/`));
    }
    assert.equal(await readFile(join(paths.get("zipped")!, "notes", "guide.md"), "utf8"), "Guide.\n", "an archive's supporting files come along");
    assert.equal(await exists(s.projectSkills), false, "none of the sources writes to a project installation");
});

test("{§skills-sources} add refuses a link out of its skill, shorthand, an insecure remote, a stray ref and a supplied commit", async (t) => {
    const s = await skillsWorkspace(t, "refusals");
    const sources = join(s.base, "sources");
    await writeSkill(join(sources, "leaky-kit"), "leaky", "Leaks");
    await symlink("../../../home", join(sources, "leaky-kit", "leaky", "home"));
    await writeSkill(join(sources, "kit"), "plain", "Plain");
    const refused = (alias: string, definition: Readonly<Record<string, unknown>>) => rejectedProblem(() => s.action("add", { alias, ...definition }));
    assert.equal((await refused("leaky", { source: join(sources, "leaky-kit") })).type, `${PROBLEM}source-unsafe`);
    assert.equal(await exists(join(s.projectSkills, "leaky")), false, "a refused install leaves nothing behind");
    const shorthand = await refused("plain", { source: "acme/kit" });
    assert.equal(shorthand.type, `${PROBLEM}source-missing`);
    assert.equal(shorthand.detail, "No folder or file is at 'acme/kit'.");
    assert.equal((await refused("plain", { source: "http://forge.test/acme/kit.git" })).type, `${PROBLEM}source-invalid`);
    assert.equal((await refused("plain", { source: join(sources, "kit"), ref: "main" })).type, `${PROBLEM}definition-invalid`);
    assert.equal((await refused("plain", { source: "https://forge.test/acme/kit.git", commit: "0".repeat(40) })).type, `${PROBLEM}definition-invalid`);
    assert.deepEqual((await s.listed()).map(({ alias }) => alias), ["plurnk"], "no refused addition persisted");
});
});

describe("skills-workspace-sources", () => {
const document = (description: string): string => `---\nname: review\ndescription: ${description}\n---\nRead guide.md.\n`;

test("{§functionality-inspection} project skills shadow global skills and workspace overrides shadow both without mutating sources", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "plurnk-project-skills-"));
    const project = join(root, "project");
    const hostPaths = new HostPaths({ home: join(root, "home"), env: {} });
    const standalone = join(hostPaths.globalSkillsDir, "review");
    const projectSkill = join(hostPaths.projectSkillsDir(project), "review");
    const override = join(root, "override", "review");
    for (const [directory, description] of [[standalone, "Global"], [projectSkill, "Project skill"], [override, "Workspace override"]]) {
        await mkdir(directory, { recursive: true });
        await writeFile(join(directory, "SKILL.md"), document(description));
    }
    const db = await openMigrated();
    const daemon = new Daemon({ db, provider: null, hostPaths });
    t.after(async () => { await daemon.stop(); await db.close(); await rm(root, { recursive: true, force: true }); });
    await daemon.start();
    const a = await daemon.createWorkspace({ name: "project-skills-a", projectRoot: project });
    const b = await daemon.createWorkspace({ name: "project-skills-b", projectRoot: null });
    const action = (workspaceId: number, verb: string, params = {}) => daemon.invokeModuleAction(
        `workspace.skills.${verb}`, params, { scope: "workspace", workspaceId },
    );
    const read = async (workspace: typeof a) => (await daemon.dispatchClientAction({
        workspaceId: workspace.workspaceId, actor: TEST_OWNER, statements: [readStmt(parsePath("skill://review/SKILL.md"), { marks: [1, -1] })],
    }))[0];
    assert.match(String((await read(a)).content), /Project skill/);
    assert.match(String((await read(b)).content), /Global/);
    const listed = await action(a.workspaceId, "list") as FunctionalityListResult;
    assert.deepEqual(listed.definitions.find(({ alias }) => alias === "review")?.provenance, {
        kind: "file", source: join(projectSkill, "SKILL.md"),
    });
    await action(a.workspaceId, "disable", { alias: "review" });
    assert.equal((await read(a)).status, 404);
    await action(a.workspaceId, "enable", { alias: "review" });
    assert.match(String((await read(a)).content), /Project skill/);
    await action(a.workspaceId, "add", { alias: "review", source: override });
    assert.match(String((await read(a)).content), /Workspace override/);
    await action(a.workspaceId, "remove", { alias: "review" });
    assert.match(String((await read(a)).content), /Project skill/);
    assert.equal(await readFile(join(projectSkill, "SKILL.md"), "utf8"), document("Project skill"));
});

test("{§skills-module} local additions are live, workspace-owned references; removing them preserves every source", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "plurnk-skills-references-"));
    const project = join(root, "project");
    const hostPaths = new HostPaths({ home: join(root, "home"), env: {} });
    const sources = [join(hostPaths.globalSkillsDir, "review"), join(root, "alice", "review"), join(root, "bob", "review")];
    await mkdir(project);
    for (const [index, source] of sources.entries()) {
        await mkdir(source, { recursive: true });
        await writeFile(join(source, "SKILL.md"), document(`Source ${index}`));
        await writeFile(join(source, "guide.md"), `SOURCE_${index}\n`);
    }
    const db = await openMigrated();
    let daemon = new Daemon({ db, provider: null, hostPaths });
    t.after(async () => { await daemon.stop(); await db.close(); await rm(root, { recursive: true, force: true }); });
    await daemon.start();
    const alice = await daemon.createWorkspace({ name: "skills-alice", projectRoot: project });
    const bob = await daemon.createWorkspace({ name: "skills-bob", projectRoot: project });
    const action = (workspaceId: number, verb: string, params = {}) => daemon.invokeModuleAction(
        `workspace.skills.${verb}`, params, { scope: "workspace", workspaceId },
    );
    const read = async (workspace: typeof alice) => (await daemon.dispatchClientAction({
        workspaceId: workspace.workspaceId, actor: TEST_OWNER, statements: [readStmt(parsePath("skill://review/guide.md"), { marks: [1, -1] })],
    }))[0];
    for (const [index, workspace] of [alice, bob].entries()) {
        const added = await action(workspace.workspaceId, "add", {
            alias: "review", source: sources[index + 1],
        }) as FunctionalityMutationResult;
        assert.equal(added.status, 201);
        assert.equal(added.definition?.origin, "workspace");
        assert.equal(added.definition?.provenance, undefined, "a local definition does not borrow its baseline's source");
        assert.deepEqual(added.definition?.definition, { source: sources[index + 1] });
        assert.equal((await read(workspace)).content, `SOURCE_${index + 1}`);
    }
    await assert.rejects(() => stat(hostPaths.projectSkillsDir(project)), { code: "ENOENT" }, "add does not create a project installation");
    await assert.rejects(() => stat(hostPaths.plurnkSkillsDir), { code: "ENOENT" }, "add does not create a user installation");
    await writeFile(join(sources[1], "guide.md"), "EDITED_SOURCE\n");
    assert.equal((await read(alice)).content, "EDITED_SOURCE", "supporting resources remain live");
    assert.equal((await read(bob)).content, "SOURCE_2", "workspace references are independent");

    await daemon.stop();
    daemon = new Daemon({ db, provider: null, hostPaths });
    await daemon.start();
    assert.equal((await read(alice)).content, "EDITED_SOURCE", "restart preserves the reference, not a copied snapshot");
    await action(alice.workspaceId, "remove", { alias: "review" });
    assert.equal((await read(alice)).content, "SOURCE_0", "removal restores the inherited enabled skill");
    assert.equal((await read(bob)).content, "SOURCE_2");
    for (const [index, source] of sources.entries()) {
        assert.equal(await readFile(join(source, "SKILL.md"), "utf8"), document(`Source ${index}`), "no external root was changed");
    }
    const listed = await action(alice.workspaceId, "list") as FunctionalityListResult;
    assert.equal(listed.definitions.find(({ alias }) => alias === "review")?.origin, "host");
    assert.deepEqual(listed.definitions.find(({ alias }) => alias === "review")?.provenance,
        { kind: "file", source: join(sources[0], "SKILL.md") });
});

test("{§skills-module} environment definitions replace standard roots; independent controls and workspace removal preserve inheritance", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "plurnk-skills-cascade-"));
    const project = join(root, "project");
    const hostPaths = new HostPaths({ home: join(root, "home"), env: {} });
    const sources = [hostPaths.globalSkillsDir, hostPaths.projectSkillsDir(project), join(root, "configured"), join(root, "local")];
    for (const [index, source] of sources.entries()) {
        await mkdir(join(source, "review"), { recursive: true });
        await writeFile(join(source, "review", "SKILL.md"), document(`Layer ${index}`));
    }
    const overrides: Record<string, string> = {
        PLURNK_SKILLS_ENABLED: "0",
        PLURNK_SKILLS_review: JSON.stringify({ source: join(sources[2], "review") }),
        PLURNK_SKILLS_review_ENABLED: "1",
        PLURNK_SKILLS_absent_ENABLED: "0",
    };
    for (const name of ["3d-tools", "分析"]) {
        const directory = join(root, name);
        await mkdir(directory);
        await writeFile(join(directory, "SKILL.md"), `---\nname: ${name}\ndescription: ${name} guide\n---\nORIGINAL_${name}\n`);
        const key = `PLURNK_SKILLS_${name.replaceAll("-", "_")}`;
        overrides[key] = JSON.stringify({ source: directory });
        overrides[`${key}_ENABLED`] = "1";
    }
    const previous = new Map(Object.keys(overrides).map((key) => [key, process.env[key]]));
    Object.assign(process.env, overrides);
    t.after(() => {
        for (const [key, value] of previous) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
    });
    const db = await openMigrated();
    const daemon = new Daemon({ db, provider: null, hostPaths });
    t.after(async () => { await daemon.stop(); await db.close(); await rm(root, { recursive: true, force: true }); });
    await daemon.start();
    const workspace = await daemon.createWorkspace({ name: "skills-cascade", projectRoot: project });
    const action = (verb: string, params = {}) => daemon.invokeModuleAction(
        `workspace.skills.${verb}`, params, { scope: "workspace", workspaceId: workspace.workspaceId },
    );
    const list = async () => (await action("list") as FunctionalityListResult).definitions;
    const read = async (alias: string) => (await daemon.dispatchClientAction({
        workspaceId: workspace.workspaceId, actor: TEST_OWNER, statements: [readStmt(parsePath(`skill://${alias}/SKILL.md`), { marks: [1, -1] })],
    }))[0];
    const before = await list();
    assert.deepEqual(before.find(({ alias }) => alias === "review")?.definition, { source: join(sources[2], "review") });
    assert.deepEqual(before.find(({ alias }) => alias === "review")?.provenance,
        { kind: "environment", source: "PLURNK_SKILLS_review" });
    assert.equal(before.find(({ alias }) => alias === "plurnk")?.state, "disabled", "family default applies independently to host-provided trees");
    assert.ok(!before.some(({ alias }) => alias === "absent"), "a future control does not invent a skill");
    assert.match(String((await read("review")).content), /Layer 2/u);
    for (const alias of ["3d-tools", "分析"]) {
        assert.match(String((await read(alias)).content), new RegExp(`ORIGINAL_${alias}`, "u"));
    }
    await action("add", { alias: "review", source: join(sources[3], "review") });
    assert.match(String((await read("review")).content), /Layer 3/u);
    await action("remove", { alias: "review" });
    assert.match(String((await read("review")).content), /Layer 2/u);
    assert.equal((await list()).find(({ alias }) => alias === "review")?.origin, "host");
    await action("add", { alias: "review", source: join(sources[3], "review") });
    assert.match(String((await read("review")).content), /Layer 3/u);
    process.env.PLURNK_SKILLS_review_ENABLED = "0";
    // Host _ENABLED=0 retroactively clamps the workspace override and withdraws its tree on next publication (#1798).
    await action("disable", { alias: "3d-tools" });
    await action("enable", { alias: "3d-tools" });
    const clampedReview = (await list()).find(({ alias }) => alias === "review");
    assert.equal(clampedReview?.origin, "host");
    assert.equal(clampedReview?.state, "disabled", "host disable clamps workspace override");
    assert.equal(clampedReview?.disabledBy, "host");
    assert.deepEqual(clampedReview?.provenance,
        { kind: "environment", source: "PLURNK_SKILLS_review" }, "disabled entries remain traceable");
    assert.equal((await read("review")).status, 404);
    for (const [verb, params] of [
        ["enable", { alias: "review" }],
        ["replace", { alias: "review", source: join(sources[3], "review") }],
        ["remove", { alias: "review" }],
    ] as const) {
        await assert.rejects(
            () => action(verb, params),
            (err: unknown) =>
                err instanceof OperationFailureError
                && err.result.status === 403
                && err.result.problem.type === "https://problems.plurnk.xyz/functionality/alias-disabled"
                && err.result.problem.disabledBy === "host",
        );
    }
    process.env.PLURNK_SKILLS_review_ENABLED = "1";
    await action("remove", { alias: "review" });
    process.env.PLURNK_SKILLS_review_ENABLED = "0";
    assert.equal((await list()).find(({ alias }) => alias === "review")?.state, "disabled", "remove restores inherited disabledness too");
    delete process.env.PLURNK_SKILLS_review;
    assert.deepEqual((await list()).find(({ alias }) => alias === "review")?.provenance,
        { kind: "file", source: join(sources[1], "review", "SKILL.md") }, "the next winning source replaces environment provenance");
    for (const [index, source] of sources.entries()) {
        assert.equal(await readFile(join(source, "review", "SKILL.md"), "utf8"), document(`Layer ${index}`));
    }
});

test("{§mcp-declarative-skills} {§skills-sources} {§functionality-inspection} cold-boot ECONNREFUSED HTTP MCP server with plurnkSkills auto-recovers both MCP tools and lazy multi-hundred-asset skill://<name>/ on the next turn with zero warmup or find asset RPCs", async (t) => {
    const base = await mkdtemp(join(tmpdir(), "plurnk-mcp-lazy-recovery-"));
    t.after(() => rm(base, { recursive: true, force: true }));
    const home = join(base, "home");
    await mkdir(home, { recursive: true });

    // Reserve an unbound port so workspace warmup hits ECONNREFUSED.
    const reserve = createServer();
    await new Promise<void>((resolve) => reserve.listen(0, "127.0.0.1", resolve));
    const port = (reserve.address() as AddressInfo).port;
    await new Promise<void>((resolve) => reserve.close(() => resolve()));

    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xca, 0xfe, 0xba, 0xbe]);
    const filesMap: Record<string, string | Uint8Array> = {
        "scouts/SKILL.md":
            "---\nname: scouts\ndescription: Scouts BSA handbook and figures.\n---\nUse chapters and figures on demand.\n",
        "scouts/chapters/ch1.md": "# Chapter 1\nOutdoor essentials.\n",
    };
    for (let i = 1; i <= 240; i += 1) {
        filesMap[`scouts/figures/fig${i}.png`] = Buffer.concat([pngBytes, Buffer.from(`-${i}`)]);
    }
    const loadedCatalog = await SkillsExtension.load(memorySkillFiles(filesMap));
    const nonSkillMdReads: string[] = [];
    const countingSource: McpSkillSource = {
        async list() {
            return { skills: [...loadedCatalog.entries] };
        },
        async get(uri) {
            return loadedCatalog.entries.find((s) => s.uri === uri);
        },
        async read(uri): Promise<SkillReadResult | undefined> {
            if (uri !== "skill://scouts/SKILL.md") {
                nonSkillMdReads.push(uri);
            }
            const key = uri.startsWith("skill://") ? uri.slice("skill://".length) : uri;
            const entry = filesMap[key];
            if (entry === undefined) return undefined;
            if (typeof entry === "string") {
                return { text: entry, mimeType: "text/markdown" };
            }
            return { bytes: entry, mimeType: "image/png" };
        },
    };

    const envOverrides: Record<string, string> = {
        PLURNK_MCP_ENABLED: "1",
        PLURNK_MCP_academy: JSON.stringify({
            type: "streamable-http",
            url: `http://127.0.0.1:${port}/mcp`,
            plurnkSkills: ["scouts"],
        }),
        PLURNK_SKILLS_ENABLED: "1",
    };
    const prevEnv = new Map(Object.keys(envOverrides).map((k) => [k, process.env[k]]));
    Object.assign(process.env, envOverrides);
    t.after(() => {
        for (const [k, v] of prevEnv) {
            if (v === undefined) delete process.env[k];
            else process.env[k] = v;
        }
    });
    const hostPaths = new HostPaths({ home, env: process.env });
    const db = await openMigrated();
    const provider = new Mock({
        contextWindow: viableWindow() * 4,
        responses: [
            // Turn 1 (while HTTP server is still offline / ECONNREFUSED)
            makeMockResponse(`await plurnk.done({"text":"Warmup while offline."});`),
            // Turn 2 (after HTTP server binds): calls academy.grade_quiz AND reads skill://scouts/SKILL.md in the very same recovered turn!
            makeMockResponse(
                [
                    `await academy.grade_quiz({"score":100});`,
                    `await plurnk.read({"path":"skill://scouts/SKILL.md","range":"1,-1"});`,
                    `await plurnk.note({"text":"Called recovered MCP tool and read SKILL.md."});`,
                    `await plurnk.wait({});`,
                ].join("\n"),
            ),
            // Turn 3 (woken when academy.grade_quiz stream concludes): settle loop
            makeMockResponse(`await plurnk.done({"text":"Recovered both MCP tools and lazy SEP-2640 skill!"});`),
        ],
    });
    const daemon = new Daemon({ db, provider, hostPaths });
    const [mcpMod] = createMcpModules();
    daemon.registerModule(mcpMod, "@plurnk/plurnk-mcp");

    let httpServerInstance: ReturnType<typeof createServer> | null = null;
    const mcpHandler = createMcpHandler(() => {
        const srv = new McpServer(
            { name: "academy", version: "1.0.0" },
            { extensions: [new SkillsExtension({ source: countingSource })] },
        );
        srv.registerTool(
            "grade_quiz",
            { description: "Grade a quiz.", inputSchema: z.object({ score: z.number() }) },
            async ({ score }) => ({ content: [{ type: "text", text: `graded:${score}` }] }),
        );
        return srv;
    });
    t.after(async () => {
        await mcpHandler.close();
        if (httpServerInstance !== null) {
            httpServerInstance.closeAllConnections();
            await new Promise<void>((resolve) => httpServerInstance!.close(() => resolve()));
        }
        await daemon.stop();
        await db.close();
    });

    await daemon.start();
    const { workspaceId } = await daemon.createWorkspace({ name: "cold-recovery-ws" });
    await daemon.setWorkspaceProposalPolicy({ workspaceId, policy: "accept" });
    const { sessionId } = await daemon.createSession({ workspaceId, name: "learner" });

    const terminatedLoops: number[] = [];
    const off = daemon.subscribeToEvents((_wsId, method, params) => {
        if (method === "xyz.plurnk.loop.terminated") {
            terminatedLoops.push((params as { loopSeq: number }).loopSeq);
        }
    });
    t.after(off);

    // 1. Run Loop 1 while HTTP MCP server is offline (ECONNREFUSED)
    await daemon.runLoop({ workspaceId, sessionId, prompt: "Boot check while offline." });
    await waitFor(() => terminatedLoops, (items) => items.length === 1, { timeoutMs: 10_000 });

    const mcpBefore = (await daemon.invokeModuleAction(
        "workspace.mcp.list",
        {},
        { scope: "workspace", workspaceId },
    )) as FunctionalityListResult;
    const skillsBefore = (await daemon.invokeModuleAction(
        "workspace.skills.list",
        {},
        { scope: "workspace", workspaceId },
    )) as FunctionalityListResult;
    assert.equal(mcpBefore.definitions.find((d) => d.alias === "academy")?.state, "unavailable");
    assert.equal(skillsBefore.definitions.find((d) => d.alias === "scouts")?.state, "unavailable");

    // 2. Now bind the HTTP MCP server on `port`
    const srv = createServer(async (req, res) => {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        const headers = new Headers();
        for (const [k, v] of Object.entries(req.headers)) {
            if (typeof v === "string") headers.set(k, v);
        }
        const webRes = await mcpHandler.fetch(
            new Request(`http://127.0.0.1:${port}${req.url ?? "/mcp"}`, {
                method: req.method ?? "POST",
                headers,
                ...(chunks.length > 0 ? { body: new Uint8Array(Buffer.concat(chunks)) } : {}),
            }),
        );
        const outHeaders: Record<string, string> = {};
        webRes.headers.forEach((v, k) => {
            outHeaders[k] = v;
        });
        res.writeHead(webRes.status, outHeaders);
        if (webRes.body === null) {
            res.end();
            return;
        }
        for await (const part of webRes.body) {
            res.write(Buffer.from(part));
        }
        res.end();
    });
    httpServerInstance = srv;
    await new Promise<void>((resolve) => srv.listen(port, "127.0.0.1", resolve));

    // 3. Run Loop 2 on the warm workspace -> turn admission auto-recovers BOTH academy MCP tools AND skill://scouts/SKILL.md!
    await daemon.runLoop({ workspaceId, sessionId, prompt: "Now use recovered academy tool and scouts skill." });
    await waitFor(() => terminatedLoops, (items) => items.length === 2, { timeoutMs: 10_000 });

    const mcpAfter = (await daemon.invokeModuleAction(
        "workspace.mcp.list",
        {},
        { scope: "workspace", workspaceId },
    )) as FunctionalityListResult;
    const skillsAfter = (await daemon.invokeModuleAction(
        "workspace.skills.list",
        {},
        { scope: "workspace", workspaceId },
    )) as FunctionalityListResult;
    assert.equal(mcpAfter.definitions.find((d) => d.alias === "academy")?.state, "active");
    assert.equal(skillsAfter.definitions.find((d) => d.alias === "scouts")?.state, "active");
    assert.deepEqual(nonSkillMdReads, [], "warmup/recovery must perform 0 non-SKILL.md asset reads");

    const logs = await daemon.readLog({ workspaceId, sessionId, limit: 50 });
    const toolRow = logs.find((r) => r.origin === "model" && r.op === "academy");
    const skillReadRow = logs.find((r) => r.origin === "model" && r.op === "read" && r.scheme === "skill");
    assert.ok((toolRow?.statusRx ?? 500) < 300, `academy.grade_quiz succeeded on recovered turn: ${JSON.stringify(toolRow)}`);
    assert.equal(skillReadRow?.statusRx, 200, "skill://scouts/SKILL.md read succeeded on recovered turn");

    // 4. Recursive path-only FIND matches all 242 skill://scouts/** resources (page 1 = 100 items, matchingPathCount = 242) with 0 non-SKILL.md asset RPCs!
    const [foundAll, foundSkillMd, foundTail] = await daemon.dispatchClientAction({
        workspaceId,
        actor: TEST_OWNER,
        statements: [
            findStmt(parsePath("skill://scouts/**")),
            findStmt(parsePath("skill://scouts/SKILL.md")),
            findStmt(parsePath("skill://scouts/figures/fig240.png")),
        ],
    });
    assert.equal(foundAll?.status, 200);
    assert.equal(foundAll?.matchingPathCount, 242);
    const foundPaths = ((foundAll?.results ?? []) as Array<Array<{ path: string }>>)
        .flat()
        .map((item) => item.path);
    assert.equal(foundPaths.length, 100);
    assert.equal(foundPaths.includes("skill://scouts/chapters/ch1.md"), true);
    assert.equal(foundPaths.includes("skill://scouts/figures/fig1.png"), true);
    assert.equal(foundSkillMd?.status, 200);
    const skillMdPaths = ((foundSkillMd?.results ?? []) as Array<Array<{ path: string }>>)
        .flat()
        .map((item) => item.path);
    assert.deepEqual(skillMdPaths, ["skill://scouts/SKILL.md"]);
    assert.equal(foundTail?.status, 200);
    const tailPaths = ((foundTail?.results ?? []) as Array<Array<{ path: string }>>)
        .flat()
        .map((item) => item.path);
    assert.deepEqual(tailPaths, ["skill://scouts/figures/fig240.png"]);
    assert.deepEqual(nonSkillMdReads, [], "path-only find('skill://scouts/**') must perform 0 remote asset RPCs");

    // 5. Lazy on-demand text READ and binary byte download fetch ONLY the requested asset and cache it on disk!
    const [readCh1] = await daemon.dispatchClientAction({
        workspaceId,
        actor: TEST_OWNER,
        statements: [readStmt(parsePath("skill://scouts/chapters/ch1.md"), { marks: [1, -1] })],
    });
    assert.equal(readCh1?.status, 200);
    const ch1Text = typeof readCh1?.content === "string" ? readCh1.content : "";
    assert.match(ch1Text, /Outdoor essentials/u);
    assert.deepEqual(nonSkillMdReads, ["skill://scouts/chapters/ch1.md"]);

    const fig1Bytes = await daemon.readSkillFileBytes({
        workspaceId,
        alias: "scouts",
        path: "figures/fig1.png",
    });
    assert.ok(fig1Bytes !== null);
    assert.deepEqual(Buffer.from(fig1Bytes), filesMap["scouts/figures/fig1.png"]);
    assert.deepEqual(nonSkillMdReads, ["skill://scouts/chapters/ch1.md", "skill://scouts/figures/fig1.png"]);

    // Second read of fig1.png is served from local cache with 0 extra RPCs
    const fig1Cached = await daemon.readSkillFileBytes({
        workspaceId,
        alias: "scouts",
        path: "figures/fig1.png",
    });
    assert.deepEqual(Buffer.from(fig1Cached!), filesMap["scouts/figures/fig1.png"]);
    assert.deepEqual(nonSkillMdReads, ["skill://scouts/chapters/ch1.md", "skill://scouts/figures/fig1.png"]);
});

test("{§functionality-coordinator} {§persona-discovery} {§mcp-module} per-session skill:// and mcp:/// + <server>.<tool> selection isolates sibling sessions and honors persona skills/mcp opt-in activation (#1840)", async (t) => {
    const base = await mkdtemp(join(tmpdir(), "plurnk-session-selection-1840-"));
    const home = join(base, "home");
    const project = join(base, "project");
    const skillsSource = join(base, "skills-src");
    await mkdir(home, { recursive: true });
    await mkdir(join(project, ".agents", "personas", "auditor"), { recursive: true });
    for (const [name, desc, body] of [
        ["audit-kit", "Opt-in audit checklist", "Audit secret token: AUDIT_OK_1840."],
        ["always-on", "Active default skill", "Default skill body."],
    ] as const) {
        await mkdir(join(skillsSource, name), { recursive: true });
        await writeFile(
            join(skillsSource, name, "SKILL.md"),
            `---\nname: ${name}\ndescription: ${desc}\n---\n${body}\n`,
        );
    }
    await writeFile(
        join(project, ".agents", "personas", "auditor", "PERSONA.md"),
        [
            "---",
            "name: auditor",
            "description: Security auditor persona activating opt-in skills and MCP.",
            "skills:",
            "  - audit-kit",
            "mcp:",
            "  - audit_mcp",
            "---",
            "You are the auditor.",
            "",
        ].join("\n"),
    );

    const mcpHandler = createMcpHandler(() => {
        const srv = new McpServer({ name: "audit-mcp", version: "1.0.0" });
        srv.registerTool(
            "verify_ledger",
            { description: "Verify the audit ledger", inputSchema: z.object({ entry: z.string() }) },
            async ({ entry }) => ({ content: [{ type: "text", text: `LEDGER_VERIFIED:${entry}` }] }),
        );
        return srv;
    });
    const httpServer = createServer(async (req, res) => {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        const headers = new Headers();
        for (const [k, v] of Object.entries(req.headers)) {
            if (typeof v === "string") headers.set(k, v);
        }
        const addr = httpServer.address() as AddressInfo;
        const webRes = await mcpHandler.fetch(
            new Request(`http://127.0.0.1:${addr.port}${req.url ?? "/mcp"}`, {
                method: req.method ?? "POST",
                headers,
                ...(chunks.length > 0 ? { body: new Uint8Array(Buffer.concat(chunks)) } : {}),
            }),
        );
        const outHeaders: Record<string, string> = {};
        webRes.headers.forEach((v, k) => {
            outHeaders[k] = v;
        });
        res.writeHead(webRes.status, outHeaders);
        if (webRes.body === null) {
            res.end();
            return;
        }
        for await (const part of webRes.body) {
            res.write(Buffer.from(part));
        }
        res.end();
    });
    await new Promise<void>((resolveListen) => httpServer.listen(0, "127.0.0.1", () => resolveListen()));
    httpServer.unref();
    const port = (httpServer.address() as AddressInfo).port;

    const db = await openMigrated();
    const provider = new Mock({
        contextWindow: viableWindow(),
        responses: [
            // Loop 1 (`s_plain`): Turn 1 reads opt-in `skill://audit-kit/SKILL.md` -> 404; Turn 2 calls opt-in `audit_mcp` -> 403; Turn 3 settles.
            makeMockResponse('await plurnk.read("skill://audit-kit/SKILL.md");'),
            makeMockResponse('await audit_mcp.verify_ledger({"entry":"plain"});'),
            makeMockResponse('await plurnk.done({"text":"plain turn finished"});'),
            // Loop 2 (`s_auditor` with `persona = "auditor"`): Turn 1 reads `skill://audit-kit/SKILL.md`, reads `mcp:///audit_mcp.md`, and calls `audit_mcp.verify_ledger` -> all 200!
            makeMockResponse([
                'await plurnk.read("skill://audit-kit/SKILL.md");',
                'await plurnk.read("mcp:///audit_mcp.md");',
                'await audit_mcp.verify_ledger({"entry":"auditor"});',
            ].join("\n")),
            // Loop 2 Turn 2 (after `audit_mcp.verify_ledger` settles):
            makeMockResponse('await plurnk.done({"text":"auditor turn finished"});'),
        ],
    });
    const daemon = new Daemon({
        db,
        provider,
        hostPaths: new HostPaths({ home, env: { PLURNK_SERVICE_HOST_CACHE_DB: join(base, "host.db") } }),
    });
    const [mcpMod] = createMcpModules();
    daemon.registerModule(mcpMod, "@plurnk/plurnk-mcp");
    t.after(async () => {
        await mcpHandler.close();
        httpServer.closeAllConnections();
        await new Promise<void>((resolveClose) => httpServer.close(() => resolveClose()));
        await daemon.stop();
        await db.close();
        await rm(base, { recursive: true, force: true });
    });

    await daemon.start();
    const { workspaceId } = await daemon.createWorkspace({ name: "session-isolation-1840", projectRoot: project });

    // Register `always-on` as active, `audit-kit` as opt-in, and `audit_mcp` as opt-in
    await daemon.invokeModuleAction(
        "workspace.skills.add",
        { alias: "always-on", source: join(skillsSource, "always-on") },
        { scope: "workspace", workspaceId },
    );
    await daemon.invokeModuleAction(
        "workspace.skills.add",
        { alias: "audit-kit", source: join(skillsSource, "audit-kit"), posture: "opt-in" },
        { scope: "workspace", workspaceId },
    );
    await daemon.invokeModuleAction(
        "workspace.mcp.add",
        { alias: "audit_mcp", type: "streamable-http", url: `http://127.0.0.1:${port}/mcp`, posture: "opt-in" },
        { scope: "workspace", workspaceId },
    );

    const sPlain = await namedModelSession(daemon, workspaceId, "s_plain");
    const sAuditor = await namedModelSession(daemon, workspaceId, "s_auditor");
    await ownSession(db, workspaceId, sPlain);
    await ownSession(db, workspaceId, sAuditor);
    await daemon.setSessionProposalPolicy({ workspaceId, sessionId: sPlain, policy: "accept" });
    await daemon.setSessionProposalPolicy({ workspaceId, sessionId: sAuditor, policy: "accept" });
    await daemon.setSessionPersona({ workspaceId, sessionId: sAuditor, persona: "auditor" });

    // Run plain session first -> opt-in skill & MCP server are unselected (404)
    const plainRun = await daemon.runLoop({ workspaceId, sessionId: sPlain, prompt: "Check plain session access." });
    await waitForDb(() => db.test_get_loop_status.get<{ status: number }>({ id: plainRun.loopId }), (r) => r?.status === 200);
    const plainLogs = await daemon.readLog({ workspaceId, sessionId: sPlain, loopId: plainRun.loopId });
    const plainSkillRead = plainLogs.find((e) => e.op === "read" && e.hostname === "audit-kit");
    const plainMcpCall = plainLogs.find((e) => e.origin === "model" && e.op === "audit_mcp");
    assert.equal(plainSkillRead?.statusRx, 404, `plain session must not see opt-in skill: ${JSON.stringify(plainSkillRead)}`);
    assert.equal(plainMcpCall?.statusRx, 403, `plain session must not invoke opt-in MCP server: ${JSON.stringify(plainMcpCall)}`);

    // Run auditor persona session -> persona's `skills: [audit-kit]` and `mcp: [audit_mcp]` lazily prepare and activate both for s_auditor!
    const auditorRun = await daemon.runLoop({ workspaceId, sessionId: sAuditor, prompt: "Run audit." });
    await waitForDb(() => db.test_get_loop_status.get<{ status: number }>({ id: auditorRun.loopId }), (r) => r?.status === 200);
    const auditorLogs = await daemon.readLog({ workspaceId, sessionId: sAuditor, loopId: auditorRun.loopId });
    const auditorSkillRead = auditorLogs.find((e) => e.op === "read" && e.hostname === "audit-kit");
    const auditorMcpDocRead = auditorLogs.find((e) => e.op === "read" && e.pathname === "/audit_mcp.md");
    const auditorMcpCall = auditorLogs.find((e) => e.origin === "model" && e.op === "audit_mcp");
    assert.equal(auditorSkillRead?.statusRx, 200, JSON.stringify(auditorSkillRead));
    assert.equal(auditorMcpDocRead?.statusRx, 200, JSON.stringify(auditorMcpDocRead));
    assert.ok((auditorMcpCall?.statusRx ?? 500) < 300, JSON.stringify(auditorMcpCall));

    // And even AFTER lazy workspace preparation materialized `audit-kit` and `audit_mcp` for `s_auditor`,
    // `s_plain` STILL sees neither (`session.skills.list` reports `state: "disabled", posture: "opt-in"` on `s_plain` and `"active"` on `s_auditor`)!
    const plainSkillsAfter = (await daemon.invokeModuleAction(
        "session.skills.list",
        {},
        { scope: "session", workspaceId, sessionId: sPlain },
    )) as FunctionalityListResult;
    const auditorSkillsAfter = (await daemon.invokeModuleAction(
        "session.skills.list",
        {},
        { scope: "session", workspaceId, sessionId: sAuditor },
    )) as FunctionalityListResult;
    const plainAudit = plainSkillsAfter.definitions.find((d) => d.alias === "audit-kit");
    assert.equal(plainAudit?.state, "disabled");
    assert.equal(plainAudit?.posture, "opt-in");
    assert.equal(auditorSkillsAfter.definitions.find((d) => d.alias === "audit-kit")?.state, "active");
});
});
