// {§mcp-module} — the MCP family as a workspace Functionality adapter. These tests
// drive the adapter contract directly (configured definitions, two-phase
// preparation, isolation, refresh, hot reload, teardown). The lifecycle verbs, durable state, and both projections belong to
// the coordinator and are covered where it composes with this module.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { createServer, type RequestListener } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
    McpServer,
    createMcpHandler,
    fromJsonSchema,
} from "@modelcontextprotocol/server";
import { EventsExtension } from "@modelcontextprotocol/server/ext/events";
import {
    DIRECTORY_MIME_TYPE,
    SkillsExtension,
    memorySkillFiles,
    type Skill,
    type SkillReadResult,
    type SkillSource,
} from "@modelcontextprotocol/server/ext/skills";
import { plurnkJsonSchemaValidator } from "./server/ToolCatalog.ts";
import type { McpServerDefinition, ProblemDetails } from "@plurnk/plurnk-contracts";
import { z } from "zod/v4";
import { SdkError, SdkErrorCode } from "@modelcontextprotocol/client";
import { serveMcpHttp } from "../test/http-fixture.ts";
import { httpServer, stdioServer as stdio } from "../test/definitions.ts";
import {
    harness,
    httpHandler,
    rejectsManagementProblem,
    waitForFile,
} from "../test/module-harness.ts";
import { aliasOf, registryEntries, type RegistryServer } from "./registry.ts";
import ServerConnection from "./client.ts";
import { OpenWorkCoordinator, type StartSeam } from "./openWork.ts";

const fixture = fileURLToPath(new URL("../test/fixtures/echo-server.mjs", import.meta.url));
const legacyFixture = fileURLToPath(new URL("../test/fixtures/legacy-server.mjs", import.meta.url));

test("{§mcp-setup} environment resolution cannot open a connection after producer stop", async (t) => {
    for (const operation of ["prepare"] as const) {
        await t.test(operation, async (t) => {
            let requests = 0;
            const served = await serveMcpHttp(t, httpHandler(), () => { requests++; return null; });
            const h = harness();
            const entered = Promise.withResolvers<void>();
            const release = Promise.withResolvers<void>();
            const original = h.seam.readWorkspaceEnvironment;
            t.mock.method(h.seam, "readWorkspaceEnvironment", async () => {
                entered.resolve();
                await release.promise;
                return original();
            });
            await h.setup();
            t.after(async () => {
                release.resolve();
                if (h.snapshots.has(1)) await h.teardown(1);
                await h.module.stop();
            });
            const work = h.lane(1, new Map([["fixture", httpServer("fixture", served.url)]]));
            await entered.promise;
            const stopping = h.module.stop();
            assert.equal(h.module.stop(), stopping, "repeated producer stop joins the same settlement");
            await stopping;
            release.resolve();
            await assert.rejects(work, /MCP module is closed/);
            assert.equal(requests, 0, "no remote discovery, negotiation, or catalog request after stop");
        });
    }
});

for (const phase of ["environment", "directory", "catalog"] as const) {
    test(`{§functionality-adapter} MCP cancellation during ${phase} retains no candidate`, async (t) => {
        const h = harness();
        const lifetime = new AbortController();
        const entered = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const reason = new DOMException("fixture stopping", "AbortError");
        let requests = 0;
        const hold = async () => { entered.resolve(); await release.promise; };
        if (phase === "environment") {
            t.mock.method(h.seam, "readWorkspaceEnvironment", async () => { await hold(); return () => ({}); });
        } else if (phase === "directory") {
            const directory = h.seam.workspaceStateDirectory;
            t.mock.method(h.seam, "workspaceStateDirectory", async (...args: Parameters<typeof directory>) => { await hold(); return directory(...args); });
        }
        t.mock.method(ServerConnection.prototype, "catalog", async (signal?: AbortSignal) => {
            requests++;
            assert.equal(phase, "catalog", "cancellation before transport creation never requests a catalog");
            assert.equal(signal, lifetime.signal, "the request receives the host's signal");
            await hold();
            signal.throwIfAborted();
            throw new Error("fixture request was not cancelled");
        });
        const close = t.mock.method(ServerConnection.prototype, "close");
        await h.setup();
        const { cwd: _cwd, ...definition } = stdio("fixture");
        const work = assert.rejects(h.lane(1, new Map([["fixture", definition]]), { signal: lifetime.signal }), (cause) => cause === reason);
        try {
            await entered.promise;
            lifetime.abort(reason);
        } finally { release.resolve(); }
        await work;
        assert.equal(requests, phase === "catalog" ? 1 : 0);
        assert.equal(close.mock.callCount(), phase === "catalog" ? 1 : 0);
        assert.equal(h.snapshots.size, 0, "cancellation is not an unavailable publication");
        assert.equal(h.leases(), 0);
    });
}

test("{§functionality-adapter} MCP cancellation preserves candidate cleanup failure", async (t) => {
    const h = harness();
    const lifetime = new AbortController();
    const reason = new DOMException("fixture stopping", "AbortError");
    const cleanup = new Error("fixture close failed");
    t.mock.method(ServerConnection.prototype, "catalog", async () => { lifetime.abort(reason); throw reason; });
    const originalClose = ServerConnection.prototype.close;
    t.mock.method(ServerConnection.prototype, "close", async function (this: ServerConnection) {
        await originalClose.call(this);
        throw cleanup;
    }, { times: 1 });
    await h.setup();
    await assert.rejects(h.lane(1, new Map([["fixture", stdio("fixture")]]), { signal: lifetime.signal }), (cause) => {
        assert.ok(cause instanceof AggregateError);
        assert.equal(cause.errors[0], reason);
        assert.ok(cause.errors[1] instanceof AggregateError);
        assert.deepEqual(cause.errors[1].errors, [cleanup]);
        return true;
    });
    assert.equal(h.snapshots.size, 0);
});

for (const cleanupFails of [false, true]) {
    test(`{§functionality-adapter} parallel cancellation joins every candidate and preserves later cleanup failures (${cleanupFails})`, async (t) => {
        const h = harness();
        const lifetime = new AbortController();
        const entered = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const closing = Promise.withResolvers<void>();
        const finish = Promise.withResolvers<void>();
        const reason = new DOMException("fixture stopping", "AbortError");
        const cleanup = new Error("fixture second candidate close failed");
        let requests = 0;
        let cleanupFailed = false;
        t.mock.method(ServerConnection.prototype, "catalog", async (signal?: AbortSignal) => {
            if (++requests === 3) entered.resolve();
            await release.promise;
            signal!.throwIfAborted();
            throw new Error("fixture request was not cancelled");
        });
        const close = ServerConnection.prototype.close;
        t.mock.method(ServerConnection.prototype, "close", async function (this: ServerConnection) {
            await close.call(this);
            if (this.alias === "c") { closing.resolve(); await finish.promise; }
            if (this.alias === "b" && cleanupFails && !cleanupFailed) {
                cleanupFailed = true;
                throw cleanup;
            }
        });
        await h.setup();
        let settled = false;
        const failures = (cause: unknown): unknown[] => cause instanceof AggregateError ? cause.errors.flatMap(failures) : [cause];
        const work = assert.rejects(h.lane(1, new Map(["a", "b", "c"].map((name) => [name, stdio(name)])), { signal: lifetime.signal }), (cause) => {
            settled = true;
            if (!cleanupFails) return cause === reason;
            assert.ok(failures(cause).includes(reason));
            assert.ok(failures(cause).includes(cleanup), "the first alias's cancellation must not hide another alias's cleanup failure");
            return true;
        });
        try {
            await entered.promise;
            lifetime.abort(reason);
            release.resolve();
            await closing.promise;
            assert.equal(settled, false, "preparation owns the last candidate's cleanup even after another failed");
        } finally { release.resolve(); finish.resolve(); }
        await work;
        assert.equal(h.snapshots.size, 0);
    });
}

test("{§mcp-configuration} configured servers are inspectable without installation or connection", async () => {
    const echo = stdio("echo");
    const remote = httpServer("remote", "https://mcp.example.test/mcp");
    const h = harness({ PLURNK_MCP_echo: JSON.stringify(echo), PLURNK_MCP_remote: JSON.stringify(remote), PLURNK_MCP_remote_ENABLED: "0" });
    await h.setup();
    try {
        assert.equal(h.adapter().family, "mcp");
        assert.deepEqual([...h.actions.keys()].toSorted(), [
            "service.mcp.oauth.begin",
            "service.mcp.oauth.complete",
            "service.mcp.secrets.list",
            "service.mcp.secrets.set",
            "service.mcp.secrets.unset",
            "workspace.mcp.complete",
            "workspace.mcp.declaredSkills",
            "workspace.mcp.events.watch",
            "workspace.mcp.oauth.begin",
            "workspace.mcp.oauth.complete",
            "workspace.mcp.secrets.list",
            "workspace.mcp.secrets.set",
            "workspace.mcp.secrets.unset",
            "workspace.mcp.skills",
        ]);
        assert.deepEqual(await h.adapter().available(h.identity(1)), [
            { alias: "echo", definition: echo, enabled: true, posture: "active", provenance: { kind: "environment", source: "PLURNK_MCP_echo" } },
            { alias: "remote", definition: remote, enabled: false, posture: "disabled", provenance: { kind: "environment", source: "PLURNK_MCP_remote" } },
        ]);
        assert.equal(h.snapshots.size, 0, "inspection does not prepare a connection");
    } finally { await h.module.stop(); }
});

test("{§functionality-inspection} changed definitions use the coordinator's comparison inside the held turn", async () => {
    const h = harness();
    await h.setup();
    try {
        assert.deepEqual(await h.adapter().available(h.identity(1)), []);
        await h.adapter().refreshIfChanged(h.identity(1));
        assert.deepEqual(h.refreshOptions(), [{ gate: "none", ifChanged: true }]);
        h.environment.PLURNK_MCP_echo = JSON.stringify(stdio("echo"));
        assert.deepEqual((await h.adapter().available(h.identity(1))).map(({ alias }) => alias), ["echo"]);
    } finally { await h.module.stop(); }
});

test("{§mcp-configuration} malformed controls remain inspectable after module setup and reject resolution", async () => {
    const h = harness({ PLURNK_MCP_future_TOOLS: "not json" });
    await h.setup();
    await assert.rejects(h.adapter().available(h.identity(1)), /PLURNK_MCP_future_TOOLS must be a JSON array of strings/u);
});

test("{§mcp-configuration} a tool allowlist narrows the published tools", async () => {
    const h = harness({ PLURNK_MCP_echo_TOOLS: JSON.stringify(["echo"]) });
    await h.setup();
    try {
        const prepared = await h.lane(1, new Map([["echo", stdio("echo", [fixture])]]));
        assert.deepEqual(prepared.runtimes[0]?.executor.toolRegistry().tools.map(({ target }) => target), ["echo"]);
    } finally { await h.teardown(1); await h.module.stop(); }
});

test("{§configuration-repair-path} a noncanonical declaration does not prevent registration of the MCP manager", async () => {
    const h = harness({ PLURNK_MCP_GITEA: "npx" });
    await h.setup();
    await assert.rejects(h.adapter().available(h.identity(1)), /PLURNK_MCP_GITEA is not a declared control/u);
});

test("{§mcp-setup} preparation publishes one runtime and resource facet per enabled server, with catalog detail", async () => {
    const h = harness();
    await h.setup();
    try {
        const prepared = await h.lane(1, new Map([["echo", stdio("echo")]]));
        assert.deepEqual(h.inService(1), ["echo"]);
        const outcome = prepared.outcomes.get("echo");
        assert.equal(outcome?.state, "active");
        assert.ok((outcome as { detail?: { tools?: string[] } }).detail?.tools?.includes("echo"), "active outcomes carry the catalog tool names");
        assert.ok(prepared.runtimes[0]?.scheme, "the server's resource facet is published beside its executor");
        assert.equal(prepared.runtimes[0]?.decl.resourcesPath, "/tools");
    } finally { await h.teardown(1); await h.module.stop(); }
});

