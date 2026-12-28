// {§lint-gate} Subprocess-inclusive V8 block coverage aggregation across parent test runners and
// spawned Node child processes (both direct `--conditions=plurnk-dev` TypeScript and source-mapped
// `dist/*.js` executions) via NODE_V8_COVERAGE (#1819).
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import { SourceMap } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { usage } from "./lib/usage.mjs";

usage(import.meta, `
usage: npm run coverage [-- --workspace <dir-or-name>] [--tier <unit|intg|all>] [--json <file>]
Runs selected workspace test tiers under NODE_V8_COVERAGE so V8 block coverage from both the test runner and spawned child Node processes (including plurnk-service subprocesses across direct TypeScript and source-mapped dist/*.js execution) merges into one include-all source coverage report ({§lint-gate}).
Reads: package.json, plurnk-*/package.json, plurnk-*/src/**/*.ts, plurnk-*/dist/**/*.js.map.
Writes: per-workspace and overall line/function coverage table to stdout (and optional JSON summary to --json); exit 1 on any red test tier.
`);

const DEFAULT_ROOT = fileURLToPath(new URL("..", import.meta.url));

const isTrackableSourceFile = (relPath) =>
    relPath.endsWith(".ts")
    && !relPath.endsWith(".d.ts")
    && !relPath.endsWith(".test.ts");

export const computeLineOffsets = (text) => {
    const starts = [0];
    for (let i = 0; i < text.length; i += 1) {
        if (text.charCodeAt(i) === 10) starts.push(i + 1);
    }
    return starts;
};

export const executableLineSet = (text) => {
    const lines = text.split("\n");
    const executable = new Set();
    let inBlockComment = false;
    for (let idx = 0; idx < lines.length; idx += 1) {
        let trimmed = lines[idx].trim();
        if (inBlockComment) {
            const closeIdx = trimmed.indexOf("*/");
            if (closeIdx === -1) continue;
            inBlockComment = false;
            trimmed = trimmed.slice(closeIdx + 2).trim();
        }
        while (trimmed.startsWith("/*")) {
            const closeIdx = trimmed.indexOf("*/", 2);
            if (closeIdx === -1) {
                inBlockComment = true;
                trimmed = "";
                break;
            }
            trimmed = trimmed.slice(closeIdx + 2).trim();
        }
        if (trimmed.length === 0 || trimmed.startsWith("//")) continue;
        executable.add(idx + 1);
    }
    return executable;
};

const lineForOffset = (lineStarts, offset) => {
    let lo = 0;
    let hi = lineStarts.length - 1;
    while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (lineStarts[mid] <= offset) lo = mid + 1;
        else hi = mid - 1;
    }
    return Math.max(0, hi);
};

export const applyV8FunctionsToCodeUnits = (textLength, functions) => {
    const counts = new Int32Array(textLength);
    counts.fill(-1);
    for (const fn of functions) {
        for (const range of fn.ranges ?? []) {
            const start = Math.max(0, Math.min(textLength, range.startOffset ?? 0));
            const end = Math.max(start, Math.min(textLength, range.endOffset ?? 0));
            counts.fill(range.count ?? 0, start, end);
        }
    }
    return counts;
};

const trimSpan = (text, start, end) => {
    let s = start;
    let e = end;
    while (s < e && /\s/u.test(text[s])) s += 1;
    while (e > s && /\s/u.test(text[e - 1])) e -= 1;
    return [s, e];
};

export const createSourceFileLedger = (relPath, text) => ({
    file: relPath,
    text,
    lineStarts: computeLineOffsets(text),
    executableLines: executableLineSet(text),
    coveredLines: new Set(),
    functions: new Map(),
});

const recordDirectTsScript = (ledger, functions) => {
    const { text, lineStarts, executableLines, coveredLines } = ledger;
    const counts = applyV8FunctionsToCodeUnits(text.length, functions);
    for (const lineNumber of executableLines) {
        const idx = lineNumber - 1;
        const start = lineStarts[idx];
        const end = idx + 1 < lineStarts.length ? lineStarts[idx + 1] - 1 : text.length;
        const [s, e] = trimSpan(text, start, end);
        let maxCount = 0;
        for (let pos = s; pos < e; pos += 1) {
            if (counts[pos] > maxCount) {
                maxCount = counts[pos];
                if (maxCount > 0) break;
            }
        }
        if (maxCount > 0) coveredLines.add(lineNumber);
    }
    functions.forEach((fn, fnIdx) => {
        const head = fn.ranges?.[0];
        if (!head) return;
        if (fnIdx === 0 && fn.functionName === "" && head.startOffset === 0) return;
        const line = lineForOffset(lineStarts, head.startOffset) + 1;
        const key = `${line}:${head.startOffset}:${head.endOffset}`;
        ledger.functions.set(key, (ledger.functions.get(key) ?? false) || (head.count ?? 0) > 0);
    });
};

