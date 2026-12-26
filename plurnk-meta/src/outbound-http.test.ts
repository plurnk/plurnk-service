import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, X509Certificate } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import tls from "node:tls";
import { promisify } from "node:util";
import {
    ResponseTooLargeError,
    limitResponseBytes,
    outboundFetch,
    outboundWebSocket,
    shouldUseAmbientProxy,
    syncAmbientHttp,
} from "./outbound-http.ts";
import { GuardBlockedError, createPublicLookup } from "./public-url.ts";

const execFileAsync = promisify(execFile);

const PROXY_KEYS = ["HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy", "NODE_EXTRA_CA_CERTS", "NODE_USE_SYSTEM_CA"] as const;

const withCleanProxyEnv = async (fn: () => Promise<void>): Promise<void> => {
    const saved = new Map<string, string | undefined>();
    for (const key of PROXY_KEYS) {
        saved.set(key, process.env[key]);
        delete process.env[key];
    }
    syncAmbientHttp();
    try {
        await fn();
    } finally {
        for (const key of PROXY_KEYS) {
            const val = saved.get(key);
            if (val === undefined) delete process.env[key];
            else process.env[key] = val;
        }
        syncAmbientHttp();
    }
};

test("{§ambient-http-transport}: HTTP_PROXY, HTTPS_PROXY, NO_PROXY and NODE_EXTRA_CA_CERTS govern outboundFetch and restore cleanly when unset", async () => {
    await withCleanProxyEnv(async () => {
        const dir = mkdtempSync(join(tmpdir(), "plurnk-ambient-http-"));
        const keyPath = join(dir, "key.pem");
        const certPath = join(dir, "cert.pem");
        await execFileAsync("openssl", [
            "req", "-x509", "-newkey", "rsa:2048", "-nodes",
            "-keyout", keyPath, "-out", certPath,
            "-days", "1", "-subj", "/CN=localhost",
            "-addext", "subjectAltName=DNS:localhost,IP:127.0.0.1",
        ]);
        const key = await import("node:fs/promises").then((fs) => fs.readFile(keyPath, "utf8"));
        const cert = await import("node:fs/promises").then((fs) => fs.readFile(certPath, "utf8"));

        const httpsOrigin = https.createServer({ key, cert }, (_req, res) => {
            res.writeHead(200, { "content-type": "text/plain" });
            res.end("origin-https-ok");
        });
        await new Promise<void>((resolve) => httpsOrigin.listen(0, "127.0.0.1", resolve));
        const originPort = (httpsOrigin.address() as net.AddressInfo).port;

        let proxyConnectCount = 0;
        let proxyHttpCount = 0;
        const proxy = http.createServer((req, res) => {
            proxyHttpCount += 1;
            res.writeHead(200, { "content-type": "text/plain" });
            res.end(`proxied:${req.url}`);
        });
        proxy.on("connect", (req, clientSocket, head) => {
            proxyConnectCount += 1;
            const [host, portStr] = (req.url ?? "").split(":");
            const upstream = net.connect(Number(portStr), host, () => {
                clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
                if (head.length > 0) upstream.write(head);
                upstream.pipe(clientSocket);
                clientSocket.pipe(upstream);
            });
            upstream.on("error", () => clientSocket.destroy());
            clientSocket.on("error", () => upstream.destroy());
        });
        await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
        const proxyPort = (proxy.address() as net.AddressInfo).port;
        const proxyUrl = `http://127.0.0.1:${proxyPort}`;

        try {
            // 1. Without NODE_EXTRA_CA_CERTS, self-signed HTTPS fails TLS verification.
            await assert.rejects(outboundFetch(`https://127.0.0.1:${originPort}/hello`));

            // 2. With NODE_EXTRA_CA_CERTS and HTTPS_PROXY, HTTPS tunnels through the proxy and verifies TLS.
            process.env.NODE_EXTRA_CA_CERTS = certPath;
            process.env.HTTPS_PROXY = proxyUrl;
            const proxiedRes = await outboundFetch(`https://127.0.0.1:${originPort}/hello`);
            assert.equal(proxiedRes.status, 200);
            assert.equal(await proxiedRes.text(), "origin-https-ok");
            assert.equal(proxyConnectCount, 1);

            // 3. NO_PROXY bypasses the proxy while keeping NODE_EXTRA_CA_CERTS active.
            process.env.NO_PROXY = "127.0.0.1";
            const bypassedRes = await outboundFetch(`https://127.0.0.1:${originPort}/hello`);
            assert.equal(bypassedRes.status, 200);
            assert.equal(await bypassedRes.text(), "origin-https-ok");
            assert.equal(proxyConnectCount, 1, "NO_PROXY bypassed the CONNECT proxy");

            // 4. Lowercase http_proxy routes plain HTTP requests.
            delete process.env.NO_PROXY;
            delete process.env.HTTPS_PROXY;
            process.env.http_proxy = proxyUrl;
            const httpRes = await outboundFetch(`http://127.0.0.1:${originPort}/plain`);
            assert.equal(httpRes.status, 200);
            assert.equal(await httpRes.text(), `proxied:http://127.0.0.1:${originPort}/plain`);
            assert.equal(proxyHttpCount, 1);

            // 5. Clearing NODE_EXTRA_CA_CERTS restores the default trust store (bundled + OS system CAs).
            delete process.env.http_proxy;
            delete process.env.NODE_EXTRA_CA_CERTS;
            await assert.rejects(outboundFetch(`https://127.0.0.1:${originPort}/hello`));

            // 6. OS system CAs are included by default and excluded when NODE_USE_SYSTEM_CA=0.
            const fingerprints = (certs: readonly string[]): Set<string> =>
                new Set(certs.map((c) => new X509Certificate(c).fingerprint256));
            const bundledFp = fingerprints(tls.getCACertificates("bundled"));
            const systemFp = fingerprints(tls.getCACertificates("system"));
            const defaultWithSystem = fingerprints(tls.getCACertificates("default"));
            for (const fp of bundledFp) assert.ok(defaultWithSystem.has(fp), "bundled CA present by default");
            for (const fp of systemFp) assert.ok(defaultWithSystem.has(fp), "OS system CA present by default");

            process.env.NODE_USE_SYSTEM_CA = "0";
            syncAmbientHttp();
            assert.deepEqual(fingerprints(tls.getCACertificates("default")), bundledFp);

            // 7. NODE_USE_SYSTEM_CA=0 still composes cleanly with NODE_EXTRA_CA_CERTS.
            process.env.NODE_EXTRA_CA_CERTS = certPath;
            const extraOnlyRes = await outboundFetch(`https://127.0.0.1:${originPort}/hello`);
            assert.equal(extraOnlyRes.status, 200);
            assert.equal(await extraOnlyRes.text(), "origin-https-ok");
            const extraOnlyFp = fingerprints(tls.getCACertificates("default"));
            assert.equal(extraOnlyFp.size, bundledFp.size + 1);
            assert.ok(extraOnlyFp.has(new X509Certificate(cert).fingerprint256));
        } finally {
            await new Promise<void>((resolve) => proxy.close(() => resolve()));
            await new Promise<void>((resolve) => httpsOrigin.close(() => resolve()));
            rmSync(dir, { recursive: true, force: true });
        }
    });
});

