import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseEnv } from "node:util";
import { ConfigurationError } from "@plurnk/plurnk-meta";
import type { Notice } from "@plurnk/plurnk-contracts";
import {
    allowOrigin,
    expandReferences,
    serviceDefinitions,
    configuredDefinitions,
    connectTimeoutMs,
    requestTimeoutMs,
    registrySettings,
    resolveDeclaredMcpSkills,
    retryDelayMs,
    retryPacing,
    serverSettings,
    validateConfiguration,
} from "./config.ts";
import { readDefinition } from "./definition.ts";

const floor = {
    PLURNK_MCP_ENABLED: "1",
    PLURNK_MCP_CONNECT_TIMEOUT_MS: "30000",
    PLURNK_MCP_REQUEST_TIMEOUT_MS: "86400000",
    PLURNK_MCP_RETRY_FLOOR_MS: "250",
    PLURNK_MCP_RETRY_CEILING_MS: "5000",
    PLURNK_MCP_REGISTRY_AUTH: "",
    PLURNK_MCP_ALLOW_ORIGIN: "*",
    PLURNK_MCP_WORKSPACE_TRANSPORTS: "stdio,streamable-http",
    PLURNK_MCP_PUBLIC_ONLY: "0",
    PLURNK_MCP_HTTPS_ONLY: "0",
    PLURNK_MCP_MAX_RESPONSE_BYTES: "67108864",
    PLURNK_MCP_TRACE_PROPAGATION: "0",
    PLURNK_MCP_EVENTS_POLL_FLOOR_MS: "1000",
    PLURNK_MCP_EVENTS_HEARTBEAT_MS: "30000",
    PLURNK_MCP_EVENTS_BUFFER_SIZE: "256",
    PLURNK_MCP_EVENTS_MAX_SUBSCRIPTIONS: "64",
    PLURNK_MCP_EVENTS_WEBHOOK_TTL_MS: "3600000",
};

test("{§mcp-configuration} whole definitions and independent controls use the shared resource dialect", () => {
    const definition = { type: "stdio", command: "node", args: ["server.mjs"] };
    const env = { ...floor, PLURNK_MCP_code_search: JSON.stringify(definition), PLURNK_MCP_code_search_ENABLED: "0" };
    const provenance = { kind: "environment", source: "PLURNK_MCP_code_search" };
    assert.deepEqual(serviceDefinitions(env), [{ alias: "code-search", definition, enabled: false, posture: "disabled", provenance }]);
    assert.deepEqual(serviceDefinitions({ ...env, PLURNK_MCP_code_search_ENABLED: "1" }), [{ alias: "code-search", definition, enabled: true, posture: "active", provenance }]);
    assert.deepEqual(serviceDefinitions({ ...env, PLURNK_MCP_code_search_ENABLED: "opt-in" }), [{ alias: "code-search", definition, enabled: false, posture: "opt-in", provenance }]);
    const replacement = { type: "streamable-http", url: "https://example.com/mcp" };
    assert.deepEqual(serviceDefinitions({ ...env, PLURNK_MCP_code_search: JSON.stringify(replacement) }), [{ alias: "code-search", definition: replacement, enabled: false, posture: "disabled", provenance }]);
    assert.deepEqual(serviceDefinitions(floor), []);
});

test("{§mcp-configuration} files compose whole entries beneath environment definitions and independent controls", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "plurnk-mcp-sources-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const directories = ["project", "plurnk", "global"].map((name) => join(root, name));
    for (const directory of directories) await mkdir(directory);
    const save = (index: number, mcpServers: object) => writeFile(join(directories[index], "mcp.json"), JSON.stringify({ mcpServers }));
    await save(2, { tool: { command: "global", args: ["must-not-leak"], env: { SOURCE: "global" } }, other: { command: "other" } });
    await save(1, { tool: { command: "plurnk" } });
    await save(0, { tool: { url: "http://project.internal/mcp" } });
    const env = { ...floor, PLURNK_MCP_ENABLED: "0", PLURNK_MCP_tool_ENABLED: "1", PLURNK_MCP_tool_TOOLS: '["inspect"]' };
    const definitions = await configuredDefinitions(directories, env);
    assert.deepEqual(definitions, [
        { alias: "other", enabled: false, posture: "disabled", definition: { type: "stdio", command: "other" }, provenance: { kind: "file", source: join(directories[2], "mcp.json"), reference: "/mcpServers/other" } },
        { alias: "tool", enabled: true, posture: "active", definition: { type: "streamable-http", url: "http://project.internal/mcp" }, provenance: { kind: "file", source: join(directories[0], "mcp.json"), reference: "/mcpServers/tool" } },
    ]);
    assert.deepEqual(serverSettings("tool", env), { tools: ["inspect"] });
    const override = { type: "stdio", command: "environment" };
    assert.deepEqual((await configuredDefinitions(directories, { ...env, PLURNK_MCP_tool: JSON.stringify(override) })).find(({ alias }) => alias === "tool"), {
        alias: "tool", enabled: true, posture: "active", definition: override, provenance: { kind: "environment", source: "PLURNK_MCP_tool" },
    });
    await rm(join(directories[0], "mcp.json"));
    assert.deepEqual((await configuredDefinitions(directories, env))[1].definition, { type: "stdio", command: "plurnk" });
    await rm(join(directories[1], "mcp.json"));
    assert.deepEqual((await configuredDefinitions(directories, env))[1].definition, { type: "stdio", command: "global", args: ["must-not-leak"], env: { SOURCE: "global" } });
    assert.deepEqual(await configuredDefinitions([], floor), [], "unselected roots are never read");
});

