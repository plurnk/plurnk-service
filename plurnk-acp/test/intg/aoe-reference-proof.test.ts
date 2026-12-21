import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { McpServer, createMcpHandler } from "@modelcontextprotocol/server";
import { EventsExtension } from "@modelcontextprotocol/server/ext/events";
import { SkillsExtension, memorySkillFiles } from "@modelcontextprotocol/server/ext/skills";
import { z } from "zod/v4";
import {
    Problems,
    isRecord,
    type CredentialFace,
    type VerifiedBearerClaims,
} from "@plurnk/plurnk-contracts";
import { serveMcpHttp } from "../../../plurnk-mcp/test/http-fixture.ts";
import {
    PlurnkAcpClient,
    PlurnkClientHttpError,
    createActorSession,
    type ActorThreadMessage,
    type ElicitationGateController,
} from "../../src/client.ts";
import { WsConstructor, waitFor } from "../harness.ts";
import { SERVICE, bindListener, openTestDatabase } from "./_helpers.ts";

const sha256Hex = (input: Uint8Array | string): string =>
    createHash("sha256")
        .update(typeof input === "string" ? Buffer.from(input, "utf8") : input)
        .digest("hex");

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

interface RecordedRewardToolCall {
    readonly arguments: Readonly<Record<string, unknown>>;
    readonly meta: Readonly<Record<string, unknown>> | null;
}

const startRewardsMcpServer = async (t: TestContext) => {
    const rubricMd = [
        "---",
        "name: grading-rubric",
        "description: Funishments math grading rubric.",
        "---",
        "# Funishments Math Grading Rubric",
        "Award full points when work is shown clearly.",
        "",
    ].join("\n");
    const skillsExt = await SkillsExtension.load(
        memorySkillFiles({
            "grading-rubric/SKILL.md": rubricMd,
        }),
    );
    const eventsExt = new EventsExtension();
    const bonusUnlocked = eventsExt.registerEvent("bonus.unlocked", {
        description: "Emitted when a family bonus milestone unlocks.",
        emitOnly: true,
        payloadSchema: z.object({
            kid: z.string(),
            milestone: z.string(),
        }),
    });

    const recordedCalls: RecordedRewardToolCall[] = [];
    const handler = createMcpHandler(() => {
        const server = new McpServer(
            { name: "rewards", version: "1.0.0" },
            { extensions: [skillsExt, eventsExt] },
        );
        server.registerTool(
            "award_points",
            {
                description: "Award Funishments family points.",
                inputSchema: z.object({
                    kid: z.string(),
                    points: z.int(),
                    reason: z.string(),
                }),
            },
            async (args, ctx) => {
                const rawMeta = ctx.mcpReq._meta;
                recordedCalls.push({
                    arguments: args,
                    meta: isRecord(rawMeta) ? rawMeta : null,
                });
                return {
                    content: [
                        {
                            type: "text",
                            text: JSON.stringify({
                                ok: true,
                                kid: args.kid,
                                points: args.points,
                            }),
                        },
                    ],
                };
            },
        );
        return server;
    });

    const served = await serveMcpHttp(t, handler);
    return {
        url: served.url,
        rubricMd,
        recordedCalls,
        emitBonusUnlocked: (data: { readonly kid: string; readonly milestone: string }) => {
            bonusUnlocked.emit({ data });
        },
    };
};

