import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import SqlRite, { SqlRiteSync } from "@possumtech/sqlrite";
import { discover as discoverMimetypes } from "@plurnk/plurnk-mimetypes/runtime";
import { discover as discoverProviders, resetDiscoveryCache } from "@plurnk/plurnk-providers";
import EnvDefaults from "../config/env-defaults.ts";
import HostPaths from "../config/HostPaths.ts";
import ExecutorRegistry from "../schemes/ExecutorRegistry.ts";
import SchemeRegistry from "../schemes/SchemeRegistry.ts";
import { sqlFunctionPaths } from "../sql/sql-functions.ts";
import { runBackupCli } from "./ServiceCliCommands.ts";
import ServiceModules from "./ServiceModules.ts";
import ServiceSecretStore from "./ServiceSecretStore.ts";

test("{§share} {§installation} runBackupCli produces an atomic 0600 WAL-consistent snapshot, verifies integrity, enforces --force, and reports external secret files", async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "plurnk-backup-cli-"));
    t.after(() => rm(dir, { recursive: true, force: true }));

    const home = join(dir, "home");
    const hostPaths = new HostPaths({ home, env: { HOME: home } });
    await mkdir(hostPaths.configDir, { recursive: true, mode: 0o700 });
    await mkdir(hostPaths.dataDir, { recursive: true, mode: 0o700 });
    await writeFile(hostPaths.configFile, "PLURNK_MODEL=fast\n", { mode: 0o600 });
    const secretStore = new ServiceSecretStore(hostPaths);
    await secretStore.set("OPENAI_API_KEY", "sk-test-never-in-sqlite");

    const serviceRoot = resolve(import.meta.dirname, "..", "..");
    const configSqlDir = resolve(serviceRoot, "src", "config");
    const sourceDbPath = hostPaths.databaseFile;
    const liveWriter = await SqlRite.open({
        path: sourceDbPath,
        dir: [resolve(serviceRoot, "migrations"), configSqlDir],
        functions: sqlFunctionPaths,
    });
    t.after(async () => {
        await liveWriter.close().catch(() => {});
    });
    await liveWriter.service_config_put.run({ key: "PLURNK_MODEL", value: "alpha" });
    await liveWriter.service_config_put.run({ key: "PLURNK_PROVIDERS_EFFORT", value: "low" });

    // 1. Refuse backing up onto the active database or its WAL/SHM sidecars.
    for (const forbidden of [sourceDbPath, `${sourceDbPath}-wal`, `${sourceDbPath}-shm`]) {
        assert.throws(
            () => runBackupCli({
                sourceDbPath,
                destDbPath: forbidden,
                force: true,
                json: true,
                hostPaths,
            }),
            /must differ from source database/,
        );
    }

    // 2. Online backup while liveWriter holds WAL open.
    const backupPath = join(dir, "backups", "plurnk-backup.db");
    const first = runBackupCli({
        sourceDbPath,
        destDbPath: backupPath,
        force: false,
        json: true,
        hostPaths,
    });
    assert.equal(first.integrity, "ok");
    assert.equal(first.mode, "0600");
    assert.ok(first.bytes > 0);
    assert.ok(first.externalFiles.includes(hostPaths.configFile));
    assert.ok(first.externalFiles.includes(secretStore.filePath));
    assert.ok(first.externalFiles.includes(secretStore.keyPath));

    const fileStat = await stat(backupPath);
    assert.equal(fileStat.mode & 0o777, 0o600);

    const restored = new SqlRiteSync({ path: backupPath, readOnly: true, dir: [configSqlDir] });
    try {
        const rows = restored.service_config_list.all<{ key: string; value: string }>({});
        assert.deepEqual(
            rows.map((r) => [r.key, r.value]),
            [
                ["PLURNK_MODEL", "alpha"],
                ["PLURNK_PROVIDERS_EFFORT", "low"],
            ],
        );
    } finally {
        restored.close();
    }

    // 3. Refuse overwriting an existing backup without --force, and succeed atomically with --force.
    assert.throws(
        () => runBackupCli({
            sourceDbPath,
            destDbPath: backupPath,
            force: false,
            json: true,
            hostPaths,
        }),
        /already exists \(pass --force to overwrite\)/,
    );

    await liveWriter.service_config_put.run({ key: "PLURNK_SERVICE_PROPOSALS", value: "accept" });
    const overwritten = runBackupCli({
        sourceDbPath,
        destDbPath: backupPath,
        force: true,
        json: true,
        hostPaths,
    });
    assert.equal(overwritten.integrity, "ok");
    const restoredAfter = new SqlRiteSync({ path: backupPath, readOnly: true, dir: [configSqlDir] });
    try {
        const rowsAfter = restoredAfter.service_config_list.all<{ key: string; value: string }>({});
        assert.equal(rowsAfter.length, 3);
    } finally {
        restoredAfter.close();
    }
});

