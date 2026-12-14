// {§observability-boundary} — Runtime-neutral W3C Trace Context Level 1 (`traceparent` / `tracestate`)
// validation and extraction across HTTP/WebSocket headers and JSON-RPC `_meta` envelopes.
// Malformed telemetry values return `null`/`undefined` per W3C Trace Context §3.2 so bad headers never fail product requests.

export interface TraceContextCarrier {
    readonly traceparent: string;
    readonly tracestate?: string;
}

export interface ParsedTraceparent {
    readonly version: string;
    readonly traceId: string;
    readonly spanId: string;
    readonly traceFlags: number;
    readonly canonical: string;
}

const ZERO_TRACE_ID = "00000000000000000000000000000000";
const ZERO_SPAN_ID = "0000000000000000";
const TRACEPARENT_PATTERN = /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})(?:-(.+))?$/u;

// W3C Trace Context §3.3.1.2: simple key `[a-z][a-z0-9_\-*/]{0,255}` or multi-tenant `[a-z0-9][a-z0-9_\-*/]{0,240}@[a-z][a-z0-9_\-*/]{0,13}`.
const TRACESTATE_SIMPLE_KEY = /^[a-z][a-z0-9_\-*/]{0,255}$/u;
const TRACESTATE_TENANT_KEY = /^[a-z0-9][a-z0-9_\-*/]{0,240}@[a-z][a-z0-9_\-*/]{0,13}$/u;
// Value: up to 256 printable ASCII `0x20..0x7E` excluding `,` (`0x2C`) and `=` (`0x3D`), ending with non-space `0x21..0x7E` (excluding `,` and `=`).
const TRACESTATE_VALUE = /^[\x20-\x2b\x2d-\x3c\x3e-\x7e]{0,255}[\x21-\x2b\x2d-\x3c\x3e-\x7e]$/u;
const MAX_TRACESTATE_MEMBERS = 32;
const MAX_TRACESTATE_CHARS = 512;

const readHeaderOrMetaString = (
    source: TraceContextCarrier | Readonly<Record<string, unknown>>,
    lowerKey: string,
): string | undefined => {
    for (const [key, value] of Object.entries(source)) {
        if (key.toLowerCase() !== lowerKey) continue;
        if (typeof value === "string") return value;
        if (Array.isArray(value)) {
            const joined = value.filter((item): item is string => typeof item === "string").join(",");
            return joined.length > 0 ? joined : undefined;
        }
    }
    return undefined;
};

export const parseW3cTraceparent = (raw: unknown): ParsedTraceparent | null => {
    if (typeof raw !== "string") return null;
    const trimmed = raw.trim();
    const match = TRACEPARENT_PATTERN.exec(trimmed);
    if (match === null) return null;
    const [, version, traceId, spanId, flagsHex, extra] = match;
    if (version === undefined || traceId === undefined || spanId === undefined || flagsHex === undefined) {
        return null;
    }
    if (version === "ff") return null;
    if (version === "00" && extra !== undefined) return null;
    if (traceId === ZERO_TRACE_ID || spanId === ZERO_SPAN_ID) return null;
    const traceFlags = Number.parseInt(flagsHex, 16);
    return {
        version,
        traceId,
        spanId,
        traceFlags,
        canonical: `00-${traceId}-${spanId}-${flagsHex}`,
    };
};

export const sanitizeW3cTracestate = (raw: unknown): string | undefined => {
    if (typeof raw !== "string") return undefined;
    const trimmed = raw.trim();
    if (trimmed.length === 0) return undefined;
    const members: string[] = [];
    const seenKeys = new Set<string>();
    for (const part of trimmed.split(",")) {
        const item = part.trim();
        if (item.length === 0) continue;
        const eq = item.indexOf("=");
        if (eq <= 0) return undefined;
        const key = item.slice(0, eq);
        const val = item.slice(eq + 1);
        if (!TRACESTATE_SIMPLE_KEY.test(key) && !TRACESTATE_TENANT_KEY.test(key)) return undefined;
        if (!TRACESTATE_VALUE.test(val)) return undefined;
        if (seenKeys.has(key)) return undefined;
        seenKeys.add(key);
        members.push(`${key}=${val}`);
        if (members.length > MAX_TRACESTATE_MEMBERS) break;
    }
    while (members.length > MAX_TRACESTATE_MEMBERS || members.join(",").length > MAX_TRACESTATE_CHARS) {
        members.pop();
    }
    return members.length > 0 ? members.join(",") : undefined;
};

export const extractW3cTraceContext = (
    ...sources: ReadonlyArray<TraceContextCarrier | Readonly<Record<string, unknown>> | null | undefined>
): TraceContextCarrier | undefined => {
    for (const source of sources) {
        if (source === null || source === undefined) continue;
        if ("traceparent" in source && typeof source.traceparent === "string") {
            const parsedDirect = parseW3cTraceparent(source.traceparent);
            if (parsedDirect !== null) {
                const tracestate = sanitizeW3cTracestate(
                    typeof source.tracestate === "string"
                        ? source.tracestate
                        : readHeaderOrMetaString(source, "tracestate"),
                );
                return {
                    traceparent: parsedDirect.canonical,
                    ...(tracestate !== undefined ? { tracestate } : {}),
                };
            }
            continue;
        }
        const rawParent = readHeaderOrMetaString(source, "traceparent");
        if (rawParent === undefined) continue;
        const parsed = parseW3cTraceparent(rawParent);
        if (parsed === null) continue;
        const tracestate = sanitizeW3cTracestate(readHeaderOrMetaString(source, "tracestate"));
        return {
            traceparent: parsed.canonical,
            ...(tracestate !== undefined ? { tracestate } : {}),
        };
    }
    return undefined;
};
