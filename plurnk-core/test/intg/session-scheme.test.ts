import test, { describe } from "node:test";
import assert from "node:assert/strict";
import SessionOwners from "../../src/session/SessionOwners.ts";
import Turn from "../../src/session/Turn.ts";
import Engine from "../../src/loop/Engine.ts";
import RuntimeSession from "../../src/session/RuntimeSession.ts";
import LoopLifecycle from "../../src/session/LoopLifecycle.ts";
import Results from "../../src/sql/results.ts";
import SchemeRegistry from "../../src/schemes/SchemeRegistry.ts";
import Session from "../../src/schemes/Session.ts";
import Workspace from "../../src/schemes/Workspace.ts";
import Fork from "../../src/session/fork.ts";
import SessionName from "../../src/session/SessionName.ts";
import LoopDocs from "../../src/server/loopDocs.ts";
import { Mock } from "@plurnk/plurnk-providers";
import { PlurnkParser, parsePath } from "@plurnk/plurnk-parser";
import { ownSession, TEST_OWNER, serverProposals } from "./_approval.ts";
import { type ParsedPath, type PlurnkStatement, type WorkStatement, type ForkStatement, type KillStatement, type ReadStatement, type FindStatement } from "@plurnk/plurnk-contracts";
import { type InjectSessionNotify } from "../../src/schemes/ChannelWrite.ts";
import { openMigrated, insertWorkspace, insertSession, insertLoop, insertTurn, insertOperationTurn } from "./_db.ts";
import { readThroughScheme, makeSchemeCtx } from "./_scheme.ts";
import { fixtureExecutors, makeMockResponse, mcpMockTurn } from "./_mock.ts";
import { resourcePaths } from "./_find.ts";
import { copyStmt, editStmt, sendStmt, dispositionStmt, readStmt, fullReplace, noteStmt } from "./_dsl.ts";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hermeticGitEnv } from "../../src/config/git-env.ts";
import { rpcCall, connect, withDaemon, runLoopToTerminal, subscribeNotifications, waitFor } from "./_rpc.ts";
import { logEntries, packetSection } from "./_packet.ts";
import { modelOperation } from "./_sessions.ts";

