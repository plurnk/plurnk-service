import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { Problems, isRecord, type ProblemDetails } from "@plurnk/plurnk-contracts";
import { Mock } from "@plurnk/plurnk-providers";
import * as decoding from "lib0/decoding";
import * as encoding from "lib0/encoding";
import * as awarenessProtocol from "y-protocols/awareness";
import * as syncProtocol from "y-protocols/sync";
import * as Y from "yjs";
import type { Db } from "../../src/sql/Db.ts";
import { hermeticGitEnv } from "../../src/config/git-env.ts";
import HostPaths from "../../src/config/HostPaths.ts";
import Daemon from "../../src/server/Daemon.ts";
import { insertSession, insertWorkspace, openMigrated, rootWorkspace } from "./_db.ts";
import { mcpMockTurn } from "./_mock.ts";
import { waitForDb } from "./_rpc.ts";

const execFileP = promisify(execFile);

const MSG_SYNC = 0;
const MSG_AWARENESS = 1;

const withEnv = async (
    overrides: Readonly<Record<string, string | undefined>>,
    run: () => Promise<void>,
): Promise<void> => {
    const prior = new Map(Object.keys(overrides).map((k) => [k, process.env[k]]));
    for (const [key, value] of Object.entries(overrides)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
    }
    try {
        await run();
    } finally {
        for (const [key, value] of prior) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
    }
};

const initGitRepo = async (root: string, files: Readonly<Record<string, string>>): Promise<void> => {
    await mkdir(root, { recursive: true });
    const git = (args: string[]) => execFileP("git", args, { cwd: root, env: hermeticGitEnv() });
    await git(["init", "-q"]);
    for (const [rel, body] of Object.entries(files)) {
        const full = join(root, rel);
        await mkdir(join(full, ".."), { recursive: true });
        await writeFile(full, body, "utf8");
    }
    await git(["add", ...Object.keys(files)]);
    await git([
        "-c", "user.name=t",
        "-c", "user.email=t@t",
        "-c", "commit.gpgsign=false",
        "-c", "core.hooksPath=/dev/null",
        "commit", "-q", "--no-verify", "-m", "chore: seed",
    ]);
};

const connectMockYjsPeer = async (
    daemon: Daemon,
    args: {
        readonly workspaceId: number;
        readonly path: string;
        readonly actor?: string;
        readonly authenticated?: boolean;
        readonly isFullWorkspaceAuthority?: boolean;
    },
) => {
    const doc = new Y.Doc();
    const awareness = new awarenessProtocol.Awareness(doc);
    const checkTimer: unknown = Reflect.get(awareness, "_checkInterval");
    if (
        typeof checkTimer === "object"
        && checkTimer !== null
        && "unref" in checkTimer
        && typeof checkTimer.unref === "function"
    ) {
        checkTimer.unref();
    }

    const controlMessages: Array<Record<string, unknown>> = [];
    let closedWith: { readonly code: number; readonly reason: string } | null = null;
    let sessionRef: Awaited<ReturnType<Daemon["openWorkspaceFileLiveSession"]>> | null = null;
    const pendingInbound: Uint8Array[] = [];

    const applyInboundBinary = (frame: Uint8Array): void => {
        const decoder = decoding.createDecoder(frame);
        const msgType = decoding.readVarUint(decoder);
        if (msgType === MSG_SYNC) {
            const reply = encoding.createEncoder();
            encoding.writeVarUint(reply, MSG_SYNC);
            syncProtocol.readSyncMessage(decoder, reply, doc, "server");
            if (encoding.length(reply) > 1 && sessionRef !== null) {
                sessionRef.receiveBinary(encoding.toUint8Array(reply));
            }
            return;
        }
        if (msgType === MSG_AWARENESS) {
            const payload = decoding.readVarUint8Array(decoder);
            awarenessProtocol.applyAwarenessUpdate(awareness, payload, "server");
        }
    };

    const session = await daemon.openWorkspaceFileLiveSession({
        workspaceId: args.workspaceId,
        path: args.path,
        ...(args.actor !== undefined ? { actor: args.actor } : {}),
        ...(args.authenticated !== undefined ? { authenticated: args.authenticated } : {}),
        ...(args.isFullWorkspaceAuthority !== undefined ? { isFullWorkspaceAuthority: args.isFullWorkspaceAuthority } : {}),
        peer: {
            sendBinary: (frame) => {
                if (sessionRef === null) pendingInbound.push(frame);
                else applyInboundBinary(frame);
            },
            sendText: (frame) => {
                const parsed: unknown = JSON.parse(frame);
                if (isRecord(parsed)) controlMessages.push(parsed);
            },
            close: (code, reason) => {
                closedWith = { code, reason };
            },
        },
    });
    sessionRef = session;
    for (const frame of pendingInbound.splice(0)) {
        applyInboundBinary(frame);
    }

    doc.on("update", (update: Uint8Array, origin: unknown) => {
        if (origin === "server" || closedWith !== null) return;
        const enc = encoding.createEncoder();
        encoding.writeVarUint(enc, MSG_SYNC);
        syncProtocol.writeUpdate(enc, update);
        session.receiveBinary(encoding.toUint8Array(enc));
    });

    const sendRawUpdate = (update: Uint8Array): void => {
        const enc = encoding.createEncoder();
        encoding.writeVarUint(enc, MSG_SYNC);
        syncProtocol.writeUpdate(enc, update);
        session.receiveBinary(encoding.toUint8Array(enc));
    };

    const publishAwareness = (state: Record<string, unknown>): void => {
        awareness.setLocalState(state);
        const enc = encoding.createEncoder();
        encoding.writeVarUint(enc, MSG_AWARENESS);
        encoding.writeVarUint8Array(
            enc,
            awarenessProtocol.encodeAwarenessUpdate(awareness, [doc.clientID]),
        );
        session.receiveBinary(encoding.toUint8Array(enc));
    };

    return {
        doc,
        ytext: doc.getText("content"),
        awareness,
        session,
        controlMessages,
        get closedWith() {
            return closedWith;
        },
        sendRawUpdate,
        publishAwareness,
        requestFlush() {
            session.receiveText(JSON.stringify({ type: "flush" }));
        },
        async disconnect() {
            await session.close();
            awareness.destroy();
            doc.destroy();
        },
    };
};

