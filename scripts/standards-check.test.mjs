import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import {
    collectDeclaredSpecTags,
    evaluateStandardsDrift,
    evaluateStandardsLocal,
    renderStandardsMarkdown,
} from "./standards-check.mjs";

const rootDir = path.join(import.meta.dirname, "..");

const makePolicy = (overrides = {}) => ({
    watched: [
        {
            name: "@modelcontextprotocol/server",
            workspaces: ["plurnk-mcp"],
            requirement: "exact",
            resolved: "2.5.0",
            verifiedLatest: "2.5.0",
            verifiedAt: "2026-12-17",
            budgetDays: 14,
            why: "MCP v2 server SDK",
        },
    ],
    watchedStandards: {
        orgs: [{ org: "modelcontextprotocol", repoPrefix: "ext-", why: "watch all ext-* repos" }],
        sepTracker: {
            repo: "modelcontextprotocol/modelcontextprotocol",
            labels: ["final", "accepted"],
            minNumber: 2100,
            why: "watch all MCP v2 SEPs",
        },
        repos: [
            {
                id: "ext-tasks",
                family: "MCP",
                name: "MCP Tasks",
                repo: "modelcontextprotocol/ext-tasks",
                track: "branch",
                ref: "main",
                pinned: "09781e83a0ff0367b7df591ceb21ad9562d0e229",
                disposition: "adopted",
                specTags: ["mcp-tasks"],
                testWitness: "plurnk-mcp/src/McpServerModule.test.ts",
                verifiedAt: "2026-12-17",
                budgetDays: 14,
            },
            {
                id: "ext-events",
                family: "MCP",
                name: "MCP Events",
                repo: "modelcontextprotocol/ext-events",
                track: "branch",
                ref: "main",
                pinned: "537c03d0815f422ce2b347651185164d53abbd32",
                disposition: "implementing",
                issue: "https://repo.possumtech.com/plurnk/plurnk-service/issues/1785",
                verifiedAt: "2026-12-17",
                budgetDays: 14,
            },
            {
                id: "ext-apps",
                family: "MCP",
                name: "MCP Apps",
                repo: "modelcontextprotocol/ext-apps",
                track: "branch",
                ref: "main",
                pinned: "7ddbd2d16feb3ed9150b58e02dbc19bb36f069b0",
                disposition: "excluded",
                rationale: "Headless VM",
                reevaluateOn: "Non-DOM Apps projection",
                verifiedAt: "2026-12-17",
                budgetDays: 14,
            },
            {
                id: "acp-v2",
                family: "ACP",
                name: "ACP v2",
                repo: "agentclientprotocol/agent-client-protocol",
                track: "tagPrefix",
                tagPrefix: "schema-v2.",
                pinned: "schema-v2.0.0-beta.8",
                disposition: "implementing",
                issue: "https://repo.possumtech.com/plurnk/plurnk-service/issues/1786",
                verifiedAt: "2026-12-17",
                budgetDays: 14,
            },
        ],
        seps: [
            {
                number: 2663,
                title: "Tasks Extension",
                status: "final",
                disposition: "adopted",
                specTags: ["mcp-tasks"],
                testWitness: "plurnk-mcp/src/McpServerModule.test.ts",
                verifiedAt: "2026-12-17",
                budgetDays: 14,
            },
        ],
        ...overrides,
    },
});

