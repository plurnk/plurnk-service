import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { canonicalForgeOrigin } from "./lib/release-authority.mjs";
import { readCandidate, readJson } from "./lib/release-candidate.mjs";
import { viewManifest } from "./lib/npm-json.mjs";
import { publishCandidateDistro } from "./lib/release-distro.mjs";
import { publishCandidateOci } from "./lib/release-oci.mjs";
import { usage } from "./lib/usage.mjs";

usage(import.meta, `
usage: npm run release:finalize -- <artifact-directory>
Creates the tags, signed SHA256SUMS, GitHub release records, GHCR OCI images/features, and sibling distro packaging commits a qualified, published artifact directory is still missing ({§release-finalization}); publishes nothing to the npm registry.
Reads: the retained qualification evidence and the registry's view of each package.
Writes: signed tags on the canonical forge and the mirror, the mirror's main, signed SHA256SUMS, GitHub release records and assets, GHCR OCI packages, and sibling homebrew-tap / plurnk-omarchy updates.
`);

const exec = promisify(execFile);
const output = async (command, args, cwd) => (await exec(command, args, {
    cwd, maxBuffer: 64 * 1024 * 1024,
})).stdout.trim();

export const packageReleaseNotes = async ({ root, packageFile, version, commit }, run = output) => {
    const file = path.join(path.dirname(packageFile), "CHANGELOG.md");
    const lines = (await run("git", ["show", `${commit}:${file}`], root)).split("\n");
    const starts = lines.flatMap((line, index) => line === `## ${version}` ? [index] : []);
    if (starts.length !== 1) throw new Error(`${file}: expected exactly one release section for ${version}`);
    const start = starts[0];
    const next = lines.findIndex((line, index) => index > start && line.startsWith("## "));
    return `${lines.slice(start, next < 0 ? undefined : next).join("\n").trim()}\n`;
};

export const assertReleaseHosting = async (root, repo, run = output) => {
    const origin = await run("git", ["remote", "get-url", "origin"], root);
    if (origin !== canonicalForgeOrigin(repo)) throw new Error(`${repo}: noncanonical release origin ${origin}`);
    const github = await run("git", ["remote", "get-url", "github"], root);
    if (![`git@github.com:plurnk/${repo}.git`, `https://github.com/plurnk/${repo}.git`].includes(github)) {
        throw new Error(`${repo}: unexpected GitHub mirror ${github}`);
    }
    const hosting = JSON.parse(await run("gh", ["api", `repos/plurnk/${repo}`], root));
    if (hosting.permissions?.push !== true) throw new Error(`${repo}: GitHub release write permission unavailable`);
};

const optionalGitConfig = async (root, key, run) => {
    try {
        return (await run("git", ["config", "--get", key], root)).trim();
    } catch {
        return "";
    }
};

