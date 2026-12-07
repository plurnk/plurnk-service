import assert from "node:assert/strict";
import test from "node:test";
import {
    WorkspaceNameError,
    assertWorkspaceName,
    extractMultiChoices,
    extractPrimaryType,
    extractSingleChoices,
    extractTitledConstChoices,
    isClientConfigAllowlistWritable,
    isValidClientConfigSelector,
    isValidWorkspaceName,
    matchesClientConfigAllowlist,
    parseClientConfigAllowlist,
    parseElicitationSchema,
    resolveLocalSchemaRef,
    validateWorkspaceName,
} from "./index.ts";

test("{§contract-representations} {§execution-output-identity} workspace name helpers accept slash-bearing paths and reject empty, digit-only, ill-formed, and dot-segment names", () => {
    for (const valid of ["alpha", "~/ptl/plurnk-service", "org/repo.v2", "room-42", "cafe-☕"]) {
        assert.equal(isValidWorkspaceName(valid), true);
        assert.equal(assertWorkspaceName(valid), valid);
        assert.deepEqual(validateWorkspaceName(valid), { ok: true, value: valid });
    }

    assert.equal(isValidWorkspaceName(""), false);
    assert.equal(isValidWorkspaceName(42), false);
    assert.equal(isValidWorkspaceName("12345"), false);
    assert.equal(isValidWorkspaceName("a/./b"), false);
    assert.equal(isValidWorkspaceName("a/../b"), false);
    assert.equal(isValidWorkspaceName("bad\uD800surrogate"), false);

    assert.throws(
        () => assertWorkspaceName("12345", "workspace"),
        (err) => err instanceof WorkspaceNameError && err.reason === "digits-only" && err.recovery === undefined,
    );
    assert.throws(
        () => assertWorkspaceName("foo/../bar", "workspace"),
        (err) => err instanceof WorkspaceNameError && err.reason === "dot-segment" && err.segment === ".." && err.recovery === undefined,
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
