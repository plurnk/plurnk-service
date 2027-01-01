import test, { describe } from "node:test";
import assert from "node:assert/strict";
import Engine from "../../src/loop/Engine.ts";
import SchemeRegistry from "../../src/schemes/SchemeRegistry.ts";
import Http, { Ws } from "@plurnk/plurnk-schemes-http";
import { createHash } from "node:crypto";
import type { Duplex } from "node:stream";
import { type UrlPath, type ReadStatement, type SendStatement } from "@plurnk/plurnk-contracts";
import { type Db } from "../../src/sql/Db.ts";
import { openMigrated, insertWorkspace, insertSession, insertLoop, insertTurn } from "./_db.ts";
import { makeSchemeCtx, readThroughScheme, makeHandlerCtx, settleOutbound } from "./_scheme.ts";
import { Mimetypes } from "@plurnk/plurnk-mimetypes";
import { PlurnkParser } from "@plurnk/plurnk-parser";
import { fixtureExecutors } from "./_mock.ts";
import { requestUrl } from "../../../scripts/lib/test-fetch.ts";
import { createServer, type IncomingHttpHeaders, type ServerResponse } from "node:http";
import { once } from "node:events";


const readContent = async (
    db: Db, ids: { workspaceId: number; sessionId: number; loopId: number; turnId: number }, sequence: number,
): Promise<{ content: string | null; status: number }> => {
    const row = await db.log_read_by_coordinate.get<{ rx: string }>({
        session_id: ids.sessionId, loop_seq: 1, turn_seq: 1, sequence,
    });
    if (row === undefined) throw new Error(`no stored result for sequence ${sequence}`);
    return JSON.parse(row.rx) as { content: string | null; status: number };
};

describe("http-read-scope", () => {
// {§scheme-surface}












const HOST = "93.184.216.34";

// 20 numbered source lines; a page this size is trivially real, and the
// numbering makes any window violation self-evident.
const htmlPage = (): string => [
    "<!DOCTYPE html>",
    "<html>",
    "<head><title>scope fixture</title></head>",
    "<body>",
    ...Array.from({ length: 20 }, (_, i) => `<p>line-${i + 5}</p>`),
    "</body>",
    "</html>",
    "",
].join("\n");

const parseRead = (dsl: string): ReadStatement => {
    const found = PlurnkParser.parseStatements(dsl, { executors: fixtureExecutors(dsl) }).items.find(
        (item) => item.kind === "statement" && item.statement.op === "read",
    );
    if (found === undefined) throw new Error(`no READ parsed from: ${dsl}`);
    return (found as { kind: "statement"; statement: ReadStatement }).statement;
};

const setup = async () => {
    const mimetypes = new Mimetypes();
    await mimetypes.ready();
    const db = await openMigrated();
    const workspaceId = await insertWorkspace(db, `http-scope-${crypto.randomUUID()}`);
    const sessionId = await insertSession(db, workspaceId);
    const loopId = await insertLoop(db, sessionId, 1, "scope");
    const turnId = await insertTurn(db, loopId, 1, 102);
    const schemes = new SchemeRegistry();
    schemes.register("https", new Http());
    const engine = new Engine({ db, schemes, mimetypes });
    return { db, engine, mimetypes, ids: { workspaceId, sessionId, loopId, turnId } };
};

const windowOf = (source: string, first: number, last: number): string =>
    source.split("\n").slice(first - 1, last).join("\n");

for (const pretty of [false, true]) {
    for (const prepared of [false, true]) {
        test(`{§scheme-surface}: HTTP JSONPath locations drive exact value READs (${pretty ? "pretty" : "compact"}, ${prepared ? "warm" : "cold"})`, async (t) => {
            const { db, engine, ids } = await setup();
            t.after(() => db.close());
            const releases = [
                { version: "v26.8.1", lts: false },
                { version: "v24.14.0", lts: "Krypton" },
                { version: "v22.18.0", lts: "Jod" },
            ];
            const requests: string[] = [];
            t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
                if (requestUrl(input).endsWith("/llms.txt")) return new Response(null, { status: 404 });
                requests.push(requestUrl(input));
                return new Response(JSON.stringify(releases, null, pretty ? 2 : undefined), {
                    headers: { "content-type": "application/json", "cache-control": "max-age=120" },
                });
            });
            let sequence = 0;
            const run = async (source: string) => {
                const parsed = PlurnkParser.parseStatements(source, { executors: fixtureExecutors(source) });
                assert.equal(parsed.items.length, 1);
                const item = parsed.items[0];
                assert.ok(item?.kind === "statement");
                await engine.dispatch({ statement: item.statement, ...ids, sequence: ++sequence, origin: "model" });
                return readContent(db, ids, sequence);
            };
            const url = `https://${HOST}/dist/index.json`;
            if (prepared) assert.equal((await run(`await plurnk.read(${JSON.stringify({ path: url })});`)).status, 200);
            const found = await run(`await plurnk.find(${JSON.stringify({ path: url, pattern: "$[?(@.lts != false)].version" })});`);
            assert.equal(found.status, 200);
            assert.ok(found.content);
            const locations = JSON.parse(found.content) as Array<{ channel?: string; region: string }>;
            assert.equal(locations.length, 2, "the filter excludes the current non-LTS release");
            const values: string[] = [];
            for (const { channel, region } of locations) {
                assert.equal(channel, undefined, "{§channel-selection}: the default channel goes unnamed");
                assert.match(region, /^<\d+,\d+,\d+,\d+>$/u, "{§find-result-projection}: the location is itself the READ scope");
                const value = await run(`await plurnk.read(${JSON.stringify({ path: url, range: region.slice(1, -1) })});`);
                assert.equal(value.status, 200);
                assert.ok(value.content);
                values.push(value.content);
            }
            assert.deepEqual(values, ['"v24.14.0"', '"v22.18.0"'], "each READ returns exactly the selected value, including quotes but not its key or colon");
            assert.deepEqual(requests, [url], "scoped follow-up reads reuse the acquired representation");
        });
    }
}

test("{§channel-selection} #283: a scoped READ of a materialized https page's source returns exactly the window", async () => {
    const { db, engine, ids } = await setup();
    const originalFetch = globalThis.fetch;
    try {
        const page = htmlPage();
        globalThis.fetch = (async (input: string | URL | Request) => {
            if (requestUrl(input).endsWith("/llms.txt")) return new Response(null, { status: 404 });
            return new Response(page, {
                status: 200, statusText: "OK", headers: { "content-type": "text/html" },
            });
        });
        let sequence = 0;
        const dispatch = async (statement: ReadStatement) => (await engine.dispatch({
            statement, ...ids, sequence: ++sequence, origin: "model",
        })) as { status: number; rowsWritten?: number };

        const acquired = await dispatch(parseRead(`await plurnk.read({"path":"https://${HOST}/scoped"});`));
        assert.equal(acquired.status, 200, "materialization read succeeds");

        // {§channel-selection} — a page's server source is its default channel.
        const scoped = await dispatch(parseRead(`await plurnk.read({"path":"https://${HOST}/scoped","range":"3,16"});`));
        assert.equal(scoped.status, 200, "scoped source read succeeds");
        const result = await readContent(db, ids, sequence);
        assert.equal(
            result.content,
            windowOf(page, 3, 16),
            "the source read returns exactly lines 3..16 — not the complete page",
        );
        const projection = await dispatch(parseRead(`await plurnk.read({"path":"https://${HOST}/scoped#readable","range":"1,-1"});`));
        assert.equal(projection.status, 200, "the readable projection is one fragment away");
    } finally {
        globalThis.fetch = originalFetch;
        await db.close();
    }
});

test("{§scheme-surface} #283: a scoped READ of a materialized https entry's body channel returns exactly the window", async () => {
    const { db, engine, ids } = await setup();
    const originalFetch = globalThis.fetch;
    try {
        const page = htmlPage();
        globalThis.fetch = (async (input: string | URL | Request) => {
            if (requestUrl(input).endsWith("/llms.txt")) return new Response(null, { status: 404 });
            return new Response(page, {
                status: 200, statusText: "OK", headers: { "content-type": "text/plain" },
            });
        });
        let sequence = 0;
        const dispatch = async (statement: ReadStatement) => (await engine.dispatch({
            statement, ...ids, sequence: ++sequence, origin: "model",
        })) as { status: number; rowsWritten?: number };

        const acquired = await dispatch(parseRead(`await plurnk.read({"path":"https://${HOST}/scoped-body"});`));
        assert.equal(acquired.status, 200, "materialization read succeeds");

        const scoped = await dispatch(parseRead(`await plurnk.read({"path":"https://${HOST}/scoped-body","range":"3,16"});`));
        assert.equal(scoped.status, 200, "scoped read succeeds");
        const result = await readContent(db, ids, sequence);
        assert.equal(
            result.content,
            windowOf(page, 3, 16),
            "the default-channel read returns exactly lines 3..16",
        );
    } finally {
        globalThis.fetch = originalFetch;
        await db.close();
    }
});

