import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import test from "node:test";
import {
    InFlightTracker,
    attachSseKeepAlive,
    scheduleBearerExpiry,
    writeHttpProblem,
    writeUpgradeProblem,
} from "./ApplicationPort.ts";
import Problems from "./Problems.ts";

test("{§http-admission} writeHttpProblem and writeUpgradeProblem serialize RFC 9457 Problem Details safely", () => {
    const problem = Problems.create("http", "route-not-found", 404, "Not found.");
    let status = 0;
    let headers: Record<string, string> = {};
    let body = "";
    const res = {
        headersSent: false,
        writableEnded: false,
        destroyed: false,
        writeHead: (s: number, h: Record<string, string>) => {
            status = s;
            headers = h;
        },
        end: (b: string) => {
            body = b;
        },
    } as unknown as ServerResponse;

    writeHttpProblem(res, problem, { allow: "GET" });
    assert.equal(status, 404);
    assert.equal(headers["content-type"], "application/problem+json");
    assert.equal(headers.allow, "GET");
    assert.equal(JSON.parse(body).status, 404);

    // No-op when headers already sent
    let wroteAgain = false;
    writeHttpProblem(
        {
            headersSent: true,
            writableEnded: false,
            destroyed: false,
            writeHead: () => {
                wroteAgain = true;
            },
            end: () => {},
        } as unknown as ServerResponse,
        problem,
    );
    assert.equal(wroteAgain, false);

    let socketPayload = "";
    const socket = {
        writableEnded: false,
        destroyed: false,
        end: (chunk: string) => {
            socketPayload = chunk;
        },
    } as unknown as Duplex;
    writeUpgradeProblem(socket, problem, { "WWW-Authenticate": "Bearer" });
    assert.match(socketPayload, /^HTTP\/1\.1 404 Not Found\r\n/u);
    assert.match(socketPayload, /WWW-Authenticate: Bearer\r\n/u);

    // Empty WWW-Authenticate headers are omitted when bearer auth is disabled
    let unauthHeaders: Record<string, string> = {};
    let removedEmptyAuth = false;
    writeHttpProblem(
        {
            headersSent: false,
            writableEnded: false,
            destroyed: false,
            getHeader: (name: string) => (name === "www-authenticate" ? "" : undefined),
            removeHeader: (name: string) => {
                if (name === "www-authenticate") removedEmptyAuth = true;
            },
            writeHead: (_s: number, h: Record<string, string>) => {
                unauthHeaders = h;
            },
            end: () => {},
        } as unknown as ServerResponse,
        Problems.create("http", "insufficient-scope", 403, "Forbidden."),
        { "www-authenticate": "" },
    );
    assert.equal("www-authenticate" in unauthHeaders, false);
    assert.equal(removedEmptyAuth, true);

    let unauthUpgradePayload = "";
    writeUpgradeProblem(
        {
            writableEnded: false,
            destroyed: false,
            end: (chunk: string) => {
                unauthUpgradePayload = chunk;
            },
        } as unknown as Duplex,
        Problems.create("http", "insufficient-scope", 403, "Forbidden."),
        { "WWW-Authenticate": "" },
    );
    assert.match(unauthUpgradePayload, /^HTTP\/1\.1 403 Forbidden\r\n/u);
    assert.doesNotMatch(unauthUpgradePayload, /WWW-Authenticate/iu);

    // Already-aborted client requests destroy the response socket without emitting unregistered 499
    const cancelledProblem = Problems.create("acp", "request-cancelled", 499, "Client cancelled request.");
    let abortedWroteHead = false;
    let abortedDestroyed = false;
    writeHttpProblem(
        {
            headersSent: false,
            writableEnded: false,
            destroyed: false,
            req: { destroyed: true, complete: false },
            writeHead: () => {
                abortedWroteHead = true;
            },
            destroy: () => {
                abortedDestroyed = true;
            },
            end: () => {},
        } as unknown as ServerResponse,
        cancelledProblem,
    );
    assert.equal(abortedWroteHead, false);
    assert.equal(abortedDestroyed, true);

    // A normal completed IncomingMessage whose Readable stream auto-destroyed (`complete: true, destroyed: true`) still delivers its HTTP Problem response!
    let completedStatus = 0;
    writeHttpProblem(
        {
            headersSent: false,
            writableEnded: false,
            destroyed: false,
            req: { complete: true, destroyed: true, aborted: false },
            writeHead: (s: number) => {
                completedStatus = s;
            },
            end: () => {},
        } as unknown as ServerResponse,
        Problems.create("acp", "bearer-token-required", 401, "Missing token."),
    );
    assert.equal(completedStatus, 401);

    // Deliverable 499 problems on an open HTTP connection or upgrade socket map to 409 Conflict (sourceStatus: 499)
    let mappedStatus = 0;
    let mappedBody = "";
    writeHttpProblem(
        {
            headersSent: false,
            writableEnded: false,
            destroyed: false,
            writeHead: (s: number) => {
                mappedStatus = s;
            },
            end: (b: string) => {
                mappedBody = b;
            },
        } as unknown as ServerResponse,
        cancelledProblem,
    );
    assert.equal(mappedStatus, 409);
    const parsedMapped = JSON.parse(mappedBody) as { status: number; sourceStatus?: number };
    assert.equal(parsedMapped.status, 409);
    assert.equal(parsedMapped.sourceStatus, 499);
    assert.equal(cancelledProblem.status, 499);

    let mappedUpgrade = "";
    writeUpgradeProblem(
        {
            writableEnded: false,
            destroyed: false,
            end: (chunk: string) => {
                mappedUpgrade = chunk;
            },
        } as unknown as Duplex,
        cancelledProblem,
    );
    assert.match(mappedUpgrade, /^HTTP\/1\.1 409 Conflict\r\n/u);
});

