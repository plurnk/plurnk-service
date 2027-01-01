import assert from "node:assert/strict";
import test, { after, before, type TestContext, describe } from "node:test";
import HostPaths from "../../src/config/HostPaths.ts";
import Daemon from "../../src/server/Daemon.ts";
import Dsl from "./dsl.ts";
import SeamSocket from "./_seam.ts";
import type Engine from "../../src/loop/Engine.ts";
import MembershipMaterialization from "../../src/schemes/MembershipMaterialization.ts";
import WorkspaceGate from "../../src/session/WorkspaceGate.ts";
import WorkspaceResidency from "../../src/server/WorkspaceResidency.ts";
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isCompatibleOptionalPackage, satisfiesSemverRange } from "../../src/config/env-defaults.ts";
import ServiceModules from "../../src/server/ServiceModules.ts";
import { type ApplicationPort, type HttpRouteHandler } from "@plurnk/plurnk-contracts/port";
import { Mimetypes } from "@plurnk/plurnk-mimetypes/runtime";
import { type SkillTree } from "@plurnk/plurnk-agent-skills";
import { type DaemonModule } from "@plurnk/plurnk-modules";
import { Mock, ProviderError } from "@plurnk/plurnk-providers";
import { bindListener } from "./_http.ts";
import { openMigrated, insertWorkspace } from "./_db.ts";
import { type Db } from "../../src/sql/Db.ts";
import { rpcProblem, HARNESS_WAIT_MS } from "./_rpc.ts";
import { Validator, type DaemonNotification, type EntryReadResult, type ProblemDetails, type JsonSchema, type LoopGateSettledNotification, type ProposalProjection } from "@plurnk/plurnk-contracts";
import { OperationFailureError } from "../../src/sql/results.ts";
import { ownSession, TEST_OWNER, serverProposals } from "./_approval.ts";
import { viableWindow } from "./_provider.ts";
import { makeMockResponse } from "./_mock.ts";
import { namedModelSession } from "./_sessions.ts";
import { Module as AuthModule } from "@plurnk/plurnk-auth";
import { Module as AcpModule } from "@plurnk/plurnk-acp";
import type { HostSetupSeam } from "../../src/server/ModuleHost.ts";

