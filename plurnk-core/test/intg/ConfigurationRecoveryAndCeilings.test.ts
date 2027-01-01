import test, { describe } from "node:test";
import assert from "node:assert/strict";
import Daemon from "../../src/server/Daemon.ts";
import ConfigurationDiagnostics from "../../src/server/ConfigurationDiagnostics.ts";
import ExecutorRegistry from "../../src/schemes/ExecutorRegistry.ts";
import { ConfigurationError } from "@plurnk/plurnk-meta";
import Envelope from "../../src/server/envelope.ts";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Notice, Problems, type OperationResult } from "@plurnk/plurnk-contracts";
import { insertWorkspace, openMigrated, insertSession } from "./_db.ts";
import { waitFor, rpcCall, rpcProblem, connect, withDaemon, subscribeNotifications, runLoopToTerminal } from "./_rpc.ts";
import { serverProposals } from "./_approval.ts";
import { Mock } from "@plurnk/plurnk-providers";
import { makeMockResponse, userText } from "./_mock.ts";
import { BaseExecutor, type ExecArgs, type ExecutorMetadata } from "@plurnk/plurnk-execs";
import { hermeticGitEnv } from "../../src/config/git-env.ts";
import { promisify } from "node:util";
import { type Db } from "../../src/sql/Db.ts";
import { viableWindow } from "./_provider.ts";

