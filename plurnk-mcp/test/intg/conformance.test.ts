import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { glob, mkdtemp, readFile, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path, { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { workingDirectory } from "../working-directory.ts";

// The referee's `conformance` bin, wherever npm placed the package; its placement in the tree is npm's.
const REFEREE = path.join(path.dirname(createRequire(import.meta.url).resolve("@modelcontextprotocol/conformance/package.json")), "dist/index.js");

const run = (
    command: string,
    args: readonly string[],
): Promise<{ code: number | null; stdout: string; stderr: string }> =>
    new Promise((resolve, reject) => {
        const child = spawn(command, args, {
            cwd: path.resolve(import.meta.dirname, "../../.."),
            stdio: ["ignore", "pipe", "pipe"],
        });
        let stdout = "";
        let stderr = "";
        child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
            stdout += chunk;
        });
        child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
            stderr += chunk;
        });
        child.once("error", reject);
        child.once("close", (code) => resolve({ code, stdout, stderr }));
    });

interface Check {
    readonly source: string;
    readonly status?: string;
    readonly id?: string;
    readonly description?: string;
    readonly errorMessage?: string;
}

const readChecks = async (directory: string): Promise<Check[]> => {
    const result: Check[] = [];
    for await (const relative of glob("**/checks.json", { cwd: directory })) {
        const checks = JSON.parse(await readFile(path.join(directory, relative), "utf8")) as Omit<Check, "source">[];
        result.push(...checks.map((check) => ({ ...check, source: relative.replace(/\/checks\.json$/, "") })));
    }
    return result;
};

for (const { name, selection, requiredChecks } of [
    {
        name: "{§mcp-model-projection} official 2026-07-28 client requirements exercise the Plurnk host",
        selection: ["--requirements", "2026-07-28"],
        requiredChecks: [],
    },
    {
        name: "{§oauth-continuation} official client-secret extension checks exercise the Plurnk grant",
        selection: ["--scenario", "auth/client-credentials-basic"],
        requiredChecks: ["client-credentials-basic-auth", "valid-bearer-token"],
    },
    {
        name: "{§mcp-ema} official enterprise-managed authorization (SEP-990 / ID-JAG) referee checks exercise the Plurnk host",
        selection: ["--scenario", "auth/enterprise-managed-authorization"],
        requiredChecks: ["complete-flow-token-exchange", "complete-flow-jwt-bearer", "valid-bearer-token"],
    },
]) {
test(`{§mcp-model-projection} ${name}`, {
    timeout: 120_000,
}, async (t) => {
    const output = await mkdtemp(path.join(tmpdir(), "plurnk-mcp-conformance-"));
    t.after(() => rm(output, { recursive: true, force: true }));

    const result = await run(process.execPath, [
        REFEREE,
        "client",
        "--command",
        `${process.execPath} --conditions=plurnk-dev --env-file=plurnk-mcp/.env.defaults plurnk-mcp/test/conformance-client.ts`,
        ...selection,
        "--output-dir",
        output,
    ]);

    const checks = await readChecks(output);
    const failures = checks.filter(({ status }) => status === "FAILURE");
    const report = failures.map((check) => [
        check.source, check.id ?? "unknown-check", check.description, check.errorMessage,
    ].filter(Boolean).join(": ")).join("\n");
    // {§mcp-model-projection}: the official verdict owns required vs not_scored checks.
    assert.equal(
        result.code,
        0,
        `official MCP conformance failed\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}\nreport:\n${report}`,
    );
    assert.ok(checks.some(({ status }) => status === "SUCCESS"), `no successful checks were recorded; a skipped run is not a pass\n${result.stdout}`);
    for (const id of requiredChecks) {
        assert.ok(checks.some((check) => check.id === id && check.status === "SUCCESS"), `required check '${id}' did not pass`);
    }
});
}

// ─────────────────────────────────────────────────────────────────────────────
// Stdio Process Ownership & Watchdog ({§mcp-transports}, {§mcp-transports})
// ─────────────────────────────────────────────────────────────────────────────

const holder = fileURLToPath(new URL("../watchdog-holder.mjs", import.meta.url));
const fixture = fileURLToPath(new URL("../fixtures/echo-server.mjs", import.meta.url));
const gracefulChild = fileURLToPath(new URL("../watchdog-graceful-child.mjs", import.meta.url));

interface ProcessRow { pid: number; ppid: number; state: string }

