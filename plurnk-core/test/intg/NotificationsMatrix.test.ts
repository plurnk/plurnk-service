import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { describe, type TestContext } from "node:test";
import {
    createWatchState,
    hydrateWatchState,
    projectWatchOverview,
    reduceWatchNotification,
} from "@plurnk/plurnk-client-kit";
import {
    APPLICATION_RUNTIME_STREAM_EVENTS,
    DAEMON_NOTIFICATION_EVENTS,
    Validator,
    type CredentialFace,
    type DaemonNotification,
    type DaemonNotificationStreamEnvelope,
    type NotificationsResyncPayload,
    type NotificationsSnapshotPayload,
    type VerifiedBearerClaims,
} from "@plurnk/plurnk-contracts";
import { Mock } from "@plurnk/plurnk-providers";
import Daemon from "../../src/server/Daemon.ts";
import NotificationsEndpoint from "../../src/server/NotificationsEndpoint.ts";
import { ownSession, TEST_OWNER } from "./_approval.ts";
import { openMigrated } from "./_db.ts";
import { bindListener } from "./_http.ts";
import { makeMockResponse } from "./_mock.ts";
import { viableWindow } from "./_provider.ts";
import { waitFor } from "./_rpc.ts";

interface SseFrame {
    readonly id: string | null;
    readonly event: string;
    readonly envelope: DaemonNotificationStreamEnvelope;
}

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
    assert.equal(res.headers.get("content-type"), "text/event-stream; charset=utf-8");

    const frames: SseFrame[] = [];
    const notifications: DaemonNotification[] = [];
    const snapshots: NotificationsSnapshotPayload[] = [];
    const resyncs: NotificationsResyncPayload[] = [];
    const firstFrame = Promise.withResolvers<void>();
    const closed = Promise.withResolvers<void>();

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
                    let id: string | null = null;
                    let event = "message";
                    let dataText: string | null = null;
                    for (const line of raw.split("\n")) {
                        if (line.startsWith("id: ")) id = line.slice(4);
                        else if (line.startsWith("event: ")) event = line.slice(7);
                        else if (line.startsWith("data: ")) dataText = line.slice(6);
                    }
                    if (dataText === null) continue;
                    // Every SSE frame (including xyz.plurnk.notifications.snapshot and xyz.plurnk.notifications.resync) validates against DaemonNotificationEnvelope.json!
                    const validated = Validator.assertDaemonNotification(
                        JSON.parse(dataText),
                    ) as DaemonNotificationStreamEnvelope;
                    assert.equal(validated.type, event);
                    frames.push({ id, event, envelope: validated });
                    if (validated.type === "xyz.plurnk.notifications.snapshot") {
                        snapshots.push(validated.data);
                    } else if (validated.type === "xyz.plurnk.notifications.resync") {
                        resyncs.push(validated.data);
                    } else {
                        notifications.push(validated);
                    }
                    firstFrame.resolve();
                }
            }
        } catch (error) {
            if (!controller.signal.aborted) throw error;
        } finally {
            closed.resolve();
        }
    })();
    t.after(async () => {
        controller.abort();
        await reader;
    });

    await firstFrame.promise;
    return {
        frames,
        notifications,
        snapshots,
        resyncs,
        closed: closed.promise,
        close: async () => {
            controller.abort();
            await reader;
        },
    };
};