test("{§mcp-configuration} a failed preparation rejects under reject and publishes unavailable under publish-unavailable, isolating healthy servers", async () => {
    const h = harness();
    await h.setup();
    try {
        await rejectsManagementProblem(
            () => h.lane(1, new Map([["broken", stdio("broken", ["/nonexistent/server.mjs"])]]), { failure: "reject" }),
            "server-unavailable", 502,
        );
        assert.equal(h.snapshots.has(1), false, "nothing was committed for the rejected preparation");
        const prepared = await h.lane(1, new Map([["echo", stdio("echo")], ["broken", stdio("broken", ["/nonexistent/server.mjs"])]]));
        assert.deepEqual(h.inService(1), ["echo"], "only the healthy server is in service");
        const [refused] = h.unavailable(1);
        assert.equal(refused?.name, "broken", "{§mcp-configuration} the failed server keeps its alias, out of service");
        const outcome = prepared.outcomes.get("broken");
        const problem = outcome?.state === "unavailable" ? outcome.problem : undefined;
        assert.equal(refused?.detail, typeof problem?.diagnostic === "string" ? problem.diagnostic : problem?.detail,
            "a call to it is refused with what its preparation observed");
        assert.equal(prepared.outcomes.get("echo")?.state, "active");
        const broken = prepared.outcomes.get("broken");
        assert.equal(broken?.state, "unavailable");
        assert.equal((broken as { problem: ProblemDetails }).problem.type, "https://problems.plurnk.xyz/mcp/management/server-unavailable");
        // A retry re-prepares only the forced alias and keeps the healthy attachment.
        const retried = await h.lane(1, new Map([["echo", stdio("echo")], ["broken", stdio("broken", ["/nonexistent/server.mjs"])]]), { force: "broken" });
        assert.equal(retried.outcomes.get("broken")?.state, "unavailable");
        assert.equal(retried.outcomes.get("echo")?.state, "active");
    } finally { await h.teardown(1); await h.module.stop(); }
});

test("{§mcp-authority} {§mcp-module} activation publishes a stalled catalog as unavailable and explicit retry restores it", { timeout: 20000 }, async (t) => {
    let stalled = true;
    const handler = createMcpHandler(() => {
        const server = new McpServer({ name: "stall", version: "1" });
        server.registerTool("echo", { inputSchema: z.object({}) }, async () => ({ content: [{ type: "text", text: "ready" }] }));
        return server;
    }, { legacy: "reject", responseMode: "auto", keepAliveMs: 0 });
    const served = await serveMcpHttp(t, handler, async (request) => {
        const body = await request.clone().json();
        if (stalled && body.method === "tools/list") await delay(3000, undefined, { signal: request.signal });
        return null;
    });
    const h = harness({ PLURNK_MCP_REQUEST_TIMEOUT_MS: "6000" });
    await h.setup();
    try {
        const healthy = await h.lane(1, new Map([["echo", stdio("echo")]]));
        assert.equal(healthy.outcomes.get("echo")?.state, "active");
        // The catalog deadline must not also time the healthy stdio cold start.
        h.environment.PLURNK_MCP_CONNECT_TIMEOUT_MS = "1500";
        const diagnostic = t.mock.method(console, "error");
        const enabled = new Map<string, McpServerDefinition>([
            ["stall", httpServer("stall", served.url)],
            ["echo", stdio("echo")],
        ]);
        const prepared = await h.lane(1, enabled);
        const unavailable = prepared.outcomes.get("stall");
        assert.equal(unavailable?.state, "unavailable");
        if (unavailable?.state !== "unavailable") throw new Error("missing unavailable outcome");
        assert.equal(unavailable.problem.type, "https://problems.plurnk.xyz/mcp/management/server-unavailable");
        assert.equal(unavailable.problem.timeoutMs, 1500);
        assert.ok(typeof unavailable.problem.elapsedMs === "number" && unavailable.problem.elapsedMs >= 1400);
        assert.match(String(unavailable.problem.diagnostic), /timed? ?out|timeout/iu);
        assert.equal(unavailable.problem.exitCode, undefined, "no process exit is inferred for an HTTP timeout");
        assert.ok(served.requests.some(({ body }) => (body as { method?: string })?.method === "tools/list"), "the failing connection reached catalog discovery");
        assert.equal(diagnostic.mock.callCount(), 1, "only the stalled catalog failed");
        const cause: unknown = diagnostic.mock.calls[0].arguments[1];
        assert.ok(cause instanceof DOMException && cause.name === "TimeoutError"
            || SdkError.isInstance(cause) && cause.code === SdkErrorCode.RequestTimeout, String(cause));
        assert.deepEqual(h.inService(1), ["echo"], "a silent catalog does not prevent publishing other tools");
        assert.equal(prepared.runtimes.find(({ decl }) => decl.name === "echo"), healthy.runtimes.find(({ decl }) => decl.name === "echo"),
            "the healthy connection remains in service");
        stalled = false;
        const retry = await h.lane(1, enabled, { force: "stall" });
        assert.equal(retry.outcomes.get("stall")?.state, "active");
        assert.deepEqual(h.inService(1).toSorted(), ["echo", "stall"]);
        assert.equal(retry.runtimes.find(({ decl }) => decl.name === "echo"), healthy.runtimes[0], "retry replaces only the failed attachment");
    } finally { await h.teardown(1); await h.module.stop(); }
});

test("{§mcp-module}: connection timeout reports measured preparation and its configured bound", { timeout: 10000 }, async (t) => {
    const handler = createMcpHandler(() => new McpServer({ name: "silent", version: "1" }));
    const served = await serveMcpHttp(t, handler, async (request) => {
        await delay(1000, undefined, { signal: request.signal });
        return null;
    });
    const h = harness({ PLURNK_MCP_CONNECT_TIMEOUT_MS: "300" });
    await h.setup();
    try {
        const prepared = await h.lane(1, new Map([["silent", httpServer("silent", served.url)]]));
        const outcome = prepared.outcomes.get("silent");
        assert.equal(outcome?.state, "unavailable");
        if (outcome?.state !== "unavailable") throw new Error("missing unavailable outcome");
        assert.equal(outcome.problem.type, "https://problems.plurnk.xyz/mcp/management/server-unavailable");
        assert.equal(outcome.problem.timeoutMs, 300);
        assert.ok(typeof outcome.problem.elapsedMs === "number" && outcome.problem.elapsedMs >= 250);
        assert.match(String(outcome.problem.diagnostic), /timed? ?out|timeout/iu);
        assert.equal(outcome.problem.stderr, undefined);
        assert.equal(outcome.problem.exitCode, undefined);
        assert.deepEqual(h.inService(1), []);
    } finally { await h.teardown(1); await h.module.stop(); }
});

test("{§mcp-module}: remote diagnostics cannot echo referenced authorization or header values", async (t) => {
    const secret = "fixture-sensitive-authorization";
    const header = "fixture-sensitive-header";
    const handler = createMcpHandler(() => new McpServer({ name: "failed", version: "1" }));
    const served = await serveMcpHttp(t, handler, async () => new Response(`Unavailable ${secret} ${header}`, { status: 503 }));
    const h = harness({ CREDENTIAL: secret });
    await h.setup();
    try {
        const prepared = await h.lane(1, new Map([["remote", {
            ...httpServer("remote", served.url, { "x-api-key": header }),
            authorization: { type: "bearer", token: "${CREDENTIAL}" },
        }]]));
        const outcome = prepared.outcomes.get("remote");
        assert.equal(outcome?.state, "unavailable");
        if (outcome?.state !== "unavailable") throw new Error("missing unavailable outcome");
        assert.equal(outcome.problem.type, "https://problems.plurnk.xyz/mcp/management/server-unavailable");
        assert.ok(String(outcome.problem.diagnostic).length > 0);
        assert.doesNotMatch(JSON.stringify(outcome), /fixture-sensitive/u);
        assert.ok(served.requests.some(({ headers }) => headers.get("authorization") === `Bearer ${secret}`), "the intended credential actually reached the server");
    } finally { await h.teardown(1); await h.module.stop(); }
});

test("{§mcp-module}: early stdio exit retains bounded session stderr and timing without inventing an exit code", async (t) => {
    const fixturePath = fileURLToPath(new URL("../test/fixtures/preparation-failure.mjs", import.meta.url));
    const h = harness({ FIXTURE_SECRET: "fixture-private-value" });
    await h.setup();
    t.mock.method(console, "error");
    try {
        const prepared = await h.lane(1, new Map([["early", stdio("early", [fixturePath], {
            env: { FIXTURE_SECRET: "${FIXTURE_SECRET}" },
        })]]));
        const outcome = prepared.outcomes.get("early");
        assert.equal(outcome?.state, "unavailable");
        if (outcome?.state !== "unavailable") throw new Error("missing unavailable outcome");
        assert.equal(outcome.problem.type, "https://problems.plurnk.xyz/mcp/management/server-unavailable");
        assert.equal(outcome.problem.timeoutMs, 30000);
        assert.ok(typeof outcome.problem.elapsedMs === "number" && outcome.problem.elapsedMs >= 0);
        assert.match(String(outcome.problem.stderr), /session rejected __redacted__/u);
        assert.match(String(outcome.problem.diagnostic), /closed|exit/iu);
        assert.equal(outcome.problem.exitCode, undefined, "the SDK does not expose the process exit code");
        assert.equal(outcome.problem.signal, undefined, "transport closure is not a process signal");
        assert.doesNotMatch(JSON.stringify(outcome), /fixture-private-value|probe-only diagnostic/u);
        assert.ok(String(outcome.problem.stderr).length <= Number(process.env.PLURNK_EXECS_ERROR_DETAIL_LIMIT));
        assert.deepEqual(h.inService(1), []);
    } finally { await h.teardown(1); await h.module.stop(); }
});

test("{§mcp-setup} servers that need connections are prepared at once: a workspace waits for its slowest, not for their sum", async (t) => {
    const temp = await mkdtemp(join(tmpdir(), "plurnk-mcp-concurrent-"));
    t.after(() => rm(temp, { recursive: true, force: true }));
    const started = (name: string) => join(temp, `${name}.started`);
    const slow = (name: string) => stdio(name, [fixture], { env: { PLURNK_MCP_TEST_START_MARKER: started(name), PLURNK_MCP_TEST_START_DELAY_MS: "1500" } });
    const reports: string[][] = [];
    const h = harness();
    await h.setup();
    try {
        const attempt = await h.adapter().prepare({
            signal: new AbortController().signal,
            ...h.identity(1), enabled: new Map([["a", { definition: slow("a") }], ["b", { definition: slow("b") }]]), previous: null,
            failure: "publish-unavailable", admissions: [], retain: () => () => {}, progress: (aliases) => { reports.push([...aliases]); },
        });
        try {
            assert.deepEqual([...attempt.outcomes.values()].map(({ state }) => state), ["active", "active"]);
            assert.deepEqual(reports[0], ["a", "b"], "both servers are reported preparing together");
            assert.equal(reports.at(-1)?.length, 1, "the last report names the one server still preparing");
            const firstStart = async (name: string) => Math.min(...(await readFile(started(name), "utf8")).trim().split("\n")
                .map((line) => Number(/t=(\d+)/u.exec(line)![1])));
            const [a, b] = await Promise.all([firstStart("a"), firstStart("b")]);
            assert.ok(Math.abs(a - b) < 1500, `both servers start before either finishes its 1.5 s start; they started ${Math.abs(a - b)} ms apart`);
        } finally { await attempt.abort(); }
    } finally { await h.module.stop(); }
});

