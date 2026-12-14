import assert from "node:assert/strict";
import test from "node:test";
import {
    extractW3cTraceContext,
    parseW3cTraceparent,
    sanitizeW3cTracestate,
} from "./TraceContext.ts";

test("{§whitespace-contract} W3C traceparent and tracestate validation honors Level 1 grammar and priority extraction", () => {
    const valid = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";
    const parsed = parseW3cTraceparent(`  ${valid}  `);
    assert.deepEqual(parsed, {
        version: "00",
        traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
        spanId: "00f067aa0ba902b7",
        traceFlags: 1,
        canonical: valid,
    });

    // Future version 01..fe with trailing fields normalizes to canonical 00-*
    const future = parseW3cTraceparent("01-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01-extra");
    assert.equal(future?.canonical, valid);

    // Reject uppercase hex, version ff, version 00 with extra fields, and all-zero IDs
    assert.equal(parseW3cTraceparent("00-4BF92F3577B34DA6A3CE929D0E0E4736-00f067aa0ba902b7-01"), null);
    assert.equal(parseW3cTraceparent("ff-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01"), null);
    assert.equal(parseW3cTraceparent("00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01-extra"), null);
    assert.equal(parseW3cTraceparent("00-00000000000000000000000000000000-00f067aa0ba902b7-01"), null);
    assert.equal(parseW3cTraceparent("00-4bf92f3577b34da6a3ce929d0e0e4736-0000000000000000-01"), null);

    // Tracestate sanitization
    assert.equal(
        sanitizeW3cTracestate("  congo=t61rcWkgMzE , 1a@rojo=00f067aa0ba902b7 "),
        "congo=t61rcWkgMzE,1a@rojo=00f067aa0ba902b7",
    );
    assert.equal(sanitizeW3cTracestate("InvalidKey=1"), undefined);
    assert.equal(sanitizeW3cTracestate("dup=1,dup=2"), undefined);

    // Priority extraction: RPC _meta overrides HTTP headers; malformed _meta falls back cleanly to valid HTTP header
    const fromMeta = extractW3cTraceContext(
        { traceparent: "00-11111111111111111111111111111111-2222222222222222-01", tracestate: "vendor=meta" },
        { Traceparent: valid, Tracestate: "vendor=http" },
    );
    assert.deepEqual(fromMeta, {
        traceparent: "00-11111111111111111111111111111111-2222222222222222-01",
        tracestate: "vendor=meta",
    });

    const fallbackToHeaders = extractW3cTraceContext(
        { traceparent: "malformed" },
        { Traceparent: valid, Tracestate: ["a=1", "b=2"] },
    );
    assert.deepEqual(fallbackToHeaders, {
        traceparent: valid,
        tracestate: "a=1,b=2",
    });
});