const processRows = (): ProcessRow[] => execFileSync(
    "ps",
    ["-eo", "pid=,ppid=,stat="],
    { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
).split("\n").flatMap((line) => {
    const match = /^\s*(\d+)\s+(\d+)\s+(\S+)/.exec(line);
    return match === null ? [] : [{ pid: Number(match[1]), ppid: Number(match[2]), state: match[3] }];
});

const descendants = (rootPid: number): number[] => {
    const byParent = Map.groupBy(processRows(), ({ ppid }) => ppid);
    const found: number[] = [];
    const visit = (pid: number): void => {
        for (const child of byParent.get(pid) ?? []) {
            found.push(child.pid);
            visit(child.pid);
        }
    };
    visit(rootPid);
    return found;
};

const alive = (pids: number[]): number[] => {
    const selected = new Set(pids);
    return processRows()
        .filter(({ pid, state }) => selected.has(pid) && !state.startsWith("Z"))
        .map(({ pid }) => pid);
};

test("{§mcp-transports}: a SIGKILLed parent takes its multiplexed stdio MCP server trees with it", { timeout: 30_000 }, async (t) => {
    const child = spawn(process.execPath, ["--conditions=plurnk-dev", holder, fixture, workingDirectory], {
        stdio: ["ignore", "pipe", "pipe"],
    });
    t.after(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    });
    let ready = "";
    let errors = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => { ready += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { errors += chunk; });
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline && child.exitCode === null && !ready.includes("HOLDER-READY")) await delay(100);
    assert.ok(ready.includes("HOLDER-READY"), `holder never became ready (stdout: ${ready.slice(0, 200)}; stderr: ${errors.slice(0, 200)})`);

    const directChildren = processRows().filter(({ ppid, state }) => ppid === child.pid && !state.startsWith("Z"));
    assert.equal(directChildren.length, 1, `expected exactly 1 shared mcp-watchdog direct child, saw ${directChildren.length}`);
    const owned = descendants(child.pid ?? 0);
    assert.ok(owned.length >= 3, `expected 1 watchdog + 2 server descendants, saw ${owned.length}`);

    process.kill(child.pid!, "SIGKILL");
    let survivors = owned;
    const gone = Date.now() + 8_000;
    while (Date.now() < gone) {
        survivors = alive(owned);
        if (survivors.length === 0) break;
        await delay(250);
    }
    assert.deepEqual(survivors, [], "the SIGKILLed parent left MCP descendants behind");
});

test("{§mcp-transports}: closing one multiplexed stdio stream forwards graceful EOF without disturbing siblings and retires when idle", { timeout: 15_000 }, async (t) => {
    const { StdioWatchdog } = await import("../../src/stdioWatchdog.ts");
    const root = await mkdtemp(join(tmpdir(), "plurnk-mcp-watchdog-close-"));
    const markerA = join(root, "closed-a");
    const markerB = join(root, "closed-b");
    t.after(() => rm(root, { recursive: true, force: true }));
    const sharedWatchdog = new StdioWatchdog();
    t.after(() => sharedWatchdog.close());

    const leaseA = sharedWatchdog.acquireLease();
    const leaseB = sharedWatchdog.acquireLease();
    let outA = "";
    let outB = "";
    const streamA = sharedWatchdog.openStream(
        { command: process.execPath, args: [gracefulChild, markerA], env: { ...process.env } as Record<string, string> },
        {
            onStdout: (chunk) => { outA += chunk.toString("utf8"); },
            onStderr: () => undefined,
            onError: () => undefined,
            onClosed: () => undefined,
        },
    );
    const streamB = sharedWatchdog.openStream(
        { command: process.execPath, args: [gracefulChild, markerB], env: { ...process.env } as Record<string, string> },
        {
            onStdout: (chunk) => { outB += chunk.toString("utf8"); },
            onStderr: () => undefined,
            onError: () => undefined,
            onClosed: () => undefined,
        },
    );
    const [pidA, pidB] = await Promise.all([streamA.pid, streamB.pid]);
    assert.notEqual(pidA, pidB);
    const watchdogPid = sharedWatchdog.pid;
    assert.ok(typeof watchdogPid === "number" && watchdogPid > 1);

    const readyBy = Date.now() + 5_000;
    while ((!outA.includes("READY") || !outB.includes("READY")) && Date.now() < readyBy) await delay(20);
    assert.match(outA, /READY/, "child A became ready");
    assert.match(outB, /READY/, "child B became ready");

    // Close stream A alone: child A observes stdin EOF and exits gracefully while child B and watchdog stay alive.
    await streamA.closeStdin();
    leaseA();
    assert.equal(await readFile(markerA, "utf8"), "closed\n", "server A observed stdin EOF before termination");
    assert.deepEqual(
        alive([pidB, watchdogPid]).toSorted((a, b) => a - b),
        [pidB, watchdogPid].toSorted((a, b) => a - b),
        "sibling server B and shared watchdog remain alive",
    );

    // Close stream B and release final lease: shared watchdog retires automatically with 0 active servers.
    await streamB.closeStdin();
    leaseB();
    assert.equal(await readFile(markerB, "utf8"), "closed\n", "server B observed stdin EOF before termination");
    const retiredBy = Date.now() + 5_000;
    while (alive([watchdogPid]).length > 0 && Date.now() < retiredBy) await delay(25);
    assert.deepEqual(alive([watchdogPid]), [], "idle watchdog retired after all workspace stdio servers closed");
});