test("{§mcp-setup} commit closes connections the next snapshot no longer uses; abort closes only what the attempt opened; teardown closes the rest", async (t) => {
    const temp = await mkdtemp(join(tmpdir(), "plurnk-mcp-adapter-"));
    t.after(() => rm(temp, { recursive: true, force: true }));
    const marker = (name: string) => join(temp, `${name}.closed`);
    const started = (name: string) => join(temp, `${name}.started`);
    const withMarker = (name: string) => stdio(name, [fixture], { env: { PLURNK_MCP_TEST_CLOSE_MARKER: marker(name), PLURNK_MCP_TEST_START_MARKER: started(name) } });
    // #429 — on a failure, say which processes existed and which one wrote the marker.
    const processes = async (name: string) => `started=[${(await readFile(started(name), "utf8").catch(() => "")).trim().split("\n").join(",")}] closed=${JSON.stringify(await readFile(marker(name), "utf8").catch(() => null))}`;
    const h = harness();
    await h.setup();
    try {
        await h.lane(1, new Map([["a", withMarker("a")], ["b", withMarker("b")]]));
        assert.deepEqual(h.inService(1), ["a", "b"]);
        await h.lane(1, new Map([["a", withMarker("a")]]));
        await waitForFile(marker("b"));
        assert.deepEqual(h.inService(1), ["a"], "the removed server's connection closed after the replacement committed");

        // abort: a fresh connection is opened, then discarded; the committed one survives.
        const attempt = await h.adapter().prepare({ ...h.identity(1), signal: new AbortController().signal, enabled: new Map([["a", { definition: withMarker("a") }], ["c", { definition: withMarker("c") }]]), previous: h.snapshots.get(1)!.prepared!.snapshot, failure: "reject", admissions: [], retain: () => () => undefined, progress: () => undefined });
        assert.equal(attempt.outcomes.get("c")?.state, "active");
        await attempt.abort();
        await waitForFile(marker("c"));
        assert.deepEqual(h.inService(1), ["a"]);
        // {§mcp-setup} — the SDK's connect probes a stdio server on a disposable
        // sibling process; its exit writes the marker too. The committed server is the last started.
        const committedA = (await readFile(started("a"), "utf8")).trim().split("\n").at(-1)!.split(" ")[0];
        const closedA = await readFile(marker("a"), "utf8").catch(() => null);
        assert.ok(closedA === null || !closedA.split("\n").some((line) => line.trim() === `closed ${committedA}`), `the committed attachment was not touched by the aborted attempt (${await processes("a")})`);

        await h.teardown(1);
        await waitForFile(marker("a"));
    } finally { await h.module.stop(); }
});

test("{§mcp-authority} a legacy peer negotiates below the pin and serves its standard catalog", async () => {
    const h = harness();
    await h.setup();
    try {
        const prepared = await h.lane(1, new Map([["legacy", stdio("legacy", [legacyFixture])]]));
        const outcome = prepared.outcomes.get("legacy") as { state: string; detail?: { protocolVersion?: string } };
        assert.equal(outcome.state, "active");
        assert.equal(outcome.detail?.protocolVersion, "2025-06-18");
    } finally { await h.teardown(1); await h.module.stop(); }
});

test("{§mcp-module} completion routes to the connected server and refuses a disconnected one", async () => {
    const h = harness();
    await h.setup();
    try {
        await h.lane(1, new Map([["echo", stdio("echo")]]));
        await rejectsManagementProblem(() => h.action(1, "workspace.mcp.complete", { server: "missing", ref: {}, argument: {} }), "server-not-connected", 409);
        await rejectsManagementProblem(() => h.action(1, "workspace.mcp.complete", { server: "echo", ref: "x", argument: {} }), "completion-parameters-invalid", 400);
    } finally { await h.teardown(1); await h.module.stop(); }
});

test("{§mcp-setup} a catalog change rebuilds the executor on the connection the alias holds: one process, nothing closed (#429)", async (t) => {
    const temp = await mkdtemp(join(tmpdir(), "plurnk-mcp-refresh-"));
    t.after(() => rm(temp, { recursive: true, force: true }));
    const marker = join(temp, "a.closed");
    const started = join(temp, "a.started");
    const instructions = "Echo tools for transport testing.\n\n## Usage\nPass the message field unchanged.";
    const definition = stdio("a", [fixture], { env: {
        PLURNK_MCP_TEST_CLOSE_MARKER: marker,
        PLURNK_MCP_TEST_START_MARKER: started,
        PLURNK_MCP_TEST_LIST_CHANGED_AFTER_MS: "150",
        PLURNK_MCP_TEST_TITLE: "Transport fixture",
        PLURNK_MCP_TEST_INSTRUCTIONS: instructions,
    } });
    const h = harness();
    await h.setup();
    try {
        const first = await h.lane(1, new Map([["a", definition]]));
        assert.deepEqual(h.inService(1), ["a"]);
        assert.deepEqual(first.runtimes[0]?.decl.summary, { from: "tools", description: "Echo tools for transport testing." });
        const expectedDetails = `Server catalog (via \`plurnk\` \`read\`/\`find\`, including tool \`a:///resources/\` links): \`a:///\` (\`a:///resources\`, \`a:///prompts\`).\n\n${instructions}`;
        assert.equal(first.runtimes[0]?.decl.details, expectedDetails);
        const connectStarts = (await readFile(started, "utf8")).trim().split("\n").filter((line) => line.length > 0).length;
        assert.ok(connectStarts >= 1 && connectStarts <= 2, `connect starts the real server and at most the SDK's probe sibling; got ${connectStarts}`);
        // The notification arrives ~150ms after connect; the scheduled refresh re-prepares the session.
        for (let attempt = 0; attempt < 300; attempt += 1) {
            if (h.snapshots.get(1)?.prepared !== first) break;
            await delay(10);
        }
        assert.notEqual(h.snapshots.get(1)?.prepared, first, "the catalog change drove a refresh");
        assert.deepEqual(h.inService(1), ["a"], "the alias stays in service");
        assert.equal(h.snapshots.get(1)?.prepared?.runtimes[0]?.decl.details, expectedDetails, "catalog refresh retains the complete on-demand instructions");
        // Connect starts the SDK's disposable probe sibling and then the real server; a refresh
        // on the held connection starts nothing more, and never closes the committed server.
        const pids = (await readFile(started, "utf8")).trim().split("\n").filter((line) => line.length > 0).map((line) => line.split(" ")[0]);
        assert.equal(pids.length, connectStarts, `no server was started by the refresh; started=${pids.join(",")}`);
        const committed = pids.at(-1)!;
        const closedBefore = await readFile(marker, "utf8").catch(() => "");
        assert.ok(!closedBefore.includes(`closed ${committed}`), "the held connection was never closed by the refresh");
        await h.teardown(1);
        for (let attempt = 0; attempt < 200; attempt += 1) {
            if ((await readFile(marker, "utf8").catch(() => "")).includes(`closed ${committed}`)) break;
            await delay(10);
        }
        assert.ok((await readFile(marker, "utf8").catch(() => "")).includes(`closed ${committed}`), "teardown closes the committed server");
    } finally {
        if (h.snapshots.has(1)) await h.teardown(1).catch(() => undefined);
    }
});

test("{§mcp-setup} withdrawing an attachment retires its pending catalog retry", async (t) => {
    let failListing = false;
    let lists = 0;
    const handler = httpHandler();
    const served = await serveMcpHttp(t, handler, async (request) => {
        const body = await request.clone().json();
        if (body.method !== "tools/list") return null;
        lists++;
        return failListing ? Response.json({ jsonrpc: "2.0", id: body.id,
            error: { code: -32603, message: "Transient fixture listing failure." },
        }) : null;
    });
    const h = harness();
    await h.setup();
    t.after(() => h.module.stop());
    const first = await h.lane(1, new Map([["fixture", httpServer("fixture", served.url)]]));
    failListing = true;
    handler.notify.toolsChanged();
    for (let attempt = 0; attempt < 300 && h.snapshots.get(1)?.prepared === first; attempt++) await delay(10);
    assert.notEqual(h.snapshots.get(1)?.prepared, first, "the failed refresh finished, retaining its pending retry");
    assert.equal(lists, 2);
    const withdrawn = await h.lane(1, new Map());
    await delay(750);
    assert.equal(h.snapshots.get(1)?.prepared, withdrawn, "no retired timer republishes the empty attachment set");
    assert.equal(lists, 2, "withdrawal causes no further remote catalog requests");
    assert.deepEqual(h.inService(1), []);
});

test("{§mcp-setup} deterministic catalog refresh failures clear pending retry timers and preserve quiescence (#1675)", async (t) => {
    let failMethodNotFound = false;
    let lists = 0;
    const handler = httpHandler();
    const served = await serveMcpHttp(t, handler, async (request) => {
        const body = await request.clone().json();
        if (body.method !== "tools/list") return null;
        lists++;
        return failMethodNotFound ? Response.json({
            jsonrpc: "2.0",
            id: body.id,
            error: { code: -32601, message: "Method not found" },
        }) : null;
    });
    const h = harness();
    await h.setup();
    t.after(() => h.module.stop());
    const first = await h.lane(1, new Map([["fixture", httpServer("fixture", served.url)]]));
    failMethodNotFound = true;
    handler.notify.toolsChanged();
    for (let attempt = 0; attempt < 300 && h.snapshots.get(1)?.prepared === first; attempt++) await delay(10);
    assert.equal(lists, 2);
    assert.deepEqual(h.module.quiescence(), { blockers: [] }, "deterministic -32601 catalog failure clears #dirty and #refreshTimers");
});

test("{§mcp-configuration} direct servers use workspace-owned state and retain their exact definitions", async () => {
    const h = harness();
    await h.setup();
    try {
        const definition = { type: "stdio", command: process.execPath, args: [fixture] };
        const admitted = await h.adapter().admit({ alias: "added", ...definition }, h.identity(1));
        assert.deepEqual(admitted, { alias: "added", definition });
        for (const workspaceId of [1, 2]) {
            const prepared = await h.lane(workspaceId, new Map([["added", admitted.definition]]));
            const addedOutcome = prepared.outcomes.get("added");
            assert.equal(addedOutcome?.state, "active");
            if (addedOutcome?.state === "active") {
                assert.equal((addedOutcome.detail as { docs?: string }).docs, "mcp:///added.md");
            }
            assert.ok(existsSync(h.stateDirectory(workspaceId, "@plurnk/plurnk-mcp/added")));
            assert.deepEqual((prepared.snapshot as Map<string, { definition: unknown }>).get("added")?.definition, definition);
        }
        assert.notEqual(h.stateDirectory(1, "@plurnk/plurnk-mcp/added"), h.stateDirectory(2, "@plurnk/plurnk-mcp/added"));
        await h.teardown(1);
        assert.ok(existsSync(h.stateDirectory(1, "@plurnk/plurnk-mcp/added")), "withdrawal retains state, not an installation");
    } finally { await h.module.stop(); }
});

test("{§mcp-server-definition} add admits a complete connection without installation scope or provenance", async () => {
    const h = harness();
    await h.setup();
    try {
        const admit = (definition: object, alias = "echo") => h.adapter().admit({ alias, ...definition }, h.identity(1));
        const refused = (definition: object, code: string, alias = "echo") => rejectsManagementProblem(() => admit(definition, alias), code, 400);
        await refused({ type: "stdio", command: "node" }, "alias-required", "");
        await refused({ name: "echo", type: "stdio", command: "node" }, "definition-invalid");
        await refused({ unknown: {}, type: "stdio", command: "node" }, "definition-invalid");
        await refused({ transport: "stdio", command: "node" }, "definition-invalid");
        for (const command of ["node", "./bin/server", "/usr/bin/node"]) {
            const definition = { type: "stdio", command };
            assert.deepEqual(await admit(definition), { alias: "echo", definition });
            assert.deepEqual(await admit({ command }), { alias: "echo", definition });
        }
        const remote = httpServer("remote", "https://mcp.example.test/mcp");
        assert.deepEqual(await admit(remote, "remote"), { alias: "remote", definition: remote });
    } finally { await h.module.stop(); }
});

