import test from "node:test";
import assert from "node:assert/strict";
import type { PlurnkStatement } from "@plurnk/plurnk-contracts";
import type { ProposalApplyRequest, SchemeCtx } from "@plurnk/plurnk-schemes";
import ProposalLifecycle from "./ProposalLifecycle.ts";
import SchemeRegistry from "./SchemeRegistry.ts";
import type { Db } from "./Db.ts";
import type ExecutorRegistry from "./ExecutorRegistry.ts";
import type NoticeChannel from "./NoticeChannel.ts";
import LiveSubscriptions from "./LiveSubscriptions.ts";
import { EditCollision } from "../content/index.ts";
import ClientInteractions from "./ClientInteractions.ts";
import EntryAddressBinding from "./EntryAddressBinding.ts";
import GracefulGateSuspendError from "./GracefulGateSuspendError.ts";

const lifecycleWithDb = (db: Db): ProposalLifecycle => new ProposalLifecycle({
    // oxlint-disable-next-line typescript/no-misused-spread -- a test seam: the statements are own properties of the database; one is replaced
    db: { ...db, proposal_record_decision: db.proposal_record_decision ?? { run: async () => ({ changes: 1 }) } } as Db,
    schemes: new SchemeRegistry(),
    notices: { push() {} } as unknown as NoticeChannel,
    notify: {},
    weigh: (text) => text.length,
    executors: () => undefined,
    loopSignal: () => undefined,
    liveSubscriptions: new LiveSubscriptions(),
    interactions: new ClientInteractions(db),
    entryAddresses: new EntryAddressBinding(),
});

test("{§proposal} proposal timeout rejects every explicit non-positive or non-finite value at its owner", (t) => {
    const prior = process.env.PLURNK_SERVICE_PROPOSAL_TIMEOUT_MS;
    t.after(() => {
        if (prior === undefined) delete process.env.PLURNK_SERVICE_PROPOSAL_TIMEOUT_MS;
        else process.env.PLURNK_SERVICE_PROPOSAL_TIMEOUT_MS = prior;
    });
    const lifecycle = lifecycleWithDb({} as Db);

    for (const raw of ["invalid", "0", "-1", "Infinity", "NaN", " "]) {
        process.env.PLURNK_SERVICE_PROPOSAL_TIMEOUT_MS = raw;
        assert.throws(
            () => lifecycle.awaitResolution(1),
            (error: unknown) => {
                assert.ok(error instanceof RangeError);
                assert.equal(
                    error.message,
                    `PLURNK_SERVICE_PROPOSAL_TIMEOUT_MS must be empty or a finite positive number of milliseconds; got ${JSON.stringify(raw)}`,
                );
                return true;
            },
        );
    }
});

// #769: the wait is deliberately untimed, but a cancelled loop is not a loop awaiting a decision.
test("{§proposal} a proposal wait ends with its loop, carrying the abort's own reason", async () => {
    const lifecycle = lifecycleWithDb({} as Db);

    for (const [reason, outcome] of [
        ["loop_timeout", "loop_timeout"],
        ["loop_forceful_termination", "loop_forceful_termination"],
        [undefined, "loop_cancelled"],
    ] as const) {
        const loop = new AbortController();
        const waiting = lifecycle.awaitResolution(1, loop.signal);
        assert.deepEqual(lifecycle.pendingIds(), [1], "the proposal is pending before the loop ends");
        loop.abort(reason);
        assert.deepEqual(await waiting, { decision: "cancel", outcome });
        assert.deepEqual(lifecycle.pendingIds(), [], "the waiter is released, not left registered");
    }
});

test("{§proposal} a proposal wait already outlived by its loop settles rather than parking", async () => {
    const lifecycle = lifecycleWithDb({} as Db);
    const loop = new AbortController();
    loop.abort("loop_timeout");
    assert.deepEqual(await lifecycle.awaitResolution(2, loop.signal), { decision: "cancel", outcome: "loop_timeout" });
});

