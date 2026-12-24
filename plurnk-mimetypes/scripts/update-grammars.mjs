#!/usr/bin/env node
// Coordinated grammar maintenance for {§mimetype-grammar-packages}.
import { execFile } from "node:child_process";
import { access, readFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs, promisify } from "node:util";
import { fileURLToPath, pathToFileURL } from "node:url";
import { usage } from "../../scripts/lib/usage.mjs";

usage(import.meta, `
usage: npm run grammars:check | npm run grammars:update -- --issue <N>   (from plurnk-mimetypes)
Coordinated grammar package maintenance ({§mimetype-grammar-packages}) over the consolidated plurnk-mimetypes-extra checkout: check reports what an update would change; update advances every behind grammar on one topic branch, commits them signed against one plurnk-mimetypes-extra issue, and pushes the branch to the canonical Gitea origin.
Reads: --grammars-root or PLURNK_MIMETYPES_GRAMMARS_ROOT (default: the sibling plurnk-mimetypes-extra checkout) and the grammar sources.
Writes: with update, the grammar workspaces, the checkout's lockfile, one signed commit, and its pushed topic branch.
`);

const execFileAsync = promisify(execFile);
const PACKAGE_PREFIX = "@plurnk/plurnk-mimetypes-grammar-";
const DIRECTORY_PREFIX = "plurnk-mimetypes-grammar-";
const GRAMMARS_REPOSITORY = "plurnk-mimetypes-extra";
const CANONICAL_ORIGIN = `ssh://git@ssh.possumtech.com/plurnk/${GRAMMARS_REPOSITORY}.git`;

const invariant = (condition, message) => {
    if (!condition) throw new Error(message);
};

const readJson = async (filename) => JSON.parse(await readFile(filename, "utf8"));

const defaultRun = async (command, args, cwd) => {
    try {
        const { stdout, stderr } = await execFileAsync(command, args, {
            cwd,
            encoding: "utf8",
        });
        return { stdout, stderr };
    } catch (cause) {
        throw new Error(
            `${command} ${args.join(" ")} failed in ${cwd}`,
            { cause },
        );
    }
};

export const expectedGrammarPackages = (manifest, only) => {
    const expected = Object.keys(manifest.devDependencies ?? {})
        .filter((name) => name.startsWith(PACKAGE_PREFIX))
        .map((name) => name.slice(PACKAGE_PREFIX.length))
        .filter((slug) => only === undefined || slug === only)
        .toSorted();
    invariant(expected.length > 0, only === undefined
        ? "framework declares no grammar package devDependencies"
        : `unknown grammar slug: ${only}`);
    return expected;
};

export const resolveGrammarPackages = async ({ frameworkRoot, grammarsRoot, only }) => {
    const manifest = await readJson(path.join(frameworkRoot, "package.json"));
    const expected = expectedGrammarPackages(manifest, only);
    const grammars = expected.map((slug) => ({
        slug,
        directory: path.join(grammarsRoot, `${DIRECTORY_PREFIX}${slug}`),
    }));
    const missing = [];
    for (const grammar of grammars) {
        try {
            await access(path.join(grammar.directory, "package.json"));
        } catch {
            missing.push(grammar.slug);
        }
    }
    invariant(missing.length === 0, `missing grammar package checkouts: ${missing.join(", ")}`);
    return grammars;
};

const checkIdentity = async (run, directory) => {
    const [{ stdout: author }, { stdout: email }] = await Promise.all([
        run("git", ["var", "GIT_AUTHOR_IDENT"], directory),
        run("git", ["config", "user.email"], directory),
    ]);
    // The identity is the checkout's to configure; the procedure requires only that one
    // exists and can sign, because the commit it creates is signed.
    invariant(author.trim() !== "", `${path.basename(directory)}: no Git author is configured`);
    invariant(email.trim() !== "", `${path.basename(directory)}: Git signer identity is unavailable`);
};

// One admission for the consolidated checkout that holds every grammar workspace.
const admitRepositoryForUpdate = async (run, root, issue) => {
    const [{ stdout: status }, { stdout: branch }, { stdout: remote }, { stdout: head }, { stdout: upstream }] = await Promise.all([
        run("git", ["status", "--porcelain"], root),
        run("git", ["branch", "--show-current"], root),
        run("git", ["remote", "get-url", "origin"], root),
        run("git", ["rev-parse", "HEAD"], root),
        run("git", ["rev-parse", "origin/main"], root),
    ]);
    invariant(status === "", `${GRAMMARS_REPOSITORY}: checkout is dirty`);
    invariant(branch.trim() === "main", `${GRAMMARS_REPOSITORY}: expected main, found ${branch.trim() || "detached HEAD"}`);
    invariant(remote.trim() === CANONICAL_ORIGIN, `${GRAMMARS_REPOSITORY}: origin is not the canonical Gitea repository`);
    invariant(head.trim() === upstream.trim(), `${GRAMMARS_REPOSITORY}: main does not equal origin/main`);
    await checkIdentity(run, root);
    return `chore/grammar-upstream-${issue}`;
};