test("{§mcp-configuration} mcp.d/*.json drop-ins resolve lexically beneath each root's mcp.json and isolate invalid winners without fallback", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "plurnk-mcp-dropins-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const plurnkDir = join(root, "plurnk");
    const globalDir = join(root, "global");
    const storeDir = join(root, "store");
    await mkdir(join(plurnkDir, "mcp.d"), { recursive: true });
    await mkdir(join(globalDir, "mcp.d"), { recursive: true });
    await mkdir(storeDir, { recursive: true });

    // Ignored files inside mcp.d: dotfile, .bak, .sample, directory, dangling symlink.
    await writeFile(join(plurnkDir, "mcp.d", ".hidden.json"), JSON.stringify({ mcpServers: { ignored: { command: "bad" } } }));
    await writeFile(join(plurnkDir, "mcp.d", "10-base.json.bak"), JSON.stringify({ mcpServers: { ignored: { command: "bad" } } }));
    await writeFile(join(plurnkDir, "mcp.d", "10-base.sample.json"), JSON.stringify({ mcpServers: { ignored: { command: "bad" } } }));
    await mkdir(join(plurnkDir, "mcp.d", "30-dir.json"));
    await symlink(join(storeDir, "missing.json"), join(plurnkDir, "mcp.d", "15-dangling.json"));

    // Valid drop-ins: 20-override.json (symlinked) overrides 10-base.json within plurnk/mcp.d,
    // while plurnk/mcp.json overrides both, and plurnk/mcp.d overrides global/mcp.json.
    await writeFile(join(globalDir, "mcp.json"), JSON.stringify({
        mcpServers: {
            alpha: { command: "from-global-mcp-json" },
            delta: { command: "from-global-only" },
        },
    }));
    await writeFile(join(plurnkDir, "mcp.d", "10-base.json"), JSON.stringify({
        mcpServers: {
            alpha: { command: "from-10-base" },
            beta: { command: "from-10-base" },
            gamma: { command: "from-10-base" },
        },
    }));
    const symlinkTarget = join(storeDir, "override.json");
    await writeFile(symlinkTarget, JSON.stringify({
        mcpServers: {
            beta: { command: "from-20-override" },
            gamma: { command: "from-20-override" },
        },
    }));
    await symlink(symlinkTarget, join(plurnkDir, "mcp.d", "20-override.json"));
    await writeFile(join(plurnkDir, "mcp.json"), JSON.stringify({
        mcpServers: {
            gamma: { command: "from-plurnk-mcp-json" },
        },
    }));

    const resolved = await configuredDefinitions([plurnkDir, globalDir], floor);
    assert.deepEqual(resolved, [
        {
            alias: "alpha",
            enabled: true,
            posture: "active",
            definition: { type: "stdio", command: "from-10-base" },
            provenance: { kind: "file", source: join(plurnkDir, "mcp.d", "10-base.json"), reference: "/mcpServers/alpha" },
        },
        {
            alias: "beta",
            enabled: true,
            posture: "active",
            definition: { type: "stdio", command: "from-20-override" },
            provenance: { kind: "file", source: join(plurnkDir, "mcp.d", "20-override.json"), reference: "/mcpServers/beta" },
        },
        {
            alias: "delta",
            enabled: true,
            posture: "active",
            definition: { type: "stdio", command: "from-global-only" },
            provenance: { kind: "file", source: join(globalDir, "mcp.json"), reference: "/mcpServers/delta" },
        },
        {
            alias: "gamma",
            enabled: true,
            posture: "active",
            definition: { type: "stdio", command: "from-plurnk-mcp-json" },
            provenance: { kind: "file", source: join(plurnkDir, "mcp.json"), reference: "/mcpServers/gamma" },
        },
    ]);

    // An invalid entry in 20-override.json fails offline and is isolated without falling back to 10-base.json at runtime.
    await writeFile(symlinkTarget, JSON.stringify({
        mcpServers: {
            beta: { name: "mismatch", command: "broken" },
        },
    }));
    await assert.rejects(
        configuredDefinitions([plurnkDir, globalDir], floor),
        (err: unknown) => err instanceof ConfigurationError && err.key === `${join(plurnkDir, "mcp.d", "20-override.json")}#/mcpServers/beta`,
    );
    const notices: Notice[] = [];
    const isolated = await configuredDefinitions([plurnkDir, globalDir], floor, (n) => notices.push(n));
    assert.deepEqual(isolated.map((e) => e.alias), ["alpha", "delta", "gamma"]);
    assert.equal(notices.length, 1);
    assert.equal(notices[0]?.key, `${join(plurnkDir, "mcp.d", "20-override.json")}#/mcpServers/beta`);
});

