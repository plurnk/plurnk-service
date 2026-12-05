import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createReadStream, mkdtempSync, rmSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createGzip } from "node:zlib";
import { Readable } from "node:stream";
import test from "node:test";
import {
    buildMcpResourceUri,
    classifyMimetype,
    classifyWithHandler,
    extensionForMimetype,
    formatBytes,
    formatStorageReclaimReport,
    formatStorageStatusReport,
    isBinaryMimetype,
    mimetypeForExtension,
    parseStorageSummary,
    resourcePath,
    stripMimetypeParameters,
} from "./index.ts";
import {
    createUnixSocketFetch,
    extractTarGzStream,
    packTarGzDirectory,
    parseUnixSocketUrl,
} from "./ApplicationPort.ts";

test("{§client-diagnostics} formatBytes, parseStorageSummary, formatStorageStatusReport, and formatStorageReclaimReport format IEC storage telemetry", () => {
    assert.equal(formatBytes(-5), "0 B");
    assert.equal(formatBytes(0), "0 B");
    assert.equal(formatBytes(512), "512 B");
    assert.equal(formatBytes(2048), "2.0 KiB");
    assert.equal(formatBytes(5 * 1024 * 1024), "5.0 MiB");
    assert.equal(formatBytes(3 * 1024 * 1024 * 1024), "3.0 GiB");

    const status = {
        state: "pressure",
        usedBytes: 85 * 1024 * 1024,
        quotaBytes: 100 * 1024 * 1024,
        percent: 85,
        reclaimableBytes: 4 * 1024 * 1024,
        breakdown: {
            filesBytes: 40 * 1024 * 1024,
            extendedBytes: 10 * 1024 * 1024,
            sessionsBytes: 30 * 1024 * 1024,
            otherBytes: 5 * 1024 * 1024,
        },
        workspace: {
            id: 1,
            name: "alpha",
            totalBytes: 50 * 1024 * 1024,
            quotaBytes: 60 * 1024 * 1024,
            percent: 83,
        },
        largest: [
            { kind: "file", path: "data/dump.bin", bytes: 20 * 1024 * 1024 },
            { kind: "session", session: "worker-1", bytes: 12 * 1024 * 1024 },
        ],
    };
    const summary = parseStorageSummary(status);
    assert.deepEqual(summary, {
        state: "pressure",
        usedBytes: 85 * 1024 * 1024,
        quotaBytes: 100 * 1024 * 1024,
        percent: 85,
        reclaimableBytes: 4 * 1024 * 1024,
        workspaceId: null,
    });
    assert.equal(parseStorageSummary({ state: "bogus", usedBytes: 0 }), null);

    const report = formatStorageStatusReport(status, { indent: "  ", reclaimCommand: "plurnk storage reclaim" });
    assert.match(report, /Storage: 85\.0 MiB \/ 100\.0 MiB \(85%\) \[pressure\]/u);
    assert.match(report, /Files 40\.0 MiB · Extended 10\.0 MiB · Sessions 30\.0 MiB · Other 5\.0 MiB/u);
    assert.match(report, /Reclaimable: 4\.0 MiB \(run plurnk storage reclaim\)/u);
    assert.match(report, /Workspace alpha: 50\.0 MiB \/ 60\.0 MiB \(83%\)/u);
    assert.match(report, /\[file\] data\/dump\.bin/u);

    assert.equal(
        formatStorageReclaimReport({
            reclaimedBytes: 4 * 1024 * 1024,
            bytesAfter: 81 * 1024 * 1024,
            status: { state: "pressure" },
        }),
        "Reclaimed 4.0 MiB (81.0 MiB used, state: pressure).",
    );
});

test("{§mcp-server-definition} {§contract-representations} buildMcpResourceUri and MIME taxonomy strip parameters and map media extensions", () => {
    assert.equal(resourcePath("plurnkbot://inbound/msg/1.png"), "/resources/plurnkbot%3A%2F%2Finbound%2Fmsg%2F1.png");
    assert.equal(
        buildMcpResourceUri("plurnkbot", "plurnkbot://inbound/msg/1.png"),
        "plurnkbot:///resources/plurnkbot%3A%2F%2Finbound%2Fmsg%2F1.png",
    );
    assert.throws(() => buildMcpResourceUri("Bad Alias!", "x"), RangeError);

    assert.equal(stripMimetypeParameters("Application/JSON; charset=utf-8"), "application/json");
    assert.deepEqual(classifyMimetype("application/json; charset=utf-8"), { binary: false, source: "heuristic" });
    assert.deepEqual(classifyMimetype("image/svg+xml; charset=utf-8"), { binary: false, source: "heuristic" });
    assert.deepEqual(classifyMimetype("image/png"), { binary: true, source: "heuristic" });
    assert.deepEqual(classifyWithHandler("application/octet-stream", { binary: false }), { binary: false, source: "handler" });
    assert.equal(isBinaryMimetype("audio/ogg; codecs=opus"), true);

    assert.equal(extensionForMimetype("image/jpeg; quality=90"), ".jpg");
    assert.equal(extensionForMimetype("image/svg+xml"), ".svg");
    assert.equal(extensionForMimetype("audio/mpeg"), ".mp3");
    assert.equal(extensionForMimetype("application/pdf"), ".pdf");
    assert.equal(extensionForMimetype("image/x-webp"), ".webp");

    assert.equal(mimetypeForExtension(".jpg"), "image/jpeg");
    assert.equal(mimetypeForExtension("notes/photo.PNG"), "image/png");
    assert.equal(mimetypeForExtension("voice.opus"), "audio/opus");
    assert.equal(mimetypeForExtension(".env"), null);
});