describe("configuration-recovery", () => {
test("{§configuration-repair-path} a misconfigured installed executor leaves its sibling usable and its own invocation truthful", { timeout: 30_000 }, async (t) => {
    serverProposals(t, "accept");
    const key = "PLURNK_FIXTURE_ENDPOINT";
    const ran: string[] = [];
    class FixtureExecutor extends BaseExecutor {
        constructor(metadata: ExecutorMetadata) {
            super(metadata);
            if (this.runtime === "brokenfixture") throw new ConfigurationError(key, `${key} requires a configured endpoint.`);
        }
        get channels() { return { body: { mimetype: "text/plain" } }; }
        async run(args: ExecArgs) {
            ran.push(this.runtime);
            args.write("body", "healthy executor output");
            return { status: 200 };
        }
    }
    const build = ExecutorRegistry.build.bind(ExecutorRegistry);
    t.mock.method(ExecutorRegistry, "build", () => build({
        discoverFn: async () => ({ registry: new Map(["healthyfixture", "brokenfixture"].map((runtime) => [runtime, {
            runtime, glyph: "x", summary: `${runtime} fixture.`, details: "", packageName: "executor-fixture",
            invocation: { body: { role: "input", required: true }, example: { body: "inspect" } },
        }])) }),
        load: async () => ({ default: FixtureExecutor }),
    }));
    const db = await openMigrated();
    const workspaceId = await insertWorkspace(db, `constructor-repair-${crypto.randomUUID()}`);
    const sessionId = await insertSession(db, workspaceId, null, "repair", "model");
    const provider = new Mock({ contextWindow: 1_000_000, responses: [
        makeMockResponse("await plurnk.brokenfixture(\"inspect\");\n\nawait plurnk.healthyfixture(\"inspect\");"),
        makeMockResponse("await plurnk.done({\"text\":\"The healthy executor worked; the other needs its endpoint configured.\"});"),
    ] });
    const daemon = new Daemon({ db, provider });
    t.after(async () => { await daemon.stop(); await db.close(); });
    await daemon.start();
    assert.ok(daemon.configurationNotices().some((notice) => notice.owner === "executor:brokenfixture" && notice.key === key));
    assert.equal(daemon.schemes.has("brokenfixture"), false, "no executable output scheme is invented");
    assert.equal(daemon.schemes.has("healthyfixture"), false, "pure executor outputs live under exec:///healthyfixture/<id>");
    assert.equal(daemon.schemes.has("exec"), true);
    const ended: Array<{ loopId: number; result: OperationResult }> = [];
    t.after(daemon.subscribeToEvents((_id, method, params) => {
        if (method === "xyz.plurnk.loop.terminated") ended.push(params as typeof ended[number]);
    }));
    const started = await daemon.runLoop({ workspaceId, sessionId, prompt: "Inspect both executor outcomes." });
    await waitFor(() => ended, (items) => items.some(({ loopId }) => loopId === started.loopId), { timeoutMs: 20_000 });
    assert.equal(ended.find(({ loopId }) => loopId === started.loopId)?.result.status, 200);
    assert.deepEqual(ran, ["healthyfixture"]);
    assert.match(userText(provider.received[1]), /healthy executor output/u);
    const rows = await db.test_log_entries_by_loop.all<{ op: string; rx: string }>({ loop_id: started.loopId });
    const failed = rows.find((row) => row.op === "brokenfixture");
    assert.ok(failed);
    const result = JSON.parse(failed.rx) as OperationResult;
    assert.equal(result.status, 503);
    assert.equal(result.problem?.key, key);
});

test("{§configuration-repair-path} invalid scratch configuration does not block an inline program", { timeout: 30_000 }, async (t) => {
    serverProposals(t, "accept");
    const previous = process.env.PLURNK_SERVICE_EXEC_SCRATCH;
    process.env.PLURNK_SERVICE_EXEC_SCRATCH = "relative";
    t.after(() => {
        if (previous === undefined) delete process.env.PLURNK_SERVICE_EXEC_SCRATCH;
        else process.env.PLURNK_SERVICE_EXEC_SCRATCH = previous;
    });
    const db = await openMigrated();
    const workspaceId = await insertWorkspace(db, `inline-repair-${crypto.randomUUID()}`);
    const sessionId = await insertSession(db, workspaceId, null, "repair", "model");
    const provider = new Mock({ contextWindow: 1_000_000, responses: [
        makeMockResponse("await plurnk.sh({\"command\":\"printf inline-still-works\"});"),
        makeMockResponse("await plurnk.done({\"text\":\"The inline program worked.\"});"),
    ] });
    const daemon = new Daemon({ db, provider });
    t.after(async () => { await daemon.stop(); await db.close(); });
    await daemon.start();
    const ended: Array<{ loopId: number; result: OperationResult }> = [];
    t.after(daemon.subscribeToEvents((_id, method, params) => {
        if (method === "xyz.plurnk.loop.terminated") ended.push(params as typeof ended[number]);
    }));
    const started = await daemon.runLoop({ workspaceId, sessionId, prompt: "Run an inline program." });
    await waitFor(() => ended, (items) => items.some(({ loopId }) => loopId === started.loopId), { timeoutMs: 20_000 });
    assert.equal(ended.find(({ loopId }) => loopId === started.loopId)?.result.status, 200);
    assert.match(userText(provider.received[1]), /inline-still-works/u);
});

for (const [key, invocation] of [
    ["PLURNK_SERVICE_EXEC_CONCURRENCY", 'await plurnk.sh({"command":"printf should-not-run"});'],
    ["PLURNK_SERVICE_EXEC_PROBE_TIMEOUT_MS", 'await plurnk.sh({"command":"printf should-not-run"});'],
    ["PLURNK_SERVICE_EXEC_SCRATCH", 'await plurnk.sh({"script":"workspace:///program.sh","args":"printf should-not-run"});'],
] as const) {
    test(`{§configuration-repair-path} ${key} refuses the execution without blocking ordinary READ and EDIT`, { timeout: 30_000 }, async (t) => {
    serverProposals(t, "accept");
        const previous = process.env[key];
        process.env[key] = "invalid";
        t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
        const db = await openMigrated();
        const workspaceId = await insertWorkspace(db, `executor-repair-${crypto.randomUUID()}`);
        const sessionId = await insertSession(db, workspaceId, null, "repair", "model");
        const provider = new Mock({ contextWindow: 1_000_000, responses: [
            makeMockResponse(`${invocation}

await plurnk.edit({"path":"workspace:///repair.txt","content":"repair remains available"});`),
            makeMockResponse("await plurnk.read({\"path\":\"workspace:///repair.txt\"});"),
            makeMockResponse("await plurnk.done({\"text\":\"Ordinary editing and inspection still work.\"});"),
        ] });
        const daemon = new Daemon({ db, provider });
        t.after(async () => { await daemon.stop(); await db.close(); });
        await daemon.start();
        assert.ok(daemon.configurationNotices().some((notice) => notice.key === key), "the unavailable execution configuration is visible at startup");
        const ended: Array<{ loopId: number; result: OperationResult }> = [];
        t.after(daemon.subscribeToEvents((_id, method, params) => {
            if (method === "xyz.plurnk.loop.terminated") ended.push(params as typeof ended[number]);
        }));
        const started = await daemon.runLoop({ workspaceId, sessionId, prompt: "Inspect and repair the configuration." });
        await waitFor(() => ended, (items) => items.some(({ loopId }) => loopId === started.loopId), { timeoutMs: 20_000 });
        assert.equal(ended.find(({ loopId }) => loopId === started.loopId)?.result.status, 200);
        assert.equal(provider.received.length, 3);
        assert.equal(userText(provider.received[0]).includes(key), false, "host configuration notices do not leak into ambient model Notices");
        assert.ok(userText(provider.received[1]).includes(key), "invoking the broken executor surfaces its configuration Problem");
        assert.match(userText(provider.received[2]), /repair remains available/u);
        const rows = await db.test_log_entries_by_loop.all<{ op: string; rx: string; status_rx: number }>({ loop_id: started.loopId });
        const execution = rows.find((row) => row.op === "sh");
        assert.ok(execution, "the authored execution receives an ordinary operation result");
        const result = JSON.parse(execution.rx) as OperationResult;
        assert.equal(result.status, 503);
        assert.equal(result.problem?.type, "https://problems.plurnk.xyz/daemon/configuration/configuration-invalid");
        assert.equal(result.problem?.key, key);
        assert.equal(rows.filter((row) => row.status_rx === 202).length, 0, "no pending proposal or stream is left behind");
    });
}

for (const key of [
    "PLURNK_SERVICE_EFFECT_HOST", "PLURNK_SERVICE_FILE_CREATE_SCOPE", "PLURNK_SERVICE_PROPOSALS",
    "PLURNK_SERVICE_RETAIN_PACKET_TURNS", "PLURNK_SERVICE_AUTO_VACUUM",
] as const) {
    test(`{§configuration-repair-path} ${key} preserves an explicitly configured model loop and inspection`, async (t) => {
        serverProposals(t, "accept");
        const previous = process.env[key];
        process.env[key] = "invalid";
        t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
        const db = await openMigrated();
        const workspaceId = await insertWorkspace(db, `policy-repair-${crypto.randomUUID()}`);
        const sessionId = await insertSession(db, workspaceId, null, "repair", "model");
        const provider = new Mock({ contextWindow: 1_000_000, responses: [
            makeMockResponse("await plurnk.env();"),
            makeMockResponse("await plurnk.done({\"text\":\"Configuration is inspectable.\"});"),
        ] });
        const daemon = new Daemon({ db, provider });
        t.after(async () => { await daemon.stop(); await db.close(); });
        await daemon.start();
        assert.ok(daemon.configurationNotices().some((notice) => notice.key === key));
        const ended: Array<{ loopId: number; result: OperationResult }> = [];
        t.after(daemon.subscribeToEvents((_id, method, params) => {
            if (method === "xyz.plurnk.loop.terminated") ended.push(params as typeof ended[number]);
        }));
        const started = await daemon.runLoop({ workspaceId, sessionId, prompt: "Inspect the configuration error." });
        await waitFor(() => ended, (items) => items.some(({ loopId }) => loopId === started.loopId), { timeoutMs: 20_000 });
        assert.equal(ended.find(({ loopId }) => loopId === started.loopId)?.result.status, 200);
        assert.match(userText(provider.received[1]), /"family":\s*"env"/u);
    });
}

test("{§configuration-repair-path} startup diagnostics reach the model and client once while ordinary operations still execute", { timeout: 30_000 }, async (t) => {
    serverProposals(t, "accept");
    const db = await openMigrated();
    const workspaceId = await insertWorkspace(db, `startup-repair-${crypto.randomUUID()}`);
    const sessionId = await insertSession(db, workspaceId, null, "repair", "model");
    const configuration = new ConfigurationDiagnostics();
    const key = "PLURNK_SERVICE_NOTIFICATIONS_HEARTBEAT_MS";
    await configuration.capture("notifications", () => { throw new ConfigurationError(key, `${key} must be a non-negative integer.`); });
    const provider = new Mock({ contextWindow: 1_000_000, responses: [
        makeMockResponse("await plurnk.env();"),
        makeMockResponse("await plurnk.done({\"text\":\"The notifications configuration needs repair; ordinary operations remain available.\"});"),
    ] });
    const daemon = new Daemon({ db, provider, configuration });
    t.after(async () => { await daemon.stop(); await db.close(); });
    await daemon.start();
    const ended: Array<{ loopId: number; result: OperationResult }> = [];
    const notices: Notice[] = [];
    t.after(daemon.subscribeToEvents((_id, method, params) => {
        if (method === "xyz.plurnk.loop.terminated") ended.push(params as typeof ended[number]);
        if (method === "xyz.plurnk.notice.event") notices.push((params as { notice: Notice }).notice);
    }));
    const started = await daemon.runLoop({ workspaceId, sessionId, prompt: "Inspect the environment and report the configuration problem." });
    await waitFor(() => ended, (items) => items.some(({ loopId }) => loopId === started.loopId), { timeoutMs: 20_000 });
    assert.equal(ended.find(({ loopId }) => loopId === started.loopId)?.result.status, 200);
    assert.equal(provider.received.length, 2);
    assert.ok(daemon.configurationNotices().some((notice) => notice.key === key), "operator surfaces retain startup configuration diagnostics");
    assert.equal(userText(provider.received[0]).includes(key), false, "host startup diagnostics do not enter model Notices");
    assert.match(userText(provider.received[1]), /"family":\s*"env"/u, "ordinary inspection executes through the normal operation path");
    assert.equal(notices.filter((notice) => notice.key === key).length, 0, "loop turns do not broadcast host startup configuration notices");
});

for (const [family, key, value] of [
    ["mcp", "PLURNK_MCP_GH_BEARER", "fixture-secret-must-not-appear"],
    ["mcp", "PLURNK_MCP_broken", "{}"],
    ["mcp", "PLURNK_MCP_ENABLED", "invalid"],
    ["mcp", "PLURNK_MCP_future_TOOLS", "invalid"],
    ["schedule", "PLURNK_SCHEDULE_broken", "{}"],
    ["members", "PLURNK_MEMBERS_broken", "!"],
    ["skills", "PLURNK_SKILLS_broken", "{}"],
    ["skills", "PLURNK_SKILLS_FETCH_TIMEOUT_MS", "bad"],
    ["skills", "PLURNK_SERVICE_ROOTS", "unknown"],
] as const) {
    test(`{§configuration-repair-path} ${key} leaves a model able to inspect the error and use another family`, { timeout: 30_000 }, async (t) => {
    serverProposals(t, "accept");
        const previous = process.env[key];
        const previousMcpEnabled = process.env.PLURNK_MCP_ENABLED;
        if (key === "PLURNK_MCP_GH_BEARER") process.env.PLURNK_MCP_ENABLED = "0";
        process.env[key] = value;
        t.after(() => {
            if (previous === undefined) delete process.env[key];
            else process.env[key] = previous;
            if (previousMcpEnabled === undefined) delete process.env.PLURNK_MCP_ENABLED;
            else process.env.PLURNK_MCP_ENABLED = previousMcpEnabled;
        });
        const db = await openMigrated();
        const workspaceId = await insertWorkspace(db, `repair-${crypto.randomUUID()}`);
        const sessionId = await insertSession(db, workspaceId, null, "repair", "model");
        const provider = new Mock({ contextWindow: 1_000_000, responses: [
            makeMockResponse(`await plurnk.${family}();

await plurnk.env();`),
            makeMockResponse("await plurnk.done({\"text\":\"The configuration error is visible; this agent is still usable.\"});"),
        ] });
        const daemon = new Daemon({ db, provider });
        t.after(async () => { await daemon.stop(); await db.close(); });
        await daemon.start();
        await assert.rejects(
            daemon.invokeModuleAction(`workspace.${family}.list`, {}, { scope: "workspace", workspaceId }),
            (cause: unknown) => {
                const problem = Problems.fromError(cause);
                assert.equal(problem?.type, "https://problems.plurnk.xyz/functionality/configuration-invalid");
                assert.equal(problem?.status, 503);
                assert.ok(problem?.detail?.includes(key), "the exact configuration key is inspectable");
                assert.doesNotMatch(JSON.stringify(problem), /fixture-secret-must-not-appear/u);
                return true;
            },
        );
        const ended: Array<{ loopId: number; result: OperationResult }> = [];
        const notices: Notice[] = [];
        const unsubscribe = daemon.subscribeToEvents((_id, method, params) => {
            if (method === "xyz.plurnk.loop.terminated") ended.push(params as typeof ended[number]);
            if (method === "xyz.plurnk.notice.event") notices.push((params as { notice: Notice }).notice);
        });
        t.after(unsubscribe);
        const started = await daemon.runLoop({ workspaceId, sessionId, prompt: "Inspect the configuration problem, list the environment, and report." });
        await waitFor(() => ended, (items) => items.some(({ loopId }) => loopId === started.loopId), { timeoutMs: 20_000 });
        assert.equal(ended.find(({ loopId }) => loopId === started.loopId)?.result.status, 200);
        assert.equal(provider.received.length, 2, "a configuration error does not prevent inference or recovery");
        const firstPacket = userText(provider.received[0]);
        const recoveryPacket = userText(provider.received[1]);
        assert.doesNotMatch(firstPacket, /configuration_unavailable/u, "host configuration notices stay out of ambient model Notices");
        assert.equal(firstPacket.includes(key), false, "host configuration keys do not enter Turn 0 Notices");
        const references = await daemon.engine.referenceEntries(workspaceId);
        const documentation = references.find(({ scheme, pathname }) => scheme === "mcp" && pathname === `/plurnk/${family}.json`);
        assert.equal(documentation?.content.includes(key), false, "tool reference documentation omits host configuration failure warnings");
        assert.ok(daemon.configurationNotices(workspaceId).some((notice) => notice.source === "engine:configuration" && notice.key === key && notice.owner === family),
            "operator configurationNotices() exposes the diagnostic");
        assert.ok(recoveryPacket.includes(key), "the model receives the configuration Problem through normal operation output");
        assert.match(recoveryPacket, /"family":\s*"env"/u, "an unrelated family remains operational");
        assert.doesNotMatch(recoveryPacket, /fixture-secret-must-not-appear/u);
    });
}

test("{§session-initialization-entry} {§configuration-repair-path} Turn 0 omits missing READ probes when skills fails startup configuration under shipped PLURNK_SERVICE_FILES_ITEMS=-1", { timeout: 30_000 }, async (t) => {
    serverProposals(t, "accept");
    const prevFilesItems = process.env.PLURNK_SERVICE_FILES_ITEMS;
    const prevBrokenSkill = process.env.PLURNK_SKILLS_broken;
    process.env.PLURNK_SERVICE_FILES_ITEMS = "-1";
    process.env.PLURNK_SKILLS_broken = "{}";
    t.after(() => {
        if (prevFilesItems === undefined) delete process.env.PLURNK_SERVICE_FILES_ITEMS;
        else process.env.PLURNK_SERVICE_FILES_ITEMS = prevFilesItems;
        if (prevBrokenSkill === undefined) delete process.env.PLURNK_SKILLS_broken;
        else process.env.PLURNK_SKILLS_broken = prevBrokenSkill;
    });
    const db = await openMigrated();
    const workspaceId = await insertWorkspace(db, `turn0-repair-${crypto.randomUUID()}`);
    const sessionId = await insertSession(db, workspaceId, null, "repair", "model");
    const provider = new Mock({ contextWindow: 1_000_000, responses: [
        makeMockResponse("await plurnk.done({\"text\":\"Turn 0 omitted the missing skill READ probe and surfaced the diagnostic.\"});"),
    ] });
    const daemon = new Daemon({ db, provider });
    t.after(async () => { await daemon.stop(); await db.close(); });
    await daemon.start();
    const ended: Array<{ loopId: number; result: OperationResult }> = [];
    t.after(daemon.subscribeToEvents((_id, method, params) => {
        if (method === "xyz.plurnk.loop.terminated") ended.push(params as typeof ended[number]);
    }));
    const started = await daemon.runLoop({ workspaceId, sessionId, prompt: "Inspect the startup diagnostic." });
    await waitFor(() => ended, (items) => items.some(({ loopId }) => loopId === started.loopId), { timeoutMs: 20_000 });
    assert.equal(ended.find(({ loopId }) => loopId === started.loopId)?.result.status, 200);
    assert.equal(provider.received.length, 1);
    assert.ok(daemon.configurationNotices(workspaceId).some((notice) => notice.key === "PLURNK_SKILLS_broken"));
    assert.equal(userText(provider.received[0]).includes("PLURNK_SKILLS_broken"), false);
    const rows = await db.test_log_entries_by_loop.all<{ op: string; scheme: string | null; hostname: string | null; pathname: string; status_rx: number }>({ loop_id: started.loopId });
    assert.equal(
        rows.some((row) => row.op === "read" && row.scheme === "skill" && row.hostname === "plurnk" && row.pathname === "/pattern.md"),
        false,
        "missing skill://plurnk/pattern.md READ probe must be omitted before Turn 0 recording",
    );
    assert.equal(
        rows.some((row) => row.op === "read" && row.scheme === "mcp" && row.pathname === "/plurnk.md" && row.status_rx === 200),
        true,
        "healthy Turn 0 READ surveys still run alongside the omitted skill probe",
    );
});
});

