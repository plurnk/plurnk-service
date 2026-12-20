import { readFile } from "node:fs/promises";
import path from "node:path";
import { usage } from "./lib/usage.mjs";

usage(import.meta, `
usage: node scripts/package-build-policy.mjs   (a step of npm run root:lint)
Every dist-shipping workspace owns build:clean, begins build with it, keeps emission in build:dist and builds from prepack.
Reads: every workspace's package.json.
Writes: violations to stdout; exit 1 on any.
`);

export const shipsDist = (manifest) => Array.isArray(manifest.files)
    && manifest.files.some((entry) => typeof entry === "string"
        && !entry.startsWith("!")
        && (entry === "dist" || entry.startsWith("dist/")));

export const packageBuildViolations = (dir, manifest, buildTsconfig = null) => {
    if (manifest.private === true || !shipsDist(manifest)) return [];

    const scripts = manifest.scripts ?? {};
    const violations = [];
    if (scripts["build:clean"] !== "rm -rf dist") {
        violations.push(`${dir}: build:clean must be exactly \`rm -rf dist\``);
    }
    if (typeof scripts.build !== "string" || !scripts.build.startsWith("npm run build:clean && ")) {
        violations.push(`${dir}: build must begin with \`npm run build:clean && \``);
    }
    if (typeof scripts["build:dist"] !== "string" || scripts["build:dist"].length === 0) {
        violations.push(`${dir}: a dist-shipping package must declare build:dist`);
    } else if (scripts["build:dist"].includes("rm -rf dist")) {
        violations.push(`${dir}: build:dist must emit only; build:clean owns deletion`);
    }
    if (scripts.prepack !== "npm run build") {
        violations.push(`${dir}: prepack must invoke the complete public build`);
    }
    if (buildTsconfig?.compilerOptions?.sourceMap === true && buildTsconfig?.compilerOptions?.inlineSources !== true) {
        violations.push(`${dir}: tsconfig.build.json enables sourceMap without inlineSources`);
    }
    return violations;
};

export const packageLicenseViolations = (dir, manifest, rootLicense, workspaceLicense) => {
    if (manifest.private === true) return [];
    if (workspaceLicense === null) {
        return [`${dir}: publishable workspace is missing LICENSE`];
    }
    if (workspaceLicense !== rootLicense) {
        return [`${dir}: LICENSE differs from root LICENSE`];
    }
    return [];
};

export const workspaceOrderViolations = (entries) => {
    const indexByName = new Map(entries.map(({ dir, manifest }, index) => [manifest.name, { dir, index }]));
    const violations = [];
    for (let index = 0; index < entries.length; index += 1) {
        const { dir, manifest } = entries[index];
        for (const section of ["dependencies", "peerDependencies", "optionalDependencies", "devDependencies"]) {
            for (const dep of Object.keys(manifest[section] ?? {})) {
                const target = indexByName.get(dep);
                if (target !== undefined && target.index > index) {
                    violations.push(`${dir}: precedes workspace dependency ${dep} (${target.dir}) in package.json#workspaces`);
                }
            }
        }
    }
    return violations;
};

export const inspectPackageBuilds = async (root) => {
    const rootManifest = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"));
    if (!Array.isArray(rootManifest.workspaces)) {
        throw new Error("root package.json must declare workspaces");
    }
    const rootLicense = await readFile(path.join(root, "LICENSE"), "utf8");

    const violations = [];
    const entries = [];
    let distPackages = 0;
    for (const dir of rootManifest.workspaces) {
        const manifest = JSON.parse(await readFile(path.join(root, dir, "package.json"), "utf8"));
        entries.push({ dir, manifest });
        let buildTsconfig = null;
        let workspaceLicense = null;
        try {
            workspaceLicense = await readFile(path.join(root, dir, "LICENSE"), "utf8");
        } catch (error) {
            if (error?.code !== "ENOENT") throw error;
        }
        if (manifest.private !== true && shipsDist(manifest)) {
            distPackages++;
            try {
                buildTsconfig = JSON.parse(await readFile(path.join(root, dir, "tsconfig.build.json"), "utf8"));
            } catch (error) {
                if (error?.code !== "ENOENT") throw error;
            }
        }
        violations.push(
            ...packageLicenseViolations(dir, manifest, rootLicense, workspaceLicense),
            ...packageBuildViolations(dir, manifest, buildTsconfig),
        );
    }
    violations.push(...workspaceOrderViolations(entries));
    return { distPackages, violations };
};

if (import.meta.main) {
    const root = path.resolve(import.meta.dirname, "..");
    const { distPackages, violations } = await inspectPackageBuilds(root);
    if (violations.length > 0) {
        throw new Error(`package build policy violations:\n  ${violations.join("\n  ")}`);
    }
    console.log(`package build policy OK: ${distPackages} dist-shipping workspace(s)`);
}
