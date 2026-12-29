import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { access, appendFile, chmod, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path, { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import test, { describe, it } from "node:test";
import { releaseNotes } from "./changelog.mjs";
import { watchedDependencyViolations } from "./dependency-policy.mjs";
import { classify, evaluateLocalPolicy, evaluateWatchedFreshness } from "./deps-preflight.mjs";
import { REGISTRY_VISIBILITY_ATTEMPTS, awaitRegistryVersion } from "./lib/registry-visibility.mjs";
import { canonicalForgeOrigin, repositoryAuthorityViolations, repositoryName } from "./lib/release-authority.mjs";
import { packCandidate, readCandidate, writeJson } from "./lib/release-candidate.mjs";
import { auditProduction, verifyConsumer } from "./lib/release-consumer.mjs";
import { probeInstalledDaemon } from "./lib/release-daemon-probe.mjs";
import { candidateGraph, publicationOrder } from "./lib/release-package-graph.mjs";
import { assertPublishedArtifact, publishCandidates, registryPackage } from "./lib/release-registry.mjs";
import { publishDevcontainerFeatureOci, publishServiceOciImage, releaseVersionTags } from "./lib/release-oci.mjs";
import { checkDistributionDrift, fetchPublishedCliTarballMeta, inspectDistroPinStatus, publishCandidateDistro } from "./lib/release-distro.mjs";
import { assertReleaseHosting, finalizeCandidate, finalizeRelease, packageReleaseNotes, prepareSignedReleaseAssets } from "./release-finalize.mjs";

const exec = promisify(execFile);
const cli = fileURLToPath(import.meta.resolve("@changesets/cli/bin.js"));
const repoRoot = fileURLToPath(new URL("../", import.meta.url));
const gatesScript = path.join(import.meta.dirname, "release-gates.mjs");
const daemonFixture = fileURLToPath(new URL("./fixtures/release-daemon.mjs", import.meta.url));
const silent = () => {};

// {§release-finalization}: command-boundary witnesses; no registry or remote writes.
const COMMIT = "a".repeat(40);

test("{§release-finalization} every candidate uses its own versioned changelog at its verified commit", async () => {
    for (const packageFile of ["package.json", "plurnk-core/package.json", "plurnk-meta/package.json"]) {
        const notes = await packageReleaseNotes({ root: "/fixture", packageFile, version: "2.0.0", commit: COMMIT }, async (command, args, cwd) => {
            assert.equal(command, "git");
            assert.deepEqual(args, ["show", `${COMMIT}:${path.join(path.dirname(packageFile), "CHANGELOG.md")}`]);
            assert.equal(cwd, "/fixture");
            return "# Changes\n\n## 2.1.0\n\n- Later.\n\n## 2.0.0\n\n- Independent releases.\n\n## 1.0.0\n\n- Earlier.\n";
        });
        assert.equal(notes, "## 2.0.0\n\n- Independent releases.\n");
    }
});

test("{§release-finalization} missing or ambiguous package release notes fail qualification", async () => {
    const record = { root: "/fixture", packageFile: "package.json", version: "2.0.0", commit: COMMIT };
    for (const changelog of ["## 2.0.01\n", "## 1.0.0\n", "## 2.0.0\nA\n## 2.0.0\nB"]) {
        await assert.rejects(packageReleaseNotes(record, async () => changelog), /exactly one.*2\.0\.0/);
    }
    const failure = new Error("changelog is absent from the verified commit");
    await assert.rejects(packageReleaseNotes(record, async () => { throw failure; }), (cause) => cause === failure);
});

const finalizationFixture = ({ tag = false, release = false, registry = "1.2.3", remoteTag, remoteTags = { origin: remoteTag, github: remoteTag }, permission = true, releaseTag = "v1.2.3", mirrorMain = COMMIT } = {}) => {
    const calls = [];
    const manifest = { name: "@plurnk/plurnk-service", version: "1.2.3" };
    const run = async (command, args) => {
        calls.push([command, ...args]);
        const line = args.join(" ");
        if (command === "npm") return JSON.stringify({ ...manifest, version: registry });
        if (command === "gh") {
            if (args[0] === "api" && !line.includes("/releases")) return JSON.stringify({ permissions: { push: permission } });
            if (args[0] === "api") return JSON.stringify(release ? [{ tag_name: releaseTag, draft: false, prerelease: false }] : []);
            if (args[1] === "create") { release = true; return `https://github.com/plurnk/plurnk-service/releases/tag/${releaseTag}`; }
        }
        if (command === "git") {
            if (line === "remote get-url origin") return "ssh://git@ssh.possumtech.com/plurnk/plurnk-service.git";
            if (line === "remote get-url github") return "git@github.com:plurnk/plurnk-service.git";
            if (args[0] === "show") return JSON.stringify(manifest);
            if (args[0] === "rev-parse") return args[1].endsWith("^{commit}") ? COMMIT : "b".repeat(40);
            if (line === `tag --list ${releaseTag}`) return tag ? releaseTag : "";
            if (args[0] === "ls-remote") {
                if (args.includes("refs/heads/main")) {
                    if (args[1] === "github") return mirrorMain ? `${mirrorMain}\trefs/heads/main` : "";
                    return `${COMMIT}\trefs/heads/main`;
                }
                return remoteTags[args[1]] ? `${remoteTags[args[1]]}\trefs/tags/${releaseTag}` : "";
            }
            if (args[0] === "tag" && args[1] === "-s") { tag = true; return ""; }
            if (args[0] === "fetch") return "";
            if (args[0] === "push") {
                if (args.some((arg) => arg.endsWith(":refs/heads/main"))) { mirrorMain = COMMIT; return ""; }
                remoteTags[args.includes("origin") ? "origin" : "github"] = "b".repeat(40);
                return "";
            }
            if (args[0] === "verify-commit" || args[0] === "verify-tag" || args[0] === "merge-base") return "";
        }
        assert.fail(`unexpected command: ${command} ${line}`);
    };
    return { calls, run, options: { root: "/release-fixture", repo: "plurnk-service", packageFile: "plurnk-core/package.json", version: "1.2.3", commit: COMMIT, notes: "Fixes:\n\n- A verified fix.\n" } };
};

test("{§release-finalization} release hosting refuses missing GitHub write authority before publication", async () => {
    const { run } = finalizationFixture({ permission: false });
    await assert.rejects(assertReleaseHosting("/release-fixture", "plurnk-service", run), /GitHub.*write/);
});

test("{§release-finalization} finalization signs the exact published commit, pushes tags, then creates a verified-tag release", async () => {
    const { calls, run, options } = finalizationFixture();
    await finalizeRelease(options, run);
    const sign = calls.findIndex((c) => c[0] === "git" && c[1] === "tag" && c[2] === "-s");
    assert.ok(sign >= 0);
    assert.ok(calls[sign].includes(COMMIT));
    const origin = calls.findIndex((c) => c.includes("push") && c.includes("origin"));
    const mirror = calls.findIndex((c) => c.includes("push") && c.includes("github"));
    const create = calls.findIndex((c) => c[0] === "gh" && c[2] === "create");
    assert.ok(sign < origin && origin < mirror && mirror < create);
    assert.ok(calls[create].includes("--verify-tag"));
    assert.ok(calls[create].includes(options.notes));
    assert.ok(!calls.some((c) => c[0] === "npm" && c.includes("publish")));
    assert.ok(!calls.some((c) => c.includes("--force")));
});

test("{§release-finalization} finalization brings a stale mirror's main to the canonical main before any record, and leaves a current one alone", async () => {
    for (const mirrorMain of ["e".repeat(40), ""]) {
        const { calls, run, options } = finalizationFixture({ mirrorMain });
        await finalizeRelease(options, run);
        const carry = calls.findIndex((c) => c[0] === "git" && c[1] === "push" && c.includes(`${COMMIT}:refs/heads/main`));
        const create = calls.findIndex((c) => c[0] === "gh" && c[2] === "create");
        assert.ok(carry >= 0 && carry < create, `the mirror is carried before the record (${mirrorMain || "missing"})`);
        assert.deepEqual(calls[carry], ["git", "push", "--no-verify", "github", `${COMMIT}:refs/heads/main`]);
        assert.ok(!calls.some((c) => c.includes("--force")));
    }
    const current = finalizationFixture();
    await finalizeRelease(current.options, current.run);
    assert.ok(!current.calls.some((c) => c[1] === "push" && c.some((arg) => arg.endsWith(":refs/heads/main"))), "a current mirror is not pushed");
});

test("{§release-finalization} a mirror that cannot fast-forward stops publication with no record written", async () => {
    const { calls, run, options } = finalizationFixture({ mirrorMain: "e".repeat(40) });
    await assert.rejects(finalizeRelease(options, async (cmd, args, root) => {
        if (cmd === "git" && args[0] === "push" && args.some((arg) => arg.endsWith(":refs/heads/main"))) throw new Error("rejected: non-fast-forward");
        return run(cmd, args, root);
    }), /non-fast-forward/);
    assert.ok(!calls.some((c) => c[0] === "gh" && c[2] === "create"));
    const silentMirror = finalizationFixture({ mirrorMain: "e".repeat(40) });
    await assert.rejects(finalizeRelease(silentMirror.options, async (cmd, args, root) => {
        if (cmd === "git" && args[0] === "push" && args.some((arg) => arg.endsWith(":refs/heads/main"))) return "";
        return silentMirror.run(cmd, args, root);
    }), /mirror main is/);
    assert.ok(!silentMirror.calls.some((c) => c[0] === "gh" && c[2] === "create"));
});

test("{§release-finalization} repair requires an existing signed tag, not today's HEAD", async () => {
    const missing = finalizationFixture();
    await assert.rejects(finalizeRelease({ ...missing.options, commit: undefined }, missing.run), /existing.*tag/);
    assert.ok(!missing.calls.some((c) => c.includes("push") || c.includes("create")));
    const repair = finalizationFixture({ tag: true });
    await finalizeRelease({ ...repair.options, commit: undefined }, repair.run);
    assert.ok(repair.calls.some((c) => c[1] === "verify-tag"));
    assert.ok(!repair.calls.some((c) => c[1] === "tag" && c[2] === "-s"));
});

test("{§release-finalization} module tags are independent of the product version and can share its release record", async () => {
    for (const record of [false, true]) {
        const releaseTag = "@plurnk/plurnk-otel@1.2.3";
        const { calls, run, options } = finalizationFixture({ releaseTag });
        await finalizeRelease({ ...options, tagName: releaseTag, record, composition: "Tested service: 2.4.0" }, run);
        assert.ok(calls.some((call) => call[0] === "git" && call[1] === "tag" && call[2] === "-s" && call.includes(releaseTag)));
        assert.ok(calls.some((call) => call[1] === "verify-tag" && call[2] === releaseTag));
        const releases = calls.filter((call) => call[0] === "gh" && call[1] === "release" && call[2] === "create");
        assert.equal(releases.length, record ? 1 : 0);
        if (record) {
            assert.ok(releases[0].includes(releaseTag));
            assert.match(releases[0].at(-1), /Tested service: 2.4.0/);
        }
    }
});

test("{§release-finalization} finalizeCandidate tags sub-workspace modules as <package>@<version> and keeps per-package release records outside plurnk-service", async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "plurnk-finalize-extra-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const archive = "plurnk-plurnk-mimetypes-grammar-kotlin-2.0.1.tgz";
    await writeFile(join(dir, archive), "kotlin-wasm-bytes");
    await writeFile(
        join(dir, "registry-lock.json"),
        JSON.stringify({
            packages: {
                "node_modules/@plurnk/plurnk-mimetypes-grammar-kotlin": { version: "2.0.1" },
            },
        }),
    );
    const releaseTag = "@plurnk/plurnk-mimetypes-grammar-kotlin@2.0.1";
    const manifest = { name: "@plurnk/plurnk-mimetypes-grammar-kotlin", version: "2.0.1" };
    const calls = [];
    const run = async (command, args) => {
        calls.push([command, ...args]);
        const line = args.join(" ");
        if (command === "gpg") {
            const outIdx = args.indexOf("--output");
            if (outIdx >= 0) await writeFile(args[outIdx + 1], "-----BEGIN PGP SIGNATURE-----\nstub\n-----END PGP SIGNATURE-----\n");
            return "";
        }
        if (command === "npm") return JSON.stringify(manifest);
        if (command === "gh") {
            if (args[0] === "api" && !line.includes("/releases")) return JSON.stringify({ permissions: { push: true } });
            if (args[0] === "api") return JSON.stringify([]);
            if (args[1] === "create") return `https://github.com/plurnk/plurnk-mimetypes-extra/releases/tag/${releaseTag}`;
        }
        if (command === "git") {
            if (line.startsWith("config --get")) return "";
            if (line === "remote get-url origin") return "ssh://git@ssh.possumtech.com/plurnk/plurnk-mimetypes-extra.git";
            if (line === "remote get-url github") return "git@github.com:plurnk/plurnk-mimetypes-extra.git";
            if (args[0] === "show" && line.endsWith("CHANGELOG.md")) return "# Changelog\n\n## 2.0.1\n\n- Bump pin.\n";
            if (args[0] === "show") return JSON.stringify(manifest);
            if (args[0] === "rev-parse") return args[1].endsWith("^{commit}") ? COMMIT : "b".repeat(40);
            if (line === `tag --list ${releaseTag}`) return "";
            if (args[0] === "ls-remote") {
                if (args.includes("refs/heads/main")) return `${COMMIT}\trefs/heads/main`;
                return "";
            }
            if (args[0] === "tag" || args[0] === "push" || args[0] === "verify-commit" || args[0] === "verify-tag" || args[0] === "merge-base") return "";
        }
        assert.fail(`unexpected command: ${command} ${line}`);
    };
    await finalizeCandidate(
        {
            packages: [
                {
                    root: "/extra",
                    repo: "plurnk-mimetypes-extra",
                    packageFile: "plurnk-mimetypes-grammar-kotlin/package.json",
                    name: "@plurnk/plurnk-mimetypes-grammar-kotlin",
                    version: "2.0.1",
                    commit: COMMIT,
                    archive,
                },
            ],
        },
        dir,
        run,
        { publishOci: async () => {}, publishDistro: async () => {} },
    );
    assert.ok(calls.some((c) => c[0] === "git" && c[1] === "tag" && c[2] === "-s" && c[3] === releaseTag));
    assert.ok(calls.some((c) => c[0] === "gh" && c[1] === "release" && c[2] === "create" && c[3] === releaseTag));
});

test("{§release-finalization} repeating finalization keeps tags and existing release records unchanged", async () => {
    const { run, options, calls } = finalizationFixture();
    await finalizeRelease(options, run);
    calls.length = 0;
    await finalizeRelease(options, run);
    assert.ok(!calls.some((c) => c.includes("push") || c.includes("create") || c.includes("edit") || c.includes("-s")));
});

test("{§release-finalization} repair pushes only missing tags, retaining verification on both remotes", async () => {
    for (const missing of ["origin", "github", undefined]) {
        const remoteTags = { origin: "b".repeat(40), github: "b".repeat(40) };
        if (missing !== undefined) delete remoteTags[missing];
        const { run, options, calls } = finalizationFixture({ tag: true, remoteTags });
        await finalizeRelease({ ...options, commit: undefined }, run);
        const pushes = calls.filter((c) => c.includes("push"));
        assert.deepEqual(pushes, missing === undefined ? [] : [
            missing === "origin"
                ? ["git", "push", "origin", "refs/tags/v1.2.3"]
                : ["git", "push", "--no-verify", "github", "refs/tags/v1.2.3"],
        ]);
        assert.ok(calls.some((c) => c[1] === "verify-tag"));
        assert.ok(calls.some((c) => c[0] === "gh" && c[2] === "create"));
    }
});

test("{§release-finalization} an unserved version cannot create a tag or a Release", async () => {
    const { run, options, calls } = finalizationFixture({ registry: "1.2.2" });
    await assert.rejects(finalizeRelease(options, run), /not served/);
    assert.ok(!calls.some((c) => c.includes("push") || c.includes("-s") || c.includes("create")));
});

test("{§release-finalization} npm 12's manifest array preserves publication verification", async () => {
    const { run, options, calls } = finalizationFixture({ tag: true });
    await finalizeRelease(options, async (command, args, root) => {
        const result = await run(command, args, root);
        return command === "npm" ? JSON.stringify([JSON.parse(result)]) : result;
    });
    assert.ok(calls.some((call) => call[1] === "verify-commit"));
    assert.ok(calls.some((call) => call[1] === "verify-tag"));
    assert.ok(calls.some((call) => call[0] === "gh" && call[1] === "release" && call[2] === "create"));
});

test("{§release-finalization} a conflicting remote tag is never overwritten or announced", async () => {
    const { run, options, calls } = finalizationFixture({ tag: true, remoteTag: "c".repeat(40) });
    await assert.rejects(finalizeRelease(options, run), /conflicting.*tag/);
    assert.ok(!calls.some((c) => c.includes("push") || c.includes("create")));
});

test("{§release-finalization} signed SHA256SUMS and archives attach on release create and repair missing assets without clobbering existing ones (#1693)", async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "plurnk-release-sums-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    await writeFile(join(dir, "plurnk-plurnk-service-1.2.3.tgz"), "service-bytes");
    await writeFile(join(dir, "plurnk-plurnk-acp-1.2.3.tgz"), "acp-bytes");

    const gpgCalls = [];
    const assets = await prepareSignedReleaseAssets(
        {
            directory: dir,
            repo: "plurnk-service",
            root: "/release-fixture",
            archives: ["plurnk-plurnk-service-1.2.3.tgz", "plurnk-plurnk-acp-1.2.3.tgz"],
        },
        async (command, args) => {
            gpgCalls.push([command, ...args]);
            if (command === "git" && args[2] === "gpg.program") return "gpg";
            if (command === "git" && args[2] === "user.signingkey") return "DEADBEEF";
            if (command === "gpg" && args.includes("--detach-sign")) {
                const outIdx = args.indexOf("--output");
                await writeFile(args[outIdx + 1], "-----BEGIN PGP SIGNATURE-----\n-----END PGP SIGNATURE-----\n");
                return "";
            }
            if (command === "gpg" && args[0] === "--verify") return "";
            assert.fail(`unexpected command: ${command} ${args.join(" ")}`);
        },
    );
    assert.equal(assets.length, 4);
    assert.equal(path.basename(assets[0]), "SHA256SUMS");
    assert.equal(path.basename(assets[1]), "SHA256SUMS.asc");
    const sumsText = await readFile(assets[0], "utf8");
    assert.match(sumsText, /^[0-9a-f]{64}  plurnk-plurnk-acp-1\.2\.3\.tgz\n[0-9a-f]{64}  plurnk-plurnk-service-1\.2\.3\.tgz\n$/u);
    assert.ok(gpgCalls.some((c) => c[0] === "gpg" && c.includes("--local-user") && c.includes("DEADBEEF")));
    assert.ok(gpgCalls.some((c) => c[0] === "gpg" && c[1] === "--verify"));

    // 1. Fresh release creation attaches all assets without --clobber
    const created = finalizationFixture({ tag: true, remoteTag: "b".repeat(40) });
    await finalizeRelease({ ...created.options, assets }, created.run);
    const createCall = created.calls.find((c) => c[0] === "gh" && c[1] === "release" && c[2] === "create");
    assert.ok(createCall);
    for (const asset of assets) assert.ok(createCall.includes(asset), asset);

    // 2. Existing release missing SHA256SUMS.asc repairs ONLY the missing asset
    let uploadedNames = ["SHA256SUMS", "plurnk-plurnk-acp-1.2.3.tgz", "plurnk-plurnk-service-1.2.3.tgz"];
    const repairBase = finalizationFixture({ tag: true, release: true, remoteTag: "b".repeat(40) });
    const repairCalls = [];
    const repairRun = async (cmd, args, root) => {
        repairCalls.push([cmd, ...args]);
        if (cmd === "gh" && args[0] === "api" && args.join(" ").includes("/releases")) {
            return JSON.stringify([{
                tag_name: "v1.2.3",
                draft: false,
                prerelease: false,
                assets: uploadedNames.map((name) => ({ name })),
            }]);
        }
        if (cmd === "gh" && args[0] === "release" && args[1] === "upload") {
            uploadedNames = [...uploadedNames, ...args.slice(5).map((p) => path.basename(p))];
            return "";
        }
        return repairBase.run(cmd, args, root);
    };
    await finalizeRelease({ ...repairBase.options, assets }, repairRun);
    const uploadCalls = repairCalls.filter((c) => c[0] === "gh" && c[1] === "release" && c[2] === "upload");
    assert.equal(uploadCalls.length, 1);
    assert.deepEqual(uploadCalls[0], ["gh", "release", "upload", "v1.2.3", "--repo", "plurnk/plurnk-service", assets[1]]);

    // 3. Re-running once all 4 assets exist uploads nothing
    repairCalls.length = 0;
    await finalizeRelease({ ...repairBase.options, assets }, repairRun);
    assert.equal(repairCalls.some((c) => c[0] === "gh" && c[1] === "release" && (c[2] === "upload" || c[2] === "create")), false);
});

