#!/usr/bin/env node
// Deterministic dependency and grammar-pin health checks across the @plurnk/plurnk-mimetypes
// universe and sibling @plurnk repositories ({§release-candidate-graph}, {§mimetype-grammar-packages}).
//
//   1. PINS      — exact pins (first-party @plurnk/* and third-party exact pins such as
//                  tree-sitter-cli in the grammar packages) that trail npm-latest.
//   2. EXTERNAL  — third-party simple caret/tilde ranges (^x.y.z / ~x.y.z) whose ceiling
//                  now trails npm-latest.
//   3. LOCKFILES — direct dependencies/devDependencies in standalone repositories whose
//                  committed package-lock.json version trails npm-latest.
//   4. PEERS     — extension peer ranges on @plurnk/plurnk-mimetypes vs the core tip.
//   5. GRAMMARS  — upstream .grammar-pin commits across all 28 @plurnk/plurnk-mimetypes-grammar-*
//                  packages vs upstream stable release tags.
//   6. AUDIT     — `npm audit` per mimetypes package that carries third-party runtime deps.
import { readdirSync, readFileSync, existsSync, statSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { usage } from "../../scripts/lib/usage.mjs";
import { waiverMatchesLatest } from "../../scripts/deps-preflight.mjs";
import { runGrammarLifecycle } from "./update-grammars.mjs";

usage(import.meta, `
usage: npm run deps:check [-- --only pins|audit] [--scope universe|monorepo]   (from plurnk-mimetypes)
Checks exact pins, external ranges, committed lockfiles, peer ranges, upstream grammar pins, and npm audit across the mimetypes package family ({§release-candidate-graph}, {§mimetype-grammar-packages}). --scope universe (default) includes the sibling plurnk-mimetypes-extra workspaces, standalone @plurnk/plurnk-mimetypes* packages, sibling plurnk repositories, and upstream grammar pins; --scope monorepo checks only this monorepo's root and workspaces.
Reads: PLURNK_MIMETYPES_PACKAGES_ROOT, PLURNK_MIMETYPES_AUDIT_LEVEL, package manifests, lockfiles, and npm registry metadata.
Writes: findings to stdout; exit 1 on any issue.
`);

try { process.loadEnvFile(); } catch { /* no .env — fine */ }

const args = process.argv.slice(2);
const only = args.includes("--only") ? args[args.indexOf("--only") + 1] : null;
const runPins = !only || only === "pins";
const runAudit = !only || only === "audit";
const scope = args.includes("--scope") ? args[args.indexOf("--scope") + 1] : "universe";
if (scope !== "universe" && scope !== "monorepo") throw new Error(`Invalid --scope "${scope}" — expected universe|monorepo`);
const universe = scope === "universe";

const SEVERITIES = ["info", "low", "moderate", "high", "critical"];
const auditLevel = process.env.PLURNK_MIMETYPES_AUDIT_LEVEL || "moderate";
if (!SEVERITIES.includes(auditLevel)) throw new Error(`Invalid PLURNK_MIMETYPES_AUDIT_LEVEL "${auditLevel}" — expected one of ${SEVERITIES.join("|")}`);
const levelIdx = SEVERITIES.indexOf(auditLevel);

const here = path.dirname(fileURLToPath(import.meta.url));
const frameworkRoot = path.resolve(here, "..");
const monorepoRoot = path.resolve(frameworkRoot, "..");
const root = process.env.PLURNK_MIMETYPES_PACKAGES_ROOT
    ? path.resolve(process.env.PLURNK_MIMETYPES_PACKAGES_ROOT)
    : path.resolve(monorepoRoot, "..");

const waiversPath = path.join(monorepoRoot, "deps-waivers.json");
const policyData = existsSync(waiversPath)
    ? JSON.parse(readFileSync(waiversPath, "utf8"))
    : {};
const waivers = policyData.waivers ?? {};
const ownerVeto = new Set(policyData.ownerVeto ?? []);
const matchesWaiver = (w, latest) => {
    if (!w || !w.reason || !/^https?:\/\/.+\/issues\/\d+$/.test(w.issue ?? "") || !w.lane) return false;
    if (typeof w.whileLatest !== "string" || !/^(<=|<)?\d+\.\d+\.\d+$/u.test(w.whileLatest.trim())) return false;
    return latest === null || waiverMatchesLatest(w, latest);
};
const isWaived = (name, latest = null) => !ownerVeto.has(name) && matchesWaiver(waivers[name], latest);

const FIELDS = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"];
const DIRECT_FIELDS = ["dependencies", "devDependencies", "optionalDependencies"];
const SIBLING_REPOS = new Set(["plurnk", "plurnk-web", "plurnk-bench"]);

const monorepoRootManifest = JSON.parse(readFileSync(path.join(monorepoRoot, "package.json"), "utf8"));
const monorepoWorkspaceDirs = new Set(monorepoRootManifest.workspaces ?? []);
const monorepoWorkspaceNames = new Set();

// Discover every monorepo workspace, plurnk-mimetypes-extra workspace, standalone
// @plurnk/plurnk-mimetypes* package, and active sibling first-party @plurnk repositories.
const pkgs = [];
const seenDirs = new Set();
const consolidatedExtraNames = new Set();
pkgs.push({ dir: monorepoRoot, slug: "plurnk-service", pj: monorepoRootManifest, isMimetype: false, standalone: false });
seenDirs.add(monorepoRoot);

const extraRoot = path.join(root, "plurnk-mimetypes-extra");
if (universe && existsSync(path.join(extraRoot, "package.json"))) {
    const extraManifest = JSON.parse(readFileSync(path.join(extraRoot, "package.json"), "utf8"));
    seenDirs.add(extraRoot);
    pkgs.push({
        dir: extraRoot,
        slug: "plurnk-mimetypes-extra",
        pj: extraManifest,
        isMimetype: false,
        standalone: true,
        lockRoot: extraRoot,
        workspaceKey: "",
    });
    for (const wsName of (extraManifest.workspaces ?? []).toSorted()) {
        const wsDir = path.join(extraRoot, wsName);
        const wsPjPath = path.join(wsDir, "package.json");
        if (!existsSync(wsPjPath)) continue;
        const wsPj = JSON.parse(readFileSync(wsPjPath, "utf8"));
        seenDirs.add(wsDir);
        if (wsPj.name) consolidatedExtraNames.add(wsPj.name);
        pkgs.push({
            dir: wsDir,
            slug: `plurnk-mimetypes-extra/${wsName}`,
            pj: wsPj,
            isMimetype: Boolean(wsPj.name?.includes("plurnk-mimetypes")),
            standalone: true,
            lockRoot: extraRoot,
            workspaceKey: wsName,
        });
    }
}

const scanDir = (baseDir, includeAllSiblingPlurnk = false) => {
    if (!existsSync(baseDir)) return;
    for (const name of readdirSync(baseDir).toSorted()) {
        const dir = path.join(baseDir, name);
        if (seenDirs.has(dir)) continue;
        const pjPath = path.join(dir, "package.json");
        if (!existsSync(pjPath) || !statSync(dir).isDirectory()) continue;
        try {
            const pj = JSON.parse(readFileSync(pjPath, "utf-8"));
            if (baseDir === root && consolidatedExtraNames.has(pj.name)) continue;
            const isMonorepoWorkspace = baseDir === monorepoRoot && monorepoWorkspaceDirs.has(name);
            if (isMonorepoWorkspace && pj.name) monorepoWorkspaceNames.add(pj.name);
            const isMimetype = pj.name?.includes("plurnk-mimetypes");
            const isSiblingPlurnk = includeAllSiblingPlurnk && SIBLING_REPOS.has(name);
            if (isMonorepoWorkspace || isMimetype || isSiblingPlurnk) {
                seenDirs.add(dir);
                pkgs.push({ dir, slug: name, pj, isMimetype: Boolean(isMimetype), standalone: baseDir === root });
            }
        } catch (e) { console.error(`  parse fail ${name}: ${e.message}`); }
    }
};
scanDir(monorepoRoot, false);
if (universe) scanDir(root, true);

const triplet = (v) => v.replace(/^[\^~>=<\s]+/, "").split("-")[0].split(".").map(Number);
const cmp = (a, b) => { const [A, B] = [triplet(a), triplet(b)]; for (let i = 0; i < 3; i += 1) { if ((A[i] || 0) !== (B[i] || 0)) return (A[i] || 0) - (B[i] || 0); } return 0; };
const isExact = (range) => /^\d/.test(range);

const SIMPLE_RANGE = /^([\^~])(\d+)\.(\d+)\.(\d+)$/;
function rangeCeiling(range) {
    const m = range.match(SIMPLE_RANGE);
    if (!m) return null;
    const [op, A, B, C] = [m[1], +m[2], +m[3], +m[4]];
    if (op === "~") return [A, B + 1, 0];
    if (A > 0) return [A + 1, 0, 0];
    if (B > 0) return [0, B + 1, 0];
    return [0, 0, C + 1];
}
const reachesPast = (latest, ceil) => { const L = triplet(latest); for (let i = 0; i < 3; i += 1) { if ((L[i] || 0) !== ceil[i]) return (L[i] || 0) > ceil[i]; } return true; };

function satisfies(v, range) {
    const parts = range.split("||").map((s) => s.trim());
    let known = false;
    for (const part of parts) {
        if (isExact(part)) { known = true; if (cmp(v, part) === 0) return true; continue; }
        if (SIMPLE_RANGE.test(part)) {
            known = true;
            if (cmp(v, part) >= 0 && !reachesPast(v, rangeCeiling(part))) return true;
            continue;
        }
        const m = part.match(/^>=\s*(\d+\.\d+\.\d+)(?:\s+<\s*(\d+\.\d+\.\d+))?$/);
        if (m) {
            known = true;
            if (cmp(v, m[1]) >= 0 && (m[2] === undefined || cmp(v, m[2]) < 0)) return true;
            continue;
        }
    }
    return known ? false : null;
}

const npmCache = new Map();
function npmLatest(name) {
    if (npmCache.has(name)) return npmCache.get(name);
    let v = null;
    try { v = execFileSync("npm", ["view", "--no-workspaces", name, "version"], { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] }).trim(); } catch { /* unpublished */ }
    npmCache.set(name, v);
    return v;
}

