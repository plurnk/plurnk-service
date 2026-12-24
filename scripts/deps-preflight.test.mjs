import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { classify, evaluateLocalPolicy, waiverMatchesLatest } from "./deps-preflight.mjs";

const exec = promisify(execFile);

test("{§release-candidate-graph} repository deps-waivers.json and lockfile satisfy evaluateLocalPolicy", async () => {
    const policy = JSON.parse(await readFile("deps-waivers.json", "utf8"));
    const rootManifest = JSON.parse(await readFile("package.json", "utf8"));
    const workspaceManifests = await Promise.all(
        rootManifest.workspaces.map(async (dir) => ({
            dir,
            manifest: JSON.parse(await readFile(`${dir}/package.json`, "utf8")),
        })),
    );
    const lockfile = JSON.parse(await readFile("package-lock.json", "utf8"));
    const violations = evaluateLocalPolicy({
        policy,
        rootManifest,
        workspaceManifests,
        lockfile,
        nowMs: Date.parse("2026-12-13T12:00:00Z"),
    });
    assert.deepEqual(violations, []);
});

test("{§release-candidate-graph} evaluateLocalPolicy enforces valid whileLatest semver ranges on waivers", () => {
    const basePolicy = {
        waivers: {
            "example-ok": {
                reason: "upstream dist-tag lag",
                issue: "https://repo.possumtech.com/plurnk/plurnk-service/issues/253",
                lane: "mcp",
                whileLatest: "<0.2.0",
            },
            "example-missing": {
                reason: "missing predicate",
                issue: "https://repo.possumtech.com/plurnk/plurnk-service/issues/1",
                lane: "core",
            },
            "example-bad": {
                reason: "bad range",
                issue: "https://repo.possumtech.com/plurnk/plurnk-service/issues/2",
                lane: "core",
                whileLatest: "not-a-semver-range",
            },
        },
        ownerVeto: [],
        watchedFamilies: [],
    };

    const violations = evaluateLocalPolicy({
        policy: basePolicy,
        rootManifest: { name: "@plurnk/monorepo" },
        workspaceManifests: [],
        lockfile: null,
        nowMs: Date.parse("2026-12-13T12:00:00Z"),
    });

    assert.deepEqual(violations, [
        "deps-waivers.json: waiver for example-missing requires 'whileLatest' (<X.Y.Z, <=X.Y.Z, or X.Y.Z)",
        "deps-waivers.json: waiver for example-bad requires 'whileLatest' (<X.Y.Z, <=X.Y.Z, or X.Y.Z)",
    ]);
});

test("{§release-candidate-graph} classify excuses waived drift while whileLatest holds and blocks once latest advances or ownerVeto applies", () => {
    const waivers = {
        "@modelcontextprotocol/conformance": {
            reason: "npm latest is legacy 0.1.x",
            issue: "https://repo.possumtech.com/plurnk/plurnk-service/issues/253",
            lane: "mcp",
            whileLatest: "<0.2.0",
        },
        ondine: {
            reason: "0.0.3 pulls incur runtime dep",
            issue: "https://repo.possumtech.com/plurnk/plurnk-web/issues/183",
            lane: "web",
            whileLatest: "<0.0.4",
        },
        "@modelcontextprotocol/server": {
            reason: "cannot override veto",
            issue: "https://repo.possumtech.com/plurnk/plurnk-service/issues/999",
            lane: "mcp",
            whileLatest: "<3.0.0",
        },
    };
    const ownerVeto = ["@modelcontextprotocol/server"];
    const workspaces = new Set(["@plurnk/plurnk-mcp"]);

    assert.equal(waiverMatchesLatest(waivers["@modelcontextprotocol/conformance"], "0.1.15"), true);
    assert.equal(waiverMatchesLatest(waivers["@modelcontextprotocol/conformance"], "0.2.0"), false);
    assert.equal(waiverMatchesLatest(waivers.ondine, "0.0.3"), true);
    assert.equal(waiverMatchesLatest(waivers.ondine, "0.0.4"), false);

    const active = classify(
        {
            "@plurnk/plurnk-mcp": { current: "5.6.2", latest: "5.7.0" },
            "@modelcontextprotocol/conformance": { current: "0.2.0-alpha.12", latest: "0.1.15" },
            ondine: { current: "0.0.2", latest: "0.0.3" },
        },
        waivers,
        ownerVeto,
        workspaces,
    );
    assert.deepEqual(active.blockers, []);
    assert.deepEqual(active.excused.map((entry) => entry.name), [
        "@modelcontextprotocol/conformance",
        "ondine",
    ]);

    const expiredAndVetoed = classify(
        {
            "@modelcontextprotocol/conformance": { current: "0.2.0-alpha.12", latest: "0.2.0" },
            ondine: { current: "0.0.2", latest: "0.0.4" },
            "@modelcontextprotocol/server": { current: "2.5.0", latest: "2.6.0" },
        },
        waivers,
        ownerVeto,
        workspaces,
    );
    assert.deepEqual(expiredAndVetoed.excused, []);
    assert.deepEqual(
        expiredAndVetoed.blockers.map(({ name, vetoed, expiredWaiver }) => ({ name, vetoed, expiredWaiver })),
        [
            { name: "@modelcontextprotocol/conformance", vetoed: false, expiredWaiver: true },
            { name: "ondine", vetoed: false, expiredWaiver: true },
            { name: "@modelcontextprotocol/server", vetoed: true, expiredWaiver: false },
        ],
    );
});

