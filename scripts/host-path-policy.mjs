import { readdir, readFile } from "node:fs/promises";
import { extname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { usage } from "./lib/usage.mjs";

usage(import.meta, `
usage: node scripts/host-path-policy.mjs   (a step of npm run root:lint)
Every daemon host path is formed in HostPaths.ts and the benchmark home in benchmarks-root.mjs ({§test-artifact-retention}); no other source spells one.
Reads: every tracked text source.
Writes: violations to stdout; exit 1 on any.
`);

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const IGNORED_DIRECTORIES = new Set([".git", ".tmp", "coverage", "dist", "node_modules"]);
const TEXT_EXTENSIONS = new Set([".cjs", ".js", ".json", ".md", ".mjs", ".sh", ".ts"]);
const PATH_OWNER = "plurnk-core/src/config/HostPaths.ts";
// {§test-artifact-retention} — the benchmark home is an evidence location, not a daemon host path,
// and the candidate launcher ({§share}) must resolve it without TypeScript: its
// one resolver forms exactly one path, `~/benchmarks`, and is the one other owner.
const BENCHMARK_HOME_OWNER = "scripts/lib/benchmarks-root.mjs";
const OWNERS = new Set([PATH_OWNER, BENCHMARK_HOME_OWNER]);
const UPSTREAM_FIXTURES = new Set(["plurnk-parser/test/fixtures/wpt-url/urltestdata.json"]);
const SYNTHETIC_TEST_USERS = new Set([
    "ada",
    "alice",
    "bob",
    "example",
    "me",
    "op",
    "operator",
    "tester",
    "tester2",
    "testerx",
    "u",
    "x",
]);
const LITERAL_HOME_RE = /\/(?:home|Users)\/([A-Za-z0-9][A-Za-z0-9._-]*)(?=\/|["'`\s,;)}\]]|$)/gu;

const isTest = (name) => /(?:^|\/)(?:test|tests)\//u.test(name) || /\.test\.[^.]+$/u.test(name);

export const hostPathViolations = (sources) => {
    const violations = [];
    for (const { name, content } of sources) {
        const testFile = isTest(name);
        if (!testFile && !OWNERS.has(name) && /\b(?:join|resolve)\(\s*homedir\(\)/u.test(content)) {
            violations.push(`${name}: reconstructs a host path from homedir() outside ${PATH_OWNER} or ${BENCHMARK_HOME_OWNER}`);
        }
        if (UPSTREAM_FIXTURES.has(name)) continue;
        const disallowed = new Set();
        for (const match of content.matchAll(LITERAL_HOME_RE)) {
            const account = match[1];
            if (!testFile || !SYNTHETIC_TEST_USERS.has(account)) {
                disallowed.add(match[0]);
            }
        }
        if (disallowed.size > 0) {
            violations.push(`${name}: spells literal host home path(s) ${[...disallowed].toSorted().join(", ")}`);
        }
    }
    return violations;
};

const filesUnder = async (directory) => {
    const files = [];
    for (const entry of await readdir(directory, { withFileTypes: true })) {
        if (entry.isDirectory()) {
            if (!IGNORED_DIRECTORIES.has(entry.name)) files.push(...await filesUnder(join(directory, entry.name)));
        } else if (entry.name !== "package-lock.json" && TEXT_EXTENSIONS.has(extname(entry.name))) {
            files.push(join(directory, entry.name));
        }
    }
    return files;
};

if (import.meta.main) {
    const files = await filesUnder(ROOT);
    const sources = await Promise.all(files.map(async (file) => ({
        name: relative(ROOT, file),
        content: await readFile(file, "utf8"),
    })));
    const violations = hostPathViolations(sources);
    if (violations.length > 0) {
        process.stderr.write(`Host path policy violations:\n  ${violations.join("\n  ")}\n`);
        process.exit(1);
    }
    process.stdout.write("host path policy OK\n");
}
