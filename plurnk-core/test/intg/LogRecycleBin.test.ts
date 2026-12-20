import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Mock, chatMessageText } from "@plurnk/plurnk-providers";
import { parsePath } from "@plurnk/plurnk-parser";
import { Digest } from "@plurnk/plurnk-digest";
import EvidenceReader from "../../src/evidence/EvidenceReader.ts";
import HostPaths from "../../src/config/HostPaths.ts";
import Daemon from "../../src/server/Daemon.ts";
import Retention, { retentionPolicy } from "../../src/server/Retention.ts";
import { openMigrated } from "./_db.ts";
import { readStmt } from "./_dsl.ts";
import { makeMockResponse } from "./_mock.ts";
import { waitForDb } from "./_rpc.ts";
import { DEFAULT_MIMETYPES } from "./_scheme.ts";

const TEST_OWNER = "acp://operator";

const withFileDaemon = async (
    options: { readonly provider: Mock; readonly env?: Record<string, string> },
    run: (ctx: { readonly daemon: Daemon; readonly db: Awaited<ReturnType<typeof openMigrated>>; readonly dbPath: string; readonly sandbox: string }) => Promise<void>,
): Promise<void> => {
    const sandbox = await mkdtemp(join(tmpdir(), "plurnk-recycle-bin-"));
    const dbPath = join(sandbox, "plurnk.db");
    const hostPaths = new HostPaths({
        env: {
            ...process.env,
            HOME: sandbox,
            XDG_STATE_HOME: join(sandbox, "state"),
            XDG_CACHE_HOME: join(sandbox, "cache"),
            XDG_CONFIG_HOME: join(sandbox, "config"),
            XDG_DATA_HOME: join(sandbox, "data"),
            ...(process.env.PLURNK_SERVICE_HOST_CACHE_DB === undefined ? {} : { PLURNK_SERVICE_HOST_CACHE_DB: process.env.PLURNK_SERVICE_HOST_CACHE_DB }),
        },
        home: sandbox,
    });
    const saved = new Map<string, string | undefined>();
    const setEnv = (k: string, v: string) => {
        if (!saved.has(k)) saved.set(k, process.env[k]);
        process.env[k] = v;
    };
    setEnv("PLURNK_SERVICE_STORAGE_QUOTA_BYTES", "-1");
    setEnv("PLURNK_SERVICE_STORAGE_QUOTA_SCOPE", "auto");
    setEnv("PLURNK_SERVICE_WORKSPACE_QUOTA_BYTES", "-1");
    setEnv("PLURNK_SERVICE_RECLAIM_MIN_FREE_BYTES", "0");
    if (options.env !== undefined) {
        for (const [k, v] of Object.entries(options.env)) setEnv(k, v);
    }

    const db = await openMigrated(dbPath);
    const daemon = new Daemon({ db, dbPath, hostPaths, provider: options.provider, mimetypes: DEFAULT_MIMETYPES });
    await daemon.start();
    try {
        await run({ daemon, db, dbPath, sandbox });
    } finally {
        await daemon.stop();
        await db.close();
        for (const [k, v] of saved) {
            if (v === undefined) delete process.env[k];
            else process.env[k] = v;
        }
        await rm(sandbox, { recursive: true, force: true });
    }
};