test("{§workspace-files} live Yjs rooms sync peers, enforce verified awareness actor, reject binary/oversized CRDT updates, honor pre-operation model flush barrier, and project model edits back into open rooms", async () => {
    const dir = await mkdtemp(join(tmpdir(), "plurnk-live-rooms-"));
    const projectDir = join(dir, "repo");
    const hostRoot = join(dir, "host");
    let db = null as Db | null;
    let daemon = null as Daemon | null;

    try {
        await initGitRepo(projectDir, {
            "bylaws.md": ["# Bylaws", "", "Clause 1: Original.", "", "Clause 2: Footer.", ""].join("\n"),
        });
        await writeFile(join(projectDir, "logo.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
        await execFileP("git", ["add", "logo.png"], { cwd: projectDir, env: hermeticGitEnv() });
        await execFileP(
            "git",
            [
                "-c", "user.name=t",
                "-c", "user.email=t@t",
                "-c", "commit.gpgsign=false",
                "-c", "core.hooksPath=/dev/null",
                "commit", "-q", "--no-verify", "-m", "chore: add binary",
            ],
            { cwd: projectDir, env: hermeticGitEnv() },
        );

        await withEnv(
            {
                PLURNK_SERVICE_PROJECT_ROOT_BASE: dir,
                PLURNK_SERVICE_FILE_EDIT_MAX_BYTES: "512",
                PLURNK_SERVICE_FILE_ROOM_FLUSH_MS: "60000",
                PLURNK_SERVICE_FILE_ROOM_IDLE_MS: "-1",
                PLURNK_SERVICE_PROPOSALS: "accept",
            },
            async () => {
                await Promise.all([
                    mkdir(join(hostRoot, "config"), { recursive: true }),
                    mkdir(join(hostRoot, "data"), { recursive: true }),
                    mkdir(join(hostRoot, "state"), { recursive: true }),
                    mkdir(join(hostRoot, "cache"), { recursive: true }),
                ]);
                db = await openMigrated(join(hostRoot, "state", "plurnk.db"));
                const wsId = await insertWorkspace(db, "collab-ws");
                await rootWorkspace(db, wsId, projectDir);
                const sessId = await insertSession(db, wsId, null, "user");

                const mockProvider = new Mock({
                    contextWindow: 100_000,
                    responses: [
                        mcpMockTurn([
                            'await plurnk.read({"path":"bylaws.md"});',
                            'await plurnk.edit({"path":"bylaws.md","range":"5,5","content":"Clause 2: Model updated footer."});',
                        ].join("\n")),
                        mcpMockTurn('await plurnk.done({"text":"Updated Clause 2."});'),
                    ],
                });

                daemon = new Daemon({
                    db,
                    provider: mockProvider,
                    hostPaths: new HostPaths({
                        env: {
                            XDG_CONFIG_HOME: join(hostRoot, "config"),
                            XDG_DATA_HOME: join(hostRoot, "data"),
                            XDG_STATE_HOME: join(hostRoot, "state"),
                            XDG_CACHE_HOME: join(hostRoot, "cache"),
                        },
                    }),
                });
                await daemon.start();

                // 1. Binary member files are refused with 415 binary-read-unsupported.
                await assert.rejects(
                    () =>
                        connectMockYjsPeer(daemon!, {
                            workspaceId: wsId,
                            path: "logo.png",
                            actor: "alice",
                            authenticated: true,
                        }),
                    (err: unknown) => Problems.fromError(err)?.status === 415,
                );

                // 2. Alice and Bob open bylaws.md concurrently; live edits sync in RAM immediately while disk flush timer is 60s.
                const alice = await connectMockYjsPeer(daemon, {
                    workspaceId: wsId,
                    path: "bylaws.md",
                    actor: "alice",
                    authenticated: true,
                });
                // Server room Y.Doc clears its local awareness state so zero phantom "Collaborator" peer exists before real peers publish awareness.
                assert.deepEqual([...alice.awareness.getStates().keys()], [alice.doc.clientID]);

                const bob = await connectMockYjsPeer(daemon, {
                    workspaceId: wsId,
                    path: "bylaws.md",
                    actor: "bob",
                    authenticated: true,
                });
                assert.equal(alice.session.epoch, bob.session.epoch);
                assert.equal(
                    alice.ytext.toJSON(),
                    ["# Bylaws", "", "Clause 1: Original.", "", "Clause 2: Footer."].join("\n"),
                    "room Y.Text frames logical lines without a phantom trailing blank line",
                );

                // Awareness anti-spoofing: Bob attempts to claim name "alice", server overwrites to verified "bob".
                bob.publishAwareness({ user: { name: "alice", color: "#148800" }, cursor: { anchor: 0, head: 0 } });
                const aliceSeenBob = alice.awareness.getStates().get(bob.doc.clientID) as { user?: { name?: string } } | undefined;
                assert.equal(aliceSeenBob?.user?.name, "bob");

                // Normative text-only enforcement: binary/map Yjs update is rejected (415) without mutating room.
                const evilDoc = new Y.Doc();
                evilDoc.getMap("contraband").set("payload", new Uint8Array([1, 2, 3, 4]));
                bob.sendRawUpdate(Y.encodeStateAsUpdate(evilDoc));
                evilDoc.destroy();
                const binaryErr = bob.controlMessages.find((m) => m.type === "error") as { problem?: ProblemDetails } | undefined;
                assert.equal(binaryErr?.problem?.status, 415);

                // Size ceiling enforcement: update exceeding 512 bytes is rejected (413) without mutating room.
                const hugeDoc = new Y.Doc();
                hugeDoc.getText("content").insert(0, "x".repeat(600));
                bob.sendRawUpdate(Y.encodeStateAsUpdate(hugeDoc));
                hugeDoc.destroy();
                const limitErr = bob.controlMessages.find(
                    (m) => m.type === "error" && (m.problem as ProblemDetails | undefined)?.status === 413,
                );
                assert.ok(limitErr, "oversized Yjs update rejected with 413");
                assert.match(alice.ytext.toJSON(), /^# Bylaws\n/u);

                // Alice edits Clause 1 in RAM; debounce is 60s so disk still holds old text before barrier, and quiescence reports files:flushing.
                const clauseIdx = alice.ytext.toJSON().indexOf("Original.");
                alice.doc.transact(() => {
                    alice.ytext.delete(clauseIdx, "Original.".length);
                    alice.ytext.insert(clauseIdx, "Alice live edit.");
                });
                assert.match(bob.ytext.toJSON(), /Clause 1: Alice live edit\./u);
                const dirtyQuiescence = await daemon.quiescence();
                assert.equal(dirtyQuiescence.idle, false);
                assert.ok(dirtyQuiescence.blockers.includes("files:flushing"));

                // 3. Mandatory pre-operation flush barrier + disk-diff projection:
                // Running a model loop flushes Alice's un-debounced RAM edit to disk BEFORE model `read` & `edit`,
                // and projects the model's Clause 2 edit straight into Alice & Bob's live Y.Docs!
                await daemon.runLoop({
                    workspaceId: wsId,
                    sessionId: sessId,
                    prompt: "Update Clause 2 in bylaws.md",
                });
                await waitForDb(
                    async () => alice.ytext.toJSON().includes("Clause 2: Model updated footer."),
                    (ok) => ok,
                    { timeoutMs: 5000 },
                );

                const finalLogical = [
                    "# Bylaws",
                    "",
                    "Clause 1: Alice live edit.",
                    "",
                    "Clause 2: Model updated footer.",
                ].join("\n");
                assert.equal(alice.ytext.toJSON(), finalLogical);
                assert.equal(bob.ytext.toJSON(), finalLogical);
                assert.equal(await readFile(join(projectDir, "bylaws.md"), "utf8"), `${finalLogical}\n`);

                const logRows = await daemon.readLog({ workspaceId: wsId, sessionId: sessId });
                assert.ok(
                    logRows.some((r) => JSON.stringify(r).includes("Clause 1: Alice live edit.")),
                    "model read/edit log rows observed Alice's un-debounced RAM edit via mandatory pre-op barrier",
                );

                // Once flushed and loop settled, daemon is quiescent even with Alice & Bob still connected!
                await waitForDb(
                    async () => (await daemon!.quiescence()).idle,
                    (ok) => ok,
                    { timeoutMs: 3000 },
                );

                // Excluding bylaws.md via workspace.members.add evicts open live rooms with 4004 file-removed.
                await daemon.invokeModuleAction(
                    "workspace.members.add",
                    { files: ["!bylaws.md"] },
                    { scope: "workspace", workspaceId: wsId },
                );
                await waitForDb(
                    async () => alice.closedWith !== null && bob.closedWith !== null,
                    (ok) => ok,
                    { timeoutMs: 3000 },
                );
                assert.deepEqual(alice.closedWith, { code: 4004, reason: "file-removed" });
                assert.deepEqual(bob.closedWith, { code: 4004, reason: "file-removed" });

                await alice.disconnect();
                await bob.disconnect();
            },
        );
    } finally {
        await daemon?.stop();
        await db?.close();
        await rm(dir, { recursive: true, force: true });
    }
});

test("{§workspace-files} live rooms surface 507 quota-exceeded on flush without losing RAM edits and auto-evict cleanly after PLURNK_SERVICE_FILE_ROOM_IDLE_MS", async () => {
    const dir = await mkdtemp(join(tmpdir(), "plurnk-live-evict-"));
    const projectDir = join(dir, "repo");
    const hostRoot = join(dir, "host");
    let db = null as Db | null;
    let daemon = null as Daemon | null;

    try {
        await initGitRepo(projectDir, { "notes.md": "hello\n" });

        await withEnv(
            {
                PLURNK_SERVICE_PROJECT_ROOT_BASE: dir,
                PLURNK_SERVICE_STORAGE_QUOTA_SCOPE: "all",
                PLURNK_SERVICE_WORKSPACE_QUOTA_BYTES: "32",
                PLURNK_SERVICE_FILE_ROOM_FLUSH_MS: "20",
                PLURNK_SERVICE_FILE_ROOM_IDLE_MS: "120",
            },
            async () => {
                await Promise.all([
                    mkdir(join(hostRoot, "config"), { recursive: true }),
                    mkdir(join(hostRoot, "data"), { recursive: true }),
                    mkdir(join(hostRoot, "state"), { recursive: true }),
                    mkdir(join(hostRoot, "cache"), { recursive: true }),
                ]);
                db = await openMigrated(join(hostRoot, "state", "plurnk.db"));
                const wsId = await insertWorkspace(db, "quota-ws");
                await rootWorkspace(db, wsId, projectDir);

                daemon = new Daemon({
                    db,
                    provider: null,
                    hostPaths: new HostPaths({
                        env: {
                            XDG_CONFIG_HOME: join(hostRoot, "config"),
                            XDG_DATA_HOME: join(hostRoot, "data"),
                            XDG_STATE_HOME: join(hostRoot, "state"),
                            XDG_CACHE_HOME: join(hostRoot, "cache"),
                        },
                    }),
                });
                await daemon.start();

                const peer = await connectMockYjsPeer(daemon, {
                    workspaceId: wsId,
                    path: "notes.md",
                    actor: "alice",
                });

                // Exceed workspace quota (32 bytes) -> flush emits flush-error (507) while keeping peer's Y.Doc text intact!
                peer.doc.transact(() => {
                    peer.ytext.insert(peer.ytext.length, `\n${"A".repeat(200)}`);
                });
                await waitForDb(
                    async () => peer.controlMessages.some((m) => m.type === "flush-error"),
                    (ok) => ok,
                    { timeoutMs: 3000 },
                );
                const flushErr = peer.controlMessages.find((m) => m.type === "flush-error") as {
                    problem?: ProblemDetails;
                };
                assert.equal(flushErr?.problem?.status, 507);
                assert.match(peer.ytext.toJSON(), /A{200}/u);

                // Lift quota and flush explicitly -> succeeds, then idle timer evicts with 4000 room-idle!
                process.env.PLURNK_SERVICE_WORKSPACE_QUOTA_BYTES = "-1";
                peer.requestFlush();
                await waitForDb(
                    async () => peer.controlMessages.some((m) => m.type === "flushed"),
                    (ok) => ok,
                    { timeoutMs: 3000 },
                );
                await waitForDb(
                    async () => peer.closedWith !== null,
                    (ok) => ok,
                    { timeoutMs: 3000 },
                );
                assert.deepEqual(peer.closedWith, { code: 4000, reason: "room-idle" });
                const firstEpoch = peer.session.epoch;
                await peer.disconnect();

                // Reconnecting opens a fresh epoch seeded from the flushed disk text!
                const rejoined = await connectMockYjsPeer(daemon, {
                    workspaceId: wsId,
                    path: "notes.md",
                    actor: "alice",
                });
                assert.notEqual(rejoined.session.epoch, firstEpoch);
                assert.match(rejoined.ytext.toJSON(), /^hello\nA{200}$/u);
                await rejoined.disconnect();
            },
        );
    } finally {
        await daemon?.stop();
        await db?.close();
        await rm(dir, { recursive: true, force: true });
    }
});

test("{§workspace-files} {§session-capability-scope} openWorkspaceFileLiveSession refuses non-acp peers on AGENTS.md and .agents/** with 403 insufficient-scope even when an acp steward room is already open", async () => {
    const dir = await mkdtemp(join(tmpdir(), "plurnk-room-guard-"));
    const repoRoot = join(dir, "repo");
    const hostRoot = join(dir, "host");
    let db: Db | null = null;
    let daemon: Daemon | null = null;
    try {
        await initGitRepo(repoRoot, {
            "AGENTS.md": "# Steward Policy\n",
            ".agents/mcp.json": '{"mcpServers":{}}\n',
            "notes.md": "collaborative\n",
        });
        await mkdir(join(hostRoot, "data"), { recursive: true });
        await mkdir(join(hostRoot, "state"), { recursive: true });
        await mkdir(join(hostRoot, "cache"), { recursive: true });
        await mkdir(join(hostRoot, "config"), { recursive: true });
        const dbPath = join(hostRoot, "data", "plurnk.db");
        db = await openMigrated(dbPath);
        const wsId = await insertWorkspace(db, "room-guard");
        await rootWorkspace(db, wsId, repoRoot);
        daemon = new Daemon({
            db,
            dbPath,
            provider: null,
            hostPaths: new HostPaths({
                home: hostRoot,
                env: {
                    XDG_CONFIG_HOME: join(hostRoot, "config"),
                    XDG_DATA_HOME: join(hostRoot, "data"),
                    XDG_STATE_HOME: join(hostRoot, "state"),
                    XDG_CACHE_HOME: join(hostRoot, "cache"),
                },
            }),
        });
        await daemon.start();

        const stewardPeer = await connectMockYjsPeer(daemon, {
            workspaceId: wsId,
            path: "AGENTS.md",
            actor: "steward",
            isFullWorkspaceAuthority: true,
        });

        for (const protectedPath of ["AGENTS.md", ".agents/mcp.json"]) {
            await assert.rejects(
                () =>
                    connectMockYjsPeer(daemon!, {
                        workspaceId: wsId,
                        path: protectedPath,
                        actor: "collab",
                        isFullWorkspaceAuthority: false,
                    }),
                (cause: unknown) => {
                    const prob = Problems.fromError(cause);
                    assert.equal(prob?.status, 403);
                    assert.match(prob?.type ?? "", /insufficient-scope$/u);
                    assert.equal(prob?.requiredScope, `acp:${wsId}`);
                    return true;
                },
            );
        }

        const notesPeer = await connectMockYjsPeer(daemon, {
            workspaceId: wsId,
            path: "notes.md",
            actor: "collab",
            isFullWorkspaceAuthority: false,
        });
        assert.equal(notesPeer.ytext.toJSON(), "collaborative");
        await notesPeer.disconnect();
        await stewardPeer.disconnect();
    } finally {
        await daemon?.stop();
        await db?.close();
        await rm(dir, { recursive: true, force: true });
    }
});
