import test from "node:test";
import assert from "node:assert/strict";
import { ConfigurationError, GuardBlockedError } from "@plurnk/plurnk-meta";
import Guard, { HttpsOnlyBlockedError } from "./Guard.ts";
import Http from "./Http.ts";
import { OutboundConcurrencyGate } from "./HttpShared.ts";
import WebFetcher from "./WebFetcher.ts";
import Ws from "./Ws.ts";
import {
    httpSend,
    makeCtx,
    prepareRepresentation,
    readStmt,
    sendStmt,
    urlTarget,
    withFetch,
} from "../test/harness.ts";

const withEnv = async (
    overrides: Readonly<Record<string, string | undefined>>,
    fn: () => Promise<void>,
): Promise<void> => {
    const saved = new Map<string, string | undefined>();
    for (const [key, value] of Object.entries(overrides)) {
        saved.set(key, process.env[key]);
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
    }
    try {
        await fn();
    } finally {
        for (const [key, value] of saved) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
    }
};

const wsReq = (rawUrl: string, pathname: string) => ({
    target: urlTarget(rawUrl, pathname),
    authority: new URL(rawUrl).host,
    pathname,
    headers: null,
});

interface FakeSocketEvent {
    readonly data?: unknown;
    readonly code?: number;
    readonly reason?: string;
    readonly message?: string;
    readonly error?: unknown;
}

const makeFakeSocket = () => {
    const listeners = new Map<string, (ev: FakeSocketEvent) => void>();
    let readyState = 0;
    let closed: { code?: number; reason?: string } | null = null;
    const emit = (type: string, ev: FakeSocketEvent = {}): void => {
        if (type === "open") readyState = 1;
        if (type === "close") readyState = 3;
        listeners.get(type)?.(ev);
    };
    return {
        get readyState() { return readyState; },
        get closed() { return closed; },
        addEventListener(type: string, fn: (ev: FakeSocketEvent) => void, options?: { once?: boolean }) {
            listeners.set(type, options?.once
                ? (event) => {
                    listeners.delete(type);
                    fn(event);
                }
                : fn);
        },
        send() {},
        close(code?: number, reason?: string) {
            if (readyState >= 2) return;
            if (code !== undefined && code !== 1000 && (code < 3000 || code > 4999)) {
                throw new DOMException("invalid code", "InvalidAccessError");
            }
            closed = { code, reason };
            readyState = 2;
            emit("close", { code, reason });
        },
        emit,
    };
};

test("{§http-host-policy}: PLURNK_SCHEMES_HTTP_HTTPS_ONLY=1 refuses http://, ws://, and downgraded https->http redirects", async () => {
    await withEnv({ PLURNK_SCHEMES_HTTP_HTTPS_ONLY: "1", PLURNK_SCHEMES_HTTP_PUBLIC_ONLY: "0" }, async () => {
        const http = new Http();
        const { ctx } = makeCtx();

        // 1. Direct GET http:// -> 403 scheme-not-permitted
        const getPlain = await prepareRepresentation(http, readStmt(urlTarget("http://example.com/a", "/a")), ctx);
        assert.equal(getPlain.status, 403);
        assert.match(String(getPlain.problem?.type), /scheme-not-permitted$/u);

        // 2. Direct POST http:// -> 403 scheme-not-permitted
        const postPlain = await httpSend(sendStmt(urlTarget("http://example.com/a", "/a"), "body"), ctx);
        assert.equal(postPlain.status, 403);
        assert.match(String(postPlain.problem?.type), /scheme-not-permitted$/u);

        // 3. Direct WS ws:// -> 403 scheme-not-permitted
        const ws = new Ws(() => makeFakeSocket());
        const wsPlain = await ws.prepareRepresentation(wsReq("ws://example.com/live", "/live"), ctx);
        assert.equal(wsPlain.status, 403);
        assert.match(String(wsPlain.problem?.type), /scheme-not-permitted$/u);

        // 4. Redirect https:// -> http:// refused even when PUBLIC_ONLY=0
        let httpHopReached = false;
        await withFetch(async (input) => {
            const href = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
            if (href === "https://example.com/start") {
                return new Response(null, { status: 302, headers: { location: "http://example.com/downgraded" } });
            }
            httpHopReached = true;
            return new Response("secret", { status: 200 });
        }, async () => {
            await assert.rejects(
                Guard.fetch(
                    "https://example.com/start",
                    { method: "GET", body: undefined, headers: [] },
                    new AbortController().signal,
                    { publicOnly: false },
                ),
                HttpsOnlyBlockedError,
            );
            assert.equal(httpHopReached, false);

            const downgradedGet = await prepareRepresentation(
                http,
                readStmt(urlTarget("https://example.com/start", "/start")),
                ctx,
            );
            assert.equal(downgradedGet.status, 403);
            assert.match(String(downgradedGet.problem?.type), /scheme-not-permitted$/u);

            const { ctx: postCtx } = makeCtx();
            const downgradedPost = await httpSend(
                sendStmt(urlTarget("https://example.com/start", "/start"), "hi"),
                postCtx,
            );
            assert.equal(downgradedPost.status, 403);
            assert.match(String(downgradedPost.problem?.type), /scheme-not-permitted$/u);
        });
    });
});

