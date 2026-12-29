import test from "node:test";
import { strict as assert } from "node:assert";
import fs, { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import Common, { RUNTIME_TAGS } from "./Common.ts";
import { runtimes } from "./runtimes.ts";
import { RuntimeDeclaration, Shell, type ExecArgs, type ExecResult } from "@plurnk/plurnk-execs";

const present = (bin: string): boolean => spawnSync("sh", ["-c", `command -v "$1"`, "sh", bin]).status === 0;

const make = (tag: string): Common => new Common({ runtime: tag, glyph: "•" });

const run = async (tag: string, command: string, options: Partial<Pick<ExecArgs, "target" | "env">> = {}): Promise<{ result: ExecResult; out: Record<string, string> }> => {
    const out: Record<string, string> = { stdout: "", stderr: "" };
    const args: ExecArgs = {
        runtime: tag, body: command, cwd: null, target: null,
        signal: new AbortController().signal,
        write: (c, chunk) => { out[c] = (out[c] ?? "") + chunk; },
        setState: () => {}, emit: () => {},
        interact: async () => ({ action: "cancel" }),
        ...options,
    };
    const result = await make(tag).run(args);
    return { result, out };
};

test("{§executor-discovery} the runtimes module declares the candidate common-REPL tags, matching RUNTIME_TAGS", async () => {
    const pkg = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf-8"));
    assert.equal(pkg.plurnk.kind, "exec");
    assert.equal(pkg.plurnk.runtimesModule, "./runtimes", "{§executor-discovery} the declarations are resolved on the host");
    const declared = runtimes();
    for (const declaration of declared) RuntimeDeclaration.assert(declaration, declaration.name);
    const manifest = declared.map((r) => r.name);
    assert.deepEqual(manifest, [...RUNTIME_TAGS]);
    assert.deepEqual(manifest, [
        "sh", "js", "python3",
    ]);
    const [shell, ...alternatives] = declared as Array<{
        name: string;
        summary: unknown;
        invocation: { example?: { body?: string; target?: string }; signature?: string };
    }>;
    assert.equal(shell?.summary, Shell.summary(Shell.current()), "{§executor-subprocess} the shell's summary names the shell that runs");
    assert.deepEqual(shell?.invocation.example, { body: "git status --short" }, "the shell retains its ordinary command witness");
    assert.ok(
        alternatives.every(({ invocation }) => typeof invocation.example?.body === "string"
            && invocation.example.body.length > 0 && !invocation.example.body.includes("\n")
            && invocation.example.target === undefined && invocation.signature === undefined),
        "each interpreter supplies one concise inline-program example, without a script target",
    );
});

test("{§executor-discovery}: declared interpreter examples execute as raw inline programs", async (t) => {
    for (const runtime of runtimes().filter(({ name }) => name !== "sh")) {
        await t.test(runtime.name, async (t) => {
            const body = runtime.invocation.example?.body;
            assert.ok(typeof body === "string" && body.length > 0, "the advertised inline example has a body");
            const availability = await make(runtime.name).probe();
            if (!availability.available) {
                t.skip(availability.detail);
                return;
            }
            const { result, out } = await run(runtime.name, body);
            assert.equal(result.status, 200, out.stderr);
            assert.equal(out.stdout.trim(), "42", "the declared example evaluates and prints its result");
        });
    }
});

test("{§execs-common-subprocess} {§executor-subprocess} spawnArgs: the subprocess floor (sh/js/python3)", () => {
    // @ts-expect-error exercise the protected hook
    assert.deepEqual(make("sh").spawnArgs("sh", "echo hi"), { cmd: Shell.current().path, args: ["-c", "echo hi"], useShell: false });
    // @ts-expect-error exercise the protected hook
    assert.deepEqual(make("js").spawnArgs("js", "console.log(1)"), { cmd: "node", args: ["-e", "console.log(1)"], useShell: false });
    // @ts-expect-error exercise the protected hook
    assert.deepEqual(make("python3").spawnArgs("python3", "print(1)"), { cmd: "python3", args: ["-c", "print(1)"], useShell: false });
});

test("{§executor-subprocess} spawnArgs: a target selects the interpreter's script-file form and body is tokenized into argv", () => {
    // @ts-expect-error exercise the protected hook
    assert.deepEqual(make("sh").spawnArgs("sh", '--flag "two words"', "./run.sh"), { cmd: Shell.current().path, args: ["./run.sh", "--flag", "two words"], useShell: false });
    // @ts-expect-error exercise the protected hook
    assert.deepEqual(make("python3").spawnArgs("python3", '--flag "two words"', "t.py"), { cmd: "python3", args: ["t.py", "--flag", "two words"], useShell: false });
});

// An EDIT-created script has no exec bit, and
// a file target still runs — the interpreter reads it; execve never happens.
test("{§executor-subprocess} a file target runs without +x; transient exec never mutates its mode", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "execs-transient-"));
    try {
        const script = path.join(dir, "greet.sh");
        await fs.writeFile(script, "echo \"hi $1\"\n", { mode: 0o644 });
        const out: string[] = [];
        const args: ExecArgs = {
            runtime: "sh", body: "plurnk", cwd: dir, target: script,
            signal: new AbortController().signal,
            write: (_c, chunk) => { out.push(chunk); },
            setState: () => {}, emit: () => {},
            interact: async () => ({ action: "cancel" }),
        };
        const result = await make("sh").run(args);
        assert.equal(result.status, 200);
        assert.match(out.join(""), /hi plurnk/, "the non-executable script ran with the body as argv");
        assert.equal(((await fs.stat(script)).mode & 0o111), 0, "the exec bit was never set — zero mutation");
    } finally {
        await fs.rm(dir, { recursive: true, force: true });
    }
});

