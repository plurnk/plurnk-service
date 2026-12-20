import assert from "node:assert/strict";
import test from "node:test";
import {
    extractMultiChoices,
    extractPrimaryType,
    extractSingleChoices,
    extractTitledConstChoices,
    formatBytes,
    formatStorageReclaimReport,
    formatStorageStatusReport,
    isClientConfigAllowlistWritable,
    isValidClientConfigSelector,
    matchesClientConfigAllowlist,
    parseClientConfigAllowlist,
    parseElicitationSchema,
    parseStorageSummary,
    resolveLocalSchemaRef,
} from "./index.ts";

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

test("{§provider-request-accounting} {§contract-representations} parseElicitationSchema extracts scalar, $ref, enum, oneOf/anyOf, and multi-select fields", () => {
    const schema = {
        type: "object",
        required: ["env", "tags"],
        $defs: {
            PortNumber: {
                type: "integer",
                title: "Port",
                minimum: 1,
                maximum: 65535,
                default: 8080,
            },
        },
        properties: {
            name: {
                type: ["string", "null"],
                title: "Service Name",
                description: "Human label",
                minLength: 1,
                maxLength: 64,
            },
            port: {
                $ref: "#/$defs/PortNumber",
            },
            ratio: {
                type: "number",
                minimum: 0,
                maximum: 1,
            },
            confirm: {
                type: "boolean",
                default: true,
            },
            env: {
                type: "string",
                oneOf: [
                    { const: "staging", title: "Staging", description: "Canary tier" },
                    { const: "prod", title: "Production" },
                ],
            },
            tier: {
                type: "string",
                enum: ["free", "pro"],
                enumNames: ["Free Tier", "Pro Tier"],
            },
            tags: {
                type: "array",
                items: {
                    anyOf: [
                        { const: "gpu", title: "GPU" },
                        { const: "arm64", title: "ARM64" },
                    ],
                },
            },
            flags: {
                type: "array",
                items: {
                    type: "string",
                    enum: ["fast", "safe"],
                    enumNames: ["Fast", "Safe"],
                },
            },
        },
    };

    const parsed = parseElicitationSchema(schema);
    assert.ok(parsed !== null);
    assert.equal(parsed.fields.length, 8);

    assert.deepEqual(parsed.fields[0], {
        name: "name",
        title: "Service Name",
        description: "Human label",
        required: false,
        kind: "string",
        minLength: 1,
        maxLength: 64,
    });
    assert.deepEqual(parsed.fields[1], {
        name: "port",
        title: "Port",
        required: false,
        kind: "integer",
        defaultValue: 8080,
        minimum: 1,
        maximum: 65535,
    });
    assert.equal(parsed.fields[2]?.kind, "number");
    assert.equal(parsed.fields[3]?.kind, "boolean");
    assert.deepEqual(parsed.fields[4], {
        name: "env",
        title: "env",
        required: true,
        kind: "single-select",
        choices: [
            { value: "staging", label: "Staging — Canary tier" },
            { value: "prod", label: "Production" },
        ],
    });
    assert.deepEqual(parsed.fields[5]?.choices, [
        { value: "free", label: "Free Tier" },
        { value: "pro", label: "Pro Tier" },
    ]);
    assert.deepEqual(parsed.fields[6], {
        name: "tags",
        title: "tags",
        required: true,
        kind: "multi-select",
        choices: [
            { value: "gpu", label: "GPU" },
            { value: "arm64", label: "ARM64" },
        ],
    });
    assert.deepEqual(parsed.fields[7]?.choices, [
        { value: "fast", label: "Fast" },
        { value: "safe", label: "Safe" },
    ]);

    assert.equal(parseElicitationSchema(null), null);
    assert.equal(parseElicitationSchema({ properties: { bad: { type: "object" } } }), null);
    assert.equal(extractTitledConstChoices([]), null);
    assert.equal(extractSingleChoices({ enum: [] }), null);
    assert.equal(extractMultiChoices({ type: "string" }), null);
    assert.equal(extractPrimaryType({ anyOf: [{ type: "null" }, { type: "boolean" }] }), "boolean");
    assert.deepEqual(resolveLocalSchemaRef({ type: "string" }, null), { type: "string" });
});

test("{§contract-representations} {§operator-config-precedence} client config allowlist helpers enforce negation precedence and fail-closed defaults", () => {
    assert.deepEqual(parseClientConfigAllowlist(undefined), []);
    assert.deepEqual(parseClientConfigAllowlist("none"), []);
    const list = parseClientConfigAllowlist("credentials, !INTERNAL_API_KEY, PLURNK_BASEURL_*, !PLURNK_BASEURL_default");
    assert.equal(isClientConfigAllowlistWritable(list), true);
    assert.equal(isClientConfigAllowlistWritable(["!OPENAI_API_KEY"]), false);
    assert.equal(isValidClientConfigSelector("!PLURNK_BASEURL_*"), true);
    assert.equal(isValidClientConfigSelector("bad token"), false);

    const creds = new Set(["OPENAI_API_KEY", "INTERNAL_API_KEY"]);
    assert.equal(matchesClientConfigAllowlist("OPENAI_API_KEY", list, creds), true);
    assert.equal(matchesClientConfigAllowlist("INTERNAL_API_KEY", list, creds), false);
    assert.equal(matchesClientConfigAllowlist("PLURNK_BASEURL_byok", list, creds), true);
    assert.equal(matchesClientConfigAllowlist("PLURNK_BASEURL_DEFAULT", list, creds), false);
});
