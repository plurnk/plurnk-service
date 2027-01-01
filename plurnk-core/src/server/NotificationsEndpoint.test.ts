import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
    DAEMON_NOTIFICATION_EVENTS,
    Validator,
    notificationSeqOf,
    toDaemonNotification,
    type ApplicationEventHandler,
    type ApplicationSessionOverview,
    type CredentialAuthority,
    type DaemonNotification,
    type NotificationFilter,
    type NotificationReplayResult,
} from "@plurnk/plurnk-contracts";
import type { ApplicationPort } from "@plurnk/plurnk-contracts/port";
import HttpListener from "./HttpListener.ts";
import NotificationsEndpoint from "./NotificationsEndpoint.ts";

const makeCredentials = (oauth: boolean, scopesSupported?: readonly string[]): CredentialAuthority => {
    const verify = async (token: string) => {
        if (token === "notifications-token" || token === "acp-token") {
            return {
                subject: "operator",
                scopes: ["openid", "acp"],
                expiresAt: 9_999_999_999_999,
            };
        }
        if (token === "files-ws1-token") {
            return {
                subject: "collab-1",
                handle: "bob",
                scopes: ["openid", "files:read:1"],
                expiresAt: 9_999_999_999_999,
            };
        }
        if (token.startsWith("expiring-notifications:")) {
            const ttl = Number(token.slice("expiring-notifications:".length));
            return {
                subject: "operator",
                scopes: ["openid", "acp"],
                expiresAt: Date.now() + ttl,
            };
        }
        return null;
    };
    return {
        verify: (token) => (oauth ? verify(token) : null),
        publish: () => {},
        face: () =>
            oauth
                ? {
                      issuer: () => "https://plurnk.example.com",
                      ...(scopesSupported === undefined ? {} : { scopesSupported }),
                      verify,
                  }
                : null,
    };
};

interface EndpointFixture {
    readonly port: number;
    readonly epoch: string;
    emit(notification: DaemonNotification): void;
    close(): Promise<void>;
}

