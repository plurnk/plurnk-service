import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import EnvDefaults from "../config/env-defaults.ts";
import Paths from "../Paths.ts";
import PlurnkSkill from "./PlurnkSkill.ts";

test("{§teaching-corpus} {§tools-resource-materialization} listing is lazy and chapters retain their native owners", async () => {
    const tree = await PlurnkSkill.load(resolve("../node_modules"));
    assert.equal(tree.document.name, "plurnk");
    assert.ok(tree.document.description);
    const listed = await tree.list();
    assert.deepEqual(listed.filter((path) => !path.startsWith("packages/")), [
        "SKILL.md",
        "configuration.md",
        "configuration/.env.defaults",
        "configuration/extensibility.md",
        "configuration/models.md",
        "configuration/notifications.md",
        "configuration/plurnk.nginx.conf",
        "configuration/plurnk.plist",
        "configuration/plurnk.service",
        "configuration/plurnk.socket",
        "copy-move.md",
        "https.md",
        "pattern.md",
        "session.md",
    ]);
    assert.deepEqual(listed, listed.toSorted(), "the tree lists in one order");
    assert.equal(await tree.resource("configuration/plurnk.service").nativePath?.(), Paths.systemdUnit);
    assert.equal(await tree.resource("configuration/plurnk.socket").nativePath?.(), Paths.systemdSocket);
    assert.equal(await tree.resource("configuration/plurnk.plist").nativePath?.(), Paths.launchdAgent);
    assert.equal(await tree.resource("configuration/plurnk.nginx.conf").nativePath?.(), Paths.nginxConfig);
    const configuration = tree.resource("configuration.md");
    assert.equal(await configuration.nativePath?.(), Paths.configuration);
    const size = await configuration.size();
    assert.notEqual(size, null);
    assert.equal(new TextDecoder().decode(await configuration.read(1, size!)), await readFile(Paths.configuration, "utf8"));
    assert.equal(await tree.resource("copy-move.md").nativePath?.(), resolve(Paths.packageRoot, "docs/copy-move.md"));
    assert.equal("nativePath" in tree.resource("configuration/.env.defaults"), false);
    assert.equal(await tree.resource("../.env").size(), null);
    assert.equal(await tree.resource("/SKILL.md").size(), null);
});

