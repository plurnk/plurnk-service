import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { describe } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { PROTOCOL_VERSION, client as createAcpClient, methods as acpMethods } from "@agentclientprotocol/sdk/experimental/v2/unstable";
import { createWebSocketStream } from "@agentclientprotocol/sdk/experimental/ws-client";
import { Validator, type ServiceQuiescence } from "@plurnk/plurnk-contracts";
import { Mock } from "@plurnk/plurnk-providers";
import ConfigPolicy from "../../src/config/ConfigPolicy.ts";
import Daemon from "../../src/server/Daemon.ts";
import HttpListener from "../../src/server/HttpListener.ts";
import { ownSession, TEST_OWNER } from "./_approval.ts";
import { openMigrated, rootWorkspace } from "./_db.ts";
import { makeMockResponse } from "./_mock.ts";
import { viableWindow } from "./_provider.ts";
import { waitForDb } from "./_rpc.ts";

const execFileAsync = promisify(execFile);

const getQuiescence = async (
    baseUrl: string,
    headers: Readonly<Record<string, string>> = {},
): Promise<{ status: number; body: ServiceQuiescence }> => {
    const res = await fetch(`${baseUrl}/quiescence`, { headers });
    const json: unknown = await res.json();
    return { status: res.status, body: Validator.assertServiceQuiescence(json) };
};