const startEndpoint = async (options?: {
    oauth?: boolean;
    epoch?: string;
    latestId?: number;
    overview?: ApplicationSessionOverview;
    replay?: (args: { lastEventId: string; filter?: NotificationFilter }) => NotificationReplayResult;
}): Promise<EndpointFixture> => {
    const listener = await HttpListener.bind({ host: "127.0.0.1", port: 0 });
    const endpoint = new NotificationsEndpoint();
    const epoch = options?.epoch ?? "a1b2c3d4e5f60718";
    let latestId = options?.latestId ?? 12;
    const handlers = new Set<{ handler: ApplicationEventHandler; filter?: NotificationFilter }>();
    const credentials = makeCredentials(options?.oauth ?? false);
    const seam = {
        credentials,
        httpAddress: () => listener.httpAddress(),
        notificationEpoch: epoch,
        get notificationLatestId() {
            return latestId;
        },
        registerHttpRoute: (prefix: string, handler: Parameters<HttpListener["registerHttpRoute"]>[1]) => {
            listener.registerHttpRoute(prefix, handler);
        },
        listWorkspaces: async (query?: { readonly archived?: boolean; readonly scopes?: readonly string[] }) => {
            const all = [
                {
                    id: 1,
                    name: "alpha",
                    projectRoot: "/tmp/alpha",
                    projectLabel: "alpha",
                    createdAt: "2026-12-10T00:00:00Z",
                    archivedAt: null,
                },
                {
                    id: 2,
                    name: "beta",
                    projectRoot: "/tmp/beta",
                    projectLabel: "beta",
                    createdAt: "2026-12-10T00:00:00Z",
                    archivedAt: null,
                },
            ];
            if (query?.scopes?.includes("files:read:1") && !query.scopes.includes("acp")) {
                const alpha = all[0];
                return alpha === undefined ? [] : [{ ...alpha, capabilities: ["files:read"] }];
            }
            return all;
        },
        attachWorkspace: async (args: {
            readonly workspaceId?: number;
            readonly name?: string;
            readonly projectRoot?: string;
        }) => {
            const all = [
                { workspaceId: 1, workspaceName: "alpha", projectRoot: "/tmp/alpha", projectLabel: "alpha" },
                { workspaceId: 2, workspaceName: "beta", projectRoot: "/tmp/beta", projectLabel: "beta" },
            ];
            const found = all.find(
                (w) =>
                    (args.workspaceId !== undefined && w.workspaceId === args.workspaceId) ||
                    (args.name !== undefined && w.workspaceName === args.name) ||
                    (args.projectRoot !== undefined && w.projectRoot === args.projectRoot),
            );
            if (found === undefined) {
                throw Object.assign(new Error("Workspace not found"), {
                    problem: {
                        type: "https://problems.plurnk.xyz/daemon/workspace/workspace-not-found",
                        title: "Workspace not found",
                        status: 404,
                        detail: "Workspace does not exist.",
                    },
                });
            }
            return found;
        },
        readSessionOverview: async () =>
            options?.overview ?? {
                sessions: [],
                workspaces: [{ id: 1, name: "alpha", projectRoot: null, projectLabel: null }],
                proposals: [],
                interactions: [],
                omitted: 0,
            },
        replayNotifications:
            options?.replay ??
            (({ lastEventId }) => ({
                status: "resync",
                resync: {
                    reason: lastEventId.includes(":") ? "restarted" : "malformed",
                    epoch,
                    latestId,
                },
            })),
        subscribeToEvents: (handler: ApplicationEventHandler, filter?: NotificationFilter) => {
            const sub = { handler, filter };
            handlers.add(sub);
            return () => {
                handlers.delete(sub);
            };
        },
    } as unknown as ApplicationPort;

    endpoint.start(seam);
    listener.admit();

    return {
        port: listener.httpAddress().port,
        epoch,
        emit(notification) {
            latestId = Math.max(latestId, notificationSeqOf(notification));
            for (const { handler } of handlers) {
                handler(notification.workspaceid ?? null, notification.type, notification.data, notification);
            }
        },
        async close() {
            endpoint.close();
            await listener.close();
        },
    };
};