test("{§proposal} a decided proposal keeps its decision when its loop later ends", async () => {
    const lifecycle = lifecycleWithDb({} as Db);
    const loop = new AbortController();
    const waiting = lifecycle.awaitResolution(3, loop.signal);
    lifecycle.resolve(3, { decision: "accept" });
    loop.abort("loop_timeout");
    assert.deepEqual(await waiting, { decision: "accept" });
});

test("{§proposal-projection} pending projection rejects malformed durable review material at its owner", async () => {
    const base = {
        logEntryId: 7,
        workspaceId: 11,
        sessionId: 12,
        loopId: 13,
        turnId: 14,
        op: "edit",
        scheme: "session",
        pathname: "/x",
        rx: JSON.stringify({ status: 202 }),
        attrs: "{}",
        owner: "test://primary",
        owner_tools: '["request_approval"]',
        turn_kind: "model",
    };
    const cases = [
        {
            row: { ...base, attrs: "[]" },
            error: /Pending proposal 7 has invalid attrs JSON/,
        },
        {
            row: { ...base, owner_tools: '[42]' },
            error: /SessionOwner/,
        },
    ];

    for (const { row, error } of cases) {
        const db = {
            proposal_get_pending: { get: async () => row },
        } as unknown as Db;
        const lifecycle = lifecycleWithDb(db);
        const waiting = lifecycle.awaitResolution(7);
        await assert.rejects(lifecycle.pending(7), error);
        lifecycle.resolve(7, { decision: "reject" });
        await waiting;
    }
});

test("{§proposal} sessionApply invokes a discovered scheme through the public proposal context", async () => {
    const schemes = new SchemeRegistry();
    await schemes.discoverExternal();
    const http = schemes.get("https") as {
        applyResolution?: (request: ProposalApplyRequest, ctx: SchemeCtx) => Promise<{ status: number; outcome?: string; body?: string }>;
    };
    let receivedContext: SchemeCtx | undefined;
    http.applyResolution = async (request, ctx) => {
        receivedContext = ctx;
        assert.deepEqual(request, {
            attrs: { operation: "publish" },
            headers: { Authorization: "secret" },
            remote: null,
            attachments: null,
            body: "accepted body",
        });
        assert.equal(ctx.workspaceId, 11);
        assert.equal(typeof ctx.entries.read, "function");
        return { status: 200, outcome: "published", body: "landed body" };
    };

    const db = {
        envelope_get_session_by_name: { get: async (args: { workspace_id: number; name: string }) => {
            assert.deepEqual(args, { workspace_id: 11, name: "commons" });
            return { id: 15 };
        } },
    } as unknown as Db;
    const lifecycle = new ProposalLifecycle({
        db,
        schemes,
        notices: { push() {} } as unknown as NoticeChannel,
        notify: {},
        weigh: (text) => text.length,
        executors: () => undefined as ExecutorRegistry | undefined,
        loopSignal: () => undefined,
        liveSubscriptions: new LiveSubscriptions(),
        interactions: new ClientInteractions({} as Db),
        entryAddresses: new EntryAddressBinding(),
    });
    const statement = {
        op: "edit",
        aside: null,
        headers: { Authorization: "secret" },
        target: {
            kind: "url",
            raw: "https://example.test/article",
            scheme: "https",
            username: null,
            password: null,
            hostname: "example.test",
            port: null,
            pathname: "/article",
            query: null,
            fragment: null,
        },
        lineMarker: null,
        matcher: null,
        body: "proposed body",
        position: { line: 1, column: 1 },
    } as PlurnkStatement;

    const resolution = await lifecycle.sessionApply(
        statement,
        { status: 202, attrs: { operation: "publish" } },
        { decision: "accept", body: "accepted body" },
        { workspaceId: 11, sessionId: 12, loopId: 13, turnId: 14 },
    );

    assert.ok(receivedContext);
    assert.deepEqual(resolution, {
        resolution: {
            decision: "accept",
            body: "landed body",
            outcome: "published",
        },
        applied: {
            status: 200,
            outcome: "published",
            body: "landed body",
        },
    });
});