function cap(cmd, a, cwd) {
    try { return execFileSync(cmd, a, { cwd, encoding: "utf-8" }); }
    catch (e) { return `${e.stdout ?? ""}` || `${e.stderr ?? ""}`; }
}

function auditFresh(pj) {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "plurnk-audit-"));
    try {
        const externalOnly = (deps) => Object.fromEntries(
            Object.entries(deps || {}).filter(([k]) => !monorepoWorkspaceNames.has(k)),
        );
        const slim = {
            name: pj.name,
            version: pj.version || "0.0.0",
            dependencies: externalOnly(pj.dependencies),
            optionalDependencies: externalOnly(pj.optionalDependencies),
        };
        writeFileSync(path.join(tmp, "package.json"), JSON.stringify(slim));
        cap("npm", ["install", "--package-lock-only", "--no-audit", "--no-fund", "--ignore-scripts"], tmp);
        return JSON.parse(cap("npm", ["audit", "--json"], tmp));
    } catch { return null; }
    finally { rmSync(tmp, { recursive: true, force: true }); }
}

let issues = 0;

if (runPins) {
    console.log("PINS — exact pins trailing npm-latest\n");
    const stale = [];
    for (const { slug, pj } of pkgs) {
        for (const field of FIELDS) {
            for (const [name, range] of Object.entries(pj[field] || {})) {
                if (!isExact(range)) continue;
                const latest = npmLatest(name);
                if (latest && !isWaived(name, latest) && cmp(range, latest) < 0) stale.push({ slug, field, name, range, latest });
            }
        }
    }
    if (!stale.length) console.log("  none — every exact pin matches npm-latest.");
    for (const s of stale) console.log(`  STALE  ${s.slug}  [${s.field}]  ${s.name}  pins ${s.range} → npm ${s.latest}`);
    issues += stale.length;
    console.log("");

    console.log("EXTERNAL — third-party caret/tilde ranges trailing npm-latest\n");
    const extStale = [];
    for (const { slug, pj } of pkgs) {
        for (const field of FIELDS) {
            for (const [name, range] of Object.entries(pj[field] || {})) {
                if (name.startsWith("@plurnk/")) continue;
                const ceil = rangeCeiling(range);
                if (!ceil) continue;
                const latest = npmLatest(name);
                if (latest && !isWaived(name, latest) && reachesPast(latest, ceil)) extStale.push({ slug, field, name, range, latest });
            }
        }
    }
    if (!extStale.length) console.log("  none — every simple caret/tilde range still reaches npm-latest.");
    for (const s of extStale) console.log(`  STALE  ${s.slug}  [${s.field}]  ${s.name}  range ${s.range} → npm ${s.latest}`);
    issues += extStale.length;
    console.log("");

    console.log("FLOORS — manifest floors trailing npm-latest\n");
    const floorStale = [];
    for (const { dir, slug, pj, standalone } of pkgs) {
        const localPolicyPath = path.join(dir, "deps-waivers.json");
        const localPolicy = standalone && existsSync(localPolicyPath)
            ? JSON.parse(readFileSync(localPolicyPath, "utf8"))
            : policyData;
        const localWaivers = localPolicy.waivers ?? {};
        const localVeto = new Set(localPolicy.ownerVeto ?? []);
        const isLocallyWaived = (name, latest = null) => {
            if (isWaived(name, latest)) return true;
            if (localVeto.has(name)) return false;
            return matchesWaiver(localWaivers[name], latest);
        };
        for (const field of DIRECT_FIELDS) {
            for (const [name, range] of Object.entries(pj[field] || {})) {
                if (!standalone && monorepoWorkspaceNames.has(name)) continue;
                if (isExact(range)) continue;
                if (!SIMPLE_RANGE.test(range)) {
                    if (!isLocallyWaived(name, null)) {
                        floorStale.push({ slug, field, name, range, latest: `invalid-range (expected ^x.y.z)` });
                    }
                    continue;
                }
                const latest = npmLatest(name);
                if (latest && !isLocallyWaived(name, latest) && cmp(range, latest) < 0) floorStale.push({ slug, field, name, range, latest });
            }
        }
    }
    if (!floorStale.length) console.log("  none — every manifest caret/tilde floor matches npm-latest.");
    for (const s of floorStale) console.log(`  STALE  ${s.slug}  [${s.field}]  ${s.name}  floor ${s.range} → npm ${s.latest}`);
    issues += floorStale.length;
    console.log("");

    console.log("LOCKFILES — standalone package-lock.json direct dependencies trailing npm-latest\n");
    const lockStale = [];
    const lockCache = new Map();
    for (const { dir, slug, pj, standalone, lockRoot, workspaceKey } of pkgs) {
        if (!standalone) continue;
        const effectiveLockDir = lockRoot ?? dir;
        const lockPath = path.join(effectiveLockDir, "package-lock.json");
        if (!existsSync(lockPath)) continue;
        let lock = lockCache.get(lockPath);
        if (lock === undefined) {
            lock = JSON.parse(readFileSync(lockPath, "utf8"));
            lockCache.set(lockPath, lock);
        }
        const localPolicyPath = path.join(effectiveLockDir, "deps-waivers.json");
        const localPolicy = existsSync(localPolicyPath)
            ? JSON.parse(readFileSync(localPolicyPath, "utf8"))
            : {};
        const localWaivers = localPolicy.waivers ?? {};
        const localVeto = new Set(localPolicy.ownerVeto ?? []);
        const isLocallyWaived = (name, latest = null) => {
            if (isWaived(name, latest)) return true;
            if (localVeto.has(name)) return false;
            return matchesWaiver(localWaivers[name], latest);
        };
        for (const field of ["dependencies", "devDependencies"]) {
            for (const name of Object.keys(pj[field] || {})) {
                const latest = npmLatest(name);
                if (isLocallyWaived(name, latest)) continue;
                const wsPrefix = workspaceKey ? `${workspaceKey}/` : "";
                const locked =
                    (wsPrefix ? lock.packages?.[`${wsPrefix}node_modules/${name}`]?.version : undefined)
                    ?? lock.packages?.[`node_modules/${name}`]?.version;
                if (latest && locked && cmp(locked, latest) < 0) {
                    lockStale.push({ slug, field, name, locked, latest });
                }
            }
        }
    }
    if (!lockStale.length) console.log("  none — every standalone package-lock.json resolves direct deps to npm-latest.");
    for (const s of lockStale) console.log(`  STALE  ${s.slug}  [${s.field}]  ${s.name}  locked ${s.locked} → npm ${s.latest}`);
    issues += lockStale.length;
    console.log("");

    console.log("PEERS — extension peer ranges vs the core tip and single-major @plurnk/* rule\n");
    const CORE = "@plurnk/plurnk-mimetypes";
    const localCore = pkgs.find((p) => p.pj.name === CORE)?.pj.version;
    const npmCore = npmLatest(CORE);
    const coreTip = localCore && npmCore ? (cmp(localCore, npmCore) >= 0 ? localCore : npmCore) : (localCore ?? npmCore);
    const peerStale = [];
    for (const { slug, pj, standalone } of pkgs) {
        for (const [peerName, range] of Object.entries(pj.peerDependencies ?? {})) {
            if (peerName.startsWith("@plurnk/") && !/^\^\d+\.\d+\.\d+$/.test(range)) {
                peerStale.push({ slug, msg: `peer "${peerName}: ${range}" must be single-major ^x.y.z` });
            }
        }
        const targetCore = standalone ? npmCore : coreTip;
        if (targetCore) {
            const range = pj.peerDependencies?.[CORE];
            if (!range) continue;
            const ok = satisfies(targetCore, range);
            if (ok === false) peerStale.push({ slug, msg: `peer "${range}" rejects core ${targetCore}` });
        }
    }
    if (!peerStale.length) console.log(`  none — every peer range is single-major ^x.y.z and admits core ${coreTip}.`);
    for (const s of peerStale) console.log(`  STALE  ${s.slug}  ${s.msg}`);
    issues += peerStale.length;
    console.log("");

    const grammarsRoot = existsSync(path.join(extraRoot, "plurnk-mimetypes-grammar-bash", "package.json"))
        ? extraRoot
        : root;
    const hasGrammars = universe && existsSync(path.join(grammarsRoot, "plurnk-mimetypes-grammar-bash", "package.json"));
    if (hasGrammars) {
        console.log("GRAMMARS — upstream .grammar-pin commits vs upstream stable release tags\n");
        const probes = await runGrammarLifecycle({ check: true, frameworkRoot, grammarsRoot });
        const behind = probes.filter((p) => p.state === "behind");
        if (!behind.length) console.log(`  none — all ${probes.length} grammar packages match upstream latest stable tag.`);
        for (const b of behind) console.log(`  STALE  plurnk-mimetypes-grammar-${b.slug}  ${b.note}`);
        issues += behind.length;
        console.log("");
    }
}

