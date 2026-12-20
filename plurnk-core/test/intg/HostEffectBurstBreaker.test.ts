import test, { describe, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { isRecord, type EditStatement, type Notice, type OperationResult, type ProposalProjection } from "@plurnk/plurnk-contracts";
import type { ProposalApplyRequest, ResolvedEditStatement } from "@plurnk/plurnk-schemes";
import type { Db } from "../../src/sql/Db.ts";
import Engine from "../../src/loop/Engine.ts";
import ProposalLifecycle from "../../src/loop/ProposalLifecycle.ts";
import SchemeRegistry from "../../src/schemes/SchemeRegistry.ts";
import type { SchemeManifest } from "../../src/schemes/scheme-types.ts";
import WorkspaceConfig from "../../src/config/WorkspaceConfig.ts";
import WorkspaceSettings from "../../src/config/workspace-settings.ts";
import { ownSession, serverProposals, TEST_OWNER } from "./_approval.ts";
import { insertLoop, insertOperationTurn, insertSession, insertTurn, insertWorkspace, openMigrated } from "./_db.ts";

describe("HostEffectBurstBreaker", () => {
class HostProposingScheme {
    appliedPaths: string[] = [];

    static manifest: SchemeManifest = {
        name: "host-burst-test",
        channels: {},
        defaultChannel: "body",
        category: "data",
        writableBy: ["model", "client"],
        volatile: false,
        modelVisible: true,
    };

    async editBatch(statements: readonly ResolvedEditStatement[]): Promise<{ status: number; attrs: object; body: string }> {
        const target = statements[0]?.target ?? null;
        const pathname = target !== null && target.kind === "url" ? target.pathname : "";
        return {
            status: 202,
            body: `mutate ${pathname}`,
            attrs: { effect: "host", path: pathname },
        };
    }

    async applyResolution(request: ProposalApplyRequest): Promise<{ status: number }> {
        const path = isRecord(request.attrs) && typeof request.attrs.path === "string" ? request.attrs.path : "";
        this.appliedPaths.push(path);
        return { status: 200 };
    }
}

const hostStmt = (pathname: string): EditStatement => ({
    headers: null,
    op: "edit",
    aside: null,
    target: {
        kind: "url",
        raw: `host-burst-test://${pathname}`,
        scheme: "host-burst-test",
        username: null,
        password: null,
        hostname: null,
        port: null,
        pathname,
        query: null,
        fragment: null,
    },
    lineMarker: null,
    body: "payload",
    matcher: null,
    position: { line: 1, column: 1 },
});

const withBurstEnv = (
    t: TestContext,
    overrides: Readonly<Record<string, string | undefined>>,
): void => {
    const previous = new Map<string, string | undefined>();
    for (const [key, value] of Object.entries(overrides)) {
        previous.set(key, process.env[key]);
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
    }
    t.after(() => {
        for (const [key, value] of previous) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
    });
};

const deferred = <T>(): { promise: Promise<T>; resolve: (value: T) => void } => {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((res) => { resolve = res; });
    return { promise, resolve };
};

const waitPendingProposal = async (
    engine: Engine,
    workspaceId: number,
    idPromise: Promise<number>,
): Promise<{ readonly logEntryId: number; readonly proposal: ProposalProjection }> => {
    const logEntryId = await idPromise;
    for (let i = 0; i < 100; i += 1) {
        const list = await engine.pendingProposals(workspaceId);
        const found = list.find((item) => item.logEntryId === logEntryId);
        if (found !== undefined) return { logEntryId, proposal: found };
        await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error(`Timed out waiting for pending review proposal ${logEntryId}`);
};

const setupWorkspace = async (
    db: Db,
    options: { readonly reviewCapable?: boolean; readonly noticeSink?: Notice[] } = {},
) => {
    const scheme = new HostProposingScheme();
    const schemes = new SchemeRegistry();
    schemes.register("host-burst-test", scheme);
    const engine = new Engine({
        db,
        schemes,
        ...(options.noticeSink === undefined
            ? {}
            : { noticeNotify: (_wsId, payload) => { options.noticeSink!.push(payload.notice); } }),
    });
    const workspaceId = await insertWorkspace(db, `burst-${crypto.randomUUID()}`);
    const sessionId = await insertSession(db, workspaceId);
    await ownSession(
        db,
        workspaceId,
        sessionId,
        options.reviewCapable === false ? [] : ["request_approval"],
    );
    const loopId = await insertLoop(db, sessionId, 1, "burst matrix");
    const turnId = await insertTurn(db, loopId, 1, 102);
    return { engine, scheme, schemes, workspaceId, sessionId, loopId, turnId };
};

for (const mode of ["proposals_accept", "effect_host_accept", "standing_allow_always"] as const) {
    test(`{§proposal-disposition}: ${mode} suspends automatic approval to human review on MAX+1 and resets on human resolution`, async (t) => {
        withBurstEnv(t, {
            PLURNK_SERVICE_HOST_EFFECT_BURST_MAX: "2",
            PLURNK_SERVICE_HOST_EFFECT_BURST_WINDOW_SEC: "60",
            PLURNK_SERVICE_HOST_EFFECT_BURST_RESET_SEC: "86400",
            PLURNK_SERVICE_PROPOSALS: mode === "proposals_accept" ? "accept" : "review",
            PLURNK_SERVICE_EFFECT_HOST: mode === "effect_host_accept" ? "accept" : "review",
        });
        const db = await openMigrated();
        try {
            const notices: Notice[] = [];
            const ctx = await setupWorkspace(db, { reviewCapable: true, noticeSink: notices });
            let seq = 1;

            if (mode === "standing_allow_always") {
                // Establish standing allow_always through an explicit human approval (does not count as autonomous burst).
                const seedDeferred = deferred<number>();
                const seedDispatch = ctx.engine.dispatch({
                    statement: hostStmt("/seed"),
                    workspaceId: ctx.workspaceId,
                    sessionId: ctx.sessionId,
                    loopId: ctx.loopId,
                    turnId: ctx.turnId,
                    sequence: seq++,
                    origin: "model",
                    onDispatch: (id) => { seedDeferred.resolve(id); },
                });
                const { logEntryId: seedId } = await waitPendingProposal(ctx.engine, ctx.workspaceId, seedDeferred.promise);
                await ctx.engine.resolveProposal(seedId, { decision: "accept", scope: "always" }, TEST_OWNER);
                assert.equal((await seedDispatch).status, 200);
            }

            // 2 autonomous host operations execute within the window without human intervention.
            for (const path of ["/auto-1", "/auto-2"]) {
                const res = await ctx.engine.dispatch({
                    statement: hostStmt(path),
                    workspaceId: ctx.workspaceId,
                    sessionId: ctx.sessionId,
                    loopId: ctx.loopId,
                    turnId: ctx.turnId,
                    sequence: seq++,
                    origin: "model",
                });
                assert.equal(res.status, 200);
            }
            assert.equal(notices.filter((n) => n.kind === "host_effect_burst_tripped").length, 0);

            // Operation MAX+1 trips the breaker and pauses in human review instead of auto-executing!
            const heldDeferred = deferred<number>();
            let heldSettled = false;
            const heldPromise = ctx.engine.dispatch({
                statement: hostStmt("/auto-3-held"),
                workspaceId: ctx.workspaceId,
                sessionId: ctx.sessionId,
                loopId: ctx.loopId,
                turnId: ctx.turnId,
                sequence: seq++,
                origin: "model",
                onDispatch: (id) => { heldDeferred.resolve(id); },
            }).then((res) => {
                heldSettled = true;
                return res;
            });

            const { logEntryId: heldId, proposal: pending } = await waitPendingProposal(ctx.engine, ctx.workspaceId, heldDeferred.promise);
            assert.deepEqual(pending.disposition, { decision: "review" });
            assert.equal(heldSettled, false);
            assert.equal(ctx.scheme.appliedPaths.includes("/auto-3-held"), false);
            assert.equal(notices.filter((n) => n.kind === "host_effect_burst_tripped").length, 1);
            const settingsTripped = await WorkspaceSettings.read(db, ctx.workspaceId);
            assert.notEqual(settingsTripped.hostBurstTrippedUntil, null);

            // Client-origin operations remain unaffected while model burst lockout is active.
            const clientTurnId = await insertOperationTurn(db, ctx.loopId, 2, "client", 102);
            const clientRes = await ctx.engine.dispatch({
                statement: hostStmt("/client-direct"),
                workspaceId: ctx.workspaceId,
                sessionId: ctx.sessionId,
                loopId: ctx.loopId,
                turnId: clientTurnId,
                sequence: 1,
                origin: "client",
            });
            assert.equal(clientRes.status, 200);

            // Explicit human resolution clears the temporary lockout and settles the held proposal.
            await ctx.engine.resolveProposal(heldId, { decision: "accept" }, TEST_OWNER);
            const heldResult = await heldPromise;
            assert.equal(heldResult.status, 200);
            const settingsCleared = await WorkspaceSettings.read(db, ctx.workspaceId);
            assert.equal(settingsCleared.hostBurstTrippedUntil, null);

            // Subsequent autonomous call can run again under the freshly reset window.
            const resumed = await ctx.engine.dispatch({
                statement: hostStmt("/auto-after-reset"),
                workspaceId: ctx.workspaceId,
                sessionId: ctx.sessionId,
                loopId: ctx.loopId,
                turnId: ctx.turnId,
                sequence: seq++,
                origin: "model",
            });
            assert.equal(resumed.status, 200);
        } finally {
            await db.close();
        }
    });
}

test("{§proposal-disposition}: unattended sessions reject MAX+1 with host_effect_burst_exceeded, survive reload during lockout, and recover after reset TTL without executing the blocked operation", async (t) => {
    withBurstEnv(t, {
        PLURNK_SERVICE_HOST_EFFECT_BURST_MAX: "1",
        PLURNK_SERVICE_HOST_EFFECT_BURST_WINDOW_SEC: "60",
        PLURNK_SERVICE_HOST_EFFECT_BURST_RESET_SEC: "1",
        PLURNK_SERVICE_PROPOSALS: "accept",
        PLURNK_SERVICE_EFFECT_HOST: "review",
    });
    const db = await openMigrated();
    try {
        const ctx = await setupWorkspace(db, { reviewCapable: false });

        // First call succeeds automatically.
        const first = await ctx.engine.dispatch({
            statement: hostStmt("/unattended-1"),
            workspaceId: ctx.workspaceId,
            sessionId: ctx.sessionId,
            loopId: ctx.loopId,
            turnId: ctx.turnId,
            sequence: 1,
            origin: "model",
        });
        assert.equal(first.status, 200);

        // Second call trips the breaker and rejects immediately because owner has no request_approval channel.
        const blocked = await ctx.engine.dispatch({
            statement: hostStmt("/unattended-2"),
            workspaceId: ctx.workspaceId,
            sessionId: ctx.sessionId,
            loopId: ctx.loopId,
            turnId: ctx.turnId,
            sequence: 2,
            origin: "model",
        }) as OperationResult;
        assert.equal(blocked.status, 400);
        assert.equal(blocked.outcome, "host_effect_burst_exceeded");
        assert.equal(blocked.problem?.retryable, false);
        assert.match(blocked.problem?.detail ?? "", /automatic host-effect approval is suspended/u);
        assert.equal(ctx.scheme.appliedPaths.includes("/unattended-2"), false);

        // Fresh Engine on the same DB sees the persisted lockout before the 1s reset TTL expires.
        const reloadedEngine = new Engine({ db, schemes: ctx.schemes });
        const stillBlocked = await reloadedEngine.dispatch({
            statement: hostStmt("/unattended-3"),
            workspaceId: ctx.workspaceId,
            sessionId: ctx.sessionId,
            loopId: ctx.loopId,
            turnId: ctx.turnId,
            sequence: 3,
            origin: "model",
        }) as OperationResult;
        assert.equal(stillBlocked.status, 400);
        assert.equal(stillBlocked.outcome, "host_effect_burst_exceeded");

        // Wait past the 1s reset TTL: blocked operations /unattended-2 and /unattended-3 NEVER executed,
        // while a new operation can now try again!
        await new Promise((resolve) => setTimeout(resolve, 1_150));
        assert.deepEqual(ctx.scheme.appliedPaths, ["/unattended-1"], "previously blocked calls never execute after reset expiry");

        const retriedAfterExpiry = await reloadedEngine.dispatch({
            statement: hostStmt("/unattended-after-expiry"),
            workspaceId: ctx.workspaceId,
            sessionId: ctx.sessionId,
            loopId: ctx.loopId,
            turnId: ctx.turnId,
            sequence: 4,
            origin: "model",
        });
        assert.equal(retriedAfterExpiry.status, 200);
        assert.deepEqual(ctx.scheme.appliedPaths, ["/unattended-1", "/unattended-after-expiry"]);
        assert.equal((await WorkspaceSettings.read(db, ctx.workspaceId)).hostBurstTrippedUntil, null);
    } finally {
        await db.close();
    }
});

test("{§proposal-disposition} {§operator-config-workspace-settings}: human reject_always confirms a permanent block even under accept policies and workspace ceiling tightens burst max", async (t) => {
    serverProposals(t, "accept");
    withBurstEnv(t, {
        PLURNK_SERVICE_HOST_EFFECT_BURST_MAX: "-1",
        PLURNK_SERVICE_HOST_EFFECT_BURST_WINDOW_SEC: "60",
        PLURNK_SERVICE_HOST_EFFECT_BURST_RESET_SEC: "1",
        PLURNK_SERVICE_EFFECT_HOST: "accept",
    });
    const db = await openMigrated();
    try {
        const ctx = await setupWorkspace(db, { reviewCapable: true });
        // Workspace tightens daemon's -1 (disabled) ceiling to 1!
        await WorkspaceConfig.put(db, ctx.workspaceId, "PLURNK_SERVICE_HOST_EFFECT_BURST_MAX", "1");

        const first = await ctx.engine.dispatch({
            statement: hostStmt("/ws-1"),
            workspaceId: ctx.workspaceId,
            sessionId: ctx.sessionId,
            loopId: ctx.loopId,
            turnId: ctx.turnId,
            sequence: 1,
            origin: "model",
        });
        assert.equal(first.status, 200);

        // Second call trips workspace ceiling of 1 and pauses in review.
        const heldDeferred = deferred<number>();
        const heldPromise = ctx.engine.dispatch({
            statement: hostStmt("/ws-2"),
            workspaceId: ctx.workspaceId,
            sessionId: ctx.sessionId,
            loopId: ctx.loopId,
            turnId: ctx.turnId,
            sequence: 2,
            origin: "model",
            onDispatch: (id) => { heldDeferred.resolve(id); },
        });
        const { logEntryId: heldId } = await waitPendingProposal(ctx.engine, ctx.workspaceId, heldDeferred.promise);

        // Human confirms a permanent block via reject_always!
        await ctx.engine.resolveProposal(heldId, { decision: "reject", scope: "always" }, TEST_OWNER);
        const rejected = await heldPromise as OperationResult;
        assert.equal(rejected.status, 400);
        assert.equal(rejected.outcome, "reject_always");

        // Even after the temporary burst TTL passes AND with PLURNK_SERVICE_PROPOSALS=accept + EFFECT_HOST=accept,
        // the permanent standing reject_always rule continues to block!
        await new Promise((resolve) => setTimeout(resolve, 1_150));
        const permanentlyBlocked = await ctx.engine.dispatch({
            statement: hostStmt("/ws-3"),
            workspaceId: ctx.workspaceId,
            sessionId: ctx.sessionId,
            loopId: ctx.loopId,
            turnId: ctx.turnId,
            sequence: 3,
            origin: "model",
        }) as OperationResult;
        assert.equal(permanentlyBlocked.status, 400);
        assert.equal(permanentlyBlocked.outcome, "reject_always");
        assert.deepEqual(ctx.scheme.appliedPaths, ["/ws-1"]);
    } finally {
        await db.close();
    }
});

test("{§proposal-disposition}: held review proposal stays held across lockout expiry without auto-executing", async (t) => {
    withBurstEnv(t, {
        PLURNK_SERVICE_HOST_EFFECT_BURST_MAX: "1",
        PLURNK_SERVICE_HOST_EFFECT_BURST_WINDOW_SEC: "60",
        PLURNK_SERVICE_HOST_EFFECT_BURST_RESET_SEC: "1",
        PLURNK_SERVICE_PROPOSALS: "accept",
    });
    const db = await openMigrated();
    try {
        const ctx = await setupWorkspace(db, { reviewCapable: true });
        assert.equal((await ctx.engine.dispatch({
            statement: hostStmt("/initial"),
            workspaceId: ctx.workspaceId,
            sessionId: ctx.sessionId,
            loopId: ctx.loopId,
            turnId: ctx.turnId,
            sequence: 1,
            origin: "model",
        })).status, 200);

        const heldDeferred = deferred<number>();
        let settled = false;
        const heldPromise = ctx.engine.dispatch({
            statement: hostStmt("/never-auto-runs"),
            workspaceId: ctx.workspaceId,
            sessionId: ctx.sessionId,
            loopId: ctx.loopId,
            turnId: ctx.turnId,
            sequence: 2,
            origin: "model",
            onDispatch: (id) => { heldDeferred.resolve(id); },
        }).then((res) => {
            settled = true;
            return res;
        });

        const { logEntryId: heldId } = await waitPendingProposal(ctx.engine, ctx.workspaceId, heldDeferred.promise);
        await new Promise((resolve) => setTimeout(resolve, 1_150));
        assert.equal(settled, false, "lockout expiry never auto-approves or executes a held proposal");
        assert.equal(ctx.scheme.appliedPaths.includes("/never-auto-runs"), false);
        assert.equal(ProposalLifecycle.name, "ProposalLifecycle");

        await ctx.engine.resolveProposal(heldId, { decision: "reject" }, TEST_OWNER);
        assert.equal((await heldPromise).status, 400);
        assert.deepEqual(ctx.scheme.appliedPaths, ["/initial"]);
    } finally {
        await db.close();
    }
});
});