describe("Daemon.service-quiescence", () => {
    test("{§operator-config-precedence} {§service-quiescence}: idle hibernation knobs are host-only confinement keys", () => {
        for (const key of [
            "PLURNK_SERVICE_IDLE_EXIT_SEC",
            "PLURNK_SERVICE_PASSIVE_IDLE_EXIT_SEC",
            "PLURNK_SERVICE_IDLE_SCHEDULE_MODE",
            "PLURNK_SERVICE_IDLE_SCHEDULE_HORIZON_SEC",
        ]) {
            assert.deepEqual(ConfigPolicy.classifyHostOnly(key), { kind: "confinement" }, key);
            assert.equal(ConfigPolicy.isHostOnly(key), true, key);
        }
    });

    test("{§service-quiescence} {§http-host}: GET /quiescence enforces HTTP methods, bearer auth, non-perturbing probes, and full blocker + schedule matrix", async () => {
        const prevMode = process.env.PLURNK_SERVICE_IDLE_SCHEDULE_MODE;
        const prevHorizon = process.env.PLURNK_SERVICE_IDLE_SCHEDULE_HORIZON_SEC;
        const prevOpt = process.env.PLURNK_SERVICE_OPTIMISTIC_WAIT_MS;
        process.env.PLURNK_SERVICE_OPTIMISTIC_WAIT_MS = "0";

        const db = await openMigrated();
        const root = await mkdtemp(join(tmpdir(), "plurnk-quiescence-"));
        let daemon: Daemon | undefined;
        let listener: HttpListener | undefined;
        try {
            const releaseFile = join(root, "release-sh");
            const mock = new Mock({
                contextWindow: viableWindow(),
                responses: [
                    makeMockResponse(
                        `await plurnk.sh(${JSON.stringify({ command: `while [ ! -f "${releaseFile}" ]; do sleep 0.02; done && echo done` })});\n\nawait plurnk.wait({"text":"Wait for shell."});`,
                    ),
                    makeMockResponse('await plurnk.done({"text":"Shell finished."});'),
                    makeMockResponse('await plurnk.edit({"path":"gated.txt","content":"human-reviewed"});'),
                    makeMockResponse('await plurnk.done({"text":"Edit accepted."});'),
                    makeMockResponse('await plurnk.question({"text":"Ready?","options":["yes","no"]});\n\nawait plurnk.wait({"text":"Wait for answer."});'),
                    makeMockResponse('await plurnk.done({"text":"Question answered."});'),
                ],
            });
            listener = await HttpListener.bind({
                host: "127.0.0.1",
                port: 0,
                onActivity: () => { daemon?.noteActivity(); },
            });
            daemon = new Daemon({ db, provider: mock, http: listener });
            await daemon.start();
            const addr = listener.httpAddress();
            const baseUrl = `http://${addr.host}:${addr.port}`;

            // 1. Method & path guards + non-perturbing GET /quiescence and /health
            const optRes = await fetch(`${baseUrl}/quiescence`, { method: "OPTIONS" });
            assert.equal(optRes.status, 204);
            const headRes = await fetch(`${baseUrl}/quiescence`, { method: "HEAD" });
            assert.equal(headRes.status, 200);
            assert.equal(await headRes.text(), "");
            const postRes = await fetch(`${baseUrl}/quiescence`, { method: "POST" });
            assert.equal(postRes.status, 405);
            const subRes = await fetch(`${baseUrl}/quiescence/sub`);
            assert.equal(subRes.status, 404);

            const q0 = (await getQuiescence(baseUrl)).body;
            assert.equal(q0.idle, true);
            assert.deepEqual(q0.blockers, []);
            assert.equal(q0.nextWakeAt, null);
            assert.notEqual(q0.idleSince, null);

            await fetch(`${baseUrl}/health`);
            const q0AfterProbe = (await getQuiescence(baseUrl)).body;
            assert.equal(q0AfterProbe.idleSince, q0.idleSince, "/health and /quiescence never reset idleSince");

            // 2. Open GET /notifications SSE stream -> "http:watch", whereas ?passive=1 stays idle & preserves idleSince
            const badPassiveRes = await fetch(`${baseUrl}/notifications?passive=bogus`, {
                headers: { accept: "text/event-stream" },
            });
            assert.equal(badPassiveRes.status, 400);

            const qBeforePassive = (await getQuiescence(baseUrl)).body;
            assert.equal(qBeforePassive.idle, true);
            assert.notEqual(qBeforePassive.idleSince, null);

            const passiveSseAbort = new AbortController();
            const passiveSseRes = await fetch(`${baseUrl}/notifications?since=now&passive=1`, {
                headers: { accept: "text/event-stream" },
                signal: passiveSseAbort.signal,
            });
            assert.equal(passiveSseRes.status, 200);
            const qPassiveWatch = (await getQuiescence(baseUrl)).body;
            assert.equal(qPassiveWatch.idle, true);
            assert.deepEqual(qPassiveWatch.blockers, []);
            assert.equal(
                qPassiveWatch.idleSince,
                qBeforePassive.idleSince,
                "passive /notifications stream never holds http:watch or resets idleSince",
            );

            // Passive ACP WebSocket observer (?passive=1) also preserves idle & idleSince across connect + initialize + service.quiescence
            const passiveWsStream = createWebSocketStream(`ws://${addr.host}:${addr.port}/acp?passive=1`);
            const passiveWsApp = createAcpClient().onConnect((conn) => {
                void conn.agent.request(acpMethods.agent.initialize, {
                    protocolVersion: PROTOCOL_VERSION,
                    info: { name: "passive-quiescence-test", version: "1.0.0" },
                    capabilities: {},
                });
            });
            await passiveWsApp.connectWith(passiveWsStream, async (conn) => {
                await conn.initialized;
                const qPassiveWs = Validator.assertServiceQuiescence(
                    await conn.request("_plurnk/action", { kind: "service.quiescence", params: {} }),
                );
                assert.equal(qPassiveWs.idle, true);
                assert.deepEqual(qPassiveWs.blockers, []);
                assert.equal(
                    qPassiveWs.idleSince,
                    qBeforePassive.idleSince,
                    "passive /acp WebSocket connect + initialize + service.quiescence preserves idleSince",
                );
            });
            passiveSseAbort.abort();

            const sseAbort = new AbortController();
            const sseRes = await fetch(`${baseUrl}/notifications?since=now`, {
                headers: { accept: "text/event-stream" },
                signal: sseAbort.signal,
            });
            assert.equal(sseRes.status, 200);
            const qWatch = (await getQuiescence(baseUrl)).body;
            assert.equal(qWatch.idle, false);
            assert.equal(qWatch.idleSince, null);
            assert.ok(qWatch.blockers.includes("http:watch"), `expected http:watch in ${JSON.stringify(qWatch.blockers)}`);
            await delay(260);
            const sseCloseStartMs = Date.now();
            sseAbort.abort();
            // Do NOT poll /quiescence during quiet period: the very first /quiescence call must report
            // actual elapsed idle time since the stream closed, not Date.now() (#1633).
            await delay(280);
            const qAfterSse = (await getQuiescence(baseUrl)).body;
            assert.equal(qAfterSse.idle, true);
            assert.ok(!qAfterSse.blockers.includes("http:watch"));
            assert.ok(qAfterSse.idleSince !== null);
            const sseIdleSinceMs = Date.parse(qAfterSse.idleSince);
            assert.ok(
                sseIdleSinceMs >= sseCloseStartMs,
                `expected idleSince (${qAfterSse.idleSince}) >= stream close start (${new Date(sseCloseStartMs).toISOString()})`,
            );
            assert.ok(
                Date.now() - sseIdleSinceMs >= 200,
                `expected first unpolled /quiescence to report >= 200ms elapsed idle time, got ${Date.now() - sseIdleSinceMs}ms`,
            );

            // 3. Connected ACP WebSocket client + service.quiescence action -> "acp:connected"
            const app = createAcpClient().onConnect((conn) => {
                void conn.agent.request(acpMethods.agent.initialize, {
                    protocolVersion: PROTOCOL_VERSION,
                    info: { name: "quiescence-test", version: "1.0.0" },
                    capabilities: {},
                });
            });
            let wsCloseStartMs = 0;
            await app.connectWith(
                createWebSocketStream(`ws://${addr.host}:${addr.port}/acp`),
                async (conn) => {
                    await conn.initialized;
                    const viaAcp = Validator.assertServiceQuiescence(
                        await conn.request("_plurnk/action", { kind: "service.quiescence", params: {} }),
                    );
                    assert.equal(viaAcp.idle, false);
                    assert.ok(viaAcp.blockers.includes("acp:connected"));
                    await delay(260);
                    wsCloseStartMs = Date.now();
                },
            );
            await delay(280);
            const qAfterWs = (await getQuiescence(baseUrl)).body;
            assert.equal(qAfterWs.idle, true);
            assert.ok(!qAfterWs.blockers.includes("acp:connected"));
            assert.ok(qAfterWs.idleSince !== null);
            const wsIdleSinceMs = Date.parse(qAfterWs.idleSince);
            assert.ok(
                wsIdleSinceMs >= wsCloseStartMs,
                `expected idleSince (${qAfterWs.idleSince}) >= WS close start (${new Date(wsCloseStartMs).toISOString()})`,
            );
            assert.ok(
                Date.now() - wsIdleSinceMs >= 200,
                `expected first unpolled /quiescence after WS close to report >= 200ms elapsed idle time, got ${Date.now() - wsIdleSinceMs}ms`,
            );

            // 4. Running background sh command -> "exec:running" + "loop:running"
            const ws = await daemon.createWorkspace({ name: "quiescence-ws", projectRoot: root });
            await rootWorkspace(db, ws.workspaceId, root);
            const { sessionId } = await daemon.createSession({ workspaceId: ws.workspaceId, name: "worker" });
            await ownSession(db, ws.workspaceId, sessionId);
            await daemon.setWorkspaceProposalPolicy({ workspaceId: ws.workspaceId, policy: "accept" });

            const shRun = await daemon.runLoop({ workspaceId: ws.workspaceId, sessionId, prompt: "Run background sh." });
            const qExec = await waitForDb(
                async () => (await getQuiescence(baseUrl)).body,
                (snap) => snap.blockers.includes("exec:running"),
            );
            assert.equal(qExec.idle, false);
            assert.ok(qExec.blockers.includes("loop:running"));
            const { writeFile } = await import("node:fs/promises");
            await writeFile(releaseFile, "go", "utf8");
            await waitForDb(
                () => db.test_get_loop_status.get<{ status: number }>({ id: shRun.loopId }),
                (row) => row?.status === 200,
            );
            await waitForDb(async () => (await getQuiescence(baseUrl)).body, (snap) => snap.idle);

            // 5. Pending human `review` proposal (before any restart!) AND pending `plurnk.question` allow quiescence!
            await daemon.setWorkspaceProposalPolicy({ workspaceId: ws.workspaceId, policy: "review" });
            const propRun = await daemon.runLoop({ workspaceId: ws.workspaceId, sessionId, prompt: "Propose edit." });
            const [prop] = await waitForDb(() => daemon!.pendingProposals(ws.workspaceId), (items) => items.length === 1);
            const qDuringReview = await waitForDb(
                async () => (await getQuiescence(baseUrl)).body,
                (snap) => snap.idle,
            );
            assert.deepEqual(qDuringReview.blockers, [], "indefinite human review proposal does not block quiescence");
            await daemon.resolveProposal(prop.logEntryId, { decision: "accept" }, { workspaceId: ws.workspaceId, address: TEST_OWNER });
            await waitForDb(
                () => db.test_get_loop_status.get<{ status: number }>({ id: propRun.loopId }),
                (row) => row?.status === 200,
            );

            const qRun = await daemon.runLoop({ workspaceId: ws.workspaceId, sessionId, prompt: "Ask question." });
            const [qPending] = await waitForDb(() => daemon!.pendingClientInteractions(ws.workspaceId), (items) => items.length === 1);
            await waitForDb(
                () => db.test_get_loop_status.get<{ status: number }>({ id: qRun.loopId }),
                (row) => row?.status === 202,
            );
            const qDuringQuestion = await waitForDb(
                async () => (await getQuiescence(baseUrl)).body,
                (snap) => snap.idle,
            );
            assert.equal(qDuringQuestion.idle, true, "durable parked plurnk.question does not block quiescence");
            assert.deepEqual(qDuringQuestion.blockers, []);
            await daemon.resolveClientInteraction(
                qPending.interactionId,
                { action: "accept", content: { answer: "yes" } },
                { workspaceId: ws.workspaceId, address: TEST_OWNER },
            );
            await waitForDb(
                () => db.test_get_loop_status.get<{ status: number }>({ id: qRun.loopId }),
                (row) => row?.status === 200,
            );
            await waitForDb(async () => (await getQuiescence(baseUrl)).body, (snap) => snap.idle);

            // 6. Schedule horizon & mode matrix (imminent vs hold vs delegate)
            process.env.PLURNK_SERVICE_IDLE_SCHEDULE_HORIZON_SEC = "60";
            process.env.PLURNK_SERVICE_IDLE_SCHEDULE_MODE = "delegate";
            await daemon.invokeModuleAction(
                "workspace.schedule.add",
                {
                    alias: "imminent-job",
                    rule: "+20s",
                    target: "session://worker",
                    prompt: "Wake soon.",
                },
                { scope: "workspace", workspaceId: ws.workspaceId },
            );
            const qImminent = (await getQuiescence(baseUrl)).body;
            assert.equal(qImminent.idle, false);
            assert.deepEqual(qImminent.blockers, ["schedule:imminent"]);
            assert.notEqual(qImminent.nextWakeAt, null);
            await daemon.invokeModuleAction(
                "workspace.schedule.remove",
                { alias: "imminent-job" },
                { scope: "workspace", workspaceId: ws.workspaceId },
            );

            await daemon.invokeModuleAction(
                "workspace.schedule.add",
                {
                    alias: "later-job",
                    rule: "+1h",
                    target: "session://worker",
                    prompt: "Wake in an hour.",
                },
                { scope: "workspace", workspaceId: ws.workspaceId },
            );
            process.env.PLURNK_SERVICE_IDLE_SCHEDULE_MODE = "hold";
            const qHold = (await getQuiescence(baseUrl)).body;
            assert.equal(qHold.idle, false);
            assert.deepEqual(qHold.blockers, ["schedule:armed"]);
            assert.notEqual(qHold.nextWakeAt, null);

            process.env.PLURNK_SERVICE_IDLE_SCHEDULE_MODE = "delegate";
            const qDelegate = (await getQuiescence(baseUrl)).body;
            assert.equal(qDelegate.idle, true);
            assert.deepEqual(qDelegate.blockers, []);
            assert.equal(qDelegate.nextWakeAt, qHold.nextWakeAt);

            // 6b. Read-only HTTP GET /storage probe ({§http-host}, {§storage-quota}) never perturbs idleSince
            const storageOpt = await fetch(`${baseUrl}/storage`, { method: "OPTIONS" });
            assert.equal(storageOpt.status, 204);
            const storagePost = await fetch(`${baseUrl}/storage`, { method: "POST" });
            assert.equal(storagePost.status, 405);
            const storageHead = await fetch(`${baseUrl}/storage`, { method: "HEAD" });
            assert.equal(storageHead.status, 200);
            assert.equal(await storageHead.text(), "");
            const storageBadQuery = await fetch(`${baseUrl}/storage?unknown=1`);
            assert.equal(storageBadQuery.status, 400);
            const storageMissingWs = await fetch(`${baseUrl}/storage?workspace=nonexistent`);
            assert.equal(storageMissingWs.status, 404);
            const storageRes = await fetch(`${baseUrl}/storage?refresh=1&workspace=${encodeURIComponent(ws.workspaceName)}`);
            assert.equal(storageRes.status, 200);
            const storageBody = await storageRes.json() as { usedBytes: number; workspace?: { id: number; name: string } };
            assert.ok(storageBody.usedBytes > 0);
            assert.equal(storageBody.workspace?.id, ws.workspaceId);
            assert.equal(storageBody.workspace?.name, ws.workspaceName);
            const qAfterStorage = (await getQuiescence(baseUrl)).body;
            assert.equal(qAfterStorage.idleSince, qDelegate.idleSince, "GET /storage?refresh=1 never resets idleSince");

            // 7. Bearer authentication enforcement when CredentialFace is published
            daemon.credentials.publish({
                issuer: () => "https://issuer.example.test",
                verify: async (token) => (token === "secret-quiescence-token" ? { subject: "op" } : null),
            });
            const unauth = await fetch(`${baseUrl}/quiescence`);
            assert.equal(unauth.status, 401);
            const queryAttempt = await fetch(`${baseUrl}/quiescence?access_token=secret-quiescence-token`);
            assert.equal(queryAttempt.status, 401, "GET /quiescence refuses query-string bearer tokens");
            const authed = await getQuiescence(baseUrl, { authorization: "Bearer secret-quiescence-token" });
            assert.equal(authed.status, 200);
            assert.equal(authed.body.idle, true);
            assert.equal((await fetch(`${baseUrl}/storage`)).status, 401);
            assert.equal((await fetch(`${baseUrl}/storage?access_token=secret-quiescence-token`)).status, 401);
            assert.equal(
                (await fetch(`${baseUrl}/storage`, { headers: { authorization: "Bearer secret-quiescence-token" } })).status,
                200,
            );
        } finally {
            if (prevMode === undefined) delete process.env.PLURNK_SERVICE_IDLE_SCHEDULE_MODE;
            else process.env.PLURNK_SERVICE_IDLE_SCHEDULE_MODE = prevMode;
            if (prevHorizon === undefined) delete process.env.PLURNK_SERVICE_IDLE_SCHEDULE_HORIZON_SEC;
            else process.env.PLURNK_SERVICE_IDLE_SCHEDULE_HORIZON_SEC = prevHorizon;
            if (prevOpt === undefined) delete process.env.PLURNK_SERVICE_OPTIMISTIC_WAIT_MS;
            else process.env.PLURNK_SERVICE_OPTIMISTIC_WAIT_MS = prevOpt;
            await daemon?.stop();
            await listener?.close();
            await db.close();
            await rm(root, { recursive: true, force: true });
        }
    });

    test("{§service-quiescence} {§startup-admission} {§installation}: socket-activated plurnk-service start self-hibernates to exit 0 on PLURNK_SERVICE_IDLE_EXIT_SEC and wakes cleanly on queued TCP connection", async () => {
        const scratch = await mkdtemp(join(tmpdir(), "plurnk-hibernation-e2e-"));
        const serviceScript = resolve(fileURLToPath(new URL("../../src/service.ts", import.meta.url)));
        try {
            const pyDriver = `
import json, os, socket, subprocess, sys, threading, time, urllib.error, urllib.request

node_bin = sys.argv[1]
service_script = sys.argv[2]
scratch = sys.argv[3]

sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
sock.bind(("127.0.0.1", 0))
sock.listen(16)
port = sock.getsockname()[1]

def spawn_daemon():
    def pass_fd3():
        if sock.fileno() != 3:
            os.dup2(sock.fileno(), 3)
        os.set_inheritable(3, True)
    env = dict(os.environ)
    env["PLURNK_SERVICE_STATE_ROOT"] = scratch
    env["PLURNK_SERVICE_DB_PATH"] = os.path.join(scratch, "data", "plurnk", "plurnk.db")
    env["PLURNK_HOST"] = "127.0.0.1"
    env["PLURNK_PORT"] = str(port)
    env["PLURNK_AUTH_ISSUER"] = ""
    env["PLURNK_MODEL"] = ""
    env["PLURNK_SERVICE_IDLE_EXIT_SEC"] = "30"
    env["PLURNK_SERVICE_PASSIVE_IDLE_EXIT_SEC"] = "1"
    env["PLURNK_SERVICE_SQLITE_WORKER"] = "0"
    env["PLURNK_SERVICE_SQLITE_READERS"] = "0"
    env["LISTEN_FDS"] = "1"
    env["LISTEN_FDNAMES"] = "plurnk.socket"
    env["NODE_BIN"] = node_bin
    env["SERVICE_SCRIPT"] = service_script
    wrapper = "import os; os.environ['LISTEN_PID'] = str(os.getpid()); os.execvp(os.environ['NODE_BIN'], [os.environ['NODE_BIN'], '--conditions=plurnk-dev', os.environ['SERVICE_SCRIPT'], 'start'])"
    return subprocess.Popen(
        [sys.executable, "-c", wrapper],
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        preexec_fn=pass_fd3,
        close_fds=True,
        pass_fds=(3,),
    )

# Incarnation 1: boot via LISTEN_FDS=1, attach a live ?passive=1 SSE observer, inspect /quiescence,
# verify event: service/hibernating arrives before EOF, and let it self-hibernate cleanly!
d1 = spawn_daemon()
ready1 = d1.stdout.readline().strip()
assert f"acp=http://127.0.0.1:{port}/acp" in ready1, ready1

sse_frames = []
sse_ready = threading.Event()
def passive_sse_reader():
    req = urllib.request.Request(f"http://127.0.0.1:{port}/notifications?passive=1&since=now")
    with urllib.request.urlopen(req, timeout=15) as sse:
        sse_ready.set()
        while True:
            line = sse.readline()
            if not line:
                break
            sse_frames.append(line.decode("utf-8"))

sse_thread = threading.Thread(target=passive_sse_reader, daemon=True)
sse_thread.start()
assert sse_ready.wait(timeout=10), "passive SSE failed to open"

with urllib.request.urlopen(f"http://127.0.0.1:{port}/quiescence", timeout=10) as r:
    q1 = json.loads(r.read().decode("utf-8"))
assert q1["idle"] is True, q1

rc1 = d1.wait(timeout=10)
sse_thread.join(timeout=5)
err1 = d1.stderr.read()
assert rc1 == 0, f"expected exit 0 under passive cold-wake linger, got {rc1}: {err1}"
assert "idle for 1s" in err1 and "hibernating" in err1, err1
joined_sse = "".join(sse_frames)
assert "event: service/hibernating\\n" in joined_sse, f"missing service/hibernating in SSE: {joined_sse!r}"

# Verify WAL was truncated/checkpointed cleanly on hibernate
wal_path = os.path.join(scratch, "data", "plurnk", "plurnk.db-wal")
if os.path.exists(wal_path):
    assert os.path.getsize(wal_path) == 0, f"expected truncated WAL, got {os.path.getsize(wal_path)} bytes"

# Queue a client HTTP request while NO daemon process exists, then spawn incarnation 2 to wake and serve it on attempt 1 with ZERO 503 retries!
wake_box = []
wake_errors = []
def client_wake():
    try:
        with urllib.request.urlopen(f"http://127.0.0.1:{port}/quiescence", timeout=15) as r2:
            wake_box.append((r2.status, json.loads(r2.read().decode("utf-8"))))
    except Exception as exc:
        wake_errors.append(repr(exc))

t = threading.Thread(target=client_wake)
t.start()
d2 = spawn_daemon()
ready2 = d2.stdout.readline().strip()
assert f"acp=http://127.0.0.1:{port}/acp" in ready2, ready2
t.join(timeout=15)
assert not wake_errors, f"cold-wake attempt 1 failed instead of holding until admission: {wake_errors}"
assert len(wake_box) == 1 and wake_box[0][0] == 200 and wake_box[0][1]["idle"] is True, wake_box

# Send one non-passive ACP RPC to upgrade incarnation 2 from PASSIVE_IDLE_EXIT_SEC=1s to IDLE_EXIT_SEC=30s!
acp_body = json.dumps({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": 2, "clientCapabilities": {}}}).encode("utf-8")
acp_req = urllib.request.Request(f"http://127.0.0.1:{port}/acp", data=acp_body, headers={"Content-Type": "application/json", "Accept": "application/json, text/event-stream"}, method="POST")
with urllib.request.urlopen(acp_req, timeout=10) as r_acp:
    assert r_acp.status == 200

time.sleep(1.8)
assert d2.poll() is None, "active traffic must upgrade incarnation 2 from 1s passive linger to 30s active idle timer"
d2.terminate()
rc2 = d2.wait(timeout=15)
assert rc2 == 0
sock.close()
print("HIBERNATION_E2E_OK")
`;
            const { stdout } = await execFileAsync(
                "python3",
                ["-c", pyDriver, process.execPath, serviceScript, scratch],
                { timeout: 28_000 },
            );
            assert.equal(stdout.trim(), "HIBERNATION_E2E_OK");
            assert.ok(await readFile(join(scratch, "data", "plurnk", "plurnk.db")));
        } finally {
            await rm(scratch, { recursive: true, force: true });
        }
    });

    test("{§service-quiescence} {§startup-admission} {§notifications} {§schedule-residency} {§acp-daemon-client}: PlurnkAcpClient over native globalThis.WebSocket and client.schedule.watch (?cwd & ?passive=1) hibernate cleanly with recurring daily declarative obligations under hold mode with zero wake-loop churn and seamless cold-wake #2 (#1818)", async () => {
        const scratch = await mkdtemp(join(tmpdir(), "plurnk-hibernation-sdk-e2e-"));
        const wsDir = join(scratch, "gookie-ws");
        const { mkdir } = await import("node:fs/promises");
        await mkdir(wsDir, { recursive: true });
        const serviceScript = resolve(fileURLToPath(new URL("../../src/service.ts", import.meta.url)));
        const clientModuleUrl = new URL("../../../plurnk-acp/src/client.ts", import.meta.url).href;
        try {
            const pySupervisor = `
import os, select, socket, subprocess, sys, time

node_bin = sys.argv[1]
service_script = sys.argv[2]
client_module_url = sys.argv[3]
scratch = sys.argv[4]
ws_dir = sys.argv[5]

sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
sock.bind(("127.0.0.1", 0))
sock.listen(16)
port = sock.getsockname()[1]

def spawn_daemon():
    def pass_fd3():
        if sock.fileno() != 3:
            os.dup2(sock.fileno(), 3)
        os.set_inheritable(3, True)
    env = dict(os.environ)
    env["PLURNK_SERVICE_STATE_ROOT"] = scratch
    env["PLURNK_SERVICE_DB_PATH"] = os.path.join(scratch, "data", "plurnk", "plurnk.db")
    env["PLURNK_HOST"] = "127.0.0.1"
    env["PLURNK_PORT"] = str(port)
    env["PLURNK_AUTH_ISSUER"] = ""
    env["PLURNK_MODEL"] = ""
    env["PLURNK_SERVICE_IDLE_EXIT_SEC"] = "2"
    env["PLURNK_SERVICE_PASSIVE_IDLE_EXIT_SEC"] = "1"
    env["PLURNK_SERVICE_IDLE_SCHEDULE_MODE"] = "hold"
    env["PLURNK_SERVICE_SQLITE_WORKER"] = "0"
    env["PLURNK_SERVICE_SQLITE_READERS"] = "0"
    env["LISTEN_FDS"] = "1"
    env["LISTEN_FDNAMES"] = "plurnk.socket"
    env["NODE_BIN"] = node_bin
    env["SERVICE_SCRIPT"] = service_script
    wrapper = "import os; os.environ['LISTEN_PID'] = str(os.getpid()); os.execvp(os.environ['NODE_BIN'], [os.environ['NODE_BIN'], '--conditions=plurnk-dev', os.environ['SERVICE_SCRIPT'], 'start'])"
    return subprocess.Popen(
        [sys.executable, "-c", wrapper],
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        preexec_fn=pass_fd3,
        close_fds=True,
        pass_fds=(3,),
    )

client_js = f"""
import assert from "node:assert/strict";
import {{ setTimeout as delay }} from "node:timers/promises";
import {{ PlurnkAcpClient }} from {client_module_url!r};

const unhandled = [];
process.on("unhandledRejection", (reason) => unhandled.push(reason));

const hibEvents = [];
const watchHibEvents = [];
const scheduleChanges = [];
const client = new PlurnkAcpClient({{
    url: "http://127.0.0.1:{port}/acp",
    transport: "websocket",
    passive: true,
    onHibernating: (p) => hibEvents.push(p),
}});

// Cold wake #1: client.ensureSession connects via native globalThis.WebSocket while NO daemon is running yet!
const ensured = await client.ensureSession({{
    cwd: {ws_dir!r},
    workspaceName: "gookie",
    sessionName: "coach",
    visibility: "actor",
}});
assert.ok(ensured.sessionId.endsWith("#coach"), ensured.sessionId);

// Add a recurring daily declarative Task obligation + a #done macro hook under default PLURNK_SERVICE_IDLE_SCHEDULE_MODE=hold!
const LF = String.fromCharCode(10);
await client.schedule.add({{
    cwd: {ws_dir!r},
    alias: "daily-piano",
    rule: ["DTSTART;VALUE=DATE:20261221", "RRULE:FREQ=DAILY"].join(LF),
    title: "Practice piano 20m",
    owner: "session://coach",
    assignee: "acp://kid-leo",
}});
await client.schedule.add({{
    cwd: {ws_dir!r},
    alias: "celebrate-done",
    on: "schedule:///rules/daily-*#done",
    run: [{{ server: "plurnk", tool: "note", arguments: {{ text: "done!" }} }}],
}});

// Attach passive schedule.watch(?cwd=...&event=schedule/changed&since=now&passive=1)
const sub = client.schedule.watch(
    (ev) => scheduleChanges.push(ev.alias + ":" + ev.status),
    {{
        cwd: {ws_dir!r},
        reconnectBaseMs: 25,
        reconnectMaxMs: 50,
        onHibernating: (p) => watchHibEvents.push(p),
    }},
);
for (let i = 0; i < 200 && sub.state !== "connected"; i += 1) {{
    await delay(10);
}}
assert.equal(sub.state, "connected");

// Once background workspace preparation settles, quiescence MUST report idle: true, blockers: [], nextWakeAt: null despite recurring daily declarative Task!
let q = await client.action("service.quiescence", {{}});
for (let i = 0; i < 100 && Array.isArray(q.blockers) && q.blockers.includes("workspace:preparing"); i += 1) {{
    await delay(20);
    q = await client.action("service.quiescence", {{}});
}}
assert.equal(q.idle, true, JSON.stringify(q));
assert.deepEqual(q.blockers, []);
assert.equal(q.nextWakeAt, null);

console.log("CLIENT_READY_FOR_HIBERNATE");

// Wait for both WebSocket and ?cwd/?event=schedule/changed watcher to transition to hibernated!
for (let i = 0; i < 400 && (sub.state !== "hibernated" || hibEvents.length === 0); i += 1) {{
    await delay(20);
}}
assert.equal(sub.state, "hibernated", "expected sub.state=hibernated, got " + sub.state);
assert.equal(hibEvents.length, 1);
assert.equal(watchHibEvents.length, 1);
console.log("CLIENT_OBSERVED_HIBERNATED");

// Wait for supervisor to confirm a 600ms quiet window with ZERO spurious socket wakes, then trigger cold wake #2!
await new Promise((resolve) => process.stdin.once("data", () => {{
    process.stdin.pause();
    resolve();
}}));

const listed = await client.schedule.list({{ cwd: {ws_dir!r} }});
assert.ok(listed.definitions.some((d) => d.alias === "daily-piano"), JSON.stringify(listed));
for (let i = 0; i < 200 && sub.state !== "connected"; i += 1) {{
    await delay(10);
}}
assert.equal(sub.state, "connected", "cold wake #2 automatically woke hibernated schedule.watch subscription");
assert.equal(unhandled.length, 0, "unexpected unhandledRejection: " + String(unhandled[0]));

client.close();
console.log("CLIENT_DONE");
"""

client_proc = subprocess.Popen(
    [node_bin, "--conditions=plurnk-dev", "--input-type=module", "-e", client_js],
    stdin=subprocess.PIPE,
    stdout=subprocess.PIPE,
    stderr=subprocess.PIPE,
    text=True,
)

# Wait until client queues its cold-wake #1 TCP SYN on sock, then spawn daemon incarnation 1 (systemd socket activation)!
r_ready, _, _ = select.select([sock], [], [], 10.0)
assert r_ready, f"client did not queue cold-wake #1 connection on socket: rc={client_proc.poll()} stderr={client_proc.stderr.read() if client_proc.poll() is not None else ''}"
d1 = spawn_daemon()

line1 = client_proc.stdout.readline().strip()
assert line1 == "CLIENT_READY_FOR_HIBERNATE", f"unexpected client line1: {line1!r} stderr={client_proc.stderr.read()}"

rc1 = d1.wait(timeout=15)
err1 = d1.stderr.read()
assert rc1 == 0, f"incarnation 1 failed ({rc1}): {err1}"
assert "hibernating" in err1, err1

line2 = client_proc.stdout.readline().strip()
assert line2 == "CLIENT_OBSERVED_HIBERNATED", f"unexpected client line2: {line2!r} stderr={client_proc.stderr.read()}"

# CRITICAL INVARIANT: Across a 600ms quiet sleep window while hibernated, ZERO connections may arrive on sock!
spurious, _, _ = select.select([sock], [], [], 0.6)
assert not spurious, "WAKE LOOP DETECTED: passive client or schedule.watch reconnected to socket after service/hibernating!"

# Trigger cold wake #2 from client while NO daemon process exists!
client_proc.stdin.write("WAKE\\n")
client_proc.stdin.flush()
client_proc.stdin.close()

r_wake2, _, _ = select.select([sock], [], [], 10.0)
assert r_wake2, "client did not queue cold-wake #2 connection on socket"
d2 = spawn_daemon()

line3 = client_proc.stdout.readline().strip()
assert line3 == "CLIENT_DONE", f"unexpected client line3: {line3!r} stderr={client_proc.stderr.read()}"
assert client_proc.wait(timeout=10) == 0

# Incarnation 2 saw active schedule.list traffic (IDLE_EXIT_SEC=2s) and now self-hibernates cleanly to exit 0 too!
rc2 = d2.wait(timeout=15)
err2 = d2.stderr.read()
assert rc2 == 0, f"incarnation 2 failed ({rc2}): {err2}"
sock.close()
print("SDK_SOCKET_HIBERNATION_OK")
`;
            const { stdout } = await execFileAsync(
                "python3",
                ["-c", pySupervisor, process.execPath, serviceScript, clientModuleUrl, scratch, wsDir],
                { timeout: 35_000 },
            );
            assert.equal(stdout.trim(), "SDK_SOCKET_HIBERNATION_OK");
        } finally {
            await rm(scratch, { recursive: true, force: true });
        }
    });
});