test("{§proposal} applyResolution preserves an accepted scheme's failed result and durable occurrence", async () => {
    let persisted: {
        id: number;
        state: string;
        outcome: string | null;
        status_rx: number;
        rx: string;
        weight: number;
    } | undefined;
    const db = {
        engine_log_entry_coordinate: {
            get: async () => ({
                loop_seq: 2,
                turn_seq: 3,
                sequence: 4,
                op: "edit",
                attrs: "{}",
                tx: JSON.stringify({ op: "edit", body: "stale proposal body" }),
                mimetype_tx: "application/json",
                mimetype_rx: "application/json",
            }),
        },
        engine_resolve_log_entry: {
            run: async (input: typeof persisted) => {
                persisted = input;
                return { changes: 1 };
            },
        },
    } as unknown as Db;
    const lifecycle = lifecycleWithDb(db);
    const applied = EditCollision.result("notes.md", { outcome: "edit_collision" });

    const result = await lifecycle.applyResolution(41, {
        resolution: { decision: "accept" },
        applied,
    });

    assert.equal(result, applied, "the applying scheme's exact result remains authoritative");
    assert.deepEqual(result.problem, {
        type: "https://problems.plurnk.xyz/engine/edit/edit-collision",
        title: "Edit collision",
        status: 409,
        detail: "edit collided with the current resource state.",
        target: "notes.md",
        recovery: "read the target again before selecting current coordinates.",
        retryable: false,
        instance: "log:///2/3/4/edit",
    });
    assert.equal(persisted?.status_rx, 409);
    assert.equal(persisted?.state, "failed");
    assert.equal(persisted?.outcome, "edit_collision");
    assert.equal(persisted?.weight, 0, "the bodyless collision replaces any proposed-body weight");
    assert.deepEqual(JSON.parse(persisted.rx), result);
});

test("{§proposal}: an accepted scheme's successful application status remains authoritative", async () => {
    let persisted: {
        id: number;
        state: string;
        outcome: string | null;
        status_rx: number;
        rx: string;
        weight: number;
    } | undefined;
    const db = {
        engine_log_entry_coordinate: {
            get: async () => ({
                loop_seq: 2,
                turn_seq: 3,
                sequence: 4,
                op: "sh", attrs: "{}",
                tx: JSON.stringify({ runtime: "sh", body: "long task" }),
                mimetype_tx: "application/json",
                mimetype_rx: "application/json",
            }),
        },
        engine_resolve_log_entry: {
            run: async (input: typeof persisted) => {
                persisted = input;
                return { changes: 1 };
            },
        },
    } as unknown as Db;
    const lifecycle = lifecycleWithDb(db);

    const result = await lifecycle.applyResolution(41, {
        resolution: {
            decision: "accept",
            outcome: "queued",
            result: { executionsAhead: 2, concurrency: 2 },
        },
        applied: {
            status: 202,
            outcome: "queued",
            result: { executionsAhead: 2, concurrency: 2 },
        },
    });

    assert.deepEqual(result, {
        status: 202,
        executionsAhead: 2,
        concurrency: 2,
        outcome: "queued",
    });
    assert.equal(persisted?.status_rx, 202);
    assert.equal(persisted?.state, "resolved", "accepted queued work is resolved, not a pending proposal");
    assert.equal(persisted?.outcome, "queued");
});

test("{§methods} applyResolution rejects projected fields that could override the operation result contract", async () => {
    const lifecycle = lifecycleWithDb({} as Db);

    await assert.rejects(
        lifecycle.applyResolution(41, {
            resolution: {
                decision: "accept",
                result: { status: 500 },
            },
        }),
        /cannot override reserved operation result field 'status'/,
    );
});