test("{§http-host-policy} {§http-status}: PLURNK_SCHEMES_HTTP_MAX_RESPONSE_BYTES caps GET, POST, and WebSocket frames and rejects 0", async () => {
    await withEnv({ PLURNK_SCHEMES_HTTP_MAX_RESPONSE_BYTES: "0" }, async () => {
        assert.throws(
            () => WebFetcher.validateConfiguration(),
            (err: unknown) => err instanceof ConfigurationError && err.key === "PLURNK_SCHEMES_HTTP_MAX_RESPONSE_BYTES",
        );
    });

    await withEnv({ PLURNK_SCHEMES_HTTP_MAX_RESPONSE_BYTES: "16" }, async () => {
        const http = new Http();
        await withFetch(async () => new Response("012345678901234567890", {
            status: 200,
            headers: { "content-type": "text/markdown" },
        }), async () => {
            const { ctx } = makeCtx();
            const overGet = await prepareRepresentation(http, readStmt(urlTarget("https://example.com/big.md", "/big.md")), ctx);
            assert.equal(overGet.status, 413);
            assert.match(String(overGet.problem?.type), /response-too-large$/u);
        });

        await withFetch(async () => new Response('{"oversized":"0123456789"}', {
            status: 200,
            headers: { "content-type": "application/json" },
        }), async () => {
            const { ctx } = makeCtx();
            const overPost = await httpSend(sendStmt(urlTarget("https://example.com/api", "/api"), "{}"), ctx);
            assert.equal(overPost.status, 413);
            assert.match(String(overPost.problem?.type), /response-too-large$/u);
        });

        // WebSocket inbound frame exceeding limit closes with 4009 and settles 413 frame-too-large
        let sock: ReturnType<typeof makeFakeSocket> | null = null;
        const ws = new Ws(() => {
            sock = makeFakeSocket();
            queueMicrotask(() => sock?.emit("open"));
            return sock;
        });
        const { ctx: wsCtx, inspect } = makeCtx();
        const opened = await ws.prepareRepresentation(wsReq("wss://93.184.216.34/feed", "/feed"), wsCtx);
        assert.equal(opened.status, 102);
        sock!.emit("message", { data: "012345678901234567890" });
        await new Promise((r) => setTimeout(r, 20));
        assert.equal(sock!.closed?.code, 4009);
        assert.equal(inspect().closed?.result.status, 413);
        assert.match(String(inspect().closed?.result.problem?.type), /frame-too-large$/u);
    });
});

test("{§http-host-policy} {§ws-lifecycle}: HttpRequester and Ws enforce PLURNK_SCHEMES_HTTP_FETCH_TIMEOUT_MS and PLURNK_SCHEMES_HTTP_MAX_CONCURRENT", async () => {
    await withEnv({
        PLURNK_SCHEMES_HTTP_FETCH_TIMEOUT_MS: "40",
        PLURNK_SCHEMES_HTTP_MAX_CONCURRENT: "1",
    }, async () => {
        // 1. HttpRequester aborts stalled POST on timeout -> 502 fetch-failed
        await withFetch((_input, init) => new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => {
                reject(init.signal?.reason ?? new Error("aborted"));
            }, { once: true });
        }), async () => {
            const { ctx } = makeCtx();
            const timedOut = await httpSend(sendStmt(urlTarget("https://example.com/slow", "/slow"), "x"), ctx);
            assert.equal(timedOut.status, 502);
            assert.match(String(timedOut.problem?.type), /fetch-failed$/u);
        });

        // 2. OutboundConcurrencyGate queues excess requests FIFO and honors caller AbortSignal
        const gate = new OutboundConcurrencyGate();
        const order: string[] = [];
        const release1 = await gate.acquire();
        order.push("acquired-1");
        const waiter2 = gate.acquire().then((release2) => {
            order.push("acquired-2");
            release2();
        });
        const cancelCtrl = new AbortController();
        const waiter3 = gate.acquire(cancelCtrl.signal);
        cancelCtrl.abort(new Error("caller-cancelled"));
        await assert.rejects(waiter3, /caller-cancelled/u);
        assert.deepEqual(order, ["acquired-1"]);
        release1();
        await waiter2;
        assert.deepEqual(order, ["acquired-1", "acquired-2"]);

        // 3. Ws handshake timeout -> 502 connection-timeout
        const stalledWs = new Ws(() => makeFakeSocket());
        const { ctx: stalledCtx } = makeCtx();
        const stalledRes = await stalledWs.prepareRepresentation(
            wsReq("wss://93.184.216.34/stalled", "/stalled"),
            stalledCtx,
        );
        assert.equal(stalledRes.status, 502);
        assert.match(String(stalledRes.problem?.type), /connection-timeout$/u);

        // 4. Ws max concurrent sockets -> 429 concurrency-limit, and dial-time GuardBlockedError -> 403 url-not-public
        const sockets: Array<ReturnType<typeof makeFakeSocket>> = [];
        const ws = new Ws(() => {
            const s = makeFakeSocket();
            sockets.push(s);
            queueMicrotask(() => s.emit("open"));
            return s;
        });
        const { ctx: c1 } = makeCtx();
        const r1 = await ws.prepareRepresentation(wsReq("wss://93.184.216.34/one", "/one"), c1);
        assert.equal(r1.status, 102);

        const { ctx: c2 } = makeCtx();
        const r2 = await ws.prepareRepresentation(wsReq("wss://93.184.216.34/two", "/two"), c2);
        assert.equal(r2.status, 429);
        assert.match(String(r2.problem?.type), /concurrency-limit$/u);

        sockets[0].close(1000, "done");
        await new Promise((r) => setTimeout(r, 10));

        const rebindWs = new Ws(() => {
            const s = makeFakeSocket();
            queueMicrotask(() => s.emit("error", { error: new GuardBlockedError("wss://rebind.example.test/x") }));
            return s;
        });
        const { ctx: c3 } = makeCtx();
        const r3 = await rebindWs.prepareRepresentation(wsReq("wss://93.184.216.34/rebind", "/rebind"), c3);
        assert.equal(r3.status, 403);
        assert.match(String(r3.problem?.type), /url-not-public$/u);
    });
});
