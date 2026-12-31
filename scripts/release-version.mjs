import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { usage } from "./lib/usage.mjs";

usage(import.meta, `
usage: npm run release:version
Verifies dependency freshness ({§release-candidate-graph}), applies the pending changesets and synchronizes the lockfile ({§package-release-contract}); takes no version argument.
Reads: deps-waivers.json, .changeset/*.md.
Writes: package.json versions and dependency ranges, CHANGELOG.md sections, package-lock.json.
`);

// {§package-release-contract}: Changesets owns version calculation and range updates.
const run = (command, args) => new Promise((accept, reject) => {
    const child = spawn(command, args, { stdio: "inherit" });
    child.once("error", reject);
    child.once("exit", (code) => code === 0 ? accept() : reject(new Error(`${command} exited ${code}`)));
});

if (process.argv.length !== 2) throw new Error("release:version takes no version argument; record package changes with npm run changeset first");
await run(process.execPath, [fileURLToPath(new URL("./deps-preflight.mjs", import.meta.url)), "--universe"]);
await run(process.execPath, [fileURLToPath(new URL("./standards-check.mjs", import.meta.url))]);
await run(process.execPath, [fileURLToPath(import.meta.resolve("@changesets/cli/bin.js")), "version"]);
await run(process.execPath, [fileURLToPath(new URL("./package-provenance.mjs", import.meta.url)), "--write"]);
await run("npm", ["install", "--package-lock-only", "--ignore-scripts", "--no-audit", "--no-fund"]);