test("{§mcp-configuration} invalid selected entries identify their file and pointer without leaking values or falling back", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "plurnk-mcp-invalid-"));
    const fallbackRoot = await mkdtemp(join(tmpdir(), "plurnk-mcp-fallback-"));
    t.after(async () => {
        await rm(root, { recursive: true, force: true });
        await rm(fallbackRoot, { recursive: true, force: true });
    });
    const file = join(root, "mcp.json");
    const fallbackFile = join(fallbackRoot, "mcp.json");
    await writeFile(file, JSON.stringify({ mcpServers: { tool: { name: "tool", command: "node" } } }));
    assert.deepEqual(await configuredDefinitions([root], floor), [{
        alias: "tool",
        enabled: true,
        posture: "active",
        definition: { type: "stdio", command: "node" },
        provenance: { kind: "file", source: file, reference: "/mcpServers/tool" },
    }], "matching redundant name property is accepted and stripped");
    for (const entry of [null, {}, { command: "node", type: null }, { command: "node", url: "http://example.com" },
        { type: "sse", url: "http://example.com" }, { name: "other", command: "node" }, { type: "stdio", args: ["private-value"] }]) {
        await writeFile(file, JSON.stringify({ mcpServers: { tool: entry } }));
        await assert.rejects(configuredDefinitions([root], floor), (error: unknown) => {
            assert.ok(error instanceof ConfigurationError);
            assert.equal(error.key, `${file}#/mcpServers/tool`);
            assert.doesNotMatch(error.message, /private-value/u);
            return true;
        });
        const env = { ...floor, PLURNK_MCP_tool: '{"type":"stdio","command":"valid"}' };
        assert.equal((await configuredDefinitions([root], env))[0].alias, "tool", "a shadowed entry is not the effective definition");
    }
    await writeFile(file, '{"mcpServers":{"UpperCase":{"command":"node"}}}');
    await assert.rejects(configuredDefinitions([root], floor), (error: unknown) => error instanceof ConfigurationError && error.key === `${file}#/mcpServers/UpperCase`);

    // During workspace resolution (report callback present), an invalid entry is isolated with a warning notice,
    // valid sibling entries still load, and lower-precedence files do not supply a fallback for the failed alias.
    await writeFile(file, JSON.stringify({
        mcpServers: {
            broken: { name: "mismatch", command: "node" },
            healthy: { command: "node" },
        },
    }));
    await writeFile(fallbackFile, JSON.stringify({
        mcpServers: {
            broken: { command: "fallback-must-not-run" },
        },
    }));
    const notices: Notice[] = [];
    const resolved = await configuredDefinitions([root, fallbackRoot], floor, (notice) => notices.push(notice));
    assert.deepEqual(resolved.map((entry) => entry.alias), ["healthy"]);
    assert.equal(notices.length, 1);
    assert.equal(notices[0]?.kind, "configuration_unavailable");
    assert.equal(notices[0]?.key, `${file}#/mcpServers/broken`);
});

test("{§mcp-configuration} missing files are inert, malformed and unreadable files remain inspectable configuration errors", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "plurnk-mcp-document-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const file = join(root, "mcp.json");
    assert.deepEqual(await configuredDefinitions([root], floor), []);
    for (const contents of ["private-value", "null", "[]", "{}", '{"mcpServers":[]}', '{"mcpServers":{},"other":1}', '{"mcpServers":{},"$schema":null}']) {
        await writeFile(file, contents);
        await assert.rejects(configuredDefinitions([root], floor), (error: unknown) => {
            assert.ok(error instanceof ConfigurationError);
            assert.equal(error.key, file);
            assert.doesNotMatch(error.message, /private-value/u);
            return true;
        });
    }
    await writeFile(file, '{"mcpServers":{},"$schema":"https://example.invalid/schema.json"}');
    assert.deepEqual(await configuredDefinitions([root], floor), [], "an editor hint performs no remote lookup");
    await rm(file);
    await mkdir(file);
    await assert.rejects(configuredDefinitions([root], floor), (error: unknown) => error instanceof ConfigurationError && error.key === file && error.message.endsWith("could not be read."));
});

test("{§mcp-configuration} invalid definitions and controls fail even when no server is enabled", () => {
    for (const key of ["PLURNK_MCP_FORGE", "PLURNK_MCP_Forge", "PLURNK_MCP_forge_BEARER", "PLURNK_MCP_forge_OAUTH", "PLURNK_MCP_forge_ARGS"]) {
        assert.throws(() => serviceDefinitions({ ...floor, [key]: "private-value" }), (error: Error) => error.message.startsWith(key) && !error.message.includes("private-value"));
    }
    assert.throws(() => serviceDefinitions({ ...floor, PLURNK_MCP_forge: "", PLURNK_MCP_forge_ENABLED: "0" }), /PLURNK_MCP_forge must contain a definition/u);
    assert.throws(() => serviceDefinitions({ ...floor, PLURNK_MCP_forge: '{"type":"stdio"}', PLURNK_MCP_forge_ENABLED: "0" }), /PLURNK_MCP_forge must be an MCP server definition/u);
    assert.throws(() => serviceDefinitions({ ...floor, PLURNK_MCP_forge: '{"name":"other","type":"stdio","command":"node"}' }), /PLURNK_MCP_forge must be an MCP server definition/u);
    assert.throws(() => serviceDefinitions({}), /PLURNK_MCP_ENABLED is missing from the assembled environment floor/u);
    assert.throws(() => serviceDefinitions({ ...floor, PLURNK_MCP_future_ENABLED: "yes" }), /PLURNK_MCP_future_ENABLED must be one of 0, 1, opt-in/u);
});