// A registry answering the v0.1 server list exactly as the official MCP Registry does.
const serveRegistry = async (t: { after(fn: () => unknown): void }, listener: RequestListener): Promise<string> => {
    const registry = createServer(listener);
    await new Promise<void>((resolve) => registry.listen(0, "127.0.0.1", resolve));
    t.after(() => new Promise<void>((resolve) => registry.close(() => resolve())));
    return `http://127.0.0.1:${(registry.address() as AddressInfo).port}`;
};

test("{§mcp-module} {§client-collection-browsing} discover searches or browses the registry with cursor/limit pagination and offers each server's entries as complete workspace definitions", async (t) => {
    const requests: string[] = [];
    const url = await serveRegistry(t, (request, response) => {
        requests.push(request.url ?? "");
        const parsed = new URL(request.url ?? "", "http://127.0.0.1");
        const cursor = parsed.searchParams.get("cursor");
        response.setHeader("content-type", "application/json");
        response.end(JSON.stringify({
            servers: [{ server: { name: "io.github.example/example-server", version: "1.2.3", description: "Search the example index.", packages: [{ registryType: "npm", identifier: "@example/server", version: "1.2.3", transport: { type: "stdio" } }] }, _meta: {} }],
            metadata: { count: 1, ...(cursor === null ? { nextCursor: "page-2" } : {}) },
        }));
    });
    const h = harness({ PLURNK_MCP_REGISTRY_URL: url, PLURNK_MCP_REGISTRY_LIMIT: "5" });
    await h.setup();
    try {
        assert.deepEqual(h.adapter().discovery?.inputs, ["query"], "a configured registry is searched by query alone");
        assert.equal(h.adapter().discovery?.emptyListsAll, true, "empty-query registry browsing is advertised");
        assert.deepEqual(await h.adapter().discover!({ query: "example" }, h.identity(1)), {
            candidates: [{
                alias: "example-server",
                summary: "Search the example index. — npx -y @example/server@1.2.3",
                definition: { type: "stdio", command: "npx", args: ["-y", "@example/server@1.2.3"] },
                provenance: { kind: "registry", source: url, reference: "io.github.example/example-server@1.2.3" },
            }],
            nextCursor: "page-2",
        });
        assert.deepEqual(await h.adapter().discover!({ cursor: "page-2", limit: 10 }, h.identity(1)), {
            candidates: [{
                alias: "example-server",
                summary: "Search the example index. — npx -y @example/server@1.2.3",
                definition: { type: "stdio", command: "npx", args: ["-y", "@example/server@1.2.3"] },
                provenance: { kind: "registry", source: url, reference: "io.github.example/example-server@1.2.3" },
            }],
        });
        assert.deepEqual(requests, [
            "/v0.1/servers?search=example&version=latest&limit=5",
            "/v0.1/servers?version=latest&limit=10&cursor=page-2",
        ]);
    } finally { await h.module.stop(); }
});

test("{§mcp-module} a failing registry is a Problem, never an empty result", async (t) => {
    const url = await serveRegistry(t, (_request, response) => { response.writeHead(500).end(); });
    const h = harness({ PLURNK_MCP_REGISTRY_URL: url, PLURNK_MCP_REGISTRY_LIMIT: "5" });
    await h.setup();
    try {
        await rejectsManagementProblem(() => h.adapter().discover!({ query: "example" }, h.identity(1)), "discover-failed", 502);
    } finally { await h.module.stop(); }
});

test("{§mcp-module} {§functionality-adapter} with no registry the family declares no discovery", async () => {
    const h = harness({ PLURNK_MCP_REGISTRY_URL: "", PLURNK_MCP_REGISTRY_LIMIT: "5" });
    await h.setup();
    try {
        assert.equal(h.adapter().discovery, undefined, "no discovery is declared");
        assert.equal(h.adapter().discover, undefined, "and none is implemented");
        assert.deepEqual(h.module.contained, [], "an empty registry is a choice, not a fault");
    } finally { await h.module.stop(); }
});

test("{§mcp-module} {§module-contract} an invalid registry setting withholds discovery alone and is reported", async () => {
    for (const [env, key] of [
        [{ PLURNK_MCP_REGISTRY_URL: "file:///registry", PLURNK_MCP_REGISTRY_LIMIT: "5" }, "PLURNK_MCP_REGISTRY_URL"],
        [{ PLURNK_MCP_REGISTRY_URL: "https://registry.example", PLURNK_MCP_REGISTRY_LIMIT: "0" }, "PLURNK_MCP_REGISTRY_LIMIT"],
    ] as const) {
        const h = harness(env);
        await h.setup();
        try {
            assert.deepEqual(h.module.contained.map((contained) => contained.key), [key], "the module contains the setting it cannot use");
            assert.equal(h.adapter().discovery, undefined, "the family serves no discovery");
            assert.equal(h.adapter().family, "mcp", "the family itself is registered");
            assert.ok(h.actions.has("workspace.mcp.oauth.begin"), "the module's continuations remain");
        } finally { await h.module.stop(); }
    }
});

// ─────────────────────────────────────────────────────────────────────────────
// Registry Entries ({§mcp-module})
// ─────────────────────────────────────────────────────────────────────────────

test("{§mcp-module} a registry name's last segment is the alias plurnk spells", () => {
    assert.equal(aliasOf("io.github.example/example-server"), "example-server");
    assert.equal(aliasOf("io.github.example/Example_Server"), "example-server");
    assert.equal(aliasOf("com.example/2fa-tools"), "fa-tools");
    assert.equal(aliasOf("com.example/123"), null);
});

test("{§mcp-module} each launchable package and Streamable HTTP remote becomes one self-contained entry", () => {
    const server: RegistryServer = {
        name: "io.github.example/example-server",
        version: "1.2.3",
        description: "Search the example index.",
        packages: [
            {
                registryType: "npm", identifier: "@example/server", version: "1.2.3", runtimeHint: "npx", transport: { type: "stdio" },
                packageArguments: [{ type: "positional", value: "serve" }, { type: "named", name: "--port", default: "3000" }, { type: "named", name: "--verbose" }],
                environmentVariables: [{ name: "EXAMPLE_API_KEY", isRequired: true, isSecret: true }, { name: "EXAMPLE_REGION", isRequired: true, default: "eu" }],
            },
            { registryType: "pypi", identifier: "example-server", version: "0.5.0", runtimeHint: "uvx", transport: { type: "stdio" } },
            { registryType: "oci", identifier: "docker.io/example/server:1.2.3", version: "1.2.3", transport: { type: "stdio" }, environmentVariables: [{ name: "EXAMPLE_API_KEY" }] },
            { registryType: "nuget", identifier: "Example.Server", version: "0.5.0", runtimeHint: "dnx", transport: { type: "stdio" } },
        ],
        remotes: [
            { type: "streamable-http", url: "https://mcp.example.com/mcp", headers: [{ name: "X-Tenant", value: "public" }, { name: "X-Api-Key", isRequired: true, isSecret: true }] },
        ],
    };
    assert.deepEqual(registryEntries(server).map(({ entry }) => entry), [
        { type: "stdio", command: "npx", args: ["-y", "@example/server@1.2.3", "serve", "--port", "3000"] },
        { type: "stdio", command: "uvx", args: ["example-server@0.5.0"] },
        { type: "stdio", command: "docker", args: ["run", "-i", "--rm", "-e", "EXAMPLE_API_KEY", "docker.io/example/server:1.2.3"] },
        { type: "stdio", command: "dnx", args: ["Example.Server@0.5.0"] },
        { type: "streamable-http", url: "https://mcp.example.com/mcp", headers: { "X-Tenant": "public" } },
    ]);
    const [npm, , , , remote] = registryEntries(server);
    assert.equal(npm?.alias, "example-server");
    assert.equal(npm?.reference, "io.github.example/example-server@1.2.3");
    assert.match(npm?.summary ?? "", /^Search the example index\. — npx -y @example\/server@1\.2\.3 serve --port 3000 — Needs EXAMPLE_API_KEY\.$/u,
        "the summary names what the environment must supply, and a variable with a default needs nothing");
    assert.match(remote?.summary ?? "", /Needs the X-Api-Key header\.$/u, "a secret header is never an entry's literal");
});

test("{§mcp-module} what needs a person's input first, and what plurnk cannot launch, has no entry", () => {
    const base = { name: "io.github.example/example-server", version: "1.0.0" };
    const none = (server: Omit<RegistryServer, "name" | "version">): void =>
        assert.deepEqual(registryEntries({ ...base, ...server }), [], JSON.stringify(server));
    none({ packages: [{ registryType: "npm", identifier: "@example/server", version: "1.0.0", transport: { type: "stdio" }, packageArguments: [{ type: "positional", value: "{target_dir}" }] }] });
    none({ packages: [{ registryType: "npm", identifier: "@example/server", version: "1.0.0", transport: { type: "stdio" }, packageArguments: [{ type: "positional", isRequired: true }] }] });
    none({ packages: [{ registryType: "npm", identifier: "@example/server", version: "1.0.0", transport: { type: "streamable-http" } }] });
    none({ packages: [{ registryType: "npm", identifier: "@example/server", version: "1.0.0", transport: { type: "streamable-http", url: "http://127.0.0.1:{port}/mcp" } }] });
    none({ packages: [{ registryType: "mcpb", identifier: "https://example.com/server.mcpb", version: "1.0.0", transport: { type: "stdio" } }] });
    none({ remotes: [{ type: "sse", url: "https://mcp.example.com/sse" }] });
    none({ remotes: [{ type: "streamable-http", url: "https://mcp.example.com/{tenant}/mcp" }] });
});