test("{§proposal-projection} {§proposal-disposition}: scope='always' persists standing workspace permissions for allow_always and reject_always", async () => {
    let settingsJson = JSON.stringify({});
    const decisions: Array<{ log_entry_id: number; decision: string; outcome: string | null }> = [];
    const baseRow = {
        logEntryId: 101,
        workspaceId: 11,
        sessionId: 12,
        session: "user",
        loopId: 13,
        turnId: 14,
        loopSeq: 1,
        turnSeq: 1,
        sequence: 1,
        op: "sh",
        signal: null,
        scheme: "exec",
        hostname: null,
        port: null,
        pathname: "/1/1/1/sh",
        query: null,
        rx: JSON.stringify({ status: 202, body: "[sh] echo hello" }),
        attrs: JSON.stringify({ runtime: "sh", body: "echo hello", cwd: "/work" }),
        owner: "acp://operator",
        owner_tools: JSON.stringify(["request_approval"]),
        owner_interactive: 1,
        turn_kind: "model",
        turn_producer: "model",
        project_root: "/work",
    };
    const db = {
        proposal_get_pending: {
            get: async ({ log_entry_id }: { log_entry_id: number }) => ({
                ...baseRow,
                logEntryId: log_entry_id,
                workspace_settings: settingsJson,
            }),
        },
        workspace_get_settings: {
            get: async () => ({ settings: settingsJson }),
        },
        workspace_permissions_update: {
            run: async ({ permissions }: { workspace_id: number; permissions: string }) => {
                settingsJson = JSON.stringify({ permissions: JSON.parse(permissions) as unknown });
                return { changes: 1 };
            },
        },
        proposal_record_decision: {
            run: async (row: { log_entry_id: number; decision: string; outcome: string | null }) => {
                decisions.push(row);
                return { changes: 1 };
            },
        },
    } as unknown as Db;

    const lifecycle = lifecycleWithDb(db);

    // 1. First proposal requires review and carries command subject without selector
    const wait1 = lifecycle.awaitResolution(101);
    const pending1 = await lifecycle.pending(101);
    assert.ok(pending1);
    assert.deepEqual(pending1.disposition, { decision: "review" });
    assert.equal("selector" in pending1, false);
    assert.deepEqual(pending1.subject, {
        type: "command",
        command: "echo hello",
        cwd: "/work",
    });

    // Resolve with allow_always (decision: accept, scope: always)
    await lifecycle.resolve(101, { decision: "accept", scope: "always" }, "acp://operator");
    const res1 = await wait1;
    assert.equal(res1.outcome, "allow_always");
    assert.equal(decisions[0]?.outcome, "allow_always");
    assert.deepEqual(JSON.parse(settingsJson), {
        permissions: { "runtime:sh": "allow_always" },
    });

    // 2. Subsequent matching proposal in the same workspace settles via allow_always
    const wait2 = lifecycle.awaitResolution(102);
    const pending2 = await lifecycle.pending(102);
    assert.ok(pending2);
    assert.deepEqual(pending2.disposition, { decision: "accept", outcome: "allow_always" });
    lifecycle.settleOwned(pending2);
    const res2 = await wait2;
    assert.deepEqual(res2, { decision: "accept", outcome: "allow_always" });

    // 3. Reject with scope: always replaces standing permission with reject_always
    const wait3 = lifecycle.awaitResolution(103);
    await lifecycle.pending(103);
    await lifecycle.resolve(103, { decision: "reject", scope: "always" }, "acp://operator");
    const res3 = await wait3;
    assert.equal(res3.outcome, "reject_always");
    assert.deepEqual(JSON.parse(settingsJson), {
        permissions: { "runtime:sh": "reject_always" },
    });

    // 4. Subsequent matching proposal in the same workspace settles via reject_always
    const wait4 = lifecycle.awaitResolution(104);
    const pending4 = await lifecycle.pending(104);
    assert.ok(pending4);
    assert.deepEqual(pending4.disposition, { decision: "reject", outcome: "reject_always" });
    lifecycle.settleOwned(pending4);
    const res4 = await wait4;
    assert.deepEqual(res4, { decision: "reject", outcome: "reject_always" });
});