test("{§release-finalization} plurnk release assets stamp DEFAULT_PLURNK_VERSION and DEFAULT_PLURNK_SHA256 into attached install.sh (#1844)", async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "plurnk-release-installer-"));
    const cliRoot = await mkdtemp(join(tmpdir(), "plurnk-cli-root-"));
    t.after(async () => {
        await rm(dir, { recursive: true, force: true });
        await rm(cliRoot, { recursive: true, force: true });
    });
    const tgzBytes = Buffer.from("packed-plurnk-14.6.0-bytes", "utf8");
    const expectedTgzSha = createHash("sha256").update(tgzBytes).digest("hex");
    await writeFile(join(dir, "plurnk-plurnk-14.6.0.tgz"), tgzBytes);
    await writeFile(
        join(cliRoot, "install.sh"),
        '#!/bin/sh\nDEFAULT_PLURNK_VERSION="14.6.0"\nDEFAULT_PLURNK_SHA256=""\necho ok\n',
        "utf8",
    );

    const stubGpg = async (command, args) => {
        if (command === "git") return "";
        if (command === "gpg" && args.includes("--detach-sign")) {
            const outIdx = args.indexOf("--output");
            await writeFile(args[outIdx + 1], "-----BEGIN PGP SIGNATURE-----\n-----END PGP SIGNATURE-----\n");
            return "";
        }
        if (command === "gpg" && args[0] === "--verify") return "";
        assert.fail(`unexpected command: ${command} ${args.join(" ")}`);
    };

    const assets = await prepareSignedReleaseAssets(
        {
            directory: dir,
            repo: "plurnk",
            root: cliRoot,
            archives: ["plurnk-plurnk-14.6.0.tgz"],
        },
        stubGpg,
    );
    assert.deepEqual(
        assets.map((p) => path.basename(p)),
        ["SHA256SUMS", "SHA256SUMS.asc", "install.sh", "plurnk-plurnk-14.6.0.tgz"],
    );
    const stampedInstaller = await readFile(assets[2], "utf8");
    assert.match(stampedInstaller, /^DEFAULT_PLURNK_VERSION="14\.6\.0"$/mu);
    assert.match(stampedInstaller, new RegExp(`^DEFAULT_PLURNK_SHA256="${expectedTgzSha}"$`, "mu"));
    const sumsText = await readFile(assets[0], "utf8");
    const expectedInstallerSha = createHash("sha256").update(Buffer.from(stampedInstaller, "utf8")).digest("hex");
    assert.equal(
        sumsText,
        `${expectedInstallerSha}  install.sh\n${expectedTgzSha}  plurnk-plurnk-14.6.0.tgz\n`,
    );

    // Missing stamp anchors fail closed
    await writeFile(join(cliRoot, "install.sh"), "#!/bin/sh\necho missing-anchors\n", "utf8");
    await assert.rejects(
        prepareSignedReleaseAssets(
            { directory: dir, repo: "plurnk", root: cliRoot, archives: ["plurnk-plurnk-14.6.0.tgz"] },
            stubGpg,
        ),
        /missing DEFAULT_PLURNK_VERSION or DEFAULT_PLURNK_SHA256/,
    );
});

