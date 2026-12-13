import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { classify, evaluateLocalPolicy, waiverMatchesLatest } from "./deps-preflight.mjs";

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