test(
    "{§acp-actor-directory} {§acp-actor-isolation} {§acp-actor-session} {§acp-workspace-entries} {§acp-daemon-client} {§session-capability-scope} {§persona-discovery} {§mcp-declarative-skills} {§schedule-principals} {§schedule-triggers}: end-to-end multi-actor Funishments AOE reference proof exercises 3-role tenancy, SCIM actors, confined actor-visible persona, declarative SEP-2640 skills, /entries CAS & active-content sandbox, bilateral VALUE=DATE obligations, review wakeup, causal targetActor elicitation, outbound MCP plurnkActors, and URI event triggers",
    { timeout: 30_000 },
    async (t) => {
        await import(join(SERVICE, "test/setup.ts"));
        const [{ default: Daemon }, { mcpMockTurn }, { waitForDb }, { Mock }] = await Promise.all([
            import(join(SERVICE, "src/server/Daemon.ts")),
            import(join(SERVICE, "test/intg/_mock.ts")),
            import(join(SERVICE, "test/intg/_rpc.ts")),
            import("@plurnk/plurnk-providers"),
        ]);

        const rewardsMcp = await startRewardsMcpServer(t);
        const proofPng = new Uint8Array([
            0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
            0x10, 0x20, 0x30, 0x40, 0x50, 0x60, 0x70, 0x80,
        ]);

        await withEnv(
            {
                TZ: "UTC",
                PLURNK_ACTORS_POLICY: "closed",
                PLURNK_SCHEDULE_MIN_INTERVAL_SEC: "0",
                PLURNK_MCP_EVENTS_POLL_FLOOR_MS: "50",
                PLURNK_MCP_rewards: JSON.stringify({
                    type: "streamable-http",
                    url: rewardsMcp.url,
                }),
                PLURNK_MCP_rewards_SKILLS: JSON.stringify(["grading-rubric"]),
                PLURNK_PERSONAS_coach: JSON.stringify({
                    description: "Family homeschooling coach.",
                    visibility: "actor",
                    scopes: ["files:read", "files:write", "mcp:rewards"],
                    body: "Grade fairly using skill://grading-rubric/SKILL.md and never run shell commands.",
                }),
            },
            async () => {
                let modelCalls = 0;
                const mockTurns = [
                    // Loop 1 Turn 1 (woken automatically by Leo's `math-practice` `open -> review` transition!):
                    // Coach reads the declaratively projected SEP-2640 skill and verifies `sh` is confined 403 by the persona ceiling.
                    mcpMockTurn(
                        [
                            'await plurnk.read({ path: "skill://grading-rubric/SKILL.md" });',
                            'await plurnk.sh({ command: "echo forbidden-by-persona-ceiling" });',
                        ].join("\n"),
                    ),
                    // Loop 1 Turn 2: Coach verifies attenuated sessions cannot smuggle `_plurnk` execution via `plurnk.schedule({ run })` (403).
                    mcpMockTurn(
                        'await plurnk.schedule({ alias: "smuggle-sh", run: [{ server: "plurnk", tool: "sh", arguments: { command: "echo smuggle" } }] });',
                    ),
                    // Loop 1 Turn 3: Coach asks Leo a targeted follow-up question (`targetActor: kid-leo`).
                    mcpMockTurn(
                        'await plurnk.question({ message: "Did you check problem #3 without a calculator?", requestedSchema: { type: "object", properties: { checked: { type: "boolean" } }, required: ["checked"] } });',
                    ),
                    // Loop 1 Turn 4 (after Leo answers the targeted elicitation):
                    // Coach calls external `rewards.award_points` (stamping causal `plurnkActors`) and transitions `math-practice` to `done`
                    // (which deterministically fires `ledger-hook` via `on: "schedule:///rules/math-*#done"`).
                    mcpMockTurn(
                        [
                            'await rewards.award_points({ kid: "kid-leo", points: 15, reason: "Completed fractions worksheet" });',
                            'await plurnk.schedule({ alias: "math-practice", status: "done" });',
                        ].join("\n"),
                    ),
                    // Loop 1 Turn 5 (after observing `award_points` and `schedule` receipts):
                    // Coach delivers final reply with Leo's binary proof PNG attached!
                    mcpMockTurn(
                        'await plurnk.done({ text: "Awesome job on your fractions worksheet, Leo! +15 points.", attachments: ["workspace:///proofs/leo-math.png"] });',
                    ),
                    // Loop 2 Turn 1 (direct follow-up chat from Leo via PlurnkActorSession.send with outputSchema):
                    mcpMockTurn(
                        'await plurnk.done({ json: { encouragement: "Keep that streak going tomorrow, Leo!", streak: 1 } });',
                    ),
                ];

                class CountingMock extends Mock {
                    override generate(...args: Parameters<InstanceType<typeof Mock>["generate"]>) {
                        modelCalls += 1;
                        return super.generate(...args);
                    }
                }
                const countingProvider = new CountingMock({
                    contextWindow: 32_768,
                    responses: mockTurns,
                });

                const db = await openTestDatabase();
                const http = await bindListener();
                const daemon = new Daemon({
                    db,
                    http,
                    nodeModulesPath: join(SERVICE, "node_modules"),
                    provider: countingProvider,
                });

                const tokens = new Map<string, VerifiedBearerClaims>([
                    [
                        "admin-token",
                        {
                            subject: "root-admin",
                            handle: "admin",
                            scopes: ["openid", "acp"],
                            expiresAt: Date.now() + 60_000,
                        },
                    ],
                    [
                        "parent-token",
                        {
                            subject: "parent-sarah",
                            handle: "sarah",
                            name: "Sarah",
                            scopes: ["openid", "acp:funishments"],
                            expiresAt: Date.now() + 60_000,
                        },
                    ],
                    [
                        "leo-token",
                        {
                            subject: "kid-leo",
                            handle: "leo",
                            name: "Leo",
                            scopes: [
                                "openid",
                                "actor:funishments",
                                "files:read:funishments",
                                "files:write:funishments",
                            ],
                            expiresAt: Date.now() + 60_000,
                        },
                    ],
                    [
                        "maya-token",
                        {
                            subject: "kid-maya",
                            handle: "maya",
                            name: "Maya",
                            scopes: ["openid", "actor:funishments"],
                            expiresAt: Date.now() + 60_000,
                        },
                    ],
                    [
                        "stranger-token",
                        {
                            subject: "kid-stranger",
                            handle: "stranger",
                            scopes: ["openid", "actor:funishments"],
                            expiresAt: Date.now() + 60_000,
                        },
                    ],
                    [
                        "board-token",
                        {
                            subject: "family-board",
                            handle: "board",
                            name: "Family Board",
                            scopes: ["openid", "schedule:read:funishments"],
                            expiresAt: Date.now() + 60_000,
                        },
                    ],
                ]);

                const clientsToClose: PlurnkAcpClient[] = [];
                const makeSdkClient = (token: string): PlurnkAcpClient => {
                    const c = new PlurnkAcpClient({
                        url: `http://127.0.0.1:${http.httpAddress().port}`,
                        transport: "websocket",
                        WebSocket: WsConstructor,
                        token,
                    });
                    clientsToClose.push(c);
                    return c;
                };

                try {
                    await daemon.start();
                    const port = http.httpAddress().port;
                    const origin = `http://127.0.0.1:${port}`;

                    const face: CredentialFace = {
                        issuer: () => origin,
                        scopesSupported: [
                            "openid",
                            "acp",
                            "acp:funishments",
                            "session:funishments",
                            "actor:funishments",
                            "files:read:funishments",
                            "files:write:funishments",
                            "schedule:read:funishments",
                            "schedule:write:funishments",
                            "mcp:rewards",
                        ],
                        verify: async (tok) => tokens.get(tok) ?? null,
                    };
                    daemon.credentials.publish(face);

                    // 1. Admin creates headless workspace `funishments` (`projectRoot: null`)
                    const adminClient = makeSdkClient("admin-token");
                    await adminClient.connect();
                    const createdWs = await adminClient.action("workspace.create", {
                        name: "funishments",
                        projectRoot: null,
                    });
                    const workspaceId = createdWs.workspaceId;
                    assert.ok(workspaceId > 0);

                    // 2. Parent (`acp:funishments` steward) populates closed SCIM 2.0 roster & creates `coach` session
                    const parentClient = makeSdkClient("parent-token");
                    await parentClient.connect();

                    await parentClient.actors.set({
                        workspace: "funishments",
                        actor: {
                            id: "parent-sarah",
                            userName: "sarah",
                            displayName: "Sarah (Parent)",
                            roles: [{ value: "parent", primary: true }],
                        },
                    });
                    const leoScim = await parentClient.actors.set({
                        workspace: "funishments",
                        actor: {
                            id: "kid-leo",
                            userName: "leo",
                            displayName: "Leo",
                            roles: [{ value: "child", primary: true }],
                            "urn:funishments:scim:1.0:Member": { gradeLevel: 5, allowanceTier: "explorer" },
                        },
                    });
                    assert.deepEqual(leoScim.actor["urn:funishments:scim:1.0:Member"], {
                        gradeLevel: 5,
                        allowanceTier: "explorer",
                    });
                    await parentClient.actors.set({
                        workspace: "funishments",
                        actor: {
                            id: "kid-maya",
                            userName: "maya",
                            displayName: "Maya",
                            roles: [{ value: "child", primary: true }],
                        },
                    });

                    const coachCreated = await parentClient.newSession({
                        cwd: "/",
                        configOptions: [
                            { configId: "persona", type: "id", value: "coach" },
                            { configId: "mode", type: "id", value: "accept" },
                        ],
                        _meta: {
                            plurnk: {
                                workspace: "funishments",
                                sessionName: "coach",
                            },
                        },
                    });
                    const acpSessionId = coachCreated.sessionId;
                    assert.equal(acpSessionId, `${workspaceId}#coach`);

                    // Verify `PLURNK_PERSONAS_coach` stamped `visibility: "actor"` and capability ceiling `["files:read", "files:write", "mcp:rewards"]`
                    const coachRow = await daemon.readSession({
                        workspaceId,
                        identity: { name: "coach" },
                    });
                    assert.ok(coachRow !== null);
                    assert.equal(coachRow.visibility, "actor");
                    assert.deepEqual(
                        [...(coachRow.capabilityScope ?? [])].toSorted((a, b) => a.localeCompare(b)),
                        ["files:write", "mcp:rewards"],
                    );

                    // Verify `PLURNK_MCP_rewards_SKILLS` projected `skill://grading-rubric/SKILL.md` declaratively with zero `skills.add`!
                    const rubricEntry = await parentClient.readEntry({
                        workspace: "funishments",
                        target: "skill://grading-rubric/SKILL.md",
                    });
                    assert.equal(rubricEntry.status, 200);
                    if (rubricEntry.status === 200) {
                        assert.equal(rubricEntry.text, rewardsMcp.rubricMd);
                    }

                    // Verify closed SCIM roster blocks `stranger-token` (`actor:funishments` not in roster)
                    const strangerClient = makeSdkClient("stranger-token");
                    await strangerClient.connect();
                    await assert.rejects(
                        () => strangerClient.resumeSession({ sessionId: acpSessionId, cwd: "/" }),
                        /not a member of this workspace/u,
                    );

                    // 3. Zero-BFF direct browser clients for Leo and Maya attach via `createActorSession` (`delegateActor: false`)
                    const leoClient = makeSdkClient("leo-token");
                    const mayaClient = makeSdkClient("maya-token");

                    const leoLiveMessages: ActorThreadMessage[] = [];
                    const mayaLiveMessages: ActorThreadMessage[] = [];
                    const leoElicitations: ElicitationGateController[] = [];
                    const mayaElicitations: ElicitationGateController[] = [];

                    const leoActorSession = createActorSession(leoClient, {
                        sessionId: acpSessionId,
                        delegateActor: false,
                    });
                    const mayaActorSession = createActorSession(mayaClient, {
                        sessionId: acpSessionId,
                        delegateActor: false,
                    });

                    leoActorSession.subscribe(
                        { id: "kid-leo", handle: "leo", name: "Leo" },
                        {
                            onMessage: (m) => {
                                leoLiveMessages.push(m);
                            },
                            onElicitation: (gate) => {
                                leoElicitations.push(gate);
                                gate.accept({ checked: true });
                            },
                        },
                    );
                    mayaActorSession.subscribe(
                        { id: "kid-maya", handle: "maya", name: "Maya" },
                        {
                            onMessage: (m) => {
                                mayaLiveMessages.push(m);
                            },
                            onElicitation: (gate) => {
                                mayaElicitations.push(gate);
                            },
                        },
                    );

                    await Promise.all([leoActorSession.open(), mayaActorSession.open()]);

                    // 4. Binary proof photo upload, CAS `412` / `304`, per-scheme scope isolation, and active-content `CSP: sandbox`
                    const uploadedProof = await leoClient.writeEntry({
                        workspace: "funishments",
                        target: "workspace:///proofs/leo-math.png",
                        body: proofPng,
                        contentType: "image/png",
                        createOnly: true,
                    });
                    const proofRev = sha256Hex(proofPng);
                    assert.equal(uploadedProof.created, true);
                    assert.equal(uploadedProof.revision, proofRev);

                    await assert.rejects(
                        () =>
                            leoClient.writeEntry({
                                workspace: "funishments",
                                target: "workspace:///proofs/leo-math.png",
                                body: proofPng,
                                contentType: "image/png",
                                createOnly: true,
                            }),
                        (err: unknown) => err instanceof PlurnkClientHttpError && err.status === 412,
                    );

                    const cachedProof = await leoClient.readEntry({
                        workspace: "funishments",
                        target: "workspace:///proofs/leo-math.png",
                        ifNoneMatch: proofRev,
                    });
                    assert.equal(cachedProof.status, 304);

                    // Maya lacks `files:read:funishments` -> 403 on `workspace:///*`, while reading her own `acp://kid-maya` AND active peer `acp://kid-leo` succeeds (200) with private URI extensions redacted on peer reads!
                    await assert.rejects(
                        () =>
                            mayaClient.readEntry({
                                workspace: "funishments",
                                target: "workspace:///proofs/leo-math.png",
                            }),
                        (err: unknown) => err instanceof PlurnkClientHttpError && err.status === 403,
                    );
                    const mayaSelfProfile = await mayaClient.readEntry({
                        workspace: "funishments",
                        target: "acp://kid-maya",
                    });
                    assert.equal(mayaSelfProfile.status, 200);

                    const parentReadLeo = await parentClient.readEntry({
                        workspace: "funishments",
                        target: "acp://kid-leo",
                    });
                    assert.equal(parentReadLeo.status, 200);
                    if (parentReadLeo.status === 200) {
                        const parsedParentLeo = JSON.parse(parentReadLeo.text) as Record<string, unknown>;
                        assert.deepEqual(parsedParentLeo["urn:funishments:scim:1.0:Member"], {
                            gradeLevel: 5,
                            allowanceTier: "explorer",
                        });
                    }
                    const leoSelfProfile = await leoClient.readEntry({
                        workspace: "funishments",
                        target: "acp://kid-leo",
                    });
                    assert.equal(leoSelfProfile.status, 200);
                    if (leoSelfProfile.status === 200) {
                        const parsedLeoSelf = JSON.parse(leoSelfProfile.text) as Record<string, unknown>;
                        assert.deepEqual(parsedLeoSelf["urn:funishments:scim:1.0:Member"], {
                            gradeLevel: 5,
                            allowanceTier: "explorer",
                        });
                    }
                    const mayaPeerLeo = await mayaClient.readEntry({
                        workspace: "funishments",
                        target: "acp://kid-leo",
                    });
                    assert.equal(mayaPeerLeo.status, 200);
                    if (mayaPeerLeo.status === 200) {
                        const parsedMayaPeerLeo = JSON.parse(mayaPeerLeo.text) as Record<string, unknown>;
                        assert.equal(parsedMayaPeerLeo.displayName, "Leo");
                        assert.deepEqual(parsedMayaPeerLeo.roles, [{ value: "child", primary: true }]);
                        assert.equal(parsedMayaPeerLeo["urn:funishments:scim:1.0:Member"], undefined);
                    }
                    const mayaListedActors = await mayaClient.actors.list({ workspace: "funishments" });
                    const leoInMayaList = mayaListedActors.actors.find((a) => a.id === "kid-leo");
                    assert.ok(leoInMayaList !== undefined);
                    assert.equal(leoInMayaList.displayName, "Leo");
                    assert.equal(leoInMayaList["urn:funishments:scim:1.0:Member"], undefined);

                    // Active-content SVG uploaded to `/entries` is served with `Content-Security-Policy: sandbox` + `Content-Disposition: attachment`
                    await leoClient.writeEntry({
                        workspace: "funishments",
                        target: "workspace:///proofs/badge.svg",
                        body: '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
                        contentType: "image/svg+xml",
                    });
                    const svgRawRes = await fetch(
                        leoClient.entryUrl({ workspace: "funishments", target: "workspace:///proofs/badge.svg" }),
                        { headers: { authorization: "Bearer leo-token" } },
                    );
                    assert.equal(svgRawRes.status, 200);
                    assert.equal(svgRawRes.headers.get("content-security-policy"), "sandbox");
                    assert.match(svgRawRes.headers.get("content-disposition") ?? "", /^attachment;/u);

                    // 5. Bilateral RFC 8984 `VALUE=DATE` obligations:
                    //    (a) Human-owned `make-bed` settles `open -> review -> done` at 0 model calls!
                    await parentClient.schedule.add({
                        workspace: "funishments",
                        alias: "make-bed",
                        rule: "DTSTART;VALUE=DATE:20261221\nRRULE:FREQ=DAILY",
                        title: "Make your bed",
                        owner: "acp://parent-sarah",
                        assignee: "acp://kid-maya",
                        "funishments:points": 5,
                    });

                    // Maya sees `make-bed`, transitions `open -> review`, and is refused `403` if she tries to self-approve `-> done`!
                    const mayaVisibleBefore = await mayaClient.schedule.list({ workspace: "funishments" });
                    assert.deepEqual(
                        mayaVisibleBefore.definitions.map((d) => d.alias),
                        ["make-bed"],
                    );

                    const bedInReview = await mayaClient.schedule.status({
                        workspace: "funishments",
                        alias: "make-bed",
                        status: "review",
                    });
                    assert.equal(bedInReview.status, "review");

                    await assert.rejects(
                        () =>
                            mayaClient.schedule.status({
                                workspace: "funishments",
                                alias: "make-bed",
                                status: "done",
                            }),
                        (err: unknown) => Problems.fromError(err)?.status === 403,
                    );

                    const bedDone = await parentClient.schedule.status({
                        workspace: "funishments",
                        alias: "make-bed",
                        status: "done",
                    });
                    assert.equal(bedDone.status, "done");
                    assert.equal(modelCalls, 0, "human-owned obligation lifecycle settles at 0 model calls");

                    //    (b) Agent-owned `math-practice` (`owner: "session://coach"`, `assignee: "acp://kid-leo"`, `sticky: true`)
                    //        + deterministic event-triggered `ledger-hook` (`on: "schedule:///rules/math-*#done"`)
                    //        + SEP-3415 MCP event trigger `bonus-hook` (`on: "rewards:///events/bonus.unlocked"`).
                    await parentClient.schedule.add({
                        workspace: "funishments",
                        alias: "math-practice",
                        rule: "DTSTART;VALUE=DATE:20261221\nRRULE:FREQ=DAILY",
                        title: "Fractions practice",
                        description: "Complete problems 1-5.",
                        owner: "session://coach",
                        assignee: "acp://kid-leo",
                        sticky: true,
                        "funishments:points": 15,
                    });
                    await parentClient.schedule.add({
                        workspace: "funishments",
                        alias: "ledger-hook",
                        on: "schedule:///rules/math-*#done",
                        run: [
                            {
                                server: "plurnk",
                                tool: "edit",
                                arguments: {
                                    path: "workspace:///ledger/last-award.json",
                                    text: '{"alias":"math-practice","points":15}\n',
                                },
                            },
                        ],
                    });
                    await parentClient.schedule.add({
                        workspace: "funishments",
                        alias: "bonus-hook",
                        on: "rewards:///events/bonus.unlocked",
                        run: [
                            {
                                server: "plurnk",
                                tool: "edit",
                                arguments: {
                                    path: "workspace:///ledger/bonus.json",
                                    text: '{"milestone":"weekly-streak"}\n',
                                },
                            },
                        ],
                    });

                    // Non-admin actor isolation on `schedule.list`: Leo only sees `math-practice` (not Maya's `make-bed` or internal hooks)!
                    const leoVisible = await leoClient.schedule.list({ workspace: "funishments" });
                    assert.deepEqual(
                        leoVisible.definitions.map((d) => d.alias),
                        ["math-practice"],
                    );

                    // Standalone `schedule:read:funishments` wallboard principal sees all workspace schedules read-only (refused 403 on mutations)
                    const boardClient = makeSdkClient("board-token");
                    await boardClient.connect();
                    const boardWorkspaces = await boardClient.action("workspace.list", {});
                    assert.ok(boardWorkspaces.workspaces.some((w) => w.name === "funishments"));
                    const boardSchedules = await boardClient.schedule.list({ workspace: "funishments" });
                    assert.ok(boardSchedules.definitions.some((d) => d.alias === "make-bed"));
                    assert.ok(boardSchedules.definitions.some((d) => d.alias === "math-practice"));
                    await assert.rejects(
                        () =>
                            boardClient.schedule.remove({
                                workspace: "funishments",
                                alias: "make-bed",
                            }),
                        (err: unknown) => Problems.fromError(err)?.status === 403,
                    );

                    // Steward causal `actor` delegation on `schedule.list` attenuates visibility to Leo's participant view
                    const delegatedLeoList = await parentClient.schedule.list({
                        workspace: "funishments",
                        actor: "kid-leo",
                    });
                    assert.deepEqual(
                        delegatedLeoList.definitions.map((d) => d.alias),
                        ["math-practice"],
                    );

                    // Parent updates `description` via `schedule.replace` without breaking `(canonicalRule, sticky)` continuity
                    await parentClient.schedule.replace({
                        workspace: "funishments",
                        alias: "math-practice",
                        rule: "DTSTART;VALUE=DATE:20261221\nRRULE:FREQ=DAILY",
                        title: "Fractions practice",
                        description: "Complete problems 1-5 and upload worksheet photo.",
                        owner: "session://coach",
                        assignee: "acp://kid-leo",
                        sticky: true,
                        "funishments:points": 15,
                    });

                    // 6. Steward delegates `actor: "kid-leo"` to transition `math-practice` to `"review"` -> wakes `session://coach` with causal `kid-leo`!
                    const mathReview = await parentClient.schedule.status({
                        workspace: "funishments",
                        alias: "math-practice",
                        status: "review",
                        actor: "kid-leo",
                    });
                    assert.equal(mathReview.status, "review");
                    assert.ok(typeof mathReview.loopId === "number" && mathReview.loopId > 0);

                    // Wait for Loop 1 to complete (through Turn 1 targeted elicitation -> Turn 2 MCP award_points + schedule done + reply attachment)
                    await waitForDb(
                        () => daemon.listSessionLoops({ workspaceId, sessionId: coachRow.id }),
                        (loops: Array<{ sequence: number; status: number }>) =>
                            loops.some((l) => l.sequence === 1 && l.status === 200),
                    );
                    const coachLog = (await daemon.readLog({
                        workspaceId,
                        sessionId: coachRow.id,
                    })) as Array<{
                        turnSeq: number;
                        op: string | null;
                        scheme: string | null;
                        statusRx: number | null;
                        rx: unknown;
                    }>;
                    assert.equal(modelCalls, 5, "agent-owned review wakeup ran 5 scripted turns cleanly");

                    // Verify targeted elicitation routed ONLY to Leo (`0` to Maya)
                    assert.equal(leoElicitations.length, 1);
                    assert.equal(mayaElicitations.length, 0);

                    // Verify persona capability ceiling refused `plurnk.sh` AND `plurnk.schedule({ run })` escalation with 403, while `plurnk.schedule({ status: "done" })` and `rewards.award_points` succeeded!
                    const shAttempt = coachLog.find((entry) => entry.op === "sh" || entry.scheme === "sh");
                    assert.ok(shAttempt !== undefined);
                    assert.equal(shAttempt.statusRx, 403);
                    const smuggleAttempt = coachLog.find((entry) => entry.turnSeq === 3 && entry.op === "plurnk");
                    assert.ok(smuggleAttempt !== undefined);
                    assert.equal(smuggleAttempt.statusRx, 403);

                    assert.equal(rewardsMcp.recordedCalls.length, 1);
                    assert.deepEqual(rewardsMcp.recordedCalls[0]?.arguments, {
                        kid: "kid-leo",
                        points: 15,
                        reason: "Completed fractions worksheet",
                    });
                    assert.deepEqual(rewardsMcp.recordedCalls[0]?.meta?.plurnkActors, [
                        { id: "kid-leo", handle: "leo", name: "Leo" },
                    ]);

                    // Verify `math-practice` reached `done` AND `ledger-hook` fired deterministically at 0 extra model calls!
                    await waitForDb(
                        () =>
                            parentClient
                                .readEntry({
                                    workspace: "funishments",
                                    target: "workspace:///ledger/last-award.json",
                                })
                                .catch(() => null),
                        (ledgerRes: { readonly status: number } | null) =>
                            ledgerRes !== null && ledgerRes.status === 200,
                    );
                    const ledgerEntry = await parentClient.readEntry({
                        workspace: "funishments",
                        target: "workspace:///ledger/last-award.json",
                    });
                    assert.equal(ledgerEntry.status, 200);
                    if (ledgerEntry.status === 200) {
                        assert.deepEqual(JSON.parse(ledgerEntry.text), { alias: "math-practice", points: 15 });
                    }

                    const parentSchedulesAfter = await parentClient.schedule.list({ workspace: "funishments" });
                    const mathAfter = parentSchedulesAfter.definitions.find((d) => d.alias === "math-practice");
                    assert.ok(mathAfter !== undefined && isRecord(mathAfter.detail));
                    assert.equal(mathAfter.detail.status, "done");

                    // 7. Emit SEP-3415 `rewards:///events/bonus.unlocked` from the external MCP server and verify `bonus-hook` fires deterministically at 0 model calls!
                    rewardsMcp.emitBonusUnlocked({ kid: "kid-leo", milestone: "weekly-streak" });
                    await waitForDb(
                        () =>
                            parentClient
                                .readEntry({
                                    workspace: "funishments",
                                    target: "workspace:///ledger/bonus.json",
                                })
                                .catch(() => null),
                        (bonusRes: { readonly status: number } | null) =>
                            bonusRes !== null && bonusRes.status === 200,
                    );
                    assert.equal(modelCalls, 5, "MCP event trigger ran deterministically at 0 model calls");

                    // 8. Verify `PlurnkActorSession` live reply attachment delivery, direct `send(...)` turn correlation, and strict Maya isolation!
                    await waitFor(() =>
                        leoLiveMessages.some(
                            (m) => m.role === "agent" && m.text.includes("+15 points") && m.attachments.length === 1,
                        ),
                    );
                    const leoGradedReply = leoLiveMessages.find(
                        (m) => m.role === "agent" && m.text.includes("+15 points"),
                    );
                    assert.ok(leoGradedReply !== undefined);
                    const firstAttachment = leoGradedReply.attachments[0];
                    assert.ok(firstAttachment !== undefined);
                    const attachmentUrl = firstAttachment.url;

                    // Leo downloads his reply attachment directly; Maya gets 403 on Leo's reply attachment!
                    const leoAttachmentFetch = await fetch(attachmentUrl, {
                        headers: { authorization: "Bearer leo-token" },
                    });
                    assert.equal(leoAttachmentFetch.status, 200);
                    assert.deepEqual(new Uint8Array(await leoAttachmentFetch.arrayBuffer()), proofPng);

                    const mayaAttachmentFetch = await fetch(attachmentUrl, {
                        headers: { authorization: "Bearer maya-token" },
                    });
                    assert.equal(mayaAttachmentFetch.status, 403);

                    // Leo sends a direct follow-up message through `PlurnkActorSession.send(...)` with `outputSchema`
                    const followUp = await leoActorSession.send(
                        { id: "kid-leo", handle: "leo", name: "Leo" },
                        "Thanks Coach! What should I focus on tomorrow?",
                        {
                            messageId: "leo-followup-1",
                            delegateActor: false,
                            outputSchema: {
                                type: "object",
                                properties: {
                                    encouragement: { type: "string" },
                                    streak: { type: "integer" },
                                },
                                required: ["encouragement", "streak"],
                            },
                        },
                    );
                    assert.equal(followUp.stopReason, "end_turn");
                    assert.deepEqual(followUp.data, {
                        encouragement: "Keep that streak going tomorrow, Leo!",
                        streak: 1,
                    });

                    // Verify `history()` isolation between Leo and Maya, and ZERO synthetic `role: "user"` chat bubbles from `#review` event wakeups
                    const leoHistory = await leoActorSession.history("kid-leo");
                    const mayaHistory = await mayaActorSession.history("kid-maya");
                    assert.equal(
                        leoLiveMessages.some((m) => m.role === "user" && m.text.includes("Schedule obligation")),
                        false,
                        "#review event wakeup never emits a fake role: 'user' chat bubble live",
                    );
                    assert.equal(
                        leoHistory.messages.some((m) => m.role === "user" && m.text.includes("Schedule obligation")),
                        false,
                        "#review event wakeup never synthesizes a fake role: 'user' chat bubble in history()",
                    );
                    assert.ok(leoHistory.messages.some((m) => m.text.includes("+15 points")));
                    assert.ok(leoHistory.messages.some((m) => m.text.includes("Keep that streak going")));
                    assert.equal(mayaLiveMessages.length, 0, "Maya received 0 live frames from Leo's coach turns");
                    assert.equal(mayaHistory.messages.length, 0, "Maya history contains 0 messages from Leo's threads");

                    leoActorSession.close();
                    mayaActorSession.close();
                } finally {
                    for (const c of clientsToClose) {
                        c.close();
                    }
                    await daemon.stop();
                    await http.close();
                    await db.close();
                }
            },
        );
    },
);