describe("module-contract", () => {
// {§module-contract} {§module-lifecycle} — first-party modules compose statically alongside
// explicit host registrations, running every setup before any start and stop before close.

const CLIENT_INTERFACE = "@plurnk/plurnk-acp";
const WITNESS_A = "@plurnk/witness-a";
const WITNESS_B = "@plurnk/witness-b";

const witness = (owner: string, knob: string, trace: string): DaemonModule<HostSetupSeam> => {
    const route = process.env[knob];
    const note = (phase: string) => appendFile(trace, `${owner} ${phase}\n`);
    if (!route) return {};
    return {
        mounts: [route],
        async setup() { await note("setup"); },
        async start(port) {
            await note("start");
            port.registerHttpRoute(route, (_req, res) => { res.writeHead(200); res.end(owner); });
        },
        async stop() { await note("stop"); },
        async close() { await note("close"); },
    };
};

let root = "";
let hostPaths: HostPaths;
let trace = "";

before(async () => {
    root = await mkdtemp(join(tmpdir(), "plurnk-module-contract-"));
    trace = join(root, "trace.txt");
    hostPaths = new HostPaths({ home: root, env: {} });
});
after(async () => { await rm(root, { recursive: true, force: true }); });

const environment = (t: TestContext, values: Readonly<Record<string, string | undefined>>): void => {
    const keys = ["PLURNK_SERVICE_ROOTS", "OTEL_TRACES_EXPORTER", "ACME_ROUTE_A", "ACME_ROUTE_B"];
    const prior = new Map(keys.map((key) => [key, process.env[key]]));
    t.after(() => { for (const [key, value] of prior) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });
    for (const key of keys) {
        const value = { PLURNK_SERVICE_ROOTS: "global", ...values }[key];
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
};

const boot = async (t: TestContext, registerWitnesses = true) => {
    await writeFile(trace, "");
    const db = await openMigrated();
    const http = await bindListener();
    const daemon = new Daemon({ db, hostPaths, provider: new Mock({ contextWindow: 32_768, responses: [] }), http });
    if (registerWitnesses) {
        daemon.registerModule({}, "@plurnk/plurnk-web");
        daemon.registerModule(witness(WITNESS_A, "ACME_ROUTE_A", trace), WITNESS_A);
        daemon.registerModule(witness(WITNESS_B, "ACME_ROUTE_B", trace), WITNESS_B);
    }
    let stopped = false;
    const stop = async (): Promise<void> => {
        if (stopped) return;
        stopped = true;
        await daemon.stop();
        await http.close();
        await db.close();
    };
    t.after(stop);
    const { port } = http.httpAddress();
    const get = async (pathname: string): Promise<string> => (await fetch(`http://127.0.0.1:${port}${pathname}`)).text();
    const lines = async (): Promise<string[]> => (await readFile(trace, "utf8")).split("\n").filter(Boolean);
    return { daemon, get, lines, stop };
};

test("{§module-contract} {§module-lifecycle} registered and composed modules run every setup before any start, then stop before close", async (t) => {
    environment(t, { ACME_ROUTE_A: "/alpha", ACME_ROUTE_B: "/beta" });
    const { daemon, get, lines, stop } = await boot(t);
    await daemon.start();
    assert.equal(await get("/alpha"), WITNESS_A);
    assert.equal(await get("/beta"), WITNESS_B);
    await stop();
    const phases = (await lines()).map((line) => line.split(" ")[1]);
    assert.deepEqual(phases, ["setup", "setup", "start", "start", "stop", "stop", "close", "close"], (await lines()).join("\n"));
});

test("{§module-contract} a module mount conflict fails boot naming both owners", async (t) => {
    environment(t, { ACME_ROUTE_A: "/same", ACME_ROUTE_B: "/same" });
    const { daemon, lines } = await boot(t);
    await assert.rejects(daemon.start(), /HTTP mount '\/same' is claimed by both '(@plurnk\/witness-b|@plurnk\/witness-a)' and '(@plurnk\/witness-a|@plurnk\/witness-b)'/u);
    assert.deepEqual(await lines(), [], "boot fails before any module sets up");
});

test("{§module-contract} {§module-lifecycle} registering an owner overrides its default static module without a root owner", async (t) => {
    environment(t, { ACME_ROUTE_A: "/package" });
    const { daemon, get } = await boot(t);
    daemon.registerModule({}, CLIENT_INTERFACE);
    await daemon.start();
    assert.equal(await get("/package"), WITNESS_A);
    const httpPort = daemon.httpAddress().port;
    assert.equal((await fetch(`http://127.0.0.1:${httpPort}/`)).status, 404);
    assert.equal((await fetch(`http://127.0.0.1:${httpPort}/acp`)).status, 404);
});

const isCompatibleWebInstalled = async (): Promise<boolean> => {
    try {
        const manifestUrl = import.meta.resolve("@plurnk/plurnk-web/package.json");
        return await isCompatibleOptionalPackage(dirname(fileURLToPath(manifestUrl)), "@plurnk/plurnk-web");
    } catch {
        return false;
    }
};

test("{§module-contract} {§module-lifecycle} {§bundled-set} @plurnk/plurnk-web composes at its compatible major and omits older majors cleanly", async (t) => {
    environment(t, {});
    const { daemon, get } = await boot(t, false);
    await daemon.start();
    if (await isCompatibleWebInstalled()) {
        assert.match(await get("/"), /<!doctype html>/iu);
    } else {
        const httpPort = daemon.httpAddress().port;
        assert.equal((await fetch(`http://127.0.0.1:${httpPort}/`)).status, 404);
    }
});

test("{§module-contract} a daemon without a listener leaves out every module that declares mounts, and says so", async (t) => {
    environment(t, { ACME_ROUTE_A: "/package" });
    await writeFile(trace, "");
    const db = await openMigrated();
    const daemon = new Daemon({ db, hostPaths, provider: new Mock({ contextWindow: 32_768, responses: [] }) });
    daemon.registerModule(witness(WITNESS_A, "ACME_ROUTE_A", trace), WITNESS_A);
    t.after(async () => { await daemon.stop(); await db.close(); });
    await daemon.start();
    assert.equal(await readFile(trace, "utf8"), "", "a module left out never sets up");
    const expectedLeftOut = [
        [`module:${CLIENT_INTERFACE}`, "info"],
        ["module:@plurnk/plurnk-mcp", "info"],
        ...(await isCompatibleWebInstalled() ? [["module:@plurnk/plurnk-web", "info"]] : []),
        [`module:${WITNESS_A}`, "info"],
    ].toSorted(([a = ""], [b = ""]) => a.localeCompare(b));
    assert.deepEqual(
        daemon.configurationNotices().filter(({ kind }) => kind === "module_left_out").map(({ owner, level }) => [owner, level]).toSorted(([a], [b]) => String(a).localeCompare(String(b))),
        expectedLeftOut,
    );
    assert.ok(daemon.listModuleActions().some(({ name }) => name === "workspace.mcp.list"), "a module without mounts still composes");
});

test("{§module-contract} an unconfigured module is inert: it claims nothing and runs nothing", async (t) => {
    environment(t, {});
    const { daemon, get, lines } = await boot(t);
    await daemon.start();
    assert.deepEqual(await lines(), []);
    assert.match(await get("/package"), /route-not-found/u, "the HTTP host answers what no module claimed");
});

test("{§module-seam-slices} a module receives the bound project and ordered input roots, independent of private state placement", async (t) => {
    environment(t, { PLURNK_SERVICE_ROOTS: "global,project,plurnk" });
    const paths = new HostPaths({ home: root, env: {
        XDG_CONFIG_HOME: join(root, "config"),
        PLURNK_SERVICE_STATE_ROOT: join(root, "isolated"),
    } });
    const project = join(root, "project");
    await mkdir(project);
    const db = await openMigrated();
    const daemon = new Daemon({ db, hostPaths: paths, provider: null });
    t.after(async () => { await daemon.stop(); await db.close(); });
    let readPaths: ((workspaceId: number) => Promise<unknown>) | undefined;
    daemon.registerModule({ setup(seam) {
        readPaths = (workspaceId) => seam.workspacePaths(workspaceId);
    } }, "@acme/paths");
    await daemon.start();
    assert.ok(readPaths, "the module received its setup seam");
    const bound = await daemon.createWorkspace({ name: "bound-paths", projectRoot: project });
    const folderless = await daemon.createWorkspace({ name: "folderless-paths" });
    const inherited = [
        { scope: "plurnk", directory: join(root, "config/plurnk") },
        { scope: "xdg-global", directory: join(root, "config/agents") },
        { scope: "global", directory: join(root, ".agents") },
    ];
    assert.deepEqual(await readPaths(bound.workspaceId), {
        home: root, projectRoot: project, projectRootConfinement: "unrestricted", workspaceName: "bound-paths",
        configurationRoots: [{ scope: "project", directory: join(project, ".agents") }, ...inherited],
    });
    assert.deepEqual(await readPaths(folderless.workspaceId), {
        home: root, projectRoot: null, projectRootConfinement: "unrestricted", workspaceName: "folderless-paths", configurationRoots: inherited,
    });
});

test("{§module-contract} a contained setting is the module's own notice, and the rest of the module works", async (t) => {
    environment(t, {});
    const { daemon } = await boot(t, false);
    let setUp = false;
    daemon.registerModule({
        contained: [{ key: "ACME_EXPOSURE", message: "ACME_EXPOSURE must be 0 or 1." }],
        setup() { setUp = true; },
    }, "@acme/contained");
    await daemon.start();
    assert.equal(setUp, true, "the part that works still sets up");
    assert.deepEqual(daemon.configurationNotices().filter(({ owner }) => owner === "module:@acme/contained"), [{
        source: "engine:configuration", kind: "configuration_unavailable", level: "warn",
        owner: "module:@acme/contained", key: "ACME_EXPOSURE", message: "ACME_EXPOSURE must be 0 or 1.",
    }]);
});

test("{§env-knob} {§module-lifecycle} a composed module's configuration error is recorded under module:<package>, and the daemon boots", async (t) => {
    environment(t, { OTEL_TRACES_EXPORTER: "invalid-exporter" });
    const { daemon } = await boot(t, false);
    await daemon.start();
    assert.ok(
        daemon.configurationNotices().some(({ owner, key }) => owner === "module:@plurnk/plurnk-otel" && key === "OTEL_TRACES_EXPORTER"),
        "the composed module's invalid setting is contained as its own diagnostic",
    );
});

test("{§provided-skills-module-slice} host-composed references are supplied as ordinary skill trees", async (t) => {
    environment(t, {});
    const { daemon } = await boot(t, false);
    let readSkills: (() => Promise<ReadonlyMap<string, SkillTree>>) | undefined;
    daemon.registerModule({ setup(seam) {
        readSkills = () => seam.readProvidedSkills();
    } }, "@acme/skill-consumer");
    await daemon.start();
    assert.ok(readSkills);
    const trees = await readSkills();
    assert.deepEqual([...trees.keys()], ["plurnk"]);
    const tree = trees.get("plurnk")!;
    assert.equal(tree.document.name, "plurnk");
    assert.ok((await tree.list()).includes("configuration/.env.defaults"));
    const document = tree.resource("SKILL.md");
    assert.equal(new TextDecoder().decode(await document.read(1, (await document.size())!)), tree.document.source);
});

test("{§module-contract} {§module-lifecycle} {§extension-discovery} ServiceModules discovers plurnk.kind === 'module' plugins, enforces @plurnk/plurnk-modules peer ranges, and validates HTTP surfaces", async (t) => {
    assert.equal(satisfiesSemverRange("^5.0.0", "5.2.0"), true);
    assert.equal(satisfiesSemverRange("^5.2.0", "5.2.0"), true);
    assert.equal(satisfiesSemverRange("^5.3.0", "5.2.0"), false);
    assert.equal(satisfiesSemverRange("^4.0.0", "5.2.0"), false);
    assert.equal(satisfiesSemverRange(">=5.0.0 <6.0.0", "5.2.0"), true);
    assert.equal(satisfiesSemverRange("^4.0.0 || ^5.0.0", "5.2.0"), true);
    assert.equal(satisfiesSemverRange("5.x", "5.2.0"), true);

    const pluginRoot = await mkdtemp(join(tmpdir(), "plurnk-module-plugin-"));
    t.after(() => rm(pluginRoot, { recursive: true, force: true }));

    const modulesPkg = JSON.parse(await readFile(fileURLToPath(import.meta.resolve("@plurnk/plurnk-modules/package.json")), "utf8")) as { version: string };
    const modulesMajor = Number(modulesPkg.version.split(".")[0]);
    const statusDir = join(pluginRoot, "plurnk-status");
    const staleDir = join(pluginRoot, "plurnk-stale");
    await mkdir(statusDir, { recursive: true });
    await mkdir(staleDir, { recursive: true });

    await writeFile(join(statusDir, "package.json"), JSON.stringify({
        name: "@plurnk/plurnk-status",
        version: "1.0.0",
        type: "module",
        peerDependencies: { "@plurnk/plurnk-modules": `^${modulesMajor}.0.0` },
        exports: { "./module": "./module.js", "./package.json": "./package.json" },
        plurnk: { kind: "module" },
    }));
    await writeFile(join(statusDir, "module.js"), [
        "export default () => ({",
        '    mounts: ["/status"],',
        '    surfaces: [{ id: "status", path: "/status/", label: "Status board", glyph: "◉" }],',
        "    start(port) {",
        '        port.registerHttpRoute("/status", (_req, res) => { res.writeHead(200); res.end("status-ok"); });',
        "    },",
        "});",
        "",
    ].join("\n"));

    await writeFile(join(staleDir, "package.json"), JSON.stringify({
        name: "@plurnk/plurnk-stale",
        version: "1.0.0",
        type: "module",
        peerDependencies: { "@plurnk/plurnk-modules": `^${modulesMajor - 1}.0.0` },
        exports: { "./module": "./module.js", "./package.json": "./package.json" },
        plurnk: { kind: "module" },
    }));
    await writeFile(join(staleDir, "module.js"), "export default () => ({ mounts: ['/stale'] });\n");

    assert.equal(await isCompatibleOptionalPackage(statusDir, "@plurnk/plurnk-status"), true);
    assert.equal(await isCompatibleOptionalPackage(staleDir, "@plurnk/plurnk-stale"), false);

    const composed = await ServiceModules.compose({ packageDirs: [statusDir, staleDir] });
    assert.equal(composed.modules.some(({ owner }) => owner === "@plurnk/plurnk-status"), true);
    assert.equal(composed.modules.some(({ owner }) => owner === "@plurnk/plurnk-stale"), false);

    // Explicit registration under the same owner overrides discovered plugin.
    const overridden = await ServiceModules.compose({
        registered: new Set(["@plurnk/plurnk-status"]),
        packageDirs: [statusDir],
    });
    assert.equal(overridden.modules.some(({ owner }) => owner === "@plurnk/plurnk-status"), false);

    // End-to-end surface registration, cover check, duplicate id rejection, and listenerless omission on Daemon:
    environment(t, {});
    const { daemon, get } = await boot(t, false);
    const statusModule = composed.modules.find(({ owner }) => owner === "@plurnk/plurnk-status")!.module;
    daemon.registerModule(statusModule, "@plurnk/plurnk-status");
    await daemon.start();
    assert.equal(await get("/status/"), "status-ok");
    assert.deepEqual(daemon.listHttpSurfaces(), [
        { id: "status", path: "/status/", label: "Status board", glyph: "◉" },
    ]);

    // Listenerless daemon omits mounted modules and their surfaces.
    const headlessDb = await openMigrated();
    const headlessDaemon = new Daemon({ db: headlessDb, hostPaths, provider: new Mock({ contextWindow: 32_768, responses: [] }) });
    headlessDaemon.registerModule(statusModule, "@plurnk/plurnk-status");
    t.after(async () => { await headlessDaemon.stop(); await headlessDb.close(); });
    await headlessDaemon.start();
    assert.deepEqual(headlessDaemon.listHttpSurfaces(), []);

    // Surface outside module's own mounts fails boot before setup.
    const badDb = await openMigrated();
    const badHttp = await bindListener();
    const badDaemon = new Daemon({ db: badDb, hostPaths, provider: new Mock({ contextWindow: 32_768, responses: [] }), http: badHttp });
    badDaemon.registerModule({
        mounts: ["/bad"],
        surfaces: [{ id: "escape", path: "/other/", label: "Escape" }],
    }, "@plurnk/bad-surface");
    t.after(async () => { await badDaemon.stop(); await badHttp.close(); await badDb.close(); });
    await assert.rejects(badDaemon.start(), /not covered by its claimed mounts/u);

    // Duplicate surface id across two modules fails boot naming both owners.
    const dupDb = await openMigrated();
    const dupHttp = await bindListener();
    const dupDaemon = new Daemon({ db: dupDb, hostPaths, provider: new Mock({ contextWindow: 32_768, responses: [] }), http: dupHttp });
    dupDaemon.registerModule({ mounts: ["/one"], surfaces: [{ id: "dup", path: "/one", label: "One" }] }, "@plurnk/one");
    dupDaemon.registerModule({ mounts: ["/two"], surfaces: [{ id: "dup", path: "/two", label: "Two" }] }, "@plurnk/two");
    t.after(async () => { await dupDaemon.stop(); await dupHttp.close(); await dupDb.close(); });
    await assert.rejects(dupDaemon.start(), /HTTP surface 'dup' is claimed by both '@plurnk\/one' and '@plurnk\/two'/u);
});

// {§module-contract} — registered modules make the failure order observable.
const traced = (log: string[], name: string, fail?: "setup" | "start") => ({
    setup: () => { log.push(`${name} setup`); if (fail === "setup") throw new Error(`${name} setup failed`); },
    start: (_port: ApplicationPort) => { log.push(`${name} start`); if (fail === "start") throw new Error(`${name} start failed`); },
    stop: () => { log.push(`${name} stop`); },
    close: () => { log.push(`${name} close`); },
});

for (const phase of ["setup", "start"] as const) {
    test(`{§module-contract} a ${phase} failure fails boot; stopping releases what was tracked, the failing module included, in reverse`, async (t) => {
        environment(t, {});
        const db = await openMigrated();
        const daemon = new Daemon({ db, hostPaths, provider: new Mock({ contextWindow: 32_768, responses: [] }) });
        t.after(async () => { await db.close(); });
        const log: string[] = [];
        daemon.registerModule(traced(log, "first"), "@acme/first");
        daemon.registerModule(traced(log, "failing", phase), "@acme/failing");
        daemon.registerModule(traced(log, "later"), "@acme/later");
        await assert.rejects(daemon.start(), new RegExp(`failing ${phase} failed`, "u"));
        await daemon.stop();
        const expected = phase === "setup"
            ? ["first setup", "failing setup", "failing stop", "first stop", "failing close", "first close"]
            : ["first setup", "failing setup", "later setup", "first start", "failing start", "later stop", "failing stop", "first stop", "later close", "failing close", "first close"];
        assert.deepEqual(log, expected);
    });
}
});

describe("Daemon.preparation-stop", () => {
test("{§module-shutdown-order} daemon cancels admitted preparation, joins cleanup, then closes observers", async (t) => {
    const db = await openMigrated();
    const daemon = new Daemon({ db, provider: null });
    const entered = Promise.withResolvers<void>();
    const cancelled = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const events: string[] = [];
    let stopping: Promise<void> | undefined;
    daemon.registerModule({
        setup(seam) {
            for (const family of ["held", "later"]) {
                seam.registerFunctionalityAdapter({
                    family, namespaceOwner: family, summary: "Fixture capability",
                    definitionSchema: { type: "object" },
                    available: async () => [],
                    admit: async () => ({ alias: "fixture", definition: {} }),
                    prepare: async ({ signal }) => {
                        events.push(`prepare:${family}`);
                        if (family === "held") {
                            entered.resolve();
                            await new Promise<void>((res) => signal.addEventListener("abort", () => {
                                events.push("cancel"); cancelled.resolve(); res();
                            }, { once: true }));
                            await release.promise;
                            events.push("candidate-cleanup");
                            signal.throwIfAborted();
                        }
                        return { documents: [], outcomes: new Map(), snapshot: null, publish: () => undefined, commit: async () => {}, abort: async () => {} };
                    },
                    teardown: async () => { events.push(`teardown:${family}`); },
                });
            }
        },
        stop() { events.push("module-stop"); },
        close() { events.push("module-close"); },
    }, "test-preparation");
    t.after(async () => { release.resolve(); await (stopping ?? daemon.stop()); await db.close(); });
    await daemon.start();
    const { workspaceId } = await daemon.createWorkspace({ name: "stop-preparation" });
    const demand = assert.rejects(daemon.activateWorkspace({ workspaceId }), { name: "AbortError" });
    await entered.promise;
    stopping = daemon.stop();
    await cancelled.promise;
    await assert.rejects(daemon.activateWorkspace({ workspaceId }), { name: "AbortError" });
    assert.equal(events.includes("module-close"), false, "observers remain open while cancelled preparation cleans up");
    release.resolve();
    await Promise.all([demand, stopping]);
    assert.equal(events.includes("prepare:later"), false, "shutdown never advances activation into another family");
    assert.ok(events.indexOf("candidate-cleanup") < events.indexOf("module-close"), JSON.stringify(events));
    assert.equal(events.filter((event) => event === "module-close").length, 1);
    assert.ok(await db.envelope_get_workspace.get({ id: workspaceId }), "durable state remains usable after shutdown settlement");
});
});

describe("Daemon.reads", () => {
// entry.read and log.read.










interface RpcResponse {
    jsonrpc: "2.0";
    id: number;
    result?: unknown;
    error?: { code: number; message: string };
}

const rpcCall = (ws: SeamSocket, id: number, method: string, params?: object): Promise<RpcResponse> =>
    new Promise((res, reject) => {
        const onMessage = (data: Buffer | string) => {
            const text = typeof data === "string" ? data : data.toString("utf8");
            const parsed = JSON.parse(text) as RpcResponse;
            if (parsed.id === id) { ws.off("message", onMessage); res(parsed); }
        };
        ws.on("message", onMessage);
        ws.on("error", reject);
        ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    });

const entryRead = (response: RpcResponse): EntryReadResult =>
    Validator.assertEntryReadResult(response.result);

// The integration harness calls the in-process seam. {§rpc}
const withDaemon = async <T>(fn: (db: Db, addr: { daemon: Daemon }) => Promise<T>): Promise<T> => {
    const db = await openMigrated();
    const daemon = new Daemon({ db });
    await daemon.start();
    try { return await fn(db, { daemon }); }
    finally { await daemon.stop(); await db.close(); }
};

const connect = (addr: { daemon: Daemon }): Promise<SeamSocket> => Promise.resolve(new SeamSocket(addr.daemon));

test("{§rpc} entry.read returns the contracts-owned client projection", async () => {
    await withDaemon(async (_db, addr) => {
        const ws = await connect(addr);
        try {
            await rpcCall(ws, 1, "workspace.create", { name: "entry-read-test" });
            await rpcCall(ws, 2, "op.edit", { target: "workspace:///france/capital", content: "Paris" });

            const r = await rpcCall(ws, 3, "entry.read", { target: "workspace:///france/capital" });
            const result = entryRead(r);
            assert.equal(result.status, 200);
            assert.ok(result.entry !== null);
            assert.equal(result.entry.target, "workspace:///france/capital");
            assert.equal(result.entry.channels.body.content, "Paris");
            assert.equal(result.entry.channels.body.contentOffset, 0);
            assert.equal(result.entry.channels.body.mimetype, "text/markdown");
            assert.equal("tags" in result.entry, false, "resource reads do not expose log classifications");
        } finally { ws.close(); }
    });
});

test("{§text-region}: entry.read channel+offset returns a suffix and full contentLength", async () => {
    await withDaemon(async (_db, addr) => {
        const ws = await connect(addr);
        try {
            await rpcCall(ws, 1, "workspace.create", { name: "entry-read-offset" });
            await rpcCall(ws, 2, "op.edit", { target: "workspace:///doc", content: "Hello, World" });

            // A full read reports contentLength on every channel (the unit offset uses).
            const full = await rpcCall(ws, 3, "entry.read", { target: "workspace:///doc" });
            const fullResult = entryRead(full);
            assert.ok(fullResult.entry !== null);
            const fullCh = fullResult.entry.channels.body;
            assert.equal(fullCh.content, "Hello, World");
            assert.equal(fullCh.contentOffset, 0);
            assert.equal(fullCh.contentLength, 12);

            // Delta read: only the channel, content from the offset, full length back.
            const delta = await rpcCall(ws, 4, "entry.read", { target: "workspace:///doc", channel: "body", offset: 7 });
            const deltaResult = entryRead(delta);
            assert.equal(deltaResult.status, 200);
            assert.ok(deltaResult.entry !== null);
            assert.equal(deltaResult.entry.channels.body.content, "World", "content is the slice from the offset");
            assert.equal(deltaResult.entry.channels.body.contentOffset, 7);
            assert.equal(deltaResult.entry.channels.body.contentLength, 12, "contentLength is the full length — the next poll reads from here");
            assert.deepEqual(Object.keys(deltaResult.entry.channels), ["body"], "channel scopes the read to just that channel");

            // offset 0 → whole channel; offset past the end → caught up (empty).
            const whole = await rpcCall(ws, 5, "entry.read", { target: "workspace:///doc", channel: "body", offset: 0 });
            const wholeResult = entryRead(whole);
            assert.ok(wholeResult.entry !== null);
            assert.equal(wholeResult.entry.channels.body.content, "Hello, World");
            const past = await rpcCall(ws, 6, "entry.read", { target: "workspace:///doc", channel: "body", offset: 100 });
            const pastResult = entryRead(past);
            assert.ok(pastResult.entry !== null);
            assert.equal(pastResult.entry.channels.body.content, "");
            assert.equal(pastResult.entry.channels.body.contentOffset, 12);

            // offset without channel is a contract violation (which channel to slice?).
            const bad = await rpcCall(ws, 7, "entry.read", { target: "workspace:///doc", offset: 3 });
            const problem = rpcProblem(bad);
            assert.equal(problem.type, "https://problems.plurnk.xyz/daemon/entry/offset-channel-required");
            assert.equal(problem.offset, 3);
            assert.equal(problem.recovery, "Select the channel to read from the offset."); // {§operation-results}
        } finally { ws.close(); }
    });
});

test("{§rpc} entry.read returns 404 for missing entry", async () => {
    await withDaemon(async (_db, addr) => {
        const ws = await connect(addr);
        try {
            await rpcCall(ws, 1, "workspace.create", { name: "404-test" });
            const r = await rpcCall(ws, 2, "entry.read", { target: "workspace:///does-not-exist" });
            const result = entryRead(r);
            assert.equal(result.status, 404);
            assert.equal(result.entry, null);
        } finally { ws.close(); }
    });
});

test("{§operation-results} entry.read requires URL-shaped path", async () => {
    await withDaemon(async (_db, addr) => {
        const ws = await connect(addr);
        try {
            await rpcCall(ws, 1, "workspace.create", { name: "shape-test" });
            const r = await rpcCall(ws, 2, "entry.read", { target: "not-a-url" });
            const problem = rpcProblem(r);
            assert.equal(problem.type, "https://problems.plurnk.xyz/daemon/entry/target-invalid");
            assert.equal(problem.target, "not-a-url");
            assert.equal(problem.recovery, "Use a scheme://path target."); // {§operation-results}
        } finally { ws.close(); }
    });
});

test("{§rpc} entry.read with fragment strips fragment (channel selection is per-op concern)", async () => {
    // entry.read returns the WHOLE entry. Channel selection via fragment is for
    // op.read where the model wants a specific channel. entry.read is the
    // omnibus surface — fragment is ignored.
    await withDaemon(async (_db, addr) => {
        const ws = await connect(addr);
        try {
            await rpcCall(ws, 1, "workspace.create", { name: "fragment-test" });
            await rpcCall(ws, 2, "op.edit", { target: "workspace:///x", content: "body content" });
            const r = await rpcCall(ws, 3, "entry.read", { target: "workspace:///x#anything" });
            if (r.result === undefined) {
                throw new Error(`entry.read failed: ${JSON.stringify(r)}`);
            }
            const result = entryRead(r);
            assert.equal(result.status, 200);
            assert.ok(result.entry !== null);
            assert.equal(result.entry.target, "workspace:///x");
            assert.ok(result.entry.channels.body !== undefined);
        } finally { ws.close(); }
    });
});

test("{§rpc} log.read returns recent entries from the attached workspace", async () => {
    await withDaemon(async (_db, addr) => {
        const ws = await connect(addr);
        try {
            await rpcCall(ws, 1, "workspace.create", { name: "log-read-test" });
            await rpcCall(ws, 2, "op.edit", { target: "workspace:///a", content: "alpha" });
            await rpcCall(ws, 3, "op.edit", { target: "workspace:///b", content: "beta" });

            const r = await rpcCall(ws, 4, "log.read");
            const result = r.result as {
                status: number;
                entries: Array<{ op: string; origin: string; tx: { target?: { pathname?: string } } }>;
            };
            assert.equal(result.status, 200);
            const edits = result.entries.filter(({ op, origin }) => op === "edit" && origin === "client");
            assert.deepEqual(
                edits.map(({ tx }) => tx.target?.pathname),
                ["/b", "/a"],
                "the caller's recent operations are newest-first among ordinary runtime-authored history",
            );
        } finally { ws.close(); }
    });
});

test("{§rpc} log.read respects limit", async () => {
    await withDaemon(async (_db, addr) => {
        const ws = await connect(addr);
        try {
            await rpcCall(ws, 1, "workspace.create", { name: "limit-test" });
            for (let i = 0; i < 5; i++) {
                await rpcCall(ws, 10 + i, "op.edit", { target: `workspace:///e${i}`, content: `v${i}` });
            }
            const r = await rpcCall(ws, 20, "log.read", { limit: 3 });
            const result = r.result as { entries: Array<unknown> };
            assert.equal(result.entries.length, 3);
        } finally { ws.close(); }
    });
});

test("{§rpc} log.read filters by sinceId for incremental fetch", async () => {
    await withDaemon(async (_db, addr) => {
        const ws = await connect(addr);
        try {
            await rpcCall(ws, 1, "workspace.create", { name: "since-test" });
            await rpcCall(ws, 2, "op.edit", { target: "workspace:///a", content: "first" });
            const firstFetch = await rpcCall(ws, 3, "log.read");
            const firstResult = firstFetch.result as { entries: Array<{ id: number }> };
            const lastSeenId = firstResult.entries[0].id;

            await rpcCall(ws, 4, "op.edit", { target: "workspace:///b", content: "second" });

            const incremental = await rpcCall(ws, 5, "log.read", { sinceId: lastSeenId });
            const incrementalResult = incremental.result as { entries: Array<{ id: number; tx: { op: string; target: { pathname: string } } }> };
            assert.equal(incrementalResult.entries.length, 1, "only the new entry");
            assert.equal(incrementalResult.entries[0].tx.target.pathname, "/b");
        } finally { ws.close(); }
    });
});

test("{§rpc} log.read entries have hydrated JSON columns", async () => {
    await withDaemon(async (_db, addr) => {
        const ws = await connect(addr);
        try {
            await rpcCall(ws, 1, "workspace.create", { name: "hydration-test" });
            await rpcCall(ws, 2, "op.edit", { target: "workspace:///x", content: "body" });

            const r = await rpcCall(ws, 3, "log.read");
            const result = r.result as {
                entries: Array<{ op: string; origin: string; tx: unknown; signal: unknown; statusRx: number }>;
            };
            const entry = result.entries.find(({ op, origin }) => op === "edit" && origin === "client");
            assert.ok(entry !== undefined, "the client operation remains addressable among runtime-authored history");
            // tx should be an object (parsed JSON), not a string
            assert.equal(typeof entry.tx, "object");
            // an EDIT row carries no SEND status
            assert.equal(entry.signal, null);
            assert.equal(entry.statusRx, 201);
        } finally { ws.close(); }
    });
});

test("{§methods}: a full L/T/S coordinate resolves the single entry's full shape", async () => {
    await withDaemon(async (_db, addr) => {
        const ws = await connect(addr);
        try {
            await rpcCall(ws, 1, "workspace.create", { name: "log-coord-test" });
            await rpcCall(ws, 2, "op.edit", { target: "workspace:///a", content: "alpha" });
            await rpcCall(ws, 3, "op.dispatch", { statement: Dsl.parseSingleStatement("await plurnk.send({\"text\":\"Paris\"});") });

            // Discover the SEND entry's DISPLAY coordinate (no hardcoded ids).
            const all = (await rpcCall(ws, 4, "log.read")).result as { entries: Array<{ id: number; op: string; loopSeq: number; turnSeq: number; sequence: number; tx: unknown }> };
            const send = all.entries.find((e) => e.op === "send" && /Paris/.test(JSON.stringify(e.tx)));
            assert.ok(send, "the SEND entry is in the log");

            // {§methods} — one call by L/T/S returns exactly that entry, full shape.
            const r = (await rpcCall(ws, 5, "log.read", { loopSeq: send.loopSeq, turnSeq: send.turnSeq, sequence: send.sequence })).result as { status: number; entries: Array<{ id: number; op: string; tx: unknown; rx: unknown }> };
            assert.equal(r.status, 200);
            assert.equal(r.entries.length, 1, "a full coordinate resolves exactly one entry, not a list");
            assert.equal(r.entries[0].id, send.id, "the coordinate resolves the SEND entry");
            // A SEND's rx is just {status}; the model's message ('Paris') lives in tx, which
            // log.read resolves by coordinate on the server.
            assert.match(JSON.stringify(r.entries[0].tx), /Paris/, "the SEND tx body is reachable by coordinate");
        } finally { ws.close(); }
    });
});

test("{§rpc} log.read is workspace-scoped — doesn't see other workspaces' logs", async () => {
    await withDaemon(async (_db, addr) => {
        const wsA = await connect(addr);
        const wsB = await connect(addr);
        try {
            await rpcCall(wsA, 1, "workspace.create", { name: "workspace-A" });
            await rpcCall(wsB, 1, "workspace.create", { name: "workspace-B" });

            await rpcCall(wsA, 2, "op.edit", { target: "workspace:///a", content: "from A" });
            await rpcCall(wsB, 2, "op.edit", { target: "workspace:///b", content: "from B" });

            const rA = await rpcCall(wsA, 3, "log.read");
            const rB = await rpcCall(wsB, 3, "log.read");
            const aEntries = (rA.result as {
                entries: Array<{ op: string; origin: string; tx: { target: { pathname: string } } }>;
            }).entries.filter(({ op, origin }) => op === "edit" && origin === "client");
            const bEntries = (rB.result as {
                entries: Array<{ op: string; origin: string; tx: { target: { pathname: string } } }>;
            }).entries.filter(({ op, origin }) => op === "edit" && origin === "client");

            assert.equal(aEntries.length, 1);
            assert.equal(aEntries[0].tx.target.pathname, "/a");
            assert.equal(bEntries.length, 1);
            assert.equal(bEntries[0].tx.target.pathname, "/b");
        } finally { wsA.close(); wsB.close(); }
    });
});
});

describe("WorkspaceResidency", () => {
// {§module-workspace-residency} {§module-workspace-residency} — the residency owner
// in isolation: provider registration, demand-driven activation order,
// replacement gate modes, durable state round-trips, and atomic rollback. The
// composed behavior (cooling policy, document reconciliation, coordinator
// integration) stays covered through the Daemon and Functionality specimens.










const problemOf = async (run: () => Promise<unknown>): Promise<ProblemDetails> => {
    try { await run(); } catch (error) {
        assert.ok(error instanceof OperationFailureError, `expected an operation failure, got ${String(error)}`);
        return error.result.problem;
    }
    assert.fail("expected the call to reject");
};

const harness = async () => {
    const db: Db = await openMigrated();
    const workspaceId = await insertWorkspace(db, `residency-${crypto.randomUUID()}`);
    const calls: string[] = [];
    let rollbacks = 0;
    const engine = {
        prepareWorkspaceRuntimes: async (targetWorkspaceId: number, owner: string, normalized: unknown[]) => {
            calls.push(`prepare:${targetWorkspaceId}:${owner}:${normalized.length}`);
            return () => {
                calls.push(`commit:${targetWorkspaceId}:${owner}`);
                return () => { rollbacks += 1; };
            };
        },
        referenceEntries: async () => [],
    } as unknown as Engine;
    const workspaceGate = new WorkspaceGate(async () => false);
    const residency = new WorkspaceResidency({
        db,
        engine: () => engine,
        workspaceGate,
        normalizeRuntime: (registration) => {
            calls.push(`normalize:${registration.decl.name}`);
            return { tag: registration.decl.name, entry: {} as never, scheme: undefined };
        },
    });
    return { db, workspaceId, residency, workspaceGate, calls, rollbacks: () => rollbacks };
};

test("{§module-lifecycle} provider registration is validated and exactly-once per namespace owner", async () => {
    const { db, residency } = await harness();
    try {
        const provider = { activate: async () => {}, deactivate: async () => {} };
        assert.throws(() => residency.registerProvider("  ", provider), /non-empty namespace owner/);
        assert.throws(() => residency.registerProvider("owner", {} as never), /requires activate and deactivate/);
        residency.registerProvider("owner", provider);
        assert.throws(() => residency.registerProvider("owner", provider), /'owner' is already registered/);
    } finally {
        await db.close();
    }
});

test("{§module-workspace-residency} acquire validates the workspace, activates providers in order with a working retain, and refuses ghosts", async () => {
    const { db, workspaceId, residency } = await harness();
    try {
        const order: string[] = [];
        residency.registerProvider("first", {
            activate: async (context) => {
                order.push(`first:${context.workspaceId}`);
                const release = context.retain();
                release();
            },
            deactivate: async () => { order.push("first:down"); },
        });
        residency.registerProvider("second", {
            activate: async () => { order.push("second"); },
            deactivate: async () => { order.push("second:down"); },
        });
        assert.equal((await problemOf(() => residency.acquire(workspaceId + 999))).type, "https://problems.plurnk.xyz/daemon/workspace-functionality/workspace-not-found");
        assert.equal((await problemOf(() => residency.identity(workspaceId + 999))).status, 404);
        const release = await residency.acquire(workspaceId);
        assert.deepEqual(order, [`first:${workspaceId}`, "second"], "providers activate in registration order with the workspace identity");
        assert.equal(residency.isActive(workspaceId), true);
        assert.deepEqual(residency.activeWorkspaceIds(), [workspaceId]);
        const again = await residency.acquire(workspaceId);
        assert.deepEqual(order.length, 2, "a second demand reuses the resident activation");
        release();
        again();
        assert.deepEqual(await residency.identity(workspaceId), { workspaceId });
    } finally {
        await db.close();
    }
});

test("{§module-workspace-residency} a failed provider activation deactivates what activated and surfaces the cause", async () => {
    const { db, workspaceId, residency } = await harness();
    try {
        const order: string[] = [];
        residency.registerProvider("ok", {
            activate: async () => { order.push("ok:up"); },
            deactivate: async () => { order.push("ok:down"); },
        });
        residency.registerProvider("broken", {
            activate: async () => { throw new Error("activation refused"); },
            deactivate: async () => { order.push("broken:down"); },
        });
        await assert.rejects(() => residency.acquire(workspaceId), /activation refused/);
        assert.deepEqual(order, ["ok:up", "broken:down", "ok:down"], "cleanup deactivates in reverse order");
        assert.equal(residency.isActive(workspaceId), false);
    } finally {
        await db.close();
    }
});

test("{§module-workspace-residency} activation failure unwinds while the requesting workspace turn remains held", async () => {
    const { db, workspaceId, residency, workspaceGate } = await harness();
    const held = workspaceGate.tryExclusive(workspaceId);
    assert.ok(held);
    await held.acquired;
    let deactivated = false;
    const cause = new Error("resource owner activation refused");
    residency.registerProvider("broken", {
        activate: async () => { throw cause; },
        deactivate: async () => { deactivated = true; },
    });
    const failed = assert.rejects(() => residency.acquire(workspaceId), (error) => error === cause);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        await Promise.race([
            failed,
            new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("activation cleanup waited for its requesting turn")), HARNESS_WAIT_MS); }),
        ]);
        assert.equal(deactivated, true);
        assert.equal(residency.isActive(workspaceId), false);
    } finally {
        clearTimeout(timer);
        held.release();
        await failed;
        await db.close();
    }
});