describe("Notifications matrix, Watch homomorphism, and replay", () => {
    test(
        "{§notifications} {§http-host} {§application-session-observation} {§storage-quota} {§workspace-files} {§workspace-entries} all 25 discrete notification events and xyz.plurnk.notifications.snapshot validate against DaemonNotificationEnvelope, maintain Watch homomorphism with SQLite overview, respect scoping, and keep log/entry on runtime stream",
        { timeout: 30_000 },
        async (t) => {
            const previousPersona = process.env.PLURNK_PERSONAS_reviewer;
            const previousOptimistic = process.env.PLURNK_SERVICE_OPTIMISTIC_WAIT_MS;
            process.env.PLURNK_PERSONAS_reviewer = JSON.stringify({
                description: "Matrix reviewer persona",
                body: "Review code concisely.",
            });
            process.env.PLURNK_SERVICE_OPTIMISTIC_WAIT_MS = "0";
            t.after(() => {
                if (previousPersona === undefined) delete process.env.PLURNK_PERSONAS_reviewer;
                else process.env.PLURNK_PERSONAS_reviewer = previousPersona;
                if (previousOptimistic === undefined) delete process.env.PLURNK_SERVICE_OPTIMISTIC_WAIT_MS;
                else process.env.PLURNK_SERVICE_OPTIMISTIC_WAIT_MS = previousOptimistic;
            });

            const root = await mkdtemp(join(tmpdir(), "plurnk-notifications-matrix-"));
            const releaseFile = join(root, "release-stream");
            const db = await openMigrated();
            const http = await bindListener();
            const questionArgs = JSON.stringify({
                message: "Proceed with matrix?",
                requestedSchema: {
                    type: "object",
                    properties: { go: { type: "boolean" } },
                },
            });
            const provider = new Mock({
                contextWindow: viableWindow() * 4,
                responses: [
                    makeMockResponse(
                        `await plurnk.sh(${JSON.stringify({ command: `while [ ! -f "${releaseFile}" ]; do sleep 0.02; done && echo matrix-stream-ok` })});\n\nawait plurnk.question(${questionArgs});\n\nawait plurnk.wait({"text":"Await interaction."});`,
                    ),
                    makeMockResponse('await plurnk.wait({"text":"Await shell stream."});'),
                    makeMockResponse('await plurnk.done({"text":"Matrix loop completed."});'),
                ],
            });
            const daemon = new Daemon({ db, provider, http });
            t.after(async () => {
                await daemon.stop();
                await http.close();
                await db.close();
                await rm(root, { recursive: true, force: true });
            });

            const runtimeMethods = new Set<string>();
            const offRuntime = daemon.subscribeToRuntimeStream((_workspaceId, method) => {
                runtimeMethods.add(method);
            });
            t.after(offRuntime);

            await daemon.start();
            const { port } = http.httpAddress();
            const allStream = await openSse(t, port);
            await waitFor(() => allStream.snapshots, (items) => items.length === 1);
            assert.equal(allStream.snapshots[0].reason, "initial");

            // 1. xyz.plurnk.workspace.created + 2. xyz.plurnk.workspace.renamed
            const { workspaceId } = await daemon.createWorkspace({ name: "matrix-ws", projectRoot: root });
            const { workspaceId: otherWorkspaceId } = await daemon.createWorkspace({ name: "matrix-other" });
            await daemon.renameWorkspace(workspaceId, "matrix-ws-renamed");

            const wsStream = await openSse(t, port, `/${workspaceId}`);
            await waitFor(() => wsStream.snapshots, (items) => items.length === 1);
            assert.deepEqual(
                wsStream.snapshots[0].workspaces.map((w) => w.id),
                [workspaceId],
                "workspace-scoped xyz.plurnk.notifications.snapshot includes only the target workspace even before any session exists",
            );

            // Cold workspace activation does NOT emit xyz.plurnk.functionality.changed; mutations do.
            await daemon.activateWorkspace({ workspaceId });
            assert.equal(
                allStream.notifications.some((n) => n.type === "xyz.plurnk.functionality.changed"),
                false,
                "cold workspace residency activation does not emit xyz.plurnk.functionality.changed",
            );

            // 3. xyz.plurnk.config.changed (workspace-scoped) & xyz.plurnk.functionality.changed (workspace-scoped)
            await daemon.invokeModuleAction(
                "workspace.config.set",
                { key: "PLURNK_PROVIDERS_EFFORT", value: "adaptive" },
                { scope: "workspace", workspaceId },
            );
            await daemon.invokeModuleAction(
                "workspace.env.add",
                { alias: "MATRIX_WS_KEY", value: "alpha" },
                { scope: "workspace", workspaceId },
            );

            // 4. xyz.plurnk.session.created (with persona) + child + ephemeral
            const { sessionId: mainSessionId } = await daemon.createSession({
                workspaceId,
                name: "main",
                persona: "reviewer",
            });
            const { sessionId: childSessionId } = await daemon.createSession({
                workspaceId,
                name: "child",
                parentSessionId: mainSessionId,
            });
            const { sessionId: ephemeralSessionId } = await daemon.createSession({
                workspaceId,
                name: "ephemeral",
            });
            await daemon.createSession({ workspaceId: otherWorkspaceId, name: "other-main" });

            const mainSessionStream = await openSse(t, port, `/${workspaceId}/main`);
            const childSessionStream = await openSse(t, port, `/${workspaceId}/child`);
            await waitFor(() => mainSessionStream.snapshots, (items) => items.length === 1);
            await waitFor(() => childSessionStream.snapshots, (items) => items.length === 1);
            assert.deepEqual(
                mainSessionStream.snapshots[0].sessions.map((s) => s.id),
                [mainSessionId],
                "session-scoped xyz.plurnk.notifications.snapshot includes only the addressed session",
            );
            assert.equal(childSessionStream.snapshots[0].sessions[0]?.parentName, "main");
            assert.equal(childSessionStream.snapshots[0].sessions[0]?.parentOrigin, "model");

            // xyz.plurnk.functionality.changed (session-scoped)
            await daemon.invokeModuleAction(
                "session.env.add",
                { alias: "MATRIX_SESS_KEY", value: "beta" },
                { scope: "session", workspaceId, sessionId: mainSessionId },
            );

            // 5. xyz.plurnk.session.titled
            await daemon.setSessionTitle({ workspaceId, sessionId: mainSessionId, title: "Matrix Main" });

            // 6. xyz.plurnk.session.policy (via setSessionPersona clearing and restoring persona)
            await daemon.setSessionPersona({ workspaceId, sessionId: mainSessionId, persona: null });
            await daemon.setSessionPersona({ workspaceId, sessionId: mainSessionId, persona: "reviewer" });

            // 7-15. xyz.plurnk.loop.started (with opening), xyz.plurnk.loop.parked, xyz.plurnk.loop.proposal, xyz.plurnk.loop.interaction,
            // xyz.plurnk.loop.gate-settled (proposal + interaction), xyz.plurnk.session.replied, xyz.plurnk.stream.concluded, xyz.plurnk.loop.terminated
            await ownSession(db, workspaceId, mainSessionId);
            const { loopId } = await daemon.runLoop({
                workspaceId,
                sessionId: mainSessionId,
                prompt: "Run the notification matrix.",
                source: "acp://operator/sessions/main/messages/msg-matrix-1",
            });

            await waitFor(
                () => allStream.notifications.filter((n) => n.type === "xyz.plurnk.loop.proposal"),
                (items) => items.length === 1,
                { timeoutMs: 10_000 },
            );

            // Mid-flight Watch homomorphism check while a review proposal gate is open!
            {
                let midState = createWatchState();
                for (const frame of allStream.frames) {
                    midState = reduceWatchNotification(midState, frame.envelope).state;
                }
                const watchProjected = projectWatchOverview(midState, {
                    limit: NotificationsEndpoint.sessionsLimit(),
                });
                const dbOverview = await daemon.readSessionOverview({
                    limit: NotificationsEndpoint.sessionsLimit(),
                    excerptChars: NotificationsEndpoint.excerptChars(),
                });
                assert.deepEqual(
                    watchProjected,
                    dbOverview,
                    "Watch store (Snapshot ⊕ Deltas) matches SQLite readSessionOverview while proposal gate is pending",
                );
            }

            const proposalEvent = allStream.notifications.find(
                (n): n is Extract<DaemonNotification, { type: "xyz.plurnk.loop.proposal" }> => n.type === "xyz.plurnk.loop.proposal",
            )!;
            assert.equal(proposalEvent.data.originMessageId, "msg-matrix-1");
            await daemon.resolveProposal(
                proposalEvent.data.logEntryId,
                { decision: "accept" },
                { workspaceId, address: TEST_OWNER },
            );

            await waitFor(
                () => allStream.notifications.filter((n) => n.type === "xyz.plurnk.loop.interaction"),
                (items) => items.length === 1,
                { timeoutMs: 10_000 },
            );
            await waitFor(
                () => allStream.notifications.filter((n) => n.type === "xyz.plurnk.loop.parked"),
                (items) => items.length === 1,
                { timeoutMs: 10_000 },
            );

            // Mid-flight Watch homomorphism check while parked on an open client interaction!
            {
                let midState = createWatchState();
                for (const frame of allStream.frames) {
                    midState = reduceWatchNotification(midState, frame.envelope).state;
                }
                const watchProjected = projectWatchOverview(midState, {
                    limit: NotificationsEndpoint.sessionsLimit(),
                });
                const dbOverview = await daemon.readSessionOverview({
                    limit: NotificationsEndpoint.sessionsLimit(),
                    excerptChars: NotificationsEndpoint.excerptChars(),
                });
                assert.deepEqual(
                    watchProjected,
                    dbOverview,
                    "Watch store (Snapshot ⊕ Deltas) matches SQLite readSessionOverview while interaction gate is pending",
                );
            }

            const interactionEvent = allStream.notifications.find(
                (n): n is Extract<DaemonNotification, { type: "xyz.plurnk.loop.interaction" }> =>
                    n.type === "xyz.plurnk.loop.interaction",
            )!;
            assert.equal(interactionEvent.data.originMessageId, "msg-matrix-1");
            await daemon.resolveClientInteraction(
                interactionEvent.data.interactionId,
                { action: "accept", content: { go: true } },
                { workspaceId, address: TEST_OWNER },
            );
            await waitFor(
                () => allStream.notifications.filter((n) => n.type === "xyz.plurnk.loop.parked"),
                (items) => items.length === 2,
                { timeoutMs: 10_000 },
            );
            await writeFile(releaseFile, "ok");
            await waitFor(
                () =>
                    allStream.notifications.filter(
                        (n): n is Extract<DaemonNotification, { type: "xyz.plurnk.stream.concluded" }> =>
                            n.type === "xyz.plurnk.stream.concluded" && n.data.target.startsWith("exec:///sh/"),
                    ),
                (items) => items.length === 1,
                { timeoutMs: 10_000 },
            );

            await waitFor(
                () =>
                    allStream.notifications.filter(
                        (n) => n.type === "xyz.plurnk.loop.terminated" && n.sessionid === mainSessionId,
                    ),
                (items) => items.length === 1,
                { timeoutMs: 15_000 },
            );

            const repliedEvent = allStream.notifications.find(
                (n): n is Extract<DaemonNotification, { type: "xyz.plurnk.session.replied" }> =>
                    n.type === "xyz.plurnk.session.replied" && n.sessionid === mainSessionId,
            );
            assert.ok(repliedEvent !== undefined, "done() reply emits compact xyz.plurnk.session.replied on Watch bus");
            assert.equal(repliedEvent.data.workspaceId, workspaceId);
            assert.equal(repliedEvent.data.workspaceName, "matrix-ws-renamed");
            assert.equal(repliedEvent.data.sessionName, "main");
            assert.equal(repliedEvent.data.originMessageId, "msg-matrix-1");
            assert.equal(repliedEvent.data.op, "done");
            assert.equal(repliedEvent.data.uri, `log:///${repliedEvent.data.reply.coordinate}/done`);
            assert.equal(repliedEvent.data.reply.excerpt, "Matrix loop completed.");
            assert.equal(repliedEvent.data.reply.completion, 200);
            const fullReplyRead = await daemon.readEntry({
                workspaceId,
                sessionId: mainSessionId,
                target: repliedEvent.data.uri,
            });
            assert.equal(fullReplyRead.status, 200);
            assert.equal(fullReplyRead.entry?.channels[""]?.content, "Matrix loop completed.");

            const startedEvent = allStream.notifications.find(
                (n): n is Extract<DaemonNotification, { type: "xyz.plurnk.loop.started" }> =>
                    n.type === "xyz.plurnk.loop.started" && n.sessionid === mainSessionId,
            );
            assert.equal(startedEvent?.data.opening, "Run the notification matrix.");
            assert.equal(startedEvent?.data.session?.id, mainSessionId);
            assert.equal(startedEvent?.data.session?.name, "main");
            assert.equal(startedEvent?.data.session?.lifecycle, "running");

            // Verify limit-boundary Watch homomorphism (#1602): hydrate at `limit = 1` so `ephemeralSessionId`
            // is omitted (`omitted > 0`), then wake `ephemeralSessionId` and verify `xyz.plurnk.loop.started.session`
            // materializes it inline (`resyncRequired: false`) and matches SQLite `readSessionOverview(limit: 1)`!
            {
                const boundedOverview = await daemon.readSessionOverview({
                    workspaceId,
                    limit: 1,
                    excerptChars: NotificationsEndpoint.excerptChars(),
                });
                assert.equal(
                    boundedOverview.sessions.some((s) => s.id === ephemeralSessionId),
                    false,
                    "ephemeralSessionId is omitted at limit = 1 while idle",
                );
                assert.ok(boundedOverview.omitted >= 1, "omitted counts idle sessions past limit = 1");

                let boundedWatch = hydrateWatchState(
                    {
                        ...boundedOverview,
                        epoch: daemon.notificationEpoch,
                        latestId: daemon.notificationLatestId,
                    },
                    workspaceId,
                );
                const preWakeLen = allStream.frames.length;
                const { loopId: ephemLoopId } = await daemon.runLoop({
                    workspaceId,
                    sessionId: ephemeralSessionId,
                    prompt: "Wake omitted session.",
                    selector: "mocktest",
                });
                await waitFor(
                    () =>
                        allStream.notifications.filter(
                            (n) =>
                                n.type === "xyz.plurnk.loop.terminated" &&
                                n.sessionid === ephemeralSessionId &&
                                n.data.loopId === ephemLoopId,
                        ),
                    (items) => items.length === 1,
                    { timeoutMs: 10_000 },
                );
                for (const frame of allStream.frames.slice(preWakeLen)) {
                    if (frame.envelope.workspaceid !== workspaceId) continue;
                    const outcome = reduceWatchNotification(boundedWatch, frame.envelope);
                    assert.equal(
                        outcome.resyncRequired,
                        false,
                        `waking omitted session via ${frame.event} must materialize inline without resync`,
                    );
                    boundedWatch = outcome.state;
                }
                const boundedProjected = projectWatchOverview(boundedWatch, { limit: 1 });
                const boundedDbAfter = await daemon.readSessionOverview({
                    workspaceId,
                    limit: 1,
                    excerptChars: NotificationsEndpoint.excerptChars(),
                });
                assert.deepEqual(
                    boundedProjected,
                    boundedDbAfter,
                    "bounded Watch store (limit = 1) matches SQLite readSessionOverview after omitted session wakes and replies",
                );
            }

            // 16. xyz.plurnk.notice.event (user-facing notice passes; internal telemetry goes only to runtime stream)
            daemon.notifyNotice(workspaceId, {
                sessionId: mainSessionId,
                loopId,
                notice: {
                    source: "exec:sqlite",
                    kind: "query_progress",
                    level: "info",
                    completed: 1,
                    total: 2,
                    percent: 50,
                },
            });
            daemon.notifyNotice(workspaceId, {
                sessionId: mainSessionId,
                loopId,
                notice: {
                    source: "provider:local",
                    kind: "output_unaccounted",
                    level: "warn",
                    message: "User-facing warning notice.",
                },
            });

            // 17. xyz.plurnk.session.archived (subtree includes childSessionId) + unarchive
            await daemon.setSessionArchived({ workspaceId, sessionId: mainSessionId, archived: true });
            await daemon.setSessionArchived({ workspaceId, sessionId: mainSessionId, archived: false });

            // 18. xyz.plurnk.workspace.file-changed (client write in rooted workspace)
            await daemon.writeWorkspaceFile({
                workspaceId,
                path: "matrix-note.md",
                content: "matrix file\n",
                createOnly: true,
            });

            // 19. xyz.plurnk.workspace.entry-changed (client Extended Storage write) & 20. xyz.plurnk.schedule.changed
            const entryWritten = await daemon.writeEntry({
                workspaceId,
                actor: "acp://operator",
                target: "workspace:///matrix-entry.md",
                content: "matrix entry\n",
                createOnly: true,
            });
            assert.match(entryWritten.revision ?? "", /^[0-9a-f]{64}$/u);
            daemon.emitNotification(workspaceId, "xyz.plurnk.schedule.changed", {
                workspaceId,
                alias: "matrix-nightly",
                event: "created",
                status: "open",
                owner: "acp://alice",
                assignee: "acp://bob",
            });

            // Re-hydrate after unarchive, delete ephemeralSessionId, archive workspaceId, and delete a disposable workspace
            await daemon.deleteSession({ workspaceId, sessionId: ephemeralSessionId });
            await daemon.setWorkspaceArchived({ workspaceId, archived: true });
            const disposable = await daemon.createWorkspace({ name: "matrix-disposable", projectRoot: null });
            await daemon.deleteWorkspace({ workspaceId: disposable.workspaceId });

            const [deletedNote] = await waitFor(
                () => allStream.notifications.filter((n) => n.type === "xyz.plurnk.workspace.deleted"),
                (items) => items.length === 1,
                { timeoutMs: 5_000 },
            );
            assert.equal(deletedNote.data.name, "matrix-disposable");
            await waitFor(
                () => allStream.notifications.filter((n) => n.type === "xyz.plurnk.workspace.archived"),
                (items) => items.length === 1,
                { timeoutMs: 5_000 },
            );

            // 23. xyz.plurnk.service.hibernating (daemon-wide self-hibernation announcement; never mutates overview or resets idleSince)
            daemon.announceHibernating({
                idleSince: "2026-12-03T00:00:00.000Z",
                nextWakeAt: "2026-12-03T01:00:00.000Z",
            });
            const [hibernatingNote] = await waitFor(
                () => allStream.notifications.filter((n): n is Extract<DaemonNotification, { type: "xyz.plurnk.service.hibernating" }> => n.type === "xyz.plurnk.service.hibernating"),
                (items) => items.length === 1,
                { timeoutMs: 5_000 },
            );
            assert.equal(hibernatingNote.workspaceid, undefined);
            assert.equal(hibernatingNote.sessionid, undefined);
            assert.deepEqual(hibernatingNote.data, {
                idleSince: "2026-12-03T00:00:00.000Z",
                nextWakeAt: "2026-12-03T01:00:00.000Z",
            });

            // Final end-to-end Watch homomorphism check after subtree/workspace archive & session/workspace delete!
            {
                let endState = createWatchState();
                for (const frame of allStream.frames) {
                    endState = reduceWatchNotification(endState, frame.envelope).state;
                }
                const watchProjected = projectWatchOverview(endState, {
                    limit: NotificationsEndpoint.sessionsLimit(),
                });
                const dbOverview = await daemon.readSessionOverview({
                    limit: NotificationsEndpoint.sessionsLimit(),
                    excerptChars: NotificationsEndpoint.excerptChars(),
                });
                assert.deepEqual(
                    watchProjected,
                    dbOverview,
                    "Watch store (Snapshot ⊕ Deltas) matches SQLite readSessionOverview after full lifecycle matrix",
                );
            }

            // Every single one of the 25 discrete events was emitted and validated on SSE.
            const observedSet = new Set(allStream.notifications.map((n) => n.type));
            assert.deepEqual(
                [...observedSet].toSorted(),
                [...DAEMON_NOTIFICATION_EVENTS].toSorted(),
                "all 25 discrete notification events are witnessed on GET /notifications",
            );

            // Every SSE frame carries `<epoch>:<id>` matching daemon.notificationEpoch.
            for (const frame of allStream.frames) {
                assert.match(frame.id ?? "", new RegExp(`^${daemon.notificationEpoch}:\\d+$`, "u"));
            }

            // Internal journal (`log/entry`), telemetry, and sub-turn streaming stayed on subscribeToRuntimeStream only.
            for (const runtimeEvent of APPLICATION_RUNTIME_STREAM_EVENTS) {
                assert.equal(
                    allStream.frames.some((f) => f.event === runtimeEvent),
                    false,
                    `${runtimeEvent} never leaks onto GET /notifications`,
                );
            }
            assert.ok(runtimeMethods.has("log/entry"));
            assert.ok(runtimeMethods.has("workspace/preparation"));
            assert.ok(runtimeMethods.has("loop/packet"));
            assert.ok(runtimeMethods.has("stream/event"));
            assert.ok(runtimeMethods.has("runtime/telemetry"));
            assert.equal(
                allStream.notifications.some(
                    (n) => n.type === "xyz.plurnk.notice.event" && n.data.notice.kind === "query_progress",
                ),
                false,
                "internal progress telemetry never appears as public xyz.plurnk.notice.event",
            );

            // Persona facts carried on xyz.plurnk.session.created and xyz.plurnk.session.policy.
            const mainCreated = allStream.notifications.find(
                (n): n is Extract<DaemonNotification, { type: "xyz.plurnk.session.created" }> =>
                    n.type === "xyz.plurnk.session.created" && n.sessionid === mainSessionId,
            );
            assert.equal(mainCreated?.data.persona, "reviewer");
            const policyPersonas = allStream.notifications
                .filter(
                    (n): n is Extract<DaemonNotification, { type: "xyz.plurnk.session.policy" }> =>
                        n.type === "xyz.plurnk.session.policy" && n.sessionid === mainSessionId && "persona" in n.data,
                )
                .map((n) => n.data.persona);
            assert.ok(policyPersonas.includes(null) && policyPersonas.includes("reviewer"));

            // Both proposal and interaction gates settled with 1:1 xyz.plurnk.loop.gate-settled payloads.
            const settledKinds = allStream.notifications
                .filter(
                    (n): n is Extract<DaemonNotification, { type: "xyz.plurnk.loop.gate-settled" }> =>
                        n.type === "xyz.plurnk.loop.gate-settled" && n.sessionid === mainSessionId,
                )
                .map((n) => n.data.kind);
            assert.deepEqual(settledKinds, ["proposal", "interaction"]);

            // Workspace stream received only `workspaceId` events (never `otherWorkspaceId`), plus universal `xyz.plurnk.service.hibernating`.
            assert.ok(wsStream.notifications.length > 0);
            assert.ok(
                wsStream.notifications.every(
                    (n) => n.workspaceid === workspaceId || n.type === "xyz.plurnk.service.hibernating",
                ),
            );
            assert.ok(
                wsStream.notifications.some((n) => n.type === "xyz.plurnk.service.hibernating"),
                "workspace-scoped /notifications stream receives stream-closing xyz.plurnk.service.hibernating",
            );
            assert.equal(wsStream.frames[0]?.envelope.workspaceid, workspaceId);

            // Session stream received session-scoped events (including session-scoped xyz.plurnk.functionality.changed,
            // titled, policy, proposal, interaction, gate-settled, xyz.plurnk.session.replied, xyz.plurnk.stream.concluded, xyz.plurnk.notice.event,
            // terminated, archived, plus universal xyz.plurnk.service.hibernating) and never workspace-only xyz.plurnk.functionality.changed or other sessions.
            assert.equal(mainSessionStream.frames[0]?.envelope.workspaceid, workspaceId);
            assert.equal(mainSessionStream.frames[0]?.envelope.sessionid, mainSessionId);
            assert.ok(
                mainSessionStream.notifications.some((n) => n.type === "xyz.plurnk.service.hibernating"),
                "session-scoped /notifications stream receives stream-closing xyz.plurnk.service.hibernating",
            );
            assert.ok(
                childSessionStream.notifications.some((n) => n.type === "xyz.plurnk.service.hibernating"),
                "child session-scoped /notifications stream receives stream-closing xyz.plurnk.service.hibernating",
            );
            assert.ok(
                mainSessionStream.notifications.some(
                    (n) => n.type === "xyz.plurnk.functionality.changed" && n.sessionid === mainSessionId,
                ),
            );
            assert.ok(
                mainSessionStream.notifications.some(
                    (n) => n.type === "xyz.plurnk.session.replied" && n.sessionid === mainSessionId,
                ),
            );
            assert.equal(
                mainSessionStream.notifications.some(
                    (n) => n.type === "xyz.plurnk.functionality.changed" && n.sessionid === null,
                ),
                false,
                "workspace-scoped xyz.plurnk.functionality.changed has sessionId=null and does not leak into a session stream",
            );
            assert.ok(
                childSessionStream.notifications.some(
                    (n) => n.type === "xyz.plurnk.session.archived" && n.data.sessionIds.includes(childSessionId),
                ),
                "subtree xyz.plurnk.session.archived reaches descendant session streams",
            );
            assert.ok(
                mainSessionStream.notifications.some(
                    (n) => n.type === "xyz.plurnk.loop.started" && n.sessionid === mainSessionId,
                ),
                "xyz.plurnk.loop.started reaches session stream",
            );
            assert.ok(
                mainSessionStream.notifications.some(
                    (n) => n.type === "xyz.plurnk.loop.parked" && n.sessionid === mainSessionId && n.data.status === 202,
                ),
                "xyz.plurnk.loop.parked reaches session stream",
            );
            const streamConcluded = allStream.notifications.find(
                (n): n is Extract<DaemonNotification, { type: "xyz.plurnk.stream.concluded" }> =>
                    n.type === "xyz.plurnk.stream.concluded" && n.data.target.startsWith("exec:///sh/"),
            );
            assert.equal(streamConcluded?.data.result.status, 200);
            assert.equal(streamConcluded?.data.loopSeq, 1);
            assert.equal(streamConcluded?.data.turnSeq, 2);
        },
    );

    test(
        "{§notifications} {§http-host} Last-Event-ID replays missed filtered events in-window, self-heals via xyz.plurnk.notifications.snapshot in Watch mode, and emits xyz.plurnk.notifications.resync under ?since=now",
        { timeout: 20_000 },
        async (t) => {
            const priorBuffer = process.env.PLURNK_SERVICE_NOTIFICATIONS_BUFFER;
            process.env.PLURNK_SERVICE_NOTIFICATIONS_BUFFER = "4";
            t.after(() => {
                if (priorBuffer === undefined) delete process.env.PLURNK_SERVICE_NOTIFICATIONS_BUFFER;
                else process.env.PLURNK_SERVICE_NOTIFICATIONS_BUFFER = priorBuffer;
            });

            const db = await openMigrated();
            const http = await bindListener();
            const daemon = new Daemon({ db, provider: null, http });
            t.after(async () => {
                await daemon.stop();
                await http.close();
                await db.close();
            });
            await daemon.start();
            const { port } = http.httpAddress();

            // ?since=now skips the initial snapshot and tails only new discrete transitions.
            const tailInitial = await openSse(t, port, "?since=now");
            assert.equal(tailInitial.snapshots.length, 0);
            const { workspaceId: wsA } = await daemon.createWorkspace({ name: "replay-a" });
            await waitFor(() => tailInitial.frames, (items) => items.length === 1);
            const cursorAfterWsA = tailInitial.frames[0].id!;
            await tailInitial.close();

            // Emit 3 more events within the 4-event buffer window:
            // #2: xyz.plurnk.workspace.created (wsB)
            // #3: xyz.plurnk.session.created (wsA, s1)
            // #4: xyz.plurnk.session.titled (wsA, s1)
            const { workspaceId: wsB } = await daemon.createWorkspace({ name: "replay-b" });
            assert.ok(wsB > 0);
            const { sessionId: s1 } = await daemon.createSession({ workspaceId: wsA, name: "alpha" });
            await daemon.setSessionTitle({ workspaceId: wsA, sessionId: s1, title: "Alpha Title" });

            // Scoped Last-Event-ID replay on /notifications/<wsA>/alpha returns ONLY #3 and #4 with zero snapshot!
            const resumedScoped = await openSse(t, port, `/${wsA}/alpha`, {
                "last-event-id": cursorAfterWsA,
            });
            await waitFor(() => resumedScoped.notifications, (items) => items.length === 2);
            assert.equal(resumedScoped.snapshots.length, 0);
            assert.equal(resumedScoped.resyncs.length, 0);
            assert.deepEqual(
                resumedScoped.notifications.map((n) => n.type),
                ["xyz.plurnk.session.created", "xyz.plurnk.session.titled"],
            );
            await resumedScoped.close();

            // Emit 2 more events (#5, #6) so buffer of size 4 retains only [#3, #4, #5, #6], evicting #2!
            await daemon.renameWorkspace(wsA, "replay-a-v2");
            await daemon.renameWorkspace(wsA, "replay-a-v3");

            // Default Watch reconnect with evicted cursor self-heals inline with xyz.plurnk.notifications.snapshot(evicted)!
            const watchEvicted = await openSse(t, port, "", { "last-event-id": cursorAfterWsA });
            await waitFor(() => watchEvicted.snapshots, (items) => items.length === 1);
            assert.equal(watchEvicted.snapshots[0].reason, "evicted");
            assert.equal(watchEvicted.snapshots[0].epoch, daemon.notificationEpoch);
            assert.ok(watchEvicted.snapshots[0].latestId >= 6);
            assert.equal(
                watchEvicted.snapshots[0].workspaces.find((w) => w.id === wsA)?.name,
                "replay-a-v3",
            );
            assert.equal(
                watchEvicted.snapshots[0].sessions.find((s) => s.id === s1)?.title,
                "Alpha Title",
            );
            await watchEvicted.close();

            // Default Watch reconnect with stale boot epoch -> xyz.plurnk.notifications.snapshot(restarted).
            const watchRestarted = await openSse(t, port, "", { "last-event-id": "deadbeefcaf0:2" });
            await waitFor(() => watchRestarted.snapshots, (items) => items.length === 1);
            assert.equal(watchRestarted.snapshots[0].reason, "restarted");
            await watchRestarted.close();

            // Default Watch reconnect with malformed cursor -> xyz.plurnk.notifications.snapshot(malformed).
            const watchMalformed = await openSse(t, port, "", { "last-event-id": "not-a-valid-cursor" });
            await waitFor(() => watchMalformed.snapshots, (items) => items.length === 1);
            assert.equal(watchMalformed.snapshots[0].reason, "malformed");
            await watchMalformed.close();

            // Tail-only (?since=now) reconnects emit xyz.plurnk.notifications.resync(evicted | restarted | malformed).
            const tailEvicted = await openSse(t, port, "?since=now", { "last-event-id": cursorAfterWsA });
            await waitFor(() => tailEvicted.resyncs, (items) => items.length === 1);
            assert.equal(tailEvicted.resyncs[0].reason, "evicted");
            assert.equal(tailEvicted.resyncs[0].epoch, daemon.notificationEpoch);
            assert.ok(tailEvicted.resyncs[0].latestId >= 6);
            await tailEvicted.close();

            const tailRestarted = await openSse(t, port, "?since=now", { "last-event-id": "deadbeefcaf0:2" });
            await waitFor(() => tailRestarted.resyncs, (items) => items.length === 1);
            assert.equal(tailRestarted.resyncs[0].reason, "restarted");
            await tailRestarted.close();

            const tailMalformed = await openSse(t, port, "?since=now", { "last-event-id": "not-a-valid-cursor" });
            await waitFor(() => tailMalformed.resyncs, (items) => items.length === 1);
            assert.equal(tailMalformed.resyncs[0].reason, "malformed");
            await tailMalformed.close();
        },
    );

    test(
        "{§notifications} {§workspace-entries} {§credential-authority} principal visibility matrix across all 25 DAEMON_NOTIFICATION_EVENTS isolates actor, files:read (including headless workspace:///), session, and acp subscribers",
        { timeout: 30_000 },
        async (t) => {
            const previousPersona = process.env.PLURNK_PERSONAS_reviewer;
            const previousOptimistic = process.env.PLURNK_SERVICE_OPTIMISTIC_WAIT_MS;
            process.env.PLURNK_PERSONAS_reviewer = JSON.stringify({
                description: "Matrix reviewer persona",
                body: "Review code concisely.",
            });
            process.env.PLURNK_SERVICE_OPTIMISTIC_WAIT_MS = "0";
            t.after(() => {
                if (previousPersona === undefined) delete process.env.PLURNK_PERSONAS_reviewer;
                else process.env.PLURNK_PERSONAS_reviewer = previousPersona;
                if (previousOptimistic === undefined) delete process.env.PLURNK_SERVICE_OPTIMISTIC_WAIT_MS;
                else process.env.PLURNK_SERVICE_OPTIMISTIC_WAIT_MS = previousOptimistic;
            });

            const root = await mkdtemp(join(tmpdir(), "plurnk-notifications-principals-"));
            const releaseFile = join(root, "release-principal-stream");
            const db = await openMigrated();
            const http = await bindListener();
            const questionArgs = JSON.stringify({
                message: "Confirm Alice seat?",
                requestedSchema: {
                    type: "object",
                    properties: { ok: { type: "boolean" } },
                },
            });
            const provider = new Mock({
                contextWindow: viableWindow() * 4,
                responses: [
                    makeMockResponse(
                        `await plurnk.sh(${JSON.stringify({ command: `while [ ! -f "${releaseFile}" ]; do sleep 0.02; done && echo principal-stream-ok` })});\n\nawait plurnk.question(${questionArgs});\n\nawait plurnk.wait({"text":"Await Alice."});`,
                    ),
                    makeMockResponse('await plurnk.wait({"text":"Await stream."});'),
                    makeMockResponse('await plurnk.done({"text":"Alice seat confirmed."});'),
                    makeMockResponse('await plurnk.done({"text":"Bob confirmed."});'),
                ],
            });
            const daemon = new Daemon({ db, provider, http });
            t.after(async () => {
                await daemon.stop();
                await http.close();
                await db.close();
                await rm(root, { recursive: true, force: true });
            });

            await daemon.start();
            const { port } = http.httpAddress();
            const tokens = new Map<string, VerifiedBearerClaims>([
                [
                    "acp-token",
                    {
                        subject: "root-admin",
                        handle: "admin",
                        scopes: ["openid", "acp"],
                        expiresAt: Date.now() + 60_000,
                    },
                ],
                [
                    "session-token",
                    {
                        subject: "driver-id",
                        handle: "driver",
                        scopes: ["openid", "session", "files:read"],
                        expiresAt: Date.now() + 60_000,
                    },
                ],
                [
                    "actor-alice",
                    {
                        subject: "alice",
                        handle: "alice",
                        scopes: ["openid", "actor"],
                        expiresAt: Date.now() + 60_000,
                    },
                ],
                [
                    "actor-alice-files",
                    {
                        subject: "alice",
                        handle: "alice",
                        scopes: ["openid", "actor", "files:read"],
                        expiresAt: Date.now() + 60_000,
                    },
                ],
                [
                    "files-rooted-ro",
                    {
                        subject: "file-reader",
                        handle: "freader",
                        scopes: ["openid", "files:read:rooted-ws"],
                        expiresAt: Date.now() + 60_000,
                    },
                ],
                [
                    "files-headless-ro",
                    {
                        subject: "headless-reader",
                        handle: "hreader",
                        scopes: ["openid", "files:read:headless-ws"],
                        expiresAt: Date.now() + 60_000,
                    },
                ],
            ]);
            const face: CredentialFace = {
                issuer: () => `http://127.0.0.1:${port}`,
                scopesSupported: [
                    "openid",
                    "acp",
                    "session",
                    "actor",
                    "files:read",
                    "files:write",
                ],
                verify: async (token) => tokens.get(token) ?? null,
            };
            daemon.credentials.publish(face);

            const acpStream = await openSse(t, port, "", { authorization: "Bearer acp-token" });
            const sessionStream = await openSse(t, port, "", { authorization: "Bearer session-token" });
            const actorStream = await openSse(t, port, "", { authorization: "Bearer actor-alice" });
            const actorFilesStream = await openSse(t, port, "", { authorization: "Bearer actor-alice-files" });
            const filesRootedStream = await openSse(t, port, "", { authorization: "Bearer files-rooted-ro" });
            const filesHeadlessStream = await openSse(t, port, "", { authorization: "Bearer files-headless-ro" });

            for (const s of [
                acpStream,
                sessionStream,
                actorStream,
                actorFilesStream,
                filesRootedStream,
                filesHeadlessStream,
            ]) {
                await waitFor(() => s.snapshots, (items) => items.length === 1);
            }
            // Headless workspace is never disclosed in initial xyz.plurnk.notifications.snapshot for files-only principal.
            assert.deepEqual(filesHeadlessStream.snapshots[0].workspaces, []);
            assert.deepEqual(filesHeadlessStream.snapshots[0].sessions, []);

            // Trigger all 25 events across rooted-ws and headless-ws.
            const { workspaceId: rootedWs } = await daemon.createWorkspace({
                name: "rooted-ws",
                projectRoot: root,
            });
            const { workspaceId: headlessWs } = await daemon.createWorkspace({
                name: "headless-ws",
                projectRoot: null,
            });
            const headlessScopedStream = await openSse(t, port, "/headless-ws", {
                authorization: "Bearer files-headless-ro",
            });
            await waitFor(() => headlessScopedStream.snapshots, (items) => items.length === 1);
            assert.deepEqual(headlessScopedStream.snapshots[0].workspaces, []);

            const { workspaceId: tempWs } = await daemon.createWorkspace({
                name: "temp-ws",
                projectRoot: null,
            });
            await daemon.renameWorkspace(tempWs, "temp-ws-renamed");

            await daemon.activateWorkspace({ workspaceId: rootedWs });
            await daemon.invokeModuleAction(
                "workspace.config.set",
                { key: "PLURNK_PROVIDERS_EFFORT", value: "adaptive" },
                { scope: "workspace", workspaceId: rootedWs },
            );
            await daemon.invokeModuleAction(
                "workspace.env.add",
                { alias: "PRINC_KEY", value: "v1" },
                { scope: "workspace", workspaceId: rootedWs },
            );

            const { sessionId: mainSid } = await daemon.createSession({
                workspaceId: rootedWs,
                name: "main",
                persona: "reviewer",
            });
            const { sessionId: tempSid } = await daemon.createSession({
                workspaceId: rootedWs,
                name: "temp-sess",
            });
            await daemon.setSessionTitle({ workspaceId: rootedWs, sessionId: mainSid, title: "Principal Matrix" });
            await daemon.setSessionPersona({ workspaceId: rootedWs, sessionId: mainSid, persona: null });

            await ownSession(db, rootedWs, mainSid);
            const { loopId: aliceLoopId } = await daemon.runLoop({
                workspaceId: rootedWs,
                sessionId: mainSid,
                prompt: "Hello from Alice.",
                source: "acp://alice/sessions/main/messages/msg-alice-1",
                actor: { id: "alice", handle: "alice" },
            });

            await waitFor(
                () => acpStream.notifications.filter((n) => n.type === "xyz.plurnk.loop.proposal"),
                (items) => items.length === 1,
                { timeoutMs: 10_000 },
            );
            const prop = acpStream.notifications.find(
                (n): n is Extract<DaemonNotification, { type: "xyz.plurnk.loop.proposal" }> => n.type === "xyz.plurnk.loop.proposal",
            )!;
            await daemon.resolveProposal(
                prop.data.logEntryId,
                { decision: "accept" },
                { workspaceId: rootedWs, address: TEST_OWNER },
            );

            await waitFor(
                () => acpStream.notifications.filter((n) => n.type === "xyz.plurnk.loop.interaction"),
                (items) => items.length === 1,
                { timeoutMs: 10_000 },
            );
            await waitFor(
                () => acpStream.notifications.filter((n) => n.type === "xyz.plurnk.loop.parked"),
                (items) => items.length === 1,
                { timeoutMs: 10_000 },
            );
            const intr = acpStream.notifications.find(
                (n): n is Extract<DaemonNotification, { type: "xyz.plurnk.loop.interaction" }> =>
                    n.type === "xyz.plurnk.loop.interaction",
            )!;
            await daemon.resolveClientInteraction(
                intr.data.interactionId,
                { action: "accept", content: { ok: true } },
                { workspaceId: rootedWs, address: TEST_OWNER },
            );
            await waitFor(
                () => acpStream.notifications.filter((n) => n.type === "xyz.plurnk.loop.parked"),
                (items) => items.length === 2,
                { timeoutMs: 10_000 },
            );
            await writeFile(releaseFile, "ok");
            await waitFor(
                () =>
                    acpStream.notifications.filter(
                        (n) => n.type === "xyz.plurnk.loop.terminated" && n.sessionid === mainSid,
                    ),
                (items) => items.length === 1,
                { timeoutMs: 15_000 },
            );

            // Second loop from Bob (cross-actor isolation check for Alice).
            await daemon.runLoop({
                workspaceId: rootedWs,
                sessionId: mainSid,
                prompt: "Hello from Bob.",
                source: "acp://bob/sessions/main/messages/msg-bob-1",
                actor: { id: "bob", handle: "bob" },
            });
            await waitFor(
                () =>
                    acpStream.notifications.filter(
                        (n) => n.type === "xyz.plurnk.loop.terminated" && n.sessionid === mainSid,
                    ),
                (items) => items.length === 2,
                { timeoutMs: 10_000 },
            );

            daemon.notifyNotice(rootedWs, {
                sessionId: mainSid,
                loopId: aliceLoopId,
                notice: {
                    source: "provider:local",
                    kind: "output_unaccounted",
                    level: "warn",
                    message: "Principal matrix notice.",
                },
            });

            // File & Entry mutations across rootedWs and headlessWs.
            await daemon.writeWorkspaceFile({
                workspaceId: rootedWs,
                path: "rooted.md",
                content: "rooted file\n",
                createOnly: true,
            });
            await daemon.writeEntry({
                workspaceId: rootedWs,
                actor: "alice",
                target: "workspace:///rooted-entry.md",
                content: "rooted entry\n",
                createOnly: true,
            });
            await daemon.writeEntry({
                workspaceId: headlessWs,
                actor: "hwriter",
                target: "workspace:///headless-entry.md",
                content: "headless entry\n",
                createOnly: true,
            });

            const actorScheduleFilteredStream = await openSse(
                t,
                port,
                `/${rootedWs}?event=xyz.plurnk.schedule.changed&since=now&passive=1`,
                { authorization: "Bearer actor-alice" },
            );

            // Schedule changes: owned by Alice, assigned to Alice, and cross-actor (Bob/Carol).
            daemon.emitNotification(rootedWs, "xyz.plurnk.schedule.changed", {
                workspaceId: rootedWs,
                alias: "alice-owned",
                event: "created",
                status: "open",
                owner: "acp://alice",
                assignee: "acp://bob",
            });
            daemon.emitNotification(rootedWs, "xyz.plurnk.schedule.changed", {
                workspaceId: rootedWs,
                alias: "alice-assigned",
                event: "updated",
                status: "review",
                owner: "acp://bob",
                assignee: "acp://alice",
            });
            daemon.emitNotification(rootedWs, "xyz.plurnk.schedule.changed", {
                workspaceId: rootedWs,
                alias: "bob-only",
                event: "triggered",
                status: "open",
                owner: "acp://bob",
                assignee: "acp://carol",
            });

            await daemon.setSessionArchived({ workspaceId: rootedWs, sessionId: tempSid, archived: true });
            await daemon.setSessionArchived({ workspaceId: rootedWs, sessionId: tempSid, archived: false });
            await daemon.deleteSession({ workspaceId: rootedWs, sessionId: tempSid });
            await daemon.setWorkspaceArchived({ workspaceId: tempWs, archived: true });
            await daemon.setWorkspaceArchived({ workspaceId: tempWs, archived: false });
            await daemon.deleteWorkspace({ workspaceId: tempWs });
            daemon.announceHibernating({
                idleSince: "2026-12-21T00:00:00.000Z",
                nextWakeAt: "2026-12-21T03:00:00.000Z",
            });

            for (const s of [
                acpStream,
                sessionStream,
                actorStream,
                actorFilesStream,
                filesRootedStream,
                filesHeadlessStream,
                headlessScopedStream,
                actorScheduleFilteredStream,
            ]) {
                await waitFor(
                    () => s.notifications.filter((n) => n.type === "xyz.plurnk.service.hibernating"),
                    (items) => items.length === 1,
                    { timeoutMs: 5_000 },
                );
            }

            // 1. acp principal saw all 25 DAEMON_NOTIFICATION_EVENTS with unredacted nextWakeAt.
            assert.deepEqual(
                [...new Set(acpStream.notifications.map((n) => n.type))].toSorted(),
                [...DAEMON_NOTIFICATION_EVENTS].toSorted(),
                "acp principal receives all 25 DAEMON_NOTIFICATION_EVENTS",
            );
            const acpHib = acpStream.notifications.find(
                (n): n is Extract<DaemonNotification, { type: "xyz.plurnk.service.hibernating" }> =>
                    n.type === "xyz.plurnk.service.hibernating",
            );
            assert.deepEqual(acpHib?.data, {
                idleSince: "2026-12-21T00:00:00.000Z",
                nextWakeAt: "2026-12-21T03:00:00.000Z",
            });
            for (const nonAdminStream of [
                sessionStream,
                actorStream,
                actorFilesStream,
                filesRootedStream,
                filesHeadlessStream,
                headlessScopedStream,
                actorScheduleFilteredStream,
            ]) {
                const hib = nonAdminStream.notifications.find(
                    (n): n is Extract<DaemonNotification, { type: "xyz.plurnk.service.hibernating" }> =>
                        n.type === "xyz.plurnk.service.hibernating",
                );
                assert.deepEqual(
                    hib?.data,
                    { idleSince: "2026-12-21T00:00:00.000Z", nextWakeAt: null },
                    "non-global-acp subscribers receive xyz.plurnk.service.hibernating with nextWakeAt redacted to null",
                );
            }

            // 2. session + files:read principal receives xyz.plurnk.workspace.entry-changed (rooted + headless) and all 3 xyz.plurnk.schedule.changed frames.
            assert.equal(
                sessionStream.notifications.filter((n) => n.type === "xyz.plurnk.workspace.entry-changed").length,
                2,
            );
            assert.equal(
                sessionStream.notifications.filter((n) => n.type === "xyz.plurnk.schedule.changed").length,
                3,
            );

            // 3. actor-only principal (Alice without files:read):
            // - NEVER receives xyz.plurnk.workspace.entry-changed or xyz.plurnk.workspace.file-changed
            // - Receives xyz.plurnk.schedule.changed ONLY where owner === acp://alice or assignee === acp://alice
            // - Receives only Alice's xyz.plurnk.loop.started, xyz.plurnk.loop.interaction, xyz.plurnk.loop.gate-settled(interaction), and xyz.plurnk.session.replied
            assert.equal(
                actorStream.notifications.some((n) => n.type === "xyz.plurnk.workspace.entry-changed"),
                false,
                "actor-only principal without files:read never receives xyz.plurnk.workspace.entry-changed",
            );
            assert.equal(
                actorStream.notifications.some((n) => n.type === "xyz.plurnk.workspace.file-changed"),
                false,
            );
            const actorSchedules = actorStream.notifications
                .filter((n): n is Extract<DaemonNotification, { type: "xyz.plurnk.schedule.changed" }> => n.type === "xyz.plurnk.schedule.changed")
                .map((n) => n.data.alias);
            assert.deepEqual(actorSchedules, ["alice-owned", "alice-assigned"]);
            const actorEvents = new Set(actorStream.notifications.map((n) => n.type));
            assert.deepEqual(
                [...actorEvents].toSorted(),
                [
                    "xyz.plurnk.loop.gate-settled",
                    "xyz.plurnk.loop.interaction",
                    "xyz.plurnk.loop.started",
                    "xyz.plurnk.schedule.changed",
                    "xyz.plurnk.service.hibernating",
                    "xyz.plurnk.session.replied",
                ],
            );
            assert.deepEqual(
                actorScheduleFilteredStream.notifications.map((n) =>
                    n.type === "xyz.plurnk.schedule.changed" ? `${n.type}:${n.data.alias}` : n.type,
                ),
                ["xyz.plurnk.schedule.changed:alice-owned", "xyz.plurnk.schedule.changed:alice-assigned", "xyz.plurnk.service.hibernating"],
                "scoped ?event=xyz.plurnk.schedule.changed&passive=1 stream receives Alice's schedules plus stream-closing xyz.plurnk.service.hibernating",
            );
            assert.equal(
                actorStream.notifications.some(
                    (n) =>
                        n.type === "xyz.plurnk.session.replied" &&
                        n.data.reply.excerpt.includes("Bob confirmed"),
                ),
                false,
                "Bob's reply is withheld from Alice's actor stream",
            );

            // 4. actor + files:read principal DOES receive xyz.plurnk.workspace.entry-changed alongside Alice's actor frames.
            assert.equal(
                actorFilesStream.notifications.filter((n) => n.type === "xyz.plurnk.workspace.entry-changed").length,
                2,
            );

            // 5. files:read:rooted-ws receives only rootedWs workspace, file-changed, and entry-changed events plus stream-closing xyz.plurnk.service.hibernating.
            assert.deepEqual(
                [...new Set(filesRootedStream.notifications.map((n) => n.type))].toSorted(),
                ["xyz.plurnk.service.hibernating", "xyz.plurnk.workspace.created", "xyz.plurnk.workspace.entry-changed", "xyz.plurnk.workspace.file-changed"],
            );
            assert.ok(
                filesRootedStream.notifications.every(
                    (n) => n.workspaceid === rootedWs || n.type === "xyz.plurnk.service.hibernating",
                ),
            );

            // 6. files:read:headless-ws receives xyz.plurnk.workspace.entry-changed on headlessWs plus stream-closing xyz.plurnk.service.hibernating without xyz.plurnk.workspace.created leak!
            assert.deepEqual(
                filesHeadlessStream.notifications.map((n) => ({
                    event: n.type,
                    workspaceId: n.workspaceid ?? null,
                    target: n.type === "xyz.plurnk.workspace.entry-changed" ? n.data.target : null,
                })),
                [
                    {
                        event: "xyz.plurnk.workspace.entry-changed",
                        workspaceId: headlessWs,
                        target: "workspace:///headless-entry.md",
                    },
                    {
                        event: "xyz.plurnk.service.hibernating",
                        workspaceId: null,
                        target: null,
                    },
                ],
            );
            assert.deepEqual(
                headlessScopedStream.notifications.map((n) => n.type),
                ["xyz.plurnk.workspace.entry-changed", "xyz.plurnk.service.hibernating"],
            );
        },
    );
});
