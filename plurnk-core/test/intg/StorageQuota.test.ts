import test from "node:test";
import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Problems, Validator, type ProblemDetails, type ServiceStorageStatus } from "@plurnk/plurnk-contracts";
import { PlurnkParser } from "@plurnk/plurnk-parser";
import { Mock, chatMessageText } from "@plurnk/plurnk-providers";
import type { Db } from "../../src/core/Db.ts";
import { contentHash } from "../../src/core/content-hash.ts";
import HostPaths from "../../src/core/HostPaths.ts";
import Daemon from "../../src/server/Daemon.ts";
import { makeMockResponse } from "./_mock.ts";
import { openMigrated } from "./_db.ts";
import { waitForDb } from "./_rpc.ts";
import { DEFAULT_MIMETYPES } from "./_scheme.ts";

const execFileAsync = promisify(execFile);

const exists = async (path: string): Promise<boolean> => {
    try {
        await access(path);
        return true;
    } catch {
        return false;
    }
};

const problemOf = async (attempt: Promise<unknown>): Promise<ProblemDetails> => {
    try {
        await attempt;
    } catch (cause) {
        const problem = Problems.fromError(cause);
        if (problem !== null) return problem;
        throw cause;
    }
    assert.fail("expected operation to fail with a Problem");
};

const withFileDaemon = async (
    options: {
        readonly provider: Mock | null;
        readonly env?: Readonly<Record<string, string | undefined>>;
    },
    run: (ctx: {
        readonly daemon: Daemon;
        readonly db: Db;
        readonly sandbox: string;
        readonly confinedBase: string;
        readonly dbPath: string;
        readonly hostPaths: HostPaths;
    }) => Promise<void>,
): Promise<void> => {
    const sandbox = await mkdtemp(join(tmpdir(), "plurnk-storage-intg-"));
    const stateDir = join(sandbox, "state");
    const cacheDir = join(sandbox, "cache");
    const configDir = join(sandbox, "config");
    const dataDir = join(sandbox, "data");
    const confinedBase = join(sandbox, "workspaces");
    await Promise.all([
        mkdir(stateDir, { recursive: true }),
        mkdir(cacheDir, { recursive: true }),
        mkdir(configDir, { recursive: true }),
        mkdir(dataDir, { recursive: true }),
        mkdir(confinedBase, { recursive: true }),
    ]);
    const dbPath = join(dataDir, "plurnk.db");
    const hostPaths = new HostPaths({
        env: {
            XDG_STATE_HOME: stateDir,
            XDG_CACHE_HOME: cacheDir,
            XDG_CONFIG_HOME: configDir,
            XDG_DATA_HOME: dataDir,
        },
        home: sandbox,
    });

    const prevEnv = new Map<string, string | undefined>();
    const setEnv = (key: string, value: string | undefined): void => {
        if (!prevEnv.has(key)) prevEnv.set(key, process.env[key]);
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
    };
    setEnv("PLURNK_SERVICE_PROJECT_ROOT_BASE", confinedBase);
    setEnv("PLURNK_SERVICE_STORAGE_QUOTA_SCOPE", "auto");
    setEnv("PLURNK_SERVICE_STORAGE_PRESSURE", "80%");
    setEnv("PLURNK_SERVICE_STORAGE_HEADROOM_BYTES", String(4 * 1024 * 1024));
    setEnv("PLURNK_SERVICE_STORAGE_QUOTA_BYTES", "-1");
    setEnv("PLURNK_SERVICE_WORKSPACE_QUOTA_BYTES", "-1");
    setEnv("PLURNK_SERVICE_OPTIMISTIC_WAIT_MS", "100");
    if (options.env !== undefined) {
        for (const [k, v] of Object.entries(options.env)) setEnv(k, v);
    }

    const db = await openMigrated(dbPath, { readers: 1 });
    const daemon = new Daemon({
        db,
        dbPath,
        hostPaths,
        provider: options.provider,
        mimetypes: DEFAULT_MIMETYPES,
    });
    await daemon.start();

    try {
        await run({ daemon, db, sandbox, confinedBase, dbPath, hostPaths });
    } finally {
        await daemon.stop();
        await db.close();
        for (const [key, value] of prevEnv.entries()) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
        await rm(sandbox, { recursive: true, force: true });
    }
};

