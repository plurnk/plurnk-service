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
import ChannelWrite from "../../src/schemes/ChannelWrite.ts";
import type { Db } from "../../src/sql/Db.ts";
import { contentHash } from "../../src/sql/content-hash.ts";
import HostPaths from "../../src/config/HostPaths.ts";
import LoopLifecycle from "../../src/session/LoopLifecycle.ts";
import RuntimeSession from "../../src/session/RuntimeSession.ts";
import Daemon from "../../src/server/Daemon.ts";
import DispatchAsPlurnk from "../../src/server/dispatch-as-plurnk.ts";
import { makeMockResponse } from "./_mock.ts";
import { insertLoop, insertSession, openMigrated, seedEntryWithChannel } from "./_db.ts";
import { waitForDb } from "./_rpc.ts";
import SearchIndex from "../../src/content/_search-index.ts";
import { DEFAULT_MIMETYPES, makeSchemeCtx } from "./_scheme.ts";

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
            // Turn 4 (still exceeded): propose removing the large archive file and deleting an idle child fork.
            makeMockResponse([
                'await plurnk.storage({"action":"remove_path","path":"heavy/archive.bin"});',
                'await plurnk.storage({"action":"delete_session","session":"idle-child"});',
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
        const child = await daemon.forkSession({ workspaceId: ws.workspaceId, sessionId: main.sessionId, name: "idle-child" });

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
        assert.match(readSessions.entry?.channels.body?.content ?? "", /idle-child/);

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
            if (event === "xyz.plurnk.storage.changed") storageEvents.push(payload);
        });
        // Turn 4 submits two proposal-gated host actions (remove_path & delete_session) sequentially;
        // approve each proposal as it arrives (and any subsequent edit proposal if review gates it).
        const resolvedProposalIds = new Set<number>();
        const offProposals = daemon.subscribeToEvents((_ws, event, payload) => {
            if (event !== "xyz.plurnk.loop.proposal") return;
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
        assert.equal(await daemon.readSession({ workspaceId: ws.workspaceId, identity: { id: child.sessionId } }), null, "idle-child deleted");
        assert.ok(storageEvents.length >= 1, "xyz.plurnk.storage.changed event emitted on transition/reclaim");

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
            if (event === "xyz.plurnk.workspace.deleted") wsDeletedEvents.push(payload);
        });

        // 1. Confined workspace defaults deleteFiles = true and deletes directory + DB rows + stateDir.
        const deletedConfined = await daemon.deleteWorkspace({ workspaceId: wsConfined.workspaceId });
        assert.equal(deletedConfined.id, wsConfined.workspaceId);
        assert.equal(deletedConfined.name, wsConfined.workspaceName);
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

        // Under confined policy, explicit deleteFiles=true on an unconfined workspace is rejected 403 upfront without mutating DB or files!
        process.env.PLURNK_SERVICE_PROJECT_ROOT_BASE = confinedBase;
        const confinedDeleteErr = await problemOf(daemon.deleteWorkspace({ workspaceId: wsUnconfined.workspaceId, deleteFiles: true }));
        assert.equal(confinedDeleteErr.status, 403);
        assert.match(confinedDeleteErr.type, /delete-files-confined$/u);
        assert.equal(await exists(join(unconfinedDir, "keep-me.txt")), true);
        assert.equal((await daemon.listWorkspaces({ archived: undefined })).some((w) => w.id === wsUnconfined.workspaceId), true);

        process.env.PLURNK_SERVICE_PROJECT_ROOT_BASE = "";
        const deletedUnconfined = await daemon.deleteWorkspace({ workspaceId: wsUnconfined.workspaceId });
        assert.equal(deletedUnconfined.id, wsUnconfined.workspaceId);
        assert.equal(deletedUnconfined.deletedFiles, false);
        assert.equal(await exists(join(unconfinedDir, "keep-me.txt")), true, "unconfined folder preserved by default");

        // Explicit deleteFiles=true on $HOME is rejected 403 upfront!
        const wsHome = await daemon.createWorkspace({ name: "home-ws", projectRoot: sandbox });
        const homeDeleteErr = await problemOf(daemon.deleteWorkspace({ workspaceId: wsHome.workspaceId, deleteFiles: true }));
        assert.equal(homeDeleteErr.status, 403);
        assert.match(homeDeleteErr.type, /delete-files-forbidden$/u);
        await daemon.deleteWorkspace({ workspaceId: wsHome.workspaceId, deleteFiles: false });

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

