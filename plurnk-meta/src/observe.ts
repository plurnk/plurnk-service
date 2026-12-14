import { AsyncLocalStorage } from "node:async_hooks";
import {
    context,
    ROOT_CONTEXT,
    SpanStatusCode,
    trace,
    type Context,
    type Span,
    type SpanContext,
    type SpanOptions,
    type TextMapGetter,
    type TextMapPropagator,
    type TextMapSetter,
    type TraceState,
    type Tracer,
} from "@opentelemetry/api";

// {§observed-span} — redaction-first span helpers and W3C Trace Context propagation shared by every
// instrumented package. Callers pass identifiers, counts and statuses only; string values are length-capped
// as a backstop, and a failure marks the span ERROR with the error's class name, never its message.

const MAX_STRING_LENGTH = 300;
const ZERO_TRACE_ID = "00000000000000000000000000000000";
const ZERO_SPAN_ID = "0000000000000000";
const TRACEPARENT_PATTERN = /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})(?:-(.+))?$/u;
const TRACESTATE_SIMPLE_KEY = /^[a-z][a-z0-9_\-*/]{0,255}$/u;
const TRACESTATE_TENANT_KEY = /^[a-z0-9][a-z0-9_\-*/]{0,240}@[a-z][a-z0-9_\-*/]{0,13}$/u;
const TRACESTATE_VALUE = /^[\x20-\x2b\x2d-\x3c\x3e-\x7e]{0,255}[\x21-\x2b\x2d-\x3c\x3e-\x7e]$/u;

const sanitizeTracestate = (raw: string | undefined): string | undefined => {
    if (raw === undefined) return undefined;
    const trimmed = raw.trim();
    if (trimmed.length === 0) return undefined;
    const members: string[] = [];
    const seen = new Set<string>();
    for (const part of trimmed.split(",")) {
        const item = part.trim();
        if (item.length === 0) continue;
        const eq = item.indexOf("=");
        if (eq <= 0) return undefined;
        const key = item.slice(0, eq);
        const val = item.slice(eq + 1);
        if (!TRACESTATE_SIMPLE_KEY.test(key) && !TRACESTATE_TENANT_KEY.test(key)) return undefined;
        if (!TRACESTATE_VALUE.test(val) || seen.has(key)) return undefined;
        seen.add(key);
        members.push(`${key}=${val}`);
        if (members.length > 32) break;
    }
    while (members.length > 32 || members.join(",").length > 512) members.pop();
    return members.length > 0 ? members.join(",") : undefined;
};

class W3cTraceState implements TraceState {
    readonly #entries: ReadonlyArray<readonly [string, string]>;

    constructor(entries: ReadonlyArray<readonly [string, string]>) {
        this.#entries = entries;
    }

    static parse(raw: string): W3cTraceState {
        const entries: Array<readonly [string, string]> = [];
        for (const member of raw.split(",")) {
            const eq = member.indexOf("=");
            if (eq > 0) entries.push([member.slice(0, eq), member.slice(eq + 1)]);
        }
        return new W3cTraceState(entries);
    }

    get(key: string): string | undefined {
        return this.#entries.find(([k]) => k === key)?.[1];
    }

    set(key: string, value: string): TraceState {
        if ((!TRACESTATE_SIMPLE_KEY.test(key) && !TRACESTATE_TENANT_KEY.test(key)) || !TRACESTATE_VALUE.test(value)) {
            return this;
        }
        const rest = this.#entries.filter(([k]) => k !== key);
        const next = [[key, value] as const, ...rest];
        const clean = sanitizeTracestate(next.map(([k, v]) => `${k}=${v}`).join(","));
        return clean === undefined ? new W3cTraceState([]) : W3cTraceState.parse(clean);
    }