const recordMappedJsScript = (jsText, sourceMapPayload, functions, resolveTargetLedger) => {
    const sm = new SourceMap(sourceMapPayload);
    const jsLineStarts = computeLineOffsets(jsText);
    const counts = applyV8FunctionsToCodeUnits(jsText.length, functions);
    for (let genLine = 0; genLine < jsLineStarts.length; genLine += 1) {
        const start = jsLineStarts[genLine];
        const end = genLine + 1 < jsLineStarts.length ? jsLineStarts[genLine + 1] - 1 : jsText.length;
        const [s, e] = trimSpan(jsText, start, end);
        if (s >= e) continue;
        let hit = false;
        for (let pos = s; pos < e; pos += 1) {
            if (counts[pos] > 0) {
                hit = true;
                break;
            }
        }
        if (!hit) continue;
        const entry = sm.findEntry(genLine, s - start);
        if (!entry || typeof entry.originalSource !== "string" || typeof entry.originalLine !== "number") continue;
        const ledger = resolveTargetLedger(entry.originalSource);
        if (!ledger) continue;
        const origLineNumber = entry.originalLine + 1;
        if (ledger.executableLines.has(origLineNumber)) {
            ledger.coveredLines.add(origLineNumber);
        }
    }
    functions.forEach((fn, fnIdx) => {
        const head = fn.ranges?.[0];
        if (!head) return;
        if (fnIdx === 0 && fn.functionName === "" && head.startOffset === 0) return;
        const genLine = lineForOffset(jsLineStarts, head.startOffset);
        const genCol = head.startOffset - jsLineStarts[genLine];
        const entry = sm.findEntry(genLine, genCol);
        if (!entry || typeof entry.originalSource !== "string" || typeof entry.originalLine !== "number") return;
        const ledger = resolveTargetLedger(entry.originalSource);
        if (!ledger) return;
        const origLineNumber = entry.originalLine + 1;
        const key = `line:${origLineNumber}:${fn.functionName || "anon"}`;
        ledger.functions.set(key, (ledger.functions.get(key) ?? false) || (head.count ?? 0) > 0);
    });
};

export const aggregateV8CoverageDirectory = async ({ rootDir = DEFAULT_ROOT, coverageDir, workspaceDirs }) => {
    const ledgers = new Map();
    for (const wsDir of workspaceDirs) {
        const srcRoot = path.join(rootDir, wsDir, "src");
        try {
            await fs.access(srcRoot);
        } catch {
            continue;
        }
        for await (const relWithinSrc of fs.glob("**/*.ts", { cwd: srcRoot })) {
            const absPath = path.resolve(srcRoot, relWithinSrc);
            const relFromRoot = path.relative(rootDir, absPath).replaceAll(path.sep, "/");
            if (!isTrackableSourceFile(relFromRoot)) continue;
            const text = await fs.readFile(absPath, "utf8");
            ledgers.set(absPath, createSourceFileLedger(relFromRoot, text));
        }
    }

    const entries = await fs.readdir(coverageDir);
    const jsCache = new Map();
    for (const name of entries) {
        if (!name.endsWith(".json")) continue;
        let payload;
        try {
            payload = JSON.parse(await fs.readFile(path.join(coverageDir, name), "utf8"));
        } catch {
            continue;
        }
        const smCache = payload?.["source-map-cache"] ?? {};
        for (const script of payload?.result ?? []) {
            if (typeof script?.url !== "string" || !script.url.startsWith("file://")) continue;
            let scriptPath;
            try {
                scriptPath = path.resolve(fileURLToPath(script.url));
            } catch {
                continue;
            }
            const directLedger = ledgers.get(scriptPath);
            if (directLedger) {
                recordDirectTsScript(directLedger, script.functions ?? []);
                continue;
            }
            if (!scriptPath.endsWith(".js") || !scriptPath.startsWith(rootDir + path.sep)) continue;
            let cached = jsCache.get(scriptPath);
            if (cached === undefined) {
                try {
                    const jsText = await fs.readFile(scriptPath, "utf8");
                    const cachedMap = smCache[script.url]?.data;
                    const mapData = cachedMap ?? JSON.parse(await fs.readFile(`${scriptPath}.map`, "utf8"));
                    cached = { jsText, mapData };
                } catch {
                    cached = null;
                }
                jsCache.set(scriptPath, cached);
            }
            if (!cached) continue;
            const jsDir = path.dirname(scriptPath);
            recordMappedJsScript(
                cached.jsText,
                cached.mapData,
                script.functions ?? [],
                (originalSource) => {
                    const resolvedOrig = originalSource.startsWith("file://")
                        ? path.resolve(fileURLToPath(originalSource))
                        : path.resolve(jsDir, originalSource);
                    return ledgers.get(resolvedOrig);
                },
            );
        }
    }

    const files = [...ledgers.values()]
        .toSorted((a, b) => a.file.localeCompare(b.file))
        .map((ledger) => {
            const totalLines = ledger.executableLines.size;
            const coveredLines = ledger.coveredLines.size;
            const totalFunctions = ledger.functions.size;
            const coveredFunctions = [...ledger.functions.values()].filter(Boolean).length;
            return {
                file: ledger.file,
                coveredLines,
                totalLines,
                linePct: totalLines === 0 ? 100 : Number(((coveredLines / totalLines) * 100).toFixed(2)),
                coveredFunctions,
                totalFunctions,
                funcPct: totalFunctions === 0 ? 100 : Number(((coveredFunctions / totalFunctions) * 100).toFixed(2)),
            };
        });

    const totals = files.reduce(
        (acc, f) => ({
            coveredLines: acc.coveredLines + f.coveredLines,
            totalLines: acc.totalLines + f.totalLines,
            coveredFunctions: acc.coveredFunctions + f.coveredFunctions,
            totalFunctions: acc.totalFunctions + f.totalFunctions,
        }),
        { coveredLines: 0, totalLines: 0, coveredFunctions: 0, totalFunctions: 0 },
    );

    return {
        files,
        totals: {
            ...totals,
            linePct: totals.totalLines === 0 ? 100 : Number(((totals.coveredLines / totals.totalLines) * 100).toFixed(2)),
            funcPct: totals.totalFunctions === 0 ? 100 : Number(((totals.coveredFunctions / totals.totalFunctions) * 100).toFixed(2)),
        },
    };
};

