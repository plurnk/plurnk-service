import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { connect } from "node:net";
import test from "node:test";
import { Problems } from "@plurnk/plurnk-contracts";
import HttpListener, { LLMS_TXT_BODY, prefersMarkdownOverHtml, SECURITY_TXT_BODY } from "./HttpListener.ts";

const reply = (label: string) => (_req: unknown, res: { end(body: string): void; writeHead(status: number): void }) => {
    res.writeHead(200);
    res.end(label);
};

const get = async (port: number, pathname: string): Promise<{ status: number; body: string }> => {
    const response = await fetch(`http://127.0.0.1:${port}${pathname}`);
    return { status: response.status, body: await response.text() };
};

test("{§module-contract} until the daemon admits the listener every request answers 503 service-starting, never 404", async () => {
    const listener = await HttpListener.bind({ host: "127.0.0.1", port: 0 });
    try {
        const { port } = listener.httpAddress();
        assert.ok(port > 0, "bound to a real port");
        const response = await fetch(`http://127.0.0.1:${port}/anything`);
        assert.equal(response.status, 503);
        assert.deepEqual(await response.json(), Problems.create(
            "http",
            "service-starting",
            503,
            "The PLURNK service owns this listener but has not admitted its client interface yet.",
            { stage: "startup", retryable: true },
        ));
        // Mounting does not admit, whatever the order: a root mounted first does not swallow a
        // prefix mounted after it, because nothing is served until admission.
        listener.registerHttpRoute("/", reply("root"));
        assert.equal((await get(port, "/ext/tasks/1")).status, 503);
        listener.registerHttpRoute("/ext", reply("ext"));
        assert.equal((await get(port, "/")).status, 503);
        listener.admit();
        assert.equal((await get(port, "/ext/tasks/1")).body, "ext");
        assert.equal((await get(port, "/elsewhere")).body, "root");
    } finally { await listener.close(); }
});

test("{§http-host} the longest mounted prefix wins, a prefix claims only its own subtree, and the root takes the rest", async () => {
    const listener = await HttpListener.bind({ host: "127.0.0.1", port: 0 });
    try {
        const { port } = listener.httpAddress();
        listener.registerHttpRoute("/", reply("root"));
        listener.registerHttpRoute("/acp", reply("acp"));
        listener.registerHttpRoute("/.well-known/oauth-authorization-server", reply("card"));
        listener.registerHttpRoute("/ext", reply("ext"));
        listener.admit();
        assert.equal((await get(port, "/")).body, "root");
        assert.equal((await get(port, "/acp")).body, "acp");
        assert.equal((await get(port, "/acp/run?x=1")).body, "acp");
        assert.equal((await get(port, "/acpx")).body, "root", "a sibling name that merely starts with the prefix is not under it");
        assert.equal((await get(port, "/.well-known/oauth-authorization-server")).body, "card");
        assert.equal((await get(port, "/.well-known/other")).body, "root");
        assert.equal((await get(port, "/ext/action")).body, "ext");
        assert.equal((await get(port, "/nowhere/deep")).body, "root");
    } finally { await listener.close(); }
});

test("{§http-host} a mount is an absolute pathname prefix, and each prefix is mounted once", async () => {
    const listener = await HttpListener.bind({ host: "127.0.0.1", port: 0 });
    try {
        listener.registerHttpRoute("/acp", reply("acp"));
        assert.throws(() => listener.registerHttpRoute("/acp", reply("again")), /already mounted/u);
        assert.throws(() => listener.registerHttpRoute("acp", reply("relative")), /absolute pathname prefix/u);
        assert.throws(() => listener.registerHttpRoute("/acp/", reply("trailing")), /absolute pathname prefix/u);
        assert.throws(() => listener.registerHttpRoute("/acp?x", reply("query")), /absolute pathname prefix/u);
        assert.throws(() => listener.registerHttpRoute("/health", reply("health")), /reserved/u);
        assert.throws(() => listener.registerHttpUpgrade("/health", acceptUpgrade("health")), /reserved/u);
        assert.throws(() => listener.registerHttpRoute("/.well-known/security.txt", reply("sec")), /reserved/u);
        assert.throws(() => listener.registerHttpUpgrade("/.well-known/security.txt", acceptUpgrade("sec")), /reserved/u);
        assert.throws(() => listener.registerHttpRoute("/llms.txt", reply("llms")), /reserved/u);
        assert.throws(() => listener.registerHttpUpgrade("/llms.txt", acceptUpgrade("llms")), /reserved/u);
    } finally { await listener.close(); }
});