test("{§scheme-surface} #283: a scoped READ of a project file still returns exactly the window", async () => {
    const { db, engine, ids } = await setup();
    try {
        let sequence = 0;
        const dispatch = async (statement: ReadStatement) => (await engine.dispatch({
            statement, ...ids, sequence: ++sequence, origin: "model",
        })) as { status: number; rowsWritten?: number };
        const content = Array.from({ length: 20 }, (_, i) => `line-${i + 1}`).join("\n");
        const seeded = await engine.dispatch({
            statement: {
                headers: null,
                op: "edit", aside: null,
                target: { kind: "url", raw: "workspace:///scope.md", scheme: "workspace", username: null, password: null, hostname: null, port: null, pathname: "/scope.md", query: null, fragment: null },
                lineMarker: null,
                matcher: null, body: content,
                position: { line: 1, column: 0 },
            },
            ...ids, sequence: ++sequence, origin: "model",
        }) as { status: number };
        assert.equal(seeded.status, 201, "seed edit succeeds");
        await dispatch(parseRead("await plurnk.read({\"path\":\"workspace:///scope.md\",\"range\":\"3,16\"});"));
        const result = await readContent(db, ids, sequence);
        assert.equal(
            result.content,
            windowOf(content, 3, 16),
            "the session-entry read returns exactly lines 3..16",
        );
    } finally {
        await db.close();
    }
});

test("{§channel-selection}: a matcher FIND location names its channel only off the default", async () => {
    const { db, engine, ids } = await setup();
    const originalFetch = globalThis.fetch;
    try {
        const page = [
            "<!DOCTYPE html>",
            "<html>",
            "<head><title>t</title></head>",
            "<body>",
            "<p>v26.7.0 current</p>",
            "<p>v24.18.1 lts</p>",
            "</body>",
            "</html>",
            "",
        ].join("\n");
        globalThis.fetch = (async (input: string | URL | Request) => {
            if (requestUrl(input).endsWith("/llms.txt")) return new Response(null, { status: 404 });
            return new Response(page, {
                status: 200, statusText: "OK", headers: { "content-type": "text/html" },
            });
        });
        let sequence = 0;
        const parseFind = (dsl: string): ReadStatement => {
            const found = PlurnkParser.parseStatements(dsl, { executors: fixtureExecutors(dsl) }).items.find(
                (item) => item.kind === "statement" && item.statement.op === (dsl.startsWith("await plurnk.read(") ? "read" : "find"),
            );
            if (found === undefined) throw new Error(`no statement parsed from: ${dsl}`);
            return (found as { kind: "statement"; statement: ReadStatement }).statement;
        };
        const dispatch = async (dsl: string) => (await engine.dispatch({
            statement: parseFind(dsl), ...ids, sequence: ++sequence, origin: "model",
        })) as unknown as { status: number };

        const acquired = await dispatch("await plurnk.read({\"path\":\"https://93.184.216.34/channel-facts\"});");
        assert.equal(acquired.status, 200, "materialization read succeeds");

        await dispatch("await plurnk.find({\"path\":\"https://93.184.216.34/channel-facts\",\"pattern\":\"/v[0-9.]+/i\"});");
        const bodyFind = await readContent(db, ids, sequence);
        const bodyLocations = JSON.parse(bodyFind.content ?? "[]") as Array<{ channel?: string }>;
        assert.ok(bodyLocations.length > 0, "the default-channel FIND reports match locations");
        for (const location of bodyLocations) {
            assert.equal(location.channel, undefined, "{§channel-selection}: a default-channel match names no channel");
        }

        await dispatch("await plurnk.find({\"path\":\"https://93.184.216.34/channel-facts#readable\",\"pattern\":\"/v[0-9.]+/i\"});");
        const readableFind = await readContent(db, ids, sequence);
        const readableLocations = JSON.parse(readableFind.content ?? "[]") as Array<{ channel?: string }>;
        assert.ok(readableLocations.length > 0, "the #readable-channel FIND reports match locations");
        for (const location of readableLocations) {
            assert.equal(location.channel, "readable", "a #readable-channel match names the readable channel");
        }
    } finally {
        globalThis.fetch = originalFetch;
        await db.close();
    }
});
});