test("{§notifications} {§http-host} Watch-by-default emits schema-valid xyz.plurnk.notifications.snapshot on cold start and out-of-window Last-Event-ID while ?since=now emits xyz.plurnk.notifications.resync", async (t) => {
    const fx = await startEndpoint({ epoch: "0123456789abcdef", latestId: 12 });
    t.after(() => fx.close());
    const decoder = new TextDecoder();

    // 1. Out-of-window Last-Event-ID in default Watch mode self-heals with xyz.plurnk.notifications.snapshot(restarted)
    const watchController = new AbortController();
    t.after(() => watchController.abort());
    const watchRes = await fetch(`http://127.0.0.1:${fx.port}/notifications`, {
        headers: {
            accept: "text/event-stream",
            "last-event-id": "deadbeefdeadbeef:42",
        },
        signal: watchController.signal,
    });
    assert.equal(watchRes.status, 200);

    let watchText = "";
    for await (const chunk of watchRes.body!) {
        watchText += decoder.decode(chunk, { stream: true });
        if (watchText.includes("event: xyz.plurnk.notifications.snapshot") && watchText.endsWith("\n\n")) {
            break;
        }
    }
    watchController.abort();

    const watchBlocks = watchText.split("\n\n").filter((block) => block.length > 0 && !block.startsWith(":"));
    assert.equal(watchBlocks.length, 1);
    const watchLines = watchBlocks[0].split("\n");
    assert.equal(watchLines[0], "id: 0123456789abcdef:12");
    assert.equal(watchLines[1], "event: xyz.plurnk.notifications.snapshot");
    const snapshotEnv = Validator.assertDaemonNotification(JSON.parse(watchLines[2].slice("data: ".length)));
    assert.equal(snapshotEnv.type, "xyz.plurnk.notifications.snapshot");
    assert.equal(snapshotEnv.id, "0123456789abcdef:12");
    assert.equal(snapshotEnv.specversion, "1.0");
    assert.equal(snapshotEnv.source, "plurnk:///");
    assert.equal(snapshotEnv.datacontenttype, "application/json");
    assert.equal(snapshotEnv.data.reason, "restarted");
    assert.equal(snapshotEnv.data.epoch, "0123456789abcdef");
    assert.equal(snapshotEnv.data.latestId, 12);
    assert.equal(snapshotEnv.data.workspaces.length, 1);

    // 2. ?since=now opts into tail-only streaming and emits schema-valid xyz.plurnk.notifications.resync Envelope on out-of-window Last-Event-ID
    const tailController = new AbortController();
    t.after(() => tailController.abort());
    const tailRes = await fetch(`http://127.0.0.1:${fx.port}/notifications?since=now`, {
        headers: {
            accept: "text/event-stream",
            "last-event-id": "deadbeefdeadbeef:42",
        },
        signal: tailController.signal,
    });
    assert.equal(tailRes.status, 200);

    let tailText = "";
    for await (const chunk of tailRes.body!) {
        tailText += decoder.decode(chunk, { stream: true });
        if (tailText.includes("event: xyz.plurnk.notifications.resync") && tailText.endsWith("\n\n")) {
            break;
        }
    }
    tailController.abort();

    const tailBlocks = tailText.split("\n\n").filter((block) => block.length > 0 && !block.startsWith(":"));
    assert.equal(tailBlocks.length, 1);
    const tailLines = tailBlocks[0].split("\n");
    assert.equal(tailLines[0], "id: 0123456789abcdef:12");
    assert.equal(tailLines[1], "event: xyz.plurnk.notifications.resync");
    const resyncEnv = Validator.assertDaemonNotification(JSON.parse(tailLines[2].slice("data: ".length)));
    assert.equal(resyncEnv.type, "xyz.plurnk.notifications.resync");
    assert.deepEqual(resyncEnv.data, {
        reason: "restarted",
        epoch: "0123456789abcdef",
        latestId: 12,
    });

    // 3. Invalid `since` values reject 400 daemon/notifications/invalid-filter
    const badSince = await fetch(`http://127.0.0.1:${fx.port}/notifications?since=0`);
    assert.equal(badSince.status, 400);
    assert.equal(((await badSince.json()) as { type?: string }).type, "https://problems.plurnk.xyz/daemon/notifications/invalid-filter");

    // 4. Cold connect emits initial xyz.plurnk.notifications.snapshot then live notifications stamped `<epoch>:<id>`
    const liveAbort = new AbortController();
    t.after(() => liveAbort.abort());
    const liveRes = await fetch(`http://127.0.0.1:${fx.port}/notifications`, {
        headers: { accept: "text/event-stream" },
        signal: liveAbort.signal,
    });
    let liveText = "";
    let emitted = false;
    for await (const chunk of liveRes.body!) {
        liveText += decoder.decode(chunk, { stream: true });
        if (!emitted && liveText.includes("event: xyz.plurnk.notifications.snapshot")) {
            emitted = true;
            fx.emit(toDaemonNotification(13, 1, "xyz.plurnk.workspace.renamed", { id: 1, name: "alpha-v2" }));
        }
        if (liveText.includes("event: xyz.plurnk.workspace.renamed")) break;
    }
    liveAbort.abort();
    assert.match(liveText, /id: 0123456789abcdef:12\nevent: xyz\.plurnk\.notifications\.snapshot\n/u);
    assert.match(liveText, /id: 0123456789abcdef:13\nevent: xyz\.plurnk\.workspace\.renamed\n/u);
});