test("{§module-workspace-residency} replacement: gate modes, durable state round-trip, owner mismatch, and atomic rollback", async () => {
    const { db, workspaceId, residency, workspaceGate, calls, rollbacks } = await harness();
    try {
        const registration = (owner: string, name: string) => ({
            namespaceOwner: owner,
            decl: { name, glyph: "x", summary: "s", invocation: { body: { role: "r", required: false }, example: {} } },
            executor: {} as never,
            availability: { available: true },
        });
        // A held workspace refuses `try`, queues `wait` behind the holder, and
        // admits `none` inside the holder's own context.
        const held = workspaceGate.tryExclusive(workspaceId);
        assert.ok(held !== null);
        await held.acquired;
        const refused = await problemOf(() => residency.replace({ workspaceId, namespaceOwner: "own", state: { v: 1 }, runtimes: [] }));
        assert.equal(refused.type, "https://problems.plurnk.xyz/daemon/workspace-functionality/workspace-busy");
        await residency.replace({ workspaceId, namespaceOwner: "own", state: { v: 1 }, runtimes: [] }, { gate: "none" });
        assert.deepEqual(await residency.readModuleState(workspaceId, "own"), { v: 1 });
        const waited = residency.replace({ workspaceId, namespaceOwner: "own", state: { v: 2 }, runtimes: [registration("own", "tag-a")] }, { gate: "wait" });
        assert.deepEqual(await residency.readModuleState(workspaceId, "own"), { v: 1 }, "a waiting replacement has not run while the gate is held");
        held.release();
        await waited;
        assert.deepEqual(await residency.readModuleState(workspaceId, "own"), { v: 2 });
        assert.ok(calls.includes("normalize:tag-a") && calls.includes(`prepare:${workspaceId}:own:1`) && calls.includes(`commit:${workspaceId}:own`), `replacement normalized, prepared, and committed: ${calls.join(",")}`);
        // Identity and ownership are exact.
        assert.equal((await problemOf(() => residency.replace({ workspaceId: workspaceId + 999, namespaceOwner: "own", state: null, runtimes: [] }))).type, "https://problems.plurnk.xyz/daemon/workspace-functionality/workspace-not-found");
        await assert.rejects(
            () => residency.replace({ workspaceId, namespaceOwner: "own", state: null, runtimes: [registration("other", "tag-b")] }),
            /does not match 'own'/,
        );
        // A refused publication rolls the committed runtimes and durable state back.
        const engineRefusal = residency.replace({ workspaceId, namespaceOwner: "own", state: { v: 3 }, runtimes: [] }, { gate: "none" });
        await engineRefusal;
        assert.deepEqual(await residency.readModuleState(workspaceId, "own"), { v: 3 });
        residency.publish();
        const priorRollbacks = rollbacks();
        const failing = {
            prepareWorkspaceRuntimes: async () => { throw new Error("host refused the runtime set"); },
        };
        const failingResidency = new WorkspaceResidency({
            db,
            engine: () => failing as unknown as Engine,
            workspaceGate,
            normalizeRuntime: () => ({ tag: "t", entry: {} as never, scheme: undefined }),
        });
        await assert.rejects(
            () => failingResidency.replace({ workspaceId, namespaceOwner: "own", state: { v: 4 }, runtimes: [] }),
            /host refused the runtime set/,
        );
        assert.deepEqual(await residency.readModuleState(workspaceId, "own"), { v: 3 }, "durable state is unchanged after a refused preparation");
        assert.equal(rollbacks(), priorRollbacks, "nothing was committed, so nothing rolled back");
        // state: null forgets the durable row.
        await residency.replace({ workspaceId, namespaceOwner: "own", state: null, runtimes: [] }, { gate: "none" });
        assert.equal(await residency.readModuleState(workspaceId, "own"), null);
    } finally {
        await db.close();
    }
});

