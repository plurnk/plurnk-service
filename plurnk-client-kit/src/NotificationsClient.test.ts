import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
    toDaemonControlEnvelope,
    toDaemonNotification,
} from "@plurnk/plurnk-contracts";
import {
    NotificationsClient,
    buildNotificationsUrl,
    parseSseByteStream,
    type NotificationsConnectionState,
    type SseFrame,
} from "./index.ts";

const makeStream = (chunks: readonly string[], signal?: AbortSignal | null): ReadableStream<Uint8Array> => {
    const encoder = new TextEncoder();
    let index = 0;
    return new ReadableStream<Uint8Array>({
        start(controller) {
            signal?.addEventListener("abort", () => {
                try { controller.close(); } catch { /* already closed */ }
            }, { once: true });
        },
        pull(controller) {
            if (index >= chunks.length) {
                if (signal == null) controller.close();
                return;
            }
            controller.enqueue(encoder.encode(chunks[index]));
            index += 1;
        },
    });
};

test("{§notifications} buildNotificationsUrl normalizes origins, /acp URLs, ws:// schemes, scopes, and query parameters", () => {
    assert.equal(buildNotificationsUrl("http://127.0.0.1:1066"), "http://127.0.0.1:1066/notifications");
    assert.equal(buildNotificationsUrl("http://127.0.0.1:1066/acp"), "http://127.0.0.1:1066/notifications");
    assert.equal(
        buildNotificationsUrl("wss://portal.example.com/tenant/acp/", {
            workspace: "my/ws",
            session: "main",
            events: ["xyz.plurnk.session.replied", "xyz.plurnk.service.hibernating"],
            sinceNow: true,
            passive: true,
        }),
        "https://portal.example.com/tenant/notifications/my%2Fws/main?event=xyz.plurnk.session.replied%2Cxyz.plurnk.service.hibernating&since=now&passive=1",
    );
});

test("{§notifications} parseSseByteStream handles BOM, comments, multi-line data, retry, and split CRLF/CR/LF chunk boundaries", async () => {
    const stream = makeStream([
        "\uFEFF: heartbeat\r",
        "\nid: boot:1\r\nevent: xyz.plurnk.workspace.created\rdata: {\"a\":1}\r",
        "data: {\"b\":2}\nretry: 250\n\n: keepalive\n\n",
        "event: tail\ndata: single\r",
        "\n\n",
    ]);
    const frames: SseFrame[] = [];
    for await (const frame of parseSseByteStream(stream)) {
        frames.push(frame);
    }
    assert.deepEqual(frames, [
        {
            id: "boot:1",
            event: "xyz.plurnk.workspace.created",
            data: "{\"a\":1}\n{\"b\":2}",
            retry: 250,
        },
        {
            id: "boot:1",
            event: "tail",
            data: "single",
        },
    ]);
});

