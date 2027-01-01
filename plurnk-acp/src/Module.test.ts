import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { WebSocket } from "ws";
import {
    methods,
    type ContentBlock,
    type SessionUpdate,
} from "@agentclientprotocol/sdk/experimental/v2/unstable";
import { createHttpStream } from "@agentclientprotocol/sdk/experimental/http-client";
import { createWebSocketStream, type WebSocketConstructor } from "@agentclientprotocol/sdk/experimental/ws-client";
import { Validator, isRecord } from "@plurnk/plurnk-contracts";
import Module from "./Module.ts";
import type { AcpPlusState, ActionOutcome } from "./client.ts";
import {
    WsConstructor,
    createAcpClient,
    createHarness,
    makeLogEntry,
    waitFor,
} from "../test/harness.ts";

describe("{§acp-daemon-client} plurnk-acp Module", { concurrency: true }, () => {
    test("{§acp-daemon-client} {§acp-http-authorization} {§acp-session-owner}: module lifecycle, configuration validation, and runtime-neutral client types", async () => {
        const sampleOutcome: ActionOutcome<string> = { ok: true, result: "ok" };
        assert.equal(sampleOutcome.ok, true);
        const sampleState: Partial<AcpPlusState> = {
            budget: { curationWeight: 10, curationBudget: 100, contextTokens: 20, contextCapacity: 200 },
        };
        assert.equal(sampleState.budget?.curationWeight, 10);

        assert.throws(
            () => Module.create({ env: { PLURNK_ACP_HEARTBEAT_MS: "invalid" } }),
            /PLURNK_ACP_HEARTBEAT_MS must be a safe integer/,
        );

        const h = await createHarness();
        try {
            h.acpModule.stop();
            const res = await fetch(h.baseUrl, {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 2 } }),
            });
            assert.equal(res.status, 503);
            const body = (await res.json()) as Record<string, unknown>;
            assert.match(String(body.code ?? body.type), /service-stopping/);
        } finally {
            await h.close();
        }
    });

    test("{§acp-daemon-client} {§acp-action-binding} {§acp-plurnk-metadata} {§acp-session-owner}: session/new, session/resume, session/fork, session/list, session/delete, session/close, and qualified addresses", async () => {
        const h = await createHarness();
        try {
            const stream = createWebSocketStream(h.wsUrl, { WebSocket: WsConstructor });
            const app = createAcpClient();
            await app.connectWith(stream, async (ctx) => {
                const created = await ctx.request(methods.agent.session.new, {
                    cwd: "/workspace/alpha",
                    additionalDirectories: ["/workspace/beta"],
                    _meta: { plurnk: { name: "alice" } },
                });
                assert.equal(created.sessionId, "1#alice");
                assert.ok(Array.isArray(created.configOptions));
                assert.ok(created.configOptions?.some((opt) => opt.configId === "model"));
                assert.ok(created.configOptions?.some((opt) => opt.configId === "thought_level"));
                assert.ok(Array.isArray(created.availableCommands));
                const mcpCmd = created.availableCommands?.find((cmd) => cmd.name === "mcp");
                assert.ok(
                    mcpCmd &&
                        "input" in mcpCmd &&
                        mcpCmd.input !== null &&
                        typeof mcpCmd.input === "object" &&
                        "type" in mcpCmd.input &&
                        mcpCmd.input.type === "text",
                );
                const updateCmd = created.availableCommands?.find((cmd) => cmd.name === "update");
                assert.ok(updateCmd && (!("input" in updateCmd) || updateCmd.input === undefined));

                await assert.rejects(
                    () =>
                        ctx.request(methods.agent.session.resume, {
                            sessionId: "01#alice",
                            cwd: "/workspace/alpha",
                        }),
                    (err: unknown) => isRecord(err) && isRecord(err.data) && String(err.data.type).endsWith("/session-address-invalid"),
                );

                await assert.rejects(
                    () =>
                        ctx.request(methods.agent.session.resume, {
                            sessionId: "1#nonexistent",
                            cwd: "/workspace/alpha",
                        }),
                    (err: unknown) => isRecord(err) && isRecord(err.data) && String(err.data.type).endsWith("/session-not-found"),
                );

                const forked = await ctx.request(methods.agent.session.fork, {
                    sessionId: "1#alice",
                    cwd: "/workspace/alpha",
                });
                assert.match(forked.sessionId, /^1#/);

                let claimedCount = 0;
                const origClaim = h.port.claimSessionOwner;
                h.port.claimSessionOwner = async (args) => {
                    claimedCount += 1;
                    return origClaim(args);
                };
                const passiveResumed = await ctx.request(methods.agent.session.resume, {
                    sessionId: "1#alice",
                    cwd: "/workspace/alpha",
                    _meta: { plurnk: { control: false } },
                });
                assert.equal(claimedCount, 0, "passive resume (control: false) does not claim session ownership");
                const resumedDescendants = (
                    passiveResumed._meta as { plurnk?: { status?: { descendants?: Array<{ name?: string }> } } } | undefined
                )?.plurnk?.status?.descendants;
                assert.ok(Array.isArray(resumedDescendants) && resumedDescendants.length === 1);
                assert.equal(`1#${resumedDescendants[0]?.name ?? ""}`, forked.sessionId);

                const acquiredLeases: Array<{ owner: string; interactive: boolean; tools: readonly string[] }> = [];
                const origAcquire = h.port.acquireSessionControl!;
                h.port.acquireSessionControl = async (args) => {
                    acquiredLeases.push({ owner: args.owner, interactive: args.interactive, tools: args.tools });
                    return origAcquire(args);
                };
                await ctx.request(methods.agent.session.resume, {
                    sessionId: "1#alice",
                    cwd: "/workspace/alpha",
                    _meta: { plurnk: { interactive: false, tools: [] } },
                });
                assert.deepEqual(acquiredLeases.at(-1), {
                    owner: "acp://operator",
                    interactive: false,
                    tools: [],
                });

                await ctx.request(methods.agent.session.resume, {
                    sessionId: "1#alice",
                    cwd: "/workspace/alpha",
                    _meta: { plurnk: { interactive: false, tools: ["request_approval"] } },
                });
                assert.deepEqual(acquiredLeases.at(-1), {
                    owner: "acp://operator",
                    interactive: false,
                    tools: ["request_approval"],
                });

                await ctx.request(methods.agent.session.resume, {
                    sessionId: "1#alice",
                    cwd: "/workspace/alpha",
                    _meta: { plurnk: { interactive: true } },
                });
                assert.deepEqual(acquiredLeases.at(-1), {
                    owner: "acp://operator",
                    interactive: true,
                    tools: ["request_approval", "question", "mcp_input_required"],
                });

                const listedBefore = await ctx.request(methods.agent.session.list, {
                    cwd: "/workspace/alpha",
                });
                assert.ok(listedBefore.sessions.some((s) => s.sessionId === forked.sessionId));
                const aliceEntry = listedBefore.sessions.find((s) => s.sessionId === "1#alice");
                assert.deepEqual(aliceEntry?.additionalDirectories, ["/workspace/beta"]);

                await ctx.request(methods.agent.session.delete, {
                    sessionId: forked.sessionId,
                });
                const listedAfter = await ctx.request(methods.agent.session.list, {
                    cwd: "/workspace/alpha",
                });
                assert.ok(!listedAfter.sessions.some((s) => s.sessionId === forked.sessionId));

                await ctx.request(methods.agent.session.close, {
                    sessionId: "1#alice",
                });
                const listedFinal = await ctx.request(methods.agent.session.list, {
                    cwd: "/workspace/alpha",
                });
                assert.ok(listedFinal.sessions.some((s) => s.sessionId === "1#alice"));
            });
        } finally {
            await h.close();
        }
    });

    test("{§acp-http-authorization} {§acp-plurnk-metadata} {§acp-status-descendants} {§acp-session-owner}: session/prompt, idempotency, usage_update, and state_update", async () => {
        const h = await createHarness();
        try {
            const stream = createWebSocketStream(h.wsUrl, { WebSocket: WsConstructor });
            const app = createAcpClient();
            await app.connectWith(stream, async (ctx) => {
                await ctx.buildSession("/workspace/alpha").withSession(async (session) => {
                    await assert.rejects(
                        () =>
                            ctx.request(methods.agent.session.prompt, {
                                sessionId: session.sessionId,
                                prompt: [{ type: "text", text: "   " }],
                            }),
                        (err: unknown) => isRecord(err) && err.message === "Prompt must contain non-empty text." && isRecord(err.data) && String(err.data.type).endsWith("/user-message-text-required"),
                    );

                    const promptRes = await ctx.request(methods.agent.session.prompt, {
                        sessionId: session.sessionId,
                        prompt: [{ type: "text", text: "Hello ACP v2" }],
                        _meta: { plurnk: { messageId: "msg-100" } },
                    });
                    assert.equal(promptRes.messageId, "msg-100");

                    const replyText = await session.readTextUntilIdle();
                    assert.match(replyText, /Echo: Hello ACP v2/);

                    await assert.rejects(
                        () =>
                            ctx.request(methods.agent.session.prompt, {
                                sessionId: session.sessionId,
                                prompt: [{ type: "text", text: "Different text" }],
                                _meta: { plurnk: { messageId: "msg-100" } },
                            }),
                        (err: unknown) => isRecord(err) && isRecord(err.data) && String(err.data.type).endsWith("/message-address-reused"),
                    );

                    let capturedRunLoop: Parameters<typeof h.port.runLoop>[0] | undefined;
                    const origRunLoop = h.port.runLoop.bind(h.port);
                    h.port.runLoop = async (args) => {
                        capturedRunLoop = args;
                        return await origRunLoop(args);
                    };
                    try {
                        await ctx.request(methods.agent.session.prompt, {
                            sessionId: session.sessionId,
                            prompt: [
                                { type: "text", text: "Inspect these" },
                                { type: "resource_link", uri: "file:///workspace/alpha/README.md", name: "README.md" },
                                {
                                    type: "resource",
                                    resource: { uri: "mem:///note.txt", mimeType: "text/plain", text: "embedded body" },
                                },
                                {
                                    type: "image",
                                    mimeType: "image/png",
                                    data: Buffer.from("png-bytes").toString("base64"),
                                    uri: "file:///workspace/alpha/diagram.png",
                                },
                                {
                                    type: "audio",
                                    mimeType: "audio/wav",
                                    data: Buffer.from("wav-bytes").toString("base64"),
                                },
                                {
                                    type: "audio",
                                    mimeType: "audio/ogg; codecs=opus",
                                    data: Buffer.from("ogg-bytes").toString("base64"),
                                    _meta: {
                                        plurnk: {
                                            name: "voice-note",
                                            uri: "telegram:///media/99/voice",
                                        },
                                    },
                                },
                                {
                                    type: "image",
                                    mimeType: "image/jpeg",
                                    data: Buffer.from("jpeg-bytes").toString("base64"),
                                },
                            ],
                        });
                        await session.readTextUntilIdle();
                        assert.deepEqual(capturedRunLoop?.openPaths, ["/workspace/alpha/README.md"]);
                        assert.equal(capturedRunLoop?.attachments?.length, 5);
                        assert.equal(capturedRunLoop?.attachments?.[0]?.name, "note.txt");
                        assert.equal(capturedRunLoop?.attachments?.[0]?.target, "mem:///note.txt");
                        assert.equal(capturedRunLoop?.attachments?.[1]?.name, "diagram.png");
                        assert.equal(capturedRunLoop?.attachments?.[1]?.target, "file:///workspace/alpha/diagram.png");
                        assert.equal(capturedRunLoop?.attachments?.[1]?.mediaType, "image/png");
                        assert.equal(capturedRunLoop?.attachments?.[2]?.name, "audio.wav");
                        assert.equal(capturedRunLoop?.attachments?.[2]?.mediaType, "audio/wav");
                        assert.equal(capturedRunLoop?.attachments?.[3]?.name, "voice-note.ogg");
                        assert.equal(capturedRunLoop?.attachments?.[3]?.target, "telegram:///media/99/voice");
                        assert.equal(capturedRunLoop?.attachments?.[3]?.mediaType, "audio/ogg; codecs=opus");
                        assert.equal(capturedRunLoop?.attachments?.[4]?.name, "image.jpg");
                        assert.equal(capturedRunLoop?.attachments?.[4]?.mediaType, "image/jpeg");

                        const origListActions = h.port.listModuleActions.bind(h.port);
                        const origInvokeAction = h.port.invokeModuleAction.bind(h.port);
                        h.port.listModuleActions = () => [
                            ...origListActions(),
                            {
                                name: "workspace.skills.list",
                                scope: "workspace",
                                inputSchema: { type: "object" },
                                outputSchema: { type: "object" },
                            },
                        ];
                        h.port.invokeModuleAction = async (name, params, context) => {
                            if (name === "workspace.skills.list") {
                                return {
                                    definitions: [
                                        {
                                            alias: "triage",
                                            state: "active",
                                            detail: { description: "Triage repository issues" },
                                        },
                                    ],
                                };
                            }
                            if (name === "workspace.mcp.list") {
                                return {
                                    definitions: [
                                        {
                                            alias: "git-srv",
                                            state: "active",
                                            detail: {
                                                promptDefinitions: [
                                                    {
                                                        name: "review",
                                                        description: "Review git diff",
                                                        arguments: [{ name: "branch" }],
                                                    },
                                                ],
                                            },
                                        },
                                    ],
                                };
                            }
                            return await origInvokeAction(name, params, context);
                        };
                        try {
                            await ctx.request(methods.agent.session.prompt, {
                                sessionId: session.sessionId,
                                prompt: [
                                    { type: "text", text: "Use " },
                                    { type: "skill", name: "triage" },
                                    { type: "text", text: " to check bug #42" },
                                    {
                                        type: "command",
                                        name: "git-srv:review",
                                        input: "branch=main",
                                    } as unknown as ContentBlock,
                                ],
                            });
                            await session.readTextUntilIdle();
                            assert.deepEqual(capturedRunLoop?.openPaths, [
                                "skill://triage/SKILL.md",
                                "git-srv:///prompts/review?branch=main",
                            ]);
                            assert.equal(capturedRunLoop?.prompt, "Use $triage to check bug #42");

                            await ctx.request(methods.agent.session.prompt, {
                                sessionId: session.sessionId,
                                prompt: [{ type: "skill", name: "triage" }],
                            });
                            await session.readTextUntilIdle();
                            assert.deepEqual(capturedRunLoop?.openPaths, ["skill://triage/SKILL.md"]);
                            assert.equal(capturedRunLoop?.prompt, "<skill://triage/SKILL.md>");

                            await assert.rejects(
                                () =>
                                    ctx.request(methods.agent.session.prompt, {
                                        sessionId: session.sessionId,
                                        prompt: [{ type: "skill", name: "unknown-skill" }],
                                    }),
                                (err: { code?: number }) => err.code === -32602,
                            );
                        } finally {
                            h.port.listModuleActions = origListActions;
                            h.port.invokeModuleAction = origInvokeAction;
                        }
                    } finally {
                        h.port.runLoop = origRunLoop;
                    }
                });
            });
        } finally {
            await h.close();
        }
    });

    test("{§acp-history-window}: session/resume replay window and HTTP history pagination", async () => {
        const h = await createHarness({
            env: {
                PLURNK_ACP_HISTORY_LOOPS: "1",
                PLURNK_ACP_HISTORY_PAGE_CHARS: "500",
            },
        });
        try {
            h.port.logs.push(
                makeLogEntry({
                    id: 1,
                    sessionId: 1,
                    loopId: 1,
                    loopSeq: 1,
                    turnId: 1,
                    turnSeq: 1,
                    sequence: 1,
                    origin: "_plurnk",
                    op: "send",
                    source: "acp://operator/sessions/1%23session1/messages/m1",
                    attrs: { kind: "message", body: "Loop 1 question" },
                    rx: { status: 200, content: "Loop 1 question", mimetype: "text/markdown" },
                    mimetypeRx: "text/markdown",
                }),
                makeLogEntry({
                    id: 2,
                    sessionId: 1,
                    loopId: 1,
                    loopSeq: 1,
                    turnId: 1,
                    turnSeq: 1,
                    sequence: 2,
                    origin: "model",
                    op: "done",
                    attrs: { kind: "message", to: "acp://operator", body: "Loop 1 answer" },
                    rx: { status: 200, completion: 200, content: "Loop 1 answer", mimetype: "text/markdown" },
                    mimetypeRx: "text/markdown",
                }),
                makeLogEntry({
                    id: 3,
                    sessionId: 1,
                    loopId: 2,
                    loopSeq: 2,
                    turnId: 2,
                    turnSeq: 1,
                    sequence: 1,
                    origin: "_plurnk",
                    op: "send",
                    source: "acp://operator/sessions/1%23session1/messages/m2",
                    attrs: { kind: "message", body: "Loop 2 question" },
                    rx: { status: 200, content: "Loop 2 question", mimetype: "text/markdown" },
                    mimetypeRx: "text/markdown",
                }),
                makeLogEntry({
                    id: 4,
                    sessionId: 1,
                    loopId: 2,
                    loopSeq: 2,
                    turnId: 2,
                    turnSeq: 1,
                    sequence: 2,
                    origin: "model",
                    op: "fail",
                    attrs: { kind: "message", to: "acp://operator", body: "X".repeat(600) },
                    rx: { status: 200, completion: 499, content: "X".repeat(600), mimetype: "text/markdown" },
                    mimetypeRx: "text/markdown",
                }),
            );

            const replayed: SessionUpdate[] = [];
            const stream = createWebSocketStream(h.wsUrl, { WebSocket: WsConstructor });
            const app = createAcpClient().onNotification(methods.client.session.update, ({ params }) => {
                replayed.push(params.update);
            });
            await app.connectWith(stream, async (ctx) => {
                // Omitted or null replayFrom does not replay historical turns and emits no replay_complete
                await ctx.request(methods.agent.session.resume, {
                    sessionId: "1#session1",
                    cwd: "/workspace/alpha",
                });
                await waitFor(() => replayed.some((u) => u.sessionUpdate === "state_update"));
                assert.equal(
                    replayed.some((u) => u.sessionUpdate === "user_message_chunk" || u.sessionUpdate === "agent_message_chunk"),
                    false,
                    "omitted replayFrom skips replaying history",
                );
                assert.equal(
                    replayed.some((u) => u.sessionUpdate === "replay_complete"),
                    false,
                    "omitted replayFrom omits replay_complete",
                );

                replayed.length = 0;
                const emptyCreated = await ctx.request(methods.agent.session.new, {
                    cwd: "/workspace/alpha",
                    _meta: { plurnk: { sessionName: "empty-replay" } },
                });
                await ctx.request(methods.agent.session.close, { sessionId: emptyCreated.sessionId });
                replayed.length = 0;
                await ctx.request(methods.agent.session.resume, {
                    sessionId: emptyCreated.sessionId,
                    cwd: "/workspace/alpha",
                    replayFrom: { type: "start" },
                });
                await waitFor(() => replayed.some((u) => u.sessionUpdate === "state_update"));
                const emptyReplayIdx = replayed.findIndex((u) => u.sessionUpdate === "replay_complete");
                const emptyStateIdx = replayed.findIndex((u) => u.sessionUpdate === "state_update");
                assert.ok(emptyReplayIdx >= 0, "empty-history replayFrom: start still emits replay_complete");
                assert.ok(emptyReplayIdx < emptyStateIdx, "replay_complete precedes live state_update");

                // Unsupported replayFrom cursor fails with -32602 Invalid params
                await assert.rejects(
                    () =>
                        ctx.request(methods.agent.session.resume, {
                            sessionId: "1#session1",
                            cwd: "/workspace/alpha",
                            replayFrom: { type: "_unknown_cursor" },
                        }),
                    /Unsupported or malformed replayFrom cursor/,
                );

                // Standard ACPv2 replayFrom: { type: "start" } replays all retained conversation history, holds concurrent live updates until replay_complete, then flushes held updates
                replayed.length = 0;
                const origReadLog = h.port.readLog.bind(h.port);
                let injectedDuringReplay = false;
                h.port.readLog = async (args) => {
                    const rows = await origReadLog(args);
                    if (!injectedDuringReplay && args.sessionId === 1) {
                        injectedDuringReplay = true;
                        h.port.emitEvent(1, "reasoning/event", {
                            sessionId: 1,
                            loopId: 1,
                            turnId: 99,
                            loopSeq: 99,
                            turnSeq: 1,
                            modelCallId: 99,
                            requestSequence: 1,
                            phase: "content",
                            delta: "concurrent live thought during replay",
                        });
                    }
                    return rows;
                };
                let fullResumed;
                try {
                    fullResumed = await ctx.request(methods.agent.session.resume, {
                        sessionId: "1#session1",
                        cwd: "/workspace/alpha",
                        replayFrom: { type: "start" },
                    });
                } finally {
                    h.port.readLog = origReadLog;
                }
                const fullHistoryMeta = (
                    fullResumed._meta as { plurnk?: { history?: { older?: string } } } | undefined
                )?.plurnk?.history;
                assert.equal(fullHistoryMeta?.older, undefined, "unwindowed start replay replays all loops");
                await waitFor(
                    () =>
                        replayed.filter((u) => u.sessionUpdate === "user_message_chunk").length === 2 &&
                        replayed.filter((u) => u.sessionUpdate === "agent_message_chunk").length === 2 &&
                        replayed.some((u) => u.sessionUpdate === "replay_complete") &&
                        replayed.some((u) => u.sessionUpdate === "agent_thought_chunk"),
                );
                const replayCompleteIdx = replayed.findIndex((u) => u.sessionUpdate === "replay_complete");
                const lastReplayedMsgIdx = replayed.findLastIndex(
                    (u) => u.sessionUpdate === "user_message_chunk" || u.sessionUpdate === "agent_message_chunk",
                );
                const heldThoughtIdx = replayed.findIndex((u) => u.sessionUpdate === "agent_thought_chunk");
                const stateAfterReplayIdx = replayed.findIndex((u) => u.sessionUpdate === "state_update");
                assert.ok(lastReplayedMsgIdx < replayCompleteIdx, "all replayed turns precede replay_complete");
                assert.ok(replayCompleteIdx < heldThoughtIdx, "held live update flushes after replay_complete");
                assert.ok(replayCompleteIdx < stateAfterReplayIdx, "current state_update follows replay_complete");

                // Opt-in _meta.plurnk.window: true replays the windowed tail and exposes older pagination link
                replayed.length = 0;
                const resumed = await ctx.request(methods.agent.session.resume, {
                    sessionId: "1#session1",
                    cwd: "/workspace/alpha",
                    replayFrom: { type: "start" },
                    _meta: { plurnk: { window: true } },
                });
                const historyMeta = (
                    resumed._meta as { plurnk?: { history?: { older?: string } } } | undefined
                )?.plurnk?.history;
                assert.ok(historyMeta?.older, "older history link is present when window: true is requested");
                await waitFor(
                    () =>
                        replayed.some((u) => u.sessionUpdate === "user_message_chunk") &&
                        replayed.some((u) => u.sessionUpdate === "agent_message_chunk"),
                );
                assert.ok(replayed.some((u) => u.sessionUpdate === "user_message_chunk"));
                assert.ok(replayed.some((u) => u.sessionUpdate === "agent_message_chunk"));

                const pageRes = await fetch(historyMeta.older);
                assert.equal(pageRes.status, 200);
                const page = (await pageRes.json()) as {
                    updates?: unknown[];
                    history?: { older?: string; newer?: string };
                };
                assert.ok(Array.isArray(page.updates));
                assert.ok(page.history?.newer, "older page exposes newer pagination link");
                const newerRes = await fetch(page.history.newer);
                assert.equal(newerRes.status, 200);
                const newerPage = (await newerRes.json()) as { updates?: unknown[] };
                assert.ok(Array.isArray(newerPage.updates) && newerPage.updates.length > 0);

                const loopRes = await fetch(`${h.baseUrl}/1/1/messages?session=${encodeURIComponent("1#session1")}&loop=1`);
                assert.equal(loopRes.status, 200);
                const loopPage = (await loopRes.json()) as Record<string, unknown>;
                assert.ok(Array.isArray(loopPage.updates));
            });
        } finally {
            await h.close();
        }
    });

    test("{§acp-body-reference} {§acp-plurnk-metadata} {§acp-http-authorization}: symmetric unfiltered ACP stream for all OIDC subjects, loopback single-WS actor multiplexing, and openMessages tracking (#1548)", async () => {
        const h = await createHarness({
            authMode: "oauth",
            env: { PLURNK_ACP_HISTORY_PAGE_CHARS: "50" },
        });
        try {
            const operatorUpdates: SessionUpdate[] = [];
            const scoutUpdates: SessionUpdate[] = [];
            const hazoolUpdates: SessionUpdate[] = [];

            const operatorClient = createAcpClient().onNotification(methods.client.session.update, ({ params }) => {
                operatorUpdates.push(params.update);
            });
            const scoutClient = createAcpClient().onNotification(methods.client.session.update, ({ params }) => {
                scoutUpdates.push(params.update);
            });
            const hazoolClient = createAcpClient().onNotification(methods.client.session.update, ({ params }) => {
                hazoolUpdates.push(params.update);
            });

            const operatorStream = createWebSocketStream(h.wsUrl, {
                WebSocket: WsConstructor,
                headers: { authorization: "Bearer valid-token" },
            });
            const scoutStream = createWebSocketStream(h.wsUrl, {
                WebSocket: WsConstructor,
                headers: { authorization: "Bearer scoutproxy-token" },
            });
            const hazoolStream = createWebSocketStream(h.wsUrl, {
                WebSocket: WsConstructor,
                headers: { authorization: "Bearer hazool17-token" },
            });

            await operatorClient.connectWith(operatorStream, async (opConn) => {
                await scoutClient.connectWith(scoutStream, async (scoutConn) => {
                    await hazoolClient.connectWith(hazoolStream, async (hazoolConn) => {
                        await opConn.request(methods.agent.session.resume, {
                            sessionId: "1#session1",
                            cwd: "/workspace/alpha",
                        });
                        await scoutConn.request(methods.agent.session.resume, {
                            sessionId: "1#session1",
                            cwd: "/workspace/alpha",
                        });
                        await hazoolConn.request(methods.agent.session.resume, {
                            sessionId: "1#session1",
                            cwd: "/workspace/alpha",
                        });
                        await waitFor(
                            () =>
                                operatorUpdates.some((u) => u.sessionUpdate === "state_update") &&
                                scoutUpdates.some((u) => u.sessionUpdate === "state_update") &&
                                hazoolUpdates.some((u) => u.sessionUpdate === "state_update"),
                        );
                        const initialScoutIdle = scoutUpdates.find(
                            (u): u is Extract<SessionUpdate, { sessionUpdate: "state_update" }> =>
                                u.sessionUpdate === "state_update",
                        );
                        assert.equal(initialScoutIdle?.state, "idle");
                        assert.equal(
                            (initialScoutIdle as { stopReason?: unknown } | undefined)?.stopReason,
                            undefined,
                            "baseline idle state_update on session/resume must omit stopReason",
                        );

                        operatorUpdates.length = 0;
                        scoutUpdates.length = 0;
                        hazoolUpdates.length = 0;

                        h.port.runLoop = async ({ messageAddress }) => {
                            const isScout = typeof messageAddress === "string" && messageAddress.includes("scoutproxy");
                            const path = isScout ? "message://session1/scoutproxy_00" : "message://session1/hazool17_01";
                            const entry = {
                                path,
                                source: messageAddress ?? null,
                                loopId: 1,
                                lifecycle: "running" as const,
                                body: "prompt",
                            };
                            h.port.inbox.push(entry);
                            h.port.openMessages.push(entry);
                            return { status: 200, action: "enqueued_new_loop" as const, sessionId: 1, loopId: 1, resource: path };
                        };

                        // 1. Prompts broadcast running state_update with _meta.plurnk.actor and openMessages telemetry symmetrically to every connected peer
                        const scoutPromptRes = await scoutConn.request(methods.agent.session.prompt, {
                            sessionId: "1#session1",
                            prompt: [{ type: "text", text: "Hello from scoutproxy with a long text above fifty chars!" }],
                            _meta: { plurnk: { messageId: "msg-scout-1" } },
                        });
                        assert.equal(scoutPromptRes.messageId, "msg-scout-1");
                        assert.equal(
                            (scoutPromptRes._meta as { plurnk?: { actor?: string } } | undefined)?.plurnk?.actor,
                            "scoutproxy",
                        );
                        await waitFor(
                            () =>
                                scoutUpdates.some((u) => u.sessionUpdate === "state_update" && u.state === "running") &&
                                hazoolUpdates.some((u) => u.sessionUpdate === "state_update" && u.state === "running"),
                        );
                        const scoutRunning = scoutUpdates.find(
                            (u) => u.sessionUpdate === "state_update" && u.state === "running",
                        );
                        assert.equal(
                            (scoutRunning?._meta as { plurnk?: { actor?: string } } | undefined)?.plurnk?.actor,
                            "scoutproxy",
                        );

                        const hazoolPromptRes = await hazoolConn.request(methods.agent.session.prompt, {
                            sessionId: "1#session1",
                            prompt: [{ type: "text", text: "Hello from hazool17!" }],
                            _meta: { plurnk: { messageId: "msg-hazool-1" } },
                        });
                        assert.equal(hazoolPromptRes.messageId, "msg-hazool-1");
                        assert.equal(
                            (hazoolPromptRes._meta as { plurnk?: { actor?: string } } | undefined)?.plurnk?.actor,
                            "hazool17",
                        );

                        // Pre-publication: zero user_message_chunk emitted yet
                        assert.equal(
                            scoutUpdates.filter((u) => u.sessionUpdate === "user_message_chunk").length,
                            0,
                        );

                        // 2. Publish both user messages, reasoning, and internal rows; every peer receives the unfiltered ACP stream with _meta.plurnk.actor
                        h.port.emitEvent(1, "log/entry", {
                            entry: makeLogEntry({
                                id: 101,
                                sessionId: 1,
                                origin: "_plurnk",
                                op: "send",
                                source: "acp://scoutproxy/sessions/1%23session1/messages/msg-scout-1",
                                tx: "Hello from scoutproxy with a long text above fifty chars!",
                                attrs: { kind: "message" },
                            }),
                        });
                        h.port.emitEvent(1, "log/entry", {
                            entry: makeLogEntry({
                                id: 102,
                                sessionId: 1,
                                sequence: 2,
                                origin: "_plurnk",
                                op: "send",
                                source: "acp://hazool17/sessions/1%23session1/messages/msg-hazool-1",
                                tx: "Hello from hazool17!",
                                attrs: { kind: "message" },
                            }),
                        });
                        h.port.emitEvent(1, "reasoning/event", {
                            sessionId: 1,
                            loopId: 1,
                            turnId: 1,
                            loopSeq: 1,
                            turnSeq: 1,
                            modelCallId: 1,
                            requestSequence: 1,
                            phase: "content",
                            delta: "Internal model reasoning",
                        });
                        // Internal _plurnk ops:// emission read and entry_materialized edit are suppressed from all peers
                        h.port.emitEvent(1, "log/entry", {
                            entry: makeLogEntry({
                                id: 1021,
                                sessionId: 1,
                                sequence: 21,
                                origin: "_plurnk",
                                op: "read",
                                pathname: "ops://session1/1/1/1",
                                attrs: { kind: "emission" },
                            }),
                        });
                        h.port.emitEvent(1, "log/entry", {
                            entry: makeLogEntry({
                                id: 1022,
                                sessionId: 1,
                                sequence: 22,
                                origin: "_plurnk",
                                op: "edit",
                                pathname: "/workspace/file.ts",
                                attrs: { kind: "entry_materialized" },
                            }),
                        });

                        // 3. Model resolves scoutproxy's message first with done (while hazool17's message remains in openMessages)
                        h.port.inbox.length = 0;
                        h.port.openMessages.length = 0;
                        h.port.openMessages.push({
                            path: "message://session1/hazool17_01",
                            source: "acp://hazool17/sessions/1%23session1/messages/msg-hazool-1",
                            loopId: 1,
                            lifecycle: "running",
                            body: "Hello from hazool17!",
                        });
                        const longScoutReply =
                            "Dedicated reply to scoutproxy that is also well over the fifty-character page limit!";
                        h.port.emitEvent(1, "log/entry", {
                            entry: {
                                ...makeLogEntry({
                                    id: 103,
                                    sessionId: 1,
                                    sequence: 3,
                                    origin: "model",
                                    op: "done",
                                    pathname: "message://session1/scoutproxy_00",
                                    tx: JSON.stringify({ op: "done", target: "message://session1/scoutproxy_00", body: longScoutReply }),
                                    rx: {
                                        status: 200,
                                        content: longScoutReply,
                                        mimetype: "text/markdown",
                                        receipt: {
                                            delivered: true,
                                            repliedTo: ["message://session1/scoutproxy_00"],
                                            completion: 200,
                                        },
                                    },
                                }),
                                repliedToSources: ["acp://scoutproxy/sessions/1%23session1/messages/msg-scout-1"],
                            },
                        });

                        // Both operator and non-operator OIDC peers receive identical unfiltered updates:
                        // both user_message_chunks (tagged with actor), agent_thought_chunk, agent_message_chunk (tagged with actor/actors),
                        // and _plurnk_telemetry with status.openMessages listing only hazool17's remaining open message
                        for (const peerUpdates of [operatorUpdates, scoutUpdates, hazoolUpdates]) {
                            await waitFor(
                                () =>
                                    peerUpdates.filter((u) => u.sessionUpdate === "user_message_chunk").length === 2 &&
                                    peerUpdates.filter(
                                        (u) =>
                                            u.sessionUpdate === "agent_thought_chunk" &&
                                            u.messageId === "model-call-1/request-1/reasoning",
                                    ).length === 1 &&
                                    peerUpdates.filter((u) => u.sessionUpdate === "agent_message_chunk").length === 1 &&
                                    peerUpdates.some((u) => {
                                        if (u.sessionUpdate !== "_plurnk_telemetry") return false;
                                        const st = (
                                            u._meta as {
                                                plurnk?: { status?: { openMessages?: Array<{ actor?: string }> } };
                                            } | undefined
                                        )?.plurnk?.status;
                                        return (
                                            Array.isArray(st?.openMessages) &&
                                            st.openMessages.length === 1 &&
                                            st.openMessages[0]?.actor === "hazool17"
                                        );
                                    }),
                            );
                            assert.equal(
                                peerUpdates.some((u) => u.sessionUpdate === "tool_call_update"),
                                false,
                                "internal _plurnk emission reads and entry_materialized edits must not emit tool_call_update",
                            );
                        }

                        const scoutAgentChunk = scoutUpdates.find(
                            (u): u is Extract<SessionUpdate, { sessionUpdate: "agent_message_chunk" }> =>
                                u.sessionUpdate === "agent_message_chunk",
                        );
                        assert.equal(scoutAgentChunk?.content.type, "text");
                        if (scoutAgentChunk?.content.type === "text") {
                            assert.equal(scoutAgentChunk.content.text, longScoutReply);
                        }
                        const scoutReplyMeta = (
                            scoutAgentChunk?._meta as { plurnk?: Record<string, unknown> } | undefined
                        )?.plurnk;
                        assert.equal(scoutReplyMeta?.actor, "scoutproxy");
                        assert.deepEqual(scoutReplyMeta?.actors, ["scoutproxy"]);
                        assert.deepEqual(scoutReplyMeta?.actorProfile, { id: "scoutproxy", handle: "scoutproxy" });
                        assert.deepEqual(scoutReplyMeta?.actorProfiles, [{ id: "scoutproxy", handle: "scoutproxy" }]);
                        assert.equal(scoutReplyMeta?.inReplyTo, "msg-scout-1");
                        assert.deepEqual(scoutReplyMeta?.repliedToMessageIds, ["msg-scout-1"]);
                        assert.ok(
                            typeof (scoutReplyMeta?.body as { url?: unknown } | undefined)?.url === "string",
                        );

                        // 3b. Model wait with aside projects tool_call_update (never agent_message_chunk) while retaining open-message attribution (#1630)
                        const prevAgentChunks = hazoolUpdates.filter(
                            (u) => u.sessionUpdate === "agent_message_chunk",
                        ).length;
                        h.port.emitEvent(1, "log/entry", {
                            entry: {
                                ...makeLogEntry({
                                    id: 1035,
                                    sessionId: 1,
                                    sequence: 35,
                                    origin: "model",
                                    op: "wait",
                                    tx: JSON.stringify({
                                        op: "wait",
                                        aside: "Checking hazool17's question in the background...",
                                        body: null,
                                    }),
                                    rx: { status: 202 },
                                }),
                                repliedToSources: ["acp://hazool17/sessions/1%23session1/messages/msg-hazool-1"],
                            },
                        });
                        await waitFor(() =>
                            hazoolUpdates.some(
                                (u) => u.sessionUpdate === "tool_call_update" && u.toolCallId === "1/1/35",
                            ),
                        );
                        assert.equal(
                            hazoolUpdates.filter((u) => u.sessionUpdate === "agent_message_chunk").length,
                            prevAgentChunks,
                            "wait never emits agent_message_chunk",
                        );
                        const waitToolUpdate = hazoolUpdates.findLast(
                            (u): u is Extract<SessionUpdate, { sessionUpdate: "tool_call_update" }> =>
                                u.sessionUpdate === "tool_call_update" && u.toolCallId === "1/1/35",
                        );
                        assert.equal(waitToolUpdate?.name, "wait");
                        assert.equal(
                            waitToolUpdate?.title,
                            "wait — Checking hazool17's question in the background...",
                        );
                        const waitMeta = (
                            waitToolUpdate?._meta as { plurnk?: Record<string, unknown> } | undefined
                        )?.plurnk;
                        assert.equal(waitMeta?.op, "wait");
                        assert.equal(waitMeta?.actor, "hazool17");
                        assert.deepEqual(waitMeta?.actors, ["hazool17"]);
                        assert.deepEqual(waitMeta?.actorProfile, { id: "hazool17", handle: "hazool17" });
                        assert.deepEqual(waitMeta?.actorProfiles, [{ id: "hazool17", handle: "hazool17" }]);
                        assert.equal(waitMeta?.inReplyTo, "msg-hazool-1");
                        assert.deepEqual(waitMeta?.repliedToMessageIds, ["msg-hazool-1"]);

                        // 4. Replay and GET /messages return the full unfiltered conversation (including tool calls and all actors)
                        // uniformly to both operator and non-operator OIDC subjects
                        const hazoolSendReply = "Dedicated reply to hazool17 delivered via send before speech-less done.";
                        h.port.logs.push(
                            makeLogEntry({
                                id: 101,
                                sessionId: 1,
                                loopId: 1,
                                loopSeq: 1,
                                sequence: 1,
                                origin: "_plurnk",
                                op: "send",
                                source: "acp://scoutproxy/sessions/1%23session1/messages/msg-scout-1",
                                pathname: "message://session1/scoutproxy_00",
                                attrs: { kind: "message", body: "Hello from scoutproxy with a long text above fifty chars!" },
                                rx: { status: 200, content: "Hello from scoutproxy with a long text above fifty chars!", mimetype: "text/plain" },
                            }),
                            {
                                ...makeLogEntry({
                                    id: 103,
                                    sessionId: 1,
                                    loopId: 1,
                                    loopSeq: 1,
                                    sequence: 3,
                                    origin: "model",
                                    op: "done",
                                    pathname: "message://session1/scoutproxy_00",
                                    tx: JSON.stringify({ op: "done", target: "message://session1/scoutproxy_00", body: longScoutReply }),
                                    rx: {
                                        status: 200,
                                        content: longScoutReply,
                                        mimetype: "text/markdown",
                                        receipt: {
                                            delivered: true,
                                            repliedTo: ["message://session1/scoutproxy_00"],
                                            completion: 200,
                                        },
                                    },
                                }),
                                repliedToSources: ["acp://scoutproxy/sessions/1%23session1/messages/msg-scout-1"],
                            },
                            makeLogEntry({
                                id: 102,
                                sessionId: 1,
                                loopId: 2,
                                loopSeq: 2,
                                sequence: 1,
                                origin: "_plurnk",
                                op: "send",
                                source: "acp://hazool17/sessions/1%23session1/messages/msg-hazool-1",
                                pathname: "message://session1/hazool17_01",
                                attrs: { kind: "message", body: "Hello from hazool17!" },
                                rx: { status: 200, content: "Hello from hazool17!", mimetype: "text/plain" },
                            }),
                            makeLogEntry({
                                id: 106,
                                sessionId: 1,
                                loopId: 2,
                                loopSeq: 2,
                                sequence: 2,
                                origin: "model",
                                op: "read",
                                pathname: "/workspace/secret.txt",
                                tx: JSON.stringify({ op: "read", path: "/workspace/secret.txt" }),
                                rx: { status: 200, content: "inline tool output content", lines: 1 },
                            }),
                            {
                                ...makeLogEntry({
                                    id: 104,
                                    sessionId: 1,
                                    loopId: 2,
                                    loopSeq: 2,
                                    sequence: 4,
                                    origin: "model",
                                    op: "send",
                                    pathname: "message://session1/hazool17_01",
                                    tx: JSON.stringify({ op: "send", target: "message://session1/hazool17_01", body: hazoolSendReply }),
                                    rx: {
                                        status: 200,
                                        content: hazoolSendReply,
                                        mimetype: "text/markdown",
                                        receipt: {
                                            delivered: true,
                                            repliedTo: ["message://session1/hazool17_01"],
                                        },
                                    },
                                }),
                                repliedToSources: ["acp://hazool17/sessions/1%23session1/messages/msg-hazool-1"],
                            },
                        );

                        scoutUpdates.length = 0;
                        await scoutConn.request(methods.agent.session.resume, {
                            sessionId: "1#session1",
                            cwd: "/workspace/alpha",
                            replayFrom: { type: "start" },
                        });
                        await waitFor(() => scoutUpdates.some((u) => u.sessionUpdate === "replay_complete"));
                        assert.equal(
                            scoutUpdates.filter((u) => u.sessionUpdate === "user_message_chunk").length,
                            2,
                            "non-operator OIDC subject sees all replayed user messages symmetrically",
                        );
                        const scoutReadTool = scoutUpdates.find(
                            (u): u is Extract<SessionUpdate, { sessionUpdate: "tool_call_update" }> =>
                                u.sessionUpdate === "tool_call_update" && u.name === "read",
                        );
                        assert.ok(scoutReadTool, "non-operator OIDC subject sees tool_call_update in replay");
                        assert.deepEqual(scoutReadTool.content, [
                            {
                                type: "content",
                                content: { type: "text", text: "inline tool output content" },
                            },
                        ]);

                        const scoutMessagesRes = await fetch(
                            `${h.baseUrl}/1/1/messages?session=${encodeURIComponent("1#session1")}&loop=2`,
                            { headers: { Authorization: "Bearer scoutproxy-token" } },
                        );
                        assert.equal(scoutMessagesRes.status, 200);
                        const scoutMessagesPage = (await scoutMessagesRes.json()) as {
                            updates: SessionUpdate[];
                        };
                        assert.ok(
                            scoutMessagesPage.updates.some(
                                (u) => u.sessionUpdate === "tool_call_update" && u.name === "read",
                            ),
                            "GET /messages serves full unfiltered loop updates to any authenticated OIDC subject",
                        );

                        // 5. Internal telemetry uses _plurnk_telemetry (never bodiless session_info_update or redundant state_update)
                        // and delivers uniformly to every connected peer
                        operatorUpdates.length = 0;
                        scoutUpdates.length = 0;
                        h.port.emitEvent(1, "xyz.plurnk.notice.event", {
                            sessionId: 1,
                            notice: {
                                source: "engine:turn",
                                kind: "turn_awaiting_model",
                                level: "info",
                                message: "",
                            },
                        });
                        h.port.emitEvent(1, "xyz.plurnk.notice.event", {
                            sessionId: 1,
                            notice: {
                                source: "exec:search",
                                kind: "search_progress",
                                level: "info",
                                message: "",
                                percent: 50,
                            },
                        });
                        h.port.emitEvent(1, "workspace/preparation", {
                            preparation: [{ family: "mcp", alias: "demo", phase: "connecting", since: 1000 }],
                        });
                        await waitFor(
                            () =>
                                operatorUpdates.filter((u) => u.sessionUpdate === "_plurnk_telemetry").length >= 3 &&
                                scoutUpdates.filter((u) => u.sessionUpdate === "_plurnk_telemetry").length >= 3,
                        );
                        assert.equal(
                            operatorUpdates.some((u) => u.sessionUpdate === "session_info_update"),
                            false,
                            "internal telemetry must not emit bodiless session_info_update",
                        );
                        assert.equal(
                            operatorUpdates.some((u) => u.sessionUpdate === "state_update"),
                            false,
                            "engine:turn:* telemetry must not emit redundant state_update",
                        );

                        // 6. Resuming by bare session name or <workspaceName>#<sessionName> resolves a renamed workspace
                        // and projects openMessages (with actor) onto session/resume _meta.plurnk.status
                        h.port.workspaces.push({
                            id: 13,
                            name: "gookie",
                            projectRoot: "/home/ada/projects/gookie",
                            projectLabel: "~/projects/gookie",
                            createdAt: "2026-10-25T00:00:00.000Z",
                            archivedAt: null,
                        });
                        h.port.sessions.push({
                            id: 82,
                            workspaceId: 13,
                            name: "gookie",
                            createdAt: "2026-10-25T00:00:00.000Z",
                            origin: "model",
                            owner: "acp://operator",
                            parentSessionId: null,
                            kind: "root",
                            lifecycle: "idle",
                            archivedAt: null,
                        });
                        const resumedByBare = await opConn.request(methods.agent.session.resume, {
                            sessionId: "gookie",
                            cwd: "/home/ada/projects/gookie",
                        });
                        assert.ok(Array.isArray(resumedByBare.configOptions));
                        const resumedByNamedQualified = await opConn.request(methods.agent.session.resume, {
                            sessionId: "gookie#gookie",
                            cwd: "/home/ada/projects/gookie",
                        });
                        assert.ok(Array.isArray(resumedByNamedQualified.configOptions));
                        const statusByNamedQualified = await opConn.request(methods.agent.session.status, {
                            sessionId: "gookie#gookie",
                        });
                        assert.equal(statusByNamedQualified.status, "open");

                        h.port.inbox.length = 0;
                        h.port.openMessages.length = 0;
                        const prevListLoops = h.port.listSessionLoops;
                        h.port.listSessionLoops = async ({ sessionId }) =>
                            sessionId === 82
                                ? [
                                      {
                                          id: 9,
                                          sessionId: 82,
                                          sequence: 2,
                                          status: 102,
                                          prompt: "Active scout prompt",
                                          promptSource: "acp://scoutproxy/sessions/gookie/messages/msg-gookie-active",
                                          claimedAt: "2026-10-25T00:01:00.000Z",
                                          terminatedAt: null,
                                          terminalResult: null,
                                          packetCount: 1,
                                          waitUntil: null,
                                          invocation: null,
                                      },
                                  ]
                                : prevListLoops({ workspaceId: 1, sessionId });
                        h.port.logs.push(
                            makeLogEntry({
                                id: 500,
                                sessionId: 82,
                                sessionName: "gookie",
                                loopId: 8,
                                loopSeq: 1,
                                sequence: 1,
                                origin: "_plurnk",
                                op: "send",
                                source: "acp://scoutproxy/sessions/13%23gookie/messages/msg-gookie-early",
                                tx: "Early scoutproxy message before 110 operations",
                                attrs: { kind: "message" },
                            }),
                            {
                                ...makeLogEntry({
                                    id: 501,
                                    sessionId: 82,
                                    sessionName: "gookie",
                                    loopId: 8,
                                    loopSeq: 1,
                                    sequence: 2,
                                    origin: "model",
                                    op: "done",
                                    pathname: "message://gookie/scoutproxy_00",
                                    tx: JSON.stringify({
                                        op: "done",
                                        target: "message://gookie/scoutproxy_00",
                                        body: "Early scoutproxy reply",
                                    }),
                                    rx: {
                                        status: 200,
                                        content: "Early scoutproxy reply",
                                        mimetype: "text/markdown",
                                        receipt: {
                                            delivered: true,
                                            repliedTo: ["message://gookie/scoutproxy_00"],
                                            completion: 200,
                                        },
                                    },
                                }),
                                repliedToSources: ["acp://scoutproxy/sessions/13%23gookie/messages/msg-gookie-early"],
                            },
                        );
                        for (let i = 0; i < 110; i += 1) {
                            h.port.logs.push(
                                makeLogEntry({
                                    id: 502 + i,
                                    sessionId: 82,
                                    sessionName: "gookie",
                                    loopId: 8,
                                    loopSeq: 1,
                                    sequence: 3 + i,
                                    origin: "model",
                                    op: "read",
                                    pathname: `/workspace/file-${i}.txt`,
                                    tx: JSON.stringify({ op: "read", path: `/workspace/file-${i}.txt` }),
                                    rx: { status: 200, content: `content ${i}`, lines: 1 },
                                }),
                            );
                        }
                        h.port.logs.push(
                            makeLogEntry({
                                id: 700,
                                sessionId: 82,
                                sessionName: "gookie",
                                loopId: 9,
                                loopSeq: 2,
                                sequence: 1,
                                origin: "_plurnk",
                                op: "send",
                                source: "acp://scoutproxy/sessions/gookie/messages/msg-gookie-active",
                                tx: "Published scoutproxy message awaiting model reply",
                                attrs: { kind: "message" },
                            }),
                        );
                        h.port.openMessages.push({
                            path: "message://gookie/scoutproxy_01",
                            source: "acp://scoutproxy/sessions/gookie/messages/msg-gookie-active",
                            loopId: 9,
                            lifecycle: "running",
                            body: "Published scoutproxy message awaiting model reply",
                        });
                        scoutUpdates.length = 0;
                        const scoutGookieResumed = await scoutConn.request(methods.agent.session.resume, {
                            sessionId: "gookie",
                            cwd: "/home/ada/projects/gookie",
                            replayFrom: { type: "start" },
                        });
                        const scoutGookieStatusMeta = (
                            scoutGookieResumed._meta as {
                                plurnk?: {
                                    status?: {
                                        lifecycle?: string;
                                        openMessages?: Array<{ path: string; id: string | null; actor?: string }>;
                                    };
                                };
                            } | undefined
                        )?.plurnk?.status;
                        assert.equal(scoutGookieStatusMeta?.lifecycle, "running");
                        assert.equal(scoutGookieStatusMeta?.openMessages?.length, 1);
                        assert.equal(scoutGookieStatusMeta?.openMessages?.[0]?.id, "msg-gookie-active");
                        assert.equal(scoutGookieStatusMeta?.openMessages?.[0]?.actor, "scoutproxy");
                        await waitFor(
                            () =>
                                scoutUpdates.filter((u) => u.sessionUpdate === "user_message_chunk").length === 2 &&
                                scoutUpdates.filter((u) => u.sessionUpdate === "agent_message_chunk").length === 1 &&
                                scoutUpdates.some((u) => u.sessionUpdate === "state_update" && u.state === "running"),
                        );
                        const gookieUserChunks = scoutUpdates.filter(
                            (u): u is Extract<SessionUpdate, { sessionUpdate: "user_message_chunk" }> =>
                                u.sessionUpdate === "user_message_chunk",
                        );
                        assert.deepEqual(
                            gookieUserChunks.map((u) => u.messageId),
                            ["msg-gookie-early", "msg-gookie-active"],
                        );
                        const gookieAgentChunk = scoutUpdates.find(
                            (u): u is Extract<SessionUpdate, { sessionUpdate: "agent_message_chunk" }> =>
                                u.sessionUpdate === "agent_message_chunk",
                        );
                        assert.equal(
                            (gookieAgentChunk?._meta as { plurnk?: { inReplyTo?: string } } | undefined)?.plurnk
                                ?.inReplyTo,
                            "msg-gookie-early",
                        );
                        const scoutStatusWhilePublished = await scoutConn.request(methods.agent.session.status, {
                            sessionId: "gookie#gookie",
                        });
                        assert.deepEqual(scoutStatusWhilePublished.state, { state: "running", background: [] });
                    });
                });
            });
        } finally {
            await h.close();
        }
    });

    test("{§acp-plurnk-metadata} {§acp-http-authorization}: single-WS loopback actor multiplexing via _meta.plurnk.actor, openMessages across park/terminate, and caller 'DOWN' fail discharge (#1548)", async () => {
        const h = await createHarness({ authMode: "none" });
        try {
            const gatewayUpdates: SessionUpdate[] = [];
            const gatewayApp = createAcpClient().onNotification(methods.client.session.update, ({ params }) => {
                gatewayUpdates.push(params.update);
            });
            const gatewayStream = createWebSocketStream(h.wsUrl, { WebSocket: WsConstructor });
            const capturedRunLoops: Array<Parameters<typeof h.port.runLoop>[0]> = [];
            const origRunLoop = h.port.runLoop.bind(h.port);
            await gatewayApp.connectWith(gatewayStream, async (conn) => {
                await conn.initialized;
                await conn.request(methods.agent.session.resume, {
                    sessionId: "1#session1",
                    cwd: "/workspace/alpha",
                });
                await waitFor(() => gatewayUpdates.some((u) => u.sessionUpdate === "state_update"));
                gatewayUpdates.length = 0;

                // 1. Loopback gateway rejects invalid/internal actors on session/prompt and op.exec
                for (const badActor of ["", "_plurnk", "session://worker", "acp://scout/extra"]) {
                    await assert.rejects(
                        () =>
                            conn.request(methods.agent.session.prompt, {
                                sessionId: "1#session1",
                                prompt: [{ type: "text", text: "Bad actor" }],
                                _meta: { plurnk: { actor: badActor } },
                            }),
                        (err: unknown) => isRecord(err) && isRecord(err.data) && String(err.data.type).endsWith("/actor-invalid"),
                    );
                }
                await assert.rejects(
                    () =>
                        conn.request(methods.agent.session.prompt, {
                            sessionId: "1#session1",
                            prompt: [{ type: "text", text: "Non-string actor" }],
                            _meta: { plurnk: { actor: 42 } },
                        }),
                    (err: unknown) => isRecord(err) && isRecord(err.data) && String(err.data.type).endsWith("/actor-invalid"),
                );
                const badExec = await conn.request<{ results: Array<{ status: number; problem?: { type?: string } }> }>(
                    "_plurnk/action",
                    {
                        kind: "op.exec",
                        sessionId: "1#session1",
                        params: { text: 'await plurnk.send({"target":"session://session1","actor":"_plurnk","text":"x"});' },
                    },
                );
                assert.equal(badExec.results[0]?.status, 400);
                assert.match(String(badExec.results[0]?.problem?.type), /actor-invalid/u);

                // Loopback op.exec honors valid exterior actor on plurnk.send
                h.port.dispatchClientActionCalls.length = 0;
                const okExec = await conn.request<{ results: Array<{ status: number }> }>(
                    "_plurnk/action",
                    {
                        kind: "op.exec",
                        sessionId: "1#session1",
                        params: { text: 'await plurnk.send({"target":"session://session1","actor":"hazool17","text":"hi"});' },
                    },
                );
                assert.equal(okExec.results[0]?.status, 200);
                assert.equal(h.port.dispatchClientActionCalls.at(-1)?.actor, "acp://operator");
                const sentStmt = h.port.dispatchClientActionCalls.at(-1)?.statements[0];
                assert.equal(sentStmt?.op, "send");
                if (sentStmt?.op === "send") {
                    assert.equal(sentStmt.actor, "hazool17");
                }

                // 2. Single-WS loopback multiplexing of two exterior speakers + openMessages lifecycle across 429 termination
                h.port.runLoop = async (args) => {
                    capturedRunLoops.push(args);
                    const isScout = typeof args.messageAddress === "string" && args.messageAddress.includes("scoutproxy");
                    const resource = isScout ? "message://session1/scoutproxy_00" : "message://session1/hazool17_00";
                    const msg = {
                        path: resource,
                        source: args.messageAddress ?? null,
                        loopId: 1,
                        lifecycle: "running" as const,
                        body: args.prompt,
                    };
                    h.port.inbox.push(msg);
                    h.port.openMessages.push(msg);
                    return { status: 200, action: "enqueued_new_loop" as const, sessionId: 1, loopId: 1, resource };
                };

                const p1 = await conn.request(methods.agent.session.prompt, {
                    sessionId: "1#session1",
                    prompt: [{ type: "text", text: "Prompt from scoutproxy" }],
                    _meta: { plurnk: { messageId: "msg-fail-1", actor: "scoutproxy" } },
                });
                const p2 = await conn.request(methods.agent.session.prompt, {
                    sessionId: "1#session1",
                    prompt: [{ type: "text", text: "Prompt from hazool17" }],
                    _meta: { plurnk: { messageId: "msg-fail-2", actor: "acp://hazool17" } },
                });
                assert.equal((p1._meta as { plurnk?: { actor?: string } } | undefined)?.plurnk?.actor, "scoutproxy");
                assert.equal((p2._meta as { plurnk?: { actor?: string } } | undefined)?.plurnk?.actor, "hazool17");
                assert.match(capturedRunLoops[0]?.source ?? "", /^acp:\/\/scoutproxy\/sessions\//u);
                assert.match(capturedRunLoops[1]?.source ?? "", /^acp:\/\/hazool17\/sessions\//u);

                // Loop terminates 429: terminal state_update carries empty openMessages
                h.port.inbox.length = 0;
                h.port.openMessages.length = 0;
                h.port.emitEvent(1, "xyz.plurnk.loop.terminated", {
                    sessionId: 1,
                    loopId: 1,
                    loopSeq: 1,
                    turnIds: [1],
                    hitMaxTurns: true,
                    result: { status: 429 },
                    usage: { curationWeight: 50, curationBudget: 1000, contextTokens: 50, contextCapacity: 1000 },
                });
                await waitFor(() =>
                    gatewayUpdates.some((u) => u.sessionUpdate === "state_update" && u.state === "idle"),
                );
                const terminalIdle = gatewayUpdates.find(
                    (u): u is Extract<SessionUpdate, { sessionUpdate: "state_update"; state: "idle" }> =>
                        u.sessionUpdate === "state_update" && u.state === "idle",
                );
                assert.equal(terminalIdle?.stopReason, "max_turn_requests");
                assert.deepEqual(
                    (terminalIdle?._meta as { plurnk?: { status?: { openMessages?: unknown[] } } } | undefined)
                        ?.plurnk?.status?.openMessages,
                    [],
                );

                // 3. Parked SEND + WAIT (loop_status = 202) emits _plurnk_telemetry with status.lifecycle="parked" and openMessages snapshot
                gatewayUpdates.length = 0;
                h.port.openMessages.push({
                    path: "message://session1/hazool17_01",
                    source: "acp://hazool17/sessions/1%23session1/messages/msg-still-open",
                    loopId: 2,
                    lifecycle: "parked",
                    body: "Still waiting",
                });
                h.port.emitEvent(1, "xyz.plurnk.notice.event", {
                    sessionId: 1,
                    loopId: 2,
                    notice: {
                        level: "info",
                        source: "engine:lifecycle",
                        kind: "loop_status",
                        message: "",
                        status: 202,
                        loopSeq: 2,
                        waitUntil: null,
                        packetCount: 1,
                        claimedAt: "2026-01-01T00:00:00.000Z",
                    },
                });
                await waitFor(() =>
                    gatewayUpdates.some((u) => {
                        if (u.sessionUpdate !== "_plurnk_telemetry") return false;
                        const st = (
                            u._meta as {
                                plurnk?: { status?: { lifecycle?: string; openMessages?: Array<{ actor?: string }> } };
                            } | undefined
                        )?.plurnk?.status;
                        return (
                            st?.lifecycle === "parked" &&
                            Array.isArray(st.openMessages) &&
                            st.openMessages[0]?.actor === "hazool17"
                        );
                    }),
                );

                // 4. Caller SEND tool_call_update transitions to status: "failed" on 'DOWN' fail (completion: 499) discharge
                gatewayUpdates.length = 0;
                h.port.emitEvent(1, "log/entry", {
                    entry: makeLogEntry({
                        id: 601,
                        sessionId: 1,
                        loopId: 3,
                        loopSeq: 3,
                        turnId: 3,
                        turnSeq: 1,
                        sequence: 1,
                        origin: "model",
                        op: "send",
                        scheme: "session",
                        hostname: "worker",
                        pathname: "",
                        tx: JSON.stringify({ op: "send", target: "session://worker", body: "Need answer" }),
                        rx: { status: 200, resource: "message://worker/00" },
                    }),
                });
                h.port.emitEvent(1, "log/entry", {
                    entry: {
                        ...makeLogEntry({
                            id: 602,
                            sessionId: 1,
                            loopId: 3,
                            loopSeq: 3,
                            turnId: 4,
                            turnSeq: 2,
                            sequence: 1,
                            origin: "_plurnk",
                            op: "fail",
                            source: "session://worker",
                            pathname: "session://session1",
                            tx: JSON.stringify({
                                op: "fail",
                                target: "session://session1",
                                body: "Loop 1 ended with status 500; this message was not answered.",
                            }),
                            rx: {
                                status: 200,
                                repliedTo: ["message://worker/00"],
                                completion: 499,
                            },
                            attrs: { kind: "reply", messageId: 901 },
                        }),
                        invocation: "log:///3/1/1/send",
                        answering: "log:///3/1/1/send",
                    },
                });
                await waitFor(() =>
                    gatewayUpdates.some(
                        (u) =>
                            u.sessionUpdate === "tool_call_update" &&
                            u.toolCallId === "3/1/1" &&
                            u.status === "failed",
                    ),
                );
                const subagentIdx = gatewayUpdates.findIndex(
                    (u) => u.sessionUpdate === "subagent_update" && u.sessionId === "1#worker",
                );
                const openingSendIdx = gatewayUpdates.findIndex(
                    (u) =>
                        u.sessionUpdate === "tool_call_update" &&
                        u.toolCallId === "3/1/1" &&
                        Array.isArray(u.content) &&
                        u.content.some((c) => c.type === "session" && c.sessionId === "1#worker"),
                );
                assert.ok(subagentIdx >= 0, "session-targeting tool_call_update is preceded by subagent_update");
                assert.ok(openingSendIdx > subagentIdx, "tool_call_update carries ACPv2 2.7.0 SessionReference after subagent_update");
            });
            h.port.runLoop = origRunLoop;
        } finally {
            await h.close();
        }
    });

    test("{§acp-plurnk-metadata} {§acp-status-descendants} {§acp-overview}: state_update.background, usage_update.cumulativeUsage, cursor_update, and session/fork cursorId (#1607, #704)", async () => {
        const h = await createHarness({ authMode: "none" });
        try {
            // Seed open background terminal, open background tool_call stream, active subagent, and historical log entries
            h.port.sessions.push({
                id: 2,
                workspaceId: 1,
                name: "scout",
                createdAt: "2026-10-25T00:00:00.000Z",
                origin: "model",
                owner: "acp://operator",
                parentSessionId: 1,
                kind: "work",
                lifecycle: "running",
                archivedAt: null,
            });
            h.port.streams.push(
                {
                    entryId: 700,
                    sessionId: 1,
                    target: "exec:///sh/bg-daemon",
                    loopSeq: 1,
                    turnSeq: 2,
                    sequence: 1,
                    channels: [{ channel: "stdout", state: "active", mimetype: "text/plain" }],
                },
                {
                    entryId: 701,
                    sessionId: 1,
                    target: "mcp://watcher/events",
                    loopSeq: 1,
                    turnSeq: 2,
                    sequence: 2,
                    channels: [{ channel: "body", state: "active", mimetype: "application/json" }],
                },
            );
            h.port.logs.push(
                makeLogEntry({
                    id: 10,
                    sessionId: 1,
                    sessionName: "session1",
                    loopId: 1,
                    loopSeq: 1,
                    turnId: 1,
                    turnSeq: 1,
                    sequence: 1,
                    origin: "_plurnk",
                    op: "send",
                    source: "acp://operator/sessions/1%23session1/messages/msg-open",
                    tx: { body: "First prompt" },
                    rx: { status: 200 },
                    attrs: { kind: "message" },
                }),
                makeLogEntry({
                    id: 11,
                    sessionId: 1,
                    sessionName: "session1",
                    loopId: 1,
                    loopSeq: 1,
                    turnId: 2,
                    turnSeq: 2,
                    sequence: 1,
                    origin: "model",
                    op: "read",
                    scheme: "file",
                    pathname: "/alpha.ts",
                    tx: { target: { raw: "file:///alpha.ts" } },
                    rx: { status: 200, content: "const a = 1;" },
                }),
                makeLogEntry({
                    id: 12,
                    sessionId: 1,
                    sessionName: "session1",
                    loopId: 1,
                    loopSeq: 1,
                    turnId: 3,
                    turnSeq: 3,
                    sequence: 1,
                    origin: "model",
                    op: "done",
                    tx: { body: "All set." },
                    rx: { status: 200, repliedTo: ["message://session1/00"], completion: 200 },
                }),
            );

            const updates: SessionUpdate[] = [];
            const clientApp = createAcpClient().onNotification(methods.client.session.update, ({ params }) => {
                updates.push(params.update);
            });

            const stream = createWebSocketStream(h.wsUrl, { WebSocket: WsConstructor });
            await clientApp.connectWith(stream, async (conn) => {
                await conn.initialized;

                const resumed = await conn.request(methods.agent.session.resume, {
                    sessionId: "1#session1",
                    cwd: "/workspace/alpha",
                    replayFrom: { type: "start" },
                });

                // Retired _meta.plurnk.status.streams is completely erased
                const statusMeta = (resumed._meta as { plurnk?: { status?: Record<string, unknown> } } | undefined)?.plurnk?.status;
                assert.ok(statusMeta !== undefined);
                assert.equal("streams" in statusMeta, false, "retired status.streams must be absent");

                await waitFor(() => updates.some((u) => u.sessionUpdate === "state_update"));

                // Verify cursor_update anchors emitted during replay
                const cursors = updates.filter(
                    (u): u is Extract<SessionUpdate, { sessionUpdate: "cursor_update" }> =>
                        u.sessionUpdate === "cursor_update",
                );
                assert.deepEqual(
                    cursors.map((c) => ({ cursorId: c.cursorId, anchor: c.anchor, capabilities: c.capabilities })),
                    [
                        {
                            cursorId: "before:1/1/1",
                            anchor: { type: "user_message", messageId: "msg-open", position: "before" },
                            capabilities: { fork: {} },
                        },
                        {
                            cursorId: "after:1/2/1",
                            anchor: { type: "tool_call", toolCallId: "1/2/1", position: "after" },
                            capabilities: { fork: {} },
                        },
                        {
                            cursorId: "after:1/3/1",
                            anchor: { type: "agent_message", messageId: "1/3/1", position: "after" },
                            capabilities: { fork: {} },
                        },
                    ],
                );

                // Verify terminal_update & subagent_update precede currentState (state_update)
                const termIdx = updates.findIndex(
                    (u) => u.sessionUpdate === "terminal_update" && u.terminalId === "term:700",
                );
                const subIdx = updates.findIndex(
                    (u) => u.sessionUpdate === "subagent_update" && u.sessionId === "1#scout",
                );
                const stateIdx = updates.findIndex((u) => u.sessionUpdate === "state_update");
                assert.ok(termIdx >= 0 && termIdx < stateIdx, "terminal_update precedes state_update.background");
                assert.ok(subIdx >= 0 && subIdx < stateIdx, "subagent_update precedes state_update.background");

                const resumeUsageUpdate = updates.find(
                    (u): u is Extract<SessionUpdate, { sessionUpdate: "usage_update" }> =>
                        u.sessionUpdate === "usage_update",
                );
                assert.ok(resumeUsageUpdate !== undefined, "session/resume emits usage_update before state_update");
                assert.equal(resumeUsageUpdate.cumulativeUsage?.totalTokens, 150);
                assert.equal(resumeUsageUpdate.cumulativeUsage?.inputTokens, 100);
                assert.equal(resumeUsageUpdate.cumulativeUsage?.outputTokens, 50);

                const resumeState = updates[stateIdx] as Extract<SessionUpdate, { sessionUpdate: "state_update"; state: "idle" }>;
                assert.equal(resumeState.state, "idle");
                assert.equal(resumeState.stopReason, undefined, "resume idle omits stopReason");
                assert.equal("usage" in resumeState, false, "IdleStateUpdate omits retired usage field");
                assert.deepEqual(
                    (Array.isArray(resumeState.background) ? resumeState.background : []).map((b) =>
                        b.type === "terminal" && typeof b.terminalId === "string"
                            ? `terminal:${b.terminalId}`
                            : b.type === "tool_call" && typeof b.toolCallId === "string"
                              ? `tool_call:${b.toolCallId}`
                              : b.type === "subagent" && typeof b.sessionId === "string"
                                ? `subagent:${b.sessionId}`
                                : b.type,
                    ),
                    ["terminal:term:700", "tool_call:1/2/2", "subagent:1#scout"],
                );

                // session/status returns open state with background; idempotent session/set_title emits session_info_update before responding
                const statusResp = await conn.request(methods.agent.session.status, { sessionId: "1#session1" });
                assert.equal(statusResp.status, "open");
                if (statusResp.status === "open" && statusResp.state) {
                    assert.equal(statusResp.state.state, "idle");
                    assert.equal("usage" in statusResp.state, false);
                    assert.equal(Array.isArray(statusResp.state.background) ? statusResp.state.background.length : -1, 3);
                }

                await conn.request(methods.agent.session.setTitle, { sessionId: "1#session1", title: "Idempotent Title" });
                const beforeIdempotentTitle = updates.length;
                const repeatedTitleResp = await conn.request(methods.agent.session.setTitle, {
                    sessionId: "1#session1",
                    title: "Idempotent Title",
                });
                assert.equal(repeatedTitleResp.title, "Idempotent Title");
                assert.equal(
                    updates
                        .slice(beforeIdempotentTitle)
                        .filter((u) => u.sessionUpdate === "session_info_update" && u.title === "Idempotent Title").length,
                    1,
                    "idempotent session/set_title retry emits session_info_update before responding",
                );

                // Concluding terminal removes it from background AFTER terminal_update
                const beforeConclude = updates.length;
                h.port.streams.splice(0, 1);
                h.port.emitEvent(1, "xyz.plurnk.stream.concluded", {
                    entryId: 700,
                    sessionId: 1,
                    target: "exec:///sh/bg-daemon",
                    result: { status: 200, exitCode: 0 },
                });
                await waitFor(() =>
                    updates
                        .slice(beforeConclude)
                        .some(
                            (u) =>
                                u.sessionUpdate === "state_update" &&
                                Array.isArray(u.background) &&
                                u.background.length === 2,
                        ),
                );
                const postSlice = updates.slice(beforeConclude);
                const concludedTermIdx = postSlice.findIndex(
                    (u) => u.sessionUpdate === "terminal_update" && u.terminalId === "term:700",
                );
                const updatedBgIdx = postSlice.findIndex((u) => u.sessionUpdate === "state_update");
                assert.ok(
                    concludedTermIdx >= 0 && concludedTermIdx < updatedBgIdx,
                    "concluding terminal_update precedes state_update removing terminal from background",
                );

                // Point-in-time session/fork({ cursorId }) cuts history at "after:1/2/1" (omitting 1/3/1)
                const forkedMid = await conn.request(methods.agent.session.fork, {
                    sessionId: "1#session1",
                    cursorId: "after:1/2/1",
                    cwd: "/workspace/alpha",
                });
                updates.length = 0;
                await conn.request(methods.agent.session.resume, {
                    sessionId: forkedMid.sessionId,
                    cwd: "/workspace/alpha",
                    replayFrom: { type: "start" },
                });
                await waitFor(() => updates.some((u) => u.sessionUpdate === "replay_complete"));
                assert.equal(
                    updates.some((u) => u.sessionUpdate === "tool_call_update" && u.toolCallId === "1/2/1"),
                    true,
                    "forked session includes 1/2/1",
                );
                assert.equal(
                    updates.some((u) => u.sessionUpdate === "agent_message_chunk"),
                    false,
                    "forked session omits post-cursor 1/3/1 agent_message",
                );

                // Unknown and malformed cursorId reject with -32602
                await assert.rejects(
                    () =>
                        conn.request(methods.agent.session.fork, {
                            sessionId: "1#session1",
                            cursorId: "after:99/1/1",
                            cwd: "/workspace/alpha",
                        }),
                    (err: { code?: number }) => err.code === -32602,
                );
                await assert.rejects(
                    () =>
                        conn.request(methods.agent.session.fork, {
                            sessionId: "1#session1",
                            cursorId: "",
                            cwd: "/workspace/alpha",
                        }),
                    (err: { code?: number }) => err.code === -32602,
                );
            });
        } finally {
            await h.close();
        }
    });

    test("{§acp-daemon-client} {§acp-action-binding}: module quiescence tracks live WebSockets, SSE streams, and non-probe HTTP requests without pinning stateless HTTP peers", async () => {
        const h = await createHarness();
        try {
            h.port.quiescence = async () => {
                const modQ = h.acpModule.quiescence();
                const blockers = [...(modQ.blockers ?? [])];
                return {
                    idle: blockers.length === 0,
                    idleSince: blockers.length === 0 ? "2026-11-29T00:00:00.000Z" : null,
                    blockers,
                    nextWakeAt: null,
                };
            };

            assert.deepEqual(h.acpModule.quiescence(), { blockers: [] });

            // 1. Stateless HTTP initialize without GET SSE or DELETE /acp never pins acp:connected
            const initRes = await fetch(h.baseUrl, {
                method: "POST",
                headers: {
                    "content-type": "application/json",
                    accept: "application/json, text/event-stream",
                },
                body: JSON.stringify({
                    jsonrpc: "2.0",
                    id: 1,
                    method: "initialize",
                    params: { protocolVersion: 2, info: { name: "cli-probe", version: "1.0.0" } },
                }),
            });
            assert.equal(initRes.status, 200);
            const connId = initRes.headers.get("acp-connection-id");
            assert.ok(typeof connId === "string" && connId.length > 0);
            await initRes.text();
            await waitFor(() => (h.acpModule.quiescence().blockers?.length ?? 0) === 0);
            assert.deepEqual(h.acpModule.quiescence(), { blockers: [] }, "closed stateless HTTP peer never pins acp:connected");

            // 2. Open GET /acp SSE stream blocks quiescence until aborted
            const sseAbort = new AbortController();
            const sseRes = await fetch(h.baseUrl, {
                method: "GET",
                headers: {
                    accept: "text/event-stream",
                    "acp-connection-id": connId,
                },
                signal: sseAbort.signal,
            });
            assert.equal(sseRes.status, 200);
            assert.deepEqual(h.acpModule.quiescence(), { blockers: ["acp:connected"] });
            sseAbort.abort();
            await sseRes.body?.cancel().catch(() => undefined);
            await waitFor(() => (h.acpModule.quiescence().blockers?.length ?? 0) === 0);

            // 3. createHttpStream invokes service.quiescence and releases acp:connected once closed
            const httpStream = createHttpStream(h.baseUrl);
            const httpApp = createAcpClient();
            await httpApp.connectWith(httpStream, async (conn) => {
                await conn.initialized;
                const httpQuiescence = Validator.assertServiceQuiescence(
                    await conn.request("_plurnk/action", { kind: "service.quiescence", params: {} }),
                );
                assert.equal(httpQuiescence.idle, false);
                assert.deepEqual(httpQuiescence.blockers, ["acp:connected"]);
            });
            await waitFor(() => (h.acpModule.quiescence().blockers?.length ?? 0) === 0);

            // 4. Connected WebSocket peer blocks quiescence until closed
            const stream = createWebSocketStream(h.wsUrl, { WebSocket: WsConstructor });
            const app = createAcpClient();
            await app.connectWith(stream, async (conn) => {
                await conn.initialized;
                assert.deepEqual(h.acpModule.quiescence(), { blockers: ["acp:connected"] });
                const wsQuiescence = Validator.assertServiceQuiescence(
                    await conn.request("_plurnk/action", { kind: "service.quiescence", params: {} }),
                );
                assert.equal(wsQuiescence.idle, false);
                assert.deepEqual(wsQuiescence.blockers, ["acp:connected"]);
            });
            await waitFor(() => (h.acpModule.quiescence().blockers?.length ?? 0) === 0);

            // 5. Passive GET /acp?passive=1 SSE and ws://.../acp?passive=1 WebSocket stay idle when quiescent,
            //    validate query values, and still hold acp:connected + bump noteActivity during non-probe RPCs
            const badPassiveRes = await fetch(`${h.baseUrl}?passive=maybe`, {
                method: "GET",
                headers: {
                    accept: "text/event-stream",
                    "acp-connection-id": connId,
                },
            });
            assert.equal(badPassiveRes.status, 400);

            const passiveSseAbort = new AbortController();
            const passiveSseRes = await fetch(`${h.baseUrl}?passive=1`, {
                method: "GET",
                headers: {
                    accept: "text/event-stream",
                    "acp-connection-id": connId,
                },
                signal: passiveSseAbort.signal,
            });
            assert.equal(passiveSseRes.status, 200);
            assert.deepEqual(h.acpModule.quiescence(), { blockers: [] }, "passive GET /acp SSE stream stays idle");
            passiveSseAbort.abort();
            await passiveSseRes.body?.cancel().catch(() => undefined);

            let activityBumps = 0;
            h.port.noteActivity = () => {
                activityBumps += 1;
            };
            const origListWorkspaces = h.port.listWorkspaces.bind(h.port);
            let releaseRpc: (() => void) | undefined;
            let inFlightEntered = false;
            h.port.listWorkspaces = async (query) => {
                inFlightEntered = true;
                await new Promise<void>((resolve) => {
                    releaseRpc = resolve;
                });
                return origListWorkspaces(query);
            };

            const passiveStream = createWebSocketStream(`${h.wsUrl}?passive=1`, { WebSocket: WsConstructor });
            const passiveApp = createAcpClient();
            await passiveApp.connectWith(passiveStream, async (conn) => {
                await conn.initialized;
                assert.equal(activityBumps, 0, "passive WS initialize does not bump noteActivity");
                assert.deepEqual(h.acpModule.quiescence(), { blockers: [] }, "idle passive WS does not hold acp:connected");

                const probeSnap = Validator.assertServiceQuiescence(
                    await conn.request("_plurnk/action", { kind: "service.quiescence", params: {} }),
                );
                assert.equal(probeSnap.idle, true);
                assert.deepEqual(probeSnap.blockers, []);
                assert.equal(activityBumps, 0, "service.quiescence over passive WS does not bump noteActivity");

                const slowRpc = conn.request("_plurnk/action", { kind: "workspace.list", params: {} });
                await waitFor(() => inFlightEntered);
                assert.equal(activityBumps, 1, "non-probe RPC over passive WS bumps noteActivity");
                assert.deepEqual(
                    h.acpModule.quiescence(),
                    { blockers: ["acp:connected"] },
                    "in-flight RPC on passive WS holds acp:connected",
                );
                releaseRpc?.();
                await slowRpc;
                await waitFor(() => (h.acpModule.quiescence().blockers?.length ?? 0) === 0);
                assert.equal(activityBumps, 2, "completion of non-probe RPC over passive WS advances noteActivity");

                // A second non-passive WS connecting alongside the passive WS holds acp:connected
                const activeStream = createWebSocketStream(h.wsUrl, { WebSocket: WsConstructor });
                const activeApp = createAcpClient();
                await activeApp.connectWith(activeStream, async (activeConn) => {
                    await activeConn.initialized;
                    assert.deepEqual(h.acpModule.quiescence(), { blockers: ["acp:connected"] });
                });
                await waitFor(() => (h.acpModule.quiescence().blockers?.length ?? 0) === 0);
            });
            h.port.listWorkspaces = origListWorkspaces;
        } finally {
            await h.close();
        }
    });

    test("{§acp-history-window}: session/resume _plurnk_cursor replayFrom, projection: messages, and actor-scoped /messages pagination (#1626)", async () => {
        const h = await createHarness({ authMode: "none", env: { PLURNK_ACP_HISTORY_LOOPS: "2" } });
        try {
            // Seed 6 loops: Bob in loops 1 & 2 (with tool calls), then Alice in loops 3..6 so Bob is outside the default 2-loop global window!
            const pushActorLoop = (loopSeq: number, idBase: number, actorId: string, handle: string, msgText: string, replyText: string) => {
                h.port.logs.push(
                    makeLogEntry({
                        id: idBase + 1,
                        sessionId: 1,
                        loopId: loopSeq,
                        loopSeq,
                        turnId: loopSeq * 10 + 1,
                        turnSeq: 1,
                        sequence: 1,
                        origin: "_plurnk",
                        op: "send",
                        source: `acp://${encodeURIComponent(actorId)}/sessions/1%23session1/messages/msg-${handle}-${loopSeq}`,
                        pathname: `message://session1/${handle}_${loopSeq}`,
                        attrs: {
                            kind: "message",
                            body: msgText,
                            actor: { id: actorId, handle },
                        },
                        rx: { status: 200, content: msgText, mimetype: "text/plain" },
                    }),
                    makeLogEntry({
                        id: idBase + 2,
                        sessionId: 1,
                        loopId: loopSeq,
                        loopSeq,
                        turnId: loopSeq * 10 + 1,
                        turnSeq: 1,
                        sequence: 2,
                        origin: "model",
                        op: "read",
                        pathname: "README.md",
                        tx: JSON.stringify({ op: "read", aside: `Read for ${handle}`, target: "README.md" }),
                        rx: { status: 200, content: "docs", mimetype: "text/markdown" },
                    }),
                    {
                        ...makeLogEntry({
                            id: idBase + 3,
                            sessionId: 1,
                            loopId: loopSeq,
                            loopSeq,
                            turnId: loopSeq * 10 + 1,
                            turnSeq: 1,
                            sequence: 3,
                            origin: "model",
                            op: "done",
                            tx: JSON.stringify({ op: "done", body: replyText }),
                            rx: {
                                status: 200,
                                content: replyText,
                                mimetype: "text/markdown",
                                receipt: {
                                    delivered: true,
                                    repliedTo: [`message://session1/${handle}_${loopSeq}`],
                                    completion: 200,
                                },
                            },
                        }),
                        repliedToSources: [`acp://${encodeURIComponent(actorId)}/sessions/1%23session1/messages/msg-${handle}-${loopSeq}`],
                        repliedToActors: [{ id: actorId, handle }],
                    },
                );
            };

            pushActorLoop(1, 100, "tg:201", "bob", "Bob question 1", "Bob answer 1");
            pushActorLoop(2, 200, "tg:201", "bob", "Bob question 2", "Bob answer 2");
            pushActorLoop(3, 300, "tg:101", "alice", "Alice question 3", "Alice answer 3");
            pushActorLoop(4, 400, "tg:101", "alice", "Alice question 4", "Alice answer 4");
            pushActorLoop(5, 500, "tg:101", "alice", "Alice question 5", "Alice answer 5");
            pushActorLoop(6, 600, "tg:101", "alice", "Alice question 6", "Alice answer 6");

            const updates: SessionUpdate[] = [];
            const stream = createWebSocketStream(h.wsUrl, { WebSocket: WsConstructor });
            const app = createAcpClient().onNotification(methods.client.session.update, ({ params }) => {
                updates.push(params.update);
            });

            await app.connectWith(stream, async (conn) => {
                await conn.initialized;

                // 1. Reject unprefixed custom type, malformed cursorId, unknown coordinate, and invalid projection with -32602
                await assert.rejects(
                    () =>
                        Promise.resolve(
                            Reflect.apply(conn.request, conn, [
                                methods.agent.session.resume,
                                {
                                    sessionId: "1#session1",
                                    cwd: "/workspace/alpha",
                                    replayFrom: { type: "cursor", cursorId: "after:5/1/3" },
                                },
                            ]),
                        ),
                    (err: { code?: number }) => err.code === -32602,
                );
                await assert.rejects(
                    () =>
                        conn.request(methods.agent.session.resume, {
                            sessionId: "1#session1",
                            cwd: "/workspace/alpha",
                            replayFrom: { type: "_plurnk_cursor", cursorId: "invalid" },
                        }),
                    (err: { code?: number }) => err.code === -32602,
                );
                await assert.rejects(
                    () =>
                        conn.request(methods.agent.session.resume, {
                            sessionId: "1#session1",
                            cwd: "/workspace/alpha",
                            replayFrom: { type: "_plurnk_cursor", cursorId: "after:99/1/1" },
                        }),
                    (err: { code?: number }) => err.code === -32602,
                );
                await assert.rejects(
                    () =>
                        conn.request(methods.agent.session.resume, {
                            sessionId: "1#session1",
                            cwd: "/workspace/alpha",
                            replayFrom: { type: "start" },
                            _meta: { plurnk: { projection: "invalid" } },
                        }),
                    (err: { code?: number }) => err.code === -32602,
                );

                // 2. Incremental resume from after:5/1/3 with projection: "messages" replays only loop 6 chat messages + replay_complete
                updates.length = 0;
                await conn.request(methods.agent.session.resume, {
                    sessionId: "1#session1",
                    cwd: "/workspace/alpha",
                    replayFrom: { type: "_plurnk_cursor", cursorId: "after:5/1/3" },
                    _meta: { plurnk: { projection: "messages" } },
                });
                const replayCompleteIdx = updates.findIndex((u) => u.sessionUpdate === "replay_complete");
                assert.ok(replayCompleteIdx >= 0, "replay_complete emitted for _plurnk_cursor");
                const replayedFrames = updates.slice(0, replayCompleteIdx);
                assert.deepEqual(
                    replayedFrames.map((u) => u.sessionUpdate),
                    ["user_message", "user_message_chunk", "agent_message", "agent_message_chunk"],
                    "projection: messages omits tool_call_update, plan_update, and cursor_update",
                );
                const textOf = (u: SessionUpdate | undefined): string => {
                    const c = (u as { content?: { type?: string; text?: string } } | undefined)?.content;
                    return c?.type === "text" && typeof c.text === "string" ? c.text : "";
                };
                assert.equal(textOf(replayedFrames[1]), "Alice question 6");
                assert.equal(textOf(replayedFrames[3]), "Alice answer 6");

                // 3. Incremental resume from before:6/1/3 includes 6/1/3 itself
                updates.length = 0;
                await conn.request(methods.agent.session.resume, {
                    sessionId: "1#session1",
                    cwd: "/workspace/alpha",
                    replayFrom: { type: "_plurnk_cursor", cursorId: "before:6/1/3" },
                    _meta: { plurnk: { projection: "messages" } },
                });
                const beforeCompleteIdx = updates.findIndex((u) => u.sessionUpdate === "replay_complete");
                const beforeFrames = updates.slice(0, beforeCompleteIdx);
                assert.deepEqual(beforeFrames.map((u) => u.sessionUpdate), ["agent_message", "agent_message_chunk"]);
                assert.equal(textOf(beforeFrames[1]), "Alice answer 6");
            });

            // 4. HTTP GET /messages query validation + ?afterCursor + ?actor + ?projection=messages + ?limit
            assert.equal((await fetch(`${h.baseUrl}/1/1/messages?projection=bogus`)).status, 400);
            assert.equal((await fetch(`${h.baseUrl}/1/1/messages?afterCursor=bogus`)).status, 400);
            assert.equal((await fetch(`${h.baseUrl}/1/1/messages?actor=`)).status, 400);
            assert.equal((await fetch(`${h.baseUrl}/1/1/messages?limit=0`)).status, 400);

            const deltaRes = await fetch(
                `${h.baseUrl}/1/1/messages?afterCursor=${encodeURIComponent("after:5/1/3")}&projection=messages`,
            );
            assert.equal(deltaRes.status, 200);
            const deltaBody = (await deltaRes.json()) as { updates: SessionUpdate[] };
            assert.deepEqual(
                deltaBody.updates.map((u) => u.sessionUpdate),
                ["user_message_chunk", "agent_message_chunk"],
            );

            // Bob is 4 Alice loops behind the global window, yet ?actor=tg:201&projection=messages&limit=1 finds Bob's loop 2 immediately!
            const bobPage1Res = await fetch(
                `${h.baseUrl}/1/1/messages?actor=${encodeURIComponent("tg:201")}&projection=messages&limit=1`,
            );
            assert.equal(bobPage1Res.status, 200);
            const bobPage1 = (await bobPage1Res.json()) as {
                updates: SessionUpdate[];
                history: { older?: string; newer?: string };
            };
            assert.deepEqual(
                bobPage1.updates.map((u) => (u as { content?: { text?: string } }).content?.text),
                ["Bob question 2", "Bob answer 2"],
            );
            const olderUrl = bobPage1.history.older ?? "";
            assert.ok(olderUrl.includes("actor=tg%3A201"));
            assert.ok(olderUrl.includes("projection=messages"));
            assert.ok(olderUrl.includes("limit=1"));

            const bobPage2Res = await fetch(olderUrl);
            assert.equal(bobPage2Res.status, 200);
            const bobPage2 = (await bobPage2Res.json()) as {
                updates: SessionUpdate[];
                history: { older?: string; newer?: string };
            };
            assert.deepEqual(
                bobPage2.updates.map((u) => (u as { content?: { text?: string } }).content?.text),
                ["Bob question 1", "Bob answer 1"],
            );
            assert.equal(bobPage2.history.older, undefined);
            assert.ok(typeof bobPage2.history.newer === "string");
        } finally {
            await h.close();
        }
    });

    test("{§acp-plurnk-metadata} {§acp-http-authorization}: session/prompt validates _meta.plurnk.outputSchema and projects _meta.plurnk.data on agent_message_chunk", async () => {
        const h = await createHarness();
        try {
            const updates: SessionUpdate[] = [];
            const app = createAcpClient().onNotification(methods.client.session.update, async (ctx) => {
                updates.push(ctx.params.update);
            });
            const stream = createWebSocketStream(h.wsUrl, { WebSocket: WsConstructor });
            await app.connectWith(stream, async (conn) => {
                await conn.request(methods.agent.session.resume, {
                    sessionId: "1#session1",
                    cwd: "/workspace/alpha",
                });

                await assert.rejects(
                    () =>
                        conn.request(methods.agent.session.prompt, {
                            sessionId: "1#session1",
                            prompt: [{ type: "text", text: "invalid schema" }],
                            _meta: { plurnk: { outputSchema: { type: "not-a-type" } } },
                        }),
                    (err: unknown) => isRecord(err) && err.code === -32602,
                );

                await assert.rejects(
                    () =>
                        conn.request(methods.agent.session.prompt, {
                            sessionId: "1#session1",
                            prompt: [{ type: "text", text: "reply false with schema" }],
                            _meta: { plurnk: { reply: false, outputSchema: { type: "object" } } },
                        }),
                    (err: unknown) => isRecord(err) && err.code === -32602,
                );
                assert.equal(h.port.runLoopCalls.length, 0);

                const outputSchema = {
                    type: "object",
                    additionalProperties: false,
                    required: ["echoed"],
                    properties: { echoed: { type: "string" } },
                };
                updates.length = 0;
                await conn.request(methods.agent.session.prompt, {
                    sessionId: "1#session1",
                    prompt: [{ type: "text", text: "structured-ping" }],
                    _meta: { plurnk: { outputSchema } },
                });
                await waitFor(() =>
                    updates.some((u) => u.sessionUpdate === "state_update" && "state" in u && u.state === "idle"),
                );
                assert.deepEqual(h.port.runLoopCalls[0]?.outputSchema, outputSchema);
                const agentMsg = updates.find((u) => u.sessionUpdate === "agent_message_chunk");
                assert.ok(agentMsg && "_meta" in agentMsg && isRecord(agentMsg._meta) && isRecord(agentMsg._meta.plurnk));
                assert.deepEqual(agentMsg._meta.plurnk.data, { echoed: "structured-ping" });
            });
        } finally {
            await h.close();
        }
    });

    test("{§acp-plurnk-metadata} {§acp-http-authorization}: session/prompt extracts W3C traceparent and tracestate across HTTP headers, WebSocket upgrade, and _meta overrides", async () => {
        const h = await createHarness({
            env: { PLURNK_ACP_ALLOW_ORIGIN: "https://app.example.test" },
        });
        try {
            const preflight = await fetch(h.baseUrl, {
                method: "OPTIONS",
                headers: { origin: "https://app.example.test" },
            });
            assert.equal(preflight.status, 204);
            const allowHeaders = preflight.headers.get("access-control-allow-headers") ?? "";
            assert.match(allowHeaders, /\btraceparent\b/i);
            assert.match(allowHeaders, /\btracestate\b/i);

            const httpTp = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";
            const httpStream = createHttpStream(h.baseUrl, {
                headers: {
                    traceparent: httpTp,
                    tracestate: "vendor=http",
                },
            });
            await createAcpClient().connectWith(httpStream, async (conn) => {
                await conn.request(methods.agent.session.resume, {
                    sessionId: "1#session1",
                    cwd: "/workspace/alpha",
                });
                await conn.request(methods.agent.session.prompt, {
                    sessionId: "1#session1",
                    prompt: [{ type: "text", text: "http-traced" }],
                });
            });
            assert.deepEqual(h.port.runLoopCalls[0]?.traceContext, {
                traceparent: httpTp,
                tracestate: "vendor=http",
            });

            const wsTp = "00-11111111111111111111111111111111-2222222222222222-01";
            class TracedWebSocket extends WebSocket {
                constructor(address: string | URL, protocols?: string | string[]) {
                    super(address, protocols, {
                        headers: {
                            traceparent: wsTp,
                            tracestate: "ws=upgrade",
                        },
                    });
                }
            }
            const wsStream = createWebSocketStream(h.wsUrl, {
                WebSocket: TracedWebSocket as unknown as WebSocketConstructor,
            });
            await createAcpClient().connectWith(wsStream, async (conn) => {
                await conn.request(methods.agent.session.resume, {
                    sessionId: "1#session1",
                    cwd: "/workspace/alpha",
                });
                await conn.request(methods.agent.session.prompt, {
                    sessionId: "1#session1",
                    prompt: [{ type: "text", text: "ws-upgrade-default" }],
                });

                const metaTp = "00-33333333333333333333333333333333-4444444444444444-01";
                await conn.request(methods.agent.session.prompt, {
                    sessionId: "1#session1",
                    prompt: [{ type: "text", text: "ws-meta-override" }],
                    _meta: { traceparent: metaTp, tracestate: "meta=top" },
                });

                const plurnkMetaTp = "00-55555555555555555555555555555555-6666666666666666-00";
                await conn.request(methods.agent.session.prompt, {
                    sessionId: "1#session1",
                    prompt: [{ type: "text", text: "ws-plurnk-meta-override" }],
                    _meta: { plurnk: { traceparent: plurnkMetaTp } },
                });
            });
            assert.deepEqual(h.port.runLoopCalls[1]?.traceContext, {
                traceparent: wsTp,
                tracestate: "ws=upgrade",
            });
            assert.deepEqual(h.port.runLoopCalls[2]?.traceContext, {
                traceparent: "00-33333333333333333333333333333333-4444444444444444-01",
                tracestate: "meta=top",
            });
            assert.deepEqual(h.port.runLoopCalls[3]?.traceContext, {
                traceparent: "00-55555555555555555555555555555555-6666666666666666-00",
            });

            const plainStream = createWebSocketStream(h.wsUrl, { WebSocket: WsConstructor });
            await createAcpClient().connectWith(plainStream, async (conn) => {
                await conn.request(methods.agent.session.resume, {
                    sessionId: "1#session1",
                    cwd: "/workspace/alpha",
                });
                await conn.request(methods.agent.session.prompt, {
                    sessionId: "1#session1",
                    prompt: [{ type: "text", text: "malformed-traceparent" }],
                    _meta: { traceparent: "00-00000000000000000000000000000000-0000000000000000-01" },
                });
            });
            assert.equal(h.port.runLoopCalls[4]?.prompt, "malformed-traceparent");
            assert.equal(h.port.runLoopCalls[4]?.traceContext, undefined);
        } finally {
            await h.close();
        }
    });

    test("{§acp-daemon-client} {§acp-session-owner} {§acp-history-window} {§acp-overview} {§acp-action-binding} {§acp-http-authorization}: ACP TCK v2 conformance for idempotencyKey, unknown/closed sessions, validation, subagent guards, and close/archive/delete cancellation (#667)", async () => {
        const h = await createHarness();
        try {
            // Seed a delegated `work` subagent child under `session1`
            h.port.sessions.push({
                id: 99,
                workspaceId: 1,
                name: "subworker",
                parentSessionId: 1,
                origin: "model",
                kind: "work",
                lifecycle: "idle",
                archivedAt: null,
                createdAt: new Date().toISOString(),
                owner: "acp://operator",
            });
            h.port.logs.push(
                makeLogEntry({
                    id: 1,
                    sessionId: 1,
                    loopId: 1,
                    loopSeq: 1,
                    turnId: 1,
                    turnSeq: 1,
                    sequence: 1,
                    origin: "_plurnk",
                    op: "send",
                    source: "acp://operator/sessions/1%23session1/messages/replay-msg-1",
                    pathname: "message://session1/operator_00",
                    attrs: { kind: "message", body: "Delegate work" },
                    rx: { status: 200, content: "Delegate work", mimetype: "text/plain" },
                }),
                makeLogEntry({
                    id: 2,
                    sessionId: 1,
                    loopId: 1,
                    loopSeq: 1,
                    turnId: 1,
                    turnSeq: 1,
                    sequence: 2,
                    origin: "model",
                    op: "work",
                    pathname: "session://subworker",
                    tx: "Do background task",
                    rx: { status: 200, session: "subworker" },
                    attrs: { session: "subworker" },
                }),
            );

            const updates: Array<{ sessionId: string; update: SessionUpdate }> = [];
            const stream1 = createWebSocketStream(h.wsUrl, { WebSocket: WsConstructor });
            const app1 = createAcpClient().onNotification(methods.client.session.update, ({ params }) => {
                updates.push({ sessionId: params.sessionId, update: params.update });
            });

            let recordedMessageId = "";
            await app1.connectWith(stream1, async (ctx) => {
                await ctx.initialized;

                // 1. Relative cwd & relative additionalDirectories rejected with -32602
                await assert.rejects(
                    () => ctx.request(methods.agent.session.new, { cwd: "relative/dir" }),
                    (err: unknown) => isRecord(err) && err.code === -32602,
                );
                await assert.rejects(
                    () =>
                        ctx.request(methods.agent.session.new, {
                            cwd: "/workspace/alpha",
                            additionalDirectories: ["relative/extra"],
                        }),
                    (err: unknown) => isRecord(err) && err.code === -32602,
                );

                // 2. session/list rejects cursor & relative cwd (-32602), and hides `work` subagents without _meta.plurnk
                await assert.rejects(
                    () => ctx.request(methods.agent.session.list, { cursor: "never-issued" }),
                    (err: unknown) => isRecord(err) && err.code === -32602,
                );
                await assert.rejects(
                    () => ctx.request(methods.agent.session.list, { cwd: "relative/dir" }),
                    (err: unknown) => isRecord(err) && err.code === -32602,
                );
                const plainList = await ctx.request(methods.agent.session.list, { cwd: "/workspace/alpha" });
                assert.ok(!plainList.sessions.some((s) => s.sessionId === "1#subworker"));
                const overviewList = await ctx.request(methods.agent.session.list, {
                    cwd: "/workspace/alpha",
                    _meta: { plurnk: { limit: 50 } },
                });
                assert.ok(overviewList.sessions.some((s) => s.sessionId === "1#subworker"));

                // 3. Subagent `work` child rejects fork, close, delete with -32602; unknown delete succeeds silently {}
                await assert.rejects(
                    () => ctx.request(methods.agent.session.fork, { sessionId: "1#subworker", cwd: "/workspace/alpha" }),
                    (err: unknown) => isRecord(err) && err.code === -32602,
                );
                await assert.rejects(
                    () => ctx.request(methods.agent.session.close, { sessionId: "1#subworker" }),
                    (err: unknown) => isRecord(err) && err.code === -32602,
                );
                await assert.rejects(
                    () => ctx.request(methods.agent.session.delete, { sessionId: "1#subworker" }),
                    (err: unknown) => isRecord(err) && err.code === -32602,
                );
                assert.deepEqual(
                    await ctx.request(methods.agent.session.delete, { sessionId: "tck-never-created" }),
                    {},
                );

                // 4. Unknown session on prompt returns -32002 with data.sessionId without auto-creating
                await assert.rejects(
                    () =>
                        ctx.request(methods.agent.session.prompt, {
                            sessionId: "tck-never-created",
                            prompt: [{ type: "text", text: "nope" }],
                        }),
                    (err: unknown) =>
                        isRecord(err) &&
                        err.code === -32002 &&
                        isRecord(err.data) &&
                        err.data.sessionId === "tck-never-created",
                );

                // 5. session/resume emits whole-entity openers, per-child replay_complete, and session_info_update
                updates.length = 0;
                await ctx.request(methods.agent.session.resume, {
                    sessionId: "1#session1",
                    cwd: "/workspace/alpha",
                    replayFrom: { type: "start" },
                });
                assert.ok(
                    updates.some((u) => u.sessionId === "1#session1" && u.update.sessionUpdate === "user_message"),
                    "replayed user_message_chunk preceded by whole-entity user_message",
                );
                assert.ok(
                    updates.some((u) => u.sessionId === "1#subworker" && u.update.sessionUpdate === "replay_complete"),
                    "announced child receives its own replay_complete",
                );
                assert.ok(
                    updates.some((u) => u.sessionId === "1#session1" && u.update.sessionUpdate === "session_info_update"),
                    "session/resume emits session_info_update before responding",
                );

                // 6. Unknown prompt content block rejected with -32602 without insertion
                const callsBeforeUnknown = h.port.runLoopCalls.length;
                await assert.rejects(
                    () =>
                        ctx.request(methods.agent.session.prompt, {
                            sessionId: "1#session1",
                            prompt: [{ type: "_tck_unknown" } as unknown as { type: "text"; text: string }],
                        }),
                    (err: unknown) => isRecord(err) && err.code === -32602,
                );
                assert.equal(h.port.runLoopCalls.length, callsBeforeUnknown);

                // 7. set_config_option validates value type & choice with -32602
                await assert.rejects(
                    () =>
                        ctx.request(methods.agent.session.setConfigOption, {
                            sessionId: "1#session1",
                            configId: "model",
                            type: "boolean",
                            value: true,
                        } as never),
                    (err: unknown) => isRecord(err) && err.code === -32602,
                );

                // 8. idempotencyKey deduplicates retries and rejects mismatched prompts without overwriting
                const first = await ctx.request(methods.agent.session.prompt, {
                    sessionId: "1#session1",
                    idempotencyKey: "idem-key-1",
                    prompt: [{ type: "text", text: "Idempotent hello" }],
                });
                recordedMessageId = first.messageId;
                const retry = await ctx.request(methods.agent.session.prompt, {
                    sessionId: "1#session1",
                    idempotencyKey: "idem-key-1",
                    prompt: [{ type: "text", text: "Idempotent hello" }],
                });
                assert.equal(retry.messageId, recordedMessageId);
                await assert.rejects(
                    () =>
                        ctx.request(methods.agent.session.prompt, {
                            sessionId: "1#session1",
                            idempotencyKey: "idem-key-1",
                            prompt: [{ type: "text", text: "Different payload" }],
                        }),
                    (err: unknown) => isRecord(err) && err.code === -32602,
                );
                const retryAfterMismatch = await ctx.request(methods.agent.session.prompt, {
                    sessionId: "1#session1",
                    idempotencyKey: "idem-key-1",
                    prompt: [{ type: "text", text: "Idempotent hello" }],
                });
                assert.equal(retryAfterMismatch.messageId, recordedMessageId);

                // 9. session/close cancels active foreground work (idle cancelled before response) and blocks subsequent prompts
                updates.length = 0;
                const origRunLoop = h.port.runLoop.bind(h.port);
                h.port.runLoop = async () => ({ status: 200, action: "enqueued_new_loop" as const, sessionId: 1, loopId: 77 });
                try {
                    await ctx.request(methods.agent.session.prompt, {
                        sessionId: "1#session1",
                        prompt: [{ type: "text", text: "Long running turn" }],
                    });
                    await ctx.request(methods.agent.session.close, { sessionId: "1#session1" });
                    assert.ok(
                        updates.some(
                            (u) =>
                                u.sessionId === "1#session1" &&
                                u.update.sessionUpdate === "state_update" &&
                                u.update.state === "idle" &&
                                "stopReason" in u.update &&
                                u.update.stopReason === "cancelled",
                        ),
                        "session/close emits idle state_update(cancelled) before responding",
                    );
                    await assert.rejects(
                        () =>
                            ctx.request(methods.agent.session.prompt, {
                                sessionId: "1#session1",
                                prompt: [{ type: "text", text: "After close" }],
                            }),
                        (err: unknown) =>
                            isRecord(err) &&
                            err.code === -32002 &&
                            isRecord(err.data) &&
                            err.data.sessionId === "1#session1",
                    );
                } finally {
                    h.port.runLoop = origRunLoop;
                }
            });

            // 10. idempotencyKey survives reconnect across connections
            const stream2 = createWebSocketStream(h.wsUrl, { WebSocket: WsConstructor });
            await createAcpClient().connectWith(stream2, async (ctx) => {
                await ctx.request(methods.agent.session.resume, {
                    sessionId: "1#session1",
                    cwd: "/workspace/alpha",
                });
                const acrossReconnect = await ctx.request(methods.agent.session.prompt, {
                    sessionId: "1#session1",
                    idempotencyKey: "idem-key-1",
                    prompt: [{ type: "text", text: "Idempotent hello" }],
                });
                assert.equal(acrossReconnect.messageId, recordedMessageId);
            });
        } finally {
            await h.close();
        }
    });
});