test("{§proposal-projection} tool_call subject omits locations when canonicalized target pathname is empty", async () => {
    const db = {
        proposal_get_pending: {
            get: async () => ({
                logEntryId: 201,
                workspaceId: 11,
                sessionId: 12,
                session: "main",
                loopId: 13,
                turnId: 14,
                loopSeq: 1,
                turnSeq: 1,
                sequence: 1,
                op: "js",
                signal: null,
                scheme: null,
                hostname: null,
                port: null,
                pathname: "",
                query: null,
                rx: JSON.stringify({ status: 202, body: "[js] report.mjs" }),
                attrs: JSON.stringify({ runtime: "js", body: "report.mjs", effect: "host" }),
                owner: "test://primary",
                owner_tools: "[]",
                owner_interactive: 0,
                turn_kind: "model",
                turn_producer: "model",
                project_root: "/work",
                workspace_settings: "{}",
            }),
        },
    } as unknown as Db;
    const lifecycle = lifecycleWithDb(db);
    const waiting = lifecycle.awaitResolution(201);
    const pending = await lifecycle.pending(201);
    assert.ok(pending);
    assert.deepEqual(pending.subject, {
        type: "tool_call",
        kind: "execute",
        title: "js",
    });
    lifecycle.resolve(201, { decision: "reject" });
    await waiting;
});

test("{§proposal-projection} tool_call subject builds context-bounded unified diffs for modifications, creation, and deletion", async () => {
    const lines = Array.from({ length: 12 }, (_, i) => `line-${i + 1}`);
    const modified = [...lines];
    modified[0] = "LINE-1";
    modified[11] = "LINE-12";

    const cases = [
        {
            id: 301,
            pathname: "/src/app.ts",
            original: `${lines.join("\n")}\n`,
            patched: `${modified.join("\n")}\n`,
            expectedPath: "/src/app.ts",
            expectedPatch: [
                "--- a/src/app.ts",
                "+++ b/src/app.ts",
                "@@ -1,4 +1,4 @@",
                "-line-1",
                "+LINE-1",
                " line-2",
                " line-3",
                " line-4",
                "@@ -9,4 +9,4 @@",
                " line-9",
                " line-10",
                " line-11",
                "-line-12",
                "+LINE-12",
            ].join("\n"),
        },
        {
            id: 302,
            pathname: "notes/new.md",
            original: "",
            patched: "alpha\nbeta\n",
            expectedPath: "notes/new.md",
            expectedPatch: [
                "--- a/notes/new.md",
                "+++ b/notes/new.md",
                "@@ -0,0 +1,2 @@",
                "+alpha",
                "+beta",
            ].join("\n"),
        },
        {
            id: 303,
            pathname: "notes/old.md",
            original: "alpha\nbeta\n",
            patched: "",
            expectedPath: "notes/old.md",
            expectedPatch: [
                "--- a/notes/old.md",
                "+++ b/notes/old.md",
                "@@ -1,2 +0,0 @@",
                "-alpha",
                "-beta",
            ].join("\n"),
        },
    ];

    for (const c of cases) {
        const db = {
            proposal_get_pending: {
                get: async () => ({
                    logEntryId: c.id,
                    workspaceId: 11,
                    sessionId: 12,
                    session: "main",
                    loopId: 13,
                    turnId: 14,
                    loopSeq: 1,
                    turnSeq: 1,
                    sequence: 1,
                    op: "edit",
                    signal: null,
                    scheme: "file",
                    hostname: null,
                    port: null,
                    pathname: c.pathname,
                    query: null,
                    rx: JSON.stringify({ status: 202, body: "proposed edit" }),
                    attrs: JSON.stringify({
                        path: c.pathname,
                        original: c.original,
                        patched: c.patched,
                    }),
                    owner: "acp://operator",
                    owner_tools: JSON.stringify(["request_approval"]),
                    owner_interactive: 1,
                    turn_kind: "model",
                    turn_producer: "model",
                    project_root: "/work",
                    workspace_settings: "{}",
                }),
            },
        } as unknown as Db;
        const lifecycle = lifecycleWithDb(db);
        const waiting = lifecycle.awaitResolution(c.id);
        const pending = await lifecycle.pending(c.id);
        assert.ok(pending);
        assert.deepEqual(pending.subject, {
            type: "tool_call",
            kind: "edit",
            title: `edit (${c.expectedPath})`,
            locations: [{ path: c.expectedPath }],
            diff: {
                path: c.expectedPath,
                patch: c.expectedPatch,
            },
        });
        lifecycle.resolve(c.id, { decision: "reject" });
        await waiting;
    }
});

