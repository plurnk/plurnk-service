import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
// oxlint-disable-next-line eslint/no-restricted-imports -- this witness writes pre-floor and future-version database fixtures ({§db-migrations}).
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { Problems, Validator } from "@plurnk/plurnk-contracts";
import { Mock } from "@plurnk/plurnk-providers";
import HostPaths from "../../src/config/HostPaths.ts";
import Paths from "../../src/Paths.ts";
import Daemon from "../../src/server/Daemon.ts";
import { readOfflineUsageStatus } from "../../src/server/ServiceUsage.ts";
import { mcpMockTurn } from "./_mock.ts";
import { openMigrated } from "./_db.ts";
import { waitForDb } from "./_rpc.ts";
import { DEFAULT_MIMETYPES } from "./_scheme.ts";

const execFileAsync = promisify(execFile);

test("{§provider-request-accounting} {§application-session-observation} Daemon.usageStatus and offline plurnk-service usage attribute root prompts, multi-turn loops, child work/fork sessions, archived spend, and workspace filters accurately (#1683)", async (t) => {
    const sandbox = await mkdtemp(join(tmpdir(), "plurnk-usage-intg-"));
    const stateDir = join(sandbox, "state");
    const cacheDir = join(sandbox, "cache");
    const configDir = join(sandbox, "config");
    const dataDir = join(sandbox, "data");
    await Promise.all([
        mkdir(stateDir, { recursive: true }),
        mkdir(cacheDir, { recursive: true }),
        mkdir(configDir, { recursive: true }),
        mkdir(dataDir, { recursive: true }),
    ]);
    t.after(async () => {
        await rm(sandbox, { recursive: true, force: true });
    });

    const dbPath = join(dataDir, "plurnk.db");
    const hostPaths = new HostPaths({
        env: {
            XDG_STATE_HOME: stateDir,
            XDG_CACHE_HOME: cacheDir,
            XDG_CONFIG_HOME: configDir,
            XDG_DATA_HOME: dataDir,
        },
        home: sandbox,
    });

    const mock = new Mock({
        contextWindow: 65_536,
        responses: [
            // Prompt 1 on root session: 2 autonomous inference turns (note -> done)
            mcpMockTurn('plurnk.note({ text: "inspecting" }) // step 1', {
                usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
                cost: { kind: "charged", amount: { amount: "0.0012", currency: "USD" }, source: "mock" },
            }),
            mcpMockTurn('plurnk.done({ text: "First answer." }) // finish prompt 1', {
                usage: { inputTokens: 140, outputTokens: 30, totalTokens: 170 },
                cost: { kind: "charged", amount: { amount: "0.0017", currency: "USD" }, source: "mock" },
            }),
            // Prompt 2 on root session: spawns child work session `helper`, waits, then concludes
            mcpMockTurn(
                'plurnk.work({ path: "session://helper", text: "Subtask work" }) // delegate child\nplurnk.wait({}) // await child',
                {
                    usage: { inputTokens: 200, outputTokens: 40, totalTokens: 240 },
                    cost: { kind: "charged", amount: { amount: "0.0024", currency: "USD" }, source: "mock" },
                },
            ),
            // Child `helper` turn: concludes immediately (must count in requests/tokens, NOT in prompts!)
            mcpMockTurn('plurnk.done({ text: "Subtask complete." }) // child done', {
                usage: { inputTokens: 80, outputTokens: 15, totalTokens: 95 },
                cost: { kind: "charged", amount: { amount: "0.00095", currency: "USD" }, source: "mock" },
            }),
            // Root session resumes after child concludes and finishes Prompt 2
            mcpMockTurn('plurnk.done({ text: "Second answer." }) // finish prompt 2', {
                usage: { inputTokens: 260, outputTokens: 35, totalTokens: 295 },
                cost: { kind: "charged", amount: { amount: "0.00295", currency: "USD" }, source: "mock" },
            }),
            // Prompt 3 on forked branch session `branch1`: human prompt on forked branch counts as 1 prompt + 1 request
            mcpMockTurn('plurnk.done({ text: "Branch answer." }) // branch done', {
                usage: { inputTokens: 300, outputTokens: 50, totalTokens: 350 },
                cost: { kind: "charged", amount: { amount: "0.0035", currency: "USD" }, source: "mock" },
            }),
        ],
    });

    const db = await openMigrated(dbPath);
    const daemon = new Daemon({
        db,
        mimetypes: DEFAULT_MIMETYPES,
        provider: mock,
        hostPaths,
    });
    await daemon.start();
    let daemonStopped = false;
    t.after(async () => {
        if (!daemonStopped) {
            await daemon.stop();
            await db.close();
        }
    });

    const { workspaceId: wsMain } = await daemon.createWorkspace({ name: "main", projectRoot: null });
    const { workspaceId: wsEmpty } = await daemon.createWorkspace({ name: "empty", projectRoot: null });
    await daemon.registerSessionOwner(wsMain, {
        address: "acp://operator",
        tools: [],
        interactive: true,
    });
    const rootSession = await daemon.createSession({
        workspaceId: wsMain,
        name: "session1",
        owner: "acp://operator",
    });

    // Run Prompt 1 (2 model turns -> 1 user prompt, 2 physical requests)
    const loop1 = await daemon.runLoop({
        workspaceId: wsMain,
        sessionId: rootSession.sessionId,
        prompt: "First user prompt",
        source: "acp://operator/sessions/1/messages/m1",
    });
    await waitForDb(
        () => db.test_get_loop_status.get<{ status: number }>({ id: loop1.loopId }),
        (row) => row?.status === 200,
    );

    // Run Prompt 2 (spawns child `helper` -> +1 user prompt, +3 physical requests: 2 root + 1 child)
    const loop2 = await daemon.runLoop({
        workspaceId: wsMain,
        sessionId: rootSession.sessionId,
        prompt: "Second user prompt with child work",
        source: "acp://operator/sessions/1/messages/m2",
    });
    await waitForDb(
        () => db.test_get_loop_status.get<{ status: number }>({ id: loop2.loopId }),
        (row) => row?.status === 200,
    );

    // Fork rootSession -> copied history must add 0 prompts and 0 requests!
    const forked = await daemon.forkSession({
        workspaceId: wsMain,
        sessionId: rootSession.sessionId,
        name: "branch1",
    });
    const afterFork = await daemon.usageStatus({ days: 7, timeZone: "UTC" });
    Validator.assertServiceUsageStatus(afterFork);
    assert.equal(afterFork.lifetime.prompts, 2, "forking a session must not double-count donor prompt history");
    assert.equal(afterFork.lifetime.requests, 5, "forking a session must not duplicate settled provider requests");
    assert.equal(afterFork.lifetime.usage?.totalTokens, 120 + 170 + 240 + 95 + 295);

    // Send a human prompt on `branch1` -> adds +1 prompt and +1 request (total: 3 prompts, 6 requests, 1270 tokens)
    const loop3 = await daemon.runLoop({
        workspaceId: wsMain,
        sessionId: forked.sessionId,
        prompt: "Third user prompt on branch",
        source: "acp://operator/sessions/2/messages/m3",
    });
    await waitForDb(
        () => db.test_get_loop_status.get<{ status: number }>({ id: loop3.loopId }),
        (row) => row?.status === 200,
    );

    // Archive `branch1` -> historical settled spend remains in usageStatus!
    await daemon.setSessionArchived({ workspaceId: wsMain, sessionId: forked.sessionId, archived: true });

    const fullStatus = await daemon.usageStatus({ days: 7, timeZone: "UTC" });
    Validator.assertServiceUsageStatus(fullStatus);
    assert.equal(fullStatus.workspace, undefined);
    assert.equal(fullStatus.windowDays, 7);
    assert.equal(fullStatus.days.length, 7);
    assert.equal(fullStatus.lifetime.prompts, 3);
    assert.equal(fullStatus.lifetime.requests, 6);
    assert.equal(fullStatus.lifetime.sessions, 3); // session1, helper, branch1
    assert.equal(fullStatus.lifetime.usage?.totalTokens, 1270);
    assert.equal(fullStatus.lifetime.costUsd, "0.0127");
    assert.equal(fullStatus.window.prompts, 3);
    assert.equal(fullStatus.window.requests, 6);
    assert.equal(fullStatus.models.length, 1);
    assert.equal(fullStatus.models[0]?.requests, 6);
    assert.equal(fullStatus.models[0]?.prompts, 3);
    assert.equal(fullStatus.models[0]?.todayTokens, 1270);

    // Workspace filter: `empty` workspace reports 0 requests & 0 prompts; `main` matches fullStatus
    const emptyWsStatus = await daemon.usageStatus({ workspaceId: wsEmpty, days: 3, timeZone: "UTC" });
    assert.deepEqual(emptyWsStatus.workspace, { id: wsEmpty, name: "empty" });
    assert.equal(emptyWsStatus.lifetime.requests, 0);
    assert.equal(emptyWsStatus.lifetime.prompts, 0);
    assert.equal(emptyWsStatus.models.length, 0);

    const mainWsStatus = await daemon.usageStatus({ workspaceId: wsMain, days: 7, timeZone: "UTC" });
    assert.deepEqual(mainWsStatus.workspace, { id: wsMain, name: "main" });
    assert.equal(mainWsStatus.lifetime.requests, 6);
    assert.equal(mainWsStatus.lifetime.prompts, 3);

    // Boundary rejections: 404 workspace-not-found, 400 days/timezone invalid
    await assert.rejects(
        () => daemon.usageStatus({ workspaceId: 999_999 }),
        (err) => Problems.fromError(err)?.status === 404,
    );
    await assert.rejects(
        () => daemon.usageStatus({ days: 0 }),
        (err) => Problems.fromError(err)?.status === 400,
    );
    await assert.rejects(
        () => daemon.usageStatus({ timeZone: "Invalid/Zone" }),
        (err) => Problems.fromError(err)?.status === 400,
    );

    // Stop daemon and verify offline CLI `plurnk-service usage` (--json, human text, and absent DB)
    await daemon.stop();
    await db.close();
    daemonStopped = true;

    const serviceEntry = resolve(Paths.packageRoot, "src/service.ts");
    const cliEnv = {
        ...process.env,
        XDG_STATE_HOME: stateDir,
        XDG_CACHE_HOME: cacheDir,
        XDG_CONFIG_HOME: configDir,
        XDG_DATA_HOME: dataDir,
        PLURNK_SERVICE_DB_PATH: dbPath,
    };

    const { stdout: jsonStdout } = await execFileAsync(
        process.execPath,
        ["--conditions=plurnk-dev", serviceEntry, "usage", "--days=7", "--tz=UTC", "--workspace=main", "--json"],
        { env: cliEnv },
    );
    const parsedCli = Validator.assertServiceUsageStatus(JSON.parse(jsonStdout));
    assert.deepEqual(parsedCli.workspace, { id: wsMain, name: "main" });
    assert.equal(parsedCli.lifetime.requests, 6);
    assert.equal(parsedCli.lifetime.prompts, 3);
    assert.equal(parsedCli.lifetime.usage?.totalTokens, 1270);
    assert.equal(parsedCli.lifetime.costUsd, "0.0127");

    const { stdout: textStdout } = await execFileAsync(
        process.execPath,
        ["--conditions=plurnk-dev", serviceEntry, "usage", "--days=7", "--tz=UTC"],
        { env: cliEnv },
    );
    assert.match(textStdout, /usage: daemon \(/u);
    assert.match(textStdout, /requests=6 prompts=3 sessions=3/u);

    const absentDbPath = join(sandbox, "nonexistent", "absent.db");
    const { stdout: zeroStdout } = await execFileAsync(
        process.execPath,
        ["--conditions=plurnk-dev", serviceEntry, "usage", "--days=3", "--tz=UTC", "--json"],
        { env: { ...cliEnv, PLURNK_SERVICE_DB_PATH: absentDbPath } },
    );
    assert.equal(existsSync(absentDbPath), false, "CLI usage must never create absent DB");
    const zeroParsed = Validator.assertServiceUsageStatus(JSON.parse(zeroStdout));
    assert.equal(zeroParsed.lifetime.requests, 0);
    assert.equal(zeroParsed.lifetime.prompts, 0);

    // Pre-floor (v24) and future (v999) schema rejection ({§db-migrations})
    const codeDir = resolve(Paths.packageRoot, "src");
    const oldDbPath = join(sandbox, "old-v24.db");
    {
        const raw = new DatabaseSync(oldDbPath);
        raw.exec("CREATE TABLE workspaces (id INTEGER PRIMARY KEY, name TEXT); PRAGMA user_version = 24;");
        raw.close();
    }
    await assert.rejects(
        () => readOfflineUsageStatus({ dbPath: oldDbPath, codeDir, projectRoot: Paths.packageRoot, timeZone: "UTC" }),
        /precedes the 13\.0\.0 support floor \(schema version 41\)/u,
    );

    const futureDbPath = join(sandbox, "future-v999.db");
    {
        const raw = new DatabaseSync(futureDbPath);
        raw.exec("CREATE TABLE workspaces (id INTEGER PRIMARY KEY, name TEXT); PRAGMA user_version = 999;");
        raw.close();
    }
    await assert.rejects(
        () => readOfflineUsageStatus({ dbPath: futureDbPath, codeDir, projectRoot: Paths.packageRoot, timeZone: "UTC" }),
        /newer than this plurnk-service build/u,
    );
});