const parseIssue = (issue) => {
    const number = typeof issue === "string" && /^[1-9]\d*$/u.test(issue) ? Number(issue) : issue;
    invariant(Number.isSafeInteger(number) && number > 0,
        `update requires --issue with a positive ${GRAMMARS_REPOSITORY} issue number`);
    return number;
};

const probeGrammar = async (run, grammar) => {
    const { stdout } = await run("node", ["scripts/update-pin.mjs", "--check"], grammar.directory);
    const bump = stdout.match(/^BUMP .*/m)?.[0];
    if (bump !== undefined) return { ...grammar, state: "behind", note: bump };
    invariant(/up to date|no stable release tags upstream/i.test(stdout),
        `${grammar.slug}: update-pin probe returned no recognized verdict`);
    return { ...grammar, state: "current" };
};

// Every behind grammar advances on one branch; one signed commit carries them all.
const updateGrammars = async (run, root, behind, issue) => {
    const branch = await admitRepositoryForUpdate(run, root, issue);
    await run("git", ["switch", "-c", branch], root);
    const updated = [];
    try {
        for (const grammar of behind) {
            await run("node", ["scripts/update-pin.mjs"], grammar.directory);
            await run("npm", ["run", "build:wasm"], grammar.directory);
            await run("npm", ["run", "verify:wasm"], grammar.directory);
            await run("npm", ["version", "patch", "--no-git-tag-version"], grammar.directory);
            const manifest = await readJson(path.join(grammar.directory, "package.json"));
            updated.push({ ...grammar, state: "pushed", note: `${manifest.version} on ${branch}` });
        }
        const paths = behind.map(({ directory }) => path.relative(root, directory));
        await run("git", ["add", "--", ...paths, "package-lock.json"], root);
        await run("git", ["commit", "-S", "-m", `chore(grammar): update upstream pins (#${issue})`], root);
        await run("git", ["push", "--set-upstream", "origin", branch], root);
    } catch (cause) {
        throw new Error(`${GRAMMARS_REPOSITORY}: update stopped on ${branch}`, { cause });
    }
    return updated;
};

export const runGrammarLifecycle = async ({
    check,
    grammarsRoot,
    frameworkRoot,
    issue,
    only,
    run = defaultRun,
}) => {
    const grammars = await resolveGrammarPackages({ frameworkRoot, grammarsRoot, only });
    const probes = [];
    for (const grammar of grammars) probes.push(await probeGrammar(run, grammar));
    if (check) return probes;

    const behind = probes.filter(({ state }) => state === "behind");
    if (behind.length === 0) return probes;
    const updated = await updateGrammars(run, grammarsRoot, behind, parseIssue(issue));
    return [...probes.filter(({ state }) => state === "current"), ...updated]
        .toSorted((left, right) => left.slug.localeCompare(right.slug));
};

const main = async () => {
    const { values } = parseArgs({
        options: {
            check: { type: "boolean", default: false },
            "grammars-root": { type: "string" },
            issue: { type: "string" },
            only: { type: "string" },
        },
    });
    const here = path.dirname(fileURLToPath(import.meta.url));
    const frameworkRoot = path.resolve(here, "..");
    const grammarsRoot = path.resolve(values["grammars-root"]
        ?? process.env.PLURNK_MIMETYPES_GRAMMARS_ROOT
        ?? path.join(frameworkRoot, "..", "..", GRAMMARS_REPOSITORY));
    const results = await runGrammarLifecycle({
        check: values.check,
        grammarsRoot,
        frameworkRoot,
        issue: values.issue,
        only: values.only,
    });
    console.log(`${values.check ? "CHECK" : "UPDATE"} — ${results.length} grammar packages under ${grammarsRoot}`);
    for (const result of results) {
        console.log(`  ${result.state.padEnd(8)} ${result.slug}${result.note === undefined ? "" : `  ${result.note}`}`);
    }
};

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
    await main();
}
