import test, { describe } from "node:test";
import assert from "node:assert/strict";
import Daemon from "../../src/server/Daemon.ts";
import { TEST_OWNER, serverProposals } from "./_approval.ts";
import { mkdir, readFile, rm, writeFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { PlurnkParser } from "@plurnk/plurnk-parser";
import { type PlurnkStatement, type FunctionalityListResult, Problems } from "@plurnk/plurnk-contracts";
import { insertWorkspace, openMigrated, insertSession } from "./_db.ts";
import { Mock } from "@plurnk/plurnk-providers";
import { makeMockResponse, fixtureExecutors, userText } from "./_mock.ts";
import { waitFor } from "./_rpc.ts";
import { Module as McpModule } from "@plurnk/plurnk-mcp";
import { awaitExecOutcome, execOutputEntries } from "./_execs.ts";
import { OperationFailureError } from "../../src/sql/results.ts";
import { mcpFixture, stdioEntry } from "./_mcp-config.ts";

describe("mcp-configuration", () => {
// {§mcp-configuration} {§functionality-inspection}
const parseOne = (input: string): PlurnkStatement => {
    const parsed = PlurnkParser.parseStatements(input, { executors: fixtureExecutors(input) });
    const item = parsed.items.find((x) => x.kind === "statement");
    if (item?.kind !== "statement") throw new Error(`no statement parsed from ${input}`);
    return item.statement;
};

test("{§mcp-configuration} a global mcp.json supplies callable servers without an environment definition", { timeout: 30_000 }, async (t) => {
    const roots = process.env.PLURNK_SERVICE_ROOTS;
    process.env.PLURNK_SERVICE_ROOTS = "global";
    t.after(() => { if (roots === undefined) delete process.env.PLURNK_SERVICE_ROOTS; else process.env.PLURNK_SERVICE_ROOTS = roots; });
    const { hostPaths, env } = await mcpFixture(t, {});
    const directory = join(hostPaths.home, ".agents");
    await mkdir(directory, { recursive: true });
    const file = join(directory, "mcp.json");
    const contents = JSON.stringify({ mcpServers: { fixture: stdioEntry("echo-server.mjs") } });
    await writeFile(file, contents);
    const db = await openMigrated();
    const workspaceId = await insertWorkspace(db, `mcp-file-${crypto.randomUUID()}`);
    const daemon = new Daemon({ db, provider: null, hostPaths });
    daemon.registerModule(McpModule.init({ env }), "@plurnk/plurnk-mcp");
    t.after(async () => { await daemon.stop(); await db.close(); });
    await daemon.start();
    const list = await daemon.invokeModuleAction("workspace.mcp.list", {}, { scope: "workspace", workspaceId }) as FunctionalityListResult;
    assert.deepEqual(list.definitions.map(({ alias, origin, state, provenance }) => ({ alias, origin, state, provenance })), [{
        alias: "fixture", origin: "host", state: "dormant",
        provenance: { kind: "file", source: file, reference: "/mcpServers/fixture" },
    }]);
    const [result] = await daemon.dispatchClientAction({ workspaceId, actor: TEST_OWNER, statements: [parseOne("await fixture.echo({\"message\":\"file-backed\"});")] });
    assert.equal(result.status, 200);
    const output = await awaitExecOutcome(db, { workspaceId, scheme: "fixture", channel: "json", after: 0 });
    assert.deepEqual(output.content, [{ type: "text", text: "file-backed" }]);
    assert.equal(await readFile(file, "utf8"), contents, "loading and invoking never rewrite operator configuration");
});

test("{§mcp-configuration} workspace and environment overrides restore the current file definition and enabledness", async (t) => {
    const { hostPaths, env } = await mcpFixture(t, {});
    const project = join(hostPaths.home, "project");
    const directories = [join(project, ".agents"), hostPaths.configDir, hostPaths.xdgAgentsDir, join(hostPaths.home, ".agents")];
    for (const directory of directories) await mkdir(directory, { recursive: true });
    for (const [index, directory] of directories.entries()) {
        await writeFile(join(directory, "mcp.json"), JSON.stringify({ mcpServers: { fixture: stdioEntry("echo-server.mjs", { SOURCE: String(index) }) } }));
    }
    env.PLURNK_MCP_ENABLED = "0";
    const db = await openMigrated();
    let daemon = new Daemon({ db, provider: null, hostPaths });
    daemon.registerModule(McpModule.init({ env }), "@plurnk/plurnk-mcp");
    t.after(async () => { await daemon.stop(); await db.close(); });
    await daemon.start();
    const workspace = await daemon.createWorkspace({ name: "file-cascade", projectRoot: project });
    const headless = await daemon.createWorkspace({ name: "file-headless", projectRoot: null });
    const invoke = (verb: string, params = {}, workspaceId = workspace.workspaceId) =>
        daemon.invokeModuleAction(`workspace.mcp.${verb}`, params, { scope: "workspace", workspaceId });
    const list = async (workspaceId?: number) => (await invoke("list", {}, workspaceId) as FunctionalityListResult).definitions;
    assert.equal((await list())[0].provenance?.source, join(directories[0], "mcp.json"));
    assert.equal((await list(headless.workspaceId))[0].provenance?.source, join(directories[1], "mcp.json"));
    assert.equal((await list())[0].state, "disabled");
    assert.equal((await list())[0].disabledBy, "host");
    env.PLURNK_MCP_fixture = JSON.stringify(stdioEntry("echo-server.mjs", { SOURCE: "environment" }));
    assert.deepEqual((await list())[0].provenance, { kind: "environment", source: "PLURNK_MCP_fixture" });
    const local = stdioEntry("echo-server.mjs", { SOURCE: "local" });
    // Host PLURNK_MCP_ENABLED=0 forbids subordinate workspace add/enable until host enables fixture (#1798).
    for (const [verb, params] of [["add", { alias: "fixture", ...local }], ["enable", { alias: "fixture" }]] as const) {
        await assert.rejects(
            () => invoke(verb, params),
            (err: unknown) =>
                err instanceof OperationFailureError
                && err.result.status === 403
                && err.result.problem.type === "https://problems.plurnk.xyz/functionality/alias-disabled"
                && err.result.problem.disabledBy === "host",
        );
    }
    env.PLURNK_MCP_fixture_ENABLED = "1";
    await invoke("add", { alias: "fixture", ...local });
    assert.equal((await list())[0].origin, "workspace");
    assert.equal((await list())[0].provenance, undefined);
    // Flipping host back to disabled retroactively clamps the workspace override (#1798).
    delete env.PLURNK_MCP_fixture_ENABLED;
    assert.equal((await list())[0].origin, "host");
    assert.equal((await list())[0].state, "disabled");
    assert.equal((await list())[0].disabledBy, "host");
    env.PLURNK_MCP_fixture_ENABLED = "1";
    delete env.PLURNK_MCP_fixture;
    await rm(join(directories[0], "mcp.json"));
    await invoke("remove", { alias: "fixture" });
    delete env.PLURNK_MCP_fixture_ENABLED;
    const restored = (await list())[0];
    assert.equal(restored.state, "disabled");
    assert.equal(restored.disabledBy, "host");
    assert.equal(restored.provenance?.source, join(directories[1], "mcp.json"));
    assert.deepEqual(restored.definition, stdioEntry("echo-server.mjs", { SOURCE: "1" }));
    await daemon.stop();
    daemon = new Daemon({ db, provider: null, hostPaths });
    daemon.registerModule(McpModule.init({ env }), "@plurnk/plurnk-mcp");
    await daemon.start();
    assert.equal((await list())[0].state, "disabled", "restart preserves inherited enabledness without a local mask");
    await rm(join(directories[1], "mcp.json"));
    assert.equal((await list())[0].provenance?.source, join(directories[2], "mcp.json"));
    await rm(join(directories[2], "mcp.json"));
    assert.equal((await list())[0].provenance?.source, join(directories[3], "mcp.json"));
    assert.deepEqual(await readdir(directories[3]), ["mcp.json"], "workspace mutations never manufacture extra configuration files");
});

test("{§mcp-configuration} malformed files leave chat usable and normal turns publish repairs, changes, and removal", { timeout: 30_000 }, async (t) => {
    serverProposals(t, "accept");
    const { hostPaths, env } = await mcpFixture(t, {});
    const directory = join(hostPaths.home, ".agents");
    await mkdir(directory, { recursive: true });
    const file = join(directory, "mcp.json");
    await writeFile(file, "not json");
    const db = await openMigrated();
    const workspaceId = await insertWorkspace(db, `mcp-file-repair-${crypto.randomUUID()}`);
    const model = await insertSession(db, workspaceId, null, "primary", "model");
    const provider = new Mock({ contextWindow: 1_000_000, responses: Array.from({ length: 5 }, () => makeMockResponse("await plurnk.done({\"text\":\"Configuration checked.\"});")) });
    const daemon = new Daemon({ db, provider, hostPaths });
    daemon.registerModule(McpModule.init({ env }), "@plurnk/plurnk-mcp");
    t.after(async () => { await daemon.stop(); await db.close(); });
    const ended: number[] = [];
    const unsubscribe = daemon.subscribeToEvents((_w, method, params) => { if (method === "xyz.plurnk.loop.terminated") ended.push((params as { loopId: number }).loopId); });
    t.after(unsubscribe);
    await daemon.start();
    const turn = async () => {
        const started = await daemon.runLoop({ workspaceId, sessionId: model, prompt: "Inspect configuration." });
        await waitFor(() => ended, (ids) => ids.includes(started.loopId), { timeoutMs: 10_000 });
    };
    const list = async () => (await daemon.invokeModuleAction("workspace.mcp.list", {}, { scope: "workspace", workspaceId }) as FunctionalityListResult).definitions;
    const rejectsConfiguration = () => assert.rejects(list(), (cause: unknown) => {
        const problem = Problems.fromError(cause);
        assert.equal(problem?.type, "https://problems.plurnk.xyz/functionality/configuration-invalid");
        assert.ok(problem.detail?.includes(file));
        return true;
    });
    await rejectsConfiguration();
    await turn();
    assert.ok(daemon.configurationNotices(workspaceId).some((notice) => notice.message?.includes(file)), "operator configuration diagnostics locate the malformed file");
    assert.equal(userText(provider.received[0]).includes(file), false, "host configuration paths do not leak into ambient model Notices");
    const save = (name: string) => writeFile(file, JSON.stringify({ mcpServers: { [name]: stdioEntry("echo-server.mjs") } }));
    await save("first");
    assert.deepEqual((await list()).map(({ alias, state }) => [alias, state]), [["first", "dormant"]],
        "a repaired source is inspectable before another turn; its obsolete parse error cannot override fresh resolution");
    assert.equal(daemon.engine.executors?.availableRuntimes(workspaceId).includes("first"), false, "inspection does not publish the repaired server");
    await turn();
    assert.deepEqual((await list()).map(({ alias, state }) => [alias, state]), [["first", "active"]]);
    await save("second");
    assert.equal((await list())[0].state, "dormant", "inspection does not pretend a changed definition is already active");
    await turn();
    assert.deepEqual((await list()).map(({ alias, state }) => [alias, state]), [["second", "active"]]);
    await writeFile(file, "not json again");
    await turn();
    await rejectsConfiguration();
    await rm(file);
    assert.deepEqual(await list(), [], "removing a malformed source also clears its inspection failure before publication");
    await turn();
    assert.deepEqual(await list(), []);
    assert.equal(provider.received.length, 5, "every configuration state left inference usable");
});

test("{§configuration-repair-path} a model's EDIT and same-turn list observe the repair before the next turn activates its tool", { timeout: 30_000 }, async (t) => {
    serverProposals(t, "accept");
    const { hostPaths, env } = await mcpFixture(t, {});
    const project = join(hostPaths.home, "project");
    const file = join(project, ".agents", "mcp.json");
    await mkdir(join(project, ".agents"), { recursive: true });
    await writeFile(file, "not json");
    const content = JSON.stringify({ mcpServers: { repaired: stdioEntry("echo-server.mjs") } });
    const db = await openMigrated();
    const provider = new Mock({ contextWindow: 1_000_000, responses: [
        makeMockResponse(`await plurnk.read({"path":"mcp:///plurnk.md","range":"1,-1"});

await plurnk.edit(${JSON.stringify({ path: ".agents/mcp.json", range: "1,-1", content })});

await plurnk.mcp();`),
        makeMockResponse("await repaired.echo({\"message\":\"same-turn-repair\"});"),
        makeMockResponse("await plurnk.done({\"text\":\"Configuration repaired.\"});"),
    ] });
    const daemon = new Daemon({ db, provider, hostPaths });
    daemon.registerModule(McpModule.init({ env }), "@plurnk/plurnk-mcp");
    t.after(async () => { await daemon.stop(); await db.close(); });
    await daemon.start();
    const { workspaceId } = await daemon.createWorkspace({ name: "same-turn-repair", projectRoot: project, config: { PLURNK_SERVICE_FILES_ITEMS: "-1" } });
    await daemon.invokeModuleAction("workspace.members.add", { files: [".agents/mcp.json"] }, { scope: "workspace", workspaceId });
    const sessionId = await insertSession(db, workspaceId, null, "repairer", "model");
    const finalStatuses: number[] = [];
    const unsubscribe = daemon.subscribeToEvents((_workspace, method, params) => {
        if (method === "xyz.plurnk.loop.terminated") finalStatuses.push((params as { result: { status: number } }).result.status);
    });
    t.after(unsubscribe);
    await daemon.runLoop({ workspaceId, sessionId, prompt: "Repair the MCP file and verify its tool." });
    await waitFor(() => finalStatuses, (statuses) => statuses.length > 0, { timeoutMs: 15_000 });
    assert.deepEqual(finalStatuses, [200]);
    const turn0Text = userText(provider.received[0]);
    assert.match(turn0Text, /mcp:\/\/\/plurnk\.md/u, "Turn 0 mcp:///*.md survey preserves healthy in-process MCP runtimes");
    assert.equal(turn0Text.includes(file), false, "Turn 0 omits raw host filesystem path from ambient model Notices");
    assert.equal(daemon.configurationNotices(workspaceId).some((notice) => notice.message?.includes(file)), false, "operator configuration diagnostics clear once repaired");
    assert.match(userText(provider.received[1]), /configuration unavailable; inspect with \{\}/u, "mcp:///plurnk.md reports the external MCP configuration problem alongside in-process runtimes before repair");
    const log = await daemon.readLog({ workspaceId, sessionId, limit: 100 });
    assert.equal(await readFile(file, "utf8"), content, JSON.stringify(log.filter(({ op }) => op === "edit")));
    const inspected = await awaitExecOutcome(db, { workspaceId, scheme: "plurnk" });
    assert.deepEqual((inspected.definitions as FunctionalityListResult["definitions"]).map(({ alias, state }) => [alias, state]),
        [["repaired", "dormant"]], "the manager's own same-turn result observes fresh configuration without premature publication");
    const echoed = await awaitExecOutcome(db, { workspaceId, scheme: "repaired", channel: "json" });
    assert.deepEqual(echoed.content, [{ type: "text", text: "same-turn-repair" }]);
    assert.equal(provider.received.length, 3, "no stale-source recovery turn is necessary");
});

test("{§mcp-configuration} configured servers and workspace additions are callable without altering operator configuration", { timeout: 60_000 }, async (t) => {
    const { hostPaths, env: mcpEnv } = await mcpFixture(t, { fixture: stdioEntry("echo-server.mjs") });
    const db = await openMigrated();
    const workspaceId = await insertWorkspace(db, `mcp-configuration-${crypto.randomUUID()}`);
    const provider = new Mock({ contextWindow: 1_000_000, responses: Array.from({ length: 6 }, () => makeMockResponse("await plurnk.done({\"text\":\"done\"});", 20)) });
    const daemon = new Daemon({ db, provider, hostPaths });
    daemon.registerModule(McpModule.init({ env: mcpEnv }), "@plurnk/plurnk-mcp");
    t.after(async () => { await daemon.stop(); await db.close(); });
    await daemon.start();
    const invoke = <T>(verb: string, params: Readonly<Record<string, unknown>>): Promise<T> =>
        daemon.invokeModuleAction(`workspace.mcp.${verb}`, params, { scope: "workspace", workspaceId }) as Promise<T>;
    type Listed = { alias: string; origin: string; state: string };
    const listed = async (): Promise<Listed[]> => (await invoke<{ definitions: Listed[] }>("list", {})).definitions;
    const call = async (server: string, tool: string) => {
        const before = (await execOutputEntries(db, workspaceId, server)).length;
        const [result] = await daemon.dispatchClientAction({ workspaceId, actor: TEST_OWNER, statements: [parseOne(`await ${server}.${tool}({"message":"configuration"});`)] });
        assert.ok(result !== undefined);
        if (result.status === 200) {
            const output = await awaitExecOutcome(db, { workspaceId, scheme: server, channel: "json", after: before });
            assert.deepEqual(output.content, [{ type: "text", text: "configuration" }]);
        }
        return result;
    };

    assert.deepEqual(
        daemon.listModuleActions().map(({ name }) => name).filter((name) => name.startsWith("workspace.mcp.")).toSorted(),
        ["add", "complete", "declaredSkills", "disable", "enable", "events.watch", "list", "oauth.begin", "oauth.complete", "remove", "replace", "secrets.list", "secrets.set", "secrets.unset", "skills"].map((verb) => `workspace.mcp.${verb}`),
        "with no registry the mcp family has every lifecycle verb but discover, beside its protocol continuations",
    );
    assert.deepEqual((await listed()).map(({ alias, origin, state }) => ({ alias, origin, state })), [{ alias: "fixture", origin: "host", state: "dormant" }]);
    assert.equal((await call("fixture", "echo")).status, 200, "the configured server runs its read-only tool on first use");
    assert.equal((await listed())[0]?.state, "active");
    // {§functionality-replacement} With no registry the manager teaches no discover.
    const references = await daemon.engine.referenceEntries(workspaceId);
    const mcpToolDoc = references.find(({ scheme, pathname }) => scheme === "mcp" && pathname === "/plurnk/mcp.json")?.content ?? "";
    const mcpSchema = JSON.parse(mcpToolDoc) as { properties: Record<string, unknown> };
    for (const field of ["alias", "enabled", "remove"]) {
        assert.ok(Object.hasOwn(mcpSchema.properties, field), `the tool schema names ${field}`);
    }
    assert.equal(Object.hasOwn(mcpSchema.properties, "discover"), false, "with no registry the tool schema has no discover");
    const [unserved] = await daemon.dispatchClientAction({ workspaceId, actor: TEST_OWNER, statements: [parseOne("await plurnk.mcp({\"discover\": \"echo\"});")] });
    assert.ok(unserved !== undefined);
    assert.equal(unserved.status, 400, "a discover the family does not serve is refused by the family tool");
    assert.equal((await invoke<{ definition: { state: string } }>("disable", { alias: "fixture" })).definition.state, "disabled");
    assert.ok((await call("fixture", "echo")).status >= 400, "a disabled server's tool is absent");
    assert.equal((await invoke<{ definition: { state: string } }>("enable", { alias: "fixture" })).definition.state, "active");

    const entry = stdioEntry("echo-server.mjs");
    const added = await invoke<{ status: number; definition: { state: string } }>("add", { alias: "added", ...entry });
    assert.equal(added.status, 201);
    assert.equal(added.definition.state, "active");
    assert.equal((await listed()).find(({ alias }) => alias === "added")?.origin, "workspace");
    assert.equal((await call("added", "echo")).status, 200, "the workspace addition launches directly");
    assert.equal((await invoke<{ removed: boolean }>("remove", { alias: "added" })).removed, true);
    assert.deepEqual((await listed()).map(({ alias }) => alias), ["fixture"]);
});

test("{§functionality-inspection} changed baseline definitions publish at the next turn, even after list saw them first", { timeout: 60_000 }, async (t) => {
    serverProposals(t, "accept");
    const { hostPaths, env: mcpEnv } = await mcpFixture(t, { fixture: stdioEntry("echo-server.mjs") });
    const db = await openMigrated();
    const workspaceId = await insertWorkspace(db, `mcp-hotload-${crypto.randomUUID()}`);
    const model = await insertSession(db, workspaceId, null, "primary", "model");
    const provider = new Mock({ contextWindow: 1_000_000, responses: Array.from({ length: 6 }, () => makeMockResponse("await plurnk.done({\"text\":\"done\"});", 20)) });
    const daemon = new Daemon({ db, provider, hostPaths });
    daemon.registerModule(McpModule.init({ env: mcpEnv }), "@plurnk/plurnk-mcp");
    const events: Array<{ method: string; params: unknown }> = [];
    const unsubscribe = daemon.subscribeToEvents((_w, method, params) => { events.push({ method, params }); });
    t.after(async () => { unsubscribe(); await daemon.stop(); await db.close(); });
    await daemon.start();
    type Listed = { alias: string; state: string };
    const states = async (): Promise<Listed[]> => ((await daemon.invokeModuleAction("workspace.mcp.list", {}, { scope: "workspace", workspaceId })) as { definitions: Listed[] }).definitions.map(({ alias, state }) => ({ alias, state }));
    const turn = async (): Promise<void> => {
        const started = await daemon.runLoop({ workspaceId, sessionId: model, prompt: "hotload" });
        await waitFor(() => events.filter((e) => e.method === "xyz.plurnk.loop.terminated" && (e.params as { loopId?: number }).loopId === started.loopId), (list) => list.length > 0, { timeoutMs: 20_000 });
    };

    await turn();
    assert.deepEqual(await states(), [{ alias: "fixture", state: "active" }]);
    mcpEnv.PLURNK_MCP_second = JSON.stringify(stdioEntry("echo-server.mjs"));
    assert.deepEqual(await states(), [{ alias: "fixture", state: "active" }, { alias: "second", state: "dormant" }],
        "inspection shows an out-of-band arrival as dormant until a turn publishes it");
    await turn();
    assert.deepEqual(await states(), [{ alias: "fixture", state: "active" }, { alias: "second", state: "active" }],
        "the next turn publishes the definition that list had already seen");
    delete mcpEnv.PLURNK_MCP_second;
    await turn();
    assert.deepEqual(await states(), [{ alias: "fixture", state: "active" }], "a baseline removed between turns leaves at the next one");
});
});