test("{§proposal} {§session-causal-admission} list withholds mid-preparation waiters and awaitPreparations settles before graceful shutdown suspends review gates", async () => {
    let releaseRow!: () => void;
    const rowGate = new Promise<void>((resolve) => {
        releaseRow = resolve;
    });
    const row = {
        logEntryId: 301,
        workspaceId: 7,
        sessionId: 8,
        session: "reviewer",
        loopId: 9,
        turnId: 10,
        loopSeq: 1,
        turnSeq: 1,
        sequence: 1,
        op: "edit",
        signal: null,
        scheme: "file",
        hostname: null,
        port: null,
        pathname: "a.txt",
        query: null,
        rx: JSON.stringify({ status: 202, body: "proposed edit" }),
        attrs: JSON.stringify({ path: "a.txt", original: "", patched: "alpha" }),
        owner: "acp://operator",
        owner_tools: JSON.stringify(["request_approval"]),
        owner_interactive: 1,
        turn_kind: "model",
        turn_producer: "model",
        project_root: "/work",
        workspace_settings: "{}",
        workspace_proposal_policy: "review",
    };
    const db = {
        proposal_get_pending: {
            get: async () => {
                await rowGate;
                return row;
            },
        },
        proposal_list_pending: {
            all: async () => [row],
        },
    } as unknown as Db;

    const lifecycle = lifecycleWithDb(db);
    const waiting = lifecycle.awaitResolution(301);
    const preparing = lifecycle.preparePending(301);

    // Before preparePending finishes reading & notifying, list() must not prematurely expose the unannounced waiter.
    assert.deepEqual(await lifecycle.list(7), []);

    releaseRow();
    await lifecycle.awaitPreparations();
    await preparing;

    const listed = await lifecycle.list(7);
    assert.equal(listed.length, 1);
    assert.equal(listed[0]?.logEntryId, 301);

    const suspendedSessionIds = lifecycle.suspendForShutdown();
    assert.deepEqual(suspendedSessionIds, [8]);
    await assert.rejects(waiting, GracefulGateSuspendError);
});

test("{§proposal} preparePending releases tracking on error or missing waiter so awaitPreparations never stalls", async () => {
    const db = {
        proposal_get_pending: {
            get: async () => {
                throw new Error("simulated db failure");
            },
        },
    } as unknown as Db;
    const lifecycle = lifecycleWithDb(db);

    // 1. No waiter registered -> preparePending no-ops cleanly.
    await lifecycle.preparePending(999);
    await lifecycle.awaitPreparations();

    // 2. Waiter registered, DB lookup fails -> preparePending rejects AND removes itself so awaitPreparations settles.
    const waiting = lifecycle.awaitResolution(998);
    const failedPrep = lifecycle.preparePending(998);
    await lifecycle.awaitPreparations();
    await assert.rejects(failedPrep, /simulated db failure/);

    lifecycle.cancelAll("loop_cancelled");
    const res = await waiting;
    assert.equal(res.decision, "cancel");
});