test("{§application-session-observation} {§notifications} {§service-quiescence} NotificationsClient hydrates WatchState, refreshes on 401, replays Last-Event-ID, and pauses on ?passive=1 xyz.plurnk.service.hibernating until wake()", async () => {
    const requests: Array<{ url: string; headers: Record<string, string> }> = [];
    const states: NotificationsConnectionState[] = [];
    let currentToken = "expired-token";
    let callCount = 0;

    const snapshotEnv = toDaemonControlEnvelope(1, null, null, "xyz.plurnk.notifications.snapshot", {
        reason: "initial",
        epoch: "ep1",
        latestId: 1,
        workspaces: [{ id: 1, name: "alpha", projectRoot: null, projectLabel: "alpha" }],
        sessions: [],
        proposals: [],
        interactions: [],
        omitted: 0,
    });
    const createdSessionEnv = toDaemonNotification(
        2,
        1,
        "xyz.plurnk.session.created",
        {
            id: 10,
            workspaceId: 1,
            workspaceName: "alpha",
            projectRoot: null,
            projectLabel: "alpha",
            name: "main",
            parentSessionId: null,
            origin: "model",
            kind: "root",
            lifecycle: "idle",
        },
        1_700_000_000_000,
    );
    const hibernatingEnv = toDaemonNotification(
        3,
        null,
        "xyz.plurnk.service.hibernating",
        {
            idleSince: "2026-12-03T20:00:00.000Z",
            nextWakeAt: "2026-12-03T21:00:00.000Z",
        },
        1_700_000_001_000,
    );

    const mockFetch: typeof globalThis.fetch = async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        const headers = Object.fromEntries(new Headers(init?.headers).entries());
        requests.push({ url, headers });
        callCount += 1;

        if (callCount === 1) {
            return new Response(JSON.stringify({ status: 401, code: "bearer-token-invalid" }), {
                status: 401,
                headers: { "content-type": "application/problem+json" },
            });
        }
        if (callCount === 2) {
            return new Response(
                makeStream([
                    ": heartbeat\n\n",
                    `id: ep1:1\nevent: xyz.plurnk.notifications.snapshot\ndata: ${JSON.stringify(snapshotEnv)}\n\n`,
                    `id: ep1:2\nevent: xyz.plurnk.session.created\ndata: ${JSON.stringify(createdSessionEnv)}\n\n`,
                ]),
                { status: 200, headers: { "content-type": "text/event-stream" } },
            );
        }
        if (callCount === 3) {
            return new Response(
                makeStream([
                    `id: ep1:3\nevent: xyz.plurnk.service.hibernating\ndata: ${JSON.stringify(hibernatingEnv)}\n\n`,
                ]),
                { status: 200, headers: { "content-type": "text/event-stream" } },
            );
        }
        return new Response(
            makeStream([": heartbeat\n\n"], init?.signal),
            { status: 200, headers: { "content-type": "text/event-stream" } },
        );
    };

    let hibernatedPayload: unknown = null;
    const client = new NotificationsClient({
        url: "http://127.0.0.1:1066/acp",
        passive: true,
        reconnectBaseMs: 10,
        reconnectMaxMs: 20,
        getToken: () => currentToken,
        fetch: mockFetch,
        onUnauthorized: () => {
            currentToken = "fresh-token";
            return true;
        },
        onHibernating: (payload) => {
            hibernatedPayload = payload;
        },
        onStateChange: (s) => {
            states.push(s);
        },
    });

    try {
        client.start();
        for (let i = 0; i < 100 && client.state !== "hibernated"; i += 1) {
            await delay(10);
        }
        assert.equal(client.state, "hibernated");
        assert.deepEqual(hibernatedPayload, {
            idleSince: "2026-12-03T20:00:00.000Z",
            nextWakeAt: "2026-12-03T21:00:00.000Z",
        });
        assert.equal(client.lastEventId, "ep1:3");
        assert.equal(client.overview().sessions.length, 1);
        assert.equal(client.overview().sessions[0]?.name, "main");

        // Request 1 used expired-token, Request 2 used fresh-token, Request 3 sent Last-Event-ID: ep1:2!
        assert.equal(requests.length, 3);
        assert.equal(requests[0]?.headers.authorization, "Bearer expired-token");
        assert.equal(requests[1]?.headers.authorization, "Bearer fresh-token");
        assert.equal(requests[2]?.headers["last-event-id"], "ep1:2");

        // While hibernated on ?passive=1, NO automatic reconnect requests are made!
        await delay(60);
        assert.equal(requests.length, 3, "passive client must stay hibernated without auto-reconnecting");

        // Calling wake() resumes cleanly with Last-Event-ID: ep1:3
        client.wake();
        for (let i = 0; i < 50 && requests.length < 4; i += 1) {
            await delay(10);
        }
        assert.equal(requests.length, 4);
        assert.equal(requests[3]?.headers["last-event-id"], "ep1:3");
        assert.ok(states.includes("hibernated"));
    } finally {
        client.close();
        assert.equal(client.state, "closed");
    }
});

