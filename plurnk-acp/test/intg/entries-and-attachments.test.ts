import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
    ContentBlock,
    PROTOCOL_VERSION,
    SessionUpdate,
    client as createRawAcpClient,
    methods,
    type SessionUpdate as SessionUpdateType,
} from "@agentclientprotocol/sdk/experimental/v2/unstable";
import { createWebSocketStream } from "@agentclientprotocol/sdk/experimental/ws-client";
import {
    Problems,
    type ClientEntryDeleteResult,
    type ClientEntryWriteResult,
    type CredentialFace,
    type VerifiedBearerClaims,
} from "@plurnk/plurnk-contracts";
import { WsConstructor, waitFor } from "../harness.ts";
import { SERVICE, bindListener, openTestDatabase } from "./_helpers.ts";

const sha256Hex = (bytes: Uint8Array | string): string =>
    createHash("sha256")
        .update(typeof bytes === "string" ? Buffer.from(bytes, "utf8") : bytes)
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

test(
    "{§acp-workspace-entries} {§acp-body-reference} {§acp-http-authorization} {§acp-action-binding} {§acp-actor-isolation}: HTTP /acp/<workspaceSpecifier>/entries and /entry enforce CORS, ETag/If-Match/If-None-Match CAS, active-MIME sandbox, binary skill downloads, query-token boundaries, 507-exempt DELETE, and per-scheme principal isolation",
    { timeout: 30_000 },
    async () => {
        await import(join(SERVICE, "test/setup.ts"));
        const [{ default: Daemon }, { mcpMockTurn }, { waitForDb }, { Mock }] = await Promise.all([
            import(join(SERVICE, "src/server/Daemon.ts")),
            import(join(SERVICE, "test/intg/_mock.ts")),
            import(join(SERVICE, "test/intg/_rpc.ts")),
            import("@plurnk/plurnk-providers"),
        ]);

        const projectRoot = await mkdtemp(join(tmpdir(), "plurnk-acp-entries-"));
        const skillAssetsDir = join(projectRoot, ".agents", "skills", "brand-kit", "assets");
        await mkdir(skillAssetsDir, { recursive: true });
        await writeFile(
            join(projectRoot, ".agents", "skills", "brand-kit", "SKILL.md"),
            ["---", "name: brand-kit", "description: Brand assets.", "---", "See assets/logo.png.", ""].join("\n"),
        );
        const rawSkillLogo = Buffer.from([
            0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
            0xff, 0xfe, 0x00, 0x80, 0x42, 0x99, 0xaa, 0xbb,
        ]);
        await writeFile(join(skillAssetsDir, "logo.png"), rawSkillLogo);

        await withEnv(
            {
                PLURNK_ACP_ALLOW_ORIGIN: "https://studio.example.test",
                PLURNK_PERSONAS_analyst: JSON.stringify({
                    description: "Analyst persona",
                    body: "Analyze metrics.",
                }),
            },
            async () => {
                const db = await openTestDatabase();
                const http = await bindListener();
                const daemon = new Daemon({
                    db,
                    http,
                    nodeModulesPath: join(SERVICE, "node_modules"),
                    provider: new Mock({
                        contextWindow: 32768,
                        responses: [
                            mcpMockTurn('await plurnk.done({ text: "Reply for Alice!", attachments: ["workspace:///alice-card.txt"] });'),
                            mcpMockTurn('await plurnk.done({ text: "Reply for Bob!" });'),
                        ],
                    }),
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
                        "session-token",
                        {
                            subject: "driver-id",
                            handle: "driver",
                            scopes: ["openid", "session:rooted-box", "files:read:rooted-box", "files:write:rooted-box"],
                            expiresAt: Date.now() + 60_000,
                        },
                    ],
                    [
                        "alice-actor",
                        {
                            subject: "alice-id",
                            handle: "alice",
                            name: "Alice",
                            scopes: ["openid", "actor:rooted-box"],
                            expiresAt: Date.now() + 60_000,
                        },
                    ],
                    [
                        "bob-actor",
                        {
                            subject: "bob-id",
                            handle: "bob",
                            name: "Bob",
                            scopes: ["openid", "actor:rooted-box"],
                            expiresAt: Date.now() + 60_000,
                        },
                    ],
                    [
                        "files-ro-rooted",
                        {
                            subject: "ro-user",
                            handle: "ro",
                            scopes: ["openid", "files:read:rooted-box"],
                            expiresAt: Date.now() + 60_000,
                        },
                    ],
                    [
                        "files-rw-headless",
                        {
                            subject: "rw-headless",
                            handle: "rw",
                            scopes: ["openid", "files:write:headless-box"],
                            expiresAt: Date.now() + 60_000,
                        },
                    ],
                ]);

                try {
                    await daemon.start();
                    const port = http.httpAddress().port;
                    const origin = `http://127.0.0.1:${port}`;
                    const wsUrl = `ws://127.0.0.1:${port}/acp`;

                    const face: CredentialFace = {
                        issuer: () => origin,
                        scopesSupported: [
                            "openid",
                            "acp",
                            "session:rooted-box",
                            "actor:rooted-box",
                            "files:read:rooted-box",
                            "files:write:rooted-box",
                            "files:write:headless-box",
                        ],
                        verify: async (t) => tokens.get(t) ?? null,
                    };
                    daemon.credentials.publish(face);

                    const { workspaceId: rootedId } = await daemon.createWorkspace({
                        name: "rooted-box",
                        projectRoot,
                    });
                    const { workspaceId: headlessId } = await daemon.createWorkspace({
                        name: "headless-box",
                        projectRoot: null,
                    });
                    await daemon.activateWorkspace({ workspaceId: rootedId });

                    // 1. OPTIONS preflight CORS headers on /acp/<ws>/entries
                    const preflight = await fetch(`${origin}/acp/rooted-box/entries?target=workspace:///doc.md`, {
                        method: "OPTIONS",
                        headers: { origin: "https://studio.example.test" },
                    });
                    assert.equal(preflight.status, 204);
                    assert.equal(preflight.headers.get("access-control-allow-origin"), "https://studio.example.test");
                    const allowMethods = preflight.headers.get("access-control-allow-methods") ?? "";
                    for (const m of ["GET", "HEAD", "PUT", "DELETE", "OPTIONS"]) {
                        assert.match(allowMethods, new RegExp(`\\b${m}\\b`, "u"));
                    }
                    const allowHeaders = (preflight.headers.get("access-control-allow-headers") ?? "").toLowerCase();
                    for (const hName of ["authorization", "content-type", "if-match", "if-none-match", "last-event-id", "mcp-protocol-version"]) {
                        assert.ok(allowHeaders.includes(hName), `missing allow-header ${hName} in ${allowHeaders}`);
                    }
                    const exposeHeaders = (preflight.headers.get("access-control-expose-headers") ?? "").toLowerCase();
                    for (const hName of ["etag", "x-plurnk-revision", "content-disposition"]) {
                        assert.ok(exposeHeaders.includes(hName), `missing expose-header ${hName} in ${exposeHeaders}`);
                    }

                    // 2. Headless workspace PUT/GET/HEAD/DELETE via symbolic <workspaceName> AND numeric <workspaceId> under files:write:headless-box!
                    // Query token rejected on PUT and DELETE (`allowQueryToken: false`).
                    const putQueryTokenRes = await fetch(
                        `${origin}/acp/headless-box/entries?target=${encodeURIComponent("workspace:///badge.png")}&access_token=files-rw-headless`,
                        {
                            method: "PUT",
                            headers: { "content-type": "image/png" },
                            body: rawSkillLogo,
                        },
                    );
                    assert.equal(putQueryTokenRes.status, 401);

                    const putCreateRes = await fetch(
                        `${origin}/acp/headless-box/entries?target=${encodeURIComponent("workspace:///badge.png")}`,
                        {
                            method: "PUT",
                            headers: {
                                authorization: "Bearer files-rw-headless",
                                "content-type": "image/png",
                                "if-none-match": "*",
                            },
                            body: rawSkillLogo,
                        },
                    );
                    assert.equal(putCreateRes.status, 200);
                    const logoRev = sha256Hex(rawSkillLogo);
                    assert.equal(putCreateRes.headers.get("etag"), `"${logoRev}"`);
                    assert.equal(putCreateRes.headers.get("x-plurnk-revision"), logoRev);
                    const putCreateJson = (await putCreateRes.json()) as ClientEntryWriteResult;
                    assert.equal(putCreateJson.created, true);
                    assert.equal(putCreateJson.revision, logoRev);

                    // Repeat PUT with If-None-Match: * fails 412; wrong If-Match fails 412; malformed If-Match fails 400
                    const dupCreate = await fetch(
                        `${origin}/acp/${headlessId}/entries?target=${encodeURIComponent("workspace:///badge.png")}`,
                        {
                            method: "PUT",
                            headers: {
                                authorization: "Bearer files-rw-headless",
                                "content-type": "image/png",
                                "if-none-match": "*",
                            },
                            body: rawSkillLogo,
                        },
                    );
                    assert.equal(dupCreate.status, 412);

                    const badIfMatch = await fetch(
                        `${origin}/acp/${headlessId}/entries?target=${encodeURIComponent("workspace:///badge.png")}`,
                        {
                            method: "PUT",
                            headers: {
                                authorization: "Bearer files-rw-headless",
                                "content-type": "image/png",
                                "if-match": "unquoted-malformed-etag",
                            },
                            body: rawSkillLogo,
                        },
                    );
                    assert.equal(badIfMatch.status, 400);

                    const staleIfMatch = await fetch(
                        `${origin}/acp/${headlessId}/entries?target=${encodeURIComponent("workspace:///badge.png")}`,
                        {
                            method: "PUT",
                            headers: {
                                authorization: "Bearer files-rw-headless",
                                "content-type": "image/png",
                                "if-match": `"${"f".repeat(64)}"`,
                            },
                            body: rawSkillLogo,
                        },
                    );
                    assert.equal(staleIfMatch.status, 412);

                    // GET & HEAD with query token and If-None-Match -> 304
                    const getHeadless = await fetch(
                        `${origin}/acp/${headlessId}/entries?target=${encodeURIComponent("workspace:///badge.png")}&download=1&access_token=files-rw-headless`,
                    );
                    assert.equal(getHeadless.status, 200);
                    assert.equal(getHeadless.headers.get("etag"), `"${logoRev}"`);
                    assert.equal(getHeadless.headers.get("x-plurnk-revision"), logoRev);
                    assert.equal(getHeadless.headers.get("x-content-type-options"), "nosniff");
                    assert.equal(getHeadless.headers.get("cache-control"), "no-store");
                    assert.match(getHeadless.headers.get("content-disposition") ?? "", /^attachment;/u);
                    assert.deepEqual(Buffer.from(await getHeadless.arrayBuffer()), rawSkillLogo);

                    const notModified = await fetch(
                        `${origin}/acp/headless-box/entries?target=${encodeURIComponent("workspace:///badge.png")}`,
                        {
                            headers: {
                                authorization: "Bearer files-rw-headless",
                                "if-none-match": `"${logoRev}"`,
                            },
                        },
                    );
                    assert.equal(notModified.status, 304);
                    assert.equal(notModified.headers.get("etag"), `"${logoRev}"`);
                    assert.equal(notModified.headers.get("x-plurnk-revision"), logoRev);

                    const headRes = await fetch(
                        `${origin}/acp/headless-box/entries?target=${encodeURIComponent("workspace:///badge.png")}`,
                        {
                            method: "HEAD",
                            headers: { authorization: "Bearer files-rw-headless" },
                        },
                    );
                    assert.equal(headRes.status, 200);
                    assert.equal(headRes.headers.get("content-length"), String(rawSkillLogo.byteLength));
                    assert.equal((await headRes.arrayBuffer()).byteLength, 0);

                    // 3. Active-content defense (HTML / SVG) on BOTH /entries AND backported /entry!
                    const activeSvg = '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>';
                    const putSvg = await fetch(
                        `${origin}/acp/rooted-box/entries?target=${encodeURIComponent("workspace:///widget.svg")}`,
                        {
                            method: "PUT",
                            headers: {
                                authorization: "Bearer session-token",
                                "content-type": "image/svg+xml",
                            },
                            body: activeSvg,
                        },
                    );
                    assert.equal(putSvg.status, 200);
                    const svgRev = sha256Hex(activeSvg);

                    const getSvgEntries = await fetch(
                        `${origin}/acp/rooted-box/entries?target=${encodeURIComponent("workspace:///widget.svg")}`,
                        { headers: { authorization: "Bearer files-ro-rooted" } },
                    );
                    assert.equal(getSvgEntries.status, 200);
                    assert.equal(getSvgEntries.headers.get("content-security-policy"), "sandbox");
                    assert.match(getSvgEntries.headers.get("content-disposition") ?? "", /^attachment;/u);
                    assert.equal(getSvgEntries.headers.get("x-content-type-options"), "nosniff");

                    const { sessionId: mainSid } = await daemon.createSession({
                        workspaceId: rootedId,
                        name: "main",
                        visibility: "actor",
                    });
                    const getSvgLegacyEntry = await fetch(
                        `${origin}/acp/${rootedId}/${mainSid}/entry?target=${encodeURIComponent("workspace:///widget.svg")}`,
                        { headers: { authorization: "Bearer admin-token" } },
                    );
                    assert.equal(getSvgLegacyEntry.status, 200);
                    assert.equal(getSvgLegacyEntry.headers.get("etag"), `"${svgRev}"`);
                    assert.equal(getSvgLegacyEntry.headers.get("x-plurnk-revision"), svgRev);
                    assert.equal(getSvgLegacyEntry.headers.get("x-content-type-options"), "nosniff");
                    assert.equal(getSvgLegacyEntry.headers.get("content-security-policy"), "sandbox");
                    assert.match(getSvgLegacyEntry.headers.get("content-disposition") ?? "", /^attachment;/u);

                    const legacyEntry304 = await fetch(
                        `${origin}/acp/${rootedId}/${mainSid}/entry?target=${encodeURIComponent("workspace:///widget.svg")}`,
                        {
                            headers: {
                                authorization: "Bearer admin-token",
                                "if-none-match": `"${svgRev}"`,
                            },
                        },
                    );
                    assert.equal(legacyEntry304.status, 304);

                    // 4. Bundled binary skill asset download via /entries across acp, session, actor, and files:read
                    for (const tok of ["admin-token", "session-token", "alice-actor", "files-ro-rooted"]) {
                        const skillRes = await fetch(
                            `${origin}/acp/rooted-box/entries?target=${encodeURIComponent("skill://brand-kit/assets/logo.png")}`,
                            { headers: { authorization: `Bearer ${tok}` } },
                        );
                        assert.equal(skillRes.status, 200, `skill:// download for ${tok}`);
                        assert.equal(skillRes.headers.get("etag"), `"${logoRev}"`);
                        assert.deepEqual(Buffer.from(await skillRes.arrayBuffer()), rawSkillLogo);
                    }

                    // 5. Per-scheme authorization & cross-session causal actor isolation (WITHOUT ?session= query param!)
                    await daemon.writeEntry({
                        workspaceId: rootedId,
                        target: "workspace:///alice-card.txt",
                        content: "Boarding Pass: 12A\n",
                    });
                    await daemon.writeEntry({
                        workspaceId: rootedId,
                        sessionId: mainSid,
                        target: "session://main/private.txt",
                        content: "internal scratch\n",
                    });

                    // Run Alice and Bob turns on mainSid so we have real message://, plurnk:///messages/*, log:///*, and acp://<id> entries!
                    const makePeer = () =>
                        createRawAcpClient().onConnect((conn) => {
                            void conn.agent.request(methods.agent.initialize, {
                                protocolVersion: PROTOCOL_VERSION,
                                info: { name: "entries-intg-peer", version: "1.0.0" },
                            });
                        });

                    let aliceInboundMsgUri = "";
                    await makePeer().connectWith(
                        createWebSocketStream(wsUrl, {
                            WebSocket: WsConstructor,
                            headers: { authorization: "Bearer alice-actor" },
                        }),
                        async (aliceCtx) => {
                            await aliceCtx.initialized;
                            await aliceCtx.request(methods.agent.session.resume, {
                                sessionId: `${rootedId}#main`,
                                cwd: "/",
                            });
                            const promptRes = (await aliceCtx.request(methods.agent.session.prompt, {
                                sessionId: `${rootedId}#main`,
                                prompt: [{ type: "text", text: "Issue my boarding pass." }],
                            })) as { _meta?: { plurnk?: { resource?: string } } };
                            aliceInboundMsgUri = promptRes._meta?.plurnk?.resource ?? "";
                        },
                    );
                    await waitForDb(
                        () => daemon.listSessionLoops({ workspaceId: rootedId, sessionId: mainSid }),
                        (loops: Array<{ sequence: number; status: number }>) =>
                            loops.some((l) => l.sequence === 1 && l.status === 200),
                    );

                    await makePeer().connectWith(
                        createWebSocketStream(wsUrl, {
                            WebSocket: WsConstructor,
                            headers: { authorization: "Bearer bob-actor" },
                        }),
                        async (bobCtx) => {
                            await bobCtx.initialized;
                            await bobCtx.request(methods.agent.session.resume, {
                                sessionId: `${rootedId}#main`,
                                cwd: "/",
                            });
                            await bobCtx.request(methods.agent.session.prompt, {
                                sessionId: `${rootedId}#main`,
                                prompt: [{ type: "text", text: "Check my gate." }],
                            });
                        },
                    );
                    await waitForDb(
                        () => daemon.listSessionLoops({ workspaceId: rootedId, sessionId: mainSid }),
                        (loops: Array<{ sequence: number; status: number }>) =>
                            loops.length === 2 && loops.every((l) => l.status === 200),
                    );

                    const logs = (await daemon.readLog({ workspaceId: rootedId, sessionId: mainSid })) as Array<{
                        id: number;
                        loopId: number;
                        loopSeq: number;
                        op: string | null;
                    }>;
                    const aliceDone = logs.find((r) => r.loopSeq === 1 && r.op === "done")!;
                    const aliceAttachmentUri = `plurnk:///messages/main/${aliceDone.loopId}/${aliceDone.id}/0/alice-card.txt`;

                    // - workspace:///*: actor-only without files:read gets 403; files:read gets 200; files:read PUT gets 403
                    assert.equal(
                        (
                            await fetch(
                                `${origin}/acp/rooted-box/entries?target=${encodeURIComponent("workspace:///alice-card.txt")}`,
                                { headers: { authorization: "Bearer alice-actor" } },
                            )
                        ).status,
                        403,
                    );
                    assert.equal(
                        (
                            await fetch(
                                `${origin}/acp/rooted-box/entries?target=${encodeURIComponent("workspace:///alice-card.txt")}`,
                                { headers: { authorization: "Bearer files-ro-rooted" } },
                            )
                        ).status,
                        200,
                    );
                    assert.equal(
                        (
                            await fetch(
                                `${origin}/acp/rooted-box/entries?target=${encodeURIComponent("workspace:///alice-card.txt")}`,
                                {
                                    method: "PUT",
                                    headers: { authorization: "Bearer files-ro-rooted", "content-type": "text/plain" },
                                    body: "nope",
                                },
                            )
                        ).status,
                        403,
                    );

                    // - persona://*: admin & session get 200; actor-only and files-only get 403
                    for (const [tok, expected] of [
                        ["admin-token", 200],
                        ["session-token", 200],
                        ["alice-actor", 403],
                        ["files-ro-rooted", 403],
                    ] as const) {
                        const pRes = await fetch(
                            `${origin}/acp/rooted-box/entries?target=${encodeURIComponent("persona://analyst/PERSONA.md")}`,
                            { headers: { authorization: `Bearer ${tok}` } },
                        );
                        assert.equal(pRes.status, expected, `persona:// for ${tok}`);
                    }

                    // - acp://<id>: Alice reads acp://alice-id (200) and active peer acp://bob-id as public SCIM projection (200),
                    //   while files-only principal without participant access gets 403 (#698 A3.2)
                    assert.equal(
                        (
                            await fetch(
                                `${origin}/acp/rooted-box/entries?target=${encodeURIComponent("acp://alice-id")}`,
                                { headers: { authorization: "Bearer alice-actor" } },
                            )
                        ).status,
                        200,
                    );
                    const alicePeerRead = await fetch(
                        `${origin}/acp/rooted-box/entries?target=${encodeURIComponent("acp://bob-id")}`,
                        { headers: { authorization: "Bearer alice-actor" } },
                    );
                    assert.equal(alicePeerRead.status, 200);
                    const alicePeerBob = (await alicePeerRead.json()) as {
                        readonly id: string;
                        readonly schemas: readonly string[];
                        readonly emails?: unknown;
                    };
                    assert.equal(alicePeerBob.id, "bob-id");
                    assert.deepEqual(alicePeerBob.schemas, ["urn:ietf:params:scim:schemas:core:2.0:User"]);
                    assert.equal(alicePeerBob.emails, undefined);
                    assert.equal(
                        (
                            await fetch(
                                `${origin}/acp/rooted-box/entries?target=${encodeURIComponent("acp://bob-id")}`,
                                { headers: { authorization: "Bearer files-ro-rooted" } },
                            )
                        ).status,
                        403,
                    );
                    assert.equal(
                        (
                            await fetch(
                                `${origin}/acp/rooted-box/entries?target=${encodeURIComponent("acp://bob-id")}`,
                                { headers: { authorization: "Bearer session-token" } },
                            )
                        ).status,
                        200,
                    );

                    // - plurnk:///messages/* & message://* WITHOUT ?session= query param:
                    //   Alice gets 200 on her own attachment & message, Bob gets 403 on Alice's attachment & message, files-only gets 403!
                    for (const targetUri of [aliceAttachmentUri, aliceInboundMsgUri]) {
                        const aliceRes = await fetch(
                            `${origin}/acp/rooted-box/entries?target=${encodeURIComponent(targetUri)}`,
                            { headers: { authorization: "Bearer alice-actor" } },
                        );
                        assert.equal(aliceRes.status, 200, `Alice reading ${targetUri} without ?session=`);
                        const bobRes = await fetch(
                            `${origin}/acp/rooted-box/entries?target=${encodeURIComponent(targetUri)}`,
                            { headers: { authorization: "Bearer bob-actor" } },
                        );
                        assert.equal(bobRes.status, 403, `Bob blocked from ${targetUri} without ?session=`);
                        const filesRes = await fetch(
                            `${origin}/acp/rooted-box/entries?target=${encodeURIComponent(targetUri)}`,
                            { headers: { authorization: "Bearer files-ro-rooted" } },
                        );
                        assert.equal(filesRes.status, 403, `files-only blocked from ${targetUri}`);
                    }

                    // 6. _plurnk/action entry.write & entry.delete by files:write principal WITHOUT sessionId, plus 507-exempt DELETE!
                    await makePeer().connectWith(
                        createWebSocketStream(wsUrl, {
                            WebSocket: WsConstructor,
                            headers: { authorization: "Bearer files-rw-headless" },
                        }),
                        async (filesCtx) => {
                            await filesCtx.initialized;
                            const b64Bin = Buffer.from([0x01, 0x02, 0x03, 0x04]).toString("base64");
                            const written = await filesCtx.request<ClientEntryWriteResult>("_plurnk/action", {
                                kind: "entry.write",
                                params: {
                                    workspace: "headless-box",
                                    target: "workspace:///action-bin.dat",
                                    content: b64Bin,
                                    encoding: "base64",
                                    mimetype: "application/octet-stream",
                                    createOnly: true,
                                },
                            });
                            assert.equal(written.created, true);
                            assert.equal(written.bytes, 4);
                            assert.equal(written.revision, sha256Hex(Buffer.from([0x01, 0x02, 0x03, 0x04])));

                            // session:// target is refused 403 for files:write-only principal
                            await assert.rejects(
                                () =>
                                    filesCtx.request("_plurnk/action", {
                                        kind: "entry.write",
                                        params: {
                                            workspace: "headless-box",
                                            target: "session://main/nope.txt",
                                            content: "nope",
                                        },
                                    }),
                                (err: unknown) => Problems.fromError(err)?.status === 403,
                            );

                            // Under 1-byte workspace quota, entry.write fails 507 while BOTH entry.delete AND HTTP DELETE succeed (507-exempt)!
                            await withEnv({ PLURNK_SERVICE_WORKSPACE_QUOTA_BYTES: "1" }, async () => {
                                await daemon.storageStatus({ workspaceId: headlessId, refresh: true });
                                await assert.rejects(
                                    () =>
                                        filesCtx.request("_plurnk/action", {
                                            kind: "entry.write",
                                            params: {
                                                workspace: "headless-box",
                                                target: "workspace:///blocked.txt",
                                                content: "over quota\n",
                                            },
                                        }),
                                    (err: unknown) => Problems.fromError(err)?.status === 507,
                                );

                                const actionDel = await filesCtx.request<ClientEntryDeleteResult>("_plurnk/action", {
                                    kind: "entry.delete",
                                    params: {
                                        workspace: "headless-box",
                                        target: "workspace:///action-bin.dat",
                                        expectedRevision: written.revision,
                                    },
                                });
                                assert.equal(actionDel.deleted, true);
                                assert.equal(actionDel.previousRevision, written.revision);

                                // Query token rejected on HTTP DELETE (`401`), Bearer HTTP DELETE succeeds under 1-byte quota!
                                const delQueryTok = await fetch(
                                    `${origin}/acp/headless-box/entries?target=${encodeURIComponent("workspace:///badge.png")}&access_token=files-rw-headless`,
                                    { method: "DELETE" },
                                );
                                assert.equal(delQueryTok.status, 401);

                                const httpDel = await fetch(
                                    `${origin}/acp/headless-box/entries?target=${encodeURIComponent("workspace:///badge.png")}`,
                                    {
                                        method: "DELETE",
                                        headers: {
                                            authorization: "Bearer files-rw-headless",
                                            "if-match": `"${logoRev}"`,
                                        },
                                    },
                                );
                                assert.equal(httpDel.status, 200);
                                const httpDelJson = (await httpDel.json()) as ClientEntryDeleteResult;
                                assert.equal(httpDelJson.deleted, true);
                                assert.equal(httpDelJson.previousRevision, logoRev);
                            });
                        },
                    );
                } finally {
                    await daemon.stop();
                    await http.close();
                    await db.close();
                    await rm(projectRoot, { recursive: true, force: true });
                }
            },
        );
    },
);

