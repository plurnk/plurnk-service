import test, { describe, before as beforeAll, after as afterAll } from "node:test";
import assert from "node:assert/strict";
import Engine from "../../src/loop/Engine.ts";
import SchemeRegistry from "../../src/schemes/SchemeRegistry.ts";
import type Exec from "../../src/schemes/Exec.ts";
import ExecutorRegistry, { type RegistryEntry } from "../../src/schemes/ExecutorRegistry.ts";
import HostPaths from "../../src/config/HostPaths.ts";
import Daemon from "../../src/server/Daemon.ts";
import { serverProposals } from "./_approval.ts";
import { type ExecStatement, type RuntimeTag, type KillStatement } from "@plurnk/plurnk-contracts";
import { openMigrated, insertWorkspace, insertSession, insertLoop, insertTurn } from "./_db.ts";
import { testExecutors } from "./_execs.ts";
import { DEFAULT_MIMETYPES } from "./_scheme.ts";
import { type Executor, type ExecArgs, type ExecResult } from "@plurnk/plurnk-execs";
import { readStmt, urlPath, execStmt as dslExecStmt, completeStmt, dispositionStmt, noteStmt } from "./_dsl.ts";
import { OutputScheme } from "@plurnk/plurnk-schemes";
import { Mock } from "@plurnk/plurnk-providers";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { waitForDb, rpcCall, connect, withDaemon, runLoopToTerminal } from "./_rpc.ts";
import { makeMockResponse, mcpMockTurn, userText } from "./_mock.ts";
import { initializeDemoRepository } from "./_git.ts";
import { namedModelSession } from "./_sessions.ts";