test("{§executor-results} probe: js is always available (not PATH-gated) and reports its version", async () => {
    const r = await make("js").probe();
    assert.equal(r.available, true);
    assert.equal(r.detail, process.version);
});

test("{§executor-subprocess} live: sh runs a shell command", async () => {
    const { result, out } = await run("sh", "echo plurnk");
    assert.equal(result.status, 200);
    assert.equal(out.stdout, "plurnk\n");
});

test("{§executor-policy} effect: every common interpreter is host (subprocess, proposal-gated)", () => {
    assert.equal(make("sh").effect(null), "host");
    assert.equal(make("js").effect(null), "host");
    assert.equal(make("python3").effect(null), "host");
});

test("{§executor-policy} probe: reflects PATH presence per tag", async () => {
    for (const tag of ["sh", "python3"]) {
        const r = await make(tag).probe();
        assert.equal(r.available, present(tag), `${tag} availability should track \`command -v ${tag}\``);
    }
});

// The PLURNK_EXECS_<tag>=0 / _ONLY kill-switch moved to the framework's
// discover() ({§executor-policy}) — a disabled tag is never registered, so probe() no
// longer sees it. Covered in plurnk-execs' policy.test.ts / discover.test.ts.

test("{§executor-policy}: the shell runs as the configured account and sees its name in its environment", async () => {
    const previous = process.env.PLURNK_EXECS_SPAWN_USER;
    process.env.PLURNK_EXECS_SPAWN_USER = os.userInfo().username;
    try {
        const { result, out } = await run("sh", 'printf "%s %s %s" "$(id -u)" "$USER" "$LOGNAME"');
        assert.equal(result.status, 200, JSON.stringify(result));
        assert.equal(out.stdout, `${os.userInfo().uid} ${os.userInfo().username} ${os.userInfo().username}`);
    } finally {
        if (previous === undefined) delete process.env.PLURNK_EXECS_SPAWN_USER;
        else process.env.PLURNK_EXECS_SPAWN_USER = previous;
    }
});

test("{§executor-subprocess} Node permission framework alignment: unflagged js spawns freely; flagged js is confined to allowlist and denies child_process", async (t) => {
    const allowedDir = await fs.mkdtemp(path.join(os.tmpdir(), "execs-perm-allowed-"));
    const deniedDir = await fs.mkdtemp(path.join(os.tmpdir(), "execs-perm-denied-"));
    t.after(async () => {
        await fs.rm(allowedDir, { recursive: true, force: true });
        await fs.rm(deniedDir, { recursive: true, force: true });
    });
    const allowedFile = path.join(allowedDir, "ok.txt");
    const deniedFile = path.join(deniedDir, "secret.txt");
    await fs.writeFile(allowedFile, "inside", "utf8");
    await fs.writeFile(deniedFile, "outside", "utf8");

    // 1. Unflagged default: process.permission is undefined and child_process spawns freely.
    const unflagged = await run("js", `
        const { spawnSync } = require("node:child_process");
        const child = spawnSync(process.execPath, ["-e", "process.stdout.write('child-ok')"], { encoding: "utf8" });
        console.log(JSON.stringify({ permission: typeof process.permission, child: child.stdout }));
    `);
    assert.equal(unflagged.result.status, 200, unflagged.out.stderr);
    assert.deepEqual(JSON.parse(unflagged.out.stdout.trim()), { permission: "undefined", child: "child-ok" });

    // 2. Flagged via NODE_OPTIONS: reads/writes inside allowlist succeed; outside allowlist and child_process fail with ERR_ACCESS_DENIED.
    const allowThreadsFlag = ["--allow-work", "er"].join("");
    for (const extraFlag of ["", ` ${allowThreadsFlag}`]) {
        const env = {
            ...process.env,
            NODE_OPTIONS: `--permission --allow-fs-read=${allowedDir} --allow-fs-write=${allowedDir}${extraFlag}`,
        };
        const flagged = await run("js", `
            const fs = require("node:fs");
            const { spawnSync } = require("node:child_process");
            const inside = fs.readFileSync(${JSON.stringify(allowedFile)}, "utf8");
            fs.writeFileSync(${JSON.stringify(path.join(allowedDir, "written.txt"))}, "wrote", "utf8");
            let outsideCode = null;
            try { fs.readFileSync(${JSON.stringify(deniedFile)}, "utf8"); } catch (e) { outsideCode = e.code; }
            let spawnCode = null;
            try { spawnSync(process.execPath, ["-e", ""]); } catch (e) { spawnCode = e.code; }
            console.log(JSON.stringify({ inside, outsideCode, spawnCode }));
        `, { env });
        assert.equal(flagged.result.status, 200, flagged.out.stderr);
        assert.deepEqual(JSON.parse(flagged.out.stdout.trim()), {
            inside: "inside",
            outsideCode: "ERR_ACCESS_DENIED",
            spawnCode: "ERR_ACCESS_DENIED",
        });
    }
});

