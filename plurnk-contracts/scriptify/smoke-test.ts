// Pack the complete contracts package, install it into a clean consumer, and
// exercise its singular code entrypoint.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, writeFile, rm, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as SourceContracts from "../src/index.ts";
import { isRecord } from "../src/guards.ts";

const run = promisify(execFile);
// npm exports its config as npm_config_* into lifecycle children — when this smoke runs
// inside `npm publish --workspaces` (prepublishOnly), the inner npm would inherit
// --workspaces/omit and misread the temp consumer. The consumer gets a CLEAN npm env.
const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("npm_")));
const contractsDir = process.cwd();
const expectedRootValues = Object.keys(SourceContracts).toSorted();
const tempDir = await mkdtemp(join(tmpdir(), "plurnk-smoke-"));
let tarballPath: string | undefined;

const cleanup = async (): Promise<void> => {
    if (tarballPath) await rm(tarballPath, { force: true });
    await rm(tempDir, { recursive: true, force: true });
};

try {
    process.stdout.write(`[smoke] packing tarball in ${contractsDir}...\n`);
    // The caller built the candidate before smoke. Re-running prepack here would
    // rebuild the same artifact inside its own verification and compound the
    // generator's lifecycle cost.
    // `--silent` prints the one archive's filename and nothing else, the same on every npm; the JSON
    // envelope changed shape in npm 12 and belongs to the root release scripts' normalizer.
    const { stdout: packOut } = await run("npm", ["pack", "--silent", "--ignore-scripts"], { cwd: contractsDir, env: cleanEnv });
    const tarballName = packOut.trim().split("\n").at(-1) ?? "";
    if (!tarballName.endsWith(".tgz")) throw new Error(`npm pack printed no archive name: ${JSON.stringify(packOut)}`);
    tarballPath = join(contractsDir, tarballName);
    process.stdout.write(`[smoke] tarball: ${tarballName}\n`);

    process.stdout.write(`[smoke] setting up consumer in ${tempDir}...\n`);
    await writeFile(join(tempDir, "package.json"), JSON.stringify({
        name: "plurnk-smoke-consumer",
        version: "0.0.0",
        type: "module",
        private: true,
    }, null, 2) + "\n");

    process.stdout.write(`[smoke] installing tarball...\n`);
    await run("npm", ["install", "--no-package-lock", "--no-audit", "--no-fund", "--silent", tarballPath], { cwd: tempDir, env: cleanEnv });

    // Stale-artifact guard: the shipped dist/schema must mirror source schema/
    // exactly; a deleted schema surviving in dist fails here.
    const sourceSchemas = (await readdir(join(contractsDir, "schema"))).toSorted();
    const shippedSchemas = (await readdir(join(tempDir, "node_modules", "@plurnk", "plurnk-contracts", "dist", "schema"))).toSorted();
    if (JSON.stringify(sourceSchemas) !== JSON.stringify(shippedSchemas)) {
        throw new Error(`dist/schema diverges from schema/: shipped [${shippedSchemas.join(", ")}] vs source [${sourceSchemas.join(", ")}]`);
    }
    process.stdout.write(`[smoke] dist/schema mirrors schema/ (${sourceSchemas.length} files)\n`);

    await writeFile(join(tempDir, "consume.js"), `
import * as Contracts from "@plurnk/plurnk-contracts";
import { BrowserOAuthClient, OIDC_GRANT_STORAGE_KEY } from "@plurnk/plurnk-contracts/oauth";
import { createUnixSocketFetch, extractTarGzStream, packTarGzDirectory } from "@plurnk/plurnk-contracts/port";

if (typeof BrowserOAuthClient !== "function" || OIDC_GRANT_STORAGE_KEY !== "plurnk_oidc_grant") {
    throw new Error("oauth subpath export is broken");
}
if (
    typeof createUnixSocketFetch !== "function"
    || typeof packTarGzDirectory !== "function"
    || typeof extractTarGzStream !== "function"
) {
    throw new Error("port subpath exports are broken");
}

const expectedRootValues = ${JSON.stringify(expectedRootValues)};
const rootValues = Object.keys(Contracts).sort();
if (JSON.stringify(rootValues) !== JSON.stringify(expectedRootValues)) {
    throw new Error("unexpected package-root values: " + JSON.stringify(rootValues));
}

const {
    InvalidOperationResultError,
    PathSyntax,
    PlurnkParseError,
    PLURNK_OPS,
    Problems,
    UNKNOWN_POSITION,
    Validator,
    SESSION_NAME,
} = Contracts;


const problem = Problems.create("smoke", "missing", 404, "Missing.");
Validator.assertOperationResult({ status: 404, problem });
try {
    Validator.assertOperationResult({ status: 400 });
    throw new Error("invalid operation result was accepted");
} catch (error) {
    if (!(error instanceof InvalidOperationResultError)) throw error;
}

if (typeof PlurnkParseError !== "function") throw new Error("PlurnkParseError is not a class");

if (PathSyntax.decodeParens("/draft%281%29") !== "/draft(1)") throw new Error("PathSyntax decode failed");
const escapedTarget = PathSyntax.escapeTarget("https://example.test/x?literal=)&encoded=%29&slash=" + String.fromCharCode(92));
if (escapedTarget !== "https://example.test/x?literal=)&encoded=%29&slash=" + String.fromCharCode(92, 92)
    || PathSyntax.unescapeTarget(escapedTarget) !== "https://example.test/x?literal=)&encoded=%29&slash=" + String.fromCharCode(92)) {
    throw new Error("PathSyntax target escape failed");
}
if (PLURNK_OPS.join(",") !== "find,read,edit,copy,move,send,done,fail,bare,work,fork,kill,note,wait") throw new Error("PLURNK_OPS is not the anchored op set: " + PLURNK_OPS.join(","));
if (!SESSION_NAME.test("session-1")) throw new Error("SESSION_NAME rejects a legal session name");
if (UNKNOWN_POSITION.line !== 0 || UNKNOWN_POSITION.column !== 0 || !Object.isFrozen(UNKNOWN_POSITION)) {
    throw new Error("unknown position sentinel is not intact");
}

console.log("OK: wire contracts are consumable through one installed entrypoint.");
`);

    process.stdout.write(`[smoke] running consume.js...\n`);
    const { stdout: consumeOut, stderr: consumeErr } = await run("node", ["consume.js"], { cwd: tempDir });
    if (consumeErr) process.stderr.write(consumeErr);
    process.stdout.write(consumeOut);

    await cleanup();
    process.stdout.write(`[smoke] PASS\n`);
} catch (e) {
    await cleanup();
    const failure: Readonly<Record<string, unknown>> = isRecord(e) ? e : {};
    process.stderr.write(`[smoke] FAIL: ${e instanceof Error ? e.message : String(e)}\n`);
    if (typeof failure.stdout === "string" && failure.stdout !== "") process.stderr.write(`[stdout] ${failure.stdout}\n`);
    if (typeof failure.stderr === "string" && failure.stderr !== "") process.stderr.write(`[stderr] ${failure.stderr}\n`);
    process.exit(1);
}