describe("http-response-materialization", () => {
// Composed HTTP response representation coverage {§http-lifecycle} and
// {§http-lifecycle}: direct
// acquisition writes through real SchemeCtx capabilities to SQLite, then
// universal READ observes the durable marker through the binary boundary.















const readHttp = (
    http: Http,
    statement: ReadStatement,
    ctx: ReturnType<typeof makeSchemeCtx>,
) => readThroughScheme("https", http, statement, ctx);

const statement = (
    lineMarker: ReadStatement["lineMarker"] = null,
    pathname = "/logo.png",
): ReadStatement => {
    const target: UrlPath = {
        kind: "url",
        raw: `https://93.184.216.34${pathname}`,
        scheme: "https",
        username: null,
        password: null,
        hostname: "93.184.216.34",
        port: null,
        pathname,
        query: null,
        fragment: null,
    };
    return {
        headers: null,
        op: "read",
        aside: null,
        target,
        lineMarker,
        matcher: null, body: null,
        position: { line: 1, column: 0 },
    };
};

const parsedRead = (target: string, headers?: Readonly<Record<string, string>>): ReadStatement => {
    const args: Record<string, unknown> = { path: target };
    if (headers !== undefined) args.headers = headers;
    const code = `await plurnk.read(${JSON.stringify(args)});\n\nawait plurnk.note({"text":"acquisition pending"});`;
    const parsed = PlurnkParser.parseStatements(code, { executors: fixtureExecutors(code) });
    const item = parsed.items.find(
        (candidate) => candidate.kind === "statement" && candidate.statement.op === "read",
    );
    if (item?.kind !== "statement" || item.statement.op !== "read") {
        throw new Error(`no READ parsed from target: ${target}`);
    }
    return item.statement;
};

test("{§http-lifecycle} finite origin statuses never become nonterminal channel states", async (t) => {
    const db = await openMigrated();
    t.after(() => db.close());
    const server = createServer((request, response) => {
        const status = Number(request.url?.slice(1)) || 404;
        response.writeHead(status, { "Content-Type": "text/plain", "Cache-Control": "max-age=60" });
        response.end(status === 204 ? undefined : `origin ${status}`);
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => {
        server.closeAllConnections();
        return new Promise<void>((settle, reject) => server.close((error) => error ? reject(error) : settle()));
    });
    const address = server.address();
    assert.ok(address !== null && typeof address !== "string");
    const authority = `127.0.0.1:${address.port}`;
    const workspaceId = await insertWorkspace(db, `http-status-${crypto.randomUUID()}`);
    const sessionId = await insertSession(db, workspaceId);
    const ctx = makeSchemeCtx({ db, workspaceId, sessionId });
    const stored = await makeHandlerCtx(ctx, { ...Http.manifest, name: "http" }, authority);
    const http = new Http();
    for (const status of [200, 201, 202, 203, 204, 206, 299, 300, 302, 307, 400, 404, 503, 599, 600, 999]) {
        await t.test(`{§http-manifest} HTTP ${status}`, async () => {
            const read = parsedRead(`http://${authority}/${status}`);
            const expected = status === 204 ? 204 : status > 599 ? 502 : status >= 400 ? status : 200;
            for (let attempt = 0; attempt < 2; attempt++) {
                const result = await readHttp(http, read, ctx);
                assert.equal(result.status, expected, JSON.stringify(result));
                assert.equal(result.content, status === 204 ? "" : `origin ${status}`);
                const entry = (await stored.entries.read(`/${status}`)).entry;
                assert.ok(entry);
                assert.match(entry.channels.header.content, new RegExp(`^HTTP ${status} `));
                assert.equal(entry.channels.body.state, status >= 400 ? "errored" : "static");
                if (status >= 400) {
                    assert.equal(result.problem?.originStatus, status);
                    assert.equal(result.problem?.type, `https://problems.plurnk.xyz/scheme/http/${status > 599 ? "invalid-response-status" : "http-response-status"}`);
                }
            }
        });
    }
});

for (const status of [201, 202, 206]) {
    test(`{§revalidation} a durable HTTP ${status} body remains evidence without satisfying the next READ`, async (t) => {
        const db = await openMigrated();
        t.after(() => db.close());
        const requests: Headers[] = [];
        t.mock.method(globalThis, "fetch", async (url: string | URL | Request, init?: RequestInit) => {
            if (requestUrl(url).endsWith("/llms.txt")) return new Response(null, { status: 404 });
            requests.push(new Headers(init?.headers));
            return new Response(`revision ${requests.length}`, {
                status,
                headers: { "content-type": "text/plain", etag: '"v1"' },
            });
        });
        const workspaceId = await insertWorkspace(db, `http-ineligible-${crypto.randomUUID()}`);
        const sessionId = await insertSession(db, workspaceId);
        const ctx = makeSchemeCtx({ db, workspaceId, sessionId });
        const stored = await makeHandlerCtx(ctx, { ...Http.manifest, name: "https" }, "93.184.216.34");
        const http = new Http();
        const read = parsedRead("https://93.184.216.34/ineligible");
        for (const revision of [1, 2]) {
            const result = await readHttp(http, read, ctx);
            assert.equal(result.status, 200, JSON.stringify(result));
            assert.equal(result.content, `revision ${revision}`);
            const entry = (await stored.entries.read("/ineligible")).entry;
            assert.equal(entry?.channels.body.content, `revision ${revision}`);
            assert.match(entry?.channels.header.content ?? "", new RegExp(`^HTTP ${status} `));
        }
        assert.equal(requests.length, 2);
        assert.ok(requests.every(headers => !headers.has("if-none-match")));
    });
}

for (const { policy, reuse, conditional } of [
    { policy: "private, max-age=60", reuse: false, conditional: false },
    { policy: 'private="set-cookie", s-maxage=60', reuse: false, conditional: false },
    { policy: "s-maxage=60, max-age=0", reuse: true, conditional: false },
    { policy: "s-maxage=0, max-age=60", reuse: false, conditional: true },
    { policy: "s-maxage=invalid, max-age=60", reuse: false, conditional: true },
]) {
    test(`{§revalidation} shared-cache ${policy} governs cross-session READ without removing evidence`, async (t) => {
        const db = await openMigrated();
        t.after(() => db.close());
        const priorTtl = process.env.PLURNK_SCHEMES_HTTP_TTL_MS;
        process.env.PLURNK_SCHEMES_HTTP_TTL_MS = "60000";
        t.after(() => {
            if (priorTtl === undefined) delete process.env.PLURNK_SCHEMES_HTTP_TTL_MS;
            else process.env.PLURNK_SCHEMES_HTTP_TTL_MS = priorTtl;
        });
        const requests: (string | undefined)[] = [];
        const server = createServer((request, response) => {
            if (request.url !== "/resource") { response.writeHead(404).end(); return; }
            requests.push(request.headers["if-none-match"]);
            response.writeHead(200, { "Content-Type": "text/plain", "Cache-Control": policy, ETag: '"v1"' });
            response.end(`revision ${requests.length}`);
        });
        server.listen(0, "127.0.0.1");
        await once(server, "listening");
        t.after(() => {
            server.closeAllConnections();
            return new Promise<void>((settle, reject) => server.close((error) => error ? reject(error) : settle()));
        });
        const address = server.address();
        assert.ok(address !== null && typeof address !== "string");
        const authority = `127.0.0.1:${address.port}`;
        const workspaceId = await insertWorkspace(db, `http-shared-${crypto.randomUUID()}`);
        const firstSession = await insertSession(db, workspaceId, null, "first");
        const secondSession = await insertSession(db, workspaceId, null, "second");
        const firstCtx = makeSchemeCtx({ db, workspaceId, sessionId: firstSession });
        const secondCtx = makeSchemeCtx({ db, workspaceId, sessionId: secondSession });
        const stored = await makeHandlerCtx(secondCtx, { ...Http.manifest, name: "http" }, authority);
        const read = parsedRead(`http://${authority}/resource`);
        const http = new Http();
        assert.equal((await readHttp(http, read, firstCtx)).content, "revision 1");
        assert.equal((await stored.entries.read("/resource")).entry?.channels.body.content, "revision 1", "evidence remains accessible to another session");
        const next = await readHttp(http, read, secondCtx);
        assert.equal(next.status, 200, JSON.stringify(next));
        assert.equal(next.content, `revision ${reuse ? 1 : 2}`);
        assert.deepEqual(requests, reuse ? [undefined] : [undefined, conditional ? '"v1"' : undefined]);
        assert.equal((await stored.entries.read("/resource")).entry?.channels.body.content, next.content);
    });
}

// Minimal valid one-page PDF whose content stream contains "Hello, world!".
const readablePdf = () => new Uint8Array(Buffer.from(
    "JVBERi0xLjQKJaWx6woxIDAgb2JqCjw8IC9UeXBlIC9DYXRhbG9nIC9QYWdlcyAyIDAgUiA+PgplbmRvYmoKMiAwIG9iago8PCAvVHlwZSAvUGFnZXMgL0tpZHMgWzMgMCBSXSAvQ291bnQgMSA+PgplbmRvYmoKMyAwIG9iago8PCAvVHlwZSAvUGFnZSAvUGFyZW50IDIgMCBSIC9NZWRpYUJveCBbMCAwIDMwMCAxNDRdIC9SZXNvdXJjZXMgPDwgL0ZvbnQgPDwgL0YxIDUgMCBSID4+ID4+IC9Db250ZW50cyA0IDAgUiA+PgplbmRvYmoKNCAwIG9iago8PCAvTGVuZ3RoIDQ1ID4+CnN0cmVhbQpCVCAvRjEgMTggVGYgMzYgMTAwIFRkIChIZWxsbywgd29ybGQhKSBUaiBFVAplbmRzdHJlYW0KZW5kb2JqCjUgMCBvYmoKPDwgL1R5cGUgL0ZvbnQgL1N1YnR5cGUgL1R5cGUxIC9CYXNlRm9udCAvSGVsdmV0aWNhID4+CmVuZG9iagp4cmVmCjAgNgowMDAwMDAwMDAwIDY1NTM1IGYgCjAwMDAwMDAwMTQgMDAwMDAgbiAKMDAwMDAwMDA2MyAwMDAwMCBuIAowMDAwMDAwMTIwIDAwMDAwIG4gCjAwMDAwMDAyNDYgMDAwMDAgbiAKMDAwMDAwMDM0MCAwMDAwMCBuIAp0cmFpbGVyCjw8IC9TaXplIDYgL1Jvb3QgMSAwIFIgPj4Kc3RhcnR4cmVmCjQxMAolJUVPRgo=",
    "base64",
));

for (const mode of ["complete", "oversize", "interrupted"] as const) {
    test(`{§http-lifecycle} mutation response (${mode}) preserves headers and publishes only complete binary content`, async (t) => {
        const db = await openMigrated();
        t.after(() => db.close());
        const workspaceId = await insertWorkspace(db, `http-mutation-${crypto.randomUUID()}`);
        const sessionId = await insertSession(db, workspaceId);
        const ctx = makeSchemeCtx({ db, workspaceId, sessionId });
        const handlerCtx = await makeHandlerCtx(ctx, { ...Http.manifest, name: "https" }, "93.184.216.34");
        const pdf = readablePdf();
        const maximum = process.env.PLURNK_MIMETYPES_BINARY_INPUT_MAX_BYTES;
        process.env.PLURNK_MIMETYPES_BINARY_INPUT_MAX_BYTES = mode === "oversize" ? "3" : "104857600";
        t.after(() => { if (maximum === undefined) delete process.env.PLURNK_MIMETYPES_BINARY_INPUT_MAX_BYTES; else process.env.PLURNK_MIMETYPES_BINARY_INPUT_MAX_BYTES = maximum; });
        t.mock.method(globalThis, "fetch", async () => new Response(mode === "interrupted" ? new ReadableStream({
            start(controller) { controller.enqueue(pdf.subarray(0, 4)); },
            pull(controller) { controller.error(new Error("connection interrupted")); },
        }) : pdf, { headers: { "content-type": "application/pdf", "x-response-id": "mutation" } }));
        const send = PlurnkParser.parseStatements("await plurnk.send({\"target\":\"https://93.184.216.34/paper.pdf\",\"text\":\"create\"});").items[0];
        assert.ok(send?.kind === "statement");
        const http = new Http();
        const result = await settleOutbound(http, await http.send(send.statement as SendStatement, handlerCtx), handlerCtx,
            (send.statement as SendStatement).headers);
        assert.equal(result.status, mode === "complete" ? 102 : mode === "oversize" ? 413 : 500);
        const entry = (await handlerCtx.entries.read("/paper.pdf")).entry;
        assert.ok(entry);
        assert.match(entry.channels.header.content, /^x-response-id: mutation$/m);
        assert.match(entry.channels.header.content, /^x-plurnk-request-method: POST$/m);
        assert.equal(entry.channels.body.mimetype, "application/pdf");
        assert.deepEqual(Buffer.from(entry.channels.body.content, "base64"), mode === "complete" ? Buffer.from(pdf) : Buffer.alloc(0));
        assert.equal(entry.channels.body.state, mode === "complete" ? "closed" : "errored");
        if (mode === "complete") {
            assert.match(entry.channels.readable.content, /^PDF document, 1 page,/u);
            assert.equal(entry.channels.readable.state, "closed");
            assert.match(entry.channels.header.content, /^x-plurnk-projection-id: [a-f0-9]{64}$/m);
        } else {
            assert.equal(entry.channels.body.producerResult?.status, result.status);
            assert.equal(entry.channels.readable.content, "");
            assert.equal(entry.channels.readable.state, "errored");
            assert.equal(entry.channels.readable.producerResult?.status, result.status);
        }
    });
}

const emptyStatement = (): ReadStatement => ({
    headers: null,
    op: "read",
    aside: null,
    target: {
        kind: "url",
        raw: "https://93.184.216.34/empty",
        scheme: "https",
        username: null,
        password: null,
        hostname: "93.184.216.34",
        port: null,
        pathname: "/empty",
        query: null,
        fragment: null,
    },
    lineMarker: null,
    matcher: null, body: null,
    position: { line: 1, column: 0 },
});

const plainTextStatement = (): ReadStatement => ({
    headers: null,
    op: "read",
    aside: null,
    target: {
        kind: "url",
        raw: "https://93.184.216.34/plain.txt",
        scheme: "https",
        username: null,
        password: null,
        hostname: "93.184.216.34",
        port: null,
        pathname: "/plain.txt",
        query: null,
        fragment: null,
    },
    lineMarker: null,
    matcher: null, body: null,
    position: { line: 1, column: 0 },
});

for (const status of [200, 202, 404]) {
for (const size of [0, 3]) {
    test(`{§http-lifecycle} a ${status} binary response with ${size} bytes preserves its source outcome`, async (t) => {
        const db = await openMigrated();
        t.after(() => db.close());
        const bytes = Uint8Array.from([1, 2, 3].slice(0, size));
        t.mock.method(globalThis, "fetch", async () => new Response(bytes, {
            status, statusText: status === 200 ? "OK" : status === 202 ? "Accepted" : "Not Found", headers: { "content-type": "application/octet-stream" },
        }));
        const workspaceId = await insertWorkspace(db, `http-outcome-${crypto.randomUUID()}`);
        const sessionId = await insertSession(db, workspaceId);
        const ctx = makeSchemeCtx({ db, workspaceId, sessionId });
        const http = new Http();
        for (const fragment of ["", "#bytes"]) {
            const read = await readHttp(http, parsedRead(`https://93.184.216.34/result.bin${fragment}`), ctx);
            if (fragment === "") {
                assert.equal(read.status, status === 404 ? 404 : 200, JSON.stringify(read));
                assert.equal(read.content, `application/octet-stream, ${size} bytes`);
            } else {
                assert.equal(read.status, status === 404 ? 404 : size === 0 ? 204 : 200, JSON.stringify(read));
                assert.equal(read.content, size === 0 ? "" : "01\n02\n03");
            }
            if (status === 404) assert.equal(read.problem?.type, "https://problems.plurnk.xyz/scheme/http/http-response-status");
        }
    });
}
}

test("{§http-lifecycle} an invalid image remains byte-readable without invented native media", async () => {
    const db = await openMigrated();
    const originalFetch = globalThis.fetch;
    const http = new Http();
    try {
        globalThis.fetch = async () => new Response(
            new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff]),
            { status: 200, statusText: "OK", headers: { "content-type": "image/png" } },
        );
        const workspaceId = await insertWorkspace(db, `http-binary-${crypto.randomUUID()}`);
        const sessionId = await insertSession(db, workspaceId);
        const ctx = makeSchemeCtx({ db, workspaceId, sessionId });
        const acquired = await readHttp(http, statement(), ctx);
        assert.equal(acquired.status, 200);
        assert.equal(acquired.content, "image/png, 6 bytes");
        assert.equal(acquired.image, undefined);
        assert.equal(acquired.nativeContentHash, undefined);

        const acquiredBytes = await readHttp(http, parsedRead("https://93.184.216.34/logo.png#bytes"), ctx);
        assert.equal(acquiredBytes.status, 200);
        assert.equal(acquiredBytes.content, "89\n50\n4e\n47\n00\nff");
        assert.equal(acquiredBytes.projection, "hex");

        const handlerCtx = await makeHandlerCtx(ctx, { ...Http.manifest, name: "https" }, "93.184.216.34");
        const entry = await handlerCtx.entries.read("/logo.png");
        assert.equal(entry.status, 200);
        assert.deepEqual(Buffer.from(entry.entry!.channels.body.content, "base64"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff]));

        const reread = await readHttp(http, statement({ marks: [1] }), ctx);
        assert.equal(reread.status, 200);
        assert.equal(reread.content, "89");
    } finally {
        globalThis.fetch = originalFetch;
        await db.close();
    }
});