test("{§db-migrations} {§content-store} {§storage-quota} hidden recycle bin stays lossless without quota, hides bin bytes from models, excludes fork-shared contents, purges FIFO under ceiling, returns 410 tombstones across read/FORK/digest, and 507s only on live bytes (#1713)", async () => {
    const payloadA = `ALPHA_PAYLOAD_${"A".repeat(220 * 1024)}`;
    const payloadB = `BETA_PAYLOAD_${"B".repeat(220 * 1024)}`;
    const payloadC = `GAMMA_PAYLOAD_${"C".repeat(160 * 1024)}`;

    // Note: Loop 1 Turn 1 is InitializationTurn, so model turns in Loop 1 are:
    //   Turn 2 (1/2): edit a.txt & b.txt (+ 32 KiB reasoning://main/1/2)
    //   Turn 3 (1/3): read a.txt (1/3/1) & read b.txt (1/3/2)
    //   Turn 4 (1/4): kill a.txt, kill b.txt, note (1/4/3), done
    const loop1Turn2 = makeMockResponse([
        `await plurnk.edit({"path":"workspace:///a.txt","content":${JSON.stringify(payloadA)}});`,
        `await plurnk.edit({"path":"workspace:///b.txt","content":${JSON.stringify(payloadB)}});`,
    ].join("\n"));
    const provider = new Mock({
        contextWindow: 500_000,
        responses: [
            // Loop 1:
            {
                ...loop1Turn2,
                assistant: {
                    ...loop1Turn2.assistant,
                    reasoning: `THINKING_TURN_2_${"R".repeat(32 * 1024)}`,
                },
            },
            makeMockResponse([
                'await plurnk.read({"path":"workspace:///a.txt"});',
                'await plurnk.read({"path":"workspace:///b.txt"});',
            ].join("\n")),
            makeMockResponse('await plurnk.kill({"path":"workspace:///a.txt"});\nawait plurnk.kill({"path":"workspace:///b.txt"});\nawait plurnk.note({"text":"active note stays live"});\nawait plurnk.done({"text":"Seeded and deleted workspace entries, reads remain in log."});'),
            // This deliberately makes B older in KILL ORDER than A, even though A was created first!
            makeMockResponse('await plurnk.kill({"path":"log:///1/3/2"});'),
            makeMockResponse('await plurnk.kill({"path":"log:///1/3/1"});\nawait plurnk.kill({"path":"log:///1/2/*"});\nawait plurnk.done({"text":"Curated reads in B-then-A kill order."});'),

            // Loop 3 (under tight physical quota): growing edit triggers FIFO bin purge and succeeds without 507!
            makeMockResponse(`await plurnk.edit({"path":"workspace:///c.txt","content":${JSON.stringify(payloadC)}});`),
            makeMockResponse('await plurnk.done({"text":"Write admitted after bin purge."});'),

            // Loop 4 (bin now empty, live bytes fill quota): another huge write must refuse 507!
            makeMockResponse(`await plurnk.edit({"path":"workspace:///overflow.txt","content":${JSON.stringify("Z".repeat(400 * 1024))}});`),
            makeMockResponse('await plurnk.done({"text":"Observed 507 on live overflow."});'),
        ],
    });

    await withFileDaemon({ provider, env: { PLURNK_SERVICE_PROPOSALS: "accept" } }, async ({ daemon, db, dbPath, sandbox }) => {
        const ws = await daemon.createWorkspace({ name: "bin-ws", projectRoot: null });
        const main = await daemon.createSession({ workspaceId: ws.workspaceId, name: "main" });

        // Loop 1: seed heavy log reads in `main`.
        const l1 = await daemon.runLoop({ workspaceId: ws.workspaceId, sessionId: main.sessionId, prompt: "Seed A and B." });
        await waitForDb(
            () => daemon.listSessionLoops({ workspaceId: ws.workspaceId, sessionId: main.sessionId }),
            (rows) => rows.some((r) => r.id === l1.loopId && r.status === 200),
            { timeoutMs: 10_000 },
        );

        // Fork `main` BEFORE killing A and B so the fork shares A & B's content hashes as active (active=1)!
        const sharedFork = await daemon.forkSession({ workspaceId: ws.workspaceId, sessionId: main.sessionId, name: "shared-fork" });

        // Loop 2: kill B first (1/3/2), then A (1/3/1) + Turn 2 edits (1/2/*) in `main`.
        const l2 = await daemon.runLoop({ workspaceId: ws.workspaceId, sessionId: main.sessionId, prompt: "Curate old reads." });
        await waitForDb(
            () => daemon.listSessionLoops({ workspaceId: ws.workspaceId, sessionId: main.sessionId }),
            (rows) => rows.some((r) => r.id === l2.loopId && r.status === 200),
            { timeoutMs: 10_000 },
        );

        // 1. Fork-shared content exclusion: `shared-fork` still holds active=1 references to A & B's contents,
        // so `binBytes` must NOT overstate them as exclusively reclaimable!
        const whileShared = await daemon.storageStatus({ workspaceId: ws.workspaceId, refresh: true });
        assert.ok(
            (whileShared.binBytes ?? 0) < 200 * 1024,
            `fork-shared A/B contents must not be counted as exclusive binBytes (got ${whileShared.binBytes})`,
        );

        // Delete `shared-fork` -> now A & B's retired log payloads in `main` are exclusively in the hidden recycle bin!
        await daemon.deleteSession({ workspaceId: ws.workspaceId, sessionId: sharedFork.sessionId });

        // 2. Unlimited workstation invariant (quota = -1): reclaimStorage() NEVER purges the bin!
        await daemon.reclaimStorage();
        const opStatus = await daemon.storageStatus({ workspaceId: ws.workspaceId, refresh: true });
        assert.ok(
            (opStatus.binBytes ?? 0) >= 400 * 1024,
            `expected >=400 KiB exclusive binBytes under unlimited quota, got ${opStatus.binBytes}`,
        );

        // 3. Model-invisibility invariant: model status omits `binBytes` completely and subtracts bin bytes from usedBytes!
        const modelStatus = await daemon.storageStatus({
            workspaceId: ws.workspaceId,
            callerSessionId: main.sessionId,
            refresh: true,
        });
        assert.equal(Object.hasOwn(modelStatus, "binBytes"), false, "model status must never expose binBytes");
        assert.ok(
            modelStatus.usedBytes <= opStatus.usedBytes - (opStatus.binBytes ?? 0) + 4096,
            `model live usedBytes (${modelStatus.usedBytes}) must exclude binBytes (${opStatus.binBytes}) from physical (${opStatus.usedBytes})`,
        );

        // 4. Verify FIFO kill-order purging: B (1/3/2) was killed in Loop 2 Turn 1 BEFORE A (1/3/1) in Loop 2 Turn 2,
        // even though A was created first! A limit=1 purge must purge B (1/3/2) while leaving A (1/3/1) unpurged!
        const retention = new Retention(db, retentionPolicy({ ...process.env, PLURNK_SERVICE_RECLAIM_MIN_FREE_BYTES: "0" }));
        const firstPurge = await retention.purgeRecycleBin({ limit: 1, workspaceId: ws.workspaceId });
        assert.equal(firstPurge.purgedLogs, 1, "limit=1 purges exactly one oldest-killed log row");
        const checkB = (await daemon.dispatchClientAction({
            workspaceId: ws.workspaceId,
            contextSessionId: main.sessionId,
            actor: TEST_OWNER,
            statements: [readStmt(parsePath("log:///1/3/2"))],
        }))[0];
        assert.equal(checkB.status, 410, `oldest-killed row B (1/3/2) must be purged first (410): ${JSON.stringify(checkB)}`);
        const checkA = (await daemon.dispatchClientAction({
            workspaceId: ws.workspaceId,
            contextSessionId: main.sessionId,
            actor: TEST_OWNER,
            statements: [readStmt(parsePath("log:///1/3/1"))],
        }))[0];
        assert.equal(checkA.status, 404, `A was killed second and must remain unpurged (404): ${JSON.stringify(checkA)}`);

        // 5. Drain un-billed forensic slack first (without touching the bin), then set a tight physical
        //    ceiling dead-center between live and physical bytes so Step 2 MUST purge A (1/3/1) + reasoning://main/1/2
        //    to admit Loop 3's write C (120 KiB) without 507!
        await retention.run(Date.now(), { pressure: true, emergencyForensicDrain: true, forceVacuum: true });
        const opMid = await daemon.storageStatus({ workspaceId: ws.workspaceId, refresh: true });
        const modelMid = await daemon.storageStatus({ workspaceId: ws.workspaceId, callerSessionId: main.sessionId, refresh: true });
        const tightCeiling = modelMid.usedBytes + 32 * 1024;
        assert.ok(opMid.usedBytes > tightCeiling, `physical (${opMid.usedBytes}) must exceed ceiling (${tightCeiling}) while live (${modelMid.usedBytes}) fits`);
        process.env.PLURNK_SERVICE_STORAGE_QUOTA_BYTES = String(tightCeiling);

        const l3 = await daemon.runLoop({ workspaceId: ws.workspaceId, sessionId: main.sessionId, prompt: "Write C under tight physical quota." });
        await waitForDb(
            () => daemon.listSessionLoops({ workspaceId: ws.workspaceId, sessionId: main.sessionId }),
            (rows) => rows.some((r) => r.id === l3.loopId && r.status === 200),
            { timeoutMs: 10_000 },
        );
        const logs3 = await daemon.readLog({ workspaceId: ws.workspaceId, sessionId: main.sessionId, loopId: l3.loopId });
        assert.equal(logs3.some((r) => r.statusRx === 507), false, `expected bin purge to admit C without 507: ${JSON.stringify(logs3)}`);
        assert.ok(logs3.some((r) => r.op === "edit" && (r.statusRx === 200 || r.statusRx === 201)), "edit C admitted after bin purge");

        // Verify Loop 3 Turn 1 packet never leaked `binBytes` anywhere in `## Storage Quota`!
        const l3Packet = provider.received[5].map(chatMessageText).join("\n");
        assert.equal(l3Packet.includes("binBytes"), false, "model packet must never mention binBytes");

        // 6. Verify purged retired log coordinate (A = 1/3/1) & reasoning turn source (1/2) return deterministic `410 payload-purged`!
        const readPurgedLog = (await daemon.dispatchClientAction({
            workspaceId: ws.workspaceId,
            contextSessionId: main.sessionId,
            actor: TEST_OWNER,
            statements: [readStmt(parsePath("log:///1/3/1"))],
        }))[0];
        assert.equal(readPurgedLog.status, 410, `expected 410 payload-purged on purged log row: ${JSON.stringify(readPurgedLog)}`);
        assert.match(JSON.stringify(readPurgedLog.problem ?? {}), /payload-purged/);

        const readPurgedReasoning = (await daemon.dispatchClientAction({
            workspaceId: ws.workspaceId,
            contextSessionId: main.sessionId,
            actor: TEST_OWNER,
            statements: [readStmt(parsePath("reasoning://main/1/2"))],
        }))[0];
        assert.equal(readPurgedReasoning.status, 410, `expected 410 payload-purged on purged reasoning turn source: ${JSON.stringify(readPurgedReasoning)}`);
        assert.match(JSON.stringify(readPurgedReasoning.problem ?? {}), /payload-purged/);

        // Active note from Loop 1 Turn 4 was NEVER purged and remains readable (200)!
        const readActiveNote = (await daemon.dispatchClientAction({
            workspaceId: ws.workspaceId,
            contextSessionId: main.sessionId,
            actor: TEST_OWNER,
            statements: [readStmt(parsePath("log:///1/4/3"))],
        }))[0];
        assert.equal(readActiveNote.status, 200, `active note must remain untouched: ${JSON.stringify(readActiveNote)}`);

        // 7. FORK of a session containing purged retired emission/log rows succeeds and preserves 410 tombstones!
        const postPurgeFork = await daemon.forkSession({ workspaceId: ws.workspaceId, sessionId: main.sessionId, name: "post-purge-fork" });
        const readForkPurged = (await daemon.dispatchClientAction({
            workspaceId: ws.workspaceId,
            contextSessionId: postPurgeFork.sessionId,
            actor: TEST_OWNER,
            statements: [readStmt(parsePath("log:///1/3/2"))],
        }))[0];
        assert.equal(readForkPurged.status, 410, "fork preserves 410 payload-purged tombstone");
        await daemon.deleteSession({ workspaceId: ws.workspaceId, sessionId: postPurgeFork.sessionId });

        // 8. plurnk-digest digests a database with purged log rows & turn sources cleanly with zero errors!
        const digestDir = join(sandbox, "digest-out");
        Digest.run({ dbPath, digestDir, openEvidence: (path) => EvidenceReader.open(path) });
        const digestMdStat = await stat(join(digestDir, "digest.md"));
        assert.ok(digestMdStat.size > 0, "plurnk-digest wrote digest.md cleanly over purged history");

        // 9. Live-bytes overflow: tighten ceiling right above current live bytes (with bin empty), so a 400 KiB write MUST refuse 507!
        const postPurgeOp = await daemon.storageStatus({ workspaceId: ws.workspaceId, refresh: true });
        process.env.PLURNK_SERVICE_STORAGE_QUOTA_BYTES = String(postPurgeOp.usedBytes + 64 * 1024);
        const l4 = await daemon.runLoop({ workspaceId: ws.workspaceId, sessionId: main.sessionId, prompt: "Try overflowing live bytes." });
        await waitForDb(
            () => daemon.listSessionLoops({ workspaceId: ws.workspaceId, sessionId: main.sessionId }),
            (rows) => rows.some((r) => r.id === l4.loopId && r.status === 200),
            { timeoutMs: 10_000 },
        );
        const logs4 = await daemon.readLog({ workspaceId: ws.workspaceId, sessionId: main.sessionId, loopId: l4.loopId });
        assert.ok(logs4.some((r) => r.op === "edit" && r.statusRx === 507), `expected 507 when live bytes exceed ceiling: ${JSON.stringify(logs4)}`);
    });
});

