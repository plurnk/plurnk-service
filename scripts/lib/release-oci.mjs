// {§release-finalization}: multi-arch OCI container image (`ghcr.io/plurnk/plurnk-service`) and
// OCI Dev Container Feature (`ghcr.io/plurnk/devcontainer-features/plurnk`) publication.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

const OCI_MANIFEST_MEDIA_TYPE = "application/vnd.oci.image.manifest.v1+json";
const OCI_INDEX_ACCEPT = [
    "application/vnd.oci.image.index.v1+json",
    "application/vnd.docker.distribution.manifest.list.v2+json",
    OCI_MANIFEST_MEDIA_TYPE,
].join(", ");
const DEVCONTAINER_CONFIG_MEDIA_TYPE = "application/vnd.devcontainers";
const DEVCONTAINER_LAYER_MEDIA_TYPE = "application/vnd.devcontainers.layer.v1+tar";
const SERVICE_OCI_REPO = "plurnk/plurnk-service";
const DEVCONTAINER_OCI_REPO = "plurnk/devcontainer-features/plurnk";

export const releaseVersionTags = (version) => {
    const match = /^(\d+)\.(\d+)\.(\d+)$/u.exec(version);
    if (match === null) throw new Error(`invalid release version for OCI tagging: ${version}`);
    const [, major, minor] = match;
    return [version, `${major}.${minor}`, major, "latest"];
};

const sha256Digest = (bytes) => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;

const spawnWithInput = (command, args, { cwd, env = process.env, stdin = "" }) =>
    new Promise((accept, reject) => {
        const child = spawn(command, args, {
            cwd,
            env,
            stdio: ["pipe", "pipe", "pipe"],
        });
        let stdout = "";
        let stderr = "";
        child.stdout.setEncoding("utf8");
        child.stderr.setEncoding("utf8");
        child.stdout.on("data", (chunk) => { stdout += chunk; });
        child.stderr.on("data", (chunk) => { stderr += chunk; });
        child.once("error", reject);
        child.once("close", (code) => {
            if (code === 0) accept(stdout.trim());
            else reject(new Error(`${command} ${args[0] ?? ""} exited ${code}: ${stderr.trim() || stdout.trim()}`));
        });
        child.stdin.end(stdin);
    });

export const exchangeGhcrBearerToken = async ({ ociRepo, login, ghToken, scopes = "pull,push" }, fetchImpl = fetch) => {
    const basic = Buffer.from(`${login}:${ghToken}`, "utf8").toString("base64");
    const url = `https://ghcr.io/token?service=ghcr.io&scope=repository:${ociRepo}:${scopes}`;
    const response = await fetchImpl(url, {
        headers: { Authorization: `Basic ${basic}` },
    });
    if (!response.ok) {
        throw new Error(`GHCR token exchange failed for ${ociRepo} (${response.status})`);
    }
    const body = await response.json();
    if (typeof body?.token !== "string" || body.token.length === 0) {
        throw new Error(`GHCR token response for ${ociRepo} omitted token`);
    }
    return body.token;
};

const getGhcrManifest = async ({ ociRepo, reference, bearerToken, accept = OCI_INDEX_ACCEPT }, fetchImpl = fetch) => {
    const response = await fetchImpl(`https://ghcr.io/v2/${ociRepo}/manifests/${reference}`, {
        headers: {
            Authorization: `Bearer ${bearerToken}`,
            Accept: accept,
        },
    });
    if (response.status === 404) return null;
    if (!response.ok) {
        throw new Error(`GHCR manifest check failed for ${ociRepo}:${reference} (${response.status})`);
    }
    const contentType = response.headers.get("content-type") ?? OCI_MANIFEST_MEDIA_TYPE;
    const rawBytes = Buffer.from(await response.arrayBuffer());
    const digest = response.headers.get("docker-content-digest") ?? sha256Digest(rawBytes);
    return { contentType, rawBytes, digest };
};