test("{§notifications} {§credential-authority} {§http-host} /notifications enforces bearer tokens and browser origin CSRF protection", async (t) => {
    const fx = await startEndpoint({ oauth: true });
    t.after(() => fx.close());
    const baseUrl = `http://127.0.0.1:${fx.port}/notifications`;

    const missing = await fetch(baseUrl);
    assert.equal(missing.status, 401);
    assert.equal(
        missing.headers.get("www-authenticate"),
        'Bearer realm="plurnk", resource_metadata="https://plurnk.example.com/.well-known/oauth-protected-resource"',
    );

    const invalid = await fetch(baseUrl, {
        headers: { authorization: "Bearer invalid-token" },
    });
    assert.equal(invalid.status, 401);
    const problem = (await invalid.json()) as { type?: string };
    assert.equal(problem.type, "https://problems.plurnk.xyz/daemon/notifications/bearer-token-invalid");
    const crossSite = await fetch(baseUrl, {
        headers: {
            authorization: "Bearer acp-token",
            origin: "https://evil.example",
            "sec-fetch-site": "cross-site",
        },
    });
    assert.equal(crossSite.status, 403);
    assert.equal(((await crossSite.json()) as { type?: string }).type, "https://problems.plurnk.xyz/daemon/notifications/cross-origin-forbidden");

    for (const token of ["notifications-token", "acp-token"]) {
        const okHead = await fetch(baseUrl, {
            method: "HEAD",
            headers: { authorization: `Bearer ${token}` },
        });
        assert.equal(okHead.status, 200, `token ${token} is admitted`);
    }

});

test("{§notifications} {§http-host} PLURNK_SERVICE_NOTIFICATIONS_ALLOW_ORIGIN governs OPTIONS preflight and CORS headers", async (t) => {
    const priorOrigin = process.env.PLURNK_SERVICE_NOTIFICATIONS_ALLOW_ORIGIN;
    t.after(() => {
        if (priorOrigin === undefined) delete process.env.PLURNK_SERVICE_NOTIFICATIONS_ALLOW_ORIGIN;
        else process.env.PLURNK_SERVICE_NOTIFICATIONS_ALLOW_ORIGIN = priorOrigin;
    });

    const fx = await startEndpoint({ oauth: true });
    t.after(() => fx.close());
    const baseUrl = `http://127.0.0.1:${fx.port}/notifications`;

    // Default empty knob omits CORS headers while OPTIONS still answers 204 before bearer admission
    delete process.env.PLURNK_SERVICE_NOTIFICATIONS_ALLOW_ORIGIN;
    const defaultPreflight = await fetch(baseUrl, { method: "OPTIONS" });
    assert.equal(defaultPreflight.status, 204);
    assert.equal(defaultPreflight.headers.get("access-control-allow-origin"), null);

    // Explicit `*` answers OPTIONS 204 before bearer admission and attaches CORS headers
    process.env.PLURNK_SERVICE_NOTIFICATIONS_ALLOW_ORIGIN = "*";
    const preflight = await fetch(baseUrl, { method: "OPTIONS" });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get("access-control-allow-origin"), "*");
    assert.equal(preflight.headers.get("access-control-allow-methods"), "GET, HEAD, OPTIONS");
    assert.equal(preflight.headers.get("access-control-allow-headers"), "Authorization, Last-Event-ID, Plurnk-Assume-Scope");

    // Explicit origin is echoed on authenticated responses and 401 challenges alike
    process.env.PLURNK_SERVICE_NOTIFICATIONS_ALLOW_ORIGIN = "https://web.plurnk.example";
    const headRes = await fetch(baseUrl, {
        method: "HEAD",
        headers: { authorization: "Bearer notifications-token" },
    });
    assert.equal(headRes.status, 200);
    assert.equal(headRes.headers.get("access-control-allow-origin"), "https://web.plurnk.example");
    assert.equal(headRes.headers.get("access-control-allow-methods"), "GET, HEAD, OPTIONS");
    assert.equal(headRes.headers.get("access-control-allow-headers"), "Authorization, Last-Event-ID, Plurnk-Assume-Scope");

    const unauthRes = await fetch(baseUrl);
    assert.equal(unauthRes.status, 401);
    assert.equal(unauthRes.headers.get("access-control-allow-origin"), "https://web.plurnk.example");

    // Empty knob omits CORS headers while OPTIONS still answers 204
    process.env.PLURNK_SERVICE_NOTIFICATIONS_ALLOW_ORIGIN = "";
    const disabledPreflight = await fetch(baseUrl, { method: "OPTIONS" });
    assert.equal(disabledPreflight.status, 204);
    assert.equal(disabledPreflight.headers.get("access-control-allow-origin"), null);
    assert.equal(disabledPreflight.headers.get("access-control-allow-methods"), null);
    assert.equal(disabledPreflight.headers.get("access-control-allow-headers"), null);
});