test("{§core-extension-composition} {§extension-discovery} third-party plugin packages across all five extension seams and .env.defaults load iff listed in PLURNK_SERVICE_EXTENSIONS", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "plurnk-third-party-seams-"));
    const prevExtensions = process.env.PLURNK_SERVICE_EXTENSIONS;
    t.after(async () => {
        if (prevExtensions === undefined) delete process.env.PLURNK_SERVICE_EXTENSIONS;
        else process.env.PLURNK_SERVICE_EXTENSIONS = prevExtensions;
        resetDiscoveryCache();
        await rm(root, { recursive: true, force: true });
    });

    const nm = join(root, "node_modules");
    await mkdir(join(nm, "@plurnk"), { recursive: true });

    // 1. Third-party mimetype package
    const mimeDir = join(nm, "acme-plurnk-mime");
    await mkdir(mimeDir, { recursive: true });
    await writeFile(join(mimeDir, "package.json"), JSON.stringify({
        name: "acme-plurnk-mime",
        type: "module",
        exports: { ".": "./index.mjs" },
        plurnk: {
            kind: "mimetype",
            handlers: [{ name: "text/x-acme", revision: "1", glyph: "A", extensions: [".acme"] }],
        },
    }));
    await writeFile(join(mimeDir, "index.mjs"), "export default class AcmeMimeHandler {}\n");
    await writeFile(join(mimeDir, ".env.defaults"), "ACME_MIME_LIMIT=42\n");

    // 2. Third-party scheme package
    const schemeDir = join(nm, "@acme", "plurnk-scheme");
    await mkdir(schemeDir, { recursive: true });
    await writeFile(join(schemeDir, "package.json"), JSON.stringify({
        name: "@acme/plurnk-scheme",
        type: "module",
        exports: { ".": { import: "./index.mjs" } },
        plurnk: { kind: "scheme", name: "acme" },
    }));
    await writeFile(
        join(schemeDir, "index.mjs"),
        [
            "export default class AcmeScheme {",
            "  manifest = {",
            "    name: 'acme',",
            "    channels: { body: 'text/plain' },",
            "    defaultChannel: 'body',",
            "    category: 'data',",
            "    writableBy: [],",
            "    volatile: false,",
            "    modelVisible: false,",
            "  };",
            "}",
        ].join("\n"),
    );

    // 3. Third-party exec package
    const execDir = join(nm, "acme-plurnk-exec");
    await mkdir(execDir, { recursive: true });
    await writeFile(join(execDir, "package.json"), JSON.stringify({
        name: "acme-plurnk-exec",
        type: "module",
        exports: { ".": "./index.mjs" },
        plurnk: {
            kind: "exec",
            runtimes: [{
                name: "acmerun",
                summary: "Run acme scripts",
                invocation: {
                    body: { role: "acme script source", required: true },
                    example: { body: "print 1" },
                },
            }],
        },
    }));
    await writeFile(
        join(execDir, "index.mjs"),
        [
            "export default class AcmeExec {",
            "  channels = { stdout: 'text/plain', stderr: 'text/plain' };",
            "  publishedChannel = 'stdout';",
            "  constructor(meta) { this.runtime = meta.runtime; }",
            "  async probe() { return { available: true }; }",
            "  async execute() { return { status: 200 }; }",
            "}",
        ].join("\n"),
    );

    // 4. Third-party provider package
    const providerDir = join(nm, "acme-plurnk-provider");
    await mkdir(providerDir, { recursive: true });
    await writeFile(join(providerDir, "package.json"), JSON.stringify({
        name: "acme-plurnk-provider",
        type: "module",
        exports: { ".": "./index.mjs" },
        plurnk: { kind: "provider", name: "acme-llm" },
    }));
    await writeFile(
        join(providerDir, "index.mjs"),
        "export default { model(id) { return { id }; } };\n",
    );

    // 5. Third-party daemon module package
    const modDir = join(nm, "@acme", "plurnk-module");
    await mkdir(modDir, { recursive: true });
    await writeFile(join(modDir, "package.json"), JSON.stringify({
        name: "@acme/plurnk-module",
        version: "1.0.0",
        type: "module",
        exports: { "./module": { import: "./module.mjs" } },
        plurnk: { kind: "module" },
    }));
    await writeFile(
        join(modDir, "module.mjs"),
        "export default () => ({ mounts: ['/acme-hook'], setup() {}, start() {}, stop() {}, async close() {} });\n",
    );

    // Unset / empty: zero third-party packages are admitted across any seam.
    process.env.PLURNK_SERVICE_EXTENSIONS = "";
    resetDiscoveryCache();
    const emptyMime = await discoverMimetypes({ cwd: root, includeTreeSitter: false });
    assert.equal(emptyMime.handlers.has("text/x-acme"), false);
    const emptyProv = await discoverProviders({ cwd: root });
    assert.equal(emptyProv.registry.has("acme-llm"), false);
    const emptyExec = await ExecutorRegistry.build({ cwd: root });
    assert.equal(emptyExec.entry("acmerun") !== undefined, false);
    const emptySchemes = new SchemeRegistry();
    await emptySchemes.discoverExternal(root);
    assert.equal(emptySchemes.has("acme"), false);
    const emptyMods = await ServiceModules.compose({ cwd: root });
    assert.equal(emptyMods.modules.some((m) => m.owner === "@acme/plurnk-module"), false);

    // Authorized via PLURNK_SERVICE_EXTENSIONS: all 5 seams + .env.defaults admit the listed packages.
    process.env.PLURNK_SERVICE_EXTENSIONS = [
        "acme-plurnk-mime",
        "@acme/plurnk-scheme",
        "acme-plurnk-exec",
        "acme-plurnk-provider",
        "@acme/plurnk-module",
    ].join(", ");
    resetDiscoveryCache();

    const admittedMime = await discoverMimetypes({ cwd: root, includeTreeSitter: false });
    assert.equal(admittedMime.handlers.get("text/x-acme")?.packageName, "acme-plurnk-mime");

    const admittedProv = await discoverProviders({ cwd: root });
    assert.equal(admittedProv.registry.get("acme-llm"), "acme-plurnk-provider");

    const admittedExec = await ExecutorRegistry.build({ cwd: root });
    assert.equal(admittedExec.entry("acmerun") !== undefined, true);

    const admittedSchemes = new SchemeRegistry();
    await admittedSchemes.discoverExternal(root);
    assert.equal(admittedSchemes.has("acme"), true);

    const admittedMods = await ServiceModules.compose({ cwd: root });
    assert.equal(admittedMods.modules.some((m) => m.owner === "@acme/plurnk-module"), true);

    const serviceRoot = join(import.meta.dirname, "..", "..");
    const envFiles = await EnvDefaults.collect(serviceRoot, nm);
    assert.equal(envFiles.some((f) => f.owner === "acme-plurnk-mime" && f.parsed.ACME_MIME_LIMIT === "42"), true);
});
