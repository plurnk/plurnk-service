// {§otel-module} — the module's default and configured behaviour. Each test file runs
// in its own process, so the one-per-process SDK registration stays isolated here.

import test from "node:test";
import assert from "node:assert/strict";
import { context, propagation, trace, metrics } from "@opentelemetry/api";
import { MeterProvider } from "@opentelemetry/sdk-metrics";
import Module from "./Module.ts";

const tracer = () => trace.getTracer("plurnk.service");

const quietly = async <T>(body: () => Promise<T>): Promise<T> => {
    const dir = console.dir.bind(console);
    console.dir = (): void => {};
    try { return await body(); } finally { console.dir = dir; }
};

test("{§otel-module} an unconfigured module registers nothing: no SDK loads and spans do not record", async () => {
    const module = Module.init({});
    assert.equal(module.selection, null, "no exporter named → nothing to register");
    await module.setup();
    assert.equal(module.registered, false);
    const span = tracer().startSpan("probe");
    assert.equal(span.isRecording(), false, "without a registered SDK, spans are the API's no-ops");
    span.end();
    await module.stop();
});

test("{§otel-module} OTEL_SDK_DISABLED keeps the no-op API even with exporters named", async () => {
    const module = Module.init({ OTEL_SDK_DISABLED: "TRUE", OTEL_TRACES_EXPORTER: "console" });
    assert.equal(module.selection, null);
    await module.setup();
    assert.equal(tracer().startSpan("probe").isRecording(), false);
});

test("{§otel-module} exporter names `none` select nothing", () => {
    assert.equal(Module.init({ OTEL_TRACES_EXPORTER: "none", OTEL_METRICS_EXPORTER: "none" }).selection, null);
});

test("{§otel-module} an unsupported exporter name is contained, names its variable, and registers nothing", async () => {
    const module = Module.init({ OTEL_TRACES_EXPORTER: "otlp,jager" });
    assert.equal(module.contained?.length, 1);
    assert.equal(module.contained?.[0].key, "OTEL_TRACES_EXPORTER");
    assert.match(module.contained?.[0].message ?? "", /unsupported OTEL_TRACES_EXPORTER value "jager"/);
    assert.equal(module.selection, null);
    await module.setup();
    assert.equal(module.registered, false);
    assert.equal(tracer().startSpan("probe").isRecording(), false);
});

test("{§otel-module} a configured console trace exporter registers a recording provider that exports spans under the service name", async () => {
    const module = Module.init({ OTEL_TRACES_EXPORTER: "console", OTEL_METRICS_EXPORTER: "none", OTEL_SERVICE_NAME: "otel-test" });
    assert.deepEqual(module.selection, { traces: ["console"], metrics: [], serviceName: "otel-test" });
    // ConsoleSpanExporter emits through console.dir; capture the synchronous SimpleSpanProcessor export around the span.
    const printed: string[] = [];
    const dir = console.dir.bind(console);
    console.dir = (obj: unknown): void => { printed.push(JSON.stringify(obj)); };
    try {
        await module.setup();
        assert.equal(module.registered, true);
        const span = tracer().startSpan("otel-probe-span");
        assert.equal(span.isRecording(), true, "the registered tracer records");
        const injected: Record<string, string> = {};
        propagation.inject(trace.setSpan(context.active(), span), injected);
        assert.match(injected.traceparent ?? "", /^00-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$/, "W3C propagator is registered");
        span.end();
        await new Promise((resolve) => setTimeout(resolve, 10));
        assert.ok(printed.join("\n").includes('"otel-probe-span"'), "the exported span reaches the configured console exporter");
        assert.ok(printed.join("\n").includes('"otel-test"'), "the service name resource is exported");
    } finally {
        console.dir = dir;
        await module.stop();
    }
    // {§otel-module} Stopped: the globals are released and spans are no-ops again; a second stop is a no-op.
    assert.equal(module.registered, false);
    assert.equal(tracer().startSpan("after").isRecording(), false, "stop released the tracer provider");
    await module.stop();
});

test("{§otel-module} an empty OTEL_SERVICE_NAME uses the daemon's service name", async () => {
    const module = Module.init({ OTEL_TRACES_EXPORTER: "console", OTEL_SERVICE_NAME: "  " });
    assert.equal(module.selection?.serviceName, "plurnk-service");
    const printed: string[] = [];
    const dir = console.dir.bind(console);
    console.dir = (obj: unknown): void => { printed.push(JSON.stringify(obj)); };
    try {
        await module.setup();
        tracer().startSpan("default-service-name").end();
        await new Promise((resolve) => setTimeout(resolve, 10));
        assert.ok(printed.join("\n").includes('"plurnk-service"'));
    } finally {
        console.dir = dir;
        await module.stop();
    }
});