test(
    "{§acp-plurnk-metadata} {§acp-workspace-entries} {§acp-history-window}: model send, done, and fail reply attachments project _meta.plurnk.attachments and ACP v2 resource_link blocks identically across live session/update and session/resume replay",
    { timeout: 30_000 },
    async () => {
        await import(join(SERVICE, "test/setup.ts"));
        const [{ default: Daemon }, { mcpMockTurn }, { waitForDb }, { Mock }] = await Promise.all([
            import(join(SERVICE, "src/server/Daemon.ts")),
            import(join(SERVICE, "test/intg/_mock.ts")),
            import(join(SERVICE, "test/intg/_rpc.ts")),
            import("@plurnk/plurnk-providers"),
        ]);

        const rawChartPng = Buffer.from([
            0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
            0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0x88,
        ]);
        const summaryMd = "# Quarterly Summary\nAll metrics green.\n";

        const db = await openTestDatabase();
        const http = await bindListener();
        const daemon = new Daemon({
            db,
            http,
            nodeModulesPath: join(SERVICE, "node_modules"),
            provider: new Mock({
                contextWindow: 32768,
                responses: [
                    // Loop 1: intermediate `send` with Markdown attachment, then `done` with binary PNG attachment
                    mcpMockTurn(
                        [
                            'await plurnk.send({ text: "Draft summary ready.", attachments: ["workspace:///summary.md"] });',
                            'await plurnk.done({ text: "Final chart attached.", attachments: ["workspace:///chart.png"] });',
                        ].join("\n"),
                    ),
                    // Loop 2: `fail` with Markdown diagnostic attachment
                    mcpMockTurn(
                        'await plurnk.fail({ text: "Validation halted; see diagnostic report.", attachments: ["workspace:///summary.md"] });',
                    ),
                ],
            }),
        });

        try {
            await daemon.start();
            const port = http.httpAddress().port;
            const origin = `http://127.0.0.1:${port}`;
            const wsUrl = `ws://127.0.0.1:${port}/acp`;

            const { workspaceId } = await daemon.createWorkspace({ name: "attachments-ws", projectRoot: null });
            await daemon.writeEntry({
                workspaceId,
                target: "workspace:///chart.png",
                bytes: rawChartPng,
                mimetype: "image/png",
            });
            await daemon.writeEntry({
                workspaceId,
                target: "workspace:///summary.md",
                content: summaryMd,
                mimetype: "text/markdown",
            });

            const liveUpdates: SessionUpdateType[] = [];
            const liveClient = createRawAcpClient()
                .onConnect((conn) => {
                    void conn.agent.request(methods.agent.initialize, {
                        protocolVersion: PROTOCOL_VERSION,
                        info: { name: "attachments-live-client", version: "1.0.0" },
                    });
                })
                .onNotification(methods.client.session.update, ({ params }) => {
                    liveUpdates.push(params.update);
                });

            let acpSessionId = "";
            let targetSessionId = 0;
            await liveClient.connectWith(
                createWebSocketStream(wsUrl, { WebSocket: WsConstructor }),
                async (ctx) => {
                    await ctx.initialized;
                    const created = await ctx.request(methods.agent.session.new, {
                        cwd: "/",
                        _meta: { plurnk: { workspace: "attachments-ws", sessionName: "reports" } },
                    });
                    acpSessionId = created.sessionId;
                    const sRow = await daemon.readSession({ workspaceId, identity: { name: "reports" } });
                    assert.ok(sRow);
                    targetSessionId = sRow.id;

                    await ctx.request(methods.agent.session.prompt, {
                        sessionId: acpSessionId,
                        prompt: [{ type: "text", text: "Send summary and chart." }],
                    });
                    await waitForDb(
                        () => daemon.listSessionLoops({ workspaceId, sessionId: targetSessionId }),
                        (loops: Array<{ sequence: number; status: number }>) =>
                            loops.some((l) => l.sequence === 1 && l.status === 200),
                    );

                    await ctx.request(methods.agent.session.prompt, {
                        sessionId: acpSessionId,
                        prompt: [{ type: "text", text: "Run failing validation." }],
                    });
                    await waitForDb(
                        () => daemon.listSessionLoops({ workspaceId, sessionId: targetSessionId }),
                        (loops: Array<{ sequence: number; status: number }>) =>
                            loops.some((l) => l.sequence === 2 && l.status >= 400),
                    );
                    await waitFor(
                        () =>
                            liveUpdates.filter(
                                (u) => SessionUpdate.isAgentMessageChunk(u) && ContentBlock.isResourceLink(u.content),
                            ).length === 3,
                    );
                },
            );

            // Now replay from start on a fresh stock ACP v2 client!
            const replayedUpdates: SessionUpdateType[] = [];
            const replayClient = createRawAcpClient()
                .onConnect((conn) => {
                    void conn.agent.request(methods.agent.initialize, {
                        protocolVersion: PROTOCOL_VERSION,
                        info: { name: "attachments-replay-client", version: "1.0.0" },
                    });
                })
                .onNotification(methods.client.session.update, ({ params }) => {
                    replayedUpdates.push(params.update);
                });

            await replayClient.connectWith(
                createWebSocketStream(wsUrl, { WebSocket: WsConstructor }),
                async (ctx) => {
                    await ctx.initialized;
                    await ctx.request(methods.agent.session.resume, {
                        sessionId: acpSessionId,
                        cwd: "/",
                        replayFrom: { type: "start" },
                    });
                    await waitFor(() =>
                        replayedUpdates.filter(
                            (u) => SessionUpdate.isAgentMessageChunk(u) && ContentBlock.isResourceLink(u.content),
                        ).length === 3,
                    );
                },
            );

            const extractReplyAttachments = (updates: readonly SessionUpdateType[]) => {
                const agentChunks = updates.filter(SessionUpdate.isAgentMessageChunk);
                const metaAttachments = agentChunks.flatMap((c) => {
                    const list = (c._meta as { plurnk?: { attachments?: Array<{ uri: string; url: string; name?: string; mimeType?: string }> } } | undefined)
                        ?.plurnk?.attachments;
                    return Array.isArray(list) ? list : [];
                });
                const linkChunks = agentChunks
                    .map((c) => c.content)
                    .filter(ContentBlock.isResourceLink);
                return { metaAttachments, linkChunks };
            };

            const liveExtracted = extractReplyAttachments(liveUpdates);
            const replayExtracted = extractReplyAttachments(replayedUpdates);

            assert.equal(liveExtracted.metaAttachments.length, 3, "send, done, and fail each emit _meta.plurnk.attachments");
            assert.equal(liveExtracted.linkChunks.length, 3, "send, done, and fail each emit ACP v2 resource_link chunks");
            assert.deepEqual(replayExtracted, liveExtracted, "session/resume replay matches live attachment projection 1:1");

            // Delete source workspace:/// entries, then fetch every advertised `/acp/<wsId>/entries?target=...` URL to prove end-to-end byte & SHA-256 ETag fidelity!
            await daemon.deleteEntry({ workspaceId, target: "workspace:///chart.png" });
            await daemon.deleteEntry({ workspaceId, target: "workspace:///summary.md" });

            for (const [idx, att] of liveExtracted.metaAttachments.entries()) {
                assert.ok(att.uri.startsWith("plurnk:///messages/"), att.uri);
                assert.equal(
                    att.url,
                    `${origin}/acp/${workspaceId}/entries?target=${encodeURIComponent(att.uri)}`,
                );
                assert.equal(liveExtracted.linkChunks[idx]?.uri, att.url);

                const dlRes = await fetch(att.url);
                assert.equal(dlRes.status, 200, `GET ${att.url}`);
                const bodyBuf = Buffer.from(await dlRes.arrayBuffer());
                const expectedBytes = att.name === "chart.png" ? rawChartPng : Buffer.from(summaryMd, "utf8");
                assert.deepEqual(bodyBuf, expectedBytes);
                assert.equal(dlRes.headers.get("etag"), `"${sha256Hex(expectedBytes)}"`);
            }
        } finally {
            await daemon.stop();
            await http.close();
            await db.close();
        }
    },
);