test("{§http-host} {§operation-results} /.well-known/security.txt serves RFC 9116 disclosure text passively without colliding with sibling .well-known or root mounts", async () => {
    const shippedFile = await readFile(new URL("../../../.well-known/security.txt", import.meta.url), "utf8");
    assert.equal(SECURITY_TXT_BODY, shippedFile);

    const activeHits: string[] = [];
    const listener = await HttpListener.bind({
        host: "127.0.0.1",
        port: 0,
        onActivity: (pathname) => activeHits.push(pathname),
    });
    try {
        const { port } = listener.httpAddress();
        listener.registerHttpRoute("/", reply("root"));
        listener.registerHttpRoute("/.well-known/oauth-protected-resource", reply("oauth-meta"));
        assert.equal((await fetch(`http://127.0.0.1:${port}/.well-known/security.txt`)).status, 503);

        listener.admit();
        const getRes = await fetch(`http://127.0.0.1:${port}/.well-known/security.txt`);
        assert.equal(getRes.status, 200);
        assert.equal(getRes.headers.get("content-type"), "text/plain; charset=utf-8");
        assert.equal(getRes.headers.get("cache-control"), "public, max-age=86400");
        assert.equal(await getRes.text(), SECURITY_TXT_BODY);

        const headRes = await fetch(`http://127.0.0.1:${port}/.well-known/security.txt`, { method: "HEAD" });
        assert.equal(headRes.status, 200);
        assert.equal(await headRes.text(), "");

        const postRes = await fetch(`http://127.0.0.1:${port}/.well-known/security.txt`, { method: "POST" });
        assert.equal(postRes.status, 405);
        assert.equal(postRes.headers.get("allow"), "GET, HEAD");

        assert.equal((await get(port, "/.well-known/oauth-protected-resource")).body, "oauth-meta");
        assert.equal(activeHits.includes("/.well-known/security.txt"), false, "passive security.txt probe never marks activity");
        assert.equal(activeHits.includes("/.well-known/oauth-protected-resource"), true);
    } finally {
        await listener.close();
    }
});

test("{§http-host} {§operation-results} /health answers 503 before admission, 200 application/health+json on GET and HEAD after admission, and 405 on other methods", async () => {
    const listener = await HttpListener.bind({ host: "127.0.0.1", port: 0 });
    try {
        const { port } = listener.httpAddress();
        listener.registerHttpRoute("/", reply("root"));
        const before = await fetch(`http://127.0.0.1:${port}/health`);
        assert.equal(before.status, 503);
        listener.admit();
        const getRes = await fetch(`http://127.0.0.1:${port}/health`);
        assert.equal(getRes.status, 200);
        assert.equal(getRes.headers.get("content-type"), "application/health+json; charset=utf-8");
        assert.equal(getRes.headers.get("cache-control"), "no-store");
        assert.deepEqual(await getRes.json(), { status: "pass" });

        const headRes = await fetch(`http://127.0.0.1:${port}/health`, { method: "HEAD" });
        assert.equal(headRes.status, 200);
        assert.equal(headRes.headers.get("content-type"), "application/health+json; charset=utf-8");
        assert.equal(headRes.headers.get("cache-control"), "no-store");
        assert.equal(await headRes.text(), "");

        const postRes = await fetch(`http://127.0.0.1:${port}/health`, { method: "POST" });
        assert.equal(postRes.status, 405);
        assert.equal(postRes.headers.get("allow"), "GET, HEAD");
        assert.equal(postRes.headers.get("content-type"), "application/problem+json");
        assert.deepEqual(await postRes.json(), Problems.create(
            "http",
            "method-not-allowed",
            405,
            "Health probes support only GET and HEAD.",
            { stage: "routing", retryable: false },
        ));
    } finally { await listener.close(); }
});

test("{§http-host} an admitted listener without a root mount serves claimed paths and returns 404 elsewhere", async () => {
    const listener = await HttpListener.bind({ host: "127.0.0.1", port: 0 });
    try {
        const { port } = listener.httpAddress();
        listener.registerHttpRoute("/acp", reply("acp"));
        listener.admit();
        assert.equal((await get(port, "/acp")).body, "acp");
        assert.equal((await get(port, "/acp/child")).body, "acp");
        for (const pathname of ["/", "/acpx", "/elsewhere"]) {
            for (const method of ["GET", "POST", "OPTIONS"]) {
                const response = await fetch(`http://127.0.0.1:${port}${pathname}`, { method });
                assert.equal(response.status, 404, `${method} ${pathname}`);
                assert.equal(response.headers.get("content-type"), "application/problem+json");
                assert.deepEqual(await response.json(), Problems.create(
                    "http", "route-not-found", 404, "The requested HTTP route does not exist.",
                    { stage: "routing", retryable: false },
                ));
            }
        }
    } finally { await listener.close(); }
});

test("{§http-host} an admitted listener with no mounts returns 404, not startup status", async () => {
    const listener = await HttpListener.bind({ host: "127.0.0.1", port: 0 });
    try {
        listener.admit();
        assert.equal((await get(listener.httpAddress().port, "/")).status, 404);
    } finally { await listener.close(); }
});

test("{§startup-admission} a lost bind race rejects with the socket's own error", async () => {
    const holder = createServer();
    try {
        await new Promise<void>((resolvePromise, rejectPromise) => {
            holder.once("error", rejectPromise);
            holder.listen(0, "127.0.0.1", resolvePromise);
        });
        const address = holder.address();
        if (address === null || typeof address === "string") throw new Error("test listener did not bind TCP");
        await assert.rejects(() => HttpListener.bind({ host: "127.0.0.1", port: address.port }), { code: "EADDRINUSE" });
    } finally {
        await new Promise<void>((resolvePromise) => holder.close(() => resolvePromise()));
    }
});

test("{§http-host} close is idempotent and a closed listener reports no address", async () => {
    const listener = await HttpListener.bind({ host: "127.0.0.1", port: 0 });
    await listener.close();
    await listener.close();
    assert.throws(() => listener.httpAddress(), /not bound/u);
});