// {§mimetype-binary-input} (#542) — a fetched PDF's readable body is its header facts, never extracted
// text; the bytes ride the packet as a native document part on a route that accepts one.
test("{§http-lifecycle} a direct PDF retains its complete bytes beside facts and projection evidence", async () => {
    const db = await openMigrated();
    const originalFetch = globalThis.fetch;
    const http = new Http();
    try {
        globalThis.fetch = async () => new Response(readablePdf(), {
            status: 200,
            statusText: "OK",
            headers: { "content-type": "application/pdf" },
        });
        const workspaceId = await insertWorkspace(db, `http-readable-binary-${crypto.randomUUID()}`);
        const sessionId = await insertSession(db, workspaceId);
        const ctx = makeSchemeCtx({ db, workspaceId, sessionId });
        const manifest = { ...Http.manifest, name: "https" };
        const handlerCtx = await makeHandlerCtx(ctx, manifest, "93.184.216.34");

        assert.equal((await readHttp(http, statement(null, "/paper.pdf"), ctx)).status, 200);
        const entry = await handlerCtx.entries.read("/paper.pdf");
        assert.equal(entry.entry?.channels.body.mimetype, "application/pdf");
        assert.deepEqual(Buffer.from(entry.entry?.channels.body.content ?? "", "base64"), Buffer.from(readablePdf()));
        assert.match(entry.entry?.channels.readable.content ?? "", /^PDF document, 1 page, \d+ bytes$/u, "the readable projection is the header facts, nothing extracted");
        assert.equal(entry.entry?.channels.body.state, "static");
        assert.match(entry.entry?.channels.header.content ?? "", /^content-type: application\/pdf$/m);
        assert.match(
            entry.entry?.channels.header.content ?? "",
            /^x-plurnk-projection-id: [a-f0-9]{64}$/m,
        );

        const reread = await readHttp(http, statement({ marks: [1] }, "/paper.pdf"), ctx);
        assert.equal(reread.status, 200);
        assert.equal(reread.content, "25");
        assert.equal(reread.mimetype, "application/pdf");
        const facts = await readHttp(http, parsedRead("https://93.184.216.34/paper.pdf#readable"), ctx);
        assert.equal(facts.status, 200);
        assert.match(facts.content ?? "", /^PDF document, 1 page, \d+ bytes$/u);
        assert.deepEqual(facts.document, { mimetype: "application/pdf", pages: 1, bytes: readablePdf().byteLength });
        assert.ok(facts.nativeContentHash);
    } finally {
        globalThis.fetch = originalFetch;
        await db.close();
    }
});

