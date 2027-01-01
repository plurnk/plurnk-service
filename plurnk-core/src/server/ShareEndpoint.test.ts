import assert from "node:assert/strict";
import { Readable } from "node:stream";
import test from "node:test";
import type { CredentialAuthority } from "@plurnk/plurnk-contracts";
import type { ApplicationPort, ShareExportDownload } from "@plurnk/plurnk-contracts/port";
import HttpListener from "./HttpListener.ts";
import ShareEndpoint from "./ShareEndpoint.ts";

const makeCredentials = (): CredentialAuthority => ({
    verify: () => null,
    publish: () => {},
    face: () => null,
});

const startShareEndpoint = async (
    openShareExport: NonNullable<ApplicationPort["openShareExport"]>,
) => {
    const listener = await HttpListener.bind({ host: "127.0.0.1", port: 0 });
    const endpoint = new ShareEndpoint();
    const seam = {
        credentials: makeCredentials(),
        httpAddress: () => listener.httpAddress(),
        registerHttpRoute: (prefix: string, handler: Parameters<HttpListener["registerHttpRoute"]>[1]) => {
            listener.registerHttpRoute(prefix, handler);
        },
        openShareExport,
    } as unknown as ApplicationPort;
    endpoint.start(seam);
    listener.admit();
    return {
        baseUrl: `http://127.0.0.1:${listener.httpAddress().port}`,
        endpoint,
        async close() {
            await endpoint.close();
            await listener.close();
        },
    };
};

test("{§http-host} {§share}: single-flight lease rejects concurrent generation with 503 share-busy, releases before streaming, and keeps quiescence blocked until cleanup", async (t) => {
    const firstGenStarted = Promise.withResolvers<void>();
    const releaseFirstGen = Promise.withResolvers<void>();
    let finishFirstStreamClose: (() => void) | undefined;
    const firstCleanupStarted = Promise.withResolvers<void>();
    const releaseFirstCleanup = Promise.withResolvers<void>();
    let calls = 0;

    const fixture = await startShareEndpoint(async (): Promise<ShareExportDownload> => {
        calls += 1;
        if (calls === 1) {
            firstGenStarted.resolve();
            await releaseFirstGen.promise;
            const payload = Buffer.from("first-snapshot");
            return {
                format: "sqlite",
                filename: "plurnk-first.db",
                contentType: "application/vnd.sqlite3",
                sizeBytes: payload.byteLength,
                openStream: () => {
                    let pushed = false;
                    // Push payload + EOF so res.end() completes on the wire, then hold stream
                    // destroy/close open (matching fs.createReadStream's async libuv fd close)
                    // so pipeline(stream, res) stays pending when the client sends GET #2 (#1794).
                    return new Readable({
                        read() {
                            if (!pushed) {
                                pushed = true;
                                this.push(payload);
                                this.push(null);
                            }
                        },
                        destroy(err, cb) {
                            finishFirstStreamClose = () => cb(err);
                        },
                    });
                },
                close: async () => {
                    firstCleanupStarted.resolve();
                    await releaseFirstCleanup.promise;
                },
            };
        }
        const payload = Buffer.from("second-snapshot");
        return {
            format: "sqlite",
            filename: "plurnk-second.db",
            contentType: "application/vnd.sqlite3",
            sizeBytes: payload.byteLength,
            openStream: () => Readable.from([payload]),
            close: async () => {},
        };
    });
    t.after(async () => {
        releaseFirstGen.resolve();
        finishFirstStreamClose?.();
        releaseFirstCleanup.resolve();
        await fixture.close();
    });

    // 1. Start first export and hold inside worker generation.
    const firstResPromise = fetch(`${fixture.baseUrl}/share`);
    await firstGenStarted.promise;
    assert.deepEqual(fixture.endpoint.quiescence().blockers, ["http:share"]);

    // 2. Concurrent request during generation gets 503 share-busy with Retry-After: 5.
    const busyRes = await fetch(`${fixture.baseUrl}/share`);
    assert.equal(busyRes.status, 503);
    assert.equal(busyRes.headers.get("retry-after"), "5");
    const busyBody = (await busyRes.json()) as { type?: string };
    assert.equal(busyBody.type, "https://problems.plurnk.xyz/daemon/share/share-busy");

    // 3. Complete generation; client receives all Content-Length bytes while server stream
    //    has not yet emitted EOF. Sequential follow-up GET /share must succeed (200), not 503.
    releaseFirstGen.resolve();
    const firstRes = await firstResPromise;
    assert.equal(firstRes.status, 200);
    assert.equal(await firstRes.text(), "first-snapshot");
    assert.deepEqual(fixture.endpoint.quiescence().blockers, ["http:share"]);

    const secondRes = await fetch(`${fixture.baseUrl}/share`);
    assert.equal(secondRes.status, 200);
    assert.equal(await secondRes.text(), "second-snapshot");

    // 4. Finish first stream EOF and verify quiescence stays blocked until scratch cleanup completes.
    finishFirstStreamClose?.();
    await firstCleanupStarted.promise;
    assert.deepEqual(fixture.endpoint.quiescence().blockers, ["http:share"]);
    releaseFirstCleanup.resolve();

    // Poll microtask/timer until cleanup finally decrements #activeExports.
    for (let i = 0; i < 50 && (fixture.endpoint.quiescence().blockers?.length ?? 0) > 0; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.deepEqual(fixture.endpoint.quiescence().blockers, []);
});