// A request line a client wrote by hand: the target exactly as sent, which fetch would normalize or refuse.
const raw = (port: number, target: string): Promise<{ status: string; body: string }> => new Promise((resolve, reject) => {
    const socket = connect(port, "127.0.0.1", () => socket.write(`GET ${target} HTTP/1.1\r\nHost: listener\r\nConnection: close\r\n\r\n`));
    let data = "";
    socket.on("data", (chunk) => { data += chunk; });
    socket.on("error", reject);
    socket.on("close", () => {
        const split = data.indexOf("\r\n\r\n");
        const head = data.slice(0, split);
        let body = data.slice(split + 4);
        if (/^transfer-encoding: chunked$/imu.test(head)) {
            let whole = "";
            for (let size = Number.parseInt(body, 16); size > 0; size = Number.parseInt(body, 16)) {
                const start = body.indexOf("\r\n") + 2;
                whole += body.slice(start, start + size);
                body = body.slice(start + size + 2);
            }
            body = whole;
        }
        resolve({ status: head.split("\r\n")[0] ?? "", body });
    });
});

for (const target of ["http://[::1", "//[", "//listener:99999/"]) {
    test(`{§http-host} a request target the listener cannot parse (${target}) answers 400 request-target-invalid, and the listener serves on`, async () => {
        const listener = await HttpListener.bind({ host: "127.0.0.1", port: 0 });
        try {
            const { port } = listener.httpAddress();
            listener.registerHttpRoute("/", reply("root"));
            listener.admit();
            const answered = await raw(port, target);
            assert.match(answered.status, /^HTTP\/1\.1 400 /u);
            assert.deepEqual(JSON.parse(answered.body), Problems.create(
                "http", "request-target-invalid", 400, "The request target is not a URL the listener can route.",
                { stage: "routing", retryable: false },
            ));
            assert.equal((await get(port, "/")).body, "root");
        } finally { await listener.close(); }
    });
}

// {§http-host} How a mounted route can fail, and what its request receives: the daemon serves on in every case.
const FAILING_ROUTES = {
    "rejects before answering": {
        handler: async () => { throw new Error("route failure"); },
        answered: "problem",
    },
    "throws synchronously before answering": {
        handler: () => { throw new Error("route failure"); },
        answered: "problem",
    },
    "rejects after its response began": {
        handler: async (_req: unknown, res: { writeHead(status: number): void; write(chunk: string): void }) => {
            res.writeHead(200);
            res.write("partial");
            await new Promise((resolve) => setImmediate(resolve));
            throw new Error("route failure");
        },
        answered: "cut",
    },
    "rejects after answering": {
        handler: async (_req: unknown, res: { writeHead(status: number): void; end(body: string): void }) => {
            res.writeHead(200);
            res.end("whole");
            throw new Error("route failure");
        },
        answered: "whole",
    },
} as const;
for (const [failure, row] of Object.entries(FAILING_ROUTES)) {
    test(`{§http-host} a route that ${failure} ends its own request, is reported, and the listener serves on`, async (t) => {
        const reported = t.mock.method(console, "error", () => undefined);
        const listener = await HttpListener.bind({ host: "127.0.0.1", port: 0 });
        try {
            const { port } = listener.httpAddress();
            listener.registerHttpRoute("/failing", row.handler);
            listener.registerHttpRoute("/", reply("root"));
            listener.admit();
            const response = await fetch(`http://127.0.0.1:${port}/failing`);
            if (row.answered === "problem") {
                assert.equal(response.status, 500);
                assert.deepEqual(await response.json(), Problems.create(
                    "http", "route-failed", 500, "The mounted route failed while answering the request.",
                    { stage: "route", retryable: false },
                ));
            } else if (row.answered === "cut") {
                assert.equal(response.status, 200);
                await assert.rejects(response.text(), "a response the route began is cut, never passed off as whole");
            } else {
                assert.equal(await response.text(), "whole", "an answer the route completed stands");
            }
            assert.ok(reported.mock.calls.some(({ arguments: [message] }) => String(message).startsWith("HTTP route failed: GET /failing")),
                "the failure is reported with its request");
            assert.equal((await get(port, "/")).body, "root");
        } finally { await listener.close(); }
    });
}

const rawUpgrade = (port: number, target: string): Promise<{ status: string; body: string }> => new Promise((resolve, reject) => {
    const socket = connect(port, "127.0.0.1", () => socket.write(
        `GET ${target} HTTP/1.1\r\nHost: listener\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`,
    ));
    let data = "";
    socket.on("data", (chunk) => { data += chunk; });
    socket.on("error", reject);
    socket.on("close", () => {
        const split = data.indexOf("\r\n\r\n");
        if (split === -1) {
            resolve({ status: "", body: data });
            return;
        }
        resolve({ status: data.slice(0, split).split("\r\n")[0] ?? "", body: data.slice(split + 4) });
    });
});