test("{§http-lifecycle} direct textual and HTML responses durably honor Content-Type charset and preserve header evidence", async () => {
    const db = await openMigrated();
    const originalFetch = globalThis.fetch;
    const http = new Http();
    try {
        const workspaceId = await insertWorkspace(db, `http-text-${crypto.randomUUID()}`);
        const sessionId = await insertSession(db, workspaceId);
        const ctx = makeSchemeCtx({ db, workspaceId, sessionId });
        const manifest = { ...Http.manifest, name: "https" };
        const handlerCtx = await makeHandlerCtx(ctx, manifest, "93.184.216.34");

        globalThis.fetch = async () => new Response(
            Uint8Array.from([0x63, 0x61, 0x66, 0xe9]),
            {
                status: 200,
                statusText: "OK",
                headers: { "content-type": "text/plain; charset=windows-1252" },
            },
        );
        assert.equal((await readHttp(http, plainTextStatement(), ctx)).status, 200);

        const textEntry = await handlerCtx.entries.read("/plain.txt");
        assert.equal(textEntry.entry?.channels.body.content, "café");
        assert.equal(textEntry.entry?.channels.body.mimetype, "text/plain");
        assert.equal(textEntry.entry?.channels.body.state, "static");
        assert.match(
            textEntry.entry?.channels.header.content ?? "",
            /^content-type: text\/plain; charset=windows-1252$/m,
        );

        const shiftJisHtml = Uint8Array.from([
            ...new TextEncoder().encode("<html><body><article><h1>"),
            0x93, 0x8c, 0x8b, 0x9e,
            ...new TextEncoder().encode("</h1><p>"),
            0x93, 0x8c, 0x8b, 0x9e,
            ...new TextEncoder().encode(" guide</p></article></body></html>"),
        ]);
        globalThis.fetch = async () => new Response(shiftJisHtml, {
            status: 200,
            statusText: "OK",
            headers: { "content-type": "text/html; charset=shift_jis" },
        });
        assert.equal((await readHttp(http, statement(null, "/tokyo.html"), ctx)).status, 200);

        const htmlEntry = await handlerCtx.entries.read("/tokyo.html");
        assert.match(htmlEntry.entry?.channels.body.content ?? "", /東京 guide/);
        assert.match(htmlEntry.entry?.channels.readable?.content ?? "", /東京/);
        assert.match(
            htmlEntry.entry?.channels.header.content ?? "",
            /^content-type: text\/html; charset=shift_jis$/m,
        );
    } finally {
        globalThis.fetch = originalFetch;
        await db.close();
    }
});

test("{§http-lifecycle}: an absent HTML projection is the readable channel's 422; the source reads whole", async () => {
    const db = await openMigrated();
    const originalFetch = globalThis.fetch;
    const http = new Http();
    try {
        const source = "<html><body><div></div></body></html>";
        globalThis.fetch = async () => new Response(source, {
            status: 200,
            statusText: "OK",
            headers: { "content-type": "text/html" },
        });
        const workspaceId = await insertWorkspace(db, `http-channel-outcomes-${crypto.randomUUID()}`);
        const sessionId = await insertSession(db, workspaceId);
        const ctx = makeSchemeCtx({ db, workspaceId, sessionId });
        const handlerCtx = await makeHandlerCtx(ctx, { ...Http.manifest, name: "https" }, "93.184.216.34");
        const pathname = "/empty-html.html";

        // {§channel-selection} — the page's source is its body and reads whole; an absent
        // readable projection is the readable channel's own 422.
        const acquired = await readHttp(http, statement(null, pathname), ctx);
        assert.equal(acquired.status, 200, JSON.stringify(acquired).slice(0, 300));
        assert.equal(acquired.content, source, "the source is the default channel");
        assert.deepEqual(Object.keys(acquired.channels as Record<string, number>), ["#header", "#readable"], "the READ names the page's other channels");

        const stored = await handlerCtx.entries.read(pathname);
        assert.equal(stored.entry?.channels.body.state, "static");
        assert.equal(stored.entry?.channels.body.content, source);
        assert.equal(stored.entry?.channels.header.state, "static");
        assert.equal(stored.entry?.channels.readable.state, "errored");

        const scoped = statement(null, pathname);
        if (scoped.target?.kind !== "url") throw new Error("HTTP test helper produced a non-URL target");
        const readableRead: ReadStatement = {
            ...scoped,
            target: {
                ...scoped.target,
                raw: `${scoped.target.raw}#readable`,
                fragment: "readable",
            },
        };
        const projection = await readHttp(http, readableRead, ctx);
        assert.equal(projection.status, 422);
        assert.equal(
            projection.problem?.type,
            "https://problems.plurnk.xyz/scheme/http/no-readable-projection",
        );
    } finally {
        globalThis.fetch = originalFetch;
        await db.close();
    }
});

test("{§channel-selection} an empty finite GET materializes atomically and remains reusable through 304 and TTL", async () => {
    const db = await openMigrated();
    const originalFetch = globalThis.fetch;
    const originalTtl = process.env.PLURNK_SCHEMES_HTTP_TTL_MS;
    const http = new Http();
    try {
        const firstStarted = Promise.withResolvers<void>();
        const firstResponse = Promise.withResolvers<Response>();
        let requests = 0;
        globalThis.fetch = async (_url, init) => {
            if (requestUrl(_url).endsWith("/llms.txt")) return new Response(null, { status: 404 });
            requests += 1;
            if (requests === 1) {
                firstStarted.resolve();
                return await firstResponse.promise;
            }
            if (requests === 2) {
                assert.equal(new Headers(init?.headers).get("if-none-match"), '"empty-v1"');
                return new Response(null, {
                    status: 304,
                    statusText: "Not Modified",
                    headers: { etag: '"empty-v1"' },
                });
            }
            throw new Error("a fresh completed representation must not perform another request");
        };

        const workspaceId = await insertWorkspace(db, `http-empty-${crypto.randomUUID()}`);
        const sessionId = await insertSession(db, workspaceId);
        const ctx = makeSchemeCtx({ db, workspaceId, sessionId });
        const handlerCtx = await makeHandlerCtx(ctx, { ...Http.manifest, name: "https" }, "93.184.216.34");
        const pathname = "/empty";

        const acquiring = readHttp(http, emptyStatement(), ctx);
        await firstStarted.promise;
        const inFlight = await handlerCtx.entries.read(pathname);
        firstResponse.resolve(new Response(null, {
            status: 204,
            statusText: "No Content",
            headers: { "content-type": "text/plain", etag: '"empty-v1"' },
        }));
        const acquired = await acquiring;
        assert.equal(inFlight.status, 404, "finite preparation does not publish a partial representation");
        assert.equal(acquired.status, 204);
        assert.equal(acquired.content, "");

        const completed = await handlerCtx.entries.read(pathname);
        assert.equal(completed.entry?.channels.body.content, "");
        // {§channel-selection} — a plain-text response has no projection: body and header only.
        assert.deepEqual(Object.keys(completed.entry?.channels ?? {}).toSorted(), ["body", "header"]);
        assert.equal(completed.entry?.channels.body.state, "static");
        assert.equal(completed.entry?.channels.header.state, "static");

        process.env.PLURNK_SCHEMES_HTTP_TTL_MS = "0";
        assert.equal((await readHttp(http, emptyStatement(), ctx)).status, 204);
        assert.equal(requests, 2, "stale empty representation revalidated through 304");
        assert.equal((await handlerCtx.entries.read(pathname)).entry?.channels.body.state, "static");

        process.env.PLURNK_SCHEMES_HTTP_TTL_MS = "60000";
        assert.equal((await readHttp(http, emptyStatement(), ctx)).status, 204);
        assert.equal(requests, 2, "fresh empty representation used the TTL fast path");
    } finally {
        globalThis.fetch = originalFetch;
        if (originalTtl === undefined) delete process.env.PLURNK_SCHEMES_HTTP_TTL_MS;
        else process.env.PLURNK_SCHEMES_HTTP_TTL_MS = originalTtl;
        await db.close();
    }
});

// {§revalidation}: exercise the model syntax through parser, scheme, and durable entry state.
test("{§http-lifecycle} parser-produced request metadata cannot share a fresh HTTP representation", async () => {
    const db = await openMigrated();
    const originalFetch = globalThis.fetch;
    const originalTtl = process.env.PLURNK_SCHEMES_HTTP_TTL_MS;
    const http = new Http();
    try {
        process.env.PLURNK_SCHEMES_HTTP_TTL_MS = "60000";
        const requests: Array<{ authorization: string | null; conditional: boolean }> = [];
        const bodies = ["public v1", "private", "public v2"];
        globalThis.fetch = async (_url, init) => {
            if (requestUrl(_url).endsWith("/llms.txt")) return new Response(null, { status: 404 });
            const headers = new Headers(init?.headers);
            requests.push({
                authorization: headers.get("authorization"),
                conditional: headers.has("if-none-match") || headers.has("if-modified-since"),
            });
            return new Response(bodies[requests.length - 1], {
                status: 200,
                headers: { "content-type": "text/plain", etag: `"account-${requests.length}"` },
            });
        };

        const workspaceId = await insertWorkspace(db, `http-variants-${crypto.randomUUID()}`);
        const sessionId = await insertSession(db, workspaceId);
        const ctx = makeSchemeCtx({ db, workspaceId, sessionId });
        const handlerCtx = await makeHandlerCtx(ctx, { ...Http.manifest, name: "https" }, "93.184.216.34");
        const publicRead = parsedRead("https://93.184.216.34/account");
        const privateRead = parsedRead(
            "https://93.184.216.34/account",
            { Authorization: "Bearer private" },
        );

        assert.equal((await readHttp(http, publicRead, ctx)).status, 200);
        assert.match(
            (await handlerCtx.entries.read("/account")).entry?.channels.header.content ?? "",
            /^x-plurnk-cache-variant: default$/m,
        );

        assert.equal((await readHttp(http, privateRead, ctx)).status, 200);
        const privateEntry = await handlerCtx.entries.read("/account");
        assert.equal(privateEntry.entry?.channels.body.content, "private");
        assert.match(
            privateEntry.entry?.channels.header.content ?? "",
            /^x-plurnk-cache-variant: bypass$/m,
        );

        assert.equal((await readHttp(http, publicRead, ctx)).status, 200);
        const finalEntry = await handlerCtx.entries.read("/account");
        assert.equal(finalEntry.entry?.channels.body.content, "public v2");
        assert.match(
            finalEntry.entry?.channels.header.content ?? "",
            /^x-plurnk-cache-variant: default$/m,
        );
        assert.deepEqual(requests, [
            { authorization: null, conditional: false },
            { authorization: "Bearer private", conditional: false },
            { authorization: null, conditional: false },
        ]);
    } finally {
        globalThis.fetch = originalFetch;
        if (originalTtl === undefined) delete process.env.PLURNK_SCHEMES_HTTP_TTL_MS;
        else process.env.PLURNK_SCHEMES_HTTP_TTL_MS = originalTtl;
        await db.close();
    }
});