const putGhcrManifest = async ({ ociRepo, reference, contentType, rawBytes, bearerToken }, fetchImpl = fetch) => {
    const response = await fetchImpl(`https://ghcr.io/v2/${ociRepo}/manifests/${reference}`, {
        method: "PUT",
        headers: {
            Authorization: `Bearer ${bearerToken}`,
            "Content-Type": contentType,
        },
        body: rawBytes,
    });
    if (!response.ok) {
        const text = await response.text().catch(() => "");
        throw new Error(`GHCR manifest upload failed for ${ociRepo}:${reference} (${response.status}): ${text.slice(0, 240)}`);
    }
};

const ensureGhcrBlob = async ({ ociRepo, bytes, bearerToken }, fetchImpl = fetch) => {
    const digest = sha256Digest(bytes);
    const head = await fetchImpl(`https://ghcr.io/v2/${ociRepo}/blobs/${digest}`, {
        method: "HEAD",
        headers: { Authorization: `Bearer ${bearerToken}` },
    });
    if (head.ok) return { digest, size: bytes.byteLength, uploaded: false };
    if (head.status !== 404) {
        throw new Error(`GHCR blob probe failed for ${ociRepo}@${digest} (${head.status})`);
    }
    const start = await fetchImpl(`https://ghcr.io/v2/${ociRepo}/blobs/uploads/`, {
        method: "POST",
        headers: {
            Authorization: `Bearer ${bearerToken}`,
            "Content-Length": "0",
        },
    });
    if (start.status !== 202) {
        throw new Error(`GHCR blob upload start failed for ${ociRepo}@${digest} (${start.status})`);
    }
    const location = start.headers.get("location");
    if (!location) {
        throw new Error(`GHCR blob upload start for ${ociRepo}@${digest} omitted Location header`);
    }
    const uploadUrl = new URL(location, "https://ghcr.io");
    uploadUrl.searchParams.set("digest", digest);
    const put = await fetchImpl(uploadUrl.href, {
        method: "PUT",
        headers: {
            Authorization: `Bearer ${bearerToken}`,
            "Content-Type": "application/octet-stream",
            "Content-Length": String(bytes.byteLength),
        },
        body: bytes,
    });
    if (put.status !== 201) {
        const text = await put.text().catch(() => "");
        throw new Error(`GHCR blob upload failed for ${ociRepo}@${digest} (${put.status}): ${text.slice(0, 240)}`);
    }
    return { digest, size: bytes.byteLength, uploaded: true };
};

const resolveGhCredentials = async (root, run) => {
    const login = (await run("gh", ["api", "user", "--jq", ".login"], root)).trim();
    const ghToken = (await run("gh", ["auth", "token"], root)).trim();
    if (!login || !ghToken) {
        throw new Error("GitHub CLI authentication (`gh auth status` with write:packages) is required for GHCR OCI publication");
    }
    return { login, ghToken };
};

