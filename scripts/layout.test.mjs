import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { access, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";
import { tmpdir } from "node:os";
import path, { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { inspectClones } from "./audit/clones.mjs";
import { inspectDirections } from "./audit/direction.mjs";
import { CORE_ORGAN_LAYERS } from "./lib/dependency-cruiser.mjs";

const root = join(import.meta.dirname, "..");
const rootUrl = new URL("../", import.meta.url);
const CODE = /\.(?:mjs|js|ts|mts|sh)$/u;
const isCode = (name) => CODE.test(name) && !/\.test\.[^.]+$/u.test(name) && !name.endsWith(".d.mts");

const packages = async () => {
    const read = async (base) => JSON.parse(await readFile(join(root, base, "package.json"), "utf8"));
    const rootManifest = await read("");
    const hooks = await readdir(join(root, ".githooks"));
    const hookText = (await Promise.all(hooks.map((hook) => readFile(join(root, ".githooks", hook), "utf8")))).join("\n");
    const entries = [{ base: "", text: [...Object.values(rootManifest.scripts ?? {}), hookText].join("\n") }];
    for (const workspace of rootManifest.workspaces) {
        entries.push({ base: workspace, text: Object.values((await read(workspace)).scripts ?? {}).join("\n") });
    }
    return entries;
};

const codeFiles = async (directory) => {
    let entries;
    try { entries = await readdir(join(root, directory), { withFileTypes: true }); } catch { return []; }
    return entries.filter((entry) => entry.isFile() && isCode(entry.name)).map((entry) => entry.name);
};

const named = (all, own, relative) => own.text.includes(relative)
    || all.some((each) => each.text.includes(own.base === "" ? relative : join(own.base, relative)));

test("{§scripts-layout} every code file at the top of a scripts/ directory, or under the root's audit/, is named by a package.json script or a git hook", async () => {
    const all = await packages();
    let seen = 0;
    for (const own of all) {
        for (const directory of own.base === "" ? ["scripts", "scripts/audit"] : ["scripts"]) {
            for (const name of await codeFiles(join(own.base, directory))) {
                const relative = join(directory, name);
                seen += 1;
                assert.ok(named(all, own, relative), `${join(own.base, relative)}: nothing names it; a module belongs under scripts/lib/`);
            }
        }
    }
    assert.ok(seen > 0);
});

test("{§scripts-layout} nothing names a module under a scripts/lib/", async () => {
    const all = await packages();
    let seen = 0;
    for (const own of all) {
        for (const name of await codeFiles(join(own.base, "scripts/lib"))) {
            const relative = join("scripts/lib", name);
            seen += 1;
            assert.ok(!named(all, own, relative), `${join(own.base, relative)}: a package.json script or a hook names it; an entry point belongs at the top of scripts/`);
        }
    }
    assert.ok(seen > 0);
});

const teaching = await readFile(join(root, "AGENTS.md"), "utf8");
const manifestOf = async (directory) => JSON.parse(await readFile(join(root, directory, "package.json"), "utf8"));
const rootManifest = await manifestOf("");
const allPackages = new Map([["", rootManifest]]);
for (const workspace of rootManifest.workspaces) allPackages.set(workspace, await manifestOf(workspace));
const directoryOf = (target) => {
    for (const [directory, manifest] of allPackages) if (manifest.name === target || directory === target) return directory;
    return undefined;
};
const everyScript = new Set([...allPackages.values()].flatMap((manifest) => Object.keys(manifest.scripts ?? {})));
const tokens = [...teaching.matchAll(/`([^`\n]+)`/gu)].map(([, token]) => token);

test("{§scripts-layout} every npm command AGENTS.md spells is a script of the package it names", () => {
    const mentions = [...teaching.matchAll(/npm (?:run(?: -s)?\s+([\w:.-]+)|(test|start)\b)(?:[^`\n]*?(?:-w|--workspace)[ =]([@\w/.-]+))?/gu)];
    assert.ok(mentions.length >= 10, `found ${mentions.length} npm commands`);
    for (const [spelled, name, bare, target] of mentions) {
        const script = name ?? bare;
        const directory = target === undefined ? "" : directoryOf(target);
        assert.notEqual(directory, undefined, `${spelled}: ${target} is not a workspace`);
        const scripts = Object.keys(allPackages.get(directory).scripts ?? {});
        assert.ok(scripts.includes(script), `${spelled}: ${script} is not a script of ${directory || "the root"}`);
    }
});