test("{§module-workspace-residency} {§content-store} cooling evicts settled-stat caches and runs PRAGMA shrink_memory", async (t) => {
    const priorWarmMs = process.env.PLURNK_SERVICE_WORKSPACE_WARM_MS;
    const priorWarmMax = process.env.PLURNK_SERVICE_WORKSPACE_WARM_MAX;
    process.env.PLURNK_SERVICE_WORKSPACE_WARM_MS = "0";
    process.env.PLURNK_SERVICE_WORKSPACE_WARM_MAX = "0";
    t.after(() => {
        if (priorWarmMs === undefined) delete process.env.PLURNK_SERVICE_WORKSPACE_WARM_MS;
        else process.env.PLURNK_SERVICE_WORKSPACE_WARM_MS = priorWarmMs;
        if (priorWarmMax === undefined) delete process.env.PLURNK_SERVICE_WORKSPACE_WARM_MAX;
        else process.env.PLURNK_SERVICE_WORKSPACE_WARM_MAX = priorWarmMax;
    });

    const projectDir = await mkdtemp(join(tmpdir(), "plurnk-cool-mem-"));
    t.after(() => rm(projectDir, { recursive: true, force: true }));
    await writeFile(join(projectDir, "hello.txt"), "hello cooling\n", "utf8");
    // Wait past RACY_NS (50ms) so the file's stat is age-settled and recorded in #settledStats.
    await new Promise((done) => setTimeout(done, 70));

    const { db, workspaceId, residency } = await harness();
    t.after(() => db.close());

    let shrinkCalls = 0;
    const shrunk = Promise.withResolvers<void>();
    const originalRun = db.maintenance_shrink_memory.run.bind(db.maintenance_shrink_memory);
    db.maintenance_shrink_memory.run = async (...args) => {
        shrinkCalls += 1;
        const result = await originalRun(...args);
        shrunk.resolve();
        return result;
    };

    const ctx = {
        db,
        workspaceId,
        sessionId: 0,
        scheme: "file",
        authority: "",
        mimetypes: new Mimetypes(),
        weigh: (text: string) => text.length,
    } as never;
    await MembershipMaterialization.materializeMember("hello.txt", projectDir, ctx, new Map());
    assert.equal(MembershipMaterialization.settledStatCount(db, workspaceId), 1);

    residency.registerProvider("cool-probe", {
        activate: async () => {},
        deactivate: async () => {},
    });
    const release = await residency.acquire(workspaceId);
    assert.equal(residency.isActive(workspaceId), true);
    release();
    await shrunk.promise;

    assert.equal(residency.isActive(workspaceId), false);
    assert.equal(MembershipMaterialization.settledStatCount(db, workspaceId), 0, "cooling evicts workspace settled-stat cache entries");
    assert.ok(shrinkCalls >= 1, "cooling invokes PRAGMA shrink_memory");
});
});

