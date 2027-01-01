import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
    methods,
    SessionConfigOption,
    SessionUpdate,
    type CreateElicitationRequest,
    type CreateElicitationResponse,
    type RequestPermissionRequest,
    type RequestPermissionResponse,
} from "@agentclientprotocol/sdk/experimental/v2/unstable";
import { createWebSocketStream } from "@agentclientprotocol/sdk/experimental/ws-client";
import {
    Problems,
    Validator,
    isRecord,
    type AcpDiscovery,
    type ClientInteractionProjection,
    type ProposalProjection,
} from "@plurnk/plurnk-contracts";
import {
    WsConstructor,
    createAcpClient,
    createHarness,
    makeLogEntry,
    waitFor,
} from "../test/harness.ts";

describe("{§acp-action-binding} plurnk-acp actions & options", { concurrency: true }, () => {
    test("{§acp-action-binding} {§acp-status-descendants}: session/set_config_option, config_option_update, and providers/list", async () => {
        const h = await createHarness();
        try {
            const updates: SessionUpdate[] = [];
            const stream = createWebSocketStream(h.wsUrl, { WebSocket: WsConstructor });
            const app = createAcpClient().onNotification(methods.client.session.update, ({ params }) => {
                updates.push(params.update);
            });
            await app.connectWith(stream, async (ctx) => {
                const session = await ctx.request(methods.agent.session.new, {
                    cwd: "/workspace/alpha",
                });
                const plurnkMeta = (
                    session._meta as
                        | { plurnk?: { workspace?: { name?: string }; providers?: Array<{ alias?: string }> } }
                        | undefined
                )?.plurnk;
                assert.equal(plurnkMeta?.workspace?.name, "alpha");
                assert.equal(plurnkMeta?.providers?.[0]?.alias, "fast");

                const providers = await ctx.request(methods.agent.providers.list, {});
                assert.ok(providers.providers.length > 0);
                assert.equal(providers.providers[0]?.current?.apiType, "mocktest");
                assert.equal(providers.providers[0]?.current?.baseUrl, "plurnk://mocktest/mock-v1");

                let mcpEnabled = true;
                let skillEnabled = true;
                const origListActions = h.port.listModuleActions.bind(h.port);
                const origInvokeAction = h.port.invokeModuleAction.bind(h.port);
                h.port.listModuleActions = () => [
                    ...origListActions(),
                    {
                        name: "workspace.mcp.enable",
                        scope: "workspace",
                        inputSchema: { type: "object", properties: { alias: { type: "string" } } },
                        outputSchema: { type: "object" },
                    },
                    {
                        name: "workspace.mcp.disable",
                        scope: "workspace",
                        inputSchema: { type: "object", properties: { alias: { type: "string" } } },
                        outputSchema: { type: "object" },
                    },
                    {
                        name: "workspace.skills.list",
                        scope: "workspace",
                        inputSchema: { type: "object" },
                        outputSchema: { type: "object" },
                    },
                    {
                        name: "workspace.skills.enable",
                        scope: "workspace",
                        inputSchema: { type: "object", properties: { alias: { type: "string" } } },
                        outputSchema: { type: "object" },
                    },
                    {
                        name: "workspace.skills.disable",
                        scope: "workspace",
                        inputSchema: { type: "object", properties: { alias: { type: "string" } } },
                        outputSchema: { type: "object" },
                    },
                ];
                h.port.invokeModuleAction = async (name, params, context) => {
                    if (name === "workspace.mcp.list") {
                        return {
                            definitions: [
                                {
                                    alias: "git-srv",
                                    state: mcpEnabled ? "active" : "disabled",
                                    detail: {
                                        tools: ["diff_head", "commit_log"],
                                        promptDefinitions: [
                                            {
                                                name: "review",
                                                description: "Review git diff",
                                                arguments: [{ name: "branch", required: true }],
                                            },
                                        ],
                                    },
                                },
                            ],
                        };
                    }
                    if (name === "workspace.skills.list") {
                        return {
                            definitions: [
                                {
                                    alias: "triage",
                                    state: skillEnabled ? "active" : "disabled",
                                    provenance: {
                                        kind: "file",
                                        source: "/workspace/alpha/skills/triage/SKILL.md",
                                    },
                                    detail: {
                                        description: "Triage repository issues",
                                    },
                                },
                                {
                                    alias: "mcp",
                                    state: skillEnabled ? "active" : "disabled",
                                    provenance: {
                                        kind: "provided",
                                        source: "@plurnk/plurnk-meta",
                                    },
                                    detail: {
                                        description: "Colliding built-in skill",
                                    },
                                },
                            ],
                        };
                    }
                    if (name === "workspace.mcp.disable") {
                        mcpEnabled = false;
                        return {};
                    }
                    if (name === "workspace.mcp.enable") {
                        mcpEnabled = true;
                        return {};
                    }
                    if (name === "workspace.skills.disable") {
                        skillEnabled = false;
                        return {};
                    }
                    if (name === "workspace.skills.enable") {
                        skillEnabled = true;
                        return {};
                    }
                    return await origInvokeAction(name, params, context);
                };

                try {
                    const toggledMcp = await ctx.request(methods.agent.session.setConfigOption, {
                        sessionId: session.sessionId,
                        configId: "mcp:git-srv",
                        type: "boolean",
                        value: false,
                    });
                    const mcpOpt = toggledMcp.configOptions.find((c) => c.configId === "mcp:git-srv");
                    assert.equal(mcpOpt?.type, "boolean");
                    assert.equal(mcpOpt?.currentValue, false);
                    assert.deepEqual((mcpOpt?._meta as { plurnk?: unknown } | undefined)?.plurnk, {
                        state: "disabled",
                        tools: ["diff_head", "commit_log"],
                    });

                    await ctx.request(methods.agent.session.setConfigOption, {
                        sessionId: session.sessionId,
                        configId: "mcp:git-srv",
                        type: "boolean",
                        value: true,
                    });
                    await waitFor(
                        () => updates.filter((u) => u.sessionUpdate === "available_commands_update").length >= 2,
                    );
                    const cmdUpdates = updates.filter(
                        (u): u is Extract<SessionUpdate, { sessionUpdate: "available_commands_update" }> =>
                            u.sessionUpdate === "available_commands_update",
                    );
                    assert.ok(cmdUpdates.length >= 2);
                    const latestCmds = cmdUpdates.at(-1)?.availableCommands ?? [];
                    assert.ok(
                        latestCmds.some(
                            (c) =>
                                c.type === "skill" &&
                                c.name === "triage" &&
                                c.description === "Triage repository issues" &&
                                c.path === "/workspace/alpha/skills/triage/SKILL.md",
                        ),
                    );
                    assert.ok(
                        latestCmds.some(
                            (c) =>
                                c.type === "skill" &&
                                c.name === "skill:mcp" &&
                                c.description === "Colliding built-in skill" &&
                                c.path === undefined,
                        ),
                    );
                    assert.ok(
                        latestCmds.some(
                            (c) =>
                                c.type === "command" &&
                                c.name === "git-srv:review" &&
                                c.description === "Review git diff" &&
                                typeof c.input === "object" &&
                                c.input !== null &&
                                "hint" in c.input &&
                                c.input.hint === "branch=<value>",
                        ),
                    );

                    // Clients that omit session.commands.skill receive commands only, never skill entries
                    const legacyUpdates: SessionUpdate[] = [];
                    const legacyStream = createWebSocketStream(h.wsUrl, { WebSocket: WsConstructor });
                    const legacyApp = createAcpClient({}).onNotification(
                        methods.client.session.update,
                        ({ params }) => {
                            legacyUpdates.push(params.update);
                        },
                    );
                    await legacyApp.connectWith(legacyStream, async (legacyCtx) => {
                        const legacyOpts = await legacyCtx.request(methods.agent.session.options, {
                            cwd: "/workspace/alpha",
                            sessionId: session.sessionId,
                        });
                        assert.ok(legacyOpts.availableCommands?.every((c) => c.type !== "skill"));
                        const legacyResumed = await legacyCtx.request(methods.agent.session.resume, {
                            sessionId: session.sessionId,
                            cwd: "/workspace/alpha",
                        });
                        assert.ok(legacyResumed.availableCommands?.every((c) => c.type !== "skill"));
                        await ctx.request(methods.agent.session.setConfigOption, {
                            sessionId: session.sessionId,
                            configId: "skills:triage",
                            type: "boolean",
                            value: true,
                        });
                        await waitFor(() =>
                            legacyUpdates.some((u) => u.sessionUpdate === "available_commands_update"),
                        );
                        const legacyCmdUpdate = legacyUpdates.find(
                            (u): u is Extract<SessionUpdate, { sessionUpdate: "available_commands_update" }> =>
                                u.sessionUpdate === "available_commands_update",
                        );
                        assert.ok(legacyCmdUpdate?.availableCommands.every((c) => c.type !== "skill"));
                    });
                } finally {
                    h.port.listModuleActions = origListActions;
                    h.port.invokeModuleAction = origInvokeAction;
                }

                const updatedModel = await ctx.request(methods.agent.session.setConfigOption, {
                    sessionId: session.sessionId,
                    configId: "model",
                    type: "id",
                    value: "mocktest/mock-v1",
                });
                assert.ok(updatedModel.configOptions.some((c) => c.configId === "model"));

                const updatedEffort = await ctx.request(methods.agent.session.setConfigOption, {
                    sessionId: session.sessionId,
                    configId: "thought_level",
                    type: "id",
                    value: "high",
                });
                assert.ok(updatedEffort.configOptions.some((c) => c.configId === "thought_level"));
                assert.ok(updates.some((u) => u.sessionUpdate === "config_option_update"));

                // Zero-alias / unselected model still preserves `configId: "model"` across ACP v2 (.min(1) select options)
                const origListProviders = h.port.listProviders.bind(h.port);
                const origReadSessionModel = h.port.readSessionModel.bind(h.port);
                h.port.listProviders = () => ({ aliases: [] });
                h.port.readSessionModel = async () => ({ model: null, childModel: null });
                try {
                    const zeroAliasSession = await ctx.request(methods.agent.session.new, {
                        cwd: "/workspace/zero-alias",
                    });
                    const modelOpt = zeroAliasSession.configOptions?.find((c) => c.configId === "model");
                    assert.ok(modelOpt, "model configOption is preserved on zero-alias installs");
                    assert.equal(modelOpt.currentValue, "none");
                } finally {
                    h.port.listProviders = origListProviders;
                    h.port.readSessionModel = origReadSessionModel;
                }

                const boundSessionRow = h.port.sessions.find((s) => `1#${s.name}` === session.sessionId)!;
                const updatedAcceptMode = await ctx.request(methods.agent.session.setConfigOption, {
                    sessionId: session.sessionId,
                    configId: "mode",
                    type: "id",
                    value: "accept",
                });
                const acceptModeOption = updatedAcceptMode.configOptions.find((c) => c.configId === "mode");
                assert.equal(acceptModeOption?.currentValue, "accept");
                assert.deepEqual(
                    await h.port.readSessionProposalPolicy({ workspaceId: 1, sessionId: boundSessionRow.id }),
                    {
                        policy: "accept",
                        effective: "accept",
                    },
                );
                assert.deepEqual(await h.port.readWorkspaceProposalPolicy({ workspaceId: 1 }), {
                    policy: null,
                    effective: "review",
                });

                const updatedRejectMode = await ctx.request(methods.agent.session.setConfigOption, {
                    sessionId: session.sessionId,
                    configId: "mode",
                    type: "id",
                    value: "reject",
                });
                const rejectModeOption = updatedRejectMode.configOptions.find((c) => c.configId === "mode");
                assert.equal(rejectModeOption?.currentValue, "reject");
                assert.deepEqual(
                    await h.port.readSessionProposalPolicy({ workspaceId: 1, sessionId: boundSessionRow.id }),
                    {
                        policy: "reject",
                        effective: "reject",
                    },
                );

                const updatedReviewMode = await ctx.request(methods.agent.session.setConfigOption, {
                    sessionId: session.sessionId,
                    configId: "mode",
                    type: "id",
                    value: "review",
                });
                const reviewModeOption = updatedReviewMode.configOptions.find((c) => c.configId === "mode");
                assert.equal(reviewModeOption?.currentValue, "review");
                assert.deepEqual(
                    await h.port.readSessionProposalPolicy({ workspaceId: 1, sessionId: boundSessionRow.id }),
                    {
                        policy: "review",
                        effective: "review",
                    },
                );

                await assert.rejects(
                    () =>
                        ctx.request(methods.agent.session.setConfigOption, {
                            sessionId: session.sessionId,
                            configId: "mode",
                            type: "id",
                            value: "allow",
                        }),
                    (err: { code?: number }) => err.code === -32602,
                );

                const updatedChildModel = await ctx.request(methods.agent.session.setConfigOption, {
                    sessionId: session.sessionId,
                    configId: "child",
                    type: "id",
                    value: "fast",
                });
                const childModelOption = updatedChildModel.configOptions.find((c) => c.configId === "child");
                assert.equal(childModelOption?.currentValue, "mocktest/fast");
            });
        } finally {
            await h.close();
        }
    });

    test("{§acp-overview} {§acp-action-binding} {§contract-representations} {§acp-http-authorization}: session/list directory, slash commands, _plurnk/action, op.exec, session/rewind, and discovery contract", async () => {
        const h = await createHarness();
        try {
            const updates: SessionUpdate[] = [];
            const stream = createWebSocketStream(h.wsUrl, { WebSocket: WsConstructor });
            const app = createAcpClient().onNotification(methods.client.session.update, ({ params }) => {
                updates.push(params.update);
            });
            await app.connectWith(stream, async (ctx) => {
                const listed = await ctx.request(methods.agent.session.list, {});
                assert.ok(listed.sessions.length >= 1);
                const firstMeta = listed.sessions[0]?._meta as
                    | { plurnk?: { reply?: { body?: { url?: string } } } }
                    | undefined;
                assert.ok(firstMeta?.plurnk?.reply?.body?.url);

                const discovered = await ctx.request<AcpDiscovery>("_plurnk/action", {
                    kind: "discover",
                    params: {},
                });
                assert.equal(discovered.schemaVersion, 1);
                assert.equal("notifications" in discovered, false);
                assert.ok(discovered.actions["workspace.mcp.list"]);
                assert.equal(discovered.actions["op.parse"], undefined);
                Validator.assertAcpDiscovery(discovered);

                const loops = await ctx.request<{
                    items: Array<Record<string, unknown>>;
                    updates?: unknown[];
                }>("_plurnk/action", {
                    kind: "session.loops",
                    workspace: "alpha",
                    params: { loopSeq: 1 },
                });
                assert.ok(Array.isArray(loops.items));
                assert.deepEqual(loops.items[0], {
                    id: 1,
                    sequence: 1,
                    status: 200,
                    lifecycle: "completed",
                    source: "acp://operator/sessions/1%23session1/messages/msg-1",
                    opening: "Hello world",
                    continued: false,
                    claimedAt: "2026-10-25T00:00:00.000Z",
                    terminatedAt: "2026-10-25T00:00:01.000Z",
                });
                assert.ok(Array.isArray(loops.updates));

                const parsedOk = await ctx.request<{ results: Array<{ status: number }> }>("_plurnk/action", {
                    kind: "op.exec",
                    workspace: "alpha",
                    params: { text: "await plurnk.note({ text: \"remember this\" });\n" },
                });
                assert.ok(Array.isArray(parsedOk.results));
                assert.equal(parsedOk.results[0]?.status, 200);

                // op.exec waits for open runtime execution streams to conclude and returns settled stdout/stderr/exitCode/content
                const origDispatch = h.port.dispatchClientAction.bind(h.port);
                h.port.dispatchClientAction = async (req) => {
                    req.onLoop?.({ sessionId: 999, loopId: 77 });
                    const streamTarget = "exec:///sh/abcd1234";
                    h.port.logs.push(
                        makeLogEntry({
                            id: h.port.logs.length + 1,
                            sessionId: 999,
                            sessionName: "_plurnk",
                            loopId: 77,
                            loopSeq: 1,
                            turnId: 1,
                            turnSeq: 1,
                            sequence: 1,
                            origin: "client",
                            op: "sh",
                            scheme: "exec",
                            pathname: "/sh/abcd1234",
                            tx: {},
                            mimetypeTx: "application/json",
                            rx: { status: 200, outcome: "started" },
                            mimetypeRx: "application/json",
                            statusRx: 200,
                            attrs: { pathname: "/sh/abcd1234" },
                        }),
                    );
                    h.port.streams.push({
                        entryId: 1,
                        sessionId: 999,
                        target: streamTarget,
                        openedAt: "2026-10-25T00:00:00.000Z",
                        op: "sh",
                        channels: [],
                    });
                    setTimeout(() => {
                        h.port.entryContents.set(`${streamTarget}#stdout`, "streamed out\n");
                        h.port.entryContents.set(`${streamTarget}#stderr`, "streamed err\n");
                        const idx = h.port.streams.findIndex((s) => s.target === streamTarget);
                        if (idx >= 0) h.port.streams.splice(idx, 1);
                        h.port.emitEvent(1, "xyz.plurnk.stream.concluded", {
                            entryId: 1,
                            sessionId: 999,
                            target: streamTarget,
                            result: { status: 200, exitCode: 7 },
                        });
                    }, 15);
                    return [{ status: 200, outcome: "started" }];
                };
                try {
                    const streamedExec = await ctx.request<{
                        results: Array<{
                            status: number;
                            exitCode?: number;
                            resource?: string;
                            stdout?: string;
                            stderr?: string;
                            content?: string;
                        }>;
                    }>("_plurnk/action", {
                        kind: "op.exec",
                        workspace: "alpha",
                        params: { text: 'plurnk.sh({ command: "printf out" })' },
                    });
                    assert.equal(streamedExec.results[0]?.status, 200);
                    assert.equal(streamedExec.results[0]?.exitCode, 7);
                    assert.equal(streamedExec.results[0]?.resource, "exec:///sh/abcd1234");
                    assert.equal(streamedExec.results[0]?.stdout, "streamed out\n");
                    assert.equal(streamedExec.results[0]?.stderr, "streamed err\n");
                    assert.equal(streamedExec.results[0]?.content, "streamed out\nstreamed err\n");
                } finally {
                    h.port.dispatchClientAction = origDispatch;
                }

                const parsedBad = await ctx.request<{
                    results: Array<{ status: number; problem?: { type?: string; title?: string; status?: number; recovery?: string } }>;
                }>("_plurnk/action", {
                    kind: "op.exec",
                    workspace: "alpha",
                    params: { text: "INVALID_VERB ???\n" },
                });
                assert.ok(Array.isArray(parsedBad.results));
                assert.equal(parsedBad.results[0]?.status, 400);
                assert.equal(parsedBad.results[0]?.problem?.type, "https://problems.plurnk.xyz/acp/parse-failed");
                assert.equal(parsedBad.results[0]?.problem?.title, "Statement parse failed");
                assert.equal(parsedBad.results[0]?.problem?.status, 400);
                assert.equal(parsedBad.results[0]?.problem?.recovery, 'plurnk.read({ path: "file.txt" })');

                const slashRewind = await ctx.request(methods.agent.session.prompt, {
                    sessionId: "1#session1",
                    prompt: [{ type: "command", name: "rewind", input: "after:1/1/1" } as unknown as { type: "text"; text: string }],
                });
                assert.equal(typeof slashRewind.messageId, "string");

                const mcpList = await ctx.request<Record<string, unknown>>("_plurnk/action", {
                    kind: "workspace.mcp.list",
                    workspace: "alpha",
                    params: {},
                });
                assert.deepEqual(mcpList, { family: "mcp", definitions: [] });

                const windowedLogs = await ctx.request<{ entries: unknown[] }>("_plurnk/action", {
                    kind: "log.read",
                    workspace: "alpha",
                    params: { beforeLoopSeq: 3, afterLoopSeq: 1, lastLoops: 2 },
                });
                assert.ok(Array.isArray(windowedLogs.entries));

                await assert.rejects(
                    () => ctx.request("_plurnk/action", { kind: "no.such.action", params: {} }),
                    (err: unknown) =>
                        isRecord(err) &&
                        err.code === -32002 &&
                        err.message === "Unknown _plurnk/action kind 'no.such.action'." &&
                        isRecord(err.data) &&
                        err.data.type === "https://problems.plurnk.xyz/acp/unknown-action" &&
                        err.data.recovery === undefined,
                );
                await assert.rejects(
                    () =>
                        ctx.request("_plurnk/action", {
                            kind: "workspace.mcp.list",
                            workspace: "alpha",
                            params: { unexpectedField: 123 },
                        }),
                    /Action 'workspace\.mcp\.list' rejected parameters\. [^:]+: .+\./,
                );
                await assert.rejects(
                    () =>
                        ctx.request("_plurnk/action", {
                            kind: "ping",
                            params: { unexpectedField: 123 },
                        }),
                    /Action 'ping' rejected parameters\. [^:]+: .+\./,
                );
                assert.equal(discovered.actions.ping?.inputSchema.additionalProperties, false);
                assert.equal(discovered.actions["entry.read"]?.scope, "workspace");
                assert.equal(discovered.actions["entry.write"]?.scope, "workspace");
                assert.equal(discovered.actions["entry.find"]?.scope, "workspace");
                assert.deepEqual(discovered.actions["op.exec"]?.inputSchema.required, ["text"]);

                const updateAction = await ctx.request<{ catalog: { status: string }; service: { artifact: string } }>(
                    "_plurnk/action",
                    { kind: "service.update", params: {} },
                );
                assert.equal(updateAction.catalog.status, "updated");
                assert.equal(updateAction.service.artifact, "source");

                await ctx.request(methods.agent.session.resume, {
                    sessionId: "1#session1",
                    cwd: "/workspace/alpha",
                });
                await ctx.request(methods.agent.session.prompt, {
                    sessionId: "1#session1",
                    prompt: [{ type: "text", text: "/mcp list" }],
                });
                await assert.rejects(
                    () =>
                        ctx.request(methods.agent.session.prompt, {
                            sessionId: "1#session1",
                            prompt: [{ type: "text", text: "/env list" }],
                        }),
                    /Unknown _plurnk\/action kind 'session\.env\.list'\./,
                );
                await ctx.request(methods.agent.session.prompt, {
                    sessionId: "1#session1",
                    prompt: [{ type: "text", text: "/update" }],
                });
                await waitFor(() => updates.some((u) => u.sessionUpdate === "state_update" && u.state === "idle"));
                assert.ok(updates.some((u) => u.sessionUpdate === "state_update" && u.state === "idle"));

                // /share slash command optional [dest] and [--format sqlite|digest-tar|digest|atif] parity (#1858)
                const shareCalls: Array<Record<string, unknown>> = [];
                const origShareWorkspace = h.port.shareWorkspace.bind(h.port);
                h.port.shareWorkspace = async (req) => {
                    shareCalls.push({ ...req });
                    return { folder: req.folder || "/tmp/default-share" };
                };
                try {
                    for (const [slashText, expectedCall] of [
                        ["/share", { workspaceId: 1, folder: "", defaultFolder: true }],
                        ["/share /tmp/custom-share", { workspaceId: 1, folder: "/tmp/custom-share" }],
                        ["/share --format digest", { workspaceId: 1, folder: "", defaultFolder: true, format: "digest-tar" }],
                        ["/share /tmp/trace.json --format=atif", { workspaceId: 1, folder: "/tmp/trace.json", format: "atif" }],
                        ["/share --format sqlite /tmp/snap.db", { workspaceId: 1, folder: "/tmp/snap.db", format: "sqlite" }],
                    ] as const) {
                        await ctx.request(methods.agent.session.prompt, {
                            sessionId: "1#session1",
                            prompt: [{ type: "text", text: slashText }],
                        });
                        assert.deepEqual(shareCalls.at(-1), expectedCall, slashText);
                    }
                    for (const badShare of ["/share --format bogus", "/share --bogus", "/share /tmp/a /tmp/b"]) {
                        await assert.rejects(
                            () =>
                                ctx.request(methods.agent.session.prompt, {
                                    sessionId: "1#session1",
                                    prompt: [{ type: "text", text: badShare }],
                                }),
                            (err: { code?: number }) => err.code === -32602,
                            badShare,
                        );
                    }
                } finally {
                    h.port.shareWorkspace = origShareWorkspace;
                }

                // Pre-loop refusal in seam.runLoop must broadcast a terminal state_update: idle (stopReason: refusal) after running
                updates.length = 0;
                const origRunLoop = h.port.runLoop.bind(h.port);
                h.port.runLoop = async () => ({
                    action: "enqueued_new_loop",
                    loopId: 0,
                    status: 409,
                    problem: {
                        type: "https://problems.plurnk.xyz/daemon/provider/model-not-configured",
                        title: "Model not configured",
                        status: 409,
                        detail: "No model is selected for this session.",
                    },
                });
                try {
                    await assert.rejects(
                        () =>
                            ctx.request(methods.agent.session.prompt, {
                                sessionId: "1#session1",
                                prompt: [{ type: "text", text: "Fail pre-loop" }],
                            }),
                        /No model is selected for this session\./,
                    );
                    await waitFor(() =>
                        updates.some(
                            (u) =>
                                u.sessionUpdate === "state_update" &&
                                u.state === "idle" &&
                                u.stopReason === "refusal",
                        ),
                    );
                    const lastState = updates
                        .toReversed()
                        .find((u) => u.sessionUpdate === "state_update");
                    assert.equal(lastState?.sessionUpdate, "state_update");
                    assert.equal((lastState as Extract<SessionUpdate, { sessionUpdate: "state_update" }>).state, "idle");
                } finally {
                    h.port.runLoop = origRunLoop;
                }
            });
        } finally {
            await h.close();
        }
    });

    test("{§acp-daemon-client} {§acp-overview}: session/options is side-effect-free and session/new + session/resume apply initial configOptions (#1449)", async () => {
        const h = await createHarness();
        try {
            const updates: SessionUpdate[] = [];
            const stream = createWebSocketStream(h.wsUrl, { WebSocket: WsConstructor });
            const app = createAcpClient().onNotification(methods.client.session.update, ({ params }) => {
                updates.push(params.update);
            });
            await app.connectWith(stream, async (ctx) => {
                const init = await ctx.initialized;
                assert.deepEqual(init.response.capabilities?.session?.options, {});

                // 1. Non-absolute cwd / additionalDirectories fail -32602
                await assert.rejects(
                    () => ctx.request(methods.agent.session.options, { cwd: "relative/path" }),
                    (err: { code?: number }) => err.code === -32602,
                );
                await assert.rejects(
                    () =>
                        ctx.request(methods.agent.session.options, {
                            cwd: "/workspace/alpha",
                            additionalDirectories: ["relative/extra"],
                        }),
                    (err: { code?: number }) => err.code === -32602,
                );

                // 2. session/options on an uncreated cwd neither creates a workspace/session nor emits notifications
                const workspacesBefore = (await h.port.listWorkspaces()).length;
                const previewUncreated = await ctx.request(methods.agent.session.options, {
                    cwd: "/workspace/never-created",
                });
                assert.equal((await h.port.listWorkspaces()).length, workspacesBefore);
                assert.equal(updates.length, 0);
                assert.ok(
                    previewUncreated.configOptions?.some(
                        (c) =>
                            c.configId === "thought_level" &&
                            Array.isArray((c as { options?: unknown }).options) &&
                            ((c as { options: unknown[] }).options.length === 3),
                    ),
                );
                assert.ok((previewUncreated.availableCommands?.length ?? 0) > 0);

                // 3. Duplicate or malformed initial configOptions fail -32602 before creating a session
                await assert.rejects(
                    () =>
                        ctx.request(methods.agent.session.new, {
                            cwd: "/workspace/alpha",
                            configOptions: [
                                { configId: "mode", type: "id", value: "accept" },
                                { configId: "mode", type: "id", value: "reject" },
                            ],
                        }),
                    (err: { code?: number }) => err.code === -32602,
                );

                // 4. session/new applies valid initial configOptions in order, ignores unknown/mismatched/disallowed entries, and emits no config_option_update
                const created = await ctx.request(methods.agent.session.new, {
                    cwd: "/workspace/alpha",
                    configOptions: [
                        { configId: "unknown_opt", type: "id", value: "ignored" },
                        { configId: "child", type: "boolean", value: true },
                        { configId: "persona", type: "id", value: "not_a_persona" },
                        { configId: "thought_level", type: "id", value: "high" },
                        { configId: "mode", type: "id", value: "accept" },
                    ],
                });
                assert.equal(
                    created.configOptions?.find((c) => c.configId === "thought_level")?.currentValue,
                    "high",
                );
                const createdRow = h.port.sessions.find((s) => `1#${s.name}` === created.sessionId)!;
                assert.equal(created.configOptions?.find((c) => c.configId === "mode")?.currentValue, "accept");
                assert.deepEqual(
                    await h.port.readSessionProposalPolicy({ workspaceId: 1, sessionId: createdRow.id }),
                    {
                        policy: "accept",
                        effective: "accept",
                    },
                );
                assert.ok(!updates.some((u) => u.sessionUpdate === "config_option_update"));

                await ctx.request(methods.agent.session.close, { sessionId: created.sessionId });
                const savedStatus = await ctx.request(methods.agent.session.status, {
                    sessionId: created.sessionId,
                });
                assert.equal(savedStatus.status, "saved");

                // 5. session/options with sessionId returns stored options without opening the saved session
                const existingOpts = await ctx.request(methods.agent.session.options, {
                    cwd: "/workspace/alpha",
                    sessionId: created.sessionId,
                });
                assert.equal(
                    existingOpts.configOptions?.find((c) => c.configId === "thought_level")?.currentValue,
                    "high",
                );
                assert.equal(existingOpts.configOptions?.find((c) => c.configId === "mode")?.currentValue, "accept");
                const stillSaved = await ctx.request(methods.agent.session.status, {
                    sessionId: created.sessionId,
                });
                assert.equal(stillSaved.status, "saved");

                // 6. session/resume applies initial configOptions without emitting config_option_update on the requester, while notifying other active peers
                const peerObserverUpdates: SessionUpdate[] = [];
                const peerObserverStream = createWebSocketStream(h.wsUrl, { WebSocket: WsConstructor });
                const peerObserverApp = createAcpClient().onNotification(
                    methods.client.session.update,
                    ({ params }) => {
                        peerObserverUpdates.push(params.update);
                    },
                );
                await peerObserverApp.connectWith(peerObserverStream, async (observerCtx) => {
                    await observerCtx.request(methods.agent.session.resume, {
                        sessionId: created.sessionId,
                        cwd: "/workspace/alpha",
                    });
                    peerObserverUpdates.length = 0;
                    updates.length = 0;
                    const resumed = await ctx.request(methods.agent.session.resume, {
                        sessionId: created.sessionId,
                        cwd: "/workspace/alpha",
                        configOptions: [{ configId: "mode", type: "id", value: "reject" }],
                    });
                    assert.equal(resumed.configOptions?.find((c) => c.configId === "mode")?.currentValue, "reject");
                    assert.deepEqual(
                        await h.port.readSessionProposalPolicy({ workspaceId: 1, sessionId: createdRow.id }),
                        {
                            policy: "reject",
                            effective: "reject",
                        },
                    );
                    assert.ok(!updates.some((u) => u.sessionUpdate === "config_option_update"));
                    await waitFor(() =>
                        peerObserverUpdates.some((u) => u.sessionUpdate === "config_option_update"),
                    );
                    const crossPeerUpdate = peerObserverUpdates.find(
                        (u): u is Extract<SessionUpdate, { sessionUpdate: "config_option_update" }> =>
                            u.sessionUpdate === "config_option_update",
                    );
                    assert.equal(
                        crossPeerUpdate?.configOptions.find((c) => c.configId === "mode")?.currentValue,
                        "reject",
                    );
                });

                // 6b. session/fork applies initial configOptions without emitting config_option_update and rejects duplicate configId with -32602
                updates.length = 0;
                await assert.rejects(
                    () =>
                        ctx.request(methods.agent.session.fork, {
                            sessionId: created.sessionId,
                            cwd: "/workspace/alpha",
                            configOptions: [
                                { configId: "thought_level", type: "id", value: "low" },
                                { configId: "thought_level", type: "id", value: "high" },
                            ],
                        }),
                    (err: { code?: number }) => err.code === -32602,
                );
                const forkedWithOpts = await ctx.request(methods.agent.session.fork, {
                    sessionId: created.sessionId,
                    cwd: "/workspace/alpha",
                    configOptions: [
                        { configId: "thought_level", type: "id", value: "low" },
                        { configId: "mode", type: "id", value: "accept" },
                    ],
                });
                assert.equal(
                    forkedWithOpts.configOptions?.find((c) => c.configId === "thought_level")?.currentValue,
                    "low",
                );
                const forkedRow = h.port.sessions.find((s) => `1#${s.name}` === forkedWithOpts.sessionId)!;
                assert.equal(
                    forkedWithOpts.configOptions?.find((c) => c.configId === "mode")?.currentValue,
                    "accept",
                );
                assert.deepEqual(
                    await h.port.readSessionProposalPolicy({ workspaceId: 1, sessionId: forkedRow.id }),
                    {
                        policy: "accept",
                        effective: "accept",
                    },
                );
                assert.ok(!updates.some((u) => u.sessionUpdate === "config_option_update"));

                // 7. Unknown sessionId fails -32002
                await assert.rejects(
                    () =>
                        ctx.request(methods.agent.session.options, {
                            cwd: "/workspace/alpha",
                            sessionId: "1#no-such-session",
                        }),
                    (err: { code?: number }) => err.code === -32002,
                );
            });
        } finally {
            await h.close();
        }
    });

    test("{§acp-event-translation} {§acp-proposal-resolve} {§acp-action-binding}: xyz.plurnk.functionality.changed, xyz.plurnk.session.policy (with persona), runtime/telemetry, and external xyz.plurnk.loop.gate-settled push live updates across peers", async () => {
        const h = await createHarness();
        try {
            let discoveredSkills = [{ alias: "audit", state: "active", detail: { description: "Audit code" } }];
            let discoveredPersonas = [
                {
                    name: "reviewer",
                    description: "Security reviewer",
                    body: "Review code.",
                    source: "/workspace/alpha/.agents/personas/reviewer.md",
                },
            ];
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
                {
                    name: "workspace.personas.list",
                    scope: "workspace",
                    inputSchema: { type: "object" },
                    outputSchema: { type: "object" },
                },
            ];
            h.port.invokeModuleAction = async (name, params, context) => {
                if (name === "workspace.skills.list") {
                    return { definitions: discoveredSkills };
                }
                if (name === "workspace.personas.list") {
                    return {
                        definitions: discoveredPersonas.map((p) => ({
                            alias: p.name,
                            state: "active",
                            enabled: true,
                        })),
                    };
                }
                return await origInvokeAction(name, params, context);
            };
            h.port.listPersonas = async () => discoveredPersonas;

            const peer1Updates: Array<{ sessionId: string; update: SessionUpdate }> = [];
            const peer2Updates: Array<{ sessionId: string; update: SessionUpdate }> = [];
            const completedElicitations: string[] = [];
            const elicitationSeen: PromiseWithResolvers<CreateElicitationRequest> = Promise.withResolvers();
            const elicitationAborted: PromiseWithResolvers<boolean> = Promise.withResolvers();
            const permissionSeen: PromiseWithResolvers<RequestPermissionRequest> = Promise.withResolvers();
            const permissionAborted: PromiseWithResolvers<boolean> = Promise.withResolvers();

            const peer1App = createAcpClient()
                .onNotification(methods.client.session.update, ({ params }) => {
                    peer1Updates.push(params);
                })
                .onNotification(methods.client.elicitation.complete, ({ params }) => {
                    completedElicitations.push(params.elicitationId);
                })
                .onRequest(methods.client.elicitation.create, async (ctx) => {
                    elicitationSeen.resolve(ctx.params);
                    return await new Promise<CreateElicitationResponse>((_resolve, reject) => {
                        ctx.signal.addEventListener(
                            "abort",
                            () => {
                                elicitationAborted.resolve(true);
                                reject(new Error("elicitation cancelled"));
                            },
                            { once: true },
                        );
                    });
                })
                .onRequest(methods.client.session.requestPermission, async (ctx) => {
                    permissionSeen.resolve(ctx.params);
                    return await new Promise<RequestPermissionResponse>((_resolve, reject) => {
                        ctx.signal.addEventListener(
                            "abort",
                            () => {
                                permissionAborted.resolve(true);
                                reject(new Error("permission cancelled"));
                            },
                            { once: true },
                        );
                    });
                });

            // Peer 2 omits session.commands.skill to verify capability-filtered available_commands_update
            const peer2App = createAcpClient({}).onNotification(methods.client.session.update, ({ params }) => {
                peer2Updates.push(params);
            });

            const stream1 = createWebSocketStream(h.wsUrl, { WebSocket: WsConstructor });
            const stream2 = createWebSocketStream(h.wsUrl, { WebSocket: WsConstructor });
            await peer1App.connectWith(stream1, async (ctx1) => {
                await peer2App.connectWith(stream2, async (ctx2) => {
                    const userSession = await ctx1.request(methods.agent.session.new, {
                        cwd: "/workspace/alpha",
                        _meta: { plurnk: { name: "session1" } },
                    });
                    const helperSession = await ctx1.request(methods.agent.session.new, {
                        cwd: "/workspace/alpha",
                        _meta: { plurnk: { name: "helper" } },
                    });
                    assert.equal(userSession.sessionId, "1#session1");
                    assert.equal(helperSession.sessionId, "1#helper");
                    await ctx2.request(methods.agent.session.resume, {
                        sessionId: "1#session1",
                        cwd: "/workspace/alpha",
                    });

                    peer1Updates.length = 0;
                    peer2Updates.length = 0;

                    // 1. Workspace-scoped xyz.plurnk.functionality.changed pushes available_commands_update and config_option_update
                    discoveredSkills = [
                        ...discoveredSkills,
                        { alias: "deploy", state: "active", detail: { description: "Deploy release" } },
                    ];
                    discoveredPersonas = [
                        ...discoveredPersonas,
                        {
                            name: "architect",
                            description: "System architect",
                            body: "Design systems.",
                            source: "/workspace/alpha/.agents/personas/architect.md",
                        },
                    ];
                    h.port.emitEvent(1, "xyz.plurnk.functionality.changed", {
                        workspaceId: 1,
                        sessionId: null,
                        family: "skills",
                    });

                    await waitFor(
                        () =>
                            peer1Updates.some(
                                (e) =>
                                    e.sessionId === "1#session1" &&
                                    SessionUpdate.isAvailableCommandsUpdate(e.update) &&
                                    e.update.availableCommands.some((c) => c.type === "skill" && c.name === "deploy"),
                            ) &&
                            peer1Updates.some(
                                (e) =>
                                    e.sessionId === "1#helper" &&
                                    SessionUpdate.isConfigOptionUpdate(e.update) &&
                                    e.update.configOptions.some((o) => o.configId === "skills:deploy"),
                            ) &&
                            peer2Updates.some((e) => SessionUpdate.isAvailableCommandsUpdate(e.update)) &&
                            peer2Updates.some((e) => SessionUpdate.isConfigOptionUpdate(e.update)),
                    );
                    const peer2CmdUpdate = peer2Updates.find((e) => SessionUpdate.isAvailableCommandsUpdate(e.update));
                    assert.ok(peer2CmdUpdate && SessionUpdate.isAvailableCommandsUpdate(peer2CmdUpdate.update));
                    assert.ok(peer2CmdUpdate.update.availableCommands.every((c) => c.type !== "skill"));
                    const helperCfgUpdate = peer1Updates.find(
                        (e) => e.sessionId === "1#helper" && SessionUpdate.isConfigOptionUpdate(e.update),
                    );
                    assert.ok(helperCfgUpdate && SessionUpdate.isConfigOptionUpdate(helperCfgUpdate.update));
                    const personaSelect = helperCfgUpdate.update.configOptions.find((o) => o.configId === "persona");
                    assert.ok(personaSelect && SessionConfigOption.isSelect(personaSelect));
                    assert.ok(
                        personaSelect.options.some((o) => "value" in o && o.value === "architect"),
                        "persona options include newly added persona",
                    );

                    // Session-scoped xyz.plurnk.functionality.changed updates only the targeted session
                    peer1Updates.length = 0;
                    h.port.emitEvent(1, "xyz.plurnk.functionality.changed", {
                        workspaceId: 1,
                        sessionId: 1,
                        family: "env",
                    });
                    await waitFor(() =>
                        peer1Updates.some(
                            (e) => e.sessionId === "1#session1" && SessionUpdate.isConfigOptionUpdate(e.update),
                        ),
                    );
                    assert.equal(
                        peer1Updates.some(
                            (e) => e.sessionId === "1#helper" && SessionUpdate.isConfigOptionUpdate(e.update),
                        ),
                        false,
                        "session-scoped xyz.plurnk.functionality.changed does not broadcast to sibling sessions",
                    );

                    // Daemon-wide (workspaceId: null) and workspace-scoped xyz.plurnk.config.changed refresh bound sessions
                    peer1Updates.length = 0;
                    peer2Updates.length = 0;
                    h.port.emitEvent(null, "xyz.plurnk.config.changed", {
                        workspaceId: null,
                        scope: "service",
                        key: "OPENROUTER_API_KEY",
                    });
                    await waitFor(
                        () =>
                            peer1Updates.some(
                                (e) => e.sessionId === "1#session1" && SessionUpdate.isConfigOptionUpdate(e.update),
                            ) &&
                            peer1Updates.some(
                                (e) => e.sessionId === "1#helper" && SessionUpdate.isConfigOptionUpdate(e.update),
                            ) &&
                            peer2Updates.some(
                                (e) => e.sessionId === "1#session1" && SessionUpdate.isConfigOptionUpdate(e.update),
                            ),
                    );
                    peer1Updates.length = 0;
                    peer2Updates.length = 0;
                    h.port.emitEvent(1, "xyz.plurnk.config.changed", {
                        workspaceId: 1,
                        scope: "workspace",
                        key: "PLURNK_MODEL",
                    });
                    await waitFor(
                        () =>
                            peer1Updates.some(
                                (e) => e.sessionId === "1#session1" && SessionUpdate.isConfigOptionUpdate(e.update),
                            ) &&
                            peer1Updates.some(
                                (e) => e.sessionId === "1#helper" && SessionUpdate.isConfigOptionUpdate(e.update),
                            ) &&
                            peer2Updates.some(
                                (e) => e.sessionId === "1#session1" && SessionUpdate.isConfigOptionUpdate(e.update),
                            ),
                    );

                    // Session-scoped session/set_config_option (mode) updates only the targeted session
                    peer1Updates.length = 0;
                    peer2Updates.length = 0;
                    await ctx1.request(methods.agent.session.setConfigOption, {
                        sessionId: "1#session1",
                        configId: "mode",
                        type: "id",
                        value: "accept",
                    });
                    await waitFor(
                        () =>
                            peer1Updates.some(
                                (e) => e.sessionId === "1#session1" && SessionUpdate.isConfigOptionUpdate(e.update),
                            ) &&
                            peer2Updates.some(
                                (e) => e.sessionId === "1#session1" && SessionUpdate.isConfigOptionUpdate(e.update),
                            ),
                    );
                    assert.equal(
                        peer1Updates.filter(
                            (e) => e.sessionId === "1#session1" && SessionUpdate.isConfigOptionUpdate(e.update),
                        ).length,
                        1,
                    );
                    assert.equal(
                        peer1Updates.some(
                            (e) => e.sessionId === "1#helper" && SessionUpdate.isConfigOptionUpdate(e.update),
                        ),
                        false,
                        "session-scoped mode setConfigOption does not broadcast to sibling sessions",
                    );

                    // 2. xyz.plurnk.session.policy (including persona) pushes config_option_update to matching bound sessions
                    peer1Updates.length = 0;
                    peer2Updates.length = 0;
                    h.port.emitEvent(1, "xyz.plurnk.session.policy", {
                        sessionId: 1,
                        model: {
                            alias: "smart",
                            provider: "mocktest",
                            model: "mock-v2",
                            effort: "high",
                            effortSource: "explicit",
                        },
                        childModel: {
                            provider: "mocktest",
                            model: "mock-child",
                            effortSource: "default",
                        },
                        persona: "reviewer",
                    });
                    await waitFor(
                        () =>
                            peer1Updates.some(
                                (e) => e.sessionId === "1#session1" && SessionUpdate.isConfigOptionUpdate(e.update),
                            ) &&
                            peer2Updates.some(
                                (e) => e.sessionId === "1#session1" && SessionUpdate.isConfigOptionUpdate(e.update),
                            ),
                    );
                    const policyEntry = peer1Updates.find(
                        (e) => e.sessionId === "1#session1" && SessionUpdate.isConfigOptionUpdate(e.update),
                    );
                    assert.ok(policyEntry && SessionUpdate.isConfigOptionUpdate(policyEntry.update));
                    const policyUpdate = policyEntry.update;
                    assert.equal(policyUpdate.configOptions.find((o) => o.configId === "model")?.currentValue, "smart");
                    assert.equal(
                        policyUpdate.configOptions.find((o) => o.configId === "thought_level")?.currentValue,
                        "high",
                    );
                    assert.equal(
                        policyUpdate.configOptions.find((o) => o.configId === "child")?.currentValue,
                        "mocktest/mock-child",
                    );
                    assert.equal(
                        policyUpdate.configOptions.find((o) => o.configId === "persona")?.currentValue,
                        "reviewer",
                    );
                    assert.equal(
                        peer1Updates.some(
                            (e) => e.sessionId === "1#helper" && e.update.sessionUpdate === "config_option_update",
                        ),
                        false,
                        "xyz.plurnk.session.policy scopes config_option_update to matching sessionId",
                    );

                    // 3. Direct runtime/telemetry on subscribeToRuntimeStream emits _plurnk_telemetry
                    peer1Updates.length = 0;
                    h.port.emitEvent(1, "runtime/telemetry", {
                        sessionId: 1,
                        loopId: 1,
                        notice: {
                            source: "engine:turn",
                            kind: "results_pending",
                            level: "info",
                            message: "",
                        },
                    });
                    await waitFor(() =>
                        peer1Updates.some(
                            (e) => e.sessionId === "1#session1" && e.update.sessionUpdate === "_plurnk_telemetry",
                        ),
                    );

                    // 3b. xyz.plurnk.storage.changed fans out _plurnk_telemetry with storage payload
                    peer1Updates.length = 0;
                    h.port.emitEvent(null, "xyz.plurnk.storage.changed", {
                        state: "pressure",
                        usedBytes: 850,
                        quotaBytes: 1000,
                        percent: 85,
                        reclaimableBytes: 0,
                    });
                    await waitFor(() =>
                        peer1Updates.some(
                            (e) =>
                                e.sessionId === "1#session1" &&
                                e.update.sessionUpdate === "_plurnk_telemetry" &&
                                isRecord(e.update._meta) &&
                                isRecord(e.update._meta.plurnk) &&
                                isRecord(e.update._meta.plurnk.storage) &&
                                e.update._meta.plurnk.storage.state === "pressure",
                        ),
                    );

                    // 4. External xyz.plurnk.loop.gate-settled (kind: "interaction" and kind: "proposal") cancels open gates cleanly
                    peer1Updates.length = 0;
                    completedElicitations.length = 0;
                    const interaction: ClientInteractionProjection = {
                        interactionId: 777,
                        sessionId: 1,
                        loopId: 1,
                        turnId: 1,
                        recipient: "acp://operator",
                        request: {
                            toolName: "question",
                            mode: "form",
                            message: "Approve external settlement?",
                            requestedSchema: {
                                type: "object",
                                properties: { ok: { type: "boolean" } },
                                required: ["ok"],
                            },
                        },
                    };
                    h.port.interactions.push(interaction);
                    h.port.emitEvent(1, "xyz.plurnk.loop.interaction", interaction);
                    const createdReq = await elicitationSeen.promise;
                    assert.ok("toolCallId" in createdReq);
                    assert.equal(createdReq.toolCallId, "int:777");

                    // Resolve externally via ApplicationPort (emits xyz.plurnk.loop.gate-settled kind: "interaction")
                    await h.port.resolveClientInteraction(
                        777,
                        { action: "accept", content: { ok: true } },
                        { workspaceId: 1, address: "acp://operator" },
                    );
                    assert.equal(await elicitationAborted.promise, true, "external interaction settlement sends $/cancel_request");
                    await waitFor(
                        () =>
                            completedElicitations.includes("777") &&
                            peer1Updates.some(
                                (e) =>
                                    e.sessionId === "1#session1" &&
                                    e.update.sessionUpdate === "tool_call_update" &&
                                    e.update.toolCallId === "int:777" &&
                                    e.update.status === "completed",
                            ),
                    );
                    assert.equal(completedElicitations.filter((id) => id === "777").length, 1);
                    assert.ok(
                        peer1Updates.some(
                            (e) =>
                                e.sessionId === "1#session1" &&
                                e.update.sessionUpdate === "state_update" &&
                                e.update.state === "running",
                        ),
                    );

                    // Also verify external proposal settlement via xyz.plurnk.loop.gate-settled cancels open requestPermission
                    const proposal: ProposalProjection = {
                        logEntryId: 888,
                        sessionId: 1,
                        session: "session1",
                        loopId: 1,
                        turnId: 1,
                        coordinate: "1/1/8",
                        op: "sh",
                        target: { scheme: "sh", authority: null, pathname: null },
                        body: "echo external",
                        disposition: { decision: "review" },
                        owner: "acp://operator",
                        attrs: { tag: "sh", body: "echo external", cwd: "/workspace/alpha" },
                        subject: { type: "command", command: "echo external", cwd: "/workspace/alpha" },
                    };
                    h.port.proposals.push(proposal);
                    h.port.emitEvent(1, "xyz.plurnk.loop.proposal", proposal);
                    await permissionSeen.promise;
                    await h.port.resolveProposal(
                        888,
                        { decision: "reject", scope: "once" },
                        { workspaceId: 1, address: "acp://operator" },
                    );
                    assert.equal(await permissionAborted.promise, true, "external proposal settlement sends $/cancel_request");
                });
            });
        } finally {
            await h.close();
        }
    });

    test("{§acp-action-binding} {§acp-daemon-client}: models.list enforces limit <= 100 and session/prompt forwards _meta.plurnk.proposalPolicy per loop", async () => {
        const h = await createHarness();
        try {
            const stream = createWebSocketStream(h.wsUrl, { WebSocket: WsConstructor });
            await createAcpClient().connectWith(stream, async (ctx) => {
                const discovery = await ctx.request<AcpDiscovery>("_plurnk/action", {
                    kind: "discover",
                    params: {},
                });
                assert.ok(discovery.actions["models.list"]);
                assert.ok(discovery.actions["models.providers"]);

                h.port.listModelProviders = async () => ({
                    providers: [
                        {
                            provider: "openrouter",
                            providerName: "OpenRouter",
                            ready: true,
                            readiness: { ready: true, causes: [] },
                            credentialKeys: [
                                {
                                    key: "OPENROUTER_API_KEY",
                                    secret: true,
                                    configured: true,
                                    origin: "service",
                                    editable: true,
                                },
                            ],
                        },
                    ],
                });
                const providersRes = await ctx.request<{ providers: readonly { provider: string; ready: boolean }[] }>(
                    "_plurnk/action",
                    {
                        kind: "models.providers",
                        params: {},
                    },
                );
                assert.equal(providersRes.providers.length, 1);
                assert.equal(providersRes.providers[0]?.provider, "openrouter");
                assert.equal(providersRes.providers[0]?.ready, true);

                const seenQueries: unknown[] = [];
                const origListModels = h.port.listModels.bind(h.port);
                h.port.listModels = (query) => {
                    seenQueries.push(query);
                    return origListModels(query);
                };
                await ctx.request("_plurnk/action", {
                    kind: "models.list",
                    params: { minInputPer1M: 1, maxInputPer1M: 5, sort: "cost-desc", limit: 10 },
                });
                assert.deepEqual(seenQueries.at(-1), {
                    minInputPer1M: 1,
                    maxInputPer1M: 5,
                    sort: "cost-desc",
                    limit: 10,
                });

                await assert.rejects(
                    () =>
                        ctx.request("_plurnk/action", {
                            kind: "models.list",
                            params: { limit: 200 },
                        }),
                    (err: { code?: number }) => err.code === -32602,
                );

                const session = await ctx.request(methods.agent.session.new, {
                    cwd: "/workspace/alpha",
                    configOptions: [{ configId: "mode", type: "id", value: "accept" }],
                });
                await ctx.request(methods.agent.session.prompt, {
                    sessionId: session.sessionId,
                    prompt: [{ type: "text", text: "careful run" }],
                    _meta: { plurnk: { proposalPolicy: "review" } },
                });
                assert.equal(h.port.runLoopCalls.at(-1)?.proposalPolicy, "review");

                await assert.rejects(
                    () =>
                        ctx.request(methods.agent.session.prompt, {
                            sessionId: session.sessionId,
                            prompt: [{ type: "text", text: "invalid override" }],
                            _meta: { plurnk: { proposalPolicy: "yolo" } },
                        }),
                    (err: { code?: number }) => err.code === -32602,
                );
            });
        } finally {
            await h.close();
        }
    });

    test("{§acp-action-binding} {§acp-daemon-client}: /schedule slash commands preserve quoted args, support show/inspect, format receipts, and reject invalid usage with -32602", async () => {
        const h = await createHarness();
        try {
            const schedules = new Map<string, { alias: string; state: string; detail?: Record<string, unknown>; definition: Record<string, unknown> }>();
            const origListActions = h.port.listModuleActions.bind(h.port);
            const origInvokeAction = h.port.invokeModuleAction.bind(h.port);
            h.port.listModuleActions = () => [
                ...origListActions(),
                {
                    name: "workspace.schedule.list",
                    scope: "workspace",
                    inputSchema: { type: "object", additionalProperties: false, properties: {} },
                    outputSchema: { type: "object" },
                },
                {
                    name: "workspace.schedule.add",
                    scope: "workspace",
                    inputSchema: { type: "object" },
                    outputSchema: { type: "object" },
                },
                {
                    name: "workspace.schedule.run",
                    scope: "workspace",
                    inputSchema: { type: "object", properties: { alias: { type: "string" } } },
                    outputSchema: { type: "object" },
                },
                {
                    name: "workspace.schedule.status",
                    scope: "workspace",
                    inputSchema: { type: "object", properties: { alias: { type: "string" }, status: { type: "string" } } },
                    outputSchema: { type: "object" },
                },
            ];
            h.port.invokeModuleAction = async (name, params, context) => {
                const p = params as Record<string, unknown>;
                if (name === "workspace.schedule.add") {
                    const alias = typeof p.alias === "string" ? p.alias : "";
                    const rule = typeof p.rule === "string" ? p.rule : "manual";
                    const entry = {
                        alias,
                        state: "active",
                        detail: { kind: Array.isArray(p.run) ? "run" : "prompt", status: "open", rule },
                        definition: {
                            rule,
                            ...(p.run !== undefined ? { run: p.run } : {}),
                            ...(p.target !== undefined ? { target: p.target } : {}),
                            ...(p.prompt !== undefined ? { prompt: p.prompt } : {}),
                        },
                    };
                    schedules.set(alias, entry);
                    return { definition: entry };
                }
                if (name === "workspace.schedule.list") {
                    return { definitions: [...schedules.values()] };
                }
                if (name === "workspace.schedule.run") {
                    const alias = typeof p.alias === "string" ? p.alias : "";
                    return {
                        alias,
                        status: "open",
                        loopId: 12,
                        lastFiredAt: "2026-11-23T17:30:00Z",
                        results: [
                            { index: 0, server: "plurnk", tool: "sh", status: 200, uri: "exec:///sh/1", preview: "echo hi" },
                            { index: 1, server: "gitea", tool: "issue_read", status: 200, uri: "log:///12/1/2/gitea" },
                        ],
                    };
                }
                if (name === "workspace.schedule.status") {
                    const alias = typeof p.alias === "string" ? p.alias : "";
                    const status = typeof p.status === "string" ? p.status : "open";
                    const existing = schedules.get(alias);
                    if (existing?.detail) existing.detail.status = status;
                    return {
                        alias,
                        status,
                        doneAt: status === "done" ? "2026-11-23T17:31:00Z" : null,
                    };
                }
                return origInvokeAction(name, params, context);
            };

            const chunks: string[] = [];
            const stream = createWebSocketStream(h.wsUrl, { WebSocket: WsConstructor });
            const app = createAcpClient().onNotification(methods.client.session.update, ({ params }) => {
                if (
                    SessionUpdate.isAgentMessageChunk(params.update) &&
                    params.update.content.type === "text" &&
                    typeof params.update.content.text === "string"
                ) {
                    chunks.push(params.update.content.text);
                }
            });
            await app.connectWith(stream, async (ctx) => {
                const session = await ctx.request(methods.agent.session.new, { cwd: "/workspace/alpha" });
                const runSlash = async (command: string): Promise<string> => {
                    chunks.length = 0;
                    await ctx.request(methods.agent.session.prompt, {
                        sessionId: session.sessionId,
                        prompt: [{ type: "text", text: command }],
                    });
                    await waitFor(() => chunks.length > 0);
                    return chunks.join("");
                };

                const added = await runSlash(
                    `/schedule add deploy --manual --step plurnk.sh '{"text":"echo hi"}' --aside "Run check" --step gitea.issue_read '{"owner":"plurnk"}'`,
                );
                assert.match(added, /deploy {2}active {2}macro {2}status=open {2}manual {2}2 steps: plurnk\.sh → gitea\.issue_read/u);
                assert.deepEqual(schedules.get("deploy")?.definition.run, [
                    { server: "plurnk", tool: "sh", arguments: { text: "echo hi" }, aside: "Run check" },
                    { server: "gitea", tool: "issue_read", arguments: { owner: "plurnk" } },
                ]);

                const shown = await runSlash("/schedule show deploy");
                assert.match(shown, /alias:\s+deploy/u);
                assert.match(shown, /kind:\s+macro \(run\)/u);
                assert.match(shown, /#0 {2}plurnk\.sh {2}\{"text":"echo hi"\} {2}\(Run check\)/u);

                const inspected = await runSlash("/schedule inspect deploy");
                assert.equal(inspected, shown);

                const runOut = await runSlash("/schedule run deploy");
                assert.match(runOut, /deploy {2}open {2}\(2 steps · loop 12 · fired 2026-11-23T17:30:00Z\)/u);
                assert.match(runOut, /#0 {2}plurnk\.sh {2}200 {2}exec:\/\/\/sh\/1 {2}— echo hi/u);
                assert.match(runOut, /#1 {2}gitea\.issue_read {2}200 {2}log:\/\/\/12\/1\/2\/gitea/u);

                assert.equal(await runSlash("/schedule done deploy"), "deploy  done  (done 2026-11-23T17:31:00Z)");
                assert.equal(await runSlash("/schedule reopen deploy"), "deploy  open");
                assert.match(await runSlash("/schedule help"), /--step <server>\.<tool>/u);

                await assert.rejects(
                    () =>
                        ctx.request(methods.agent.session.prompt, {
                            sessionId: session.sessionId,
                            prompt: [{ type: "text", text: "/schedule show missing" }],
                        }),
                    (err: { code?: number; data?: { status?: number } }) =>
                        err.code === -32000 && err.data?.status === 404,
                );
                await assert.rejects(
                    () =>
                        ctx.request(methods.agent.session.prompt, {
                            sessionId: session.sessionId,
                            prompt: [{ type: "text", text: `/schedule add bad --run 'await plurnk.sh()'` }],
                        }),
                    (err: { code?: number; data?: { status?: number; type?: string } }) =>
                        err.code === -32602 &&
                        err.data?.status === 400 &&
                        err.data?.type === "https://problems.plurnk.xyz/client/usage",
                );
                await assert.rejects(
                    () =>
                        ctx.request(methods.agent.session.prompt, {
                            sessionId: session.sessionId,
                            prompt: [{ type: "text", text: `/schedule add bad --rule "0 9 *` }],
                        }),
                    (err: { code?: number; data?: { status?: number } }) =>
                        err.code === -32602 && err.data?.status === 400,
                );

                // #1553: Delegated non-operator _meta.plurnk.actor treats leading '/' text as speech and refuses operator Command blocks with 403
                h.port.runLoopCalls.length = 0;
                const delegatedSlashSpeech = await ctx.request(methods.agent.session.prompt, {
                    sessionId: session.sessionId,
                    prompt: [{ type: "text", text: "/rewind after:1/1/1" }],
                    _meta: { plurnk: { actor: "alice", messageId: "msg-alice-slash" } },
                });
                assert.equal(delegatedSlashSpeech.messageId, "msg-alice-slash");
                assert.equal(h.port.runLoopCalls.length, 1);
                assert.equal(h.port.runLoopCalls[0]?.prompt, "/rewind after:1/1/1");
                assert.equal(
                    (delegatedSlashSpeech._meta as { plurnk?: { resource?: string; actor?: string } } | undefined)
                        ?.plurnk?.actor,
                    "alice",
                );

                await assert.rejects(
                    () =>
                        ctx.request(methods.agent.session.prompt, {
                            sessionId: session.sessionId,
                            prompt: [
                                {
                                    type: "command",
                                    name: "rewind",
                                    input: "after:1/1/1",
                                } as unknown as { type: "text"; text: string },
                            ],
                            _meta: { plurnk: { actor: "alice", messageId: "msg-alice-cmd" } },
                        }),
                    (err: { code?: number; data?: { status?: number; type?: string } }) =>
                        err.code === -32000 &&
                        err.data?.status === 403 &&
                        err.data?.type === "https://problems.plurnk.xyz/acp/actor-not-authorized",
                );
            });
        } finally {
            await h.close();
        }
    });

    test("{§storage-quota} {§acp-action-binding}: service.storage.{status,reclaim}, workspace.delete, /storage slash command, and xyz.plurnk.workspace.deleted session pruning", async () => {
        const h = await createHarness();
        try {
            const storageStatusPayload = {
                state: "pressure" as const,
                scope: "auto" as const,
                quotaBytes: 10 * 1024 * 1024,
                pressureThreshold: 0.8,
                headroomBytes: 1024 * 1024,
                usedBytes: 8_500_000,
                percent: 85,
                reclaimableBytes: 512_000,
                breakdown: {
                    filesBytes: 3_000_000,
                    extendedBytes: 1_500_000,
                    sessionsBytes: 2_500_000,
                    otherBytes: 1_500_000,
                },
                workspaces: [],
                largest: [],
                measuredAt: "2026-12-01T00:00:00.000Z",
            };
            const deletedWorkspaces: Array<{ workspaceId: number; deleteFiles?: boolean }> = [];
            const storageStatusCalls: Array<{ workspaceId?: number; refresh?: boolean; readOnly?: boolean }> = [];
            h.port.storageStatus = async (args) => {
                storageStatusCalls.push(args ?? {});
                return storageStatusPayload;
            };
            const usageStatusPayload = Validator.assertServiceUsageStatus({
                workspace: { id: 1, name: "alpha" },
                windowDays: 1,
                timeZone: "UTC",
                from: "2026-12-06",
                through: "2026-12-06",
                measuredAt: "2026-12-06T18:00:00.000Z",
                lifetime: {
                    requests: 2,
                    prompts: 1,
                    sessions: 1,
                    activeDays: 1,
                    usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
                    knownUsage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
                    costUsd: "0.0042",
                    knownCostUsd: "0.0042",
                },
                window: {
                    requests: 2,
                    prompts: 1,
                    sessions: 1,
                    activeDays: 1,
                    usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
                    knownUsage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
                    costUsd: "0.0042",
                    knownCostUsd: "0.0042",
                },
                days: [
                    {
                        date: "2026-12-06",
                        requests: 2,
                        prompts: 1,
                        sessions: 1,
                        usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
                        knownUsage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
                        costUsd: "0.0042",
                        knownCostUsd: "0.0042",
                    },
                ],
                models: [
                    {
                        provider: "deepseek",
                        model: "deepseek-reasoner",
                        requests: 2,
                        prompts: 1,
                        todayTokens: 120,
                        usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
                        knownUsage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
                        costUsd: "0.0042",
                        knownCostUsd: "0.0042",
                    },
                ],
            });
            const usageStatusCalls: Array<{ workspaceId?: number; days?: number; timeZone?: string }> = [];
            h.port.usageStatus = async (args) => {
                usageStatusCalls.push(args ?? {});
                return usageStatusPayload;
            };
            h.port.reclaimStorage = async () => ({
                bytesBefore: 8_500_000,
                bytesAfter: 7_900_000,
                reclaimedBytes: 600_000,
                retiredPackets: 2,
                retiredResponses: 1,
                collectedItems: 0,
                collectedDerivations: 0,
                collectedContents: 3,
                reclaimedPages: 128,
                status: { ...storageStatusPayload, state: "normal", usedBytes: 7_900_000, percent: 79, reclaimableBytes: 0 },
            });
            h.port.deleteWorkspace = async (args) => {
                deletedWorkspaces.push(args);
                const payload = { id: args.workspaceId, name: "alpha", deletedFiles: args.deleteFiles ?? false, reclaimedBytes: 4096 };
                h.port.emitEvent(null, "xyz.plurnk.workspace.deleted", payload);
                return payload;
            };

            const chunks: string[] = [];
            const stream = createWebSocketStream(h.wsUrl, { WebSocket: WsConstructor });
            const app = createAcpClient().onNotification(methods.client.session.update, ({ params }) => {
                if (
                    SessionUpdate.isAgentMessageChunk(params.update) &&
                    params.update.content.type === "text" &&
                    typeof params.update.content.text === "string"
                ) {
                    chunks.push(params.update.content.text);
                }
            });
            await app.connectWith(stream, async (ctx) => {
                const discovery = await ctx.request<{ actions: Record<string, unknown> }>("_plurnk/action", {
                    kind: "discover",
                    params: {},
                });
                assert.ok("service.storage.status" in discovery.actions);
                assert.ok("service.storage.reclaim" in discovery.actions);
                assert.ok("service.usage.status" in discovery.actions);
                assert.ok("workspace.delete" in discovery.actions);

                const statusRes = await ctx.request("_plurnk/action", {
                    kind: "service.storage.status",
                    params: { workspaceId: 1, refresh: true },
                });
                assert.deepEqual(statusRes, storageStatusPayload);
                assert.deepEqual(storageStatusCalls[0], { workspaceId: 1, refresh: true, readOnly: true });

                const reclaimRes = await ctx.request<{ reclaimedBytes: number }>("_plurnk/action", {
                    kind: "service.storage.reclaim",
                    params: {},
                });
                assert.equal(reclaimRes.reclaimedBytes, 600_000);

                const session = await ctx.request(methods.agent.session.new, { cwd: "/workspace/alpha" });
                assert.ok(session.availableCommands?.some((c) => c.name === "storage"));
                assert.ok(session.availableCommands?.some((c) => c.name === "actors"));
                assert.ok(session.availableCommands?.some((c) => c.name === "config"));
                assert.ok(session.availableCommands?.some((c) => c.name === "read"));
                assert.ok(session.availableCommands?.some((c) => c.name === "find"));

                const usageRes = await ctx.request("_plurnk/action", {
                    kind: "service.usage.status",
                    params: { workspace: "alpha", days: 1, timeZone: "UTC" },
                });
                assert.deepEqual(usageRes, usageStatusPayload);
                assert.deepEqual(usageStatusCalls[0], { workspaceId: 1, days: 1, timeZone: "UTC" });

                chunks.length = 0;
                await ctx.request(methods.agent.session.prompt, {
                    sessionId: session.sessionId,
                    prompt: [{ type: "text", text: "/storage" }],
                });
                await waitFor(() => chunks.some((t) => t.includes("Storage:") && t.includes("[pressure]")));
                const storageText = chunks.join("");
                assert.match(storageText, /Files .* · Extended .* · Sessions .* · Other /u);
                assert.equal(storageText.includes("WAL"), false);

                chunks.length = 0;
                await ctx.request(methods.agent.session.prompt, {
                    sessionId: session.sessionId,
                    prompt: [{ type: "text", text: "/storage reclaim" }],
                });
                await waitFor(() => chunks.some((t) => t.includes("Reclaimed") && t.includes("normal")));

                chunks.length = 0;
                await ctx.request(methods.agent.session.prompt, {
                    sessionId: session.sessionId,
                    prompt: [{ type: "text", text: "/actors set kid-1 --handle maya --name Maya" }],
                });
                await waitFor(() => chunks.some((t) => t.includes("kid-1") && t.includes("@maya")));

                chunks.length = 0;
                await ctx.request(methods.agent.session.prompt, {
                    sessionId: session.sessionId,
                    prompt: [{ type: "text", text: "/actors" }],
                });
                await waitFor(() => chunks.some((t) => t.includes("policy:") && t.includes("@maya")));

                chunks.length = 0;
                await ctx.request(methods.agent.session.prompt, {
                    sessionId: session.sessionId,
                    prompt: [{ type: "text", text: "/config set PLURNK_ACTORS_POLICY=closed" }],
                });
                await waitFor(() => chunks.some((t) => t.includes("PLURNK_ACTORS_POLICY = closed")));

                chunks.length = 0;
                await ctx.request(methods.agent.session.prompt, {
                    sessionId: session.sessionId,
                    prompt: [{ type: "text", text: "/read acp://kid-1" }],
                });
                await waitFor(() => chunks.some((t) => t.includes("Body for acp://kid-1")));

                h.port.entryContents.set("acp://kid-1#body", '{"id":"kid-1"}');
                chunks.length = 0;
                await ctx.request(methods.agent.session.prompt, {
                    sessionId: session.sessionId,
                    prompt: [{ type: "text", text: "/find acp://*" }],
                });
                await waitFor(() => chunks.some((t) => t.includes("acp://kid-1")));

                const delRes = await ctx.request<{ id: number; name: string; deletedFiles: boolean; reclaimedBytes: number }>(
                    "_plurnk/action",
                    {
                        kind: "workspace.delete",
                        params: { workspaceId: 1, deleteFiles: false },
                    },
                );
                assert.deepEqual(delRes, { id: 1, name: "alpha", deletedFiles: false, reclaimedBytes: 4096 });
                assert.deepEqual(deletedWorkspaces, [{ workspaceId: 1, deleteFiles: false }]);
            });
        } finally {
            await h.close();
        }
    });

    test("{§acp-action-binding} {§acp-daemon-client}: stream.append and stream.close advertise in discover, distinguish workspace broadcast vs explicit session scope, fan out passive stream/event telemetry, and preserve ?passive=1 quiescence", async () => {
        const h = await createHarness();
        try {
            const appends: Array<Record<string, unknown>> = [];
            const closes: Array<Record<string, unknown>> = [];
            let noteActivityCalls = 0;
            let activateWorkspaceCalls = 0;
            h.port.noteActivity = () => {
                noteActivityCalls += 1;
            };
            h.port.activateWorkspace = async () => {
                activateWorkspaceCalls += 1;
            };
            h.port.storageStatus = async () => ({
                state: "normal",
                scope: "auto",
                quotaBytes: null,
                pressureThreshold: 0.8,
                headroomBytes: 0,
                usedBytes: 1024,
                percent: null,
                reclaimableBytes: 0,
                breakdown: { filesBytes: 0, extendedBytes: 1024, sessionsBytes: 0, otherBytes: 0 },
                workspaces: [],
                largest: [],
                measuredAt: "2026-12-03T00:00:00.000Z",
            });
            h.port.usageStatus = async () => Validator.assertServiceUsageStatus({
                windowDays: 1,
                timeZone: "UTC",
                from: "2026-12-06",
                through: "2026-12-06",
                measuredAt: "2026-12-06T00:00:00.000Z",
                lifetime: {
                    requests: 0,
                    prompts: 0,
                    sessions: 0,
                    activeDays: 0,
                    usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
                    knownUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
                    costUsd: "0",
                    knownCostUsd: "0",
                },
                window: {
                    requests: 0,
                    prompts: 0,
                    sessions: 0,
                    activeDays: 0,
                    usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
                    knownUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
                    costUsd: "0",
                    knownCostUsd: "0",
                },
                days: [
                    {
                        date: "2026-12-06",
                        requests: 0,
                        prompts: 0,
                        sessions: 0,
                        usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
                        knownUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
                        costUsd: "0",
                        knownCostUsd: "0",
                    },
                ],
                models: [],
            });
            h.port.appendPassiveStream = async (args) => {
                appends.push({ ...args });
                return Validator.assertPassiveStreamResult({
                    entryId: 42,
                    target: args.target,
                    channel: "body",
                    mimetype: args.mimetype ?? "application/jsonl",
                    state: "passive",
                    firstLine: 1,
                    lines: 1,
                    retainedBytes: Buffer.byteLength(args.content, "utf8"),
                    created: appends.length === 1,
                });
            };
            h.port.closePassiveStream = async (args) => {
                closes.push({ ...args });
                return Validator.assertPassiveStreamResult({
                    entryId: 42,
                    target: args.target,
                    channel: "body",
                    mimetype: "application/jsonl",
                    state: "closed",
                    firstLine: 1,
                    lines: 1,
                    retainedBytes: 12,
                    created: false,
                });
            };

            const telemetryUpdates: SessionUpdate[] = [];
            const observerStream = createWebSocketStream(h.wsUrl, { WebSocket: WsConstructor });
            const observerApp = createAcpClient().onNotification(methods.client.session.update, ({ params }) => {
                telemetryUpdates.push(params.update);
            });

            await observerApp.connectWith(observerStream, async (observerCtx) => {
                const discovery = await observerCtx.request<AcpDiscovery>("_plurnk/action", {
                    kind: "discover",
                    params: {},
                });
                assert.ok("stream.append" in discovery.actions);
                assert.ok("stream.close" in discovery.actions);

                await observerCtx.request(methods.agent.session.new, { cwd: "/workspace/alpha" });
                activateWorkspaceCalls = 0;
                noteActivityCalls = 0;

                const passiveStream = createWebSocketStream(`${h.wsUrl}?passive=1`, { WebSocket: WsConstructor });
                const passiveApp = createAcpClient();
                await passiveApp.connectWith(passiveStream, async (passiveCtx) => {
                    // 1. Omitted session broadcasts workspace-wide (`sessionId` omitted even when `session1` exists!)
                    const r1 = await passiveCtx.request("_plurnk/action", {
                        kind: "stream.append",
                        params: {
                            workspaceId: 1,
                            target: "telegram:///chats/99/messages.jsonl",
                            content: "{\"m\":1}\n",
                        },
                    });
                    Validator.assertPassiveStreamResult(r1);
                    assert.equal(appends.length, 1);
                    assert.equal(appends[0]?.sessionId, undefined, "omitted session broadcasts workspace-wide");

                    // 2. Explicit session resolves sessionId; missing explicit session fails 404
                    await passiveCtx.request("_plurnk/action", {
                        kind: "stream.append",
                        params: {
                            workspaceId: 1,
                            session: "session1",
                            target: "telegram:///dms/op/messages.jsonl",
                            content: "{\"dm\":1}\n",
                            mimetype: "application/jsonl",
                            mode: "replace",
                        },
                    });
                    assert.equal(appends[1]?.sessionId, 1);
                    assert.equal(appends[1]?.mode, "replace");

                    await assert.rejects(
                        () =>
                            passiveCtx.request("_plurnk/action", {
                                kind: "stream.append",
                                params: {
                                    workspaceId: 1,
                                    session: "does-not-exist",
                                    target: "telegram:///dms/missing/messages.jsonl",
                                    content: "{\"dm\":2}\n",
                                },
                            }),
                        (err: unknown) => isRecord(err) && err.code === -32002 && isRecord(err.data) && String(err.data.type).endsWith("/session-not-found"),
                    );

                    const closedRes = await passiveCtx.request("_plurnk/action", {
                        kind: "stream.close",
                        params: {
                            workspaceId: 1,
                            target: "telegram:///chats/99/messages.jsonl",
                        },
                    });
                    Validator.assertPassiveStreamResult(closedRes);
                    assert.equal(closes.length, 1);

                    await passiveCtx.request("_plurnk/action", {
                        kind: "service.storage.status",
                        params: { workspaceId: 1 },
                    });
                    await passiveCtx.request("_plurnk/action", {
                        kind: "service.usage.status",
                        params: { workspaceId: 1, days: 1, timeZone: "UTC" },
                    });
                    await passiveCtx.request("_plurnk/action", {
                        kind: "session.reference.read",
                        params: { namespace: "telegram", reference: "chat:99" },
                    });
                    assert.equal(activateWorkspaceCalls, 0, "stream.append/close never cold-activate workspace residency");
                    assert.equal(
                        noteActivityCalls,
                        0,
                        "passive WebSocket stream.append/close/storage.status/session.reference.read never call noteActivity",
                    );
                });

                // 3. Passive `stream/event` emits `_plurnk_telemetry` without calling `readEntry`
                h.port.emitEvent(1, "stream/event", {
                    entryId: 42,
                    sessionId: 999,
                    target: "telegram:///chats/99/messages.jsonl",
                    channel: "body",
                    state: "passive",
                    contentLength: 8,
                    mimetype: "application/jsonl",
                });
                await waitFor(() =>
                    telemetryUpdates.some(
                        (u) =>
                            u.sessionUpdate === "_plurnk_telemetry"
                            && isRecord((u._meta as { plurnk?: unknown } | undefined)?.plurnk)
                            && "passiveStream" in ((u._meta as { plurnk: Record<string, unknown> }).plurnk),
                    ),
                );
            });
        } finally {
            await h.close();
        }
    });

    test("{§acp-daemon-client} {§acp-action-binding} {§session-external-reference}: _meta.plurnk.reference on session/new and session.reference.{bind,read,ensure,unbind} survive workspace.rename and reject conflicts", async () => {
        const h = await createHarness();
        try {
            const stream = createWebSocketStream(h.wsUrl, { WebSocket: WsConstructor });
            const app = createAcpClient();
            await app.connectWith(stream, async (ctx) => {
                const discovery = await ctx.request<AcpDiscovery>("_plurnk/action", {
                    kind: "discover",
                    params: {},
                });
                assert.ok("session.reference.bind" in discovery.actions);
                assert.ok("session.reference.read" in discovery.actions);
                assert.ok("session.reference.ensure" in discovery.actions);
                assert.ok("session.reference.unbind" in discovery.actions);

                // 1. Create workspace + session with _meta.plurnk.reference
                const created = await ctx.request(methods.agent.session.new, {
                    cwd: "/workspace/tg-bot",
                    _meta: {
                        plurnk: {
                            workspaceName: "tg-chat-42",
                            projectRoot: null,
                            reference: { namespace: "telegram", reference: "chat:42" },
                        },
                    },
                });
                const initialWorkspaceCount = h.port.workspaces.length;

                // 2. Rename workspace via workspace.rename
                const readBefore = await ctx.request<{
                    workspaceId: number;
                    workspaceName: string;
                    sessionId: number;
                    sessionName: string;
                    canonicalSessionId: string;
                }>("_plurnk/action", {
                    kind: "session.reference.read",
                    params: { namespace: "telegram", reference: "chat:42" },
                });
                assert.ok(readBefore !== null);
                assert.equal(readBefore.canonicalSessionId, created.sessionId);

                await ctx.request("_plurnk/action", {
                    kind: "workspace.rename",
                    params: { workspaceId: readBefore.workspaceId, to: "alice-renamed" },
                });

                // 3. Repeating session/new with old workspaceName + same reference re-attaches renamed workspace without duplicating!
                const reattached = await ctx.request(methods.agent.session.new, {
                    cwd: "/workspace/tg-bot",
                    _meta: {
                        plurnk: {
                            workspaceName: "tg-chat-42",
                            projectRoot: null,
                            reference: { namespace: "telegram", reference: "chat:42" },
                        },
                    },
                });
                assert.equal(reattached.sessionId, created.sessionId);
                assert.equal(h.port.workspaces.length, initialWorkspaceCount, "must not allocate duplicate workspace after rename");
                const reattachedPlurnk = isRecord(reattached._meta) && isRecord(reattached._meta.plurnk)
                    ? reattached._meta.plurnk
                    : null;
                assert.equal(isRecord(reattachedPlurnk?.workspace) ? reattachedPlurnk.workspace.name : null, "alice-renamed");

                // 4. Explicit session.reference.bind conflict fails 409, unbind releases, ensure allocates
                const otherSession = await ctx.request(methods.agent.session.new, {
                    cwd: "/workspace/alpha",
                    _meta: { plurnk: { sessionName: "second" } },
                });
                await assert.rejects(
                    () =>
                        ctx.request("_plurnk/action", {
                            kind: "session.reference.bind",
                            params: {
                                sessionId: otherSession.sessionId,
                                namespace: "telegram",
                                reference: "chat:42",
                            },
                        }),
                    (err: unknown) => isRecord(err) && isRecord(err.data) && String(err.data.type).endsWith("/reference-conflict"),
                );

                const unbound = await ctx.request<{ unbound: boolean }>("_plurnk/action", {
                    kind: "session.reference.unbind",
                    params: { namespace: "telegram", reference: "chat:42" },
                });
                assert.equal(unbound.unbound, true);

                const readAfterUnbind = await ctx.request("_plurnk/action", {
                    kind: "session.reference.read",
                    params: { namespace: "telegram", reference: "chat:42" },
                });
                assert.equal(readAfterUnbind, null);

                const rebound = await ctx.request<{ canonicalSessionId: string }>("_plurnk/action", {
                    kind: "session.reference.bind",
                    params: {
                        sessionId: otherSession.sessionId,
                        namespace: "telegram",
                        reference: "chat:42",
                    },
                });
                assert.equal(rebound.canonicalSessionId, otherSession.sessionId);

                const ensured = await ctx.request<{ canonicalSessionId: string; workspaceName: string }>("_plurnk/action", {
                    kind: "session.reference.ensure",
                    params: { namespace: "telegram", reference: "chat:99" },
                });
                assert.ok(ensured.canonicalSessionId.length > 0);
            });
        } finally {
            await h.close();
        }
    });

    test("{§acp-daemon-client} {§acp-action-binding}: workspace-scoped actions fail 404 without auto-vivifying folderless workspaces, and ?passive=1 MCP catalog toggles preserve quiescence and cold residency (#1676)", async () => {
        const h = await createHarness();
        try {
            const origListActions = h.port.listModuleActions.bind(h.port);
            const origInvokeAction = h.port.invokeModuleAction.bind(h.port);
            let resident = false;
            let invokeCalls = 0;
            let noteActivityCalls = 0;
            h.port.isWorkspaceResident = () => resident;
            h.port.noteActivity = () => {
                noteActivityCalls += 1;
            };
            h.port.listModuleActions = () => [
                ...origListActions(),
                {
                    name: "workspace.mcp.enable",
                    scope: "workspace" as const,
                    inputSchema: { type: "object", properties: { alias: { type: "string" } }, required: ["alias"] },
                    outputSchema: { type: "object" },
                },
                {
                    name: "workspace.mcp.disable",
                    scope: "workspace" as const,
                    inputSchema: { type: "object", properties: { alias: { type: "string" } }, required: ["alias"] },
                    outputSchema: { type: "object" },
                },
                {
                    name: "workspace.skills.list",
                    scope: "workspace" as const,
                    inputSchema: { type: "object", properties: {} },
                    outputSchema: { type: "object" },
                },
                {
                    name: "workspace.config.list",
                    scope: "workspace" as const,
                    inputSchema: { type: "object", properties: {} },
                    outputSchema: { type: "object" },
                },
            ];
            h.port.invokeModuleAction = async (name, params, context) => {
                if (name === "workspace.mcp.enable" || name === "workspace.mcp.disable") {
                    invokeCalls += 1;
                    return { status: 200, family: "mcp", alias: params.alias, enabled: name.endsWith(".enable") };
                }
                if (name === "workspace.skills.list") {
                    return { family: "skills", definitions: [] };
                }
                if (name === "workspace.config.list") {
                    return { entries: [] };
                }
                return origInvokeAction(name, params, context);
            };

            const initialCount = h.port.workspaces.length;
            const passiveStream = createWebSocketStream(`${h.wsUrl}?passive=1`, { WebSocket: WsConstructor });
            const passiveApp = createAcpClient();
            await passiveApp.connectWith(passiveStream, async (ctx) => {
                for (const probe of [
                    { kind: "workspace.mcp.disable", workspace: "future-project", params: { alias: "tg" } },
                    { kind: "workspace.mcp.enable", workspace: "future-project", params: { alias: "tg" } },
                    { kind: "workspace.mcp.list", workspace: "future-project", params: {} },
                    { kind: "workspace.skills.list", workspace: "future-project", params: {} },
                    { kind: "workspace.config.list", workspace: "future-project", params: {} },
                    { kind: "op.exec", workspace: "future-project", params: { text: "await plurnk.note({ text: \"x\" });\n" } },
                ]) {
                    await assert.rejects(
                        () => ctx.request("_plurnk/action", probe),
                        (err: unknown) => isRecord(err) && err.code === -32002 && isRecord(err.data) && String(err.data.type).endsWith("/workspace-not-found"),
                        `${probe.kind} must reject with 404 workspace-not-found`,
                    );
                }
                assert.equal(h.port.workspaces.length, initialCount, "failed workspace actions must not auto-vivify workspaces");

                // Subsequent session/new creates `future-project` with its real projectRoot intact
                const created = await ctx.request(methods.agent.session.new, {
                    cwd: "/workspace/future-project",
                    _meta: { plurnk: { workspaceName: "future-project" } },
                });
                const ws = h.port.workspaces.find((w) => w.name === "future-project");
                assert.ok(ws, "session/new created workspace");
                assert.equal(ws.projectRoot, "/workspace/future-project", "workspace retained intended projectRoot");
                assert.ok(created.sessionId.length > 0);

                // Reset activity counter after non-quiescent session/new
                noteActivityCalls = 0;

                // Passive MCP toggle on cold (non-resident) workspace is a quiescent no-op
                resident = false;
                const coldDisable = await ctx.request<{ resident?: boolean }>("_plurnk/action", {
                    kind: "workspace.mcp.disable",
                    workspace: "future-project",
                    params: { alias: "tg" },
                });
                const coldEnable = await ctx.request<{ resident?: boolean }>("_plurnk/action", {
                    kind: "workspace.mcp.enable",
                    workspace: "future-project",
                    params: { alias: "tg" },
                });
                assert.equal(coldDisable.resident, false);
                assert.equal(coldEnable.resident, false);
                assert.equal(invokeCalls, 0, "cold workspace must not be activated by passive MCP toggle");
                assert.equal(noteActivityCalls, 0, "passive MCP toggle must not bump noteActivity");

                // Passive MCP toggle + inspections on resident workspace invoke normally without bumping noteActivity
                resident = true;
                const warmEnable = await ctx.request<{ enabled?: boolean }>("_plurnk/action", {
                    kind: "workspace.mcp.enable",
                    workspace: "future-project",
                    params: { alias: "tg" },
                });
                await ctx.request("_plurnk/action", {
                    kind: "workspace.mcp.list",
                    workspace: "future-project",
                    params: {},
                });
                await ctx.request("_plurnk/action", {
                    kind: "workspace.skills.list",
                    workspace: "future-project",
                    params: {},
                });
                await ctx.request("_plurnk/action", {
                    kind: "workspace.config.list",
                    workspace: "future-project",
                    params: {},
                });
                assert.equal(warmEnable.enabled, true);
                assert.equal(invokeCalls, 1, "resident workspace runs passive MCP toggle");
                assert.equal(noteActivityCalls, 0, "quiescent passive catalog actions must not bump noteActivity");
            });
        } finally {
            await h.close();
        }
    });

    test("{§acp-action-binding}: service.update preserves 403 update-disabled ProblemDetails when PLURNK_SERVICE_UPDATEABLE=0 (#1691)", async () => {
        const h = await createHarness();
        try {
            h.port.updateService = async () => {
                const problem = Problems.create(
                    "daemon:update",
                    "update-disabled",
                    403,
                    "Service update is disabled by operator policy.",
                    { retryable: false },
                );
                throw Object.assign(new Error(problem.detail), {
                    result: { status: 403, problem },
                });
            };
            const stream = createWebSocketStream(h.wsUrl, { WebSocket: WsConstructor });
            const app = createAcpClient();
            await app.connectWith(stream, async (ctx) => {
                await assert.rejects(
                    () => ctx.request("_plurnk/action", { kind: "service.update", params: {} }),
                    (err: unknown) => {
                        assert.ok(isRecord(err));
                        assert.equal(err.code, -32000);
                        assert.equal(err.message, "Service update is disabled by operator policy.");
                        assert.ok(isRecord(err.data));
                        assert.equal(err.data.status, 403);
                        assert.equal(err.data.type, "https://problems.plurnk.xyz/daemon/update/update-disabled");
                        assert.ok(isRecord(err.data.problem));
                        assert.equal(err.data.problem.status, 403);
                        assert.equal(err.data.problem.detail, "Service update is disabled by operator policy.");
                        return true;
                    },
                );
            });
        } finally {
            await h.close();
        }
    });

    test("{§acp-action-binding} {§session-model-selection}: workspace-scoped models.providers, models.list, providers/list, and workspace.create secret config (#716)", async () => {
        const h = await createHarness({
            extraWorkspaces: [
                {
                    id: 2,
                    name: "beta",
                    projectRoot: "/workspace/beta",
                    projectLabel: "beta",
                    createdAt: "2026-10-25T00:00:00.000Z",
                    archivedAt: null,
                },
            ],
        });
        try {
            const seenProviderScopes: Array<number | undefined> = [];
            const seenModelScopes: Array<number | undefined> = [];
            const seenAliasScopes: Array<number | undefined> = [];
            let createdConfig: unknown = null;

            const origListModelProviders = h.port.listModelProviders?.bind(h.port);
            h.port.listModelProviders = async (scope) => {
                seenProviderScopes.push(scope?.workspaceId);
                return origListModelProviders !== undefined ? await origListModelProviders(scope) : { providers: [] };
            };
            const origListModels = h.port.listModels.bind(h.port);
            h.port.listModels = (query: Parameters<typeof h.port.listModels>[0], scope?: { readonly workspaceId?: number }) => {
                seenModelScopes.push(scope?.workspaceId);
                return origListModels(query);
            };
            const origListProviders = h.port.listProviders.bind(h.port);
            h.port.listProviders = (scope?: { readonly workspaceId?: number }) => {
                seenAliasScopes.push(scope?.workspaceId);
                return origListProviders();
            };
            const origCreateWorkspace = h.port.createWorkspace.bind(h.port);
            h.port.createWorkspace = async (args) => {
                createdConfig = args?.config ?? null;
                return await origCreateWorkspace({ name: args?.name });
            };

            const stream = createWebSocketStream(h.wsUrl, { WebSocket: WsConstructor });
            await createAcpClient().connectWith(stream, async (ctx) => {
                await ctx.request("_plurnk/action", {
                    kind: "models.providers",
                    params: { workspace: "beta" },
                });
                await ctx.request("_plurnk/action", {
                    kind: "models.list",
                    params: { workspaceId: 2, availability: "all", limit: 1 },
                });
                await ctx.request(methods.agent.providers.list, {
                    _meta: { plurnk: { workspaceId: 2 } },
                });
                await ctx.request("_plurnk/action", {
                    kind: "workspace.create",
                    params: {
                        name: "gamma",
                        config: {
                            PLURNK_MODEL: "fast",
                            TENANT_CUSTOM_TOKEN: { value: "sk-gamma", secret: true },
                        },
                    },
                });
            });

            assert.deepEqual(seenProviderScopes, [2]);
            assert.deepEqual(seenModelScopes, [2]);
            assert.deepEqual(seenAliasScopes, [2]);
            assert.deepEqual(createdConfig, {
                PLURNK_MODEL: "fast",
                TENANT_CUSTOM_TOKEN: { value: "sk-gamma", secret: true },
            });
        } finally {
            await h.close();
        }
    });

    test("{§acp-action-binding} {§acp-plurnk-metadata} {§functionality-coordinator}: session-scoped skills/mcp list and toggles isolate configOptions, availableCommands, and SkillReference resolution per session (#1840)", async () => {
        const h = await createHarness();
        try {
            const origListActions = h.port.listModuleActions.bind(h.port);
            const origInvokeAction = h.port.invokeModuleAction.bind(h.port);
            const selectedBySession = new Map<number, Set<string>>();
            const isSelected = (sessionId: number | undefined, alias: string, defaultActive: boolean): boolean => {
                if (sessionId === undefined) return defaultActive;
                const set = selectedBySession.get(sessionId);
                if (set !== undefined && set.has(alias)) return true;
                if (set !== undefined && set.has(`!${alias}`)) return false;
                return defaultActive;
            };

            h.port.listModuleActions = () => [
                ...origListActions(),
                {
                    name: "session.skills.list",
                    scope: "session" as const,
                    inputSchema: { type: "object", properties: {} },
                    outputSchema: { type: "object" },
                },
                {
                    name: "session.skills.enable",
                    scope: "session" as const,
                    inputSchema: { type: "object", properties: { alias: { type: "string" } }, required: ["alias"] },
                    outputSchema: { type: "object" },
                },
                {
                    name: "session.skills.disable",
                    scope: "session" as const,
                    inputSchema: { type: "object", properties: { alias: { type: "string" } }, required: ["alias"] },
                    outputSchema: { type: "object" },
                },
                {
                    name: "session.skills.remove",
                    scope: "session" as const,
                    inputSchema: { type: "object", properties: { alias: { type: "string" } }, required: ["alias"] },
                    outputSchema: { type: "object" },
                },
            ];
            h.port.invokeModuleAction = async (name, params, context) => {
                if (name === "session.skills.list") {
                    const sid = context.scope === "session" ? context.sessionId : undefined;
                    const auditSelected = isSelected(sid, "audit-kit", false);
                    return {
                        family: "skills",
                        definitions: [
                            {
                                alias: "audit-kit",
                                origin: "host",
                                ...(auditSelected
                                    ? { state: "active" }
                                    : { state: "disabled", posture: "opt-in" }),
                                detail: { description: "Opt-in audit checklist" },
                            },
                        ],
                    };
                }
                if (name === "session.skills.enable" && context.scope === "session") {
                    const alias = String(params.alias);
                    const set = selectedBySession.get(context.sessionId) ?? new Set<string>();
                    set.delete(`!${alias}`);
                    set.add(alias);
                    selectedBySession.set(context.sessionId, set);
                    return { status: 200, family: "skills", alias };
                }
                if (name === "session.skills.disable" && context.scope === "session") {
                    const alias = String(params.alias);
                    const set = selectedBySession.get(context.sessionId) ?? new Set<string>();
                    set.delete(alias);
                    set.add(`!${alias}`);
                    selectedBySession.set(context.sessionId, set);
                    return { status: 200, family: "skills", alias };
                }
                if (name === "session.skills.remove" && context.scope === "session") {
                    const alias = String(params.alias);
                    const set = selectedBySession.get(context.sessionId);
                    set?.delete(alias);
                    set?.delete(`!${alias}`);
                    return { status: 200, family: "skills", alias, removed: true };
                }
                return origInvokeAction(name, params, context);
            };

            const stream = createWebSocketStream(h.wsUrl, { WebSocket: WsConstructor });
            await createAcpClient().connectWith(stream, async (ctx) => {
                const sessA = await ctx.request(methods.agent.session.new, {
                    cwd: "/workspace/alpha",
                    _meta: { plurnk: { name: "sess-a" } },
                });
                const sessB = await ctx.request(methods.agent.session.new, {
                    cwd: "/workspace/alpha",
                    _meta: { plurnk: { name: "sess-b" } },
                });

                // Initially opt-in -> currentValue is false and omitted from availableCommands on both sessions
                const optA0 = sessA.configOptions?.find((c) => c.configId === "skills:audit-kit");
                assert.equal(optA0?.type, "boolean");
                assert.equal(optA0?.currentValue, false);
                assert.equal(sessA.availableCommands?.some((c) => c.name === "audit-kit"), false);
                assert.equal(sessB.availableCommands?.some((c) => c.name === "audit-kit"), false);

                // Toggle on sess-a via session/set_config_option -> routes to session.skills.enable for sess-a only
                const toggledA = await ctx.request(methods.agent.session.setConfigOption, {
                    sessionId: sessA.sessionId,
                    configId: "skills:audit-kit",
                    type: "boolean",
                    value: true,
                });
                assert.equal(
                    toggledA.configOptions.find((c) => c.configId === "skills:audit-kit")?.currentValue,
                    true,
                );

                const optsA = await ctx.request(methods.agent.session.options, {
                    cwd: "/workspace/alpha",
                    sessionId: sessA.sessionId,
                });
                const optsB = await ctx.request(methods.agent.session.options, {
                    cwd: "/workspace/alpha",
                    sessionId: sessB.sessionId,
                });
                assert.equal(optsA.availableCommands?.some((c) => c.type === "skill" && c.name === "audit-kit"), true);
                assert.equal(optsB.availableCommands?.some((c) => c.type === "skill" && c.name === "audit-kit"), false);
                assert.equal(
                    optsB.configOptions?.find((c) => c.configId === "skills:audit-kit")?.currentValue,
                    false,
                );

                // SkillReference block succeeds on sess-a and fails -32602 on sess-b
                const promptedA = await ctx.request(methods.agent.session.prompt, {
                    sessionId: sessA.sessionId,
                    prompt: [
                        { type: "skill", name: "audit-kit" },
                        { type: "text", text: "Run the audit." },
                    ],
                });
                assert.ok(typeof promptedA.messageId === "string" && promptedA.messageId.length > 0);
                await assert.rejects(
                    () =>
                        ctx.request(methods.agent.session.prompt, {
                            sessionId: sessB.sessionId,
                            prompt: [
                                { type: "skill", name: "audit-kit" },
                                { type: "text", text: "Run the audit." },
                            ],
                        }),
                    (err: { code?: number }) => err.code === -32602,
                );
            });
        } finally {
            await h.close();
        }
    });
});