test("{§release-candidate-graph} live drift scopes to the monorepo on push and sweeps siblings only with --universe", async (t) => {
    const parent = await mkdtemp(path.join(tmpdir(), "plurnk-drift-scope-"));
    t.after(() => rm(parent, { recursive: true, force: true }));
    const cwd = path.join(parent, "plurnk-service");
    const write = async (file, content) => {
        await mkdir(path.dirname(path.join(cwd, file)), { recursive: true });
        await writeFile(path.join(cwd, file), typeof content === "string" ? content : JSON.stringify(content));
    };
    const record = (label) => `import { appendFileSync } from "node:fs"; appendFileSync(${JSON.stringify(path.join(cwd, "calls.jsonl"))}, JSON.stringify([${JSON.stringify(label)}, ...process.argv.slice(2)]) + "\\n");`;
    await write("scripts/deps-preflight.mjs", await readFile(path.join(import.meta.dirname, "deps-preflight.mjs"), "utf8"));
    await write("scripts/lib/usage.mjs", await readFile(path.join(import.meta.dirname, "lib", "usage.mjs"), "utf8"));
    await write("scripts/lib/release-distro.mjs", `import { appendFileSync } from "node:fs";\nexport const checkDistributionDrift = async () => {\n    appendFileSync(${JSON.stringify(path.join(cwd, "calls.jsonl"))}, JSON.stringify(["distro"]) + "\\n");\n    return { violations: [] };\n};\n`);
    await write("plurnk-mimetypes/scripts/deps-check.mjs", record("deps-check"));
    await write("plurnk-mimetypes/package.json", { name: "@plurnk/plurnk-mimetypes", version: "1.0.0" });
    await write("package.json", { name: "fixture", private: true, workspaces: ["plurnk-mimetypes"] });
    await write("package-lock.json", { lockfileVersion: 3, packages: { "plurnk-mimetypes": { version: "1.0.0" } } });
    await write("deps-waivers.json", { waivers: {}, ownerVeto: [], watchedFamilies: [] });
    await write("bin/npm", "#!/bin/sh\nif [ \"$1\" = outdated ]; then echo '{}'; exit 0; fi\necho \"unexpected npm $*\" >&2\nexit 99\n");
    await chmod(path.join(cwd, "bin", "npm"), 0o755);
    // A sibling distribution recipe beside the checkout: only the universe sweep may read it.
    await mkdir(path.join(parent, "homebrew-tap", "Formula"), { recursive: true });
    await writeFile(path.join(parent, "homebrew-tap", "Formula", "plurnk.rb"), "class Plurnk < Formula\nend\n");
    const env = { ...process.env, PATH: `${path.join(cwd, "bin")}${path.delimiter}${process.env.PATH}` };
    const calls = async () => (await readFile(path.join(cwd, "calls.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line));

    const push = await exec(process.execPath, ["scripts/deps-preflight.mjs"], { cwd, env });
    assert.match(push.stdout, /deps-preflight OK \(monorepo\)/u);
    assert.deepEqual(await calls(), [["deps-check", "--only", "pins", "--scope", "monorepo"]]);

    await rm(path.join(cwd, "calls.jsonl"));
    const release = await exec(process.execPath, ["scripts/deps-preflight.mjs", "--universe"], { cwd, env });
    assert.match(release.stdout, /deps-preflight OK \(universe\)/u);
    assert.deepEqual(await calls(), [["deps-check", "--only", "pins", "--scope", "universe"], ["distro"]]);
});
