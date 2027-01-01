#!/usr/bin/env node
// {§lint-gate} (#1900) Ratcheted module-size / cohesion guardrail for shipped non-test source files.
// Enforces a 1,000-line ceiling across `plurnk-*/src/**`, with a strictly shrinking allowlist
// (`scripts/cohesion-allowance.json`) so monoliths can never silently grow back.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const DEFAULT_COHESION_CEILING = 1000;

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ALLOWANCE_PATH = path.join(ROOT, "scripts", "cohesion-allowance.json");

const USAGE = `Usage: node scripts/cohesion-policy.mjs [--ratchet] [--help]

Checks that every shipped non-test source file under plurnk-*/src/** stays within
the ${DEFAULT_COHESION_CEILING}-line cohesion ceiling (or its ratcheted entry in scripts/cohesion-allowance.json).

Options:
  --ratchet   Shrink or prune scripts/cohesion-allowance.json entries whose files got smaller.
  --help      Show this help message.
`;

export const countLines = (content) => {
    if (content.length === 0) return 0;
    const trimmed = content.endsWith("\n") ? content.slice(0, -1) : content;
    return trimmed.length === 0 ? 1 : trimmed.split("\n").length;
};

export const isCheckedSourcePath = (relPath) => {
    const normalized = relPath.replaceAll("\\", "/");
    if (!/^plurnk-[^/]+\/src\//u.test(normalized)) return false;
    if (!/\.(?:ts|mts|cts|js|mjs|cjs)$/u.test(normalized)) return false;
    if (/\.(?:test|spec)\.[^./]+$/u.test(normalized)) return false;
    if (normalized.endsWith(".d.ts") || normalized.endsWith(".generated.ts")) return false;
    return true;
};

export const collectShippedSources = (root = ROOT) => {
    const files = [];
    const walk = (dir) => {
        for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
            if (ent.name === "node_modules" || ent.name === "dist" || ent.name === ".git") continue;
            const full = path.join(dir, ent.name);
            if (ent.isDirectory()) {
                walk(full);
                continue;
            }
            const rel = path.relative(root, full).replaceAll("\\", "/");
            if (!isCheckedSourcePath(rel)) continue;
            files.push({
                path: rel,
                lines: countLines(fs.readFileSync(full, "utf8")),
            });
        }
    };
    for (const ent of fs.readdirSync(root, { withFileTypes: true })) {
        if (!ent.isDirectory() || !ent.name.startsWith("plurnk-")) continue;
        const srcDir = path.join(root, ent.name, "src");
        if (fs.existsSync(srcDir) && fs.statSync(srcDir).isDirectory()) {
            walk(srcDir);
        }
    }
    return files.toSorted((a, b) => a.path.localeCompare(b.path));
};

export const cohesionViolations = ({
    files,
    allowance = {},
    ceiling = DEFAULT_COHESION_CEILING,
}) => {
    const violations = [];
    const byPath = new Map(files.map((f) => [f.path, f.lines]));

    for (const [entryPath, cap] of Object.entries(allowance).toSorted(([a], [b]) => a.localeCompare(b))) {
        if (!Number.isInteger(cap) || cap <= ceiling) {
            violations.push(`invalid-allowance: ${entryPath} — cap ${String(cap)} must be an integer > ${ceiling}`);
            continue;
        }
        const actual = byPath.get(entryPath);
        if (actual === undefined) {
            violations.push(`stale-allowance: ${entryPath} — file no longer exists; remove from scripts/cohesion-allowance.json`);
            continue;
        }
        if (actual <= ceiling) {
            violations.push(
                `stale-allowance: ${entryPath} — now ${actual} lines (<= ceiling ${ceiling}); remove from scripts/cohesion-allowance.json`,
            );
            continue;
        }
        if (actual < cap) {
            violations.push(
                `ratchet-down: ${entryPath} — shrunk to ${actual} lines (allowance ${cap}); tighten scripts/cohesion-allowance.json (--ratchet)`,
            );
        }
    }

    for (const file of files) {
        if (file.lines <= ceiling) continue;
        const cap = allowance[file.path];
        if (cap === undefined) {
            violations.push(
                `exceeds-ceiling: ${file.path} — ${file.lines} lines exceeds ceiling ${ceiling}; decompose into cohesive modules`,
            );
            continue;
        }
        if (Number.isInteger(cap) && file.lines > cap) {
            violations.push(
                `grew-past-allowance: ${file.path} — ${file.lines} lines exceeds allowance ${cap}; decompose instead of growing`,
            );
        }
    }

    return violations;
};

export const ratchetAllowance = ({
    files,
    allowance = {},
    ceiling = DEFAULT_COHESION_CEILING,
}) => {
    const byPath = new Map(files.map((f) => [f.path, f.lines]));
    const next = {};
    for (const [entryPath, cap] of Object.entries(allowance).toSorted(([a], [b]) => a.localeCompare(b))) {
        const actual = byPath.get(entryPath);
        if (actual === undefined || actual <= ceiling) continue;
        next[entryPath] = Number.isInteger(cap) ? Math.min(cap, actual) : actual;
    }
    return next;
};

const runCli = () => {
    const args = new Set(process.argv.slice(2));
    if (args.has("--help") || args.has("-h")) {
        process.stdout.write(USAGE);
        return;
    }
    const files = collectShippedSources(ROOT);
    const raw = JSON.parse(fs.readFileSync(ALLOWANCE_PATH, "utf8"));
    const ceiling = typeof raw.ceiling === "number" ? raw.ceiling : DEFAULT_COHESION_CEILING;
    const allowance = raw.files && typeof raw.files === "object" ? raw.files : {};

    if (args.has("--ratchet")) {
        const tightened = ratchetAllowance({ files, allowance, ceiling });
        const payload = {
            ceiling,
            files: tightened,
        };
        fs.writeFileSync(ALLOWANCE_PATH, `${JSON.stringify(payload, null, 4)}\n`);
        process.stdout.write(`cohesion allowance ratcheted: ${Object.keys(tightened).length} allowlisted file(s) > ${ceiling} LOC\n`);
        return;
    }

    const violations = cohesionViolations({ files, allowance, ceiling });
    if (violations.length > 0) {
        for (const v of violations) process.stderr.write(`cohesion-policy: ${v}\n`);
        process.exit(1);
    }
    process.stdout.write(
        `cohesion policy OK — ${files.length} source files checked (${Object.keys(allowance).length} ratcheted > ${ceiling} LOC)\n`,
    );
};

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    runCli();
}