test("{§scripts-layout} every script name AGENTS.md mentions exists in some package", () => {
    const names = tokens.filter((token) => /^[a-z][\w-]*(?::[\w-]+)+$/u.test(token));
    assert.ok(names.length >= 5, `found ${names.length} script names`);
    for (const name of names) assert.ok(everyScript.has(name), `${name}: no package.json has this script`);
});

test("{§scripts-layout} every repository path AGENTS.md names exists", async () => {
    const paths = tokens.filter((token) => /^(?:[\w.-]+\/)+[\w.-]+$/u.test(token) && !/^(?:\.\.|@|~|\$)/u.test(token));
    assert.ok(paths.length >= 10, `found ${paths.length} paths`);
    for (const rel of paths) await assert.doesNotReject(access(join(root, rel)), `${rel}: named by AGENTS.md but absent`);
});

test("{§native-source-toolchain} the root pins the ordinary Node and npm toolchain", async () => {
    const manifest = JSON.parse(await readFile(new URL("package.json", rootUrl), "utf8"));
    assert.equal(manifest.engines.node, ">=26");
    assert.equal(manifest.packageManager, "npm@12.2.3");
    assert.equal(manifest.scripts.prepare, "git config core.hooksPath .githooks && npm run build");
    assert.equal(manifest.scripts["config:defaults"], "node --conditions=plurnk-dev plurnk-core/src/service.ts config defaults");
    assert.equal(await readFile(new URL(".node-version", rootUrl), "utf8"), "26\n");
});

test("{§native-source-toolchain} source checking has one modern ECMAScript module contract", async () => {
    const { compilerOptions } = JSON.parse(await readFile(new URL("tsconfig.base.json", rootUrl), "utf8"));
    assert.equal(compilerOptions.target, "ESNext");
    assert.deepEqual(compilerOptions.lib, ["ESNext"]);
    assert.equal(compilerOptions.module, "NodeNext");
    assert.equal(compilerOptions.moduleResolution, "NodeNext");
    assert.equal(compilerOptions.erasableSyntaxOnly, true);
    assert.equal(compilerOptions.verbatimModuleSyntax, true);
    const { workspaces } = JSON.parse(await readFile(new URL("package.json", rootUrl), "utf8"));
    for (const workspace of workspaces.filter((name) => name !== "plurnk-spec-check")) {
        const config = JSON.parse(await readFile(new URL(`${workspace}/tsconfig.json`, rootUrl), "utf8"));
        assert.equal(config.extends, "../tsconfig.base.json", workspace);
        for (const option of ["target", "lib", "module", "moduleResolution", "erasableSyntaxOnly", "verbatimModuleSyntax"]) {
            assert.equal(Object.hasOwn(config.compilerOptions ?? {}, option), false,
                `${workspace} inherits ${option}; browser-specific checking belongs in its own config`);
        }
    }
});