    unset(key: string): TraceState {
        return new W3cTraceState(this.#entries.filter(([k]) => k !== key));
    }

    serialize(): string {
        return this.#entries.map(([k, v]) => `${k}=${v}`).join(",");
    }
}

export const spanContextFromCarrier = (
    carrier: { readonly traceparent?: string; readonly tracestate?: string } | null | undefined,
): SpanContext | null => {
    const raw = carrier?.traceparent;
    if (typeof raw !== "string") return null;
    const match = TRACEPARENT_PATTERN.exec(raw.trim());
    if (match === null) return null;
    const [, version, traceId, spanId, flagsHex, extra] = match;
    if (version === undefined || traceId === undefined || spanId === undefined || flagsHex === undefined) {
        return null;
    }
    if (version === "ff" || (version === "00" && extra !== undefined)) return null;
    if (traceId === ZERO_TRACE_ID || spanId === ZERO_SPAN_ID) return null;
    const cleanState = sanitizeTracestate(carrier?.tracestate);
    return {
        traceId,
        spanId,
        traceFlags: Number.parseInt(flagsHex, 16),
        isRemote: true,
        ...(cleanState !== undefined ? { traceState: W3cTraceState.parse(cleanState) } : {}),
    };
};

const passthroughTraceStorage = new AsyncLocalStorage<Context>();

export const activeTraceContext = (
    ctx?: Context,
): { readonly traceparent: string; readonly tracestate?: string } | undefined => {
    const target = ctx ?? context.active();
    const span =
        trace.getSpan(target) ??
        (ctx === undefined ? trace.getSpan(passthroughTraceStorage.getStore() ?? target) : undefined);
    const sc = span?.spanContext();
    if (sc === undefined || !trace.isSpanContextValid(sc)) return undefined;
    const flagsHex = (sc.traceFlags & 0xff).toString(16).padStart(2, "0");
    const serializedState = sanitizeTracestate(sc.traceState?.serialize());
    return {
        traceparent: `00-${sc.traceId}-${sc.spanId}-${flagsHex}`,
        ...(serializedState !== undefined ? { tracestate: serializedState } : {}),
    };
};

export const withRootTraceContext = <T>(fn: () => T): T =>
    passthroughTraceStorage.run(ROOT_CONTEXT, () => context.with(ROOT_CONTEXT, fn));

export const withRemoteTraceParent = <T>(
    carrier: { readonly traceparent?: string; readonly tracestate?: string } | null | undefined,
    fn: () => T,
): T => {
    const sc = spanContextFromCarrier(carrier);
    if (sc === null) return withRootTraceContext(fn);
    const next = trace.setSpanContext(ROOT_CONTEXT, sc);
    return passthroughTraceStorage.run(next, () => context.with(next, fn));
};

export class W3cTraceContextPropagator implements TextMapPropagator {
    inject(ctx: Context, carrier: unknown, setter: TextMapSetter): void {
        const active = activeTraceContext(ctx);
        if (active === undefined) return;
        setter.set(carrier, "traceparent", active.traceparent);
        if (active.tracestate !== undefined) {
            setter.set(carrier, "tracestate", active.tracestate);
        }
    }

    extract(ctx: Context, carrier: unknown, getter: TextMapGetter): Context {
        const rawParent = getter.get(carrier, "traceparent");
        const traceparent = Array.isArray(rawParent) ? rawParent[0] : rawParent;
        if (typeof traceparent !== "string") return ctx;
        const rawState = getter.get(carrier, "tracestate");
        const tracestate = Array.isArray(rawState) ? rawState.join(",") : rawState;
        const sc = spanContextFromCarrier({
            traceparent,
            ...(typeof tracestate === "string" ? { tracestate } : {}),
        });
        return sc === null ? ctx : trace.setSpanContext(ctx, sc);
    }

    fields(): string[] {
        return ["traceparent", "tracestate"];
    }
}

const errorType = (error: unknown): string => {
    const name = error instanceof Error ? error.constructor.name : typeof error;
    return name.length <= MAX_STRING_LENGTH ? name : name.slice(0, MAX_STRING_LENGTH);
};

const sanitize = (attributes: Record<string, unknown>): Record<string, string | number | boolean> => {
    const out: Record<string, string | number | boolean> = {};
    for (const [key, value] of Object.entries(attributes)) {
        if (value === undefined) continue;
        if (typeof value === "string") {
            out[key] = value.length <= MAX_STRING_LENGTH ? value : value.slice(0, MAX_STRING_LENGTH);
        } else if (typeof value === "number" || typeof value === "boolean") {
            out[key] = value;
        }
    }
    return out;
};

const spanOptions = (attributes: Record<string, unknown>, options?: SpanOptions): SpanOptions => ({
    ...options,
    attributes: {
        ...sanitize(attributes),
        ...(options?.attributes === undefined ? {} : sanitize(options.attributes)),
    },
});

const failed = (span: Span, error: unknown): void => {
    span.setAttribute("error.type", errorType(error));
    span.setStatus({ code: SpanStatusCode.ERROR });
};

export const observed = async <T>(
    tracer: Tracer,
    name: string,
    attributes: Record<string, unknown>,
    fn: (span: Span) => Promise<T>,
    options?: SpanOptions,
): Promise<T> => {
    const span = tracer.startSpan(name, spanOptions(attributes, options));
    try {
        return await context.with(trace.setSpan(context.active(), span), () => fn(span));
    } catch (error) {
        failed(span, error);
        throw error;
    } finally {
        span.end();
    }
};

export const observedSync = <T>(
    tracer: Tracer,
    name: string,
    attributes: Record<string, unknown>,
    fn: (span: Span) => T,
    options?: SpanOptions,
): T => {
    const span = tracer.startSpan(name, spanOptions(attributes, options));
    try {
        return fn(span);
    } catch (error) {
        failed(span, error);
        throw error;
    } finally {
        span.end();
    }
};