describe("session-scheme", () => {
// session:// scheme — spawn + fork (COPY), irc (SEND), terminate (KILL). Same-workspace sisters
// (SPEC {§machine-processes}, {§actor-boundary}). injectSession is the daemon's
// loop-start seam; here it's a recording stub (Daemon.inject's drain has its own
// tests), so these assert the session scheme's own work: the session-table effect + the
// exact inject call. The dispatch gates (#checkWritable session-control branch and
// #handleSessionControl routing) are exercised end-to-end.
























const PAGE = Number(process.env.PLURNK_SERVICE_PREVIEW_LINES); // {§packet} — the first page a markerless retrieval is

// {§session-scheme} — the authority is a literal Session name.
// Control operations carry no entry path; storage operations do.
const sessionPath = (name: string): ParsedPath => ({
    kind: "url", raw: `session://${name}`, scheme: "session",
    username: null, password: null, hostname: name, port: null,
    pathname: "", query: null, fragment: null,
});

const authoredSessionPath = (raw: string): ParsedPath => {
    const target = parsePath(raw);
    if (target?.kind !== "url" || target.scheme !== "session") throw new Error(`Expected a session URL: ${raw}`);
    return target;
};

// A named scratch entry; the authority is a coordinate, not an access policy.
const sessionEntry = (owner: string, path: string): ParsedPath => ({
    kind: "url", raw: owner === "" ? `workspace:///${path}` : `session://${owner}/${path}`,
    scheme: owner === "" ? "workspace" : "session",
    username: null, password: null, hostname: owner === "" ? null : owner, port: null,
    pathname: `/${path}`, query: null, fragment: null,
});

// Session control (grammar 0.74.55): WORK(session://<name>):task spawns a fresh session; FORK(session://<name>):task
// branches the current session into a named sister. The body is the seed task, not a destination path.
const spawnedSession = (name: string, prompt: string): WorkStatement => ({
    op: "work", aside: null, target: sessionPath(name),
    lineMarker: null, body: prompt, position: { line: 1, column: 1 },
});
const forkSession = (name: string, prompt: string): ForkStatement => ({
    op: "fork", aside: null, target: sessionPath(name),
    lineMarker: null, body: prompt, position: { line: 1, column: 1 },
});

// The Daemon.inject seam as a recording stub — its drain/enqueue behavior is
// covered by the Daemon/inject suites; here we assert exactly what the session
// scheme hands it.
const recordingInjectSession = () => {
    const calls: Array<Parameters<InjectSessionNotify>[0]> = [];
    const injectSession = async (args: typeof calls[number]) => {
        calls.push(args);
        return { action: "enqueued_new_loop" as const, loopId: -1, message: `message://recorded/${calls.length}` };
    };
    return { calls, injectSession };
};

const weigh = (text: string): number => Math.ceil(text.length / 4);

// FIND in one named namespace: session://<owner>/<glob>.
const findEntry = (owner: string, glob: string): FindStatement => ({
    headers: null,
    op: "find", aside: null,
    target: { kind: "url", raw: owner === "" ? `workspace:///${glob}` : `session://${owner}/${glob}`, scheme: owner === "" ? "workspace" : "session", username: null, password: null, hostname: owner === "" ? null : owner, port: null, pathname: `/${glob}`, query: null, fragment: null },
    lineMarker: null, matcher: null, body: null, position: { line: 1, column: 1 },
});

// READ from one named namespace: session://<owner>/<path>.
const readEntry = (owner: string, path: string): ReadStatement => ({
    headers: null,
    op: "read", aside: null,
    target: { kind: "url", raw: owner === "" ? `workspace:///${path}` : `session://${owner}/${path}`, scheme: owner === "" ? "workspace" : "session", username: null, password: null, hostname: owner === "" ? null : owner, port: null, pathname: `/${path}`, query: null, fragment: null },
    lineMarker: null, matcher: null, body: null, position: { line: 1, column: 1 },
});

// KILL in one named namespace: session://<owner>/<path> — deletes the scratch entry (path present).
const killEntry = (owner: string, path: string): KillStatement => ({
    headers: null,
    remote: null,
    op: "kill", aside: null,
    target: { kind: "url", raw: owner === "" ? `workspace:///${path}` : `session://${owner}/${path}`, scheme: owner === "" ? "workspace" : "session", username: null, password: null, hostname: owner === "" ? null : owner, port: null, pathname: `/${path}`, query: null, fragment: null },
    lineMarker: null, matcher: null, body: null, position: { line: 1, column: 1 },
});

test("{§session-scheme} {§machine-processes}: a fork copies named scratch without changing literal references", async () => {
    const db = await openMigrated();
    try {
        const workspaceId = await insertWorkspace(db, crypto.randomUUID());
        const parent = await insertSession(db, workspaceId, null, "alpha");
        const ctxP = makeSchemeCtx({ db, workspaceId, sessionId: parent });
        const scheme = new Session();
        const body = "parent note: session://alpha/original.md";
        assert.equal((await scheme.edit(editStmt(sessionEntry("alpha", "todo.md"), body), ctxP)).status, 201);
        const forkId = await Fork.fork(db, parent, "alpha-fork");
        const ctxF = makeSchemeCtx({ db, workspaceId, sessionId: forkId });
        assert.deepEqual(resourcePaths(await scheme.find(findEntry("alpha-fork", "**"), ctxF)), ["session://alpha-fork/todo.md"]);
        assert.equal((await readThroughScheme("session", null, readEntry("alpha-fork", "todo.md"), ctxF)).content, body);
        assert.equal((await scheme.edit(editStmt(sessionEntry("alpha-fork", "todo.md"), "fork note", fullReplace), ctxP)).status, 200);
        for (const ctx of [ctxP, ctxF]) {
            assert.equal((await readThroughScheme("session", null, readEntry("alpha", "todo.md"), ctx)).content, body);
            assert.equal((await readThroughScheme("session", null, readEntry("alpha-fork", "todo.md"), ctx)).content, "fork note");
        }
    } finally { await db.close(); }
});

test("{§session-scheme}: FIND addresses literal namespaces identically from unrelated Sessions", async () => {
    const db = await openMigrated();
    try {
        const workspaceId = await insertWorkspace(db, crypto.randomUUID());
        const alpha = await insertSession(db, workspaceId, null, "alpha");
        const beta = await insertSession(db, workspaceId, null, "beta");
        const contexts = [alpha, beta].map((sessionId) => makeSchemeCtx({ db, workspaceId, sessionId }));
        const scheme = new Session();
        assert.equal((await scheme.edit(editStmt(sessionEntry("alpha", "todo.md"), "alpha note"), contexts[1])).status, 201);
        assert.equal((await scheme.edit(editStmt(sessionEntry("beta", "plan.md"), "beta note"), contexts[0])).status, 201);
        for (const ctx of contexts) {
            assert.deepEqual(resourcePaths(await scheme.find(findEntry("alpha", "**"), ctx)), ["session://alpha/todo.md"]);
            assert.deepEqual(resourcePaths(await scheme.find(findEntry("beta", "**"), ctx)), ["session://beta/plan.md"]);
        }
    } finally { await db.close(); }
});

test("{§machine-processes} WORK(session://name):task spawns a same-workspace sister, seeded via injectSession", async () => {
    const db = await openMigrated();
    try {
        const { calls, injectSession } = recordingInjectSession();
        const engine = new Engine({ db, schemes: new SchemeRegistry(), injectSession, weigh });
        const workspaceId = await insertWorkspace(db, `session-spawn-${crypto.randomUUID()}`);
        const sessionId = await insertSession(db, workspaceId, null, "parent", "model");
        const loopId = await insertLoop(db, sessionId, 1, "go");
        const turnId = await insertTurn(db, loopId, 1, 102);

        const result = await engine.dispatch({
            statement: spawnedSession("session", "investigate the bug"),
            workspaceId, sessionId, loopId, turnId, sequence: 1, origin: "model",
        });
        assert.equal(result.status, 200, "spawn returns 200");

        const session = await db.session_resolve_by_name.get<{ id: number }>({ workspace_id: workspaceId, name: "session" });
        if (session === undefined) throw new Error("spawn must create a session named 'session' in the workspace");
        const meta = await db.session_get.get<{ workspace_id: number; origin: string }>({ id: session.id });
        assert.equal(meta?.origin, "model", "spawned session's actor class follows its parent");
        assert.equal(meta?.workspace_id, workspaceId, "spawned session shares the workspace (sisters)");

        assert.equal(calls.length, 1, "exactly one injectSession call");
        const spawnRest = calls[0];
        assert.deepEqual(spawnRest, { workspaceId, sessionId: session.id, sourceLoopId: loopId, prompt: "investigate the bug", created: true, spawn: true, opener: { turnId, sequence: 1 } }, "the new session is started with its delegator's causal identity, the operation that sent it");
    } finally { await db.close(); }
});

test("{§session-scheme}: concurrent WORK and FORK cannot claim the same literal address", async () => {
    await using db = await openMigrated();
    const { calls, injectSession } = recordingInjectSession();
    const engine = new Engine({ db, schemes: new SchemeRegistry(), injectSession, weigh });
    const workspaceId = await insertWorkspace(db, "named-claim-race");
    const sessionId = await insertSession(db, workspaceId, null, "parent");
    const loopId = await insertLoop(db, sessionId, 1);
    const turnId = await insertTurn(db, loopId, 1);
    const [work, fork] = await Promise.all([spawnedSession("child", "fresh"), forkSession("child", "branch")].map((statement, index) =>
        engine.dispatch({ statement, workspaceId, sessionId, loopId, turnId, sequence: index + 1, origin: "model" })));
    // One claim wins the name. A FORK that lost is 409; a WORK that lost finds the name held and delivers its
    // body to that session as a message. Either way one session holds the name and every delivery reached it.
    const child = await db.session_resolve_by_name.get<{ id: number }>({ workspace_id: workspaceId, name: "child" });
    assert.ok(child, "exactly one session holds the name");
    assert.equal(work.status, 200, "WORK either created the child or messaged it");
    if (fork.status === 409) {
        assert.match(fork.problem!.type, /session-name-conflict$/);
        assert.equal(fork.problem!.session, "child");
        assert.match(String(fork.problem!.recovery), /plurnk\.work\([^)]*session:\/\/child/u, "the receipt names the working forms");
        assert.equal(calls.length, 1, "the one claim started the child");
        assert.equal(calls[0].spawn, true);
    } else {
        assert.equal(fork.status, 200);
        assert.equal(calls.length, 2, "the branch started the child and the WORK messaged it");
        assert.ok(calls.some((call) => call.spawn !== true && call.prompt === "fresh"), "the WORK's body reached the held name as a message");
    }
    assert.ok(calls.every((call) => call.sessionId === child.id), "every delivery reached the one session");
});

for (const origin of ["model", "client", "_plurnk"] as const) {
    test(`{§machine-processes}: a ${origin} turn delegates within its actor's lineage`, async () => {
        await using db = await openMigrated();
        const { calls, injectSession } = recordingInjectSession();
        const engine = new Engine({ db, schemes: new SchemeRegistry(), injectSession, weigh });
        const workspaceId = await insertWorkspace(db, `delegating-${origin}`);
        const sessionId = await insertSession(db, workspaceId, null, "parent", "model");
        const loopId = await insertLoop(db, sessionId, 1);
        const turnId = origin === "model" ? await insertTurn(db, loopId, 1) : await insertOperationTurn(db, loopId, 1, origin);
        for (const [index, statement] of [spawnedSession("fresh", "go"), forkSession("branch", "go")].entries()) {
            const result = await engine.dispatch({ statement, workspaceId, sessionId, loopId, turnId, sequence: index + 1, origin });
            assert.equal(result.status, 200, JSON.stringify(result));
            const child = await db.session_get.get<{ origin: string }>({ id: calls[index].sessionId });
            assert.equal(child?.origin, "model", "operation producer is not the child actor class");
            const lineage = await db.test_session_lineage.get<{ parent_session_id: number }>({ id: calls[index].sessionId });
            assert.equal(lineage?.parent_session_id, sessionId);
        }
    });
}

for (const op of ["work", "fork"] as const) {
    test(`{§execution-output-identity}: addressless ${op} allocates and reports a distinct short child address`, async (t) => {
        const db = await openMigrated();
        try {
            const { calls, injectSession } = recordingInjectSession();
            const engine = new Engine({ db, schemes: new SchemeRegistry(), injectSession, weigh });
            const workspaceId = await insertWorkspace(db, `anonymous-${op}-${crypto.randomUUID()}`);
            const parentId = await insertSession(db, workspaceId, null, "parent");
            const occupiedId = await insertSession(db, workspaceId, null, "ab3d5678");
            const loopId = await insertLoop(db, parentId, 1, "delegate");
            const turnId = await insertTurn(db, loopId, 1, 102);
            const source = `await plurnk.${op.toLowerCase()}(${JSON.stringify({ text: "Inspect the project." })});`;
            const parsed = PlurnkParser.parseStatements(source, { executors: fixtureExecutors(source) });
            assert.deepEqual(parsed.items.filter(({ kind }) => kind === "error"), []);
            assert.equal(parsed.items.length, 1);
            const item = parsed.items[0];
            assert.ok(item?.kind === "statement");
            const statement = item.statement;
            assert.equal(statement.op, op);
            assert.equal(statement.target, null, "authored program contains no invented address");
            const names = ["e6a78901", "ab3d5678", "c4e56789", "d5f67890"];
            t.mock.method(SessionName, "short", () => {
                const name = names.shift();
                assert.ok(name !== undefined, "allocator must settle after the collision retry");
                return name;
            });
            const first = await engine.dispatch({
                statement, workspaceId, sessionId: parentId, loopId, turnId, sequence: 1, origin: "model",
            });
            assert.equal(first.status, 200, "an omitted address allocates a session rather than refusing the operation");
            assert.deepEqual(first.attrs, { session: "session://e6a78901", message: "message://recorded/1" }, "the receipt names the session and the message it sent");

            const results = await Promise.all([2, 3].map((sequence) => engine.dispatch({
                statement, workspaceId, sessionId: parentId, loopId, turnId, sequence, origin: "model",
            })));
            assert.deepEqual(results.map(({ status }) => status), [200, 200]);
            assert.deepEqual(results.map(({ body }) => String(body)).toSorted(), ["c4e56789", "d5f67890"]);
            for (const result of results) {
                const { session, message, ...rest } = result.attrs as { session?: unknown; message?: unknown };
                assert.deepEqual([session, rest], [`session://${String(result.body)}`, {}], "the receipt names the session it created");
                assert.match(String(message), /^message:\/\//u, "and the message it sent");
            }
            assert.equal(calls.length, 3);
            for (const call of calls) {
                const child = await db.session_get.get<{ name: string }>({ id: call.sessionId });
                assert.ok(child !== undefined);
                assert.match(child.name, /^[a-f0-9]{8}$/);
                const lineage = await db.test_session_lineage.get<{ parent_session_id: number }>({ id: call.sessionId });
                assert.equal(lineage?.parent_session_id, parentId);
                assert.equal(call.workspaceId, workspaceId);
                assert.equal(call.prompt, "Inspect the project.");
                assert.deepEqual(await SessionOwners.read(db, call.sessionId), await SessionOwners.read(db, parentId));
                const inherited = await db.test_fork_loops.all({ session_id: call.sessionId });
                assert.equal(inherited.length, op === "fork" ? 1 : 0, "FORK copies history; WORK starts fresh");
                const addressed = await db.session_resolve_by_name.get<{ id: number }>({ workspace_id: workspaceId, name: child.name });
                assert.equal(addressed?.id, call.sessionId, "the reported name addresses the child that actually received the prompt");
            }
            assert.equal((await db.session_resolve_by_name.get<{ id: number }>({ workspace_id: workspaceId, name: "ab3d5678" }))?.id, occupiedId);
            assert.equal(statement.target, null, "allocation must not rewrite submitted operation evidence");
        } finally { await db.close(); }
    });
}

// {§session-scheme} Parser tolerance does not grant semantics to
// components outside the exact authority-only session control address.
test("{§machine-processes} session control rejects every non-authority URI component before spawning (#160)", async () => {
    const db = await openMigrated();
    try {
        const { calls, injectSession } = recordingInjectSession();
        const engine = new Engine({ db, schemes: new SchemeRegistry(), injectSession, weigh });
        const workspaceId = await insertWorkspace(db, `session-control-shape-${crypto.randomUUID()}`);
        const sessionId = await insertSession(db, workspaceId);
        const loopId = await insertLoop(db, sessionId, 1, "go");
        const turnId = await insertTurn(db, loopId, 1, 102);
        const malformed = [
            "session:///",
            "session://user@userinfo",
            "session://user:secret@password",
            "session://port:42",
            "session://slash/",
            "session://path/ignored",
            "session://empty-query?",
            "session://query?mode=x",
            "session://empty-fragment#",
            "session://fragment#body",
        ];

        for (const [index, raw] of malformed.entries()) {
            const result = await engine.dispatch({
                statement: { ...spawnedSession("unused", "investigate"), target: authoredSessionPath(raw) },
                workspaceId,
                sessionId,
                loopId,
                turnId,
                sequence: index + 1,
                origin: "model",
            });
            assert.equal(result.status, 400, raw);
            assert.equal(result.problem?.type, "https://problems.plurnk.xyz/scheme/session/control-address-invalid", raw);
            assert.equal(result.problem?.operation, "work", raw);
            assert.equal(result.problem?.retryable, false, raw);
        }
        assert.equal(calls.length, 0, "invalid address components never reach child startup");
        for (const raw of malformed) {
            const target = authoredSessionPath(raw);
            if (target.kind !== "url" || target.hostname === null) continue;
            assert.equal(
                await db.session_resolve_by_name.get({ workspace_id: workspaceId, name: target.hostname }),
                undefined,
                `${raw} never mints a session`,
            );
        }
    } finally { await db.close(); }
});

test("{§machine-processes} the exact session control address is enforced before every operation path (#160)", async () => {
    const db = await openMigrated();
    try {
        const { calls, injectSession } = recordingInjectSession();
        const killed: number[] = [];
        const engine = new Engine({
            db,
            schemes: new SchemeRegistry(),
            injectSession,
            cancelSession: async (sessionId: number): Promise<void> => { killed.push(sessionId); },
            weigh,
        });
        const workspaceId = await insertWorkspace(db, `session-control-ops-${crypto.randomUUID()}`);
        const sessionId = await insertSession(db, workspaceId);
        const loopId = await insertLoop(db, sessionId, 1, "go");
        const turnId = await insertTurn(db, loopId, 1, 102);
        const sisterId = await insertSession(db, workspaceId, null, "session");
        await insertLoop(db, sisterId, 1, "working");
        const target = authoredSessionPath("session://session?ignored=true");
        const statements: PlurnkStatement[] = [
            { ...spawnedSession("session", "spawn"), target },
            { ...forkSession("session", "fork"), target },
            sendStmt(target, "message"),
            readStmt(target),
            { headers: null, remote: null, op: "kill", aside: null, target, lineMarker: null, matcher: null, body: null, position: { line: 1, column: 1 } },
        ];

        const results = [];
        for (const [index, statement] of statements.entries()) {
            results.push(await engine.dispatch({
                statement,
                workspaceId,
                sessionId,
                loopId,
                turnId,
                sequence: index + 1,
                origin: "model",
            }));
        }
        assert.deepEqual(results.map(({ status }) => status), [400, 400, 400, 400, 400]);
        assert.deepEqual(
            results.map(({ problem }) => problem?.type),
            Array.from({ length: 5 }, () => "https://problems.plurnk.xyz/scheme/session/control-address-invalid"),
        );
        assert.deepEqual(results.map(({ problem }) => problem?.operation), ["work", "fork", "send", "read", "kill"]);
        assert.equal(calls.length, 0, "invalid controls never inject a session message or task");
        assert.equal(killed.length, 0, "invalid controls never cancel a session");
    } finally { await db.close(); }
});

test("{§session-scheme}: all Session names are literal; tilde is not an alias", async () => {
    const db = await openMigrated();
    try {
        const { calls, injectSession } = recordingInjectSession();
        const killed: number[] = [];
        const engine = new Engine({ db, schemes: new SchemeRegistry(), injectSession, cancelSession: async (id) => { killed.push(id); }, weigh });
        const workspaceId = await insertWorkspace(db, crypto.randomUUID());
        const sessionId = await insertSession(db, workspaceId, null, "actor");
        const loopId = await insertLoop(db, sessionId, 1, "go");
        const turnId = await insertTurn(db, loopId, 1, 102);
        const clientTurnId = await insertOperationTurn(db, loopId, 2, "client");
        let sequence = 0;
        const dispatch = (statement: PlurnkStatement, origin: "model" | "client" = "model") =>
            engine.dispatch({ statement, workspaceId, sessionId, loopId, turnId: origin === "client" ? clientTurnId : turnId, sequence: ++sequence, origin });
        assert.equal((await dispatch(spawnedSession("self", "be the literally named session"))).status, 200);
        const named = await db.session_resolve_by_name.get<{ id: number }>({ workspace_id: workspaceId, name: "self" });
        assert.ok(named);
        assert.equal((await dispatch(sendStmt(sessionPath("actor"), "message the caller"), "client")).status, 200);
        assert.equal((await dispatch(sendStmt(sessionPath("self"), "message the named session"))).status, 200);
        assert.deepEqual(calls.slice(1).map(({ sessionId: id }) => id), [sessionId, named.id]);
        assert.equal((await dispatch(sendStmt(sessionPath("~"), "no alias"))).status, 404);
        assert.equal((await dispatch(editStmt(sessionEntry("~", "notes.md"), "literal namespace"))).status, 201);
        assert.equal((await dispatch(readStmt(sessionEntry("actor", "notes.md")))).status, 404,
            "a literal tilde never aliases the caller's named scratch");
        for (const name of ["actor", "self"]) {
            assert.equal((await dispatch(editStmt(sessionEntry(name, "notes.md"), "scratch"))).status, 201);
            const kill: KillStatement = { headers: null, remote: null, op: "kill", aside: null, target: sessionPath(name), lineMarker: null, matcher: null, body: null, position: { line: 1, column: 1 } };
            assert.equal((await dispatch(kill)).status, 200);
        }
        assert.deepEqual(killed, [sessionId, named.id]);
    } finally { await db.close(); }
});

test("{§session-scheme}: WORK naming a RUNNING sister delivers its body to her as a message, never a raw UNIQUE 500", async () => {
    const db = await openMigrated();
    try {
        const { calls, injectSession } = recordingInjectSession();
        const engine = new Engine({ db, schemes: new SchemeRegistry(), injectSession, weigh });
        const workspaceId = await insertWorkspace(db, `session-spawn-live-${crypto.randomUUID()}`);
        const sessionId = await insertSession(db, workspaceId);
        const loopId = await insertLoop(db, sessionId, 1, "go");
        const turnId = await insertTurn(db, loopId, 1, 102);
        // A sister 'session' is already RUNNING (a loop at the default live status 102).
        const sister = await insertSession(db, workspaceId, null, "session");
        await insertLoop(db, sister, 1, "working");

        const result = await engine.dispatch({
            statement: spawnedSession("session", "do it again"),
            workspaceId, sessionId, loopId, turnId, sequence: 1, origin: "model",
        });
        assert.equal(result.status, 200, "the held name is the voice door");
        assert.deepEqual((result as { attrs?: unknown }).attrs, { session: "session://session", delivered: "message", message: "message://recorded/1" }, "the receipt says what happened");
        assert.equal(calls.length, 1, "one delivery");
        assert.equal(calls[0].sessionId, sister, "to the running sister");
        assert.equal(calls[0].prompt, "do it again", "her message is the WORK's body");
        assert.notEqual(calls[0].spawn, true, "a message, not a spawn");
    } finally { await db.close(); }
});

test("{§session-scheme}: WORK naming a PARKED sister delivers its body to her as a message", async () => {
    const db = await openMigrated();
    try {
        const { calls, injectSession } = recordingInjectSession();
        const engine = new Engine({ db, schemes: new SchemeRegistry(), injectSession, weigh });
        const workspaceId = await insertWorkspace(db, `session-spawn-parked-${crypto.randomUUID()}`);
        const sessionId = await insertSession(db, workspaceId);
        const loopId = await insertLoop(db, sessionId, 1, "go");
        const turnId = await insertTurn(db, loopId, 1, 102);
        const sister = await insertSession(db, workspaceId, null, "session");
        const parkedLoop = await insertLoop(db, sister, 1, "waiting");
        await db.test_set_loop_status.run({
            id: parkedLoop,
            status: 202,
            terminal_result: null,
        });

        const result = await engine.dispatch({
            statement: spawnedSession("session", "do it again"),
            workspaceId, sessionId, loopId, turnId, sequence: 1, origin: "model",
        });
        assert.equal(result.status, 200, "a parked session keeps its name and takes the message");
        assert.deepEqual((result as { attrs?: unknown }).attrs, { session: "session://session", delivered: "message", message: "message://recorded/1" });
        assert.equal(calls.length, 1, "the message reached injection once");
        assert.equal(calls[0].sessionId, sister);
        assert.notEqual(calls[0].spawn, true, "a message, not a spawn");
    } finally { await db.close(); }
});

test("{§operation-results} WORK and FORK reject non-mintable session authorities before creating or starting a child", async () => {
    const db = await openMigrated();
    try {
        const { calls, injectSession } = recordingInjectSession();
        const engine = new Engine({ db, schemes: new SchemeRegistry(), injectSession, weigh });
        const workspaceId = await insertWorkspace(db, `session-name-${crypto.randomUUID()}`);
        const sessionId = await insertSession(db, workspaceId);
        const loopId = await insertLoop(db, sessionId, 1, "go");
        const turnId = await insertTurn(db, loopId, 1, 102);

        for (const [sequence, statement] of [
            [1, spawnedSession("_invalid", "spawn")],
            [2, forkSession("_invalid", "fork")],
        ] as const) {
            const result = await engine.dispatch({
                statement,
                workspaceId,
                sessionId,
                loopId,
                turnId,
                sequence,
                origin: "model",
            });
            assert.equal(result.status, 400);
            assert.equal(result.problem?.type, "https://problems.plurnk.xyz/engine/dispatcher/session-name-invalid");
            assert.equal(result.problem?.session, "_invalid");
            assert.equal(result.problem?.detail, "Session name '_invalid' must match [A-Za-z0-9][A-Za-z0-9_-]{0,62}."); // {§operation-results}
            assert.equal(result.problem?.recovery, "Use 1–63 ASCII letters, digits, '_' or '-', starting with a letter or digit."); // {§operation-results}
            assert.equal(result.problem?.retryable, false);
        }

        assert.equal(calls.length, 0, "invalid names never reach the child-start seam");
        assert.equal(
            await db.session_resolve_by_name.get({ workspace_id: workspaceId, name: "_invalid" }),
            undefined,
            "invalid names never reach the session registry",
        );
    } finally { await db.close(); }
});

test("{§op-methods-op-dispatch}: one model program creates sessions before cancelling selected children", async () => {
    const db = await openMigrated();
    try {
        const workspaceId = await insertWorkspace(db, "ordered-session-control");
        const sessionId = await insertSession(db, workspaceId, null, "parent");
        const loopId = await insertLoop(db, sessionId, 1, "Compare approaches.");
        const lifecycle = new LoopLifecycle(db);
        const children = new Map<string, number>();
        const engine = new Engine({
            db, schemes: new SchemeRegistry(), weigh,
            injectSession: async ({ sessionId: child, prompt }) => {
                const childLoop = await insertLoop(db, child, 1, prompt);
                children.set(await SessionName.forId(db, child), childLoop);
                return { action: "enqueued_new_loop", loopId: childLoop, message: `message://${await SessionName.forId(db, child)}/1` };
            },
            cancelSession: async (child, reason) => { await lifecycle.cancelTree(child, reason, true); },
        });
        const content = [
            "await plurnk.work({\"target\":\"session://approach_a\",\"prompt\":\"Consider approach A.\"});",
            "await plurnk.work({\"target\":\"session://approach_b\",\"prompt\":\"Consider approach B.\"});",
            "await plurnk.work({\"target\":\"session://approach_c\",\"prompt\":\"Consider approach C.\"});",
            "await plurnk.kill({\"path\":\"session://approach_a\"});",
            "await plurnk.kill({\"path\":\"session://approach_c\"});",
        ].join("\n\n");
        const provider = new Mock({ contextWindow: 100_000, responses: [mcpMockTurn(content)] });
        const turn = await engine.runTurn({ workspaceId, sessionId, loopId, provider, messages: [] });
        const rows = await db.test_log_entries_by_turn.all<{ op: string; hostname: string | null; origin: string; status_rx: number }>({ turn_id: turn.turnId });
        assert.deepEqual(rows.filter(({ origin }) => origin === "model").map(({ op, hostname, status_rx }) => [op, hostname, status_rx]), [
            ["work", "approach_a", 200],
            ["work", "approach_b", 200],
            ["work", "approach_c", 200],
            ["kill", "approach_a", 200],
            ["kill", "approach_c", 200],
        ], "every operation sees the preceding operation's durable effects");
        assert.deepEqual([...children.keys()], ["approach_a", "approach_b", "approach_c"]);
        assert.equal(await lifecycle.status(children.get("approach_a")!), 499);
        assert.equal(await lifecycle.status(children.get("approach_b")!), 102);
        assert.equal(await lifecycle.status(children.get("approach_c")!), 499);
    } finally { await db.close(); }
});

test("{§session-scheme}: a completed Session retains its name and scratch identity", async () => {
    const db = await openMigrated();
    try {
        const { calls, injectSession } = recordingInjectSession();
        const engine = new Engine({ db, schemes: new SchemeRegistry(), injectSession, weigh });
        const workspaceId = await insertWorkspace(db, crypto.randomUUID());
        const sessionId = await insertSession(db, workspaceId);
        const loopId = await insertLoop(db, sessionId, 1, "go");
        const turnId = await insertTurn(db, loopId, 1, 102);
        const retained = await insertSession(db, workspaceId, null, "session");
        const completed = await insertLoop(db, retained, 1, "done");
        await db.test_set_loop_status.run({ id: completed, status: 200, terminal_result: JSON.stringify({ status: 200 }) });
        // The retained name is still that session's: WORK reaches it as a message, FORK cannot branch into it.
        const work = await engine.dispatch({ statement: spawnedSession("session", "fresh work"), workspaceId, sessionId, loopId, turnId, sequence: 1, origin: "model" });
        assert.equal(work.status, 200, "WORK to the completed session is its next message");
        assert.deepEqual((work as { attrs?: unknown }).attrs, { session: "session://session", delivered: "message", message: "message://recorded/1" });
        const fork = await engine.dispatch({ statement: forkSession("session", "branch"), workspaceId, sessionId, loopId, turnId, sequence: 2, origin: "model" });
        assert.equal(fork.status, 409);
        assert.equal(fork.problem?.type, "https://problems.plurnk.xyz/engine/dispatcher/session-name-conflict");
        assert.equal(fork.problem?.recovery, 'mcp({ server: "plurnk", tool: "send", aside: "...", arguments: { target: "session://session", text: "..." } })');
        assert.equal(calls.length, 1, "one message, no spawn");
        assert.equal(calls[0].sessionId, retained, "delivered to the retained session");
        assert.equal((await db.session_resolve_by_name.get<{ id: number }>({ workspace_id: workspaceId, name: "session" }))?.id, retained);
    } finally { await db.close(); }
});

test("{§session-loop-lifecycle} READ(session://name) collects the exact terminal result — 425 running, 404 absent", async () => {
    const db = await openMigrated();
    try {
        const workspaceId = await insertWorkspace(db, `session-collect-${crypto.randomUUID()}`);
        const reader = await insertSession(db, workspaceId); // the sister doing the collection
        const ctx = makeSchemeCtx({ db, workspaceId, sessionId: reader });
        // No such session → 404 (not a bare 400 the model can't read).
        const missing = await readThroughScheme("session", null, readStmt(sessionPath("ghost")), ctx);
        assert.equal(missing.status, 404, "a name with no session is 404");

        // {§session-loop-lifecycle}
        const session = await insertSession(db, workspaceId, null, "session-db");
        const wLoop = await insertLoop(db, session, 1, "find db");
        const running = await readThroughScheme("session", null, readStmt(sessionPath("session-db")), ctx);
        assert.equal(running.status, 425, "a still-running session hasn't delivered — 425, not its result");
        assert.equal(running.problem?.type, "https://problems.plurnk.xyz/scheme/ops/loop-running");
        assert.equal(running.problem?.detail, "The execution at ops://session-db/1 has not concluded."); // {§operation-results}
        assert.equal(running.resource, "ops://session-db/1", "the selected execution has an exact identity");
        assert.equal("awaitSession" in running, false, "a READ result does not carry hidden scheduling intent");

        // It concludes 200 with a deliverable → READing the session yields one
        // canonical body channel, projected by the same READ rules as entries.
        const lines = Array.from({ length: 20 }, (_, index) => `finding ${index + 1}`);
        const deliverable = { status: 200, content: lines.join("\n"), mimetype: "text/markdown" };
        assert.deepEqual(
            await new LoopLifecycle(db).finish(wLoop, deliverable),
            deliverable,
        );
        const done = await readThroughScheme("session", null, readStmt(sessionPath("session-db")), ctx);
        assert.equal(done.status, 200, "a concluded session's READ succeeds");
        assert.equal(done.content, lines.join("\n"), "a markerless READ is the first page of the deliverable; 20 lines fit it ({§packet})");
        assert.equal(Object.hasOwn(done, "lineAnchors"), false, "an actor's deliverable is not an editable entry");
        assert.deepEqual(done.range, {
            unit: "line",
            total: 20,
            requested: [1, PAGE],
            returned: [1, 20],
        });

        const tail = await readThroughScheme("session", null, {
            ...readStmt(sessionPath("session-db")),
            lineMarker: { marks: [18, -1] },
        }, ctx);
        assert.equal(tail.content, lines.slice(17).join("\n"));
        assert.equal(tail.mimetype, "text/markdown");
        assert.equal(Object.hasOwn(tail, "lineAnchors"), false, "scoping an actor READ does not grant entry-edit authority");

        const bodyTarget = sessionPath("session-db");
        if (bodyTarget.kind !== "url") throw new Error("session test target must be a URL");
        const body = await readThroughScheme("session", null, readStmt({
            ...bodyTarget,
            raw: `${bodyTarget.raw}#body`,
            fragment: "body",
        }), ctx);
        assert.equal(body.content, lines.join("\n"));
        assert.equal(body.channel, "body");

        const failedSession = await insertSession(db, workspaceId, null, "session-failed");
        const failedLoop = await insertLoop(db, failedSession, 1, "call provider");
        const failure = Results.failure(
            "test:session",
            "provider-failed",
            502,
            "The child provider failed.",
        );
        await new LoopLifecycle(db).finish(failedLoop, failure);
        const failed = await readThroughScheme("session", null, readStmt(sessionPath("session-failed")), ctx);
        assert.equal(failed.status, 502, "READ preserves the child's exact failure status");
        assert.equal(failed.problem?.detail, "The child provider failed.", "READ preserves the child's exact Problem"); // {§operation-results}
        assert.equal(failed.content, "The child provider failed.", "READ derives a readable body from the exact Problem"); // {§operation-results}
    } finally { await db.close(); }
});

test("{§operation-results} EDIT on the bare session entity is rejected — WORK spawns, not EDIT (400, no inject)", async () => {
    const db = await openMigrated();
    try {
        const { calls, injectSession } = recordingInjectSession();
        const engine = new Engine({ db, schemes: new SchemeRegistry(), injectSession, weigh });
        const workspaceId = await insertWorkspace(db, `session-edit-entity-${crypto.randomUUID()}`);
        const sessionId = await insertSession(db, workspaceId);
        const loopId = await insertLoop(db, sessionId, 1, "go");
        const turnId = await insertTurn(db, loopId, 1, 102);
        const namedSessionId = await insertSession(db, workspaceId, null, "session");

        // grammar 0.74.41 OP×resource matrix: EDIT is file/entry only — the session ENTITY (path-absent
        // session://<name>) is not editable. WORK(session://<name>) spawns.
        const result = await engine.dispatch({
            statement: editStmt(sessionPath("session"), "loop forever"),
            workspaceId, sessionId, loopId, turnId, sequence: 1, origin: "model",
        });
        assert.equal(result.status, 400, "EDIT on the session entity is rejected");
        assert.equal(result.problem?.type, "https://problems.plurnk.xyz/scheme/session/session-entity-not-editable");
        assert.equal(result.problem?.detail, "session://<name> addresses a session actor, not an entry."); // {§operation-results}
        assert.equal(result.problem?.recovery, 'mcp({ server: "plurnk", tool: "edit", aside: "...", arguments: { path: "session://<name>/<path>", text: "..." } })'); // {§operation-results}
        assert.equal(result.problem?.retryable, false);
        assert.equal(calls.length, 0, "no inject on a rejected EDIT");
        const session = await db.session_resolve_by_name.get<{ id: number }>({ workspace_id: workspaceId, name: "session" });
        assert.equal(session?.id, namedSessionId, "the rejected EDIT neither creates nor replaces the addressed session");
    } finally { await db.close(); }
});

test("{§session-scheme} SEND(session://name):msg delivers to a sister; a missing sister is 404", async () => {
    const db = await openMigrated();
    try {
        const { calls, injectSession } = recordingInjectSession();
        const engine = new Engine({ db, schemes: new SchemeRegistry(), injectSession, weigh });
        const workspaceId = await insertWorkspace(db, `session-irc-${crypto.randomUUID()}`);
        const sessionId = await insertSession(db, workspaceId);
        const loopId = await insertLoop(db, sessionId, 1, "go");
        const turnId = await insertTurn(db, loopId, 1, 102);
        const sisterId = await insertSession(db, workspaceId, null, "session");

        const ok = await engine.dispatch({
            statement: sendStmt(sessionPath("session"), "what's your status?"),
            workspaceId, sessionId, loopId, turnId, sequence: 1, origin: "model",
        });
        assert.equal(ok.status, 200, "irc to an existing sister returns 200");
        const ircRest = calls.at(-1)!;
        assert.deepEqual(ircRest, { workspaceId, sessionId: sisterId, sourceLoopId: loopId, prompt: "what's your status?", opener: { turnId, sequence: 1 } }, "the message is delivered with the sender's causal identity, the operation that sent it");

        const missing = await engine.dispatch({
            statement: sendStmt(sessionPath("ghost"), "anyone there?"),
            workspaceId, sessionId, loopId, turnId, sequence: 2, origin: "model",
        });
        assert.equal(missing.status, 404, "irc to a non-existent sister is 404");
        assert.equal(calls.length, 1, "no inject for a missing sister");
    } finally { await db.close(); }
});

test("{§session-scheme}: empty and whitespace-only messages never reach session injection", async () => {
    const db = await openMigrated();
    try {
        const { calls, injectSession } = recordingInjectSession();
        const engine = new Engine({ db, schemes: new SchemeRegistry(), injectSession, weigh });
        const workspaceId = await insertWorkspace(db, "empty-session-send");
        const sessionId = await insertSession(db, workspaceId);
        const loopId = await insertLoop(db, sessionId, 1, "go");
        const turnId = await insertTurn(db, loopId, 1, 102);
        await insertSession(db, workspaceId, null, "receiver");
        let sequence = 0;
        for (const body of [null, "", " \t\n"]) {
            const result = await engine.dispatch({
                statement: sendStmt(sessionPath("receiver"), body),
                workspaceId, sessionId, loopId, turnId, sequence: ++sequence, origin: "model",
            });
            assert.equal(result.status, 422);
            assert.equal(result.problem?.type, "https://problems.plurnk.xyz/scheme/session/message-empty");
            assert.equal(result.problem?.detail, "send has no message text or attachments."); // {§operation-results}
        }
        assert.equal(calls.length, 0);
        const literal = " \tMessage with significant whitespace.\n ";
        const delivered = await engine.dispatch({
            statement: sendStmt(sessionPath("receiver"), literal),
            workspaceId, sessionId, loopId, turnId, sequence: ++sequence, origin: "model",
        });
        assert.equal(delivered.status, 200);
        assert.equal(calls.length, 1);
        assert.equal(calls[0].prompt, literal, "validation preserves a nonempty message verbatim");
    } finally { await db.close(); }
});

test("{§session-ownership}: SEND between unrelated sessions cannot transfer approval authority", async () => {
    await using db = await openMigrated();
    const { calls, injectSession } = recordingInjectSession();
    const engine = new Engine({ db, schemes: new SchemeRegistry(), injectSession, weigh });
    const workspaceId = await insertWorkspace(db, "message-owner-separation");
    const sessionId = await insertSession(db, workspaceId);
    await ownSession(db, workspaceId, sessionId);
    const sisterId = await insertSession(db, workspaceId, null, "sister");
    const loopId = await insertLoop(db, sessionId, 1, "delegate");
    const turnId = await insertTurn(db, loopId, 1, 102);
    const result = await engine.dispatch({
        statement: sendStmt(sessionPath("sister"), "continue this work"),
        workspaceId, sessionId, loopId, turnId, sequence: 1, origin: "model",
    });
    assert.equal(result.status, 200);
    assert.deepEqual(calls, [{ workspaceId, sessionId: sisterId, sourceLoopId: loopId, prompt: "continue this work", opener: { turnId, sequence: 1 } }]);
    assert.equal((await SessionOwners.read(db, sisterId)).address, "_plurnk");
    assert.equal((await SessionOwners.read(db, sessionId)).address, TEST_OWNER);
});

test("{§session-scheme}: entry KILL works upward, downward and on self without cancelling actors", async () => {
    const db = await openMigrated();
    try {
        const killed: number[] = [];
        const engine = new Engine({ db, schemes: new SchemeRegistry(), cancelSession: async (id) => { killed.push(id); }, weigh });
        const workspaceId = await insertWorkspace(db, crypto.randomUUID());
        const alpha = await insertSession(db, workspaceId, null, "alpha");
        const beta = await insertSession(db, workspaceId, alpha, "beta");
        for (const [index, [writer, target]] of [[beta, "alpha"], [alpha, "beta"], [alpha, "alpha"]].entries()) {
            const sessionId = writer as number;
            const name = target as string;
            const loopId = await insertLoop(db, sessionId, index + 1, "go");
            const turnId = await insertTurn(db, loopId, 1, 102);
            let sequence = 0;
            const dispatch = (statement: PlurnkStatement) => engine.dispatch({ statement, workspaceId, sessionId, loopId, turnId, sequence: ++sequence, origin: "model" });
            assert.equal((await dispatch(editStmt(sessionEntry(name, "note.md"), "scratch"))).status, 201);
            assert.equal((await dispatch(killEntry(name, "note.md"))).status, 200);
            assert.equal((await dispatch(readEntry(name, "note.md"))).status, 404);
            assert.ok(await db.session_resolve_by_name.get({ workspace_id: workspaceId, name }));
        }
        assert.deepEqual(killed, []);
    } finally { await db.close(); }
});

test("{§machine-processes} FORK(session://name):task forks a NAMED branch — started via injectSession", async () => {
    const db = await openMigrated();
    try {
        const { calls, injectSession } = recordingInjectSession();
        const engine = new Engine({ db, schemes: new SchemeRegistry(), injectSession, weigh });
        const workspaceId = await insertWorkspace(db, `session-fork-${crypto.randomUUID()}`);
        const sessionId = await insertSession(db, workspaceId, null, "explorer");
        const loopId = await insertLoop(db, sessionId, 1, "go");
        const turnId = await insertTurn(db, loopId, 1, 102);

        const forkStmt = forkSession("Recheck_A", "take the other branch");
        const result = await engine.dispatch({
            statement: forkStmt, workspaceId, sessionId, loopId, turnId, sequence: 1, origin: "model",
        });
        assert.equal(result.status, 200, "fork returns 200");
        const branchName = (result as { body?: string }).body ?? "";
        assert.equal(branchName, "Recheck_A", "the branch carries the explicit name FORK gave it");

        const branch = await db.session_resolve_by_name.get<{ id: number }>({ workspace_id: workspaceId, name: branchName });
        if (branch === undefined) throw new Error("fork must create the branch session in the workspace");
        assert.notEqual(branch.id, sessionId, "the branch is a distinct session");
        const forkRest = calls.at(-1)!;
        assert.deepEqual(forkRest, { workspaceId, sessionId: branch.id, sourceLoopId: loopId, prompt: "take the other branch", created: true, spawn: true, opener: { turnId, sequence: 1 } }, "the branch is continued with its delegator's causal identity, the operation that sent it");
    } finally { await db.close(); }
});

test("{§machine-processes} spawn AND fork past PLURNK_SERVICE_WORKSPACE_SESSIONS_MAX_ACTIVE fail hard (508), create nothing", async () => {
    const db = await openMigrated();
    const prior = process.env.PLURNK_SERVICE_WORKSPACE_SESSIONS_MAX_ACTIVE;
    process.env.PLURNK_SERVICE_WORKSPACE_SESSIONS_MAX_ACTIVE = "2";
    try {
        const { calls, injectSession } = recordingInjectSession();
        const engine = new Engine({ db, schemes: new SchemeRegistry(), injectSession, weigh });
        const workspaceId = await insertWorkspace(db, `session-cap-${crypto.randomUUID()}`);
        const sessionId = await insertSession(db, workspaceId);        // the acting session, its loop 102 = 1 active = the ceiling
        const loopId = await insertLoop(db, sessionId, 1, "go");
        const turnId = await insertTurn(db, loopId, 1, 102);
        const parkedSessionId = await insertSession(db, workspaceId, null, "parked");
        const parkedLoopId = await insertLoop(db, parkedSessionId, 1, "waiting");
        await db.test_set_loop_status.run({
            id: parkedLoopId,
            status: 202,
            terminal_result: null,
        });

        const spawn = await engine.dispatch({
            statement: spawnedSession("session", "go"),
            workspaceId, sessionId, loopId, turnId, sequence: 1, origin: "model",
        });
        assert.equal(spawn.status, 508, "spawn at the ceiling is refused, hard");

        const fork = await engine.dispatch({
            statement: forkSession("branch", "go"), workspaceId, sessionId, loopId, turnId, sequence: 2, origin: "model",
        });
        assert.equal(fork.status, 508, "fork at the ceiling is refused, hard");

        const session = await db.session_resolve_by_name.get<{ id: number }>({ workspace_id: workspaceId, name: "session" });
        assert.equal(session, undefined, "no session is created past the ceiling");
        assert.equal(calls.length, 0, "no inject on a refused spawn/fork");
    } finally {
        if (prior === undefined) delete process.env.PLURNK_SERVICE_WORKSPACE_SESSIONS_MAX_ACTIVE;
        else process.env.PLURNK_SERVICE_WORKSPACE_SESSIONS_MAX_ACTIVE = prior;
        await db.close();
    }
});

test("{§session-scheme} KILL(session://name) aborts a sister by address; a missing sister is 404", async () => {
    const db = await openMigrated();
    try {
        const killed: number[] = [];
        const cancelSession = async (sessionId: number): Promise<void> => { killed.push(sessionId); };
        const engine = new Engine({ db, schemes: new SchemeRegistry(), cancelSession, weigh });
        const workspaceId = await insertWorkspace(db, `session-kill-${crypto.randomUUID()}`);
        const sessionId = await insertSession(db, workspaceId);
        const loopId = await insertLoop(db, sessionId, 1, "go");
        const turnId = await insertTurn(db, loopId, 1, 102);
        const sisterId = await insertSession(db, workspaceId, null, "session");

        const killSession: KillStatement = { headers: null, remote: null, op: "kill", aside: null, target: sessionPath("session"), lineMarker: null, matcher: null, body: null, position: { line: 1, column: 1 } };
        const ok = await engine.dispatch({ statement: killSession, workspaceId, sessionId, loopId, turnId, sequence: 1, origin: "model" });
        assert.equal(ok.status, 200, "KILL of an existing sister returns 200");
        assert.deepEqual(killed, [sisterId], "the named sister session is aborted by id");

        const killGhost: KillStatement = { headers: null, remote: null, op: "kill", aside: null, target: sessionPath("ghost"), lineMarker: null, matcher: null, body: null, position: { line: 1, column: 1 } };
        const missing = await engine.dispatch({ statement: killGhost, workspaceId, sessionId, loopId, turnId, sequence: 2, origin: "model" });
        assert.equal(missing.status, 404, "KILL of a non-existent sister is 404");
        assert.equal(killed.length, 1, "no abort for a missing sister");
    } finally { await db.close(); }
});

for (const related of [true, false]) test(`{§session-scheme}: ${related ? "parent" : "unrelated session"} reads and writes a named entry`, async () => {
    const db = await openMigrated();
    try {
        const engine = new Engine({ db, schemes: new SchemeRegistry(), weigh });
        const workspaceId = await insertWorkspace(db, `session-store-${crypto.randomUUID()}`);
        const meId = await insertSession(db, workspaceId, null, "me");
        const childId = await insertSession(db, workspaceId, related ? meId : null, "author");
        const loopId = await insertLoop(db, meId, 1, "go");
        const turnId = await insertTurn(db, loopId, 1, 102);
        const readOf = (target: ParsedPath): ReadStatement => ({ headers: null, op: "read", aside: null, lineMarker: null, target, matcher: null, body: null, position: { line: 1, column: 1 } });

        // {§execution-output-identity}: the authority is part of the workspace entry key.
        const childLoop = await insertLoop(db, childId, 1, "go");
        const childTurn = await insertTurn(db, childLoop, 1, 102);
        const write = await engine.dispatch({ statement: editStmt(sessionEntry("author", "note.md"), "scratch"), workspaceId, sessionId: childId, loopId: childLoop, turnId: childTurn, sequence: 1, origin: "model" });
        assert.equal(write.status, 201, "own-space write creates the entry");
        const stored = await db.crud_find_workspace_entry.get<{ id: number }>({ workspace_id: workspaceId, scheme: "session", authority: "author", pathname: "/note.md" });
        if (stored === undefined) throw new Error("entry must be keyed by workspace and literal authority");

        const readCross = await engine.dispatch({ statement: readOf(sessionEntry("author", "note.md")), workspaceId, sessionId: meId, loopId, turnId, sequence: 1, origin: "model" });
        assert.equal(readCross.status, 200, "a named READ reaches another session's entry without ancestry");
        assert.equal(readCross.content, "scratch");

        // {§session-scheme} applies independently to the destination.
        const writeCross = await engine.dispatch({ statement: editStmt(sessionEntry("author", "note.md"), "updated", fullReplace), workspaceId, sessionId: meId, loopId, turnId, sequence: 2, origin: "model" });
        assert.equal(writeCross.status, 200);
        assert.equal((await engine.dispatch({ statement: readOf(sessionEntry("author", "note.md")), workspaceId, sessionId: meId, loopId, turnId, sequence: 3, origin: "model" })).content, "updated");
    } finally { await db.close(); }
});

test("{§machine-processes} the runtime session is an ordinary named space: readable and writable by everyone", async () => {
    const db = await openMigrated();
    try {
        const engine = new Engine({ db, schemes: new SchemeRegistry(), weigh });
        const workspaceId = await insertWorkspace(db, `plurnk-ro-${crypto.randomUUID()}`);
        const meId = await insertSession(db, workspaceId, null, "me");
        const loopId = await insertLoop(db, meId, 1, "go");
        const turnId = await insertTurn(db, loopId, 1, 102);

        const kernelId = await RuntimeSession.ensure(db, workspaceId);
        const kernelLoop = await insertLoop(db, kernelId, 1, "runtime evidence");
        const kernelTurn = await insertTurn(db, kernelLoop, 1, 102);
        const runtimeWrite = await engine.dispatch({
            statement: editStmt(sessionEntry("_plurnk", "runtime.md"), "private runtime evidence"),
            workspaceId,
            sessionId: kernelId,
            loopId: kernelLoop,
            turnId: kernelTurn,
            sequence: 1,
            origin: "_plurnk",
        });
        assert.equal(runtimeWrite.status, 201);

        const read = await engine.dispatch({
            statement: readStmt(sessionEntry("_plurnk", "runtime.md")),
            workspaceId,
            sessionId: meId,
            loopId,
            turnId,
            sequence: 1,
            origin: "model",
        });
        assert.equal(read.status, 200, "an independent root reads the runtime actor's named space (#394)");
        const write = await engine.dispatch({ statement: editStmt(sessionEntry("_plurnk", "runtime.md"), "updated", fullReplace), workspaceId, sessionId: meId, loopId, turnId, sequence: 2, origin: "model" });
        assert.equal(write.status, 200, "the runtime actor has no privileged scratch access");
        const leakedWorkspace = await db.crud_find_workspace_entry.get<{ id: number }>({ workspace_id: workspaceId, scheme: "workspace", authority: "", pathname: "/runtime.md" });
        const leakedSession = await db.crud_find_workspace_entry.get<{ id: number }>({ workspace_id: workspaceId, scheme: "session", authority: "", pathname: "/runtime.md" });
        assert.equal(leakedWorkspace, undefined, "named writes do not create a second copy in shared scratch");
        assert.equal(leakedSession, undefined, "named writes do not create an empty-authority session entry");
    } finally { await db.close(); }
});

test("{§session-scheme}: session:/// entry operations and FIND require a named session and point to workspace:///", async () => {
    const db = await openMigrated();
    try {
        const workspaceId = await insertWorkspace(db, crypto.randomUUID());
        const sessionId = await insertSession(db, workspaceId, null, "alpha");
        const loopId = await insertLoop(db, sessionId, 1, "go");
        const turnId = await insertTurn(db, loopId, 1, 102);
        const engine = new Engine({ db, schemes: new SchemeRegistry(), weigh });
        const emptyTarget: ParsedPath = {
            kind: "url", raw: "session:///note.md", scheme: "session",
            username: null, password: null, hostname: null, port: null,
            pathname: "/note.md", query: null, fragment: null,
        };
        let sequence = 0;
        for (const statement of [
            editStmt(emptyTarget, "body"),
            readStmt(emptyTarget),
            { headers: null, op: "find" as const, aside: null, target: emptyTarget, lineMarker: null, matcher: null, body: null, position: { line: 1, column: 1 } },
            { headers: null, remote: null, op: "kill" as const, aside: null, target: emptyTarget, lineMarker: null, matcher: null, body: null, position: { line: 1, column: 1 } },
        ]) {
            const res = await engine.dispatch({ statement, workspaceId, sessionId: sessionId, loopId, turnId, sequence: ++sequence, origin: "model" });
            assert.equal(res.status, 400);
            assert.equal(res.problem?.type, "https://problems.plurnk.xyz/scheme/session/named-session-required");
        }
    } finally { await db.close(); }
});

test("{§session-loop-lifecycle} READ of a running child does not override a continuing NOTE", async () => {
    const db = await openMigrated();
    try {
        const workspaceId = await insertWorkspace(db, `join-collect-${crypto.randomUUID()}`);
        const parent = await insertSession(db, workspaceId);
        const parentLoop = await insertLoop(db, parent, 1, "orchestrate");
        const session = await insertSession(db, workspaceId, parent, "session"); // a session still running (live loop 102),
        await insertLoop(db, session, 1, "count");                     // nothing delivered yet
        const engine = new Engine({ db, schemes: new SchemeRegistry() });

        const provider = new Mock({ contextWindow: 100_000, responses: [
            mcpMockTurn("await plurnk.read({\"path\":\"session://session\"});\n\nawait plurnk.note({\"text\":\"Keep working.\"});"),
            mcpMockTurn("await plurnk.wait({\"text\":\"Await the child.\"});"),
        ] });
        const run = () => engine.runTurn({ provider, workspaceId, sessionId: parent, loopId: parentLoop, messages: [] });
        const continued = await run();
        assert.deepEqual(continued.outcomes.map(({ op, status }) => [op, status]), [["read", 425], ["note", 200]]);
        assert.equal(continued.status, 102);
        assert.equal((await db.test_get_loop_status.get<{ status: number }>({ id: parentLoop }))?.status, 102, "actionable work remains runnable");
        const waiting = await run();
        assert.equal(waiting.status, 202);
        const parked = await db.test_get_loop_status.get<{ status: number }>({ id: parentLoop });
        assert.equal(parked?.status, 202, "the explicit waiting inventory parks on the live child");
    } finally { await db.close(); }
});

test("{§session-loop-lifecycle} a continuing NOTE without live work continues normally", async () => {
    const db = await openMigrated();
    try {
        const workspaceId = await insertWorkspace(db, `join-none-${crypto.randomUUID()}`);
        const session = await insertSession(db, workspaceId);
        const loop = await insertLoop(db, session, 1, "go");
        const { id: turn } = await Turn.open(db, { loopId: loop, producer: "model", kind: "inference" });
        const engine = new Engine({ db, schemes: new SchemeRegistry() });
        const send = await engine.dispatch({ statement: noteStmt(null), workspaceId, sessionId: session, loopId: loop, turnId: turn, sequence: 1, origin: "model" });
        assert.equal(send.status, 200);
        const status = await db.test_get_loop_status.get<{ status: number }>({ id: loop });
        assert.equal(status?.status, 102, "the loop stays live");
    } finally { await db.close(); }
});

test("{§op-methods-op-dispatch} KILL(session) settles before same-turn completion", async () => {
    const db = await openMigrated();
    try {
        const workspaceId = await insertWorkspace(db, `kill-sync-${crypto.randomUUID()}`);
        const parent = await insertSession(db, workspaceId);
        const parentLoop = await insertLoop(db, parent, 1, "orchestrate");
        const session = await insertSession(db, workspaceId, null, "leftover-session");
        const sessionLoop = await insertLoop(db, session, 1, "work");          // a LIVE child (status 102)
        const lifecycle = new LoopLifecycle(db);
        const engine = new Engine({
            db,
            schemes: new SchemeRegistry(),
            cancelSession: async (sessionId: number, reason: string) => {
                await lifecycle.cancelTree(sessionId, reason, true);
            },
        });

        const result = await engine.runTurn({
            provider: new Mock({ contextWindow: 100_000, responses: [
                mcpMockTurn("await plurnk.kill({\"path\":\"session://leftover-session\"});\n\nawait plurnk.done({\"text\":\"Done, session killed.\"});"),
            ] }),
            workspaceId, sessionId: parent, loopId: parentLoop, messages: [],
        });
        assert.deepEqual(result.outcomes.map(({ op, status }) => [op, status]), [["kill", 200], ["done", 200]]);
        const wstatus = await db.test_get_loop_status.get<{ status: number }>({ id: sessionLoop });
        assert.equal(wstatus?.status, 499, "the killed session's loop is 499 NOW, not next turn — KILL landed before the turn moved on");
        assert.equal(result.status, 200, "the stopped session is no longer live pending work and KILL permits completion");
    } finally { await db.close(); }
});

test("{§loop-completion} WAIT: a live obligation parks; an empty join continues without inventing completion", async () => {
    const db = await openMigrated();
    try {
        // 202 + J (a live child) → the loop BLOCKS at 202, to be reawakened when the child concludes.
        const s1 = await insertWorkspace(db, `wait-J-${crypto.randomUUID()}`);
        const parent = await insertSession(db, s1);
        const pLoop = await insertLoop(db, parent, 1, "orchestrate");
        const child = await insertSession(db, s1, parent, "session");
        await insertLoop(db, child, 1, "work"); // a live child (latest loop 102)
        const eng1 = new Engine({ db, schemes: new SchemeRegistry() });
        const provider = new Mock({ contextWindow: 100_000, responses: [mcpMockTurn("await plurnk.wait({\"text\":\"Await the child.\"});")] });
        const blocked = await eng1.runTurn({ provider, workspaceId: s1, sessionId: parent, loopId: pLoop, messages: [] });
        assert.equal(blocked.status, 202, "202 with a live child blocks on the join");
        assert.equal((await db.test_get_loop_status.get<{ status: number }>({ id: pLoop }))?.status, 202, "the loop is blocked at 202");

        // {§loop-completion}
        const s2 = await insertWorkspace(db, `wait-void-${crypto.randomUUID()}`);
        const session = await insertSession(db, s2);
        const loop = await insertLoop(db, session, 1, "solo");
        const turn = await insertTurn(db, loop, 1, 200);
        const eng2 = new Engine({ db, schemes: new SchemeRegistry() });
        const satisfied = await eng2.dispatch({ statement: dispositionStmt("wait", "standing by"), workspaceId: s2, sessionId: session, loopId: loop, turnId: turn, sequence: 1, origin: "model" });
        assert.equal(satisfied.status, 102);
        assert.equal(satisfied.detail, "Nothing is in flight. Continuing."); // {§operation-results}
        assert.equal((await db.test_get_loop_status.get<{ status: number }>({ id: loop }))?.status, 102, "the empty join is not terminal");

        // {§session-wait-timing} — explicit positive seconds with unresolved Open Messages parks on the timer;
        // zero seconds or resolved Open Messages continue at 102 without parking (#1766).
        const s3 = await insertWorkspace(db, `wait-scope-${crypto.randomUUID()}`);
        const run3 = await insertSession(db, s3);
        const loop3 = await insertLoop(db, run3, 1, "solo");
        const eng3 = new Engine({ db, schemes: new SchemeRegistry() });
        const timedPark = await eng3.runTurn({
            provider: new Mock({ contextWindow: 100_000, responses: [mcpMockTurn("await plurnk.wait({\"seconds\":600});")] }),
            workspaceId: s3, sessionId: run3, loopId: loop3, messages: [],
        });
        assert.equal(timedPark.status, 202, "explicit positive seconds with unresolved Open Messages parks at 202");
        assert.equal((await db.test_get_loop_status.get<{ status: number }>({ id: loop3 }))?.status, 202);

        const s4 = await insertWorkspace(db, `wait-zero-${crypto.randomUUID()}`);
        const run4 = await insertSession(db, s4);
        const loop4 = await insertLoop(db, run4, 1);
        const turn4 = await insertTurn(db, loop4, 1, 200);
        const eng4 = new Engine({ db, schemes: new SchemeRegistry() });
        const zeroWait = await eng4.dispatch({
            statement: { ...dispositionStmt("wait", "standing by"), seconds: 0 },
            workspaceId: s4, sessionId: run4, loopId: loop4, turnId: turn4, sequence: 1, origin: "model",
        });
        assert.equal(zeroWait.status, 102);
        assert.equal(zeroWait.detail, "Nothing is in flight. Continuing.");
        const resolvedWait = await eng4.dispatch({
            statement: { ...dispositionStmt("wait", "standing by"), seconds: 600 },
            workspaceId: s4, sessionId: run4, loopId: loop4, turnId: turn4, sequence: 2, origin: "model",
        });
        assert.equal(resolvedWait.status, 102);
        assert.equal(resolvedWait.problem, undefined);
        assert.equal(resolvedWait.detail, "Nothing is in flight. Continuing."); // {§operation-results}
        assert.equal((await db.test_get_loop_status.get<{ status: number }>({ id: loop4 }))?.status, 102, "no held-open 202 without unresolved Open Messages");
    } finally { await db.close(); }
});

for (const answer of ["", "The module was tested."]) {
    test(`{§message-completion}: an empty join stays active until an explicit ${answer ? "answered" : "silent"} completion reply`, async () => {
        const db = await openMigrated();
        try {
            const workspaceId = await insertWorkspace(db, `drained-join-${crypto.randomUUID()}`);
            const session = await insertSession(db, workspaceId, null, "req-test");
            const wLoop = await insertLoop(db, session, 1, "test the module");
            const wTurn = await insertTurn(db, wLoop, 1, 200);
            const engine = new Engine({ db, schemes: new SchemeRegistry() });
            const waited = await engine.dispatch({ statement: dispositionStmt("wait", "Standing by for user input"), workspaceId, sessionId: session, loopId: wLoop, turnId: wTurn, sequence: 1, origin: "model" });
            assert.equal(waited.status, 102, "the empty join continues");
            assert.equal((await db.test_get_loop_status.get<{ status: number }>({ id: wLoop }))?.status, 102, "the loop remains active");
            const reader = await insertSession(db, workspaceId);
            const collected = await readThroughScheme("session", null, readStmt(sessionPath("req-test")), makeSchemeCtx({ db, workspaceId, sessionId: reader }));
            assert.equal(collected.status, 425);
            const provider = new Mock({ contextWindow: 100_000, responses: [
                mcpMockTurn(`await plurnk.done({"text":${JSON.stringify(answer)}});`),
            ] });
            const completed = await engine.runTurn({ provider, workspaceId, sessionId: session, loopId: wLoop, messages: [] });
            assert.equal(completed.status, 200, "explicit completion is independent of answer delivery");
            const done = await readThroughScheme("session", null, readStmt(sessionPath("req-test")), makeSchemeCtx({ db, workspaceId, sessionId: reader }));
            assert.equal(done.status, 200);
            assert.equal(done.content, answer, "READ preserves the actual reply or successful silence, never the WAIT body");
            assert.equal(done.resource, "ops://req-test/1");
            assert.equal((await new LoopLifecycle(db).result(wLoop))?.content ?? null, null);
        } finally { await db.close(); }
    });
}

test("{§machine-processes} an empty waiting inventory stays runnable in the same turn", async () => {
    const db = await openMigrated();
    try {
        const workspaceId = await insertWorkspace(db, `idle-concludes-${crypto.randomUUID()}`);
        const session = await insertSession(db, workspaceId);
        const loop = await insertLoop(db, session, 1, "nothing to do");
        const turn = await insertTurn(db, loop, 1, 200);
        const engine = new Engine({ db, schemes: new SchemeRegistry() });
        const r = await engine.dispatch({ statement: dispositionStmt("wait", "idle"), workspaceId, sessionId: session, loopId: loop, turnId: turn, sequence: 1, origin: "model" });
        assert.equal(r.status, 102);
        assert.equal((await db.test_get_loop_status.get<{ status: number }>({ id: loop }))?.status, 102, "no completion and no held-open 202");
    } finally { await db.close(); }
});

test("{§session-scheme}: workspace documents are ordinary editable workspace scratch", async () => {
    const db = await openMigrated();
    try {
        const engine = new Engine({ db, schemes: new SchemeRegistry(), weigh });
        const workspaceId = await insertWorkspace(db, crypto.randomUUID());
        const sessionId = await insertSession(db, workspaceId, null, "alpha");
        const loopId = await insertLoop(db, sessionId, 1, "go");
        for (const [index, origin] of ["_plurnk", "model", "client"].entries()) {
            const writer = origin as "model" | "client" | "_plurnk";
            const turnId = writer === "model"
                ? await insertTurn(db, loopId, index + 1, 102)
                : await insertOperationTurn(db, loopId, index + 1, writer);
            let sequence = 0;
            const dispatch = (statement: PlurnkStatement) => engine.dispatch({ statement, workspaceId, sessionId, loopId, turnId, sequence: ++sequence, origin: writer });
            const target = sessionEntry("", "shared/example.md");
            assert.equal((await dispatch(editStmt(target, "# Example"))).status, 201);
            assert.equal((await dispatch(editStmt(target, "# Updated", fullReplace))).status, 200);
            assert.equal((await dispatch(readStmt(target))).content, "# Updated");
            assert.equal((await dispatch(copyStmt(target, sessionEntry("", "shared/copied.md")))).status, 201);
            assert.equal((await dispatch(killEntry("", "shared/example.md"))).status, 200);
            assert.equal((await dispatch(killEntry("", "shared/copied.md"))).status, 200);
        }
    } finally { await db.close(); }
});

test("{§session-scheme}: shared docs are not forked; every named scratch path is copied", async () => {
    const db = await openMigrated();
    try {
        const workspaceId = await insertWorkspace(db, crypto.randomUUID());
        const parent = await insertSession(db, workspaceId, null, "alpha");
        const ctx = makeSchemeCtx({ db, workspaceId, sessionId: parent });
        const scheme = new Session();
        const workspaceScheme = new Workspace();
        assert.equal((await workspaceScheme.edit(editStmt(sessionEntry("", "shared/example.md"), "# Shared"), ctx)).status, 201);
        assert.equal((await scheme.edit(editStmt(sessionEntry("alpha", "nested/note.md"), "ordinary scratch"), ctx)).status, 201);
        const forkId = await Fork.fork(db, parent, "alpha-fork");
        const forkCtx = makeSchemeCtx({ db, workspaceId, sessionId: forkId });
        assert.deepEqual(resourcePaths(await scheme.find(findEntry("alpha-fork", "**"), forkCtx)), ["session://alpha-fork/nested/note.md"]);
        assert.equal((await readThroughScheme("workspace", null, readEntry("", "shared/example.md"), forkCtx)).content, "# Shared");
    } finally { await db.close(); }
});
});

describe("child-file-visibility", () => {
// {§membership} {§session-scheme} — a child session's admitted file write is a workspace
// member for every session at once: after the child's `EDIT count.txt` (200) is observed, the
// parent's own `READ count.txt` answers the content, never `entry-not-found` (#373) — scoped
// or not, inside a git repository or in a bare directory.












const execFileP = promisify(execFile);

const gitRoot = async (): Promise<string> => {
    const root = await mkdtemp(join(tmpdir(), "plurnk-child-file-"));
    await execFileP("git", ["init", "-q"], { cwd: root, env: hermeticGitEnv() });
    await execFileP("git", ["config", "user.email", "fixture@plurnk.invalid"], { cwd: root, env: hermeticGitEnv() });
    await execFileP("git", ["config", "user.name", "t"], { cwd: root, env: hermeticGitEnv() });
    return root;
};

const bareRoot = async (): Promise<string> => mkdtemp(join(tmpdir(), "plurnk-child-file-bare-"));

const CASES: Array<{ name: string; root: () => Promise<string>; read: string }> = [
    { name: "git root, unscoped READ", root: gitRoot, read: "await plurnk.read({\"path\":\"count.txt\"});" },
    { name: "git root, scoped READ <1,-1>", root: gitRoot, read: "await plurnk.read({\"path\":\"count.txt\",\"range\":\"1,-1\"});" },
    { name: "bare directory, scoped READ <1,-1>", root: bareRoot, read: "await plurnk.read({\"path\":\"count.txt\",\"range\":\"1,-1\"});" },
];

for (const c of CASES) {
    test(`{§machine-processes} a child's new file is readable by its parent by bare path right after child completion (${c.name})`, async (approvalContext) => {
    serverProposals(approvalContext, "accept");
        const root = await c.root();
        const mock = new Mock({ contextWindow: 32768, responses: [
            makeMockResponse("await plurnk.work({\"target\":\"session://counter\",\"prompt\":\"Write the number 3 to count.txt and conclude.\"});\n\nawait plurnk.wait({\"text\":\"waiting\"});", 10),
            makeMockResponse("await plurnk.edit({\"path\":\"count.txt\",\"content\":\"3\"});\n\nawait plurnk.note({\"text\":\"wrote\"});", 10),
            makeMockResponse("await plurnk.done({\"text\":\"written\"});", 10),
            makeMockResponse(`${c.read}

await plurnk.note({"text":"reading"});`, 10),
            makeMockResponse("await plurnk.done({\"text\":\"done\"});", 10),
        ] });
        try {
            await withDaemon(mock, async (db, _daemon, addr) => {
                const ws = await connect(addr);
                try {
                    await rpcCall(ws, 1, "workspace.create", { name: "child-file-visibility", projectRoot: root });
                    const { finalStatus, loopId } = await runLoopToTerminal(ws, 2, { prompt: "delegate the count" }, { timeoutMs: 20000 });
                    const all = await db.test_log_entries_by_loop.all<{ op: string; origin: string; source: string | null; signal: string | null; status_rx: number; rx: string }>({ loop_id: loopId });
                    const edit = all.find((r) => r.op === "edit");
                    assert.ok(edit && edit.status_rx < 300, `the child's write was admitted, got ${edit?.status_rx}: ${edit?.rx.slice(0, 200)}`);
                    // {§env-delta} — the child's model activity crossed, its
                    // runtime-private initialization never did.
                    const crossed = all.filter((r) => r.source === "session://counter");
                    assert.ok(crossed.some((r) => r.op === "edit"), "the child's EDIT crossed to the parent");
                    assert.deepEqual(crossed.filter((r) => /"init"/.test(String(r.signal))).map((r) => r.op), [], "no turn-0 initialization row of the child reached the parent");
                    const read = all.find((r) => r.op === "read" && r.origin === "model");
                    assert.ok(read, "the parent's READ was dispatched");
                    assert.equal(read.status_rx, 200, `the parent reads the child's file by bare path, got ${read.status_rx}: ${read.rx.slice(0, 220)}`);
                    assert.match(read.rx, /"content":"3"/, "the parent sees the child's content");
                    assert.equal(finalStatus, 200);
                    // {§message-arrival} {§env-delta}
                    const turns = await db.test_list_turns_in_loop.all<{ sequence: number; packet: string | null }>({ loop_id: loopId });
                    const observations = turns.flatMap(({ packet }) => (packet === null ? [] : logEntries(JSON.parse(packet)))
                        .filter((entry) => entry.source === "session://counter" && entry.origin === "_plurnk"));
                    const replies = observations.filter((entry) => entry.logPath.endsWith("/send") && entry.status === 200 && Array.isArray(entry.repliedTo));
                    const conclusions = observations.filter((entry) => entry.logPath.endsWith("/read") && entry.path === "ops://counter/1");
                    // {§message-completion}: the child's answer to its parent's own task arrives once, as the
                    // conclusion at the child's loop address.
                    assert.equal(new Set(conclusions.map(({ logPath: path }) => path)).size, 1, "one terminal observation");
                    assert.deepEqual(replies, [], "the answer is not delivered a second time as a reply");
                    assert.match(conclusions[0].body ?? "", /written/, "the conclusion carries what the child said");
                } finally { ws.close(); }
            });
        } finally { await rm(root, { recursive: true, force: true }); }
    });
}

// {§child-orientation} {§session-scheme} — a child is told whose child it is (#394): its packet
// carries a Parent Session pointer naming the parent, so it can address the parent's streams and
// space by name. The root session has no such section.
test("{§child-orientation} a child's packet names its parent session; the root's packet does not", async (approvalContext) => {
    serverProposals(approvalContext, "accept");
    const mock = new Mock({ contextWindow: 32768, responses: [
        makeMockResponse("await plurnk.work({\"target\":\"session://counter\",\"prompt\":\"Reply with the number 3.\"});\n\nawait plurnk.wait({\"text\":\"waiting\"});", 10),
        makeMockResponse("await plurnk.done({\"text\":\"3\"});", 10),
        makeMockResponse("await plurnk.done({\"text\":\"done\"});", 10),
    ] });
    await withDaemon(mock, async (db, _daemon, addr) => {
        const ws = await connect(addr);
        try {
            await rpcCall(ws, 1, "workspace.create", { name: "parent-pointer" });
            const workspaceId = 1;
            const { finalStatus, turnIds, modelSessionId } = await runLoopToTerminal(ws, 2, { prompt: "delegate" }, { timeoutMs: 20000 });
            assert.equal(finalStatus, 200);
            const childTurn = await db.test_first_packet_turn_by_session_name.get<{ id: number }>({ workspace_id: workspaceId, name: "counter" });
            assert.ok(childTurn, "the child ran a model turn");
            const childPacket = JSON.parse((await db.test_get_packet.get<{ packet: string }>({ id: childTurn.id }))!.packet);
            assert.ok(modelSessionId !== undefined);
            const parent = await db.session_get.get<{ name: string }>({ id: modelSessionId });
            assert.ok(parent !== undefined);
            // {§child-orientation} — the parent rides the Session identity block, never a separate section.
            const identity = JSON.parse(packetSection(childPacket, "session"));
            assert.equal(identity.parent, `session://${parent.name}`, "the child is told its actual parent's address");
            assert.equal(packetSection(childPacket, "parent-session"), "", "no Parent Session section exists");
            const rootPacket = JSON.parse((await db.test_get_packet.get<{ packet: string }>({ id: turnIds![turnIds!.length - 1] }))!.packet);
            assert.equal(JSON.parse(packetSection(rootPacket, "session")).parent, null, "a root session states parent: null rather than omitting it");
        } finally { ws.close(); }
    });
});
});

describe("session-pingpong", () => {
// {§session-scheme} ping/pong between a parent and the session it names: the first WORK creates the
// session and the parent parks on it; the child's answer wakes the parent; a second WORK to the same name is
// a message to the live session, not a second session and not a refusal; its answer wakes the parent again.








const parseOne = (input: string): PlurnkStatement => {
    const parsed = PlurnkParser.parseStatements(input, { executors: fixtureExecutors(input) });
    const item = parsed.items.find((x) => x.kind === "statement");
    if (item?.kind !== "statement") throw new Error(`no statement parsed from ${input}`);
    return item.statement;
};

test("{§session-scheme} ping/pong: WORK spawns a session once, then WORK to the same name messages it; both answers reach the parent", async (approvalContext) => {
    serverProposals(approvalContext, "accept");
    // Causality orders the queue: the child cannot run before the parent names it, and the parent cannot
    // resume before the child answers, so one Mock serves both sessions deterministically.
    const mock = new Mock({ contextWindow: 16384, responses: [
        makeMockResponse("await plurnk.work({\"target\":\"session://pong\",\"prompt\":\"ping 1\"});\n\nawait plurnk.wait({\"text\":\"awaiting pong\"});", 10),
        makeMockResponse("await plurnk.done({\"text\":\"pong 1\"});", 10),
        makeMockResponse("await plurnk.work({\"target\":\"session://pong\",\"prompt\":\"ping 2\"});\n\nawait plurnk.wait({\"text\":\"awaiting pong again\"});", 10),
        makeMockResponse("await plurnk.done({\"text\":\"pong 2\"});", 10),
        makeMockResponse("await plurnk.done({\"text\":\"heard pong 1 and pong 2\"});", 10),
    ] });
    await withDaemon(mock, async (db, _daemon, addr) => {
        const ws = await connect(addr);
        try {
            await rpcCall(ws, 1, "workspace.create", { name: "ping-pong" });
            const terminated = subscribeNotifications(ws, "xyz.plurnk.loop.terminated");
            const { finalStatus, modelSessionId, turnIds } = await runLoopToTerminal(ws, 2, { prompt: "play ping pong with a session named pong, twice" });
            assert.equal(finalStatus, 200, "the parent concluded after both answers");
            assert.equal(mock.remaining, 0, "every scripted turn ran, in causal order");
            const sessions = ((await rpcCall(ws, 3, "workspace.sessions", {})).result as { sessions: Array<{ id: number; name: string; origin: string }> }).sessions;
            const pong = sessions.filter((session) => session.name === "pong");
            assert.equal(pong.length, 1, "the second WORK addressed the existing session and created no second one");
            assert.equal(sessions.filter((session) => session.origin === "model").length, 2, "exactly the parent and pong");
            const childLoops = (await db.test_count_loops_by_session.get<{ n: number }>({ session_id: pong[0].id }))!.n;
            assert.equal(childLoops, 2, "the message woke pong as a second loop");
            const rows = await db.engine_render_log.all<{ op: string; status_rx: number; rx: string; attrs: string }>({ session_id: modelSessionId! });
            const works = rows.filter((row) => row.op === "work");
            assert.deepEqual(works.map((row) => row.status_rx), [200, 200], "both WORKs succeeded: one spawn, one message");
            assert.doesNotMatch(works[0].attrs, /"delivered":"message"/u, "the first WORK's receipt is a spawn");
            assert.match(works[1].attrs, /"delivered":"message"/u, "the second WORK's receipt says it was a message");
            const last = await db.test_get_packet.get<{ packet: string }>({ id: turnIds!.at(-1)! });
            assert.match(last!.packet, /\\"delivered\\":\\"message\\"/u, "the rendered packet receipt carries delivered: message");
            assert.match(last!.packet, /pong 1/u, "the parent's final packet carries the first answer");
            assert.match(last!.packet, /pong 2/u, "and the second");
            const pongEnded = await waitFor(
                () => (terminated() as Array<{ sessionId: number; result: { status: number } }>).filter((event) => event.sessionId === pong[0].id),
                (events) => events.length >= 2,
            );
            assert.deepEqual(pongEnded.map(({ result }) => result.status), [200, 200], "both of pong's loops concluded 200");
        } finally { ws.close(); }
    });
});

test("{§session-scheme} a held name: FORK is 409 naming the working forms, WORK with no body is the empty-prompt refusal", async (approvalContext) => {
    serverProposals(approvalContext, "accept");
    const mock = new Mock({ contextWindow: 16384, responses: [
        makeMockResponse("await plurnk.work({\"target\":\"session://pong\",\"prompt\":\"ping\"});\n\nawait plurnk.wait({\"text\":\"awaiting pong\"});", 10),
        makeMockResponse("await plurnk.done({\"text\":\"pong\"});", 10),
        makeMockResponse("await plurnk.done({\"text\":\"done\"});", 10),
    ] });
    await withDaemon(mock, async (db, daemon, addr) => {
        const ws = await connect(addr);
        try {
            const created = await rpcCall(ws, 1, "workspace.create", { name: "held-name" });
            const workspaceId = (created.result as { id: number }).id;
            const { finalStatus, modelSessionId } = await runLoopToTerminal(ws, 2, { prompt: "spawn pong and wait" });
            assert.equal(finalStatus, 200);
            const problemOf = (result: { status: number }): { type?: string; recovery?: string; session?: string } =>
                ((result as { problem?: { type?: string; recovery?: string; session?: string } }).problem ?? {});
            // The model's own operations after its loop concluded.
            const dispatch = (statement: string) => modelOperation(daemon, db, { workspaceId, sessionId: modelSessionId!, statement: parseOne(statement) });

            const fork = await dispatch("await plurnk.fork({\"target\":\"session://pong\",\"prompt\":\"branch it\"});");
            assert.equal(fork.status, 409, "a branch needs a name no session holds");
            assert.match(problemOf(fork).type ?? "", /session-name-conflict$/u);
            assert.equal(problemOf(fork).session, "pong");
            assert.equal(problemOf(fork).recovery, 'mcp({ server: "plurnk", tool: "send", aside: "...", arguments: { target: "session://pong", text: "..." } })', "the receipt names the canonical working form");

            const empty = await dispatch("await plurnk.work({\"target\":\"session://pong\",\"prompt\":\"\"});");
            assert.equal(empty.status, 422, "no body, no message");
            assert.match(problemOf(empty).type ?? "", /spawn-prompt-empty$/u);

            const loops = (await db.test_count_loops_by_session.get<{ n: number }>({ session_id: (await db.session_resolve_by_name.get<{ id: number }>({ workspace_id: workspaceId, name: "pong" }))!.id }))!.n;
            assert.equal(loops, 1, "none of the refusals delivered anything to pong");
            const sessions = ((await rpcCall(ws, 3, "workspace.sessions", {})).result as { sessions: Array<{ name: string }> }).sessions;
            assert.equal(sessions.filter((session) => session.name === "pong").length, 1, "and none created a session");
        } finally { ws.close(); }
    });
});
});

describe("session-spawn-target-validation", () => {
test("{§session-scheme}: a non-session target on WORK or FORK is refused and spawns nothing", async (approvalContext) => {
    serverProposals(approvalContext, "accept");
    const root = await mkdtemp(join(tmpdir(), "spawn-prompt-"));
    try {
        const mock = new Mock({ contextWindow: 16384, responses: [
            makeMockResponse("await plurnk.work({\"target\":\"missing.md\",\"prompt\":\"x\"});\n\nawait plurnk.work({\"target\":\"session://bad/path\",\"prompt\":\"x\"});\n\nawait plurnk.note({\"text\":\"tried\"});", 10),
            makeMockResponse("await plurnk.done({\"text\":\"giving up\"});", 10),
        ] });
        await withDaemon(mock, async (db, _daemon, addr) => {
            const ws = await connect(addr);
            try {
                await rpcCall(ws, 1, "workspace.create", { name: "spawn-prompt-missing", projectRoot: root });
                const { finalStatus, loopId, modelSessionId } = await runLoopToTerminal(ws, 2, { prompt: "delegate" }, { timeoutMs: 20000 });
                assert.equal(finalStatus, 200);
                const rows = await db.test_log_entries_by_loop.all<{ op: string; origin: string; status_rx: number; rx: string }>({ loop_id: loopId });
                const works = rows.filter((r) => r.op === "work" && r.origin === "model");
                assert.equal(works.length, 2);
                assert.equal(works[0].status_rx, 400, "a non-session target is refused");
                assert.equal(JSON.parse(works[0].rx).problem?.type, "https://problems.plurnk.xyz/scheme/session/control-address-invalid");
                assert.equal(works[1].status_rx, 400);
                assert.equal(JSON.parse(works[1].rx).problem?.type, "https://problems.plurnk.xyz/scheme/session/control-address-invalid", "a session:// path is still an address attempt");
                const children = await db.test_children_of_session.all<{ id: number; name: string }>({ session_id: modelSessionId! });
                assert.deepEqual(children, [], "nothing was spawned");
            } finally { ws.close(); }
        });
    } finally { await rm(root, { recursive: true, force: true }); }
});
});

describe("workspace-addresses", () => {
for (const origin of ["model", "client", "_plurnk"] as const) {
    test(`{§session-scheme}: ${origin} composes operations across explicit Session namespaces`, async () => {
        await using db = await openMigrated();
        const workspaceId = await insertWorkspace(db, `addresses-${crypto.randomUUID()}`);
        const sessionId = await insertSession(db, workspaceId, null, "alice");
        await insertSession(db, workspaceId, null, "bob");
        const loopId = await insertLoop(db, sessionId, 1);
        const turnId = origin === "model" ? await insertTurn(db, loopId, 1) : await insertOperationTurn(db, loopId, 1, origin);
        const engine = new Engine({ db, schemes: new SchemeRegistry() });
        let sequence = 0;
        const run = (source: string) => {
            const parsed = PlurnkParser.parseStatements(source, { executors: fixtureExecutors(source) });
            const item = parsed.items[0];
            assert.equal(item?.kind, "statement");
            if (item?.kind !== "statement") throw new Error("Expected one operation");
            return engine.dispatch({ workspaceId, sessionId, loopId, turnId, origin,
                sequence: ++sequence, statement: item.statement });
        };
        for (const name of ["alice", "bob", "unallocated", ""]) {
            const path = name === "" ? "workspace:///notes.md" : `session://${name}/notes.md`;
            const glob = name === "" ? "workspace:///*.md" : `session://${name}/*.md`;
            assert.equal((await run(`await plurnk.edit({"path":"${path}","content":"first\\nsecond"});`)).status, 201);
            assert.equal((await run(`await plurnk.read({"path":"${path}","range":"1,-1"});`)).content, "first\nsecond");
            assert.equal((await run(`await plurnk.find({"path":"${glob}"});`)).status, 200);
            assert.equal((await run(`await plurnk.edit({"path":"${path}","range":"2","content":"updated"});`)).status, 200);
        }
        assert.equal((await run('await plurnk.copy({"from":"session://alice/notes.md","to":"session://bob/copy.md"});')).status, 201);
        assert.equal((await run('await plurnk.move({"from":"session://bob/copy.md","to":"workspace:///moved.md"});')).status, 201);
        assert.equal((await run('await plurnk.read({"path":"workspace:///moved.md","range":"1,-1"});')).content, "first\nupdated");
        assert.equal((await run('await plurnk.read({"path":"session://bob/copy.md"});')).status, 404);
        assert.equal((await run('await plurnk.kill({"path":"session://bob/notes.md"});')).status, 200);
        assert.equal((await run('await plurnk.read({"path":"session://bob/notes.md"});')).status, 404);
        assert.equal((await run('await plurnk.edit({"path":"session://bob/nested/example.md","content":"ordinary scratch area"});')).status, 201);
        assert.equal((await run('await plurnk.read({"path":"session://bob/nested/example.md","range":"1,-1"});')).content, "ordinary scratch area");
        assert.equal((await run('await plurnk.read({"path":"session://missing/notes.md"});')).status, 404, "an absent namespace does not resolve through the calling session");
    });
}

test("{§session-initialization-entry}: shared reference maintenance does not broadcast into model histories", async () => {
    await using db = await openMigrated();
    const workspaceId = await insertWorkspace(db, "shared-doc-maintenance");
    const sessionId = await insertSession(db, workspaceId, null, "alice");
    const engine = new Engine({ db, schemes: new SchemeRegistry() });
    await LoopDocs.materialize(engine, db, workspaceId);
    const observations = await db.engine_pull_ambient_events.all<{ event_id: number | null }>({ workspace_id: workspaceId, session_id: sessionId });
    assert.deepEqual(observations.filter(({ event_id }) => event_id !== null), [], "background document maintenance is not model activity");
    const entries = await db.loop_docs_materialized.all({ workspace_id: workspaceId });
    assert.ok(entries.length > 0, "the actual reference tree was materialized");
});

test("{§execution-output-identity} {§session-scheme}: scratch remains workspace-local and deleting a session reaps only that workspace's session://<name>/* entries", async () => {
    await using db = await openMigrated();
    const engine = new Engine({ db, schemes: new SchemeRegistry() });
    const spaces = await Promise.all(["one", "two"].map(async (name) => {
        const workspaceId = await insertWorkspace(db, name);
        const sessionId = await insertSession(db, workspaceId, null, "reader");
        const loopId = await insertLoop(db, sessionId, 1);
        const turnId = await insertOperationTurn(db, loopId, 1, "client");
        let sequence = 0;
        return { workspaceId, run: (source: string) => {
            const item = PlurnkParser.parseStatements(source, { executors: fixtureExecutors(source) }).items[0];
            assert.ok(item?.kind === "statement");
            return engine.dispatch({ workspaceId, sessionId, loopId, turnId, origin: "client", sequence: ++sequence,
                statement: item.statement });
        } };
    }));
    const author = await insertSession(db, spaces[0].workspaceId, null, "author");
    assert.equal((await spaces[0].run('await plurnk.edit({"path":"session://author/note.md","content":"first workspace"});')).status, 201);
    assert.equal((await spaces[0].run('await plurnk.read({"path":"session://author/note.md"});')).content, "first workspace");
    const catalog = await spaces[0].run('await plurnk.find({"path":"session://author/*.md"});');
    assert.match(JSON.stringify(catalog.results), /session:\/\/author\/note\.md/);
    assert.equal((await spaces[1].run('await plurnk.read({"path":"session://author/note.md"});')).status, 404);
    assert.equal((await spaces[1].run('await plurnk.copy({"from":"session://author/note.md","to":"workspace:///copy.md"});')).status, 404);
    assert.equal((await spaces[1].run('await plurnk.read({"path":"workspace:///copy.md"});')).status, 404);
    assert.equal((await spaces[1].run('await plurnk.edit({"path":"session://author/note.md","content":"second workspace"});')).status, 201);
    await db.test_delete_session.run({ id: author });
    assert.equal((await spaces[0].run('await plurnk.read({"path":"session://author/note.md"});')).status, 404, "deleting author reaps session://author/* in spaces[0]");
    assert.equal((await spaces[1].run('await plurnk.read({"path":"session://author/note.md"});')).content, "second workspace", "spaces[1] session://author/* is untouched");
    assert.equal((await spaces[1].run('await plurnk.move({"from":"session://author/note.md","to":"workspace:///copy.md"});')).status, 201);
    assert.equal((await spaces[1].run('await plurnk.read({"path":"workspace:///copy.md"});')).content, "second workspace");
});

test("{§session-scheme} {§persona-discovery}: work and fork bind durable persona, forward spawn overrides, inherit persona on fork, and refuse missing personas, bad efforts, or options on existing sessions (#1521)", async () => {
    await using db = await openMigrated();
    const calls: Array<Record<string, unknown>> = [];
    const injectSession = async (args: Record<string, unknown>) => {
        calls.push(args);
        return { action: "enqueued_new_loop" as const, loopId: 1, message: "message://child/00" };
    };
    const engine = new Engine({
        db,
        schemes: new SchemeRegistry(),
        injectSession,
        resolvePersona: async (_workspaceId, personaName) =>
            personaName === "reviewer"
                ? {
                      name: "reviewer",
                      description: "Reviewer",
                      body: "Check invariants.",
                      source: "/personas/reviewer.md",
                      model: "fast",
                      effort: "medium",
                  }
                : personaName === "critic"
                  ? {
                        name: "critic",
                        description: "Critic",
                        body: "Challenge assumptions.",
                        source: "/personas/critic.md",
                    }
                  : null,
    });
    const workspaceId = await insertWorkspace(db, `persona-delegation-${crypto.randomUUID()}`);
    const sessionId = await insertSession(db, workspaceId);
    const loopId = await insertLoop(db, sessionId, 1, "go");
    const turnId = await insertTurn(db, loopId, 1, 102);

    const mkWork = (name: string, text: string) => ({
        op: "work" as const,
        aside: null,
        target: parsePath(`session://${name}`),
        lineMarker: null,
        body: text,
        position: { line: 1, column: 1 },
    });
    const mkFork = (name: string, text: string) => ({
        op: "fork" as const,
        aside: null,
        target: parsePath(`session://${name}`),
        lineMarker: null,
        body: text,
        position: { line: 1, column: 1 },
    });

    const missingPersona = await engine.dispatch({
        statement: { ...mkWork("ghost", "audit"), persona: "missing" },
        workspaceId, sessionId, loopId, turnId, sequence: 1, origin: "model",
    });
    assert.equal(missingPersona.status, 404);
    assert.equal(await db.session_resolve_by_name.get({ workspace_id: workspaceId, name: "ghost" }), undefined);

    const badEffort = await engine.dispatch({
        statement: { ...mkWork("ghost", "audit"), effort: "turbo" },
        workspaceId, sessionId, loopId, turnId, sequence: 2, origin: "model",
    });
    assert.equal(badEffort.status, 400);
    assert.equal(await db.session_resolve_by_name.get({ workspace_id: workspaceId, name: "ghost" }), undefined);

    const spawned = await engine.dispatch({
        statement: { ...mkWork("auditor", "audit auth"), persona: "reviewer", effort: "high" },
        workspaceId, sessionId, loopId, turnId, sequence: 3, origin: "model",
    });
    assert.equal(spawned.status, 200);
    const auditor = await db.envelope_get_session_by_name.get<{ id: number; persona: string | null }>({ workspace_id: workspaceId, name: "auditor" });
    assert.ok(auditor);
    assert.equal(auditor.persona, "reviewer");
    assert.deepEqual(calls.at(-1)?.spawnOverride, {
        model: "fast",
        explicitEffort: "high",
        personaEffort: "medium",
    });

    const existingWithOpts = await engine.dispatch({
        statement: { ...mkWork("auditor", "follow up"), persona: "critic" },
        workspaceId, sessionId, loopId, turnId, sequence: 4, origin: "model",
    });
    assert.equal(existingWithOpts.status, 409);

    const auditorLoop = await insertLoop(db, auditor.id, 1, "audit auth");
    const auditorTurn = await insertTurn(db, auditorLoop, 1, 102);
    const inheritedFork = await engine.dispatch({
        statement: mkFork("auditor-fork", "branch 1"),
        workspaceId, sessionId: auditor.id, loopId: auditorLoop, turnId: auditorTurn, sequence: 1, origin: "model",
    });
    assert.equal(inheritedFork.status, 200);
    const forkRow = await db.envelope_get_session_by_name.get<{ persona: string | null }>({ workspace_id: workspaceId, name: "auditor-fork" });
    assert.equal(forkRow?.persona, "reviewer", "fork inherits parent persona when omitted");

    const overriddenFork = await engine.dispatch({
        statement: { ...mkFork("auditor-critic", "branch 2"), persona: "critic" },
        workspaceId, sessionId: auditor.id, loopId: auditorLoop, turnId: auditorTurn, sequence: 2, origin: "model",
    });
    assert.equal(overriddenFork.status, 200);
    const criticRow = await db.envelope_get_session_by_name.get<{ persona: string | null }>({ workspace_id: workspaceId, name: "auditor-critic" });
    assert.equal(criticRow?.persona, "critic", "explicit persona on fork overrides inherited persona");
});

test("{§session-scheme} {§machine-processes}: cross-session donor fork (`from`) branches donor history and scratch under caller supervision, refusing absent or busy donors", async () => {
    await using db = await openMigrated();
    const calls: Array<Record<string, unknown>> = [];
    const injectSession = async (args: Record<string, unknown>) => {
        calls.push(args);
        return { action: "enqueued_new_loop" as const, loopId: 1, message: "message://child/00" };
    };
    const engine = new Engine({
        db,
        schemes: new SchemeRegistry(),
        injectSession,
        resolvePersona: async (_wsId, name) =>
            name === "scout-persona"
                ? { name: "scout-persona", description: "Scout", body: "Scout context.", source: "/personas/scout.md" }
                : null,
    });
    const workspaceId = await insertWorkspace(db, `donor-fork-${crypto.randomUUID()}`);
    const coordinatorId = await insertSession(db, workspaceId, null, "coordinator");
    const coordLoop = await insertLoop(db, coordinatorId, 1, "coordinate");
    const coordTurn = await insertTurn(db, coordLoop, 1, 102);

    const mkFork = (name: string, fromName: string, text: string) => ({
        headers: null,
        op: "fork" as const,
        aside: null,
        target: parsePath(`session://${name}`),
        from: parsePath(`session://${fromName}`),
        lineMarker: null,
        body: text,
        position: { line: 1, column: 1 },
    });

    const missingDonor = await engine.dispatch({
        statement: mkFork("spec-ghost", "missing", "analyze"),
        workspaceId, sessionId: coordinatorId, loopId: coordLoop, turnId: coordTurn, sequence: 1, origin: "model",
    });
    assert.equal(missingDonor.status, 404);
    assert.match(JSON.stringify(missingDonor), /fork-donor-not-found/);

    const scoutId = await insertSession(db, workspaceId, coordinatorId, "scout");
    await db.session_persona_update.get({ workspace_id: workspaceId, id: scoutId, persona: "scout-persona" });
    const scoutLoop = await insertLoop(db, scoutId, 1, "explore");
    const scoutTurn = await insertTurn(db, scoutLoop, 1, 102);
    await engine.dispatch({
        statement: {
            headers: null,
            op: "edit",
            aside: null,
            target: parsePath("session://scout/findings.md"),
            lineMarker: null,
            matcher: null,
            body: "curated scout findings",
            position: { line: 1, column: 1 },
        },
        workspaceId, sessionId: scoutId, loopId: scoutLoop, turnId: scoutTurn, sequence: 1, origin: "model",
    });

    const busyDonor = await engine.dispatch({
        statement: mkFork("spec-busy", "scout", "analyze"),
        workspaceId, sessionId: coordinatorId, loopId: coordLoop, turnId: coordTurn, sequence: 2, origin: "model",
    });
    assert.equal(busyDonor.status, 425);
    assert.match(JSON.stringify(busyDonor), /donor-busy/);

    await db.test_set_loop_status.run({ id: scoutLoop, status: 200, terminal_result: '{"status":200}' });

    const branched = await engine.dispatch({
        statement: mkFork("spec-a", "scout", "implement A"),
        workspaceId, sessionId: coordinatorId, loopId: coordLoop, turnId: coordTurn, sequence: 3, origin: "model",
    });
    assert.equal(branched.status, 200, JSON.stringify(branched));
    const specRow = await db.session_resolve_by_name.get<{ id: number }>({ workspace_id: workspaceId, name: "spec-a" });
    assert.ok(specRow);

    const provenance = await db.test_session_fork_provenance.get<{
        id: number;
        name: string;
        parent_session_id: number | null;
        fork_source_session_id: number | null;
        fork_through_log_entry_id: number | null;
        persona: string | null;
        model_route_id: number | null;
        effort: string | null;
    }>({ id: specRow.id });
    assert.deepEqual(
        { ...provenance },
        {
            id: specRow.id,
            name: "spec-a",
            parent_session_id: coordinatorId,
            fork_source_session_id: scoutId,
            fork_through_log_entry_id: null,
            persona: "scout-persona",
            model_route_id: null,
            effort: null,
        },
        "supervision stays under coordinator while history, scratch, and persona come from scout",
    );

    const specLog = await db.engine_render_log.all<{ op: string; pathname: string }>({ session_id: specRow.id });
    assert.deepEqual(specLog.map((r) => `${r.op}:${r.pathname}`), ["edit:/findings.md"]);

    const readScratch = await engine.dispatch({
        statement: {
            headers: null,
            op: "read",
            aside: null,
            target: parsePath("session://spec-a/findings.md"),
            lineMarker: { marks: [1, -1] },
            matcher: null,
            body: null,
            position: { line: 1, column: 1 },
        },
        workspaceId, sessionId: coordinatorId, loopId: coordLoop, turnId: coordTurn, sequence: 4, origin: "model",
    });
    assert.equal(readScratch.status, 200);
    assert.match(JSON.stringify(readScratch), /curated scout findings/);
    assert.equal(calls.length, 1);
});
});