const acceptUpgrade = (label: string) => (_req: unknown, socket: { end(data: string): void }) => {
    socket.end(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n${label}`);
};

test("{§http-host} {§module-contract} upgrades answer 503 before admission, route to the longest prefix, and never fall through a child prefix without an upgrade handler", async () => {
    const listener = await HttpListener.bind({ host: "127.0.0.1", port: 0 });
    try {
        const { port } = listener.httpAddress();
        const before = await rawUpgrade(port, "/acp");
        assert.match(before.status, /^HTTP\/1\.1 503 /u);
        assert.deepEqual(JSON.parse(before.body), Problems.create(
            "http",
            "service-starting",
            503,
            "The PLURNK service owns this listener but has not admitted its client interface yet.",
            { stage: "startup", retryable: true },
        ));
        listener.registerHttpUpgrade("/", acceptUpgrade("root-ws"));
        listener.registerHttpRoute("/ext", reply("ext-http"));
        listener.registerHttpRoute("/acp", reply("acp-http"));
        listener.registerHttpUpgrade("/acp", acceptUpgrade("acp-ws"));
        assert.throws(() => listener.registerHttpUpgrade("/acp", acceptUpgrade("again")), /upgrade is already mounted/u);
        assert.throws(() => listener.registerHttpUpgrade("acp", acceptUpgrade("relative")), /absolute pathname prefix/u);
        listener.admit();

        assert.equal((await get(port, "/acp")).body, "acp-http");
        const acpWs = await rawUpgrade(port, "/acp/ws?x=1");
        assert.match(acpWs.status, /^HTTP\/1\.1 101 /u);
        assert.equal(acpWs.body, "acp-ws");

        const extWs = await rawUpgrade(port, "/ext");
        assert.match(extWs.status, /^HTTP\/1\.1 404 /u, "a mounted prefix without an upgrade handler never falls through to root");
        assert.deepEqual(JSON.parse(extWs.body), Problems.create(
            "http", "route-not-found", 404, "The requested HTTP route does not exist.",
            { stage: "routing", retryable: false },
        ));

        const rootWs = await rawUpgrade(port, "/elsewhere");
        assert.match(rootWs.status, /^HTTP\/1\.1 101 /u);
        assert.equal(rootWs.body, "root-ws");

        const invalidWs = await rawUpgrade(port, "http://[::1");
        assert.match(invalidWs.status, /^HTTP\/1\.1 400 /u);
        assert.deepEqual(JSON.parse(invalidWs.body), Problems.create(
            "http", "request-target-invalid", 400, "The request target is not a URL the listener can route.",
            { stage: "routing", retryable: false },
        ));
    } finally { await listener.close(); }
});

const FAILING_UPGRADES = {
    "rejects before answering": {
        handler: async () => { throw new Error("upgrade failure"); },
        answered: "problem",
    },
    "throws synchronously before answering": {
        handler: () => { throw new Error("upgrade failure"); },
        answered: "problem",
    },
    "rejects after its response began": {
        handler: async (_req: unknown, socket: { write(chunk: string): void }) => {
            socket.write("HTTP/1.1 101 Switching Protocols\r\n");
            await new Promise((resolve) => setImmediate(resolve));
            throw new Error("upgrade failure");
        },
        answered: "cut",
    },
    "rejects after answering": {
        handler: async (_req: unknown, socket: { end(body: string): void }) => {
            socket.end("HTTP/1.1 101 Switching Protocols\r\n\r\nwhole");
            throw new Error("upgrade failure");
        },
        answered: "whole",
    },
} as const;
for (const [failure, row] of Object.entries(FAILING_UPGRADES)) {
    test(`{§http-host} an upgrade handler that ${failure} ends its own socket, is reported, and the listener serves on`, async (t) => {
        const reported = t.mock.method(console, "error", () => undefined);
        const listener = await HttpListener.bind({ host: "127.0.0.1", port: 0 });
        try {
            const { port } = listener.httpAddress();
            listener.registerHttpUpgrade("/failing", row.handler);
            listener.registerHttpRoute("/", reply("root"));
            listener.admit();
            const response = await rawUpgrade(port, "/failing");
            if (row.answered === "problem") {
                assert.match(response.status, /^HTTP\/1\.1 500 /u);
                assert.deepEqual(JSON.parse(response.body), Problems.create(
                    "http", "route-failed", 500, "The mounted route failed while answering the request.",
                    { stage: "route", retryable: false },
                ));
            } else if (row.answered === "cut") {
                assert.equal(response.status, "");
            } else {
                assert.match(response.status, /^HTTP\/1\.1 101 /u);
                assert.equal(response.body, "whole");
            }
            assert.ok(reported.mock.calls.some(({ arguments: [message] }) => String(message).startsWith("HTTP upgrade failed: GET /failing")),
                "the failure is reported with its request");
            assert.equal((await get(port, "/")).body, "root");
        } finally { await listener.close(); }
    });
}

test("{§startup-admission} {§http-host} consumeSocketActivation enforces sd_listen_fds(3) PID matching, single-fd admission, and unconditional LISTEN_* scrubbing", () => {
    const scrubCheck = (env: NodeJS.ProcessEnv): void => {
        assert.equal(env.LISTEN_PID, undefined);
        assert.equal(env.LISTEN_FDS, undefined);
        assert.equal(env.LISTEN_FDNAMES, undefined);
    };

    const unsetEnv: NodeJS.ProcessEnv = {};
    assert.equal(HttpListener.consumeSocketActivation(unsetEnv, 4242), null);
    scrubCheck(unsetEnv);

    const wrongPidEnv: NodeJS.ProcessEnv = { LISTEN_PID: "9999", LISTEN_FDS: "1", LISTEN_FDNAMES: "http" };
    assert.equal(HttpListener.consumeSocketActivation(wrongPidEnv, 4242), null);
    scrubCheck(wrongPidEnv);

    const zeroFdsEnv: NodeJS.ProcessEnv = { LISTEN_PID: "4242", LISTEN_FDS: "0", LISTEN_FDNAMES: "http" };
    assert.equal(HttpListener.consumeSocketActivation(zeroFdsEnv, 4242), null);
    scrubCheck(zeroFdsEnv);

    const validEnv: NodeJS.ProcessEnv = { LISTEN_PID: "4242", LISTEN_FDS: "1", LISTEN_FDNAMES: "plurnk.socket" };
    assert.equal(HttpListener.consumeSocketActivation(validEnv, 4242), 3);
    scrubCheck(validEnv);

    const multiFdEnv: NodeJS.ProcessEnv = { LISTEN_PID: "4242", LISTEN_FDS: "2", LISTEN_FDNAMES: "a:b" };
    assert.throws(() => HttpListener.consumeSocketActivation(multiFdEnv, 4242), /LISTEN_FDS=1/u);
    scrubCheck(multiFdEnv);

    const malformedEnv: NodeJS.ProcessEnv = { LISTEN_PID: "4242", LISTEN_FDS: "abc" };
    assert.throws(() => HttpListener.consumeSocketActivation(malformedEnv, 4242), /non-negative integer/u);
    scrubCheck(malformedEnv);
});

test("{§http-host} {§service-quiescence} onActivity fires for non-probe routes and upgrades while ignoring /health, /quiescence, and /storage", async () => {
    const seen: string[] = [];
    const listener = await HttpListener.bind({
        host: "127.0.0.1",
        port: 0,
        onActivity: (pathname) => { seen.push(pathname); },
    });
    try {
        const { port } = listener.httpAddress();
        listener.registerHttpRoute("/quiescence", reply("quiescence"));
        listener.registerHttpRoute("/storage", reply("storage"));
        listener.registerHttpRoute("/notifications", reply("notifications"));
        listener.registerHttpRoute("/acp", reply("acp"));
        listener.admit();

        await get(port, "/health");
        await get(port, "/quiescence");
        await get(port, "/storage");
        await get(port, "/notifications?passive=1");
        await get(port, "/notifications/ws1?passive=true");
        await get(port, "/acp?passive=1");
        assert.deepEqual(
            seen,
            [],
            "readiness, quiescence, storage probes, and passive observer streams never trigger onActivity",
        );

        await get(port, "/acp");
        await get(port, "/notifications");
        assert.deepEqual(seen, ["/acp", "/acp", "/notifications", "/notifications"]);
    } finally {
        await listener.close();
    }
});

test("{§startup-admission} {§http-host} socket-activated HttpListener ({ fd: 3 }) serves queued kernel backlog connections across two incarnations", async () => {
    const { execFile } = await import("node:child_process");
    const { promisify } = await import("node:util");
    const execFileAsync = promisify(execFile);
    const workerUrl = new URL("./HttpListener.ts", import.meta.url).href;
    const pySupervisor = `
import os, socket, subprocess, sys, urllib.request, threading

sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
sock.bind(("127.0.0.1", 0))
sock.listen(16)
port = sock.getsockname()[1]

worker_code = """
import HttpListener from ${JSON.stringify(workerUrl)};
const label = process.env.WORKER_LABEL;
const fd = HttpListener.consumeSocketActivation(process.env, process.pid);
if (fd !== 3) throw new Error("expected fd 3, got " + String(fd));
if (process.env.LISTEN_FDS !== undefined || process.env.LISTEN_PID !== undefined) {
    throw new Error("LISTEN_* leaked into worker env");
}
const listener = await HttpListener.bind({ host: "127.0.0.1", port: 0, fd });
listener.registerHttpRoute("/acp", (_req, res) => {
    res.writeHead(200, { "connection": "close" });
    res.end(label);
    setImmediate(async () => {
        await listener.close();
        process.exit(0);
    });
});
listener.admit();
"""

def spawn_incarnation(label):
    def pass_fd3():
        if sock.fileno() != 3:
            os.dup2(sock.fileno(), 3)
        os.set_inheritable(3, True)
    env = dict(os.environ)
    env["WORKER_LABEL"] = label
    env["LISTEN_FDS"] = "1"
    env["LISTEN_FDNAMES"] = "plurnk.socket"
    wrapper = "import os; os.environ['LISTEN_PID'] = str(os.getpid()); os.execvp(os.environ['NODE_BIN'], [os.environ['NODE_BIN'], '--conditions=plurnk-dev', '--input-type=module', '-e', os.environ['WORKER_CODE']])"
    env["NODE_BIN"] = sys.executable_node
    env["WORKER_CODE"] = worker_code
    return subprocess.Popen([sys.executable, "-c", wrapper], env=env, preexec_fn=pass_fd3, close_fds=True, pass_fds=(3,))

sys.executable_node = sys.argv[1]

p1 = spawn_incarnation("incarnation-1")
with urllib.request.urlopen(f"http://127.0.0.1:{port}/acp", timeout=10) as r1:
    body1 = r1.read().decode("utf-8")
assert body1 == "incarnation-1", body1
assert p1.wait(timeout=10) == 0

result_box = []
def fetch_while_hibernated():
    with urllib.request.urlopen(f"http://127.0.0.1:{port}/acp", timeout=10) as r2:
        result_box.append(r2.read().decode("utf-8"))

t = threading.Thread(target=fetch_while_hibernated)
t.start()
p2 = spawn_incarnation("incarnation-2")
t.join(timeout=10)
assert result_box == ["incarnation-2"], result_box
assert p2.wait(timeout=10) == 0
sock.close()
print("SOCKET_ACTIVATION_OK")
`;
    const { stdout } = await execFileAsync("python3", ["-c", pySupervisor, process.execPath], { timeout: 20_000 });
    assert.equal(stdout.trim(), "SOCKET_ACTIVATION_OK");
});

test("{§startup-admission} {§http-host} Unix domain socket HttpListener serves HTTP, reclaims stale crashed sockets, refuses live or non-socket paths with EADDRINUSE, and adopts AF_UNIX LISTEN_FDS=1", async () => {
    const { mkdtemp, rm, writeFile, lstat } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { request: httpRequest } = await import("node:http");
    const { execFile } = await import("node:child_process");
    const { promisify } = await import("node:util");
    const execFileAsync = promisify(execFile);

    const unixGet = (socketPath: string, path: string): Promise<{ status: number; body: string }> =>
        new Promise((resolvePromise, rejectPromise) => {
            const req = httpRequest({ socketPath, path, method: "GET" }, (res) => {
                let body = "";
                res.setEncoding("utf8");
                res.on("data", (chunk: string) => { body += chunk; });
                res.on("end", () => resolvePromise({ status: res.statusCode ?? 0, body }));
            });
            req.on("error", rejectPromise);
            req.end();
        });

    const scratch = await mkdtemp(join(tmpdir(), "plurnk-uds-"));
    try {
        // 1. Non-socket regular file is never unlinked; fails EADDRINUSE
        const regularPath = join(scratch, "not-a-socket");
        await writeFile(regularPath, "keep-me", "utf8");
        await assert.rejects(
            () => HttpListener.bind({ host: "127.0.0.1", port: 0, socketPath: regularPath }),
            { code: "EADDRINUSE" },
        );
        assert.equal((await lstat(regularPath)).isFile(), true, "regular file untouched");

        // 2. Live Unix domain socket serves HTTP and refuses concurrent EADDRINUSE without unlinking
        const sockPath = join(scratch, "nested", "plurnk.sock");
        const live = await HttpListener.bind({ host: "127.0.0.1", port: 0, socketPath: sockPath });
        try {
            assert.deepEqual(live.httpAddress(), { host: "127.0.0.1", port: 0, socketPath: sockPath });
            live.registerHttpRoute("/acp", reply("uds-ok"));
            live.admit();
            assert.deepEqual(await unixGet(sockPath, "/acp"), { status: 200, body: "uds-ok" });

            await assert.rejects(
                () => HttpListener.bind({ host: "127.0.0.1", port: 0, socketPath: sockPath }),
                { code: "EADDRINUSE" },
            );
            assert.deepEqual(await unixGet(sockPath, "/acp"), { status: 200, body: "uds-ok" }, "live socket still serves");
        } finally {
            await live.close();
        }

        // 3. Stale socket left behind by a crashed process (simulate via python AF_UNIX bind without unlink) is reclaimed cleanly
        const stalePath = join(scratch, "stale.sock");
        await execFileAsync("python3", [
            "-c",
            "import socket, sys; s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM); s.bind(sys.argv[1]); s.close()",
            stalePath,
        ]);
        assert.equal((await lstat(stalePath)).isSocket(), true);

        const reclaimed = await HttpListener.bind({ host: "127.0.0.1", port: 0, socketPath: stalePath });
        try {
            reclaimed.registerHttpRoute("/acp", reply("reclaimed-ok"));
            reclaimed.admit();
            assert.deepEqual(await unixGet(stalePath, "/acp"), { status: 200, body: "reclaimed-ok" });
        } finally {
            await reclaimed.close();
        }

        // 4. AF_UNIX LISTEN_FDS=1 socket activation
        const workerUrl = new URL("./HttpListener.ts", import.meta.url).href;
        const afUnixPath = join(scratch, "activated.sock");
        const pyAfUnix = `
import os, socket, subprocess, sys

sock_path = sys.argv[2]
sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
sock.bind(sock_path)
sock.listen(8)

worker_code = """
import HttpListener from ${JSON.stringify(workerUrl)};
const fd = HttpListener.consumeSocketActivation(process.env, process.pid);
const listener = await HttpListener.bind({ host: "127.0.0.1", port: 0, fd });
const addr = listener.httpAddress();
if (addr.port !== 0) throw new Error("expected port 0 on AF_UNIX fd, got " + String(addr.port));
listener.registerHttpRoute("/acp", (_req, res) => {
    res.writeHead(200, { "connection": "close" });
    res.end("af-unix-fd-ok");
    setImmediate(async () => {
        await listener.close();
        process.exit(0);
    });
});
listener.admit();
"""

def pass_fd3():
    if sock.fileno() != 3:
        os.dup2(sock.fileno(), 3)
    os.set_inheritable(3, True)

env = dict(os.environ)
env["LISTEN_FDS"] = "1"
env["NODE_BIN"] = sys.argv[1]
env["WORKER_CODE"] = worker_code
wrapper = "import os; os.environ['LISTEN_PID'] = str(os.getpid()); os.execvp(os.environ['NODE_BIN'], [os.environ['NODE_BIN'], '--conditions=plurnk-dev', '--input-type=module', '-e', os.environ['WORKER_CODE']])"
proc = subprocess.Popen([sys.executable, "-c", wrapper], env=env, preexec_fn=pass_fd3, close_fds=True, pass_fds=(3,))

client = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
client.connect(sock_path)
client.sendall(b"GET /acp HTTP/1.1\\r\\nHost: localhost\\r\\nConnection: close\\r\\n\\r\\n")
resp = b""
while True:
    chunk = client.recv(4096)
    if not chunk:
        break
    resp += chunk
client.close()
assert b"af-unix-fd-ok" in resp, resp
assert proc.wait(timeout=10) == 0
sock.close()
assert os.path.exists(sock_path), "inherited AF_UNIX fd must not unlink supervisor-owned socket"
print("AF_UNIX_FD_OK")
`;
        const { stdout } = await execFileAsync("python3", ["-c", pyAfUnix, process.execPath, afUnixPath], { timeout: 20_000 });
        assert.equal(stdout.trim(), "AF_UNIX_FD_OK");
    } finally {
        await rm(scratch, { recursive: true, force: true });
    }
});

test("{§startup-admission} {§http-host} socket-activated (LISTEN_FDS=1) listener holds non-probe route and WebSocket upgrade requests across startup until admit(), answers 503 immediately on reserved probes, and answers 503 if closed before admit() (#1818)", async () => {
    const { execFile } = await import("node:child_process");
    const { promisify } = await import("node:util");
    const execFileAsync = promisify(execFile);
    const workerUrl = new URL("./HttpListener.ts", import.meta.url).href;
    const pyColdWake = `
import os, socket, subprocess, sys, threading, time

node_bin = sys.argv[1]
worker_url = sys.argv[2]

def run_case(mode):
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    sock.bind(("127.0.0.1", 0))
    sock.listen(16)
    port = sock.getsockname()[1]

    # Queue both an HTTP route request and a WebSocket upgrade in the kernel backlog BEFORE spawning Node!
    http_client = socket.create_connection(("127.0.0.1", port), timeout=10)
    http_client.sendall(b"GET /acp HTTP/1.1\\r\\nHost: 127.0.0.1\\r\\nConnection: close\\r\\n\\r\\n")

    ws_client = socket.create_connection(("127.0.0.1", port), timeout=10)
    ws_client.sendall(
        b"GET /acp HTTP/1.1\\r\\n"
        b"Host: 127.0.0.1\\r\\n"
        b"Connection: Upgrade\\r\\n"
        b"Upgrade: websocket\\r\\n"
        b"Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\\r\\n"
        b"Sec-WebSocket-Version: 13\\r\\n\\r\\n"
    )

    worker_code = f"""
import HttpListener from {worker_url!r};
const fd = HttpListener.consumeSocketActivation(process.env, process.pid);
const listener = await HttpListener.bind({{ host: "127.0.0.1", port: 0, fd }});
console.log("BOUND");
const CRLF = String.fromCharCode(13, 10);
setTimeout(async () => {{
    if ({mode!r} === "admit") {{
        listener.registerHttpRoute("/acp", (_req, res) => {{
            res.writeHead(200, {{ "connection": "close" }});
            res.end("cold-wake-http-ok");
        }});
        listener.registerHttpUpgrade("/acp", (_req, socket) => {{
            socket.end(["HTTP/1.1 101 Switching Protocols", "Upgrade: websocket", "Connection: Upgrade", "", "cold-wake-ws-ok"].join(CRLF));
        }});
        listener.admit();
    }} else {{
        await listener.close();
        process.exit(0);
    }}
}}, 180);
setTimeout(async () => {{
    await listener.close();
    process.exit(0);
}}, 900);
"""

    def pass_fd3():
        if sock.fileno() != 3:
            os.dup2(sock.fileno(), 3)
        os.set_inheritable(3, True)

    env = dict(os.environ)
    env["LISTEN_FDS"] = "1"
    env["NODE_BIN"] = node_bin
    env["WORKER_CODE"] = worker_code
    wrapper = "import os; os.environ['LISTEN_PID'] = str(os.getpid()); os.execvp(os.environ['NODE_BIN'], [os.environ['NODE_BIN'], '--conditions=plurnk-dev', '--input-type=module', '-e', os.environ['WORKER_CODE']])"
    proc = subprocess.Popen(
        [sys.executable, "-c", wrapper],
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        preexec_fn=pass_fd3,
        close_fds=True,
        pass_fds=(3,),
    )
    bound_line = proc.stdout.readline().strip()
    assert bound_line == "BOUND", f"expected BOUND, got {bound_line!r} stderr={proc.stderr.read()}"

    if mode == "admit":
        # While unadmitted, /health still answers 503 service-starting immediately without blocking!
        health_sock = socket.create_connection(("127.0.0.1", port), timeout=5)
        health_sock.sendall(b"GET /health HTTP/1.1\\r\\nHost: 127.0.0.1\\r\\nConnection: close\\r\\n\\r\\n")
        health_resp = b""
        while True:
            c = health_sock.recv(4096)
            if not c:
                break
            health_resp += c
        health_sock.close()
        assert b"HTTP/1.1 503 " in health_resp and b"service-starting" in health_resp, health_resp

    def read_all(s):
        buf = b""
        while True:
            c = s.recv(4096)
            if not c:
                break
            buf += c
        s.close()
        return buf

    http_resp = read_all(http_client)
    ws_resp = read_all(ws_client)
    rc = proc.wait(timeout=10)
    err = proc.stderr.read()
    assert rc == 0, f"worker failed ({rc}): {err}"
    sock.close()

    if mode == "admit":
        assert b"HTTP/1.1 200 " in http_resp and b"cold-wake-http-ok" in http_resp, http_resp
        assert b"HTTP/1.1 101 " in ws_resp and b"cold-wake-ws-ok" in ws_resp, ws_resp
    else:
        assert b"HTTP/1.1 503 " in http_resp and b"service-starting" in http_resp, http_resp
        assert b"HTTP/1.1 503 " in ws_resp and b"service-starting" in ws_resp, ws_resp

run_case("admit")
run_case("close_before_admit")
print("COLD_WAKE_BARRIER_OK")
`;
    const { stdout } = await execFileAsync("python3", ["-c", pyColdWake, process.execPath, workerUrl], {
        timeout: 25_000,
    });
    assert.equal(stdout.trim(), "COLD_WAKE_BARRIER_OK");
});

test("{§http-host} GET/HEAD /llms.txt and root Accept: text/markdown content negotiation serve Markdown agent discovery without intercepting browser HTML or wildcard requests (#1868)", async () => {
    for (const [accept, expected] of [
        [undefined, false],
        ["", false],
        ["*/*", false],
        ["text/*", false],
        ["text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8", false],
        ["text/html, text/markdown", false],
        ["text/html, text/markdown;q=0.9", false],
        ["text/markdown;q=0", false],
        ["text/markdown", true],
        ["text/markdown, text/html;q=0.9, */*;q=0.1", true],
        ["text/markdown;q=0.8, */*;q=0.5", true],
        ["text/markdown;q=0.5, text/html;q=0", true],
    ] as const) {
        assert.equal(prefersMarkdownOverHtml(accept), expected, `Accept: ${String(accept)}`);
    }

    const activeHits: string[] = [];
    const listener = await HttpListener.bind({
        host: "127.0.0.1",
        port: 0,
        onActivity: (pathname) => activeHits.push(pathname),
    });
    try {
        const { port } = listener.httpAddress();
        listener.registerHttpRoute("/", (_req, res) => {
            res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
            res.end("<!doctype html><title>plurnk-web</title>");
        });

        // Pre-admission: 503 service-starting
        assert.equal((await fetch(`http://127.0.0.1:${port}/llms.txt`)).status, 503);

        listener.admit();

        // 1. GET /llms.txt and HEAD /llms.txt serve text/markdown discovery document passively
        const llmsGet = await fetch(`http://127.0.0.1:${port}/llms.txt`);
        assert.equal(llmsGet.status, 200);
        assert.equal(llmsGet.headers.get("content-type"), "text/markdown; charset=utf-8");
        assert.equal(llmsGet.headers.get("cache-control"), "public, max-age=300");
        const llmsText = await llmsGet.text();
        assert.equal(llmsText, LLMS_TXT_BODY);
        for (const endpoint of ["/acp", "/mcp", "/notifications", "/health", "/.well-known/"]) {
            assert.ok(llmsText.includes(endpoint), `expected ${endpoint} in /llms.txt`);
        }

        const llmsHead = await fetch(`http://127.0.0.1:${port}/llms.txt`, { method: "HEAD" });
        assert.equal(llmsHead.status, 200);
        assert.equal(llmsHead.headers.get("content-type"), "text/markdown; charset=utf-8");
        assert.equal(await llmsHead.text(), "");

        const llmsPost = await fetch(`http://127.0.0.1:${port}/llms.txt`, { method: "POST" });
        assert.equal(llmsPost.status, 405);
        assert.equal(llmsPost.headers.get("allow"), "GET, HEAD");

        // Cross-origin browser request to /llms.txt on loopback is rejected 403 by admitBrowserOrigin
        const crossSite = await fetch(`http://127.0.0.1:${port}/llms.txt`, {
            headers: {
                origin: "https://evil.example",
                "sec-fetch-site": "cross-site",
            },
        });
        assert.equal(crossSite.status, 403);

        // 2. Root GET / and HEAD / negotiate Markdown ONLY when Accept prefers text/markdown over text/html
        const mdRoot = await fetch(`http://127.0.0.1:${port}/`, {
            headers: { accept: "text/markdown, text/html;q=0.9, */*;q=0.1" },
        });
        assert.equal(mdRoot.status, 200);
        assert.equal(mdRoot.headers.get("content-type"), "text/markdown; charset=utf-8");
        assert.equal(mdRoot.headers.get("vary"), "Accept");
        assert.equal(await mdRoot.text(), LLMS_TXT_BODY);

        const mdRootHead = await fetch(`http://127.0.0.1:${port}/`, {
            method: "HEAD",
            headers: { accept: "text/markdown" },
        });
        assert.equal(mdRootHead.status, 200);
        assert.equal(mdRootHead.headers.get("vary"), "Accept");
        assert.equal(await mdRootHead.text(), "");
        assert.equal(activeHits.length, 0, "passive /llms.txt and Markdown discovery probes do not reset idleSince");

        // Browser HTML and wildcard requests reach the mounted root handler (`plurnk-web`) untouched
        for (const browserAccept of [
            "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
            "*/*",
            "text/html, text/markdown;q=0.9",
        ]) {
            const htmlRoot = await fetch(`http://127.0.0.1:${port}/`, {
                headers: { accept: browserAccept },
            });
            assert.equal(htmlRoot.status, 200);
            assert.equal(htmlRoot.headers.get("content-type"), "text/html; charset=utf-8");
            assert.match(await htmlRoot.text(), /plurnk-web/u);
        }
        assert.equal(activeHits.includes("/"), true);
    } finally {
        await listener.close();
    }
});

test("{§http-host} HttpListener.close drains idle HTTP/1.1 keep-alive connections without hanging (#1878)", async () => {
    const listener = await HttpListener.bind({ host: "127.0.0.1", port: 0 });
    listener.admit();
    const { port } = listener.httpAddress();
    const socket = connect({ host: "127.0.0.1", port });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        await new Promise<void>((resolve, reject) => {
            socket.once("connect", resolve);
            socket.once("error", reject);
        });
        socket.write("GET /health HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: keep-alive\r\n\r\n");
        await new Promise<void>((resolve, reject) => {
            socket.once("data", () => resolve());
            socket.once("error", reject);
        });
        await Promise.race([
            listener.close(),
            new Promise<never>((_, reject) => {
                timer = setTimeout(() => reject(new Error("listener.close() hung on idle keep-alive socket")), 3_000);
            }),
        ]);
    } finally {
        if (timer !== undefined) clearTimeout(timer);
        socket.destroy();
        await listener.close();
    }
});
