import assert from "node:assert/strict";
import test, { describe } from "node:test";
import ReadProjector from "./read-projector.ts";
import { parsePath } from "@plurnk/plurnk-parser";
import { type LineMarker } from "@plurnk/plurnk-contracts";
import { Results } from "@plurnk/plurnk-schemes";
import { Mimetypes, binaryInputMaximum, MimetypeInputLimitError } from "@plurnk/plurnk-mimetypes";

describe("read-projector.scope", () => {
const project = (marks: LineMarker["marks"], content: string) => ReadProjector.project({
    statement: {
        op: "read", target: parsePath("fixture:///entry"),
        matcher: null, body: null, headers: null, lineMarker: { marks }, aside: null,
        position: { line: 1, column: 1 },
    },
    manifest: {
        name: "fixture", category: "data", channels: { body: "text/plain" }, defaultChannel: "body",
        writableBy: [], volatile: false, modelVisible: true,
    },
    representation: { channels: { body: { content, mimetype: "text/plain", state: "static" } } },
    target: "fixture:///entry", identity: "fixture:///entry", publishesLineAnchors: false, mimetypes: new Mimetypes(),
});

for (const end of [2, 120, -1]) {
    test(`{§slicer-text-algebra}: text <0,${end}> returns content with exact recovery evidence`, async () => {
        const canonical = await project([1, end], "one\ntwo\nthree");
        const recovered = await project([0, end], "one\ntwo\nthree");
        assert.equal(recovered.status, 200);
        assert.equal(recovered.content, canonical.content);
        assert.deepEqual(recovered.range, { ...canonical.range, requested: [0, end] });
        assert.deepEqual(recovered.scopeNormalizations, [{ requested: [0, end], canonical: [1, end] }]);
        assert.equal(Results.assert(recovered), recovered);
    });
}
test("{§slicer-text-algebra}: empty text remains an empty successful read", async () => {
    const recovered = await project([0, -1], "");
    assert.equal(recovered.status, 204);
    assert.equal(recovered.content, "");
    assert.deepEqual(recovered.range?.requested, [0, -1]);
    assert.deepEqual(recovered.scopeNormalizations, [{ requested: [0, -1], canonical: [1, -1] }]);
});

for (const marks of [[0, 0], [0, -2], [0, 1, 1, 2], [1, 0, 1, 2]] satisfies LineMarker["marks"][]) {
    test(`{§slicer-text-algebra}: <${marks.join(",")}> does not guess another invalid coordinate`, async () => {
        const result = await project(marks, "one\ntwo");
        assert.equal(result.status, 416);
        assert.equal(result.scopeNormalizations, undefined);
    });
}

test("{§slicer-text-algebra}: the single <0> sentinel still selects no text", async () => {
    const result = await project([0], "one\ntwo");
    assert.equal(result.status, 204);
    assert.equal(result.content, "");
    assert.equal(result.scopeNormalizations, undefined);
});
});

describe("read-projector.native", () => {
for (const mimetype of ["image/png", "application/pdf", "audio/wav"]) {
    test(`{§mimetype-binary-input} ${mimetype} native snapshot checks the binary ceiling before loading bytes`, async () => {
        const maximumBytes = binaryInputMaximum();
        let reads = 0;
        await assert.rejects(ReadProjector.project({
            statement: {
                op: "read", target: parsePath("fixture:///entry"), matcher: null, body: null, headers: null,
                lineMarker: null, aside: null, position: { line: 1, column: 1 },
            },
            manifest: { name: "fixture", category: "data", channels: {}, defaultChannel: "body", writableBy: [], volatile: false, modelVisible: true },
            publishesLineAnchors: false, target: "fixture:///entry", identity: "fixture:///entry", mimetypes: undefined,
            representation: { channels: { body: { content: "", mimetype, state: "static" } } },
            bytes: { size: async () => maximumBytes + 1, read: async () => { reads += 1; throw new Error("The oversized source was read"); } },
        }), (error: unknown) => {
            assert.ok(error instanceof MimetypeInputLimitError);
            assert.equal(error.mimetype, mimetype);
            assert.equal(error.observedBytes, maximumBytes + 1);
            assert.equal(error.maximumBytes, maximumBytes);
            return true;
        });
        assert.equal(reads, 0);
    });
}

test("{§binary-parity} {§tokenomics} default-channel binary READ projects concise summary without reading disk bytes, and #bytes returns 404 channel-not-found (#1898)", async () => {
    const maximumBytes = binaryInputMaximum();
    const mimetypes = new Mimetypes();
    await mimetypes.ready();
    let reads = 0;
    const hugeSource = {
        size: async () => maximumBytes + 64,
        read: async () => {
            reads += 1;
            throw new Error("default binary READ must not touch ByteSource.read");
        },
    };
    const manifest = {
        name: "file",
        category: "data" as const,
        channels: { readable: "text/markdown" },
        defaultChannel: "body",
        writableBy: [],
        volatile: false,
        modelVisible: true,
    };
    const representation = {
        channels: { body: { content: "", mimetype: "application/gzip", state: "static" as const } },
    };

    const defaultSummary = await ReadProjector.project({
        statement: {
            op: "read", target: parsePath("vendor/archive.tar.gz"), matcher: null, body: null, headers: null,
            lineMarker: { marks: [1, -1] }, aside: null, position: { line: 1, column: 1 },
        },
        manifest,
        publishesLineAnchors: false,
        target: "vendor/archive.tar.gz",
        identity: "vendor/archive.tar.gz",
        mimetypes,
        representation,
        bytes: hugeSource,
    });
    assert.equal(defaultSummary.status, 200);
    assert.equal(defaultSummary.content, `application/gzip, ${maximumBytes + 64} bytes`);
    assert.equal(defaultSummary.mimetype, "text/markdown");
    assert.equal(defaultSummary.sourceMimetype, "application/gzip");
    assert.equal(reads, 0, "default-channel binary summary reads only size(), never disk bytes");

    const missingBytesChannel = await ReadProjector.project({
        statement: {
            op: "read", target: parsePath("vendor/archive.tar.gz#bytes"), matcher: null, body: null, headers: null,
            lineMarker: { marks: [1, 4] }, aside: null, position: { line: 1, column: 1 },
        },
        manifest,
        publishesLineAnchors: false,
        target: "vendor/archive.tar.gz",
        identity: "vendor/archive.tar.gz#bytes",
        mimetypes,
        representation,
        bytes: hugeSource,
    });
    assert.equal(missingBytesChannel.status, 404);
    assert.equal(missingBytesChannel.problem?.type, "https://problems.plurnk.xyz/scheme/file/channel-not-found");
    assert.equal(reads, 0);
});
});