export const prepareSignedReleaseAssets = async ({ directory, repo, root, archives }, run = output) => {
    const uniqueArchives = [...new Set(archives)].toSorted();
    if (uniqueArchives.length === 0) return [];
    const entries = new Map();
    let cliArchiveDigest = null;
    let cliArchiveVersion = null;
    for (const archive of uniqueArchives) {
        if (path.basename(archive) !== archive) {
            throw new Error(`${repo}: release archive must be a flat filename, got ${archive}`);
        }
        const bytes = await readFile(path.join(directory, archive));
        const digest = createHash("sha256").update(bytes).digest("hex");
        entries.set(archive, digest);
        if (repo === "plurnk") {
            const match = /^plurnk-plurnk-(.+)\.tgz$/u.exec(archive);
            if (match !== null) {
                cliArchiveVersion = match[1];
                cliArchiveDigest = digest;
            }
        }
    }
    const outDir = path.join(directory, "checksums", repo);
    await mkdir(outDir, { recursive: true });
    const extraAssets = [];
    if (repo === "plurnk" && cliArchiveVersion !== null && cliArchiveDigest !== null) {
        let sourceInstaller = null;
        try {
            sourceInstaller = await readFile(path.join(root, "install.sh"), "utf8");
        } catch (error) {
            if (error?.code !== "ENOENT") throw error;
        }
        if (sourceInstaller !== null) {
            const verRe = /^DEFAULT_PLURNK_VERSION="[^"]*"$/mu;
            const shaRe = /^DEFAULT_PLURNK_SHA256="[^"]*"$/mu;
            if (!verRe.test(sourceInstaller) || !shaRe.test(sourceInstaller)) {
                throw new Error(`${repo}: install.sh is missing DEFAULT_PLURNK_VERSION or DEFAULT_PLURNK_SHA256 stamp anchors`);
            }
            const stamped = sourceInstaller
                .replace(verRe, `DEFAULT_PLURNK_VERSION="${cliArchiveVersion}"`)
                .replace(shaRe, `DEFAULT_PLURNK_SHA256="${cliArchiveDigest}"`);
            const installerPath = path.join(outDir, "install.sh");
            await writeFile(installerPath, stamped, { encoding: "utf8", mode: 0o755 });
            await chmod(installerPath, 0o755);
            const installerDigest = createHash("sha256").update(Buffer.from(stamped, "utf8")).digest("hex");
            entries.set("install.sh", installerDigest);
            extraAssets.push(installerPath);
        }
    }
    const lines = [...entries.entries()]
        .toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([name, digest]) => `${digest}  ${name}`);
    const sumsPath = path.join(outDir, "SHA256SUMS");
    const ascPath = path.join(outDir, "SHA256SUMS.asc");
    await writeFile(sumsPath, `${lines.join("\n")}\n`, "utf8");

    const gpg = (await optionalGitConfig(root, "gpg.program", run)) || "gpg";
    const signingKey = await optionalGitConfig(root, "user.signingkey", run);
    await run(gpg, [
        "--batch",
        "--yes",
        "--armor",
        "--detach-sign",
        ...(signingKey ? ["--local-user", signingKey] : []),
        "--output",
        ascPath,
        sumsPath,
    ], root);
    await run(gpg, ["--verify", ascPath, sumsPath], root);
    return [sumsPath, ascPath, ...extraAssets, ...uniqueArchives.map((archive) => path.join(directory, archive))];
};

// {§release-finalization}: explicit commits come only from the verified train;
// the repair command requires existing tags and never guesses from current HEAD.
export const finalizeRelease = async ({ root, repo, packageFile, version, commit, tagName, record = true, notes, composition, assets = [] }, run = output) => {
    if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error(`invalid release version: ${version}`);
    await assertReleaseHosting(root, repo, run);
    const tag = tagName ?? `v${version}`;
    const git = (...args) => run("git", args, root);
    const hasTag = (await git("tag", "--list", tag)) === tag;
    if (commit === undefined && !hasTag) throw new Error(`${repo}: repair requires an existing signed tag ${tag}`);
    const revision = await git("rev-parse", `${commit ?? tag}^{commit}`);
    const manifest = JSON.parse(await git("show", `${revision}:${packageFile}`));
    if (manifest.version !== version) throw new Error(`${repo}: ${revision} contains ${manifest.version}, not ${version}`);
    const published = viewManifest(await run("npm", ["view", `${manifest.name}@${version}`, "--json"], root));
    if (published.version !== version) throw new Error(`${manifest.name}@${version} is not served`);
    if (published.gitHead !== undefined && published.gitHead !== revision) {
        throw new Error(`${repo}: published gitHead ${published.gitHead} differs from ${revision}`);
    }
    const main = (await git("ls-remote", "origin", "refs/heads/main")).split(/\s/)[0];
    if (!main) throw new Error(`${repo}: origin/main is missing`);
    await git("merge-base", "--is-ancestor", revision, main);
    await git("verify-commit", revision);
    if (hasTag) {
        if (await git("rev-parse", `${tag}^{commit}`) !== revision) throw new Error(`${repo}: conflicting local tag ${tag}`);
    } else {
        // A prior train may have pushed the tag from a different checkout.
        const remote = await git("ls-remote", "origin", `refs/tags/${tag}`);
        if (remote !== "") await git("fetch", "origin", `refs/tags/${tag}:refs/tags/${tag}`);
        else await git("tag", "-s", tag, revision, "-m", `${manifest.name} ${version}`);
        if (await git("rev-parse", `${tag}^{commit}`) !== revision) throw new Error(`${repo}: conflicting fetched tag ${tag}`);
    }
    await git("verify-tag", tag);
    const tagObject = await git("rev-parse", `refs/tags/${tag}`);
    const missingTags = [];
    for (const remote of ["origin", "github"]) {
        const remoteObject = (await git("ls-remote", remote, `refs/tags/${tag}`)).split(/\s/)[0];
        if (remoteObject && remoteObject !== tagObject) throw new Error(`${repo}: conflicting ${remote} tag ${tag}`);
        if (!remoteObject) missingTags.push(remote);
    }
    for (const remote of missingTags) {
        // The canonical push owns verification; the public mirror runs only read-only CI.
        await git("push", ...(remote === "github" ? ["--no-verify"] : []), remote, `refs/tags/${tag}`);
    }
    // {§release-finalization}: the mirror's main carries the release before any record names it. The
    // canonical main holds the revision (checked above); the mirror follows it by fast-forward alone,
    // and one that cannot is a stop, never a force.
    const mirrorMain = (await git("ls-remote", "github", "refs/heads/main")).split(/\s/)[0];
    if (mirrorMain !== main) {
        await git("fetch", "origin", "refs/heads/main");
        await git("push", "--no-verify", "github", `${main}:refs/heads/main`);
        const carried = (await git("ls-remote", "github", "refs/heads/main")).split(/\s/)[0];
        if (carried !== main) throw new Error(`${repo}: GitHub mirror main is ${carried || "missing"} after the push, not ${main}`);
    }
    if (!record) return;

    const releases = JSON.parse(await run("gh", [
        "api", "--paginate", "--slurp", `repos/plurnk/${repo}/releases?per_page=100`,
    ], root)).flat();
    const existing = releases.find((release) => release.tag_name === tag);
    if (existing !== undefined) {
        if (existing.draft || existing.prerelease) throw new Error(`${repo}: ${tag} exists but is not a stable published release`);
        if (assets.length > 0) {
            const uploaded = new Set((existing.assets ?? []).map((asset) => asset?.name).filter((name) => typeof name === "string"));
            const missingAssets = assets.filter((asset) => !uploaded.has(path.basename(asset)));
            if (missingAssets.length > 0) {
                await run("gh", ["release", "upload", tag, "--repo", `plurnk/${repo}`, ...missingAssets], root);
            }
        }
        return;
    }
    const changes = notes ?? await packageReleaseNotes({ root, packageFile, version, commit: revision }, run);
    const body = composition === undefined ? changes : `${changes}\n\n${composition}`;
    await run("gh", [
        "release", "create", tag, ...assets, "--repo", `plurnk/${repo}`, "--verify-tag",
        "--title", `${manifest.name} ${version}`, "--notes", body,
    ], root);
};