test("{§notifications} {§credential-authority} {§workspace-files} files-only principal sees only granted workspace file/storage/hibernation events and receives non-enumerable 404 or 403", async (t) => {
    const replayEvents = [
        toDaemonNotification(10, 1, "xyz.plurnk.workspace.file-changed", {
            workspaceId: 1,
            paths: ["a.md"],
            source: "client",
            event: "write",
            actor: "alice",
        }),
        toDaemonNotification(11, 2, "xyz.plurnk.workspace.file-changed", {
            workspaceId: 2,
            paths: ["secret.md"],
            source: "client",
            event: "write",
        }),
        toDaemonNotification(12, 1, "xyz.plurnk.session.replied", {
            workspaceId: 1,
            sessionId: 1,
            workspaceName: "alpha",
            sessionName: "session1",
            loopId: 1,
            loopSeq: 1,
            op: "done",
            uri: "log:///1/1/1/done",
            reply: {
                id: 1,
                coordinate: "1/1/1",
                completion: 200,
                at: 1_700_000_000_000,
                excerpt: "secret",
                continued: false,
            },
        }),
    ];
    const fx = await startEndpoint({
        oauth: true,
        latestId: 12,
        replay: () => ({ status: "ok", epoch: "a1b2c3d4e5f60718", events: replayEvents, latestId: 12 }),
    });
    t.after(() => fx.close());

    const baseUrl = `http://127.0.0.1:${fx.port}/notifications`;
    const authHeaders = { authorization: "Bearer files-ws1-token" };

    // 1. Ungranted workspace returns non-enumerable 404
    const ungranted = await fetch(`${baseUrl}/beta`, { method: "HEAD", headers: authHeaders });
    assert.equal(ungranted.status, 404);
    const ungrantedBody = await fetch(`${baseUrl}/2`, { headers: authHeaders });
    assert.equal(ungrantedBody.status, 404);
    assert.equal(((await ungrantedBody.json()) as { type?: string }).type, "https://problems.plurnk.xyz/daemon/notifications/workspace-not-found");

    // 2. Session-scoped path refuses 403 insufficient_scope
    const sessionRoute = await fetch(`${baseUrl}/alpha/session1`, { headers: authHeaders });
    assert.equal(sessionRoute.status, 403);
    assert.match(sessionRoute.headers.get("www-authenticate") ?? "", /error="insufficient_scope"/u);
    assert.equal(((await sessionRoute.json()) as { type?: string }).type, "https://problems.plurnk.xyz/daemon/notifications/insufficient-scope");

    // 3. Snapshot lists only granted workspace and omits sessions/proposals/interactions; live stream hides ungranted/session events
    const decoder = new TextDecoder();
    const ac = new AbortController();
    t.after(() => ac.abort());
    const sse = await fetch(baseUrl, { headers: authHeaders, signal: ac.signal });
    assert.equal(sse.status, 200);
    let sseText = "";
    let sentLive = false;
    for await (const chunk of sse.body!) {
        sseText += decoder.decode(chunk, { stream: true });
        if (!sentLive && sseText.includes("event: xyz.plurnk.notifications.snapshot")) {
            sentLive = true;
            fx.emit(toDaemonNotification(13, 2, "xyz.plurnk.workspace.file-changed", {
                workspaceId: 2,
                paths: ["leak.md"],
                source: "client",
                event: "write",
            }));
            fx.emit(toDaemonNotification(14, 1, "xyz.plurnk.session.created", {
                workspaceId: 1,
                workspaceName: "alpha",
                projectRoot: "/tmp/alpha",
                projectLabel: "alpha",
                id: 9,
                name: "s9",
                parentSessionId: null,
                origin: "model",
                kind: "root",
                lifecycle: "idle",
            }));
            fx.emit(toDaemonNotification(15, 1, "xyz.plurnk.workspace.file-changed", {
                workspaceId: 1,
                paths: ["ok.md"],
                source: "client",
                event: "write",
                actor: "bob",
            }));
        }
        if (sseText.includes("ok.md")) break;
    }
    ac.abort();
    assert.match(sseText, /"workspaces":\[\{"id":1,"name":"alpha"/u);
    assert.doesNotMatch(sseText, /beta|secret\.md|leak\.md|session\/created/u);
    assert.match(sseText, /"actor":"bob"/u);

    // 4. Replay with Last-Event-ID filters out ungranted workspace and session events
    const acReplay = new AbortController();
    t.after(() => acReplay.abort());
    const replayRes = await fetch(baseUrl, {
        headers: { ...authHeaders, "last-event-id": `${fx.epoch}:9` },
        signal: acReplay.signal,
    });
    assert.equal(replayRes.status, 200);
    let replayText = "";
    let sentAfterReplay = false;
    for await (const chunk of replayRes.body!) {
        replayText += decoder.decode(chunk, { stream: true });
        if (!sentAfterReplay && replayText.includes("a.md")) {
            sentAfterReplay = true;
            fx.emit(toDaemonNotification(16, 1, "xyz.plurnk.workspace.file-changed", {
                workspaceId: 1,
                paths: ["done.md"],
                source: "client",
                event: "write",
            }));
        }
        if (replayText.includes("done.md")) break;
    }
    acReplay.abort();
    assert.match(replayText, /a\.md/u);
    assert.doesNotMatch(replayText, /secret\.md|session\/replied/u);

    // 5. Short-lived bearer token closes GET /notifications SSE stream cleanly upon expiresAt
    const expiringRes = await fetch(baseUrl, {
        headers: { authorization: "Bearer expiring-notifications:60" },
    });
    assert.equal(expiringRes.status, 200);
    let expiringText = "";
    for await (const chunk of expiringRes.body!) {
        expiringText += decoder.decode(chunk, { stream: true });
    }
    assert.match(expiringText, /event: xyz\.plurnk\.notifications\.snapshot/u);
});

test("{§notifications} {§http-host} GET /notifications?cwd=<absPath> resolves workspace without path-probing ungranted workspaces and rejects invalid combinations (#1813)", async (t) => {
    const fx = await startEndpoint({ oauth: true, epoch: "fedcba9876543210", latestId: 20 });
    t.after(() => fx.close());
    const baseUrl = `http://127.0.0.1:${fx.port}/notifications`;
    const adminHeaders = { authorization: "Bearer notifications-token" };
    const scopedHeaders = { authorization: "Bearer files-ws1-token" };
    const decoder = new TextDecoder();

    // 1. Invalid cwd filters return 400 invalid-filter
    for (const badUrl of [
        `${baseUrl}?cwd=relative/path`,
        `${baseUrl}?cwd=`,
        `${baseUrl}?cwd=%2Ftmp%2Falpha&cwd=%2Ftmp%2Fbeta`,
        `${baseUrl}/alpha?cwd=%2Ftmp%2Falpha`,
    ]) {
        const res = await fetch(badUrl, { headers: adminHeaders });
        assert.equal(res.status, 400, `expected 400 on ${badUrl}`);
    }

    // 2. Scoped token (`files:read:1` -> alpha only) gets uniform 404 for both ungranted existing `/tmp/beta` and nonexistent `/tmp/missing`
    const ungrantedBeta = await fetch(`${baseUrl}?cwd=%2Ftmp%2Fbeta&since=now`, { headers: scopedHeaders });
    assert.equal(ungrantedBeta.status, 404);
    const missingDir = await fetch(`${baseUrl}?cwd=%2Ftmp%2Fmissing&since=now`, { headers: scopedHeaders });
    assert.equal(missingDir.status, 404);
    const betaBody = (await ungrantedBeta.json()) as { type?: string };
    const missingBody = (await missingDir.json()) as { type?: string };
    assert.equal(betaBody.type, missingBody.type);

    // 3. Valid ?cwd=/tmp/alpha scopes live notifications strictly to workspace 1 (alpha)
    const ac = new AbortController();
    t.after(() => ac.abort());
    const sse = await fetch(`${baseUrl}?cwd=%2Ftmp%2Falpha&event=xyz.plurnk.workspace.file-changed&since=now&passive=1`, {
        headers: scopedHeaders,
        signal: ac.signal,
    });
    assert.equal(sse.status, 200);
    let text = "";
    let emitted = false;
    for await (const chunk of sse.body!) {
        text += decoder.decode(chunk, { stream: true });
        if (!emitted) {
            emitted = true;
            fx.emit(toDaemonNotification(21, 2, "xyz.plurnk.workspace.file-changed", {
                workspaceId: 2,
                paths: ["beta-only.md"],
                source: "client",
                event: "write",
            }));
            fx.emit(toDaemonNotification(22, 1, "xyz.plurnk.workspace.file-changed", {
                workspaceId: 1,
                paths: ["alpha-hit.md"],
                source: "client",
                event: "write",
            }));
        }
        if (text.includes("alpha-hit.md")) break;
    }
    ac.abort();
    assert.match(text, /alpha-hit\.md/u);
    assert.doesNotMatch(text, /beta-only\.md/u);
});

test("{§notifications} {§workspace-files} {§http-host} 3-way parity across DaemonNotificationEnvelope.json, SPEC.md, and docs/notifications.md plus loopback 403 WWW-Authenticate omission (#1869)", async (t) => {
    const [rawSchema, specMd, docsMd] = await Promise.all([
        readFile(new URL("../../../plurnk-contracts/schema/DaemonNotificationEnvelope.json", import.meta.url), "utf8"),
        readFile(new URL("../../SPEC.md", import.meta.url), "utf8"),
        readFile(new URL("../../docs/notifications.md", import.meta.url), "utf8"),
    ]);

    const schema = JSON.parse(rawSchema) as {
        oneOf: Array<{ properties: { type: { const: string } } }>;
        $defs: { WorkspaceFileChanged: { properties: { event: { enum: string[] } } } };
    };

    assert.equal(DAEMON_NOTIFICATION_EVENTS.length, 25);
    const expectedAllEvents = ["xyz.plurnk.notifications.snapshot", "xyz.plurnk.notifications.resync", ...DAEMON_NOTIFICATION_EVENTS].toSorted();
    const schemaEvents = schema.oneOf.map((branch) => branch.properties.type.const).toSorted();
    assert.deepEqual(schemaEvents, expectedAllEvents);

    const schemaFileEvents = schema.$defs.WorkspaceFileChanged.properties.event.enum;
    assert.deepEqual(schemaFileEvents, ["write", "move", "delete"]);

    // Extract events from `plurnk-core/SPEC.md` {§notifications} table (excluding `subscribeToRuntimeStream` row)
    const sectionGlyph = "\u00a7";
    const notifSectionStart = specMd.indexOf(`### ${sectionGlyph}notifications `);
    assert.ok(notifSectionStart >= 0, "expected {§notifications} section in plurnk-core/SPEC.md");
    const nextSectionStart = specMd.indexOf(`\n### ${sectionGlyph}`, notifSectionStart + 1);
    const notifSection = specMd.slice(notifSectionStart, nextSectionStart > 0 ? nextSectionStart : undefined);
    const specWatchEvents: string[] = [];
    for (const line of notifSection.split("\n")) {
        if (!line.startsWith("| Watch control") && !line.startsWith("| Discrete")) continue;
        const cells = line.split(/(?<!\\)\|/u).map((c) => c.trim());
        const eventCell = cells[2] ?? "";
        for (const match of eventCell.matchAll(/`(xyz\.plurnk\.[a-z]+\.[a-z-]+)`/gu)) {
            const ev = match[1];
            if (ev !== undefined) specWatchEvents.push(ev);
        }
    }
    assert.deepEqual(specWatchEvents.toSorted(), expectedAllEvents);

    // Extract `xyz.plurnk.workspace.file-changed` event union from both {§workspace-files} and {§notifications} in `plurnk-core/SPEC.md`
    const extractFileChangedEvents = (snippet: string, label: string): string[] => {
        const match = /event:\s*("(?:[a-z]+"(?:\s*\\?\|\s*"[a-z]+")*))/u.exec(snippet);
        assert.ok(match !== null, `expected xyz.plurnk.workspace.file-changed event union in ${label}`);
        const rawUnion = match[1] ?? "";
        const out: string[] = [];
        for (const m of rawUnion.matchAll(/"([a-z]+)"/gu)) {
            if (m[1] !== undefined) out.push(m[1]);
        }
        return out;
    };
    const specWsFilesLine = specMd
        .split("\n")
        .find((line) => line.startsWith("| `xyz.plurnk.workspace.file-changed` |"));
    assert.ok(specWsFilesLine !== undefined, "expected xyz.plurnk.workspace.file-changed row in {§workspace-files}");
    assert.deepEqual(extractFileChangedEvents(specWsFilesLine, "SPEC.md {§workspace-files}"), schemaFileEvents);

    const specNotifWsLine = notifSection
        .split("\n")
        .find((line) => line.startsWith("| Discrete") && line.includes("`xyz.plurnk.workspace.file-changed`"));
    assert.ok(specNotifWsLine !== undefined, "expected xyz.plurnk.workspace.file-changed row in {§notifications}");
    const fileChangedPhrase = /workspace project-file mutations \(`\{[^`]+\}`/u.exec(specNotifWsLine);
    assert.ok(fileChangedPhrase !== null, "expected workspace project-file mutations shape in {§notifications}");
    assert.deepEqual(extractFileChangedEvents(fileChangedPhrase[0], "SPEC.md {§notifications}"), schemaFileEvents);

    // Extract events and `xyz.plurnk.workspace.file-changed` event union from `plurnk-core/docs/notifications.md`
    const docsTableStart = docsMd.indexOf("## Stream envelope alphabet");
    assert.ok(docsTableStart >= 0, "expected ## Stream envelope alphabet in docs/notifications.md");
    const docsSection = docsMd.slice(docsTableStart);
    const docsEvents: string[] = [];
    let docsFileChangedLine: string | undefined;
    for (const line of docsSection.split("\n")) {
        if (!line.startsWith("| ") || line.startsWith("| Family ") || line.startsWith("| ---")) continue;
        const cells = line.split(/(?<!\\)\|/u).map((c) => c.trim());
        const eventCell = cells[2] ?? "";
        const evMatch = /^`(xyz\.plurnk\.[a-z]+\.[a-z-]+)`$/u.exec(eventCell);
        const evName = evMatch?.[1];
        if (evName !== undefined) {
            docsEvents.push(evName);
            if (evName === "xyz.plurnk.workspace.file-changed") {
                docsFileChangedLine = line;
            }
        }
    }
    assert.deepEqual(docsEvents.toSorted(), expectedAllEvents);
    assert.ok(docsFileChangedLine !== undefined, "expected xyz.plurnk.workspace.file-changed row in docs/notifications.md");
    assert.deepEqual(extractFileChangedEvents(docsFileChangedLine, "docs/notifications.md"), schemaFileEvents);

    // Verify unauthenticated loopback 403 omits WWW-Authenticate while OAuth-enabled 403 emits WWW-Authenticate: Bearer
    const loopbackFx = await startEndpoint({ oauth: false, epoch: "1111222233334444", latestId: 1 });
    t.after(() => loopbackFx.close());
    const loopback403 = await fetch(`http://127.0.0.1:${loopbackFx.port}/notifications/1/s1`, {
        headers: { "plurnk-assume-scope": "files:read:1" },
    });
    assert.equal(loopback403.status, 403);
    assert.equal(loopback403.headers.get("www-authenticate"), null);
});