test("{§http-lifecycle} a durable no-store response is operation evidence, not a reusable HTTP cache entry", async () => {
    const db = await openMigrated();
    const originalFetch = globalThis.fetch;
    const originalTtl = process.env.PLURNK_SCHEMES_HTTP_TTL_MS;
    const http = new Http();
    try {
        process.env.PLURNK_SCHEMES_HTTP_TTL_MS = "60000";
        const requests: Array<{ conditional: boolean }> = [];
        globalThis.fetch = async (_url, init) => {
            if (requestUrl(_url).endsWith("/llms.txt")) return new Response(null, { status: 404 });
            const headers = new Headers(init?.headers);
            requests.push({
                conditional: headers.has("if-none-match") || headers.has("if-modified-since"),
            });
            return new Response(`acquisition ${requests.length}`, {
                status: 200,
                headers: {
                    "cache-control": "no-store",
                    "content-type": "text/plain",
                    etag: `"evidence-${requests.length}"`,
                },
            });
        };

        const workspaceId = await insertWorkspace(db, `http-no-store-${crypto.randomUUID()}`);
        const sessionId = await insertSession(db, workspaceId);
        const ctx = makeSchemeCtx({ db, workspaceId, sessionId });
        const handlerCtx = await makeHandlerCtx(ctx, { ...Http.manifest, name: "https" }, "93.184.216.34");
        const read = parsedRead("https://93.184.216.34/evidence");
        const pathname = "/evidence";

        assert.equal((await readHttp(http, read, ctx)).status, 200);
        const first = await handlerCtx.entries.read(pathname);
        assert.equal(first.entry?.channels.body.content, "acquisition 1");
        assert.match(first.entry?.channels.header.content ?? "", /^cache-control: no-store$/m);

        assert.equal((await readHttp(http, read, ctx)).status, 200);
        assert.equal((await handlerCtx.entries.read(pathname)).entry?.channels.body.content, "acquisition 2");
        assert.deepEqual(requests, [{ conditional: false }, { conditional: false }]);
    } finally {
        globalThis.fetch = originalFetch;
        if (originalTtl === undefined) delete process.env.PLURNK_SCHEMES_HTTP_TTL_MS;
        else process.env.PLURNK_SCHEMES_HTTP_TTL_MS = originalTtl;
        await db.close();
    }
});

test("{§revalidation} a strong response tag after a stored weak tag reacquires instead of promoting the stored bytes", async () => {
    const db = await openMigrated();
    const originalFetch = globalThis.fetch;
    const originalTtl = process.env.PLURNK_SCHEMES_HTTP_TTL_MS;
    const http = new Http();
    try {
        let requests = 0;
        globalThis.fetch = async (_url, init) => {
            if (requestUrl(_url).endsWith("/llms.txt")) return new Response(null, { status: 404 });
            requests += 1;
            if (requests === 1) {
                return new Response("plain body v1", {
                    status: 200,
                    headers: { "content-type": "text/plain", etag: 'W/"opaque-1"', "last-modified": "Wed, 05 Aug 2026 16:23:37 GMT" },
                });
            }
            if (requests === 2) {
                assert.equal(new Headers(init?.headers).get("if-none-match"), 'W/"opaque-1"', "the stored weak etag becomes the conditional");
                return new Response(null, {
                    status: 304,
                    statusText: "Not Modified",
                    headers: { etag: '"opaque-1"', "last-modified": "Wed, 05 Aug 2026 16:23:37 GMT" },
                });
            }
            assert.equal(new Headers(init?.headers).get("if-none-match"), null);
            assert.equal(new Headers(init?.headers).get("if-modified-since"), null);
            return new Response("reacquired body", {
                headers: { "content-type": "text/plain", etag: '"opaque-1"' },
            });
        };

        const workspaceId = await insertWorkspace(db, `http-weak-strong-${crypto.randomUUID()}`);
        const sessionId = await insertSession(db, workspaceId);
        const ctx = makeSchemeCtx({ db, workspaceId, sessionId });

        const acquired = await readHttp(http, plainTextStatement(), ctx);
        assert.equal(acquired.status, 200, "the weak-etag representation materializes");
        assert.equal(acquired.content, "plain body v1");

        process.env.PLURNK_SCHEMES_HTTP_TTL_MS = "0";
        const refreshed = await readHttp(http, plainTextStatement(), ctx);
        assert.equal(refreshed.status, 200, "an unvalidated body remains recoverable through ordinary acquisition");
        assert.equal(refreshed.content, "reacquired body");
        assert.equal(requests, 3, "one conditional revalidation followed by one unconditional acquisition");
    } finally {
        globalThis.fetch = originalFetch;
        if (originalTtl === undefined) delete process.env.PLURNK_SCHEMES_HTTP_TTL_MS;
        else process.env.PLURNK_SCHEMES_HTTP_TTL_MS = originalTtl;
        await db.close();
    }
});