test("{§mcp-configuration} controls precede declarations without making resources; every value is validated", () => {
    const env = { ...floor, PLURNK_MCP_future_TOOLS: '["issue_read","issue_search"]', PLURNK_MCP_future_ENABLED: "0" };
    assert.deepEqual(serviceDefinitions(env), []);
    assert.deepEqual(serverSettings("future", env), { tools: ["issue_read", "issue_search"] });
    assert.deepEqual(serverSettings("other", env), { tools: null });
    assert.deepEqual(serverSettings("future", { ...env, PLURNK_MCP_future_TOOLS: "" }), { tools: null });
    assert.deepEqual(serverSettings("future", { ...env, PLURNK_MCP_future_TOOLS: "[]" }), { tools: [] });
    assert.throws(() => serviceDefinitions({ ...env, PLURNK_MCP_future_TOOLS: '["a","a"]' }), /PLURNK_MCP_future_TOOLS contains duplicate tool name 'a'/u);
    assert.throws(() => serviceDefinitions({ ...env, PLURNK_MCP_future_TOOLS: '"a"' }), /PLURNK_MCP_future_TOOLS must be a JSON array of strings/u);
    assert.throws(() => serviceDefinitions({ ...env, PLURNK_MCP_future_UNSUPPORTED: "anything" }), /PLURNK_MCP_future_UNSUPPORTED names unsupported resource setting/u);
    const definition = { type: "stdio", command: "node" };
    assert.deepEqual(serviceDefinitions({ ...env, PLURNK_MCP_future: JSON.stringify(definition) }), [{ alias: "future", definition, enabled: false, posture: "disabled", provenance: { kind: "environment", source: "PLURNK_MCP_future" } }]);
});

test("{§mcp-configuration} explicit HTTP endpoints and registries need not be loopback addresses", () => {
    for (const url of ["http://mcp.internal/mcp", "http://192.0.2.1:8080/mcp", "https://example.com/mcp"]) {
        const definition = { type: "streamable-http", url };
        assert.deepEqual(serviceDefinitions({ ...floor, PLURNK_MCP_remote: JSON.stringify(definition) }), [
            { alias: "remote", definition, enabled: true, posture: "active", provenance: { kind: "environment", source: "PLURNK_MCP_remote" } },
        ]);
        assert.deepEqual(registrySettings({ ...floor, PLURNK_MCP_REGISTRY_URL: url, PLURNK_MCP_REGISTRY_LIMIT: "10" }), { url, limit: 10, auth: null });
    }
    for (const url of ["https://", "file:///tmp/registry", "ftp://registry.example/"]) {
        assert.throws(() => registrySettings({ ...floor, PLURNK_MCP_REGISTRY_URL: url, PLURNK_MCP_REGISTRY_LIMIT: "10" }), /PLURNK_MCP_REGISTRY_URL must be an HTTP or HTTPS URL/u);
    }
    const shipped = parseEnv(readFileSync(new URL("../.env.defaults", import.meta.url), "utf8"));
    assert.deepEqual(registrySettings(shipped), {
        url: "https://registry.modelcontextprotocol.io",
        limit: 20,
        auth: null,
    }, "shipped .env.defaults enables official MCP Registry discovery out of the box");
    assert.equal(allowOrigin(shipped), "*", "shipped .env.defaults sets PLURNK_MCP_ALLOW_ORIGIN=*");
    assert.equal(allowOrigin({ PLURNK_MCP_ALLOW_ORIGIN: "" }), "");
    assert.equal(allowOrigin({ PLURNK_MCP_ALLOW_ORIGIN: "https://inspector.example" }), "https://inspector.example");
    assert.throws(() => allowOrigin({}), /PLURNK_MCP_ALLOW_ORIGIN is missing from the assembled environment floor/u);
});

test("{§mcp-configuration} timeouts are required positive integers owned by .env.defaults", () => {
    assert.equal(connectTimeoutMs(floor), 30000);
    assert.equal(requestTimeoutMs(floor), 86400000);
    assert.throws(
        () => connectTimeoutMs({
            ...floor,
            PLURNK_MCP_CONNECT_TIMEOUT_MS: "0",
        }),
        /safe integer of at least 1/,
    );
});

test("{§operator-config-precedence} MCP validation checks every independent control without starting a connection", () => {
    const env = { ...floor, PLURNK_MCP_REGISTRY_URL: "", PLURNK_MCP_REGISTRY_LIMIT: "10", PLURNK_MCP_future_TOOLS: '["search"]' };
    assert.doesNotThrow(() => validateConfiguration(env));
    for (const [key, value] of Object.entries({
        PLURNK_MCP_CONNECT_TIMEOUT_MS: "0", PLURNK_MCP_REQUEST_TIMEOUT_MS: "0", PLURNK_MCP_RETRY_FLOOR_MS: "0",
        PLURNK_MCP_RETRY_CEILING_MS: "1", PLURNK_MCP_REGISTRY_URL: "file:///registry", PLURNK_MCP_REGISTRY_LIMIT: "0",
        PLURNK_MCP_EVENTS_POLL_FLOOR_MS: "0", PLURNK_MCP_EVENTS_HEARTBEAT_MS: "0", PLURNK_MCP_EVENTS_BUFFER_SIZE: "0",
        PLURNK_MCP_EVENTS_MAX_SUBSCRIPTIONS: "0", PLURNK_MCP_EVENTS_WEBHOOK_TTL_MS: "0",
        PLURNK_MCP_future_TOOLS: "[1]",
    })) {
        assert.throws(() => validateConfiguration({ ...env, [key]: value }), (error: Error) => error.message.includes(key));
    }
});