test("{§workspace-horizon} {§storage-quota} storage:/// and plurnk.storage confine workspaces and largest to active workspace, erase delete_workspace, guard .git/!glob/symlinks/metacharacters on remove_path, and support session-less readEntry", async () => {
    await withFileDaemon({
        provider: null,
        env: {
            PLURNK_SERVICE_PROPOSALS: "accept",
            PLURNK_SERVICE_PROJECT_ROOT_BASE: "",
        },
    }, async ({ daemon, db, sandbox }) => {
        const realAlphaDir = join(sandbox, "real-alpha");
        const symlinkAlphaDir = join(sandbox, "link-alpha");
        const bravoDir = join(sandbox, "bravo");
        await mkdir(join(realAlphaDir, "exports", "v1[draft]*"), { recursive: true });
        await mkdir(join(realAlphaDir, "exports", "v1a"), { recursive: true });
        await mkdir(join(realAlphaDir, "subrepo", ".git"), { recursive: true });
        await mkdir(bravoDir, { recursive: true });
        await symlink(realAlphaDir, symlinkAlphaDir);

        await writeFile(join(realAlphaDir, "keep.txt"), "keep\n");
        await writeFile(join(realAlphaDir, "secret-excluded.txt"), "protected by !glob\n");
        await writeFile(join(realAlphaDir, "exports", "v1[draft]*", "dump.bin"), Buffer.alloc(32 * 1024, 0x51));
        await writeFile(join(realAlphaDir, "exports", "v1a", "sibling.bin"), Buffer.alloc(16 * 1024, 0x52));
        await writeFile(join(realAlphaDir, "subrepo", ".git", "HEAD"), "ref: refs/heads/main\n");
        await writeFile(join(bravoDir, "foreign-heavy.bin"), Buffer.alloc(128 * 1024, 0x53));

        await execFileAsync("git", ["init", "-q", realAlphaDir]);

        const alpha = await daemon.createWorkspace({ name: "alpha", projectRoot: symlinkAlphaDir });
        const bravo = await daemon.createWorkspace({ name: "bravo", projectRoot: bravoDir });

        // Session-less readEntry works on a 0-session workspace (resolving _plurnk runtime session) and serves mcp:///plurnk.json.
        const plurnkToolsRead = await daemon.readEntry({ workspaceId: alpha.workspaceId, target: "mcp:///plurnk.json" });
        assert.equal(plurnkToolsRead.status, 200);
        const toolsJson = JSON.parse(plurnkToolsRead.entry?.channels.body?.content ?? "{}") as { tools?: Array<{ name: string; inputSchema?: Record<string, unknown> }> };
        const storageDef = toolsJson.tools?.find((t) => t.name === "storage");
        assert.ok(storageDef !== undefined);
        assert.equal(JSON.stringify(storageDef.inputSchema).includes("delete_workspace"), false, "delete_workspace erased from plurnk.storage schema");

        // Exclude secret-excluded.txt via !glob.
        await daemon.invokeModuleAction(
            "workspace.members.add",
            { files: ["exports/**", "!secret-excluded.txt"] },
            { scope: "workspace", workspaceId: alpha.workspaceId },
        );

        // 1. Operator service.storage.status sees both workspaces, while storage:/// and plurnk.storage(status) see ONLY alpha + host aggregates!
        process.env.PLURNK_SERVICE_STORAGE_QUOTA_SCOPE = "all";
        const serviceStatus = await daemon.storageStatus({ workspaceId: alpha.workspaceId, refresh: true });
        assert.equal(serviceStatus.workspaces.length, 2);

        const schemeStatusRes = await daemon.readEntry({ workspaceId: alpha.workspaceId, target: "storage:///" });
        assert.equal(schemeStatusRes.status, 200);
        const schemeStatus = JSON.parse(schemeStatusRes.entry?.channels.body?.content ?? "{}") as ServiceStorageStatus;
        assert.equal(schemeStatus.usedBytes, serviceStatus.usedBytes, "retains daemon aggregate usedBytes");
        assert.deepEqual(schemeStatus.workspaces.map((w) => w.name), ["alpha"], "confines workspaces to active workspace");
        assert.equal(schemeStatus.largest.some((i) => i.workspace === "bravo"), false, "omits foreign workspaces from largest");

        const runClientStorage = async (body: Record<string, unknown>) => {
            const parsed = PlurnkParser.parseStatements(`await plurnk.storage(${JSON.stringify(body)});`);
            const statements = parsed.items
                .filter((item): item is Extract<typeof item, { kind: "statement" }> => item.kind === "statement")
                .map((item) => item.statement);
            const [res] = await daemon.dispatchClientAction({
                workspaceId: alpha.workspaceId,
                actor: "acp://operator",
                statements,
            });
            return res;
        };

        const toolStatusExec = await runClientStorage({ action: "status" });
        assert.equal(toolStatusExec?.status, 200);
        const runtimeSessionId = await RuntimeSession.ensure(db, alpha.workspaceId);
        const toolLogs = await daemon.readLog({ workspaceId: alpha.workspaceId, sessionId: runtimeSessionId, limit: 1 });
        const execTarget = (toolLogs[0]?.attrs as { stream?: string } | undefined)?.stream;
        assert.ok(typeof execTarget === "string", `expected exec:///plurnk/ stream in ${JSON.stringify(toolLogs)}`);
        const toolEntry = await daemon.readEntry({ workspaceId: alpha.workspaceId, target: execTarget });
        const toolStatus = JSON.parse(toolEntry.entry?.channels.results?.content ?? "{}") as ServiceStorageStatus;
        assert.deepEqual(toolStatus.workspaces.map((w) => w.name), ["alpha"]);
        assert.equal(toolStatus.largest.some((i) => i.workspace === "bravo"), false);

        // 2. Erased delete_workspace is refused with 400 action-invalid; bravo remains untouched.
        const deletedWsAttempt = await runClientStorage({ action: "delete_workspace", workspace: "bravo" });
        assert.equal(deletedWsAttempt?.status, 400);
        assert.equal((await daemon.listWorkspaces({ archived: undefined })).some((w) => w.id === bravo.workspaceId), true);

        // 3. remove_path blocks .git, nested .git directories, and !glob-excluded files with 403.
        assert.equal((await runClientStorage({ action: "remove_path", path: ".git" }))?.status, 403);
        assert.equal((await runClientStorage({ action: "remove_path", path: ".git/HEAD" }))?.status, 403);
        assert.equal((await runClientStorage({ action: "remove_path", path: "subrepo" }))?.status, 403);
        assert.equal((await runClientStorage({ action: "remove_path", path: "secret-excluded.txt" }))?.status, 403);
        assert.equal(await exists(join(realAlphaDir, ".git")), true);
        assert.equal(await exists(join(realAlphaDir, "secret-excluded.txt")), true);

        // 4. remove_path through symlinked projectRoot removes literal metacharacter folder without clobbering exports/v1a, and emits source="client"!
        const fileEvents: Array<{ source: string; paths: readonly string[] }> = [];
        const off = daemon.subscribeToEvents((_ws, event, payload) => {
            if (event === "xyz.plurnk.workspace.file-changed") {
                fileEvents.push(payload as { source: string; paths: readonly string[] });
            }
        });
        await daemon.writeWorkspaceFile({
            workspaceId: alpha.workspaceId,
            path: "exports/v1[draft]*/created.txt",
            content: "created\n",
            createOnly: true,
        });
        await daemon.writeWorkspaceFile({
            workspaceId: alpha.workspaceId,
            path: "exports/v1a/keep-created.txt",
            content: "keep\n",
            createOnly: true,
        });
        fileEvents.length = 0;

        const removeRes = await runClientStorage({ action: "remove_path", path: "exports/v1[draft]*" });
        off();
        assert.equal(removeRes?.status, 200);
        assert.equal(await exists(join(realAlphaDir, "exports", "v1[draft]*")), false);
        assert.equal(await exists(join(realAlphaDir, "exports", "v1a", "sibling.bin")), true, "glob metacharacters did not match sibling folder");
        assert.equal(await exists(join(realAlphaDir, "exports", "v1a", "keep-created.txt")), true);
        const remainingListed = await daemon.listWorkspaceFiles({ workspaceId: alpha.workspaceId });
        assert.equal(remainingListed.items.some((i) => i.path === "exports/v1a/keep-created.txt"), true, "sibling creation record preserved");
        assert.ok(fileEvents.some((e) => e.source === "client" && e.paths.includes("exports/v1[draft]*")));

        // 5. Non-LoopDocs _plurnk mutations obey 507 write admission when quota is exceeded!
        process.env.PLURNK_SERVICE_STORAGE_QUOTA_BYTES = "1024";
        const plurnkWriteStatements = PlurnkParser.parseStatements('await plurnk.edit({"path":"workspace:///over-quota.md","text":"blocked"});').items
            .filter((item): item is Extract<typeof item, { kind: "statement" }> => item.kind === "statement")
            .map((item) => item.statement);
        const plurnkErr = await problemOf(
            DispatchAsPlurnk.dispatch(daemon.engine, db, alpha.workspaceId, runtimeSessionId, plurnkWriteStatements),
        );
        assert.equal(plurnkErr.status, 507, "mutating _plurnk write onto workspace:/// is refused with 507");
        assert.equal(plurnkErr.type, "https://problems.plurnk.xyz/storage/quota-exceeded");
    });
});