test("{§release-finalization} GitHub failure propagates; a retry repairs only the missing record", async () => {
    const { run, options } = finalizationFixture({ tag: true });
    await assert.rejects(finalizeRelease(options, async (cmd, args) => {
        if (cmd === "gh" && args[1] === "create") throw new Error("GitHub unavailable");
        return run(cmd, args);
    }), /GitHub unavailable/);
    await finalizeRelease(options, run);
});

test("{§release-finalization} wrong tag identity, unsigned sources, and unmerged commits cannot be released", async () => {
    for (const failure of ["tag", "signature", "ancestry", "gitHead"]) {
        const { run, options, calls } = finalizationFixture({ tag: true });
        await assert.rejects(finalizeRelease(options, async (cmd, args, root) => {
            if (failure === "tag" && args.join(" ") === "rev-parse v1.2.3^{commit}") return "d".repeat(40);
            if (failure === "signature" && args[0] === "verify-tag") throw new Error("invalid tag signature");
            if (failure === "ancestry" && args[0] === "merge-base") throw new Error("commit not on main");
            const result = await run(cmd, args, root);
            return failure === "gitHead" && cmd === "npm" ? JSON.stringify({ ...JSON.parse(result), gitHead: "d".repeat(40) }) : result;
        }), /conflicting local tag|invalid tag signature|commit not on main|published gitHead/);
        assert.ok(!calls.some((c) => c.includes("push") || c.includes("create")), failure);
    }
});