export const publishServiceOciImage = async (
    { root, version, commit },
    {
        run,
        fetchImpl = fetch,
        loginDocker = spawnWithInput,
        hasArm64Binfmt = () => existsSync("/proc/sys/fs/binfmt_misc/qemu-aarch64"),
    },
) => {
    const tags = releaseVersionTags(version);
    const revision = (await run("git", ["rev-parse", `${commit}^{commit}`], root)).trim();
    const { login, ghToken } = await resolveGhCredentials(root, run);
    const bearerToken = await exchangeGhcrBearerToken({ ociRepo: SERVICE_OCI_REPO, login, ghToken }, fetchImpl);

    const existingExact = await getGhcrManifest(
        { ociRepo: SERVICE_OCI_REPO, reference: version, bearerToken },
        fetchImpl,
    );
    if (existingExact !== null) {
        for (const tag of tags.slice(1)) {
            const current = await getGhcrManifest({ ociRepo: SERVICE_OCI_REPO, reference: tag, bearerToken }, fetchImpl);
            if (current === null || current.digest !== existingExact.digest) {
                await putGhcrManifest({
                    ociRepo: SERVICE_OCI_REPO,
                    reference: tag,
                    contentType: existingExact.contentType,
                    rawBytes: existingExact.rawBytes,
                    bearerToken,
                }, fetchImpl);
            }
        }
        return { image: `ghcr.io/${SERVICE_OCI_REPO}`, tags, built: false };
    }

    if (!hasArm64Binfmt()) {
        await run("docker", ["run", "--privileged", "--rm", "tonistiigi/binfmt", "--install", "arm64"], root);
    }

    const commitEpoch = (await run("git", ["show", "-s", "--format=%ct", revision], root)).trim();
    const scratch = await mkdtemp(path.join(tmpdir(), "plurnk-oci-service-"));
    const dockerConfigDir = path.join(scratch, "docker-config");
    const dockerEnv = { ...process.env, DOCKER_CONFIG: dockerConfigDir };
    let builder = null;
    try {
        const archiveTar = path.join(scratch, "source.tar");
        const contextDir = path.join(scratch, "context");
        await mkdir(contextDir, { recursive: true });
        await mkdir(dockerConfigDir, { recursive: true, mode: 0o700 });
        await chmod(dockerConfigDir, 0o700);

        await run("git", ["archive", "--format=tar", "--output", archiveTar, revision], root);
        await run("tar", ["-xf", archiveTar, "-C", contextDir], root);

        builder = (
            await loginDocker(
                "docker",
                ["buildx", "create", "--driver", "docker-container", "--bootstrap"],
                { cwd: root, env: dockerEnv },
            )
        ).trim();
        if (!builder) {
            throw new Error("docker buildx create returned an empty builder name");
        }

        await loginDocker("docker", ["login", "ghcr.io", "-u", login, "--password-stdin"], {
            cwd: root,
            env: dockerEnv,
            stdin: `${ghToken}\n`,
        });

        const tagArgs = tags.flatMap((tag) => ["-t", `ghcr.io/${SERVICE_OCI_REPO}:${tag}`]);
        await loginDocker(
            "docker",
            [
                "buildx",
                "build",
                "--builder",
                builder,
                "--platform",
                "linux/amd64,linux/arm64",
                "--build-arg",
                `SOURCE_REVISION=${revision}`,
                "--build-arg",
                `SOURCE_DATE_EPOCH=${commitEpoch}`,
                "--label",
                `org.opencontainers.image.version=${version}`,
                "--label",
                `org.opencontainers.image.revision=${revision}`,
                ...tagArgs,
                "--push",
                contextDir,
            ],
            { cwd: root, env: dockerEnv },
        );
    } finally {
        if (builder) {
            await loginDocker("docker", ["buildx", "rm", "-f", builder], {
                cwd: root,
                env: dockerEnv,
            }).catch(() => {});
        }
        await rm(scratch, { recursive: true, force: true });
    }
    return { image: `ghcr.io/${SERVICE_OCI_REPO}`, tags, built: true };
};