test("{§storage-quota} {§content-store} {§session-initialization-entry} {§persistent-search-index}: multi-workspace chat workload deduplicates content store, excludes synthetic JSON tool schemas from symbol_defs, sheds pressure envelopes on reclaim, and frees pages on workspace.delete (#1695)", async () => {
    const sandbox = await mkdtemp(join(tmpdir(), "plurnk-chat-dedup-"));
    const stateDir = join(sandbox, "state");
    const cacheDir = join(sandbox, "cache");
    const configDir = join(sandbox, "config");
    const dataDir = join(sandbox, "data");
    await Promise.all([
        mkdir(stateDir, { recursive: true }),
        mkdir(cacheDir, { recursive: true }),
        mkdir(configDir, { recursive: true }),
        mkdir(dataDir, { recursive: true }),
    ]);
    const dbPath = join(dataDir, "plurnk.db");
    const hostPaths = new HostPaths({
        env: {
            XDG_STATE_HOME: stateDir,
            XDG_CACHE_HOME: cacheDir,
            XDG_CONFIG_HOME: configDir,
            XDG_DATA_HOME: dataDir,
            ...(process.env.PLURNK_SERVICE_HOST_CACHE_DB === undefined ? {} : { PLURNK_SERVICE_HOST_CACHE_DB: process.env.PLURNK_SERVICE_HOST_CACHE_DB }),
        },
        home: sandbox,
    });
    const saved = new Map<string, string | undefined>();
    const setEnv = (k: string, v: string) => {
        if (!saved.has(k)) saved.set(k, process.env[k]);
        process.env[k] = v;
    };
    setEnv("PLURNK_SERVICE_FILES_ITEMS", "-1");
    setEnv("PLURNK_SERVICE_STORAGE_QUOTA_SCOPE", "state");
    setEnv("PLURNK_SERVICE_STORAGE_QUOTA_BYTES", String(10 * 1024 * 1024));
    setEnv("PLURNK_SERVICE_RETAIN_PRESSURE_TURNS", "2");
    setEnv("PLURNK_SERVICE_RECLAIM_MIN_FREE_BYTES", "0");

    const responses = Array.from({ length: 12 }, (_, idx) =>
        makeMockResponse(`await plurnk.done({"text":${JSON.stringify(`Chat answer #${idx + 1}: ${"helpful concise reply ".repeat(25)}`)}});`, 80),
    );
    const provider = new Mock({ contextWindow: 65_536, responses });
    const db = await openMigrated(dbPath);
    const daemon = new Daemon({ db, dbPath, hostPaths, provider, mimetypes: DEFAULT_MIMETYPES });
    try {
        await daemon.start();
        const roomA = await daemon.createWorkspace({ name: "chat-room-a" });
        const roomB = await daemon.createWorkspace({ name: "chat-room-b" });
        const { sessionId: sessA } = await daemon.createSession({ workspaceId: roomA.workspaceId, name: "bot" });
        const { sessionId: sessB } = await daemon.createSession({ workspaceId: roomB.workspaceId, name: "bot" });

        // Run 12 1-turn chat loops across the 2 chat tenants
        for (let i = 0; i < 6; i += 1) {
            const loopA = await daemon.runLoop({
                workspaceId: roomA.workspaceId,
                sessionId: sessA,
                prompt: `User turn ${i + 1} in room A: ${"question text ".repeat(20)}`,
            });
            await waitForDb(
                async () => (await daemon.listSessionLoops({ workspaceId: roomA.workspaceId, sessionId: sessA })).find((l) => l.id === loopA.loopId)?.status,
                (s) => s === 200,
                { timeoutMs: 8_000 },
            );
            const loopB = await daemon.runLoop({
                workspaceId: roomB.workspaceId,
                sessionId: sessB,
                prompt: `User turn ${i + 1} in room B: ${"question text ".repeat(20)}`,
            });
            await waitForDb(
                async () => (await daemon.listSessionLoops({ workspaceId: roomB.workspaceId, sessionId: sessB })).find((l) => l.id === loopB.loopId)?.status,
                (s) => s === 200,
                { timeoutMs: 8_000 },
            );
        }

        // Verify synthetic mcp:///*.json tool schemas excluded from symbol_defs / FTS while mcp:///*.md stays indexed
        const dispositions = await db.digest_channel_dispositions.all<{ scheme: string; pathname: string; disposition: string; reason: string | null }>({});
        const mcpJsonExcluded = dispositions.filter((d) => d.scheme === "mcp" && d.pathname.endsWith(".json"));
        assert.ok(mcpJsonExcluded.length > 0, "synthetic mcp:///*.json schemas are marked excluded");
        assert.ok(mcpJsonExcluded.every((d) => d.disposition === "excluded" && d.reason === "generated-tool-schema"));

        const statusBefore = await daemon.storageStatus({ refresh: true, readOnly: true });
        assert.ok(
            statusBefore.usedBytes < 4.5 * 1024 * 1024,
            `expected deduplicated 2-workspace chat footprint (including uncheckpointed WAL) < 4.5 MiB, got ${statusBefore.usedBytes} B`,
        );
        assert.ok(statusBefore.breakdown.sessionsBytes > 0, "sessionsBytes accounts for unified session packets and logs");

        // Enter quota pressure and run `reclaimStorage()` -> actively retires completed chat envelopes down to PLURNK_SERVICE_RETAIN_PRESSURE_TURNS (2) and frees pages!
        setEnv("PLURNK_SERVICE_STORAGE_QUOTA_BYTES", String(Math.max(65_536, Math.floor(statusBefore.usedBytes * 1.05))));
        const reclaimed = await daemon.reclaimStorage();
        assert.ok(reclaimed.retiredPackets > 0, `expected pressure reclaim to retire old chat packets, got ${JSON.stringify(reclaimed)}`);
        assert.equal(reclaimed.retiredResponses, 10, "10 of 12 completed 1-turn chat responses retired down to PLURNK_SERVICE_RETAIN_PRESSURE_TURNS=2");
        assert.ok(reclaimed.reclaimedPages > 0, "incremental_vacuum returned freed SQLite pages to the OS");
        assert.ok(reclaimed.reclaimedBytes > 0, "physical usedBytes shrank after pressure reclaim");
        assert.ok(
            reclaimed.bytesAfter < 1.5 * 1024 * 1024,
            `expected post-reclaim physical footprint < 1.5 MiB across 2 chat tenants, got ${reclaimed.bytesAfter} B`,
        );

        // Deleting a chat workspace physically frees additional pages immediately instead of 0 B!
        const deleted = await daemon.deleteWorkspace({ workspaceId: roomB.workspaceId });
        assert.equal(deleted.id, roomB.workspaceId);
        assert.ok(deleted.reclaimedBytes > 0, `expected workspace.delete to reclaim physical bytes > 0, got ${deleted.reclaimedBytes}`);
    } finally {
        await daemon.stop();
        await db.close();
        for (const [k, v] of saved) {
            if (v === undefined) delete process.env[k];
            else process.env[k] = v;
        }
        await rm(sandbox, { recursive: true, force: true });
    }
});

test("{§content-store} {§storage-quota}: startup prepareStorage and quota-pressure boot pass drain freelist, truncate WAL, and shed pressured turns before serving passive /storage (#1698)", async () => {
    const sandbox = await mkdtemp(join(tmpdir(), "plurnk-boot-reclaim-1698-"));
    const stateDir = join(sandbox, "state");
    const cacheDir = join(sandbox, "cache");
    const configDir = join(sandbox, "config");
    const dataDir = join(sandbox, "data");
    await Promise.all([
        mkdir(stateDir, { recursive: true }),
        mkdir(cacheDir, { recursive: true }),
        mkdir(configDir, { recursive: true }),
        mkdir(dataDir, { recursive: true }),
    ]);
    const dbPath = join(dataDir, "plurnk.db");
    const hostPaths = new HostPaths({
        env: {
            XDG_STATE_HOME: stateDir,
            XDG_CACHE_HOME: cacheDir,
            XDG_CONFIG_HOME: configDir,
            XDG_DATA_HOME: dataDir,
            ...(process.env.PLURNK_SERVICE_HOST_CACHE_DB === undefined ? {} : { PLURNK_SERVICE_HOST_CACHE_DB: process.env.PLURNK_SERVICE_HOST_CACHE_DB }),
        },
        home: sandbox,
    });
    const saved = new Map<string, string | undefined>();
    const setEnv = (k: string, v: string) => {
        if (!saved.has(k)) saved.set(k, process.env[k]);
        process.env[k] = v;
    };
    setEnv("PLURNK_SERVICE_FILES_ITEMS", "-1");
    setEnv("PLURNK_SERVICE_STORAGE_QUOTA_SCOPE", "state");
    setEnv("PLURNK_SERVICE_STORAGE_QUOTA_BYTES", "-1");
    setEnv("PLURNK_SERVICE_RETAIN_PRESSURE_TURNS", "2");
    setEnv("PLURNK_SERVICE_RECLAIM_MIN_FREE_BYTES", "0");

    try {
        // Phase 1: accumulate 10 completed chat turns while quota is unlimited (-1) so all 10 packet/response envelopes stay resident.
        const responses = Array.from({ length: 10 }, (_, idx) =>
            makeMockResponse(`await plurnk.done({"text":${JSON.stringify(`Boot test reply #${idx + 1}: ${"payload ".repeat(120)}`)}});`, 80),
        );
        const db1 = await openMigrated(dbPath);
        const daemon1 = new Daemon({ db: db1, dbPath, hostPaths, provider: new Mock({ contextWindow: 65_536, responses }), mimetypes: DEFAULT_MIMETYPES });
        let baselineUsedBytes = 0;
        try {
            await daemon1.start();
            const room = await daemon1.createWorkspace({ name: "boot-pressure-room" });
            const { sessionId } = await daemon1.createSession({ workspaceId: room.workspaceId, name: "bot" });
            for (let i = 0; i < 10; i += 1) {
                const loop = await daemon1.runLoop({
                    workspaceId: room.workspaceId,
                    sessionId,
                    prompt: `Message ${i + 1}: ${"context ".repeat(60)}`,
                });
                await waitForDb(
                    async () => (await daemon1.listSessionLoops({ workspaceId: room.workspaceId, sessionId })).find((l) => l.id === loop.loopId)?.status,
                    (s) => s === 200,
                    { timeoutMs: 8_000 },
                );
            }
            baselineUsedBytes = (await daemon1.storageStatus({ refresh: true, readOnly: true })).usedBytes;
        } finally {
            await daemon1.stop();
            await db1.close();
        }

        // Phase 2: boot a fresh daemon with a tight quota where baselineUsedBytes sits in "exceeded" (95% of baselineUsedBytes).
        // Without a manual `reclaimStorage()` call, `daemon2.start()` must drain freelist/WAL and run pressure retention at boot!
        setEnv("PLURNK_SERVICE_STORAGE_QUOTA_BYTES", String(Math.max(65_536, Math.floor(baselineUsedBytes * 0.95))));
        const db2 = await openMigrated(dbPath);
        const daemon2 = new Daemon({ db: db2, dbPath, hostPaths, provider: new Mock({ contextWindow: 65_536, responses: [] }), mimetypes: DEFAULT_MIMETYPES });
        try {
            await daemon2.start();
            const immediatePassive = await daemon2.storageStatus({ refresh: true, readOnly: true });
            assert.equal(
                immediatePassive.state,
                "normal",
                `expected boot pressure reclaim + WAL truncate to bring tenant straight to normal before first passive probe, got ${JSON.stringify({
                    state: immediatePassive.state,
                    usedBytes: immediatePassive.usedBytes,
                    quotaBytes: immediatePassive.quotaBytes,
                    reclaimableBytes: immediatePassive.reclaimableBytes,
                })}`,
            );
            assert.equal(immediatePassive.reclaimableBytes, 0, "freelist and WAL were drained during startup prepareStorage");
            assert.ok(immediatePassive.usedBytes < baselineUsedBytes, "boot pressure pass shrank on-disk DB footprint");
        } finally {
            await daemon2.stop();
            await db2.close();
        }
    } finally {
        for (const [k, v] of saved) {
            if (v === undefined) delete process.env[k];
            else process.env[k] = v;
        }
        await rm(sandbox, { recursive: true, force: true });
    }
});

test("{§storage-quota} {§stream-control} settled exec:/// channels surface per-channel in largest and scoped #stdout kill reclaims quota immediately while whole-address kill is a 204 no-op (#1711)", async () => {
    const provider = new Mock({
        contextWindow: 100_000,
        responses: [
            makeMockResponse([
                'await plurnk.kill({"path":"exec:///sh/heavy001"});',
                'await plurnk.kill({"path":"exec:///sh/heavy001#stdout"});',
            ].join("\n")),
            makeMockResponse('await plurnk.edit({"path":"workspace:///recovered-after-exec-kill.md","content":"recovered cleanly"});'),
            makeMockResponse('await plurnk.done({"text":"Cleared settled exec output channel and recovered quota."});'),
        ],
    });

    await withFileDaemon({
        provider,
        env: { PLURNK_SERVICE_PROPOSALS: "accept" },
    }, async ({ daemon, db }) => {
        const ws = await daemon.createWorkspace({ name: "exec-quota", projectRoot: null });
        const main = await daemon.createSession({ workspaceId: ws.workspaceId, name: "main" });
        const worker = await daemon.createSession({ workspaceId: ws.workspaceId, name: "worker" });

        // Seed a heavy settled exec:/// output (768 KiB segmented stdout, closed subscription).
        const settledEntryId = await seedEntryWithChannel(db, {
            workspaceId: ws.workspaceId,
            scheme: "exec",
            pathname: "/sh/heavy001",
            channel: "stdout",
            content: `${"x".repeat(768 * 1024)}\n`,
            mimetype: "text/stream",
            output: true,
        });
        const settledSubId = await ChannelWrite.openSubscription(db, {
            sessionId: main.sessionId,
            entryId: settledEntryId,
            scheme: "exec",
            handle: "sh: /sh/heavy001",
        });
        await ChannelWrite.closeSubscription(db, { subscriptionId: settledSubId, result: { status: 200 } });

        // Seed a heavy ACTIVE exec:/// stream (open subscription on worker) — must stay excluded from largest.
        const activeEntryId = await seedEntryWithChannel(db, {
            workspaceId: ws.workspaceId,
            scheme: "exec",
            pathname: "/sh/live0001",
            channel: "stdout",
            content: `${"y".repeat(256 * 1024)}\n`,
            mimetype: "text/stream",
            output: true,
        });
        await ChannelWrite.openSubscription(db, {
            sessionId: worker.sessionId,
            entryId: activeEntryId,
            scheme: "exec",
            handle: "sh: /sh/live0001",
        });

        const baseline = await daemon.reclaimStorage();
        const quota = baseline.bytesAfter - 128 * 1024;
        assert.ok(quota > baseline.bytesAfter - 768 * 1024);
        process.env.PLURNK_SERVICE_STORAGE_QUOTA_BYTES = String(quota);

        const pre = await daemon.storageStatus({ workspaceId: ws.workspaceId, refresh: true });
        assert.equal(pre.state, "exceeded");
        assert.ok(
            pre.largest.some((item) => item.kind === "entry" && item.path === "exec:///sh/heavy001#stdout"),
            `expected settled exec:///sh/heavy001#stdout in largest, got ${JSON.stringify(pre.largest)}`,
        );
        assert.equal(
            pre.largest.some((item) => (item.path ?? "").startsWith("exec:///sh/live0001")),
            false,
            "active exec:/// stream must not be listed in largest as a settled cleanup entry",
        );

        const loop = await daemon.runLoop({
            workspaceId: ws.workspaceId,
            sessionId: main.sessionId,
            prompt: "Free space by deleting exec:///sh/heavy001#stdout and write recovered note.",
        });
        await waitForDb(
            () => daemon.listSessionLoops({ workspaceId: ws.workspaceId, sessionId: main.sessionId }),
            (rows) => rows.some((r) => r.id === loop.loopId && r.status === 200),
            { timeoutMs: 10_000 },
        );

        const turn1Packet = provider.received[0].map(chatMessageText).join("\n");
        const quotaStart = turn1Packet.indexOf("## Storage Quota");
        assert.ok(quotaStart >= 0, `expected ## Storage Quota in packet:\n${turn1Packet}`);
        const quotaEnd = turn1Packet.indexOf("\n## ", quotaStart + 1);
        const quotaSection = quotaEnd >= 0 ? turn1Packet.slice(quotaStart, quotaEnd) : turn1Packet.slice(quotaStart);
        assert.ok(quotaSection.includes("exec:///sh/heavy001#stdout"), `expected exec:///sh/heavy001#stdout in ## Storage Quota:\n${quotaSection}`);
        assert.equal(quotaSection.includes("exec:///sh/live0001"), false, `active stream omitted from ## Storage Quota:\n${quotaSection}`);

        const logs = await daemon.readLog({ workspaceId: ws.workspaceId, sessionId: main.sessionId, loopId: loop.loopId });
        assert.equal(logs.some((r) => r.statusRx === 507), false, `unexpected 507 after settled exec:/// kill: ${JSON.stringify(logs)}`);
        assert.ok(logs.some((r) => r.op === "kill" && r.statusRx === 204), "whole-address kill returned 204 no-op");
        assert.ok(logs.some((r) => r.op === "kill" && r.statusRx === 200), "scoped #stdout kill deleted channel (200)");
        assert.ok(logs.some((r) => r.op === "edit" && (r.statusRx === 200 || r.statusRx === 201)));
        const gone = await db.crud_find_workspace_entry.get<{ id: number }>({
            workspace_id: ws.workspaceId,
            scheme: "exec",
            authority: "",
            pathname: "/sh/heavy001",
        });
        assert.equal(gone, undefined, "settled exec:///sh/heavy001 pruned after its last channel #stdout was deleted");
    });
});

test("{§storage-quota} model delete_session and largest confine session cleanup strictly to quiescent children, forks, and grandchildren — refusing self (409), active child (409), and siblings/detached forks (403) (#1711)", async () => {
    const provider = new Mock({
        contextWindow: 100_000,
        responses: [
            // Turn 1 in `main`: inspect status, try deleting self (409), active child (409), sibling (403), detached client fork (403),
            // then delete own quiescent grandchild, attached fork, and child (200).
            makeMockResponse([
                'await plurnk.storage({"action":"status"});',
                'await plurnk.storage({"action":"delete_session","session":"main"});',
                'await plurnk.storage({"action":"delete_session","session":"active-child"});',
                'await plurnk.storage({"action":"delete_session","session":"sibling-room"});',
                'await plurnk.storage({"action":"delete_session","session":"detached-fork"});',
                'await plurnk.storage({"action":"delete_session","session":"grandchild"});',
                'await plurnk.storage({"action":"delete_session","session":"child-fork"});',
                'await plurnk.storage({"action":"delete_session","session":"child-work"});',
            ].join("\n")),
            makeMockResponse('await plurnk.done({"text":"Lineage checked."});'),
            // Turn 1 in `sibling-room`: verify cannot delete `main` (403).
            makeMockResponse('await plurnk.storage({"action":"delete_session","session":"main"});'),
            makeMockResponse('await plurnk.done({"text":"Sibling check done."});'),
        ],
    });

    await withFileDaemon({
        provider,
        env: { PLURNK_SERVICE_PROPOSALS: "accept" },
    }, async ({ daemon, db }) => {
        const ws = await daemon.createWorkspace({ name: "lineage-ws", projectRoot: null });
        const main = await daemon.createSession({ workspaceId: ws.workspaceId, name: "main" });
        const sibling = await daemon.createSession({ workspaceId: ws.workspaceId, name: "sibling-room" });

        // Give `main` and `sibling-room` real history weight, then create attached fork, detached client fork,
        // quiescent child, active child, and grandchild under `main`.
        const lifecycle = new LoopLifecycle(db);
        const seedHistory = async (sessionId: number, label: string, settle = true, sequence = 1) => {
            const loopId = await insertLoop(db, sessionId, sequence, `${label} ${"h".repeat(16 * 1024)}`);
            if (settle) await lifecycle.finish(loopId, { status: 200 });
            return loopId;
        };
        await seedHistory(main.sessionId, "main-history");
        await seedHistory(sibling.sessionId, "sibling-history");

        // 1. Attached fork spawned by `main` using `sibling-room` as history donor (mirrors `plurnk.fork({ from: "session://sibling-room" })`).
        const childFork = await db.session_name_claim.get<{ id: number }>({
            workspace_id: ws.workspaceId,
            name: "child-fork",
            parent_session_id: main.sessionId,
            fork_source_session_id: sibling.sessionId,
            fork_through_log_entry_id: null,
            fork_snapshot: 1,
            owner: "_plurnk",
            persona: null,
            has_proposal_policy: 0,
            proposal_policy: null,
            has_capability_scope: 0,
            capability_scope: null,
            visibility: null,
        });
        assert.ok(childFork !== undefined);
        // 2. Sibling-owned fork that copied history from donor `main` (parent = sibling, donor = main) — must NOT be deletable by `main`.
        const detachedFork = await db.session_name_claim.get<{ id: number }>({
            workspace_id: ws.workspaceId,
            name: "detached-fork",
            parent_session_id: sibling.sessionId,
            fork_source_session_id: main.sessionId,
            fork_through_log_entry_id: null,
            fork_snapshot: 1,
            owner: "_plurnk",
            persona: null,
            has_proposal_policy: 0,
            proposal_policy: null,
            has_capability_scope: 0,
            capability_scope: null,
            visibility: null,
        });
        assert.ok(detachedFork !== undefined);
        await seedHistory(detachedFork.id, "detached-fork-history", true, 2);

        const childWorkId = await insertSession(db, ws.workspaceId, main.sessionId, "child-work");
        await seedHistory(childWorkId, "child-work-history");
        const activeChildId = await insertSession(db, ws.workspaceId, main.sessionId, "active-child");
        // Leave active-child's loop open (non-quiescent!).
        const activeChildLoopId = await seedHistory(activeChildId, "active-child-history", false);
        const grandchildId = await insertSession(db, ws.workspaceId, childWorkId, "grandchild");
        await seedHistory(grandchildId, "grandchild-history");

        // Operator view (no callerSessionId) still sees main, sibling-room, and detached-fork in largest.
        const opStatus = await daemon.storageStatus({ workspaceId: ws.workspaceId, refresh: true });
        const opSessionNames = opStatus.largest.filter((i) => i.kind === "session").map((i) => i.session);
        assert.ok(opSessionNames.includes("sibling-room"), `operator status should still see sibling-room: ${JSON.stringify(opSessionNames)}`);

        // Set quota into pressure so ## Storage Quota renders on main's turn 1.
        const reclaimed = await daemon.reclaimStorage();
        process.env.PLURNK_SERVICE_STORAGE_QUOTA_BYTES = String(Math.floor(reclaimed.bytesAfter / 0.88));

        const loop1 = await daemon.runLoop({ workspaceId: ws.workspaceId, sessionId: main.sessionId, prompt: "Inspect and delete sessions." });
        // Wait for Turn 1's storage actions to complete while active-child is still live, then settle active-child so main's loop can conclude 200.
        await waitForDb(
            () => daemon.readSession({ workspaceId: ws.workspaceId, identity: { id: childWorkId } }),
            (row) => row === null,
            { timeoutMs: 10_000 },
        );
        await lifecycle.finish(activeChildLoopId, { status: 200 });
        await waitForDb(
            () => daemon.listSessionLoops({ workspaceId: ws.workspaceId, sessionId: main.sessionId }),
            (rows) => rows.some((r) => r.id === loop1.loopId && r.status === 200),
            { timeoutMs: 10_000 },
        );

        // Verify ## Storage Quota never baited self, active child, sibling, or sibling-owned fork, while surfacing quiescent descendants.
        const turn1Packet = provider.received[0].map(chatMessageText).join("\n");
        const qStart = turn1Packet.indexOf("## Storage Quota");
        assert.ok(qStart >= 0, `expected ## Storage Quota in packet:\n${turn1Packet}`);
        const qEnd = turn1Packet.indexOf("\n## ", qStart + 1);
        const qJson = JSON.parse(turn1Packet.slice(qStart + "## Storage Quota\n".length, qEnd >= 0 ? qEnd : undefined)) as {
            largest?: Array<{ kind: string; session?: string }>;
        };
        const modelLargestSessions = (qJson.largest ?? []).filter((i) => i.kind === "session").map((i) => i.session);
        assert.equal(modelLargestSessions.includes("main"), false, `model largest must never include self: ${JSON.stringify(modelLargestSessions)}`);
        assert.equal(modelLargestSessions.includes("active-child"), false, `model largest must never include active child: ${JSON.stringify(modelLargestSessions)}`);
        assert.equal(modelLargestSessions.includes("sibling-room"), false, `model largest must never include sibling: ${JSON.stringify(modelLargestSessions)}`);
        assert.equal(modelLargestSessions.includes("detached-fork"), false, `model largest must never include sibling-owned fork: ${JSON.stringify(modelLargestSessions)}`);
        assert.ok(modelLargestSessions.includes("child-work"), `model largest should include quiescent child: ${JSON.stringify(modelLargestSessions)}`);

        // Verify delete_session outcomes: self -> 409, active-child -> 409 live-work, sibling & sibling-owned fork -> 403, quiescent descendants -> 200.
        const logs1 = await daemon.readLog({ workspaceId: ws.workspaceId, sessionId: main.sessionId, loopId: loop1.loopId });
        assert.ok(logs1.some((r) => r.statusRx === 409 && JSON.stringify(r.rx).includes("cannot-delete-current-session")), `expected 409 on self delete: ${JSON.stringify(logs1)}`);
        assert.ok(logs1.some((r) => r.statusRx === 409 && JSON.stringify(r.rx).includes("live-work")), `expected 409 live-work on active child delete: ${JSON.stringify(logs1)}`);
        assert.ok(
            logs1.filter((r) => r.statusRx === 403 && JSON.stringify(r.rx).includes("session-not-descendant")).length >= 2,
            `expected 403 session-not-descendant on both sibling-room and detached-fork: ${JSON.stringify(logs1)}`,
        );
        assert.ok(await daemon.readSession({ workspaceId: ws.workspaceId, identity: { id: activeChildId } }) !== null, "active-child survived");
        assert.ok(await daemon.readSession({ workspaceId: ws.workspaceId, identity: { id: sibling.sessionId } }) !== null, "sibling-room survived");
        assert.ok(await daemon.readSession({ workspaceId: ws.workspaceId, identity: { id: detachedFork.id } }) !== null, "detached-fork survived");
        assert.equal(await daemon.readSession({ workspaceId: ws.workspaceId, identity: { id: grandchildId } }), null, "grandchild deleted");
        assert.equal(await daemon.readSession({ workspaceId: ws.workspaceId, identity: { id: childFork.id } }), null, "child-fork deleted");
        assert.equal(await daemon.readSession({ workspaceId: ws.workspaceId, identity: { id: childWorkId } }), null, "child-work deleted");

        // Verify sibling-room cannot delete main either (403).
        const loop2 = await daemon.runLoop({ workspaceId: ws.workspaceId, sessionId: sibling.sessionId, prompt: "Try deleting sibling main." });
        await waitForDb(
            () => daemon.listSessionLoops({ workspaceId: ws.workspaceId, sessionId: sibling.sessionId }),
            (rows) => rows.some((r) => r.id === loop2.loopId && r.status === 200),
            { timeoutMs: 10_000 },
        );
        const logs2 = await daemon.readLog({ workspaceId: ws.workspaceId, sessionId: sibling.sessionId, loopId: loop2.loopId });
        assert.ok(logs2.some((r) => r.statusRx === 403 && JSON.stringify(r.rx).includes("session-not-descendant")), `expected 403 on cross-sibling delete: ${JSON.stringify(logs2)}`);
        assert.ok(await daemon.readSession({ workspaceId: ws.workspaceId, identity: { id: main.sessionId } }) !== null, "main survived");
    });
});

test("{§storage-quota} {§content-store} pressure evicts cold reproducible derivations before stream trimming or 507, suppresses rebuild treadmill while pressured, transparently re-derives on ~fts and &symbol queries, and never evicts when unlimited (#1712)", async () => {
    const provider = new Mock({
        contextWindow: 100_000,
        responses: [
            // Loop 0 (warmup, unlimited): initializes session + LoopDocs once so Turn-1 baseline is stable.
            makeMockResponse('await plurnk.done({"text":"Warmed up."});'),
            // Loop 1 (while pressured): growing edit + path-only find + literal find -> zero background re-derivation!
            makeMockResponse('await plurnk.edit({"path":"workspace:///saved-after-evict.md","content":"saved without 507"});'),
            makeMockResponse([
                'await plurnk.find({"path":"workspace:///**"});',
                'await plurnk.find({"path":"workspace:///**","pattern":"computeAlpha0"});',
            ].join("\n")),
            makeMockResponse('await plurnk.done({"text":"Non-indexed operations succeeded while pressured."});'),
            // Loop 2 (still pressured): explicit ~fts and &symbol queries transparently re-derive on demand!
            makeMockResponse([
                'await plurnk.find({"path":"workspace:///**","pattern":"~computeAlpha0"});',
                'await plurnk.find({"path":"workspace:///**","pattern":"&computeAlpha0"});',
            ].join("\n")),
            makeMockResponse('await plurnk.done({"text":"Indexed queries transparently re-derived."});'),
        ],
    });

    await withFileDaemon({
        provider,
        env: { PLURNK_SERVICE_PROPOSALS: "accept" },
    }, async ({ daemon, db }) => {
        const ws = await daemon.createWorkspace({ name: "deriv-evict", projectRoot: null });
        const main = await daemon.createSession({ workspaceId: ws.workspaceId, name: "main" });

        // Loop 0 warmup under unlimited quota so LoopDocs & Turn-1 initialization are already in the baseline.
        const warmup = await daemon.runLoop({ workspaceId: ws.workspaceId, sessionId: main.sessionId, prompt: "Warm up." });
        await waitForDb(
            () => daemon.listSessionLoops({ workspaceId: ws.workspaceId, sessionId: main.sessionId }),
            (rows) => rows.some((r) => r.id === warmup.loopId && r.status === 200),
            { timeoutMs: 10_000 },
        );

        // Seed 35 substantial TypeScript modules so derivations + FTS5 + symbol_defs/symbol_refs carry real disk weight.
        for (let i = 0; i < 35; i += 1) {
            const lines = Array.from({ length: 40 }, (_, j) =>
                `export function computeAlpha${i}_${j}(val_${j}: number): number { return val_${j} + ${i * 100 + j}; }`,
            );
            lines.unshift(`export function computeAlpha${i}(x: number): number { return computeAlpha${i}_0(x); }`);
            await seedEntryWithChannel(db, {
                workspaceId: ws.workspaceId,
                scheme: "workspace",
                pathname: `/mod-${i}.ts`,
                channel: "body",
                content: `${lines.join("\n")}\n`,
                mimetype: "text/typescript",
            });
        }

        // Warm once (unlimited quota = -1) so all 35 modules are eagerly derived.
        await SearchIndex.maintain(makeSchemeCtx({ db, workspaceId: ws.workspaceId }));
        const countDerived = async (): Promise<number> => {
            const rows = await db.find_workspace_entry_candidate_ids.all<{ deep_hash: string | null }>({
                workspace_id: ws.workspaceId,
                scheme: "workspace",
                authority: "",
                channel: "body",
                scope_prefix: null,
            });
            return rows.filter((r) => r.deep_hash !== null).length;
        };
        assert.equal(await countDerived(), 35, "eager derivation indexed all 35 workspace modules under unlimited quota");

        // 1. Unlimited workstation invariant: reclaimStorage() NEVER evicts derivations when quota = -1.
        const unlimitedReclaim = await daemon.reclaimStorage();
        assert.equal(unlimitedReclaim.collectedDerivations, 0, "unlimited quota never evicts reproducible derivations");
        assert.equal(await countDerived(), 35, "all 35 derivations remain intact on unlimited workstation");

        // 2. Activate a tight quota so the indexed DB exceeds quota -> pressure auto-reclaim evicts derivations + compacts FTS5!
        const beforeEvictBytes = unlimitedReclaim.bytesAfter;
        process.env.PLURNK_SERVICE_STORAGE_QUOTA_BYTES = String(Math.floor(beforeEvictBytes * 0.90));
        const pressuredStatus = await daemon.storageStatus({ workspaceId: ws.workspaceId, refresh: true });
        assert.equal(await countDerived(), 0, "quota pressure evicted cold reproducible derivations");
        assert.ok(
            pressuredStatus.usedBytes < beforeEvictBytes - 100 * 1024,
            `expected derivation eviction + FTS5 optimize to free >100 KiB (${beforeEvictBytes} -> ${pressuredStatus.usedBytes})`,
        );

        // Keep quota right above post-eviction size (in pressure band ~82%) to prove zero rebuild treadmill across Loop 1!
        const pressureQuota = Math.floor(pressuredStatus.usedBytes / 0.82);
        process.env.PLURNK_SERVICE_STORAGE_QUOTA_BYTES = String(pressureQuota);
        const nowPressured = await daemon.storageStatus({ workspaceId: ws.workspaceId, refresh: true });
        assert.equal(nowPressured.state, "pressure");

        const loop1 = await daemon.runLoop({
            workspaceId: ws.workspaceId,
            sessionId: main.sessionId,
            prompt: "Edit under pressure and run path/literal finds without triggering derivation rebuild.",
        });
        await waitForDb(
            () => daemon.listSessionLoops({ workspaceId: ws.workspaceId, sessionId: main.sessionId }),
            (rows) => rows.some((r) => r.id === loop1.loopId && r.status === 200),
            { timeoutMs: 15_000 },
        );
        const logs1 = await daemon.readLog({ workspaceId: ws.workspaceId, sessionId: main.sessionId, loopId: loop1.loopId });
        assert.equal(logs1.some((r) => r.statusRx === 507), false, `unexpected 507: ${JSON.stringify(logs1)}`);
        assert.ok(logs1.some((r) => r.op === "edit" && (r.statusRx === 200 || r.statusRx === 201)), "edit admitted under pressure");
        const finds1 = logs1.filter((r) => r.op === "find");
        assert.equal(finds1.length, 2);
        for (const f of finds1) assert.equal(f.statusRx, 200, JSON.stringify(f));
        assert.equal(await countDerived(), 0, "no background derivation rebuild treadmill while pressured");

        // 3. Loop 2 (still pressured): explicit ~fts and &symbol queries transparently re-derive on demand and return exact hits!
        const loop2 = await daemon.runLoop({
            workspaceId: ws.workspaceId,
            sessionId: main.sessionId,
            prompt: "Run indexed ~fts and &symbol queries.",
        });
        await waitForDb(
            () => daemon.listSessionLoops({ workspaceId: ws.workspaceId, sessionId: main.sessionId }),
            (rows) => rows.some((r) => r.id === loop2.loopId && r.status === 200),
            { timeoutMs: 15_000 },
        );
        const logs2 = await daemon.readLog({ workspaceId: ws.workspaceId, sessionId: main.sessionId, loopId: loop2.loopId });
        const finds2 = logs2.filter((r) => r.op === "find");
        assert.equal(finds2.length, 2);
        for (const f of finds2) assert.equal(f.statusRx, 200, JSON.stringify(f));
        const ftsFind = finds2.find((f) => JSON.stringify(f.tx).includes("~computeAlpha0"));
        const graphFind = finds2.find((f) => JSON.stringify(f.tx).includes("&computeAlpha0"));
        assert.match(JSON.stringify(ftsFind?.rx), /workspace:\/\/\/mod-0\.ts/, "on-demand ~fts transparently re-derived and matched mod-0.ts");
        assert.match(JSON.stringify(graphFind?.rx), /workspace:\/\/\/mod-0\.ts/, "on-demand &symbol transparently re-derived and matched mod-0.ts");
        assert.equal(await countDerived(), 0, "subsequent pressured turn boundary cleanly re-evicts cold derivations after indexed search completes");
    });
});

test("{§storage-quota} {§log-wire-format}: rooted file kill while quota is exceeded omits undo diff patch and drops storage usage below quota (#678)", async () => {
    const provider = new Mock({
        contextWindow: 100_000,
        responses: [
            makeMockResponse('await plurnk.done({"text":"Warmed up."});'),
            makeMockResponse('await plurnk.kill({"path":"huge-export.txt"});'),
            makeMockResponse('await plurnk.done({"text":"Removed huge-export.txt."});'),
        ],
    });

    await withFileDaemon({
        provider,
        env: { PLURNK_SERVICE_PROPOSALS: "accept" },
    }, async ({ daemon, db, confinedBase }) => {
        const projectRoot = join(confinedBase, "over-quota-kill");
        await mkdir(projectRoot, { recursive: true });
        await writeFile(join(projectRoot, "notes.md"), "# Notes\n");
        const hugeBytes = 1024 * 1024;
        const hugeText = `${"X".repeat(127)}\n`.repeat(hugeBytes / 128);
        await writeFile(join(projectRoot, "huge-export.txt"), hugeText, "utf8");
        await execFileAsync("git", ["init", "-q", projectRoot]);
        await execFileAsync("git", ["-C", projectRoot, "config", "user.name", "Test"]);
        await execFileAsync("git", ["-C", projectRoot, "config", "user.email", "test@example.com"]);
        await execFileAsync("git", ["-C", projectRoot, "add", "."]);
        await execFileAsync("git", ["-C", projectRoot, "commit", "-q", "-m", "init"]);

        const ws = await daemon.createWorkspace({ name: "over-quota-kill", projectRoot });
        await daemon.activateWorkspace({ workspaceId: ws.workspaceId });
        const main = await daemon.createSession({ workspaceId: ws.workspaceId, name: "main" });

        const warmup = await daemon.runLoop({ workspaceId: ws.workspaceId, sessionId: main.sessionId, prompt: "Warm up." });
        await waitForDb(
            () => daemon.listSessionLoops({ workspaceId: ws.workspaceId, sessionId: main.sessionId }),
            (rows) => rows.some((r) => r.id === warmup.loopId && r.status === 200),
            { timeoutMs: 15_000 },
        );

        const postReclaim = await daemon.reclaimStorage();
        // Set quota 1.25 MiB below post-reclaim total (1 MiB file + ~1 MiB materialized contents row):
        // recovery below quota requires BOTH deleting the file + contents AND omitting a 1 MiB undo diff patch!
        const tightQuota = postReclaim.bytesAfter - Math.round(1.25 * 1024 * 1024);
        process.env.PLURNK_SERVICE_STORAGE_QUOTA_BYTES = String(tightQuota);
        const beforeKill = await daemon.storageStatus({ workspaceId: ws.workspaceId, refresh: true });
        assert.equal(beforeKill.state, "exceeded");

        const loop = await daemon.runLoop({
            workspaceId: ws.workspaceId,
            sessionId: main.sessionId,
            prompt: "Remove huge-export.txt to recover below quota.",
        });
        await waitForDb(
            () => daemon.listSessionLoops({ workspaceId: ws.workspaceId, sessionId: main.sessionId }),
            (rows) => rows.some((r) => r.id === loop.loopId && r.status === 200),
            { timeoutMs: 15_000 },
        );

        assert.equal(await exists(join(projectRoot, "huge-export.txt")), false, "huge-export.txt deleted from disk");
        const mutations = await db.log_file_mutations_after_id.all<{ op: string | null; pathname: string | null; patch: string | null }>({
            session_id: main.sessionId,
            through_id: 0,
        });
        const killRow = mutations.find((m) => m.op === "kill" && m.pathname === "huge-export.txt");
        assert.ok(killRow !== undefined, "recorded settled kill mutation row");
        assert.equal(killRow.patch, null, "over-quota file kill omitted 1 MiB diff patch from SQLite");

        const afterKill = await daemon.storageStatus({ workspaceId: ws.workspaceId, refresh: true });
        assert.notEqual(afterKill.state, "exceeded", `expected quota recovery below ${tightQuota}, got ${afterKill.usedBytes} (${afterKill.state})`);
        assert.ok(afterKill.usedBytes < tightQuota, `expected usedBytes (${afterKill.usedBytes}) < quota (${tightQuota})`);
    });
});