export const formatCoverageSummary = (report) => {
    const lines = [
        "file | lines | line % | funcs | func %",
        "--- | --- | --- | --- | ---",
        ...report.files.map(
            (f) =>
                `${f.file} | ${f.coveredLines}/${f.totalLines} | ${f.linePct.toFixed(2)}% | ${f.coveredFunctions}/${f.totalFunctions} | ${f.funcPct.toFixed(2)}%`,
        ),
        `ALL FILES | ${report.totals.coveredLines}/${report.totals.totalLines} | ${report.totals.linePct.toFixed(2)}% | ${report.totals.coveredFunctions}/${report.totals.totalFunctions} | ${report.totals.funcPct.toFixed(2)}%`,
    ];
    return lines.join("\n");
};

const runTierCommand = (cwd, script, coverageDir) =>
    new Promise((resolve) => {
        const child = spawn("npm", ["run", script, "--silent"], {
            cwd,
            stdio: "inherit",
            env: {
                ...process.env,
                NODE_V8_COVERAGE: coverageDir,
            },
        });
        child.once("close", (code) => resolve(code ?? 1));
        child.once("error", () => resolve(1));
    });

if (import.meta.main) {
    const { values } = parseArgs({
        args: process.argv.slice(2),
        options: {
            workspace: { type: "string", multiple: true },
            tier: { type: "string" },
            json: { type: "string" },
        },
        strict: true,
    });
    const tier = values.tier ?? "all";
    if (tier !== "unit" && tier !== "intg" && tier !== "all") {
        throw new Error(`--tier must be 'unit', 'intg', or 'all' (got ${JSON.stringify(tier)})`);
    }
    const rootManifest = JSON.parse(await fs.readFile(path.join(DEFAULT_ROOT, "package.json"), "utf8"));
    const allWorkspaces = [];
    for (const dir of rootManifest.workspaces) {
        const pkg = JSON.parse(await fs.readFile(path.join(DEFAULT_ROOT, dir, "package.json"), "utf8"));
        allWorkspaces.push({ dir, name: pkg.name, scripts: pkg.scripts ?? {} });
    }
    const requested = values.workspace ?? [];
    const selected = requested.length === 0
        ? allWorkspaces
        : allWorkspaces.filter((w) => requested.includes(w.dir) || requested.includes(w.name));
    if (requested.length > 0 && selected.length === 0) {
        throw new Error(`No matching workspace found for: ${requested.join(", ")}`);
    }

    const scratch = await fs.mkdtemp(path.join(tmpdir(), "plurnk-v8-coverage-"));
    try {
        const scriptsToRun = tier === "unit" ? ["test:unit"] : tier === "intg" ? ["test:intg"] : ["test:unit", "test:intg"];
        for (const ws of selected) {
            for (const scriptName of scriptsToRun) {
                if (typeof ws.scripts[scriptName] !== "string") continue;
                const code = await runTierCommand(path.join(DEFAULT_ROOT, ws.dir), scriptName, scratch);
                if (code !== 0) process.exit(code);
            }
        }
        const report = await aggregateV8CoverageDirectory({
            rootDir: DEFAULT_ROOT,
            coverageDir: scratch,
            workspaceDirs: selected.map((w) => w.dir),
        });
        console.log(formatCoverageSummary(report));
        if (values.json !== undefined) {
            await fs.writeFile(path.resolve(values.json), `${JSON.stringify(report, null, 2)}\n`, "utf8");
        }
    } finally {
        await fs.rm(scratch, { recursive: true, force: true });
    }
}