test("{§notifications} {§client-session-status} buildNotificationsUrl and NotificationsClient encode ?cwd=<path> when workspace is omitted (#1813)", () => {
    assert.equal(
        buildNotificationsUrl("ws://127.0.0.1:1066/acp", {
            cwd: "/srv/funishments/gookie",
            events: ["xyz.plurnk.schedule.changed"],
            sinceNow: true,
            passive: true,
        }),
        "http://127.0.0.1:1066/notifications?cwd=%2Fsrv%2Ffunishments%2Fgookie&event=xyz.plurnk.schedule.changed&since=now&passive=1",
    );
    assert.equal(
        buildNotificationsUrl("https://agent.example.com/acp", {
            workspace: "gookie",
            cwd: "/srv/funishments/gookie",
            events: ["xyz.plurnk.schedule.changed"],
        }),
        "https://agent.example.com/notifications/gookie?event=xyz.plurnk.schedule.changed",
    );
    const client = new NotificationsClient({
        url: "https://agent.example.com/acp",
        cwd: "/srv/funishments/gookie",
        passive: true,
    });
    assert.equal(
        client.url,
        "https://agent.example.com/notifications?cwd=%2Fsrv%2Ffunishments%2Fgookie&passive=1",
    );
    client.close();
});

test("{§notifications} {§service-quiescence} NotificationsClient with filtered events pauses on xyz.plurnk.service.hibernating without leaking xyz.plurnk.service.hibernating into onNotification (#1818)", async () => {
    let fetchCalls = 0;
    const deliveredEvents: string[] = [];
    const hibernatingPayloads: unknown[] = [];

    const schedEnv = toDaemonNotification(
        7,
        2,
        "xyz.plurnk.schedule.changed",
        {
            workspaceId: 2,
            alias: "daily-piano",
            event: "status",
            status: "review",
        },
        1_700_000_002_000,
    );
    const hibEnv = toDaemonNotification(
        8,
        null,
        "xyz.plurnk.service.hibernating",
        {
            idleSince: "2026-12-27T20:00:00.000Z",
            nextWakeAt: null,
        },
        1_700_000_003_000,
    );

    const client = new NotificationsClient({
        url: "http://127.0.0.1:1066/acp",
        cwd: "/srv/funishments/gookie",
        events: ["xyz.plurnk.schedule.changed"],
        sinceNow: true,
        passive: true,
        reconnectBaseMs: 10,
        reconnectMaxMs: 20,
        fetch: async () => {
            fetchCalls += 1;
            return new Response(
                makeStream([
                    ": heartbeat\n\n",
                    `id: ep9:7\nevent: xyz.plurnk.schedule.changed\ndata: ${JSON.stringify(schedEnv)}\n\n`,
                    `id: ep9:8\nevent: xyz.plurnk.service.hibernating\ndata: ${JSON.stringify(hibEnv)}\n\n`,
                ]),
                { status: 200, headers: { "content-type": "text/event-stream" } },
            );
        },
        onNotification: (n) => {
            deliveredEvents.push(n.type);
        },
        onHibernating: (payload) => {
            hibernatingPayloads.push(payload);
        },
    });

    try {
        client.start();
        for (let i = 0; i < 100 && client.state !== "hibernated"; i += 1) {
            await delay(10);
        }
        assert.equal(client.state, "hibernated");
        assert.equal(client.lastEventId, "ep9:8");
        assert.deepEqual(deliveredEvents, ["xyz.plurnk.schedule.changed"]);
        assert.deepEqual(hibernatingPayloads, [{ idleSince: "2026-12-27T20:00:00.000Z", nextWakeAt: null }]);
        assert.deepEqual(client.hibernating, { idleSince: "2026-12-27T20:00:00.000Z", nextWakeAt: null });

        await delay(50);
        assert.equal(fetchCalls, 1, "filtered ?passive=1 watcher must pause on xyz.plurnk.service.hibernating without reconnecting");
    } finally {
        client.close();
    }
});