describe("default-modules", () => {
// {§module-lifecycle} — a daemon with nothing registered composes the installed default modules
// by discovery alone, as the service does.







const VERBS = ["add", "disable", "discover", "enable", "list", "remove", "replace"];

test("{§mcp-module} {§schedule-family} a bare daemon discovers the MCP and schedule families", async (t) => {
    const db = await openMigrated();
    const daemon = new Daemon({ db, provider: null });
    t.after(async () => { await daemon.stop(); await db.close(); });
    await daemon.start();
    const names = daemon.listModuleActions().map(({ name }) => name);
    for (const family of ["mcp", "schedule"]) {
        assert.deepEqual(
            names.filter((name) => name.startsWith(`workspace.${family}.`)).map((name) => name.slice(`workspace.${family}.`.length)).filter((verb) => VERBS.includes(verb)).toSorted(),
            VERBS,
            `the ${family} family arrives without explicit composition`,
        );
    }
});

// {§functionality-replacement} — the inputs each family declares, as its discover action
// advertises them. The test floor configures the MCP Registry, so the mcp family serves discovery.
const DISCOVERY: Readonly<Record<string, { readonly inputs: readonly string[]; readonly required?: readonly string[]; readonly emptyListsAll?: true }>> = {
    "service.skills.discover": { inputs: ["source", "query"], required: ["source"] },
    "workspace.skills.discover": { inputs: ["source", "query"], required: ["source"] },
    "service.personas.discover": { inputs: ["query", "source"], emptyListsAll: true },
    "workspace.personas.discover": { inputs: ["query", "source"], emptyListsAll: true },
    "workspace.schedule.discover": { inputs: ["rule"], emptyListsAll: true },
    "service.mcp.discover": { inputs: ["query"], emptyListsAll: true },
    "workspace.mcp.discover": { inputs: ["query"], emptyListsAll: true },
    "service.env.discover": { inputs: ["query", "source"], emptyListsAll: true },
    "workspace.env.discover": { inputs: ["query", "source"], emptyListsAll: true },
    "session.env.discover": { inputs: ["query", "source"], emptyListsAll: true },
    "workspace.members.discover": { inputs: ["query"] },
};
const INPUTS = ["query", "source", "rule", "configuration"];

test("{§functionality-replacement} {§client-collection-browsing} each family's discover advertises exactly the inputs it serves plus cursor/limit, and any other is refused by name", async (t) => {
    const db = await openMigrated();
    const daemon = new Daemon({ db, provider: null });
    t.after(async () => { await daemon.stop(); await db.close(); });
    await daemon.start();
    const actions = new Map(daemon.listModuleActions().map((action) => [action.name, action]));
    assert.deepEqual([...actions.keys()].filter((name) => name.endsWith(".discover")).toSorted(), Object.keys(DISCOVERY).toSorted(),
        "every family serving discovery has its discover action, and no other has one");
    for (const [name, { inputs, required, emptyListsAll }] of Object.entries(DISCOVERY)) {
        const schema = actions.get(name)!.inputSchema as JsonSchema & { properties: Readonly<Record<string, unknown>> };
        assert.deepEqual(
            Object.keys(schema.properties).filter((key) => key !== "scope"),
            [...inputs, "cursor", "limit"],
            `${name} advertises exactly its inputs plus cursor/limit`,
        );
        assert.equal(schema.additionalProperties, false, `${name} admits no other input`);
        const expectedConstraint = required !== undefined
            ? { required, anyOf: undefined }
            : emptyListsAll === true
                ? { required: undefined, anyOf: undefined }
                : inputs.length === 1
                    ? { required: inputs, anyOf: undefined }
                    : { required: undefined, anyOf: inputs.map((input) => ({ required: [input] })) };
        assert.deepEqual(
            { required: schema.required, anyOf: schema.anyOf },
            expectedConstraint,
            `${name} declares the exact required/anyOf discovery input contract`,
        );
    }
    const workspaceId = await insertWorkspace(db, `discover-advertisement-${crypto.randomUUID()}`);
    for (const [name, { inputs }] of Object.entries(DISCOVERY).filter(([action]) => action.startsWith("workspace."))) {
        for (const field of INPUTS.filter((input) => !inputs.includes(input))) {
            const error = await daemon.invokeModuleAction(name, { [field]: field === "configuration" ? {} : "x" }, { scope: "workspace", workspaceId })
                .then(() => null, (cause: unknown) => cause);
            assert.ok(error instanceof OperationFailureError, `${name} refuses ${field}: ${String(error)}`);
            const { problem } = error.result;
            assert.ok(problem !== undefined, `${name} refuses ${field} with a Problem`);
            assert.equal(problem.type, "https://problems.plurnk.xyz/functionality/arguments-invalid", `${name} refuses ${field} by the shared schema check`);
            assert.ok((problem.errors as Array<{ error: string }>).some(({ error: message }) => message.includes(`"${field}"`)), `${name}'s refusal names ${field}`);
        }
    }
});

test("{§acp-daemon-client} {§module-contract} a bare daemon with a listener discovers the client interface at /acp", async (t) => {
    const db = await openMigrated();
    const http = await bindListener();
    const daemon = new Daemon({ db, provider: null, http });
    t.after(async () => { await daemon.stop(); await http.close(); await db.close(); });
    await daemon.start();
    const url = `http://127.0.0.1:${http.httpAddress().port}/acp`;
    const initRes = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
            jsonrpc: "2.0",
            id: "init",
            method: "initialize",
            params: { protocolVersion: 2, info: { name: "test", version: "1.0.0" }, capabilities: {} },
        }),
    });
    assert.equal(initRes.status, 200);
    const connId = initRes.headers.get("acp-connection-id");
    assert.ok(connId);
    const sseAbort = new AbortController();
    t.after(() => sseAbort.abort());
    const sseRes = await fetch(url, {
        method: "GET",
        headers: { accept: "text/event-stream", "acp-connection-id": connId },
        signal: sseAbort.signal,
    });
    assert.equal(sseRes.status, 200);
    const response = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json", "acp-connection-id": connId },
        body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "_plurnk/action",
            params: { kind: "discover", params: {} },
        }),
    });
    assert.equal(response.status, 202);
    // {§acp-plurnk-metadata} The JSON-RPC response returns the action's result on the SSE stream.
    let rpc: { id?: number; result?: { actions?: Record<string, unknown> } } | undefined;
    const decoder = new TextDecoder();
    let buf = "";
    for await (const chunk of sseRes.body!) {
        buf += decoder.decode(chunk, { stream: true });
        const frames = buf.split("\n\n");
        buf = frames.pop() ?? "";
        for (const frame of frames) {
            if (!frame.startsWith("data: ")) continue;
            const parsed = JSON.parse(frame.slice(6)) as { id?: number; result?: { actions?: Record<string, unknown> } };
            if (parsed.id === 1) {
                rpc = parsed;
                break;
            }
        }
        if (rpc !== undefined) break;
    }
    sseAbort.abort();
    assert.ok(rpc?.result?.actions !== undefined, "the discovered client interface answers discover");
});