test("{§http-admission} attachSseKeepAlive and InFlightTracker manage SSE heartbeats and async settlement", async () => {
    let timeoutSet = -1;
    const writes: string[] = [];
    let closedCount = 0;

    const reqEmitter = new EventEmitter();
    Object.assign(reqEmitter, {
        socket: {
            setTimeout: (ms: number) => {
                timeoutSet = ms;
            },
        },
    });
    const resEmitter = new EventEmitter();
    Object.assign(resEmitter, {
        headersSent: true,
        writableEnded: false,
        destroyed: false,
        getHeader: () => "text/event-stream; charset=utf-8",
        write: (chunk: string) => {
            writes.push(chunk);
            return true;
        },
    });

    const stop = attachSseKeepAlive(
        reqEmitter as unknown as IncomingMessage,
        resEmitter as unknown as ServerResponse,
        {
            heartbeatMs: 10,
            requireEventStreamHeader: true,
            onClose: () => {
                closedCount += 1;
            },
        },
    );
    assert.equal(timeoutSet, 0);
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.ok(writes.includes(": heartbeat\n\n"));
    stop();
    stop();
    assert.equal(closedCount, 1);

    const tracker = new InFlightTracker();
    const gate = Promise.withResolvers<string>();
    const tracked = tracker.track(gate.promise);
    assert.equal(tracker.size, 1);
    setTimeout(() => gate.resolve("done"), 5);
    await tracker.drain();
    assert.equal(await tracked, "done");
    assert.equal(tracker.size, 0);

    // scheduleBearerExpiry and attachSseKeepAlive expiresAt enforcement + cancellation
    let expiredCalls = 0;
    const cancelNever = scheduleBearerExpiry(undefined, () => {
        expiredCalls += 1;
    });
    cancelNever();
    const cancelFuture = scheduleBearerExpiry(Date.now() + 5_000, () => {
        expiredCalls += 1;
    });
    cancelFuture();

    const expiredDone = Promise.withResolvers<void>();
    scheduleBearerExpiry(Date.now() + 15, () => {
        expiredCalls += 1;
        expiredDone.resolve();
    });
    await expiredDone.promise;
    assert.equal(expiredCalls, 1);

    let sseEnded = false;
    const sseClosed = Promise.withResolvers<void>();
    const expReq = new EventEmitter();
    const expRes = Object.assign(new EventEmitter(), {
        headersSent: true,
        writableEnded: false,
        destroyed: false,
        end: () => {
            sseEnded = true;
            expRes.writableEnded = true;
        },
    });
    attachSseKeepAlive(expReq as unknown as IncomingMessage, expRes as unknown as ServerResponse, {
        heartbeatMs: 0,
        expiresAt: Date.now() + 15,
        onClose: () => sseClosed.resolve(),
    });
    await sseClosed.promise;
    assert.equal(sseEnded, true);
});
