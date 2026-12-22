// {§release-finalization} {§release-candidate-graph}: downstream distribution recipe synchronization
// and live registry drift verification across sibling `homebrew-tap` and `plurnk-omarchy` checkouts.
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { canonicalForgeOrigin } from "./release-authority.mjs";

const CLI_REGISTRY_BASE = "https://registry.npmjs.org/@plurnk/plurnk";
const SEMVER_RE = /^\d+\.\d+\.\d+$/u;

const verifyCliTarball = (bytes, dist) => {
    if (typeof dist?.shasum === "string" && dist.shasum.length > 0) {
        const actualSha1 = createHash("sha1").update(bytes).digest("hex");
        if (actualSha1 !== dist.shasum) {
            throw new Error(`@plurnk/plurnk tarball SHA-1 mismatch: expected ${dist.shasum}, got ${actualSha1}`);
        }
    }
    if (typeof dist?.integrity === "string" && dist.integrity.startsWith("sha512-")) {
        const actualIntegrity = `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
        if (actualIntegrity !== dist.integrity) {
            throw new Error(`@plurnk/plurnk tarball SHA-512 mismatch: expected ${dist.integrity}, got ${actualIntegrity}`);
        }
    }
    return createHash("sha256").update(bytes).digest("hex");
};

export const fetchPublishedCliTarballMeta = async (selector = "latest", fetchImpl = fetch) => {
    const metaRes = await fetchImpl(`${CLI_REGISTRY_BASE}/${encodeURIComponent(selector)}`);
    if (!metaRes.ok) {
        throw new Error(`registry metadata request failed (${metaRes.status}) for @plurnk/plurnk@${selector}`);
    }
    const manifest = await metaRes.json();
    const version = manifest?.version;
    const url = manifest?.dist?.tarball;
    if (typeof version !== "string" || !SEMVER_RE.test(version)) {
        throw new Error(`unexpected @plurnk/plurnk registry version: ${String(version)}`);
    }
    if (typeof url !== "string" || url.length === 0) {
        throw new Error(`@plurnk/plurnk@${version} registry metadata lacks dist.tarball`);
    }
    const tgzRes = await fetchImpl(url);
    if (!tgzRes.ok) {
        throw new Error(`@plurnk/plurnk@${version} tarball download failed (${tgzRes.status}): ${url}`);
    }
    const bytes = Buffer.from(await tgzRes.arrayBuffer());
    const sha256 = verifyCliTarball(bytes, manifest.dist);
    return { version, url, sha256 };
};

export const inspectDistroPinStatus = async ({
    homebrewRoot = null,
    omarchyRoot = null,
    expectedVersion,
    expectedSha256,
}) => {
    const violations = [];
    const checkedRepos = [];

    const formulaPath = homebrewRoot ? path.join(homebrewRoot, "Formula", "plurnk.rb") : null;
    if (formulaPath && existsSync(formulaPath)) {
        checkedRepos.push("homebrew-tap");
        const formula = await readFile(formulaPath, "utf8");
        const urlVer = /^\s*url "https:\/\/registry\.npmjs\.org\/@plurnk\/plurnk\/-\/plurnk-([^"]+)\.tgz"$/mu.exec(formula)?.[1] ?? "missing";
        const sha = /^\s*sha256 "([0-9a-f]{64})"$/mu.exec(formula)?.[1] ?? "missing";
        if (urlVer !== expectedVersion) {
            violations.push(`homebrew-tap/Formula/plurnk.rb: version ${urlVer} → npm ${expectedVersion}`);
        } else if (sha !== expectedSha256) {
            violations.push(`homebrew-tap/Formula/plurnk.rb: sha256 ${sha} ≠ npm ${expectedSha256}`);
        }
    }

    const omarchyManifest = omarchyRoot ? path.join(omarchyRoot, "manifest.json") : null;
    if (omarchyRoot && omarchyManifest && existsSync(omarchyManifest)) {
        checkedRepos.push("plurnk-omarchy");
        const pkgbuilds = [
            "packaging/omarchy-pkgs/pkgbuilds/plurnk/PKGBUILD",
            "packaging/aur/plurnk-bin/PKGBUILD",
        ];
        for (const rel of pkgbuilds) {
            const full = path.join(omarchyRoot, rel);
            if (!existsSync(full)) {
                violations.push(`plurnk-omarchy/${rel}: missing packaging recipe`);
                continue;
            }
            const raw = await readFile(full, "utf8");
            const ver = /^pkgver=(\S+)$/mu.exec(raw)?.[1] ?? "missing";
            const sha = /^sha256sums=\('([0-9a-f]{64})'\)$/mu.exec(raw)?.[1] ?? "missing";
            if (ver !== expectedVersion) {
                violations.push(`plurnk-omarchy/${rel}: pkgver ${ver} → npm ${expectedVersion}`);
            } else if (sha !== expectedSha256) {
                violations.push(`plurnk-omarchy/${rel}: sha256sums ${sha} ≠ npm ${expectedSha256}`);
            }
        }
        const srcinfoRel = "packaging/aur/plurnk-bin/.SRCINFO";
        const srcinfoFull = path.join(omarchyRoot, srcinfoRel);
        if (!existsSync(srcinfoFull)) {
            violations.push(`plurnk-omarchy/${srcinfoRel}: missing .SRCINFO`);
        } else {
            const raw = await readFile(srcinfoFull, "utf8");
            const ver = /^\tpkgver = (\S+)$/mu.exec(raw)?.[1] ?? "missing";
            const providesVer = /^\tprovides = plurnk=(\S+)$/mu.exec(raw)?.[1] ?? "missing";
            const sha = /^\tsha256sums = ([0-9a-f]{64})$/mu.exec(raw)?.[1] ?? "missing";
            if (ver !== expectedVersion || providesVer !== expectedVersion) {
                violations.push(`plurnk-omarchy/${srcinfoRel}: pkgver ${ver} (provides ${providesVer}) → npm ${expectedVersion}`);
            } else if (sha !== expectedSha256) {
                violations.push(`plurnk-omarchy/${srcinfoRel}: sha256sums ${sha} ≠ npm ${expectedSha256}`);
            }
        }
    }

    return { checkedRepos, violations };
};

export const checkDistributionDrift = async ({
    monorepoRoot = process.cwd(),
    fetchImpl = fetch,
} = {}) => {
    const parent = path.resolve(monorepoRoot, "..");
    const homebrewRoot = path.join(parent, "homebrew-tap");
    const omarchyRoot = path.join(parent, "plurnk-omarchy");
    if (
        !existsSync(path.join(homebrewRoot, "Formula", "plurnk.rb"))
        && !existsSync(path.join(omarchyRoot, "manifest.json"))
    ) {
        return { checkedRepos: [], violations: [] };
    }
    const { version, sha256 } = await fetchPublishedCliTarballMeta("latest", fetchImpl);
    return inspectDistroPinStatus({
        homebrewRoot,
        omarchyRoot,
        expectedVersion: version,
        expectedSha256: sha256,
    });
};

const syncOneDistroRepo = async ({
    repo,
    targetRoot,
    version,
    sha256,
    isPresent,
    inspectSingle,
    updateCmd,
    verifyCmd,
    ownedFiles,
    commitSubject,
    run,
}) => {
    if (!isPresent()) return null;

    const origin = (await run("git", ["remote", "get-url", "origin"], targetRoot)).trim();
    const expectedOrigin = canonicalForgeOrigin(repo);
    const expectedHttps = `https://github.com/plurnk/${repo}.git`;
    if (origin !== expectedOrigin && origin !== expectedHttps) {
        throw new Error(`${repo}: noncanonical origin ${origin} (expected ${expectedOrigin})`);
    }
    const dirty = (await run("git", ["status", "--porcelain"], targetRoot)).trim();
    if (dirty !== "") {
        throw new Error(`${repo}: working tree is dirty; commit or stash changes before release:finalize`);
    }
    const currentBranch = (await run("git", ["branch", "--show-current"], targetRoot)).trim();
    if (currentBranch !== "main") {
        throw new Error(`${repo}: expected checkout on 'main', found '${currentBranch}'`);
    }

    await run("git", ["fetch", "origin"], targetRoot);
    await run("git", ["merge", "--ff-only", "origin/main"], targetRoot);

    const before = await inspectSingle();
    if (before.violations.length === 0) {
        return { repo, version, updated: false };
    }

    const branch = `chore/release-${version.replaceAll(".", "-")}`;
    await run("git", ["checkout", "-B", branch], targetRoot);
    try {
        await run(updateCmd[0], updateCmd[1], targetRoot);
        await run(verifyCmd[0], verifyCmd[1], targetRoot);
        const after = await inspectSingle();
        if (after.violations.length > 0) {
            throw new Error(`${repo}: updater left recipe drift: ${after.violations.join("; ")}`);
        }
        await run("git", ["add", "--", ...ownedFiles], targetRoot);
        await run("git", ["commit", "-S", "-m", commitSubject], targetRoot);
        await run("git", ["checkout", "main"], targetRoot);
        await run("git", ["merge", "--no-ff", "-S", "-m", `Merge branch '${branch}'`], targetRoot);
        await run("git", ["branch", "-d", branch], targetRoot);
    } catch (error) {
        await run("git", ["checkout", "main"], targetRoot).catch(() => {});
        throw error;
    }

    await run("git", ["push", "origin", "main"], targetRoot);
    let hasGitea = false;
    try {
        const giteaUrl = (await run("git", ["remote", "get-url", "gitea"], targetRoot)).trim();
        hasGitea = giteaUrl.length > 0;
    } catch {
        hasGitea = false;
    }
    if (hasGitea) {
        await run("git", ["push", "--no-verify", "gitea", "origin/main:refs/heads/main"], targetRoot);
    }
    return { repo, version, sha256, updated: true };
};

export const publishCandidateDistro = async (
    packages,
    {
        run,
        monorepoRoot = process.cwd(),
        fetchImpl = fetch,
    },
) => {
    const cli = packages.find((item) => item.repo === "plurnk" && item.name === "@plurnk/plurnk");
    if (!cli) return [];

    const { version, sha256 } = await fetchPublishedCliTarballMeta(cli.version, fetchImpl);
    const parent = path.resolve(path.dirname(cli.root ?? monorepoRoot));
    const homebrewRoot = path.join(parent, "homebrew-tap");
    const omarchyRoot = path.join(parent, "plurnk-omarchy");

    const results = [];
    const tapResult = await syncOneDistroRepo({
        repo: "homebrew-tap",
        targetRoot: homebrewRoot,
        version,
        sha256,
        isPresent: () => existsSync(path.join(homebrewRoot, "Formula", "plurnk.rb")),
        inspectSingle: () => inspectDistroPinStatus({
            homebrewRoot,
            omarchyRoot: null,
            expectedVersion: version,
            expectedSha256: sha256,
        }),
        updateCmd: ["node", ["scripts/update-formula.mjs", version]],
        verifyCmd: ["npm", ["test"]],
        ownedFiles: ["Formula/plurnk.rb"],
        commitSubject: `chore(formula): bump plurnk to ${version}`,
        run,
    });
    if (tapResult !== null) results.push(tapResult);

    const omarchyResult = await syncOneDistroRepo({
        repo: "plurnk-omarchy",
        targetRoot: omarchyRoot,
        version,
        sha256,
        isPresent: () => existsSync(path.join(omarchyRoot, "manifest.json")),
        inspectSingle: () => inspectDistroPinStatus({
            homebrewRoot: null,
            omarchyRoot,
            expectedVersion: version,
            expectedSha256: sha256,
        }),
        updateCmd: ["node", ["scripts/update-pkgbuilds.mjs", version]],
        verifyCmd: ["./scripts/check.sh", []],
        ownedFiles: [
            "packaging/aur/plurnk-bin/.SRCINFO",
            "packaging/aur/plurnk-bin/PKGBUILD",
            "packaging/omarchy-pkgs/pkgbuilds/plurnk/PKGBUILD",
        ],
        commitSubject: `chore(packaging): bump plurnk recipes to ${version}`,
        run,
    });
    if (omarchyResult !== null) results.push(omarchyResult);

    return results;
};