test("{§mcp-http-server} {§module-contract} a bare daemon with a listener serves the unified plurnk MCP surface at /mcp[/<workspace>[/<session>]]", async (t) => {
    const db = await openMigrated();
    const http = await bindListener();
    const daemon = new Daemon({ db, provider: null, http });
    t.after(async () => { await daemon.stop(); await http.close(); await db.close(); });
    await daemon.start();
    const { port } = http.httpAddress();

    const mcpRpc = async (pathname: string, method: string, params: Record<string, unknown> = {}) => {
        const res = await fetch(`http://127.0.0.1:${port}${pathname}`, {
            method: "POST",
            headers: {
                "content-type": "application/json",
                accept: "application/json, text/event-stream",
            },
            body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        });
        assert.equal(res.status, 200);
        const raw = await res.text();
        const dataLine = raw
            .split("\n")
            .find((line) => line.startsWith("data: "));
        return JSON.parse(dataLine !== undefined ? dataLine.slice(6) : raw) as {
            result?: Record<string, unknown>;
            error?: Record<string, unknown>;
        };
    };

    const toolsList = await mcpRpc("/mcp", "tools/list");
    const toolNames = ((toolsList.result?.tools ?? []) as Array<{ name: string }>).map((tool) => tool.name);
    assert.deepEqual(toolNames, ["send"], "/mcp exposes only the singular send delegation tool");
    assert.deepEqual(
        await daemon.listWorkspaces({ archived: false }),
        [],
        "cold tools/list on /mcp never auto-creates workspaces or sessions",
    );

    const reservedRes = await fetch(`http://127.0.0.1:${port}/mcp/ext-ws/_plurnk`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    assert.equal(reservedRes.status, 400);
    assert.equal(((await reservedRes.json()) as { type?: string }).type, "https://problems.plurnk.xyz/mcp/http/session-reserved");

    const scopedSend = await mcpRpc("/mcp/ext-ws/ext-agent", "tools/call", {
        name: "send",
        arguments: { text: "external mcp message", reply: false },
    });
    assert.equal(scopedSend.result?.isError, undefined);
    const workspaces = await daemon.listWorkspaces({ archived: false });
    const extWs = workspaces.find((w) => w.name === "ext-ws");
    assert.ok(extWs !== undefined, "named workspace lazily created on first /mcp send");
    const extSession = await daemon.readSession({
        workspaceId: extWs.id,
        identity: { name: "ext-agent" },
    });
    assert.ok(extSession !== null, "named session lazily created on first /mcp send");
    const delivered = await daemon.readMessages({
        workspaceId: extWs.id,
        sessionId: extSession.id,
    });
    assert.equal(delivered.length, 1);
    assert.equal(delivered[0]?.body, "external mcp message");
});

test("{§mcp-module} {§module-contract} an invalid registry setting is reported and MCP management keeps working", async (t) => {
    const prior = process.env.PLURNK_MCP_REGISTRY_URL;
    process.env.PLURNK_MCP_REGISTRY_URL = "ftp://example";
    t.after(() => { if (prior === undefined) delete process.env.PLURNK_MCP_REGISTRY_URL; else process.env.PLURNK_MCP_REGISTRY_URL = prior; });
    const db = await openMigrated();
    const daemon = new Daemon({ db, provider: null });
    t.after(async () => { await daemon.stop(); await db.close(); });
    await daemon.start();
    assert.ok(daemon.listModuleActions().some(({ name }) => name === "workspace.mcp.list"), "the MCP family is registered");
    assert.deepEqual(
        daemon.configurationNotices().filter(({ owner, kind }) => owner === "module:@plurnk/plurnk-mcp" && kind === "configuration_unavailable").map(({ key }) => key),
        ["PLURNK_MCP_REGISTRY_URL"],
        "the contained setting is the module's own configuration notice",
    );
});
});