test("{§standards-watcher} evaluateStandardsLocal enforces schema, freshness budgets, and disposition proof witnesses", async () => {
    const tags = new Set(["mcp-tasks"]);
    const okFiles = async () => true;
    const now = Date.parse("2026-12-20T00:00:00Z");

    assert.deepEqual(
        await evaluateStandardsLocal({ policy: makePolicy(), declaredSpecTags: tags, fileExists: okFiles, nowMs: now }),
        [],
    );

    const expiredNow = Date.parse("2027-01-15T00:00:00Z");
    const staleViolations = await evaluateStandardsLocal({
        policy: makePolicy(),
        declaredSpecTags: tags,
        fileExists: okFiles,
        nowMs: expiredNow,
    });
    assert.ok(staleViolations.some((v) => v.includes("ext-tasks") && v.includes("budget: 14d")));

    const badWitnessPolicy = makePolicy({
        repos: [
            {
                id: "broken-adopted",
                family: "MCP",
                name: "Broken Adopted",
                repo: "modelcontextprotocol/ext-broken",
                track: "branch",
                ref: "main",
                pinned: "09781e83a0ff0367b7df591ceb21ad9562d0e229",
                disposition: "adopted",
                specTags: ["nonexistent-tag"],
                testWitness: "missing/file.test.ts",
                verifiedAt: "2026-12-17",
                budgetDays: 14,
            },
            {
                id: "broken-impl",
                family: "MCP",
                name: "Broken Implementing",
                repo: "modelcontextprotocol/ext-impl",
                track: "branch",
                ref: "main",
                pinned: "not-a-sha",
                disposition: "implementing",
                issue: "#663",
                verifiedAt: "2026-12-17",
                budgetDays: 14,
            },
            {
                id: "broken-excluded",
                family: "MCP",
                name: "Broken Excluded",
                repo: "modelcontextprotocol/ext-excl",
                track: "tagPrefix",
                tagPrefix: "schema-v2.",
                pinned: "v1.0.0",
                disposition: "excluded",
                rationale: "",
                reevaluateOn: "",
                verifiedAt: "2026-12-17",
                budgetDays: 14,
            },
        ],
    });
    const witnessViolations = await evaluateStandardsLocal({
        policy: badWitnessPolicy,
        declaredSpecTags: tags,
        fileExists: async () => false,
        nowMs: now,
    });
    assert.ok(witnessViolations.some((v) => v.includes("nonexistent-tag")));
    assert.ok(witnessViolations.some((v) => v.includes("missing/file.test.ts")));
    assert.ok(witnessViolations.some((v) => v.includes("40-hex commit SHA")));
    assert.ok(witnessViolations.some((v) => v.includes("canonical Forge issue URL")));
    assert.ok(witnessViolations.some((v) => v.includes("must start with 'schema-v2.'")));
    assert.ok(witnessViolations.some((v) => v.includes("non-empty rationale")));
    assert.ok(witnessViolations.some((v) => v.includes("non-empty reevaluateOn")));
});

test("{§standards-watcher} evaluateStandardsDrift flags unclassified ext-* repos, unclassified SEPs, and upstream SHA/tag drift", () => {
    const policy = makePolicy();
    const clean = evaluateStandardsDrift({
        watchedStandards: policy.watchedStandards,
        upstreamOrgRepos: {
            "modelcontextprotocol/ext-": [
                "modelcontextprotocol/ext-apps",
                "modelcontextprotocol/ext-events",
                "modelcontextprotocol/ext-tasks",
            ],
        },
        upstreamPins: {
            "ext-tasks": "09781e83a0ff0367b7df591ceb21ad9562d0e229",
            "ext-events": "537c03d0815f422ce2b347651185164d53abbd32",
            "ext-apps": "7ddbd2d16feb3ed9150b58e02dbc19bb36f069b0",
            "acp-v2": "schema-v2.0.0-beta.8",
        },
        upstreamSeps: [
            { number: 985, title: "Old SEP below minNumber", status: "final" },
            { number: 2663, title: "Tasks Extension", status: "final" },
        ],
    });
    assert.deepEqual(clean, []);

    const drifted = evaluateStandardsDrift({
        watchedStandards: policy.watchedStandards,
        upstreamOrgRepos: {
            "modelcontextprotocol/ext-": [
                "modelcontextprotocol/ext-apps",
                "modelcontextprotocol/ext-events",
                "modelcontextprotocol/ext-tasks",
                "modelcontextprotocol/ext-new-thing",
            ],
        },
        upstreamPins: {
            "ext-events": "ffffffffffffffffffffffffffffffffffffffff",
            "acp-v2": "schema-v2.0.0-beta.9",
        },
        upstreamSeps: [
            { number: 2663, title: "Tasks Extension", status: "final" },
            { number: 3999, title: "Brand New Final SEP", status: "final" },
        ],
    });
    assert.equal(drifted.length, 4);
    assert.ok(drifted.some((v) => v.includes("modelcontextprotocol/ext-new-thing")));
    assert.ok(drifted.some((v) => v.includes("ext-events") && v.includes("ffffffff")));
    assert.ok(drifted.some((v) => v.includes("acp-v2") && v.includes("schema-v2.0.0-beta.9")));
    assert.ok(drifted.some((v) => v.includes("SEP-3999")));
});

test("{§standards-watcher} committed deps-waivers.json and STANDARDS.md stay valid and synchronized", async () => {
    const policy = JSON.parse(await readFile(path.join(rootDir, "deps-waivers.json"), "utf8"));
    const declaredSpecTags = await collectDeclaredSpecTags(rootDir);
    const localViolations = await evaluateStandardsLocal({
        policy,
        declaredSpecTags,
        fileExists: async (rel) => {
            try {
                await readFile(path.join(rootDir, rel));
                return true;
            } catch {
                return false;
            }
        },
    });
    assert.deepEqual(localViolations, []);
    const expected = renderStandardsMarkdown(policy);
    const actual = await readFile(path.join(rootDir, "STANDARDS.md"), "utf8");
    assert.equal(actual, expected, "STANDARDS.md must match deps-waivers.json (run npm run standards:write)");
});