test("{§release-finalization} release notes are derived from the exact tagged range, not later commits", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "plurnk-release-notes-"));
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
    const git = (...args) => exec("git", args, { cwd: root, env });
    try {
        await git("init", "--quiet");
        await git("config", "user.name", "Release test");
        await git("config", "user.email", "release@example.test");
        await git("config", "commit.gpgsign", "false");
        await git("config", "tag.gpgsign", "false");
        await git("-c", "core.hooksPath=/dev/null", "commit", "--allow-empty", "-m", "feat: earlier release");
        await git("tag", "v1.0.0");
        await git("-c", "core.hooksPath=/dev/null", "commit", "--allow-empty", "-m", "fix(parser): retained correction (#12)");
        await git("tag", "v1.1.0");
        await git("-c", "core.hooksPath=/dev/null", "commit", "--allow-empty", "-m", "feat: not released yet");
        const notes = await releaseNotes(root, "v1.1.0", "plurnk-service");
        assert.match(notes, /parser: retained correction/);
        assert.match(notes, /\[#12\]\(https:\/\/repo.possumtech.com\/plurnk\/plurnk-service\/issues\/12\)/);
        assert.doesNotMatch(notes, /earlier release|not released yet/);
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test("{§release-finalization} source identity comes from the canonical repository, not checkout spelling or version", () => {
    for (const repository of ["plurnk-web", "plurnk-service", "plurnk"]) {
        const repo = repositoryName(canonicalForgeOrigin(repository));
        assert.equal(repo, repository);
        assert.deepEqual(repositoryAuthorityViolations({
            repo,
            origin: canonicalForgeOrigin(repository),
            branch: "main",
            head: "abc",
            remoteHead: "abc",
        }), []);
    }
    for (const origin of [undefined, "plurnk-web", "git@github.com:plurnk/plurnk.git", "ssh://git@ssh.possumtech.com/other/plurnk.git"]) {
        assert.throws(() => repositoryName(origin), /noncanonical release origin/);
    }
});

test("{§release-finalization} canonical release repositories are signed main checkouts synchronized with PossumTech", () => {
    const origin = canonicalForgeOrigin("plurnk-service");
    assert.equal(origin, "ssh://git@ssh.possumtech.com/plurnk/plurnk-service.git");
    assert.deepEqual(repositoryAuthorityViolations({
        repo: "plurnk-service",
        origin,
        branch: "main",
        head: "abc",
        remoteHead: "abc",
    }), []);
});

test("{§release-finalization} release authority rejects the wrong forge, branch, or remote revision", () => {
    assert.deepEqual(repositoryAuthorityViolations({
        repo: "plurnk-service",
        origin: "git@github.com:plurnk/plurnk-service.git",
        branch: "feat/release",
        head: "abc",
        remoteHead: "def",
    }), [
        "origin is git@github.com:plurnk/plurnk-service.git, expected ssh://git@ssh.possumtech.com/plurnk/plurnk-service.git",
        "branch is feat/release, expected main",
        "HEAD abc does not equal origin/main def",
    ]);
});

const versionFixture = async (t, manifests, changesets) => {
    const cwd = await mkdtemp(path.join(tmpdir(), "plurnk-release-version-"));
    t.after(() => rm(cwd, { recursive: true, force: true }));
    await mkdir(path.join(cwd, ".changeset"));
    await symlink(path.join(repoRoot, "node_modules"), path.join(cwd, "node_modules"), "dir");
    const json = (file, value) => writeFile(path.join(cwd, file), `${JSON.stringify(value, null, 2)}\n`);
    await json("package.json", { name: "release-fixture", private: true, version: "1.0.0", workspaces: ["packages/*"] });
    await json("package-lock.json", { name: "release-fixture", version: "1.0.0", lockfileVersion: 3, packages: {} });
    await writeFile(path.join(cwd, ".changeset/config.json"), await readFile(path.join(repoRoot, ".changeset/config.json")));
    for (const [key, fields] of Object.entries(manifests)) {
        const dirName = key.replaceAll("/", "__");
        await mkdir(path.join(cwd, "packages", dirName), { recursive: true });
        await json(`packages/${dirName}/package.json`, { name: key, version: "2.0.0", ...fields });
    }
    for (const [index, releases] of changesets.entries()) {
        await writeFile(path.join(cwd, `.changeset/change-${index}.md`),
            `---\n${Object.entries(releases).map(([name, type]) => `${JSON.stringify(name)}: ${type}`).join("\n")}\n---\n\nA package change.\n`);
    }
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
    await exec("git", ["init", "--quiet", "--initial-branch=main"], { cwd, env });
    await exec("git", ["-c", "core.hooksPath=/dev/null", "add", ".changeset", "package.json", "packages"], { cwd, env });
    await exec("git", ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", "-c", "user.name=Release test", "-c", "user.email=release@example.test", "commit", "-qm", "test: release fixture"], { cwd, env });
    return {
        version: async () => {
            await exec(process.execPath, [cli, "version"], { cwd, env });
            return Object.fromEntries(await Promise.all(Object.keys(manifests).map(async (name) => [
                name, JSON.parse(await readFile(path.join(cwd, `packages/${name.replaceAll("/", "__")}/package.json`), "utf8")),
            ])));
        },
    };
};

for (const type of ["patch", "minor"]) {
    test(`{§package-release-contract} a ${type} leaves compatible consumers and unrelated packages unchanged`, async (t) => {
        const f = await versionFixture(t, {
            framework: {},
            consumer: { dependencies: { framework: "^2.0.0" } },
            extension: { peerDependencies: { framework: "^2.0.0" } },
            unrelated: { version: "4.7.3" },
        }, [{ framework: type }]);
        const result = await f.version();
        assert.equal(result.framework.version, type === "patch" ? "2.0.1" : "2.1.0");
        assert.equal(result.consumer.version, "2.0.0");
        assert.equal(result.extension.version, "2.0.0");
        assert.equal(result.unrelated.version, "4.7.3");
        assert.equal(result.consumer.dependencies.framework, "^2.0.0");
        assert.equal(result.extension.peerDependencies.framework, "^2.0.0");
    });
}

test("{§package-release-contract} adopting an exact dependency fix creates a consumer patch, not a minor", async (t) => {
    const f = await versionFixture(t, {
        provider: {}, service: { dependencies: { provider: "2.0.0" } }, unrelated: {},
    }, [{ provider: "patch" }]);
    const result = await f.version();
    assert.equal(result.provider.version, "2.0.1");
    assert.equal(result.service.version, "2.0.1");
    assert.equal(result.service.dependencies.provider, "2.0.1");
    assert.equal(result.unrelated.version, "2.0.0");
});

test("{§package-release-contract} a dependency major updates its consumer requirement without copying its major", async (t) => {
    const f = await versionFixture(t, {
        framework: {}, consumer: { dependencies: { framework: "^2.0.0" } }, unrelated: {},
    }, [{ framework: "major" }]);
    const result = await f.version();
    assert.equal(result.framework.version, "3.0.0");
    assert.equal(result.consumer.version, "2.0.1");
    assert.equal(result.consumer.dependencies.framework, "^3.0.0");
    assert.equal(result.unrelated.version, "2.0.0");
});

test("{§package-release-contract} platform functionality has explicit minor intent and coalesces into one release", async (t) => {
    const f = await versionFixture(t, {
        mcp: {}, service: { dependencies: { mcp: "2.0.0" } }, unrelated: {},
    }, [{ mcp: "minor", service: "minor" }, { mcp: "patch", service: "minor" }]);
    const result = await f.version();
    assert.equal(result.mcp.version, "2.1.0");
    assert.equal(result.service.version, "2.1.0");
    assert.equal(result.service.dependencies.mcp, "2.1.0");
    assert.equal(result.unrelated.version, "2.0.0");
});

test("{§package-release-contract} compatible peer ranges survive an extension's independent fix", async (t) => {
    const f = await versionFixture(t, {
        framework: {}, extension: { peerDependencies: { framework: "^2.0.0" } },
    }, [{ framework: "minor", extension: "patch" }]);
    const result = await f.version();
    assert.equal(result.framework.version, "2.1.0");
    assert.equal(result.extension.version, "2.0.1");
    assert.equal(result.extension.peerDependencies.framework, "^2.0.0");
});

test("{§package-release-contract} runtime @plurnk/* fixed group advances heterogeneous members in lockstep while @plurnk/plurnk-spec-check stays independent", async (t) => {
    const f = await versionFixture(t, {
        "@plurnk/plurnk-contracts": { version: "12.4.0" },
        "@plurnk/plurnk-personas": { version: "1.3.0", dependencies: { "@plurnk/plurnk-contracts": "^12.4.0" } },
        "@plurnk/plurnk-service": {
            version: "12.4.0",
            dependencies: {
                "@plurnk/plurnk-contracts": "12.4.0",
                "@plurnk/plurnk-personas": "1.3.0",
            },
        },
        "@plurnk/plurnk-spec-check": { version: "0.3.0" },
    }, [{ "@plurnk/plurnk-contracts": "major" }]);
    const result = await f.version();
    assert.equal(result["@plurnk/plurnk-contracts"].version, "13.0.0");
    assert.equal(result["@plurnk/plurnk-personas"].version, "13.0.0");
    assert.equal(result["@plurnk/plurnk-personas"].dependencies["@plurnk/plurnk-contracts"], "^13.0.0");
    assert.equal(result["@plurnk/plurnk-service"].version, "13.0.0");
    assert.equal(result["@plurnk/plurnk-service"].dependencies["@plurnk/plurnk-contracts"], "13.0.0");
    assert.equal(result["@plurnk/plurnk-service"].dependencies["@plurnk/plurnk-personas"], "13.0.0");
    assert.equal(result["@plurnk/plurnk-spec-check"].version, "0.3.0");
});

const candidateRecords = () => [
    { name: "consumer", version: "4.3.0", manifest: { name: "consumer", version: "4.3.0", dependencies: { contract: "^2.0.0" } } },
    { name: "contract", version: "2.1.0", manifest: { name: "contract", version: "2.1.0" } },
].map((record) => ({ ...record, commit: "a".repeat(40), integrity: `sha512-${record.name}` }));
const publishedRecord = ({ name, version, commit, integrity }) => ({ name, version, gitHead: commit, dist: { integrity } });

test("{§release-candidate-graph} publication follows dependency identities without changing sources or versions", async () => {
    const selected = candidateRecords();
    const original = structuredClone(selected);
    const registry = new Map();
    const calls = [];
    await publishCandidates(selected, {
        lookup: async (name, version) => {
            assert.ok(selected.some((record) => record.name === name && record.version === version));
            return registry.get(name);
        },
        publish: async (record) => { calls.push(record.name); registry.set(record.name, publishedRecord(record)); },
    });
    assert.deepEqual(calls, ["contract", "consumer"]);
    assert.deepEqual(selected, original);
});

test("{§release-candidate-graph} an interrupted publication resumes only its missing immutable artifacts", async () => {
    const selected = candidateRecords();
    const registry = new Map();
    const calls = [];
    const lookup = async (name) => registry.get(name);
    await assert.rejects(publishCandidates(selected, { lookup, publish: async (record) => {
        calls.push(record.name);
        if (record.name === "consumer") throw new Error("publication refused");
        registry.set(record.name, publishedRecord(record));
    } }), /publication refused/);
    assert.deepEqual(calls, ["contract", "consumer"]);
    calls.length = 0;
    await publishCandidates(selected, { lookup, publish: async (record) => {
        calls.push(record.name);
        registry.set(record.name, publishedRecord(record));
    } });
    assert.deepEqual(calls, ["consumer"]);
    assert.equal(registry.size, 2);
});

test("{§release-candidate-graph} independent packages upload before waiting, but consumers require verified dependencies", async () => {
    const selected = [...candidateRecords(), { name: "independent", version: "1.0.0", manifest: { name: "independent", version: "1.0.0" }, commit: "a".repeat(40), integrity: "sha512-independent" }];
    const calls = [];
    const uploaded = new Map();
    const visible = new Map();
    await publishCandidates(selected, {
        lookup: async (name) => visible.get(name),
        publish: async (record) => { calls.push(`publish ${record.name}`); uploaded.set(record.name, publishedRecord(record)); },
        wait: async ({ name }) => { calls.push(`verify ${name}`); visible.set(name, uploaded.get(name)); },
    });
    assert.deepEqual(calls, ["publish contract", "publish independent", "verify contract", "verify independent", "publish consumer", "verify consumer"]);
});

test("{§release-candidate-graph} registry uncertainty and immutable conflicts prevent every upload", async () => {
    for (const failure of ["network", "conflict"]) {
        const calls = [];
        const selected = candidateRecords();
        await assert.rejects(publishCandidates(selected, {
            lookup: async (name) => {
                if (name !== "contract") return undefined;
                if (failure === "network") throw new Error("network unavailable");
                return { ...publishedRecord(selected[1]), dist: { integrity: "different" } };
            },
            publish: async (record) => calls.push(record.name),
        }), /network unavailable|artifact differs/);
        assert.deepEqual(calls, []);
    }
});

test("{§release-candidate-graph} invisible or altered publication stops before its consumers", async () => {
    for (const failure of ["visibility", "changed"]) {
        const calls = [];
        const registry = new Map();
        await assert.rejects(publishCandidates(candidateRecords(), {
            lookup: async (name) => registry.get(name),
            publish: async (record) => {
                calls.push(record.name);
                registry.set(record.name, { ...publishedRecord(record), dist: { integrity: "different" } });
            },
            wait: async () => { if (failure === "visibility") throw new Error("visibility exhausted"); },
        }), /visibility exhausted|artifact differs/);
        assert.deepEqual(calls, ["contract"]);
    }
});

test("{§release-candidate-graph} incompatible candidate edges cannot publish partially", async () => {
    const selected = candidateRecords();
    selected[0].manifest.dependencies.contract = "^1.0.0";
    const calls = [];
    await assert.rejects(publishCandidates(selected, {
        lookup: async () => undefined,
        publish: async (record) => calls.push(record.name),
    }), /excludes candidate/);
    assert.deepEqual(calls, []);
});

test("{§release-candidate-graph} release qualification audits the installed composition and retains package-owned checks", async () => {
    const gates = await readFile(new URL("./release-gates.mjs", import.meta.url), "utf8");
    const consumer = await readFile(new URL("./lib/release-consumer.mjs", import.meta.url), "utf8");
    assert.match(consumer, /\["install", "--no-audit", "--no-fund", "--include=peer", \.\.\.specs\]/);
    assert.match(consumer, /await auditProduction\(cwd\)/);
    assert.match(consumer, /\["audit", "--audit-level=moderate", "--omit=dev"\]/);
    assert.match(consumer, /npm_config_fetch_retries: "0"/);
    assert.match(consumer, /npm_config_fetch_timeout: "60000"/);
    assert.match(consumer, /audit UNREACHABLE[\s\S]*continuing/);
    const [, classifier] = consumer.match(/const unreachable = \/(.+)\/iu/u);
    assert.ok(new RegExp(classifier, "iu").test("npm warn audit network timeout at: https://registry.npmjs.org/-/npm/v1/security/advisories/bulk"));
    assert.ok(!new RegExp(classifier, "iu").test("found 3 vulnerabilities (1 moderate, 2 high)"));
    assert.match(gates, /\["scripts\/package-provenance\.mjs", "--pack"\]/);
    assert.match(gates, /\["scripts\/package-publint\.mjs"\]/);
    assert.match(gates, /pkg\.scripts\?\.\["release:check"\]/);
});

test("{§release-candidate-graph} release:gate enforces dependency freshness and checks selected packages without invoking an excluded product", async (t) => {
    const cwd = await mkdtemp(path.join(tmpdir(), "plurnk-selected-gates-"));
    t.after(() => rm(cwd, { recursive: true, force: true }));
    const json = (file, value) => writeFile(path.join(cwd, file), JSON.stringify(value));
    await mkdir(path.join(cwd, "scripts"));
    await mkdir(path.join(cwd, "bin"));
    const record = 'import { appendFileSync } from "node:fs"; appendFileSync("calls.jsonl", JSON.stringify(process.argv.slice(1)) + "\\n");';
    for (const script of ["package-build-policy", "package-provenance", "package-publint", "package-types", "standards-check"]) {
        await writeFile(path.join(cwd, "scripts", `${script}.mjs`), record);
    }
    const rootManifest = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
    await json("package.json", {
        name: "fixture", private: true, workspaces: ["alpha", "beta", "excluded"],
        scripts: {
            "deps:drift": rootManifest.scripts["deps:drift"],
            "standards:drift": rootManifest.scripts["standards:drift"],
            "release:gate": rootManifest.scripts["release:gate"],
        },
    });
    await json("deps-waivers.json", { waivers: {}, ownerVeto: [] });
    await writeFile(path.join(cwd, "scripts", "release-gates.mjs"), await readFile(gatesScript));
    await mkdir(path.join(cwd, "scripts", "lib"));
    await writeFile(path.join(cwd, "scripts", "lib", "usage.mjs"), await readFile(path.join(import.meta.dirname, "lib", "usage.mjs")));
    await writeFile(path.join(cwd, "scripts", "deps-preflight.mjs"), await readFile(path.join(import.meta.dirname, "deps-preflight.mjs")));
    for (const name of ["alpha", "beta", "excluded"]) {
        await mkdir(path.join(cwd, name));
        await json(`${name}/package.json`, {
            name, version: "2.0.0",
            scripts: { "release:check": name === "excluded" ? "node -e 'process.exit(19)'" : 'node -e \'require("node:fs").writeFileSync("checked", "yes")\'' },
        });
    }
    const npm = await realpath((await exec("which", ["npm"])).stdout.trim());
    const shim = path.join(cwd, "bin", "npm");
    await writeFile(shim, `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
const args = process.argv.slice(2);
appendFileSync("calls.jsonl", JSON.stringify(["npm", ...args]) + "\\n");
if (args[0] === "outdated") {
    console.log(process.env.FAKE_OUTDATED ?? "{}");
    process.exit(process.env.FAKE_OUTDATED ? 1 : 0);
}
if (args[0] !== "audit") {
    const child = spawnSync(process.execPath, [${JSON.stringify(npm)}, ...args], { stdio: "inherit" });
    if (child.error) throw child.error;
    process.exitCode = child.status ?? 1;
}
`);
    await chmod(shim, 0o755);
    const env = { ...process.env, PATH: `${path.join(cwd, "bin")}${path.delimiter}${process.env.PATH}` };
    await assert.rejects(
        exec("npm", ["run", "release:gate", "--", "--only", "alpha", "--only", "beta"], {
            cwd,
            env: { ...env, FAKE_OUTDATED: JSON.stringify({ stale: { current: "1.0.0", latest: "2.0.0" } }) },
        }),
        /deps-preflight FAILED — 1 outdated & unwaived/,
    );
    const selected = await exec("npm", ["run", "release:gate", "--", "--only", "alpha", "--only", "beta"], { cwd, env });
    assert.equal(await readFile(path.join(cwd, "alpha", "checked"), "utf8"), "yes");
    assert.equal(await readFile(path.join(cwd, "beta", "checked"), "utf8"), "yes");
    assert.match(selected.stdout, /2 package-specific check\(s\)/);
    const calls = (await readFile(path.join(cwd, "calls.jsonl"), "utf8")).trim().split("\n").map(JSON.parse);
    assert.ok(calls.some((args) => args[0].endsWith("package-provenance.mjs") && args.includes("--pack") && args.includes("alpha") && args.includes("beta")));
    assert.ok(calls.some((args) => args[0].endsWith("package-publint.mjs") && args.includes("alpha") && args.includes("beta")));
    assert.ok(calls.some((args) => args[0].endsWith("package-types.mjs") && args.includes("alpha") && args.includes("beta")));
    assert.equal(calls.some((args) => args.includes("excluded")), false);
    assert.equal(calls.some((args) => args[0] === "npm" && args[1] === "outdated"), true);
    assert.equal(calls.some((args) => args[0] === "npm" && args[1] === "run" && args[2] === "standards:drift"), true);
    await assert.rejects(exec(process.execPath, [gatesScript, "--only", "missing"], { cwd, env }), /unknown workspace directory: missing/);
    await assert.rejects(exec(process.execPath, [gatesScript], { cwd, env }), /release:check/);
});

const OUT = { "example-dep": { current: "1.4.0", latest: "1.5.0" } };
const WAIVER = { reason: "2.0 removes an API this workspace calls", issue: "https://example.test/issues/500", lane: "mimetypes", whileLatest: "<2.0.0" };

describe("deps-preflight classify — fail on any unwaived update", () => {
    it("{§release-candidate-graph} passes a fresh tree (nothing outdated)", () => {
        const { blockers, excused } = classify({}, {}, [], new Set());
        assert.deepEqual(blockers, []);
        assert.deepEqual(excused, []);
    });

    it("{§release-candidate-graph} blocks an outdated package with no waiver", () => {
        const { blockers, excused } = classify(OUT, {}, [], new Set());
        assert.equal(excused.length, 0);
        assert.equal(blockers.length, 1);
        assert.equal(blockers[0].name, "example-dep");
        assert.equal(blockers[0].latest, "1.5.0");
    });

    it("{§release-candidate-graph} excuses an outdated package with a complete waiver", () => {
        const { blockers, excused } = classify(OUT, { "example-dep": WAIVER }, [], new Set());
        assert.equal(blockers.length, 0);
        assert.equal(excused.length, 1);
        assert.equal(excused[0].name, "example-dep");
    });

    it("{§release-candidate-graph} blocks an incomplete waiver (missing issue)", () => {
        const { blockers, excused } = classify(OUT, { "example-dep": { reason: "later", lane: "mimetypes" } }, [], new Set());
        assert.equal(excused.length, 0);
        assert.equal(blockers.length, 1);
    });

    it("{§release-candidate-graph} ownerVeto outranks a complete waiver — blocks and flags it vetoed", () => {
        const { blockers, excused } = classify(OUT, { "example-dep": WAIVER }, ["example-dep"], new Set());
        assert.equal(excused.length, 0);
        assert.equal(blockers.length, 1);
        assert.equal(blockers[0].vetoed, true);
    });

    it("{§release-candidate-graph} handles npm's array shape (one dep outdated across several workspaces)", () => {
        const arr = { turndown: [{ current: "7.2.0", latest: "7.2.4" }, { current: "7.2.0", latest: "7.2.4" }] };
        const { blockers } = classify(arr, {}, [], new Set());
        assert.equal(blockers.length, 1);
        assert.equal(blockers[0].latest, "7.2.4");
    });

    it("{§release-candidate-graph} skips workspace platform packages but blocks @plurnk-scoped externals (#349)", () => {
        const out = {
            "@plurnk/plurnk-contracts": { current: "1.9.0", latest: "1.9.1" },
            "@plurnk/plurnk-mimetypes-grammar-fsharp": { current: "1.3.1", latest: "1.4.0" },
        };
        const { blockers, excused } = classify(out, {}, [], new Set(["@plurnk/plurnk-contracts"]));
        assert.equal(excused.length, 0);
        assert.equal(blockers.length, 1);
        assert.equal(blockers[0].name, "@plurnk/plurnk-mimetypes-grammar-fsharp");
    });

    it("{§release-candidate-graph} enforces watched verification age budgets and prerelease prefix tracking (#1359)", () => {
        const watched = [
            {
                name: "@agentclientprotocol/sdk",
                resolved: "2.2.0",
                verifiedLatest: "2.2.0",
                verifiedAt: "2026-10-31",
                budgetDays: 14,
            },
            {
                name: "@modelcontextprotocol/conformance",
                resolved: "0.2.0-alpha.12",
                verifiedLatest: "0.2.0-alpha.12",
                trackPrefix: "0.2.",
                verifiedAt: "2026-10-31",
                budgetDays: 14,
            },
        ];
        assert.deepEqual(
            evaluateWatchedFreshness(watched, { "@modelcontextprotocol/conformance": "0.2.0-alpha.12" }, Date.parse("2026-11-10T00:00:00Z")),
            [],
        );
        const expired = evaluateWatchedFreshness(watched, {}, Date.parse("2026-11-20T00:00:00Z"));
        assert.equal(expired.length, 2);
        const driftedPrerelease = evaluateWatchedFreshness(
            watched,
            { "@modelcontextprotocol/conformance": "0.2.0-alpha.13" },
            Date.parse("2026-11-05T00:00:00Z"),
        );
        assert.equal(driftedPrerelease.length, 1);
        assert.match(driftedPrerelease[0], /@modelcontextprotocol\/conformance: resolved 0\.2\.0-alpha\.12 trails tracked 0\.2\.\* latest 0\.2\.0-alpha\.13/);
    });

    it("{§release-candidate-graph} watchedDependencyViolations enforces exact vs caret pins, lockfile alignment, and watchedFamilies (#1359)", async () => {
        const policy = JSON.parse(await readFile(path.join(repoRoot, "deps-waivers.json"), "utf8"));
        const rootPkg = JSON.parse(await readFile(path.join(repoRoot, "package.json"), "utf8"));
        const lockfile = JSON.parse(await readFile(path.join(repoRoot, "package-lock.json"), "utf8"));
        const workspaceManifests = await Promise.all(
            rootPkg.workspaces.map(async (dir) => ({
                file: `${dir}/package.json`,
                manifest: JSON.parse(await readFile(path.join(repoRoot, dir, "package.json"), "utf8")),
            })),
        );
        assert.deepEqual(watchedDependencyViolations({ policy, workspaceManifests, lockfile }), []);

        const driftedManifests = structuredClone(workspaceManifests);
        const mcpEntry = driftedManifests.find((e) => e.file === "plurnk-mcp/package.json");
        const pinnedClient = mcpEntry.manifest.dependencies["@modelcontextprotocol/client"];
        mcpEntry.manifest.dependencies["@modelcontextprotocol/client"] = `^${pinnedClient}`;
        mcpEntry.manifest.dependencies["@modelcontextprotocol/extra"] = "1.0.0";
        const violations = watchedDependencyViolations({ policy, workspaceManifests: driftedManifests, lockfile });
        assert.ok(violations.some((v) => v.includes(`plurnk-mcp/package.json: @modelcontextprotocol/client requires '${pinnedClient}', found '^${pinnedClient}'`)));
        assert.ok(violations.some((v) => v.includes("@modelcontextprotocol/extra belongs to watched family")));
    });

    it("{§release-candidate-graph} --offline enforces local waiver schema, expiry, ownerVeto, and lockfile invariants with zero network calls", async (t) => {
        const policy = JSON.parse(await readFile(path.join(repoRoot, "deps-waivers.json"), "utf8"));
        const rootManifest = JSON.parse(await readFile(path.join(repoRoot, "package.json"), "utf8"));
        const lockfile = JSON.parse(await readFile(path.join(repoRoot, "package-lock.json"), "utf8"));
        const workspaceManifests = await Promise.all(
            rootManifest.workspaces.map(async (dir) => ({
                dir,
                manifest: JSON.parse(await readFile(path.join(repoRoot, dir, "package.json"), "utf8")),
            })),
        );
        const validNow = Date.parse("2026-11-19T00:00:00Z");
        assert.deepEqual(evaluateLocalPolicy({ policy, rootManifest, workspaceManifests, lockfile, nowMs: validNow }), []);

        const localViolations = evaluateLocalPolicy({
            policy: {
                ...policy,
                waivers: {
                    ...policy.waivers,
                    "@agentclientprotocol/sdk": { reason: "vetoed", issue: "https://example.test/1", lane: "acp", whileLatest: "<3.0.0" },
                    stale: { reason: "expired", issue: "https://example.test/2", lane: "core", expiresAt: "2026-11-01", whileLatest: "<2.0.0" },
                    incomplete: { reason: "missing issue", lane: "core" },
                },
            },
            rootManifest,
            workspaceManifests,
            lockfile,
            nowMs: validNow,
        });
        assert.ok(localViolations.some((v) => v.includes("@agentclientprotocol/sdk is listed in ownerVeto and cannot be waived")));
        assert.ok(localViolations.some((v) => v.includes("waiver for stale expired on 2026-11-01")));
        assert.ok(localViolations.some((v) => v.includes("waiver for incomplete requires non-empty { reason, issue, lane }")));

        const cwd = await mkdtemp(path.join(tmpdir(), "plurnk-deps-offline-"));
        t.after(() => rm(cwd, { recursive: true, force: true }));
        await mkdir(path.join(cwd, "scripts", "lib"), { recursive: true });
        await mkdir(path.join(cwd, "bin"), { recursive: true });
        await mkdir(path.join(cwd, "pkg-a"), { recursive: true });
        await writeFile(path.join(cwd, "scripts", "lib", "usage.mjs"), await readFile(path.join(import.meta.dirname, "lib", "usage.mjs")));
        await writeFile(path.join(cwd, "scripts", "deps-preflight.mjs"), await readFile(path.join(import.meta.dirname, "deps-preflight.mjs")));
        const failNpm = path.join(cwd, "bin", "npm");
        await writeFile(failNpm, "#!/bin/sh\necho 'unexpected npm network invocation' >&2\nexit 99\n");
        await chmod(failNpm, 0o755);
        await writeFile(path.join(cwd, "package.json"), JSON.stringify({ name: "offline-fixture", private: true, workspaces: ["pkg-a"] }));
        await writeFile(path.join(cwd, "pkg-a", "package.json"), JSON.stringify({ name: "@fixture/pkg-a", dependencies: { dep: "1.0.0" } }));
        await writeFile(path.join(cwd, "package-lock.json"), JSON.stringify({
            lockfileVersion: 3,
            packages: {
                "pkg-a": { version: "1.0.0" },
                "node_modules/dep": { version: "1.0.0" },
            },
        }));
        await writeFile(path.join(cwd, "deps-waivers.json"), JSON.stringify({
            waivers: {},
            ownerVeto: ["dep"],
            watchedFamilies: [],
            watched: [{
                name: "dep",
                workspaces: ["pkg-a"],
                requirement: "exact",
                resolved: "1.0.0",
                verifiedLatest: "1.0.0",
                verifiedAt: new Date().toISOString().slice(0, 10),
                budgetDays: 14,
                why: "fixture",
            }],
        }));
        const env = { ...process.env, PATH: `${path.join(cwd, "bin")}${path.delimiter}${process.env.PATH}` };
        const { stdout } = await exec(process.execPath, ["scripts/deps-preflight.mjs", "--offline"], { cwd, env });
        assert.match(stdout, /deps-preflight OK \(offline\)/u);
    });
});

const candidateArchiveFixture = async (t, manifests) => {
    const directory = await mkdtemp(path.join(tmpdir(), "plurnk-qualified-release-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const records = [];
    for (const manifest of manifests) {
        const cwd = path.join(directory, manifest.name);
        await mkdir(cwd, { recursive: true });
        await writeJson(path.join(cwd, "package.json"), { type: "module", ...manifest });
        await writeFile(path.join(cwd, "index.js"), "export const value = 42;\n");
        records.push(await packCandidate({
            cwd, root: cwd, repo: "example", packageFile: "package.json", manifest,
            commit: "a".repeat(40),
        }, directory));
    }
    await writeJson(path.join(directory, "release.json"), { qualified: "2026-10-07T00:00:00Z", packages: records });
    return { directory, records };
};

test("{§release-candidate-graph} qualification installs independent archives and retains the resolved composition", async (t) => {
    const { directory, records } = await candidateArchiveFixture(t, [
        { name: "release-fixture-contract", version: "3.2.0" },
        { name: "release-fixture-service", version: "2.4.0", dependencies: { "release-fixture-contract": "^3.0.0" } },
        { name: "release-fixture-client", version: "4.1.2", optionalDependencies: { "release-fixture-service": "^2.0.0" } },
    ]);
    const evidence = path.join(directory, "installed-lock.json");
    await verifyConsumer(records, { directory, evidence });
    const lock = JSON.parse(await readFile(evidence, "utf8"));
    for (const { name, version, integrity } of records) {
        assert.equal(lock.packages[`node_modules/${name}`].version, version);
        assert.equal(lock.packages[`node_modules/${name}`].integrity, integrity);
    }
    assert.deepEqual((await readCandidate(directory)).packages, records);
});

test("{§release-candidate-graph} qualified archives carry the verified source and only shipped export conditions", async (t) => {
    const { directory, records } = await candidateArchiveFixture(t, [{
        name: "release-fixture", version: "2.0.0",
        exports: { ".": { "plurnk-dev": "./missing.ts", default: "./index.js" } },
    }]);
    const [record] = (await readCandidate(directory)).packages;
    assert.deepEqual(record.manifest.exports, { ".": { default: "./index.js" } });
    assert.equal(record.manifest.gitHead, records[0].commit);
});

test("{§release-candidate-graph} a changed archive cannot resume publication", async (t) => {
    const { directory, records } = await candidateArchiveFixture(t, [{ name: "release-fixture", version: "2.0.0" }]);
    await appendFile(path.join(directory, records[0].archive), "changed");
    await assert.rejects(readCandidate(directory), /qualified archive changed/);
});

test("{§release-candidate-graph} an edited manifest record cannot substitute an untested dependency", async (t) => {
    const { directory, records } = await candidateArchiveFixture(t, [{ name: "release-fixture", version: "2.0.0" }]);
    records[0].manifest.dependencies = { unexpected: "*" };
    await writeFile(path.join(directory, "release.json"), JSON.stringify({ qualified: "yes", packages: records }));
    await assert.rejects(readCandidate(directory), /qualified manifest changed/);
});

test("{§release-candidate-graph} incomplete qualification cannot publish", async (t) => {
    const { directory, records } = await candidateArchiveFixture(t, [{ name: "release-fixture", version: "2.0.0" }]);
    await writeFile(path.join(directory, "release.json"), JSON.stringify({ packages: records }));
    await assert.rejects(readCandidate(directory), /not completed qualification/);
});

test("{§release-candidate-graph} audit checks the selected production install with bounded network work", async () => {
    let called = false;
    await auditProduction("/candidate/consumer", { run: async (command, args, options) => {
        called = true;
        assert.equal(command, "npm");
        assert.deepEqual(args, ["audit", "--audit-level=moderate", "--omit=dev"]);
        assert.equal(options.cwd, "/candidate/consumer");
        assert.equal(options.env.npm_config_fetch_retries, "0");
        assert.equal(options.env.npm_config_fetch_timeout, "60000");
    } });
    assert.equal(called, true);
});

test("{§release-candidate-graph} real audit findings and unexpected failures retain their cause", async () => {
    for (const stderr of ["found 2 vulnerabilities (1 moderate, 1 high)", "invalid lockfile"]) {
        const failure = Object.assign(new Error("npm audit failed"), { stderr });
        await assert.rejects(auditProduction("/candidate/consumer", { run: async () => { throw failure; } }), (error) => error === failure);
    }
});

test("{§release-candidate-graph} an unreachable advisory service is reported rather than called clean", async () => {
    const warnings = [];
    await auditProduction("/candidate/consumer", {
        run: async () => { throw Object.assign(new Error("network"), { stderr: "npm warn audit network timeout" }); },
        warn: (message) => warnings.push(message),
    });
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /audit UNREACHABLE.*continuing/);
});

const runProbe = (env, options = {}) => probeInstalledDaemon({
    command: process.execPath,
    args: [daemonFixture],
    cwd: import.meta.dirname,
    env: { ...process.env, ...env },
    packageName: "@plurnk/plurnk-service",
    version: "1.10.1",
    timeoutMs: 5_000,
    stopTimeoutMs: 2_000,
    writeStdout: silent,
    writeStderr: silent,
    ...options,
});

test("{§release-candidate-graph} release probe authenticates its child-owned ephemeral listener and awaits graceful teardown", async () => {
    const dir = await mkdtemp(join(tmpdir(), "plurnk-release-probe-"));
    const cleanup = join(dir, "closed");
    const stale = createServer();
    try {
        await new Promise((resolve, reject) => {
            stale.once("error", reject);
            stale.listen(0, "127.0.0.1", resolve);
        });
        const address = stale.address();
        if (address === null || typeof address === "string") throw new Error("stale fixture did not bind TCP");
        const result = await runProbe({
            PLURNK_PORT: String(address.port),
            PLURNK_RELEASE_PROBE_CLEANUP: cleanup,
        });
        assert.notEqual(new URL(result.address).port, String(address.port), "operator/stale port input cannot select the probe listener");
        assert.equal(new URL(result.address).pathname, "/acp", "the full protocol endpoint is retained");
        await access(cleanup);
    } finally {
        await new Promise((resolve) => stale.close(resolve));
        await rm(dir, { recursive: true, force: true });
    }
});

for (const [mode, failure] of [
    ["no-auth", /listener returned 404 .*expected 401/u],
    ["bad-challenge", /listener did not advertise its Bearer credential authority/u],
    ["metadata-fails", /protected-resource metadata returned 500/u],
    ["bad-metadata", /protected-resource metadata did not advertise the configured OIDC issuer/u],
    ["invalid-access", /listener returned 401 .*expected 404/u],
]) test(`{§acp-http-authorization} release probe rejects ${mode} without bypassing authentication`, async () => {
    const dir = await mkdtemp(join(tmpdir(), "plurnk-release-probe-auth-"));
    const cleanup = join(dir, "closed");
    try {
        await assert.rejects(runProbe({
            PLURNK_RELEASE_PROBE_FIXTURE: mode,
            PLURNK_RELEASE_PROBE_CLEANUP: cleanup,
        }), failure);
        await access(cleanup);
    } finally { await rm(dir, { recursive: true, force: true }); }
});

test("{§release-candidate-graph} release probe rejects the spawned artifact's wrong version and still reaps it", async () => {
    const dir = await mkdtemp(join(tmpdir(), "plurnk-release-probe-version-"));
    const cleanup = join(dir, "closed");
    try {
        await assert.rejects(
            runProbe({
                PLURNK_RELEASE_PROBE_VERSION: "1.9.2",
                PLURNK_RELEASE_PROBE_CLEANUP: cleanup,
            }),
            /identified @plurnk\/plurnk-service@1\.9\.2; expected @plurnk\/plurnk-service@1\.10\.1/,
        );
        await access(cleanup);
    } finally { await rm(dir, { recursive: true, force: true }); }
});

test("{§release-candidate-graph} release probe rejects premature child exit with its exact status", async () => {
    await assert.rejects(
        runProbe({ PLURNK_RELEASE_PROBE_FIXTURE: "exit" }),
        /exited before readiness \(7\)/,
    );
});

test("{§release-candidate-graph} release probe rejects unsuccessful shutdown after successful readiness", async () => {
    await assert.rejects(
        runProbe({ PLURNK_RELEASE_PROBE_FIXTURE: "fail-stop" }),
        /installed daemon shutdown failed \(9\)/,
    );
});

test("{§release-candidate-graph} release probe reaps a nonresponsive daemon but does not call forced shutdown successful", async () => {
    await assert.rejects(
        runProbe({ PLURNK_RELEASE_PROBE_FIXTURE: "hang-stop" }, { stopTimeoutMs: 100 }),
        /installed daemon did not shut down within 100ms; forced termination \(SIGKILL\)/,
    );
});

test("{§release-candidate-graph} release probe preserves both a listener failure and an unsuccessful shutdown", async () => {
    await assert.rejects(
        runProbe({
            PLURNK_RELEASE_PROBE_FIXTURE: "fail-stop",
            PLURNK_RELEASE_PROBE_VERSION: "1.9.2",
        }),
        (error) => {
            assert.ok(error instanceof AggregateError);
            assert.equal(error.message, "installed daemon probe and teardown failed");
            assert.equal(error.errors.length, 2);
            assert.match(error.errors[0].message, /identified.*1\.9\.2; expected.*1\.10\.1/);
            assert.match(error.errors[1].message, /installed daemon shutdown failed \(9\)/);
            return true;
        },
    );
});

test("{§release-candidate-graph} release probe preserves a spawn failure instead of masking it during teardown", async () => {
    await assert.rejects(
        runProbe({}, { command: join(tmpdir(), "plurnk-missing-release-probe") }),
        { code: "ENOENT" },
    );
});

test("{§release-candidate-graph} release probe rejects a non-ACP responder and still reaps the child", async () => {
    const dir = await mkdtemp(join(tmpdir(), "plurnk-release-probe-http-"));
    const cleanup = join(dir, "closed");
    try {
        await assert.rejects(
            runProbe({
                PLURNK_RELEASE_PROBE_FIXTURE: "bad-http",
                PLURNK_RELEASE_PROBE_CLEANUP: cleanup,
            }),
            /listener returned 200 text\/plain/,
        );
        await access(cleanup);
    } finally { await rm(dir, { recursive: true, force: true }); }
});

const pkg = (name, version, fields = {}) => ({ name, version, ...fields });

test("{§release-candidate-graph} each dependency is checked against its own version, not a platform stamp", () => {
    const packages = [
        pkg("service", "2.4.0", { dependencies: { framework: "^3.1.0", extension: "2.0.1" } }),
        pkg("framework", "3.2.0"),
        pkg("extension", "2.0.1", { peerDependencies: { framework: ">=3.1.0 <4" } }),
    ];
    const graph = candidateGraph(packages);
    assert.deepEqual(publicationOrder(graph).map(({ name }) => name), ["framework", "extension", "service"]);
});

test("{§release-candidate-graph} an absent independent product is not inspected or required", () => {
    const graph = candidateGraph([pkg("hooks", "2.0.1", { peerDependencies: { modules: "^2.0.0" } })]);
    assert.deepEqual(publicationOrder(graph).map(({ name }) => name), ["hooks"]);
});

test("{§release-candidate-graph} invalid candidate edges identify the exact consumer and incompatible dependency", () => {
    for (const field of ["dependencies", "optionalDependencies", "peerDependencies", "devDependencies"]) {
        assert.throws(() => candidateGraph([
            pkg("extension", "2.0.0", { [field]: { framework: "^1.0.0" } }),
            pkg("framework", "2.0.0"),
        ]), new RegExp(`extension@2\\.0\\.0: ${field}\\.framework@\\^1\\.0\\.0 excludes candidate 2\\.0\\.0`));
    }
});

test("{§release-candidate-graph} compatibility uses ordinary SemVer ranges and does not require matching majors", () => {
    for (const range of ["^2.0.0", "~2.1.0", ">=2 <3", "^1 || ^2", "2.1.3"]) {
        assert.doesNotThrow(() => candidateGraph([
            pkg("consumer", "7.0.0", { dependencies: { framework: range } }), pkg("framework", "2.1.3"),
        ]));
    }
});

test("{§release-candidate-graph} duplicate identities and invalid package versions fail before publication", () => {
    assert.throws(() => candidateGraph([pkg("one", "2.0.0"), pkg("one", "2.1.0")]), /duplicate candidate package one/);
    assert.throws(() => candidateGraph([pkg("one", "next")]), /one: invalid package version/);
    for (const version of ["2.0.0-beta.1", "2.0.0+build", "v2.0.0"]) {
        assert.throws(() => candidateGraph([pkg("one", version)]), /expected stable major.minor.patch/);
    }
});

test("{§release-candidate-graph} build-only edges do not introduce runtime publication cycles", () => {
    const graph = candidateGraph([
        pkg("framework", "2.0.0", { devDependencies: { grammar: "2.0.0" } }),
        pkg("grammar", "2.0.0", { peerDependencies: { framework: "^2.0.0" } }),
    ]);
    assert.deepEqual(publicationOrder(graph).map(({ name }) => name), ["framework", "grammar"]);
});

test("{§release-candidate-graph} a runtime dependency cycle names the path and cannot publish partially", () => {
    assert.throws(() => publicationOrder(candidateGraph([
        pkg("one", "2.0.0", { dependencies: { two: "^2.0.0" } }),
        pkg("two", "2.0.0", { dependencies: { one: "^2.0.0" } }),
    ])), /publication cycle: one -> two -> one/);
});

const regName = "@plurnk/example";
const regVersion = "2.1.3";
const regCandidate = { name: regName, version: regVersion, integrity: "sha512-tested", commit: "a".repeat(40) };
const regError = (code) => Object.assign(new Error(code), { stdout: JSON.stringify({ error: { code } }) });

test("{§release-candidate-graph} registry queries the exact version even when it is not latest", async () => {
    const result = await registryPackage(regName, regVersion, async (spec) => {
        assert.equal(spec, `${regName}@${regVersion}`);
        return JSON.stringify({ name: regName, version: regVersion, "dist-tags": { latest: "3.0.0" } });
    });
    assert.equal(result.version, regVersion);
});

test("{§release-candidate-graph} npm 12's manifest array still verifies exact registry identity", async () => {
    const manifest = { name: regName, version: regVersion, dist: { integrity: regCandidate.integrity } };
    assert.deepEqual(await registryPackage(regName, regVersion, async () => JSON.stringify([manifest])), manifest);
    await assert.rejects(registryPackage(regName, regVersion, async () => JSON.stringify([{ ...manifest, version: "3.0.0" }])), /different identity/);
    await assert.rejects(registryPackage(regName, regVersion, async () => JSON.stringify([manifest, manifest])), /no unique package manifest/);
});

test("{§release-candidate-graph} only explicit missing-version evidence permits publication", async () => {
    assert.equal(await registryPackage(regName, regVersion, async () => { throw regError("E404"); }), undefined);
    for (const cause of [regError("E401"), regError("E500"), regError("ETIMEDOUT"), new Error("connection lost")]) {
        await assert.rejects(registryPackage(regName, regVersion, async () => { throw cause; }), (result) => {
            assert.equal(result.cause, cause);
            assert.match(result.message, /registry lookup failed/);
            return true;
        });
    }
});

test("{§release-candidate-graph} malformed and mismatched registry responses fail closed", async () => {
    await assert.rejects(registryPackage(regName, regVersion, async () => "not json"), SyntaxError);
    await assert.rejects(registryPackage(regName, regVersion, async () => JSON.stringify({ name: regName, version: "3.0.0" })), /different identity/);
});

test("{§release-candidate-graph} resuming an immutable version requires the same archive and source", () => {
    const published = { name: regName, version: regVersion, dist: { integrity: regCandidate.integrity }, gitHead: regCandidate.commit };
    assert.doesNotThrow(() => assertPublishedArtifact(regCandidate, published));
    for (const mismatch of [
        { version: "2.1.4" }, { name: "different" }, { dist: { integrity: "sha512-different" } }, { gitHead: "b".repeat(40) },
    ]) assert.throws(() => assertPublishedArtifact(regCandidate, { ...published, ...mismatch }), /differs/);
});

test("{§release-candidate-graph} registry visibility tolerates ordinary post-publication propagation", async () => {
    const observed = [null, "1.7.0", "1.8.0"];
    const waits = [];

    await awaitRegistryVersion({
        name: "@plurnk/example",
        version: "1.8.0",
        lookup: async () => observed.shift(),
        wait: async (milliseconds) => waits.push(milliseconds),
    });

    assert.equal(REGISTRY_VISIBILITY_ATTEMPTS, 90);
    assert.deepEqual(waits, [10_000, 10_000]);
});

test("{§release-candidate-graph} registry visibility remains bounded and names the unpublished artifact", async () => {
    let attempts = 0;

    await assert.rejects(
        awaitRegistryVersion({
            name: "@plurnk/example",
            subject: "example leaf",
            version: "1.8.0",
            attempts: 3,
            lookup: async () => {
                attempts += 1;
                return null;
            },
            wait: async () => undefined,
        }),
        /example leaf: published but the registry never served 1\.8\.0/,
    );
    assert.equal(attempts, 3);
});

test("{§release-finalization} publishServiceOciImage builds multi-arch images from git archive with ephemeral DOCKER_CONFIG and repairs missing floating tags idempotently", async () => {
    assert.deepEqual(releaseVersionTags("14.1.0"), ["14.1.0", "14.1", "14", "latest"]);

    const runCalls = [];
    const dockerCalls = [];
    const manifests = new Map();

    const mockFetch = async (url, init = {}) => {
        const parsed = new URL(url);
        if (parsed.pathname === "/token") {
            return new Response(JSON.stringify({ token: "ghcr-bearer" }), { status: 200 });
        }
        const match = /^\/v2\/plurnk\/plurnk-service\/manifests\/([^/]+)$/u.exec(parsed.pathname);
        if (match !== null) {
            const ref = match[1];
            if ((init.method ?? "GET") === "PUT") {
                manifests.set(ref, {
                    contentType: init.headers?.["Content-Type"] ?? "application/vnd.oci.image.index.v1+json",
                    body: Buffer.from(init.body),
                    digest: "sha256:index1410",
                });
                return new Response("", { status: 201 });
            }
            const found = manifests.get(ref);
            if (!found) return new Response("", { status: 404 });
            return new Response(found.body, {
                status: 200,
                headers: {
                    "content-type": found.contentType,
                    "docker-content-digest": found.digest,
                },
            });
        }
        throw new Error(`unexpected fetch: ${url}`);
    };

    const run = async (cmd, args) => {
        runCalls.push([cmd, ...args]);
        if (cmd === "git" && args[0] === "rev-parse") return COMMIT;
        if (cmd === "git" && args[0] === "show") return "1796601600";
        if (cmd === "git" && args[0] === "archive") {
            const outIdx = args.indexOf("--output");
            await writeFile(args[outIdx + 1], "");
            return "";
        }
        if (cmd === "tar") return "";
        if (cmd === "gh" && args[0] === "api") return "wikitopian";
        if (cmd === "gh" && args[0] === "auth") return "gho_ephemeral_token";
        throw new Error(`unexpected run: ${cmd} ${args.join(" ")}`);
    };

    let failBuildOnce = true;
    const loginDocker = async (cmd, args, opts) => {
        dockerCalls.push({
            cmd,
            args,
            dockerConfig: opts.env?.DOCKER_CONFIG ?? null,
            stdinLen: (opts.stdin ?? "").length,
        });
        assert.equal(args.some((a) => a.includes("gho_ephemeral_token")), false, "token must never appear in argv");
        if (args[0] === "buildx" && args[1] === "create") {
            return "ephemeral-builder-1\n";
        }
        if (args[0] === "buildx" && args[1] === "build") {
            if (failBuildOnce) {
                failBuildOnce = false;
                throw new Error("simulated transient buildx push failure");
            }
            for (const tag of ["14.1.0", "14.1", "14", "latest"]) {
                manifests.set(tag, {
                    contentType: "application/vnd.oci.image.index.v1+json",
                    body: Buffer.from("{\"schemaVersion\":2}"),
                    digest: "sha256:index1410",
                });
            }
        }
        return "";
    };

    // Failed build still tears down the ephemeral builder under the same isolated DOCKER_CONFIG.
    await assert.rejects(
        publishServiceOciImage(
            { root: "/repo", version: "14.1.0", commit: COMMIT },
            { run, fetchImpl: mockFetch, loginDocker, hasArm64Binfmt: () => true },
        ),
        /simulated transient buildx push failure/,
    );
    assert.equal(dockerCalls.length, 4);
    assert.deepEqual(dockerCalls[0].args, ["buildx", "create", "--driver", "docker-container", "--bootstrap"]);
    assert.deepEqual(dockerCalls[3].args, ["buildx", "rm", "-f", "ephemeral-builder-1"]);
    assert.ok(dockerCalls[0].dockerConfig, "DOCKER_CONFIG must be set");
    for (const call of dockerCalls) {
        assert.equal(call.dockerConfig, dockerCalls[0].dockerConfig, "all docker/buildx invocations share the ephemeral DOCKER_CONFIG");
    }

    dockerCalls.length = 0;
    const built = await publishServiceOciImage(
        { root: "/repo", version: "14.1.0", commit: COMMIT },
        { run, fetchImpl: mockFetch, loginDocker, hasArm64Binfmt: () => true },
    );
    assert.equal(built.built, true);
    assert.equal(dockerCalls.length, 4);
    assert.deepEqual(dockerCalls[0].args, ["buildx", "create", "--driver", "docker-container", "--bootstrap"]);
    assert.deepEqual(dockerCalls[1].args, ["login", "ghcr.io", "-u", "wikitopian", "--password-stdin"]);
    assert.ok(dockerCalls[2].args.includes("ephemeral-builder-1"));
    assert.ok(dockerCalls[2].args.includes("linux/amd64,linux/arm64"));
    assert.ok(dockerCalls[2].args.includes("ghcr.io/plurnk/plurnk-service:14"));
    assert.deepEqual(dockerCalls[3].args, ["buildx", "rm", "-f", "ephemeral-builder-1"]);
    for (const call of dockerCalls) {
        assert.equal(call.dockerConfig, dockerCalls[0].dockerConfig);
    }

    // Idempotent retry when :14 drifted repairs only :14 via registry PUT without invoking docker buildx.
    manifests.delete("14");
    dockerCalls.length = 0;
    const repaired = await publishServiceOciImage(
        { root: "/repo", version: "14.1.0", commit: COMMIT },
        { run, fetchImpl: mockFetch, loginDocker, hasArm64Binfmt: () => true },
    );
    assert.equal(repaired.built, false);
    assert.equal(dockerCalls.length, 0);
    assert.equal(manifests.get("14")?.digest, "sha256:index1410");
});

test("{§release-finalization} publishDevcontainerFeatureOci packages uncompressed feature layer and publishes standard devcontainer OCI manifests", async () => {
    const blobs = new Map();
    const manifests = new Map();

    const mockFetch = async (url, init = {}) => {
        const parsed = new URL(url);
        if (parsed.pathname === "/token") {
            return new Response(JSON.stringify({ token: "ghcr-dc-bearer" }), { status: 200 });
        }
        const blobHead = /^\/v2\/plurnk\/devcontainer-features\/plurnk\/blobs\/(sha256:[0-9a-f]+)$/u.exec(parsed.pathname);
        if (blobHead !== null && init.method === "HEAD") {
            return new Response("", { status: blobs.has(blobHead[1]) ? 200 : 404 });
        }
        if (parsed.pathname === "/v2/plurnk/devcontainer-features/plurnk/blobs/uploads/" && init.method === "POST") {
            return new Response("", {
                status: 202,
                headers: { location: "https://ghcr.io/v2/plurnk/devcontainer-features/plurnk/blobs/uploads/u1" },
            });
        }
        if (parsed.pathname.endsWith("/blobs/uploads/u1") && init.method === "PUT") {
            const digest = parsed.searchParams.get("digest");
            blobs.set(digest, Buffer.from(init.body));
            return new Response("", { status: 201 });
        }
        const manMatch = /^\/v2\/plurnk\/devcontainer-features\/plurnk\/manifests\/([^/]+)$/u.exec(parsed.pathname);
        if (manMatch !== null) {
            const ref = manMatch[1];
            if ((init.method ?? "GET") === "PUT") {
                manifests.set(ref, JSON.parse(Buffer.from(init.body).toString("utf8")));
                return new Response("", { status: 201 });
            }
            const existing = manifests.get(ref);
            if (!existing) return new Response("", { status: 404 });
            const raw = Buffer.from(JSON.stringify(existing, null, 2));
            return new Response(raw, { status: 200 });
        }
        throw new Error(`unexpected devcontainer fetch: ${init.method ?? "GET"} ${url}`);
    };

    const run = async (cmd, args, cwd) => {
        if (cmd === "git" && args[0] === "rev-parse") return COMMIT;
        if (cmd === "git" && args[0] === "show" && args[1].endsWith(":devcontainer/plurnk/devcontainer-feature.json")) {
            return JSON.stringify({ id: "plurnk", version: "1.0.0", name: "Plurnk" });
        }
        if (cmd === "git" && args[0] === "show" && args[1].endsWith(":devcontainer/plurnk/install.sh")) {
            return "#!/bin/sh\nset -eu\necho install\n";
        }
        if (cmd === "git" && args[0] === "show") return "1796601600";
        if (cmd === "tar") {
            await exec("tar", args, { cwd: repoRoot });
            return "";
        }
        if (cmd === "gh" && args[0] === "api") return "wikitopian";
        if (cmd === "gh" && args[0] === "auth") return "gho_ephemeral_token";
        throw new Error(`unexpected command in devcontainer test: ${cmd} ${args.join(" ")} (${cwd})`);
    };

    const result = await publishDevcontainerFeatureOci(
        { root: "/plurnk-cli", version: "14.1.0", commit: COMMIT },
        { run, fetchImpl: mockFetch },
    );
    assert.ok(result !== null);
    assert.deepEqual(result.tags, ["14.1.0", "14.1", "14", "latest"]);
    for (const tag of ["14.1.0", "14.1", "14", "latest"]) {
        const man = manifests.get(tag);
        assert.ok(man, `missing tag ${tag}`);
        assert.equal(man.config.mediaType, "application/vnd.devcontainers");
        assert.equal(man.layers[0].mediaType, "application/vnd.devcontainers.layer.v1+tar");
        assert.equal(man.layers[0].annotations["org.opencontainers.image.title"], "devcontainer-feature-plurnk.tgz");
        assert.equal(man.annotations["com.github.package.type"], "devcontainer_feature");
        const meta = JSON.parse(man.annotations["dev.containers.metadata"]);
        assert.equal(meta.id, "plurnk");
        assert.equal(meta.version, "14.1.0");
    }
});

test("{§release-candidate-graph} {§release-finalization} publishCandidateDistro and checkDistributionDrift keep homebrew-tap and plurnk-omarchy synchronized with @plurnk/plurnk", async () => {
    const scratch = await mkdtemp(join(tmpdir(), "plurnk-distro-test-"));
    try {
        const cliRoot = join(scratch, "plurnk");
        const serviceRoot = join(scratch, "plurnk-service");
        const tapRoot = join(scratch, "homebrew-tap");
        const omarchyRoot = join(scratch, "plurnk-omarchy");
        await mkdir(join(tapRoot, "Formula"), { recursive: true });
        await mkdir(join(omarchyRoot, "packaging", "omarchy-pkgs", "pkgbuilds", "plurnk"), { recursive: true });
        await mkdir(join(omarchyRoot, "packaging", "aur", "plurnk-bin"), { recursive: true });
        await mkdir(cliRoot, { recursive: true });
        await mkdir(serviceRoot, { recursive: true });

        const payload = Buffer.from("synthetic-cli-14-1-0-tarball", "utf8");
        const sha1 = createHash("sha1").update(payload).digest("hex");
        const sha512 = `sha512-${createHash("sha512").update(payload).digest("base64")}`;
        const sha256 = createHash("sha256").update(payload).digest("hex");
        const wrongSha = "0".repeat(64);
        const tarballUrl = "https://registry.npmjs.org/@plurnk/plurnk/-/plurnk-14.1.0.tgz";

        const mockFetch = async (url) => {
            if (String(url).endsWith("/latest") || String(url).endsWith("/14.1.0")) {
                return new Response(
                    JSON.stringify({
                        version: "14.1.0",
                        dist: { tarball: tarballUrl, shasum: sha1, integrity: sha512 },
                    }),
                    { status: 200 },
                );
            }
            if (String(url) === tarballUrl) {
                return new Response(payload, { status: 200 });
            }
            throw new Error(`unexpected distro fetch: ${String(url)}`);
        };

        const fetched = await fetchPublishedCliTarballMeta("14.1.0", mockFetch);
        assert.equal(fetched.version, "14.1.0");
        assert.equal(fetched.sha256, sha256);

        const writeTap = async (ver, sum) => {
            await writeFile(
                join(tapRoot, "Formula", "plurnk.rb"),
                `class Plurnk < Formula\n  url "https://registry.npmjs.org/@plurnk/plurnk/-/plurnk-${ver}.tgz"\n  sha256 "${sum}"\nend\n`,
                "utf8",
            );
        };
        const writeOmarchy = async (ver, sum) => {
            await writeFile(join(omarchyRoot, "manifest.json"), '{"schemaVersion":1,"id":"plurnk.omarchy"}\n', "utf8");
            const pkgbuildText = `pkgname=plurnk\npkgver=${ver}\nsha256sums=('${sum}')\n`;
            await writeFile(join(omarchyRoot, "packaging/omarchy-pkgs/pkgbuilds/plurnk/PKGBUILD"), pkgbuildText, "utf8");
            await writeFile(join(omarchyRoot, "packaging/aur/plurnk-bin/PKGBUILD"), pkgbuildText, "utf8");
            await writeFile(
                join(omarchyRoot, "packaging/aur/plurnk-bin/.SRCINFO"),
                `pkgbase = plurnk-bin\n\tpkgver = ${ver}\n\tprovides = plurnk=${ver}\n\tsha256sums = ${sum}\n`,
                "utf8",
            );
        };

        await writeTap("13.0.0", wrongSha);
        await writeOmarchy("12.0.0", wrongSha);

        const initialDrift = await checkDistributionDrift({ monorepoRoot: serviceRoot, fetchImpl: mockFetch });
        assert.deepEqual(initialDrift.checkedRepos, ["homebrew-tap", "plurnk-omarchy"]);
        assert.equal(initialDrift.violations.length, 4);

        const calls = [];
        let dirtyTap = true;
        const run = async (cmd, args, cwd) => {
            calls.push({ cmd, args, repo: path.basename(cwd) });
            const repo = path.basename(cwd);
            if (cmd === "git" && args[0] === "remote" && args[1] === "get-url" && args[2] === "origin") {
                return `ssh://git@ssh.possumtech.com/plurnk/${repo}.git`;
            }
            if (cmd === "git" && args[0] === "status") {
                if (repo === "homebrew-tap" && dirtyTap) return " M Formula/plurnk.rb";
                return "";
            }
            if (cmd === "git" && args[0] === "branch" && args[1] === "--show-current") return "main";
            if (cmd === "node" && args[0] === "scripts/update-formula.mjs") {
                await writeTap(args[1], sha256);
                return "";
            }
            if (cmd === "node" && args[0] === "scripts/update-pkgbuilds.mjs") {
                await writeOmarchy(args[1], sha256);
                return "";
            }
            return "";
        };

        // Fail closed if a sibling distro checkout has uncommitted edits.
        await assert.rejects(
            publishCandidateDistro(
                [{ repo: "plurnk", name: "@plurnk/plurnk", version: "14.1.0", root: cliRoot }],
                { run, monorepoRoot: serviceRoot, fetchImpl: mockFetch },
            ),
            /homebrew-tap: working tree is dirty/,
        );

        dirtyTap = false;
        calls.length = 0;
        const published = await publishCandidateDistro(
            [{ repo: "plurnk", name: "@plurnk/plurnk", version: "14.1.0", root: cliRoot }],
            { run, monorepoRoot: serviceRoot, fetchImpl: mockFetch },
        );
        assert.equal(published.length, 2);
        assert.equal(published[0].updated, true);
        assert.equal(published[1].updated, true);
        assert.ok(calls.some((c) => c.repo === "homebrew-tap" && c.cmd === "git" && c.args[0] === "commit" && c.args.includes("-S") && c.args.includes("chore(formula): bump plurnk to 14.1.0 (#1)")));
        assert.deepEqual(
            calls.find((c) => c.repo === "homebrew-tap" && c.cmd === "git" && c.args[0] === "merge" && c.args.includes("--no-ff"))?.args,
            ["merge", "--no-ff", "-S", "-m", "Merge branch 'chore/release-14-1-0' (#1)", "chore/release-14-1-0"],
        );
        assert.ok(calls.some((c) => c.repo === "plurnk-omarchy" && c.cmd === "git" && c.args[0] === "commit" && c.args.includes("-S") && c.args.includes("chore(packaging): bump plurnk recipes to 14.1.0 (#10)")));
        assert.deepEqual(
            calls.find((c) => c.repo === "plurnk-omarchy" && c.cmd === "git" && c.args[0] === "merge" && c.args.includes("--no-ff"))?.args,
            ["merge", "--no-ff", "-S", "-m", "Merge branch 'chore/release-14-1-0' (#10)", "chore/release-14-1-0"],
        );
        assert.ok(calls.some((c) => c.repo === "plurnk-omarchy" && c.cmd === "./scripts/check.sh"));
        for (const repo of ["homebrew-tap", "plurnk-omarchy"]) {
            const pushes = calls.filter((c) => c.repo === repo && c.args[0] === "push").map((c) => c.args);
            assert.deepEqual(pushes, [
                ["push", "origin", "main"],
                ["push", "--no-verify", "github", "origin/main:refs/heads/main"],
            ]);
        }

        const postSyncDrift = await inspectDistroPinStatus({
            homebrewRoot: tapRoot,
            omarchyRoot,
            expectedVersion: "14.1.0",
            expectedSha256: sha256,
        });
        assert.deepEqual(postSyncDrift.violations, []);

        // Idempotent retry performs no branch creation, commit, or push.
        calls.length = 0;
        const retried = await publishCandidateDistro(
            [{ repo: "plurnk", name: "@plurnk/plurnk", version: "14.1.0", root: cliRoot }],
            { run, monorepoRoot: serviceRoot, fetchImpl: mockFetch },
        );
        assert.deepEqual(retried, [
            { repo: "homebrew-tap", version: "14.1.0", updated: false },
            { repo: "plurnk-omarchy", version: "14.1.0", updated: false },
        ]);
        assert.equal(calls.some((c) => c.args[0] === "commit" || c.args[0] === "push"), false);
    } finally {
        await rm(scratch, { recursive: true, force: true });
    }
});