test("{§http-admission} createUnixSocketFetch streams SSE/chunked bodies, handles HEAD/204, and honors AbortSignal over AF_UNIX", async () => {
    assert.deepEqual(parseUnixSocketUrl("http+unix://%2Ftmp%2Fplurnk.sock/acp?passive=1"), {
        socketPath: "/tmp/plurnk.sock",
        origin: "http://localhost",
        path: "/acp?passive=1",
    });
    assert.equal(parseUnixSocketUrl("http://127.0.0.1:1066/acp"), null);

    const dir = mkdtempSync(join(tmpdir(), "plurnk-usock-"));
    const sockPath = join(dir, "daemon.sock");
    const server = createServer((req, res) => {
        if (req.url === "/empty") {
            res.writeHead(204);
            res.end();
            return;
        }
        if (req.url === "/echo" && req.method === "POST") {
            const chunks: Buffer[] = [];
            req.on("data", (c: Buffer) => chunks.push(c));
            req.on("end", () => {
                const payload = Buffer.concat(chunks).toString("utf8");
                res.writeHead(200, { "content-type": "application/json" });
                res.end(JSON.stringify({ method: req.method, payload }));
            });
            return;
        }
        if (req.url === "/stream") {
            res.writeHead(200, { "content-type": "text/event-stream" });
            res.write("data: one\n\n");
            setTimeout(() => {
                if (!res.destroyed) {
                    res.write("data: two\n\n");
                    res.end();
                }
            }, 15);
            return;
        }
        if (req.url === "/hang") {
            res.writeHead(200, { "content-type": "text/plain" });
            res.write("first");
            return;
        }
        res.writeHead(404);
        res.end("not found");
    });

    await new Promise<void>((resolve) => server.listen(sockPath, resolve));
    try {
        const ufetch = createUnixSocketFetch(sockPath);

        const emptyRes = await ufetch("http://localhost/empty");
        assert.equal(emptyRes.status, 204);
        assert.equal(emptyRes.body, null);

        const headRes = await ufetch("http://localhost/stream", { method: "HEAD" });
        assert.equal(headRes.status, 200);
        assert.equal(headRes.body, null);

        const echoRes = await ufetch("http://localhost/echo", {
            method: "POST",
            headers: { "content-type": "text/plain" },
            body: "hello unix",
        });
        assert.deepEqual(await echoRes.json(), { method: "POST", payload: "hello unix" });

        const streamRes = await ufetch("http://localhost/stream");
        assert.equal(await streamRes.text(), "data: one\n\ndata: two\n\n");

        const ac = new AbortController();
        const hangRes = await ufetch("http://localhost/hang", { signal: ac.signal });
        const reader = hangRes.body!.getReader();
        const firstChunk = await reader.read();
        assert.equal(new TextDecoder().decode(firstChunk.value), "first");
        const abortRead = reader.read();
        ac.abort();
        await assert.rejects(abortRead, (err: unknown) => err instanceof Error && err.name === "AbortError");
    } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
        rmSync(dir, { recursive: true, force: true });
    }
});

test("{§http-admission} packTarGzDirectory and extractTarGzStream round-trip nested UTF-8/PAX paths and reject directory traversal", async () => {
    const sandbox = mkdtempSync(join(tmpdir(), "plurnk-tar-"));
    const srcDir = join(sandbox, "src");
    const archivePath = join(sandbox, "digest.tar.gz");
    const outDir = join(sandbox, "out");
    try {
        const deepDir = join(srcDir, "sessions", "01-cafe-☕-" + "x".repeat(120));
        await mkdir(deepDir, { recursive: true });
        await writeFile(join(srcDir, "README.md"), "# Digest\nHello world\n", "utf8");
        await writeFile(join(srcDir, "empty.txt"), "", "utf8");
        const multiBlock = "line-content-0123456789\n".repeat(150);
        await writeFile(join(deepDir, "packet.md"), multiBlock, "utf8");

        await packTarGzDirectory(srcDir, archivePath);
        const extracted = await extractTarGzStream(createReadStream(archivePath), outDir);
        assert.equal(extracted.files, 3);
        assert.equal(await readFile(join(outDir, "README.md"), "utf8"), "# Digest\nHello world\n");
        assert.equal(await readFile(join(outDir, "empty.txt"), "utf8"), "");
        assert.equal(
            await readFile(join(outDir, "sessions", "01-cafe-☕-" + "x".repeat(120), "packet.md"), "utf8"),
            multiBlock,
        );

        // Craft a malicious ../escape.txt USTAR header and verify extractTarGzStream rejects it
        const badHeader = Buffer.alloc(512, 0);
        badHeader.write("../escape.txt", 0, 13, "utf8");
        badHeader.write("0000644\0", 100, 8, "ascii");
        badHeader.write("0000000\0", 108, 8, "ascii");
        badHeader.write("0000000\0", 116, 8, "ascii");
        badHeader.write("00000000001\0", 124, 12, "ascii");
        badHeader.write("00000000000\0", 136, 12, "ascii");
        badHeader.write("0", 156, 1, "ascii");
        badHeader.write("ustar\0", 257, 6, "ascii");
        badHeader.write("00", 263, 2, "ascii");
        badHeader.fill(0x20, 148, 156);
        let sum = 0;
        for (let i = 0; i < 512; i += 1) sum += badHeader[i];
        badHeader.write(sum.toString(8).padStart(6, "0") + "\0 ", 148, 8, "ascii");
        const badStream = Readable.from([Buffer.concat([badHeader, Buffer.alloc(1536, 0)])]).pipe(createGzip());
        await assert.rejects(extractTarGzStream(badStream, join(sandbox, "safe")), /escapes target directory/u);
    } finally {
        rmSync(sandbox, { recursive: true, force: true });
    }
});