test("{§ambient-http-transport}: dial-time createPublicLookup blocks DNS-rebinding TOCTOU before TCP connect and limitResponseBytes caps oversized streams", async () => {
    await withCleanProxyEnv(async () => {
        let localServerHits = 0;
        const secretOrigin = http.createServer((_req, res) => {
            localServerHits += 1;
            res.writeHead(200, { "content-type": "text/plain" });
            res.end("loopback-secret");
        });
        await new Promise<void>((resolve) => secretOrigin.listen(0, "127.0.0.1", resolve));
        const port = (secretOrigin.address() as net.AddressInfo).port;

        try {
            // Simulate DNS rebinding: pre-check saw a public IP, but socket dial resolves to 127.0.0.1.
            const rebindLookup = createPublicLookup((_hostname, _opts, cb) => {
                cb(null, [{ address: "127.0.0.1", family: 4 }]);
            });
            await assert.rejects(
                outboundFetch(`http://rebind.example.test:${port}/steal`, { lookup: rebindLookup }),
                GuardBlockedError,
            );
            assert.equal(localServerHits, 0, "dial-time lookup blocked TCP connection before reaching loopback");

            // shouldUseAmbientProxy mirrors HTTP_PROXY / HTTPS_PROXY / NO_PROXY selection.
            assert.equal(shouldUseAmbientProxy("https://example.com/a", {}), false);
            assert.equal(
                shouldUseAmbientProxy("https://example.com/a", { HTTPS_PROXY: "http://127.0.0.1:3128" }),
                true,
            );
            assert.equal(
                shouldUseAmbientProxy("https://sub.example.com/a", {
                    HTTPS_PROXY: "http://127.0.0.1:3128",
                    NO_PROXY: ".example.com",
                }),
                false,
            );

            // limitResponseBytes admits bounded bodies, preserves response.url, and aborts oversized streams.
            const smallSource = new Response("hello world", { status: 200, headers: { "content-type": "text/plain" } });
            Object.defineProperty(smallSource, "url", { value: "https://example.com/ok" });
            const smallWrapped = limitResponseBytes(smallSource, 16, "https://example.com/fallback");
            assert.equal(smallWrapped.url, "https://example.com/ok");
            assert.equal(await smallWrapped.text(), "hello world");

            // Non-standard upstream statuses (e.g. 600, 999) and 204 preserve metadata without Response constructor RangeError.
            const raw600 = new Response("origin 600", { headers: { "content-type": "text/plain" } });
            Object.defineProperties(raw600, {
                status: { value: 600, configurable: true },
                ok: { value: false, configurable: true },
            });
            const wrapped600 = limitResponseBytes(raw600, 32, "http://example.com/600");
            assert.equal(wrapped600.status, 600);
            assert.equal(wrapped600.ok, false);
            assert.equal(await wrapped600.text(), "origin 600");

            const bigChunks = new ReadableStream<Uint8Array>({
                start(controller) {
                    controller.enqueue(new TextEncoder().encode("0123456789"));
                    controller.enqueue(new TextEncoder().encode("abcdef"));
                    controller.close();
                },
            });
            const bigWrapped = limitResponseBytes(new Response(bigChunks), 12, "https://example.com/big");
            await assert.rejects(bigWrapped.text(), ResponseTooLargeError);
        } finally {
            await new Promise<void>((resolve) => secretOrigin.close(() => resolve()));
        }
    });
});

