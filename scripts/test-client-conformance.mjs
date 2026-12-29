// {§acp-first-party-client-conformance} — pack the platform and terminal
// client into an empty consumer, then exercise the installed one-shot CLI,
// and interactive Term against one daemon release. The shared
// conformance corpus owns protocol semantics; this gate owns composed product
// paths and host-native behavior.
import { spawn, execFile } from "node:child_process";
import { once } from "node:events";
import { request } from "node:http";
import { cp, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import { projectTarball } from "./lib/package-projection.mjs";
import { packRecords } from "./lib/npm-json.mjs";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import SqlRite from "@possumtech/sqlrite";
import { isProviderCredentialName } from "@plurnk/plurnk-models";
import { startClientJourneyModel } from "./fixtures/client-journey-model.mjs";
import Launch from "@plurnk/plurnk-service/launch";
import { resolveClientCheckout } from "./lib/project-topology.mjs";
import { usage } from "./lib/usage.mjs";

usage(import.meta, `
usage: npm run test:client-conformance
Packs the platform and the terminal client into an empty consumer and exercises the installed one-shot CLI and interactive Term against one daemon ({§acp-first-party-client-conformance}).
Reads: PLURNK_CLIENT_CHECKOUT (default ../plurnk) and this checkout's built packages, packed as they stand: run npm run build first (the drill builds once, before its phases).
Writes: a sandbox under the test artifact home; exit 1 on a failed journey.
`);

const run = promisify(execFile);
const root = resolve(import.meta.dirname, "..");
const terminalRoot = resolveClientCheckout(process.env, process.cwd(), resolve(root, "../plurnk"));
const terminalRequire = createRequire(join(terminalRoot, "package.json"));
let spawnPty;
try {
    ({ spawn: spawnPty } = terminalRequire("node-pty"));
} catch (cause) {
    throw new Error(
        `client conformance needs an installed terminal client checkout: ${terminalRoot}. Run npm ci there, or set PLURNK_CLIENT_CHECKOUT to another installed checkout.`,
        { cause },
    );
}
process.stdout.write(`client conformance: ${terminalRoot}\n`);
// A failed run preserves its tree for the diagnosis that follows (see the finally block); the
// next run reaps every preserved tree older than an hour, long past any live run's start, so
// evidence never outlives its usefulness: fifteen preserved failures (~0.5 GB each) filled a
// 16 GB tmpfs on 2026-09-08 and broke the drill with ENOSPC.
const STALE_EVIDENCE_MS = 60 * 60 * 1000;
for (const entry of await readdir(tmpdir())) {
    if (!entry.startsWith("plurnk-cross-client-")) continue;
    const preserved = join(tmpdir(), entry);
    if (Date.now() - (await stat(preserved)).mtimeMs < STALE_EVIDENCE_MS) continue;
    await rm(preserved, { recursive: true, force: true });
    process.stderr.write(`cross-client conformance reaped stale evidence at ${preserved}\n`);
}
const temp = await mkdtemp(join(tmpdir(), "plurnk-cross-client-"));
const install = join(temp, "consumer");
const terminalStage = join(temp, "terminal");
const home = join(temp, "home");
const project = join(temp, "project");

// {§credential-authority} — by default (`PLURNK_AUTH_ISSUER=""`), the loopback daemon admits
// local CLI and Term connections directly without minted secret files or passwords.
const workspace = "cross-client-conformance";

const freePort = () => new Promise((accept, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
        const address = server.address();
        server.close(() => accept(address.port));
    });
});

const runClientOutcome = (file, args, options) => new Promise((accept, reject) => {
    const child = spawn(file, args, {
        cwd: options.cwd,
        env: options.env,
        stdio: [options.input !== undefined ? "pipe" : "ignore", "pipe", "pipe"],
    });
    if (options.input !== undefined) {
        child.stdin.end(options.input);
    }
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    const timer = setTimeout(() => {
        child.kill("SIGTERM");
        reject(new Error(`client timed out after ${options.timeout}ms: ${args.join(" ")}\nstdout:\n${stdout}\nstderr:\n${stderr}`));
    }, options.timeout);
    child.once("error", reject);
    child.once("exit", (code, signal) => {
        clearTimeout(timer);
        accept({ code, signal, stdout, stderr });
    });
});

const runClient = async (file, args, options) => {
    const { code, signal, stdout, stderr } = await runClientOutcome(file, args, options);
    if (code === 0) return { stdout, stderr };
    throw new Error(`client exited ${code ?? signal}\nstdout:\n${stdout}\nstderr:\n${stderr}`);
};

const pack = async (cwd, args = []) => {
    const packed = packRecords((await run("npm", [
        "pack", ...args, "--ignore-scripts", "--json", "--pack-destination", temp,
    ], { cwd, maxBuffer: 128 * 1024 * 1024 })).stdout);
    return packed.map(({ filename }) => join(temp, filename));
};