describe("exec-concurrency", () => {
const statement = (body: string): ExecStatement => ({
    runtime: "controlled",
    aside: null,
    target: null,
    lineMarker: null,
    body,
    position: { line: 1, column: 1 },
});

const killStatement = (scheme: string, pathname: string): KillStatement => ({
    headers: null, remote: null,
    op: "kill",
    aside: null,
    target: {
        kind: "url",
        raw: `${scheme}://${pathname}`,
        scheme,
        username: null,
        password: null,
        hostname: null,
        port: null,
        pathname,
        query: null,
        fragment: null,
    },
    lineMarker: null,
    matcher: null, body: null,
    position: { line: 1, column: 1 },
});

class ControlledExecutor implements Executor {
    readonly runtime = "controlled";
    readonly glyph = "?";
    readonly starts: string[] = [];
    readonly #gates = new Map<string, ReturnType<typeof Promise.withResolvers<void>>>();
    #releaseFuture = false;

    // A runtime executor authors no manifest of its own: the face derives the read-only-output
    // default from its runtime declaration ({§network-address}), exactly like `sh`.
    get manifest() {
        return OutputScheme.manifestFromRuntime({ name: "controlled", glyph: "?", channels: { results: "text/plain" }, defaultChannel: "results" });
    }

    get defaultChannel(): string { return "results"; }
    get channels() { return { results: { mimetype: "text/plain" } }; }
    probe() { return Promise.resolve({ available: true }); }
    effect() { return "pure" as const; }

    async run(args: ExecArgs): Promise<ExecResult> {
        this.starts.push(args.body);
        const gate = Promise.withResolvers<void>();
        this.#gates.set(args.body, gate);
        if (this.#releaseFuture) gate.resolve();
        await gate.promise;
        args.setState("results", "closed");
        return { status: 200 };
    }

    release(body: string): void {
        this.#gates.get(body)?.resolve();
    }

    releaseAll(): void {
        this.#releaseFuture = true;
        for (const gate of this.#gates.values()) gate.resolve();
    }
}

const registry = (executor: ControlledExecutor): ExecutorRegistry => {
    const entry: RegistryEntry = {
        executor,
        namespaceOwner: { kind: "module", name: "controlled concurrency fixture" },
        glyph: executor.glyph,
        summary: "Blocks until the fixture releases it.",
        invocation: { body: { role: "fixture id", required: true }, signature: "<fixture id>" },
        details: "",
        available: true,
        detail: undefined,
    };
    return new ExecutorRegistry(new Map([[executor.runtime, entry]]));
};

const eventually = async (predicate: () => boolean, message: string): Promise<void> => {
    const deadline = Date.now() + 2_000;
    while (!predicate()) {
        if (Date.now() >= deadline) assert.fail(message);
        await new Promise<void>((resolve) => setTimeout(resolve, 5));
    }
};

test("{§exec-lifetime}: execution admission is FIFO and workspace-scoped", async () => {
    const previous = process.env.PLURNK_SERVICE_EXEC_CONCURRENCY;
    process.env.PLURNK_SERVICE_EXEC_CONCURRENCY = "2";
    const db = await openMigrated();
    const executor = new ControlledExecutor();
    const schemes = new SchemeRegistry();
    const exec = schemes.get("exec") as Exec;
    const engine = new Engine({ db, schemes });
    const executors = registry(executor);
    engine.setExecutors(executors);
    schemes.registerRuntimeSchemes(executors);
    try {
        const workspaceA = await insertWorkspace(db, `exec-cap-a-${crypto.randomUUID()}`);
        const sessionA1 = await insertSession(db, workspaceA);
        const sessionA2 = await insertSession(db, workspaceA);
        const loopA1 = await insertLoop(db, sessionA1, 1);
        const loopA2 = await insertLoop(db, sessionA2, 1);
        const turnA1 = await insertTurn(db, loopA1, 1, 102);
        const turnA2 = await insertTurn(db, loopA2, 1, 102);

        const workspaceB = await insertWorkspace(db, `exec-cap-b-${crypto.randomUUID()}`);
        const sessionB = await insertSession(db, workspaceB);
        const loopB = await insertLoop(db, sessionB, 1);
        const turnB = await insertTurn(db, loopB, 1, 102);

        const dispatch = (
            body: string,
            workspaceId: number,
            sessionId: number,
            loopId: number,
            turnId: number,
            sequence: number,
        ) => engine.dispatch({
            statement: statement(body),
            workspaceId,
            sessionId,
            loopId,
            turnId,
            sequence,
            origin: "model",
        });

        assert.deepEqual(
            await dispatch("a1", workspaceA, sessionA1, loopA1, turnA1, 1),
            { status: 200, outcome: "started" },
        );
        assert.deepEqual(
            await dispatch("a2", workspaceA, sessionA2, loopA2, turnA2, 1),
            { status: 200, outcome: "started" },
        );
        assert.deepEqual(
            await dispatch("a3", workspaceA, sessionA1, loopA1, turnA1, 2),
            { status: 202, outcome: "queued", executionsAhead: 2 },
        );
        assert.deepEqual(
            await dispatch("a4", workspaceA, sessionA2, loopA2, turnA2, 2),
            { status: 202, outcome: "queued", executionsAhead: 3 },
        );
        await eventually(
            () => executor.starts.includes("a1") && executor.starts.includes("a2"),
            "the initial slots never entered the executor",
        );
        assert.deepEqual(executor.starts, ["a1", "a2"], "siblings share the workspace limit");

        assert.deepEqual(
            await dispatch("b1", workspaceB, sessionB, loopB, turnB, 1),
            { status: 200, outcome: "started" },
            "another workspace has independent capacity",
        );
        await eventually(() => executor.starts.includes("b1"), "the other workspace never entered its available slot");

        executor.release("a1");
        await eventually(() => executor.starts.includes("a3"), "the oldest queued execution never started");
        assert.equal(executor.starts.includes("a4"), false, "one released slot starts exactly one queued execution");
        executor.release("a2");
        await eventually(() => executor.starts.includes("a4"), "the second queued execution never started");
        assert.deepEqual(
            executor.starts.filter((body) => body.startsWith("a")),
            ["a1", "a2", "a3", "a4"],
            "same-workspace admission is FIFO across sessions",
        );
    } finally {
        executor.releaseAll();
        await exec.idle();
        await db.close();
        if (previous === undefined) delete process.env.PLURNK_SERVICE_EXEC_CONCURRENCY;
        else process.env.PLURNK_SERVICE_EXEC_CONCURRENCY = previous;
    }
});

test("{§exec-lifetime}: KILL cancels queued work without invoking its executor", async () => {
    const previous = process.env.PLURNK_SERVICE_EXEC_CONCURRENCY;
    process.env.PLURNK_SERVICE_EXEC_CONCURRENCY = "1";
    const db = await openMigrated();
    const executor = new ControlledExecutor();
    const schemes = new SchemeRegistry();
    const exec = schemes.get("exec") as Exec;
    const engine = new Engine({ db, schemes });
    const executors = registry(executor);
    engine.setExecutors(executors);
    schemes.registerRuntimeSchemes(executors);
    try {
        const workspaceId = await insertWorkspace(db, `exec-cancel-${crypto.randomUUID()}`);
        const sessionId = await insertSession(db, workspaceId);
        const loopId = await insertLoop(db, sessionId, 1);
        const turnId = await insertTurn(db, loopId, 1, 102);
        const dispatch = (body: string, sequence: number, onDispatch?: (id: number) => void) => engine.dispatch({
            statement: statement(body), workspaceId, sessionId, loopId, turnId, sequence, origin: "model", onDispatch,
        });

        assert.deepEqual(await dispatch("running", 1), { status: 200, outcome: "started" });
        let queuedLogId = 0;
        assert.deepEqual(
            await dispatch("cancel-me", 2, (id) => { queuedLogId = id; }),
            { status: 202, outcome: "queued", executionsAhead: 1 },
        );
        await eventually(() => executor.starts.includes("running"), "the running execution never entered the executor");
        assert.deepEqual(executor.starts, ["running"]);
        const queuedLog = await db.test_get_log_entry_by_id.get<{ attrs: string }>({ id: queuedLogId });
        const pathname = (JSON.parse(queuedLog?.attrs ?? "{}") as { pathname?: string }).pathname;
        assert.ok(pathname);

        const killed = await engine.dispatch({
            statement: killStatement("exec", pathname),
            workspaceId, sessionId, loopId, turnId, sequence: 3, origin: "model",
        });
        assert.equal(killed.status, 200);
        executor.release("running");
        await exec.idle();
        assert.deepEqual(executor.starts, ["running"], "cancelled queued work never enters the executor");

        const terminal = await engine.dispatch({
            statement: killStatement("exec", pathname),
            workspaceId, sessionId, loopId, turnId, sequence: 4, origin: "model",
        });
        // {§stream-control} — whole-address KILL on a settled exec:/// stream is a 204 no-op reporting terminalStatus.
        assert.equal(terminal.status, 204);
        assert.equal((terminal as { terminalStatus?: number }).terminalStatus, 200, "{§stream-control}: queued work its holder killed concludes as asked");
    } finally {
        executor.releaseAll();
        await exec.idle();
        await db.close();
        if (previous === undefined) delete process.env.PLURNK_SERVICE_EXEC_CONCURRENCY;
        else process.env.PLURNK_SERVICE_EXEC_CONCURRENCY = previous;
    }
});
});

describe("exec-env-scoping", () => {
// SPEC {§exec} {§execution-output-identity} — an execution subprocess must NOT inherit plurnk's own
// secrets (provider keys, PLURNK_* config). The service scopes the env (ExecEnv.scoped:
// drop PLURNK_* + the provider key-vars) and hands it to the executor, which spawns with
// it (plurnk-execs 0.4.5+ ExecArgs.env). The canary is a PLURNK_*-shaped var, so the
// denylist drops it before the spawn.











const deferred = <T>(): { promise: Promise<T>; resolve: (v: T) => void } => {
    let resolve!: (v: T) => void;
    const promise = new Promise<T>((r) => { resolve = r; });
    return { promise, resolve };
};

test(
    "{§execution-output-identity} an execution subprocess does not inherit plurnk's own env (provider keys / PLURNK_*)",
    async () => {
        const CANARY = "PLURNK_ENV_LEAK_CANARY";
        const prev = process.env[CANARY];
        process.env[CANARY] = "do-not-leak-to-subprocess";
        const db = await openMigrated();
        try {
            const schemes = new SchemeRegistry();
            const exec = schemes.get("exec") as Exec;
            const engine = new Engine({ db, schemes });
            engine.setExecutors(await testExecutors());
            const workspaceId = await insertWorkspace(db, `exec-env-${crypto.randomUUID()}`);
            const sessionId = await insertSession(db, workspaceId);
            const loopId = await insertLoop(db, sessionId, 1, "exec env scoping");
            const turnId = await insertTurn(db, loopId, 1, 102);

            const idDeferred = deferred<number>();
            const dispatchPromise = engine.dispatch({
                statement: dslExecStmt(null, `echo "$${CANARY}"`),  // host runtime → propose
                workspaceId, sessionId, loopId, turnId, sequence: 1, origin: "model",
                onDispatch: (id) => idDeferred.resolve(id),
            });
            const logEntryId = await idDeferred.promise;
            engine.resolveProposal(logEntryId, { decision: "accept" });
            await dispatchPromise;
            await exec.idle();

            const log = await db.test_get_log_entry_by_id.get<{ attrs: string }>({ id: logEntryId });
            const { pathname } = JSON.parse(log?.attrs ?? "{}") as { pathname: string };
            const entry = await db.test_get_entry_by_pathname_scheme.get<{ id: number }>({ scheme: "exec", pathname });
            const stdout = await db.test_get_channel.get<{ content: string }>({ entry_id: entry!.id, name: "stdout" });
            assert.doesNotMatch(stdout?.content ?? "", /do-not-leak-to-subprocess/, "plurnk's own env must not reach the execution subprocess");
        } finally {
            await db.close();
            if (prev === undefined) delete process.env[CANARY]; else process.env[CANARY] = prev;
        }
    },
);

// {§execution-output-identity} the ceiling. The witness above uses a PLURNK_-prefixed canary, so it
// proves only the invariant and passes under any policy. This one proves the allowlist: an
// ordinary host name the policy does not admit never reaches the spawn, while one it does
// admit arrives intact — the distinction a denylist could not make.
test(
    "{§execution-output-identity} an execution subprocess inherits only the ambient names the policy admits",
    async () => {
        const ADMITTED = "PLURNK_TEST_ADMITTED_NAME";
        const WITHHELD = "AGENT_SOCKET_CANARY";
        const previous = {
            inherit: process.env.PLURNK_SERVICE_EXEC_ENV_INHERIT,
            admitted: process.env[ADMITTED],
            withheld: process.env[WITHHELD],
        };
        // The admitted name is deliberately NOT PLURNK_-prefixed in the spawn's view: the
        // policy names it, and the invariant would strip a PLURNK_ name regardless.
        const ADMITTED_IN_ENV = "PROJECT_TOOL_HOME";
        process.env[ADMITTED_IN_ENV] = "/opt/tool";
        process.env[WITHHELD] = "/run/user/1000/keyring/ssh";
        process.env.PLURNK_SERVICE_EXEC_ENV_INHERIT = `PATH,HOME,${ADMITTED_IN_ENV}`;
        const db = await openMigrated();
        try {
            const schemes = new SchemeRegistry();
            const exec = schemes.get("exec") as Exec;
            const engine = new Engine({ db, schemes });
            engine.setExecutors(await testExecutors());
            const workspaceId = await insertWorkspace(db, `exec-env-ceiling-${crypto.randomUUID()}`);
            const sessionId = await insertSession(db, workspaceId);
            const loopId = await insertLoop(db, sessionId, 1, "exec env ceiling");
            const turnId = await insertTurn(db, loopId, 1, 102);

            const idDeferred = deferred<number>();
            const dispatchPromise = engine.dispatch({
                statement: dslExecStmt(null, `echo "admitted=$${ADMITTED_IN_ENV} withheld=$${WITHHELD}"`),
                workspaceId, sessionId, loopId, turnId, sequence: 1, origin: "model",
                onDispatch: (id) => idDeferred.resolve(id),
            });
            const logEntryId = await idDeferred.promise;
            engine.resolveProposal(logEntryId, { decision: "accept" });
            await dispatchPromise;
            await exec.idle();

            const log = await db.test_get_log_entry_by_id.get<{ attrs: string }>({ id: logEntryId });
            const { pathname } = JSON.parse(log?.attrs ?? "{}") as { pathname: string };
            const entry = await db.test_get_entry_by_pathname_scheme.get<{ id: number }>({ scheme: "exec", pathname });
            const stdout = (await db.test_get_channel.get<{ content: string }>({ entry_id: entry!.id, name: "stdout" }))?.content ?? "";
            assert.match(stdout, /admitted=\/opt\/tool/, "a policy-admitted ambient name reaches the subprocess");
            assert.match(stdout, /withheld=$/mu, "an ambient name the policy does not admit is absent, not empty-stringed by the shell alone");
            assert.doesNotMatch(stdout, /keyring/, "the agent socket never reaches a model-written command");
        } finally {
            await db.close();
            delete process.env[ADMITTED_IN_ENV];
            if (previous.inherit === undefined) delete process.env.PLURNK_SERVICE_EXEC_ENV_INHERIT;
            else process.env.PLURNK_SERVICE_EXEC_ENV_INHERIT = previous.inherit;
            if (previous.withheld === undefined) delete process.env[WITHHELD]; else process.env[WITHHELD] = previous.withheld;
            if (previous.admitted === undefined) delete process.env[ADMITTED]; else process.env[ADMITTED] = previous.admitted;
        }
    },
);

// {§execution-output-identity} layer four — the Session's own state over the ambient ceiling, read at the spawn.
// The row is what the env verbs persist ({§functionality-coordinator}); here it is written directly so the
// spawn is witnessed alone: an enabled session entry sets its value, a disabled entry masks an ambient
// name for this Session only, a sibling with no row sees the ceiling untouched, and the invariant strips
// a reserved name even when the state names it.
test(
    "{§execution-output-identity} a Session's own environment reaches its next spawn; its sibling's ceiling is untouched",
    async () => {
        const previousInherit = process.env.PLURNK_SERVICE_EXEC_ENV_INHERIT;
        const previousCi = process.env.CI;
        process.env.PLURNK_SERVICE_EXEC_ENV_INHERIT = "PATH,HOME,CI";
        process.env.CI = "1";
        const db = await openMigrated();
        try {
            const schemes = new SchemeRegistry();
            const exec = schemes.get("exec") as Exec;
            const engine = new Engine({ db, schemes });
            engine.setExecutors(await testExecutors());
            const workspaceId = await insertWorkspace(db, `exec-env-session-${crypto.randomUUID()}`);
            const shaped = await insertSession(db, workspaceId);
            const plain = await insertSession(db, workspaceId);
            await db.session_module_state_put.run({
                session_id: shaped, namespace_owner: "@plurnk/plurnk-service",
                state: JSON.stringify({ version: 1, definitions: {
                    CARGO_TARGET_DIR: { origin: "session", enabled: true, definition: { value: "/tmp/shared" } },
                    CI: { origin: "host", enabled: false },
                    PLURNK_SERVICE_LEAK: { origin: "session", enabled: true, definition: { value: "never" } },
                } }),
            });
            const stdoutOf = async (sessionId: number): Promise<string> => {
                const loopId = await insertLoop(db, sessionId, 1, "exec env session state");
                const turnId = await insertTurn(db, loopId, 1, 102);
                const idDeferred = deferred<number>();
                const dispatchPromise = engine.dispatch({
                    statement: dslExecStmt(null, 'echo "target=[$CARGO_TARGET_DIR] ci=[$CI] leak=[$PLURNK_SERVICE_LEAK]"'),
                    workspaceId, sessionId, loopId, turnId, sequence: 1, origin: "model",
                    onDispatch: (id) => idDeferred.resolve(id),
                });
                const logEntryId = await idDeferred.promise;
                engine.resolveProposal(logEntryId, { decision: "accept" });
                await dispatchPromise;
                await exec.idle();
                const log = await db.test_get_log_entry_by_id.get<{ attrs: string }>({ id: logEntryId });
                const { pathname } = JSON.parse(log?.attrs ?? "{}") as { pathname: string };
                const entry = await db.test_get_entry_by_pathname_scheme.get<{ id: number }>({ scheme: "exec", pathname });
                return (await db.test_get_channel.get<{ content: string }>({ entry_id: entry!.id, name: "stdout" }))?.content ?? "";
            };
            assert.match(await stdoutOf(shaped), /target=\[\/tmp\/shared\] ci=\[\] leak=\[\]/,
                "the Session's value is set, its masked ambient name is withheld, and a reserved name never reaches the command");
            assert.match(await stdoutOf(plain), /target=\[\] ci=\[1\] leak=\[\]/, "a sibling with no state sees the ceiling untouched");
        } finally {
            await db.close();
            if (previousCi === undefined) delete process.env.CI; else process.env.CI = previousCi;
            if (previousInherit === undefined) delete process.env.PLURNK_SERVICE_EXEC_ENV_INHERIT;
            else process.env.PLURNK_SERVICE_EXEC_ENV_INHERIT = previousInherit;
        }
    },
);

// {§host-path-layout} {§execution-output-identity} — when a daemon runs with an isolated HostPaths, its
// subprocesses, env:///READ, and operatorEnvironment() all see the daemon's resolved HOME rather
// than leaking into the operator's ambient process.env.HOME (#1224).
test(
    "{§host-path-layout} {§execution-output-identity} a daemon with an isolated HostPaths projects its HOME into subprocesses, env:///HOME, and operatorEnvironment",
    async () => {
        const previousInherit = process.env.PLURNK_SERVICE_EXEC_ENV_INHERIT;
        process.env.PLURNK_SERVICE_EXEC_ENV_INHERIT = "PATH,HOME";
        const isolatedHome = `/tmp/plurnk-isolated-home-${crypto.randomUUID()}`;
        const hostPaths = new HostPaths({ home: isolatedHome, env: {} });
        const db = await openMigrated();
        const daemon = new Daemon({ db, hostPaths });
        await daemon.start();
        try {
            assert.equal(daemon.operatorEnvironment().HOME, isolatedHome, "module launch base carries the daemon's isolated HOME");
            const { workspaceId } = await daemon.createWorkspace({ name: `isolated-home-${crypto.randomUUID()}` });
            await daemon.activateWorkspace({ workspaceId });
            const { sessionId } = await daemon.createSession({ workspaceId });
            const sessionEnv = (await daemon.readSessionEnvironment(workspaceId, sessionId))();
            assert.equal(sessionEnv.HOME, isolatedHome, "session environment resolves HOME to the daemon's HostPaths.home");

            const loopId = await insertLoop(db, sessionId, 1, "isolated home");
            const turnId = await insertTurn(db, loopId, 1, 102);

            const envRead = await daemon.engine.dispatch({
                statement: readStmt(urlPath("env", "/HOME")),
                workspaceId, sessionId, loopId, turnId, sequence: 1, origin: "model",
            });
            assert.equal(envRead.status, 200);
            assert.equal(envRead.content, isolatedHome, "READ (env:///HOME) matches the daemon's isolated HOME");

            const idDeferred = deferred<number>();
            const dispatchPromise = daemon.engine.dispatch({
                statement: dslExecStmt(null, 'printf "%s" "$HOME"'),
                workspaceId, sessionId, loopId, turnId, sequence: 2, origin: "model",
                onDispatch: (id) => idDeferred.resolve(id),
            });
            const logEntryId = await idDeferred.promise;
            daemon.engine.resolveProposal(logEntryId, { decision: "accept" });
            await dispatchPromise;
            const exec = daemon.schemes.get("exec") as Exec;
            await exec.idle();

            const log = await db.test_get_log_entry_by_id.get<{ attrs: string }>({ id: logEntryId });
            const { pathname } = JSON.parse(log?.attrs ?? "{}") as { pathname: string };
            const entry = await db.test_get_entry_by_pathname_scheme.get<{ id: number }>({ scheme: "exec", pathname });
            const stdout = (await db.test_get_channel.get<{ content: string }>({ entry_id: entry!.id, name: "stdout" }))?.content ?? "";
            assert.equal(stdout, isolatedHome, "subprocess $HOME resolves to the daemon's isolated HostPaths.home");
        } finally {
            await daemon.stop();
            await db.close();
            if (previousInherit === undefined) delete process.env.PLURNK_SERVICE_EXEC_ENV_INHERIT;
            else process.env.PLURNK_SERVICE_EXEC_ENV_INHERIT = previousInherit;
        }
    },
);
});

describe("exec-hold", () => {
// {§exec-lifetime} — runtimes in
// PLURNK_SERVICE_EXEC_HOLD pause the cycle until their stream concludes, so the model never
// burns a turn waiting on a result the engine controls end-to-end. Bounded + fail-open.












// This file isolates the hold decision after ordinary optimistic settlement:
// disabling the latter keeps the selected-vs-unselected runtime distinction as
// the only variable under test.
let prevHoldWaitMs: string | undefined;
beforeAll(() => {
    prevHoldWaitMs = process.env.PLURNK_SERVICE_OPTIMISTIC_WAIT_MS;
    process.env.PLURNK_SERVICE_OPTIMISTIC_WAIT_MS = "0";
});
afterAll(() => {
    if (prevHoldWaitMs === undefined) delete process.env.PLURNK_SERVICE_OPTIMISTIC_WAIT_MS;
    else process.env.PLURNK_SERVICE_OPTIMISTIC_WAIT_MS = prevHoldWaitMs;
});

const execStmt = (runtime: string, body: string): ExecStatement => ({
    runtime: (runtime ?? "sh") as RuntimeTag, aside: null, target: null,
    lineMarker: null, body, position: { line: 1, column: 1 },
});

let wireN = 0;
const wire = async (finishAfterMs: number, effect: "read" | "host" | "pure" = "pure") => {
    // unique tag per wiring: testExecutors() is a shared cached registry — a duplicate
    // runtime registration throws and leaks the just-opened db, wedging the test file.
    const tag = `holdstub${++wireN}`;
    const db = await openMigrated();
    const schemes = new SchemeRegistry();
    const engine = new Engine({ db, schemes, mimetypes: DEFAULT_MIMETYPES });
    engine.setExecutors(await testExecutors());
    schemes.registerRuntimeSchemes(await testExecutors());
    engine.registerRuntime(tag, {
        executor: {
            runtime: tag, glyph: "?",
            get manifest() { return { name: tag, channels: { results: "application/json" }, defaultChannel: "results", category: "data", writableBy: [], volatile: true, modelVisible: true } as never; },
            get defaultChannel() { return "results"; },
            get channels() { return { results: { mimetype: "application/json" } }; },
            effect: () => effect,
            probe: async () => ({ available: true as const, detail: undefined }),
            run: async (args) => {
                await new Promise((r) => setTimeout(r, finishAfterMs));
                args.write("results", JSON.stringify([{ title: "HOLD-DONE" }]), "application/json");
                args.setState("results", "closed");
                return { status: 200, exitCode: 0 };
            },
        },
        namespaceOwner: { kind: "module", name: `${tag} fixture` },
        glyph: "?", summary: "Hold fixture.", invocation: { body: { role: "fixture input", required: true }, example: { body: "fixture" } }, details: "", available: true, detail: undefined,
    });
    const workspaceId = await insertWorkspace(db, `hold-${crypto.randomUUID()}`);
    const sessionId = await insertSession(db, workspaceId);
    const loopId = await insertLoop(db, sessionId, 1, "hold test");
    return { db, engine, schemes, workspaceId, sessionId, loopId, tag };
};

const streamsSection = (packetJson: string): string => {
    const p = JSON.parse(packetJson) as { sections?: Array<{ name: string; content: string }> };
    return p.sections?.find((s) => s.name === "work")?.content ?? "";
};

const driveLoop = async (finishAfterMs: number, midTurns: number, effect: "read" | "host" | "pure" = "pure", holdSuffix?: string) => {
    const { db, engine, schemes, workspaceId, sessionId, loopId, tag } = await wire(finishAfterMs, effect);
    // The effect-qualified selector uses the runtime's actual registered tag.
    if (holdSuffix !== undefined) process.env.PLURNK_SERVICE_EXEC_HOLD = `${tag}${holdSuffix}`;
    try {
        const responses = [
            { assistant: { content: "", reasoning: null, ops: [execStmt(tag, "go"), noteStmt("searching")] } },
            ...Array.from({ length: midTurns }, () => ({ assistant: { content: "", reasoning: null, ops: [dispositionStmt("wait", "waiting on the monitored stream")] } })),
            { assistant: { content: "", reasoning: null, ops: [completeStmt("done")] } },
        ];
        const provider = new Mock({ contextWindow: 100000, responses: responses });
        const t0 = Date.now();
        const result = await engine.runLoop({ provider, workspaceId, sessionId, loopId, messages: [{ role: "system", content: "SD" }, { role: "user", content: "go" }], maxTurns: 5 });
        const elapsed = Date.now() - t0;
        const turn2 = await db.test_get_turn.get<{ packet: string }>({ id: result.turnIds[2] });
        return { result, elapsed, streams: streamsSection(turn2?.packet ?? "{}"), tag };
    } finally {
        await (schemes.get("exec") as Exec).idle();
        await db.close();
    }
};

test("{§exec-lifetime} a HOLD runtime pauses the cycle — turn 2 assembles AFTER the stream concludes", async () => {
    const prevHold = process.env.PLURNK_SERVICE_EXEC_HOLD;
    process.env.PLURNK_SERVICE_EXEC_HOLD = "holdstub1";
    try {
        const { result, elapsed, streams } = await driveLoop(800, 0);
        assert.equal(result.result.status, 200);
        assert.ok(elapsed >= 800, `the cycle paused for the stream (elapsed ${elapsed}ms >= 800ms)`);
        assert.ok(!/holdstub1/.test(streams), "turn 2's packet lists no live holdstub stream after its completion");
    } finally {
        if (prevHold === undefined) delete process.env.PLURNK_SERVICE_EXEC_HOLD; else process.env.PLURNK_SERVICE_EXEC_HOLD = prevHold;
    }
});

test("{§exec-lifetime} a runtime OUTSIDE the hold set keeps the standard cycle — turn 2 sees the live stream", async () => {
    const prevHold = process.env.PLURNK_SERVICE_EXEC_HOLD;
    process.env.PLURNK_SERVICE_EXEC_HOLD = "some-other-runtime";
    try {
        // The standard cycle: T2 assembles immediately with the live stream
        // and parks on it (this direct Engine fixture has no daemon wake owner).
        const { result, streams } = await driveLoop(1200, 1);
        assert.equal(result.result.status, 202, "the unheld stream enters the ordinary monitored lifecycle");
        assert.ok(/holdstub2/.test(streams), "turn 2's packet LISTS the live stream — no hold applied outside the set");
    } finally {
        if (prevHold === undefined) delete process.env.PLURNK_SERVICE_EXEC_HOLD; else process.env.PLURNK_SERVICE_EXEC_HOLD = prevHold;
    }
});

test("{§exec-lifetime}: a `:read` delimiter holds a read-effect spawn", async () => {
    const prior = process.env.PLURNK_SERVICE_EXEC_HOLD;
    try {
        const { elapsed, streams } = await driveLoop(400, 0, "read", ":read");
        assert.ok(!/holdstub/.test(streams), "turn 2 observed completion — the read-effect spawn was held by its :read delimiter");
        assert.ok(elapsed >= 350, "the cycle actually paused for the stream (held, not raced)");
    } finally { if (prior === undefined) delete process.env.PLURNK_SERVICE_EXEC_HOLD; else process.env.PLURNK_SERVICE_EXEC_HOLD = prior; }
});

test("{§exec-lifetime}: a `:host` delimiter does not hold a read-effect spawn", async () => {
    const prior = process.env.PLURNK_SERVICE_EXEC_HOLD;
    try {
        const { result, streams } = await driveLoop(2000, 1, "read", ":host");
        assert.equal(result.result.status, 202, "the mismatched selector leaves the stream monitored");
        assert.ok(/holdstub/.test(streams), "turn 2 saw the LIVE stream — a read spawn is not held by a :host delimiter");
    } finally { if (prior === undefined) delete process.env.PLURNK_SERVICE_EXEC_HOLD; else process.env.PLURNK_SERVICE_EXEC_HOLD = prior; }
});
});

describe("exec-lifetime", () => {
// {§exec-lifetime} — the scope slot is text coordinates, which an execution has none of; a scope on an
// execution is refused before anything spawns. Real daemon, real `sh`, no proposal review (the run is consented).







const refusal = async (expression: string, name: string): Promise<{ status: number; problem: { type: string; detail: string; recovery?: string } }> => {
    const mock = new Mock({ contextWindow: 100_000, responses: [
        mcpMockTurn(`${expression}\n\nawait plurnk.wait({"text":"Observe the refusal."});`),
        mcpMockTurn("await plurnk.done({\"text\":\"Refused; done.\"});"),
    ] });
    let row: { status: number; problem: { type: string; detail: string; recovery?: string } } | undefined;
    await withDaemon(mock, async (db, daemon, addr) => {
        const client = await connect(addr);
        try {
            await rpcCall(client, 1, "workspace.create", { name });
            const [workspace] = await daemon.listWorkspaces();
            const sessionId = await namedModelSession(daemon, workspace.id, "main");
            const loop = await runLoopToTerminal(client, 2, { prompt: "Run it.", sessionId });
            const rows = await db.test_log_entries_by_loop.all<{ op: string; origin: string; active: number; status_rx: number; rx: string }>({ loop_id: loop.loopId });
            const refused = rows.find(({ op, origin }) => op === "sh" && origin === "model");
            assert.ok(refused, `the refused execution is a durable row: ${JSON.stringify(rows.map(({ op, status_rx }) => [op, status_rx]))}`);
            assert.equal(refused.active, 0, "stateless execution refusal initializes active = 0 and surfaces once in Notices");
            const activeRows = await db.engine_render_log.all<{ op: string; origin: string }>({ session_id: sessionId });
            assert.equal(activeRows.some(({ op, origin }) => op === "sh" && origin === "model"), false);
            row = { status: refused.status_rx, problem: JSON.parse(refused.rx).problem };
        } finally { client.close(); }
    });
    assert.ok(row);
    return row;
};

test("{§exec-lifetime} {§diagnostic-observation}: a scope on an execution is refused, saying only that", { timeout: 120_000 }, async () => {
    const { status, problem } = await refusal("await plurnk.sh({\"command\":\"sleep 0\",\"range\":\"30,5\"});", "exec-scope");
    assert.equal(status, 400);
    assert.match(problem.type, /scheme\/exec\/scope-unsupported$/u);
    assert.equal(problem.detail, "An execution takes no scope.");
    assert.equal(problem.recovery, undefined);
});

// {§exec-lifetime} {§notifications} A loop-bound run ends with its loop, whichever segment of the loop
// spawned it: reaped at the loop's terminal, its stream concluded before that terminal is announced.
for (const spawnedBy of ["the ending segment", "a segment before a park"] as const) {
    test(`{§exec-lifetime}: a loop-bound run spawned by ${spawnedBy} is reaped at its loop's terminal`, { timeout: 120_000 }, async (t) => {
        serverProposals(t, "accept");
        const window = process.env.PLURNK_SERVICE_OPTIMISTIC_WAIT_MS;
        process.env.PLURNK_SERVICE_OPTIMISTIC_WAIT_MS = "0";
        t.after(() => {
            if (window === undefined) delete process.env.PLURNK_SERVICE_OPTIMISTIC_WAIT_MS;
            else process.env.PLURNK_SERVICE_OPTIMISTIC_WAIT_MS = window;
        });
        const parks = spawnedBy === "a segment before a park";
        const mock = new Mock({ contextWindow: 100_000, responses: [
            mcpMockTurn(`await plurnk.sh({"command":"sleep 45"});

${parks ? "await plurnk.wait({\"seconds\":1,\"text\":\"Waiting on it.\"});" : "await plurnk.note({\"text\":\"Working on.\"});"}`),
            mcpMockTurn("await plurnk.note({\"text\":\"Working on.\"});"),
        ] });
        await withDaemon(mock, async (db, daemon) => {
            const { workspaceId } = await daemon.createWorkspace({ name: `exec-lifetime-${parks ? "parked" : "ending"}` });
            const sessionId = await namedModelSession(daemon, workspaceId, "main");
            const order: string[] = [];
            const off = daemon.subscribeToEvents((_workspaceId: number | null, method: string, params: unknown) => {
                const event = params as { scheme?: string; loopId?: number; result?: { status: number } };
                if (method === "xyz.plurnk.stream.concluded" && event.scheme === "exec") order.push(`concluded ${event.result?.status}`);
                if (method === "xyz.plurnk.loop.terminated") order.push(`terminated ${event.loopId} ${event.result?.status}`);
            });
            try {
                // The turn ceiling ends the loop in the segment after its spawn, or after the park, while the run still runs.
                const { loopId } = await daemon.runLoop({ workspaceId, sessionId, prompt: "Background it.", maxTurns: parks ? 2 : 1 });
                await waitForDb(async () => order, (events) => events.some((event) => event.startsWith("terminated")), { timeoutMs: 60_000 });
                assert.deepEqual(order, ["concluded 499", `terminated ${loopId} 429`], "the run is reaped before its loop's terminal is announced");
                const open = await db.test_count_active_subscriptions.get<{ n: number }>({});
                assert.equal(open?.n, 0, "no stream outlives its loop");
            } finally {
                off();
            }
        });
    });
}
});

describe("exec-sequential-batch", () => {
    test("{§op-methods-op-dispatch} {§exec-lifetime}: sequential optimistic stream settlement orders stream-to-stream and stream-to-file batches within one turn", { timeout: 120_000 }, async (t) => {
        serverProposals(t, "accept");
        const dir = await mkdtemp(join(tmpdir(), "plurnk-exec-seq-"));
        t.after(() => rm(dir, { recursive: true, force: true }));
        await writeFile(join(dir, "tracked.txt"), "alpha\nbeta\n", "utf8");
        initializeDemoRepository(dir, "seed tracked file");

        const mock = new Mock({
            contextWindow: 100_000,
            responses: [
                makeMockResponse(
                    [
                        "await plurnk.sh({\"command\":\"printf '{\\\"ok\\\":true}\\n' > recover.json\"});",
                        "await plurnk.sh({\"command\":\"cat recover.json\"});",
                        "await plurnk.sh({\"command\":\"printf 'fresh\\n' > untracked.txt\"});",
                        "await plurnk.read({\"path\":\"untracked.txt\"});",
                        "await plurnk.sh({\"command\":\"printf 'alpha\\ngamma\\n' > tracked.txt\"});",
                        "await plurnk.read({\"path\":\"tracked.txt\"});",
                        "await plurnk.edit({\"path\":\"tracked.txt\",\"pattern\":\"/gamma/\",\"text\":\"delta\"});",
                    ].join("\n"),
                ),
                makeMockResponse("await plurnk.done({\"text\":\"sequential batch verified\"});"),
            ],
        });

        await withDaemon(mock, async (db, daemon, addr) => {
            const client = await connect(addr);
            try {
                await rpcCall(client, 1, "workspace.create", { name: "exec-seq-batch", projectRoot: dir });
                const [workspace] = await daemon.listWorkspaces();
                const sessionId = await namedModelSession(daemon, workspace.id, "main");
                const terminal = await runLoopToTerminal(client, 2, { prompt: "Run sequential batch.", sessionId });
                assert.equal(terminal.finalStatus, 200);
                assert.equal(mock.received.length, 2);

                const turn2Packet = userText(mock.received[1]);
                assert.match(turn2Packet, /\{"ok":true\}/u, "second sh observes file written by first sh in the same turn");
                assert.match(turn2Packet, /fresh/u, "plurnk.read observes untracked file written by preceding sh in the same turn");
                assert.match(turn2Packet, /gamma/u, "plurnk.read observes refreshed snapshot of tracked git member modified by preceding sh");

                const rows = await db.engine_render_log.all<{ op: string; origin: string; status_rx: number }>({ session_id: sessionId });
                const modelOps = rows.filter(({ origin }) => origin === "model");
                for (const row of modelOps) {
                    assert.ok(row.status_rx < 400, `expected ${row.op} to succeed in-batch, got ${row.status_rx}`);
                }
                assert.equal(await readFile(join(dir, "tracked.txt"), "utf8"), "alpha\ndelta\n");
            } finally {
                client.close();
            }
        });
    });

    test("{§op-methods-op-dispatch} {§exec-lifetime}: an execution exceeding PLURNK_SERVICE_OPTIMISTIC_WAIT_MS stays live without re-taxing subsequent fast statements", { timeout: 120_000 }, async (t) => {
        serverProposals(t, "accept");
        const previous = process.env.PLURNK_SERVICE_OPTIMISTIC_WAIT_MS;
        process.env.PLURNK_SERVICE_OPTIMISTIC_WAIT_MS = "150";
        t.after(() => {
            if (previous === undefined) delete process.env.PLURNK_SERVICE_OPTIMISTIC_WAIT_MS;
            else process.env.PLURNK_SERVICE_OPTIMISTIC_WAIT_MS = previous;
        });

        const mock = new Mock({
            contextWindow: 100_000,
            responses: [
                makeMockResponse(
                    [
                        "await plurnk.sh({\"command\":\"sleep 0.55; echo slow-done\"});",
                        "await plurnk.sh({\"command\":\"echo fast-done\"});",
                        "await plurnk.wait({\"text\":\"await slow stream\"});",
                    ].join("\n"),
                ),
                makeMockResponse("await plurnk.done({\"text\":\"both settled\"});"),
            ],
        });

        await withDaemon(mock, async (db, daemon, addr) => {
            const client = await connect(addr);
            try {
                await rpcCall(client, 1, "workspace.create", { name: "exec-seq-slow-fast" });
                const [workspace] = await daemon.listWorkspaces();
                const sessionId = await namedModelSession(daemon, workspace.id, "main");
                const startedAt = performance.now();
                const terminal = await runLoopToTerminal(client, 2, { prompt: "Run slow then fast.", sessionId });
                const elapsedMs = performance.now() - startedAt;
                assert.equal(terminal.finalStatus, 200);
                assert.ok(elapsedMs < 2_500, `slow stream only holds once for its grace window (elapsed ${Math.round(elapsedMs)}ms)`);

                const rows = await db.engine_render_log.all<{ op: string; origin: string; status_rx: number }>({ session_id: sessionId });
                const shRows = rows.filter(({ op, origin }) => op === "sh" && origin === "model");
                assert.equal(shRows.length, 2);
                assert.ok(shRows.every(({ status_rx }) => status_rx === 200));
            } finally {
                client.close();
            }
        });
    });

    test("{§executor-subprocess} {§stream-control} {§reno}: detached setsid pipe holders settle 200 terminal:true on natural shell exit and on same-turn model kill(remote:true) + done (#1859)", { timeout: 60_000 }, async (t) => {
        serverProposals(t, "accept");
        const prevOptimistic = process.env.PLURNK_SERVICE_OPTIMISTIC_WAIT_MS;
        process.env.PLURNK_SERVICE_OPTIMISTIC_WAIT_MS = "800";
        const dir = await mkdtemp(join(tmpdir(), "plurnk-setsid-daemon-"));
        const naturalPidFile = join(dir, "natural.pid");
        const killedPidFile = join(dir, "killed.pid");
        const killedReadyFile = join(dir, "killed.ready");
        const isAlive = (pid: number): boolean => {
            try { process.kill(pid, 0); return true; } catch { return false; }
        };
        const reap = (pidFile: string): void => {
            if (!existsSync(pidFile)) return;
            const pid = Number.parseInt(readFileSync(pidFile, "utf8").trim(), 10);
            if (Number.isSafeInteger(pid) && pid > 1) {
                try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
            }
        };
        t.after(async () => {
            if (prevOptimistic === undefined) delete process.env.PLURNK_SERVICE_OPTIMISTIC_WAIT_MS;
            else process.env.PLURNK_SERVICE_OPTIMISTIC_WAIT_MS = prevOptimistic;
            reap(naturalPidFile);
            reap(killedPidFile);
            await rm(dir, { recursive: true, force: true });
        });

        let turnIndex = 0;
        let heldStreamUri = "";
        const mock = new Mock({
            contextWindow: 100_000,
            responses: [],
        });
        mock.generate = async (args) => {
            turnIndex += 1;
            const pkt = userText(args.messages);
            if (turnIndex === 1) {
                // Launch two commands:
                // (a) natural exit shell that spawns a detached `setsid` daemon holding stdout/stderr open;
                // (b) long-running shell that spawns a detached `setsid` daemon holding stdout/stderr open and sleeps.
                const turn1 = new Mock({
                    contextWindow: 100_000,
                    responses: [{
                        assistant: {
                            content: "",
                            reasoning: null,
                            finishReason: "tool_calls",
                            toolCalls: [
                                {
                                    index: 0,
                                    id: "c1",
                                    type: "function",
                                    name: "mcp",
                                    arguments: JSON.stringify({
                                        server: "plurnk",
                                        tool: "sh",
                                        aside: "start daemon and exit",
                                        arguments: {
                                            text: `printf 'daemon-started\\n'; setsid sh -c 'echo $$ > ${JSON.stringify(naturalPidFile)}; exec sleep 30' & exit 0`,
                                        },
                                    }),
                                },
                                {
                                    index: 1,
                                    id: "c2",
                                    type: "function",
                                    name: "mcp",
                                    arguments: JSON.stringify({
                                        server: "plurnk",
                                        tool: "sh",
                                        aside: "start daemon and keep shell open",
                                        arguments: {
                                            text: `setsid sh -c 'echo $$ > ${JSON.stringify(killedPidFile)}; exec sleep 30' & : > ${JSON.stringify(killedReadyFile)}; sleep 30`,
                                        },
                                    }),
                                },
                            ],
                        },
                    }],
                });
                return turn1.generate(args);
            }
            if (turnIndex === 2) {
                // Turn 2: natural-exit command must already have settled `terminal: true`, while second command is active in Open Work.
                assert.match(pkt, /daemon-started/u, "natural-exit shell with setsid pipe holder settled and surfaced output");
                const openWorkMatch = [...pkt.matchAll(/## Open Work\n([\s\S]*?)(?=\n\n## |$)/gu)].at(-1);
                const openWork = JSON.parse(openWorkMatch?.[1] ?? "{}") as { streams?: Array<{ path: string; status: string }> };
                assert.equal(openWork.streams?.length, 1, `expected only the sleeping command to remain active, got ${JSON.stringify(openWork)}`);
                heldStreamUri = openWork.streams[0].path;
                const deadline = Date.now() + 5_000;
                while ((!existsSync(naturalPidFile) || !existsSync(killedPidFile) || !existsSync(killedReadyFile)) && Date.now() < deadline) {
                    await new Promise((r) => setTimeout(r, 20));
                }
                // Kill the sleeping stream WITH `remote: true` (RENO strips it) AND emit `done` in the same turn!
                const turn2 = new Mock({
                    contextWindow: 100_000,
                    responses: [{
                        assistant: {
                            content: "",
                            reasoning: null,
                            finishReason: "tool_calls",
                            toolCalls: [
                                {
                                    index: 0,
                                    id: "k1",
                                    type: "function",
                                    name: "mcp",
                                    arguments: JSON.stringify({
                                        server: "plurnk",
                                        tool: "kill",
                                        aside: "stop held stream",
                                        arguments: { path: heldStreamUri, remote: true },
                                    }),
                                },
                                {
                                    index: 1,
                                    id: "d1",
                                    type: "function",
                                    name: "mcp",
                                    arguments: JSON.stringify({
                                        server: "plurnk",
                                        tool: "done",
                                        aside: "complete task",
                                        arguments: { text: "All services running." },
                                    }),
                                },
                            ],
                        },
                    }],
                });
                return turn2.generate(args);
            }
            // Turn 3: unread terminal stream receipt delivered with zero remaining Open Work; empty response concludes 200.
            const finalOpenWorkMatch = [...pkt.matchAll(/## Open Work\n([\s\S]*?)(?=\n\n## |$)/gu)].at(-1);
            const finalOpenWork = JSON.parse(finalOpenWorkMatch?.[1] ?? "{}") as { streams?: unknown[]; messages?: unknown[] };
            assert.deepEqual(finalOpenWork.streams, [], "killed stream left Open Work immediately");
            assert.deepEqual(finalOpenWork.messages, [], "done resolved Open Message");
            const turn3 = new Mock({
                contextWindow: 100_000,
                responses: [{
                    assistant: {
                        content: "",
                        reasoning: null,
                        finishReason: "stop",
                    },
                }],
            });
            return turn3.generate(args);
        };

        await withDaemon(mock, async (db, daemon, addr) => {
            const client = await connect(addr);
            try {
                await rpcCall(client, 1, "workspace.create", { name: "exec-setsid-settlement" });
                const [workspace] = await daemon.listWorkspaces();
                const sessionId = await namedModelSession(daemon, workspace.id, "main");
                const terminal = await runLoopToTerminal(client, 2, { prompt: "Start services and finish.", sessionId });
                assert.equal(terminal.finalStatus, 200, "same-turn kill(remote:true) + done settles stream subscription and concludes loop 200");
                assert.equal(turnIndex, 3, "resolved cleanly with zero 202 supervision trap");

                const naturalPid = Number.parseInt(readFileSync(naturalPidFile, "utf8").trim(), 10);
                const killedPid = Number.parseInt(readFileSync(killedPidFile, "utf8").trim(), 10);
                assert.equal(isAlive(naturalPid), true, "detached setsid daemon from natural-exit command survives");
                assert.equal(isAlive(killedPid), true, "detached setsid daemon from killed command survives");

                const openSubs = await db.find_open_subscriptions_for_session.all<{ id: number }>({ session_id: sessionId });
                assert.equal(openSubs.length, 0, "zero open stream subscriptions remain");
            } finally {
                client.close();
            }
        });
    });
});