test("{§ambient-http-transport}: outboundWebSocket forwards opening-handshake headers and merges duplicate fields", async () => {
    await withCleanProxyEnv(async () => {
        const state: {
            observedHeaders: http.IncomingHttpHeaders | undefined;
            upgradedSocket: Duplex | null;
        } = {
            observedHeaders: undefined,
            upgradedSocket: null,
        };
        const wsServer = http.createServer();
        wsServer.on("upgrade", (req, socket) => {
            state.observedHeaders = req.headers;
            state.upgradedSocket = socket;
            const key = req.headers["sec-websocket-key"] ?? "";
            const accept = createHash("sha1")
                .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
                .digest("base64");
            const selectedProto = (req.headers["sec-websocket-protocol"] ?? "").split(",")[0]?.trim() ?? "";
            socket.write(
                `HTTP/1.1 101 Switching Protocols\r\n`
                + `Upgrade: websocket\r\n`
                + `Connection: Upgrade\r\n`
                + `Sec-WebSocket-Accept: ${accept}\r\n`
                + (selectedProto !== "" ? `Sec-WebSocket-Protocol: ${selectedProto}\r\n` : "")
                + `\r\n`,
            );
        });
        await new Promise<void>((resolve) => wsServer.listen(0, "127.0.0.1", resolve));
        const port = (wsServer.address() as net.AddressInfo).port;
        let clientSocket: WebSocket | null = null;
        try {
            const opened = Promise.withResolvers<string>();
            const socket = outboundWebSocket(`ws://127.0.0.1:${port}/stream`, {
                headers: [
                    ["Authorization", "Bearer ws-token"],
                    ["Sec-WebSocket-Protocol", "plurnk.v1"],
                    ["sec-websocket-protocol", "plurnk.v2"],
                    ["X-Tenant", "alpha"],
                ],
            });
            clientSocket = socket;
            socket.addEventListener("open", () => opened.resolve(socket.protocol), { once: true });
            socket.addEventListener("error", (ev) => opened.reject(new Error(`ws error: ${ev.type}`)), { once: true });
            const negotiatedProtocol = await opened.promise;
            assert.equal(negotiatedProtocol, "plurnk.v1");
            assert.equal(state.observedHeaders?.authorization, "Bearer ws-token");
            assert.equal(state.observedHeaders?.["x-tenant"], "alpha");
            assert.equal(state.observedHeaders?.["sec-websocket-protocol"], "plurnk.v1, plurnk.v2");
        } finally {
            clientSocket?.close();
            state.upgradedSocket?.destroy();
            wsServer.closeAllConnections();
            await new Promise<void>((resolve) => wsServer.close(() => resolve()));
        }
    });
});
