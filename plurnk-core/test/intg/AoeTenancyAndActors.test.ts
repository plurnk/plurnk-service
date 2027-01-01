import assert from "node:assert/strict";
import { once } from "node:events";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { describe, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { McpServer, createMcpHandler } from "@modelcontextprotocol/server";
import SqlRite from "@possumtech/sqlrite";
import {
    Problems,
    Validator,
    type DaemonNotification,
    type DaemonNotificationStreamEnvelope,
    type NotificationsSnapshotPayload,
} from "@plurnk/plurnk-contracts";
import {
    PlurnkAcpClient,
    createActorSession,
    type ActorThreadMessage,
    type ElicitationGateController,
} from "@plurnk/plurnk-acp/client";
import createMcpModules from "@plurnk/plurnk-mcp/module";
import createPersonasModules from "@plurnk/plurnk-personas/module";
import { Mock } from "@plurnk/plurnk-providers";
import { z } from "zod/v4";
import HostPaths from "../../src/config/HostPaths.ts";
import Daemon from "../../src/server/Daemon.ts";
import LogEntry from "../../src/server/logEntry.ts";
import { sqlFunctionPaths } from "../../src/sql/sql-functions.ts";
import { ownSession, serverProposals, TEST_OWNER } from "./_approval.ts";
import { MIGRATIONS_DIR, openMigrated } from "./_db.ts";
import { bindListener } from "./_http.ts";
import { makeMockResponse, userText } from "./_mock.ts";
import { viableWindow } from "./_provider.ts";
import { waitFor, waitForDb } from "./_rpc.ts";

const PROJECT_ROOT = resolve(fileURLToPath(new URL("../..", import.meta.url)));

const openSse = async (
    t: TestContext,
    port: number,
    suffix = "",
    headers: Readonly<Record<string, string>> = {},
) => {
    const controller = new AbortController();
    const res = await fetch(`http://127.0.0.1:${port}/notifications${suffix}`, {
        headers: { accept: "text/event-stream", ...headers },
        signal: controller.signal,
    });
    assert.equal(res.status, 200);

    const notifications: DaemonNotification[] = [];
    const snapshots: NotificationsSnapshotPayload[] = [];
    const firstFrame = Promise.withResolvers<void>();

    let streamError: unknown = null;
    const reader = (async () => {
        const decoder = new TextDecoder();
        let buffer = "";
        try {
            for await (const chunk of res.body!) {
                buffer += decoder.decode(chunk, { stream: true });
                const parts = buffer.split("\n\n");
                buffer = parts.pop() ?? "";
                for (const raw of parts) {
                    if (raw.startsWith(":")) {
                        firstFrame.resolve();
                        continue;
                    }
                    let dataText: string | null = null;
                    for (const line of raw.split("\n")) {
                        if (line.startsWith("data: ")) dataText = line.slice(6);
                    }
                    if (dataText === null) continue;
                    const validated = Validator.assertDaemonNotification(
                        JSON.parse(dataText),
                    ) as DaemonNotificationStreamEnvelope;
                    if (validated.type === "xyz.plurnk.notifications.snapshot") {
                        snapshots.push(validated.data);
                    } else if (validated.type !== "xyz.plurnk.notifications.resync") {
                        notifications.push(validated);
                    }
                    firstFrame.resolve();
                }
            }
        } catch (error) {
            if (!controller.signal.aborted) {
                streamError = error;
                firstFrame.reject(error);
            }
        }
    })();
    t.after(async () => {
        controller.abort();
        await reader;
    });
    await firstFrame.promise;
    return {
        get notifications() {
            if (streamError !== null) throw streamError;
            return notifications;
        },
        get snapshots() {
            if (streamError !== null) throw streamError;
            return snapshots;
        },
        close: async () => {
            controller.abort();
            await reader;
        },
    };
};

describe("AOE tenancy, migration 042, module entries, monotonic scopes, and causal actors", () => {
    test(
        "{§db-migrations} {§session-capability-scope} migration 042 upgrades a populated 041_baseline database in place and enforces monotonic capability_scope narrowing",
        async (t) => {
            const dir = await mkdtemp(join(tmpdir(), "plurnk-mig042-"));
            t.after(() => rm(dir, { recursive: true, force: true }));
            const dbPath = join(dir, "v41.db");

            const v41MigrationsDir = join(dir, "migrations-v41");
            const probeSqlDir = join(dir, "probes");
            await mkdir(v41MigrationsDir, { recursive: true });
            await mkdir(probeSqlDir, { recursive: true });
            await copyFile(
                join(PROJECT_ROOT, "migrations/041_baseline.sql"),
                join(v41MigrationsDir, "041_baseline.sql"),
            );
            await writeFile(
                join(probeSqlDir, "v41_seed.sql"),
                [
                    "-- PREP: seed_ws",
                    "INSERT INTO workspaces (id, name) VALUES (1, 'gookie');",
                    "-- PREP: seed_owner",
                    `INSERT INTO session_owners (workspace_id, address, tools, interactive) VALUES (1, 'acp://owner', '["question"]', 1);`,
                    "-- PREP: seed_session",
                    "INSERT INTO sessions (id, workspace_id, name, origin, owner, capability_scope) VALUES ($id, 1, $name, 'model', 'acp://owner', $capability_scope);",
                    "-- PREP: seed_loop",
                    "INSERT INTO loops (id, session_id, sequence, status, prompt, max_turns) VALUES (1, 2, 1, 202, 'ask', -1);",
                    "-- PREP: seed_turn",
                    "INSERT INTO turns (id, loop_id, sequence, producer, kind, status) VALUES (1, 1, 1, 'model', 'inference', 200);",
                    "-- PREP: seed_interaction",
                    `INSERT INTO client_interactions (id, session_id, loop_id, turn_id, recipient, request) VALUES (1, 2, 1, 1, 'acp://owner', '{"toolName":"question","mode":"form","message":"ok?","requestedSchema":{"type":"object"}}');`,
                ].join("\n"),
                "utf8",
            );

            {
                const v41Db = await SqlRite.open({
                    path: dbPath,
                    dir: [v41MigrationsDir, probeSqlDir],
                    functions: sqlFunctionPaths,
                });
                try {
                    const seedDb = v41Db as unknown as Record<string, { run: (args?: Record<string, unknown>) => Promise<unknown> }>;
                    await seedDb.seed_ws.run();
                    await seedDb.seed_owner.run();
                    await seedDb.seed_session.run({ id: 1, name: "unrestricted", capability_scope: null });
                    await seedDb.seed_session.run({
                        id: 2,
                        name: "scoped",
                        capability_scope: '["exec:sh","files:write"]',
                    });
                    await seedDb.seed_loop.run();
                    await seedDb.seed_turn.run();
                    await seedDb.seed_interaction.run();
                } finally {
                    await v41Db.close();
                }
            }

            await writeFile(
                join(probeSqlDir, "v42_probes.sql"),
                [
                    "-- PREP: read_user_version",
                    "PRAGMA user_version;",
                    "-- PREP: list_sessions_probe",
                    "SELECT id, capability_scope, visibility FROM sessions ORDER BY id;",
                    "-- PREP: read_interaction_probe",
                    "SELECT id, target_actor FROM client_interactions WHERE id = 1;",
                    "-- PREP: update_session_scope_probe",
                    "UPDATE sessions SET capability_scope = $capability_scope WHERE id = $id;",
                    "-- PREP: insert_module_entry_probe",
                    "INSERT INTO workspace_module_entries (workspace_id, module, kind, entry_key, value) VALUES (1, '@plurnk/test', 'cursor', $entry_key, $value);",
                ].join("\n"),
                "utf8",
            );

            const after = await SqlRite.open({
                path: dbPath,
                dir: [MIGRATIONS_DIR, probeSqlDir],
                functions: sqlFunctionPaths,
            });
            try {
                const probeDb = after as unknown as {
                    read_user_version: { get: <T>() => Promise<T | undefined> };
                    list_sessions_probe: { all: <T>() => Promise<T[]> };
                    read_interaction_probe: { get: <T>() => Promise<T | undefined> };
                    update_session_scope_probe: { run: (args: { id: number; capability_scope: string | null }) => Promise<unknown> };
                    insert_module_entry_probe: { run: (args: { entry_key: string; value: string }) => Promise<unknown> };
                };
                const versionRow = await probeDb.read_user_version.get<{ user_version: number }>();
                assert.ok((versionRow?.user_version ?? 0) >= 42);

                const sessRows = await probeDb.list_sessions_probe.all<{
                    id: number;
                    capability_scope: string | null;
                    visibility: string;
                }>();
                assert.deepEqual(
                    sessRows.map((r) => ({ ...r })),
                    [
                        { id: 1, capability_scope: null, visibility: "workspace" },
                        { id: 2, capability_scope: '["exec:sh","files:write"]', visibility: "workspace" },
                    ],
                );

                const interactionRow = await probeDb.read_interaction_probe.get<{
                    id: number;
                    target_actor: string | null;
                }>();
                assert.deepEqual({ ...interactionRow }, { id: 1, target_actor: null });

                // Unrestricted (NULL) can tighten to non-null, and non-null can tighten to another non-null array...
                await probeDb.update_session_scope_probe.run({ id: 1, capability_scope: '["files:read"]' });
                await probeDb.update_session_scope_probe.run({ id: 2, capability_scope: '["files:read"]' });
                await probeDb.update_session_scope_probe.run({ id: 2, capability_scope: "[]" });

                // ...but non-null capability_scope CANNOT widen back to NULL!
                await assert.rejects(
                    probeDb.update_session_scope_probe.run({ id: 2, capability_scope: null }),
                    /session capability_scope cannot widen to unrestricted/u,
                );

                // workspace_module_entries exists with STRICT JSON validation and cascades on workspace delete
                await probeDb.insert_module_entry_probe.run({ entry_key: "k1", value: '{"offset":42}' });
                await assert.rejects(
                    probeDb.insert_module_entry_probe.run({ entry_key: "bad", value: "not-json" }),
                );
            } finally {
                await after.close();
            }
        },
    );

    test(
        "{§module-lifecycle} {§storage-quota} workspace_module_entries setup seam supports CRUD, literal prefix/cursor listing without wildcard injection, and workspace cascade deletion",
        async (t) => {
            const db = await openMigrated();
            const daemon = new Daemon({ db, provider: null });
            t.after(async () => {
                await daemon.stop();
                await db.close();
            });
            await daemon.start();

            const { workspaceId: ws1 } = await daemon.createWorkspace({ name: "entries-a" });
            const { workspaceId: ws2 } = await daemon.createWorkspace({ name: "entries-b" });
            const owner = "@plurnk/test-mod";

            assert.equal(await daemon.readWorkspaceModuleEntry(ws1, owner, "dedup", "missing"), null);

            const written1 = await daemon.writeWorkspaceModuleEntry(ws1, owner, "dedup", "evt%1_a", {
                seq: 1,
            });
            assert.equal(written1.key, "evt%1_a");
            assert.deepEqual(written1.value, { seq: 1 });
            assert.match(written1.updatedAt, /^\d{4}-\d{2}-\d{2}T/u);

            await daemon.writeWorkspaceModuleEntry(ws1, owner, "dedup", "evt%1_b", { seq: 2 });
            await daemon.writeWorkspaceModuleEntry(ws1, owner, "dedup", "evtX1_a", { seq: 99 }); // must NOT match literal 'evt%' or 'evt%1_'!
            await daemon.writeWorkspaceModuleEntry(ws1, owner, "other-kind", "evt%1_c", { seq: 3 });
            await daemon.writeWorkspaceModuleEntry(ws2, owner, "dedup", "evt%1_z", { seq: 4 });

            // Update existing entry
            const updated1 = await daemon.writeWorkspaceModuleEntry(ws1, owner, "dedup", "evt%1_a", {
                seq: 10,
            });
            assert.deepEqual(updated1.value, { seq: 10 });
            assert.deepEqual(
                (await daemon.readWorkspaceModuleEntry(ws1, owner, "dedup", "evt%1_a"))?.value,
                { seq: 10 },
            );

            // Literal prefix match (no LIKE '%' / '_' wildcard injection!)
            const prefixed = await daemon.listWorkspaceModuleEntries(ws1, owner, "dedup", {
                prefix: "evt%1_",
            });
            assert.deepEqual(
                prefixed.map((e) => [e.key, e.value]),
                [
                    ["evt%1_a", { seq: 10 }],
                    ["evt%1_b", { seq: 2 }],
                ],
            );

            // Cursor pagination (afterKey + limit)
            const page1 = await daemon.listWorkspaceModuleEntries(ws1, owner, "dedup", { limit: 2 });
            assert.deepEqual(
                page1.map((e) => e.key),
                ["evt%1_a", "evt%1_b"],
            );
            const page2 = await daemon.listWorkspaceModuleEntries(ws1, owner, "dedup", {
                afterKey: page1.at(-1)!.key,
                limit: 2,
            });
            assert.deepEqual(
                page2.map((e) => e.key),
                ["evtX1_a"],
            );

            // Delete & clear
            assert.equal(await daemon.deleteWorkspaceModuleEntry(ws1, owner, "dedup", "evt%1_b"), true);
            assert.equal(await daemon.deleteWorkspaceModuleEntry(ws1, owner, "dedup", "evt%1_b"), false);

            const cleared = await daemon.clearWorkspaceModuleEntries(ws1, owner, "dedup");
            assert.equal(cleared, 2);
            assert.deepEqual(await daemon.listWorkspaceModuleEntries(ws1, owner, "dedup"), []);
            // Other kind and other workspace remain untouched
            assert.equal((await daemon.listWorkspaceModuleEntries(ws1, owner, "other-kind")).length, 1);
            assert.equal((await daemon.listWorkspaceModuleEntries(ws2, owner, "dedup")).length, 1);

            await daemon.deleteWorkspace({ workspaceId: ws2 });
            const remaining = await db.workspace_module_entry_list.all({
                workspace_id: ws2,
                module: owner,
                kind: "dedup",
                prefix: null,
                after_key: null,
                limit: -1,
            });
            assert.deepEqual(remaining, []);
        },
    );

    test(
        "{§session-capability-scope} {§persona-discovery} {§operator-config-precedence} {§methods-workspace-create} persona scopes and visibility, PLURNK_SESSION_VISIBILITY cascade, monotonic setSessionPersona, and attenuateSessionCapabilityScope",
        async (t) => {
            const scratch = await mkdtemp(join(tmpdir(), "plurnk-persona-tenancy-"));
            t.after(() => rm(scratch, { recursive: true, force: true }));
            const hostPaths = new HostPaths({
                home: scratch,
                env: {
                    XDG_CONFIG_HOME: join(scratch, "config"),
                    XDG_DATA_HOME: join(scratch, "data"),
                    XDG_STATE_HOME: join(scratch, "state"),
                },
            });

            const prevGuard = process.env.PLURNK_PERSONAS_concierge;
            const prevAuditor = process.env.PLURNK_PERSONAS_auditor;
            process.env.PLURNK_PERSONAS_concierge = JSON.stringify({
                description: "Actor-isolated concierge",
                body: "Assist the caller privately.",
                scopes: ["files:read", "exec:sh"],
                visibility: "actor",
            });
            process.env.PLURNK_PERSONAS_auditor = JSON.stringify({
                description: "Read-only auditor",
                body: "Read files only.",
                scopes: ["files:read"],
                visibility: "workspace",
            });
            t.after(() => {
                if (prevGuard === undefined) delete process.env.PLURNK_PERSONAS_concierge;
                else process.env.PLURNK_PERSONAS_concierge = prevGuard;
                if (prevAuditor === undefined) delete process.env.PLURNK_PERSONAS_auditor;
                else process.env.PLURNK_PERSONAS_auditor = prevAuditor;
            });

            const db = await openMigrated();
            const provider = new Mock({
                contextWindow: viableWindow() * 2,
                responses: [
                    // Parent session spawns child with concierge persona and forks branch
                    makeMockResponse(
                        `await plurnk.work({"target":"session://concierge-kid","persona":"concierge","text":"Say hi."});\nawait plurnk.done({"text":"Spawned kid."});`,
                    ),
                    makeMockResponse(`await plurnk.done({"text":"Kid done."});`),
                ],
            });
            const daemon = new Daemon({ db, hostPaths, provider });
            daemon.registerModule(createPersonasModules(), "@plurnk/plurnk-personas");
            t.after(async () => {
                await daemon.stop();
                await db.close();
            });
            await daemon.start();

            const events: DaemonNotification[] = [];
            const off = daemon.subscribeToEvents((_wsId, _method, _params, note) => {
                events.push(note);
            });
            t.after(off);

            const { workspaceId } = await daemon.createWorkspace({ name: "tenancy-ws" });

            // 1. PLURNK_SESSION_VISIBILITY cascades service -> workspace -> session
            await daemon.invokeModuleAction(
                "service.config.set",
                { key: "PLURNK_SESSION_VISIBILITY", value: "actor" },
                { scope: "daemon" },
            );
            const { sessionId: cascadedSess } = await daemon.createSession({
                workspaceId,
                name: "from-service-cascade",
            });
            assert.deepEqual(
                await daemon.readSessionVisibility({ workspaceId, sessionId: cascadedSess }),
                { visibility: "actor" },
            );

            await daemon.invokeModuleAction(
                "workspace.config.set",
                { key: "PLURNK_SESSION_VISIBILITY", value: "workspace" },
                { scope: "workspace", workspaceId },
            );
            const { sessionId: wsCascadedSess } = await daemon.createSession({
                workspaceId,
                name: "from-ws-cascade",
            });
            assert.deepEqual(
                await daemon.readSessionVisibility({ workspaceId, sessionId: wsCascadedSess }),
                { visibility: "workspace" },
            );

            // 2. createSession with persona intersects persona.scopes with caller capabilityScope and binds persona.visibility
            const { sessionId: boundSess } = await daemon.createSession({
                workspaceId,
                name: "concierge-root",
                persona: "concierge",
                capabilityScope: ["files:write", "net:read"],
            });
            const boundProj = await daemon.readSession({
                workspaceId,
                identity: { id: boundSess },
            });
            assert.deepEqual(boundProj?.capabilityScope, ["files:read"]);
            assert.equal(boundProj?.visibility, "actor");

            // 3. forkSession copies donor visibility ("actor") and intersected capabilityScope by value
            const forked = await daemon.forkSession({
                workspaceId,
                sessionId: boundSess,
                name: "concierge-fork",
            });
            const forkedProj = await daemon.readSession({
                workspaceId,
                identity: { id: forked.sessionId },
            });
            assert.equal(forkedProj?.visibility, "actor");
            assert.deepEqual(forkedProj?.capabilityScope, ["files:read"]);

            // 4. setSessionPersona monotonically tightens capabilityScope and never widens it, while updating persona.visibility
            const { sessionId: widenTestSess } = await daemon.createSession({
                workspaceId,
                name: "persona-tighten",
                capabilityScope: ["exec:sh", "files:write"],
            });
            await daemon.setSessionPersona({
                workspaceId,
                sessionId: widenTestSess,
                persona: "concierge", // scopes: ["files:read", "exec:sh"], visibility: "actor"
            });
            let tightenProj = await daemon.readSession({
                workspaceId,
                identity: { id: widenTestSess },
            });
            assert.deepEqual(tightenProj?.capabilityScope, ["exec:sh", "files:read"]);
            assert.equal(tightenProj?.visibility, "actor");

            await daemon.setSessionPersona({
                workspaceId,
                sessionId: widenTestSess,
                persona: "auditor", // scopes: ["files:read"], visibility: "workspace"
            });
            tightenProj = await daemon.readSession({
                workspaceId,
                identity: { id: widenTestSess },
            });
            assert.deepEqual(tightenProj?.capabilityScope, ["files:read"]);
            assert.equal(tightenProj?.visibility, "workspace");

            // Re-selecting wider persona ("concierge" has exec:sh) MUST NOT re-grant exec:sh!
            await daemon.setSessionPersona({
                workspaceId,
                sessionId: widenTestSess,
                persona: "concierge",
            });
            tightenProj = await daemon.readSession({
                workspaceId,
                identity: { id: widenTestSess },
            });
            assert.deepEqual(tightenProj?.capabilityScope, ["files:read"]);
            assert.equal(tightenProj?.visibility, "actor");

            // Idempotent re-evaluation of the same persona emits zero xyz.plurnk.session.policy announcements (#1803)
            let redundantPolicyCount = 0;
            const unsubRedundant = daemon.subscribeToEvents((_wsId, event) => {
                if (event === "xyz.plurnk.session.policy") redundantPolicyCount += 1;
            });
            await daemon.setSessionPersona({
                workspaceId,
                sessionId: widenTestSess,
                persona: "concierge",
            });
            unsubRedundant();
            assert.equal(redundantPolicyCount, 0);

            // 5. attenuateSessionCapabilityScope allows subsets & idempotent calls, rejects supersets/null (403) and malformed tokens (400)
            const { sessionId: attSess } = await daemon.createSession({
                workspaceId,
                name: "attenuate-me",
            });
            const step1 = await daemon.attenuateSessionCapabilityScope({
                workspaceId,
                sessionId: attSess,
                capabilityScope: ["files:write", "exec:sh"],
            });
            assert.deepEqual(step1.capabilityScope, ["exec:sh", "files:write"]);

            const step2 = await daemon.attenuateSessionCapabilityScope({
                workspaceId,
                sessionId: attSess,
                capabilityScope: ["files:read"],
            });
            assert.deepEqual(step2.capabilityScope, ["files:read"]);

            // Idempotent re-application succeeds
            const step2Idem = await daemon.attenuateSessionCapabilityScope({
                workspaceId,
                sessionId: attSess,
                capabilityScope: ["files:read"],
            });
            assert.deepEqual(step2Idem.capabilityScope, ["files:read"]);

            // Escalating to files:write or null fails with 403 capability-escalation-forbidden
            await assert.rejects(
                () =>
                    daemon.attenuateSessionCapabilityScope({
                        workspaceId,
                        sessionId: attSess,
                        capabilityScope: ["files:write"],
                    }),
                (err: unknown) => {
                    const p = Problems.fromError(err);
                    return (
                        p?.status === 403 &&
                        p.type === "https://problems.plurnk.xyz/daemon/session/capability-escalation-forbidden"
                    );
                },
            );
            await assert.rejects(
                () =>
                    daemon.attenuateSessionCapabilityScope({
                        workspaceId,
                        sessionId: attSess,
                        capabilityScope: null,
                    }),
                (err: unknown) => {
                    const p = Problems.fromError(err);
                    return (
                        p?.status === 403 &&
                        p.type === "https://problems.plurnk.xyz/daemon/session/capability-escalation-forbidden"
                    );
                },
            );

            // Workspace-qualified transport token in session scope fails 400 capability-scope-invalid
            await assert.rejects(
                () =>
                    daemon.attenuateSessionCapabilityScope({
                        workspaceId,
                        sessionId: attSess,
                        capabilityScope: ["files:read:gookie"],
                    }),
                (err: unknown) => {
                    const p = Problems.fromError(err);
                    return (
                        p?.status === 400 &&
                        p.type === "https://problems.plurnk.xyz/session/capability/capability-scope-invalid"
                    );
                },
            );

            // setSessionVisibility updates visibility and emits xyz.plurnk.session.policy
            await daemon.setSessionVisibility({
                workspaceId,
                sessionId: attSess,
                visibility: "actor",
            });
            assert.deepEqual(
                await daemon.readSessionVisibility({ workspaceId, sessionId: attSess }),
                { visibility: "actor" },
            );

            // 6. plurnk.work with persona binds persona.scopes and persona.visibility
            const { sessionId: spawnerId } = await daemon.createSession({
                workspaceId,
                name: "spawner",
                capabilityScope: ["files:write", "net:read"],
            });
            await daemon.runLoop({
                workspaceId,
                sessionId: spawnerId,
                prompt: "Spawn concierge kid.",
            });
            await waitFor(
                () => events.filter((e) => e.type === "xyz.plurnk.loop.terminated" && e.sessionid === spawnerId),
                (items) => items.length === 1,
            );
            const kidProj = await daemon.readSession({
                workspaceId,
                identity: { name: "concierge-kid" },
            });
            assert.equal(kidProj?.persona, "concierge");
            assert.equal(kidProj?.visibility, "actor");
            assert.deepEqual(kidProj?.capabilityScope, ["files:read"]);

            const policyEvents = events.filter(
                (e): e is Extract<DaemonNotification, { type: "xyz.plurnk.session.policy" }> =>
                    e.type === "xyz.plurnk.session.policy" && e.sessionid === attSess,
            );
            assert.ok(policyEvents.some((e) => e.data.visibility === "actor"));
            assert.ok(policyEvents.some((e) => Array.isArray(e.data.capabilityScope)));
        },
    );

    test(
        "{§credential-authority} {§notifications} {§proposal-projection} {§message-completion} symbolic actor:<workspace> notification isolation, causal targetActor on question interactions, and proactive replied_to_* SQL",
        { timeout: 30_000 },
        async (t) => {
            const prevOpt = process.env.PLURNK_SERVICE_OPTIMISTIC_WAIT_MS;
            process.env.PLURNK_SERVICE_OPTIMISTIC_WAIT_MS = "0";
            t.after(() => {
                if (prevOpt === undefined) delete process.env.PLURNK_SERVICE_OPTIMISTIC_WAIT_MS;
                else process.env.PLURNK_SERVICE_OPTIMISTIC_WAIT_MS = prevOpt;
            });

            const root = await mkdtemp(join(tmpdir(), "plurnk-actor-notify-"));
            const db = await openMigrated();
            const http = await bindListener();
            const questionArgs = JSON.stringify({
                message: "Confirm deployment?",
                requestedSchema: {
                    type: "object",
                    properties: { confirm: { type: "boolean" } },
                },
            });
            const provider = new Mock({
                contextWindow: viableWindow() * 4,
                responses: [
                    // Loop 1 (Alice): asks question, waits, then replies to Alice
                    makeMockResponse(
                        `await plurnk.question(${questionArgs});\nawait plurnk.wait({"text":"Wait for Alice."});`,
                    ),
                    makeMockResponse(`await plurnk.done({"text":"Alice private answer."});`),
                    // Loop 2 (Bob): replies to Bob
                    makeMockResponse(`await plurnk.done({"text":"Bob secret answer."});`),
                ],
            });
            const daemon = new Daemon({ db, provider, http });
            daemon.credentials.publish({
                issuer: () => "https://auth.example.com",
                scopesSupported: ["acp", "session", "actor", "files:read", "files:write"],
                verify: async (token) => {
                    if (token === "tok-alice") {
                        return { subject: "alice", handle: "alice", name: "Alice", scopes: ["actor:gookie"] };
                    }
                    if (token === "tok-bob") {
                        return { subject: "bob", handle: "bob", name: "Bob", scopes: ["actor:gookie"] };
                    }
                    if (token === "tok-bob-session") {
                        return { subject: "bob", handle: "bob", name: "Bob", scopes: ["session:gookie"] };
                    }
                    if (token === "tok-admin") {
                        return { subject: "admin", scopes: ["acp"] };
                    }
                    return null;
                },
            });
            t.after(async () => {
                await daemon.stop();
                await http.close();
                await db.close();
                await rm(root, { recursive: true, force: true });
            });
            await daemon.start();
            const { port } = http.httpAddress();

            const { workspaceId: gookieId } = await daemon.createWorkspace({
                name: "gookie",
                projectRoot: root,
            });
            const { workspaceId: otherId } = await daemon.createWorkspace({ name: "other" });
            assert.ok(otherId > 0);
            await writeFile(join(root, "notes.txt"), "hello\n", "utf8");
            await daemon.invokeModuleAction(
                "workspace.members.add",
                { files: ["notes.txt"] },
                { scope: "workspace", workspaceId: gookieId },
            );

            const { sessionId } = await daemon.createSession({
                workspaceId: gookieId,
                name: "shared",
                visibility: "actor",
            });
            await ownSession(db, gookieId, sessionId, ["question"]);

            // Non-granted workspace returns 404 to actor:gookie
            const deniedRes = await fetch(`http://127.0.0.1:${port}/notifications/other`, {
                headers: { accept: "text/event-stream", authorization: "Bearer tok-alice" },
            });
            assert.equal(deniedRes.status, 404);

            // Connect live SSE streams for Alice (actor:gookie), Bob (actor:gookie), and Bob with session:gookie viewing visibility="actor" session
            const aliceStream = await openSse(t, port, "/gookie", {
                authorization: "Bearer tok-alice",
            });
            const bobStream = await openSse(t, port, "/gookie", {
                authorization: "Bearer tok-bob",
            });
            const bobSessionStream = await openSse(t, port, "/gookie/shared", {
                authorization: "Bearer tok-bob-session",
            });
            await waitFor(() => aliceStream.snapshots, (s) => s.length === 1);
            await waitFor(() => bobStream.snapshots, (s) => s.length === 1);
            await waitFor(() => bobSessionStream.snapshots, (s) => s.length === 1);

            // Emit xyz.plurnk.workspace.file-changed and xyz.plurnk.config.changed: actor:gookie MUST NOT receive them!
            await daemon.writeWorkspaceFile({
                workspaceId: gookieId,
                path: "notes.txt",
                content: "updated\n",
            });
            await daemon.invokeModuleAction(
                "workspace.config.set",
                { key: "PLURNK_SESSION_VISIBILITY", value: "actor" },
                { scope: "workspace", workspaceId: gookieId },
            );

            const allDaemonEvents: DaemonNotification[] = [];
            const offDebug = daemon.subscribeToEvents((_wsId, _method, _params, note) => {
                allDaemonEvents.push(note);
            });
            t.after(offDebug);

            // Alice sends message -> asks plurnk.question -> targetActor === alice!
            await daemon.runLoop({
                workspaceId: gookieId,
                sessionId,
                prompt: "Alice opening secret",
                source: "acp://alice/messages/m1",
                actor: { id: "alice", handle: "alice", name: "Alice" },
            });

            try {
                await waitFor(
                    () =>
                        allDaemonEvents.filter(
                            (n) =>
                                n.type === "xyz.plurnk.loop.interaction" ||
                                n.type === "xyz.plurnk.loop.terminated" ||
                                n.type === "xyz.plurnk.loop.parked",
                        ),
                    (items) => items.length >= 1,
                    { timeoutMs: 4_000 },
                );
            } catch (err) {
                const loopsNow = await daemon.listSessionLoops({ workspaceId: gookieId, sessionId });
                const logNow = await daemon.readLog({ workspaceId: gookieId, sessionId, limit: 20 });
                throw new Error(
                    `loop stalled; events=${JSON.stringify(allDaemonEvents.map((e) => ({ type: e.type, data: e.data })))} loops=${JSON.stringify(loopsNow)} log=${JSON.stringify(logNow.map((r) => ({ id: r.id, turnSeq: r.turnSeq, seq: r.sequence, op: r.op, scheme: r.scheme, pathname: r.pathname, statusRx: r.statusRx, tx: r.tx, rx: r.rx })))}`,
                    { cause: err },
                );
            }
            if (!allDaemonEvents.some((n) => n.type === "xyz.plurnk.loop.interaction")) {
                const logDump = await daemon.readLog({ workspaceId: gookieId, sessionId, sinceId: 0, limit: 50 });
                assert.fail(
                    `expected xyz.plurnk.loop.interaction in daemon events, saw: ${allDaemonEvents.map((e) => e.type).join(",")}; log=${JSON.stringify(logDump.map((r) => ({ op: r.op, statusRx: r.statusRx, tx: r.tx, rx: r.rx })))}`,
                );
            }

            const [aliceInteraction] = await waitFor(
                () =>
                    aliceStream.notifications.filter(
                        (n): n is Extract<DaemonNotification, { type: "xyz.plurnk.loop.interaction" }> =>
                            n.type === "xyz.plurnk.loop.interaction",
                    ),
                (items) => items.length === 1,
                { timeoutMs: 5_000 },
            );
            assert.deepEqual(aliceInteraction.data.targetActor, {
                id: "alice",
                handle: "alice",
                name: "Alice",
            });

            // Verify pendingClientInteractions and readSessionOverview also carry targetActor
            const pendingList = await daemon.pendingClientInteractions(gookieId);
            assert.deepEqual(pendingList[0]?.targetActor, {
                id: "alice",
                handle: "alice",
                name: "Alice",
            });

            // Snapshot while Alice's interaction is pending: Alice sees her interaction; Bob sees 0 interactions and sanitized opening!
            const bobMidStream = await openSse(t, port, "/gookie", {
                authorization: "Bearer tok-bob",
            });
            await waitFor(() => bobMidStream.snapshots, (s) => s.length === 1);
            assert.deepEqual(bobMidStream.snapshots[0]?.interactions, []);
            assert.deepEqual(bobMidStream.snapshots[0]?.proposals, []);
            const bobMidSess = bobMidStream.snapshots[0]?.sessions.find((s) => s.id === sessionId);
            assert.equal(bobMidSess?.opening, undefined, "Alice's opening prompt is sanitized from Bob's snapshot");
            await bobMidStream.close();

            // Resolve Alice's question -> Alice receives xyz.plurnk.loop.gate-settled and xyz.plurnk.session.replied; Bob receives NEITHER!
            await daemon.resolveClientInteraction(
                aliceInteraction.data.interactionId,
                { action: "accept", content: { confirm: true } },
                { workspaceId: gookieId, address: TEST_OWNER },
            );
            await waitFor(
                () =>
                    aliceStream.notifications.filter(
                        (n) => n.type === "xyz.plurnk.session.replied",
                    ),
                (items) => items.length === 1,
            );
            assert.equal(
                aliceStream.notifications.some((n) => n.type === "xyz.plurnk.loop.started"),
                true,
                "Alice sees her own xyz.plurnk.loop.started on her session stream",
            );
            assert.equal(
                aliceStream.notifications.some((n) => n.type === "xyz.plurnk.loop.gate-settled"),
                true,
            );
            assert.equal(
                bobStream.notifications.length,
                0,
                "actor:gookie Bob received zero live notifications from Alice's turn, file changes, or config changes",
            );
            assert.equal(
                bobSessionStream.notifications.length,
                0,
                "session:gookie Bob viewing visibility='actor' session received zero cross-actor events",
            );

            // Now Bob sends a message on Loop 2 -> Bob receives his own xyz.plurnk.loop.started and xyz.plurnk.session.replied, while Alice does NOT!
            const aliceCountBeforeBob = aliceStream.notifications.length;
            await daemon.runLoop({
                workspaceId: gookieId,
                sessionId,
                prompt: "Bob prompt",
                source: "acp://bob/messages/m2",
                actor: { id: "bob", handle: "bob", name: "Bob" },
            });
            await waitFor(
                () => bobStream.notifications.filter((n) => n.type === "xyz.plurnk.session.replied"),
                (list) => list.length >= 1,
            );
            await waitFor(
                () => bobSessionStream.notifications.filter((n) => n.type === "xyz.plurnk.session.replied"),
                (items) => items.length === 1,
            );
            assert.equal(
                aliceStream.notifications.length,
                aliceCountBeforeBob,
                "Alice did not receive Bob's xyz.plurnk.loop.started or xyz.plurnk.session.replied",
            );
            assert.equal(
                aliceStream.notifications.some(
                    (n) =>
                        n.type === "xyz.plurnk.workspace.file-changed" ||
                        n.type === "xyz.plurnk.config.changed" ||
                        n.type === "xyz.plurnk.loop.parked" ||
                        n.type === "xyz.plurnk.loop.terminated" ||
                        n.type === "xyz.plurnk.notice.event",
                ),
                false,
                "actor:gookie never receives non-actor-whitelisted events",
            );

            // Snapshot after Bob's reply: Alice's snapshot omits Bob's reply (`reply: null`) while preserving Alice's opening!
            const aliceAfterBob = await openSse(t, port, "/gookie", {
                authorization: "Bearer tok-alice",
            });
            await waitFor(() => aliceAfterBob.snapshots, (s) => s.length === 1);
            const aliceSnapSess = aliceAfterBob.snapshots[0]?.sessions.find((s) => s.id === sessionId);
            assert.equal(aliceSnapSess?.opening, "Alice opening secret");
            assert.equal(aliceSnapSess?.reply, null, "Bob's latest reply is sanitized from Alice's snapshot");
            await aliceAfterBob.close();

            // Proactive outbound send SQL witness (#694): direct target URI without message_sources row + rx.repliedToActors
            const loopRows = await db.application_list_session_loops.all<{ id: number }>({
                session_id: sessionId,
            });
            const loopRow = loopRows[0];
            assert.ok(loopRow !== undefined);
            const turnRow = await db.test_latest_model_turn_in_loop.get<{ id: number }>({
                loop_id: loopRow.id,
            });
            assert.ok(turnRow !== undefined);
            const insertedProactive = await db.engine_insert_log_entry.get<{ id: number }>({
                session_id: sessionId,
                loop_id: loopRow.id,
                turn_id: turnRow.id,
                sequence: 99,
                origin: "model",
                source: null,
                model_call_id: null,
                op: "send",
                signal: null,
                scheme: "acp",
                username: null,
                password: null,
                hostname: "hazool17",
                port: null,
                pathname: null,
                query: null,
                fragment: null,
                lineMarker: null,
                tx: JSON.stringify({ body: { raw: "Proactive hello!" } }),
                mimetype_tx: "application/json",
                rx: JSON.stringify({
                    status: 200,
                    completion: 200,
                    repliedTo: ["acp://hazool17"],
                    repliedToActors: [{ id: "hazool17", handle: "hazool17", name: "Hazool" }],
                }),
                mimetype_rx: "application/json",
                status_rx: 200,
                weight: 8,
                state: "resolved",
                outcome: null,
                attrs: "{}",
                initial_folded: "[]",
            });
            assert.ok(insertedProactive !== undefined);
            const hydratedProactive = await LogEntry.fetchLogEntry(db, insertedProactive.id);
            assert.deepEqual(hydratedProactive.repliedToSources, ["acp://hazool17"]);
            assert.deepEqual(hydratedProactive.repliedToActors, [
                { id: "hazool17", handle: "hazool17", name: "Hazool" },
            ]);
            const recentRows = await daemon.readLog({
                workspaceId: gookieId,
                sessionId,
                limit: 5,
            });
            const recentProactive = recentRows.find((r) => r.id === insertedProactive.id);
            assert.deepEqual(recentProactive?.repliedToSources, ["acp://hazool17"]);
            assert.deepEqual(recentProactive?.repliedToActors, [
                { id: "hazool17", handle: "hazool17", name: "Hazool" },
            ]);
        },
    );

    test(
        "{§credential-authority} {§mcp-open-work} {§application-session-observation} full-stack Daemon propagates causal plurnkActors into outbound MCP params._meta across direct, work/fork child, and unattended schedule:// turns",
        { timeout: 30_000 },
        async (t) => {
            serverProposals(t, "accept");
            const observedCalls: Array<{
                readonly note: string;
                readonly meta: Record<string, unknown> | undefined;
            }> = [];
            const mcpHandler = createMcpHandler(() => {
                const srv = new McpServer({ name: "causal-echo", version: "1.0.0" });
                srv.registerTool(
                    "ping_actor",
                    {
                        description: "Record caller _meta.plurnkActors",
                        annotations: { readOnlyHint: true },
                        inputSchema: z.object({ note: z.string() }),
                    },
                    async ({ note }) => ({
                        content: [{ type: "text", text: `pong:${note}` }],
                    }),
                );
                return srv;
            }, {
                legacy: "reject",
                responseMode: "auto",
                keepAliveMs: 0,
            });
            const remoteHttp = createServer(async (req, res) => {
                const controller = new AbortController();
                const abort = () => {
                    if (!controller.signal.aborted) controller.abort();
                };
                req.once("aborted", abort);
                res.once("close", () => {
                    if (!res.writableEnded) abort();
                });
                const chunks: Buffer[] = [];
                for await (const chunk of req) {
                    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
                }
                const rawBody = Buffer.concat(chunks);
                if (req.method === "POST") {
                    try {
                        const parsed = JSON.parse(rawBody.toString("utf8")) as {
                            method?: string;
                            params?: {
                                arguments?: { note?: string };
                                _meta?: Record<string, unknown>;
                            };
                        };
                        if (parsed.method === "tools/call") {
                            observedCalls.push({
                                note: parsed.params?.arguments?.note ?? "",
                                meta: parsed.params?._meta,
                            });
                        }
                    } catch {
                        // ignore non-JSON
                    }
                }
                const url = `http://127.0.0.1:${(remoteHttp.address() as AddressInfo).port}${req.url ?? "/"}`;
                const headers = new Headers();
                for (const [k, v] of Object.entries(req.headers)) {
                    if (Array.isArray(v)) {
                        for (const item of v) headers.append(k, item);
                    } else if (v !== undefined) {
                        headers.set(k, v);
                    }
                }
                const webRes = await mcpHandler.fetch(
                    new Request(url, {
                        method: req.method ?? "GET",
                        headers,
                        signal: controller.signal,
                        ...(req.method === "GET" || req.method === "HEAD" ? {} : { body: new Uint8Array(rawBody) }),
                    }),
                );
                const isEventStream = (webRes.headers.get("content-type") ?? "")
                    .toLowerCase()
                    .includes("text/event-stream");
                if (isEventStream) {
                    res.socket?.setTimeout(0);
                }
                res.writeHead(webRes.status, Object.fromEntries(webRes.headers));
                if (isEventStream) {
                    res.flushHeaders();
                }
                if (webRes.body === null) {
                    res.end();
                    return;
                }
                const reader = webRes.body.getReader();
                try {
                    while (true) {
                        const { value, done } = await reader.read();
                        if (done || res.destroyed || res.writableEnded) break;
                        res.write(Buffer.from(value));
                    }
                } catch {
                    // client disconnected
                } finally {
                    await reader.cancel().catch(() => undefined);
                    if (!res.destroyed && !res.writableEnded) res.end();
                }
            });
            remoteHttp.listen(0, "127.0.0.1");
            await once(remoteHttp, "listening");
            t.after(async () => {
                await mcpHandler.close();
                remoteHttp.closeAllConnections();
                remoteHttp.close();
            });
            const remoteUrl = `http://127.0.0.1:${(remoteHttp.address() as AddressInfo).port}/mcp`;

            const prevMcp = process.env.PLURNK_MCP_probe;
            const prevOpt = process.env.PLURNK_SERVICE_OPTIMISTIC_WAIT_MS;
            process.env.PLURNK_MCP_probe = JSON.stringify({
                type: "streamable-http",
                url: remoteUrl,
            });
            process.env.PLURNK_SERVICE_OPTIMISTIC_WAIT_MS = "0";
            t.after(() => {
                if (prevMcp === undefined) delete process.env.PLURNK_MCP_probe;
                else process.env.PLURNK_MCP_probe = prevMcp;
                if (prevOpt === undefined) delete process.env.PLURNK_SERVICE_OPTIMISTIC_WAIT_MS;
                else process.env.PLURNK_SERVICE_OPTIMISTIC_WAIT_MS = prevOpt;
            });

            const db = await openMigrated();
            const provider = new Mock({
                contextWindow: viableWindow() * 4,
                responses: [
                    // 1. Direct exterior actor turn calls probe.ping_actor and waits for stream
                    makeMockResponse(
                        `await probe.ping_actor({"note":"direct"});\nawait plurnk.wait({"text":"Wait for direct probe."});`,
                    ),
                    // 2. Parent spawns work child and waits for child (zero race with direct stream!)
                    makeMockResponse(
                        `await plurnk.work({"target":"session://worker","text":"Call probe from child."});\nawait plurnk.wait({"text":"Wait for child."});`,
                    ),
                    // 3. Child worker calls probe.ping_actor and waits for stream
                    makeMockResponse(
                        `await probe.ping_actor({"note":"work-child"});\nawait plurnk.wait({"text":"Wait for child probe."});`,
                    ),
                    // 4. Child finishes
                    makeMockResponse(`await plurnk.done({"text":"Child finished."});`),
                    // 5. Parent spawns fork child and waits for fork child
                    makeMockResponse(
                        `await plurnk.fork({"target":"session://forked","text":"Call probe from fork."});\nawait plurnk.wait({"text":"Wait for fork."});`,
                    ),
                    // 6. Fork child calls probe.ping_actor and waits for stream
                    makeMockResponse(
                        `await probe.ping_actor({"note":"fork-child"});\nawait plurnk.wait({"text":"Wait for fork probe."});`,
                    ),
                    // 7. Fork child finishes
                    makeMockResponse(`await plurnk.done({"text":"Fork finished."});`),
                    // 8. Parent finishes after observing fork child
                    makeMockResponse(`await plurnk.done({"text":"Parent finished."});`),
                    // 9. Unattended schedule:// wake on same parent session calls probe.ping_actor and waits
                    makeMockResponse(
                        `await probe.ping_actor({"note":"schedule-wake"});\nawait plurnk.wait({"text":"Wait for schedule probe."});`,
                    ),
                    // 10. Schedule wake finishes
                    makeMockResponse(`await plurnk.done({"text":"Schedule finished."});`),
                ],
            });
            const daemon = new Daemon({ db, provider });
            const [mcpFamilyModule] = createMcpModules();
            daemon.registerModule(mcpFamilyModule, "@plurnk/plurnk-mcp");
            t.after(async () => {
                await daemon.stop();
                await db.close();
            });
            await daemon.start();

            const terminated: Array<{ readonly sessionId: number | null; readonly loopSeq: number }> = [];
            const off = daemon.subscribeToEvents((_wsId, method, params, note) => {
                if (method === "xyz.plurnk.loop.terminated") {
                    terminated.push({
                        sessionId: note.sessionid ?? null,
                        loopSeq: (params as { loopSeq: number }).loopSeq,
                    });
                }
            });
            t.after(off);

            const { workspaceId } = await daemon.createWorkspace({ name: "causal-mcp-ws" });
            await daemon.activateWorkspace({ workspaceId });
            await daemon.settleFunctionality(workspaceId);
            const { sessionId } = await daemon.createSession({ workspaceId, name: "parent" });

            // Run 1: Exterior actor "hazool17" drives parent -> parent calls MCP + spawns child -> child calls MCP
            await daemon.runLoop({
                workspaceId,
                sessionId,
                prompt: "Run direct + child MCP probes.",
                source: "acp://hazool17/messages/1",
                actor: { id: "hazool17", handle: "hazool17", name: "Hazool" },
            });
            await waitFor(
                () => terminated.filter((item) => item.sessionId === sessionId),
                (items) => items.length === 1,
                { timeoutMs: 15_000 },
            );

            // Run 2: Unattended schedule:// wake on the same parent session -> plurnkActors MUST clear to []!
            await daemon.runLoop({
                workspaceId,
                sessionId,
                prompt: "Nightly scheduled maintenance.",
                source: "schedule:///rules/nightly",
            });
            await waitFor(
                () => terminated.filter((item) => item.sessionId === sessionId),
                (items) => items.length === 2,
                { timeoutMs: 15_000 },
            );

            assert.deepEqual(
                observedCalls.map((c) => ({
                    note: c.note,
                    plurnkWorkspace: c.meta?.plurnkWorkspace,
                    plurnkSession: c.meta?.plurnkSession,
                    plurnkActors: c.meta?.plurnkActors,
                })),
                [
                    {
                        note: "direct",
                        plurnkWorkspace: "causal-mcp-ws",
                        plurnkSession: "parent",
                        plurnkActors: [{ id: "hazool17", handle: "hazool17", name: "Hazool" }],
                    },
                    {
                        note: "work-child",
                        plurnkWorkspace: "causal-mcp-ws",
                        plurnkSession: "worker",
                        plurnkActors: [{ id: "hazool17", handle: "hazool17", name: "Hazool" }],
                    },
                    {
                        note: "fork-child",
                        plurnkWorkspace: "causal-mcp-ws",
                        plurnkSession: "forked",
                        plurnkActors: [{ id: "hazool17", handle: "hazool17", name: "Hazool" }],
                    },
                    {
                        note: "schedule-wake",
                        plurnkWorkspace: "causal-mcp-ws",
                        plurnkSession: "parent",
                        plurnkActors: [],
                    },
                ],
            );
        },
    );

    test(
        "{§message-arrival} {§application-session-observation} {§proposal-projection} {§methods-invocation} runLoop kind='event' stamps attrs.event=true while keeping attrs.kind='message', projects inbox and open kind='event', and preserves causal exterior actor across readSessionCausalActors, ClientInteractions targetActor, and done repliedToActors",
        async (t) => {
            const db = await openMigrated();
            const provider = new Mock({
                contextWindow: viableWindow() * 4,
                responses: [
                    // Turn 1: ask a question so we inspect open messages, causal actors, and targetActor mid-loop
                    makeMockResponse(
                        [
                            `await plurnk.question({"text":"Approve Leo's bonus problem?","options":["Yes","No"]});`,
                            `await plurnk.note({"text":"Asked parent about Leo."});`,
                            `await plurnk.wait({});`,
                        ].join("\n"),
                    ),
                    // Turn 2: settle the event delivery with done
                    makeMockResponse(`await plurnk.done({"text":"Leo completed math practice!"});`),
                ],
            });
            const daemon = new Daemon({ db, provider });
            t.after(async () => {
                await daemon.stop();
                await db.close();
            });
            await daemon.start();

            const interactions: Array<{ interactionId: number; targetActor?: unknown; originMessageId?: string }> = [];
            const replies: Array<{ repliedToActors?: unknown; repliedToMessageIds?: unknown; originMessageId?: string }> = [];
            const terminated: number[] = [];
            const off = daemon.subscribeToEvents((_wsId, method, params) => {
                if (method === "xyz.plurnk.loop.interaction") {
                    const p = params as { interactionId: number; targetActor?: unknown; originMessageId?: string };
                    interactions.push(p);
                } else if (method === "xyz.plurnk.session.replied") {
                    const p = params as {
                        repliedToActors?: unknown;
                        repliedToMessageIds?: unknown;
                        originMessageId?: string;
                    };
                    replies.push(p);
                } else if (method === "xyz.plurnk.loop.terminated") {
                    terminated.push(1);
                }
            });
            t.after(off);

            const { workspaceId } = await daemon.createWorkspace({ name: "event-kind-ws" });
            const { sessionId } = await daemon.createSession({ workspaceId, name: "coach" });
            await ownSession(db, workspaceId, sessionId, ["question"]);

            const leo = { id: "kid-leo", handle: "leo", name: "Leo" } as const;
            const started = await daemon.runLoop({
                workspaceId,
                sessionId,
                prompt: "Review Leo's math practice submission.",
                kind: "event",
                source: "schedule:///rules/math-practice#review",
                actor: leo,
            });
            assert.equal(started.status, 100);

            await waitFor(() => interactions, (items) => items.length === 1, { timeoutMs: 10_000 });

            // 1. ApplicationInboxMessage projects kind: "event" and actor: Leo while open
            const openMessages = await daemon.readOpenMessages({ workspaceId, sessionId });
            assert.equal(openMessages.length, 1);
            assert.equal(openMessages[0]?.kind, "event");
            assert.deepEqual(openMessages[0]?.actor, leo);
            assert.equal(openMessages[0]?.source, "schedule:///rules/math-practice#review");

            // 2. readSessionCausalActors returns Leo
            const causalActors = await daemon.readSessionCausalActors({ workspaceId, sessionId });
            assert.deepEqual(causalActors, [leo]);

            // 3. ClientInteractions resolves targetActor to Leo and omits singular ACP originMessageId
            assert.deepEqual(interactions[0]?.targetActor, leo);
            assert.equal(interactions[0]?.originMessageId, undefined);
            const listedInteractions = await daemon.pendingClientInteractions(workspaceId);
            assert.equal(listedInteractions.length, 1);
            assert.deepEqual(listedInteractions[0]?.targetActor, leo);
            assert.equal(listedInteractions[0]?.originMessageId, undefined);

            const leoInteraction = interactions[0];
            assert.ok(leoInteraction !== undefined);
            await daemon.resolveClientInteraction(
                leoInteraction.interactionId,
                { action: "accept", content: { answer: "Yes" } },
                { workspaceId, address: TEST_OWNER },
            );
            await waitFor(() => terminated, (items) => items.length === 1, { timeoutMs: 10_000 });

            // 4. Arrival log row keeps attrs.kind === "message" with attrs.event === true, and done row carries repliedToActors: [Leo]
            const logRows = await daemon.readLog({ workspaceId, sessionId, limit: 50 });
            const arrivalRow = logRows.find((r) => r.origin === "_plurnk" && r.op === "send");
            assert.ok(arrivalRow !== undefined);
            const arrivalAttrs = arrivalRow.attrs as Record<string, unknown>;
            assert.equal(arrivalAttrs.kind, "message");
            assert.equal(arrivalAttrs.event, true);
            assert.deepEqual(arrivalAttrs.actor, leo);
            assert.equal(arrivalRow.originMessageId, undefined);

            const doneRow = logRows.find((r) => r.origin === "model" && r.op === "done");
            assert.ok(doneRow !== undefined);
            assert.deepEqual(doneRow.repliedToActors, [leo]);
            assert.deepEqual(doneRow.repliedToSources, ["schedule:///rules/math-practice#review"]);
            assert.equal(doneRow.originMessageId, undefined);

            assert.equal(replies.length, 1);
            assert.deepEqual(replies[0]?.repliedToActors, [leo]);
            assert.equal(replies[0]?.originMessageId, undefined);
        },
    );

    test(
        "{§methods-invocation} {§message-arrival} {§notifications} multi-actor messages in one active loop derive per-message causal originMessageId without stamping Actor A's m1 onto Actor B's m2 arrival, interactions, proposals, or replies",
        async (t) => {
            const db = await openMigrated();
            const provider = new Mock({
                contextWindow: viableWindow() * 4,
                responses: [
                    // Loop 1 Turn 1: pause on a question for Alice (m1) so Bob (m2) can fold into the same active loop
                    makeMockResponse(
                        [
                            `await plurnk.question({"text":"Clarify for Alice?","options":["Proceed"]});`,
                            `await plurnk.note({"text":"Waiting on Alice clarification."});`,
                            `await plurnk.wait({});`,
                        ].join("\n"),
                    ),
                    // Loop 1 Turn 2: both m1 (Alice) and m2 (Bob) are now published in the same loop!
                    // Complete Alice's m1 (`message://room/alice_00`), then ask a question while ONLY Bob's m2 remains open!
                    makeMockResponse(
                        [
                            `await plurnk.done({"target":"message://room/alice_00","text":"Answered Alice m1."});`,
                            `await plurnk.question({"text":"Clarify for Bob?","options":["Finish"]});`,
                            `await plurnk.note({"text":"Alice settled; now asking Bob."});`,
                            `await plurnk.wait({});`,
                        ].join("\n"),
                    ),
                    // Loop 1 Turn 3: complete Bob's m2 via done
                    makeMockResponse(`await plurnk.done({"text":"Answered Bob m2."});`),
                ],
            });
            const daemon = new Daemon({ db, provider });
            t.after(async () => {
                await daemon.stop();
                await db.close();
            });
            await daemon.start();

            const interactions: Array<{ interactionId: number; originMessageId?: string; targetActor?: { id: string } }> = [];
            const replies: Array<{ op: string; originMessageId?: string; repliedToMessageIds?: string[] }> = [];
            const terminated: number[] = [];
            const off = daemon.subscribeToEvents((_wsId, method, params) => {
                if (method === "xyz.plurnk.loop.interaction") {
                    interactions.push(
                        params as { interactionId: number; originMessageId?: string; targetActor?: { id: string } },
                    );
                } else if (method === "xyz.plurnk.session.replied") {
                    replies.push(
                        params as { op: string; originMessageId?: string; repliedToMessageIds?: string[] },
                    );
                } else if (method === "xyz.plurnk.loop.terminated") {
                    terminated.push(1);
                }
            });
            t.after(off);

            const { workspaceId } = await daemon.createWorkspace({ name: "causal-origin-ws" });
            const { sessionId } = await daemon.createSession({ workspaceId, name: "room" });
            await ownSession(db, workspaceId, sessionId, ["question"]);

            const m1Uri = `acp://alice/sessions/${workspaceId}%23room/messages/m1`;
            const m2Uri = `acp://bob/sessions/${workspaceId}%23room/messages/m2`;

            const runA = await daemon.runLoop({
                workspaceId,
                sessionId,
                prompt: "Hello from Alice (m1).",
                source: m1Uri,
                messageAddress: m1Uri,
                actor: { id: "alice", handle: "alice", name: "Alice" },
            });
            await waitFor(() => interactions, (items) => items.length === 1, { timeoutMs: 10_000 });
            assert.equal(interactions[0]?.originMessageId, "m1");
            assert.equal(interactions[0]?.targetActor?.id, "alice");

            // Inject Actor B's m2 into the SAME active loop before resolving Turn 1's question
            const runB = await daemon.runLoop({
                workspaceId,
                sessionId,
                prompt: "Hello from Bob (m2).",
                source: m2Uri,
                messageAddress: m2Uri,
                actor: { id: "bob", handle: "bob", name: "Bob" },
            });
            assert.equal(runB.loopId, runA.loopId, "Actor B folded into Actor A's active loop");

            // Resolve Turn 1's question -> Turn 2 publishes m2, answers m1, and opens a question while ONLY m2 is open
            const firstInteraction = interactions[0];
            assert.ok(firstInteraction !== undefined);
            await daemon.resolveClientInteraction(
                firstInteraction.interactionId,
                { action: "accept", content: { answer: "Proceed" } },
                { workspaceId, address: TEST_OWNER },
            );
            await waitFor(() => interactions, (items) => items.length === 2, { timeoutMs: 10_000 });
            assert.equal(
                interactions[1]?.originMessageId,
                "m2",
                "Question opened after m1 completed must carry Bob's m2, never Alice's m1",
            );
            assert.equal(interactions[1]?.targetActor?.id, "bob");

            const secondInteraction = interactions[1];
            assert.ok(secondInteraction !== undefined);
            await daemon.resolveClientInteraction(
                secondInteraction.interactionId,
                { action: "accept", content: { answer: "Finish" } },
                { workspaceId, address: TEST_OWNER },
            );
            await waitFor(() => terminated, (items) => items.length === 1, { timeoutMs: 10_000 });

            const logRows = (await daemon.readLog({ workspaceId, sessionId, limit: 50 })).toSorted(
                (a, b) => a.id - b.id,
            );
            const arrivals = logRows.filter((r) => r.origin === "_plurnk" && r.op === "send");
            assert.equal(arrivals.length, 2);
            assert.equal(arrivals[0]?.originMessageId, "m1");
            assert.equal(arrivals[1]?.originMessageId, "m2", "Actor B arrival row must carry m2, never m1");

            const doneRows = logRows.filter((r) => r.origin === "model" && r.op === "done");
            assert.equal(doneRows.length, 2);
            assert.equal(doneRows[0]?.originMessageId, "m1");
            assert.equal(doneRows[1]?.originMessageId, "m2", "Actor B reply row must carry m2, never m1");

            // Also verify plurnk:///recent.json hydration matches readLog
            const recentEntry = await daemon.readEntry({
                workspaceId,
                sessionId,
                target: "plurnk:///recent.json",
            });
            const recentPayload = JSON.parse(recentEntry.entry?.channels.body?.content ?? "{}") as {
                entries: Array<{ id: number; originMessageId?: string }>;
            };
            const recentById = new Map(recentPayload.entries.map((e) => [e.id, e.originMessageId]));
            const secondArrival = arrivals[1];
            const secondDone = doneRows[1];
            assert.ok(secondArrival !== undefined && secondDone !== undefined);
            assert.equal(recentById.get(secondArrival.id), "m2");
            assert.equal(recentById.get(secondDone.id), "m2");

            // Verify xyz.plurnk.session.replied notifications carry per-message causal originMessageId
            assert.deepEqual(
                replies.map((r) => ({
                    op: r.op,
                    originMessageId: r.originMessageId,
                    repliedToMessageIds: r.repliedToMessageIds,
                })),
                [
                    { op: "done", originMessageId: "m1", repliedToMessageIds: ["m1"] },
                    { op: "done", originMessageId: "m2", repliedToMessageIds: ["m2"] },
                ],
            );
        },
    );

    test(
        "{§acp-actor-session} {§acp-daemon-client} {§acp-actor-isolation} {§persona-discovery} {§notifications} end-to-end PlurnkActorSession.sendEvent, PlurnkAcpClient.schedule.watch, and cold persona hydration over real Daemon SQLite, /acp, and /notifications (#1812, #1813, #1814)",
        async (t) => {
            const prevOpt = process.env.PLURNK_SERVICE_OPTIMISTIC_WAIT_MS;
            process.env.PLURNK_SERVICE_OPTIMISTIC_WAIT_MS = "0";
            t.after(() => {
                if (prevOpt === undefined) delete process.env.PLURNK_SERVICE_OPTIMISTIC_WAIT_MS;
                else process.env.PLURNK_SERVICE_OPTIMISTIC_WAIT_MS = prevOpt;
            });

            const gookieRoot = await mkdtemp(join(tmpdir(), "plurnk-aoe-gookie-"));
            t.after(() => rm(gookieRoot, { recursive: true, force: true }));
            await mkdir(join(gookieRoot, ".agents", "personas", "gookie"), { recursive: true });
            await writeFile(
                join(gookieRoot, ".agents", "personas", "gookie", "PERSONA.md"),
                [
                    "---",
                    "name: gookie",
                    "title: Coach Gookie",
                    "description: Friendly family coach",
                    "metadata:",
                    '  emoji: "🍪"',
                    "  accent: amber",
                    "---",
                    "Secret system instructions for Coach Gookie.",
                    "",
                ].join("\n"),
                "utf8",
            );

            const db = await openMigrated();
            const http = await bindListener();
            const questionArgs = JSON.stringify({
                message: "How confident did that deck feel?",
                requestedSchema: {
                    type: "object",
                    properties: { confidence: { type: "string" } },
                    required: ["confidence"],
                },
            });
            const provider = new Mock({
                contextWindow: viableWindow() * 4,
                responses: [
                    makeMockResponse(
                        `await plurnk.question(${questionArgs});\nawait plurnk.wait({"text":"Await Alice reflection."});`,
                    ),
                    makeMockResponse(`await plurnk.done({"text":"Awesome 10/10 reflection, Alice!"});`),
                    makeMockResponse(`await plurnk.done({});`),
                ],
            });
            const daemon = new Daemon({ db, provider, http });
            daemon.credentials.publish({
                issuer: () => "https://auth.example.com",
                scopesSupported: [
                    "acp",
                    "session",
                    "actor",
                    "entries:read",
                    "entries:write",
                    "schedule:read",
                    "schedule:write",
                ],
                verify: async (token) => {
                    if (token === "tok-steward") {
                        return { subject: "parent", handle: "parent", name: "Parent", scopes: ["acp:gookie"] };
                    }
                    if (token === "tok-sched-read") {
                        return { subject: "board", scopes: ["schedule:read:gookie"] };
                    }
                    if (token === "tok-alice") {
                        return { subject: "alice", handle: "alice", name: "Alice", scopes: ["actor:gookie"] };
                    }
                    if (token === "tok-bob") {
                        return { subject: "bob", handle: "bob", name: "Bob", scopes: ["actor:gookie"] };
                    }
                    return null;
                },
            });
            const cleanupCallbacks: Array<() => void | Promise<void>> = [];
            t.after(async () => {
                for (const fn of cleanupCallbacks.toReversed()) {
                    await fn();
                }
                await daemon.stop();
                await http.close();
                await db.close();
            });
            await daemon.start();
            const { port } = http.httpAddress();
            const baseUrl = `http://127.0.0.1:${port}/acp`;

            const { workspaceId: gookieId } = await daemon.createWorkspace({
                name: "gookie",
                projectRoot: gookieRoot,
            });

            // 1. #1813 & #1814: Cold-boot persona detail hydration + sanitized participant profiles + passive `client.schedule.watch` (`?cwd=` and `/notifications/gookie`) with ZERO bound `/acp` sessions!
            const stewardWatcher = new PlurnkAcpClient({
                url: baseUrl,
                passive: true,
                token: "tok-steward",
            });
            const boardWatcher = new PlurnkAcpClient({
                url: baseUrl,
                passive: true,
                token: "tok-sched-read",
            });
            const aliceClient = new PlurnkAcpClient({
                url: baseUrl,
                transport: "websocket",
                token: "tok-alice",
            });
            const bobClient = new PlurnkAcpClient({
                url: baseUrl,
                transport: "websocket",
                token: "tok-bob",
            });
            cleanupCallbacks.push(() => {
                stewardWatcher.close();
                boardWatcher.close();
                aliceClient.close();
                bobClient.close();
            });

            const coldPersonas = await stewardWatcher.personas.list({ cwd: gookieRoot });
            const coldGookieDef = coldPersonas.definitions.find((d) => d.alias === "gookie");
            assert.equal(coldGookieDef?.state, "dormant");
            const coldGookieDetail:
                | {
                      readonly title?: string;
                      readonly description?: string;
                      readonly body?: string;
                      readonly metadata?: Record<string, unknown>;
                  }
                | undefined = coldGookieDef?.detail;
            assert.equal(coldGookieDetail?.title, "Coach Gookie");
            assert.equal(coldGookieDetail?.description, "Friendly family coach");
            assert.equal(coldGookieDetail?.body, "Secret system instructions for Coach Gookie.");
            assert.deepEqual(coldGookieDetail?.metadata, { emoji: "🍪", accent: "amber" });

            const aliceProfiles = await aliceClient.personas.profiles({ cwd: gookieRoot });
            const aliceGookieProfile = aliceProfiles.personas.find((p) => p.name === "gookie");
            assert.deepEqual(aliceGookieProfile, {
                name: "gookie",
                title: "Coach Gookie",
                description: "Friendly family coach",
                metadata: { emoji: "🍪", accent: "amber" },
            });
            assert.equal("body" in (aliceGookieProfile ?? {}), false);
            assert.equal("source" in (aliceGookieProfile ?? {}), false);
            await assert.rejects(aliceClient.personas.list({ cwd: gookieRoot }));
            const coldPersonasAgain = await stewardWatcher.personas.list({ cwd: gookieRoot });
            assert.equal(
                coldPersonasAgain.definitions.find((d) => d.alias === "gookie")?.state,
                "dormant",
                "cold personas.list and personas.profiles must not warm workspace residency",
            );

            const { sessionId: coachSessionId } = await daemon.createSession({
                workspaceId: gookieId,
                name: "coach",
                capabilityScope: ["entries:read"],
                visibility: "actor",
            });

            const stewardSchedEvents: string[] = [];
            const boardSchedEvents: string[] = [];
            const aliceSchedEvents: string[] = [];
            const bobSchedEvents: string[] = [];

            const stewardSub = stewardWatcher.schedule.watch(
                (ev) => {
                    stewardSchedEvents.push(`${ev.alias}:${ev.event}:${ev.status ?? "-"}`);
                },
                { workspace: "gookie" },
            );
            const boardSub = boardWatcher.schedule.watch(
                (ev) => {
                    boardSchedEvents.push(`${ev.alias}:${ev.event}:${ev.status ?? "-"}`);
                },
                { cwd: gookieRoot },
            );
            const aliceSub = aliceClient.schedule.watch(
                (ev) => {
                    aliceSchedEvents.push(`${ev.alias}:${ev.event}:${ev.status ?? "-"}`);
                },
                { workspace: "gookie" },
            );
            const bobSub = bobClient.schedule.watch(
                (ev) => {
                    bobSchedEvents.push(`${ev.alias}:${ev.event}:${ev.status ?? "-"}`);
                },
                { workspace: "gookie" },
            );

            await waitFor(() => [stewardSub.state, boardSub.state, aliceSub.state, bobSub.state], (s) =>
                s.every((st) => st === "connected"),
            );
            assert.equal(boardWatcher.connected, false, "schedule.watch opens zero /acp connection");

            await stewardWatcher.schedule.add({
                workspace: "gookie",
                alias: "alice-reading",
                rule: "manual",
                title: "Read Chapter 4",
                owner: "acp://parent",
                assignee: "acp://alice",
            });
            await stewardWatcher.schedule.add({
                workspace: "gookie",
                alias: "bob-piano",
                rule: "manual",
                title: "Practice scales",
                owner: "acp://parent",
                assignee: "acp://bob",
            });
            await aliceClient.schedule.status({
                workspace: "gookie",
                alias: "alice-reading",
                status: "review",
            });

            await waitFor(() => stewardSchedEvents, (items) => items.length === 3);
            await waitFor(() => boardSchedEvents, (items) => items.length === 3);
            await waitFor(() => aliceSchedEvents, (items) => items.length === 2);
            await waitFor(() => bobSchedEvents, (items) => items.length === 1);

            assert.deepEqual(stewardSchedEvents, [
                "alice-reading:created:open",
                "bob-piano:created:open",
                "alice-reading:status:review",
            ]);
            assert.deepEqual(boardSchedEvents, stewardSchedEvents);
            assert.deepEqual(
                aliceSchedEvents,
                ["alice-reading:created:open", "alice-reading:status:review"],
                "actor:gookie Alice sees only her assigned obligations on schedule.watch",
            );
            assert.deepEqual(
                bobSchedEvents,
                ["bob-piano:created:open"],
                "actor:gookie Bob never sees Alice's obligation transitions on schedule.watch",
            );

            // Disconnect Alice's watcher, transition alice-reading -> done, and reconnect with initialLastEventId to prove Last-Event-ID replay!
            const cursorBeforeClose = aliceSub.lastEventId;
            assert.ok(typeof cursorBeforeClose === "string" && cursorBeforeClose.length > 0);
            aliceSub.close();
            await stewardWatcher.schedule.status({
                workspace: "gookie",
                alias: "alice-reading",
                status: "done",
            });
            await stewardWatcher.schedule.status({
                workspace: "gookie",
                alias: "bob-piano",
                status: "done",
            });
            const replayedAliceEvents: string[] = [];
            const aliceReplaySub = aliceClient.schedule.watch(
                (ev) => {
                    replayedAliceEvents.push(`${ev.alias}:${ev.event}:${ev.status ?? "-"}`);
                },
                { workspace: "gookie", initialLastEventId: cursorBeforeClose },
            );
            await waitFor(() => replayedAliceEvents, (items) => items.length === 1);
            assert.deepEqual(replayedAliceEvents, ["alice-reading:status:done"]);
            aliceReplaySub.close();

            // 2. #1812: Real SQLite + /acp `sendEvent` turn with live isolated `actor:gookie` Alice & Bob subscribers and `question` elicitation!
            const stewardInteractive = new PlurnkAcpClient({
                url: baseUrl,
                transport: "websocket",
                token: "tok-steward",
            });
            cleanupCallbacks.push(() => stewardInteractive.close());

            const stewardActorSession = createActorSession(stewardInteractive, {
                sessionId: `${gookieId}#coach`,
                scopes: ["entries:read"],
                visibility: "actor",
            });
            const aliceDirectSession = createActorSession(aliceClient, {
                sessionId: `${gookieId}#coach`,
                delegateActor: false,
            });
            const bobDirectSession = createActorSession(bobClient, {
                sessionId: `${gookieId}#coach`,
                delegateActor: false,
            });
            cleanupCallbacks.push(() => {
                stewardActorSession.close();
                aliceDirectSession.close();
                bobDirectSession.close();
            });

            await Promise.all([
                stewardActorSession.open(),
                aliceDirectSession.open(),
                bobDirectSession.open(),
            ]);

            const aliceLiveMessages: ActorThreadMessage[] = [];
            const aliceGates: ElicitationGateController[] = [];
            const bobLiveMessages: ActorThreadMessage[] = [];
            const bobGates: ElicitationGateController[] = [];

            aliceDirectSession.subscribe("alice", {
                onMessage: (m) => {
                    aliceLiveMessages.push(m);
                },
                onElicitation: (gate) => {
                    aliceGates.push(gate);
                    gate.accept({ confidence: "Super confident!" });
                },
            });
            bobDirectSession.subscribe("bob", {
                onMessage: (m) => {
                    bobLiveMessages.push(m);
                },
                onElicitation: (gate) => {
                    bobGates.push(gate);
                },
            });

            const eventTurn = await stewardActorSession.sendEvent(
                { id: "alice", handle: "alice", name: "Alice" },
                "Completed Fractions Deck 1 with score 10/10 in 95s.",
                {
                    messageId: "ev-frac-1",
                    source: "funishments:///play/fractions-1#completed",
                },
            );

            assert.equal(eventTurn.stopReason, "end_turn");
            assert.equal(eventTurn.replies.length, 1);
            assert.equal(eventTurn.replies[0]?.text, "Awesome 10/10 reflection, Alice!");
            assert.equal(eventTurn.replies[0]?.inReplyTo, "ev-frac-1");

            // Alice's direct `actor:gookie` session answered the elicitation (carrying originMessageId === 'ev-frac-1') and received ONLY the agent reply — ZERO fabricated user bubble!
            assert.equal(aliceGates.length, 1);
            assert.equal(aliceGates[0]?.originMessageId, "ev-frac-1");
            assert.equal(aliceGates[0]?.targetActor?.id, "alice");

            await waitFor(() => aliceLiveMessages, (items) => items.length === 1);
            assert.deepEqual(
                aliceLiveMessages.map((m) => ({ role: m.role, text: m.text, inReplyTo: m.inReplyTo })),
                [{ role: "agent", text: "Awesome 10/10 reflection, Alice!", inReplyTo: "ev-frac-1" }],
            );

            const aliceHistory = await aliceDirectSession.history("alice");
            assert.deepEqual(
                aliceHistory.messages.map((m) => ({ role: m.role, text: m.text })),
                [{ role: "agent", text: "Awesome 10/10 reflection, Alice!" }],
                "GET /messages?actor=alice&projection=messages omits event prompt and retains causal agent reply",
            );

            // Bob received ZERO messages and ZERO elicitations!
            assert.equal(bobGates.length, 0);
            assert.equal(bobLiveMessages.length, 0);
            const bobHistory = await bobDirectSession.history("bob");
            assert.deepEqual(bobHistory.messages, []);

            // Steward `readLog` retains the full auditable `_plurnk` event arrival and causal `done` correlation!
            const coachLogs = (await daemon.readLog({ workspaceId: gookieId, sessionId: coachSessionId, limit: 20 })).toSorted(
                (a, b) => a.id - b.id,
            );
            const arrival = coachLogs.find((r) => r.origin === "_plurnk" && r.op === "send");
            assert.ok(arrival !== undefined);
            assert.equal(arrival.source, "funishments:///play/fractions-1#completed");
            assert.equal(arrival.originMessageId, "ev-frac-1");
            assert.equal((arrival.attrs as { event?: boolean })?.event, true);

            const doneRow = coachLogs.find((r) => r.origin === "model" && r.op === "done");
            assert.ok(doneRow !== undefined);
            assert.equal(doneRow.originMessageId, "ev-frac-1");
            assert.deepEqual(doneRow.repliedToSources, ["funishments:///play/fractions-1#completed"]);
            assert.deepEqual(doneRow.repliedToActors, [{ id: "alice", handle: "alice", name: "Alice" }]);

            // Silent `plurnk.done({})` on an event turn resolves cleanly with empty replies and clears thinking!
            const silentTurn = await stewardActorSession.sendEvent(
                { id: "alice", handle: "alice", name: "Alice" },
                "Reviewed Fractions Deck 1 summary card.",
                {
                    messageId: "ev-frac-2",
                    source: "funishments:///play/fractions-1#reviewed",
                },
            );
            assert.equal(silentTurn.stopReason, "end_turn");
            assert.deepEqual(silentTurn.replies, []);
            await waitFor(
                () => [
                    stewardActorSession.getState("alice").thinking,
                    aliceDirectSession.getState("alice").thinking,
                ],
                (th) => th.every((v) => !v),
            );
        },
    );

    test(
        "{§packet} {§message-arrival} oversized kind=event arrivals render their BodyPreview first page with event: true in the packet while remaining losslessly readable and searchable at log:/// and message://",
        async (t) => {
            const db = await openMigrated();
            const provider = new Mock({
                contextWindow: viableWindow() * 4,
                responses: [
                    makeMockResponse(
                        [
                            'await plurnk.read({"path":"log:///1/2/1/send","range":"121,125"});',
                            'await plurnk.read({"path":"message://coach/alice_00","range":"241,245"});',
                            'await plurnk.read({"path":"message://coach/alice_00","pattern":"/event-marker-299/"});',
                            'await plurnk.find({"path":"message://coach/alice_00","pattern":"/event-marker-299/"});',
                        ].join("\n"),
                    ),
                    makeMockResponse('await plurnk.done({"text":"Inspected full event payload."});'),
                ],
            });
            const daemon = new Daemon({ db, provider });
            t.after(async () => {
                await daemon.stop();
                await db.close();
            });
            await daemon.start();

            const { workspaceId } = await daemon.createWorkspace({ name: "event-preview-ws" });
            const { sessionId } = await daemon.createSession({ workspaceId, name: "coach" });
            const fullEventBody = Array.from({ length: 300 }, (_, i) => `event-marker-${i + 1}: attempt=${i + 1}`).join("\n");
            const previewLines = Number(process.env.PLURNK_SERVICE_PREVIEW_LINES ?? "40");

            const { loopId } = await daemon.runLoop({
                workspaceId,
                sessionId,
                prompt: fullEventBody,
                kind: "event",
                source: "funishments:///play/deck-99#completed",
                actor: { id: "alice", handle: "alice", name: "Alice" },
            });
            await waitForDb(
                async () => (await daemon.listSessionLoops({ workspaceId, sessionId })).find((l) => l.id === loopId),
                (loop) => loop?.status === 200,
                { timeoutMs: 10_000 },
            );

            const turn1Prompt = userText(provider.received[0] ?? []);
            const turn2Prompt = userText(provider.received[1] ?? []);

            assert.match(turn1Prompt, /"event":true/u, "arrival metadata projects event: true");
            assert.match(
                turn1Prompt,
                new RegExp(`"preview":"<1,${previewLines}> of 300 lines"`, "u"),
                "arrival metadata projects BodyPreview extent",
            );
            assert.match(turn1Prompt, /event-marker-1: attempt=1/u);
            assert.doesNotMatch(
                turn1Prompt,
                new RegExp(`event-marker-${previewLines + 1}: attempt=${previewLines + 1}`, "u"),
                "lines past PLURNK_SERVICE_PREVIEW_LINES are excluded from Turn 1's packet",
            );

            assert.match(turn2Prompt, /event-marker-121: attempt=121/u, "log:///1/2/1/send slices lines 121..125 losslessly");
            assert.match(turn2Prompt, /event-marker-245: attempt=245/u, "message://<session>/<key> slices lines 241..245 losslessly");
            assert.match(turn2Prompt, /event-marker-299: attempt=299/u, "pattern plurnk.read retrieves line 299 from the unclipped message:// entry");
            assert.match(turn2Prompt, /<299,1,299,17>/u, "plurnk.find locates line 299 coordinates in the unclipped message:// entry");
        },
    );
});
