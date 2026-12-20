// {§lint-gate} — Cross-package copy-paste gate: jscpd over every workspace's runtime source,
// failing on any cross-package clone pair (>= 50 tokens).
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { usage } from "../lib/usage.mjs";

usage(import.meta, `
usage: npm run audit:clones   (gated in npm test)
Cross-package copy-paste gate: jscpd over every workspace's runtime source, cross-package pairs only ({§lint-gate}).
Reads: plurnk-*/src.
Writes: the report to stdout; exit 1 if any cross-package clone pair (>= 50 tokens) is found.
`);

const MAX_CROSS_PACKAGE_CLONES = 0;

export const inspectClones = async (root, jscpdBin = join(resolve(import.meta.dirname, "../.."), "node_modules/.bin/jscpd")) => {
    const packageOf = (file) => file.split("/")[0];
    const output = await mkdtemp(join(tmpdir(), "plurnk-clones-"));
    try {
        await promisify(execFile)(jscpdBin, [
            "--min-tokens", "50",
            "--format", "typescript,javascript",
            "--pattern", "plurnk-*/src/**/*.{ts,mts,js,mjs}",
            "--ignore", "**/node_modules/**,**/dist/**,**/test/**,**/*.test.ts,**/generated/**",
            "--reporters", "json",
            "--output", output,
            "--silent",
            root,
        ], { cwd: root, maxBuffer: 64 * 1024 * 1024 });
        const { duplicates } = JSON.parse(await readFile(join(output, "jscpd-report.json"), "utf8"));
        const crossPackage = duplicates
            .filter(({ firstFile, secondFile }) => packageOf(firstFile.name) !== packageOf(secondFile.name))
            .toSorted((a, b) => b.lines - a.lines);
        return { crossPackage, total: duplicates.length };
    } finally {
        await rm(output, { recursive: true, force: true });
    }
};

if (import.meta.main) {
    const root = resolve(import.meta.dirname, "../..");
    const { crossPackage, total } = await inspectClones(root);
    const span = ({ name, startLoc, endLoc }) => `${name}:${startLoc.line}-${endLoc.line}`;
    for (const { firstFile, secondFile, lines } of crossPackage) console.log(`${String(lines).padStart(4)} lines  ${span(firstFile)}  ~  ${span(secondFile)}`);
    console.log(`audit:clones — ${crossPackage.length} cross-package clone pair(s) of ${total} total (min 50 tokens)`);
    process.exitCode = crossPackage.length > MAX_CROSS_PACKAGE_CLONES ? 1 : 0;
}