test("{§storage-quota} storage:/// reads, ## Storage Quota packet gauge, 507 write gate, reserved-headroom conversation, and plurnk.storage proposal-gated recovery", async () => {
    const provider = new Mock({
        contextWindow: 100_000,
        responses: [
            // Turn 1 (normal state): done immediately so we verify ## Storage Quota is omitted below pressure.
            makeMockResponse('await plurnk.done({"text":"Normal state checked."});'),
            // Turn 2 (pressure state): done immediately so we verify ## Storage Quota is present at pressure.
            makeMockResponse('await plurnk.done({"text":"Pressure gauge observed."});'),
            // Turn 3 (exceeded state): attempt growing edit (refused 507), inspect storage:///, call plurnk.storage status, and verify removed action='reclaim' is refused 400.
            makeMockResponse([
                'await plurnk.edit({"path":"notes.txt","content":"more bytes that should be refused under 507"});',
                'await plurnk.read({"path":"storage:///workspace"});',
                'await plurnk.storage({"action":"status"});',
                'await plurnk.storage({"action":"reclaim"});',
            ].join("\n")),
            // Turn 4 (still exceeded): propose removing the large archive file and deleting an idle sibling session.
            makeMockResponse([
                'await plurnk.storage({"action":"remove_path","path":"heavy/archive.bin"});',
                'await plurnk.storage({"action":"delete_session","session":"idle-sibling"});',
            ].join("\n")),
            // Turn 5 (recovered below quota!): growing edit now succeeds.
            makeMockResponse('await plurnk.edit({"path":"recovered.txt","content":"recovered after cleanup"});'),
            // Turn 6: observe edit receipt and conclude cleanly.
            makeMockResponse('await plurnk.done({"text":"Storage recovered and notes updated."});'),
        ],
    });

    await withFileDaemon({ provider }, async ({ daemon, confinedBase }) => {
        const wsDir = join(confinedBase, "alpha");
        await mkdir(join(wsDir, "heavy"), { recursive: true });
        await writeFile(join(wsDir, "notes.txt"), "initial\n");
        // Write a 1 MiB file so removing it measurably drops usedBytes cleanly below quota even after follow-up turns.
        await writeFile(join(wsDir, "heavy", "archive.bin"), Buffer.alloc(1024 * 1024, 0x58));

        const ws = await daemon.createWorkspace({ name: "alpha", projectRoot: wsDir });
        await daemon.registerSessionOwner(ws.workspaceId, { address: "acp://operator", interactive: true, tools: ["request_approval", "question"] });
        const main = await daemon.createSession({ workspaceId: ws.workspaceId, name: "main", owner: "acp://operator" });
        const sibling = await daemon.createSession({ workspaceId: ws.workspaceId, name: "idle-sibling", owner: "acp://operator" });

        // Inspect storage:/// scheme via client read & find (zero DB writes!).
        const findParsed = PlurnkParser.parseStatements('await plurnk.find({"path":"storage:///*"});');
        const findStatements = findParsed.items
            .filter((item): item is Extract<typeof item, { kind: "statement" }> => item.kind === "statement")
            .map((item) => item.statement);
        const findRes = await daemon.dispatchClientAction({
            workspaceId: ws.workspaceId,
            actor: "acp://operator",
            contextSessionId: main.sessionId,
            statements: findStatements,
        });
        assert.equal(findRes[0]?.status, 200);
        const readRoot = await daemon.readEntry({ workspaceId: ws.workspaceId, sessionId: main.sessionId, target: "storage:///" });
        assert.equal(readRoot.status, 200);
        const rootPayload = JSON.parse(readRoot.entry?.channels.body?.content ?? "{}") as ServiceStorageStatus;
        Validator.assertServiceStorageStatus(rootPayload);
        assert.ok(rootPayload.breakdown.filesBytes >= 512 * 1024);

        const readWs = await daemon.readEntry({ workspaceId: ws.workspaceId, sessionId: main.sessionId, target: "storage:///workspace" });
        assert.equal(readWs.status, 200);
        const readSessions = await daemon.readEntry({ workspaceId: ws.workspaceId, sessionId: main.sessionId, target: "storage:///sessions" });
        assert.equal(readSessions.status, 200);
        assert.match(readSessions.entry?.channels.body?.content ?? "", /idle-sibling/);

        // 1. Normal state (generous quota): ## Storage Quota is omitted from model packets.
        const baseline = await daemon.storageStatus({ workspaceId: ws.workspaceId, refresh: true });
        process.env.PLURNK_SERVICE_STORAGE_QUOTA_BYTES = String(baseline.usedBytes * 4);
        const loop1 = await daemon.runLoop({ workspaceId: ws.workspaceId, sessionId: main.sessionId, prompt: "Check normal." });
        await waitForDb(
            () => daemon.listSessionLoops({ workspaceId: ws.workspaceId, sessionId: main.sessionId }),
            (rows) => rows.some((r) => r.id === loop1.loopId && r.status === 200),
        );
        const packet1 = provider.received[0].map(chatMessageText).join("\n");
        assert.equal(packet1.includes("## Storage Quota"), false, "normal state omits ## Storage Quota");

        // 2. Pressure state (~88% used after reclaiming transient WAL): ## Storage Quota appears in model packets.
        const postReclaim = await daemon.reclaimStorage();
        process.env.PLURNK_SERVICE_STORAGE_QUOTA_BYTES = String(Math.floor(postReclaim.bytesAfter / 0.88));
        const loop2 = await daemon.runLoop({ workspaceId: ws.workspaceId, sessionId: main.sessionId, prompt: "Check pressure." });
        await waitForDb(
            () => daemon.listSessionLoops({ workspaceId: ws.workspaceId, sessionId: main.sessionId }),
            (rows) => rows.some((r) => r.id === loop2.loopId && r.status === 200),
        );
        const packet2 = provider.received[1].map(chatMessageText).join("\n");
        assert.ok(packet2.includes("## Storage Quota"), "pressure state includes ## Storage Quota");
        assert.match(packet2, /heavy\/archive\.bin/);
        const gaugeSection = packet2.slice(packet2.indexOf("## Storage Quota"));
        assert.match(gaugeSection, /"breakdown":\{"files":\d+,"extended":\d+,"sessions":\d+,"other":\d+\}/u);
        assert.equal(gaugeSection.includes("reclaimableBytes"), false, "model packet gauge omits internal reclaimableBytes");
        assert.equal(gaugeSection.includes('"wal"'), false, "model packet gauge omits internal WAL metric");
        assert.equal(gaugeSection.includes('"database"'), false, "model packet gauge omits internal database metric");

        // 3. Exceeded state: reclaim transient WAL first, then set quota slightly below non-reclaimable
        // usedBytes, but ABOVE usedBytes - 512 KiB so deleting archive.bin drops usage cleanly below quota!
        const preExceedReclaim = await daemon.reclaimStorage();
        const tightQuota = preExceedReclaim.bytesAfter - 64 * 1024;
        assert.ok(tightQuota > preExceedReclaim.bytesAfter - 1024 * 1024);
        process.env.PLURNK_SERVICE_STORAGE_QUOTA_BYTES = String(tightQuota);

        // Exceeded blocks createWorkspace, createSession, forkSession, and attachments with 507.
        const wsCreateErr = await problemOf(daemon.createWorkspace({ name: "blocked-ws", projectRoot: null }));
        assert.equal(wsCreateErr.status, 507);
        assert.equal(wsCreateErr.type, "https://problems.plurnk.xyz/storage/quota-exceeded");

        const sessCreateErr = await problemOf(daemon.createSession({ workspaceId: ws.workspaceId, name: "blocked-sess" }));
        assert.equal(sessCreateErr.status, 507);
        assert.equal(sessCreateErr.type, "https://problems.plurnk.xyz/storage/quota-exceeded");

        const forkErr = await problemOf(daemon.forkSession({ workspaceId: ws.workspaceId, sessionId: main.sessionId, name: "blocked-fork" }));
        assert.equal(forkErr.status, 507);
        assert.equal(forkErr.type, "https://problems.plurnk.xyz/storage/quota-exceeded");

        const attachErr = await problemOf(daemon.runLoop({
            workspaceId: ws.workspaceId,
            sessionId: main.sessionId,
            prompt: "With attachment",
            attachments: [{ name: "blob.txt", mediaType: "text/plain", bytes: new TextEncoder().encode("big") }],
        }));
        assert.equal(attachErr.status, 507);
        assert.equal(attachErr.type, "https://problems.plurnk.xyz/storage/quota-exceeded");

        // Plain conversational runLoop STILL succeeds inside reserved headroom!
        const storageEvents: unknown[] = [];
        const off = daemon.subscribeToEvents((_ws, event, payload) => {
            if (event === "storage/changed") storageEvents.push(payload);
        });
        // Turn 4 submits two proposal-gated host actions (remove_path & delete_session) sequentially;
        // approve each proposal as it arrives (and any subsequent edit proposal if review gates it).
        const resolvedProposalIds = new Set<number>();
        const offProposals = daemon.subscribeToEvents((_ws, event, payload) => {
            if (event !== "loop/proposal") return;
            const entryId = (payload as { logEntryId?: number }).logEntryId;
            if (typeof entryId !== "number" || resolvedProposalIds.has(entryId)) return;
            resolvedProposalIds.add(entryId);
            queueMicrotask(() => {
                void daemon.resolveProposal(
                    entryId,
                    { decision: "accept", scope: "once", outcome: "selected" },
                    { address: "acp://operator", workspaceId: ws.workspaceId },
                );
            });
        });
        const loop3 = await daemon.runLoop({
            workspaceId: ws.workspaceId,
            sessionId: main.sessionId,
            prompt: "We are over quota — inspect and clean up archive.bin and idle-sibling.",
        });

        const finalLoops = await waitForDb(
            () => daemon.listSessionLoops({ workspaceId: ws.workspaceId, sessionId: main.sessionId }),
            (rows) => rows.some((r) => r.id === loop3.loopId && r.status !== 100 && r.status !== 102),
            { timeoutMs: 5_000 },
        );
        offProposals();
        off();
        const loop3Row = finalLoops.find((r) => r.id === loop3.loopId);
        const logRows = await daemon.readLog({ workspaceId: ws.workspaceId, sessionId: main.sessionId, loopId: loop3.loopId });
        assert.equal(loop3Row?.status, 200, `loop3 status=${loop3Row?.status}; proposals=${resolvedProposalIds.size}; logs=${JSON.stringify(logRows.map((r) => ({ id: r.id, op: r.op, state: r.state, statusRx: r.statusRx, rx: r.rx })))}`);
        assert.ok(resolvedProposalIds.size >= 2, `expected at least 2 host proposals resolved (remove_path + delete_session), got ${resolvedProposalIds.size}`);

        // Verify Turn 3 edit was refused 507, removed action='reclaim' was refused 400, while storage:/// read, plurnk.storage status, and Turn 5 edit succeeded!
        const edit507 = logRows.find((r) => r.op === "edit" && r.statusRx === 507);
        assert.ok(edit507, "growing edit while exceeded was refused with 507");
        const reclaimRefused = logRows.find((r) => r.statusRx === 400 && JSON.stringify(r.tx).includes("reclaim"));
        assert.ok(reclaimRefused, "erased plurnk.storage reclaim action is refused with 400");
        const recoveredEdit = logRows.find((r) => r.op === "edit" && r.statusRx === 200);
        assert.ok(recoveredEdit, "growing edit after cleanup succeeded with 200");

        assert.equal(await exists(join(wsDir, "heavy", "archive.bin")), false, "archive.bin removed on disk");
        assert.equal(await daemon.readSession({ workspaceId: ws.workspaceId, identity: { id: sibling.sessionId } }), null, "idle-sibling deleted");
        assert.ok(storageEvents.length >= 1, "storage/changed event emitted on transition/reclaim");

        const afterStatus = await daemon.storageStatus({ workspaceId: ws.workspaceId, refresh: true });
        assert.ok(
            afterStatus.state === "normal" || afterStatus.state === "pressure",
            `recovered state=${afterStatus.state} used=${afterStatus.usedBytes} quota=${tightQuota} breakdown=${JSON.stringify(afterStatus.breakdown)}`,
        );
        assert.ok(afterStatus.usedBytes < tightQuota);
    });
});