test("{§storage-quota} {§content-store} long-horizon single session endures 16 curated loops (>2.2 MiB cumulative history) inside a tight physical quota without 507 or session deletion (#1713)", async () => {
    const TOTAL_LOOPS = 16;
    const responses = [];
    for (let i = 1; i <= TOTAL_LOOPS; i += 1) {
        const chunk = `LOOP_${i}_DATA_${String.fromCharCode(65 + (i % 26)).repeat(140 * 1024)}`;
        const heavyTurn = i === 1 ? 2 : 1;
        // Turn A: write & read a unique 140 KiB scratch entry.
        responses.push(makeMockResponse([
            `await plurnk.edit({"path":"workspace:///scratch.txt","content":${JSON.stringify(chunk)}});`,
            'await plurnk.read({"path":"workspace:///scratch.txt"});',
        ].join("\n")));
        // Turn B: delete scratch entry & retire this loop's heavy edit/read turn before concluding.
        responses.push(makeMockResponse([
            'await plurnk.kill({"path":"workspace:///scratch.txt"});',
            `await plurnk.kill({"path":"log:///${i}/${heavyTurn}/*"});`,
        ].join("\n")));
        // Turn C: conclude cleanly after observing kill receipts.
        responses.push(makeMockResponse(`await plurnk.done({"text":"Completed curated loop ${i}."});`));
    }

    const provider = new Mock({ contextWindow: 500_000, responses });
    await withFileDaemon({ provider, env: { PLURNK_SERVICE_PROPOSALS: "accept" } }, async ({ daemon }) => {
        const ws = await daemon.createWorkspace({ name: "endurance-ws", projectRoot: null });
        const main = await daemon.createSession({ workspaceId: ws.workspaceId, name: "long-lived" });

        // Run loop 1 under unlimited quota to establish baseline, then lock a tight ceiling well below 16 * 140 KiB (~2.24 MiB)!
        const first = await daemon.runLoop({ workspaceId: ws.workspaceId, sessionId: main.sessionId, prompt: "Loop 1" });
        await waitForDb(
            () => daemon.listSessionLoops({ workspaceId: ws.workspaceId, sessionId: main.sessionId }),
            (rows) => rows.some((r) => r.id === first.loopId && r.status === 200),
            { timeoutMs: 10_000 },
        );
        const baseline = await daemon.reclaimStorage();
        const tightQuota = baseline.bytesAfter + 550 * 1024;
        process.env.PLURNK_SERVICE_STORAGE_QUOTA_BYTES = String(tightQuota);

        for (let i = 2; i <= TOTAL_LOOPS; i += 1) {
            const loop = await daemon.runLoop({ workspaceId: ws.workspaceId, sessionId: main.sessionId, prompt: `Loop ${i}` });
            await waitForDb(
                () => daemon.listSessionLoops({ workspaceId: ws.workspaceId, sessionId: main.sessionId }),
                (rows) => rows.some((r) => r.id === loop.loopId && r.status === 200),
                { timeoutMs: 10_000 },
            );
            const logs = await daemon.readLog({ workspaceId: ws.workspaceId, sessionId: main.sessionId, loopId: loop.loopId });
            assert.equal(
                logs.some((r) => r.statusRx === 507),
                false,
                `loop ${i} hit unexpected 507 despite curating prior loop logs: ${JSON.stringify(logs)}`,
            );
        }

        const finalStatus = await daemon.storageStatus({ workspaceId: ws.workspaceId, refresh: true });
        assert.ok(
            finalStatus.usedBytes <= tightQuota,
            `expected physical storage (${finalStatus.usedBytes}) to stay within tight quota (${tightQuota}) after ${TOTAL_LOOPS} loops (>2.2 MiB cumulative history)`,
        );
    });
});
