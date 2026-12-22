import test from "node:test";
import assert from "node:assert/strict";
import {
    AGENT_METHODS,
    AvailableCommand,
    CLIENT_METHODS,
    ContentBlock,
    methods,
    PROTOCOL_VERSION,
    SessionUpdate,
    type SessionUpdate as SessionUpdateType,
} from "@agentclientprotocol/sdk/experimental/v2/unstable";
import { createWebSocketStream } from "@agentclientprotocol/sdk/experimental/ws-client";
import { createHttpStream } from "@agentclientprotocol/sdk/experimental/http-client";
import { join } from "node:path";
import { WsConstructor, createAcpClient, createHarness, waitFor as waitForUpdate } from "../harness.ts";
import { bindListener, openTestDatabase, SERVICE } from "./_helpers.ts";

// Compile-time & runtime exhaustiveness over `@agentclientprotocol/sdk/experimental/v2/unstable` ({§acp-first-party-client-conformance}, #1359, #1396).
const AGENT_METHOD_POSTURE = {
    initialize: "supported",
    auth_login: "oauth-out-of-band",
    auth_status: "supported",
    providers_list: "supported",
    providers_set: "config-option",
    providers_disable: "config-option",
    session_new: "supported",
    session_set_config_option: "supported",
    session_prompt: "supported",
    session_cancel: "supported",
    mcp_message: "supported",
    session_list: "supported",
    session_delete: "supported",
    session_fork: "supported",
    session_rewind: "supported",
    session_archive: "supported",
    session_unarchive: "supported",
    session_options: "supported",
    session_status: "supported",
    session_set_title: "supported",
    session_resume: "supported",
    session_close: "supported",
    tool_call_cancel: "supported",
    terminal_cancel: "supported",
    auth_logout: "supported",
    quota_status: "unadvertised",
} as const satisfies Record<
    keyof typeof AGENT_METHODS,
    "supported" | "config-option" | "oauth-out-of-band" | "unadvertised"
>;

const CLIENT_METHOD_POSTURE = {
    session_request_permission: "supported",
    session_update: "supported",
    mcp_message: "supported",
    elicitation_create: "supported",
    elicitation_complete: "supported",
    auth_status_update: "supported",
    quota_status_update: "unadvertised",
} as const satisfies Record<keyof typeof CLIENT_METHODS, "supported" | "unadvertised">;

const SESSION_UPDATE_POSTURE = {
    isUserMessageChunk: "emitted",
    isUserMessage: "chunk-streamed",
    isAgentMessageChunk: "emitted",
    isAgentMessage: "chunk-streamed",
    isAgentThoughtChunk: "emitted",
    isAgentThought: "chunk-streamed",
    isStateUpdate: "emitted",
    isToolCallContentChunk: "update-carried",
    isToolCallUpdate: "emitted",
    isTerminalUpdate: "emitted",
    isTerminalOutputChunk: "emitted",
    isPlanUpdate: "emitted",
    isPlanRemoved: "emitted",
    isAvailableCommandsUpdate: "emitted",
    isConfigOptionUpdate: "emitted",
    isSessionInfoUpdate: "emitted",
    isUsageUpdate: "emitted",
    isNotice: "emitted",
    isCompactionUpdate: "model-curated",
    isCompactionSummaryChunk: "model-curated",
    isReplayComplete: "emitted",
    isSubagentUpdate: "emitted",
    isSessionMessage: "emitted",
    isSessionMessageChunk: "message-upserted",
    isPromptSuggestionsUpdate: "no-unasked-inference",
    isCursorUpdate: "coordinate-addressed",
    isSessionRewound: "emitted",
    isTokenUsage: "emitted",
    isCustom: "unused",
} as const satisfies Record<keyof typeof SessionUpdate, string>;

const AVAILABLE_COMMAND_POSTURE = {
    isCommand: "emitted",
    isSkill: "emitted",
    isCustom: "unused",
} as const satisfies Record<keyof typeof AvailableCommand, string>;

const CONTENT_BLOCK_POSTURE = {
    isText: "supported",
    isImage: "supported",
    isAudio: "unadvertised",
    isResourceLink: "supported",
    isResource: "supported",
    isSkill: "supported",
    isCustom: "ignored",
} as const satisfies Record<keyof typeof ContentBlock, string>;