export const publishDevcontainerFeatureOci = async (
    { root, version, commit },
    { run, fetchImpl = fetch },
) => {
    const revision = (await run("git", ["rev-parse", `${commit}^{commit}`], root)).trim();
    let rawFeatureJson;
    let rawInstallSh;
    try {
        rawFeatureJson = await run("git", ["show", `${revision}:devcontainer/plurnk/devcontainer-feature.json`], root);
        rawInstallSh = await run("git", ["show", `${revision}:devcontainer/plurnk/install.sh`], root);
    } catch {
        return null;
    }

    const parsedFeature = JSON.parse(rawFeatureJson);
    if (parsedFeature.id !== "plurnk") {
        throw new Error(`devcontainer-feature.json id must be 'plurnk', got ${JSON.stringify(parsedFeature.id)}`);
    }
    const stampedFeature = { ...parsedFeature, version };
    const commitEpoch = (await run("git", ["show", "-s", "--format=%ct", revision], root)).trim();
    const tags = releaseVersionTags(version);

    const scratch = await mkdtemp(path.join(tmpdir(), "plurnk-oci-devcontainer-"));
    let layerBytes;
    try {
        const stageDir = path.join(scratch, "feature");
        const tarFile = path.join(scratch, "devcontainer-feature-plurnk.tgz");
        await mkdir(stageDir, { recursive: true });
        await writeFile(path.join(stageDir, "devcontainer-feature.json"), `${JSON.stringify(stampedFeature, null, 4)}\n`, { mode: 0o644 });
        await writeFile(path.join(stageDir, "install.sh"), `${rawInstallSh.replace(/\r\n/gu, "\n").trimEnd()}\n`, { mode: 0o755 });
        await chmod(path.join(stageDir, "install.sh"), 0o755);
        await run(
            "tar",
            [
                "--sort=name",
                `--mtime=@${commitEpoch}`,
                "--owner=0",
                "--group=0",
                "--numeric-owner",
                "-cf",
                tarFile,
                "-C",
                stageDir,
                ".",
            ],
            root,
        );
        layerBytes = await readFile(tarFile);
    } finally {
        await rm(scratch, { recursive: true, force: true });
    }

    const { login, ghToken } = await resolveGhCredentials(root, run);
    const bearerToken = await exchangeGhcrBearerToken({ ociRepo: DEVCONTAINER_OCI_REPO, login, ghToken }, fetchImpl);

    const configBytes = Buffer.from("{}", "utf8");
    const configBlob = await ensureGhcrBlob({ ociRepo: DEVCONTAINER_OCI_REPO, bytes: configBytes, bearerToken }, fetchImpl);
    const layerBlob = await ensureGhcrBlob({ ociRepo: DEVCONTAINER_OCI_REPO, bytes: layerBytes, bearerToken }, fetchImpl);

    const manifestObject = {
        schemaVersion: 2,
        mediaType: OCI_MANIFEST_MEDIA_TYPE,
        config: {
            mediaType: DEVCONTAINER_CONFIG_MEDIA_TYPE,
            digest: configBlob.digest,
            size: configBlob.size,
        },
        layers: [
            {
                mediaType: DEVCONTAINER_LAYER_MEDIA_TYPE,
                digest: layerBlob.digest,
                size: layerBlob.size,
                annotations: {
                    "org.opencontainers.image.title": "devcontainer-feature-plurnk.tgz",
                },
            },
        ],
        annotations: {
            "dev.containers.metadata": JSON.stringify(stampedFeature),
            "com.github.package.type": "devcontainer_feature",
        },
    };
    const manifestBytes = Buffer.from(JSON.stringify(manifestObject, null, 2), "utf8");
    const manifestDigest = sha256Digest(manifestBytes);

    for (const tag of tags) {
        const current = await getGhcrManifest({
            ociRepo: DEVCONTAINER_OCI_REPO,
            reference: tag,
            bearerToken,
            accept: OCI_MANIFEST_MEDIA_TYPE,
        }, fetchImpl);
        if (current === null || current.digest !== manifestDigest) {
            await putGhcrManifest({
                ociRepo: DEVCONTAINER_OCI_REPO,
                reference: tag,
                contentType: OCI_MANIFEST_MEDIA_TYPE,
                rawBytes: manifestBytes,
                bearerToken,
            }, fetchImpl);
        }
    }

    return { artifact: `ghcr.io/${DEVCONTAINER_OCI_REPO}`, tags, digest: manifestDigest };
};

export const publishCandidateOci = async (packages, deps) => {
    const results = [];
    for (const item of packages) {
        if (item.repo === "plurnk-service" && item.name === "@plurnk/plurnk-service") {
            results.push(await publishServiceOciImage(item, deps));
        } else if (item.repo === "plurnk" && item.name === "@plurnk/plurnk") {
            const published = await publishDevcontainerFeatureOci(item, deps);
            if (published !== null) results.push(published);
        }
    }
    return results;
};