test("{§revalidation} wire validators select reuse or reacquisition of durable text and binary bodies", async (t) => {
    const originalTtl = process.env.PLURNK_SCHEMES_HTTP_TTL_MS;
    process.env.PLURNK_SCHEMES_HTTP_TTL_MS = "0";
    t.after(() => {
        if (originalTtl === undefined) delete process.env.PLURNK_SCHEMES_HTTP_TTL_MS;
        else process.env.PLURNK_SCHEMES_HTTP_TTL_MS = originalTtl;
    });
    const cases: Array<{ name: string; stored: Record<string, string>; response: Record<string, string>; reuse: boolean }> = [
        { name: "strong to strong", stored: { etag: '"v1"' }, response: { etag: '"v1"' }, reuse: true },
        { name: "weak to weak", stored: { etag: 'W/"v1"' }, response: { etag: 'W/"v1"' }, reuse: true },
        { name: "strong to weak", stored: { etag: '"v1"' }, response: { etag: 'W/"v1"' }, reuse: true },
        { name: "weak to strong", stored: { etag: 'W/"v1"' }, response: { etag: '"v1"' }, reuse: false },
        { name: "different tag", stored: { etag: '"v1"' }, response: { etag: '"v2"' }, reuse: false },
        { name: "missing tag", stored: { etag: '"v1"' }, response: {}, reuse: false },
        { name: "malformed tag", stored: { etag: '"v1"' }, response: { etag: "v1" }, reuse: false },
        { name: "same modification date", stored: { "last-modified": "Tue, 15 Nov 1994 12:45:26 GMT" }, response: { "last-modified": "Tue, 15 Nov 1994 12:45:26 GMT" }, reuse: true },
        { name: "different modification date", stored: { "last-modified": "Tue, 15 Nov 1994 12:45:26 GMT" }, response: { "last-modified": "Wed, 16 Nov 1994 12:45:26 GMT" }, reuse: false },
    ];
    for (const binary of [false, true]) {
        for (const specimen of cases) {
            await t.test(`{§http-manifest} ${binary ? "binary" : "text"}: ${specimen.name}`, async (t) => {
                const db = await openMigrated();
                t.after(() => db.close());
                const requests: Array<{ etag: string | undefined; modified: string | undefined }> = [];
                const first = binary ? Buffer.from([0x00, 0xff, 0x11]) : Buffer.from("original bytes");
                const replacement = binary ? Buffer.from([0x00, 0xfe, 0x22]) : Buffer.from("replacement bytes");
                const server = createServer((request, response) => {
                    if (request.url !== "/representation") {
                        response.writeHead(404).end();
                        return;
                    }
                    requests.push({ etag: request.headers["if-none-match"], modified: request.headers["if-modified-since"] });
                    if (requests.length === 2) {
                        response.writeHead(304, { ...specimen.response, "x-validation": "accepted" }).end();
                        return;
                    }
                    response.writeHead(200, {
                        "content-type": binary ? "application/octet-stream" : "text/plain",
                        ...(requests.length === 1 ? specimen.stored : { etag: '"replacement"' }),
                    }).end(requests.length === 1 ? first : replacement);
                });
                server.listen(0, "127.0.0.1");
                await once(server, "listening");
                t.after(() => {
                    server.closeAllConnections();
                    return new Promise<void>((settle, reject) => server.close((error) => error ? reject(error) : settle()));
                });
                const address = server.address();
                assert.ok(address !== null && typeof address !== "string");
                const authority = `127.0.0.1:${address.port}`;
                const workspaceId = await insertWorkspace(db, `http-validators-${crypto.randomUUID()}`);
                const sessionId = await insertSession(db, workspaceId);
                const ctx = makeSchemeCtx({ db, workspaceId, sessionId });
                const stored = await makeHandlerCtx(ctx, { ...Http.manifest, name: "http" }, authority);
                const http = new Http();
                const read = parsedRead(`http://${authority}/representation`);
                for (const expected of [first, specimen.reuse ? first : replacement]) {
                    const result = await readHttp(http, read, ctx);
                    assert.equal(result.status, 200, JSON.stringify(result));
                    assert.ok(result.content !== null && result.content.length > 0, "the ordinary READ returns the text or hex projection");
                    const entry = (await stored.entries.read("/representation")).entry;
                    assert.ok(entry);
                    assert.deepEqual(Buffer.from(entry.channels.body.content, binary ? "base64" : "utf8"), expected);
                    assert.equal(entry.channels.body.state, "static");
                }
                assert.deepEqual(requests, [
                    { etag: undefined, modified: undefined },
                    { etag: specimen.stored.etag, modified: specimen.stored["last-modified"] },
                    ...(specimen.reuse ? [] : [{ etag: undefined, modified: undefined }]),
                ]);
                const header = (await stored.entries.read("/representation")).entry!.channels.header.content;
                assert.equal(/^x-validation: accepted$/m.test(header), specimen.reuse,
                    "only a corresponding 304 may update the stored representation's metadata");
                if (!specimen.reuse) assert.match(header, /^etag: "replacement"$/m);
            });
        }
    }
});

test("{§revalidation} #288: a 304 that cannot identify the stored representation falls back to one unconditional GET", async () => {
    const db = await openMigrated();
    const originalFetch = globalThis.fetch;
    const originalTtl = process.env.PLURNK_SCHEMES_HTTP_TTL_MS;
    const http = new Http();
    try {
        let requests = 0;
        globalThis.fetch = async (_url, init) => {
            if (requestUrl(_url).endsWith("/llms.txt")) return new Response(null, { status: 404 });
            requests += 1;
            if (requests === 1) {
                return new Response("plain body v1", {
                    status: 200,
                    headers: { "content-type": "text/plain", etag: 'W/"opaque-1"', "last-modified": "Wed, 05 Aug 2026 16:23:37 GMT" },
                });
            }
            if (requests === 2) {
                assert.equal(new Headers(init?.headers).get("if-none-match"), 'W/"opaque-1"', "the first revalidation goes out conditional");
                return new Response(null, {
                    status: 304,
                    statusText: "Not Modified",
                    headers: { etag: 'W/"opaque-2"' },
                });
            }
            assert.equal(new Headers(init?.headers).get("if-none-match"), null, "the genuine-mismatch fallback re-issues unconditionally");
            return new Response("plain body v2", {
                status: 200,
                headers: { "content-type": "text/plain", etag: 'W/"opaque-2"' },
            });
        };

        const workspaceId = await insertWorkspace(db, `http-mismatch-${crypto.randomUUID()}`);
        const sessionId = await insertSession(db, workspaceId);
        const ctx = makeSchemeCtx({ db, workspaceId, sessionId });

        const acquired = await readHttp(http, plainTextStatement(), ctx);
        assert.equal(acquired.status, 200);
        assert.equal(acquired.content, "plain body v1");

        process.env.PLURNK_SCHEMES_HTTP_TTL_MS = "0";
        const refreshed = await readHttp(http, plainTextStatement(), ctx);
        assert.equal(refreshed.status, 200, "a genuine etag mismatch reacquires unconditionally instead of surfacing an unrecoverable 502");
        assert.equal(refreshed.content, "plain body v2");
        assert.equal(requests, 3, "conditional revalidation, mismatch, one unconditional fallback");
    } finally {
        globalThis.fetch = originalFetch;
        if (originalTtl === undefined) delete process.env.PLURNK_SCHEMES_HTTP_TTL_MS;
        else process.env.PLURNK_SCHEMES_HTTP_TTL_MS = originalTtl;
        await db.close();
    }
});