test("{§acp-first-party-client-conformance}: stock @agentclientprotocol/sdk v2 surface is exhaustively classified and exercised over WebSocket and Streamable HTTP (#1359)", async () => {
    assert.deepEqual(Object.keys(AGENT_METHOD_POSTURE).toSorted(), Object.keys(AGENT_METHODS).toSorted());
    assert.deepEqual(Object.keys(CLIENT_METHOD_POSTURE).toSorted(), Object.keys(CLIENT_METHODS).toSorted());
    assert.deepEqual(Object.keys(SESSION_UPDATE_POSTURE).toSorted(), Object.keys(SessionUpdate).toSorted());
    assert.deepEqual(Object.keys(AVAILABLE_COMMAND_POSTURE).toSorted(), Object.keys(AvailableCommand).toSorted());
    assert.deepEqual(Object.keys(CONTENT_BLOCK_POSTURE).toSorted(), Object.keys(ContentBlock).toSorted());

    const h = await createHarness();
    try {
        const wsUpdates: SessionUpdateType[] = [];
        const wsStream = createWebSocketStream(h.wsUrl, { WebSocket: WsConstructor });
        const wsApp = createAcpClient({
            session: {
                commands: { skill: {} },
                promptSuggestions: {},
                rewind: {},
            },
        })
            .onNotification(methods.client.session.update, ({ params }) => {
                wsUpdates.push(params.update);
            })
            .onRequest(methods.client.session.requestPermission, async ({ params }) => {
                const allow = params.options.find((o) => o.kind === "allow_once");
                return { outcome: { outcome: "selected", optionId: allow?.optionId ?? "allow_once" } };
            })
            .onRequest(methods.client.elicitation.create, async () => ({
                action: "accept",
                content: { answer: "approved" },
            }));

        await wsApp.connectWith(wsStream, async (ctx) => {
            const init = await ctx.initialized;
            assert.equal(init.response.protocolVersion, PROTOCOL_VERSION);
            assert.ok(init.response.capabilities?.session?.archive);
            assert.ok(init.response.capabilities?.session?.delete);
            assert.ok(init.response.capabilities?.session?.options);
            assert.ok(init.response.capabilities?.session?.status);
            assert.ok(init.response.capabilities?.session?.title);
            assert.ok(init.response.capabilities?.auth?.status);
            assert.equal(init.response.capabilities?.quota, undefined);

            const preSessionOptions = await ctx.request(methods.agent.session.options, {
                cwd: "/workspace/uncreated-preview",
            });
            assert.ok(Array.isArray(preSessionOptions.configOptions) && preSessionOptions.configOptions.length > 0);
            assert.ok(
                Array.isArray(preSessionOptions.availableCommands) && preSessionOptions.availableCommands.length > 0,
            );
            await assert.rejects(
                () =>
                    ctx.request(methods.agent.session.options, {
                        cwd: "/workspace/alpha",
                        sessionId: "1#missing-session",
                    }),
                (err: { code?: number }) => err.code === -32002,
            );

            const authStatus = await ctx.request(methods.agent.auth.status, {});
            assert.equal(authStatus.state, "authenticated");
            assert.ok(Array.isArray(authStatus.accounts) && authStatus.accounts.length > 0);
            const loggedOut = await ctx.request(methods.agent.auth.logout, {});
            assert.deepEqual(loggedOut, {});

            const providers = await ctx.request(methods.agent.providers.list, {});
            assert.ok(providers.providers.length > 0);

            let builtSessionId = "";
            await ctx.buildSession("/workspace/alpha").withSession(async (session) => {
                builtSessionId = session.sessionId;
                await session.prompt("hello over ws");
                const text = await session.readTextUntilIdle();
                assert.match(text, /Echo: hello over ws/);

                const openStatus = await ctx.request(methods.agent.session.status, {
                    sessionId: session.sessionId,
                });
                assert.equal(openStatus.status, "open");
                assert.equal(openStatus.state?.state, "idle");
            });

            await ctx.request(methods.agent.session.close, {
                sessionId: builtSessionId,
            });
            const savedAfterCloseBuilt = await ctx.request(methods.agent.session.status, {
                sessionId: builtSessionId,
            });
            assert.equal(savedAfterCloseBuilt.status, "saved");

            const savedBeforeAttach = await ctx.request(methods.agent.session.status, {
                sessionId: "1#session1",
            });
            assert.equal(savedBeforeAttach.status, "saved");

            const titled = await ctx.request(methods.agent.session.setTitle, {
                sessionId: "1#session1",
                title: "  ACP v2 Session Title  ",
            });
            assert.equal(titled.title, "ACP v2 Session Title");

            const updatedCfg = await ctx.request(methods.agent.session.setConfigOption, {
                sessionId: "1#session1",
                configId: "thought_level",
                type: "id",
                value: "high",
            });
            assert.ok(
                updatedCfg.configOptions.some(
                    (c) => c.configId === "thought_level" && "currentValue" in c && c.currentValue === "high",
                ),
            );
            const openAfterSetConfig = await ctx.request(methods.agent.session.status, {
                sessionId: "1#session1",
            });
            assert.equal(openAfterSetConfig.status, "open");

            const retitledWhileOpen = await ctx.request(methods.agent.session.setTitle, {
                sessionId: "1#session1",
                title: "ACP v2 Session Title",
            });
            assert.equal(retitledWhileOpen.title, "ACP v2 Session Title");

            h.port.emitEvent(1, "notice/event", {
                sessionId: 1,
                loopId: 1,
                notice: {
                    source: "engine:turn",
                    kind: "turn_generated",
                    level: "info",
                    accounting: {
                        requests: 1,
                        model: "claude-sonnet-4-6",
                        inputTokens: 100,
                        outputTokens: 50,
                    },
                },
            });
            await waitForUpdate(() => wsUpdates.some((u) => SessionUpdate.isTokenUsage(u)));

            // Exercise tool_call/cancel on a pending proposal and terminal/cancel on an open stream
            h.port.proposals.push({
                logEntryId: 400,
                sessionId: 1,
                session: "session1",
                loopId: 1,
                turnId: 2,
                coordinate: "1/2/1",
                op: "edit",
                target: { scheme: "file", authority: null, pathname: "/workspace/alpha/notes.txt" },
                attrs: {},
                body: "updated content",
                disposition: {
                    decision: "review",
                },
                owner: "acp://operator",
            });
            await ctx.request(methods.agent.toolCall.cancel, {
                sessionId: "1#session1",
                toolCallId: "1/2/1",
            });
            await assert.rejects(
                () =>
                    ctx.request(methods.agent.toolCall.cancel, {
                        sessionId: "1#session1",
                        toolCallId: "1/2/1",
                    }),
                (err: { code?: number }) => err.code === -32602,
            );

            h.port.streams.push({
                entryId: 500,
                sessionId: 1,
                target: "exec:///1/2/2",
                loopSeq: 1,
                turnSeq: 2,
                sequence: 2,
                channels: [{ channel: "body", state: "active", mimetype: "text/plain" }],
            });
            await ctx.request(methods.agent.terminal.cancel, {
                sessionId: "1#session1",
                terminalId: "term:500",
            });
            await assert.rejects(
                () =>
                    ctx.request(methods.agent.terminal.cancel, {
                        sessionId: "1#session1",
                        terminalId: "term:500",
                    }),
                (err: { code?: number }) => err.code === -32602,
            );

            const forked = await ctx.request(methods.agent.session.fork, {
                sessionId: "1#session1",
                cwd: "/workspace/alpha",
            });
            assert.match(forked.sessionId, /^1#/);

            const rewound = await ctx.request(methods.agent.session.rewind, {
                sessionId: "1#session1",
                cursorId: "after:1/1/1",
            });
            assert.equal(
                (rewound._meta as { plurnk?: { cursorId?: string } } | undefined)?.plurnk?.cursorId,
                "after:1/1/1",
            );
            assert.equal(wsUpdates.some((u) => SessionUpdate.isSessionRewound(u) && u.cursorId === "after:1/1/1"), true);

            const listed = await ctx.request(methods.agent.session.list, {
                cwd: "/workspace/alpha",
            });
            assert.ok(listed.sessions.some((s) => s.sessionId === forked.sessionId && s.archived === false));
            assert.equal(listed.sessions.find((s) => s.sessionId === "1#session1")?.title, "ACP v2 Session Title");

            await ctx.request(methods.agent.session.archive, {
                sessionId: forked.sessionId,
            });
            const statusAfterArchive = await ctx.request(methods.agent.session.status, {
                sessionId: forked.sessionId,
            });
            assert.equal(statusAfterArchive.status, "saved");

            const listedDefaultAfterArchive = await ctx.request(methods.agent.session.list, {
                cwd: "/workspace/alpha",
            });
            assert.ok(!listedDefaultAfterArchive.sessions.some((s) => s.sessionId === forked.sessionId));

            const listedOnlyArchived = await ctx.request(methods.agent.session.list, {
                cwd: "/workspace/alpha",
                archived: "only",
            });
            assert.ok(listedOnlyArchived.sessions.some((s) => s.sessionId === forked.sessionId && s.archived === true));

            await ctx.request(methods.agent.session.unarchive, {
                sessionId: forked.sessionId,
            });
            const statusAfterUnarchive = await ctx.request(methods.agent.session.status, {
                sessionId: forked.sessionId,
            });
            assert.equal(statusAfterUnarchive.status, "saved");

            await ctx.notify(methods.agent.session.cancel, {
                sessionId: forked.sessionId,
            });
            await ctx.request(methods.agent.session.delete, {
                sessionId: forked.sessionId,
            });
            await assert.rejects(
                () =>
                    ctx.request(methods.agent.session.status, {
                        sessionId: forked.sessionId,
                    }),
                (err: { code?: number }) => err.code === -32002,
            );
            const listedIncludeAfterDelete = await ctx.request(methods.agent.session.list, {
                cwd: "/workspace/alpha",
                archived: "include",
            });
            assert.ok(!listedIncludeAfterDelete.sessions.some((s) => s.sessionId === forked.sessionId));

            await ctx.request(methods.agent.session.close, {
                sessionId: "1#session1",
            });
            const statusAfterClose = await ctx.request(methods.agent.session.status, {
                sessionId: "1#session1",
            });
            assert.equal(statusAfterClose.status, "saved");
        });

        assert.ok(wsUpdates.some((u) => SessionUpdate.isAgentMessageChunk(u)));
        assert.ok(wsUpdates.some((u) => SessionUpdate.isStateUpdate(u)));
        assert.ok(wsUpdates.some((u) => SessionUpdate.isUsageUpdate(u) && u.cumulativeUsage?.totalTokens === 150));
        assert.ok(wsUpdates.some((u) => SessionUpdate.isTokenUsage(u) && u.usage.totalTokens === 150));
        assert.ok(wsUpdates.some((u) => SessionUpdate.isConfigOptionUpdate(u)));
        assert.ok(wsUpdates.some((u) => SessionUpdate.isSessionInfoUpdate(u)));
        assert.ok(
            wsUpdates.some(
                (u) =>
                    SessionUpdate.isToolCallUpdate(u) &&
                    u.toolCallId === "1/2/1" &&
                    u.status === "cancelled" &&
                    u.capabilities?.cancel === null,
            ),
        );
        assert.ok(
            wsUpdates.some(
                (u) =>
                    SessionUpdate.isTerminalUpdate(u) &&
                    u.terminalId === "term:500" &&
                    u.exitStatus?.exitCode === 499 &&
                    u.capabilities?.cancel === null,
            ),
        );

        const httpUpdates: SessionUpdateType[] = [];
        const httpStream = createHttpStream(h.baseUrl);
        const httpApp = createAcpClient().onNotification(methods.client.session.update, ({ params }) => {
            httpUpdates.push(params.update);
        });
        await httpApp.connectWith(httpStream, async (ctx) => {
            const init = await ctx.initialized;
            assert.equal(init.response.protocolVersion, PROTOCOL_VERSION);
            assert.ok(init.response.capabilities?.session?.prompt?.skill?.inline);
            const resumed = await ctx.request(methods.agent.session.resume, {
                sessionId: "1#session1",
                cwd: "/workspace/alpha",
                replayFrom: { type: "start" },
            });
            assert.ok(resumed.configOptions);
        });
        assert.ok(httpUpdates.some((u) => SessionUpdate.isReplayComplete(u)));
        assert.equal(
            httpUpdates.some((u) => SessionUpdate.isTokenUsage(u)),
            false,
            "session/resume replay omits ephemeral token_usage updates",
        );
    } finally {
        await h.close();
    }
});

test(
    "{§acp-http-authorization} {§acp-plurnk-metadata} {§send}: ACP session/prompt supports passive (reply: false) and cast (reply: false, wake: true) multi-actor delivery without spurious running state_update (#1615)",
    { timeout: 30_000 },
    async () => {
        await import(join(SERVICE, "test/setup.ts"));
        const [{ default: Daemon }, { mcpMockTurn, userText }, { waitFor }, { Mock }] = await Promise.all([
            import(join(SERVICE, "src/server/Daemon.ts")),
            import(join(SERVICE, "test/intg/_mock.ts")),
            import(join(SERVICE, "test/intg/_rpc.ts")),
            import("@plurnk/plurnk-providers"),
        ]);
        const mock = new Mock({
            contextWindow: 32_768,
            responses: [
                // 1. Active cast wakes session with zero Open Messages -> notes and concludes 200
                mcpMockTurn('await plurnk.note({"text":"Noted cast notification."});'),
                // 2. Waking prompt sees prior passive + cast messages in Log, answers single Open Message cleanly
                mcpMockTurn('await plurnk.done({"text":"Summary of room conversation."});'),
            ],
        });
        const db = await openTestDatabase();
        const http = await bindListener();
        const daemon = new Daemon({
            db,
            http,
            nodeModulesPath: join(SERVICE, "node_modules"),
            provider: mock,
        });

        try {
            await daemon.start();
            const wsUrl = `ws://127.0.0.1:${http.httpAddress().port}/acp`;
            const updates: SessionUpdateType[] = [];
            const wsStream = createWebSocketStream(wsUrl, { WebSocket: WsConstructor });
            const app = createAcpClient().onNotification(methods.client.session.update, ({ params }) => {
                updates.push(params.update);
            });

            await app.connectWith(wsStream, async (ctx) => {
                await ctx.initialized;
                const created = await ctx.request(methods.agent.session.new, {
                    cwd: "/tmp",
                    _meta: { plurnk: { workspaceName: "acp-passive-room", projectRoot: null, sessionName: "room" } },
                });
                const sessionId = created.sessionId;
                updates.length = 0;

                // 1. Invalid combinations fail -32602 without emitting running state_update
                await assert.rejects(
                    () =>
                        ctx.request(methods.agent.session.prompt, {
                            sessionId,
                            prompt: [{ type: "text", text: "Invalid" }],
                            _meta: { plurnk: { messageId: "bad-wake", wake: false } },
                        }),
                    (err: { code?: number; message?: string }) =>
                        err.code === -32602 && /wake-required-for-reply/u.test(err.message ?? ""),
                );
                await assert.rejects(
                    () =>
                        ctx.request(methods.agent.session.prompt, {
                            sessionId,
                            prompt: [{ type: "text", text: "Invalid" }],
                            _meta: { plurnk: { messageId: "bad-type", reply: "no" } },
                        }),
                    (err: { code?: number }) => err.code === -32602,
                );
                assert.equal(
                    updates.some((u) => SessionUpdate.isStateUpdate(u) && u.state === "running"),
                    false,
                    "refused flags never broadcast running state_update",
                );

                // 2. Passive multi-actor prompts: publish user_message_chunk immediately, keep state idle, zero LLM calls
                const pAlice = await ctx.request(methods.agent.session.prompt, {
                    sessionId,
                    prompt: [{ type: "text", text: "Alice passive chatter" }],
                    _meta: {
                        plurnk: {
                            messageId: "msg-alice-1",
                            actor: { id: "tg:101", handle: "alice", name: "Alice" },
                            reply: false,
                        },
                    },
                });
                assert.equal((pAlice._meta?.plurnk as { action?: string } | undefined)?.action, "published_passive");

                const pBob = await ctx.request(methods.agent.session.prompt, {
                    sessionId,
                    prompt: [{ type: "text", text: "Bob passive chatter" }],
                    _meta: {
                        plurnk: {
                            messageId: "msg-bob-1",
                            actor: { id: "tg:102", handle: "bob", name: "Bob" },
                            reply: false,
                            wake: false,
                        },
                    },
                });
                assert.equal((pBob._meta?.plurnk as { action?: string } | undefined)?.action, "published_passive");

                await waitFor(
                    () => updates.filter((u) => SessionUpdate.isUserMessageChunk(u)),
                    (chunks: SessionUpdateType[]) => chunks.length === 2,
                    { timeoutMs: 5_000 },
                );
                assert.equal(
                    updates.some((u) => SessionUpdate.isStateUpdate(u) && u.state === "running"),
                    false,
                    "passive prompts do not flip ACP session into running",
                );
                assert.equal(mock.received.length, 0, "passive prompts do not run inference");
                const statusIdle = await ctx.request(methods.agent.session.status, { sessionId });
                assert.equal(statusIdle.status, "open");
                if (statusIdle.status === "open") {
                    assert.equal(statusIdle.state?.state, "idle");
                }

                // 3. Active cast (reply: false, wake: true): wakes immediately with zero Open Messages and settles idle
                const castAck = await ctx.request(methods.agent.session.prompt, {
                    sessionId,
                    prompt: [{ type: "text", text: "System cast alert" }],
                    _meta: {
                        plurnk: {
                            messageId: "msg-cast-1",
                            actor: { id: "tg:103", handle: "alertbot" },
                            reply: false,
                            wake: true,
                        },
                    },
                });
                assert.equal((castAck._meta?.plurnk as { action?: string } | undefined)?.action, "enqueued_new_loop");
                await waitFor(
                    () => updates.filter((u) => SessionUpdate.isStateUpdate(u) && u.state === "idle"),
                    (idles: SessionUpdateType[]) => idles.length >= 1,
                    { timeoutMs: 10_000 },
                );
                assert.equal(mock.received.length, 1);

                // 4. Waking prompt sees Alice, Bob, and alertbot in context and resolves its single Open Message cleanly
                updates.length = 0;
                await ctx.request(methods.agent.session.prompt, {
                    sessionId,
                    prompt: [{ type: "text", text: "@bot summarize what happened" }],
                    _meta: {
                        plurnk: {
                            messageId: "msg-hazool-1",
                            actor: { id: "tg:1", handle: "hazool17" },
                        },
                    },
                });
                await waitFor(
                    () => updates.filter((u) => SessionUpdate.isAgentMessageChunk(u)),
                    (chunks: SessionUpdateType[]) => chunks.length >= 1,
                    { timeoutMs: 10_000 },
                );
                await waitFor(
                    () => updates.filter((u) => SessionUpdate.isStateUpdate(u) && u.state === "idle"),
                    (idles: SessionUpdateType[]) => idles.length >= 1,
                    { timeoutMs: 10_000 },
                );
                assert.equal(mock.received.length, 2);
                const summaryPacket = userText(mock.received[1]);
                assert.match(summaryPacket, /Alice passive chatter/u);
                assert.match(summaryPacket, /Bob passive chatter/u);
                assert.match(summaryPacket, /System cast alert/u);

                // 5. Structured entry.write (replace + append) and entry.find over virtual schemes (#1627)
                const writeCreated = await ctx.request<{
                    entryId: number | null;
                    target: string;
                    channel: string;
                    mimetype: string;
                    created: boolean;
                    changed: boolean;
                    bytes: number;
                }>("_plurnk/action", {
                    kind: "entry.write",
                    sessionId,
                    params: {
                        target: "session://room/transcript.jsonl",
                        content: JSON.stringify({ seq: 1, text: "hello room" }),
                        mode: "replace",
                    },
                });
                assert.equal(writeCreated.target, "session://room/transcript.jsonl");
                assert.equal(writeCreated.channel, "body");
                assert.equal(writeCreated.mimetype, "application/jsonl");
                assert.equal(writeCreated.created, true);
                assert.equal(writeCreated.changed, true);

                const writeNoop = await ctx.request<{ created: boolean; changed: boolean }>(
                    "_plurnk/action",
                    {
                        kind: "entry.write",
                        sessionId,
                        params: {
                            target: "session://room/transcript.jsonl",
                            content: JSON.stringify({ seq: 1, text: "hello room" }),
                            mode: "replace",
                        },
                    },
                );
                assert.equal(writeNoop.created, false);
                assert.equal(writeNoop.changed, false);

                const writeAppended = await ctx.request<{ created: boolean; changed: boolean; bytes: number }>(
                    "_plurnk/action",
                    {
                        kind: "entry.write",
                        sessionId,
                        params: {
                            target: "session://room/transcript.jsonl",
                            content: JSON.stringify({ seq: 2, text: "second message" }),
                            mode: "append",
                        },
                    },
                );
                assert.equal(writeAppended.created, false);
                assert.equal(writeAppended.changed, true);
                assert.ok(writeAppended.bytes > writeCreated.bytes);

                await ctx.request("_plurnk/action", {
                    kind: "entry.write",
                    sessionId,
                    params: {
                        target: "session://room/notes.md",
                        content: "# Room Notes\nKeep it concise.",
                    },
                });
                await ctx.request("_plurnk/action", {
                    kind: "entry.write",
                    sessionId,
                    params: {
                        target: "workspace:///commons.md",
                        content: "Shared workspace knowledge",
                    },
                });

                // Reject file:/// and read-only schemes on entry.write
                await assert.rejects(
                    () =>
                        ctx.request("_plurnk/action", {
                            kind: "entry.write",
                            sessionId,
                            params: { target: "file:///README.md", content: "nope" },
                        }),
                    /not a writable virtual entry URI/u,
                );
                await assert.rejects(
                    () =>
                        ctx.request("_plurnk/action", {
                            kind: "entry.write",
                            sessionId,
                            params: { target: "plurnk:///card.md", content: "nope" },
                        }),
                    /not writable via entry\.write/u,
                );

                // Discover via entry.find (glob, limit, pattern on glob, pattern on exact entry)
                const foundAll = await ctx.request<{
                    total: number;
                    truncated: boolean;
                    items: Array<{ uri: string; mimetype: string | null; lines?: number; matchCount?: number }>;
                }>("_plurnk/action", {
                    kind: "entry.find",
                    sessionId,
                    params: { path: "session://room/**" },
                });
                assert.equal(foundAll.total, 2);
                assert.equal(foundAll.truncated, false);
                assert.deepEqual(
                    foundAll.items.map((i) => i.uri).toSorted(),
                    ["session://room/notes.md", "session://room/transcript.jsonl"],
                );

                const foundLimited = await ctx.request<{ total: number; truncated: boolean; items: unknown[] }>(
                    "_plurnk/action",
                    {
                        kind: "entry.find",
                        sessionId,
                        params: { path: "session://room/**", limit: 1 },
                    },
                );
                assert.equal(foundLimited.total, 2);
                assert.equal(foundLimited.truncated, true);
                assert.equal(foundLimited.items.length, 1);

                const foundPattern = await ctx.request<{
                    total: number;
                    items: Array<{ uri: string; matchCount?: number }>;
                }>("_plurnk/action", {
                    kind: "entry.find",
                    sessionId,
                    params: { path: "session://room/**", pattern: "/second message/" },
                });
                assert.equal(foundPattern.total, 1);
                assert.equal(foundPattern.items[0]?.uri, "session://room/transcript.jsonl");
                assert.equal(foundPattern.items[0]?.matchCount, 1);

                const foundExactPattern = await ctx.request<{
                    total: number;
                    items: Array<{ uri: string; matchCount?: number }>;
                }>("_plurnk/action", {
                    kind: "entry.find",
                    sessionId,
                    params: { path: "session://room/transcript.jsonl", pattern: "/seq/" },
                });
                assert.equal(foundExactPattern.total, 1);
                assert.equal(foundExactPattern.items[0]?.uri, "session://room/transcript.jsonl");
                assert.equal(foundExactPattern.items[0]?.matchCount, 2);

                await assert.rejects(
                    () =>
                        ctx.request("_plurnk/action", {
                            kind: "entry.find",
                            sessionId,
                            params: { path: "file:///**" },
                        }),
                    /not a virtual entry URI/u,
                );
            });
        } finally {
            await daemon.stop();
            await http.close();
            await db.close();
        }
    },
);
