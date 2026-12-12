import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import Audio from "./Audio.ts";
import { wav } from "../test/wav.ts";

for (const mimetype of ["audio/wav", "audio/x-wav", "audio/vnd.wave"]) {
    test(`{§mimetype-audio} {§mimetype-binary-input} ${mimetype} has duration facts and a compact readable projection`, async () => {
        const handler = new Audio({ mimetype, glyph: "🎵", extensions: [] });
        const bytes = wav();
        await handler.validate(bytes);
        const facts = await handler.facts(bytes);
        assert.deepEqual(facts, { format: "WAVE", duration: 1, bytes: bytes.length });
        assert.strictEqual(await handler.deepJson(bytes), facts);
        assert.equal(await handler.content(bytes), `WAVE audio, 1 s, ${bytes.length} bytes`);
        assert.equal(await handler.summary(bytes), await handler.content(bytes));
    });
}

test("{§mimetype-binary-input} invalid bytes and text are not presented as native audio", async () => {
    const handler = new Audio({ mimetype: "audio/wav", glyph: "🎵", extensions: [] });
    await assert.rejects(handler.validate("not binary"), /Uint8Array/u);
    await assert.rejects(handler.validate(new TextEncoder().encode("not an audio container")), { name: "SyntaxError", message: "No audio track identified in the source bytes." });
});

test("{§mimetype-audio} {§mimetype-binary-input} short complete MPEG frames measure exact duration and FLAC total_samples=0 preserves null duration", async () => {
    const mpegBytes = Buffer.alloc(417 * 3);
    for (let offset = 0; offset < mpegBytes.length; offset += 417) mpegBytes.set([0xff, 0xfb, 0x90, 0x64], offset);
    const mpegHandler = new Audio({ mimetype: "audio/mpeg", glyph: "🎵", extensions: [] });
    const expectedMpegDuration = (3 * 1152) / 44_100;
    assert.deepEqual(await mpegHandler.facts(mpegBytes), {
        format: "MPEG",
        duration: expectedMpegDuration,
        bytes: 1251,
    });
    assert.equal(await mpegHandler.content(mpegBytes), `MPEG audio, ${expectedMpegDuration} s, 1251 bytes`);

    // RFC 9639 §8.2: FLAC STREAMINFO with 36-bit total_samples = 0 indicates unknown stream duration.
    const flacBytes = Buffer.alloc(42);
    flacBytes.write("fLaC", 0, "ascii");
    flacBytes[4] = 0x80; // last-metadata-block = 1, type = 0 (STREAMINFO)
    flacBytes.writeUIntBE(34, 5, 3);
    flacBytes.writeUInt16BE(4096, 8);
    flacBytes.writeUInt16BE(4096, 10);
    flacBytes[18] = 0x0a;
    flacBytes[19] = 0xc4;
    flacBytes[20] = (0x4 << 4) | (1 << 1); // 44100 Hz, 2 channels, 16-bit PCM, total_samples = 0
    flacBytes[21] = 0xf0;
    const flacHandler = new Audio({ mimetype: "audio/flac", glyph: "🎵", extensions: [] });
    assert.deepEqual(await flacHandler.facts(flacBytes), { format: "FLAC", duration: null, bytes: 42 });
    assert.equal(await flacHandler.content(flacBytes), "FLAC audio, 42 bytes");
});

test("{§mimetype-binary-input} loading the handler does not load the media parser", () => {
    execFileSync(process.execPath, ["--conditions=plurnk-dev", "--input-type=module", "-e", `
        import assert from "node:assert/strict";
        import { registerHooks } from "node:module";
        let parserLoaded = false;
        registerHooks({ load(url, context, next) {
            if (url.includes("/music-metadata/")) parserLoaded = true;
            return next(url, context);
        } });
        const { default: Audio } = await import(${JSON.stringify(new URL("./Audio.ts", import.meta.url).href)});
        const audio = new Audio({ mimetype: "audio/wav", glyph: "", extensions: [] });
        assert.equal(parserLoaded, false);
        await assert.rejects(audio.validate(new Uint8Array(20)));
        assert.equal(parserLoaded, true);
    `], { stdio: "pipe" });
});