test("{§scheme-surface} {§scheme-address} {§http-lifecycle} {§revalidation} {§ws-lifecycle}: Core Engine integrates live GET/POST JSONL SSE tailing & JSONPath FIND, HTTP PATCH, and authenticated WebSocket handshakes (#1809)", async () => {
    const mimetypes = new Mimetypes();
    await mimetypes.ready();
    const db = await openMigrated();

    const workspaceId = await insertWorkspace(db, `web-universal-${crypto.randomUUID()}`);
    const sessionId = await insertSession(db, workspaceId);
    const loopId = await insertLoop(db, sessionId, 1, "universal-web");
    const turnId = await insertTurn(db, loopId, 1, 102);

    const schemes = new SchemeRegistry();
    const http = new Http();
    const ws = new Ws();
    schemes.register("https", http);
    schemes.register("wss", ws);
    const engine = new Engine({ db, schemes, mimetypes });

    const state: {
        getSseRes: ServerResponse | null;
        postSseRes: ServerResponse | null;
        patchObserved: { method: string; body: string; headers: IncomingHttpHeaders } | null;
        wsObservedHeaders: IncomingHttpHeaders | null;
        wsSocket: Duplex | null;
    } = {
        getSseRes: null,
        postSseRes: null,
        patchObserved: null,
        wsObservedHeaders: null,
        wsSocket: null,
    };

    const sendWsTextFrame = (sock: Duplex, text: string): void => {
        const payload = Buffer.from(text, "utf8");
        assert.ok(payload.length < 126);
        sock.write(Buffer.concat([Buffer.from([0x81, payload.length]), payload]));
    };

    const server = createServer(async (req, res) => {
        if (req.url === "/llms.txt") {
            res.writeHead(404).end();
            return;
        }
        if (req.url === "/events" && req.method === "GET") {
            state.getSseRes = res;
            res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" });
            res.write(": connected\n\n");
            res.write("event: status\nid: s1\ndata: booting\n\n");
            res.write('event: tick\nid: s2\ndata: line-a\ndata: line-b\n\n');
            return;
        }
        if (req.url === "/rpc" && req.method === "POST") {
            state.postSseRes = res;
            res.writeHead(200, { "content-type": "text/event-stream" });
            res.write('event: delta\nid: d1\ndata: {"token":"hello"}\n\n');
            res.write('event: done\nid: d2\ndata: [DONE]\n\n');
            return;
        }
        if (req.url === "/items/42" && req.method === "PATCH") {
            let body = "";
            for await (const chunk of req) body += String(chunk);
            state.patchObserved = { method: req.method, body, headers: req.headers };
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ patched: true, received: JSON.parse(body) }));
            return;
        }
        if (req.url === "/items/42" && req.method === "GET") {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ fetchedViaGet: true, current: JSON.parse(state.patchObserved?.body ?? "{}") }));
            return;
        }
        res.writeHead(404).end();
    });

    server.on("upgrade", (req, socket) => {
        state.wsObservedHeaders = req.headers;
        state.wsSocket = socket;
        const key = req.headers["sec-websocket-key"] ?? "";
        const accept = createHash("sha1")
            .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
            .digest("base64");
        const proto = (req.headers["sec-websocket-protocol"] ?? "").split(",")[0]?.trim() ?? "";
        socket.write(
            `HTTP/1.1 101 Switching Protocols\r\n`
            + `Upgrade: websocket\r\n`
            + `Connection: Upgrade\r\n`
            + `Sec-WebSocket-Accept: ${accept}\r\n`
            + (proto !== "" ? `Sec-WebSocket-Protocol: ${proto}\r\n` : "")
            + `\r\n`,
        );
        socket.on("data", (buf: Buffer) => {
            if (buf.length > 0 && (buf[0] & 0x0f) === 0x08) {
                socket.end(Buffer.from([0x88, 0x02, 0x03, 0xe8]));
            }
        });
        sendWsTextFrame(socket, "welcome-authenticated\n");
    });

    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const addr = server.address();
    assert.ok(addr !== null && typeof addr !== "string");
    const baseHttp = `http://127.0.0.1:${addr.port}`;
    const baseWs = `ws://127.0.0.1:${addr.port}`;

    const priorHostEffect = process.env.PLURNK_SERVICE_EFFECT_HOST;
    process.env.PLURNK_SERVICE_EFFECT_HOST = "accept";

    let sequence = 0;
    const ids = { workspaceId, sessionId, loopId, turnId };
    const run = async (source: string): Promise<{ content: string | null; status: number }> => {
        const parsed = PlurnkParser.parseStatements(source, { executors: fixtureExecutors(source) });
        assert.equal(parsed.items.length, 1);
        const item = parsed.items[0];
        assert.ok(item?.kind === "statement");
        const dispatched = await engine.dispatch({ statement: item.statement, ...ids, sequence: ++sequence, origin: "model" });
        if (dispatched.status < 400 && dispatched.status !== 304 && dispatched.status !== 204) {
            return readContent(db, ids, sequence);
        }
        return {
            status: dispatched.status,
            content: typeof dispatched.content === "string" ? dispatched.content : null,
        };
    };

    try {
        // 1. Live GET SSE: returns 102, supports mid-stream tail READ (-1,-1) and JSONPath FIND while open!
        const getUrl = `${baseHttp}/events`;
        const openedGet = await run(`await plurnk.read(${JSON.stringify({ path: getUrl })});`);
        assert.equal(openedGet.status, 102);

        // Wait briefly for the first two SSE frames to flush into SQLite segments while socket remains open.
        for (let i = 0; i < 40; i += 1) {
            const probe = await run(`await plurnk.read(${JSON.stringify({ path: getUrl, range: "-1,-1" })});`);
            if (probe.status === 200 && (probe.content ?? "").includes('"id":"s2"')) break;
            await new Promise((r) => setTimeout(r, 15));
        }
        const tailedGet = await run(`await plurnk.read(${JSON.stringify({ path: getUrl, range: "-1,-1" })});`);
        assert.equal(tailedGet.status, 200);
        assert.equal(tailedGet.content?.trim(), '{"event":"tick","id":"s2","data":"line-a\\nline-b"}');

        const jsonpathGet = await run(`await plurnk.find(${JSON.stringify({ path: getUrl, pattern: '$[?(@.event == "tick")].id' })});`);
        assert.equal(jsonpathGet.status, 200);
        const matches = JSON.parse(jsonpathGet.content ?? "[]") as Array<{ region: string }>;
        assert.equal(matches.length, 1);
        const matchedId = await run(`await plurnk.read(${JSON.stringify({ path: getUrl, range: matches[0].region.slice(1, -1) })});`);
        assert.equal(matchedId.content, '"s2"');

        // Kill the open GET SSE stream cleanly.
        const killedGet = await run(`await plurnk.kill(${JSON.stringify({ path: getUrl })});`);
        assert.equal(killedGet.status, 200);

        // 2. Live POST SSE via `send`: streams JSONL events and allows mid-stream JSONPath FIND while open!
        const postUrl = `${baseHttp}/rpc`;
        const openedPost = await run(`await plurnk.send(${JSON.stringify({
            target: postUrl,
            text: '{"prompt":"hi"}',
            headers: { "Content-Type": "application/json" },
        })});`);
        assert.equal(openedPost.status, 102);
        for (let i = 0; i < 40; i += 1) {
            const probe = await run(`await plurnk.read(${JSON.stringify({ path: postUrl })});`);
            if (probe.status === 200 && (probe.content ?? "").includes('"id":"d2"')) break;
            await new Promise((r) => setTimeout(r, 15));
        }
        const postEvents = await run(`await plurnk.read(${JSON.stringify({ path: postUrl, range: "1,-1" })});`);
        assert.equal(postEvents.status, 200);
        assert.deepEqual(
            (postEvents.content ?? "").trim().split("\n"),
            [
                '{"event":"delta","id":"d1","data":"{\\"token\\":\\"hello\\"}"}',
                '{"event":"done","id":"d2","data":"[DONE]"}',
            ],
        );
        const postFind = await run(`await plurnk.find(${JSON.stringify({ path: postUrl, pattern: '$[?(@.event == "delta")].data' })});`);
        assert.equal(postFind.status, 200);
        const postMatches = JSON.parse(postFind.content ?? "[]") as Array<{ region: string }>;
        assert.equal(postMatches.length, 1);
        await run(`await plurnk.kill(${JSON.stringify({ path: postUrl })});`);

        // 3. HTTP PATCH via `edit` + `headers: { ":method": "PATCH" }` (with `:method` stripped before wire transmission).
        const patchUrl = `${baseHttp}/items/42`;
        const patched = await run(`await plurnk.edit(${JSON.stringify({
            path: patchUrl,
            text: '{"title":"after-patch"}',
            headers: { ":method": "PATCH", "Content-Type": "application/json", "X-Trace": "t1" },
        })});`);
        assert.equal(patched.status, 102);
        assert.equal(state.patchObserved?.method, "PATCH");
        assert.equal(state.patchObserved?.body, '{"title":"after-patch"}');
        assert.equal(state.patchObserved?.headers["x-trace"], "t1");
        assert.equal(state.patchObserved?.headers[":method"], undefined);
        const patchHandlerCtx = await makeHandlerCtx(
            makeSchemeCtx({ db, workspaceId, sessionId, loopId, turnId, mimetypes }),
            { ...Http.manifest, name: "http" },
            `127.0.0.1:${addr.port}`,
        );
        const storedPatch = (await patchHandlerCtx.entries.read("/items/42")).entry;
        assert.ok(storedPatch);
        assert.deepEqual(JSON.parse(storedPatch.channels.body.content), {
            patched: true,
            received: { title: "after-patch" },
        });
        assert.match(storedPatch.channels.header.content, /^x-plurnk-request-method: PATCH$/m);

        const getAfterPatch = await run(`await plurnk.read(${JSON.stringify({ path: patchUrl })});`);
        assert.equal(getAfterPatch.status, 200);
        assert.deepEqual(JSON.parse(getAfterPatch.content ?? "{}"), {
            fetchedViaGet: true,
            current: { title: "after-patch" },
        });

        // 4. Authenticated WebSocket opening handshake (`ws://` `read` with `headers`).
        const wsUrl = `${baseWs}/socket`;
        const openedWs = await run(`await plurnk.read(${JSON.stringify({
            path: wsUrl,
            headers: { Authorization: "Bearer live-ws-token", "Sec-WebSocket-Protocol": "plurnk.v1" },
        })});`);
        assert.equal(openedWs.status, 102);
        assert.equal(state.wsObservedHeaders?.authorization, "Bearer live-ws-token");
        assert.equal(state.wsObservedHeaders?.["sec-websocket-protocol"], "plurnk.v1");
        assert.match(state.wsObservedHeaders?.["user-agent"] ?? "", /^Plurnk\//u);

        for (let i = 0; i < 40; i += 1) {
            const probe = await run(`await plurnk.read(${JSON.stringify({ path: wsUrl })});`);
            if (probe.status === 200 && (probe.content ?? "").includes("welcome-authenticated")) break;
            await new Promise((r) => setTimeout(r, 15));
        }
        const wsMessages = await run(`await plurnk.read(${JSON.stringify({ path: wsUrl })});`);
        assert.equal(wsMessages.status, 200);
        assert.match(wsMessages.content ?? "", /welcome-authenticated/u);
        assert.equal((await run(`await plurnk.kill(${JSON.stringify({ path: wsUrl })});`)).status, 200);
    } finally {
        if (priorHostEffect === undefined) delete process.env.PLURNK_SERVICE_EFFECT_HOST;
        else process.env.PLURNK_SERVICE_EFFECT_HOST = priorHostEffect;
        await run(`await plurnk.kill(${JSON.stringify({ path: `${baseHttp}/events` })});`).catch(() => undefined);
        await run(`await plurnk.kill(${JSON.stringify({ path: `${baseHttp}/rpc` })});`).catch(() => undefined);
        ws.close();
        state.getSseRes?.end();
        state.postSseRes?.end();
        state.wsSocket?.destroy();
        server.closeAllConnections();
        await new Promise<void>((resolve, reject) => server.close((err) => err ? reject(err) : resolve()));
        await new Promise((r) => setTimeout(r, 20));
        await db.close();
    }
});
});