test("{§executor-subprocess} {§executor-contract} env is passed to sh, js, and python3 child processes for both inline programs and script targets without mutating source", async (t) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "execs-env-"));
    t.after(async () => {
        await fs.rm(dir, { recursive: true, force: true });
    });

    const shScript = path.join(dir, "run.sh");
    const jsScript = path.join(dir, "run.js");
    const pyScript = path.join(dir, "run.py");
    await fs.writeFile(shScript, '#!/usr/bin/env sh\nprintf "%s:%s" "$DJANGO_SETTINGS_MODULE" "$1"\n', "utf8");
    await fs.writeFile(jsScript, '#!/usr/bin/env node\nprocess.stdout.write(`${process.env.DJANGO_SETTINGS_MODULE}:${process.argv[2] ?? ""}`);\n', "utf8");
    await fs.writeFile(
        pyScript,
        '#!/usr/bin/env python3\nfrom __future__ import annotations\nimport os, sys\nprint(f"{os.environ[\'DJANGO_SETTINGS_MODULE\']}:{sys.argv[1] if len(sys.argv) > 1 else \'\'}", end="")\n',
        "utf8",
    );

    const childEnv = { ...process.env, DJANGO_SETTINGS_MODULE: "tests.settings" };

    const shInline = await run("sh", '#!/usr/bin/env sh\nprintf "%s" "$DJANGO_SETTINGS_MODULE"', { env: childEnv });
    assert.equal(shInline.result.status, 200, shInline.out.stderr);
    assert.equal(shInline.out.stdout, "tests.settings");

    const shTarget = await run("sh", "ok", { target: shScript, env: childEnv });
    assert.equal(shTarget.result.status, 200, shTarget.out.stderr);
    assert.equal(shTarget.out.stdout, "tests.settings:ok");

    const jsInline = await run("js", 'process.stdout.write(process.env.DJANGO_SETTINGS_MODULE ?? "")', { env: childEnv });
    assert.equal(jsInline.result.status, 200, jsInline.out.stderr);
    assert.equal(jsInline.out.stdout, "tests.settings");

    const jsTarget = await run("js", "ok", { target: jsScript, env: childEnv });
    assert.equal(jsTarget.result.status, 200, jsTarget.out.stderr);
    assert.equal(jsTarget.out.stdout, "tests.settings:ok");

    if (present("python3")) {
        const pyInline = await run(
            "python3",
            'from __future__ import annotations\nimport os\nprint(os.environ["DJANGO_SETTINGS_MODULE"], end="")',
            { env: childEnv },
        );
        assert.equal(pyInline.result.status, 200, pyInline.out.stderr);
        assert.equal(pyInline.out.stdout, "tests.settings");

        const pyTarget = await run("python3", "ok", { target: pyScript, env: childEnv });
        assert.equal(pyTarget.result.status, 200, pyTarget.out.stderr);
        assert.equal(pyTarget.out.stdout, "tests.settings:ok");
    }
});

test("{§executor-policy} {§execs-common-subprocess} Common.probe() probes js inside PLURNK_EXECS_LAUNCHER instead of trusting host process.version", async (t) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "common-launcher-"));
    const prev = process.env.PLURNK_EXECS_LAUNCHER;
    t.after(async () => {
        if (prev === undefined) delete process.env.PLURNK_EXECS_LAUNCHER;
        else process.env.PLURNK_EXECS_LAUNCHER = prev;
        await fs.rm(dir, { recursive: true, force: true });
    });

    process.env.PLURNK_EXECS_LAUNCHER = path.join(dir, "missing-sandbox-launcher");
    const brokenProbe = await make("js").probe();
    assert.equal(brokenProbe.available, false);

    const passthrough = path.join(dir, "passthrough.mjs");
    await fs.writeFile(
        passthrough,
        `import { spawnSync } from "node:child_process"; const r = spawnSync(process.argv[2], process.argv.slice(3), { stdio: "inherit" }); process.exit(r.status ?? 1);\n`,
        "utf8",
    );
    process.env.PLURNK_EXECS_LAUNCHER = `"${process.execPath}" "${passthrough}"`;
    const okProbe = await make("js").probe();
    assert.equal(okProbe.available, true);
});