test("{§tools-resource-materialization} each installed ecosystem package's contract is a chapter where its package installed it", async () => {
    const tree = await PlurnkSkill.load(resolve("../node_modules"));
    const contracts = (await tree.list()).filter((path) => path.startsWith("packages/"));
    for (const name of ["@plurnk/plurnk-service", "@plurnk/plurnk-modules", "@plurnk/plurnk-execs", "@plurnk/plurnk-schemes", "@plurnk/plurnk-meta"]) {
        assert.ok(contracts.includes(`packages/${name}/SPEC.md`), `${name} publishes its contract`);
    }
    assert.ok(
        contracts.every((path) => path.endsWith("/SPEC.md") || path.endsWith(".d.ts") || path === "packages/@agentclientprotocol/sdk/package.json"),
        "only contracts and the ACP SDK export manifest live under packages/",
    );
    assert.equal(contracts.some((path) => path.startsWith("packages/@plurnk/plurnk-service/dist/")), false, "the service's declarations are internals");
    assert.ok(contracts.includes("packages/@agentclientprotocol/sdk/package.json"), "ACP SDK package manifest is projected");
    assert.ok(contracts.includes("packages/@agentclientprotocol/sdk/dist/v2/acp.d.ts"), "ACP v2 client declarations are projected");
    assert.ok(contracts.includes("packages/@agentclientprotocol/sdk/dist/transports/ws-stream.d.ts"), "ACP WebSocket transport declarations are projected");
    assert.ok(
        contracts.filter((path) => path.startsWith("packages/@agentclientprotocol/sdk/")).every((path) =>
            !path.endsWith("/zod.gen.d.ts")
            && (path === "packages/@agentclientprotocol/sdk/package.json"
                || path === "packages/@agentclientprotocol/sdk/dist/protocol-router.d.ts"
                || /^packages\/@agentclientprotocol\/sdk\/dist\/(?:v2|transports|core|mcp)\//u.test(path))),
        "only package.json and ACP v2, transport, core, and MCP declarations are projected for @agentclientprotocol/sdk",
    );
    assert.equal(await tree.resource("packages/@plurnk/plurnk-service/SPEC.md").nativePath?.(), resolve(Paths.packageRoot, "SPEC.md"));
    const modules = tree.resource("packages/@plurnk/plurnk-modules/SPEC.md");
    const size = await modules.size();
    assert.notEqual(size, null);
    assert.match(new TextDecoder().decode(await modules.read(1, size!)), /\u00A7module-contract/u, "the module contract declares its tags");
    assert.equal(await tree.resource("packages/@plurnk/plurnk-absent/SPEC.md").size(), null, "an unlisted contract is not found");
});

test("{§tools-resource-materialization} a contract package's type declarations sit beside its SPEC, never through a link", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "plurnk-skill-contracts-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const fixture = join(root, "node_modules", "@plurnk", "plurnk-fixture");
    const bare = join(root, "node_modules", "@plurnk", "plurnk-bare");
    await mkdir(join(fixture, "dist", "nested"), { recursive: true });
    await mkdir(join(bare, "dist"), { recursive: true });
    await writeFile(join(fixture, "package.json"), JSON.stringify({ name: "@plurnk/plurnk-fixture" }));
    await writeFile(join(fixture, "SPEC.md"), "# fixture\n");
    await writeFile(join(fixture, "dist", "index.d.ts"), "export * from \"./nested/types.js\";\n");
    await writeFile(join(fixture, "dist", "index.js"), "export {};\n");
    await writeFile(join(fixture, "dist", "nested", "types.d.ts"), "export interface Fixture { readonly name: string }\n");
    await writeFile(join(root, "outside.d.ts"), "export {};\n");
    await symlink(join(root, "outside.d.ts"), join(fixture, "dist", "linked.d.ts"));
    await writeFile(join(bare, "package.json"), JSON.stringify({ name: "@plurnk/plurnk-bare" }));
    await writeFile(join(bare, "dist", "index.d.ts"), "export {};\n");
    const tree = await PlurnkSkill.load(join(root, "node_modules"));
    assert.deepEqual((await tree.list()).filter((path) => path.startsWith("packages/")), [
        "packages/@plurnk/plurnk-fixture/SPEC.md",
        "packages/@plurnk/plurnk-fixture/dist/index.d.ts",
        "packages/@plurnk/plurnk-fixture/dist/nested/types.d.ts",
        "packages/@plurnk/plurnk-service/SPEC.md",
    ], "a package without a SPEC.md publishes no contract, and a linked declaration is not served");
    const nested = tree.resource("packages/@plurnk/plurnk-fixture/dist/nested/types.d.ts");
    assert.equal(await nested.nativePath?.(), join(fixture, "dist", "nested", "types.d.ts"));
    assert.equal(await tree.resource("packages/@plurnk/plurnk-fixture/dist/linked.d.ts").size(), null);
});

test("{§tools-resource-materialization} only reading generated defaults collects the installed catalog", async (t) => {
    const tree = await PlurnkSkill.load(resolve("../node_modules"));
    const collect = t.mock.method(EnvDefaults, "collect", async () => [
        { owner: "fixture", text: "# fixture\nKNOB=1\n", parsed: { KNOB: "1" } },
    ]);
    await tree.list();
    const source = tree.resource("configuration/.env.defaults");
    assert.equal(collect.mock.callCount(), 0);
    const size = await source.size();
    assert.notEqual(size, null);
    assert.match(new TextDecoder().decode(await source.read(1, size!)), /# fixture\nKNOB=1/);
    assert.equal(collect.mock.callCount(), 1);
    await tree.resource("configuration/.env.defaults").size();
    assert.equal(collect.mock.callCount(), 2, "a later resource acquisition observes the current catalog");
});