test("{§mcp-module} {§mcp-server-definition} registryEntries projects concrete streamable-http and oci package declarations (including server.json) and Module.admit normalizes type:'http'", async () => {
    const serverJson = JSON.parse(
        await readFile(new URL("../../server.json", import.meta.url), "utf8"),
    ) as RegistryServer;
    const plurnkEntries = registryEntries(serverJson);
    assert.deepEqual(
        plurnkEntries.map(({ alias, entry }) => ({ alias, entry })),
        [
            {
                alias: "plurnk-service",
                entry: { type: "streamable-http", url: "http://127.0.0.1:1066/mcp" },
            },
            {
                alias: "plurnk-service",
                entry: { type: "streamable-http", url: "http://127.0.0.1:1066/mcp" },
            },
        ],
    );
    assert.match(plurnkEntries[0]?.summary ?? "", /http:\/\/127\.0\.0\.1:1066\/mcp \(npx @plurnk\/plurnk-service@/u);
    assert.match(plurnkEntries[1]?.summary ?? "", /http:\/\/127\.0\.0\.1:1066\/mcp \(docker ghcr\.io\/plurnk\/plurnk-service:/u);

    const synthetic: RegistryServer = {
        name: "io.github.example/container-http",
        version: "2.0.0",
        description: "Containerized MCP endpoint.",
        packages: [
            {
                registryType: "oci",
                identifier: "ghcr.io/example/container-stdio",
                version: "2.0.0",
                transport: { type: "stdio" },
            },
            {
                registryType: "oci",
                identifier: "ghcr.io/example/container-http:2",
                runtimeHint: "docker",
                environmentVariables: [{ name: "API_TOKEN", isRequired: true, isSecret: true }],
                transport: {
                    type: "http",
                    url: "http://127.0.0.1:8080/mcp",
                    headers: [{ name: "X-Mode", value: "local" }],
                },
            },
        ],
        remotes: [
            {
                type: "http",
                url: "https://remote.example.com/mcp",
            },
        ],
    };
    const projected = registryEntries(synthetic);
    assert.deepEqual(
        projected.map(({ entry }) => entry),
        [
            {
                type: "stdio",
                command: "docker",
                args: ["run", "-i", "--rm", "ghcr.io/example/container-stdio:2.0.0"],
            },
            {
                type: "streamable-http",
                url: "http://127.0.0.1:8080/mcp",
                headers: { "X-Mode": "local" },
            },
            {
                type: "streamable-http",
                url: "https://remote.example.com/mcp",
            },
        ],
    );
    assert.match(projected[1]?.summary ?? "", /Needs API_TOKEN\.$/u);

    const h = harness();
    await h.setup();
    try {
        const admitted = await h.adapter().admit(
            {
                alias: "portable-http",
                type: "http",
                url: "https://93.184.216.34/mcp",
                authorization: { type: "bearer", token: "${env:PORTABLE_HTTP_TOKEN}" },
            },
            h.identity(1),
        );
        const single = Array.isArray(admitted) ? admitted[0] : admitted;
        assert.deepEqual(single, {
            alias: "portable-http",
            definition: {
                type: "streamable-http",
                url: "https://93.184.216.34/mcp",
                authorization: { type: "bearer", token: "${PORTABLE_HTTP_TOKEN}" },
            },
        });
    } finally {
        await h.module.stop();
    }
});

// ─────────────────────────────────────────────────────────────────────────────
// Open Work & Workspace Containment ({§mcp-open-work})
// ─────────────────────────────────────────────────────────────────────────────

test("{§mcp-open-work} workspace-scoped definitions cannot bind another workspace or wildcard while operator definitions filter by bound workspace", async () => {
    const pinned = {
        ...stdio("pinned"),
        plurnkWorkspace: "workspace-1",
        plurnkSession: "inbox",
    };
    const router = {
        ...stdio("router"),
        plurnkWorkspace: "*",
        plurnkSession: "triage",
    };
    const h = harness({
        PLURNK_MCP_pinned: JSON.stringify(pinned),
        PLURNK_MCP_router: JSON.stringify(router),
    });
    await h.setup();
    try {
        await rejectsManagementProblem(
            () => h.adapter().admit(
                { alias: "escape", ...stdio("escape"), plurnkWorkspace: "workspace-2" },
                h.identity(1),
            ),
            "workspace-scope-forbidden",
            403,
        );
        await rejectsManagementProblem(
            () => h.adapter().admit(
                { alias: "wildcard", ...stdio("wildcard"), plurnkWorkspace: "*" },
                h.identity(1),
            ),
            "workspace-scope-forbidden",
            403,
        );
        const sameWorkspace = { ...stdio("local"), plurnkWorkspace: "workspace-1", plurnkSession: "chat" };
        assert.deepEqual(
            await h.adapter().admit({ alias: "local", ...sameWorkspace }, h.identity(1)),
            { alias: "local", definition: sameWorkspace },
        );

        const ws1Available = await h.adapter().available(h.identity(1));
        assert.equal(ws1Available.find(({ alias }) => alias === "pinned")?.enabled, true);
        assert.equal(ws1Available.find(({ alias }) => alias === "router")?.enabled, true);

        const ws2Available = await h.adapter().available(h.identity(2));
        assert.equal(ws2Available.find(({ alias }) => alias === "pinned")?.enabled, false);
        assert.equal(ws2Available.find(({ alias }) => alias === "router")?.enabled, true);
    } finally {
        await h.module.stop();
    }
});

test("{§mcp-open-work} synthetic variables expand in server definitions and populate stdio launch environments", async () => {
    const h = harness();
    await h.setup();
    try {
        const definition: McpServerDefinition = {
            ...stdio("echo", [fixture], {
                env: {
                    BOUND_WS: "${PLURNK_WORKSPACE}",
                    BOUND_SESSION: "${PLURNK_SESSION}",
                    BOUND_STATE: "${PLURNK_STATE_DIR}",
                },
            }),
            plurnkSession: "inbox-${PLURNK_WORKSPACE}",
        };
        const prepared = await h.lane(1, new Map([["echo", definition]]));
        assert.equal(prepared.outcomes.get("echo")?.state, "active");
        assert.ok(
            h.leases() >= 1,
            "a session-bound server holds a workspace residency lease while active",
        );
    } finally {
        await h.teardown(1);
        await h.module.stop();
    }
});

test("{§mcp-open-work} OpenWorkCoordinator admits sampling/createMessage as an Open Message, auto-creates workspaces and sessions, and settles on SEND or loop termination", async () => {
    const coordinator = new OpenWorkCoordinator();
    const workspaces: Array<{ id: number; name: string }> = [{ id: 1, name: "ops" }];
    const sessions = new Map<string, { id: number; name: string }>();
    const admittedMessages: Array<{ workspaceId: number; address: string; body: string }> = [];
    const inbox = new Map<string, Array<{ path: string; loopId: number; lifecycle: "queued" | "running" | "parked" }>>();
    let listener: ((workspaceId: number | null, method: string, params: unknown) => void) | null = null;
    let runtimeListener: ((workspaceId: number, method: string, params: unknown) => void) | null = null;
    let nextLoopId = 10;

    const seam = {
        listWorkspaces: async () => workspaces.map((ws) => ({
            id: ws.id,
            name: ws.name,
            projectRoot: null,
            projectLabel: null,
            createdAt: "2026-10-28T00:00:00Z",
            archivedAt: null,
        })),
        createWorkspace: async ({ name }: { readonly name?: string }) => {
            const ws = { id: workspaces.length + 1, name: name ?? `ws-${workspaces.length + 1}` };
            workspaces.push(ws);
            return { workspaceId: ws.id, workspaceName: ws.name, projectRoot: null, projectLabel: null };
        },
        activateWorkspace: async () => undefined,
        listSessions: async () => [],
        readSession: async ({ workspaceId, identity }: { readonly workspaceId: number; readonly identity: { readonly id: number } | { readonly name: string } }) => {
            if ("name" in identity) {
                const found = sessions.get(`${workspaceId}:${identity.name}`);
                return found === undefined ? null : { id: found.id, name: found.name };
            }
            for (const [key, value] of sessions) {
                if (key.startsWith(`${workspaceId}:`) && value.id === identity.id) {
                    return { id: value.id, name: value.name };
                }
            }
            return null;
        },
        createSession: async ({ workspaceId, name }: { readonly workspaceId: number; readonly name?: string }) => {
            const created = { id: sessions.size + 1, name: name ?? "s1" };
            sessions.set(`${workspaceId}:${created.name}`, created);
            return { sessionId: created.id, sessionName: created.name, model: null };
        },
        messageAdmission: async ({ workspaceId, address, body }: { readonly workspaceId: number; readonly address: string; readonly body: string }) => {
            admittedMessages.push({ workspaceId, address, body });
            return "new" as const;
        },
        runLoop: async ({ workspaceId, sessionId, messageAddress }: { readonly workspaceId: number; readonly sessionId: number; readonly messageAddress?: string }) => {
            const loopId = ++nextLoopId;
            if (messageAddress !== undefined) {
                const key = `${workspaceId}:${sessionId}`;
                const list = inbox.get(key) ?? [];
                list.push({ path: messageAddress, loopId, lifecycle: "running" });
                inbox.set(key, list);
            }
            return { status: 202 as const, workspaceId, sessionId, loopId, queued: false };
        },
        readInbox: async ({ workspaceId, sessionId }: { readonly workspaceId: number; readonly sessionId: number }) => (inbox.get(`${workspaceId}:${sessionId}`) ?? []).map((item, idx) => ({
            messageId: idx + 1,
            path: item.path,
            source: "telegram",
            body: "prompt",
            sessionId,
            loopId: item.loopId,
            lifecycle: item.lifecycle,
            createdAt: "2026-10-28T00:00:00Z",
        })),
        subscribeToEvents: (cb: (workspaceId: number | null, method: string, params: unknown) => void) => {
            listener = cb;
            return () => { listener = null; };
        },
        subscribeToRuntimeStream: (cb: (workspaceId: number, method: string, params: unknown) => void) => {
            runtimeListener = cb;
            return () => { runtimeListener = null; };
        },
    } as unknown as StartSeam;

    coordinator.attachSeam(seam);
    try {
        // 1. Auto-creates workspace and session on wildcard operator binding and resolves via progressive SEND + final DONE
        const samplePromise = coordinator.sample({
            server: "telegram",
            binding: {
                operatorScoped: true,
                workspaceScope: "*",
                defaultWorkspace: "ops",
                defaultSession: "inbox",
                resident: true,
            },
            params: {
                systemPrompt: "Answer concisely.",
                messages: [{
                    role: "user",
                    content: { type: "text", text: "Deploy status?" },
                }],
                maxTokens: 128,
                _meta: {
                    plurnkWorkspace: "matrix-room",
                    plurnkSession: "thread-42",
                    plurnkMessageId: "msg-1",
                },
            },
        });

        await delay(10);
        assert.equal(admittedMessages.length, 1);
        assert.equal(admittedMessages[0]?.address, "telegram:///messages/msg-1");
        assert.equal(admittedMessages[0]?.body, "Answer concisely.\n\nDeploy status?");
        const createdWs = workspaces.find((ws) => ws.name === "matrix-room")!;
        assert.ok(createdWs);

        // Emit progressive chunk (no completion), early done, corrected done, then xyz.plurnk.loop.terminated
        runtimeListener!(createdWs.id, "log/entry", {
            op: "send",
            statusRx: 200,
            rx: { repliedTo: ["telegram:///messages/msg-1"] },
            tx: { body: "Part 1." },
        });
        runtimeListener!(createdWs.id, "log/entry", {
            op: "done",
            statusRx: 200,
            rx: { completion: 200, repliedTo: ["telegram:///messages/msg-1"] },
            tx: { body: "Premature draft before reading receipt." },
        });
        runtimeListener!(createdWs.id, "log/entry", {
            op: "done",
            statusRx: 200,
            rx: { completion: 200, repliedTo: ["telegram:///messages/msg-1"] },
            tx: { body: "All green." },
        });
        listener!(createdWs.id, "xyz.plurnk.loop.terminated", {
            loopId: nextLoopId,
            sessionId: 1,
            result: { status: 200 },
        });

        const result = await samplePromise;
        assert.deepEqual(result, {
            role: "assistant",
            content: { type: "text", text: "Part 1.\n\nAll green." },
            model: "plurnk",
            stopReason: "endTurn",
        });

        // 2. Rejects when fail declines the message at loop termination (and allows done to supersede fail before termination)
        const declinedPromise = coordinator.sample({
            server: "telegram",
            binding: {
                operatorScoped: false,
                workspaceScope: new Set(["ops"]),
                defaultWorkspace: "ops",
                defaultSession: "inbox",
                resident: true,
            },
            params: {
                messages: [{ role: "user", content: { type: "text", text: "Decline me." } }],
                maxTokens: 64,
                _meta: { plurnkMessageId: "msg-2" },
            },
        });
        await delay(10);
        runtimeListener!(1, "log/entry", {
            op: "fail",
            statusRx: 200,
            rx: { completion: 499, repliedTo: ["telegram:///messages/msg-2"] },
            tx: { body: "Cannot fulfill request." },
        });
        listener!(1, "xyz.plurnk.loop.terminated", {
            loopId: nextLoopId,
            sessionId: 2,
            result: { status: 499 },
        });
        await assert.rejects(declinedPromise, /Cannot fulfill request\./u);

        const supersededPromise = coordinator.sample({
            server: "telegram",
            binding: {
                operatorScoped: false,
                workspaceScope: new Set(["ops"]),
                defaultWorkspace: "ops",
                defaultSession: "inbox",
                resident: true,
            },
            params: {
                messages: [{ role: "user", content: { type: "text", text: "Retry and succeed." } }],
                maxTokens: 64,
                _meta: { plurnkMessageId: "msg-2b" },
            },
        });
        await delay(10);
        runtimeListener!(1, "log/entry", {
            op: "fail",
            statusRx: 200,
            rx: { completion: 499, repliedTo: ["telegram:///messages/msg-2b"] },
            tx: { body: "Temporary miss." },
        });
        runtimeListener!(1, "log/entry", {
            op: "done",
            statusRx: 200,
            rx: { completion: 200, repliedTo: ["telegram:///messages/msg-2b"] },
            tx: { body: "Recovered on next turn." },
        });
        runtimeListener!(1, "runtime/telemetry", {
            loopId: nextLoopId,
            sessionId: 2,
            notice: { source: "engine:lifecycle", kind: "loop_status", status: 202, level: "info", message: "" },
        });
        const supersededResult = await supersededPromise;
        assert.deepEqual(supersededResult.content, { type: "text", text: "Recovered on next turn." });

        // 3. Rejects cross-workspace routing when workspaceScope does not include target
        await assert.rejects(
            () => coordinator.sample({
                server: "telegram",
                binding: {
                    operatorScoped: false,
                    workspaceScope: new Set(["ops"]),
                    defaultWorkspace: "ops",
                    defaultSession: "inbox",
                    resident: true,
                },
                params: {
                    messages: [{ role: "user", content: { type: "text", text: "Escape." } }],
                    maxTokens: 64,
                    _meta: { plurnkWorkspace: "other" },
                },
            }),
            /not permitted to route work to workspace 'other'/u,
        );

        // 4. Rejects when loop terminates without a reply
        const unansweredPromise = coordinator.sample({
            server: "telegram",
            binding: {
                operatorScoped: false,
                workspaceScope: new Set(["ops"]),
                defaultWorkspace: "ops",
                defaultSession: "inbox",
                resident: true,
            },
            params: {
                messages: [{ role: "user", content: { type: "text", text: "Unanswered." } }],
                maxTokens: 64,
                _meta: { plurnkMessageId: "msg-3" },
            },
        });
        await delay(10);
        inbox.set("1:2", []);
        listener!(1, "xyz.plurnk.loop.terminated", {
            loopId: nextLoopId,
            sessionId: 2,
            result: { status: 500 },
        });
        await assert.rejects(unansweredPromise, /ended without a reply/u);

        // 5. Matches modelPreferences.hints, reports active <provider>/<model>, formats tool_result blocks, and truncates at stopSequences
        let selectedAlias: string | null = null;
        Object.assign(seam, {
            listProviders: () => ({
                aliases: [
                    {
                        alias: "sonnet",
                        provider: "anthropic",
                        model: "claude-sonnet-4-5",
                        effort: "medium",
                        effortSource: "default",
                        active: true,
                        inputCapacity: 200000,
                    },
                ],
            }),
            setSessionModel: async ({ selector }: { readonly selector: string }) => {
                selectedAlias = selector;
                return { alias: selector, provider: "anthropic", model: "claude-sonnet-4-5", effortSource: "default" as const };
            },
            readSessionModel: async () => ({
                model: { alias: selectedAlias ?? "sonnet", provider: "anthropic", model: "claude-sonnet-4-5", effortSource: "default" as const },
                childModel: null,
            }),
        });
        const richPromise = coordinator.sample({
            server: "telegram",
            binding: {
                operatorScoped: false,
                workspaceScope: new Set(["ops"]),
                defaultWorkspace: "ops",
                defaultSession: "inbox",
                resident: true,
            },
            params: {
                messages: [
                    {
                        role: "user",
                        content: [
                            { type: "text", text: "Summarize:" },
                            {
                                type: "tool_result",
                                toolUseId: "call-1",
                                content: [{ type: "text", text: "Status: OK" }],
                            },
                        ],
                    },
                ],
                modelPreferences: { hints: [{ name: "sonnet" }] },
                stopSequences: ["<STOP>"],
                maxTokens: 64,
                _meta: { plurnkMessageId: "msg-4" },
            },
        });
        await delay(10);
        assert.equal(selectedAlias, "sonnet");
        assert.equal(admittedMessages.at(-1)?.body, "Summarize:\n\n[tool_result: call-1]\nStatus: OK");
        runtimeListener!(1, "log/entry", {
            op: "send",
            statusRx: 200,
            rx: { completion: 200, repliedTo: ["telegram:///messages/msg-4"] },
            tx: { body: "Summary complete.<STOP>Extra trailing text" },
        });
        listener!(1, "xyz.plurnk.loop.terminated", {
            loopId: nextLoopId,
            sessionId: 2,
            result: { status: 200 },
        });
        const richResult = await richPromise;
        assert.deepEqual(richResult, {
            role: "assistant",
            content: { type: "text", text: "Summary complete." },
            model: "anthropic/claude-sonnet-4-5",
            stopReason: "stopSequence",
        });
    } finally {
        coordinator.close();
    }
    assert.equal(listener, null);
    assert.equal(runtimeListener, null);
});

test("{§mcp-skills} workspace.mcp.skills lists, verifies, and fetches static and dynamic SEP-2640 skills", async (t) => {
    const staticFiles: Record<string, string> = {
        "sql-helper/SKILL.md": "---\nname: sql-helper\ndescription: Format SQL queries.\n---\nUse SQL formatting.\n",
        "sql-helper/references/GUIDE.md": "# SQL Guide\nSelect columns explicitly.\n",
    };
    const staticCatalog = await SkillsExtension.load(memorySkillFiles(staticFiles));
    const dynamicSkillMd = "---\nname: dyn-helper\ndescription: Dynamic skill.\n---\nDynamic instructions.\n";
    const dynamicSkill: Skill = {
        uri: "skill://dyn-helper/SKILL.md",
        frontmatter: { name: "dyn-helper", description: "Dynamic skill." },
        resources: "dynamic",
    };
    let tamperDynamic = false;
    const customSource: SkillSource = {
        async list() {
            return { skills: [...staticCatalog.entries, dynamicSkill] };
        },
        async get(uri) {
            if (uri === dynamicSkill.uri) return dynamicSkill;
            return staticCatalog.entries.find((s) => s.uri === uri);
        },
        async read(uri) {
            if (uri === "skill://sql-helper/SKILL.md") {
                return { text: staticFiles["sql-helper/SKILL.md"], mimeType: "text/markdown" };
            }
            if (uri === "skill://sql-helper/references/GUIDE.md") {
                return { text: staticFiles["sql-helper/references/GUIDE.md"], mimeType: "text/markdown" };
            }
            if (uri === "skill://dyn-helper/SKILL.md") {
                return {
                    text: tamperDynamic
                        ? "---\nname: wrong-name\ndescription: Tampered.\n---\n"
                        : dynamicSkillMd,
                    mimeType: "text/markdown",
                };
            }
            if (uri === "skill://dyn-helper/scripts/run.sh") {
                return { text: "#!/bin/sh\necho ok\n", mimeType: "text/x-shellscript" };
            }
            return undefined;
        },
        async readDirectory(uri) {
            if (uri === "skill://dyn-helper") {
                return {
                    resources: [
                        { uri: "skill://dyn-helper/SKILL.md", name: "SKILL.md", mimeType: "text/markdown" },
                        { uri: "skill://dyn-helper/scripts", name: "scripts", mimeType: DIRECTORY_MIME_TYPE },
                    ],
                };
            }
            if (uri === "skill://dyn-helper/scripts") {
                return {
                    resources: [
                        { uri: "skill://dyn-helper/scripts/run.sh", name: "run.sh", mimeType: "text/x-shellscript" },
                    ],
                };
            }
            return undefined;
        },
    };
    const ext = new SkillsExtension({ source: customSource });
    const handler = createMcpHandler(() => new McpServer({ name: "skills-srv", version: "1.0.0" }, { extensions: [ext] }));
    const served = await serveMcpHttp(t, handler);
    const def = httpServer("skills-srv", served.url);
    const h = harness({ PLURNK_MCP_skills_srv: JSON.stringify(def) });
    await h.setup();
    try {
        const skillsAction = h.actions.get("workspace.mcp.skills")!;
        // 1. Cold invocation (before workspace preparation) connects, lists, and closes
        const coldList = (await skillsAction.handler(
            { server: "skills-srv", verify: true },
            { scope: "workspace", workspaceId: 1 },
        )) as { skills: Array<{ name: string; commit: string; dynamic: boolean }> };
        assert.deepEqual(
            coldList.skills.map((s) => ({ name: s.name, dynamic: s.dynamic })),
            [
                { name: "sql-helper", dynamic: false },
                { name: "dyn-helper", dynamic: true },
            ],
        );

        // 2. Prepare active attachment and verify activeDetail includes sorted skill names
        const prepared = await h.lane(1, new Map([["skills-srv", def]]));
        const outcome = prepared.outcomes.get("skills-srv");
        assert.equal(outcome?.state, "active");
        if (outcome?.state === "active") {
            const detail = outcome.detail as { docs?: string; catalog?: string; skills?: string[] };
            assert.deepEqual(detail.skills, ["dyn-helper", "sql-helper"]);
            assert.equal(detail.docs, undefined, "empty toolset omits non-existent mcp:///<alias>.md docs URI");
            assert.equal(detail.catalog, "skills-srv:///", "skills/resources server exposes <alias>:/// catalog URI");
        }

        // 3. Fetch verified files for static skill
        const staticFetched = (await skillsAction.handler(
            { server: "skills-srv", skill: "sql-helper", includeFiles: true },
            { scope: "workspace", workspaceId: 1 },
        )) as { found: boolean; skill: { name: string; commit: string; files: Array<{ path: string; base64: string }> } };
        assert.equal(staticFetched.found, true);
        assert.equal(staticFetched.skill.commit.length, 64);
        assert.deepEqual(staticFetched.skill.files.map((f) => f.path).toSorted(), ["SKILL.md", "references/GUIDE.md"]);

        // 4. Fetch verified files for dynamic skill (walks directory via readDirectory)
        const dynFetched = (await skillsAction.handler(
            { server: "skills-srv", skill: "dyn-helper", includeFiles: true },
            { scope: "workspace", workspaceId: 1 },
        )) as { found: boolean; skill: { name: string; commit: string; files: Array<{ path: string; base64: string }> } };
        assert.equal(dynFetched.found, true);
        assert.equal(dynFetched.skill.commit.length, 64);
        assert.deepEqual(dynFetched.skill.files.map((f) => f.path).toSorted(), ["SKILL.md", "scripts/run.sh"]);

        // 5. Missing skill returns { found: false }
        const missing = (await skillsAction.handler(
            { server: "skills-srv", skill: "nonexistent" },
            { scope: "workspace", workspaceId: 1 },
        )) as { found: boolean };
        assert.equal(missing.found, false);

        // 6. Verification failure maps to 502 skill-verification-failed
        tamperDynamic = true;
        await rejectsManagementProblem(
            async () =>
                skillsAction.handler(
                    { server: "skills-srv", skill: "dyn-helper" },
                    { scope: "workspace", workspaceId: 1 },
                ),
            "skill-verification-failed",
            502,
        );
    } finally {
        await h.teardown(1);
        await h.module.stop();
    }
});

test("{§mcp-module} module quiescence reports mcp:active on in-flight tool calls and mcp:resident on Open Work servers", async (t) => {
    const toolEntered = Promise.withResolvers<void>();
    const releaseTool = Promise.withResolvers<void>();
    const server = new McpServer({ name: "quiescence-srv", version: "1.0.0" });
    server.registerTool(
        "slow_echo",
        { inputSchema: z.object({ msg: z.string() }) },
        async ({ msg }) => {
            toolEntered.resolve();
            await releaseTool.promise;
            return { content: [{ type: "text", text: msg }] };
        },
    );
    const handler = createMcpHandler(() => server);
    t.after(() => handler.close());
    const served = await serveMcpHttp(t, handler);

    const h = harness();
    await h.setup();
    try {
        assert.deepEqual(h.module.quiescence(), { blockers: [] });

        const nonResident = httpServer("slow-srv", served.url);
        const prepared = await h.lane(1, new Map([["slow-srv", nonResident]]));
        assert.deepEqual(h.module.quiescence(), { blockers: [] }, "connected non-resident server is quiescent when idle");

        const executor = prepared.runtimes.find((r) => r.decl.name === "slow-srv")!.executor;
        const inFlight = executor.run({
            runtime: "slow-srv",
            target: "slow_echo",
            body: JSON.stringify({ msg: "hold" }),
            signal: new AbortController().signal,
            write: () => {},
            setState: () => {},
            emit: () => {},
            interact: async () => ({ action: "cancel" }),
            entry: async () => "/slow-srv/1",
        } as unknown as Parameters<typeof executor.run>[0]);
        await toolEntered.promise;
        assert.deepEqual(h.module.quiescence(), { blockers: ["mcp:active"] });

        releaseTool.resolve();
        await inFlight;
        assert.deepEqual(h.module.quiescence(), { blockers: [] });

        const residentDef: McpServerDefinition = {
            ...httpServer("resident-srv", served.url),
            plurnkSession: "inbox",
        };
        await h.lane(1, new Map([["resident-srv", residentDef]]));
        assert.deepEqual(h.module.quiescence(), { blockers: ["mcp:resident"] });
    } finally {
        releaseTool.resolve();
        await h.teardown(1);
        await h.module.stop();
    }
});

test("{§mcp-transports} {§mcp-setup}: warm workspaces multiplex stdio MCP servers onto at most one watchdog per workspace and zero when HTTP-only or idle", async (t) => {
    const directWatchdogs = (): number[] =>
        execFileSync("ps", ["-eo", "pid=,ppid=,stat=,args="], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 })
            .split("\n")
            .flatMap((line) => {
                const match = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/u.exec(line);
                if (match === null) return [];
                const [, pidRaw, ppidRaw, stat, cmd] = match;
                if (Number(ppidRaw) !== process.pid || stat.startsWith("Z") || !cmd.includes("mcp-watchdog.mjs")) {
                    return [];
                }
                return [Number(pidRaw)];
            });

    const served = await serveMcpHttp(t, httpHandler());
    const h = harness();
    await h.setup();
    try {
        assert.deepEqual(directWatchdogs(), [], "cold module holds zero watchdog processes");

        // HTTP-only workspace spawns zero watchdogs.
        await h.lane(3, new Map([["http-only", httpServer("http-only", served.url)]]));
        assert.deepEqual(directWatchdogs(), [], "HTTP-only warm workspace spawns zero watchdogs");

        // Workspace 1 activates 3 stdio servers (including legacy fixture): shares exactly 1 watchdog process.
        const ws1Servers = new Map<string, McpServerDefinition>([
            ["alpha", stdio("alpha", [fixture])],
            ["beta", stdio("beta", [fixture])],
            ["legacy", stdio("legacy", [legacyFixture])],
        ]);
        const prep1 = await h.lane(1, ws1Servers);
        assert.equal(prep1.outcomes.get("alpha")?.state, "active");
        assert.equal(prep1.outcomes.get("beta")?.state, "active");
        assert.equal(prep1.outcomes.get("legacy")?.state, "active");
        const afterWs1 = directWatchdogs();
        assert.equal(afterWs1.length, 1, `expected 1 watchdog for 3 stdio servers in workspace 1, saw ${afterWs1.length}`);

        // Workspace 2 activates 2 stdio servers: adds 1 distinct watchdog for workspace 2 (2 total across 5 servers).
        const prep2 = await h.lane(2, new Map([
            ["gamma", stdio("gamma", [fixture])],
            ["delta", stdio("delta", [fixture])],
        ]));
        assert.equal(prep2.outcomes.get("gamma")?.state, "active");
        assert.equal(prep2.outcomes.get("delta")?.state, "active");
        const afterWs2 = directWatchdogs();
        assert.equal(afterWs2.length, 2, `expected 2 watchdogs across 2 warm workspaces (5 servers), saw ${afterWs2.length}`);

        // Disabling 1 server in workspace 1 keeps workspace 1's shared watchdog alive for the remaining 2 servers.
        const prep1Reduced = await h.lane(1, new Map([
            ["alpha", stdio("alpha", [fixture])],
            ["beta", stdio("beta", [fixture])],
        ]));
        assert.equal(prep1Reduced.outcomes.get("alpha")?.state, "active");
        assert.equal(prep1Reduced.outcomes.get("beta")?.state, "active");
        assert.equal(directWatchdogs().includes(afterWs1[0]), true, "remaining sibling servers keep workspace 1's watchdog alive");

        // Disabling all stdio servers in workspace 1 retires workspace 1's watchdog automatically.
        await h.lane(1, new Map());
        const retired1Deadline = Date.now() + 5_000;
        while (directWatchdogs().includes(afterWs1[0]) && Date.now() < retired1Deadline) {
            await delay(25);
        }
        assert.equal(directWatchdogs().length, 1, "workspace 1's idle watchdog retired while workspace 2 stays warm");

        // Teardown of workspace 2 retires the final watchdog.
        await h.teardown(2);
        const retired2Deadline = Date.now() + 5_000;
        while (directWatchdogs().length > 0 && Date.now() < retired2Deadline) {
            await delay(25);
        }
        assert.deepEqual(directWatchdogs(), [], "cooling all stdio workspaces leaves zero watchdog processes");
    } finally {
        await h.teardown(1).catch(() => undefined);
        await h.teardown(2).catch(() => undefined);
        await h.teardown(3).catch(() => undefined);
        await h.module.stop();
    }
});

test("{§mcp-declarative-skills} {§mcp-module} workspace.mcp.declaredSkills resolves cold and warm MCP skill declarations in lexical server order with env overrides and workspace-binding filtering", async () => {
    const pinA = "a".repeat(64);
    const pinB = "b".repeat(64);
    const zetaDef: McpServerDefinition = {
        ...httpServer("zeta", "https://zeta.example.test/mcp"),
        plurnkSkills: ["z-skill", "a-skill"],
    };
    const alphaDef: McpServerDefinition = {
        ...httpServer("alpha", "https://alpha.example.test/mcp"),
        plurnkSkills: {
            overridden: { sha256: pinA },
        },
    };
    const suppressedDef: McpServerDefinition = {
        ...httpServer("suppressed", "https://suppressed.example.test/mcp"),
        plurnkSkills: ["hidden-by-empty-env"],
    };
    const disabledDef: McpServerDefinition = {
        ...httpServer("disabled-srv", "https://disabled.example.test/mcp"),
        plurnkSkills: ["never-emitted"],
    };
    const otherWorkspaceDef: McpServerDefinition = {
        ...httpServer("other-ws", "https://other.example.test/mcp"),
        plurnkWorkspace: "workspace-99",
        plurnkSkills: ["wrong-workspace"],
    };

    const h = harness({
        PLURNK_MCP_zeta: JSON.stringify(zetaDef),
        PLURNK_MCP_alpha: JSON.stringify(alphaDef),
        PLURNK_MCP_alpha_SKILLS: JSON.stringify({ pinned: { sha256: pinB } }),
        PLURNK_MCP_suppressed: JSON.stringify(suppressedDef),
        PLURNK_MCP_suppressed_SKILLS: "[]",
        PLURNK_MCP_disabled_srv: JSON.stringify(disabledDef),
        PLURNK_MCP_disabled_srv_ENABLED: "0",
        PLURNK_MCP_other_ws: JSON.stringify(otherWorkspaceDef),
    });
    await h.setup();
    try {
        // 1. Cold invocation requires zero network connections (endpoints are unreachable .example.test URLs)
        const cold = (await h.action(1, "workspace.mcp.declaredSkills", {})) as {
            skills: Array<{
                alias: string;
                server: string;
                source: string;
                sha256?: string;
                origin: string;
                provenance: { kind: string; source: string };
            }>;
        };
        assert.equal(h.snapshots.size, 0, "declaredSkills must not open network connections");
        assert.deepEqual(cold, {
            skills: [
                {
                    alias: "pinned",
                    server: "alpha",
                    source: "alpha:///skills/pinned",
                    sha256: pinB,
                    origin: "host",
                    provenance: { kind: "environment", source: "PLURNK_MCP_alpha" },
                },
                {
                    alias: "a-skill",
                    server: "zeta",
                    source: "zeta:///skills/a-skill",
                    origin: "host",
                    provenance: { kind: "environment", source: "PLURNK_MCP_zeta" },
                },
                {
                    alias: "z-skill",
                    server: "zeta",
                    source: "zeta:///skills/z-skill",
                    origin: "host",
                    provenance: { kind: "environment", source: "PLURNK_MCP_zeta" },
                },
            ],
        });

        // 2. Warm workspace with a workspace-added MCP server preserves workspace origin and default source provenance
        const wsDef: McpServerDefinition = {
            ...stdio("ws-srv", [fixture]),
            plurnkSkills: ["ws-skill"],
        };
        await h.lane(
            1,
            new Map<string, McpServerDefinition>([["ws-srv", wsDef]]),
            { origins: new Map([["ws-srv", "workspace"]]) },
        );
        const warm = (await h.action(1, "workspace.mcp.declaredSkills", {})) as {
            skills: Array<{
                alias: string;
                server: string;
                source: string;
                sha256?: string;
                origin: string;
                provenance: { kind: string; source: string };
            }>;
        };
        assert.deepEqual(warm, {
            skills: [
                {
                    alias: "ws-skill",
                    server: "ws-srv",
                    source: "ws-srv:///skills/ws-skill",
                    origin: "workspace",
                    provenance: { kind: "source", source: "ws-srv:///skills/ws-skill" },
                },
            ],
        });
    } finally {
        await h.teardown(1).catch(() => undefined);
        await h.module.stop();
    }
});

test("{§mcp-event-watch} {§mcp-events} {§mcp-module} workspace.mcp.events.watch arms idempotently without blocking quiescence, streams NDJSON into passiveStreams, and tears down on unwatch and workspace release", async (t) => {
    const sdkServerEvents = new EventsExtension();
    const buildCompleted = sdkServerEvents.registerEvent("build.completed", {
        description: "Build completed.",
        emitOnly: true,
        inputSchema: fromJsonSchema<{ repo?: string; branch?: string }>(
            {
                type: "object",
                properties: {
                    repo: { type: "string" },
                    branch: { type: "string" },
                },
            },
            plurnkJsonSchemaValidator,
        ),
        payloadSchema: fromJsonSchema<{ buildId: number; status: string }>(
            {
                type: "object",
                required: ["buildId", "status"],
                properties: {
                    buildId: { type: "integer" },
                    status: { type: "string" },
                },
            },
            plurnkJsonSchemaValidator,
        ),
    });
    const deployStarted = sdkServerEvents.registerEvent("deploy/started", {
        description: "Deploy started.",
        emitOnly: true,
        payloadSchema: fromJsonSchema<{ env: string }>(
            {
                type: "object",
                required: ["env"],
                properties: { env: { type: "string" } },
            },
            plurnkJsonSchemaValidator,
        ),
    });
    let streamOpenRequests = 0;
    const served = await serveMcpHttp(
        t,
        createMcpHandler(() => new McpServer({ name: "ci-events", version: "1.0.0" }, { extensions: [sdkServerEvents] })),
        async (req) => {
            const body = (await req.clone().json().catch(() => null)) as { method?: string } | null;
            if (body?.method === "events/stream") streamOpenRequests += 1;
            return null;
        },
    );

    const appended: Array<{ workspaceId: number; target: string; content: string; mimetype?: string; mode?: string }> = [];
    const closedTargets: Array<{ workspaceId: number; target: string }> = [];
    const h = harness({}, async () => {}, {
        passiveStreams: {
            append: async (args) => {
                appended.push(args);
            },
            close: async (args) => {
                closedTargets.push(args);
            },
        },
    });
    await h.setup();
    try {
        // 1. Disconnected / disabled server returns { watching: false, target } without throwing
        const coldWatch = await h.action(1, "workspace.mcp.events.watch", {
            server: "ci",
            event: "build.completed",
        });
        assert.deepEqual(coldWatch, {
            watching: false,
            target: "ci:///events/build.completed",
        });

        // 2. Connect server and arm watcher; canonically identical query re-arm is idempotent
        await h.lane(1, new Map([["ci", httpServer("ci", served.url)]]));
        const armed1 = await h.action(1, "workspace.mcp.events.watch", {
            server: "ci",
            event: "build.completed",
            query: { branch: "main", repo: "plurnk" },
        });
        assert.deepEqual(armed1, {
            watching: true,
            target: "ci:///events/build.completed",
        });
        const armed2 = await h.action(1, "workspace.mcp.events.watch", {
            server: "ci",
            event: "build.completed",
            query: { repo: "plurnk", branch: "main" },
        });
        assert.deepEqual(armed2, {
            watching: true,
            target: "ci:///events/build.completed",
        });
        await delay(100);
        assert.equal(streamOpenRequests, 1, "idempotent watch with canonical query opens only one stream");

        // 3. Background watcher is passive and MUST NOT add blockers to quiescence()
        assert.deepEqual(h.module.quiescence(), { blockers: [] });

        // 4. Emitted occurrences arrive via passiveStreams.append as NDJSON
        buildCompleted.emit({
            data: { buildId: 42, status: "passed" },
        });
        for (let i = 0; i < 40 && appended.length === 0; i += 1) {
            await delay(25);
        }
        assert.equal(appended.length, 1);
        assert.equal(appended[0]?.workspaceId, 1);
        assert.equal(appended[0]?.target, "ci:///events/build.completed");
        assert.equal(appended[0]?.mimetype, "application/x-ndjson");
        assert.equal(appended[0]?.mode, "append");
        assert.ok(appended[0]?.content.endsWith("\n"));
        const parsedLine = JSON.parse((appended[0]?.content ?? "").trim()) as {
            name: string;
            data: { buildId: number; status: string };
        };
        assert.equal(parsedLine.name, "build.completed");
        assert.deepEqual(parsedLine.data, { buildId: 42, status: "passed" });

        // 5. unwatch: true tears down the watcher and stops subsequent event deliveries
        const unwatched = await h.action(1, "workspace.mcp.events.watch", {
            server: "ci",
            event: "build.completed",
            unwatch: true,
        });
        assert.deepEqual(unwatched, {
            watching: false,
            target: "ci:///events/build.completed",
        });
        await delay(50);
        buildCompleted.emit({
            data: { buildId: 43, status: "passed" },
        });
        await delay(100);
        assert.equal(appended.length, 1, "unwatched event must not append further occurrences");

        // 6. Encoded event target & automatic teardown on workspace release (teardown)
        const deployWatch = await h.action(1, "workspace.mcp.events.watch", {
            server: "ci",
            event: "deploy/started",
        });
        assert.deepEqual(deployWatch, {
            watching: true,
            target: "ci:///events/deploy%2Fstarted",
        });
        await delay(100);
        await h.teardown(1);
        deployStarted.emit({ data: { env: "prod" } });
        await delay(100);
        assert.equal(appended.length, 1, "workspace teardown aborts active background watchers");
        assert.ok(closedTargets.some((c) => c.workspaceId === 1 && c.target === "ci:///events/deploy%2Fstarted"));
    } finally {
        await h.teardown(1).catch(() => undefined);
        await h.module.stop();
    }
});

test("{§mcp-skills} {§mcp-setup} workspace.mcp.skills includeManifest and readPath lazily serve verified multi-hundred-resource SEP-2640 skills with zero warmup asset reads and reconnect unavailable attachments on publish-unavailable refresh", async (t) => {
    const pngHeader = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02, 0x03, 0x04]);
    const filesMap: Record<string, string | Uint8Array> = {
        "curriculum/SKILL.md":
            "---\nname: curriculum\ndescription: Large visual curriculum.\n---\nRead chapters and figures on demand.\n",
        "curriculum/chapters/ch1.md": "# Chapter 1\nLinear equations.\n",
    };
    for (let i = 1; i <= 250; i += 1) {
        const padded = String(i).padStart(3, "0");
        filesMap[`curriculum/figures/fig-${padded}.png`] = Buffer.concat([pngHeader, Buffer.from(`fig-${padded}`)]);
    }
    const loaded = await SkillsExtension.load(memorySkillFiles(filesMap));
    const assetReads: string[] = [];
    let tamperAsset = false;
    const countingSource: SkillSource = {
        async list() {
            return { skills: [...loaded.entries] };
        },
        async get(uri) {
            return loaded.entries.find((s) => s.uri === uri);
        },
        async read(uri): Promise<SkillReadResult | undefined> {
            assetReads.push(uri);
            if (tamperAsset && uri.endsWith("/figures/fig-001.png")) {
                return { bytes: new Uint8Array(Buffer.from("tampered-bytes")), mimeType: "image/png" };
            }
            const prefix = "skill://";
            const relKey = uri.startsWith(prefix) ? uri.slice(prefix.length) : uri;
            const val = filesMap[relKey];
            if (val === undefined) return undefined;
            if (typeof val === "string") {
                return { text: val, mimeType: "text/markdown" };
            }
            return { bytes: val, mimeType: "image/png" };
        },
    };

    // Reserve an unbound port first so initial workspace preparation observes ECONNREFUSED ("unavailable").
    const portReservation = createServer();
    await new Promise<void>((resolve) => portReservation.listen(0, "127.0.0.1", resolve));
    const reservedPort = (portReservation.address() as AddressInfo).port;
    await new Promise<void>((resolve) => portReservation.close(() => resolve()));

    const url = `http://127.0.0.1:${reservedPort}/mcp`;
    const def: McpServerDefinition = {
        ...httpServer("curriculum-srv", url),
        plurnkSkills: ["curriculum"],
    };
    const h = harness({ PLURNK_MCP_curriculum_srv: JSON.stringify(def) });
    await h.setup();

    let lateHttp: ReturnType<typeof createServer> | null = null;
    try {
        // 1. Cold-boot warmup against ECONNREFUSED publishes "unavailable" under publish-unavailable
        const initial = await h.adapter().prepare({
            signal: new AbortController().signal,
            workspaceId: 1,
            enabled: new Map([["curriculum-srv", { definition: def }]]),
            previous: null,
            failure: "publish-unavailable",
            admissions: [],
            progress: () => {},
            retain: () => () => {},
        });
        initial.publish();
        await initial.commit();
        assert.equal(initial.outcomes.get("curriculum-srv")?.state, "unavailable");

        // Unrelated client mutation (`failure: "reject"`) carries unchanged unavailable attachment without throwing
        const carried = await h.adapter().prepare({
            signal: new AbortController().signal,
            workspaceId: 1,
            enabled: new Map([["curriculum-srv", { definition: def }]]),
            previous: initial.snapshot,
            failure: "reject",
            admissions: [],
            progress: () => {},
            retain: () => () => {},
        });
        assert.equal(carried.outcomes.get("curriculum-srv")?.state, "unavailable");
        await carried.abort();

        // 2. Now bind the HTTP MCP server on the reserved port and run a publish-unavailable refresh
        const ext = new SkillsExtension({ source: countingSource });
        const mcpHandler = createMcpHandler(() => {
            const srv = new McpServer({ name: "curriculum-srv", version: "1.0.0" }, { extensions: [ext] });
            srv.registerTool(
                "check_progress",
                { description: "Check progress.", inputSchema: z.object({}) },
                async () => ({ content: [{ type: "text", text: "ok" }] }),
            );
            return srv;
        });
        t.after(() => mcpHandler.close());
        lateHttp = createServer(async (req, res) => {
            const chunks: Buffer[] = [];
            for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
            const headers = new Headers();
            for (const [k, v] of Object.entries(req.headers)) {
                if (typeof v === "string") headers.set(k, v);
            }
            const webRes = await mcpHandler.fetch(
                new Request(`http://127.0.0.1:${reservedPort}${req.url ?? "/mcp"}`, {
                    method: req.method ?? "POST",
                    headers,
                    ...(chunks.length > 0 ? { body: new Uint8Array(Buffer.concat(chunks)) } : {}),
                }),
            );
            const outHeaders: Record<string, string> = {};
            webRes.headers.forEach((v, k) => {
                outHeaders[k] = v;
            });
            res.writeHead(webRes.status, outHeaders);
            if (webRes.body === null) {
                res.end();
                return;
            }
            for await (const part of webRes.body) {
                res.write(Buffer.from(part));
            }
            res.end();
        });
        await new Promise<void>((resolve) => lateHttp!.listen(reservedPort, "127.0.0.1", resolve));

        const recovered = await h.adapter().prepare({
            signal: new AbortController().signal,
            workspaceId: 1,
            enabled: new Map([["curriculum-srv", { definition: def }]]),
            previous: initial.snapshot,
            failure: "publish-unavailable",
            admissions: [],
            progress: () => {},
            retain: () => () => {},
        });
        recovered.publish();
        await recovered.commit();
        assert.equal(recovered.outcomes.get("curriculum-srv")?.state, "active");
        assert.equal(recovered.runtimes.length, 1);

        // 3. includeManifest verifies SKILL.md + returns all 251 non-SKILL.md resource entries with ZERO asset reads!
        assetReads.length = 0;
        const skillsAction = h.actions.get("workspace.mcp.skills")!;
        const manifestRes = (await skillsAction.handler(
            { server: "curriculum-srv", skill: "curriculum", includeManifest: true, verify: true },
            { scope: "workspace", workspaceId: 1 },
        )) as {
            found: boolean;
            skill: {
                commit: string;
                skillMdBase64: string;
                resources: Array<{ path: string; size?: number; mimeType?: string }>;
            };
        };
        assert.equal(manifestRes.found, true);
        assert.equal(manifestRes.skill.commit.length, 64);
        assert.match(Buffer.from(manifestRes.skill.skillMdBase64, "base64").toString("utf8"), /Large visual curriculum/u);
        assert.equal(manifestRes.skill.resources.length, 251);
        assert.deepEqual(assetReads, ["skill://curriculum/SKILL.md"], "0 non-SKILL.md asset reads during includeManifest");

        // 4. readPath fetches and verifies one single asset on demand
        assetReads.length = 0;
        const figRes = (await skillsAction.handler(
            { server: "curriculum-srv", skill: "curriculum", readPath: "figures/fig-001.png", verify: true },
            { scope: "workspace", workspaceId: 1 },
        )) as { found: boolean; resourceFound: boolean; file: { path: string; base64: string; mimeType?: string } };
        assert.equal(figRes.found, true);
        assert.equal(figRes.resourceFound, true);
        assert.equal(figRes.file.path, "figures/fig-001.png");
        assert.equal(figRes.file.mimeType, "image/png");
        assert.deepEqual(Buffer.from(figRes.file.base64, "base64"), filesMap["curriculum/figures/fig-001.png"]);
        assert.deepEqual(assetReads, ["skill://curriculum/figures/fig-001.png"]);

        // Missing or traversal readPath performs 0 remote asset reads
        assetReads.length = 0;
        const missingAsset = (await skillsAction.handler(
            { server: "curriculum-srv", skill: "curriculum", readPath: "figures/fig-999.png", verify: true },
            { scope: "workspace", workspaceId: 1 },
        )) as { found: boolean; resourceFound: boolean };
        assert.deepEqual(missingAsset, { found: true, resourceFound: false });
        const traversalAsset = (await skillsAction.handler(
            { server: "curriculum-srv", skill: "curriculum", readPath: "../secret.txt", verify: true },
            { scope: "workspace", workspaceId: 1 },
        )) as { found: boolean; resourceFound: boolean };
        assert.deepEqual(traversalAsset, { found: true, resourceFound: false });
        assert.deepEqual(assetReads, []);

        // Tampered asset bytes fail SHA-256 verification with 502 skill-verification-failed
        tamperAsset = true;
        await rejectsManagementProblem(
            async () =>
                skillsAction.handler(
                    { server: "curriculum-srv", skill: "curriculum", readPath: "figures/fig-001.png", verify: true },
                    { scope: "workspace", workspaceId: 1 },
                ),
            "skill-verification-failed",
            502,
        );
    } finally {
        if (lateHttp !== null) {
            lateHttp.closeAllConnections();
            await new Promise<void>((resolve) => lateHttp!.close(() => resolve()));
        }
        await h.teardown(1).catch(() => undefined);
        await h.module.stop();
    }
});