test("{§mcp-authority} one pacing, stated on the panel, doubles from its floor to its ceiling", () => {
    const pacing = retryPacing({ PLURNK_MCP_RETRY_FLOOR_MS: "100", PLURNK_MCP_RETRY_CEILING_MS: "450" });
    assert.deepEqual(pacing, { floorMs: 100, ceilingMs: 450 });
    assert.deepEqual([0, 1, 2, 3, 9].map((attempt) => retryDelayMs(pacing, attempt)), [100, 200, 400, 450, 450]);
    assert.throws(() => retryPacing({ PLURNK_MCP_RETRY_CEILING_MS: "450" }), /PLURNK_MCP_RETRY_FLOOR_MS is missing from the assembled environment floor/u);
    assert.throws(() => retryPacing({ PLURNK_MCP_RETRY_FLOOR_MS: "0", PLURNK_MCP_RETRY_CEILING_MS: "450" }), /PLURNK_MCP_RETRY_FLOOR_MS must be a safe integer of at least 1; got "0"/u);
    assert.throws(
        () => retryPacing({ PLURNK_MCP_RETRY_FLOOR_MS: "500", PLURNK_MCP_RETRY_CEILING_MS: "450" }),
        /PLURNK_MCP_RETRY_CEILING_MS \(450\) must be at least PLURNK_MCP_RETRY_FLOOR_MS \(500\)/u,
    );
});

test("{§mcp-configuration} {§mcp-open-work} WORKSPACE and SESSION controls and definition fields are validated", () => {
    assert.deepEqual(serverSettings("bot", {
        ...floor,
        PLURNK_MCP_bot_WORKSPACE: "ops",
        PLURNK_MCP_bot_SESSION: "inbox",
    }), {
        tools: null,
        workspace: "ops",
        session: "inbox",
    });
    assert.deepEqual(serverSettings("bot", {
        ...floor,
        PLURNK_MCP_bot_WORKSPACE: '["ops","triage"]',
    }), {
        tools: null,
        workspace: ["ops", "triage"],
    });
    assert.deepEqual(serverSettings("bot", {
        ...floor,
        PLURNK_MCP_bot_WORKSPACE: "*",
    }), {
        tools: null,
        workspace: "*",
    });
    assert.throws(
        () => serviceDefinitions({ ...floor, PLURNK_MCP_bot_WORKSPACE: "[]" }),
        /PLURNK_MCP_bot_WORKSPACE must be a non-empty workspace name/u,
    );
    assert.throws(
        () => serviceDefinitions({ ...floor, PLURNK_MCP_bot_WORKSPACE: '["ops","ops"]' }),
        /PLURNK_MCP_bot_WORKSPACE contains duplicate workspace name 'ops'/u,
    );
    assert.throws(
        () => serviceDefinitions({ ...floor, PLURNK_MCP_bot_WORKSPACE: "   " }),
        /PLURNK_MCP_bot_WORKSPACE must be a non-empty workspace name/u,
    );
    assert.throws(
        () => serviceDefinitions({ ...floor, PLURNK_MCP_bot_SESSION: "   " }),
        /PLURNK_MCP_bot_SESSION must be a non-empty session name/u,
    );
    const bound = {
        type: "stdio" as const,
        command: "node",
        plurnkWorkspace: ["ops", "triage"],
        plurnkSession: "inbox",
    };
    assert.deepEqual(readDefinition(bound, "bot"), bound);
    assert.throws(() => readDefinition({ ...bound, plurnkWorkspace: [] }, "bot"), /plurnkWorkspace/u);
    assert.throws(() => readDefinition({ ...bound, plurnkSession: "" }, "bot"), /plurnkSession/u);
});

// ─────────────────────────────────────────────────────────────────────────────
// Server Definition ({§mcp-server-definition})
// ─────────────────────────────────────────────────────────────────────────────

test("{§mcp-server-definition} direct commands, symbolic authentication and custom headers share one admission path", () => {
    for (const command of ["node", "/usr/bin/node", "./bin/server"]) {
        assert.deepEqual(readDefinition({ type: "stdio", command }), { type: "stdio", command });
        assert.deepEqual(readDefinition({ command }), { type: "stdio", command });
    }
    const definition = { type: "streamable-http", url: "https://example.com/mcp", authorization: { type: "bearer", token: "${TOKEN}" }, headers: { "X-Tenant": "${TENANT}" } };
    assert.deepEqual(readDefinition(definition), definition);
    assert.notEqual(readDefinition(definition), definition);
    assert.throws(() => readDefinition({ ...definition, headers: { aUtHoRiZaTiOn: "Bearer ${TOKEN}" } }), /cannot supply both authorization and an Authorization header/u);
    for (const url of ["https://", "file:///tmp/server", "ftp://example.com/mcp"]) {
        assert.throws(() => readDefinition({ ...definition, url }), TypeError);
    }
    for (const url of ["http://localhost/mcp", "http://127.0.0.1/mcp", "http://[::1]/mcp", "http://mcp.internal/mcp", "http://192.0.2.1/mcp", "https://example.com/mcp"]) {
        assert.equal(readDefinition({ ...definition, url }).type, "streamable-http");
    }
});