describe("workspace-ceilings", () => {
const execFileP = promisify(execFile);

const twoEdits = () => new Mock({ contextWindow: viableWindow(), responses: [
    makeMockResponse("await plurnk.edit({\"path\":\"workspace:///a.md\",\"content\":\"aaa\"});\n\nawait plurnk.edit({\"path\":\"workspace:///b.md\",\"content\":\"bbb\"});\n\nawait plurnk.note({\"text\":\"continue\"});", 50),
    makeMockResponse("await plurnk.done({\"text\":\"done\"});", 50),
] });
const entryId = (db: Db, pathname: string) =>
    db.test_get_entry_id_by_scheme_pathname.get<{ id: number }>({ scheme: "workspace", pathname });

test("{§operator-config} workspace config PLURNK_SERVICE_MAX_COMMANDS min()s the env action cap — tightens, never widens", async () => {
    const prev = process.env.PLURNK_SERVICE_MAX_COMMANDS;
    try {
        process.env.PLURNK_SERVICE_MAX_COMMANDS = "99";
        await withDaemon(twoEdits(), async (db, _daemon, addr) => {
            const ws = await connect(addr);
            try {
                await rpcCall(ws, 1, "workspace.create", { name: "mc-tighten", config: { PLURNK_SERVICE_MAX_COMMANDS: "1" } });
                await runLoopToTerminal(ws, 2, { prompt: "go" });
                assert.ok((await entryId(db, "/a.md"))?.id !== undefined, "the first model action dispatched");
                assert.equal(await entryId(db, "/b.md"), undefined, "the second action was dropped — workspace maxCommands:1 tightened env 99");
            } finally { ws.close(); }
        });
        process.env.PLURNK_SERVICE_MAX_COMMANDS = "1";
        await withDaemon(twoEdits(), async (db, _daemon, addr) => {
            const ws = await connect(addr);
            try {
                await rpcCall(ws, 1, "workspace.create", { name: "mc-nowiden", config: { PLURNK_SERVICE_MAX_COMMANDS: "99" } });
                await runLoopToTerminal(ws, 2, { prompt: "go" });
                assert.equal(await entryId(db, "/b.md"), undefined, "workspace maxCommands:99 cannot widen env 1 — the second action stays dropped");
            } finally { ws.close(); }
        });
    } finally {
        if (prev === undefined) delete process.env.PLURNK_SERVICE_MAX_COMMANDS; else process.env.PLURNK_SERVICE_MAX_COMMANDS = prev;
    }
});

test("{§operator-config-workspace-settings} maxCommands:0 admits WAIT and drops every authored command", async () => {
    const prev = process.env.PLURNK_SERVICE_MAX_COMMANDS;
    try {
        process.env.PLURNK_SERVICE_MAX_COMMANDS = "99";
        const mock = new Mock({ contextWindow: viableWindow(), responses: [
            makeMockResponse("await plurnk.edit({\"path\":\"workspace:///a.md\",\"content\":\"aaa\"});\n\nawait plurnk.edit({\"path\":\"workspace:///b.md\",\"content\":\"bbb\"});\n\nawait plurnk.send({\"text\":\"done\"});\n\nawait plurnk.wait({});", 50),
        ] });
        await withDaemon(mock, async (db, _daemon, addr) => {
            const ws = await connect(addr);
            try {
                const logEntries = subscribeNotifications(ws, "log/entry");
                await rpcCall(ws, 1, "workspace.create", { name: "mc-zero", config: { PLURNK_SERVICE_MAX_COMMANDS: "0" } });
                const result = await runLoopToTerminal(ws, 2, { prompt: "go", maxTurns: 1 });
                assert.equal(result.finalStatus, 429, "the cap did not complete or answer the assignment");
                const modelOps = logEntries()
                    .map((e) => (e as { entry: { op: string; origin: string } }).entry)
                    .filter((e) => e.origin === "model")
                    .map((e) => e.op);
                assert.deepEqual(modelOps, ["wait"], "only WAIT dispatched — every authored command capped out");
                assert.equal(await entryId(db, "/a.md"), undefined, "the first EDIT action never landed at maxCommands:0");
                assert.equal(await entryId(db, "/b.md"), undefined, "the second EDIT action never landed");
            } finally { ws.close(); }
        });
    } finally {
        if (prev === undefined) delete process.env.PLURNK_SERVICE_MAX_COMMANDS; else process.env.PLURNK_SERVICE_MAX_COMMANDS = prev;
    }
});

test("{§operator-config} workspace config PLURNK_SERVICE_GIT_ALLOWED=0 denies git membership for the workspace (env AND workspace)", async () => {
    const root = await mkdtemp(join(tmpdir(), "plurnk-git-deny-"));
    const db = await openMigrated();
    try {
        await execFileP("git", ["init", "-q"], { cwd: root, env: hermeticGitEnv() });
        await execFileP("git", ["config", "user.email", "fixture@plurnk.invalid"], { cwd: root, env: hermeticGitEnv() });
        await execFileP("git", ["config", "user.name", "t"], { cwd: root, env: hermeticGitEnv() });
        await writeFile(join(root, "tracked.md"), "# tracked by git\n");
        await execFileP("git", ["add", "tracked.md"], { cwd: root, env: hermeticGitEnv() });
        await execFileP("git", ["-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", "commit", "--no-verify", "-q", "-m", "seed"], { cwd: root, env: hermeticGitEnv() });

        const denied = await Envelope.createClientEnvelope(db, { name: `git-deny-${crypto.randomUUID()}`, projectRoot: root, config: new Map([["PLURNK_SERVICE_GIT_ALLOWED", "0"]]) });
        const deniedMember = await db.crud_find_workspace_entry.get<{ id: number }>({ workspace_id: denied.workspaceId, scheme: "file", authority: "", pathname: "tracked.md" });
        assert.equal(deniedMember, undefined, "PLURNK_SERVICE_GIT_ALLOWED=0 denies git-ls-files membership — the tracked file is NOT a member");

        const allowed = await Envelope.createClientEnvelope(db, { name: `git-allow-${crypto.randomUUID()}`, projectRoot: root });
        const allowedMember = await db.crud_find_workspace_entry.get<{ id: number }>({ workspace_id: allowed.workspaceId, scheme: "file", authority: "", pathname: "tracked.md" });
        assert.notEqual(allowedMember, undefined, "without the override the tracked file IS a git member — so PLURNK_SERVICE_GIT_ALLOWED=0 is what denied it");
    } finally {
        await db.close();
        await rm(root, { recursive: true, force: true });
    }
});

test("{§operator-config} workspace.create rejects malformed ceiling config — fail hard, no silent accept", async () => {
    const mock = new Mock({ contextWindow: viableWindow(), responses: [makeMockResponse("await plurnk.done({\"text\":\"done\"});", 50)] });
    await withDaemon(mock, async (_db, _daemon, addr) => {
        const ws = await connect(addr);
        try {
            const badMC = await rpcCall(ws, 1, "workspace.create", { name: "bad-mc", config: { PLURNK_SERVICE_MAX_COMMANDS: "-2" } });
            const maxCommandsProblem = rpcProblem(badMC);
            assert.equal(maxCommandsProblem.type, "https://problems.plurnk.xyz/daemon/config/config-value-invalid");
            assert.equal(maxCommandsProblem.key, "PLURNK_SERVICE_MAX_COMMANDS");
            const badGit = await rpcCall(ws, 2, "workspace.create", { name: "bad-git", config: { PLURNK_SERVICE_GIT_ALLOWED: "no" } });
            const gitProblem = rpcProblem(badGit);
            assert.equal(gitProblem.type, "https://problems.plurnk.xyz/daemon/config/config-value-invalid");
            assert.equal(gitProblem.key, "PLURNK_SERVICE_GIT_ALLOWED");
            const badScope = await rpcCall(ws, 3, "workspace.create", { name: "bad-scope", config: { PLURNK_SERVICE_FILE_CREATE_SCOPE: "all" } });
            const scopeProblem = rpcProblem(badScope);
            assert.equal(scopeProblem.type, "https://problems.plurnk.xyz/daemon/config/config-value-invalid");
            assert.equal(scopeProblem.key, "PLURNK_SERVICE_FILE_CREATE_SCOPE");
            assert.match(scopeProblem.detail, /none, root, namespace/);
            assert.equal(scopeProblem.recovery, undefined);
        } finally { ws.close(); }
    });
});
});
