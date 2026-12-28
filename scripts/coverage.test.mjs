import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import {
    aggregateV8CoverageDirectory,
    executableLineSet,
    formatCoverageSummary,
} from "./coverage.mjs";

const execFileAsync = promisify(execFile);

test("{§lint-gate} executableLineSet skips blank lines, single-line comments, and block comments", () => {
    const lines = executableLineSet([
        "// comment",
        "",
        "/* multi",
        "   line */",
        "export const x = 1;",
        "/* inline */ export const y = 2;",
    ].join("\n"));
    assert.deepEqual([...lines], [5, 6]);
});

test("{§lint-gate} aggregateV8CoverageDirectory merges parent and spawned subprocess NODE_V8_COVERAGE across direct TypeScript, source-mapped dist JS, and unloaded include-all files (#1819)", async (t) => {
    const rootDir = await fs.mkdtemp(path.join(tmpdir(), "plurnk-coverage-test-"));
    t.after(() => fs.rm(rootDir, { recursive: true, force: true }));

    const srcDir = path.join(rootDir, "plurnk-demo", "src");
    const distDir = path.join(rootDir, "plurnk-demo", "dist");
    const covDir = path.join(rootDir, "v8-cov");
    await fs.mkdir(srcDir, { recursive: true });
    await fs.mkdir(distDir, { recursive: true });
    await fs.mkdir(covDir, { recursive: true });

    // 1. Direct TS file where parent executes parentPath() and child subprocess executes childDaemonPath()
    const daemonTs = path.join(srcDir, "daemon.ts");
    await fs.writeFile(
        daemonTs,
        [
            "export const parentOnly = (): string => {",
            '    return "parent";',
            "};",
            "export const childSubprocessOnly = (): string => {",
            '    return "child";',
            "};",
            "export const neverCalled = (): string => {",
            '    return "never";',
            "};",
            'if (process.argv[2] === "child") {',
            "    childSubprocessOnly();",
            "}",
            "",
        ].join("\n"),
        "utf8",
    );

    // 2. Source-mapped dist/*.js executed only in a second child subprocess
    const cliTs = path.join(srcDir, "cli.ts");
    await fs.writeFile(
        cliTs,
        [
            "export const runBuiltCli = (): number => {",
            "    return 42;",
            "};",
            "",
        ].join("\n"),
        "utf8",
    );
    const cliJs = path.join(distDir, "cli.js");
    await fs.writeFile(
        cliJs,
        [
            "export const runBuiltCli = () => {",
            "    return 42;",
            "};",
            "runBuiltCli();",
            "//# sourceMappingURL=cli.js.map",
            "",
        ].join("\n"),
        "utf8",
    );
    // Minimal SourceMap v3 mapping dist/cli.js lines 0..2 1:1 to ../src/cli.ts lines 0..2 ("AAAA;AACA;AACA")
    await fs.writeFile(
        `${cliJs}.map`,
        JSON.stringify({
            version: 3,
            file: "cli.js",
            sources: ["../src/cli.ts"],
            names: [],
            mappings: "AAAA;AACA;AACA",
        }),
        "utf8",
    );

    // 3. Unloaded TS file verifying include-all 0% reporting
    await fs.writeFile(
        path.join(srcDir, "unloaded.ts"),
        "export const untouched = (): number => 0;\n",
        "utf8",
    );
    // Test and declaration files are excluded from production source accounting
    await fs.writeFile(path.join(srcDir, "daemon.test.ts"), "export const ignored = 1;\n", "utf8");
    await fs.writeFile(path.join(srcDir, "types.d.ts"), "export type Ignored = string;\n", "utf8");

    const runnerPath = path.join(rootDir, "runner.mjs");
    await fs.writeFile(
        runnerPath,
        [
            'import { spawnSync } from "node:child_process";',
            `import { parentOnly } from ${JSON.stringify(daemonTs)};`,
            'assert: parentOnly() === "parent";',
            `const r1 = spawnSync(process.execPath, [${JSON.stringify(daemonTs)}, "child"], { stdio: "inherit" });`,
            "if (r1.status !== 0) process.exit(1);",
            `const r2 = spawnSync(process.execPath, [${JSON.stringify(cliJs)}], { stdio: "inherit" });`,
            "if (r2.status !== 0) process.exit(1);",
            "",
        ].join("\n"),
        "utf8",
    );

    await execFileAsync(process.execPath, [runnerPath], {
        env: { ...process.env, NODE_V8_COVERAGE: covDir },
    });

    const report = await aggregateV8CoverageDirectory({
        rootDir,
        coverageDir: covDir,
        workspaceDirs: ["plurnk-demo"],
    });

    const byFile = new Map(report.files.map((f) => [f.file, f]));
    assert.deepEqual([...byFile.keys()], [
        "plurnk-demo/src/cli.ts",
        "plurnk-demo/src/daemon.ts",
        "plurnk-demo/src/unloaded.ts",
    ]);

    // Subprocess dist/cli.js mapped back to plurnk-demo/src/cli.ts!
    const cliEntry = byFile.get("plurnk-demo/src/cli.ts");
    assert.equal(cliEntry.coveredLines, 3);
    assert.equal(cliEntry.totalLines, 3);
    assert.equal(cliEntry.linePct, 100);

    // Parent + child subprocess merged on plurnk-demo/src/daemon.ts:
    // parentOnly (covered by parent) + childSubprocessOnly (covered by child) covered; neverCalled uncovered!
    const daemonEntry = byFile.get("plurnk-demo/src/daemon.ts");
    assert.equal(daemonEntry.coveredFunctions, 2);
    assert.equal(daemonEntry.totalFunctions, 3);
    assert.ok(daemonEntry.coveredLines >= 9 && daemonEntry.coveredLines < daemonEntry.totalLines);

    // Unloaded file included at 0%!
    const unloadedEntry = byFile.get("plurnk-demo/src/unloaded.ts");
    assert.equal(unloadedEntry.coveredLines, 0);
    assert.equal(unloadedEntry.totalLines, 1);
    assert.equal(unloadedEntry.linePct, 0);

    const formatted = formatCoverageSummary(report);
    assert.match(formatted, /ALL FILES \|/u);

    const { stdout: helpOut } = await execFileAsync(
        process.execPath,
        [path.resolve(import.meta.dirname, "coverage.mjs"), "--help"],
    );
    assert.match(helpOut, /^usage: npm run coverage/u);
});