describe("notifications-lifecycle", () => {
interface TerminalEvent {
    readonly workspaceId: number;
    readonly method: string;
    readonly params: {
        readonly sessionId: number;
        readonly loopId: number;
        readonly result: { readonly status: number; readonly problem?: { readonly detail: string } };
    };
}

const openNotificationsStream = async (
    t: TestContext,
    port: number,
    suffix = "",
    headers: Readonly<Record<string, string>> = {},
) => {
    const controller = new AbortController();
    t.after(() => controller.abort());
    const url = `http://127.0.0.1:${port}/notifications${suffix}`;
    const res = await fetch(url, { headers: { accept: "text/event-stream", ...headers }, signal: controller.signal });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type"), "text/event-stream; charset=utf-8");
    const events: DaemonNotification[] = [];
    const comments: string[] = [];
    const firstFrame = Promise.withResolvers<void>();
    const closed = Promise.withResolvers<void>();
    const reader = (async () => {
        const decoder = new TextDecoder();
        let buffer = "";
        try {
            for await (const chunk of res.body!) {
                buffer += decoder.decode(chunk, { stream: true });
                const parts = buffer.split("\n\n");
                buffer = parts.pop() ?? "";
                for (const frame of parts) {
                    if (frame.startsWith(":")) {
                        comments.push(frame);
                        firstFrame.resolve();
                        continue;
                    }
                    const dataLine = frame.split("\n").find((line) => line.startsWith("data: "));
                    if (dataLine !== undefined) {
                        events.push(JSON.parse(dataLine.slice(6)) as DaemonNotification);
                        firstFrame.resolve();
                    }
                }
            }
        } catch (error) {
            if (!controller.signal.aborted) throw error;
        } finally {
            closed.resolve();
        }
    })();
    await firstFrame.promise;
    return {
        events,
        comments,
        closed: closed.promise,
        close: async () => {
            controller.abort();
            await reader;
        },
    };
};

test("{§module-shutdown-order} {§http-host} SSE subscribers receive real loop cancellation before observer closure", { timeout: 15_000 }, async (t) => {
    const db = await openMigrated();
    const http = await bindListener();
    const provider = new Mock({ contextWindow: viableWindow(), responses: [] });
    const entered = Promise.withResolvers<void>();
    provider.generate = async ({ signal }) => {
        assert.ok(signal);
        signal.throwIfAborted();
        entered.resolve();
        return new Promise((_resolve, reject) => {
            signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
    };
    const daemon = new Daemon({ db, provider, http });
    t.after(async () => {
        await daemon.stop();
        await http.close();
        await db.close();
    });
    await daemon.start();
    const stream = await openNotificationsStream(t, http.httpAddress().port, "?event=xyz.plurnk.loop.terminated");
    assert.ok(stream.comments.includes(": heartbeat"), "opening /notifications emits an immediate heartbeat comment");
    const { workspaceId } = await daemon.createWorkspace({ name: "notifications-lifecycle" });
    const sessionId = await namedModelSession(daemon, workspaceId, "main");
    const { loopId } = await daemon.runLoop({ workspaceId, sessionId, prompt: "Wait for cancellation." });
    await entered.promise;
    await daemon.stop();
    await stream.closed;
    assert.deepEqual(
        stream.events.map((e) => e.type),
        ["xyz.plurnk.notifications.snapshot", "xyz.plurnk.loop.terminated"],
        "Watch snapshot on open followed by cancellation delivered over SSE before stream closure",
    );
    const notification = stream.events[1];
    assert.equal(notification.type, "xyz.plurnk.loop.terminated");
    assert.equal(notification.workspaceid, workspaceId);
    assert.equal(notification.sessionid, sessionId);
    assert.equal(notification.data.loopId, loopId);
    assert.equal(notification.data.result.status, 499);
});

for (const outcome of ["success", "failure", "delegation"] as const) {
    test(`{§notifications} {§http-host} real ${outcome} events emit xyz.plurnk.session.created and xyz.plurnk.loop.terminated with full payloads`, { timeout: 20_000 }, async (t) => {
        serverProposals(t, "accept");
        const db = await openMigrated();
        const http = await bindListener();
        const provider = new Mock({ contextWindow: viableWindow() * 4, responses: (outcome === "delegation" ? [
            "await plurnk.work({\"target\":\"session://child\",\"prompt\":\"Complete the delegated work.\"});\n\nawait plurnk.wait({\"text\":\"Await the child.\"});",
            "await plurnk.done({\"text\":\"Child work completed.\"});",
            "await plurnk.done({\"text\":\"Parent work completed.\"});",
        ] : ["await plurnk.done({\"text\":\"Work completed.\"});"]).map((response) => makeMockResponse(response)) });
        if (outcome === "failure") {
            provider.generate = async () => { throw new ProviderError("mock", "request_rejected", "Fixture request rejected."); };
        }
        const daemon = new Daemon({ db, provider, http });
        t.after(async () => { await daemon.stop(); await http.close(); await db.close(); });
        await daemon.start();
        const stream = await openNotificationsStream(t, http.httpAddress().port, "?event=xyz.plurnk.session.created,xyz.plurnk.loop.terminated");
        const { workspaceId } = await daemon.createWorkspace({ name: `notifications-${outcome}` });
        const sessionId = await namedModelSession(daemon, workspaceId, "main");
        const done = Promise.withResolvers<void>();
        const published: TerminalEvent[] = [];
        daemon.subscribeToEvents((scope, method, params) => {
            if (method !== "xyz.plurnk.loop.terminated") return;
            published.push(JSON.parse(JSON.stringify({ workspaceId: scope, method, params })));
            if ((params as { sessionId: number }).sessionId === sessionId) done.resolve();
        });
        const { loopId } = await daemon.runLoop({ workspaceId, sessionId, prompt: "Exercise lifecycle notifications." });
        await done.promise;
        await daemon.stop();
        await stream.closed;
        const createdEvents = stream.events.filter((e) => e.type === "xyz.plurnk.session.created");
        assert.equal(createdEvents.length, outcome === "delegation" ? 2 : 1);
        assert.equal(createdEvents[0].workspaceid, workspaceId);
        assert.equal(createdEvents[0].sessionid, sessionId);
        assert.equal(createdEvents[0].data.name, "main");
        if (outcome === "delegation") {
            assert.equal(createdEvents[1].data.name, "child");
            assert.equal(createdEvents[1].data.parentSessionId, sessionId);
        }
        const terminatedEvents = stream.events.filter((e) => e.type === "xyz.plurnk.loop.terminated");
        assert.deepEqual(
            terminatedEvents.map((e) => ({ workspaceId: e.workspaceid ?? null, method: e.type, params: e.data })),
            published,
            "the SSE stream receives the same terminal event evidence as an in-process subscriber",
        );
        assert.equal(terminatedEvents.length, outcome === "delegation" ? 2 : 1);
        const parent = terminatedEvents.find((event) => event.sessionid === sessionId);
        assert.ok(parent);
        assert.equal(parent.workspaceid, workspaceId);
        assert.equal(parent.data.loopId, loopId);
        assert.equal(parent.data.result.status, outcome === "failure" ? 400 : 200);
        if (outcome === "failure") assert.equal(parent.data.result.problem?.detail, "Fixture request rejected.");
        if (outcome === "delegation") {
            const child = terminatedEvents.find((event) => event.sessionid !== sessionId);
            assert.ok(child);
            assert.equal(child.workspaceid, workspaceId);
            assert.notEqual(child.data.loopId, loopId);
            assert.equal(child.data.result.status, 200);
        }
    });
}

test("{§notifications} concurrent BARE calls run concurrently and commit ordered log/entry receipts", { timeout: 20_000 }, async (t) => {
    const db = await openMigrated();
    const provider = new Mock({ contextWindow: viableWindow() * 4, responses: [
        makeMockResponse("await plurnk.bare({\"prompt\":\"First isolated question.\"});\n\nawait plurnk.bare({\"prompt\":\"Second isolated question.\"});"),
        makeMockResponse("await plurnk.done({\"text\":\"Both calls answered.\"});"),
    ] });
    const daemon = new Daemon({ db, provider });
    t.after(async () => { await daemon.stop(); await db.close(); });
    const sequence: string[] = [];
    const generate = provider.generate.bind(provider);
    const isolated = new Mock({ contextWindow: viableWindow() * 4,
        responses: [
            { assistant: { content: "First isolated answer.", reasoning: null }, assistantRaw: null },
            { assistant: { content: "Second isolated answer.", reasoning: null }, assistantRaw: null },
        ],
    });
    provider.generate = async (args) => {
        if (args.callKind !== "bare") return generate(args);
        sequence.push("inference");
        return isolated.generate(args);
    };
    const bareEntries: Array<{ sequence: number; content: string }> = [];
    daemon.subscribeToRuntimeStream((_scope, method, params) => {
        if (method !== "log/entry") return;
        const entry = (params as { entry: { op: string | null; sequence: number; rx: { content?: string } } }).entry;
        if (entry.op === "bare") {
            sequence.push("settled");
            bareEntries.push({ sequence: entry.sequence, content: entry.rx.content ?? "" });
        }
    });
    await daemon.start();
    const { workspaceId } = await daemon.createWorkspace({ name: "notify-bare" });
    const sessionId = await namedModelSession(daemon, workspaceId, "main");
    const done = Promise.withResolvers<void>();
    daemon.subscribeToEvents((_scope, method) => { if (method === "xyz.plurnk.loop.terminated") done.resolve(); });
    await daemon.runLoop({ workspaceId, sessionId, prompt: "Run isolated questions." });
    await done.promise;
    await daemon.stop();
    assert.deepEqual(sequence, ["inference", "inference", "settled", "settled"]);
    assert.ok(bareEntries[0].sequence < bareEntries[1].sequence);
    assert.match(bareEntries[0].content, /First isolated answer/u);
    assert.match(bareEntries[1].content, /Second isolated answer/u);
});

for (const decision of ["accept", "reject"] as const) {
    test(`{§notifications} a ${decision} proposal emits xyz.plurnk.loop.gate-settled then settled log/entry; executor dispatch is not stream completion`, { timeout: 20_000 }, async (t) => {
        const db = await openMigrated();
        const root = await mkdtemp(join(tmpdir(), "plurnk-notify-exec-"));
        const release = join(root, "release");
        const command = `node -e 'const fs = require("node:fs"); const timer = setInterval(() => { if (fs.existsSync(process.argv[1])) { console.log("notify-stream-finished"); clearInterval(timer); } }, 10);' '${release}'`;
        const provider = new Mock({ contextWindow: viableWindow() * 4, responses: [
            makeMockResponse(`await plurnk.sh(${JSON.stringify({ command })});

await plurnk.wait({"text":"Await the command."});`),
            makeMockResponse("await plurnk.done({\"text\":\"The command settled.\"});"),
        ] });
        const daemon = new Daemon({ db, provider });
        t.after(async () => { await daemon.stop(); await db.close(); await rm(root, { recursive: true, force: true }); });
        const proposed = Promise.withResolvers<ProposalProjection>();
        const gateSettled = Promise.withResolvers<LoopGateSettledNotification>();
        const entrySettled = Promise.withResolvers<{ status: number; problem?: { type?: string } }>();
        const done = Promise.withResolvers<void>();
        let concluded = false;
        const timeline: string[] = [];
        daemon.subscribeToEvents((_scope, method, params) => {
            if (method === "xyz.plurnk.loop.proposal") {
                timeline.push("proposal");
                proposed.resolve(params as ProposalProjection);
            }
            if (method === "xyz.plurnk.loop.gate-settled") {
                const settled = params as LoopGateSettledNotification;
                timeline.push(`gate-settled:${settled.kind}:${settled.kind === "proposal" ? settled.decision : settled.action}`);
                gateSettled.resolve(settled);
            }
            if (method === "xyz.plurnk.stream.concluded" && (params as { target?: string }).target?.startsWith("exec:///sh/")) concluded = true;
            if (method === "xyz.plurnk.loop.terminated") {
                timeline.push("terminated");
                done.resolve();
            }
        });
        daemon.subscribeToRuntimeStream((_scope, method, params) => {
            if (method === "log/entry") {
                const entry = (params as { entry: { op: string | null; rx: { status: number; problem?: { type?: string } } } }).entry;
                if (entry.op === "sh") {
                    const rx = entry.rx;
                    timeline.push(`sh:entry:${rx.status}`);
                    entrySettled.resolve(rx);
                }
            }
        });
        await daemon.start();
        const { workspaceId } = await daemon.createWorkspace({ name: `notify-${decision}-exec`, projectRoot: root });
        const sessionId = await namedModelSession(daemon, workspaceId, "main");
        await ownSession(db, workspaceId, sessionId);
        await daemon.runLoop({ workspaceId, sessionId, prompt: "Execute after review." });
        const proposal = await proposed.promise;
        assert.equal(proposal.owner, TEST_OWNER);
        assert.equal(proposal.disposition.decision, "review");
        await daemon.resolveProposal(proposal.logEntryId, { decision }, { workspaceId, address: TEST_OWNER });
        const settledGate = await gateSettled.promise;
        assert.equal(settledGate.kind, "proposal");
        if (settledGate.kind === "proposal") {
            assert.equal(settledGate.logEntryId, proposal.logEntryId);
            assert.equal(settledGate.decision, decision);
            assert.equal(settledGate.outcome, decision === "accept" ? "accepted" : "rejected");
        }
        const settledEntry = await entrySettled.promise;
        assert.equal(settledEntry.status, decision === "accept" ? 200 : 400);
        if (decision === "reject") assert.match(settledEntry.problem?.type ?? "", /\/rejected$/);
        assert.equal(concluded, false, "post-tool dispatch must not pretend that the process has exited");
        if (decision === "accept") await writeFile(release, "ready");
        await done.promise;
        await daemon.stop();
        assert.deepEqual(timeline, [
            "proposal",
            `gate-settled:proposal:${decision}`,
            `sh:entry:${decision === "accept" ? 200 : 400}`,
            "terminated",
        ]);
        assert.equal(concluded, decision === "accept");
    });
}

test("{§http-host} {§application-session-observation} GET /notifications[/<workspace>[/<session>]] enforces bearer admission, path scope, event filters, HEAD/405, and clean stream teardown", { timeout: 15_000 }, async (t) => {
    const db = await openMigrated();
    const http = await bindListener();
    const daemon = new Daemon({ db, provider: null, http });
    const validToken = "valid-oidc-notifications-jwt";
    daemon.registerModule({
        setup(seam) {
            seam.credentials.publish({
                issuer: () => `http://127.0.0.1:${seam.httpAddress().port}`,
                verify: async (token) => (token === validToken ? { subject: "operator", scopes: ["openid"] } : null),
            });
        },
    }, "@plurnk/plurnk-auth");
    t.after(async () => {
        await daemon.stop();
        await http.close();
        await db.close();
    });
    await daemon.start();
    const { port } = http.httpAddress();
    const baseUrl = `http://127.0.0.1:${port}/notifications`;

    const unauth = await fetch(`${baseUrl}/missing-workspace`);
    assert.equal(unauth.status, 401, "unauthenticated requests are rejected before probing workspace existence");
    assert.match(unauth.headers.get("www-authenticate") ?? "", /Bearer/u);

    const invalidToken = await fetch(baseUrl, { headers: { authorization: "Bearer wrong-token" } });
    assert.equal(invalidToken.status, 401);

    const authHeaders = { authorization: `Bearer ${validToken}` };

    const postRes = await fetch(baseUrl, { method: "POST", headers: authHeaders });
    assert.equal(postRes.status, 405);
    assert.equal(postRes.headers.get("allow"), "GET, HEAD");

    const headRes = await fetch(baseUrl, { method: "HEAD", headers: authHeaders });
    assert.equal(headRes.status, 200);
    assert.equal(headRes.headers.get("content-type"), "text/event-stream; charset=utf-8");
    assert.equal(await headRes.text(), "");

    const tooDeep = await fetch(`${baseUrl}/ws/sess/extra`, { headers: authHeaders });
    assert.equal(tooDeep.status, 404);

    const badEncoding = await fetch(`${baseUrl}/%E0%A4%A`, { headers: authHeaders });
    assert.equal(badEncoding.status, 400);

    const badEvent = await fetch(`${baseUrl}?event=not/an-event`, { headers: authHeaders });
    assert.equal(badEvent.status, 400);

    const badParam = await fetch(`${baseUrl}?unknown=value`, { headers: authHeaders });
    assert.equal(badParam.status, 400);
    const badParamProblem = await badParam.json() as { type?: string; recovery?: string };
    assert.equal(badParamProblem.type, "https://problems.plurnk.xyz/daemon/notifications/invalid-filter");
    assert.equal(
        badParamProblem.recovery,
        "Supported query parameters: event, since, cwd, passive, assume_scope.",
    );

    const missingWs = await fetch(`${baseUrl}/999999`, { headers: authHeaders });
    assert.equal(missingWs.status, 404);

    const { workspaceId: wsA } = await daemon.createWorkspace({ name: "~/filter-alpha" });
    const { workspaceId: wsB } = await daemon.createWorkspace({ name: "filter-beta" });
    const targetSessionId = await namedModelSession(daemon, wsA, "target-session");
    const siblingSessionId = await namedModelSession(daemon, wsA, "sibling-session");
    assert.notEqual(targetSessionId, siblingSessionId);

    const missingSession = await fetch(`${baseUrl}/${wsA}/absent-session`, { headers: authHeaders });
    assert.equal(missingSession.status, 404);

    const encodedWs = encodeURIComponent("~/filter-alpha");
    const wsStream = await openNotificationsStream(
        t,
        port,
        `/${encodedWs}?event=xyz.plurnk.session.created`,
        authHeaders,
    );
    const sessionStream = await openNotificationsStream(
        t,
        port,
        `/${wsA}/target-session?event=xyz.plurnk.notice.event`,
        authHeaders,
    );
    const sessionByIdStream = await openNotificationsStream(
        t,
        port,
        `/${wsA}/${targetSessionId}?event=xyz.plurnk.notice.event`,
        authHeaders,
    );

    await namedModelSession(daemon, wsB, "ignored-session");
    const alphaSessionId = await namedModelSession(daemon, wsA, "matched-session");
    daemon.notifyNotice(wsA, {
        sessionId: siblingSessionId,
        loopId: 1,
        notice: { level: "info", source: "test", kind: "sibling", message: "Ignored sibling notice." },
    });
    daemon.notifyNotice(wsA, {
        sessionId: targetSessionId,
        loopId: 2,
        notice: { level: "info", source: "test", kind: "target", message: "Matched session notice." },
    });

    const deadline = Date.now() + 5_000;
    while (
        (wsStream.events.length < 2 || sessionStream.events.length < 2 || sessionByIdStream.events.length < 2) &&
        Date.now() < deadline
    ) {
        await new Promise((done) => setTimeout(done, 20));
    }
    assert.deepEqual(
        wsStream.events.map((e) => e.type),
        ["xyz.plurnk.notifications.snapshot", "xyz.plurnk.session.created"],
    );
    assert.equal(wsStream.events[0].workspaceid, wsA);
    assert.equal(wsStream.events[1].workspaceid, wsA);
    assert.equal(wsStream.events[1].sessionid, alphaSessionId);

    assert.deepEqual(
        sessionStream.events.map((e) => e.type),
        ["xyz.plurnk.notifications.snapshot", "xyz.plurnk.notice.event"],
    );
    assert.equal(sessionStream.events[0].workspaceid, wsA);
    assert.equal(sessionStream.events[0].sessionid, targetSessionId);
    assert.equal(sessionStream.events[1].workspaceid, wsA);
    assert.equal(sessionStream.events[1].sessionid, targetSessionId);

    assert.deepEqual(
        sessionByIdStream.events.map((e) => e.type),
        ["xyz.plurnk.notifications.snapshot", "xyz.plurnk.notice.event"],
    );
    assert.equal(sessionByIdStream.events[0].sessionid, targetSessionId);
    assert.equal(sessionByIdStream.events[1].sessionid, targetSessionId);

    await daemon.stop();
    await Promise.all([wsStream.closed, sessionStream.closed, sessionByIdStream.closed]);
});
});

describe("module-mounts", () => {
// {§module-contract} — modules claim their HTTP prefixes before any module sets up; a claim has
// one owner, the root is optional, a module mounts exactly what it
// claimed, and the listener is admitted only after every module has started.









const reply = (label: string): HttpRouteHandler => (_req, res) => {
    res.writeHead(200);
    res.end(label);
};

// A module that claims `mounts` and mounts each with a handler answering its own prefix.
const serving = (mounts: readonly string[], mounted: readonly string[] = mounts, beforeMount?: () => Promise<void>) => ({
    mounts,
    start: async (port: ApplicationPort) => {
        await beforeMount?.();
        for (const prefix of mounted) port.registerHttpRoute(prefix, reply(prefix));
    },
});

const fixture = async (t: TestContext, client: Parameters<Daemon["registerModule"]>[0] = {}) => {
    const db = await openMigrated();
    const http = await bindListener();
    const daemon = new Daemon({ db, provider: new Mock({ contextWindow: 32_768, responses: [] }), http });
    // {§module-lifecycle} — registering its package's name holds the client interface out of
    // discovery, so each test composes its own client interface.
    daemon.registerModule(client, "@plurnk/plurnk-acp");
    daemon.registerModule({}, "@plurnk/plurnk-web");
    t.after(async () => {
        await daemon.stop();
        await http.close();
        await db.close();
    });
    const { port } = http.httpAddress();
    const get = async (pathname: string) => {
        const response = await fetch(`http://127.0.0.1:${port}${pathname}`);
        return { status: response.status, body: await response.text() };
    };
    return { daemon, get, port };
};

test("{§module-contract} a prefix claimed by two modules fails boot naming both owners", async (t) => {
    const { daemon } = await fixture(t);
    daemon.registerModule(serving(["/"]), "@acme/root");
    daemon.registerModule(serving(["/shared"]), "@acme/first");
    daemon.registerModule(serving(["/shared"]), "@acme/second");
    await assert.rejects(daemon.start(), /HTTP mount '\/shared' is claimed by both '@acme\/first' and '@acme\/second'/u);
});

test("{§module-contract} a daemon with a listener needs no root owner", async (t) => {
    const { daemon, get } = await fixture(t);
    daemon.registerModule(serving(["/only"]), "@acme/only");
    await daemon.start();
    assert.deepEqual(await get("/only"), { status: 200, body: "/only" });
    assert.equal((await get("/")).status, 404);
    assert.equal((await get("/missing")).status, 404);
});

test("{§acp-http-authorization} ACP serves /acp without occupying the root", async (t) => {
    const client = AcpModule.create();
    assert.deepEqual(client.mounts, ["/acp"]);
    const { daemon, get, port } = await fixture(t, client);
    await daemon.start();
    const rootResponse = await fetch(`http://127.0.0.1:${port}/`, {
        method: "POST", headers: { "content-type": "application/json" }, body: "{}",
    });
    assert.equal(rootResponse.status, 404);
    const problem = await rootResponse.json() as { type: string };
    assert.equal(problem.type, "https://problems.plurnk.xyz/http/route-not-found");

    const rpc = await new Promise<{ result?: { actions?: Record<string, unknown> } }>((res, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/acp`);
        ws.addEventListener("open", () => {
            ws.send(JSON.stringify({
                jsonrpc: "2.0",
                id: 0,
                method: "initialize",
                params: { protocolVersion: 2, info: { name: "test", version: "1.0.0" }, capabilities: {} },
            }));
        });
        ws.addEventListener("message", (event) => {
            const parsed = JSON.parse(String(event.data)) as { id?: number; result?: { actions?: Record<string, unknown> } };
            if (parsed.id === 0) {
                ws.send(JSON.stringify({
                    jsonrpc: "2.0",
                    id: 1,
                    method: "_plurnk/action",
                    params: { kind: "discover", params: {} },
                }));
            } else if (parsed.id === 1) {
                ws.close();
                res(parsed);
            }
        });
        ws.addEventListener("error", (err) => reject(err));
    });
    assert.ok(rpc.result?.actions !== undefined);
    assert.equal((await get("/")).status, 404);
});

test("{§auth-oauth} an authenticating AuthModule claims protected-resource metadata and local OAuth callback beside /acp, never the root", async (t) => {
    const auth = AuthModule.create({
        issuer: "https://id.example.com",
        clientId: "plurnk-web",
        fetch: async () => new Response("offline", { status: 503 }),
    });
    assert.deepEqual(auth.mounts, [
        "/.well-known/oauth-protected-resource",
        "/auth/client-metadata.json",
        "/auth/callback.js",
        "/auth/callback",
    ]);
    assert.deepEqual(
        AuthModule.create({ issuer: "https://id.example.com", callbackUrl: "https://web.example.com/auth/callback" }).mounts,
        ["/.well-known/oauth-protected-resource", "/auth/client-metadata.json"],
    );
    const client = AcpModule.create();
    const { daemon, get, port } = await fixture(t, client);
    daemon.registerModule(auth, "@plurnk/plurnk-auth");
    await daemon.start();
    const metadataRes = await get("/.well-known/oauth-protected-resource");
    assert.equal(metadataRes.status, 200);
    const metadata = JSON.parse(metadataRes.body) as { resource: string; authorization_servers: string[]; client_id?: string };
    assert.equal(metadata.resource, `http://127.0.0.1:${port}`);
    assert.deepEqual(metadata.authorization_servers, ["https://id.example.com"]);
    assert.equal(metadata.client_id, undefined);
    const cimdRes = await get("/auth/client-metadata.json");
    assert.equal(cimdRes.status, 200);
    const cimd = JSON.parse(cimdRes.body) as { client_id: string; redirect_uris: string[] };
    assert.equal(cimd.client_id, `http://127.0.0.1:${port}/auth/client-metadata.json`);
    assert.deepEqual(cimd.redirect_uris, [`http://127.0.0.1:${port}/auth/callback`]);
    assert.equal((await get("/auth/callback")).status, 200);
    assert.equal((await get("/")).status, 404);
    const acpRefused = await fetch(`http://127.0.0.1:${port}/acp`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    assert.equal(acpRefused.status, 401);
    assert.match(acpRefused.headers.get("www-authenticate") ?? "", /^Bearer realm="plurnk", resource_metadata="http:\/\/127\.0\.0\.1:\d+\/\.well-known\/oauth-protected-resource"$/u);
});

test("{§module-contract} an independent root module coexists with ACP", async (t) => {
    const { daemon, get } = await fixture(t, AcpModule.create());
    daemon.registerModule(serving(["/"]), "@acme/web");
    await daemon.start();
    assert.deepEqual(await get("/"), { status: 200, body: "/" });
    assert.deepEqual(await get("/page"), { status: 200, body: "/" });
    const acp = await get("/acp");
    assert.equal(acp.status, 404, "GET is not an ACP run");
    assert.equal(JSON.parse(acp.body).type, "https://problems.plurnk.xyz/acp/http/route-not-found");
});

test("{§module-contract} a declared mount that is not an absolute pathname prefix names its module", async (t) => {
    const { daemon } = await fixture(t);
    daemon.registerModule(serving(["/"]), "@acme/root");
    daemon.registerModule(serving(["relative"]), "@acme/sloppy");
    await assert.rejects(daemon.start(), /module '@acme\/sloppy' declares HTTP mount 'relative', which is not an absolute pathname prefix/u);
});

test("{§module-contract} a module mounts exactly what it claimed", async (t) => {
    const unclaimed = await fixture(t);
    unclaimed.daemon.registerModule(serving(["/"], ["/", "/stray"]), "@acme/root");
    await assert.rejects(unclaimed.daemon.start(), /no module declared '\/stray' among its mounts/u);

    const unmounted = await fixture(t);
    unmounted.daemon.registerModule(serving(["/", "/promised"], ["/"]), "@acme/root");
    await assert.rejects(unmounted.daemon.start(), /module '@acme\/root' claimed HTTP mount '\/promised' but did not mount it at start/u);

    const unclaimedUpgrade = await fixture(t);
    unclaimedUpgrade.daemon.registerModule({
        mounts: ["/ws"],
        start: (port: ApplicationPort) => {
            port.registerHttpUpgrade("/ws", (_req, socket) => { socket.end(); });
            port.registerHttpUpgrade("/stray", (_req, socket) => { socket.end(); });
        },
    }, "@acme/ws");
    await assert.rejects(unclaimedUpgrade.daemon.start(), /no module declared '\/stray' among its mounts/u);
});

test("{§module-contract} the listener is admitted after every module started, whatever order they mounted in", async (t) => {
    const { daemon, get } = await fixture(t);
    let release!: () => void;
    const gate = new Promise<void>((res) => { release = res; });
    // The root owner registers first and mounts first; the later module's start is still running.
    daemon.registerModule(serving(["/"]), "@acme/root");
    const entered = Promise.withResolvers<void>();
    daemon.registerModule(serving(["/late"], ["/late"], () => { entered.resolve(); return gate; }), "@acme/late");
    const started = daemon.start();
    // The later module's start has begun, so the root's has mounted it.
    await entered.promise;
    assert.equal((await get("/late/x")).status, 503, "a mounted root does not admit traffic early");
    assert.equal((await get("/")).status, 503);
    release();
    await started;
    assert.equal((await get("/late/x")).body, "/late", "the later prefix is never swallowed by the root");
    assert.equal((await get("/elsewhere")).body, "/");
});
});
