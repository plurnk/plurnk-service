import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ConfigurationError } from "@plurnk/plurnk-meta";
import Policy from "./policy.ts";
import RuntimeTag from "./RuntimeTag.ts";
import SpawnLauncher, { SPAWN_LAUNCHER } from "./SpawnLauncher.ts";
import SubprocessExecutor from "./SubprocessExecutor.ts";
import type { SpawnArgs } from "./types.ts";

test("{§executor-policy} SpawnLauncher reserves 'launcher', excludes PLURNK_EXECS_LAUNCHER from Policy.isKey, and parses quoted argv prefixes", () => {
    assert.equal(Policy.isKey(SPAWN_LAUNCHER), false);
    assert.equal(RuntimeTag.is("launcher"), false);
    assert.throws(() => RuntimeTag.assert("launcher", "test"), /reserved by PLURNK_EXECS_LAUNCHER/u);

    assert.deepEqual(SpawnLauncher.argv({}), []);
    assert.deepEqual(SpawnLauncher.argv({ [SPAWN_LAUNCHER]: "   " }), []);
    assert.deepEqual(
        SpawnLauncher.argv({ [SPAWN_LAUNCHER]: `bwrap --die-with-parent --ro-bind "/opt/a b" /opt/ab --` }),
        ["bwrap", "--die-with-parent", "--ro-bind", "/opt/a b", "/opt/ab", "--"],
    );

    assert.deepEqual(SpawnLauncher.wrap("python3", ["-c", "print(1)"], false, {}), {
        cmd: "python3",
        args: ["-c", "print(1)"],
        useShell: false,
    });
    assert.deepEqual(
        SpawnLauncher.wrap("python3", ["-c", "print(1)"], false, { [SPAWN_LAUNCHER]: "sandbox-exec -f /etc/p.sb" }),
        {
            cmd: "sandbox-exec",
            args: ["-f", "/etc/p.sb", "python3", "-c", "print(1)"],
            useShell: false,
        },
    );
    assert.deepEqual(
        SpawnLauncher.wrap("echo", ["hi"], true, { [SPAWN_LAUNCHER]: "unshare -n" }, "/bin/sh"),
        {
            cmd: "unshare",
            args: ["-n", "/bin/sh", "-c", "echo hi"],
            useShell: false,
        },
    );

    assert.throws(
        () => SpawnLauncher.argv({ [SPAWN_LAUNCHER]: `bwrap "--unterminated` }),
        (err: unknown) => err instanceof ConfigurationError && err.key === SPAWN_LAUNCHER,
    );
});

class ProbedEchoExecutor extends SubprocessExecutor {
    readonly #bin: string;
    constructor(bin: string) {
        super({ runtime: "echo", glyph: ">" });
        this.#bin = bin;
    }
    protected override get binary(): string | null {
        return this.#bin;
    }
    protected override spawnArgs(_runtime: string, command: string): SpawnArgs {
        return { cmd: process.execPath, args: ["-e", command], useShell: false };
    }
}

test("{§executor-policy} {§executor-subprocess} SubprocessExecutor wraps probe() and run() under host PLURNK_EXECS_LAUNCHER, preserves cwd and process-group cancellation, and ignores per-statement env overrides", async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "plurnk-launcher-"));
    t.after(() => rm(dir, { recursive: true, force: true }));

    const wrapperScript = join(dir, "wrapper.mjs");
    await writeFile(
        wrapperScript,
        [
            `import { spawn } from "node:child_process";`,
            `const [target, ...rest] = process.argv.slice(2);`,
            `process.env.PLURNK_WRAPPED_MARKER = "wrapped-ok";`,
            `const child = spawn(target, rest, { stdio: "inherit" });`,
            `child.on("exit", (code, sig) => {`,
            `  if (sig) process.kill(process.pid, sig);`,
            `  else process.exit(code ?? 1);`,
            `});`,
        ].join("\n"),
        "utf8",
    );

    const prev = process.env[SPAWN_LAUNCHER];
    t.after(() => {
        if (prev === undefined) delete process.env[SPAWN_LAUNCHER];
        else process.env[SPAWN_LAUNCHER] = prev;
    });

    // 1. Missing launcher binary makes probe() report unavailable cleanly.
    process.env[SPAWN_LAUNCHER] = join(dir, "missing-launcher-bin");
    const exec = new ProbedEchoExecutor(process.execPath);
    const unavailable = await exec.probe();
    assert.equal(unavailable.available, false);

    // 2. Valid Node wrapper passes probe(), inherits cwd, injects marker, and ignores statement env trying to clear PLURNK_EXECS_LAUNCHER.
    process.env[SPAWN_LAUNCHER] = `"${process.execPath}" "${wrapperScript}"`;
    const available = await exec.probe();
    assert.equal(available.available, true);

    let stdout = "";
    const controller = new AbortController();
    const res = await exec.run({
        runtime: "echo",
        body: `console.log(JSON.stringify({ cwd: process.cwd(), marker: process.env.PLURNK_WRAPPED_MARKER }))`,
        cwd: dir,
        target: null,
        env: { ...process.env, [SPAWN_LAUNCHER]: "" },
        signal: controller.signal,
        write: (ch, chunk) => {
            if (ch === "stdout") stdout += chunk;
        },
        setState: () => {},
        emit: () => {},
        interact: async () => {
            throw new Error("unused");
        },
    });
    assert.equal(res.status, 200);
    const parsed = JSON.parse(stdout.trim()) as { cwd: string; marker: string };
    assert.equal(parsed.marker, "wrapped-ok");
    assert.equal(parsed.cwd, dir);

    // 3. Process-group cancellation (-pid) terminates wrapped grandchild cleanly without hanging pipes.
    const abortCtrl = new AbortController();
    const runPromise = exec.run({
        runtime: "echo",
        body: `const cp = require("node:child_process"); cp.spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "inherit" }); console.log("READY"); setInterval(() => {}, 1000);`,
        cwd: dir,
        target: null,
        signal: abortCtrl.signal,
        write: (ch, chunk) => {
            if (ch === "stdout" && chunk.includes("READY")) {
                abortCtrl.abort();
            }
        },
        setState: () => {},
        emit: () => {},
        interact: async () => {
            throw new Error("unused");
        },
    });
    const cancelled = await runPromise;
    assert.equal(cancelled.status, 499);
});