test("{§storage-quota} workspace.delete enforces confined vs unconfined file safety, evicts residency, rejects live work, and reclaims storage", async () => {
    await withFileDaemon({ provider: null }, async ({ daemon, confinedBase, sandbox }) => {
        const confinedDir = join(confinedBase, "disposable-confined");
        await mkdir(confinedDir, { recursive: true });
        await writeFile(join(confinedDir, "payload.bin"), Buffer.alloc(128 * 1024, 0x41));
        await symlink(confinedBase, join(confinedDir, "escape-link"));

        const wsConfined = await daemon.createWorkspace({ name: "disposable-confined", projectRoot: confinedDir });
        await daemon.activateWorkspace({ workspaceId: wsConfined.workspaceId });
        const wsDeletedEvents: unknown[] = [];
        const off = daemon.subscribeToEvents((_ws, event, payload) => {
            if (event === "workspace/deleted") wsDeletedEvents.push(payload);
        });

        // 1. Confined workspace defaults deleteFiles = true and deletes directory + DB rows + stateDir.
        const deletedConfined = await daemon.deleteWorkspace({ workspaceId: wsConfined.workspaceId });
        assert.equal(deletedConfined.id, wsConfined.workspaceId);
        assert.equal(deletedConfined.deletedFiles, true);
        assert.ok(deletedConfined.reclaimedBytes >= 128 * 1024, `expected >= 128 KiB reclaimed, got ${deletedConfined.reclaimedBytes}`);
        assert.equal(await exists(confinedDir), false, "confined workspace directory deleted");
        assert.equal((await daemon.listWorkspaces({ archived: undefined })).some((w) => w.id === wsConfined.workspaceId), false);
        assert.equal(wsDeletedEvents.length, 1);

        // 2. Unconfined workspace defaults deleteFiles = false (preserves external folder on disk!).
        process.env.PLURNK_SERVICE_PROJECT_ROOT_BASE = "";
        const unconfinedDir = join(sandbox, "external-repo");
        await mkdir(unconfinedDir, { recursive: true });
        await writeFile(join(unconfinedDir, "keep-me.txt"), "precious host file\n");

        const wsUnconfined = await daemon.createWorkspace({ name: "external-repo", projectRoot: unconfinedDir });
        const deletedUnconfined = await daemon.deleteWorkspace({ workspaceId: wsUnconfined.workspaceId });
        assert.equal(deletedUnconfined.id, wsUnconfined.workspaceId);
        assert.equal(deletedUnconfined.deletedFiles, false);
        assert.equal(await exists(join(unconfinedDir, "keep-me.txt")), true, "unconfined folder preserved by default");

        // 3. Deleting an already-deleted workspace fails 404.
        const missingErr = await problemOf(daemon.deleteWorkspace({ workspaceId: wsUnconfined.workspaceId }));
        assert.equal(missingErr.status, 404);
        off();
    });
});