if (runAudit) {
    console.log(`AUDIT — npm audit per mimetypes package (level: ${auditLevel})\n`);
    let auditable = 0;
    let flagged = 0;
    const RUNTIME = ["dependencies", "optionalDependencies"];
    for (const { slug, pj, isMimetype } of pkgs) {
        if (!isMimetype) continue;
        const thirdParty = RUNTIME.some((f) => Object.keys(pj[f] || {}).some((k) => !k.startsWith("@plurnk/")));
        if (!thirdParty) continue;
        auditable += 1;
        const report = auditFresh(pj);
        const counts = report?.metadata?.vulnerabilities;
        if (!counts) { console.log(`  audit-error  ${slug}  (registry resolve failed — unpublished @plurnk dep?)`); issues += 1; continue; }
        const atOrAbove = SEVERITIES.slice(levelIdx).reduce((n, s) => n + (counts[s] || 0), 0);
        if (atOrAbove === 0) continue;
        flagged += 1;
        issues += 1;
        const detail = Object.values(report.vulnerabilities ?? {})
            .filter((v) => SEVERITIES.indexOf(v.severity) >= levelIdx)
            .map((v) => `${v.name}@${v.range} (${v.severity})`)
            .join(", ");
        console.log(`  VULN  ${slug}  ${atOrAbove} ≥${auditLevel}: ${detail}`);
    }
    if (!flagged) console.log(`  none — ${auditable} packages with third-party deps audited clean.`);
    console.log("");
}

console.log(issues === 0 ? "OK — no dependency-health issues." : `FOUND ${issues} issue(s).`);
process.exit(issues === 0 ? 0 : 1);