test("{§mcp-configuration} {§mcp-module} PLURNK_MCP_REGISTRY_AUTH parses wag and symbolic bearer references while rejecting literal secrets", () => {
    const base = {
        ...floor,
        PLURNK_MCP_REGISTRY_URL: "https://registry.example/mcp",
        PLURNK_MCP_REGISTRY_LIMIT: "20",
    };
    assert.deepEqual(registrySettings({ ...base, PLURNK_MCP_REGISTRY_AUTH: "" }), {
        url: "https://registry.example/mcp",
        limit: 20,
        auth: null,
    });
    assert.deepEqual(registrySettings({ ...base, PLURNK_MCP_REGISTRY_AUTH: "wag" }), {
        url: "https://registry.example/mcp",
        limit: 20,
        auth: { type: "wag" },
    });
    assert.deepEqual(registrySettings({ ...base, PLURNK_MCP_REGISTRY_AUTH: "${MCP_REGISTRY_TOKEN}" }), {
        url: "https://registry.example/mcp",
        limit: 20,
        auth: { type: "bearer", token: "${MCP_REGISTRY_TOKEN}" },
    });
    assert.deepEqual(
        registrySettings({
            ...base,
            PLURNK_MCP_REGISTRY_AUTH: JSON.stringify({ type: "bearer", token: "${MCP_REGISTRY_TOKEN}" }),
        }),
        {
            url: "https://registry.example/mcp",
            limit: 20,
            auth: { type: "bearer", token: "${MCP_REGISTRY_TOKEN}" },
        },
    );
    assert.deepEqual(
        registrySettings({
            ...base,
            PLURNK_MCP_REGISTRY_AUTH: JSON.stringify({
                type: "wag",
                scope: "registry:read",
                issuer: "https://auth.example",
                audience: "https://auth.example",
            }),
        }),
        {
            url: "https://registry.example/mcp",
            limit: 20,
            auth: {
                type: "wag",
                scope: "registry:read",
                issuer: "https://auth.example",
                audience: "https://auth.example",
            },
        },
    );

    for (const invalid of [
        "literal-secret",
        JSON.stringify({ type: "bearer", token: "literal-secret" }),
        JSON.stringify({ type: "bearer", token: "${TOK}", extra: true }),
        JSON.stringify({ type: "wag", scope: "" }),
        JSON.stringify({ type: "wag", extra: true }),
        JSON.stringify({ type: "basic" }),
        "{not-json",
    ]) {
        assert.throws(
            () => registrySettings({ ...base, PLURNK_MCP_REGISTRY_AUTH: invalid }),
            ConfigurationError,
            `expected ConfigurationError for PLURNK_MCP_REGISTRY_AUTH=${invalid}`,
        );
    }
});

test("{§mcp-configuration} {§mcp-declarative-skills} {§mcp-server-definition} PLURNK_MCP_<alias>_SKILLS and plurnkSkills parse arrays and sha256 pin maps, reject '*', and layer env overrides including empty '[]'", () => {
    const hashA = "a".repeat(64);
    const hashB = "0123456789abcdef".repeat(4);
    const defWithSkills = readDefinition(
        {
            type: "stdio",
            command: "node",
            plurnkSkills: ["sql-helper", "triage"],
        },
        "docs",
    );
    assert.deepEqual(defWithSkills.plurnkSkills, ["sql-helper", "triage"]);

    const defWithPinnedMap = readDefinition(
        {
            type: "streamable-http",
            url: "https://example.com/mcp",
            plurnkSkills: {
                "sql-helper": { sha256: hashA },
                triage: {},
            },
        },
        "docs",
    );
    assert.deepEqual(defWithPinnedMap.plurnkSkills, {
        "sql-helper": { sha256: hashA },
        triage: {},
    });

    // readDefinition rejects duplicate array items and wildcard '*'
    assert.throws(
        () => readDefinition({ type: "stdio", command: "node", plurnkSkills: ["triage", "triage"] }, "docs"),
        (err: unknown) => err instanceof TypeError && /duplicate skill 'triage'/u.test(err.message),
    );
    assert.throws(
        () => readDefinition({ type: "stdio", command: "node", plurnkSkills: ["*"] }, "docs"),
        TypeError,
    );
    assert.throws(
        () => readDefinition({ type: "stdio", command: "node", plurnkSkills: { "*": {} } }, "docs"),
        TypeError,
    );

    // Unset and empty string "" defer to definition.plurnkSkills
    assert.deepEqual(serverSettings("docs", floor), { tools: null });
    assert.deepEqual(serverSettings("docs", { ...floor, PLURNK_MCP_docs_SKILLS: "" }), { tools: null });
    assert.deepEqual(resolveDeclaredMcpSkills("docs", defWithSkills, floor), {
        "sql-helper": {},
        triage: {},
    });
    assert.deepEqual(
        resolveDeclaredMcpSkills("docs", defWithPinnedMap, { ...floor, PLURNK_MCP_docs_SKILLS: "" }),
        {
            "sql-helper": { sha256: hashA },
            triage: {},
        },
    );

    // Non-empty array and { sha256 } object override definition.plurnkSkills
    const arrayOverrideEnv = { ...floor, PLURNK_MCP_docs_SKILLS: JSON.stringify(["custom-skill"]) };
    assert.deepEqual(serverSettings("docs", arrayOverrideEnv), {
        tools: null,
        skills: { "custom-skill": {} },
    });
    assert.deepEqual(resolveDeclaredMcpSkills("docs", defWithPinnedMap, arrayOverrideEnv), {
        "custom-skill": {},
    });

    const mapOverrideEnv = {
        ...floor,
        PLURNK_MCP_code_search_SKILLS: JSON.stringify({
            "sql-helper": { sha256: hashB },
            "plain-skill": {},
        }),
    };
    assert.deepEqual(serverSettings("code-search", mapOverrideEnv), {
        tools: null,
        skills: {
            "sql-helper": { sha256: hashB },
            "plain-skill": {},
        },
    });
    assert.deepEqual(resolveDeclaredMcpSkills("code-search", defWithSkills, mapOverrideEnv), {
        "sql-helper": { sha256: hashB },
        "plain-skill": {},
    });

    // '[]' and '{}' explicitly override definition.plurnkSkills to an empty map (no skills)
    for (const emptyJson of ["[]", "{}"]) {
        const emptyEnv = { ...floor, PLURNK_MCP_docs_SKILLS: emptyJson };
        assert.deepEqual(serverSettings("docs", emptyEnv), { tools: null, skills: {} });
        assert.deepEqual(resolveDeclaredMcpSkills("docs", defWithSkills, emptyEnv), {});
    }

    // Wildcard '*' rejects with explicit ConfigurationError
    for (const wildcard of ['"*"', '["*"]', '["triage","*"]', '{"*":{}}']) {
        assert.throws(
            () => validateConfiguration({ ...floor, PLURNK_MCP_docs_SKILLS: wildcard }),
            (err: unknown) =>
                err instanceof ConfigurationError
                && err.key === "PLURNK_MCP_docs_SKILLS"
                && /wildcard '\*' is forbidden; declare explicit skill names/u.test(err.message),
            `expected wildcard ConfigurationError for ${wildcard}`,
        );
    }

    // Invalid JSON, non-strings, invalid SKILL_NAME, duplicates, unknown properties, and bad sha256 reject
    for (const invalid of [
        "   ",
        "not-json",
        "123",
        "true",
        "null",
        "[123]",
        '[""]',
        '["Bad_Skill_Name"]',
        '["triage","triage"]',
        '{"Bad_Skill_Name":{}}',
        '{"triage":"not-an-object"}',
        '{"triage":null}',
        '{"triage":[]}',
        JSON.stringify({ triage: { extra: true } }),
        JSON.stringify({ triage: { sha256: "short" } }),
        JSON.stringify({ triage: { sha256: "A".repeat(64) } }),
        JSON.stringify({ triage: { sha256: "g".repeat(64) } }),
        JSON.stringify({ triage: { sha256: 123 } }),
    ]) {
        assert.throws(
            () => validateConfiguration({ ...floor, PLURNK_MCP_docs_SKILLS: invalid }),
            (err: unknown) => err instanceof ConfigurationError && err.key === "PLURNK_MCP_docs_SKILLS",
            `expected ConfigurationError for PLURNK_MCP_docs_SKILLS=${invalid}`,
        );
    }
});