test("{§storage-quota} plurnk.kill on materialized files and Extended Storage entries reclaims space immediately without 507, and operator reclaimStorage collects orphaned contents", async () => {
    const provider = new Mock({
        contextWindow: 100_000,
        responses: [
            // Loop 1 Turn 1: delete the committed 1 MiB textual file via plurnk.kill (orphaning its DB content row).
            makeMockResponse('await plurnk.kill({"path":"archive/rockford-2025-export.bin"});'),
            // Loop 1 Turn 2: immediately create summary.md — MUST succeed 200 without a spurious 507 or reclaim round-trip!
            makeMockResponse('await plurnk.edit({"path":"summary.md","text":"QUOTA-RECOVERED-42\\n"});'),
            // Loop 1 Turn 3: finish cleanly.
            makeMockResponse('await plurnk.done({"text":"Recovered cleanly."});'),
            // Loop 2 Turn 1: delete the heavy Extended Storage entry surfaced in ## Storage Quota.
            makeMockResponse('await plurnk.kill({"path":"workspace:///huge-notes.md"});'),
            // Loop 2 Turn 2: immediately create after-extended-kill.md — MUST succeed 200 without 507!
            makeMockResponse('await plurnk.edit({"path":"after-extended-kill.md","text":"EXTENDED-RECOVERED\\n"});'),
            // Loop 2 Turn 3: finish Loop 2 cleanly.
            makeMockResponse('await plurnk.done({"text":"Extended storage cleared."});'),
        ],
    });

    await withFileDaemon({
        provider,
        env: {
            PLURNK_SERVICE_PROPOSALS: "accept",
        },
    }, async ({ daemon, db, confinedBase }) => {
        const wsDir = join(confinedBase, "rockford");
        await mkdir(join(wsDir, "archive"), { recursive: true });
        await writeFile(join(wsDir, "notes.md"), "# Notes\n");
        // Write a 1 MiB UTF-8 file committed to git so it materializes into SQLite `contents` AND
        // triggers a 1 MiB `#patch` on `plurnk.kill`, mirroring #1621 exactly.
        const payload = "0123456789abcdef\n".repeat(64 * 1024);
        await writeFile(join(wsDir, "archive", "rockford-2025-export.bin"), payload);
        await execFileAsync("git", ["init", "-q", wsDir]);
        await execFileAsync("git", ["-C", wsDir, "config", "user.name", "Test"]);
        await execFileAsync("git", ["-C", wsDir, "config", "user.email", "test@example.com"]);
        await execFileAsync("git", ["-C", wsDir, "add", "."]);
        await execFileAsync("git", ["-C", wsDir, "commit", "-q", "-m", "init"]);

        const ws = await daemon.createWorkspace({ name: "rockford", projectRoot: wsDir });
        await daemon.registerSessionOwner(ws.workspaceId, { address: "acp://operator", interactive: true, tools: ["request_approval"] });
        const main = await daemon.createSession({ workspaceId: ws.workspaceId, name: "main", owner: "acp://operator" });

        // Warm file membership so archive/rockford-2025-export.bin is materialized in `entries` + `contents`.
        const warmParsed = PlurnkParser.parseStatements('await plurnk.find({"path":"archive/**"});');
        const warmStatements = warmParsed.items
            .filter((item): item is Extract<typeof item, { kind: "statement" }> => item.kind === "statement")
            .map((item) => item.statement);
        const warmRes = await daemon.dispatchClientAction({
            workspaceId: ws.workspaceId,
            actor: "acp://operator",
            contextSessionId: main.sessionId,
            statements: warmStatements,
        });
        assert.equal(warmRes[0]?.status, 200);

        // Set quota ~512 KiB below current (files + DB): deleting the 1 MiB file frees 1 MiB on disk
        // AND orphans 1 MiB in `contents` while adding a 1 MiB delete `#patch`, so staying under quota
        // REQUIRES collecting the orphaned 1 MiB `contents` row immediately!
        const baseline = await daemon.reclaimStorage();
        const tightQuota = baseline.bytesAfter - 512 * 1024;
        assert.ok(tightQuota > baseline.bytesAfter - 1024 * 1024);
        process.env.PLURNK_SERVICE_STORAGE_QUOTA_BYTES = String(tightQuota);

        // Observe exceeded state so quota gauge is armed, then run the loop.
        const preStatus = await daemon.storageStatus({ workspaceId: ws.workspaceId, refresh: true });
        assert.equal(preStatus.state, "exceeded");

        const loop = await daemon.runLoop({
            workspaceId: ws.workspaceId,
            sessionId: main.sessionId,
            prompt: "Delete archive/rockford-2025-export.bin and create summary.md.",
        });

        const finalLoops = await waitForDb(
            () => daemon.listSessionLoops({ workspaceId: ws.workspaceId, sessionId: main.sessionId }),
            (rows) => rows.some((r) => r.id === loop.loopId && r.status !== 100 && r.status !== 102),
            { timeoutMs: 10_000 },
        );
        const loopRow = finalLoops.find((r) => r.id === loop.loopId);
        const logRows = await daemon.readLog({ workspaceId: ws.workspaceId, sessionId: main.sessionId, loopId: loop.loopId });
        assert.equal(loopRow?.status, 200, `loop status=${loopRow?.status}; logs=${JSON.stringify(logRows.map((r) => ({ id: r.id, op: r.op, statusRx: r.statusRx, rx: r.rx })))}`);

        // Zero 507 refusals! Both kill and immediate next-turn edit succeeded with 200.
        assert.equal(logRows.some((r) => r.statusRx === 507), false, `unexpected 507 refusal: ${JSON.stringify(logRows.filter((r) => r.statusRx === 507))}`);
        assert.ok(logRows.some((r) => r.op === "kill" && r.statusRx === 200), "kill succeeded");
        assert.ok(logRows.some((r) => r.op === "edit" && r.statusRx === 200), "immediate next-turn edit succeeded 200");

        // Verify Turn 2's packet footer did NOT falsely report exceeded after kill freed space.
        const turn2Packet = provider.received[1].map(chatMessageText).join("\n");
        assert.equal(turn2Packet.includes('"state":"exceeded"'), false, `Turn 2 packet falsely reported exceeded:\n${turn2Packet}`);

        // 2. Seed a large Extended Storage entry (`workspace:///huge-notes.md`), trigger exceeded state,
        // verify it appears as kind="entry" in ## Storage Quota, and verify plurnk.kill frees space immediately.
        const hugeNotesBody = "m".repeat(512 * 1024);
        await db.crud_publish_entry.get({
            workspace_id: ws.workspaceId,
            scheme: "workspace",
            authority: "",
            pathname: "/huge-notes.md",
            attributes: null,
            default_channel: "body",
            output: 0,
            synced_sig: null,
            create_only: 0,
            channels: JSON.stringify({
                body: {
                    content: hugeNotesBody,
                    mimetype: "text/markdown",
                    weight: 100,
                    content_hash: contentHash(hugeNotesBody),
                    state: "static",
                    producer_result: null,
                },
            }),
        });
        const extBaseline = await daemon.reclaimStorage();
        const extQuota = extBaseline.bytesAfter - 128 * 1024;
        assert.ok(extQuota > extBaseline.bytesAfter - 512 * 1024);
        process.env.PLURNK_SERVICE_STORAGE_QUOTA_BYTES = String(extQuota);
        const preExtStatus = await daemon.storageStatus({ workspaceId: ws.workspaceId, refresh: true });
        assert.equal(preExtStatus.state, "exceeded");
        assert.ok(preExtStatus.largest.some((item) => item.kind === "entry" && item.path === "workspace:///huge-notes.md"));

        const extLoop = await daemon.runLoop({
            workspaceId: ws.workspaceId,
            sessionId: main.sessionId,
            prompt: "Clear workspace:///huge-notes.md and create after-extended-kill.md.",
        });
        await waitForDb(
            () => daemon.listSessionLoops({ workspaceId: ws.workspaceId, sessionId: main.sessionId }),
            (rows) => rows.some((r) => r.id === extLoop.loopId && r.status === 200),
            { timeoutMs: 10_000 },
        );
        const extTurn1Packet = provider.received[3].map(chatMessageText).join("\n");
        assert.ok(extTurn1Packet.includes('"kind":"entry"'), `expected kind=entry in packet:\n${extTurn1Packet}`);
        assert.ok(extTurn1Packet.includes("workspace:///huge-notes.md"));
        const extLogs = await daemon.readLog({ workspaceId: ws.workspaceId, sessionId: main.sessionId, loopId: extLoop.loopId });
        assert.equal(extLogs.some((r) => r.statusRx === 507), false, `unexpected 507 after Extended Storage kill: ${JSON.stringify(extLogs.filter((r) => r.statusRx === 507))}`);
        assert.ok(extLogs.some((r) => r.op === "kill" && r.statusRx === 200));
        assert.ok(extLogs.some((r) => r.op === "edit" && r.statusRx === 200));

        // 3. Seed an orphaned row directly in `contents` and verify operator `daemon.reclaimStorage()`
        // collects it and returns a validated ServiceStorageReclaimResult without WAL internals.
        process.env.PLURNK_SERVICE_STORAGE_QUOTA_BYTES = "-1";
        const orphanBody = "z".repeat(256 * 1024);
        const orphanHash = contentHash(orphanBody);
        await db.crud_publish_entry.get({
            workspace_id: ws.workspaceId,
            scheme: "workspace",
            authority: "",
            pathname: "/orphan-reclaim-check.txt",
            attributes: null,
            default_channel: "body",
            output: 0,
            synced_sig: null,
            create_only: 0,
            channels: JSON.stringify({
                body: {
                    content: orphanBody,
                    mimetype: "text/plain",
                    weight: 100,
                    content_hash: orphanHash,
                    state: "static",
                    producer_result: null,
                },
            }),
        });
        const orphanEntry = await db.crud_find_workspace_entry.get<{ id: number }>({
            workspace_id: ws.workspaceId,
            scheme: "workspace",
            authority: "",
            pathname: "/orphan-reclaim-check.txt",
        });
        assert.ok(orphanEntry !== undefined);
        await db.crud_delete_entry.run({ entry_id: orphanEntry.id });

        const operatorReclaim = await daemon.reclaimStorage();
        Validator.assertServiceStorageReclaimResult(operatorReclaim);
        assert.ok(operatorReclaim.collectedContents >= 1, `expected operator reclaimStorage to collect orphaned content, got ${JSON.stringify(operatorReclaim)}`);
        assert.ok(operatorReclaim.reclaimedPages >= 1, `expected operator reclaimStorage to vacuum freed pages, got ${JSON.stringify(operatorReclaim)}`);
    });
});