// A sentence the terminal may have wrapped anywhere between its words.
const wrapped = (sentence) => new RegExp(sentence.split(" ").map((word) => word.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")).join("[\\s\\S]*?"), "u");

const assertIncludes = (actual, expected, context) => {
    if (!actual.includes(expected)) {
        throw new Error(`${context} omitted ${JSON.stringify(expected)}\n${actual}`);
    }
};

const spawnInstalledTerm = (clientBin, args, env) => {
    const term = spawnPty(clientBin, args, {
        name: "xterm-256color",
        cols: 120,
        rows: 30,
        cwd: install,
        env: Object.fromEntries(Object.entries(env).filter(([, value]) => value !== undefined)),
    });
    let output = "";
    const waiters = [];
    term.onData((chunk) => {
        output += chunk;
        for (let index = waiters.length - 1; index >= 0; index -= 1) {
            if (!waiters[index].pattern.test(output)) continue;
            clearTimeout(waiters[index].timer);
            waiters[index].accept(output);
            waiters.splice(index, 1);
        }
    });
    const exited = new Promise((accept) => term.onExit(accept));
    return {
        write: (value) => term.write(value),
        output: () => output,
        waitFor: (pattern, timeout = 30_000) => new Promise((accept, reject) => {
            if (pattern.test(output)) {
                accept(output);
                return;
            }
            const timer = setTimeout(() => reject(new Error(
                `Term wait for ${pattern} timed out\n${output.slice(-2_000)}`,
            )), timeout);
            waiters.push({ pattern, accept, timer });
        }),
        exit: async () => {
            term.write("/quit\r");
            const result = await Promise.race([
                exited,
                new Promise((_, reject) => setTimeout(() => reject(new Error(
                    `installed Term did not exit\n${output.slice(-2_000)}`,
                )), 10_000)),
            ]);
            if (result.exitCode !== 0) {
                throw new Error(`installed Term exited ${result.exitCode}\n${output}`);
            }
        },
        waitExit: (timeout = 10_000) => Promise.race([
            exited,
            new Promise((_, reject) => setTimeout(() => reject(new Error(
                `installed Term did not exit within ${timeout}ms\n${output.slice(-2_000)}`,
            )), timeout)),
        ]),
        kill: () => {
            try { term.kill(); } catch { /* already exited */ }
        },
    };
};

const drift = (kind, manifestKeys, liveKeys) => {
    const missing = liveKeys.filter((key) => !manifestKeys.includes(key));
    const extra = manifestKeys.filter((key) => !liveKeys.includes(key));
    if (missing.length === 0 && extra.length === 0) return null;
    const unclassified = missing.length === 0 ? "" : `unclassified live ${kind} ${missing.join(", ")}`;
    const separator = missing.length > 0 && extra.length > 0 ? "; " : "";
    const stale = extra.length === 0 ? "" : `stale manifest ${kind} ${extra.join(", ")}`;
    return `${kind}: ${unclassified}${separator}${stale}`;
};

const port = await freePort();
const daemonBin = join(install, "node_modules", ".bin", "plurnk-service");
const clientBin = join(install, "node_modules", ".bin", "plurnk");
const db = join(temp, "plurnk.db");
let daemon;
let fixture;
let termSession;
let passed = false;
let daemonOutput = { stdout: "", stderr: "" };
const closeFailure = Promise.withResolvers();
const closeFailureMessage = "installed-journey durable close unavailable";

try {
    await Promise.all([
        mkdir(install, { recursive: true }),
        mkdir(terminalStage, { recursive: true }),
        mkdir(home, { recursive: true }),
        mkdir(project, { recursive: true }),
    ]);
    await run("npm", ["init", "-y"], { cwd: install });
    const serviceSpecs = await pack(root, ["--workspaces"]);
    // The consumer installs the projected tarballs (#797), the same bytes a release publishes.
    for (const archive of serviceSpecs) await projectTarball(archive);
    const contractsSpec = serviceSpecs.find((spec) => spec.includes("plurnk-plurnk-contracts-"));
    const clientKitSpec = serviceSpecs.find((spec) => spec.includes("plurnk-plurnk-client-kit-"));
    const parserSpec = serviceSpecs.find((spec) => spec.includes("plurnk-plurnk-parser-"));
    const acpSpec = serviceSpecs.find((spec) => spec.includes("plurnk-plurnk-acp-"));
    if (contractsSpec === undefined || clientKitSpec === undefined || parserSpec === undefined || acpSpec === undefined) {
        throw new Error("packed platform omitted @plurnk/plurnk-contracts, @plurnk/plurnk-client-kit, @plurnk/plurnk-parser, or @plurnk/plurnk-acp");
    }

    await cp(terminalRoot, terminalStage, {
        recursive: true,
        filter: (source) => {
            const [top] = relative(terminalRoot, source).split(sep);
            return !["node_modules", "dist"].includes(top);
        },
    });
    const terminalPkgPath = join(terminalStage, "package.json");
    const originalTerminalPkgRaw = await readFile(terminalPkgPath, "utf8");
    const stagedTerminalPkg = JSON.parse(originalTerminalPkgRaw);
    const localSpecMap = new Map([
        ["@plurnk/plurnk-contracts", `file:${contractsSpec}`],
        ["@plurnk/plurnk-client-kit", `file:${clientKitSpec}`],
        ["@plurnk/plurnk-acp", `file:${acpSpec}`],
    ]);
    delete stagedTerminalPkg.optionalDependencies;
    if (stagedTerminalPkg.dependencies) {
        for (const [pkgName, localUrl] of localSpecMap) {
            if (Object.hasOwn(stagedTerminalPkg.dependencies, pkgName)) {
                stagedTerminalPkg.dependencies[pkgName] = localUrl;
            }
        }
    }
    await writeFile(terminalPkgPath, `${JSON.stringify(stagedTerminalPkg, null, 4)}\n`);
    await run("npm", [
        "install", "--ignore-scripts", "--no-audit", "--no-fund",
        "--package-lock=false", "--no-save", contractsSpec, clientKitSpec, parserSpec, acpSpec,
    ], { cwd: terminalStage, maxBuffer: 64 * 1024 * 1024 });
    await writeFile(terminalPkgPath, originalTerminalPkgRaw);
    await run("npm", ["run", "build"], { cwd: terminalStage, maxBuffer: 64 * 1024 * 1024 });
    const [clientSpec] = await pack(terminalStage);
    await run("npm", ["install", "--ignore-scripts", "--no-audit", "--no-fund", clientSpec, ...serviceSpecs], {
        cwd: install,
        maxBuffer: 128 * 1024 * 1024,
    });
    fixture = await startClientJourneyModel();
    const cleanEnv = Object.fromEntries(
        Object.entries(process.env).filter(
            ([key]) => !key.startsWith("PLURNK_") && !isProviderCredentialName(key),
        ),
    );
    const daemonEnv = {
        ...cleanEnv,
        HOME: home,
        XDG_CONFIG_HOME: join(home, ".config"),
        XDG_DATA_HOME: join(home, ".local", "share"),
        XDG_STATE_HOME: join(home, ".local", "state"),
        XDG_CACHE_HOME: join(home, ".cache"),
        PLURNK_PORT: String(port),
        PLURNK_SERVICE_DB_PATH: db,
        PLURNK_SERVICE_MAX_TURNS: "8",
        PLURNK_MCP_sourcecheck: JSON.stringify({ type: "stdio", command: "node" }),
        PLURNK_MCP_sourcecheck_ENABLED: "0",
        ...fixture.env,
    };
    // {§startup-admission} — the installed executable through the service's own launcher; the port is
    // the one the fixture chose, so the readiness line must name it.
    const boot = async (overrides = {}) => {
        daemonOutput = { stdout: "", stderr: "" };
        const launched = await Launch.start({
            command: [daemonBin, "start"], cwd: install, env: { ...daemonEnv, ...overrides },
            readyTimeoutMs: 30_000, stopGraceMs: 5_000,
            onOutput: (stream, chunk) => {
                daemonOutput[stream] += chunk;
                if (daemonOutput.stderr.includes(closeFailureMessage)) closeFailure.resolve();
            },
        }).catch((error) => {
            daemonOutput = { stdout: error.stdout ?? "", stderr: error.stderr ?? "" };
            throw new Error(`installed service ${error.kind}: ${error.message}`, { cause: error });
        });
        if (launched.port !== port) throw new Error(`installed service published port ${launched.port}, expected ${port}`);
        return launched;
    };
    daemon = await boot();

    const clientEnv = {
        ...cleanEnv,
        HOME: home,
        XDG_CONFIG_HOME: join(home, ".config"),
        PLURNK_HOST: "127.0.0.1",
        PLURNK_PORT: String(port),
        PLURNK_ACP_URL: "",
        NO_COLOR: "1",
    };

    const cli = await runClient(clientBin, [
        "--json",
        "--workspace", "installed-cli",
        "--session", "Cli_Session",
        "--project-root", "",
        "--model", "journey",
        "--env", "CONFORMANCE_VAR=admitted_from_cli",
        "--max-turns", "2",
        "--timeout-ms", "20000",
        "Exercise the installed one-shot interface.",
    ], { cwd: install, env: clientEnv, timeout: 30_000 });
    if (cli.stderr.length > 0) throw new Error(`JSON CLI wrote stderr\n${cli.stderr}`);
    const cliRecord = JSON.parse(cli.stdout);
    const modelOps = cliRecord.turns
        ?.flatMap(({ ops }) => ops)
        .filter(({ origin }) => origin === "model")
        .map(({ op }) => op);
    if (cliRecord.response !== "The installed one-shot journey is complete."
        || cliRecord.finalStatus !== 200
        || cliRecord.workspace?.name !== "installed-cli"
        || cliRecord.turnCount !== 2
        || JSON.stringify(modelOps) !== JSON.stringify(["done"])) {
        throw new Error(`installed CLI returned the wrong semantic record\n${cli.stdout}`);
    }
    const envInspected = await runClient(process.execPath, [
        clientBin, "--workspace", "installed-cli", "--session", "Cli_Session", "env", "list",
    ], { cwd: install, env: clientEnv, timeout: 30_000 });
    if (!/CONFORMANCE_VAR\s+active\s+admitted_from_cli/u.test(envInspected.stdout)) {
        throw new Error(`installed CLI did not persist --env on session admission: ${envInspected.stdout}`);
    }

    // `plurnk render`: piped stdout with default `--color=auto` (and no NO_COLOR override) emits plain text,
    // while `--color=always` emits 16-color ANSI SGR styling (#1826).
    const renderEnv = { ...clientEnv };
    delete renderEnv.NO_COLOR;
    const renderSample = "# Heading\n\n```ts\nconst answer = 42;\n```\n";
    const plainRender = await runClient(clientBin, ["render", "--width", "60"], {
        cwd: install, env: renderEnv, input: renderSample, timeout: 15_000,
    });
    if (plainRender.stdout.includes("\x1b[") || !plainRender.stdout.includes("Heading")) {
        throw new Error(`piped plurnk render emitted unexpected ANSI styling or omitted text:\n${plainRender.stdout}`);
    }
    const colorRender = await runClient(clientBin, ["render", "--width", "60", "--color", "always"], {
        cwd: install, env: renderEnv, input: renderSample, timeout: 15_000,
    });
    if (!colorRender.stdout.includes("\x1b[") || colorRender.stdout.includes("\x1b[38;5;")) {
        throw new Error(`plurnk render --color=always did not emit 16-color ANSI SGR sequences:\n${colorRender.stdout}`);
    }

    // `plurnk share --format atif`: exports Harbor ATIF-v1.7 `trajectory.json` into a non-empty logs folder (#1830).
    const atifLogsDir = join(temp, "harbor-agent-logs");
    await mkdir(atifLogsDir, { recursive: true });
    await writeFile(join(atifLogsDir, "stdout.txt"), "existing benchmark stdout\n", "utf8");
    const sharedAtif = await runClient(clientBin, [
        "share", atifLogsDir, "--format", "atif", "--workspace", "installed-cli", "--session", "Cli_Session",
    ], { cwd: install, env: clientEnv, timeout: 30_000 });
    const expectedTrajectoryPath = join(atifLogsDir, "trajectory.json");
    if (sharedAtif.stdout.trim() !== expectedTrajectoryPath) {
        throw new Error(`plurnk share --format atif printed wrong path: ${sharedAtif.stdout}`);
    }
    const exportedAtif = JSON.parse(await readFile(expectedTrajectoryPath, "utf8"));
    if (exportedAtif.schema_version !== "ATIF-v1.7" || exportedAtif.extra?.partial !== false) {
        throw new Error(`plurnk share --format atif exported invalid ATIF trajectory:\n${JSON.stringify(exportedAtif)}`);
    }

    // Pre-admission startup refusals (--model, --effort, --env) must exit 1 cleanly without hanging in CLI or PTY Term.
    const badModelCli = await runClientOutcome(clientBin, [
        "--workspace", "installed-cli", "--session", "granite", "--project-root", "", "--model", "granite", "Hello",
    ], { cwd: install, env: clientEnv, timeout: 10_000 });
    if (badModelCli.code !== 1 || !badModelCli.stderr.includes("Provider alias 'granite' is not declared.")) {
        throw new Error(`bad --model in CLI did not exit 1 cleanly: code=${badModelCli.code} stderr=${badModelCli.stderr}`);
    }
    const badEffortCli = await runClientOutcome(clientBin, [
        "--workspace", "installed-cli", "--session", "granite", "--project-root", "", "--model", "journey", "--effort", "bogus", "Hello",
    ], { cwd: install, env: clientEnv, timeout: 10_000 });
    if (badEffortCli.code !== 1 || !/effort|thought_level|bogus/iu.test(badEffortCli.stderr)) {
        throw new Error(`bad --effort in CLI did not exit 1 cleanly: code=${badEffortCli.code} stderr=${badEffortCli.stderr}`);
    }
    const badEnvCli = await runClientOutcome(clientBin, [
        "--workspace", "installed-cli", "--session", "granite", "--project-root", "", "--env", "PLURNK_MODEL=illegal", "Hello",
    ], { cwd: install, env: clientEnv, timeout: 10_000 });
    if (badEnvCli.code !== 1 || !/PLURNK_MODEL|reserved/iu.test(badEnvCli.stderr)) {
        throw new Error(`reserved --env in CLI did not exit 1 cleanly: code=${badEnvCli.code} stderr=${badEnvCli.stderr}`);
    }
    termSession = spawnInstalledTerm(clientBin, [
        "--workspace", "installed-term", "--session", "granite", "--project-root", "", "--model", "granite",
    ], clientEnv);
    const badTermResult = await termSession.waitExit(10_000);
    const badTermOutput = termSession.output();
    termSession = undefined;
    if (badTermResult.exitCode !== 1
        || !badTermOutput.includes("Provider alias 'granite' is not declared.")
        || badTermOutput.includes("\x1b[?2004h")) {
        throw new Error(`bad --model in PTY Term did not exit 1 cleanly without raw-mode queries: exit=${badTermResult.exitCode}\n${badTermOutput}`);
    }
    process.stdout.write("installed one-shot CLI journey GREEN: workspace + Turn 0 + delivered response + observed completion + startup refusal gates\n");
    // {§file-snapshot-revision} {§file-snapshot-revision}: real packed code, SQLite and disk, with client acceptance.
    const files = await runClient(clientBin, [
        "--json", "--yolo", "--workspace", "installed-files", "--session", "File_Session",
        "--project-root", project, "--model", "journey", "--max-turns", "4", "--timeout-ms", "20000",
        "Exercise installed file publication and persistence.",
    ], { cwd: project, env: clientEnv, timeout: 30_000 });
    const fileRecord = JSON.parse(files.stdout);
    const fileOps = fileRecord.turns?.flatMap(({ ops }) => ops).filter(({ origin }) => origin === "model").map(({ op }) => op);
    if (fileRecord.finalStatus !== 200 || fileRecord.response !== "The installed file journey is complete."
        || JSON.stringify(fileOps) !== JSON.stringify(["note", "edit", "note", "edit", "done"])
        || await readFile(join(project, "integrity.txt"), "utf8") !== "after") {
        throw new Error(`installed file publication failed\n${files.stdout}\n${files.stderr}`);
    }
    const inspected = await runClient(process.execPath, [clientBin, "--workspace", "installed-cli", "mcp"], {
        cwd: install, env: clientEnv, timeout: 30_000,
    });
    if (!/sourcecheck\s+disabled\s+stdio\s+node\s+source=PLURNK_MCP_sourcecheck/u.test(inspected.stdout)) {
        throw new Error(`installed CLI did not render the winning configuration input: ${inspected.stdout}`);
    }

    termSession = spawnInstalledTerm(clientBin, [
        "--workspace", "installed-term",
        "--session", "Term_Session",
        "--project-root", "",
        "--model", "journey",
        "--max-turns", "2",
    ], clientEnv);
    await termSession.waitFor(/workspace: installed-term/);
    termSession.write("/mcp\r");
    await termSession.waitFor(/sourcecheck\s+disabled\s+stdio\s+node/);
    await termSession.waitFor(/source=PLURNK_MCP_sourcecheck/);
    termSession.write("/skills\r");
    await termSession.waitFor(/plurnk\s+dormant/);
    termSession.write("Exercise the installed interactive terminal.\r");
    await termSession.waitFor(/The installed interactive journey is complete\./);
    // The status row settles on the session's summary line: elapsed time, the concluded
    // accounting and the gauge's model. With an empty tree ({§acp-status-descendants}),
    // the client omits the ant and the gate light. The lifecycle glyph stands alone, and the place (workspace,
    // loop, turn, session) is the prompt prefix's, asserted separately below.
    // The client renders a chosen effort as `alias[low]` and a seeded default as `alias(low)` (plurnk SPEC, identity effort).
    await termSession.waitFor(/⏹️  · journey(?:[[(]adaptive[\])])? · \d+ms · ↓800 ↑160/);   // two spaces after the glyph; the model leads
    // The prompt prefix names the canonical place: [/~/<workspace>#<session>(<loop>/<turn>)].
    await termSession.waitFor(/\[\/~\/installed-term[\s\S]{0,80}?#Term_Session(?:\(\d+\/\d+\))?\]/);
    const termOutput = termSession.output();
    if (termOutput.includes("🐜")) throw new Error(`installed Term displayed a child indicator with no live children\n${termOutput}`);
    if (termOutput.includes("🚦")) throw new Error(`installed Term displayed a gate indicator with no waiting descendants\n${termOutput}`);
    if (termOutput.includes("problem:")) throw new Error(`installed Term displayed an unexpected Problem\n${termOutput}`);
    assertIncludes(termOutput, "I will complete the request through the interactive terminal.", "installed Term reasoning");
    assertIncludes(termOutput, "Confirm the packed interactive terminal path.", "installed Term NOTE aside");
    assertIncludes(termOutput, "The installed interactive journey is complete.", "installed Term completion reply");
    termSession.write("/skills\r");
    await termSession.waitFor(/plurnk\s+active/);
    termSession.write("/model granite\r");
    await termSession.waitFor(wrapped("Provider alias 'granite' is not declared."));
    termSession.write("/model journey\r");
    await termSession.waitFor(/model \(Model\):/);
    await termSession.exit();
    termSession = undefined;
    process.stdout.write("installed interactive Term journey GREEN: Functionality + message/indexed READ + references + reasoning + NOTE + DONE + status\n");

    termSession = spawnInstalledTerm(clientBin, [
        "--workspace", "installed-rejected",
        "--session", "rejected-session",
        "--project-root", "",
        "--model", "journey",
    ], clientEnv);
    await termSession.waitFor(/workspace: installed-rejected/);
    termSession.write("Exercise the rejected provider request.\r");
    // The Problem rides the alert's title line; at this width the terminal wraps it at a
    // word boundary that moves with the title, and the renderer may repaint between the rows.
    await termSession.waitFor(wrapped("The requested model is unavailable; select an available model."));
    // The glyph is the lifecycle; the status line carries no turn count.
    await termSession.waitFor(/❌  · journey(?:[[(]adaptive[\])])? · \d/);
    termSession.write("/sessions\r");
    // The bound session's row carries its lifecycle mark.
    await termSession.waitFor(/● rejected-session ❌[\s\S]*❌  · journey(?:[[(]adaptive[\])])? · \d/);
    if (termSession.output().includes("Strike threshold") || termSession.output().includes("⏹️")) {
        throw new Error(`installed Term lost the provider failure\n${termSession.output()}`);
    }
    await termSession.exit();
    termSession = undefined;
    if (fixture.requests.filter(({ journey }) => journey === "rejected").length !== 1) {
        throw new Error("a rejected provider request consumed more than one inference attempt");
    }
    process.stdout.write("installed rejected-request journey GREEN: one attempt + exact cause + failed status after inspection\n");

    const { AcpClient } = await import(pathToFileURL(join(
        install, "node_modules", "@plurnk", "plurnk", "dist", "acp-client.js",
    )).href);
    const { default: Credential } = await import(pathToFileURL(join(
        install, "node_modules", "@plurnk", "plurnk", "dist", "credential.js",
    )).href);
    const acpUrl = `http://127.0.0.1:${port}/acp`;
    const clientFor = (context = {}) => ({
        rpc: async (kind, params = {}) => {
            const client = new AcpClient({ url: acpUrl, credential: new Credential(clientEnv) });
            try {
                return await client.action(kind, params, context);
            } finally {
                client.close();
            }
        },
    });

    // {§subscriptions}: a real failed SQLite commit, with no production fault-injection seam.
    const faultDb = await SqlRite.open({ path: db, dir: join(root, "plurnk-core/test/conformance") });
    try {
        await faultDb.test_fail_stream_close();
        termSession = spawnInstalledTerm(clientBin, [
            "--workspace", "installed-recovery", "--session", "Recovery_Session",
            "--project-root", "", "--model", "journey", "--max-turns", "4", "--yolo",
        ], clientEnv);
        await termSession.waitFor(/workspace: installed-recovery/);
        termSession.write("Exercise the failed stream finalization.\r");
        const failureDeadline = setTimeout(() => closeFailure.reject(new Error("stream close did not reach the injected SQLite failure")), 10_000);
        try { await closeFailure.promise; } finally { clearTimeout(failureDeadline); }
        await termSession.waitFor(/updates in /);
        const state = await faultDb.test_stream_recovery_state.get({});
        if (state?.closed_at !== null || state.close_status !== null || state.loop_status !== 202) {
            throw new Error(`failed close lost its live obligation or parked loop: ${JSON.stringify(state)}`);
        }
        const recoveryWorkspace = await clientFor().rpc("workspace.attach", { name: "installed-recovery" });
        const retained = await clientFor({ workspaceId: recoveryWorkspace.workspaceId, session: "Recovery_Session" })
            .rpc("entry.read", { target: `exec://${state.pathname}` });
        if (retained.status !== 200
            || !Object.values(retained.entry?.channels ?? {}).some(({ content }) => String(content).includes("retained-stream-output"))) {
            throw new Error(`the failed close lost the stream's retained output: ${JSON.stringify(retained)}`);
        }
        if (fixture.requests.filter(({ journey }) => journey === "recovery").length !== 1) {
            throw new Error("reading the retained output ran inference");
        }
        termSession.write("Please keep observing the unresolved stream.\r");
        await termSession.waitFor(/Follow-up accepted while parked\./);
        termSession.write("/sessions\r");
        await termSession.waitFor(/● Recovery_Session\b/);
        await faultDb.test_restore_stream_close();
        termSession.write("/stop\r");
        await termSession.waitFor(/cancelled|final 499/);
        // {§subscriptions} Cancellation retries the failed close; the loop's terminal does not wait for it.
        let settled = await faultDb.test_stream_recovery_state.get({});
        for (const deadline = Date.now() + 10_000; settled?.closed_at === null && Date.now() < deadline;) {
            await delay(50);
            settled = await faultDb.test_stream_recovery_state.get({});
        }
        if (settled?.close_status !== 200 || JSON.parse(settled.close_result).status !== 200) {
            throw new Error(`cancellation did not retain the finished producer's real outcome: ${JSON.stringify(settled)}`);
        }
        if (settled.loop_status !== 499) throw new Error(`client cancellation did not terminate the parked loop: ${JSON.stringify(settled)}`);
        await termSession.exit();
        termSession = undefined;
    } finally {
        await faultDb.test_restore_stream_close();
        await faultDb.close();
    }
    process.stdout.write("installed failed-finalization journey GREEN: honest park + retained output + new input + cancellation + retained outcome\n");

    const sharedWorkspace = await clientFor().rpc("workspace.create", { name: workspace });
    const binding = { workspaceId: sharedWorkspace.workspaceId, session: "session1" };
    const terminal = clientFor(binding);

    const discovery = await terminal.rpc("discover");
    const manifest = JSON.parse(await readFile(join(terminalRoot, "conformance/acp-client.json"), "utf8"));
    const problems = [
        drift("actions", Object.keys(manifest.actions).toSorted(), Object.keys(discovery.actions).toSorted()),
    ].filter((problem) => problem !== null);
    if (problems.length > 0) {
        throw new Error(`plurnk conformance manifest drifted from live discovery — ${problems.join(" · ")}`);
    }
    process.stdout.write(`plurnk conformance manifest matches live discovery (${Object.keys(discovery.actions).length} actions)\n`);

    for (const family of ["mcp", "skills"]) {
        const listed = await terminal.rpc(`workspace.${family}.list`);
        if (!Array.isArray(listed.definitions)) {
            throw new Error(`workspace.${family}.list returned no Functionality definitions`);
        }
        if (family === "mcp") {
            const server = listed.definitions.find(({ alias }) => alias === "sourcecheck");
            if (server?.origin !== "host" || server.state !== "disabled"
                || server.provenance?.kind !== "environment" || server.provenance.source !== "PLURNK_MCP_sourcecheck") {
                throw new Error(`the configured server lost its source, ownership, or disabled state: ${JSON.stringify(server)}`);
            }
        }
        if (family === "skills") {
            const skill = listed.definitions.find(({ alias }) => alias === "plurnk");
            if (skill?.origin !== "host" || skill.definition === undefined || "scope" in skill.definition) {
                throw new Error(`the provided skill lost its host origin or acquired an installation scope: ${JSON.stringify(skill)}`);
            }
        }
    }

    const observer = clientFor({ workspaceId: sharedWorkspace.workspaceId, session: "independent-observer" });
    await observer.rpc("workspace.members.add", { files: ["cross/**"] });
    // Both connections observe the same workspace definition independently of their Session.
    const membersOf = (listed) => (listed.definitions ?? [])
        .filter((definition) => definition.alias === "cross/**")
        .map(({ alias, origin, state }) => ({ alias, origin, state }));
    const expectedMembers = [{ alias: "cross/**", origin: "workspace", state: "active" }];
    const members = await terminal.rpc("workspace.members.list");
    if (JSON.stringify(membersOf(members)) !== JSON.stringify(expectedMembers)) {
        throw new Error(`terminal did not observe the other connection's durable mutation: ${JSON.stringify(members)}`);
    }

    await daemon.stop();
    daemon = await boot();
    // The read takes the perspective of the session the CLI journey created ({§acp-action-binding}).
    const persistedFiles = clientFor({ workspaceId: fileRecord.workspace.id, session: "File_Session" });
    const persistedFile = await persistedFiles.rpc("entry.read", { target: pathToFileURL(join(project, "integrity.txt")).href });
    if (persistedFile.status !== 200 || persistedFile.entry?.channels.body?.content !== "after"
        || await readFile(join(project, "integrity.txt"), "utf8") !== "after") {
        throw new Error(`installed file projection did not survive reconstruction: ${JSON.stringify(persistedFile)}`);
    }
    process.stdout.write("installed file journey GREEN: create, replace, accept, reopen and READ agree with disk\n");
    const afterRestart = clientFor(binding);
    const persistedMembers = await afterRestart.rpc("workspace.members.list");
    if (JSON.stringify(membersOf(persistedMembers)) !== JSON.stringify(expectedMembers.map((definition) => ({ ...definition, state: "dormant" })))) {
        throw new Error("cross-client durable state did not survive daemon reconstruction");
    }
    await afterRestart.rpc("workspace.members.enable", { file: "cross/**" });
    const activatedMembers = await afterRestart.rpc("workspace.members.list");
    if (JSON.stringify(membersOf(activatedMembers)) !== JSON.stringify(expectedMembers)) {
        throw new Error(`persisted membership did not activate on explicit demand: ${JSON.stringify(activatedMembers)}`);
    }

    // Clean-box zero-config API-key-only onboarding journey (#1360):
    // Boot with no PLURNK_MODEL, no PLURNK_MODEL_<alias>, and no --model CLI flag — only DEEPSEEK_API_KEY
    // and DEEPSEEK_BASE_URL in the daemon environment — and exercise /model, /models, /model <provider>/<model>, and a turn.
    await daemon.stop();
    daemon = await boot({
        PLURNK_MODEL: "",
        PLURNK_MODEL_journey: "",
        DEEPSEEK_API_KEY: "test-deepseek-key",
        DEEPSEEK_BASE_URL: fixture.baseUrl,
    });
    termSession = spawnInstalledTerm(clientBin, [
        "--workspace", "installed-zeroconfig",
        "--session", "Zero_Session",
        "--project-root", "",
        "--max-turns", "2",
    ], clientEnv);
    await termSession.waitFor(wrapped("No model selected. /models lists ready models and /model <selector> chooses one."));
    await termSession.waitFor(/idle · none · ↓0 ↑0/);
    if (termSession.output().includes("Supply a provider's API key")) {
        throw new Error(`zero-config Term claimed no provider API key was present when DEEPSEEK_API_KEY was set\n${termSession.output()}`);
    }
    termSession.write("/model\r");
    await termSession.waitFor(/model \(Model\): none/);
    termSession.write("/models\r");
    await termSession.waitFor(/selector\s+name\s+context\s+efforts[\s\S]*readiness[\s\S]*deepseek\/deepseek-v4-flash/);
    termSession.write("/model deepseek/deepseek-v4-flash\r");
    await termSession.waitFor(/model \(Model\): deepseek\/deepseek-v4-flash/);
    termSession.write("Exercise the zero-config API-key-only onboarding journey.\r");
    await termSession.waitFor(/The zero-config onboarding journey is complete\./);
    await termSession.exit();
    termSession = undefined;
    fixture.assertComplete();
    process.stdout.write("installed zero-config API-key-only Term onboarding journey GREEN: ready catalog detection + /model + /models table + direct catalog selection + turn\n");
    process.stdout.write("client composition GREEN: one packed platform, CLI and Term, success and failure journeys, shared durable state\n");
    // {§module-shutdown-order}: an admitted but incomplete body remains outside the module's run set.
    await daemon.stop();
    daemon = await boot({ PLURNK_SERVICE_STOP_TIMEOUT_MS: "250" });
    const unfinished = request({
        host: "127.0.0.1", port, method: "POST", path: "/acp",
        headers: { "Content-Type": "application/json", "Content-Length": "100", Expect: "100-continue" },
    });
    const disconnected = new Promise((accept) => unfinished.on("error", accept));
    try {
        unfinished.flushHeaders();
        await once(unfinished, "continue");
        unfinished.write("{");
        const ended = await daemon.stop();
        if (ended.code !== 1 || ended.signal !== null) throw new Error(`installed service required a supervisor kill: ${JSON.stringify(ended)}`);
        if (!daemonOutput.stderr.includes("stop deadline exceeded waiting for HTTP listener close")) {
            throw new Error("installed service did not name the unfinished cleanup phase");
        }
        if ((await disconnected).code !== "ECONNRESET") throw new Error("the unfinished request did not observe the service exit");
    } finally { unfinished.destroy(); }
    process.stdout.write("installed shutdown journey GREEN: incomplete HTTP request reports its phase and exits within the shared budget\n");
    passed = true;
} catch (cause) {
    throw new Error(
        `${cause instanceof Error ? cause.message : String(cause)}\nfixture errors:\n${(fixture?.errors ?? []).join("\n")}\nservice stdout:\n${daemonOutput.stdout}\nservice stderr:\n${daemonOutput.stderr}`,
        { cause },
    );
} finally {
    termSession?.kill();
    await daemon?.stop();
    if (fixture !== undefined) await fixture.close();
    if (passed) await rm(temp, { recursive: true, force: true });
    else process.stderr.write(`cross-client conformance evidence preserved at ${temp}\n`);
}