test("{§mcp-configuration} {§mcp-module} {§mcp-open-work} mcp adapter declares session selectionScopes, propagates opt-in posture, and forces plurnkWorkspace mismatches to disabled", async () => {
    const { default: Module } = await import("./Module.ts");
    const env = {
        ...floor,
        PLURNK_MCP_REGISTRY_URL: "",
        PLURNK_MCP_REGISTRY_LIMIT: "20",
        PLURNK_MCP_ENABLED: "opt-in",
        PLURNK_MCP_cataloged: JSON.stringify({ type: "stdio", command: "node" }),
        PLURNK_MCP_pinned: JSON.stringify({ type: "stdio", command: "node", plurnkWorkspace: "ops" }),
    };
    const mod = Module.init({ env });
    let capturedAdapter: Parameters<Parameters<typeof mod.setup>[0]["registerFunctionalityAdapter"]>[0] | undefined;
    await mod.setup({
        workspacePaths: async (wsId) => ({
            home: "/tmp",
            projectRoot: null,
            workspaceName: wsId === 1 ? "ops" : "other",
            configurationRoots: [],
        }),
        operatorEnvironment: (src) => src ?? {},
        readWorkspaceEnvironment: async () => (ambient) => ambient ?? {},
        workspaceStateDirectory: async () => "/tmp",
        registerModuleAction: () => {},
        registerFunctionalityAdapter: (adapter) => {
            capturedAdapter = adapter;
            return {
                invoke: async () => ({ status: 200, body: {} }),
                refresh: async () => {},
            };
        },
    });
    assert.ok(capturedAdapter !== undefined);
    assert.deepEqual(capturedAdapter.selectionScopes, ["session"]);
    assert.deepEqual(capturedAdapter.policy?.(), {
        workspaceTransports: ["stdio", "streamable-http"],
        publicOnly: false,
    });

    const opsAvail = await capturedAdapter.available({ workspaceId: 1 });
    assert.equal(opsAvail.find((d) => d.alias === "cataloged")?.posture, "opt-in");
    assert.equal(opsAvail.find((d) => d.alias === "cataloged")?.enabled, false);
    assert.equal(opsAvail.find((d) => d.alias === "pinned")?.posture, "opt-in");
    assert.equal(opsAvail.find((d) => d.alias === "pinned")?.enabled, false);

    const otherAvail = await capturedAdapter.available({ workspaceId: 2 });
    assert.equal(otherAvail.find((d) => d.alias === "cataloged")?.posture, "opt-in");
    assert.equal(
        otherAvail.find((d) => d.alias === "pinned")?.posture,
        "disabled",
        "plurnkWorkspace mismatch forces posture to 'disabled' even when configured as opt-in",
    );
    assert.equal(otherAvail.find((d) => d.alias === "pinned")?.enabled, false);
});