export const finalizeCandidate = async (
    { packages },
    directory,
    run = output,
    { publishOci = publishCandidateOci, publishDistro = publishCandidateDistro } = {},
) => {
    // The successful registry-installed verification writes this evidence last.
    const installed = await readJson(path.join(directory, "registry-lock.json"));
    for (const { name, version } of packages) {
        if (installed.packages?.[`node_modules/${name}`]?.version !== version) throw new Error(`${name}@${version}: no successful registry-consumer evidence`);
    }
    const composition = `## Tested composition\n\n| Package | Version | Source |\n| --- | --- | --- |\n${packages.map(({ name, version, repo, commit }) =>
        `| ${name} | ${version} | [${commit.slice(0, 12)}](https://github.com/plurnk/${repo}/commit/${commit}) |`).join("\n")}\n`;
    const service = packages.find(({ name }) => name === "@plurnk/plurnk-service");
    const repoAssets = new Map();
    for (const item of packages) {
        const workspaceModule = path.dirname(item.packageFile) !== "." && item.name !== "@plurnk/plurnk-service";
        const tagName = workspaceModule ? `${item.name}@${item.version}` : `v${item.version}`;
        const record = !(item.repo === "plurnk-service" && workspaceModule && service !== undefined);
        const notes = record ? await packageReleaseNotes(item, run) : undefined;
        let assets = [];
        if (record) {
            if (!repoAssets.has(item.repo)) {
                const archives = packages
                    .filter((pkg) => pkg.repo === item.repo && typeof pkg.archive === "string")
                    .map((pkg) => pkg.archive);
                repoAssets.set(
                    item.repo,
                    await prepareSignedReleaseAssets({ directory, repo: item.repo, root: item.root, archives }, run),
                );
            }
            assets = repoAssets.get(item.repo);
        }
        await finalizeRelease({ ...item, tagName, record, notes, composition, assets }, run);
    }
    await publishOci(packages, { run });
    await publishDistro(packages, { run });
};

if (import.meta.main) {
    const [directory, ...extra] = process.argv.slice(2);
    if (directory === undefined || extra.length !== 0) {
        throw new Error("usage: release-finalize.mjs <qualified-artifact-directory>");
    }
    await finalizeCandidate(await readCandidate(directory), directory);
}