test("{§otel-module} a traces-only selection never registers a meter provider", async () => {
    const module = Module.init({ OTEL_TRACES_EXPORTER: "console", OTEL_METRICS_EXPORTER: "none" });
    await quietly(async () => {
        await module.setup();
        try {
            assert.equal(tracer().startSpan("probe").isRecording(), true, "the SDK replaced the no-op tracer provider");
            assert.equal(metrics.getMeterProvider().constructor.name, "NoopMeterProvider", "no metric reader was configured");
        } finally {
            await module.stop();
        }
    });
});

test("{§otel-module} a metrics-only selection registers no tracer provider", async () => {
    const module = Module.init({ OTEL_TRACES_EXPORTER: "none", OTEL_METRICS_EXPORTER: "console" });
    await module.setup();
    try {
        assert.equal(tracer().startSpan("probe").isRecording(), false);
        assert.ok(metrics.getMeterProvider() instanceof MeterProvider, "the SDK replaced the no-op meter provider");
    } finally {
        await module.stop();
    }
});

test("{§otel-module} a setup that finds a provider another owner registered fails, and leaves nothing behind", async () => {
    const first = Module.init({ OTEL_TRACES_EXPORTER: "console" });
    const second = Module.init({ OTEL_TRACES_EXPORTER: "console" });
    await quietly(async () => {
        await first.setup();
        try {
            await assert.rejects(second.setup(), /already registered/);
            assert.equal(second.registered, false);
            assert.equal(tracer().startSpan("still").isRecording(), true, "the first owner's registration stands");
        } finally {
            await first.stop();
        }
    });
});

test("{§otel-module} OTEL_RESOURCE_ATTRIBUTES merges onto defaultResource() and obeys OTEL_SERVICE_NAME precedence", async () => {
    const fromResourceAttrs = Module.init({
        OTEL_METRICS_EXPORTER: "console",
        OTEL_RESOURCE_ATTRIBUTES: "service.name=from-attrs,deployment.environment.name=staging,custom.tag=a%2Cb%3Dc",
    });
    assert.equal(fromResourceAttrs.selection?.serviceName, "from-attrs");
    await quietly(async () => {
        await fromResourceAttrs.setup();
        try {
            const provider = metrics.getMeterProvider();
            assert.ok(provider instanceof MeterProvider);
            const meter = provider.getMeter("resource-probe");
            meter.createCounter("probe.counter").add(1);
            const exportedAttrs = (provider as unknown as { _sharedState?: { resource?: { attributes?: Record<string, unknown> } } })
                ._sharedState?.resource?.attributes;
            assert.ok(exportedAttrs !== undefined, "MeterProvider holds the merged Resource attributes");
            assert.equal(exportedAttrs["service.name"], "from-attrs");
            assert.equal(exportedAttrs["deployment.environment.name"], "staging");
            assert.equal(exportedAttrs["custom.tag"], "a,b=c");
            assert.equal(exportedAttrs["telemetry.sdk.language"], "nodejs");
        } finally {
            await fromResourceAttrs.stop();
        }
    });

    const explicitOverride = Module.init({
        OTEL_TRACES_EXPORTER: "console",
        OTEL_SERVICE_NAME: "explicit-service",
        OTEL_RESOURCE_ATTRIBUTES: "service.name=from-attrs,deployment.environment.name=production",
    });
    assert.equal(explicitOverride.selection?.serviceName, "explicit-service");
    const printed: string[] = [];
    const dir = console.dir.bind(console);
    console.dir = (obj: unknown): void => { printed.push(JSON.stringify(obj)); };
    try {
        await explicitOverride.setup();
        tracer().startSpan("resource-precedence-probe").end();
        await new Promise((resolve) => setTimeout(resolve, 10));
        const output = printed.join("\n");
        assert.ok(output.includes('"explicit-service"'), "OTEL_SERVICE_NAME overrides service.name in OTEL_RESOURCE_ATTRIBUTES");
        assert.ok(!output.includes('"from-attrs"'), "overridden service.name from OTEL_RESOURCE_ATTRIBUTES is replaced");
    } finally {
        console.dir = dir;
        await explicitOverride.stop();
    }

    const malformed = Module.init({
        OTEL_TRACES_EXPORTER: "console",
        OTEL_RESOURCE_ATTRIBUTES: "invalid_entry_without_equals,service.name=discarded",
    });
    assert.equal(malformed.selection?.serviceName, "plurnk-service", "malformed OTEL_RESOURCE_ATTRIBUTES discards all entries per OTel spec");
});