test("{§mcp-configuration} {§mcp-server-definition} portable .mcp.json files, type:'http', and ${env:VAR} references normalize across configuration and definitions", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "plurnk-mcp-portable-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const dotAgents = join(root, ".agents");
    const globalDir = join(root, "global");
    await mkdir(join(dotAgents, "mcp.d"), { recursive: true });
    await mkdir(globalDir, { recursive: true });
    const portableFile = join(root, ".mcp.json");

    await writeFile(
        join(dotAgents, "mcp.json"),
        JSON.stringify({
            mcpServers: {
                shared: { type: "http", url: "https://agents.example.com/mcp" },
            },
        }),
    );
    await writeFile(
        join(dotAgents, "mcp.d", "10-dropin.json"),
        JSON.stringify({
            mcpServers: {
                dropin: { type: "http", url: "https://dropin.example.com/mcp" },
            },
        }),
    );
    await writeFile(
        portableFile,
        JSON.stringify({
            mcpServers: {
                shared: { type: "http", url: "https://portable-shadowed.example.com/mcp" },
                dropin: { type: "http", url: "https://portable-shadowed-dropin.example.com/mcp" },
                portable: {
                    type: "http",
                    url: "https://portable.example.com/mcp",
                    headers: { "X-Api-Key": "${env:PORTABLE_KEY}", "X-Region": "region-${env:REGION}-${ZONE}" },
                    authorization: { type: "bearer", token: "${env:PORTABLE_BEARER}" },
                },
            },
        }),
    );
    await writeFile(
        join(globalDir, "mcp.json"),
        JSON.stringify({
            mcpServers: {
                portable: { command: "shadowed-global" },
            },
        }),
    );

    const resolved = await configuredDefinitions([dotAgents, portableFile, globalDir], floor);
    assert.deepEqual(resolved, [
        {
            alias: "dropin",
            enabled: true,
            posture: "active",
            definition: { type: "streamable-http", url: "https://dropin.example.com/mcp" },
            provenance: { kind: "file", source: join(dotAgents, "mcp.d", "10-dropin.json"), reference: "/mcpServers/dropin" },
        },
        {
            alias: "portable",
            enabled: true,
            posture: "active",
            definition: {
                type: "streamable-http",
                url: "https://portable.example.com/mcp",
                headers: { "X-Api-Key": "${env:PORTABLE_KEY}", "X-Region": "region-${env:REGION}-${ZONE}" },
                authorization: { type: "bearer", token: "${PORTABLE_BEARER}" },
            },
            provenance: { kind: "file", source: portableFile, reference: "/mcpServers/portable" },
        },
        {
            alias: "shared",
            enabled: true,
            posture: "active",
            definition: { type: "streamable-http", url: "https://agents.example.com/mcp" },
            provenance: { kind: "file", source: join(dotAgents, "mcp.json"), reference: "/mcpServers/shared" },
        },
    ]);

    // `serviceDefinitions` and `readDefinition` also normalize `"type": "http"` and `${env:VAR}` authorization fields.
    const envDefs = serviceDefinitions({
        ...floor,
        PLURNK_MCP_http_env: JSON.stringify({
            type: "http",
            url: "https://env.example.com/mcp",
            authorization: {
                type: "client-credentials",
                clientId: "svc",
                clientSecret: "${env:SVC_SECRET}",
            },
        }),
    });
    assert.deepEqual(envDefs, [
        {
            alias: "http-env",
            enabled: true,
            posture: "active",
            definition: {
                type: "streamable-http",
                url: "https://env.example.com/mcp",
                authorization: {
                    type: "client-credentials",
                    clientId: "svc",
                    clientSecret: "${SVC_SECRET}",
                },
            },
            provenance: { kind: "environment", source: "PLURNK_MCP_http_env" },
        },
    ]);

    const emaDef = readDefinition({
        type: "http",
        url: "https://ema.example.com/mcp",
        authorization: {
            type: "enterprise-managed",
            idpIssuer: "https://idp.example.com",
            idpClientId: "idp-client",
            idpClientSecret: "${env:IDP_SECRET}",
            clientId: "mcp-client",
            clientSecret: "${env:MCP_SECRET}",
            idToken: "${env:CALLER_ID_TOKEN}",
        },
    });
    assert.equal(emaDef.type, "streamable-http");
    if (emaDef.type === "streamable-http" && emaDef.authorization?.type === "enterprise-managed") {
        assert.equal(emaDef.authorization.idpClientSecret, "${IDP_SECRET}");
        assert.equal(emaDef.authorization.clientSecret, "${MCP_SECRET}");
        assert.equal(emaDef.authorization.idToken, "${CALLER_ID_TOKEN}");
    } else {
        assert.fail("expected enterprise-managed streamable-http definition");
    }

    // `expandReferences` expands both `${VAR}` and `${env:VAR}` and reports missing variable names identically.
    const sampleEnv = { PORTABLE_KEY: "k-123", REGION: "us-east", ZONE: "1a" };
    assert.equal(
        expandReferences("Bearer ${env:PORTABLE_KEY}@${env:REGION}-${ZONE}", sampleEnv, "headers.Authorization"),
        "Bearer k-123@us-east-1a",
    );
    assert.throws(
        () => expandReferences("${env:MISSING_TOKEN}", sampleEnv, "headers.Authorization"),
        /headers\.Authorization references missing environment variable MISSING_TOKEN\./u,
    );

    // `PLURNK_MCP_REGISTRY_AUTH` accepts `${env:MCP_REGISTRY_TOKEN}` both bare and in JSON bearer form.
    const regBase = {
        ...floor,
        PLURNK_MCP_REGISTRY_URL: "https://registry.example/mcp",
        PLURNK_MCP_REGISTRY_LIMIT: "20",
    };
    assert.deepEqual(
        registrySettings({ ...regBase, PLURNK_MCP_REGISTRY_AUTH: "${env:MCP_REGISTRY_TOKEN}" }).auth,
        { type: "bearer", token: "${env:MCP_REGISTRY_TOKEN}" },
    );
    assert.deepEqual(
        registrySettings({
            ...regBase,
            PLURNK_MCP_REGISTRY_AUTH: JSON.stringify({ type: "bearer", token: "${env:MCP_REGISTRY_TOKEN}" }),
        }).auth,
        { type: "bearer", token: "${env:MCP_REGISTRY_TOKEN}" },
    );
});