test("{§lint-gate} every file the type-aware lint reads is in the program of a tsconfig.json", async () => {
    const repository = fileURLToPath(rootUrl);
    const tracked = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard"], { cwd: repository, encoding: "utf8" })
        .split("\n").filter(Boolean);
    const { ignorePatterns } = JSON.parse((await readFile(new URL(".oxlintrc.json", rootUrl), "utf8")).replaceAll(/^\s*\/\/.*$/gmu, ""));
    const ignored = ignorePatterns.map((pattern) => {
        const directory = /^\*\*\/([^/*]+)\/\*\*$/u.exec(pattern)?.[1];
        assert.ok(directory, `${pattern} names one directory`);
        return directory;
    });
    const contained = new Set();
    for (const project of tracked.filter((file) => path.basename(file) === "tsconfig.json")) {
        const program = execFileSync(path.join(repository, "node_modules/.bin/tsc"), ["--listFilesOnly", "-p", project], { cwd: repository, encoding: "utf8" });
        for (const file of program.split("\n").filter(Boolean)) contained.add(path.resolve(repository, file));
    }
    const outside = tracked
        .filter((file) => /\.[cm]?[jt]sx?$/u.test(file) && !path.dirname(file).split("/").some((segment) => ignored.includes(segment)))
        .filter((file) => !contained.has(path.resolve(repository, file)));
    assert.deepEqual(outside, [], "files in no tsconfig.json program");
});

const directionFixture = async (t, sources) => {
    const tempRoot = await mkdtemp(join(tmpdir(), "plurnk-direction-"));
    t.after(() => rm(tempRoot, { recursive: true, force: true }));
    const workspaces = [...new Set(Object.keys(sources).map((name) => name.split("/")[0]))];
    await writeFile(join(tempRoot, "package.json"), JSON.stringify({ workspaces, type: "module" }));
    for (const [file, source] of Object.entries(sources)) {
        const input = join(tempRoot, file);
        const output = input.replace("/src/", "/dist/").replace(/\.ts$/u, ".js");
        await mkdir(dirname(input), { recursive: true });
        await mkdir(dirname(output), { recursive: true });
        await writeFile(input, source);
        await writeFile(output, stripTypeScriptTypes(source));
    }
    return tempRoot;
};

test("{§lint-gate} runtime direction audit excludes erased imports and re-exports without interpreting TypeScript", async (t) => {
    const tempRoot = await directionFixture(t, {
        "plurnk-core/src/a.ts": 'import type { B } from "./b.js"; export type { B } from "./b.js"; export type A = B; export const a = 1;',
        "plurnk-core/src/b.ts": 'import { a } from "./a.js"; export type B = number; export const b = a;',
    });
    await writeFile(join(tempRoot, "plurnk-core/dist/a.d.ts"), 'export type A = import("./types.ts").A;');
    const report = await inspectDirections(tempRoot);
    assert.deepEqual(report.violations, []);
    assert.equal(report.modules.length, 2);
    assert.deepEqual(report.modules.find(({ source }) => source.endsWith("/a.js")).dependencies, []);
    assert.equal(report.modules.find(({ source }) => source.endsWith("/b.js")).dependencies.length, 1);
});

test("{§lint-gate} runtime direction audit retains a side-effect edge beside a type-only import", async (t) => {
    const tempRoot = await directionFixture(t, {
        "plurnk-core/src/a.ts": 'import type { B } from "./b.js"; import "./b.js"; export type A = B; export const a = 1;',
        "plurnk-core/src/b.ts": 'import { a } from "./a.js"; export type B = number; export const b = a;',
    });
    const { violations } = await inspectDirections(tempRoot);
    assert.ok(violations.some(({ rule }) => rule.name === "no-circular"));
});

test("{§lint-gate} runtime direction audit enforces owner boundaries on emitted imports", async (t) => {
    const tempRoot = await directionFixture(t, {
        "plurnk-core/src/index.ts": "export const value = 1;",
        "plurnk-parser/src/index.ts": "export const parse = 1;",
        "plurnk-mimetypes/src/index.ts": 'export { value } from "../../plurnk-mimetypes-text-plain/dist/index.js";',
        "plurnk-mimetypes-text-plain/src/index.ts": 'export { value } from "../../plurnk-core/dist/index.js";',
        "plurnk-schedule/src/index.ts": 'export { parse } from "../../plurnk-parser/dist/index.js";',
    });
    const names = new Set((await inspectDirections(tempRoot)).violations.map(({ rule }) => rule.name));
    assert.ok(names.has("no-leaf-to-core"));
    assert.ok(names.has("no-framework-to-own-leaf"));
    assert.ok(names.has("parser-only-where-declared"));
});

test("{§lint-gate} runtime direction audit reports unresolved imports and refuses missing build output", async (t) => {
    const tempRoot = await directionFixture(t, { "plurnk-core/src/a.ts": 'import "./absent.js";' });
    assert.ok((await inspectDirections(tempRoot)).violations.some(({ rule }) => rule.name === "no-unresolved"));
    await rm(join(tempRoot, "plurnk-core/dist"), { recursive: true });
    await assert.rejects(inspectDirections(tempRoot), /plurnk-core.*no built JavaScript/);
});

test("{§lint-gate} runtime direction audit scans shipped JS for dist-less workspaces", async (t) => {
    const tempRoot = await directionFixture(t, { "plurnk-core/src/a.ts": "export const a = 1;" });
    await mkdir(join(tempRoot, "plurnk-spec-check"), { recursive: true });
    await writeFile(join(tempRoot, "plurnk-spec-check/package.json"), JSON.stringify({ files: ["check.mjs", "README.md"] }));
    await writeFile(join(tempRoot, "plurnk-spec-check/check.mjs"), "export const ok = true;");
    await writeFile(join(tempRoot, "package.json"), JSON.stringify({ workspaces: ["plurnk-core", "plurnk-spec-check"], type: "module" }));
    const report = await inspectDirections(tempRoot);
    assert.deepEqual(report.violations, []);
    assert.equal(report.modules.length, 2);
});

test("{§lint-gate} every production entry directly under plurnk-core/src belongs to a declared VM organ layer", async () => {
    const entries = await readdir(join(root, "plurnk-core/src"), { withFileTypes: true });
    const productionEntries = entries
        .map((entry) => entry.name)
        .filter((name) => !/\.test\.[^.]+$/u.test(name))
        .toSorted();
    const declaredEntries = CORE_ORGAN_LAYERS.map((layer) => layer.entry).toSorted();
    assert.deepEqual(productionEntries, declaredEntries);
});

test("{§lint-gate} runtime direction audit rejects upward organ imports inside plurnk-core while allowing downward edges", async (t) => {
    const tempRoot = await directionFixture(t, {
        "plurnk-core/src/sql/ok.ts": "export const ok = 1;",
        "plurnk-core/src/sql/low.ts": 'export { high } from "../schemes/high.js";',
        "plurnk-core/src/teaching/tool.ts": 'export { daemon } from "../server/daemon.js";',
        "plurnk-core/src/schemes/high.ts": "export const high = 2;",
        "plurnk-core/src/packet/pkt.ts": 'export { eng } from "../loop/eng.js";',
        "plurnk-core/src/loop/eng.ts": 'import { ok } from "../sql/ok.js"; export const eng = ok;',
        "plurnk-core/src/server/daemon.ts": "export const daemon = 3;",
    });
    const { violations } = await inspectDirections(tempRoot);
    const rules = violations.map(({ rule }) => rule.name).toSorted();
    assert.deepEqual(rules, [
        "no-core-organ-upward-from-packet",
        "no-core-organ-upward-from-sql",
        "no-core-organ-upward-from-teaching",
    ]);
});

test("{§scripts-layout} cross-package clone audit filters intra-package duplicates and ranks cross-package pairs", async (t) => {
    const tempRoot = await mkdtemp(join(tmpdir(), "plurnk-clones-test-"));
    t.after(() => rm(tempRoot, { recursive: true, force: true }));
    const snippet = Array.from({ length: 12 }, (_, i) => `export const value${i} = (${i} + 1) * (${i} + 2) + (${i} + 3);`).join("\n");
    for (const rel of ["plurnk-a/src/one.ts", "plurnk-a/src/two.ts", "plurnk-b/src/other.ts"]) {
        await mkdir(dirname(join(tempRoot, rel)), { recursive: true });
        await writeFile(join(tempRoot, rel), snippet);
    }
    const { crossPackage, total } = await inspectClones(tempRoot);
    assert.ok(total >= 2);
    assert.ok(crossPackage.length >= 1);
    assert.ok(crossPackage.every(({ firstFile, secondFile }) => firstFile.name.split("/")[0] !== secondFile.name.split("/")[0]));
});

// Pinned official MCP Registry (2025-12-11) and ACP Registry (v1) Draft-07 JSON Schema contracts (#1865).
const MCP_SERVER_SCHEMA = {
    $id: "https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json",
    $schema: "http://json-schema.org/draft-07/schema#",
    $ref: "#/definitions/ServerDetail",
    definitions: {
        Argument: {
            anyOf: [
                { $ref: "#/definitions/PositionalArgument" },
                { $ref: "#/definitions/NamedArgument" },
            ],
        },
        Icon: {
            type: "object",
            additionalProperties: false,
            required: ["src"],
            properties: {
                mimeType: {
                    type: "string",
                    enum: ["image/png", "image/jpeg", "image/jpg", "image/svg+xml", "image/webp"],
                },
                sizes: {
                    type: "array",
                    items: { type: "string", pattern: "^(\\d+x\\d+|any)$" },
                },
                src: { type: "string", format: "uri", maxLength: 255 },
                theme: { type: "string", enum: ["light", "dark"] },
            },
        },
        Input: {
            type: "object",
            properties: {
                choices: { type: "array", items: { type: "string" } },
                default: { type: "string" },
                description: { type: "string" },
                format: { type: "string", enum: ["string", "number", "boolean", "filepath"] },
                isRequired: { type: "boolean" },
                isSecret: { type: "boolean" },
                placeholder: { type: "string" },
                value: { type: "string" },
            },
        },
        InputWithVariables: {
            allOf: [
                { $ref: "#/definitions/Input" },
                {
                    type: "object",
                    properties: {
                        variables: {
                            type: "object",
                            additionalProperties: { $ref: "#/definitions/Input" },
                        },
                    },
                },
            ],
        },
        KeyValueInput: {
            allOf: [
                { $ref: "#/definitions/InputWithVariables" },
                {
                    type: "object",
                    required: ["name"],
                    properties: { name: { type: "string" } },
                },
            ],
        },
        LocalTransport: {
            anyOf: [
                { $ref: "#/definitions/StdioTransport" },
                { $ref: "#/definitions/StreamableHttpTransport" },
                { $ref: "#/definitions/SseTransport" },
            ],
        },
        NamedArgument: {
            allOf: [
                { $ref: "#/definitions/InputWithVariables" },
                {
                    type: "object",
                    required: ["type", "name"],
                    properties: {
                        isRepeated: { type: "boolean" },
                        name: { type: "string" },
                        type: { type: "string", enum: ["named"] },
                    },
                },
            ],
        },
        Package: {
            type: "object",
            additionalProperties: false,
            required: ["registryType", "identifier", "transport"],
            properties: {
                environmentVariables: {
                    type: "array",
                    items: { $ref: "#/definitions/KeyValueInput" },
                },
                fileSha256: { type: "string", pattern: "^[a-f0-9]{64}$" },
                identifier: { type: "string", minLength: 1 },
                packageArguments: {
                    type: "array",
                    items: { $ref: "#/definitions/Argument" },
                },
                registryBaseUrl: { type: "string", format: "uri" },
                registryType: { type: "string", minLength: 1 },
                runtimeArguments: {
                    type: "array",
                    items: { $ref: "#/definitions/Argument" },
                },
                runtimeHint: { type: "string", minLength: 1 },
                transport: { $ref: "#/definitions/LocalTransport" },
                version: { type: "string", minLength: 1, not: { const: "latest" } },
            },
        },
        PositionalArgument: {
            allOf: [
                { $ref: "#/definitions/InputWithVariables" },
                {
                    type: "object",
                    required: ["type"],
                    anyOf: [{ required: ["valueHint"] }, { required: ["value"] }],
                    properties: {
                        isRepeated: { type: "boolean" },
                        type: { type: "string", enum: ["positional"] },
                        valueHint: { type: "string" },
                    },
                },
            ],
        },
        RemoteTransport: {
            allOf: [
                {
                    anyOf: [
                        { $ref: "#/definitions/StreamableHttpTransport" },
                        { $ref: "#/definitions/SseTransport" },
                    ],
                },
                {
                    type: "object",
                    properties: {
                        variables: {
                            type: "object",
                            additionalProperties: { $ref: "#/definitions/Input" },
                        },
                    },
                },
            ],
        },
        Repository: {
            type: "object",
            additionalProperties: false,
            required: ["url", "source"],
            properties: {
                id: { type: "string" },
                source: { type: "string", minLength: 1 },
                subfolder: { type: "string" },
                url: { type: "string", format: "uri" },
            },
        },
        ServerDetail: {
            type: "object",
            additionalProperties: false,
            required: ["name", "description", "version"],
            properties: {
                $schema: { type: "string", format: "uri" },
                _meta: {
                    type: "object",
                    properties: {
                        "io.modelcontextprotocol.registry/publisher-provided": {
                            type: "object",
                            additionalProperties: true,
                        },
                    },
                },
                description: { type: "string", minLength: 1, maxLength: 100 },
                icons: { type: "array", items: { $ref: "#/definitions/Icon" } },
                name: {
                    type: "string",
                    minLength: 3,
                    maxLength: 200,
                    pattern: "^[a-zA-Z0-9.-]+/[a-zA-Z0-9._-]+$",
                },
                packages: { type: "array", items: { $ref: "#/definitions/Package" } },
                remotes: { type: "array", items: { $ref: "#/definitions/RemoteTransport" } },
                repository: { $ref: "#/definitions/Repository" },
                title: { type: "string", minLength: 1, maxLength: 100 },
                version: { type: "string", minLength: 1, maxLength: 255, not: { const: "latest" } },
                websiteUrl: { type: "string", format: "uri" },
            },
        },
        SseTransport: {
            type: "object",
            required: ["type", "url"],
            properties: {
                headers: { type: "array", items: { $ref: "#/definitions/KeyValueInput" } },
                type: { type: "string", enum: ["sse"] },
                url: { type: "string", pattern: "^https?://[^\\s]+$" },
            },
        },
        StdioTransport: {
            type: "object",
            required: ["type"],
            properties: {
                type: { type: "string", enum: ["stdio"] },
            },
        },
        StreamableHttpTransport: {
            type: "object",
            required: ["type", "url"],
            properties: {
                headers: { type: "array", items: { $ref: "#/definitions/KeyValueInput" } },
                type: { type: "string", enum: ["streamable-http"] },
                url: { type: "string", pattern: "^https?://[^\\s]+$" },
            },
        },
    },
};

const ACP_AGENT_SCHEMA = {
    $schema: "http://json-schema.org/draft-07/schema#",
    $id: "https://cdn.agentclientprotocol.com/registry/v1/latest/agent.schema.json",
    type: "object",
    additionalProperties: false,
    required: ["id", "name", "version", "description", "distribution"],
    if: {
        properties: { id: { const: "dimcode" } },
        required: ["id"],
    },
    else: {
        required: ["license_url"],
    },
    properties: {
        $schema: { type: "string", format: "uri" },
        id: { type: "string", pattern: "^[a-z][a-z0-9-]*$" },
        name: { type: "string", minLength: 1 },
        version: { type: "string", pattern: "^[0-9]+\\.[0-9]+\\.[0-9]+$" },
        description: { type: "string", minLength: 1 },
        repository: { type: "string", format: "uri" },
        website: { type: "string", format: "uri" },
        authors: { type: "array", items: { type: "string" } },
        license: { type: "string" },
        license_url: { type: "string", format: "uri" },
        icon: { type: "string" },
        distribution: {
            type: "object",
            minProperties: 1,
            additionalProperties: false,
            properties: {
                binary: { $ref: "#/definitions/binaryDistribution" },
                npx: { $ref: "#/definitions/packageDistribution" },
                uvx: { $ref: "#/definitions/packageDistribution" },
            },
        },
        preview: { $ref: "#/definitions/previewChannel" },
    },
    definitions: {
        previewChannel: {
            type: "object",
            additionalProperties: false,
            required: ["version", "distribution"],
            properties: {
                version: { type: "string", pattern: "^[0-9]+\\.[0-9]+\\.[0-9]+(-preview\\.[0-9]+)?$" },
                distribution: {
                    type: "object",
                    minProperties: 1,
                    additionalProperties: false,
                    properties: {
                        binary: { $ref: "#/definitions/binaryDistribution" },
                        npx: { $ref: "#/definitions/packageDistribution" },
                        uvx: { $ref: "#/definitions/packageDistribution" },
                    },
                },
            },
        },
        binaryDistribution: {
            type: "object",
            minProperties: 1,
            additionalProperties: { $ref: "#/definitions/binaryTarget" },
            propertyNames: {
                enum: [
                    "darwin-aarch64",
                    "darwin-x86_64",
                    "linux-aarch64",
                    "linux-aarch64-musl",
                    "linux-x86_64",
                    "linux-x86_64-musl",
                    "windows-aarch64",
                    "windows-x86_64",
                ],
            },
        },
        binaryTarget: {
            type: "object",
            additionalProperties: false,
            required: ["archive", "cmd"],
            properties: {
                archive: { type: "string", format: "uri" },
                sha256: { type: "string", pattern: "^[a-fA-F0-9]{64}$" },
                cmd: { type: "string" },
                args: { type: "array", items: { type: "string" } },
                env: { type: "object", additionalProperties: { type: "string" } },
            },
        },
        packageDistribution: {
            type: "object",
            additionalProperties: false,
            required: ["package"],
            properties: {
                package: { type: "string", minLength: 1 },
                args: { type: "array", items: { type: "string" } },
                env: { type: "object", additionalProperties: { type: "string" } },
            },
        },
    },
};

const MCP_OCI_IDENTIFIER = /^(?:docker\.io|ghcr\.io|mcr\.microsoft\.com|public\.ecr\.aws|gcr\.io|quay\.io)\/[a-z0-9]+(?:[._-][a-z0-9]+)*(?:\/[a-z0-9]+(?:[._-][a-z0-9]+)*)*(?::[A-Za-z0-9_][A-Za-z0-9._-]{0,127}|@sha256:[a-f0-9]{64})$/u;

const validateDraft07 = (rootSchema, schema, value, pointer = "$") => {
    const errors = [];
    if (typeof schema.$ref === "string") {
        const prefix = "#/definitions/";
        assert.ok(schema.$ref.startsWith(prefix), `unsupported $ref ${schema.$ref}`);
        const target = rootSchema.definitions?.[schema.$ref.slice(prefix.length)];
        assert.ok(target !== undefined, `unresolved $ref ${schema.$ref}`);
        errors.push(...validateDraft07(rootSchema, target, value, pointer));
    }
    if (schema.const !== undefined && value !== schema.const) {
        errors.push(`${pointer}: expected const ${JSON.stringify(schema.const)}`);
    }
    if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
        errors.push(`${pointer}: expected one of ${JSON.stringify(schema.enum)}`);
    }
    if (schema.not !== undefined && validateDraft07(rootSchema, schema.not, value, pointer).length === 0) {
        errors.push(`${pointer}: matched forbidden 'not' schema`);
    }
    if (Array.isArray(schema.allOf)) {
        for (const sub of schema.allOf) {
            errors.push(...validateDraft07(rootSchema, sub, value, pointer));
        }
    }
    if (Array.isArray(schema.anyOf) && !schema.anyOf.some((sub) => validateDraft07(rootSchema, sub, value, pointer).length === 0)) {
        errors.push(`${pointer}: failed all 'anyOf' branches`);
    }
    if (schema.if !== undefined) {
        const matched = validateDraft07(rootSchema, schema.if, value, pointer).length === 0;
        if (matched && schema.then !== undefined) {
            errors.push(...validateDraft07(rootSchema, schema.then, value, pointer));
        } else if (!matched && schema.else !== undefined) {
            errors.push(...validateDraft07(rootSchema, schema.else, value, pointer));
        }
    }
    if (schema.type !== undefined) {
        const ok = schema.type === "object" ? (typeof value === "object" && value !== null && !Array.isArray(value))
            : schema.type === "array" ? Array.isArray(value)
                : typeof value === schema.type;
        if (!ok) {
            errors.push(`${pointer}: expected type ${schema.type}`);
            return errors;
        }
    }
    if (typeof value === "string") {
        const length = Array.from(value).length;
        if (schema.minLength !== undefined && length < schema.minLength) {
            errors.push(`${pointer}: string shorter than minLength ${schema.minLength}`);
        }
        if (schema.maxLength !== undefined && length > schema.maxLength) {
            errors.push(`${pointer}: string exceeds maxLength ${schema.maxLength}`);
        }
        if (schema.pattern !== undefined && !(new RegExp(schema.pattern, "u")).test(value)) {
            errors.push(`${pointer}: string does not match /${schema.pattern}/`);
        }
        if (schema.format === "uri" && (!URL.canParse(value) || /\s/u.test(value))) {
            errors.push(`${pointer}: invalid URI ${JSON.stringify(value)}`);
        }
    }
    if (Array.isArray(value) && schema.items !== undefined) {
        for (const [index, item] of value.entries()) {
            errors.push(...validateDraft07(rootSchema, schema.items, item, `${pointer}[${index}]`));
        }
    }
    if (typeof value === "object" && value !== null && !Array.isArray(value)) {
        const keys = Object.keys(value);
        if (schema.minProperties !== undefined && keys.length < schema.minProperties) {
            errors.push(`${pointer}: fewer than ${schema.minProperties} properties`);
        }
        for (const req of schema.required ?? []) {
            if (!Object.hasOwn(value, req)) errors.push(`${pointer}: missing required property '${req}'`);
        }
        if (schema.propertyNames !== undefined) {
            for (const key of keys) {
                errors.push(...validateDraft07(rootSchema, schema.propertyNames, key, `${pointer}.<key:${key}>`));
            }
        }
        const props = schema.properties ?? {};
        for (const key of keys) {
            if (Object.hasOwn(props, key)) {
                errors.push(...validateDraft07(rootSchema, props[key], value[key], `${pointer}.${key}`));
            } else if (schema.additionalProperties === false) {
                errors.push(`${pointer}: unexpected property '${key}'`);
            } else if (typeof schema.additionalProperties === "object" && schema.additionalProperties !== null) {
                errors.push(...validateDraft07(rootSchema, schema.additionalProperties, value[key], `${pointer}.${key}`));
            }
        }
    }
    return errors;
};

const validateMcpRegistryDocument = (doc) => {
    const errors = validateDraft07(MCP_SERVER_SCHEMA, MCP_SERVER_SCHEMA, doc);
    if (Array.isArray(doc?.packages)) {
        for (const [index, pkg] of doc.packages.entries()) {
            if (typeof pkg !== "object" || pkg === null) continue;
            if (pkg.registryType === "oci") {
                for (const forbidden of ["version", "registryBaseUrl", "fileSha256"]) {
                    if (Object.hasOwn(pkg, forbidden)) {
                        errors.push(`$.packages[${index}].${forbidden}: OCI packages must embed tag/digest in identifier and omit '${forbidden}'`);
                    }
                }
                if (typeof pkg.identifier === "string" && !MCP_OCI_IDENTIFIER.test(pkg.identifier)) {
                    errors.push(`$.packages[${index}].identifier: invalid MCP Registry OCI reference ${JSON.stringify(pkg.identifier)}`);
                }
            } else if (typeof pkg.registryType === "string" && ["npm", "pypi", "nuget"].includes(pkg.registryType) && typeof pkg.version !== "string") {
                errors.push(`$.packages[${index}].version: '${pkg.registryType}' packages require an explicit version`);
            }
        }
    }
    return errors;
};

test("{§release-candidate-graph} server.json, agent.json, docker-compose.yml, and .well-known/security.txt conform to MCP/ACP Registry schemas and stay synchronized with plurnk-core release metadata", async () => {
    const corePkg = JSON.parse(await readFile(new URL("plurnk-core/package.json", rootUrl), "utf8"));
    const coreMajor = String(corePkg.version).split(".")[0];
    const serverJson = JSON.parse(await readFile(new URL("server.json", rootUrl), "utf8"));
    const agentJson = JSON.parse(await readFile(new URL("agent.json", rootUrl), "utf8"));
    const composeYaml = await readFile(new URL("docker-compose.yml", rootUrl), "utf8");
    const securityTxt = await readFile(new URL(".well-known/security.txt", rootUrl), "utf8");

    assert.equal(serverJson.$schema, MCP_SERVER_SCHEMA.$id);
    assert.deepEqual(validateMcpRegistryDocument(serverJson), []);
    assert.equal(serverJson.version, corePkg.version);
    assert.equal(serverJson.name, corePkg.mcpName);
    assert.ok(serverJson.description.length > 0 && serverJson.description.length <= 100);
    assert.ok(
        Array.isArray(serverJson.packages)
        && serverJson.packages.some((p) =>
            p.registryType === "npm"
            && p.identifier === corePkg.name
            && p.version === corePkg.version
            && p.transport?.type === "streamable-http"
            && p.transport?.url === "http://127.0.0.1:1066/mcp"),
    );
    assert.ok(
        Array.isArray(serverJson.packages)
        && serverJson.packages.some((p) =>
            p.registryType === "oci"
            && p.identifier === `ghcr.io/plurnk/plurnk-service:${coreMajor}`
            && p.version === undefined
            && p.runtimeHint === "docker"
            && p.transport?.type === "streamable-http"
            && p.transport?.url === "http://127.0.0.1:1066/mcp"),
    );

    assert.equal(agentJson.$schema, ACP_AGENT_SCHEMA.$id);
    assert.deepEqual(validateDraft07(ACP_AGENT_SCHEMA, ACP_AGENT_SCHEMA, agentJson), []);
    assert.equal(agentJson.version, corePkg.version);
    assert.match(agentJson.id, /^[a-z][a-z0-9-]*$/u);
    assert.equal(agentJson.distribution?.npx?.package, "@plurnk/plurnk");
    assert.deepEqual(agentJson.distribution?.npx?.args, ["acp"]);
    assert.match(composeYaml, new RegExp(`^\\s*image:\\s*ghcr\\.io/plurnk/plurnk-service:${coreMajor}\\s*$`, "mu"));

    // Negative structural checks verifying pinned MCP/ACP Registry validators reject non-conformant manifests.
    assert.notDeepEqual(validateMcpRegistryDocument({ ...serverJson, name: "missing-namespace" }), []);
    assert.notDeepEqual(validateMcpRegistryDocument({ ...serverJson, version: "latest" }), []);
    assert.notDeepEqual(
        validateMcpRegistryDocument({
            ...serverJson,
            packages: [{ registryType: "oci", identifier: "ghcr.io/plurnk/plurnk-service:14", version: "14.10.0", transport: { type: "stdio" } }],
        }),
        [],
    );
    assert.notDeepEqual(
        validateMcpRegistryDocument({
            ...serverJson,
            packages: [{ registryType: "oci", identifier: "ghcr.io/plurnk/plurnk-service", transport: { type: "stdio" } }],
        }),
        [],
    );
    const { license_url: _omittedLicenseUrl, ...agentWithoutLicenseUrl } = agentJson;
    assert.notDeepEqual(validateDraft07(ACP_AGENT_SCHEMA, ACP_AGENT_SCHEMA, agentWithoutLicenseUrl), []);
    assert.notDeepEqual(
        validateDraft07(ACP_AGENT_SCHEMA, ACP_AGENT_SCHEMA, {
            ...agentJson,
            distribution: { oci: { image: "ghcr.io/plurnk/plurnk-service:14" } },
        }),
        [],
    );

    assert.match(securityTxt, /^Contact:\s*https:\/\//mu);
    const expires = /^Expires:\s*(\S+)\s*$/mu.exec(securityTxt)?.[1] ?? "";
    assert.ok(Date.parse(expires) > Date.now(), "RFC 9116 Expires must lie in the future");
});
